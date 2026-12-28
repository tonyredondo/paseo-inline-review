import { createHash } from "node:crypto";
import type { PluginHandlerContext, PluginSubscriptionContext } from "@getpaseo/plugin/server";
import {
  checkHistoryPage, HistoryChanged, readerPassage, READER_LIMIT, READER_PAGES,
  type HistoryPage, type HistoryRequest, type HistoryScope, type HistoryUpdate,
} from "../shared/history.ts";

type Item = HistoryPage["entries"][number]["item"];

function projectItem(item: Item, reader: boolean, compact = false): Item | undefined {
  const { type, messageId, text, agentMessage, status } = item;
  if (type === "user_message") return {
    type, text, messageId, clientMessageId: reader ? undefined : item.clientMessageId,
    images: item.images?.map(({ path, fileName }) => ({ path, fileName })),
  };
  if (type === "assistant_message") return { type, text, messageId };
  if (reader) {
    if (type === "error") return { type, message: item.message };
    if (type !== "tool_call" || status !== "completed" || agentMessage?.event !== "message") return;
    const sender = agentMessage.sender;
    return { type, status, agentMessage: {
      event: agentMessage.event, text: agentMessage.text,
      sender: sender && { id: sender.id, title: sender.title, serverId: sender.serverId },
    } };
  }
  if (type === "tool_call") return {
    type, name: item.name, status,
    callId: !compact || agentMessage?.event === "message" ? item.callId : undefined,
    agentMessage: agentMessage && { event: agentMessage.event },
  };
  // The card index uses adjacent sequences, even across rows it doesn't render.
  return { type };
}

export function projectHistory(page: HistoryPage, view: HistoryRequest["view"], cursor?: HistoryRequest["cursor"], compact = false): HistoryPage {
  const reader = view === "reader";
  const entries: HistoryPage["entries"] = [];
  let { startCursor, hasOlder } = page;
  for (let i = page.entries.length - 1; i >= 0; i--) {
    const { item, seqStart, seqEnd, timestamp, turnId } = page.entries[i];
    if (reader && cursor && seqEnd >= cursor.seq) continue;
    const projected = projectItem(item, reader, compact);
    if (!projected) continue;
    entries.push(reader ? { seqEnd, timestamp, item: projected } : {
      seqStart: compact && seqStart === seqEnd ? undefined : seqStart, seqEnd, timestamp, turnId, item: projected,
    });
    if (reader && item.type === "user_message") {
      // The next block ends immediately before this prompt, even when
      // several prompts shared the same raw page. Ignore a tools-only prelude.
      startCursor = { epoch: page.epoch, seq: seqEnd };
      for (let j = i - 1; !hasOlder && j >= 0; j--) hasOlder = page.entries[j].item.type === "user_message";
      break;
    }
  }
  // Keep the original cursor even when this page consisted entirely of tools.
  const { agentId, epoch, reset, gap, staleCursor } = page;
  return {
    agentId, epoch, startCursor, hasOlder, reset, gap, staleCursor, entries: entries.reverse(),
    agent: !reader && page.agent ? { status: page.agent.status } : undefined,
  };
}

// A receipt covers the actual rendered fields, including photos, sender,
// timestamps and message IDs. IDs and sequence positions alone can be reused.
function signature({ agentId, epoch }: HistoryPage, entries: HistoryPage["entries"]) {
  return createHash("sha256").update(JSON.stringify([agentId, epoch, entries])).digest("base64url");
}

export async function historyPage(input: HistoryRequest, { paseo }: Pick<PluginHandlerContext, "paseo">) {
  const { agentId, view, readerPages, direction, cursor } = input;
  if (view === "reader" && direction === "before" && cursor && readerPages && input.limit === READER_LIMIT) {
    try {
      const page = await readerPage(agentId, undefined, paseo, () => false, cursor, readerPages);
      if (!page) throw new Error("Missing reader page");
      return page;
    } catch (error) {
      // Discard the whole batch. Keep stale cursors distinct from lost
      // connections across the RPC boundary so Retry can start at the tail.
      if (!(error instanceof HistoryChanged)) throw error;
      return { agentId, epoch: cursor.epoch, startCursor: null, hasOlder: false, staleCursor: true, entries: [] };
    }
  }
  return singlePage(input, paseo);
}

async function singlePage({ agentId, view, receipt, readerPages, ...options }: HistoryRequest, paseo: PluginHandlerContext["paseo"]) {
  const page = await paseo.agents.ref(agentId).timeline.refetch({ ...options, projection: "projected" });
  if (page.agentId !== agentId) throw new HistoryChanged("Timeline agent changed");
  if (view === "reader") checkHistoryPage(page, agentId, options.cursor);
  const result = projectHistory(page, view, options.cursor, receipt);
  if (receipt && view === "cards") {
    const rows = readerPassage(result.entries);
    if (rows.reduce((n, row) => n + (row.item.text?.length ?? 0), 0) >= 1024) result.receipt = signature(result, rows);
  }
  return result;
}

// Walk sparse pages here rather than paying a mobile round trip for every
// 200 tools. A large page stays intact and consumes its ordinary page budget.
async function readerPage(agentId: string, known: HistoryScope["resume"],
  paseo: PluginHandlerContext["paseo"], cancelled: () => boolean,
  cursor?: HistoryRequest["cursor"], maxPages = READER_PAGES): Promise<HistoryUpdate["page"]> {
  const chunks: HistoryPage["entries"][] = [];
  let size = 0;
  for (;;) {
    const page = await singlePage({ agentId, view: "reader", direction: cursor ? "before" : "tail",
      cursor, limit: READER_LIMIT }, paseo);
    if (cancelled()) return;
    chunks.push(page.entries);
    for (const { item } of page.entries) size += item.text?.length ?? item.agentMessage?.text?.length ?? item.message?.length ?? 0;
    if (page.entries[0]?.item.type === "user_message" || !page.hasOlder ||
        chunks.length === maxPages || size >= 128 * 1024) {
      const entries = chunks.reverse().flat();
      if (!known) return { ...page, pages: chunks.length, entries };
      const receipt = size >= 1024 ? signature(page, entries) : undefined;
      const reuse: { at: number; receipt: string }[] = [];
      const outgoing: HistoryPage["entries"] = [];
      for (let at = 0; at < entries.length;) {
        const hit = known.find(k => k.seq === entries[at].seqEnd);
        if (hit && at + hit.count <= entries.length &&
            hit.receipt === (hit.count === entries.length && receipt ? receipt : signature(page, entries.slice(at, at + hit.count)))) {
          reuse.push({ at, receipt: hit.receipt });
          at += hit.count;
        } else outgoing.push(entries[at++]);
      }
      return { ...page, pages: chunks.length, entries: outgoing, receipt, reuse: reuse.length ? reuse : undefined };
    }
    if (!page.startCursor) throw new HistoryChanged("Missing timeline cursor");
    cursor = page.startCursor;
  }
}

export async function publishHistory({ agentId, view, resume, batch }: HistoryScope, { paseo, signal, push }: PluginSubscriptionContext<HistoryUpdate>) {
  if (signal.aborted) return;
  let updated = false;
  let invalid = false;
  let fail!: (error: unknown) => void;
  const closed = new Promise<void>((resolve, reject) => {
    fail = reject;
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
  const publish = (row: HistoryUpdate) => {
    if (!signal.aborted) void push(row).catch(fail);
  };
  // Keep the original sequences. One envelope per burst saves radio traffic
  // and lets Paseo compress repeated fields. Never delay a turn boundary.
  let pending: HistoryUpdate[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let characters = 0;
  function flush() {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    if (pending.length) publish(pending.length === 1 ? pending[0] : { type: "batch", batch: pending });
    pending = [];
    characters = 0;
  }
  function send(row: HistoryUpdate) {
    if (batch && view === "cards" && row.type === "timeline" && row.seq !== undefined) {
      pending.push(row);
      characters += row.item?.text?.length ?? 0;
      if (pending.length >= 64 || characters >= 32 * 1024) flush();
      else timer ??= setTimeout(flush, 16);
    } else {
      if (pending.length) flush();
      publish(row);
    }
  }
  const subscription = paseo.agents.ref(agentId).timeline.subscribe(message => {
    if (signal.aborted || message.agentId !== agentId) return;
    const { event } = message;
    const { type } = event;
    if (view === "reader" && (type === "rewind" || type === "replacement" || type === "error" || type === "subscription_restored")) invalid = true;
    if (type === "timeline") {
      if (view === "reader") {
        // The reader is a fixed snapshot. It needs one "new messages"
        // notification until the user refreshes, never the incoming text.
        const { item } = event;
        if (!updated && (item.type === "user_message" || item.type === "assistant_message" ||
            item.type === "error" || (item.type === "tool_call" && item.agentMessage?.event === "message"))) {
          updated = true;
          send({ type: "updated" });
        }
      } else if ("seq" in message) {
        send({ type, seq: message.seq, epoch: message.epoch, timestamp: message.timestamp,
          turnId: event.turnId, item: projectItem(event.item, false, batch) });
      } else send({ type }); // An incomplete sequence makes the index request a fresh page.
    } else if (type === "rewind" || type === "replacement") send({ type, epoch: event.epoch });
    else if (type === "error" || type === "subscription_restored" ||
        (view === "cards" && (type === "turn_started" || type === "turn_completed" ||
          type === "turn_failed" || type === "turn_canceled"))) send({ type });
  });
  // Paseo acknowledges plugin registration before the underlying agent
  // subscription is active. Only this second acknowledgement permits a read.
  void subscription.ready.then(async () => {
    if (signal.aborted || invalid) return;
    if (view !== "reader" || !resume) return send({ type: "ready" });
    try {
      const page = await readerPage(agentId, resume, paseo, () => signal.aborted || invalid);
      if (page) send({ type: "ready", page });
    } catch {
      if (!invalid) send({ type: "error" });
    }
  }, fail);
  try { await closed; } finally {
    if (timer !== undefined) clearTimeout(timer);
    subscription();
  }
}

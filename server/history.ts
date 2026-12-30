import { createHash } from "node:crypto";
import type { PluginHandlerContext, PluginSubscriptionContext } from "@getpaseo/plugin/server";
import {
  appendReaderHints, atDestination, blocksGalleryDetail, checkHistoryPage, collectReaderHint, collectTurnEnd, HistoryChanged,
  readerChanged, readerPassage, READER_LIMIT, READER_PAGES, toolStatus,
  type HistoryPage, type HistoryRequest, type HistoryScope, type HistoryUpdate, type ReaderHint, type ReaderQuestion,
} from "../shared/history.ts";
import { questionPreview } from "../shared/reader-question.ts";

type Item = HistoryPage["entries"][number]["item"];

// A subscription can start between a command's launch and completion.
// The snapshot and the first live events then need the same opaque key,
// even though this subscriber never saw the original sequence number.
function outstandingKey(callId: string): string {
  return "@" + createHash("sha256").update(callId).digest("base64url").slice(0, 12);
}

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
  if (type === "tool_call") {
    const status = toolStatus(item);
    return {
      type, name: item.name, status,
      ...(blocksGalleryDetail(item, status) && { galleryBarrier: true }),
      callId: !compact || agentMessage?.event === "message" ? item.callId : undefined,
      agentMessage: agentMessage && { event: agentMessage.event },
    };
  }
  // The card index uses adjacent sequences, even across rows it doesn't render.
  return { type };
}

export function projectHistory(page: HistoryPage, view: HistoryRequest["view"], cursor?: HistoryRequest["cursor"], compact = false): HistoryPage {
  const reader = view === "reader";
  const entries: HistoryPage["entries"] = [];
  const ends = reader ? new Map<string, number | null>() : undefined;
  const hints: ReaderHint[] = [];
  let { startCursor, hasOlder } = page;
  for (let i = page.entries.length - 1; i >= 0; i--) {
    const { item, seqStart, seqEnd, timestamp, turnId } = page.entries[i];
    if (reader && cursor && seqEnd >= cursor.seq) continue;
    if (ends) {
      collectReaderHint(hints, ends, page.entries[i]);
      collectTurnEnd(ends, page.entries[i]);
    }
    const projected = projectItem(item, reader, compact);
    if (!projected) continue;
    if (compact && !reader && item.type === "tool_call" && item.status === "running" &&
        item.callId && !item.agentMessage) projected.callId = outstandingKey(item.callId);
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
  const status = page.agent?.status;
  const tail = reader && !cursor ? page.entries.at(-1)?.seqEnd : undefined;
  entries.reverse();
  return {
    agentId, epoch, startCursor, hasOlder, reset, gap, staleCursor, entries,
    agent: !reader && page.agent ? { status: page.agent.status } : undefined,
    ...(hints.length && { hints }),
    ...(ends && { ends: [...ends], running: !cursor && (status === "running" || status === "initializing") || undefined,
      through: tail !== entries.at(-1)?.seqEnd ? tail : undefined }),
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
      if (input.questions) return await questionPage(agentId, cursor, readerPages, paseo);
      if (input.find) return await locateBlock(agentId, input.find, cursor, readerPages, paseo);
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

// Use the reader snapshot's upper bound. Never walk the full conversation
// unless the user asks for successive pages of the index.
async function questionPage(agentId: string, cursor: NonNullable<HistoryRequest["cursor"]>,
  budget: number, paseo: PluginHandlerContext["paseo"]): Promise<HistoryPage> {
  const timeline = paseo.agents.ref(agentId).timeline;
  const questions: ReaderQuestion[] = [];
  const { epoch } = cursor;
  for (let pages = 1; ; pages++) {
    const page = await timeline.refetch({ direction: "before", cursor, limit: READER_LIMIT, projection: "projected" });
    checkHistoryPage(page, agentId, cursor);
    for (let i = page.entries.length - 1; i >= 0; i--) {
      const { item, seqEnd, timestamp } = page.entries[i];
      if (seqEnd >= cursor.seq || item.type !== "user_message") continue;
      if (questions.length === 24) return { agentId, epoch, entries: [], pages, questions,
        startCursor: { epoch, seq: questions.at(-1)!.seq }, hasOlder: true };
      questions.push(questionPreview(seqEnd, timestamp, item.text ?? "", item.images?.length));
    }
    if (!page.hasOlder || pages === budget || questions.length >= 24) return {
      agentId, epoch, entries: [], pages, questions, startCursor: page.startCursor, hasOlder: page.hasOlder,
    };
    if (!page.startCursor) throw new HistoryChanged("Missing timeline cursor");
    cursor = page.startCursor;
  }
}

// A jump needs just the intervening prompt boundaries to reconstruct Forward.
// Include the destination in the same response only when both boundaries
// are on the current page. Otherwise use the normal paged reader.
async function locateBlock(agentId: string, find: NonNullable<HistoryRequest["find"]>,
  cursor: NonNullable<HistoryRequest["cursor"]>, budget: number, paseo: PluginHandlerContext["paseo"]): Promise<HistoryPage> {
  const timeline = paseo.agents.ref(agentId).timeline;
  const prompts: number[] = [];
  for (let pages = 1; ; pages++) {
    const page = await timeline.refetch({ direction: "before", cursor, limit: READER_LIMIT, projection: "projected" });
    checkHistoryPage(page, agentId, cursor);
    let found = false;
    let before: number | undefined;
    for (let i = page.entries.length - 1; i >= 0; i--) {
      const row = page.entries[i];
      if (row.seqEnd >= cursor.seq) continue;
      if (atDestination(row, find)) { found = true; break; }
      if (row.item.type === "user_message") {
        before = row.seqEnd;
        prompts.push(before);
      }
      if ("prompt" in find && row.seqEnd < find.prompt) {
        return { agentId, epoch: page.epoch, entries: [], startCursor: null, hasOlder: false, pages, route: { prompts, found } };
      }
    }
    if (found && before !== undefined) {
      const block = projectHistory(page, "reader", { epoch: page.epoch, seq: before });
      if (block.entries[0]?.item.type === "user_message") return { ...block, pages, route: { prompts, found } };
    }
    if (found || !page.hasOlder || pages === budget) return {
      agentId, epoch: page.epoch, entries: [], hasOlder: page.hasOlder, startCursor: page.startCursor, pages, route: { prompts, found },
    };
    if (!page.startCursor) throw new HistoryChanged("Missing timeline cursor");
    cursor = page.startCursor;
  }
}

async function singlePage({ agentId, view, receipt, readerPages, find, questions, ...options }: HistoryRequest, paseo: PluginHandlerContext["paseo"]) {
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
  const hints: ReaderHint[] = [];
  const ends = new Map<string, number | null>();
  let running: boolean | undefined, through: number | undefined;
  let size = 0;
  for (;;) {
    const page = await singlePage({ agentId, view: "reader", direction: cursor ? "before" : "tail",
      cursor, limit: READER_LIMIT }, paseo);
    if (cancelled()) return;
    if (!chunks.length) { running = page.running; through = page.through; }
    appendReaderHints(hints, ends, page.hints);
    for (const [id, seq] of page.ends ?? []) if (!ends.has(id)) ends.set(id, seq);
    chunks.push(page.entries);
    for (const { item } of page.entries) size += item.text?.length ?? item.agentMessage?.text?.length ?? item.message?.length ?? 0;
    if (page.entries[0]?.item.type === "user_message" || !page.hasOlder ||
        chunks.length === maxPages || size >= 128 * 1024) {
      const entries = chunks.reverse().flat();
      // The usual single-turn opening needs no extra metadata. Its last
      // visible assistant/tool already identifies the outcome on the client.
      page.running = running;
      page.through = through;
      page.hints = hints.length ? hints : undefined;
      page.ends = [...ends];
      if (known && !hints.some(hint => hint.kind === "failure") && entries[0]?.item.type === "user_message" && ends.size <= 1) {
        const tail = entries.findLast(row => row.item.type === "assistant_message" || row.item.type === "tool_call" || row.item.type === "error");
        if (tail?.item.type !== "assistant_message" || ends.values().next().value === tail.seqEnd) page.ends = undefined;
      }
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
  // Until the first turn boundary, a call from the opening snapshot can
  // finish after any amount of text. Keep its opaque key across messages.
  let trackCalls: boolean | undefined;
  const activeTools = new Map<string, string>();
  function liveItem(item: Item, seq: number) {
    const row = projectItem(item, false, batch);
    if (!batch || !row) return row;
    if (trackCalls === undefined && row.type !== "user_message") {
      if (item.callId && !item.agentMessage) row.callId = outstandingKey(item.callId);
      return row;
    }
    if (item.agentMessage?.event === "message") {
      trackCalls = true;
    } else if (row.type !== "tool_call" && row.type !== "reasoning") {
      trackCalls = row.type === "assistant_message" && !!row.text?.includes("![");
    } else if (item.callId && !item.agentMessage) {
      // For turns observed from the start, only a gallery or an agent
      // delivery needs a key. Bound the number of simultaneous calls.
      if (trackCalls && item.status === "running" && !activeTools.has(item.callId) && activeTools.size < 100) {
        activeTools.set(item.callId, String(seq));
      }
      row.callId = activeTools.get(item.callId);
      if (item.status !== "running") activeTools.delete(item.callId);
    }
    return row;
  }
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
      if (row.type !== "timeline" && row.type !== "ready") {
        activeTools.clear();
        trackCalls = row.type.startsWith("turn_") ? false : undefined;
      }
      publish(row);
    }
  }
  const subscription = paseo.agents.ref(agentId).timeline.subscribe(message => {
    if (signal.aborted || message.agentId !== agentId) return;
    const { event } = message;
    const { type } = event;
    if (view === "reader" && (type === "rewind" || type === "replacement" || type === "error" || type === "subscription_restored")) invalid = true;
    // Send one notification per snapshot, never the incoming text.
    if (view === "reader" && !updated && readerChanged(event)) {
      updated = true;
      send({ type: "updated" });
    } else if (type === "timeline" && view === "cards") {
      if ("seq" in message && message.seq !== undefined) {
        send({ type, seq: message.seq, epoch: message.epoch, timestamp: message.timestamp,
          turnId: event.turnId, item: liveItem(event.item, message.seq) });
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

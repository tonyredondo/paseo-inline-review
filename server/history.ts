import type { PluginHandlerContext, PluginSubscriptionContext } from "@getpaseo/plugin/server";
import type { HistoryPage, HistoryRequest, HistoryScope, HistoryUpdate } from "../shared/history.ts";

type Item = HistoryPage["entries"][number]["item"];

function projectItem(item: Item, reader: boolean): Item | undefined {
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
    type, name: item.name, callId: item.callId, status,
    agentMessage: agentMessage && { event: agentMessage.event },
  };
  // The card index uses adjacent sequences, even across rows it doesn't render.
  return { type };
}

export function projectHistory(page: HistoryPage, view: HistoryRequest["view"], cursor?: HistoryRequest["cursor"]): HistoryPage {
  const reader = view === "reader";
  const entries: HistoryPage["entries"] = [];
  for (let i = page.entries.length - 1; i >= 0; i--) {
    const { item, seqStart, seqEnd, timestamp, turnId } = page.entries[i];
    if (reader && cursor && seqEnd >= cursor.seq) continue;
    const projected = projectItem(item, reader);
    if (!projected) continue;
    entries.push(reader ? { seqEnd, timestamp, item: projected } : { seqStart, seqEnd, timestamp, turnId, item: projected });
    if (reader && item.type === "user_message") break;
  }
  // Keep the original cursor even when this page consisted entirely of tools.
  const { agentId, epoch, startCursor, hasOlder, reset, gap, staleCursor } = page;
  return {
    agentId, epoch, startCursor, hasOlder, reset, gap, staleCursor, entries: entries.reverse(),
    agent: !reader && page.agent ? { status: page.agent.status } : undefined,
  };
}

export async function historyPage({ agentId, view, ...options }: HistoryRequest, { paseo }: PluginHandlerContext) {
  const page = await paseo.agents.ref(agentId).timeline.refetch({ ...options, projection: "projected" });
  if (page.agentId !== agentId) throw new Error("Timeline agent changed");
  return projectHistory(page, view, options.cursor);
}

export async function publishHistory({ agentId, view }: HistoryScope, { paseo, signal, push }: PluginSubscriptionContext<HistoryUpdate>) {
  if (signal.aborted) return;
  let updated = false;
  let fail!: (error: unknown) => void;
  const closed = new Promise<void>((resolve, reject) => {
    fail = reject;
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
  const send = (row: HistoryUpdate) => {
    if (!signal.aborted) void push(row).catch(fail);
  };
  const subscription = paseo.agents.ref(agentId).timeline.subscribe(message => {
    if (signal.aborted || message.agentId !== agentId) return;
    const { event } = message;
    const { type } = event;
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
          turnId: event.turnId, item: projectItem(event.item, false) });
      } else send({ type }); // An incomplete sequence makes the index request a fresh page.
    } else if (type === "rewind" || type === "replacement") send({ type, epoch: event.epoch });
    else if (type === "error" || type === "subscription_restored" ||
        (view === "cards" && (type === "turn_started" || type === "turn_completed" ||
          type === "turn_failed" || type === "turn_canceled"))) send({ type });
  });
  // Paseo acknowledges plugin registration before the underlying agent
  // subscription is active. Only this second acknowledgement permits a read.
  void subscription.ready.then(() => send({ type: "ready" }), fail);
  try { await closed; } finally { subscription(); }
}

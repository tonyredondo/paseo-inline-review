import { defineRpc, defineSubscription, type SubscriptionEvent } from "@getpaseo/plugin";
import { z } from "zod";
import { completedSourceKey, visibleReplyText } from "./assistant.ts";

const cursor = z.object({ epoch: z.string(), seq: z.number() });
const optionalText = z.string().optional();
const receipt = z.string().length(43);
export const READER_PAGES = 12;
export const READER_LIMIT = 200;
const pageCount = z.number().int().min(1).max(READER_PAGES);
// Seek by identity only. Never send the user's comment or its quoted text.
const destination = z.union([
  z.object({ prompt: z.number().int() }),
  z.object({ messageId: z.string().min(1) }),
  z.object({ sourceKey: z.string().min(1) }),
]);
export type ReaderDestination = z.output<typeof destination>;
const entry = z.object({
  seqStart: z.number().optional(), seqEnd: z.number(), timestamp: optionalText, turnId: optionalText,
  item: z.object({
    type: z.string(), text: optionalText, messageId: optionalText, clientMessageId: optionalText,
    images: z.array(z.object({ path: z.string(), fileName: z.string() })).optional(),
    message: optionalText, callId: optionalText, name: optionalText, status: optionalText,
    agentMessage: z.object({
      event: z.string(), text: optionalText,
      sender: z.object({ id: z.string(), title: optionalText, serverId: optionalText }).optional(),
    }).optional(),
  }),
});

export const historyPageRpc = defineRpc({
  name: "review.history-page",
  input: z.object({
    agentId: z.string().min(1), view: z.enum(["cards", "reader"]),
    direction: z.enum(["tail", "before"]), cursor: cursor.optional(),
    limit: z.number().int().min(1).max(200), wholeTurns: z.boolean().optional(),
    receipt: z.boolean().optional(), readerPages: pageCount.optional(),
    find: destination.optional(),
  }),
  output: z.object({
    agentId: z.string(), epoch: z.string(), startCursor: cursor.nullable(), hasOlder: z.boolean(),
    reset: z.boolean().optional(), gap: z.boolean().optional(), staleCursor: z.boolean().optional(),
    agent: z.object({ status: optionalText }).nullish(), entries: z.array(entry),
    receipt: receipt.optional(), pages: pageCount.optional(),
    route: z.object({ prompts: z.array(z.number()), found: z.boolean() }).optional(),
    ends: z.array(z.tuple([z.string(), z.number().nullable()])).optional(),
    running: z.boolean().optional(), through: z.number().optional(),
  }),
});

export type HistoryPage = z.output<typeof historyPageRpc.output>;
export type HistoryRequest = z.output<typeof historyPageRpc.input>;

// A turn may finish after the final text has already arrived. The reader
// needs to recheck the result even when no further message is appended.
export function readerChanged({ type, item }: {
  type: string; item?: { type: string; agentMessage?: { event: string } | null };
}) {
  return type === "updated" || type === "turn_completed" || type === "turn_failed" || type === "turn_canceled" ||
    (type === "timeline" && (item?.type === "user_message" || item?.type === "assistant_message" ||
      item?.type === "error" || (item?.type === "tool_call" && item.agentMessage?.event === "message")));
}

type ReaderEvent = { seqEnd: number; timestamp?: string; turnId?: string;
  item: { type: string; messageId?: string; text?: string } };

export function atDestination({ item, timestamp, seqEnd }: ReaderEvent, target: ReaderDestination) {
  if ("prompt" in target) return item.type === "user_message" && seqEnd === target.prompt;
  if (item.type !== "assistant_message") return false;
  if ("messageId" in target) return item.messageId === target.messageId;
  return completedSourceKey(Date.parse(timestamp ?? ""), visibleReplyText(item.text ?? "")) === target.sourceKey;
}

// Visit newest first. As in the chat, a tool after the last answer rules
// it out, even when the tool is filtered from the wire or in a later page.
// Anonymous turns share the enclosing user block.
export function collectTurnEnd(ends: Map<string, number | null>, { item, turnId, seqEnd }: ReaderEvent) {
  const key = turnId || "";
  if (ends.has(key)) return;
  if (item.type === "tool_call" || item.type === "error") ends.set(key, null);
  else if (item.type === "assistant_message" && visibleReplyText(item.text ?? "")) ends.set(key, seqEnd);
}

// Only the common reader fields can cross from the chat index. A delivery
// or error between these rows will make the daemon send the full passage.
export function readerPassage(entries: HistoryPage["entries"]) {
  const rows: HistoryPage["entries"] = [];
  for (let i = entries.length - 1; i >= 0; i--) {
    const { seqEnd, timestamp, item: { type, text, messageId, images } } = entries[i];
    if (type !== "assistant_message" && type !== "user_message") continue;
    rows.push({ seqEnd, timestamp, item: { type, text, messageId, images } });
    if (type === "user_message") break;
  }
  return rows.reverse();
}

const resume = z.array(z.object({
  seq: z.number(), count: z.number().int().min(1).max(READER_LIMIT * READER_PAGES), receipt,
})).max(READER_PAGES);
const firstPage = historyPageRpc.output.extend({
  pages: pageCount,
  reuse: z.array(z.object({ at: z.number().int().nonnegative(), receipt })).optional(),
});
const change = z.object({
  type: z.string(), seq: z.number().optional(), epoch: optionalText, timestamp: optionalText,
  turnId: optionalText, item: entry.shape.item.optional(),
});
export const historyUpdates = defineSubscription({
  name: "review.history-updates",
  input: historyPageRpc.input.pick({ agentId: true, view: true }).extend({
    resume: resume.optional(), batch: z.boolean().optional(),
  }),
  event: change.extend({ page: firstPage.optional(), batch: z.array(change).optional() }),
});
export type HistoryUpdate = SubscriptionEvent<typeof historyUpdates>;
export type HistoryScope = z.output<typeof historyUpdates.input>;

// Unlike a transport error, retrying this exact cursor can never recover.
export class HistoryChanged extends Error {}

export function checkHistoryPage(page: Pick<HistoryPage, "epoch" | "agentId" | "gap" | "staleCursor" | "reset" | "startCursor">,
  agentId: string, cursor?: HistoryRequest["cursor"]) {
  const next = page.startCursor;
  if (page.agentId !== agentId || page.gap || page.staleCursor ||
      (cursor && (page.reset || page.epoch !== cursor.epoch)) ||
      (next && (next.epoch !== page.epoch || (cursor && next.seq >= cursor.seq)))) {
    throw new HistoryChanged("Timeline changed during reading");
  }
}

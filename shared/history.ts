import { defineRpc, defineSubscription, type SubscriptionEvent } from "@getpaseo/plugin";
import { z } from "zod";

const cursor = z.object({ epoch: z.string(), seq: z.number() });
const optionalText = z.string().optional();
const receipt = z.string().length(43);
export const READER_PAGES = 12;
export const READER_LIMIT = 200;
const pageCount = z.number().int().min(1).max(READER_PAGES);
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
  }),
  output: z.object({
    agentId: z.string(), epoch: z.string(), startCursor: cursor.nullable(), hasOlder: z.boolean(),
    reset: z.boolean().optional(), gap: z.boolean().optional(), staleCursor: z.boolean().optional(),
    agent: z.object({ status: optionalText }).nullish(), entries: z.array(entry),
    receipt: receipt.optional(), pages: pageCount.optional(),
  }),
});

export type HistoryPage = z.output<typeof historyPageRpc.output>;
export type HistoryRequest = z.output<typeof historyPageRpc.input>;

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

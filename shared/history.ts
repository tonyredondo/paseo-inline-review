import { defineRpc, defineSubscription, type SubscriptionEvent } from "@getpaseo/plugin";
import { z } from "zod";

const cursor = z.object({ epoch: z.string(), seq: z.number() });
const optionalText = z.string().optional();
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
  }),
  output: z.object({
    agentId: z.string(), epoch: z.string(), startCursor: cursor.nullable(), hasOlder: z.boolean(),
    reset: z.boolean().optional(), gap: z.boolean().optional(), staleCursor: z.boolean().optional(),
    agent: z.object({ status: optionalText }).nullish(), entries: z.array(entry),
  }),
});

export type HistoryPage = z.output<typeof historyPageRpc.output>;
export type HistoryRequest = z.output<typeof historyPageRpc.input>;

export const historyUpdates = defineSubscription({
  name: "review.history-updates",
  input: historyPageRpc.input.pick({ agentId: true, view: true }),
  event: z.object({
    type: z.string(), seq: z.number().optional(), epoch: optionalText, timestamp: optionalText,
    turnId: optionalText, item: entry.shape.item.optional(),
  }),
});
export type HistoryUpdate = SubscriptionEvent<typeof historyUpdates>;
export type HistoryScope = z.output<typeof historyUpdates.input>;

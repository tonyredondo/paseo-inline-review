import { formatReview, type ReviewComment } from "../shared/review.ts";
import { getCommentsForAgent, markCommentsSent, persistAgentNow } from "./review-store.ts";

type Delivery = "queue" | "interrupt";
type Send = (message: string, options: { activeTurnBehavior: Delivery }) => Promise<void>;
type SendResult = "empty" | "busy" | "failed" | "sent" | "unsaved";

const sending = new Set<string>();
const listeners = new Set<() => void>();

export function subscribeSending(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function isSending(agentId: string) {
  return sending.has(agentId);
}

export function composeReview(comments: readonly ReviewComment[], note: string) {
  return [note.trim(), formatReview(comments)].filter(Boolean).join("\n\n");
}

/** Pills, panel buttons and shortcuts share one send and the exact versions it included. */
export async function sendReview(
  agentId: string,
  send: Send,
  note = "",
  behavior: Delivery = "queue",
): Promise<SendResult> {
  if (sending.has(agentId)) return "busy";
  const pending = getCommentsForAgent(agentId).filter(item => item.status === "pending");
  const message = composeReview(pending, note);
  if (!message) return "empty";
  sending.add(agentId);
  for (const listener of listeners) listener();
  try {
    try {
      await send(message, { activeTurnBehavior: behavior });
    } catch {
      return "failed";
    }
    if (pending.length) {
      markCommentsSent(pending);
      try {
        await persistAgentNow(agentId);
      } catch {
        return "unsaved";
      }
    }
    return "sent";
  } finally {
    sending.delete(agentId);
    for (const listener of listeners) listener();
  }
}

import type { PluginComposer } from "@getpaseo/plugin/client";
import { formatReview, type ReviewComment } from "../shared/review.ts";
import { getCommentsForAgent, markCommentsSent, persistAgentNow } from "./review-store.ts";
import { readStatus } from "./review-sync.ts";

type Delivery = "queue" | "interrupt";
type Send = (message: string, options: { activeTurnBehavior: Delivery }) => Promise<void>;
type SendResult = "empty" | "busy" | "stale" | "failed" | "sent" | "unsaved";

const sending = new Set<string>();
const listeners = new Set<() => void>();

export function subscribeSending(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function isSending(agentId: string) {
  return sending.has(agentId);
}

function composeReview(comments: readonly ReviewComment[], note: string) {
  return [note.trim(), formatReview(comments)].filter(Boolean).join("\n\n");
}

/** Focusing may open another tab while a remote edit or deletion is arriving. */
export async function insertReview(
  agentId: string,
  composer: Pick<PluginComposer, "prompt" | "focus" | "insertText">,
  note: string,
) {
  const comments = getCommentsForAgent(agentId);
  const prompt = composer.prompt;
  const end = prompt.length;
  await composer.focus({ selection: { start: end, end } });
  if (readStatus(agentId) !== "ready" || getCommentsForAgent(agentId) !== comments ||
      isSending(agentId) || composer.prompt !== prompt) return false;
  const message = composeReview(comments, note);
  if (!message) return false;
  composer.insertText((end ? "\n\n" : "") + message);
  return true;
}

/** Pills, panel buttons and shortcuts share one send and the exact versions it included. */
export async function sendReview(
  agentId: string,
  send: Send,
  note = "",
  behavior: Delivery = "queue",
): Promise<SendResult> {
  if (sending.has(agentId)) return "busy";
  if (readStatus(agentId) !== "ready") return "stale";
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

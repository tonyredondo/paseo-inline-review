import type { PluginComposer } from "@getpaseo/plugin/client";
import { formatReview, type ReviewComment } from "../shared/review.ts";
import { getCommentsForAgent, markCommentsSent, persistAgentNow } from "./review-store.ts";
import { readStatus } from "./review-sync.ts";

type Delivery = "queue" | "interrupt";
type Send = (message: string, options: { activeTurnBehavior: Delivery }) => Promise<void>;
type SendResult = "empty" | "busy" | "stale" | "failed" | "sent" | "unsaved";

const busyAgents = new Set<string>();
const listeners = new Set<() => void>();

export function subscribeReviewBusy(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function isReviewBusy(agentId: string) {
  return busyAgents.has(agentId);
}

function setBusy(agentId: string, busy: boolean) {
  if (busy) busyAgents.add(agentId);
  else busyAgents.delete(agentId);
  for (const listener of listeners) listener();
}

function composeReview(comments: readonly ReviewComment[], note: string) {
  return [note.trim(), formatReview(comments)].filter(Boolean).join("\n\n");
}

/** Focusing may open another tab while a remote edit or deletion is arriving. */
export async function insertReview(
  agentId: string,
  getComposer: () => Pick<PluginComposer, "prompt" | "focus" | "insertText"> | undefined,
  note: string,
) {
  if (isReviewBusy(agentId) || readStatus(agentId) !== "ready") return false;
  const composer = getComposer();
  if (!composer) return false;
  const comments = getCommentsForAgent(agentId);
  const message = composeReview(comments, note);
  if (!message) return false;
  const prompt = composer.prompt;
  const end = prompt.length;
  setBusy(agentId, true);
  try {
    await composer.focus({ selection: { start: end, end } });
    // Paseo returns a snapshot. Read the same agent again after tab navigation.
    const current = getComposer();
    if (!current || current.prompt !== prompt || readStatus(agentId) !== "ready" ||
        getCommentsForAgent(agentId) !== comments) return false;
    current.insertText((end ? "\n\n" : "") + message);
    return true;
  } finally {
    setBusy(agentId, false);
  }
}

/** Pills, panel buttons and shortcuts share one send and the exact versions it included. */
export async function sendReview(
  agentId: string,
  send: Send,
  note = "",
  behavior: Delivery = "queue",
): Promise<SendResult> {
  if (isReviewBusy(agentId)) return "busy";
  if (readStatus(agentId) !== "ready") return "stale";
  const pending = getCommentsForAgent(agentId).filter(item => item.status === "pending");
  const message = composeReview(pending, note);
  if (!message) return "empty";
  setBusy(agentId, true);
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
    setBusy(agentId, false);
  }
}

import { reviewCommentQuote, type ParsedReview, type ReviewComment } from "../shared/review.ts";
import type { ReaderRow } from "./resume-history.ts";

// A review block ends at the next user prompt. Never treat a progress note,
// a peer's message, or a provider notice as a response to the review.
export function followup(messages: ReaderRow[]) {
  return messages.find(row => row.kind === "reply" && row.result &&
    (row.messageId != null || !row.text.startsWith("[System Error] ")));
}

// Sent messages contain no record IDs. Only offer the explicit action on
// one exact, unambiguous record. Never rebuild a purged note from the chat.
export function reviewMatches(entries: ParsedReview["entries"], comments: readonly ReviewComment[], sentAt = Infinity) {
  const match = new Map<string, ReviewComment | undefined>();
  const key = (quote: string, text: string) => JSON.stringify([quote, text]);
  const keys = entries.map(({ quote, comment }) => key(quote, comment));
  const eligible = new Set(keys);
  const bodies = new Set(entries.map(entry => entry.comment));
  for (const comment of comments) {
    const body = comment.text.trim();
    // An identical comment created after this prompt belongs to a later
    // review. Check the cheap fields before formatting long quotes.
    if (!bodies.has(body) || !(Date.parse(comment.createdAt) <= sentAt)) continue;
    const id = key(reviewCommentQuote(comment), body);
    if (eligible.has(id)) match.set(id, match.has(id) ? undefined : comment);
  }
  if (eligible.size < keys.length) {
    const seen = new Set<string>();
    for (const id of keys) {
      if (seen.has(id)) match.delete(id);
      seen.add(id);
    }
  }
  return keys.map(id => match.get(id));
}

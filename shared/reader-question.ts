import type { ReaderQuestion } from "./history.ts";
import { parseReviewMessage } from "./review.ts";

// Bound the text before putting it on the wire. An index is a list of
// questions, never the replies, entire reviews or embedded screenshot data.
export function questionPreview(seq: number, timestamp: string | undefined, text: string, photos?: number): ReaderQuestion {
  const review = text.includes("Review:") ? parseReviewMessage(text) : undefined;
  const comments = review?.entries.length || undefined;
  const label = comments ? review!.note || review!.entries[0].comment : text;
  const clean = label.slice(0, 512).replace(/data:image\/[^\s)]+/gi, "").trim().replace(/\s+/g, " ");
  const preview = clean.length > 156 ? clean.slice(0, 155).replace(/[\uD800-\uDBFF]$/, "") + "…" : clean;
  return { seq, timestamp, preview, photos: photos || undefined, comments };
}

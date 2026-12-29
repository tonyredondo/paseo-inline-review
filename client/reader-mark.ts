import { z } from "zod";
import { hashText } from "../shared/assistant.ts";
import type { ReaderRow } from "./resume-history.ts";

export const markSchema = () => z.object({
  host: z.string(), agent: z.string(), epoch: z.string(), prompt: z.number(), seq: z.number(),
  paragraph: z.number().int().nonnegative(), length: z.number().int().nonnegative(),
  fingerprint: z.string(), time: z.number(), through: z.number(),
});
export type ReadingMark = z.output<ReturnType<typeof markSchema>>;

function fingerprint(row: ReaderRow, length: number) {
  return hashText([row.kind, row.timestamp, row.messageId, hashText(row.text.slice(0, length))].join("/"));
}

export function readingMark(
  host: string, agent: string, epoch: string, prompt: ReaderRow, row: ReaderRow, paragraph: number, through = row.seq,
): ReadingMark {
  const length = row.text.length;
  return { host, agent, epoch, prompt: prompt.seq, seq: row.seq, paragraph, through, length,
    fingerprint: fingerprint(row, length), time: Date.now() };
}

export function updateMarks(marks: ReadingMark[], mark: ReadingMark) {
  const first = marks[0];
  if (first?.host === mark.host && first.agent === mark.agent && first.epoch === mark.epoch &&
      first.prompt === mark.prompt && first.seq === mark.seq && first.paragraph === mark.paragraph &&
      first.through === mark.through && first.fingerprint === mark.fingerprint) return marks;
  return [mark, ...marks.filter(v => v.agent !== mark.agent || v.host !== mark.host).slice(0, 31)];
}

export function resumeOffer(marks: ReadingMark[], host: string, agent: string, epoch: string, rows: ReaderRow[]) {
  const mark = marks.find(v => v.agent === agent && v.host === host && v.epoch === epoch);
  if (!mark || !rows.length || mark.prompt > rows[0].seq) return;
  // Counts belong to a single block. Don't fetch other blocks just to count.
  if (mark.prompt < rows[0].seq) return { mark };
  // A streaming reply can grow and advance its projected sequence. Match
  // the original prefix, never a later message containing the same quote.
  const saved = rows.find(row => row.seq >= mark.seq);
  if (!saved || (saved.seq !== mark.seq && (saved.kind !== "reply" || !saved.messageId)) ||
      fingerprint(saved, mark.length) !== mark.fingerprint) return;
  let count = 0;
  const through = Math.max(mark.through, saved.seq);
  for (let i = rows.length - 1; i >= 0 && rows[i].seq > through; i--) count++;
  return { mark: saved.seq === mark.seq ? mark : { ...mark, seq: saved.seq }, count };
}

// Pixel offsets are only meaningful inside this panel. Never persist them
// across devices, window sizes or reloads.
export type ReadingPoint = ReadingMark & { inset?: number };
export function positionForView(point: ReadingPoint, visible: ReaderRow[]): ReadingPoint | undefined {
  const prompt = visible[0];
  if (prompt?.seq !== point.prompt || visible.length < 2) return;
  const nearest = visible.find(row => row.seq >= point.seq) ?? visible[visible.length - 1];
  if (nearest.seq === point.seq) return point;
  return readingMark(point.host, point.agent, point.epoch, prompt, nearest, 0, point.through);
}

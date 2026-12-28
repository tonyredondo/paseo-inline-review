import type { UserImageResult } from "../shared/review.ts";
import { checkHistoryPage, READER_LIMIT, READER_PAGES } from "../shared/history.ts";
import { visibleReplyText } from "./turn-final-store.ts";

type Cursor = { epoch: string; seq: number };
type Sender = { id: string; title?: string; serverId?: string };
type Entry = {
  seqEnd: number;
  timestamp?: string;
  item: {
    type: string;
    text?: string;
    message?: string;
    messageId?: string;
    images?: readonly { path: string; fileName: string }[];
    status?: string;
    agentMessage?: { event: string; sender?: Sender; text?: string };
  };
};
export type HistorySource = {
  refetch(input: { direction: "tail" | "before"; cursor?: Cursor; projection: "projected"; limit: number }): Promise<{
    agentId: string; epoch: string; hasOlder: boolean; startCursor: Cursor | null;
    reset?: boolean; gap?: boolean; staleCursor?: boolean; entries: Entry[]; pages?: number;
  }>;
};

export type ReaderRow = {
  seq: number;
  timestamp?: string;
  text: string;
  kind: "user" | "reply" | "peer" | "error";
  images?: UserImageResult["images"];
  messageId?: string;
  sender?: Sender;
};
export type SearchResult =
  | { kind: "empty" | "older" | "cancelled" }
  | { kind: "ready"; epoch: string; rows: ReaderRow[] };

function message({ seqEnd: seq, timestamp, item }: Entry): ReaderRow | null {
  if (item.type === "user_message") return {
    seq, timestamp, kind: "user", messageId: item.messageId, text: item.text ?? "",
    images: item.images?.map(image => ({ path: image.path, alt: image.fileName || "Image" })),
  };
  if (item.type === "assistant_message") {
    const text = visibleReplyText(item.text ?? "");
    return text ? { seq, timestamp, kind: "reply", text, messageId: item.messageId } : null;
  }
  if (item.type === "tool_call" && item.status === "completed" && item.agentMessage?.event === "message") {
    const { sender, text } = item.agentMessage;
    if (sender && text !== undefined) return { seq, timestamp, kind: "peer", text, sender };
  }
  if (item.type === "error" && item.message) return { seq, timestamp, kind: "error", text: item.message };
  return null;
}

/**
 * One search belongs to one open panel and one host-bound timeline handle.
 * Walk backwards until a real user row, retaining no tool output or reasoning.
 * Long gaps require an explicit continuation instead of unbounded background RPCs.
 */
export function createResumeSearch(timeline: HistorySource, agentId: string) {
  const rows: ReaderRow[] = [];
  let cursor: Cursor | undefined;
  let cancelled = false;
  async function read(): Promise<SearchResult> {
    let remaining = READER_PAGES;
    while (remaining > 0) {
      if (cancelled) return { kind: "cancelled" };
      const page = await timeline.refetch({
        direction: cursor ? "before" : "tail", cursor, limit: READER_LIMIT, projection: "projected",
      });
      if (cancelled) return { kind: "cancelled" };
      checkHistoryPage(page, agentId, cursor);
      remaining -= page.pages ?? 1;
      const next = page.startCursor;
      for (let i = page.entries.length - 1; i >= 0; i--) {
        const entry = page.entries[i];
        if (cursor && entry.seqEnd >= cursor.seq) continue;
        const row = message(entry);
        if (!row) continue;
        rows.push(row);
        if (row.kind === "user") return { kind: "ready", epoch: page.epoch, rows: rows.reverse() };
      }
      if (!page.hasOlder) return { kind: "empty" };
      if (!next) throw new Error("Missing timeline cursor");
      cursor = next;
    }
    return { kind: "older" };
  }
  return { read, cancel() { cancelled = true; } };
}

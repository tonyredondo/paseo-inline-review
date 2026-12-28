import type { UserImageResult } from "../shared/review.ts";
import { checkHistoryPage, HistoryChanged, READER_LIMIT, READER_PAGES } from "../shared/history.ts";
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
  refetch(input: { direction: "tail" | "before"; cursor?: Cursor; projection: "projected"; limit: number; readerPages?: number }): Promise<{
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
// Only numeric boundaries and the timeline epoch survive eviction. "until"
// is exclusive, so a new prompt cannot make Forward skip a visited block.
export type ReaderPosition = Cursor & { until: number; next?: ReaderPosition };
export type ReaderDirection = "previous" | "next";
type Block = { kind: "ready"; epoch: string; rows: ReaderRow[]; position: ReaderPosition; hasPrevious: boolean };
export type SearchResult = { kind: "empty" | "older" | "cancelled" } | Block;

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
export function createResumeSearch(timeline: HistorySource, agentId: string, restore?: ReaderPosition) {
  let position = restore;
  let firstPrompt: number | undefined;
  let cancelled = false, reading = false;
  let pending: ReturnType<typeof start> | undefined;
  const recent = new Map<number, Block>();
  function start(direction?: ReaderDirection) {
    const target = direction === "previous" ? undefined : direction === "next" ? position?.next : restore;
    const next = direction === "previous" ? position : target?.next;
    const cursor = target ? { epoch: target.epoch, seq: target.until }
      : next ? { epoch: next.epoch, seq: next.seq } : undefined;
    return { direction, cursor, until: cursor?.seq, next, target, rows: [] as ReaderRow[] };
  }
  // Keep the last few small blocks in this panel only. Never cache mounted
  // cells, editors or image data. Large reports can be read by cursor again.
  function remember(block: Block) {
    if (!recent.delete(block.position.until)) {
      let size = 0;
      for (const row of block.rows) {
        size += row.text.length + (row.sender?.title?.length ?? 0);
        if (row.images) for (const image of row.images) size += image.path.length + image.alt.length;
        if (size > 128 * 1024) return;
      }
    }
    recent.set(block.position.until, block);
    if (recent.size > 4) recent.delete(recent.keys().next().value!);
  }
  async function scan(request: ReturnType<typeof start>): Promise<SearchResult> {
    const { rows, target, until, next } = request;
    const cached = until === undefined ? undefined : recent.get(until);
    if (cached) return cached;
    let remaining = READER_PAGES;
    while (remaining > 0) {
      if (cancelled) return { kind: "cancelled" };
      const { cursor } = request;
      const page = await timeline.refetch({
        direction: cursor ? "before" : "tail", cursor, limit: READER_LIMIT, projection: "projected",
        ...(cursor && { readerPages: remaining }),
      });
      if (cancelled) return { kind: "cancelled" };
      checkHistoryPage(page, agentId, cursor);
      remaining -= page.pages ?? 1;
      for (let i = page.entries.length - 1; i >= 0; i--) {
        const entry = page.entries[i];
        if (cursor && entry.seqEnd >= cursor.seq) continue;
        const row = message(entry);
        if (!row) continue;
        rows.push(row);
        if (row.kind === "user") {
          if (target && target.seq !== row.seq) throw new HistoryChanged("Reader prompt changed");
          const epoch = page.epoch;
          // Older daemons keep the untrimmed page cursor even when the
          // previous user message was filtered out of the same page.
          let hasPrevious = page.hasOlder || (i === 0 && (page.startCursor?.seq ?? row.seq) < row.seq);
          for (let j = i - 1; !hasPrevious && j >= 0; j--) hasPrevious = page.entries[j].item.type === "user_message";
          const location = target ?? { epoch, seq: row.seq, until: until ?? rows[0].seq + 1, next };
          return { kind: "ready", epoch, rows: rows.reverse(), hasPrevious, position: location };
        }
      }
      if (!page.hasOlder) {
        if (target) throw new HistoryChanged("Missing reader prompt");
        firstPrompt = next?.seq;
        return { kind: "empty" };
      }
      if (!page.startCursor) throw new HistoryChanged("Missing timeline cursor");
      request.cursor = page.startCursor;
    }
    return { kind: "older" };
  }
  async function read(direction?: ReaderDirection): Promise<SearchResult> {
    if (cancelled || reading || (direction === "next" && !position?.next) ||
        (direction === "previous" && !position)) return { kind: "cancelled" };
    reading = true;
    try {
      if (!pending || (direction && direction !== pending.direction)) pending = start(direction);
      const result = await scan(pending);
      if (cancelled) return { kind: "cancelled" };
      if (result.kind !== "older") pending = undefined;
      if (result.kind === "ready") {
        position = result.position;
        remember(result);
        if (firstPrompt === position.seq && result.hasPrevious) return { ...result, hasPrevious: false };
      }
      return result;
    } finally { reading = false; }
  }
  return { read, cancel() { cancelled = true; recent.clear(); pending = undefined; } };
}

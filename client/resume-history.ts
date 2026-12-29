import type { UserImageResult } from "../shared/review.ts";
import {
  appendReaderHints, atDestination, checkHistoryPage, collectReaderHint, collectTurnEnd, HistoryChanged, READER_LIMIT, READER_PAGES, reviewPromptKey,
  type HistoryPage, type ReaderDestination, type ReaderHint,
} from "../shared/history.ts";
import { completedSourceKey, visibleReplyText } from "../shared/assistant.ts";

type Cursor = { epoch: string; seq: number };
type Sender = { id: string; title?: string; serverId?: string };
type Entry = {
  seqEnd: number;
  turnId?: string;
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
  refetch(input: { direction: "tail" | "before"; cursor?: Cursor; projection: "projected"; limit: number;
    readerPages?: number; find?: ReaderDestination; questions?: boolean }): Promise<{
    agentId: string; epoch: string; hasOlder: boolean; startCursor: Cursor | null;
    reset?: boolean; gap?: boolean; staleCursor?: boolean; entries: Entry[]; pages?: number;
    hints?: HistoryPage["hints"]; questions?: HistoryPage["questions"];
    ends?: HistoryPage["ends"]; running?: boolean; through?: number; agent?: HistoryPage["agent"]; route?: HistoryPage["route"];
  }>;
};

export type ReaderRow = {
  seq: number;
  timestamp?: string;
  text: string;
  kind: "user" | "reply" | "peer" | "error" | "failure";
  photoGroup?: string;
  result?: boolean;
  images?: UserImageResult["images"];
  messageId?: string;
  sender?: Sender;
};
// Keep only snapshot boundaries and status on eviction. "until" includes
// trailing hidden tools, so Forward cannot turn progress into a final answer.
export type ReaderPosition = Cursor & { until: number; running?: boolean; next?: ReaderPosition };
export type ReaderDirection = "previous" | "next";
export type ReaderStep = ReaderDirection | ReaderDestination;
type Block = { kind: "ready"; epoch: string; rows: ReaderRow[]; position: ReaderPosition; hasPrevious: boolean };
export type SearchResult = { kind: "empty" | "older" | "cancelled" | "missing" } | Block;

export function reviewKey(row: ReaderRow) {
  return reviewPromptKey(row.messageId, row.text, Date.parse(row.timestamp ?? ""));
}

export function matchesReply(row: ReaderRow, target: { messageId?: string | null; sourceKey?: string | null }) {
  return row.kind === "reply" && (target.messageId != null ? row.messageId === target.messageId
    : !!target.sourceKey && completedSourceKey(Date.parse(row.timestamp ?? ""), row.text) === target.sourceKey);
}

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

// Both streams are newest first. Hints contain no message text and never
// replace the identities used to save or locate comments.
function applyHints(rows: ReaderRow[], hints: ReaderHint[], active?: string) {
  if (!hints.length) return rows;
  const output: ReaderRow[] = [];
  let i = 0, group = 0;
  for (const row of rows) {
    while (i < hints.length && hints[i].seq >= row.seq) {
      const { kind, seq, turnId, timestamp } = hints[i++];
      if (kind === "photo") {
        if (row.seq === seq && turnId) row.photoGroup = group + "/" + turnId;
      } else {
        group++;
        if (kind === "failure" && (turnId || "") !== active) output.push({ kind, seq, timestamp, text: "" });
      }
    }
    output.push(row);
  }
  return output;
}

/**
 * One search belongs to one open panel and one host-bound timeline handle.
 * Walk backwards until a real user row, retaining no tool output or reasoning.
 * Long gaps require an explicit continuation instead of unbounded background RPCs.
 */
export function createResumeSearch(timeline: HistorySource, agentId: string, restore?: ReaderPosition) {
  let position = restore;
  let latest = restore;
  while (latest?.next) latest = latest.next;
  let firstPrompt: number | undefined;
  let cancelled = false, reading = false;
  let pending: ReturnType<typeof start> | undefined;
  const recent = new Map<number, Block>();
  function start(direction?: ReaderStep) {
    const find = typeof direction === "object" ? direction : undefined;
    const target = find ? latest : direction === "previous" ? undefined : direction === "next" ? position?.next : restore;
    const next = direction === "previous" ? position : target?.next;
    const cursor = target ? { epoch: target.epoch, seq: target.until }
      : next ? { epoch: next.epoch, seq: next.seq } : undefined;
    return { direction, cursor, until: cursor?.seq, next, target: find ? undefined : target, find, rows: [] as ReaderRow[],
      hints: [] as ReaderHint[], ends: new Map<string, number | null>(), running: target?.running ?? false };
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
    const { rows, target, ends, hints } = request;
    let remaining = READER_PAGES;
    while (remaining > 0) {
      if (cancelled) return { kind: "cancelled" };
      const { cursor, until, find } = request;
      const cached = until === undefined ? undefined : recent.get(until);
      if (cached && !find) return cached;
      if (find) {
        for (const block of recent.values()) {
          if ("prompt" in find ? block.position.seq === find.prompt : "reviewKey" in find
            ? reviewKey(block.rows[0]) === find.reviewKey : block.rows.some(row => matchesReply(row, find))) return block;
        }
      }
      const page = await timeline.refetch({
        direction: cursor ? "before" : "tail", cursor, limit: READER_LIMIT, projection: "projected",
        ...(cursor && { readerPages: remaining }), ...(find && { find }),
      });
      if (cancelled) return { kind: "cancelled" };
      checkHistoryPage(page, agentId, cursor);
      remaining -= page.pages ?? 1;
      if (find && cursor) {
        // Older daemons and native timelines can return an ordinary page
        // instead of the compact route. Apply exactly the same boundaries.
        const prompts = page.route?.prompts ?? [];
        let found = page.route?.found;
        if (!page.route) for (let i = page.entries.length - 1; i >= 0; i--) {
          const entry = page.entries[i];
          if (entry.seqEnd >= cursor.seq) continue;
          if (atDestination(entry, find)) { found = true; break; }
          if (entry.item.type === "user_message") prompts.push(entry.seqEnd);
        }
        for (const seq of prompts) {
          if (seq >= request.until! || seq >= cursor.seq) throw new HistoryChanged("Invalid reader route");
          request.next = seq === latest?.seq ? latest : { epoch: cursor.epoch, seq, until: request.until!, next: request.next };
          request.until = seq;
          request.running = false;
        }
        if (found) {
          request.find = undefined;
          if (!page.route || !page.entries.length) {
            request.cursor = { epoch: cursor.epoch, seq: request.until! };
            continue;
          }
        } else {
          if (!page.hasOlder) return { kind: "missing" };
          if (!page.startCursor) throw new HistoryChanged("Missing timeline cursor");
          request.cursor = page.startCursor;
          continue;
        }
      }
      if (!cursor) {
        request.running = !!page.running || page.agent?.status === "running" || page.agent?.status === "initializing";
        const tail = page.through ?? page.entries.at(-1)?.seqEnd;
        if (tail !== undefined) request.until = tail + 1;
      }
      appendReaderHints(hints, ends, page.hints);
      if (page.ends) for (const [id, seq] of page.ends) if (!ends.has(id)) ends.set(id, seq);
      for (let i = page.entries.length - 1; i >= 0; i--) {
        const entry = page.entries[i];
        if (cursor && entry.seqEnd >= cursor.seq) continue;
        if (!page.ends && !page.hints) collectReaderHint(hints, ends, entry);
        if (!page.ends) collectTurnEnd(ends, entry);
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
          const location = target ?? { epoch, seq: row.seq, until: request.until ?? rows[0].seq + 1, next: request.next,
            ...(request.running && { running: true }) };
          const outcomes = new Set(ends.values());
          if (request.running) outcomes.delete(ends.values().next().value ?? null);
          for (const reply of rows) if (reply.kind === "reply" && outcomes.has(reply.seq)) reply.result = true;
          const active = request.running ? ends.keys().next().value : undefined;
          return { kind: "ready", epoch, rows: applyHints(rows, hints, active).reverse(), hasPrevious, position: location };
        }
      }
      if (!page.hasOlder) {
        if (target) throw new HistoryChanged("Missing reader prompt");
        firstPrompt = request.next?.seq;
        return { kind: "empty" };
      }
      if (!page.startCursor) throw new HistoryChanged("Missing timeline cursor");
      request.cursor = page.startCursor;
    }
    return { kind: "older" };
  }
  async function read(direction?: ReaderStep): Promise<SearchResult> {
    if (cancelled || reading || (direction === "next" && !position?.next) ||
        (direction && !position)) return { kind: "cancelled" };
    reading = true;
    try {
      if (!pending || (direction && direction !== pending.direction)) pending = start(direction);
      const result = await scan(pending);
      if (cancelled) return { kind: "cancelled" };
      if (result.kind !== "older") pending = undefined;
      if (result.kind === "ready") {
        position = result.position;
        if (!position.next) latest = position;
        remember(result);
        if (firstPrompt === position.seq && result.hasPrevious) return { ...result, hasPrevious: false };
      }
      return result;
    } finally { reading = false; }
  }
  return { read, recent: () => [...recent.values()], cancel() { cancelled = true; recent.clear(); pending = undefined; } };
}

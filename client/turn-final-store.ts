import { ASSISTANT_EDGE_SEPARATOR, hasNonSeparatorLine, stripTrailingHiddenAssistantMetadata } from "../shared/assistant.ts";
import { galleryTool, toolStatus, TRIGGER_TOOLS } from "../shared/history.ts";
import { createPeerGroups, type PeerActivity, type PeerDelivery, type PeerSlot } from "./peer-groups.ts";
import { disposeTimelineUsers, forgetTimelineUsers, hasTimelineUser, publishTimelineUsers, type TimelineUser } from "./timeline-users.ts";
import { createTimelineGalleries, type GallerySource, type GalleryTools } from "./timeline-gallery.ts";
import { hasTextPrefix } from "./stream-text.ts";

/**
 * Turn-finality index backed by the client timeline. A final card belongs to
 * the last assistant item after the last tool call of a completed turn.
 */
interface TimelineCursor {
  epoch: string;
  seq: number;
}

type TimelineItem = {
  type: string;
  text?: string;
  messageId?: string;
  clientMessageId?: string;
  callId?: string;
  name?: string;
  detail?: { type?: string };
  error?: unknown;
  galleryBarrier?: boolean;
  agentMessage?: { event: string };
  images?: readonly { path: string; fileName: string }[];
  status?: string;
};

interface TimelinePage {
  entries: Array<{
    item: TimelineItem;
    timestamp?: string;
    turnId?: string;
    seqStart?: number;
    seqEnd: number;
    collapsed?: string[];
  }>;
  agent?: { status?: string } | null;
  hasOlder?: boolean;
  startCursor?: TimelineCursor | null;
}

type TimelineSubscriptionEvent = {
  agentId?: string;
  timestamp?: string;
  epoch?: string;
  seq?: number;
  event?: {
    type?: string;
    item?: TimelineItem;
    turnId?: string;
    epoch?: string;
  };
};

interface TimelineHandle {
  subscribe(handler: (message: unknown) => void): (() => void) & { ready?: Promise<void> };
  refetch(options: {
    direction: "tail" | "before";
    limit: number;
    wholeTurns?: boolean;
    cursor?: TimelineCursor;
  }): Promise<TimelinePage>;
}

const INITIAL_TAIL_ENTRIES = 100;
const HISTORICAL_PAGE_ENTRIES = 200;
const TAIL_LEAD = 8;
const HISTORY_LEAD = 10;
const INCREMENTAL_PUBLISH_MS = 50;

type Entry = {
  kind: "user" | "assistant" | "tool" | "notice" | "reasoning" | "compaction";
  user?: TimelineUser;
  promptKey?: string;
  peerStart?: number;
  finished?: boolean;
  work?: "tool" | "trigger" | "progress";
  completedTool?: boolean;
  galleryTool?: ReturnType<typeof galleryTool>;
  toolKind?: "command" | "other";
  liveToolId?: string;
  timestamp?: number;
  id: string | null;
  idSafe: boolean;
  turnId: string | null;
  seqStart: number;
  seq: number;
  previousSeq: number | null;
  readonly text: string | null;
};

type Activity = "above" | "below" | "both" | null;

export type TimelineCard = "user" | "peer" | "reply";

export function timelineCardKey(kind: TimelineCard, id: string | null | undefined, time: number) {
  if (id) return kind + ":" + id;
  return Number.isFinite(time) ? kind + "@" + time : undefined;
}

// Paseo shows lifecycle notifications as badges. Older history stores
// the same notifications as agent_message calls with event metadata.
function workRow(item: TimelineItem): Entry["work"] {
  if (item.type !== "tool_call") return;
  if (item.agentMessage?.event === "message") return;
  if (item.agentMessage || TRIGGER_TOOLS.has(item.name ?? "")) {
    return item.status === "completed" ? "trigger" : undefined;
  }
  if (item.name === "agent_message") return;
  return item.status === "completed" || item.status === "failed" || item.status === "canceled" ? "tool" : "progress";
}

function cardActivity(entries: Entry[], selection: Entry[]) {
  const result = new Map<string, Activity>();
  const seen = new Set<string>();
  const finals = new Set(selection);
  function neighbor(index: number, step: 1 | -1) {
    const row = entries[index], other = entries[index + step];
    if (other && (step === 1 ? row.seq + 1 === other.seqStart : other.seq + 1 === row.seqStart)) return other;
  }
  // Paseo folds progress messages into the same row as the commands.
  // Only cross them if we can confirm work inside this contiguous turn.
  function bordersWork(index: number, step: 1 | -1) {
    const turn = entries[index].turnId;
    for (let i = index; ; i += step) {
      const other = neighbor(i, step);
      if (!other || other.turnId !== turn) return false;
      if (other.work) return true;
      if (other.kind !== "assistant" || finals.has(other)) return false;
    }
  }
  for (let i = 0; i < entries.length; i++) {
    const row = entries[i];
    // Coalesced deltas need one key for the visible reply.
    const answer = row.kind === "assistant";
    const key = answer ? timelineCardKey("reply", row.id, row.timestamp ?? NaN) : row.promptKey;
    if (!key) continue;
    // Providers may reuse IDs or timestamps. Never move an ambiguous card.
    if (seen.has(key)) {
      result.delete(key);
      continue;
    }
    seen.add(key);
    if (!row.turnId) continue;
    const previous = neighbor(i, -1);
    const next = neighbor(i, 1);
    // Paseo starts a visual turn at each user or peer prompt, even when
    // steered into the same run. A badge alone has no footer of its own.
    const footerBelow = next?.turnId && (
      next.promptKey ||
      (next.work === "trigger" && next.turnId !== row.turnId)
    );
    // A trailing stream has no footer. Avoid publishing every delta's time.
    if (answer && !finals.has(row) && !footerBelow) continue;
    // The transformer removes separator-only replies, including their footer.
    const above = answer ? bordersWork(i, -1) : previous?.turnId && (
      previous.work === "tool" || (previous.kind === "assistant" && hasRenderableText(previous.text ?? ""))
    );
    const below = answer ? footerBelow : bordersWork(i, 1);
    if (above || below) result.set(key, above && below ? "both" : above ? "above" : "below");
  }
  return result;
}

function sameSet(current: Set<string>, next: Set<string>): boolean {
  if (current.size !== next.size) return false;
  for (const item of next) if (!current.has(item)) return false;
  return true;
}

function sameMap<T>(
  current: Map<string, T>,
  next: Map<string, T>,
  equal: (a: T, b: T) => boolean = Object.is,
): boolean {
  if (current.size !== next.size) return false;
  for (const [key, value] of next) {
    const previous = current.get(key);
    if (previous === undefined || !equal(previous, value)) return false;
  }
  return true;
}

/**
 * Older/native clients can expose the visible assistant row without the
 * formatting-only rule that remains in the daemon's merged timeline text.
 * Ignore only blank lines and horizontal rules at the two edges; internal
 * Markdown and whitespace stay significant.
 */
function canonicalAssistantText(text: string): string {
  return canonicalVisibleText(stripTrailingHiddenAssistantMetadata(text));
}

function canonicalVisibleText(text: string): string {
  const normalized = text.includes("\r") ? text.replace(/\r\n/g, "\n") : text;
  const lines = normalized.split("\n");
  let start = 0;
  let end = lines.length;
  const discardEdge = (line: string): boolean => {
    const trimmed = line.trim();
    return trimmed.length === 0 || ASSISTANT_EDGE_SEPARATOR.test(trimmed);
  };
  while (start < end && discardEdge(lines[start])) start += 1;
  while (end > start && discardEdge(lines[end - 1])) end -= 1;
  if (!start && end === lines.length) return normalized;
  return lines.slice(start, end).join("\n");
}

type RefetchOutcome =
  | { kind: "fulfilled"; page: TimelinePage }
  | { kind: "rejected"; error: unknown }
  | { kind: "timed-out"; pending: Promise<void> };

async function refetchWithTimeout(
  timeline: TimelineHandle,
  options: Parameters<TimelineHandle["refetch"]>[0],
  timeoutMs: number,
): Promise<RefetchOutcome> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const request = timeline.refetch(options);
  const settled: Promise<RefetchOutcome> = request.then(
    (page): RefetchOutcome => ({ kind: "fulfilled", page }),
    (error): RefetchOutcome => ({ kind: "rejected", error }),
  );
  try {
    return await Promise.race([
      settled,
      new Promise<RefetchOutcome>((resolve) => {
        timer = setTimeout(() => resolve({
          kind: "timed-out",
          // Keep ownership of the uncancellable SDK request. Callers must not
          // issue a replacement RPC until this one has actually settled.
          pending: settled.then(() => {}),
        }), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

interface AgentTurnIndex {
  readonly version: number;
  activity(key: string): Activity;
  readonly galleries: ReturnType<typeof createTimelineGalleries>;
  readonly peers: ReturnType<typeof createPeerGroups>;
  start(): void;
  pause(): void;
  resume(): void;
  stop(): void;
  setAgentStatus(status: string | undefined): void;
  subscribe(cb: () => void): () => void;
  isFinal(messageId: string | null): boolean;
  finalText(messageId: string | null, text: string | null): string | null;
  trackLiveCandidate(sourceKey: string, messageId: string | null, text: string | null): void;
  watchUser(id: string | null, timestamp: number): () => void;
  ensureKnown(sourceKey: string, messageId: string | null, text: string | null, mountTime?: number): void;
  forgetKnown(sourceKey: string): void;
  diagnostics(): { tailEntries: number; liveEntries: number };
}

// The last minimum remains a lower bound after a deletion. For consecutive
// integer sequences we can check its successor directly. Gaps and fractional
// sequences fall back to the minimum over the bounded window.
class TimelineWindow<T> extends Map<number, T> {
  private low = Number.POSITIVE_INFINITY;
  private integral = true;

  override set(seq: number, entry: T): this {
    if (!Number.isSafeInteger(seq)) this.integral = false;
    if (seq < this.low) this.low = seq || 0; // Map normalizes -0.
    return super.set(seq, entry);
  }

  override clear(): void {
    this.low = Number.POSITIVE_INFINITY;
    this.integral = true;
    super.clear();
  }

  oldest(): number {
    if (this.integral) {
      if (this.has(this.low)) return this.low;
      const next = this.low + 1;
      if (this.has(next)) {
        this.low = next;
        return next;
      }
    }
    let low = Number.POSITIVE_INFINITY;
    this.integral = true;
    for (const seq of this.keys()) {
      if (!Number.isSafeInteger(seq)) this.integral = false;
      low = Math.min(low, seq);
    }
    this.low = low;
    return low;
  }
}

function createAgentTurnIndex(timeline: TimelineHandle, scope: string): AgentTurnIndex {
  let activity: Map<string, Activity> | undefined;
  let finalTexts = new Set<string>();
  let finalTextById = new Map<string, string>();
  let finalTextByReusedId = new Map<string, Map<string, string>>();
  let finalTextByCanonicalText = new Map<string, string>();
  // Parsing or merging an update produces a new entry. Unchanged rows
  // keep their display text only as long as the index keeps the row.
  const finalAnswers = new WeakMap<Entry, { visible: string; canonical: string }>();
  const olderEntries = new Map<number, Entry>();
  const tailEntries = new TimelineWindow<Entry>();
  const galleries = createTimelineGalleries(previousGalleryMessage, galleryTools, nextGalleryMessage, pendingGalleryEnd);
  let publishedMessages = new Map<string, Entry | null>();
  let terminalCandidate: Entry | null = null;
  let historyLeadEnd = Number.NEGATIVE_INFINITY;
  let lastBackfillStart = Number.POSITIVE_INFINITY;
  let firstPageThrough = Number.NEGATIVE_INFINITY;
  let projection: Entry[] | undefined;
  let liveTools: Map<string, Entry> | undefined;
  // The host updates the row where a call started. Keep its result for as
  // long as that row is mounted, even after the completion leaves the tail.
  const galleryCalls = new WeakMap<Entry, { launch: Entry; result?: Entry }>();
  const peers = createPeerGroups(allEntries, peerActivity);
  const liveEntries = new TimelineWindow<Entry | null>();
  let orderedEntries: Entry[] | null = null;
  let knownAssistantIds = new Set<string>();
  let knownAssistantTexts: string[] | Set<string> = [];
  let olderComplete = false;
  let olderCursor: TimelineCursor | null = null;
  // Live eviction can move olderCursor forward to a more recent gap.
  // Keep the edge of the pages already read for continued upward scroll.
  let historyEdge: TimelineCursor | null = null;
  let timelineEpoch: string | null = null;
  let timelineAgentStatus: string | undefined;
  let snapshotAgentStatus: string | undefined;
  let eventAgentStatus: string | undefined;
  let statusRevision = 0;
  let terminalReconciliationRevision: number | null = null;
  const reconciledCompletedCandidates = new Map<
    string,
    { id: string | null; text: string | null }
  >();
  let backfillInFlight: Promise<void> | null = null;
  let backfillBlockedByRpc: Promise<void> | null = null;
  const liveCandidates = new Map<string, { id: string | null; text: string | null }>();
  const visibleUsers = new Set<{ id: string | null; timestamp: number }>();
  let earliestTime = 0;
  const requestedMessages = new Map<string, { id: string | null; text: string | null }>();
  let version = 0;
  let refreshTimer: ReturnType<typeof setTimeout> | null = null;
  let incrementalTimer: ReturnType<typeof setTimeout> | null = null;
  let incrementalDirty = false;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let retryDelay = 1_000;
  let subscriptionVersion = 0;
  let historyVersion = 0;
  // A rewind can retire rows without changing the epoch. After invalidation
  // re-index mounted rows only, including previously satisfied lookups.
  const mountedMessages = new Map<string, { id: string | null; text: string | null }>();
  let timelineUnsubscribe: (() => void) | null = null;
  let refreshInFlight: Promise<void> | null = null;
  let liveReconciliationInFlight: Promise<void> | null = null;
  let refreshBlockedByRpc: Promise<void> | null = null;
  let refreshQueued = false;
  let started = false;
  let active = false;
  let refreshWhilePaused = false;
  let stopped = false;
  const listeners = new Set<() => void>();

  let lastObservedSeq: number | null = null;

  function parseEntry(
    item: TimelineItem,
    turnId: string | undefined,
    seq: number,
    timestamp?: string,
    live = false,
  ): Entry | null {
    const { type } = item;
    // Keep only the position of the divider or thinking row, never its content.
    if (type === "reasoning" || type === "compaction") return {
      kind: type, work: type === "reasoning" ? "progress" : undefined,
      turnId: turnId ?? null, seqStart: seq, seq, previousSeq: seq - 1,
      id: null, idSafe: false, text: null,
    };
    const notice = type === "notification" || type === "plugin";
    if (!notice && type !== "assistant_message" && type !== "user_message" && type !== "tool_call") return null;
    if (!live && type === "assistant_message" && item.text?.trim() === "") return null;
    const id = item.messageId ?? null;
    const time = timestamp ? Date.parse(timestamp) : NaN;
    const delivery = type === "tool_call" && item.agentMessage?.event === "message" && item.status === "completed";
    const work = workRow(item);
    const status = work === "tool" ? toolStatus(item) : undefined;
    return {
      kind: notice ? "notice" : type === "assistant_message" ? "assistant" : type === "user_message" ? "user" : "tool",
      promptKey: type === "user_message" ? timelineCardKey("user", id ?? item.clientMessageId, time)
        : delivery ? timelineCardKey("peer", item.callId, time) : undefined,
      work,
      finished: work === "trigger" && (item.agentMessage ? item.agentMessage.event === "finished" : item.name === "agent_finished"),
      completedTool: status === "completed",
      galleryTool: status ? galleryTool(item, status) : undefined,
      toolKind: work === "tool" && (item.status === "completed" || item.status === "failed")
        ? /^(?:shell|[Bb]ash|exec|exec_command|command)$/.test(item.name ?? "") ? "command" : "other"
        : undefined,
      liveToolId: item.callId && turnId && ((live && work === "tool") || (work === "progress" && item.status === "running"))
        ? JSON.stringify([turnId, item.callId]) : undefined,
      id,
      idSafe: true,
      turnId: turnId ?? null,
      seqStart: seq,
      seq,
      previousSeq: seq - 1,
      text: item.text ?? null,
      timestamp: Number.isFinite(time) ? time : undefined,
      user: type === "user_message" && Number.isFinite(time) ? {
        messageId: id, clientMessageId: item.clientMessageId, timestamp: time,
        text: item.text ?? "",
        images: item.images?.map(image => ({ path: image.path, alt: image.fileName || "Image" })),
      } : undefined,
    };
  }

  // Match Paseo's timeline projection. Each new sequence contributes a delta,
  // even when it happens to be identical to all the preceding text.
  function mergeDeltas(
    previous: Entry | null | undefined,
    next: Entry | null | undefined,
  ): Entry | null {
    if (previous?.kind === "reasoning" && next?.kind === "reasoning" && previous.turnId === next.turnId) {
      return { ...next, seqStart: previous.seqStart, previousSeq: previous.previousSeq };
    }
    if (
      previous?.kind !== "assistant" || next?.kind !== "assistant" ||
      previous.turnId !== next.turnId || (next.id !== null && previous.id !== next.id)
    ) return null;
    return {
      ...next,
      id: previous.id,
      // A raw provider ID may also identify another rendered sibling.
      idSafe: false,
      seqStart: previous.seqStart,
      previousSeq: previous.previousSeq,
      text: (previous.text ?? "") + (next.text ?? ""),
    };
  }

  function applyLive(seq: number, entry: Entry | null): void {
    if (!entry) {
      tailEntries.delete(seq);
      return;
    }
    if (entry.kind === "assistant" || entry.kind === "reasoning") {
      let prior = entry.seqStart - 1;
      // Only a named message can resume across plugin or notification rows.
      let previous = tailEntries.get(prior);
      while (entry.id !== null && previous?.kind === "notice") previous = tailEntries.get(--prior);
      const merged = mergeDeltas(previous, entry);
      if (merged) {
        tailEntries.delete(prior);
        entry = merged;
      }
    }
    tailEntries.set(seq, entry);
  }

  function parseEntries(page: TimelinePage): Entry[] {
    const entries: Entry[] = [];
    let blankStart: number | undefined;
    for (const [i, entry] of page.entries.entries()) {
      const start = entry.seqStart ?? entry.seqEnd;
      const previous = page.entries[i - 1];
      if (!previous || previous.seqEnd + 1 !== start) blankStart = undefined;
      const parsed = parseEntry(entry.item, entry.turnId, entry.seqEnd, entry.timestamp);
      if (!parsed) {
        blankStart = entry.item.type === "assistant_message" && entry.item.text?.trim() === ""
          ? blankStart ?? start : undefined;
        continue;
      }
      parsed.seqStart = start;
      // Whitespace has no host row. Keep this proof separate from actual
      // sequence numbers used by streaming, galleries and turn boundaries.
      if (blankStart !== undefined) parsed.peerStart = blankStart;
      blankStart = undefined;
      // A projected tool can finish later than the images below it. Read
      // neighbors before filtering or sorting. At a page boundary only
      // contiguous sequence numbers can establish adjacency.
      parsed.previousSeq = !previous ? parsed.seqStart - 1 : previous.seqEnd;
      entries.push(parsed);
    }
    return entries;
  }

  // Follow projection order. Ordinary calls can finish either way. Missing
  // rows, notices, cancellations and peer messages still end the run.
  function previousGalleryMessage(seq: number): Entry | undefined {
    let row = tailEntries.get(seq) ?? olderEntries.get(seq);
    while (row?.turnId && row.previousSeq !== null) {
      const previous = tailEntries.get(row.previousSeq) ?? olderEntries.get(row.previousSeq);
      if (!previous || previous.turnId !== row.turnId || previous.seqStart >= row.seqStart) return;
      if (previous.kind === "assistant") return previous;
      if (!previous.galleryTool && !galleryCalls.get(previous)?.result?.galleryTool) return;
      row = previous;
    }
  }

  // A background command may outlive the following reply by many pages.
  // Keep only the unsealed interval, never the intervening conversation.
  function pendingGalleryEnd(start: number) {
    if (!liveTools) return;
    const rows = projection ??= projectedRows();
    const i = projectionIndex(rows, start);
    const first = rows[i];
    if (!first?.turnId || first.seqStart !== start) return;
    let pending = false;
    for (let j = i + 1; j < rows.length; ++j) {
      const row = rows[j];
      if (row.turnId !== first.turnId || row.previousSeq !== rows[j - 1].seq) return;
      if (row.kind === "assistant") return pending ? row.seq : undefined;
      if (row.galleryTool || galleryCalls.get(row)?.result?.galleryTool) continue;
      if (row.work !== "progress" || !row.liveToolId) return;
      pending = true;
    }
  }

  function nextGalleryMessage(start: number): Entry | undefined {
    const rows = projection ??= projectedRows();
    const i = projectionIndex(rows, start);
    const current = rows[i];
    if (!current?.turnId || current.seqStart !== start) return;
    for (let j = i + 1; j < rows.length; ++j) {
      const next = rows[j];
      if (next.turnId !== current.turnId) return;
      if (next.kind === "assistant") {
        return previousGalleryMessage(next.seq) === current ? next : undefined;
      }
    }
  }

  // The host orders parallel calls by launch, even when they finish in
  // reverse. Most pages are already in order and need no copy or sort.
  function projectedRows() {
    const rows = allEntries();
    return rows.some((row, i) => i > 0 && row.seqStart < rows[i - 1].seqStart)
      ? rows.slice().sort((a, b) => a.seqStart - b.seqStart) : rows;
  }

  function projectionIndex(rows: Entry[], startSeq: number) {
    let start = 0, end = rows.length;
    while (start < end) {
      const mid = (start + end) >>> 1;
      if (rows[mid].seqStart < startSeq) start = mid + 1;
      else end = mid;
    }
    return start;
  }

  // The host may show the calls individually or as a turn summary. Keep
  // the native controls whenever a notice or a call needs attention.
  function peerActivity(last: PeerDelivery, seq: number) {
    const rows = projection ??= projectedRows();
    const start = projectionIndex(rows, seq), peer = rows[start];
    if (!peer?.turnId || peer.seq !== seq || peer.promptKey !== "peer:" + last.callId) return;
    const plan: PeerActivity = { turnId: peer.turnId, after: last.callId, commands: 0, others: 0, finished: 0, steps: [] };
    let through = seq, pending = seq;
    for (let i = start + 1; i < rows.length; i++) {
      const row = rows[i];
      if (row.turnId !== peer.turnId || row.seqStart > through + 1 || row.previousSeq !== rows[i - 1].seq) return;
      if (row.kind === "assistant") {
        if (!row.id || !row.text?.trim() || pending >= row.seqStart) return;
        plan.end = row.id;
        through = row.seq;
        break;
      }
      through = Math.max(through, row.seq);
      if (row.finished) {
        plan.steps.push("finished");
        plan.finished++;
      } else if (row.kind === "reasoning") {
        plan.steps.push("thought");
      } else if (row.work === "progress" && row.liveToolId) {
        const done = liveTools?.get(row.liveToolId);
        if (!done?.completedTool || done.turnId !== peer.turnId || done.seq <= row.seq) return;
        pending = Math.max(pending, done.seq);
      } else if (row.completedTool && row.toolKind) {
        if (row.toolKind === "command") plan.commands++;
        else plan.others++;
        plan.steps.push("call");
      } else return;
    }
    if (!plan.finished || plan.finished + plan.commands + plan.others < 2 || through < pending) return;
    // A standalone or still streaming thought stays in the chat.
    if (plan.steps.some((step, i, steps) => step === "thought" &&
        (!plan.end || (steps[i - 1] !== "call" && steps[i + 1] !== "call")))) return;
    return { activity: plan, through };
  }

  // Only fold complete intervals between identified messages. An open tail
  // can acquire more commands or a permission request in the same host row.
  function galleryTools(startSeq: number, sources: GallerySource[], native: boolean): GalleryTools | undefined {
    const rows = projection ??= projectedRows();
    const start = projectionIndex(rows, startSeq);
    const first = rows[start];
    if (!first?.turnId || first.seqStart !== startSeq || first.id !== sources[0].id) return;
    const result: GalleryTools = { turnId: first.turnId, commands: 0, others: 0, failed: 0, rows: [first.id] };
    let source = 1, groups = 0, commands = 0, others = 0, failed = 0;
    for (let i = start + 1; i < rows.length; i++) {
      const row = rows[i];
      if (row.turnId !== first.turnId || row.previousSeq !== rows[i - 1].seq) break;
      const call = galleryCalls.get(row);
      if (call && !call.result?.galleryTool) break;
      if (call && call.launch !== row) continue;
      const tool = call?.result ?? row;
      if (tool.toolKind) {
        if (tool.galleryTool !== "badge") return;
        if (tool.toolKind === "command") commands++;
        else others++;
        if (!tool.completedTool) failed++;
      } else {
        // A pair of loading/completed events renders as one divider.
        // Stop at the first event. Both clients must also see our completed
        // divider immediately after the badges before hiding any of them.
        const boundary = row.kind === "compaction" ? { compaction: row.seq }
          : row.kind === "assistant" ? row.id : null;
        if (!boundary) break;
        const next = sources[source];
        const calls = commands + others;
        // Native cells need a closing row even when the last tool
        // preceded the last photo. The web binds only up to the last call.
        if (next ? !row.idSafe || boundary !== next.id : !native && !calls) break;
        if (calls) {
          groups++;
          result.rows.push(calls);
          result.commands += commands;
          result.others += others;
          result.failed += failed;
          commands = others = failed = 0;
        }
        result.rows.push(boundary);
        if (!next) break;
        source++;
      }
    }
    // Even a single native summary can conceal a failure behind a count.
    return groups >= 2 || result.failed > 0 ? result : undefined;
  }

  function selectFinalEntries(entries: Entry[], agentStatus: string | undefined) {
    const selected: Entry[] = [];
    let hasAnonymous = false;
    let candidate: Entry | null = null;
    const turns = new Map<string, {
      lastAssistant: Entry | null;
      lastToolSeq: number;
    }>();
    for (const entry of entries) {
      if (entry.kind === "notice" || entry.kind === "reasoning" || entry.kind === "compaction") continue;
      if (!entry.turnId) {
        if (entry.kind === "assistant") hasAnonymous = true;
        continue;
      }
      let turn = turns.get(entry.turnId);
      if (!turn) {
        turn = { lastAssistant: null, lastToolSeq: Number.NEGATIVE_INFINITY };
        turns.set(entry.turnId, turn);
      }
      if (entry.kind === "assistant") turn.lastAssistant = entry;
      if (entry.kind === "tool") {
        // A late result updates an existing control. It must not strip
        // the comment action from a reply below it, live or on reopen.
        const launch = galleryCalls.get(entry)?.launch ?? entry;
        turn.lastToolSeq = Math.max(turn.lastToolSeq, launch.seqStart);
      }
    }

    // The snapshot is in sequence order. A turn enters the map at its first row.
    const orderedTurns = [...turns.values()];
    const active = agentStatus === "running" || agentStatus === "initializing";
    const latestTurnClosed = agentStatus !== undefined && !active;
    for (let index = 0; index < orderedTurns.length; index += 1) {
      const turn = orderedTurns[index];
      const assistantEndsTurn = turn.lastAssistant !== null && turn.lastAssistant.seq > turn.lastToolSeq;
      if (!assistantEndsTurn) continue;
      const isLatestTurn = index === orderedTurns.length - 1;
      if (isLatestTurn) candidate = turn.lastAssistant;
      if (!isLatestTurn || latestTurnClosed) {
        selected.push(turn.lastAssistant!);
      }
    }

    if (!hasAnonymous) return { selected, candidate };

    // Older providers may omit turnId. Retain the user-boundary fallback, but
    // still require that no tool call follows the candidate assistant.
    let anonymousAssistant: Entry | null = null;
    let anonymousToolSeq = Number.NEGATIVE_INFINITY;
    for (const entry of entries) {
      if (entry.kind === "user") {
        if (anonymousAssistant && anonymousAssistant.seq > anonymousToolSeq) {
          selected.push(anonymousAssistant);
        }
        anonymousAssistant = null;
        anonymousToolSeq = Number.NEGATIVE_INFINITY;
        continue;
      }
      if (entry.turnId || entry.kind === "notice" || entry.kind === "reasoning" || entry.kind === "compaction") continue;
      if (entry.kind === "assistant") {
        anonymousAssistant = entry;
      } else {
        anonymousToolSeq = Math.max(anonymousToolSeq, entry.seq);
      }
    }
    if (anonymousAssistant && anonymousAssistant.seq > anonymousToolSeq) {
      if (latestTurnClosed) selected.push(anonymousAssistant);
    }
    return { selected, candidate };
  }

  function invalidateEntries(): void {
    orderedEntries = null;
    projection = undefined;
    knownAssistantIds = new Set();
    // Keep the exact snapshot, including shadowed rows from older pages.
    // Hash long replies only when an anonymous row actually asks for one.
    knownAssistantTexts = [];
    for (const entry of olderEntries.values()) indexAssistant(entry);
    for (const entry of tailEntries.values()) indexAssistant(entry);
  }

  function indexAssistant(entry: Entry): void {
    if (entry.kind !== "assistant") return;
    if (entry.id !== null) knownAssistantIds.add(entry.id);
    if (entry.text === null) return;
    if (Array.isArray(knownAssistantTexts)) knownAssistantTexts.push(entry.text);
    else knownAssistantTexts.add(entry.text);
  }

  function prependHistory(entries: Entry[]): void {
    let fresh = !incrementalDirty;
    for (const entry of entries) {
      if (tailEntries.has(entry.seq)) {
        fresh = false;
        continue;
      }
      if (olderEntries.has(entry.seq)) fresh = false;
      olderEntries.set(entry.seq, entry);
    }
    // A disjoint history page leaves all known IDs intact. Overlays
    // and replacements still need a full snapshot for anonymous matches.
    if (!fresh || !orderedEntries?.length) {
      invalidateEntries();
      return;
    }
    for (const entry of entries) indexAssistant(entry);
    orderedEntries = entries.concat(orderedEntries).sort((a, b) => a.seq - b.seq);
    // Launch order can differ from result order even across pages.
    if (projection?.length && entries.length) {
      const prefix = entries.sort((a, b) => a.seqStart - b.seqStart || a.seq - b.seq);
      projection = prefix[prefix.length - 1].seqStart < projection[0].seqStart
        ? prefix.concat(projection) : undefined;
    }
  }

  function allEntries(): Entry[] {
    if (orderedEntries) return orderedEntries;
    // The tail already has all entries until an older page is requested.
    const merged = olderEntries.size ? new Map(olderEntries) : tailEntries;
    if (olderEntries.size) {
      for (const [seq, entry] of tailEntries) merged.set(seq, entry);
    }
    orderedEntries = [...merged.values()].sort((a, b) => a.seq - b.seq);
    return orderedEntries;
  }

  function isKnown(request: { id: string | null; text: string | null }): boolean {
    if (request.id !== null) return knownAssistantIds.has(request.id);
    if (request.text === null) return false;
    if (Array.isArray(knownAssistantTexts)) knownAssistantTexts = new Set(knownAssistantTexts);
    return knownAssistantTexts.has(request.text);
  }

  function effectiveAgentStatus(): string | undefined {
    return eventAgentStatus ?? snapshotAgentStatus ?? timelineAgentStatus;
  }

  function finalText(messageId: string | null, text: string | null): string | null {
    // Only anonymous renderers can use text from any turn. For a reused
    // provider ID require the complete text of a final with that same ID.
    if (messageId !== null) {
      const indexed = finalTextById.get(messageId);
      if (indexed !== undefined) return indexed;
      if (text === null) return null;
      return finalTextByReusedId.get(messageId)?.get(canonicalAssistantText(text)) ?? null;
    }
    if (text === null) return null;
    if (finalTexts.has(text)) return stripTrailingHiddenAssistantMetadata(text);
    return finalTextByCanonicalText.get(canonicalAssistantText(text)) ?? null;
  }

  function publishFinals(): void {
    const deduped = allEntries();
    earliestTime = deduped.find(entry => entry.timestamp !== undefined)?.timestamp ?? 0;
    publishTimelineUsers(scope, deduped);
    const messages = new Map<string, Entry | null>();
    // Keep the first load small. A sustained upward swipe needs more
    // runway when the next page also contains several compact galleries.
    const lead = historyEdge ? HISTORY_LEAD : TAIL_LEAD;
    let remaining = olderCursor && !olderComplete ? lead : 0;
    historyLeadEnd = Number.NEGATIVE_INFINITY;
    liveTools = undefined;
    for (const entry of deduped) {
      if (entry.liveToolId) {
        const previous = liveTools?.get(entry.liveToolId);
        if (previous?.work === "progress") {
          // All progress updates and the final event represent a single
          // host control. Never move it to a later photo or count it twice.
          const call = galleryCalls.get(previous) ?? { launch: previous };
          if (entry.work === "tool") call.result = entry;
          galleryCalls.set(previous, call);
          galleryCalls.set(entry, call);
        }
        (liveTools ??= new Map()).set(entry.liveToolId, entry);
      }
      if (entry.kind === "assistant" && entry.id) {
        // A run of photos may occupy just one row. Allow a few text
        // replies for the older page to arrive before the list measures it.
        if (remaining > 0) {
          historyLeadEnd = entry.seq;
          if (!entry.text?.includes("![")) remaining--;
        }
        messages.set(entry.id, messages.has(entry.id) ? null : entry);
      }
    }

    const nextTexts = new Set<string>();
    const nextTextById = new Map<string, string>();
    const nextTextByReusedId = new Map<string, Map<string, string>>();
    const nextTextByCanonicalText = new Map<string, string>();
    const { selected: selection, candidate } = selectFinalEntries(deduped, effectiveAgentStatus());
    for (const entry of selection) {
      if (!entry.text) continue;
      nextTexts.add(entry.text);
      let answer = finalAnswers.get(entry);
      if (!answer) {
        const visible = stripTrailingHiddenAssistantMetadata(entry.text);
        answer = { visible, canonical: canonicalVisibleText(visible) };
        finalAnswers.set(entry, answer);
      }
      const { visible, canonical } = answer;
      if (canonical) nextTextByCanonicalText.set(canonical, visible);
      if (!entry.id) continue;
      if (entry.idSafe && messages.get(entry.id) === entry) {
        nextTextById.set(entry.id, visible);
      } else if (canonical) {
        const matches = nextTextByReusedId.get(entry.id) ?? new Map<string, string>();
        matches.set(canonical, visible);
        nextTextByReusedId.set(entry.id, matches);
      }
    }
    publishedMessages = messages;
    terminalCandidate = candidate;
    galleries.publish(messages, nextTextById);
    peers.publish();
    // A new prompt can follow an already final answer. Wake spacing readers
    // without invalidating the fragment cache or reading plan for every reply.
    const nextActivity = activity && cardActivity(deduped, selection);
    const activityChanged = activity && nextActivity && !sameMap(activity, nextActivity);
    const changed = !(
      sameSet(finalTexts, nextTexts) &&
      sameMap(finalTextById, nextTextById) &&
      sameMap(finalTextByReusedId, nextTextByReusedId, sameMap) &&
      sameMap(finalTextByCanonicalText, nextTextByCanonicalText)
    );
    if (!changed && !activityChanged) return;
    activity = nextActivity;
    finalTexts = nextTexts;
    finalTextById = nextTextById;
    finalTextByReusedId = nextTextByReusedId;
    finalTextByCanonicalText = nextTextByCanonicalText;
    if (changed) version += 1;
    for (const listener of listeners) listener();
  }

  function removeSatisfiedRequests(): void {
    for (const [key, request] of requestedMessages) {
      if (isKnown(request)) requestedMessages.delete(key);
    }
  }

  function needsHistory(): boolean {
    if (requestedMessages.size) return true;
    // Do not walk older pages for an optimistic message still awaiting its
    // acknowledgement. The mounted card must be at the history boundary.
    for (const { id, timestamp } of visibleUsers) {
      if (timestamp <= earliestTime && !hasTimelineUser(scope, id, timestamp)) return true;
    }
    return false;
  }

  function approachHistory(row: Entry): void {
    // Only advance from a new mount above a later, still mounted reply.
    // After an attempt, wait for a row from the older page or real demand.
    const cursor = historyEdge ?? olderCursor;
    if (!cursor || row.seq > historyLeadEnd ||
        row.seqStart < cursor.seq || row.seqStart >= lastBackfillStart) return;
    for (const other of mountedMessages.values()) {
      const later = other.id && publishedMessages.get(other.id);
      if (later && later.seq > row.seq) {
        startBackfill(cursor);
        return;
      }
    }
  }

  function startBackfill(ahead?: TimelineCursor): void {
    if (
      stopped || !active || olderComplete || backfillInFlight || backfillBlockedByRpc ||
      !olderCursor || (!ahead && !needsHistory())
    ) return;
    const generation = historyVersion;
    // The first older page can complete a gallery whose other half is
    // about to leave the live tail. Preserve only that initial prefix.
    if (ahead && lastBackfillStart === Number.POSITIVE_INFINITY) firstPageThrough = historyLeadEnd;
    let pages = 0;
    const run = async (): Promise<void> => {
      try {
        while (!stopped && active && !olderComplete && ((ahead && pages === 0) || needsHistory()) && pages < 12) {
          const cursor = (pages === 0 && ahead) || olderCursor;
          if (!cursor) {
            olderComplete = true;
            break;
          }
          lastBackfillStart = cursor.seq;
          const outcome = await refetchWithTimeout(
            timeline,
            { direction: "before", cursor, limit: HISTORICAL_PAGE_ENTRIES },
            8000,
          );
          if (outcome.kind === "timed-out") {
            let blocker: Promise<void>;
            blocker = outcome.pending.finally(() => {
              if (backfillBlockedByRpc !== blocker) return;
              backfillBlockedByRpc = null;
              if (!stopped) startBackfill();
            });
            backfillBlockedByRpc = blocker;
            return;
          }
          if (outcome.kind === "rejected") throw outcome.error;
          const page = outcome.page;
          if (stopped || generation !== historyVersion) return;
          if (page.startCursor?.epoch && timelineEpoch && page.startCursor.epoch !== timelineEpoch) {
            olderEntries.clear();
            invalidateEntries();
            olderComplete = false;
            olderCursor = null;
            historyEdge = null;
            scheduleRefresh(0);
            return;
          }
          prependHistory(parseEntries(page));
          const next = page.startCursor ?? null;
          if (!historyEdge || !next || next.seq <= historyEdge.seq) {
            historyEdge = page.hasOlder === false ? null : next;
          }
          // A newer gap may also have appeared while awaiting this page.
          if (cursor === olderCursor) {
            olderCursor = next;
            olderComplete = page.hasOlder === false || !next;
          }
          pages += 1;
          removeSatisfiedRequests();
          publishFinals();
        }
      } catch {
        // The mounted candidate remains queued and a later timeline update or
        // ensureKnown call retries without creating concurrent page walks.
      }
    };
    let operation: Promise<void>;
    operation = run().finally(() => {
      if (backfillInFlight === operation) backfillInFlight = null;
      // A real lookup may have joined a failed lookahead. Give it its
      // normal attempt, without retrying a failed speculative read alone.
      if (generation !== historyVersion || (ahead && pages === 0)) startBackfill();
    });
    backfillInFlight = operation;
  }

  function scheduleRefresh(delayMs = 400): void {
    if (stopped || !active) return;
    if (refreshTimer) {
      if (delayMs > 0) return;
      clearTimeout(refreshTimer);
      refreshTimer = null;
    }
    if (refreshBlockedByRpc) {
      refreshQueued = true;
      return;
    }
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      void refresh();
    }, delayMs);
  }

  async function refreshOnce(): Promise<void> {
    if (stopped || !active || refreshBlockedByRpc) return;
    try {
      const generation = historyVersion;
      const payloadStatusRevision = statusRevision;
      const outcome = await refetchWithTimeout(timeline, {
        direction: "tail",
        limit: INITIAL_TAIL_ENTRIES,
        ...(terminalReconciliationRevision !== null ? { wholeTurns: true } : {}),
      }, 4000);
      if (outcome.kind === "timed-out") {
        let blocker: Promise<void>;
        blocker = outcome.pending.finally(() => {
          if (refreshBlockedByRpc !== blocker) return;
          refreshBlockedByRpc = null;
          if (stopped) return;
          if (!active) refreshWhilePaused = true;
          else scheduleRefresh(0);
        });
        refreshBlockedByRpc = blocker;
        return;
      }
      if (stopped || generation !== historyVersion) return;
      if (outcome.kind === "rejected") {
        scheduleRefresh(5_000);
        return;
      }
      const payload = outcome.page;
      const nextEpoch = payload.startCursor?.epoch ?? null;
      if (timelineEpoch && nextEpoch && nextEpoch !== timelineEpoch) resetTimeline(nextEpoch);
      if (nextEpoch) timelineEpoch = nextEpoch;
      timelineAgentStatus = payload.agent?.status;
      olderCursor = payload.startCursor ?? null;
      if (!olderCursor || payload.hasOlder === false || (historyEdge && olderCursor.seq <= historyEdge.seq)) {
        historyEdge = null;
      }
      if (payload.hasOlder === false || olderCursor === null) {
        olderEntries.clear();
        olderComplete = true;
      } else {
        olderComplete = false;
        // The refreshed slice replaces earlier projections. A late call
        // can now occupy a different end sequence than when it was running.
        for (const seq of olderEntries.keys()) {
          if (seq >= olderCursor.seq) olderEntries.delete(seq);
        }
        // A shorter refresh can leave a mounted group just outside it.
        for (const [seq, entry] of tailEntries) {
          if (seq < olderCursor.seq && (galleries.covers(entry.seqStart) || peers.covers(seq))) olderEntries.set(seq, entry);
        }
      }
      discardIncrementalPublication();
      tailEntries.clear();
      // wholeTurns can return more than 100 rows. Reuse its prefix as
      // history without enlarging the live window or asking for it again.
      const snapshot = parseEntries(payload);
      const split = snapshot.length - INITIAL_TAIL_ENTRIES;
      for (const [i, entry] of snapshot.entries()) {
        (i < split ? olderEntries : tailEntries).set(entry.seq, entry);
      }
      const payloadStatus = payload.agent?.status;
      const payloadClosed = payloadStatus !== undefined &&
        payloadStatus !== "running" && payloadStatus !== "initializing";
      const reconcilesTerminalCandidate = terminalReconciliationRevision !== null &&
        payloadStatusRevision >= terminalReconciliationRevision &&
        payloadStatusRevision === statusRevision;
      if (reconcilesTerminalCandidate) {
        terminalReconciliationRevision = null;
        // A refetch started after the completed renderer was observed is newer
        // than a turn_started event whose running snapshot React never saw.
        if (payloadClosed) eventAgentStatus = undefined;
      }
      const coveredByPayload = (seq: number): boolean => payload.entries.some(
        (entry) => (payloadClosed || (entry.seqStart ?? entry.seqEnd) < entry.seqEnd) &&
          (entry.seqStart ?? entry.seqEnd) <= seq && seq <= entry.seqEnd,
      );
      const overlay = [...liveEntries].sort(([left], [right]) => left - right);
      for (const [seq, entry] of overlay) {
        // A consolidated row already includes every covered delta, even
        // while running. Keep same-sequence edits to unmerged live rows.
        if (coveredByPayload(seq)) liveEntries.delete(seq);
        else applyLive(seq, entry);
      }
      trimIncrementalTail();
      lastObservedSeq = payload.entries.reduce(
        (maximum, entry) => Math.max(maximum, entry.seqEnd),
        Number.NEGATIVE_INFINITY,
      );
      for (const seq of liveEntries.keys()) lastObservedSeq = Math.max(lastObservedSeq, seq);
      if (!Number.isFinite(lastObservedSeq)) lastObservedSeq = null;
      invalidateEntries();
      removeSatisfiedRequests();
      publishFinals();
      startBackfill();
    } catch {
      scheduleRefresh(5_000);
    }
  }

  /** Serializes refetches and guarantees one trailing refresh after a race. */
  function refresh(): Promise<void> {
    if (refreshInFlight) {
      refreshQueued = true;
      return refreshInFlight;
    }
    const run = async (): Promise<void> => {
      try {
        do {
          refreshQueued = false;
          await refreshOnce();
        } while (refreshQueued && !stopped);
      } finally {
        // A renderer can mount in the very next microtask. Release the flight
        // together with the last queue check so it can start a fresh read.
        refreshInFlight = null;
      }
    };
    refreshInFlight = run();
    return refreshInFlight;
  }

  function reconcileUnknownLiveCandidates(): void {
    const status = effectiveAgentStatus();
    if (
      stopped || !active || status === undefined || status === "running" || status === "initializing" ||
      liveReconciliationInFlight || ![...liveCandidates.values()].some(({ id, text }) => finalText(id, text) === null)
    ) return;
    let operation: Promise<void>;
    operation = refresh().finally(() => {
      if (liveReconciliationInFlight === operation) liveReconciliationInFlight = null;
    });
    liveReconciliationInFlight = operation;
  }

  function discardIncrementalPublication(): void {
    if (incrementalTimer) clearTimeout(incrementalTimer);
    incrementalTimer = null;
    incrementalDirty = false;
  }

  function flushIncrementalPublication(): boolean {
    if (incrementalTimer) clearTimeout(incrementalTimer);
    incrementalTimer = null;
    if (!incrementalDirty) return false;
    incrementalDirty = false;
    invalidateEntries();
    removeSatisfiedRequests();
    publishFinals();
    startBackfill();
    return true;
  }

  function scheduleIncrementalPublication(): void {
    incrementalDirty = true;
    if (incrementalTimer || stopped || !active) return;
    incrementalTimer = setTimeout(() => {
      incrementalTimer = null;
      flushIncrementalPublication();
    }, INCREMENTAL_PUBLISH_MS);
  }

  function resetTimeline(epoch: string | null): void {
    historyVersion += 1;
    requestedMessages.clear();
    for (const [key, request] of mountedMessages) requestedMessages.set(key, request);
    discardIncrementalPublication();
    olderEntries.clear();
    tailEntries.clear();
    liveEntries.clear();
    olderCursor = null;
    olderComplete = false;
    historyEdge = null;
    lastBackfillStart = Number.POSITIVE_INFINITY;
    firstPageThrough = Number.NEGATIVE_INFINITY;
    timelineEpoch = epoch;
    timelineAgentStatus = undefined;
    eventAgentStatus = undefined;
    statusRevision += 1;
    terminalReconciliationRevision = null;
    reconciledCompletedCandidates.clear();
    lastObservedSeq = null;
    invalidateEntries();
    publishFinals();
  }

  function trimIncrementalTail(): void {
    let tailTrimmed = false;
    while (tailEntries.size > INITIAL_TAIL_ENTRIES) {
      const oldest = tailEntries.oldest();
      if (!Number.isFinite(oldest)) break;
      const row = tailEntries.get(oldest)!;
      if (oldest <= firstPageThrough || galleries.covers(row.seqStart) || peers.covers(oldest)) olderEntries.set(oldest, row);
      else tailTrimmed = true;
      tailEntries.delete(oldest);
    }
    while (liveEntries.size > INITIAL_TAIL_ENTRIES) {
      const oldest = liveEntries.oldest();
      if (!Number.isFinite(oldest)) break;
      // Preserve the prefix of a long stream when the raw replay buffer
      // fills up. Later snapshots can still absorb individual recent deltas.
      const merged = mergeDeltas(liveEntries.get(oldest), liveEntries.get(oldest + 1));
      if (merged) liveEntries.set(oldest + 1, merged);
      liveEntries.delete(oldest);
    }
    if (tailTrimmed && timelineEpoch) {
      olderCursor = { epoch: timelineEpoch, seq: tailEntries.oldest() };
      olderComplete = false;
    }
  }

  function handleTimelineEvent(message: TimelineSubscriptionEvent): void {
    const event = message && typeof message === "object" ? message.event : undefined;
    if (!event || typeof event !== "object" || typeof event.type !== "string") {
      // A malformed event cannot be applied incrementally.
      scheduleRefresh();
      return;
    }
    if (event.type === "subscription_restored" || event.type === "rewind" || event.type === "replacement") {
      const replacementEpoch = typeof event.epoch === "string"
        ? event.epoch
        : typeof message.epoch === "string"
          ? message.epoch
          : null;
      resetTimeline(replacementEpoch);
      scheduleRefresh(0);
      return;
    }
    if (event.type === "timeline") {
      const seq = message.seq;
      const epoch = message.epoch;
      if (typeof seq !== "number" || !Number.isFinite(seq) || !event.item) {
        scheduleRefresh();
        return;
      }
      if (timelineEpoch && epoch && epoch !== timelineEpoch) {
        resetTimeline(epoch);
        scheduleRefresh(0);
        return;
      }
      if (!timelineEpoch && epoch) timelineEpoch = epoch;
      if (lastObservedSeq !== null && seq > lastObservedSeq + 1) {
        discardIncrementalPublication();
        scheduleRefresh(0);
        return;
      }

      const existing = tailEntries.get(seq);
      if (existing && existing.seqStart < seq) return; // replay of the last delta in a merged row
      const entry = parseEntry(event.item, event.turnId, seq, message.timestamp, true);
      // Keep raw sequences separate from the projected tail. A racing
      // snapshot may already cover just the first part of this stream.
      liveEntries.set(seq, entry);
      applyLive(seq, entry);
      lastObservedSeq = Math.max(lastObservedSeq ?? seq, seq);
      trimIncrementalTail();
      scheduleIncrementalPublication();
      return;
    }
    if (event.type === "turn_started") {
      // The stream event can precede the React agent snapshot. Keep the prior
      // turn's final card, but classify subsequent timeline rows as running.
      eventAgentStatus = snapshotAgentStatus === "running" || snapshotAgentStatus === "initializing"
        ? undefined
        : "running";
      statusRevision += 1;
      return;
    }
    if (event.type === "turn_completed" || event.type === "turn_canceled") {
      eventAgentStatus = snapshotAgentStatus === "idle" ? undefined : "idle";
      statusRevision += 1;
      if (!flushIncrementalPublication()) publishFinals();
      reconcileUnknownLiveCandidates();
      return;
    }
    if (event.type === "turn_failed") {
      eventAgentStatus = snapshotAgentStatus === "error" ? undefined : "error";
      statusRevision += 1;
      if (!flushIncrementalPublication()) publishFinals();
      reconcileUnknownLiveCandidates();
    }
  }

  function disconnect(): void {
    subscriptionVersion += 1;
    const unsubscribe = timelineUnsubscribe;
    timelineUnsubscribe = null;
    unsubscribe?.();
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
  }

  function observe(): void {
    if (stopped || !active || timelineUnsubscribe || retryTimer) return;
    const current = ++subscriptionVersion;
    function failed(): void {
      if (current !== subscriptionVersion) return;
      disconnect();
      if (stopped || !active) return;
      retryTimer = setTimeout(() => {
        retryTimer = null;
        observe();
      }, retryDelay);
      retryDelay = Math.min(30_000, retryDelay * 2);
    }
    function ready(): void {
      if (current !== subscriptionVersion) return;
      retryDelay = 1_000;
      if (!active) {
        refreshWhilePaused = true;
        return;
      }
      if (current > 1) resetTimeline(null);
      void refresh();
    }
    try {
      const cleanup = timeline.subscribe((message) => {
        if (current !== subscriptionVersion) return;
        const update = message as TimelineSubscriptionEvent | undefined;
        if (update?.event?.type === "error") {
          failed();
          return;
        }
        if (!active) {
          // A quiet remount can still reuse the subscription. Once we miss
          // a row we already need a fresh snapshot, so stop the idle feed.
          refreshWhilePaused = true;
          disconnect();
          return;
        }
        handleTimelineEvent(message as TimelineSubscriptionEvent);
      });
      if (current !== subscriptionVersion) {
        cleanup();
        void cleanup.ready?.catch(() => {});
        return;
      }
      timelineUnsubscribe = cleanup;
      // Read after the membership acknowledgement so no row can slip
      // between the initial snapshot and the first live event.
      if (cleanup.ready) void cleanup.ready.then(ready, failed);
      else ready();
    } catch {
      failed();
    }
  }

  function start(): void {
    if (started) return;
    started = true;
    active = true;
    observe();
  }

  function pause(): void {
    if (stopped || !active) return;
    active = false;
    if (refreshTimer) {
      clearTimeout(refreshTimer);
      refreshWhilePaused = true;
    }
    if (incrementalTimer) clearTimeout(incrementalTimer);
    refreshTimer = null;
    incrementalTimer = null;
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
  }

  function resume(): void {
    if (stopped || active) return;
    active = true;
    if (!timelineUnsubscribe) {
      refreshWhilePaused = false;
      observe();
    } else if (refreshWhilePaused) {
      refreshWhilePaused = false;
      resetTimeline(null);
      scheduleRefresh(0);
    } else {
      startBackfill();
    }
    if (incrementalDirty) scheduleIncrementalPublication();
  }

  function stop(): void {
    if (stopped) return;
    stopped = true;
    active = false;
    if (refreshTimer) clearTimeout(refreshTimer);
    if (incrementalTimer) clearTimeout(incrementalTimer);
    disconnect();
    refreshTimer = null;
    incrementalTimer = null;
    incrementalDirty = false;

    listeners.clear();
  }

  return {
    galleries,
    peers,
    activity(key) {
      if (!activity) {
        const entries = allEntries();
        activity = cardActivity(entries, selectFinalEntries(entries, effectiveAgentStatus()).selected);
      }
      return activity.get(key) ?? null;
    },
    get version(): number {
      return version;
    },
    start,
    pause,
    resume,
    stop,
    setAgentStatus(status: string | undefined): void {
      if (snapshotAgentStatus === status) return;
      snapshotAgentStatus = status;
      statusRevision += 1;
      if (eventAgentStatus === status) eventAgentStatus = undefined;
      const flushedIncremental = flushIncrementalPublication();
      // Paseo can publish `running` before the new user row reaches the
      // timeline. Keep the last proven final classification until timeline
      // data shows the new turn (or continued work in the same turn). Closed
      // statuses may still finalize the current tail immediately.
      const effectiveStatus = effectiveAgentStatus();
      if (effectiveStatus === "running" || effectiveStatus === "initializing") return;
      if (!flushedIncremental) publishFinals();
      reconcileUnknownLiveCandidates();
    },
    subscribe(cb: () => void): () => void {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    isFinal(messageId: string | null): boolean {
      return messageId !== null && finalTextById.has(messageId);
    },
    finalText,
    trackLiveCandidate(sourceKey: string, messageId: string | null, text: string | null): void {
      if (stopped || (messageId === null && text === null)) return;
      requestedMessages.delete(sourceKey);
      mountedMessages.delete(sourceKey);
      reconciledCompletedCandidates.delete(sourceKey);
      liveCandidates.set(sourceKey, { id: messageId, text });
      reconcileUnknownLiveCandidates();
    },
    watchUser(id, timestamp) {
      const row = { id, timestamp };
      visibleUsers.add(row);
      startBackfill();
      return () => { visibleUsers.delete(row); };
    },
    ensureKnown(sourceKey: string, messageId: string | null, text: string | null, mountTime?: number): void {
      if (stopped || (messageId === null && text === null)) return;
      liveCandidates.delete(sourceKey);
      flushIncrementalPublication();
      const request = { id: messageId, text };
      mountedMessages.set(sourceKey, request);
      const previousReconciliation = reconciledCompletedCandidates.get(sourceKey);
      // On remount only the latest eligible reply can reveal a missed close.
      // Use the same tool launch order as final cards, including late results.
      const known = messageId ? publishedMessages.get(messageId) : null;
      const earlier = known?.idSafe && known.text === text && known.turnId && known !== terminalCandidate;
      // A fling can outrun the history request. A new mount strictly
      // before our page needs that page, not another fetch of the tail.
      const historical = mountTime !== undefined && mountTime > 0 && olderCursor && !olderComplete &&
        messageId && !publishedMessages.has(messageId) &&
        mountTime < (tailEntries.get(tailEntries.oldest())?.timestamp ?? earliestTime);
      const needsTerminalReconciliation =
        !earlier && !historical && finalText(messageId, text) === null &&
        (effectiveAgentStatus() === "running" || effectiveAgentStatus() === "initializing") &&
        (
          !previousReconciliation ||
          previousReconciliation.id !== request.id ||
          previousReconciliation.text !== request.text
        );
      if (needsTerminalReconciliation) {
        reconciledCompletedCandidates.set(sourceKey, request);
        terminalReconciliationRevision = statusRevision;
        scheduleRefresh(0);
      }
      if (isKnown(request)) {
        requestedMessages.delete(sourceKey);
        if (mountTime !== undefined && known?.idSafe && known.text === text) approachHistory(known);
        return;
      }
      // One mounted source owns one lookup. A completed snapshot replaces any
      // earlier candidate instead of retaining every streamed text prefix.
      requestedMessages.set(sourceKey, request);
      startBackfill();
    },
    forgetKnown(sourceKey: string): void {
      liveCandidates.delete(sourceKey);
      requestedMessages.delete(sourceKey);
      mountedMessages.delete(sourceKey);
      reconciledCompletedCandidates.delete(sourceKey);
    },
    diagnostics(): { tailEntries: number; liveEntries: number } {
      return { tailEntries: tailEntries.size, liveEntries: liveEntries.size };
    },
  };
}

export type ReadingChoice = { parts: boolean; expanded: ReadonlySet<number> };

type StoredIndex = {
  index: AgentTurnIndex;
  reading?: Map<string, ReadingChoice>;
  references: number;
  unsubscribe: () => void;
  disposalTimer: ReturnType<typeof setTimeout> | null;
};

const stores = new Map<string, StoredIndex>();
const listeners = new Map<string, Set<() => void>>();

// Keep only explicit choices while Paseo recycles timeline rows. This map
// shares the index's host scope, grace period and cleanup. No message bodies.
export function getReadingChoice(scope: string, key: string) {
  return stores.get(scope)?.reading?.get(key);
}

export function rememberReadingChoice(scope: string, key: string, choice: ReadingChoice) {
  const store = stores.get(scope);
  if (!store) return;
  const reading = store.reading ??= new Map<string, ReadingChoice>();
  reading.delete(key);
  reading.set(key, choice);
  if (reading.size > 64) reading.delete(reading.keys().next().value!);
}

/** Distinguishes identical agent IDs exposed by different connected hosts. */
export function turnFinalScopeKey(hostId: string, agentId: string): string {
  return `${hostId.length}:${hostId}${agentId}`;
}

export type TurnFinalCardPosition = "none" | "single" | "start" | "middle" | "end";

type TurnFinalFragment = {
  sourceKey: string;
  messageId: string | null;
  text: string;
  timestamp: number;
  phase: "streaming" | "complete";
  order: number;
  visible: boolean;
  token: symbol;
};

const finalFragments = new Map<string, Map<string, TurnFinalFragment>>();
const finalFragmentSourcesByMessage = new Map<string, Map<string, Set<string>>>();
const finalFragmentListeners = new Map<string, Map<string, Set<() => void>>>();
const finalFragmentVersions = new Map<string, Map<string, number>>();
const finalFragmentTopologyVersions = new Map<string, number>();
const finalFragmentPositionCache = new Map<string, {
  fragmentVersion: number;
  indexVersion: number;
  positions: Map<string, TurnFinalCardPosition>;
}>();
const finalFragmentPositionBuilds = new Map<string, number>();
let nextFinalFragmentOrder = 1;

function hasRenderableText(text: string, previous?: TurnFinalFragment): boolean {
  // Any character outside the horizontal-rule alphabet guarantees visible
  // content, even after a rewrite. Only ambiguous runs need a prefix check.
  if (/[^\s*_-]/.test(text)) return true;
  if (previous && hasTextPrefix(text, previous.text)) {
    if (previous.visible) return true;
    text = text.slice(previous.text.length);
  }
  return hasNonSeparatorLine(text);
}

function affectedFragmentSources(
  agentId: string,
  sourceKey: string,
  previous: string | null,
  next: string | null = null,
): Iterable<string> {
  const sources = finalFragmentSourcesByMessage.get(agentId);
  const old = previous === null ? undefined : sources?.get(previous);
  const added = next === null || next === previous ? undefined : sources?.get(next);
  if (!added && (!old || (old.size === 1 && old.has(sourceKey)))) return [sourceKey];
  const affected = new Set([sourceKey]);
  if (old) for (const sibling of old) affected.add(sibling);
  if (added) for (const sibling of added) affected.add(sibling);
  return affected;
}

function updateFragmentMessageIndex(
  agentId: string,
  sourceKey: string,
  previousMessageId: string | null,
  nextMessageId: string | null,
): void {
  if (previousMessageId === nextMessageId) return;
  let sourcesByMessage = finalFragmentSourcesByMessage.get(agentId);
  if (previousMessageId !== null) {
    const previousSources = sourcesByMessage?.get(previousMessageId);
    previousSources?.delete(sourceKey);
    if (previousSources?.size === 0) sourcesByMessage?.delete(previousMessageId);
  }
  if (nextMessageId !== null) {
    sourcesByMessage ??= new Map<string, Set<string>>();
    const nextSources = sourcesByMessage.get(nextMessageId) ?? new Set<string>();
    nextSources.add(sourceKey);
    sourcesByMessage.set(nextMessageId, nextSources);
    finalFragmentSourcesByMessage.set(agentId, sourcesByMessage);
  }
  if (sourcesByMessage?.size === 0) finalFragmentSourcesByMessage.delete(agentId);
}

function notifyFinalFragments(agentId: string, sourceKeys: Iterable<string>): void {
  finalFragmentPositionCache.delete(agentId);
  finalFragmentTopologyVersions.set(
    agentId,
    (finalFragmentTopologyVersions.get(agentId) ?? 0) + 1,
  );
  const versions = finalFragmentVersions.get(agentId) ?? new Map<string, number>();
  finalFragmentVersions.set(agentId, versions);
  const listeners = finalFragmentListeners.get(agentId);
  for (const sourceKey of sourceKeys) {
    versions.set(sourceKey, (versions.get(sourceKey) ?? 0) + 1);
    for (const listener of listeners?.get(sourceKey) ?? []) listener();
  }
}

function pruneFinalFragmentSource(agentId: string, sourceKey: string): void {
  if (finalFragments.get(agentId)?.has(sourceKey)) return;
  if ((finalFragmentListeners.get(agentId)?.get(sourceKey)?.size ?? 0) > 0) return;
  const versions = finalFragmentVersions.get(agentId);
  versions?.delete(sourceKey);
  if (versions?.size === 0) finalFragmentVersions.delete(agentId);
}

export type TurnFinalFragmentInput = {
  agentId: string;
  sourceKey: string;
  virtualized?: boolean;
  messageId: string | null;
  text: string;
  timestamp: number;
  phase: "streaming" | "complete";
};

/**
 * Tracks one mounted row and updates it in place. Ordinary streaming text does
 * not change card topology, so it must not notify every sibling row.
 */
export function mountTurnFinalFragment(input: TurnFinalFragmentInput): {
  update(next: Omit<TurnFinalFragmentInput, "agentId" | "sourceKey">): void;
  release(): void;
} {
  const { agentId, sourceKey, virtualized } = input;
  const fragments = finalFragments.get(agentId) ?? new Map<string, TurnFinalFragment>();
  const token = Symbol(sourceKey);
  finalFragments.set(agentId, fragments);

  function update(next: Omit<TurnFinalFragmentInput, "agentId" | "sourceKey">): void {
    const existing = fragments.get(sourceKey);
    if (existing && existing.token !== token) return;
    const index = stores.get(agentId)?.index;
    const visible = hasRenderableText(next.text, existing);
    // Keep ordinary streaming appends local. Completion or a rewritten
    // completed row can change which sibling owns the full response.
    const previousMessageId = existing?.messageId ?? null;
    const topologyChanged = !existing ||
      existing.messageId !== next.messageId ||
      existing.timestamp !== next.timestamp ||
      existing.visible !== visible ||
      existing.phase !== next.phase ||
      (next.phase === "complete" && existing.text !== next.text);
    let affected: Iterable<string> | undefined;
    if (existing && !topologyChanged) {
      // Only the text changes while the same visible fragment grows.
      existing.text = next.text;
    } else {
      affected = affectedFragmentSources(agentId, sourceKey, previousMessageId, next.messageId);
      fragments.set(sourceKey, {
        sourceKey,
        messageId: next.messageId,
        text: next.text,
        timestamp: next.timestamp,
        phase: next.phase,
        order: existing?.order ?? nextFinalFragmentOrder++,
        visible,
        token,
      });
      updateFragmentMessageIndex(agentId, sourceKey, previousMessageId, next.messageId);
    }
    if (next.phase === "streaming") index?.trackLiveCandidate(sourceKey, next.messageId, next.text);
    else {
      // The mount and update effects can report the same initial snapshot.
      const mountTime = virtualized && (!existing || !topologyChanged) ? next.timestamp : undefined;
      index?.ensureKnown(sourceKey, next.messageId, next.text, mountTime);
    }
    if (affected) notifyFinalFragments(agentId, affected);
  }

  update(input);
  return {
    update,
    release(): void {
      const current = finalFragments.get(agentId)?.get(sourceKey);
      if (!current || current.token !== token) return;
      const affected = affectedFragmentSources(agentId, sourceKey, current.messageId);
      updateFragmentMessageIndex(agentId, sourceKey, current.messageId, null);
      fragments.delete(sourceKey);
      stores.get(agentId)?.index.forgetKnown(sourceKey);
      if (fragments.size === 0) finalFragments.delete(agentId);
      notifyFinalFragments(agentId, affected);
      pruneFinalFragmentSource(agentId, sourceKey);
    },
  };
}

/** Compatibility helper for tests and one-shot consumers. */
export function retainTurnFinalFragment(input: TurnFinalFragmentInput): () => void {
  const mounted = mountTurnFinalFragment(input);
  return () => mounted.release();
}

export function subscribeTurnFinalFragments(
  agentId: string,
  sourceKey: string,
  listener: () => void,
): () => void {
  const agentListeners = finalFragmentListeners.get(agentId) ?? new Map<string, Set<() => void>>();
  const sourceListeners = agentListeners.get(sourceKey) ?? new Set<() => void>();
  sourceListeners.add(listener);
  agentListeners.set(sourceKey, sourceListeners);
  finalFragmentListeners.set(agentId, agentListeners);
  return () => {
    sourceListeners.delete(listener);
    if (sourceListeners.size === 0) agentListeners.delete(sourceKey);
    if (agentListeners.size === 0) finalFragmentListeners.delete(agentId);
    pruneFinalFragmentSource(agentId, sourceKey);
  };
}

export function turnFinalFragmentVersion(agentId: string, sourceKey: string): number {
  return finalFragmentVersions.get(agentId)?.get(sourceKey) ?? 0;
}

/**
 * Returns one visual slice position for a live merged message. No row is
 * hidden: adjacent slices supply one continuous card around their own text.
 */
export function getTurnFinalCardPosition(
  agentId: string,
  sourceKey: string,
): TurnFinalCardPosition {
  const fragments = finalFragments.get(agentId);
  const index = stores.get(agentId)?.index;
  if (!fragments || !index) return "none";
  const fragmentVersion = finalFragmentTopologyVersions.get(agentId) ?? 0;
  const cached = finalFragmentPositionCache.get(agentId);
  if (cached && cached.fragmentVersion === fragmentVersion && cached.indexVersion === index.version) {
    return cached.positions.get(sourceKey) ?? "none";
  }

  // Scrolling mounts one row at a time. Only split final messages need
  // the relative positions of other fragments.
  const own = fragments.get(sourceKey);
  if (!own?.visible) return "none";
  if (own.messageId === null || !index.isFinal(own.messageId)) {
    return index.finalText(own.messageId, own.text) === null ? "none" : "single";
  }
  if (finalFragmentSourcesByMessage.get(agentId)?.get(own.messageId)?.size === 1) return "single";

  const positions = new Map<string, TurnFinalCardPosition>();
  const groups = new Map<string, TurnFinalFragment[]>();
  for (const fragment of fragments.values()) {
    if (!fragment.visible) continue;
    if (fragment.messageId !== null && index.isFinal(fragment.messageId)) {
      const siblings = groups.get(fragment.messageId) ?? [];
      siblings.push(fragment);
      groups.set(fragment.messageId, siblings);
    } else if (index.finalText(fragment.messageId, fragment.text) !== null) {
      positions.set(fragment.sourceKey, "single");
    }
  }
  for (const [messageId, siblings] of groups) {
    if (siblings.length === 1) {
      positions.set(siblings[0].sourceKey, "single");
      continue;
    }
    // A short fragment may repeat the entire answer from a different turn.
    // Only the indexed text for this message can replace its other slices.
    const full = index.finalText(messageId, null);
    const canonical = full && canonicalAssistantText(full);
    const consolidated = canonical && siblings.find(candidate => canonicalAssistantText(candidate.text) === canonical);
    if (consolidated) {
      positions.set(consolidated.sourceKey, "single");
      continue;
    }
    siblings.sort((a, b) => a.timestamp - b.timestamp || a.order - b.order);
    siblings.forEach((fragment, position) => {
      positions.set(
        fragment.sourceKey,
        position === 0 ? "start" : position === siblings.length - 1 ? "end" : "middle",
      );
    });
  }
  finalFragmentPositionBuilds.set(agentId, (finalFragmentPositionBuilds.get(agentId) ?? 0) + 1);
  finalFragmentPositionCache.set(agentId, { fragmentVersion, indexVersion: index.version, positions });
  return positions.get(sourceKey) ?? "none";
}

/** One provider message may have several mounted renderers before consolidation. */
export function reviewFragmentRole(scope: string, key: string): "only" | "first" | "part" | "hidden" {
  const rows = finalFragments.get(scope);
  const own = rows?.get(key);
  if (!own?.messageId) return "only";
  if (!own.visible) return "hidden";
  const siblings = finalFragmentSourcesByMessage.get(scope)?.get(own.messageId);
  if (!siblings || siblings.size < 2) return "only";
  const position = getTurnFinalCardPosition(scope, key);
  if (position === "single") return "only";
  if (position === "start") return "first";
  if (position !== "none") return "part";
  // Live siblings may not have a final position yet. Only one can carry a
  // general comment. Once the consolidated row mounts it owns all comments.
  let role: "only" | "first" | "part" = "only";
  for (const otherKey of siblings) {
    const other = rows?.get(otherKey);
    if (!other?.visible || other === own) continue;
    if (getTurnFinalCardPosition(scope, otherKey) === "single") return "hidden";
    if (role === "only") role = "first";
    if (other.timestamp < own.timestamp || (other.timestamp === own.timestamp && other.order < own.order)) role = "part";
  }
  return role;
}

/** A virtualized sibling may be the only mounted slice of a larger reply. */
export function matchesFinalText(text: string, final: string) {
  return text === final || canonicalAssistantText(text) === canonicalAssistantText(final);
}

/** Exact completed response owned by the visible end of one final card. */
export function getTurnFinalCardText(agentId: string, sourceKey: string): string | null {
  const position = getTurnFinalCardPosition(agentId, sourceKey);
  if (position !== "single" && position !== "end") return null;
  const fragment = finalFragments.get(agentId)?.get(sourceKey);
  const index = stores.get(agentId)?.index;
  if (!fragment || !index) return null;
  return index.finalText(fragment.messageId, fragment.text);
}

const TURN_INDEX_GRACE_MS = 120_000;

function disposeStoredIndex(agentId: string, stored: StoredIndex): void {
  if (stores.get(agentId) !== stored) return;
  if (stored.disposalTimer) clearTimeout(stored.disposalTimer);
  stored.disposalTimer = null;
  stored.unsubscribe();
  stored.index.stop();
  forgetTimelineUsers(agentId);
  stores.delete(agentId);
}

/** Register a visible user row after retaining its agent's shared timeline. */
export function retainTimelineUser(scope: string, id: string | null, timestamp: number): () => void {
  return stores.get(scope)?.index.watchUser(id, timestamp) ?? (() => {});
}

export function subscribeTimelineGallery(scope: string, source: GallerySource, listener: () => void) {
  return stores.get(scope)?.index.galleries.subscribe(source, listener) ?? (() => {});
}

export function getTimelineGallery(scope: string, source: GallerySource) {
  return stores.get(scope)?.index.galleries.get(source);
}

export function subscribePeerGroup(scope: string, row: PeerDelivery, listener: () => void, slot?: PeerSlot) {
  return stores.get(scope)?.index.peers.subscribe(row, listener, slot) ?? (() => {});
}

export function getPeerGroup(scope: string, row: PeerDelivery) {
  return stores.get(scope)?.index.peers.get(row);
}

/** Retains one shared index per agent and keeps it warm across virtualized remounts. */
export function retainTurnIndex(
  agentId: string,
  timeline: TimelineHandle,
  graceMs = TURN_INDEX_GRACE_MS,
): () => void {
  let stored = stores.get(agentId);
  if (!stored) {
    try {
      const index = createAgentTurnIndex(timeline, agentId);
      const unsubscribe = index.subscribe(() => {
        for (const listener of listeners.get(agentId) ?? []) listener();
      });
      stored = { index, references: 0, unsubscribe, disposalTimer: null };
      stores.set(agentId, stored);
      index.start();
      for (const fragment of finalFragments.get(agentId)?.values() ?? []) {
        if (fragment.phase === "complete") {
          index.ensureKnown(fragment.sourceKey, fragment.messageId, fragment.text);
        } else {
          index.trackLiveCandidate(fragment.sourceKey, fragment.messageId, fragment.text);
        }
      }
    } catch {
      return () => {};
    }
  }
  if (stored.disposalTimer) clearTimeout(stored.disposalTimer);
  stored.disposalTimer = null;
  if (stored.references === 0) stored.index.resume();
  stored.references += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const current = stores.get(agentId);
    if (!current || current !== stored) return;
    current.references -= 1;
    if (current.references > 0) return;
    current.index.pause();
    if (graceMs <= 0) {
      disposeStoredIndex(agentId, current);
      return;
    }
    current.disposalTimer = setTimeout(() => {
      if (current.references === 0) disposeStoredIndex(agentId, current);
    }, graceMs);
    (current.disposalTimer as unknown as { unref?: () => void }).unref?.();
  };
}

/** Immediate plugin lifecycle boundary; no grace period survives a reload. */
export function disposeTurnIndexes(): void {
  for (const [agentId, stored] of stores) disposeStoredIndex(agentId, stored);
  stores.clear();
  disposeTimelineUsers();
  listeners.clear();
  finalFragments.clear();
  finalFragmentSourcesByMessage.clear();
  finalFragmentListeners.clear();
  finalFragmentVersions.clear();
  finalFragmentTopologyVersions.clear();
  finalFragmentPositionCache.clear();
  finalFragmentPositionBuilds.clear();
}

export function subscribeTurnIndex(agentId: string, cb: () => void): () => void {
  const agentListeners = listeners.get(agentId) ?? new Set<() => void>();
  agentListeners.add(cb);
  listeners.set(agentId, agentListeners);
  return () => {
    agentListeners.delete(cb);
    if (agentListeners.size === 0) listeners.delete(agentId);
  };
}

export function turnIndexVersion(agentId: string): number {
  return stores.get(agentId)?.index.version ?? 0;
}

export function turnCardActivity(scope: string, key: string) {
  return stores.get(scope)?.index.activity(key) ?? null;
}

export function turnIndexDiagnostics(agentId: string): { tailEntries: number; liveEntries: number } {
  return stores.get(agentId)?.index.diagnostics() ?? { tailEntries: 0, liveEntries: 0 };
}

export function isTurnFinalMessage(agentId: string, messageId: string | null): boolean {
  return stores.get(agentId)?.index.isFinal(messageId) ?? false;
}

export function isTurnFinalText(agentId: string, text: string | null): boolean {
  return stores.get(agentId)?.index.finalText(null, text) != null;
}

/** Applies the host agent snapshot without waiting for another timeline RPC. */
export function updateTurnAgentStatus(agentId: string, status: string | undefined): void {
  stores.get(agentId)?.index.setAgentStatus(status);
}

export function turnFinalFragmentDiagnostics(agentId: string): { positionBuilds: number } {
  return { positionBuilds: finalFragmentPositionBuilds.get(agentId) ?? 0 };
}

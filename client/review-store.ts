import {
  compareReviewCommentVersions,
  sameCodeLineAnchor,
  sameReviewTarget,
  type ReviewTarget,
  type CodeLineAnchor,
  type ReviewComment,
} from "../shared/review.ts";

type Listener = () => void;
type CommentKey = Pick<ReviewComment, "agentId" | "id">;

/** Owned by one editor, including across reader cell remounts. Only its
 * input and actions subscribe. Keystrokes never invalidate a whole reply. */
export function createCommentDraft(initial: string) {
  let value = initial;
  const subscribers = new Set<Listener>();
  return {
    read: () => value,
    hasText: () => !!value.trim(),
    write(next: string) {
      if (value === next) return;
      value = next;
      for (const listener of subscribers) listener();
    },
    subscribe(listener: Listener) {
      subscribers.add(listener);
      return () => { subscribers.delete(listener); };
    },
  };
}

type AgentComments = {
  comments: ReviewComment[];
  pending: number;
  sources: Map<string, ReviewComment[]>;
};
const commentsByAgent = new Map<string, AgentComments>();
const listeners = new Map<string, Set<Listener>>();
const sourceListeners = new Map<string, Set<Listener>>();
const persistenceListeners = new Set<(agentId: string, pending: boolean) => void>();
/** Keep unacknowledged deletions until a complete refresh confirms the live list. */
const tombstones = new Map<string, Set<string>>();

function addTombstones(agentId: string, ids: string[]): void {
  if (ids.length === 0) return;
  const set = tombstones.get(agentId) ?? new Set<string>();
  for (const id of ids) set.add(id);
  tombstones.set(agentId, set);
}

function reviewSourceIndexKey(
  agentId: string,
  messageId: string | null,
  sourceKey: string | null | undefined,
): string {
  return JSON.stringify([
    agentId,
    messageId === null ? "source" : "message",
    messageId ?? sourceKey ?? "",
  ]);
}

/** Rebuild only this conversation. Reuse unchanged row snapshots for React. */
function replaceComments(agentId: string, comments: ReviewComment[]) {
  const previous = commentsByAgent.get(agentId)?.sources;
  const sources = new Map<string, ReviewComment[]>();
  let pending = 0;
  for (const comment of comments) {
    if (comment.status === "pending") pending++;
    if (comment.messageId === null && !comment.sourceKey) continue;
    const key = reviewSourceIndexKey(agentId, comment.messageId, comment.sourceKey);
    const bucket = sources.get(key) ?? [];
    bucket.push(comment);
    sources.set(key, bucket);
  }
  const changed = new Set<Listener>();
  function notifySource(key: string) {
    for (const listener of sourceListeners.get(key) ?? []) changed.add(listener);
  }
  for (const [key, bucket] of sources) {
    const old = previous?.get(key);
    if (old && old.length === bucket.length && old.every((comment, i) => comment === bucket[i])) {
      sources.set(key, old);
    } else notifySource(key);
  }
  if (previous) for (const key of previous.keys()) if (!sources.has(key)) notifySource(key);
  publishComments(agentId, { comments, pending, sources }, changed);
}

function publishComments(agentId: string, state: AgentComments, changed: Set<Listener>) {
  if (state.comments.length) commentsByAgent.set(agentId, state);
  else commentsByAgent.delete(agentId);
  for (const listener of listeners.get(agentId) ?? []) listener();
  for (const listener of changed) listener();
}

function touchComment(comment: ReviewComment, patch: Partial<ReviewComment>): ReviewComment {
  const updated = {
    ...comment,
    ...patch,
    revision: (comment.revision ?? 0) + 1,
    updatedAt: new Date().toISOString(),
  };
  if (updated.status === "pending") delete updated.sentAtMs;
  return updated;
}

export function subscribe(agentId: string, listener: Listener): () => void {
  const bucket = listeners.get(agentId) ?? new Set<Listener>();
  bucket.add(listener);
  listeners.set(agentId, bucket);
  return () => {
    bucket.delete(listener);
    if (!bucket.size) listeners.delete(agentId);
  };
}

export function subscribePersistence(
  listener: (agentId: string, pending: boolean) => void,
): () => void {
  persistenceListeners.add(listener);
  return () => persistenceListeners.delete(listener);
}

function emitPersistence(agentId: string): void {
  const pending = hasPendingSaves(agentId);
  for (const listener of persistenceListeners) listener(agentId, pending);
}

export function getComments(): ReviewComment[] {
  return Array.from(commentsByAgent.values()).flatMap(bucket => bucket.comments);
}

export function getCommentsForAgent(agentId: string): ReviewComment[] {
  return commentsByAgent.get(agentId)?.comments ?? EMPTY_COMMENTS;
}

export function getPendingCount(agentId: string): number {
  return commentsByAgent.get(agentId)?.pending ?? 0;
}

// Older devices could allocate the same comment ID in different conversations.
function findComment({ agentId, id }: CommentKey) {
  return getCommentsForAgent(agentId).find(comment => comment.id === id);
}

/** Stable message/source snapshot used by one mounted timeline row. */
export function getCommentsForSource(
  agentId: string,
  messageId: string | null,
  sourceKey: string,
): ReviewComment[] {
  const sources = commentsByAgent.get(agentId)?.sources;
  if (!sources) return EMPTY_COMMENTS;
  const streaming = sources.get(reviewSourceIndexKey(agentId, null, sourceKey));
  if (messageId === null) return streaming ?? EMPTY_COMMENTS;
  const saved = sources.get(reviewSourceIndexKey(agentId, messageId, sourceKey));
  if (!saved) return streaming ?? EMPTY_COMMENTS;
  if (!streaming) return saved;
  // Keep the snapshot stable until relocation moves the last streaming anchor.
  let bySource = combinedComments.get(saved);
  if (!bySource) combinedComments.set(saved, bySource = new WeakMap());
  let combined = bySource.get(streaming);
  if (!combined) bySource.set(streaming, combined = [...saved, ...streaming]);
  return combined;
}

const combinedComments = new WeakMap<ReviewComment[], WeakMap<ReviewComment[], ReviewComment[]>>();

/** Notifies only the mounted row whose comment snapshot actually changed. */
export function subscribeCommentsForSource(
  agentId: string,
  messageId: string | null,
  sourceKey: string,
  listener: Listener,
): () => void {
  const keys = [reviewSourceIndexKey(agentId, null, sourceKey)];
  if (messageId !== null) keys.push(reviewSourceIndexKey(agentId, messageId, sourceKey));
  for (const key of keys) {
    const bucket = sourceListeners.get(key) ?? new Set<Listener>();
    bucket.add(listener);
    sourceListeners.set(key, bucket);
  }
  return () => {
    for (const key of keys) {
      const bucket = sourceListeners.get(key);
      bucket?.delete(listener);
      if (bucket?.size === 0) sourceListeners.delete(key);
    }
  };
}

const EMPTY_COMMENTS: ReviewComment[] = [];

let nextId = 0;

export function addComment(input: {
  agentId: string;
  messageId: string | null;
  paragraphIndex: number;
  /** Zero-based list item index when the comment targets one list item. */
  itemIndex?: number | null;
  codeAnchor?: CodeLineAnchor | null;
  target?: ReviewTarget | null;
  paragraphText: string;
  text: string;
  sourceKey?: string | null;
}): ReviewComment {
  const now = new Date().toISOString();
  const comment: ReviewComment = {
    id: `c${Date.now()}-${nextId++}-${Math.random().toString(36).slice(2)}`,
    agentId: input.agentId,
    messageId: input.messageId,
    paragraphIndex: input.paragraphIndex,
    itemIndex: input.itemIndex ?? null,
    codeAnchor: input.codeAnchor ?? null,
    target: input.target ?? null,
    paragraphText: input.paragraphText,
    text: input.text,
    createdAt: now,
    updatedAt: now,
    revision: 1,
    sourceKey: input.sourceKey ?? null,
    status: "pending",
  };
  // Guard against accidental duplicates from double submissions.
  const comments = getCommentsForAgent(comment.agentId);
  const duplicate = comments.find(
    (existing) =>
      existing.status === "pending" &&
      existing.messageId === comment.messageId &&
      existing.sourceKey === comment.sourceKey &&
      existing.paragraphIndex === comment.paragraphIndex &&
      existing.itemIndex === comment.itemIndex &&
      sameCodeLineAnchor(existing.codeAnchor, comment.codeAnchor) &&
      sameReviewTarget(existing.target, comment.target) &&
      existing.paragraphText === comment.paragraphText &&
      existing.text === comment.text,
  );
  if (duplicate) return duplicate;
  replaceComments(comment.agentId, [...comments, comment]);
  autoSave(comment.agentId);
  return comment;
}

/** Moving an anchor or marking it sent does not invalidate a text edit. */
export function editConflict(original: ReviewComment) {
  return findComment(original)?.text !== original.text;
}

/** Recheck at submit time. A remote update can arrive between paint and keypress. */
export function saveCommentEdit(original: ReviewComment, draft: string, asNew: boolean) {
  const text = draft.trim();
  if (!text) return null;
  if (asNew) return addComment({ ...original, text });
  if (editConflict(original)) return null;
  return updateComment(original, text);
}

/**
 * Edits a comment's text. Editing a sent comment re-opens it: the new text has
 * not been sent yet. No-op when the text is unchanged.
 */
export function updateComment(key: CommentKey, text: string): ReviewComment | null {
  const trimmed = text.trim();
  if (trimmed.length === 0) return null;
  const existing = findComment(key);
  if (!existing || existing.text === trimmed) return existing ?? null;
  const updated = touchComment(existing, { text: trimmed, status: "pending" });
  replaceComment(existing, updated);
  return updated;
}

function replaceComment(existing: ReviewComment, updated: ReviewComment) {
  const { agentId, messageId, sourceKey } = existing;
  const key = reviewSourceIndexKey(agentId, messageId, sourceKey);
  const state = commentsByAgent.get(agentId);
  const row = state?.sources.get(key);
  const replace = (comment: ReviewComment) => comment === existing ? updated : comment;
  const comments = getCommentsForAgent(agentId).map(replace);
  if (state && row && messageId === updated.messageId && sourceKey === updated.sourceKey) {
    // Only the index is private. Publish new arrays for both snapshots and
    // capture the listeners before an agent subscriber can change them.
    let pending = state.pending;
    state.sources.set(key, row.map(comment => {
      if (comment === existing && existing.status !== updated.status) {
        pending += updated.status === "pending" ? 1 : -1;
      }
      return replace(comment);
    }));
    publishComments(agentId, { comments, pending, sources: state.sources }, new Set(sourceListeners.get(key)));
  } else {
    replaceComments(agentId, comments);
  }
  autoSave(agentId);
}

/** Move only this mounted stream's drafts, also when the provider never assigns an ID. */
export function finishStreamingComments(agentId: string, streamKey: string, completedKey: string, messageId: string | null) {
  if (!getCommentsForSource(agentId, null, streamKey).length) return;
  replaceComments(agentId, getCommentsForAgent(agentId).map(comment =>
    comment.messageId === null && comment.sourceKey === streamKey
      ? touchComment(comment, { messageId, sourceKey: messageId === null ? completedKey : null })
      : comment,
  ));
  autoSave(agentId);
}

/**
 * Fixes anchors captured during streaming: once the complete message id and
 * final paragraph layout are known, the comment re-binds to the paragraph its
 * text actually lives in. Keeps the status untouched.
 */
export function relocateComment(
  key: CommentKey,
  messageId: string | null,
  paragraphIndex: number,
  codeAnchor?: CodeLineAnchor | null,
  target?: ReviewTarget | null,
  itemIndex?: number,
): ReviewComment | null {
  const existing = findComment(key);
  if (!existing) return null;
  if (
    existing.messageId === messageId &&
    existing.paragraphIndex === paragraphIndex &&
    (itemIndex === undefined || existing.itemIndex === itemIndex) &&
    (codeAnchor === undefined || sameCodeLineAnchor(existing.codeAnchor, codeAnchor)) &&
    (target === undefined || sameReviewTarget(existing.target, target)) &&
    (messageId === null || existing.sourceKey == null)
  ) {
    return existing;
  }
  const updated = touchComment(existing, {
    messageId,
    paragraphIndex,
    ...(itemIndex === undefined ? {} : { itemIndex }),
    ...(codeAnchor === undefined ? {} : { codeAnchor }),
    ...(target === undefined ? {} : { target }),
    sourceKey: messageId === null ? existing.sourceKey : null,
  });
  replaceComment(existing, updated);
  return updated;
}

/** Marks only the exact comment versions included in a successful send. */
export function markCommentsSent(sentComments: readonly ReviewComment[]): void {
  const sentAtMs = Date.now();
  const byAgent = new Map<string, Map<string, ReviewComment>>();
  for (const comment of sentComments) {
    const expected = byAgent.get(comment.agentId) ?? new Map<string, ReviewComment>();
    expected.set(comment.id, comment);
    byAgent.set(comment.agentId, expected);
  }
  for (const [agentId, expected] of byAgent) {
    let changed = false;
    const next = getCommentsForAgent(agentId).map(comment => {
      const sentVersion = expected.get(comment.id);
      if (comment.status !== "pending" || !sentVersion ||
          compareReviewCommentVersions(comment, sentVersion) !== 0) return comment;
      changed = true;
      // Preserve the content revision so a concurrent edit still wins.
      return { ...comment, status: "sent" as const, sentAtMs };
    });
    if (changed) {
      replaceComments(agentId, next);
      autoSave(agentId);
    }
  }
}

/** Reopening advances the revision so a delayed receipt cannot mark it sent again. */
export function reopenComment(displayed: ReviewComment): void {
  const existing = findComment(displayed);
  if (!existing || existing.status !== "sent" || compareReviewCommentVersions(existing, displayed) !== 0) return;
  replaceComment(existing, touchComment(existing, { status: "pending" }));
}

export function removeComment(displayed: ReviewComment): void {
  const removed = findComment(displayed);
  // Reopening or moving a comment can change its version without changing its text.
  if (!removed || removed.status !== "pending" || compareReviewCommentVersions(removed, displayed) !== 0) return;
  addTombstones(removed.agentId, [removed.id]);
  replaceComments(removed.agentId, getCommentsForAgent(removed.agentId).filter(comment => comment !== removed));
  autoSave(removed.agentId);
}

/** The panel may reorder the immutable comments, but must confirm every current version. */
export function clearAgent(agentId: string, confirmed: readonly ReviewComment[]): boolean {
  const current = getCommentsForAgent(agentId);
  const included = new Set(confirmed);
  if (current.length !== included.size || current.some(comment => !included.has(comment))) return false;
  if (current.length) {
    addTombstones(agentId, current.map(comment => comment.id));
    replaceComments(agentId, []);
    autoSave(agentId);
  }
  return true;
}

// --- Cross-process persistence ----------------------------------------------

type PersistFn = (input: {
  agentId: string;
  comments: ReviewComment[];
  deleted?: string[];
}) => Promise<unknown>;

/**
 * Save function registered by the app shell (client.rpc is only available on
 * the client context, not inside React). Every mutation auto-saves so statuses
 * survive device switches even when the panel is not open.
 */
let persistFn: PersistFn | null = null;

const DEFAULT_CLEANUP_TIMEOUT_MS = 5_000;

type PersistRegistrationOptions = {
  cleanupTimeoutMs?: number;
};

export function registerPersist(
  fn: PersistFn,
  options: PersistRegistrationOptions = {},
): () => Promise<void> {
  persistFn = fn;
  for (const agentId of dirtyAgents) scheduleSave(agentId, 0);
  return async () => {
    if (persistFn !== fn) return;
    persistFn = null;
    const agents = new Set<string>([
      ...dirtyAgents,
      ...saveTimers.keys(),
      ...saveChains.keys(),
    ]);
    for (const [agentId, timer] of saveTimers) {
      clearTimeout(timer);
      saveTimers.delete(agentId);
    }
    const cleanupTimeoutMs = Math.max(0, options.cleanupTimeoutMs ?? DEFAULT_CLEANUP_TIMEOUT_MS);
    await Promise.all(
      [...agents].map((agentId) => flushAgentOnCleanup(agentId, fn, cleanupTimeoutMs)),
    );
  };
}

function autoSave(agentId: string): void {
  dirtyAgents.add(agentId);
  localVersions.set(agentId, (localVersions.get(agentId) ?? 0) + 1);
  emitPersistence(agentId);
  if (persistFn) scheduleSave(agentId, SAVE_DEBOUNCE_MS);
}

// --- Server sync ------------------------------------------------------------

const saveTimers = new Map<string, ReturnType<typeof setTimeout>>();
const saveChains = new Map<string, Promise<void>>();
const dirtyAgents = new Set<string>();
const localVersions = new Map<string, number>();
const retryAttempts = new Map<string, number>();
const SAVE_DEBOUNCE_MS = 300;
const RETRY_BASE_MS = 500;
const RETRY_MAX_MS = 30_000;
const FINAL_SAVE_ATTEMPTS = 3;

type Settlement = { kind: "fulfilled" } | { kind: "rejected"; error: unknown } | { kind: "timed-out" };

async function settleWithin(promise: Promise<unknown>, timeoutMs: number): Promise<Settlement> {
  if (timeoutMs <= 0) return { kind: "timed-out" };
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise.then(
        (): Settlement => ({ kind: "fulfilled" }),
        (error): Settlement => ({ kind: "rejected", error }),
      ),
      new Promise<Settlement>((resolve) => {
        timer = setTimeout(() => resolve({ kind: "timed-out" }), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function flushAgentOnCleanup(
  agentId: string,
  save: PersistFn,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const remaining = (): number => Math.max(0, deadline - Date.now());
  // Let any already-issued RPC settle first. Its completion may have cleared
  // the dirty bit, avoiding a duplicate final write.
  const existing = saveChains.get(agentId);
  if (existing) {
    const settlement = await settleWithin(existing, remaining());
    if (settlement.kind === "timed-out") {
      console.error("inline-review: final comment save timed out");
      return;
    }
  }
  let lastError: unknown;
  for (let attempt = 0; attempt < FINAL_SAVE_ATTEMPTS && dirtyAgents.has(agentId); attempt += 1) {
    const remainingMs = remaining();
    if (remainingMs <= 0) {
      console.error("inline-review: final comment save timed out");
      return;
    }
    const operation = queueSave(agentId, save, false);
    const settlement = await settleWithin(operation, remainingMs);
    if (settlement.kind === "timed-out") {
      console.error("inline-review: final comment save timed out");
      return;
    }
    if (settlement.kind === "rejected") {
      lastError = settlement.error;
      if (attempt + 1 < FINAL_SAVE_ATTEMPTS && remaining() > 0) {
        await new Promise<void>((resolve) =>
          setTimeout(resolve, Math.min(100 * 2 ** attempt, remaining())),
        );
      }
    }
  }
  if (dirtyAgents.has(agentId)) {
    console.error("inline-review: final comment save failed", lastError);
    throw lastError instanceof Error ? lastError : new Error("Final comment save failed");
  }
}

/**
 * True while local mutations have not reached the daemon yet: refreshes wait
 * so a stale response cannot overwrite an edit or resurrect a deletion.
 */
export function hasPendingSaves(agentId: string): boolean {
  return dirtyAgents.has(agentId) || saveTimers.has(agentId) || saveChains.has(agentId);
}

export function hasSaveError(agentId: string): boolean {
  return retryAttempts.has(agentId);
}

/** Unmounting never deletes persisted data. Keep pending versions for a send
 * that may still be awaiting acknowledgement after its tab was closed. */
export function releaseSentHistory(agentId: string) {
  if (hasPendingSaves(agentId)) return;
  const bucket = commentsByAgent.get(agentId);
  if (bucket && bucket.pending < bucket.comments.length) {
    replaceComments(agentId, bucket.comments.filter(comment => comment.status === "pending"));
  }
  tombstones.delete(agentId);
  localVersions.delete(agentId);
}

function saveSnapshot(agentId: string): {
  payload: { agentId: string; comments: ReviewComment[]; deleted: string[] };
  version: number;
} {
  return {
    payload: {
      agentId,
      comments: getCommentsForAgent(agentId),
      deleted: [...(tombstones.get(agentId) ?? [])],
    },
    version: localVersions.get(agentId) ?? 0,
  };
}

function queueSave(agentId: string, save: PersistFn, retry = true): Promise<void> {
  const snapshot = saveSnapshot(agentId);
  const previous = saveChains.get(agentId) ?? Promise.resolve();
  const operation = previous.catch(() => {}).then(async () => {
    await save(snapshot.payload);
  });
  saveChains.set(agentId, operation);
  void operation.then(
    () => finishSave(agentId, operation, snapshot.version, true, save, retry),
    (error) => finishSave(agentId, operation, snapshot.version, false, save, retry, error),
  );
  return operation;
}

function finishSave(
  agentId: string,
  operation: Promise<void>,
  savedVersion: number,
  succeeded: boolean,
  save: PersistFn,
  retry: boolean,
  error?: unknown,
): void {
  if (succeeded) {
    retryAttempts.delete(agentId);
    if ((localVersions.get(agentId) ?? 0) === savedVersion) dirtyAgents.delete(agentId);
  } else {
    dirtyAgents.add(agentId);
    console.error("inline-review: comment save failed", error);
  }
  // A newer queued snapshot already owns the retry and clean notification.
  if (saveChains.get(agentId) !== operation) return;
  saveChains.delete(agentId);
  if (persistFn === save && dirtyAgents.has(agentId)) {
    if (succeeded) {
      scheduleSave(agentId, 0);
    } else if (retry) {
      const attempt = (retryAttempts.get(agentId) ?? 0) + 1;
      retryAttempts.set(agentId, attempt);
      scheduleSave(agentId, Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (attempt - 1)));
    }
  }
  emitPersistence(agentId);
}

/** Pushes the agent's comments to the daemon store, debounced per agent. */
function scheduleSave(agentId: string, delayMs: number): void {
  const previous = saveTimers.get(agentId);
  if (previous) clearTimeout(previous);
  saveTimers.set(
    agentId,
    setTimeout(() => {
      saveTimers.delete(agentId);
      const save = persistFn;
      if (!save || !dirtyAgents.has(agentId)) return;
      void queueSave(agentId, save).catch(() => {
        // finishSave retains dirty state and schedules the retry.
      });
    }, delayMs),
  );
}

/** Flushes the latest local snapshot and reports persistence failures. */
export function persistAgentNow(agentId: string): Promise<void> {
  const save = persistFn;
  if (!save) return Promise.reject(new Error("Comment persistence is not registered"));
  const timer = saveTimers.get(agentId);
  if (timer) {
    clearTimeout(timer);
    saveTimers.delete(agentId);
  }
  return queueSave(agentId, save);
}

/**
 * A complete refresh follows the last local save and replaces the set of IDs.
 * A partial refresh must retain local-only drafts. In both cases a newer
 * edit wins, even if a stale device received a delivery receipt later.
 */
export function hydrate(
  agentId: string,
  serverComments: ReviewComment[],
  deleted: string[] = [],
  { complete = false } = {},
): void {
  // Deletions from other devices win over local copies, so a stale device
  // cannot resurrect a removed comment.
  if (complete) tombstones.delete(agentId);
  addTombstones(agentId, deleted);
  const deletedIds = tombstones.get(agentId) ?? new Set<string>();
  const known = new Map(
    getCommentsForAgent(agentId)
      .filter(comment => !deletedIds.has(comment.id))
      .map((comment) => [comment.id, comment]),
  );
  const merged: ReviewComment[] = [];
  for (const serverComment of serverComments) {
    // A tombstone (local delete or deletion from another device) always wins,
    // even when the server copy is still in flight from a stale device save.
    if (serverComment.agentId !== agentId || deletedIds.has(serverComment.id)) continue;
    const local = known.get(serverComment.id);
    if (local) {
      const order = compareReviewCommentVersions(serverComment, local);
      // The daemon can clamp a fast client clock. Keep its time on later anchor moves.
      const corrected = complete && order === 0 && serverComment.sentAtMs !== undefined &&
        serverComment.sentAtMs !== local.sentAtMs;
      merged.push(order > 0 || corrected ? serverComment : local);
      known.delete(serverComment.id);
    } else {
      merged.push(serverComment);
    }
  }
  if (!complete) {
    // A partial merge cannot discard local comments the server has never seen.
    for (const local of known.values()) merged.push(local);
  }
  const previous = getCommentsForAgent(agentId);
  if (
    previous.length === merged.length &&
    previous.every((comment, index) => comment === merged[index])
  ) {
    return;
  }
  replaceComments(agentId, merged);
}

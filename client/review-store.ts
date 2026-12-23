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

let comments: ReviewComment[] = [];
let commentsByAgent = new Map<string, ReviewComment[]>();
let commentsBySource = new Map<string, ReviewComment[]>();
const listeners = new Set<Listener>();
const sourceListeners = new Map<string, Set<Listener>>();
const persistenceListeners = new Set<(agentId: string, pending: boolean) => void>();
/**
 * Comment ids deleted on any device (this one included). They travel with
 * every save and block resurrection from stale device copies.
 */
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

function stableBuckets(
  previous: Map<string, ReviewComment[]>,
  next: Map<string, ReviewComment[]>,
): Map<string, ReviewComment[]> {
  for (const [key, bucket] of next) {
    const old = previous.get(key);
    if (
      old &&
      old.length === bucket.length &&
      old.every((comment, index) => comment === bucket[index])
    ) {
      next.set(key, old);
    }
  }
  return next;
}

function emit(): void {
  const nextBySource = new Map<string, ReviewComment[]>();
  const nextByAgent = new Map<string, ReviewComment[]>();
  for (const comment of comments) {
    const bucket = nextByAgent.get(comment.agentId) ?? [];
    bucket.push(comment);
    nextByAgent.set(comment.agentId, bucket);
    if (comment.messageId !== null || comment.sourceKey) {
      const key = reviewSourceIndexKey(comment.agentId, comment.messageId, comment.sourceKey);
      const sourceBucket = nextBySource.get(key) ?? [];
      sourceBucket.push(comment);
      nextBySource.set(key, sourceBucket);
    }
  }
  commentsByAgent = stableBuckets(commentsByAgent, nextByAgent);
  const previousBySource = commentsBySource;
  commentsBySource = stableBuckets(commentsBySource, nextBySource);
  for (const listener of listeners) listener();
  const changed = new Set<Listener>();
  for (const [key, listenersForSource] of sourceListeners) {
    if (previousBySource.get(key) === commentsBySource.get(key)) continue;
    for (const listener of listenersForSource) changed.add(listener);
  }
  for (const listener of changed) listener();
}

function touchComment(comment: ReviewComment, patch: Partial<ReviewComment>): ReviewComment {
  return {
    ...comment,
    ...patch,
    revision: (comment.revision ?? 0) + 1,
    updatedAt: new Date().toISOString(),
  };
}

export function subscribe(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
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
  return comments;
}

export function getCommentsForAgent(agentId: string): ReviewComment[] {
  return commentsByAgent.get(agentId) ?? EMPTY_COMMENTS;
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
  const streaming = commentsBySource.get(reviewSourceIndexKey(agentId, null, sourceKey));
  if (messageId === null) return streaming ?? EMPTY_COMMENTS;
  const saved = commentsBySource.get(reviewSourceIndexKey(agentId, messageId, sourceKey));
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
  const duplicate = comments.find(
    (existing) =>
      existing.status === "pending" &&
      existing.agentId === comment.agentId &&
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
  comments = [...comments, comment];
  emit();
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
  comments = comments.map((comment) => (comment === existing ? updated : comment));
  emit();
  autoSave(existing.agentId);
  return updated;
}

/** Move only this mounted stream's drafts, also when the provider never assigns an ID. */
export function finishStreamingComments(agentId: string, streamKey: string, completedKey: string, messageId: string | null) {
  if (!getCommentsForSource(agentId, null, streamKey).length) return;
  comments = comments.map(comment =>
    comment.agentId === agentId && comment.messageId === null && comment.sourceKey === streamKey
      ? touchComment(comment, { messageId, sourceKey: messageId === null ? completedKey : null })
      : comment,
  );
  emit();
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
  comments = comments.map((comment) => (comment === existing ? updated : comment));
  emit();
  autoSave(existing.agentId);
  return updated;
}

/** Marks only the exact comment versions included in a successful send. */
export function markCommentsSent(sentComments: readonly ReviewComment[]): void {
  const key = ({ agentId, id }: CommentKey) => JSON.stringify([agentId, id]);
  const expected = new Map(sentComments.map(comment => [key(comment), comment]));
  const changedAgents = new Set<string>();
  comments = comments.map(comment => {
    if (comment.status !== "pending") return comment;
    const sentVersion = expected.get(key(comment));
    if (!sentVersion || compareReviewCommentVersions(comment, sentVersion) !== 0) return comment;
    changedAgents.add(comment.agentId);
    // Keep the content revision and timestamp. An edit made on another
    // device while send was in flight must win in either arrival order.
    return { ...comment, status: "sent" as const };
  });
  if (changedAgents.size === 0) return;
  emit();
  for (const agentId of changedAgents) autoSave(agentId);
}

/** Reopening advances the revision so a delayed receipt cannot mark it sent again. */
export function reopenComment(displayed: ReviewComment): void {
  const existing = findComment(displayed);
  if (!existing || existing.status !== "sent" || compareReviewCommentVersions(existing, displayed) !== 0) return;
  comments = comments.map((comment) =>
    comment === existing ? touchComment(comment, { status: "pending" }) : comment,
  );
  emit();
  autoSave(existing.agentId);
}

export function removeComment(displayed: ReviewComment): void {
  const removed = findComment(displayed);
  // Reopening or moving a comment can change its version without changing its text.
  if (!removed || removed.status !== "pending" || compareReviewCommentVersions(removed, displayed) !== 0) return;
  comments = comments.filter(comment => comment !== removed);
  emit();
  addTombstones(removed.agentId, [removed.id]);
  autoSave(removed.agentId);
}

/** The panel may reorder the immutable comments, but must confirm every current version. */
export function clearAgent(agentId: string, confirmed: readonly ReviewComment[]): boolean {
  const current = getCommentsForAgent(agentId);
  const included = new Set(confirmed);
  if (current.length !== included.size || current.some(comment => !included.has(comment))) return false;
  if (current.length) {
    comments = comments.filter(comment => comment.agentId !== agentId);
    addTombstones(agentId, current.map(comment => comment.id));
    emit();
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
 * Merges persisted comments into the client store for one agent. The server
 * list is authoritative for ids the client does not have. For shared ids the
 * newest revision wins, preventing a stale device from overwriting an edit.
 */
export function hydrate(agentId: string, serverComments: ReviewComment[], deleted: string[] = []): void {
  // Deletions from other devices win over local copies, so a stale device
  // cannot resurrect a removed comment.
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
      merged.push(compareReviewCommentVersions(serverComment, local) > 0 ? serverComment : local);
      known.delete(serverComment.id);
    } else {
      merged.push(serverComment);
    }
  }
  // Local comments the server has never seen (unsynced edits) stay pending.
  for (const local of known.values()) merged.push(local);
  const previous = getCommentsForAgent(agentId);
  if (
    previous.length === merged.length &&
    previous.every((comment, index) => comment === merged[index])
  ) {
    return;
  }
  comments = [...comments.filter((comment) => comment.agentId !== agentId), ...merged];
  emit();
}

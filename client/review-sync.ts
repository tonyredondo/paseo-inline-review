import type { PluginClientContext, PluginSubscriptionHandle } from "@getpaseo/plugin/client";
import { commentChanges, saveCommentDeltaRpc, syncCommentsRpc, type CommentChange, type CommentColumns, type ReviewComment } from "../shared/review.ts";
import { createCommentDeltaAdapter } from "./comment-delta.ts";
import { createCommentSyncController } from "./comment-sync.ts";
import { hasPendingSaves, hydrate, registerPersist, releaseSentHistory, subscribePersistence } from "./review-store.ts";

type Transport = Pick<PluginClientContext, "rpc" | "subscribe">;
type Listener = () => void;

const listeners = new Set<Listener>();
let pending = new Map<string, number>();
let installed: ReturnType<typeof createReviewSync> | undefined;

export function subscribeReviewSync(listener: Listener) {
  listeners.add(listener);
  if (listeners.size === 1) installed?.refreshBadges();
  return () => { listeners.delete(listener); };
}

export function readStatus(agentId: string) {
  return installed?.reads.get(agentId) ?? "loading";
}

export function retryRead() {
  return installed?.refresh();
}

export function pendingCount(agentId: string): number {
  return pending.get(agentId) ?? 0;
}

/** All mounted rows, pills and panels in one installation share a single subscription. */
export function retainReviewAgent(agentId: string) {
  return installed?.retain(agentId);
}

export function registerReviewSync(client: Transport, active: boolean) {
  const instance = createReviewSync(client, active);
  installed = instance;
  return instance;
}

function expandComments(agentId: string, rows: CommentColumns): ReviewComment[] {
  if (!rows.id.length || Object.values(rows).some(column => column.length !== rows.id.length)) {
    throw new Error("Incomplete comment batch");
  }
  return rows.id.map((id, i) => {
    const ref = rows.paragraphText[i];
    const paragraphText = typeof ref === "string" ? ref : ref < i && rows.paragraphText[ref];
    if (typeof paragraphText !== "string") throw new Error("Missing comment quote");
    const sentAtMs = rows.sentAtMs[i];
    return {
      ...rows.extra[i], agentId, id, messageId: rows.messageId[i], paragraphIndex: rows.paragraphIndex[i],
      paragraphText, text: rows.text[i], createdAt: rows.createdAt[i], revision: rows.revision[i],
      status: rows.status[i], ...(sentAtMs !== null && { sentAtMs }),
    };
  });
}

function createReviewSync(client: Transport, initiallyActive: boolean) {
  const refs = new Map<string, number>();
  const reads = new Map<string, "ready" | "failed">();
  let generation = 0;
  // A reconnect attempt supersedes an old listener, but only fresh data or
  // leaving the foreground can invalidate an in-flight count snapshot.
  let countVersion = 0;
  let failures = 0;
  function replaceCounts(counts: { agentId: string; count: number }[]) {
    pending = new Map(counts.map(({ agentId, count }) => [agentId, count]));
  }
  function setCount(agentId: string, count: number) {
    if (count === pendingCount(agentId)) return false;
    if (count) pending.set(agentId, count);
    else pending.delete(agentId);
    return true;
  }
  const delta = createCommentDeltaAdapter(async input => {
    // Keep the normal clear request proportional to the IDs, even with
    // large quoted passages. Only a stale snapshot needs per-item checks.
    const deleteFrom = input.deleteIfUnchanged && sync.snapshot(input.agentId);
    if (deleteFrom) {
      const { agentId, upserts, deleted } = input;
      const result = await client.rpc(saveCommentDeltaRpc, { agentId, upserts, deleted, deleteFrom });
      if (result.ok) return;
    }
    await client.rpc(saveCommentDeltaRpc, input);
  });
  const unregisterPersist = registerPersist(delta.save);
  const sync = createCommentSyncController({
    needsCounts: () => failures > 0 && listeners.size > 0,
    async sync(input) {
      const version = countVersion;
      const result = await client.rpc(syncCommentsRpc, {
        ...input, ...(input.agents.length ? { omitDeleted: true, columns: true } : {}),
        ...(input.agents.some(agent => agent.revision !== undefined) && { acceptPatches: true }),
        ...(failures ? { includePending: true } : {}),
      });
      if (result.pending && version === countVersion && !sync.live) {
        replaceCounts(result.pending);
        for (const listener of listeners) listener();
      }
      return { epoch: result.epoch, buckets: result.buckets.map(({ columns, ...bucket }) => {
        if (!columns) return bucket;
        if (bucket.comments.length) throw new Error("Ambiguous comment batch");
        return { ...bucket, comments: expandComments(bucket.agentId, columns) };
      }) };
    },
    hydrate(agentId, comments, deleted) {
      // The controller only accepts a complete bucket after all local writes
      // have settled. Missing IDs include comments retired while disconnected.
      delta.forget(agentId);
      delta.seed(agentId, comments, deleted);
      hydrate(agentId, comments, deleted, { complete: true });
      // A stream snapshot can arrive while a fallback read is in flight.
      // Once live, only the stream should advance the badge.
      if (!sync.live && setCount(agentId, comments.filter(item => item.status === "pending").length)) {
        for (const listener of listeners) listener();
      }
    },
    onRead(agentId, success) {
      const state = success ? "ready" : "failed";
      if (reads.get(agentId) === state) return;
      reads.set(agentId, state);
      for (const listener of listeners) listener();
    },
    hasPendingSaves,
  });
  const unsubscribePersistence = subscribePersistence((agentId, dirty) => {
    if (dirty) return;
    if (refs.has(agentId)) sync.notifySaveSettled(agentId);
    else releaseHistory(agentId);
  });
  function releaseHistory(agentId: string) {
    if (hasPendingSaves(agentId)) return;
    delta.forget(agentId);
    releaseSentHistory(agentId);
  }
  let active = initiallyActive;
  let disposed = false;
  let scheduled = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let handle: PluginSubscriptionHandle | undefined;

  function scheduleRefresh() {
    if (scheduled || !active || disposed) return;
    scheduled = true;
    void Promise.resolve().then(() => {
      scheduled = false;
      return sync.refreshChanges();
    });
  }

  function retain(agentId: string) {
    const count = refs.get(agentId) ?? 0;
    refs.set(agentId, count + 1);
    if (!count) {
      sync.addAgent(agentId);
      scheduleRefresh();
    }
    return () => {
      const remaining = (refs.get(agentId) ?? 0) - 1;
      if (remaining > 0) refs.set(agentId, remaining);
      else {
        refs.delete(agentId);
        reads.delete(agentId);
        sync.removeAgent(agentId);
        releaseHistory(agentId);
      }
    };
  }

  function invalidateReads() {
    reads.clear();
    for (const agentId of refs.keys()) sync.invalidate(agentId);
    scheduleRefresh();
  }

  function receive(event: CommentChange) {
    countVersion++;
    if (event.type === "snapshot") {
      replaceCounts(event.pending);
      failures = 0;
      sync.setLive(true);
      // A new connection can have missed any number of changes.
      invalidateReads();
    } else {
      setCount(event.agentId, event.count);
      if (refs.has(event.agentId)) {
        // The count alone cannot identify edits or deletions. Don't let
        // a slow or failed refresh make the old text sendable again.
        reads.delete(event.agentId);
        sync.invalidate(event.agentId);
        if (!hasPendingSaves(event.agentId)) scheduleRefresh();
      }
    }
    for (const listener of listeners) listener();
  }

  function disconnect() {
    generation++;
    if (retry !== undefined) clearTimeout(retry);
    retry = undefined;
    handle?.();
    handle = undefined;
    sync.setLive(false);
  }

  function connect() {
    if (disposed || !active) return;
    const token = ++generation;
    function closed() {
      if (token !== generation) return;
      const wasLive = sync.live;
      disconnect();
      // Keep using the revision-aware fallback until a fresh snapshot arrives.
      retry = setTimeout(connect, Math.min(30_000, 1000 * 2 ** failures++));
      if (wasLive) {
        invalidateReads();
        for (const listener of listeners) listener();
      } else if (failures === 1) scheduleRefresh();
    }
    try {
      const next = client.subscribe(commentChanges, {}, event => {
        if (token === generation) receive(event);
      }, { onClosed: closed });
      void next.ready.catch(closed);
      if (token === generation) handle = next;
      else next();
    } catch {
      closed();
    }
  }

  sync.setActive(active);
  sync.start();
  connect();
  return {
    retain,
    reads,
    refresh: sync.refresh,
    refreshBadges() {
      // Another host can own every open chat while this sidebar is visible.
      if (!refs.size && failures) scheduleRefresh();
    },
    setActive(next: boolean) {
      if (next === active || disposed) return;
      active = next;
      sync.setActive(active);
      if (active) connect();
      else {
        countVersion++;
        disconnect();
        reads.clear();
        for (const listener of listeners) listener();
      }
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      countVersion++;
      if (installed?.retain === retain) {
        installed = undefined;
        pending.clear();
      }
      unsubscribePersistence();
      sync.stop();
      disconnect();
      refs.clear();
      reads.clear();
      await unregisterPersist();
    },
  };
}

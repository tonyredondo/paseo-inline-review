import type { PluginClientContext, PluginSubscriptionHandle } from "@getpaseo/plugin/client";
import { commentChanges, saveCommentDeltaRpc, syncCommentsRpc, type CommentChange } from "../shared/review.ts";
import { createCommentDeltaAdapter } from "./comment-delta.ts";
import { createCommentSyncController } from "./comment-sync.ts";
import { hasPendingSaves, hydrate, registerPersist, subscribePersistence } from "./review-store.ts";

type Transport = Pick<PluginClientContext, "rpc" | "subscribe">;
type Listener = () => void;

const listeners = new Set<Listener>();
let pending = new Map<string, number>();
let installed: ReturnType<typeof createReviewSync> | undefined;

export function subscribeReviewSync(listener: Listener) {
  listeners.add(listener);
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

function createReviewSync(client: Transport, initiallyActive: boolean) {
  const refs = new Map<string, number>();
  const reads = new Map<string, "ready" | "failed">();
  const delta = createCommentDeltaAdapter(input => client.rpc(saveCommentDeltaRpc, input));
  const unregisterPersist = registerPersist(delta.save);
  const sync = createCommentSyncController({
    sync: input => client.rpc(syncCommentsRpc, input),
    hydrate(agentId, comments, deleted) {
      delta.seed(agentId, comments, deleted);
      hydrate(agentId, comments, deleted);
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
    if (!dirty) sync.notifySaveSettled(agentId);
  });
  let active = initiallyActive;
  let disposed = false;
  let scheduled = false;
  let generation = 0;
  let failures = 0;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let handle: PluginSubscriptionHandle | undefined;

  function scheduleRefresh() {
    if (scheduled || !active || disposed) return;
    scheduled = true;
    void Promise.resolve().then(() => {
      scheduled = false;
      return sync.refresh();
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
      }
    };
  }

  function receive(event: CommentChange) {
    if (event.type === "snapshot") {
      pending = new Map(event.pending.map(({ agentId, count }) => [agentId, count]));
      failures = 0;
      sync.setLive(true);
      // A new connection can have missed any number of changes.
      scheduleRefresh();
    } else {
      if (event.count) pending.set(event.agentId, event.count);
      else pending.delete(event.agentId);
      if (refs.has(event.agentId) && !hasPendingSaves(event.agentId)) scheduleRefresh();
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
      disconnect();
      // Keep using the revision-aware fallback until a fresh snapshot arrives.
      retry = setTimeout(connect, Math.min(30_000, 1000 * 2 ** failures++));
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
    setActive(next: boolean) {
      if (next === active || disposed) return;
      active = next;
      sync.setActive(active);
      if (active) connect();
      else disconnect();
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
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

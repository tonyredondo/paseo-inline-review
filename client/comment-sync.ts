import type { CommentPatch } from "../shared/review.ts";

export type CommentSyncInput = {
  epoch?: string;
  agents: Array<{ agentId: string; revision?: number }>;
};

export type CommentSyncBucket<Comment> = {
  agentId: string;
  revision: number;
  patch?: CommentPatch;
  comments: Comment[];
  deleted: string[];
};

export type CommentSyncResult<Comment> = {
  epoch: string;
  buckets: Array<CommentSyncBucket<Comment>>;
};

type Timer = ReturnType<typeof setTimeout>;

/**
 * Owns one batched, single-flight synchronization loop for visible agents.
 * The controller is React-free so lifecycle, retries, and cleanup are covered
 * by deterministic tests rather than UI timing.
 */
export function createCommentSyncController<Comment>({
  sync,
  hydrate,
  hasPendingSaves,
  onRead,
  needsCounts,
  intervalMs = 15_000,
  random = Math.random,
  schedule = (callback, delay) => setTimeout(callback, delay),
  cancel = (timer) => clearTimeout(timer),
}: {
  sync(input: CommentSyncInput): Promise<CommentSyncResult<Comment>>;
  hydrate(agentId: string, comments: Comment[], deleted: string[]): void;
  hasPendingSaves(agentId: string): boolean;
  onRead?(agentId: string, success: boolean): void;
  needsCounts?(): boolean;
  intervalMs?: number;
  random?: () => number;
  schedule?: (callback: () => void, delayMs: number) => Timer;
  cancel?: (timer: Timer) => void;
}) {
  // Only one batch can be in flight. A remount, a newer save or a pause
  // withdraws that batch's right to update the affected conversations.
  // Keep the accepted server array, separate from local drafts and edits.
  // Its lifetime ends with the visible agent or the current daemon epoch.
  type Snapshot = { revision: number; comments: Comment[] };
  const agents = new Map<string, { snapshot?: Snapshot; reading: boolean }>();
  let epoch: string | undefined;
  let timer: Timer | null = null;
  let inFlight: Promise<void> | null = null;
  let queued = false;
  let started = false;
  let active = true;
  let live = false;
  let stopped = false;
  let failures = 0;
  let unchangedStreak = 0;

  function hasWork() {
    return agents.size > 0 || (!live && needsCounts?.());
  }

  function clearTimer(): void {
    if (timer === null) return;
    cancel(timer);
    timer = null;
  }

  function nextDelay(): number {
    const retryMultiplier = failures > 0
      ? 2 ** Math.min(failures, 2)
      : 2 ** Math.min(unchangedStreak, 2);
    // Positive-only jitter keeps the documented four-polls/minute ceiling.
    return Math.round(intervalMs * retryMultiplier * (1 + random() * 0.1));
  }

  function scheduleNext(): void {
    clearTimer();
    if (!started || stopped || !active || !hasWork()) return;
    if (live && failures === 0) return;
    timer = schedule(() => {
      timer = null;
      void refresh();
    }, nextDelay());
  }

  async function syncOnce(): Promise<boolean> {
    if (!hasWork()) return false;
    const requested = [...agents.keys()].sort().map(agentId => {
      const state = agents.get(agentId)!;
      state.reading = true;
      return { agentId, revision: state.snapshot?.revision };
    });
    let result: CommentSyncResult<Comment>;
    try {
      result = await sync({ epoch, agents: requested });
    } catch (error) {
      for (const { agentId } of requested) if (agents.get(agentId)?.reading) onRead?.(agentId, false);
      throw error;
    }
    if (stopped || !active) return false;
    if (result.epoch !== epoch) {
      epoch = result.epoch;
      for (const state of agents.values()) state.snapshot = undefined;
    }
    for (const bucket of result.buckets) {
      const state = agents.get(bucket.agentId);
      if (!state?.reading) continue;
      if (hasPendingSaves(bucket.agentId)) {
        state.reading = false;
        continue;
      }
      let comments = bucket.comments;
      if (bucket.patch) {
        const { length, prefix, suffix } = bucket.patch;
        const previous = state.snapshot;
        if (!previous || previous.revision + 1 !== bucket.revision ||
            previous.comments.length !== length || prefix + suffix > length || bucket.deleted.length) {
          state.snapshot = undefined;
          state.reading = false;
          onRead?.(bucket.agentId, false);
          // Ask once without a revision. A second invalid response must
          // use the ordinary retry delay instead of spinning in this flight.
          if (!requested.some(row => row.agentId === bucket.agentId && row.revision !== undefined)) {
            throw new Error("Missing comment snapshot");
          }
          queued = true;
          continue;
        }
        comments = previous.comments.slice(0, prefix).concat(comments, previous.comments.slice(length - suffix));
      }
      hydrate(bucket.agentId, comments, bucket.deleted);
      state.snapshot = { revision: bucket.revision, comments };
    }
    // Even an unchanged revision proves that the daemon could read the store.
    for (const { agentId } of requested) if (agents.get(agentId)?.reading) onRead?.(agentId, true);
    return result.buckets.length > 0;
  }

  function refresh(): Promise<void> {
    if (stopped || !active || !hasWork()) return Promise.resolve();
    clearTimer();
    if (inFlight) {
      queued = true;
      return inFlight;
    }
    const run = async (): Promise<void> => {
      do {
        queued = false;
        try {
          const changed = await syncOnce();
          failures = 0;
          unchangedStreak = changed ? 0 : Math.min(unchangedStreak + 1, 2);
        } catch {
          failures += 1;
          unchangedStreak = 0;
        }
      } while (queued && !stopped && active);
      // Release the flight in the same microtask as the last queue check.
      // With a live subscription there may be no poll to recover a lost event.
      inFlight = null;
      scheduleNext();
    };
    inFlight = run();
    return inFlight;
  }

  return {
    addAgent(agentId: string): void {
      if (!stopped && !agents.has(agentId)) agents.set(agentId, { reading: false });
    },
    removeAgent(agentId: string): void {
      agents.delete(agentId);
      if (!hasWork()) clearTimer();
    },
    start(): void {
      if (started || stopped) return;
      started = true;
      scheduleNext();
    },
    refresh,
    snapshot(agentId: string) {
      const revision = agents.get(agentId)?.snapshot?.revision;
      return epoch !== undefined && revision !== undefined ? { epoch, revision } : undefined;
    },
    get live() { return live; },
    invalidate(agentId: string): void {
      const state = agents.get(agentId);
      if (state) state.reading = false;
    },
    setLive(next: boolean): void {
      if (live === next || stopped) return;
      live = next;
      scheduleNext();
    },
    setActive(next: boolean): void {
      if (active === next || stopped) return;
      active = next;
      if (!active) {
        for (const state of agents.values()) state.reading = false;
        clearTimer();
        return;
      }
      void refresh();
    },
    stop(): void {
      if (stopped) return;
      stopped = true;
      queued = false;
      clearTimer();
      agents.clear();
    },
    /** Refreshes a bucket immediately after a dirty local save becomes clean. */
    notifySaveSettled(agentId: string): void {
      const state = agents.get(agentId);
      if (!state || hasPendingSaves(agentId)) return;
      state.reading = false;
      void refresh();
    },
    diagnostics(): { agents: number; inFlight: boolean; scheduled: boolean; failures: number; unchangedStreak: number } {
      return { agents: agents.size, inFlight: inFlight !== null, scheduled: timer !== null, failures, unchangedStreak };
    },
  };
}

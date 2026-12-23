import type { UserImageResult } from "../shared/review.ts";

export type TimelineUser = {
  messageId: string | null;
  clientMessageId?: string;
  timestamp: number;
  text: string;
  images?: UserImageResult["images"];
};

type Index = Map<string | number, TimelineUser | null>;
const users = new Map<string, Index>();
const listeners = new Map<string, Set<() => void>>();

export function subscribeTimelineUsers(scope: string, listener: () => void) {
  const bucket = listeners.get(scope) ?? new Set();
  bucket.add(listener);
  listeners.set(scope, bucket);
  return () => {
    bucket.delete(listener);
    if (!bucket.size) listeners.delete(scope);
  };
}

/** Both the optimistic and the provider ID can name the same rendered row. */
export function publishTimelineUsers(scope: string, entries: Iterable<{ user?: TimelineUser }>) {
  const previous = users.get(scope);
  const next: Index = new Map();
  for (const { user } of entries) {
    if (!user) continue;
    const ids = new Set([user.clientMessageId, user.messageId]);
    for (const id of ids) {
      if (!id) continue;
      // Never guess which of two rows with a reused provider ID owns an image.
      next.set(id, next.has(id) ? null : user);
    }
    if (!user.clientMessageId && !user.messageId) {
      const key = user.timestamp;
      next.set(key, next.has(key) ? null : user);
    }
  }
  if (previous?.size === next.size && [...next].every(([id, row]) => previous.get(id) === row)) return;
  users.set(scope, next);
  for (const listener of listeners.get(scope) ?? []) listener();
}

export function hasTimelineUser(scope: string, id: string | null, timestamp: number) {
  return users.get(scope)?.has(id || timestamp) ?? false;
}

export function timelineUser(scope: string, id: string | null, text: string, timestamp?: number) {
  const index = users.get(scope);
  if (!index) return undefined;
  if (!id && timestamp === undefined) return null;
  const row = index.get(id || timestamp!);
  return row && row.text === text ? row : null;
}

export function forgetTimelineUsers(scope: string) {
  users.delete(scope);
}

export function disposeTimelineUsers() {
  users.clear();
  listeners.clear();
}

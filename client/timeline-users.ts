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
    // Count each ID once per row. An ID shared by distinct rows is ambiguous.
    const { clientMessageId, messageId } = user;
    if (clientMessageId) next.set(clientMessageId, next.has(clientMessageId) ? null : user);
    if (messageId && messageId !== clientMessageId) next.set(messageId, next.has(messageId) ? null : user);
    if (!clientMessageId && !messageId) next.set(user.timestamp, next.has(user.timestamp) ? null : user);
  }
  if (previous?.size === next.size) {
    let same = true;
    for (const [id, row] of next) {
      if (previous.get(id) === row) continue;
      same = false;
      break;
    }
    if (same) return;
  }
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

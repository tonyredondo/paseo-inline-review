import type { RpcInput } from "@getpaseo/plugin";
import { MAX_IMAGE_LOOKUPS, MAX_LOOKUP_TEXT, userImageLookupsRpc, type userImagesRpc, type UserImageResult } from "../shared/review.ts";
import { missingRpc } from "./rpc-compat.ts";

export type UserImageRequest = RpcInput<typeof userImagesRpc>;
export type UserImageLoader = (request: UserImageRequest) => Promise<UserImageResult>;

type Batch = { rows: UserImageRequest[]; result: Promise<UserImageResult[] | undefined> };
const batches = new WeakMap<object, Map<string, Batch>>();

/** Share one request for rows mounted together, without a timer or cross-host cache. */
export function createUserImageLoader(
  load: UserImageLoader,
  lookup: (input: RpcInput<typeof userImageLookupsRpc>) => Promise<UserImageResult[]>,
  subtle: typeof globalThis.crypto.subtle | null | undefined = globalThis.crypto?.subtle,
  host: object = lookup,
): UserImageLoader {
  async function send(agentId: string, rows: UserImageRequest[]): Promise<UserImageResult[] | undefined> {
    if (rows.length === 1 && rows[0].text.length <= MAX_LOOKUP_TEXT) return;
    let messages: RpcInput<typeof userImageLookupsRpc>["messages"];
    try {
      messages = await Promise.all(rows.map(async ({ messageId, timestamp, text }) => {
        if (text.length <= MAX_LOOKUP_TEXT) return { messageId, timestamp, text };
        // Match the existing daemon index instead of uploading long prompts.
        const digest = await subtle!.digest("SHA-256", new TextEncoder().encode(text));
        const textHash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
        return { messageId, timestamp, textHash };
      }));
    } catch {
      return;
    }
    try {
      const results = await lookup({ agentId, messages });
      if (results.length !== rows.length) throw new Error("Incomplete image lookups");
      return results;
    } catch (error) {
      if (!missingRpc(error, userImageLookupsRpc.name)) throw error;
      return;
    }
  }
  return async request => {
    if (request.text.length > MAX_LOOKUP_TEXT && (!subtle || typeof TextEncoder === "undefined")) return load(request);
    const { agentId } = request;
    let group = batches.get(host);
    if (!group) batches.set(host, group = new Map());
    let batch = group.get(agentId);
    if (!batch) {
      const rows: UserImageRequest[] = [];
      batch = {
        rows,
        result: Promise.resolve().then(() => {
          if (group.get(agentId)?.rows === rows) group.delete(agentId);
          return send(agentId, rows);
        }),
      };
      group.set(agentId, batch);
    }
    const index = batch.rows.push(request) - 1;
    if (batch.rows.length === MAX_IMAGE_LOOKUPS) group.delete(agentId);
    const results = await batch.result;
    return results ? results[index] : load(request);
  };
}

// Separate timers would flush the loader's microtask between rows. Share a
// wakeup only for retries scheduled together with the same backoff. Each
// callback still uses its own loader, scoped to the installation and agent.
type Retry = { jobs: Set<() => void>; timer?: ReturnType<typeof setTimeout> };
const retries = new Map<number, Retry>();
function retryTogether(delay: number, run: () => void) {
  let batch = retries.get(delay);
  if (!batch) {
    const pending: Retry = { jobs: new Set() };
    retries.set(delay, pending);
    batch = pending;
    void Promise.resolve().then(() => {
      retries.delete(delay);
      if (pending.jobs.size) pending.timer = setTimeout(() => {
        for (const job of pending.jobs) job();
      }, delay);
    });
  }
  const group = batch;
  batch.jobs.add(run);
  return () => {
    group.jobs.delete(run);
    if (!group.jobs.size && group.timer !== undefined) clearTimeout(group.timer);
  };
}

type Entry = {
  result: UserImageResult;
  listeners: Set<(result: UserImageResult) => void>;
  loading: boolean;
  cancelRetry?: () => void;
  attempts: number;
};
const entries = new Map<string, Entry>();

/** Metadata only. Image payloads remain in the existing bounded preview store. */
export function retainUserImages(hostId: string, request: UserImageRequest, load: UserImageLoader, update: (result: UserImageResult) => void): () => void {
  const key = JSON.stringify([hostId, request.agentId, request.messageId, request.timestamp, request.text]);
  let entry = entries.get(key);
  if (!entry) { entry = { result: { status: "pending", images: [] }, listeners: new Set(), loading: false, attempts: 0 }; entries.set(key, entry); }
  else { entries.delete(key); entries.set(key, entry); }
  const current = entry;
  if (!current.listeners.size && !current.loading &&
      (current.result.status === "error" || current.result.status === "pending")) {
    current.attempts = 0;
    current.result = { status: "pending", images: [] };
  }
  current.listeners.add(update);
  update(current.result);
  async function run(): Promise<void> {
    if (current.loading || entries.get(key) !== current || current.listeners.size === 0) return;
    current.loading = true; current.attempts++;
    try { current.result = await load(request); }
    catch { current.result = { status: "error", images: [], error: "Could not load the message attachments." }; }
    finally { current.loading = false; }
    if (entries.get(key) !== current) return;
    for (const listener of current.listeners) listener(current.result);
    if ((current.result.status === "pending" || current.result.status === "error") && current.attempts < 4 && current.listeners.size) {
      current.cancelRetry = retryTogether([250, 800, 2_000][current.attempts - 1], () => {
        current.cancelRetry = undefined;
        void run();
      });
    }
    evict();
  }
  if (current.result.status === "pending" && !current.cancelRetry) void run();
  evict();
  return () => {
    current.listeners.delete(update);
    if (!current.listeners.size) {
      current.cancelRetry?.();
      current.cancelRetry = undefined;
    }
    evict();
  };
}
function evict(): void {
  for (const [key, entry] of entries) {
    if (entries.size <= 256) break;
    if (!entry.listeners.size && !entry.loading) { entry.cancelRetry?.(); entries.delete(key); }
  }
}
export function disposeUserImages(): void {
  for (const entry of entries.values()) entry.cancelRetry?.();
  entries.clear();
}

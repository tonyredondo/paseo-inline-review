import type { RpcInput } from "@getpaseo/plugin";
import type { userImagesRpc, UserImageResult } from "../shared/review";

export type UserImageRequest = RpcInput<typeof userImagesRpc>;
export type UserImageLoader = (request: UserImageRequest) => Promise<UserImageResult>;
type Entry = { result: UserImageResult; listeners: Set<(result: UserImageResult) => void>; loading: boolean; timer: ReturnType<typeof setTimeout> | null; attempts: number };
const entries = new Map<string, Entry>();

/** Metadata only. Image payloads remain in the existing bounded preview store. */
export function retainUserImages(hostId: string, request: UserImageRequest, load: UserImageLoader, update: (result: UserImageResult) => void): () => void {
  const key = JSON.stringify([hostId, request.agentId, request.messageId, request.timestamp, request.text]);
  let entry = entries.get(key);
  if (!entry) { entry = { result: { status: "pending", images: [] }, listeners: new Set(), loading: false, timer: null, attempts: 0 }; entries.set(key, entry); }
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
      current.timer = setTimeout(() => { current.timer = null; void run(); }, [250, 800, 2_000][current.attempts - 1]);
    }
    evict();
  }
  if (current.result.status === "pending" && !current.timer) void run();
  evict();
  return () => { current.listeners.delete(update); if (!current.listeners.size && current.timer) { clearTimeout(current.timer); current.timer = null; } evict(); };
}
function evict(): void {
  for (const [key, entry] of entries) {
    if (entries.size <= 256) break;
    if (!entry.listeners.size && !entry.loading) { if (entry.timer) clearTimeout(entry.timer); entries.delete(key); }
  }
}
export function disposeUserImages(): void { for (const entry of entries.values()) if (entry.timer) clearTimeout(entry.timer); entries.clear(); }

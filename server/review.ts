import { isUtf8 } from "node:buffer";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { open, readFile, mkdir, rename, unlink, writeFile } from "node:fs/promises";
import type { Stats } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { PluginSubscriptionContext } from "@getpaseo/plugin/server";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import {
  FILE_TRANSFER_CHUNK_BYTES,
  compareReviewCommentVersions,
  downloadInfoRpc,
  downloadChunkRpc,
  loadCommentsRpc,
  localImagePreviewRpc,
  MAX_DOWNLOAD_BYTES,
  openLocalFileRpc,
  reviewCommentSchema,
  saveCommentsRpc,
  saveCommentDeltaRpc,
  syncCommentsRpc,
  type CommentChange,
  type CommentColumns,
  type CommentPatch,
  type ReviewComment,
} from "../shared/review.ts";
import { imageMimeType, imagePreviewService, readFileHeader, versionOf as fileVersion } from "./image-preview.ts";
import { mediaType } from "./media-type.ts";
import { expandHome, inspectPath } from "./folders.ts";
import { appendExpired, clearExpiredCache, readExpired } from "./expired-comments.ts";

type StoredAgents = Record<string, ReviewComment[]>;
type Tombstones = Record<string, string[]>;
type Store = { agents: StoredAgents; deleted: Tombstones; expired: Record<string, number> };
const RETENTION_MS = 30 * 86_400_000;
const dataPath = path.join(
  process.env.PASEO_HOME ?? path.join(os.homedir(), ".paseo"),
  "plugin-data",
  "inline-review",
  "comments.json",
);
const expiryDirectory = path.join(path.dirname(dataPath), "expired");

let cache: Store | null = null;
let loadPromise: Promise<Store> | null = null;
let writeChain: Promise<unknown> = Promise.resolve();
const syncEpoch = randomUUID();
const agentRevisions = new Map<string, { revision: number; patch?: CommentPatch }>();
const pendingCounts = new Map<string, number>();
let nextExpiry = Infinity;
let expiryTimer: ReturnType<typeof setTimeout> | undefined;
let sweeping: Promise<boolean> | undefined;
let disposed = false;

function validateComments(agentId: string, comments: unknown[]): ReviewComment[] {
  return comments.map(value => {
    const comment = reviewCommentSchema.parse(value);
    if (comment.agentId !== agentId) throw new Error("Review comments must belong to the requested agent.");
    if (comment.status === "pending") delete comment.sentAtMs;
    return comment;
  });
}

function record(value: unknown, name: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`comment store ${name} must be an object`);
  }
  return value as Record<string, unknown>;
}

async function readStore(): Promise<Store> {
  const store: Store = { agents: Object.create(null), deleted: Object.create(null), expired: Object.create(null) };
  let text: string;
  try {
    text = await readFile(dataPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return store;
    throw error;
  }
  const { agents = {}, deleted = {}, expired = {} } = record(JSON.parse(text), "root");
  const now = Date.now();
  let backfilled = false;
  for (const [agentId, value] of Object.entries(record(agents, "agents"))) {
    if (!Array.isArray(value)) throw new Error(`comments for ${agentId} must be an array`);
    const comments = validateComments(agentId, value);
    store.agents[agentId] = comments;
    for (const comment of comments) {
      // Old format only knew creation and edit dates. Persist the first observation
      // before exposing it, so a restart never restarts the grace period.
      if (comment.status === "sent" && comment.sentAtMs === undefined) {
        comment.sentAtMs = now;
        backfilled = true;
      }
    }
  }
  for (const [agentId, value] of Object.entries(record(deleted, "tombstones"))) {
    if (!Array.isArray(value) || value.some(id => typeof id !== "string")) {
      throw new Error(`tombstones for ${agentId} must be a string array`);
    }
    store.deleted[agentId] = value;
  }
  for (const [agentId, length] of Object.entries(record(expired, "expired"))) {
    if (typeof length !== "number" || !Number.isSafeInteger(length) || length <= 0) {
      throw new Error("Invalid expired comment index length");
    }
    store.expired[agentId] = length;
  }
  const changed = new Set<string>();
  const deadline = await prune(store, now, changed);
  if (backfilled || changed.size) await persist(store);
  for (const [agentId, comments] of Object.entries(store.agents)) updateCount(agentId, comments);
  scheduleExpiry(deadline);
  return store;
}

async function load(): Promise<Store> {
  if (cache) return cache;
  return loadPromise ??= readStore()
    .then(store => cache = store)
    .catch(error => {
      throw new Error(`Could not load inline-review comments from ${dataPath}`, { cause: error });
    })
    .finally(() => { loadPromise = null; });
}

async function persist(store: Store): Promise<void> {
  await mkdir(path.dirname(dataPath), { recursive: true });
  const tmp = `${dataPath}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(store));
    await rename(tmp, dataPath);
  } catch (error) {
    await unlink(tmp).catch(() => {});
    throw error;
  }
}

type Subscriber = Pick<PluginSubscriptionContext<CommentChange>, "push" | "signal">;
const subscribers = new Set<Subscriber>();

function updateCount(agentId: string, comments: ReviewComment[]) {
  const count = comments.reduce((total, comment) => total + Number(comment.status === "pending"), 0);
  if (count) pendingCounts.set(agentId, count);
  else pendingCounts.delete(agentId);
}

function pendingSnapshot() {
  return Array.from(pendingCounts, ([agentId, count]) => ({ agentId, count }));
}

export async function subscribeComments(_input: unknown, context: Subscriber) {
  const release = () => { subscribers.delete(context); };
  if (disposed || context.signal.aborted) return release;
  await currentStore();
  // Read the latest committed store and subscribe in one synchronous step.
  if (disposed || context.signal.aborted) return release;
  subscribers.add(context);
  try {
    await context.push({ type: "snapshot", pending: pendingSnapshot() });
    return release;
  } catch (error) {
    release();
    throw error;
  }
}

function publishChange(agentId: string): void {
  const count = pendingCounts.get(agentId) ?? 0;
  for (const subscriber of subscribers) {
    if (subscriber.signal.aborted) subscribers.delete(subscriber);
    else void notify(subscriber, { type: "changed", agentId, count });
  }
}

async function notify(subscriber: Subscriber, change: CommentChange): Promise<void> {
  try {
    await subscriber.push(change);
  } catch {
    // Transport failures after the commit cannot invalidate the writer's receipt.
    subscribers.delete(subscriber);
  }
}

export async function getAgentComments(agentId: string): Promise<ReviewComment[]> {
  return (await currentStore()).agents[agentId] ?? [];
}

function copy<T>(record: Record<string, T>): Record<string, T> {
  return Object.assign(Object.create(null), record);
}

// Only the first read and an actual deadline scan unrelated conversations.
// Keep just the ID and last revision so a stale receipt cannot restore its text.
async function prune(store: Store, now: number, changed: Set<string>) {
  let next = Infinity;
  const batches: { agentId: string; rows: [string, number][] }[] = [];
  for (const [agentId, comments] of Object.entries(store.agents)) {
    const rows: [string, number][] = [];
    const remaining = comments.filter(comment => {
      if (comment.status !== "sent" || comment.sentAtMs === undefined) return true;
      const deadline = comment.sentAtMs + RETENTION_MS;
      if (deadline > now) {
        next = Math.min(next, deadline);
        return true;
      }
      rows.push([comment.id, comment.revision]);
      return false;
    });
    if (!rows.length) continue;
    if (remaining.length) store.agents[agentId] = remaining;
    else delete store.agents[agentId];
    batches.push({ agentId, rows });
    changed.add(agentId);
  }
  // Many legacy conversations share their first deadline. Bound open files
  // and drain every in-flight append before the next write is allowed to retry.
  const width = 8;
  for (let i = 0; i < batches.length; i += width) {
    const results = await Promise.allSettled(batches.slice(i, i + width).map(async ({ agentId, rows }) => {
      const offset = store.expired[agentId] ?? 0;
      store.expired[agentId] = await appendExpired(expiryDirectory, agentId, offset, rows);
    }));
    for (const result of results) if (result.status === "rejected") throw result.reason;
  }
  return next;
}

type Mutation = Omit<RpcInput<typeof saveCommentDeltaRpc>, "upserts"> & { comments: ReviewComment[] };

async function merge(store: Store, input: Mutation, now: number) {
  const { agentId, comments, deleted } = input;
  const previous = store.agents[agentId] ?? [];
  const merged = new Map(previous.map(comment => [comment.id, comment]));
  // A lost save response leaves two possible versions on the daemon. Only
  // accept an exact match, including the anchor and delivery status.
  let matching: Set<string> | undefined;
  if (input.deleteIfUnchanged) {
    matching = new Set();
    for (const expected of validateComments(agentId, input.deleteIfUnchanged)) {
      const current = merged.get(expected.id);
      if (current && compareReviewCommentVersions(current, expected) === 0) matching.add(expected.id);
    }
  }
  const tombstones = new Set(store.deleted[agentId]);
  let changed = false;
  for (const id of deleted) {
    if (tombstones.has(id)) continue;
    // Check inside the serialized write, after any other device's saves.
    // A changed comment returns on the client's next complete refresh.
    if (matching && !matching.has(id)) continue;
    tombstones.add(id);
    changed = true;
  }
  let expired: ReadonlyMap<string, number> | undefined;
  let next = Infinity;
  for (const comment of validateComments(agentId, comments)) {
    if (tombstones.has(comment.id)) continue;
    const existing = merged.get(comment.id);
    if (existing && compareReviewCommentVersions(comment, existing) <= 0) continue;
    if (!existing && store.expired[agentId]) {
      // Unlike explicit deletion, expiry must not erase a newer offline edit.
      expired ??= await readExpired(expiryDirectory, agentId, store.expired[agentId]);
      if (comment.revision <= (expired.get(comment.id) ?? -1)) continue;
    }
    if (comment.status === "sent") {
      // Older clients have no receipt time. Replaying a receipt must not renew it.
      comment.sentAtMs = Math.min(now, comment.sentAtMs ?? existing?.sentAtMs ?? now);
      next = Math.min(next, comment.sentAtMs + RETENTION_MS);
    }
    merged.set(comment.id, comment);
    changed = true;
  }
  if (!changed) return;
  if (deleted.length) store.deleted[agentId] = [...tombstones];
  const alive = [...merged.values()].filter(comment => !tombstones.has(comment.id));
  if (alive.length) store.agents[agentId] = alive.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  else delete store.agents[agentId];
  return next;
}

// Merge and expiry replace records immutably. Remember only offsets for
// the last commit, never a copy of deleted or expired comment text.
function changedRange(previous: ReviewComment[] = [], next: ReviewComment[] = []): CommentPatch | undefined {
  const length = previous.length;
  const common = Math.min(length, next.length);
  let prefix = 0, suffix = 0;
  while (prefix < common && previous[prefix] === next[prefix]) prefix++;
  while (suffix < common - prefix && previous[length - 1 - suffix] === next[next.length - 1 - suffix]) suffix++;
  return prefix || suffix ? { length, prefix, suffix } : undefined;
}

// Expiry shares the read/merge/rename transaction with saves. Never publish or
// advance the visible revision until the replacement succeeds.
async function commit(input?: Mutation) {
  const current = await load();
  if (input?.deleteFrom && (input.deleteFrom.epoch !== syncEpoch ||
      input.deleteFrom.revision !== agentRevision(input.agentId, current))) return false;
  const now = Date.now();
  const store: Store = {
    agents: copy(current.agents), deleted: copy(current.deleted), expired: copy(current.expired),
  };
  const changed = new Set<string>();
  let deadline = nextExpiry;
  if (input) {
    const next = await merge(store, input, now);
    if (next !== undefined) {
      changed.add(input.agentId);
      deadline = Math.min(deadline, next);
    }
  }
  if (deadline <= now) deadline = await prune(store, now, changed);
  if (changed.size) {
    await persist(store);
    cache = store;
    for (const agentId of changed) {
      agentRevisions.set(agentId, {
        revision: agentRevision(agentId, current) + 1,
        patch: changedRange(current.agents[agentId], store.agents[agentId]),
      });
      updateCount(agentId, store.agents[agentId] ?? []);
    }
    for (const agentId of changed) publishChange(agentId);
  }
  scheduleExpiry(deadline);
  return true;
}

function enqueue(input?: Mutation) {
  const operation = writeChain.then(() => commit(input));
  writeChain = operation.catch(() => {});
  return operation;
}

function sweep() {
  return sweeping ??= enqueue().finally(() => { sweeping = undefined; });
}

async function currentStore(): Promise<Store> {
  await load();
  if (nextExpiry <= Date.now()) await sweep();
  return cache!;
}

function scheduleExpiry(deadline: number, retry = false) {
  if (disposed || (deadline === nextExpiry && expiryTimer !== undefined)) return;
  nextExpiry = deadline;
  if (expiryTimer !== undefined) clearTimeout(expiryTimer);
  expiryTimer = undefined;
  if (!Number.isFinite(deadline)) return;
  // A full 30-day delay overflows Node's timer. Recheck the absolute deadline
  // on waking, including when a sleeping computer resumes with a live chat.
  const delay = retry ? 60_000 : Math.min(2_147_483_647, Math.max(0, deadline - Date.now()));
  expiryTimer = setTimeout(() => {
    expiryTimer = undefined;
    void sweep().catch(() => {
      console.error("inline-review: could not persist expired comments, retrying");
      scheduleExpiry(nextExpiry, true);
    });
  }, delay);
  expiryTimer.unref?.();
}

export async function disposeComments() {
  disposed = true;
  if (expiryTimer !== undefined) clearTimeout(expiryTimer);
  subscribers.clear();
  // A first read can also be persisting a grace period or retiring old rows.
  await Promise.allSettled([loadPromise, writeChain]);
  clearExpiredCache();
}

async function deletedIds(store: Store, agentId: string) {
  const deleted = store.deleted[agentId] ?? [];
  const length = store.expired[agentId];
  if (!length) return deleted;
  const expired = await readExpired(expiryDirectory, agentId, length);
  const ids = new Set(deleted);
  for (const id of expired.keys()) ids.add(id);
  for (const comment of store.agents[agentId] ?? []) ids.delete(comment.id);
  return [...ids];
}

export async function loadComments(
  input: RpcInput<typeof loadCommentsRpc>,
): Promise<{ comments: ReviewComment[]; deleted: string[] }> {
  const store = await currentStore();
  return { comments: store.agents[input.agentId] ?? [], deleted: await deletedIds(store, input.agentId) };
}

export async function saveComments(
  input: RpcInput<typeof saveCommentsRpc>,
): Promise<{ ok: boolean }> {
  await enqueue({ agentId: input.agentId, comments: input.comments, deleted: input.deleted ?? [] });
  return { ok: true };
}

export async function saveCommentDelta(
  input: RpcInput<typeof saveCommentDeltaRpc>,
): Promise<{ ok: boolean }> {
  const { upserts, ...mutation } = input;
  return { ok: await enqueue({ ...mutation, comments: upserts }) };
}

function agentRevision(agentId: string, store: Store): number {
  const existing = agentRevisions.get(agentId);
  if (existing !== undefined) return existing.revision;
  return store.agents[agentId]?.length || store.deleted[agentId]?.length || store.expired[agentId] ? 1 : 0;
}

function compactComments(comments: ReviewComment[]): CommentColumns {
  const rows: CommentColumns = {
    id: [], messageId: [], paragraphIndex: [], paragraphText: [], text: [],
    createdAt: [], revision: [], status: [], sentAtMs: [], extra: [],
  };
  const quotes = new Map<string, number>();
  for (const { id, messageId, paragraphIndex, paragraphText, text, createdAt, revision, status,
    sentAtMs, agentId: _agentId, ...extra } of comments) {
    const first = quotes.get(paragraphText);
    if (first === undefined) quotes.set(paragraphText, rows.id.length);
    rows.id.push(id);
    rows.messageId.push(messageId);
    rows.paragraphIndex.push(paragraphIndex);
    rows.paragraphText.push(first ?? paragraphText);
    rows.text.push(text);
    rows.createdAt.push(createdAt);
    rows.revision.push(revision);
    rows.status.push(status);
    rows.sentAtMs.push(sentAtMs ?? null);
    rows.extra.push(extra);
  }
  return rows;
}

/** Returns only buckets whose opaque server revision differs from the client. */
export async function syncComments(
  input: RpcInput<typeof syncCommentsRpc>,
): Promise<RpcOutput<typeof syncCommentsRpc>> {
  await currentStore();
  // Keep the comment data and its revision from the same commit.
  const store = cache!;
  const epochChanged = input.epoch !== syncEpoch;
  const buckets = input.agents.flatMap(({ agentId, revision: knownRevision }) => {
    const revision = agentRevision(agentId, store);
    if (!epochChanged && knownRevision === revision) return [];
    const comments = store.agents[agentId] ?? [];
    const patch = input.acceptPatches && input.omitDeleted && !epochChanged && knownRevision === revision - 1
      ? agentRevisions.get(agentId)?.patch : undefined;
    const changed = patch ? comments.slice(patch.prefix, comments.length - patch.suffix) : comments;
    return [{
      agentId,
      revision,
      ...(patch && { patch }),
      ...(input.columns && changed.length > 1
        ? { columns: compactComments(changed), comments: [] } : { comments: changed }),
      deleted: input.omitDeleted ? [] : store.deleted[agentId] ?? [],
    }];
  });
  const response = { epoch: syncEpoch, buckets, ...(input.includePending ? { pending: pendingSnapshot() } : {}) };
  if (!input.omitDeleted) {
    // Capture counts, revisions and data before the first asynchronous read.
    for (const bucket of buckets) {
      if (store.expired[bucket.agentId]) bucket.deleted = await deletedIds(store, bucket.agentId);
    }
  }
  return response;
}

export async function localImagePreview(
  input: RpcInput<typeof localImagePreviewRpc>,
) {
  const absolutePath = expandHome(input.path);
  if (!absolutePath) return { ok: false, error: "path could not be resolved to an absolute location" };
  return imagePreviewService.request({ ...input, path: absolutePath });
}

const MAX_READ_BYTES = FILE_TRANSFER_CHUNK_BYTES;

/**
 * Opens a local file on the daemon machine (macOS `open`, xdg-open elsewhere)
 * or returns its text content so remote clients can view it through the RPC.
 */
export async function openLocalFile(
  input: RpcInput<typeof openLocalFileRpc>,
): Promise<RpcOutput<typeof openLocalFileRpc>> {
  const absolutePath = expandHome(input.path);
  if (!absolutePath) {
    return { ok: false, error: "path could not be resolved to an absolute location" };
  }
  if (input.mode === "inspect") return inspectPath(absolutePath, input.workspaceRoot);
  if (input.mode === "read") {
    // A restored preview or a sheet without a workspace can bypass the tab router.
    if (input.previewMetadata) {
      const info = await inspectPath(absolutePath);
      if (!info.ok || info.directory) return info;
    }
    const result = await readLocalFile(absolutePath, input.imageMetadataOnly, input.previewMetadata);
    return result.ok && input.previewMetadata && input.path !== absolutePath
      ? { ...result, resolvedPath: absolutePath } : result;
  }
  if (input.mode === "image") {
    return readLocalImage(absolutePath, input);
  }
  if (input.mode !== "open") return { ok: false, error: "Unknown file action" };
  const command =
    process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const args =
    process.platform === "win32" ? ["/c", "start", "", absolutePath] : [absolutePath];
  return new Promise((resolve) => {
    execFile(command, args, (error) => {
      if (error) return resolve({ ok: false, error: error.message });
      // Desktop users usually want the editor at the right line; the file
      // opener decides. Text content is still available through read mode.
      resolve({ ok: true });
    });
  });
}

async function viewerPreview(path: string, maxBytes: number, stats: Stats) {
  const preview = await imagePreviewService.request({ path, variant: "viewer", maxBytes });
  if (preview.ok && preview.fileVersion !== fileVersion(stats)) {
    return { ok: false, error: "The image changed while it was being read" };
  }
  return {
    ok: preview.ok, error: preview.error, size: preview.thumbnailSize ?? stats.size,
    base64: preview.base64, mimeType: preview.mimeType, fileVersion: preview.fileVersion,
  };
}

/** Returns one complete image, or confirms that its cached version is unchanged. */
async function readLocalImage(absolutePath: string, {
  optimizeImage = false, imageMaxBytes = MAX_READ_BYTES, fileVersion: knownFileVersion, binaryImage,
}: RpcInput<typeof openLocalFileRpc>): Promise<{
  ok: boolean;
  original?: true;
  error?: string;
  size?: number;
  base64?: string;
  mimeType?: string;
  fileVersion?: string;
  unchanged?: boolean;
}> {
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(absolutePath, "r");
    const stats = await handle.stat();
    if (!stats.isFile()) return { ok: false, error: "Path is not a regular file" };
    const maxBytes = Math.min(MAX_READ_BYTES, Math.max(1, imageMaxBytes));
    const initialVersion = fileVersion(stats);
    if (knownFileVersion === initialVersion && (stats.size <= maxBytes || optimizeImage)) {
      return { ok: true, fileVersion: initialVersion, unchanged: true };
    }
    if (stats.size > maxBytes) {
      if (optimizeImage) return await viewerPreview(absolutePath, maxBytes, stats);
      return { ok: false, error: `Image is larger than the ${maxBytes / (1024 * 1024)} MiB viewer limit`, size: stats.size };
    }
    const buffer = Buffer.alloc(stats.size);
    let bytesRead = 0;
    while (bytesRead < buffer.length) {
      const result = await handle.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead);
      if (result.bytesRead === 0) break;
      bytesRead += result.bytesRead;
    }
    const finalStats = await handle.stat();
    const finalVersion = fileVersion(finalStats);
    if (initialVersion !== finalVersion || bytesRead !== stats.size) {
      return { ok: false, error: "The image changed while it was being read" };
    }
    const content = buffer.subarray(0, bytesRead);
    const mimeType = imageMimeType(content);
    if (!mimeType) return { ok: false, error: "Unsupported local image format" };
    // Even small provider images may need a browser-compatible encoding.
    // Keep originals available to direct reads and clients on other daemons.
    if (optimizeImage && process.platform === "darwin" && /^image\/(?:bmp|tiff|heic|avif)$/.test(mimeType)) {
      return await viewerPreview(absolutePath, maxBytes, stats);
    }
    return { ok: true, ...(binaryImage && { original: true }), size: stats.size,
      base64: content.toString("base64"), mimeType, fileVersion: finalVersion };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function readLocalFile(
  absolutePath: string, imageMetadataOnly = false, previewMetadata = false,
): Promise<RpcOutput<typeof openLocalFileRpc>> {
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(absolutePath, "r");
    const stats = await handle.stat();
    if (!stats.isFile()) return { ok: false, error: "Path is not a regular file" };
    const size = stats.size;
    if (imageMetadataOnly || previewMetadata) {
      const header = await readFileHeader(handle);
      const mimeType = imageMimeType(header);
      const previewType = previewMetadata && !mimeType ? mediaType(header, absolutePath) : undefined;
      if ((imageMetadataOnly && mimeType) || previewType) {
        if (fileVersion(await handle.stat()) !== fileVersion(stats)) {
          return { ok: false, error: "The file changed while it was being read" };
        }
        return previewType
          ? { ok: true, previewType, binary: true, size, fileVersion: fileVersion(stats) }
          : { ok: true, mimeType: mimeType!, size };
      }
    }
    const buffer = Buffer.alloc(Math.min(size, MAX_READ_BYTES));
    let bytesRead = 0;
    while (bytesRead < buffer.length) {
      const result = await handle.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead);
      if (result.bytesRead === 0) break;
      bytesRead += result.bytesRead;
    }
    if (fileVersion(await handle.stat()) !== fileVersion(stats)) {
      return { ok: false, error: "The file changed while it was being read" };
    }
    const content = buffer.subarray(0, bytesRead);
    const mimeType = imageMimeType(content);
    if (mimeType) {
      // An image must be complete before React Native can decode it. Preserve
      // its type when it exceeds the preview cap so clients can explain the
      // limit without misclassifying it as an arbitrary binary download.
      if (size > MAX_READ_BYTES) {
        return { ok: true, mimeType, truncated: true, size };
      }
      return {
        ok: true,
        base64: content.toString("base64"),
        mimeType,
        size,
      };
    }
    if (isProbablyBinary(content.subarray(0, Math.min(1024, content.length)))) {
      // Binary: no text content. The caller offers a download instead.
      return { ok: true, binary: true, size };
    }
    const truncated = size > MAX_READ_BYTES;
    return {
      ok: true,
      content: content.toString("utf8"),
      // Only offer the open text as a download source if encoding it again
      // reproduces every byte. Tiny files cost less than the metadata exchange.
      ...(previewMetadata && size >= 1024 && size === bytesRead && isUtf8(content) && { fileVersion: fileVersion(stats) }),
      truncated,
      size,
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  } finally {
    await handle?.close().catch(() => {});
  }
}

export async function openDownload(filePath: string) {
  const resolved = expandHome(filePath);
  if (!resolved) throw new Error("The file path must be absolute.");
  return open(resolved, "r");
}

function downloadMetadata(stats: Stats) {
  if (!stats.isFile()) throw new Error("Path is not a regular file");
  if (stats.size > MAX_DOWNLOAD_BYTES) throw new Error("File exceeds the download cap");
  return { size: stats.size, fileVersion: fileVersion(stats) };
}

export async function downloadInfo(input: RpcInput<typeof downloadInfoRpc>) {
  const handle = await openDownload(input.path);
  try {
    return downloadMetadata(await handle.stat());
  } finally {
    await handle.close();
  }
}

export async function downloadChunk(input: RpcInput<typeof downloadChunkRpc>): Promise<Uint8Array> {
  const { offset, length } = input;
  if (!Number.isSafeInteger(offset) || offset < 0 ||
      !Number.isSafeInteger(length) || length < 1 || length > FILE_TRANSFER_CHUNK_BYTES) {
    throw new Error("Invalid download range");
  }
  const handle = await openDownload(input.path);
  try {
    const source = downloadMetadata(await handle.stat());
    if (source.fileVersion !== input.fileVersion) throw new Error("The file changed during download");
    if (offset + length > source.size) throw new Error("Invalid download range");
    const bytes = new Uint8Array(length);
    let read = 0;
    while (read < length) {
      const result = await handle.read(bytes, read, length - read, offset + read);
      if (!result.bytesRead) throw new Error("Incomplete download chunk");
      read += result.bytesRead;
    }
    if (fileVersion(await handle.stat()) !== source.fileVersion) {
      throw new Error("The file changed during download");
    }
    return bytes;
  } finally {
    await handle.close();
  }
}

function isProbablyBinary(buffer: Buffer): boolean {
  const sample = Math.min(1024, buffer.length);
  for (let index = 0; index < sample; index += 1) {
    if (buffer[index] === 0) return true;
  }
  return false;
}

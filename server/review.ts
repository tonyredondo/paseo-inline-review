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
  type ReviewComment,
} from "../shared/review.ts";
import { imagePreviewService } from "./image-preview.ts";

type StoredAgents = Record<string, ReviewComment[]>;
/** Per-agent deleted-comment ids: deletions must beat stale copies on other devices. */
type Tombstones = Record<string, string[]>;

const dataPath = path.join(
  process.env.PASEO_HOME ?? path.join(os.homedir(), ".paseo"),
  "plugin-data",
  "inline-review",
  "comments.json",
);

type Store = { agents: StoredAgents; deleted: Tombstones };
let cache: Store | null = null;
let loadPromise: Promise<Store> | null = null;
let writeChain: Promise<void> = Promise.resolve();
const syncEpoch = randomUUID();
const agentRevisions = new Map<string, number>();

function validateComments(agentId: string, comments: unknown[]): ReviewComment[] {
  return comments.map(value => {
    const comment = reviewCommentSchema.parse(value);
    if (comment.agentId !== agentId) throw new Error("Review comments must belong to the requested agent.");
    return comment;
  });
}

async function load(): Promise<Store> {
  if (cache) return cache;
  if (loadPromise) return loadPromise;
  loadPromise = (async () => {
    try {
      const parsed = JSON.parse(await readFile(dataPath, "utf8")) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("comment store root must be an object");
      }
      const record = parsed as { agents?: unknown; deleted?: unknown };
      const agents: StoredAgents = Object.create(null);
      const deleted: Tombstones = Object.create(null);
      if (record.agents !== undefined) {
        if (!record.agents || typeof record.agents !== "object" || Array.isArray(record.agents)) {
          throw new Error("comment store agents must be an object");
        }
        for (const [agentId, value] of Object.entries(record.agents)) {
          if (!Array.isArray(value)) throw new Error(`comments for ${agentId} must be an array`);
          agents[agentId] = validateComments(agentId, value);
        }
      }
      if (record.deleted !== undefined) {
        if (!record.deleted || typeof record.deleted !== "object" || Array.isArray(record.deleted)) {
          throw new Error("comment store tombstones must be an object");
        }
        for (const [agentId, value] of Object.entries(record.deleted)) {
          if (!Array.isArray(value) || value.some((id) => typeof id !== "string")) {
            throw new Error(`tombstones for ${agentId} must be a string array`);
          }
          deleted[agentId] = value;
        }
      }
      cache = { agents, deleted };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        cache = { agents: Object.create(null), deleted: Object.create(null) };
      } else {
        throw new Error(`Could not load inline-review comments from ${dataPath}`, { cause: error });
      }
    }
    return cache;
  })();
  try {
    return await loadPromise;
  } finally {
    loadPromise = null;
  }
}

async function persist(store: Store): Promise<void> {
  await mkdir(path.dirname(dataPath), { recursive: true });
  const tmp = `${dataPath}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(store, null, 2));
    await rename(tmp, dataPath);
  } catch (error) {
    await unlink(tmp).catch(() => {});
    throw error;
  }
}

type Subscriber = Pick<PluginSubscriptionContext<CommentChange>, "push" | "signal">;
const subscribers = new Set<Subscriber>();

function pendingCount(comments: ReviewComment[]): number {
  return comments.reduce((total, comment) => total + Number(comment.status === "pending"), 0);
}

function pendingSnapshot(store: Store) {
  return Object.entries(store.agents)
    .map(([agentId, comments]) => ({ agentId, count: pendingCount(comments) }))
    .filter(({ count }) => count > 0);
}

export async function subscribeComments(_input: unknown, context: Subscriber) {
  await load();
  // Read the latest committed store and subscribe in one synchronous step.
  const pending = pendingSnapshot(cache!);
  const release = () => { subscribers.delete(context); };
  if (context.signal.aborted) return release;
  subscribers.add(context);
  try {
    await context.push({ type: "snapshot", pending });
    return release;
  } catch (error) {
    release();
    throw error;
  }
}

function publishChange(agentId: string, comments: ReviewComment[]): void {
  const count = pendingCount(comments);
  for (const subscriber of subscribers) {
    if (subscriber.signal.aborted) continue;
    void notify(subscriber, { type: "changed", agentId, count });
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
  return (await load()).agents[agentId] ?? [];
}

// Serialize the entire read/merge/write transaction. A failed replacement leaves
// both the previous cache and the revision visible to readers and retries.
function setAgentComments(agentId: string, comments: ReviewComment[], deleted: string[] = []) {
  const operation = writeChain.then(() => commitAgentComments(agentId, comments, deleted));
  writeChain = operation.catch(() => {});
  return operation;
}

async function commitAgentComments(agentId: string, comments: ReviewComment[], deleted: string[]) {
  const validated = validateComments(agentId, comments);
  const current = await load();
  const store: Store = {
    agents: Object.assign(Object.create(null), current.agents),
    deleted: Object.assign(Object.create(null), current.deleted),
  };
  const before = JSON.stringify({
    comments: store.agents[agentId] ?? [],
    deleted: store.deleted[agentId] ?? [],
  });
  // A stale device re-sending a deleted comment must not resurrect it: the
  // tombstone wins over any comment body.
  const tombstones = new Set(store.deleted[agentId] ?? []);
  for (const id of deleted) tombstones.add(id);
  // An offline client can replay any deleted ID, including those in a large clear.
  store.deleted[agentId] = [...tombstones];
  // Merge instead of replace: a stale device that failed to hydrate would
  // otherwise push an empty list and wipe comments another device still has.
  // Deletions are always explicit through tombstones, never implicit by
  // omitting a comment from the incoming list.
  const merged = new Map((store.agents[agentId] ?? []).map((comment) => [comment.id, comment]));
  for (const comment of validated) {
    const existing = merged.get(comment.id);
    if (!existing || compareReviewCommentVersions(comment, existing) >= 0) {
      merged.set(comment.id, comment);
    }
  }
  const alive = [...merged.values()].filter((comment) => !tombstones.has(comment.id));
  if (alive.length === 0) {
    delete store.agents[agentId];
  } else {
    store.agents[agentId] = alive.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }
  const after = JSON.stringify({
    comments: store.agents[agentId] ?? [],
    deleted: store.deleted[agentId] ?? [],
  });
  if (before === after) return;
  await persist(store);
  cache = store;
  agentRevisions.set(agentId, agentRevision(agentId, current) + 1);
  publishChange(agentId, alive);
}

export async function loadComments(
  input: RpcInput<typeof loadCommentsRpc>,
): Promise<{ comments: ReviewComment[]; deleted: string[] }> {
  const store = await load();
  return { comments: store.agents[input.agentId] ?? [], deleted: store.deleted[input.agentId] ?? [] };
}

export async function saveComments(
  input: RpcInput<typeof saveCommentsRpc>,
): Promise<{ ok: boolean }> {
  await setAgentComments(input.agentId, input.comments, input.deleted ?? []);
  return { ok: true };
}

export async function saveCommentDelta(
  input: RpcInput<typeof saveCommentDeltaRpc>,
): Promise<{ ok: boolean }> {
  await setAgentComments(input.agentId, input.upserts, input.deleted);
  return { ok: true };
}

function agentRevision(agentId: string, store: Store): number {
  const existing = agentRevisions.get(agentId);
  if (existing !== undefined) return existing;
  const initial = (store.agents[agentId]?.length ?? 0) > 0 || (store.deleted[agentId]?.length ?? 0) > 0 ? 1 : 0;
  agentRevisions.set(agentId, initial);
  return initial;
}

/** Returns only buckets whose opaque server revision differs from the client. */
export async function syncComments(
  input: RpcInput<typeof syncCommentsRpc>,
): Promise<RpcOutput<typeof syncCommentsRpc>> {
  await load();
  // Keep the comment data and its revision from the same commit.
  const store = cache!;
  const epochChanged = input.epoch !== syncEpoch;
  const buckets = input.agents.flatMap(({ agentId, revision: knownRevision }) => {
    const revision = agentRevision(agentId, store);
    if (!epochChanged && knownRevision === revision) return [];
    return [{
      agentId,
      revision,
      comments: store.agents[agentId] ?? [],
      deleted: store.deleted[agentId] ?? [],
    }];
  });
  return { epoch: syncEpoch, buckets, ...(input.includePending ? { pending: pendingSnapshot(store) } : {}) };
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
): Promise<{
  ok: boolean;
  error?: string;
  content?: string;
  truncated?: boolean;
  size?: number;
  binary?: boolean;
  base64?: string;
  mimeType?: string;
  fileVersion?: string;
  unchanged?: boolean;
}> {
  const absolutePath = expandHome(input.path);
  if (!absolutePath) {
    return { ok: false, error: "path could not be resolved to an absolute location" };
  }
  if (input.mode === "read") {
    return readLocalFile(absolutePath, input.imageMetadataOnly);
  }
  if (input.mode === "image") {
    return readLocalImage(absolutePath, input.optimizeImage, input.imageMaxBytes, input.fileVersion);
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

function expandHome(filePath: string): string | null {
  const trimmed = filePath.trim();
  if (trimmed.startsWith("~/") || trimmed === "~") {
    return path.join(os.homedir(), trimmed.slice(1));
  }
  if (process.platform === "win32" && trimmed.startsWith("~\\")) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  // A drive path is relative on POSIX. A single leading slash on Windows
  // would silently select the daemon process's current drive.
  if (!path.isAbsolute(trimmed)) return null;
  if (process.platform === "win32" && !/^(?:[A-Za-z]:|[\\/]{2})/.test(trimmed)) return null;
  return trimmed;
}

function imageMimeType(buffer: Buffer): string | null {
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer.subarray(1, 4).toString("ascii") === "PNG" &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) return "image/png";
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "image/jpeg";
  }
  if (buffer.length >= 6) {
    const signature = buffer.subarray(0, 6).toString("ascii");
    if (signature === "GIF87a" || signature === "GIF89a") return "image/gif";
  }
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    buffer.subarray(8, 12).toString("ascii") === "WEBP"
  ) return "image/webp";
  return null;
}

function fileVersion(stats: Stats): string {
  return [stats.dev, stats.ino, stats.size, stats.mtimeMs, stats.ctimeMs].join(":");
}

/** Returns one complete image, or confirms that its cached version is unchanged. */
async function readLocalImage(absolutePath: string, optimizeImage = false, imageMaxBytes = MAX_READ_BYTES, knownFileVersion?: string): Promise<{
  ok: boolean;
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
      if (optimizeImage) {
        const preview = await imagePreviewService.request({ path: absolutePath, variant: "viewer", maxBytes });
        return { ok: preview.ok, error: preview.error, size: preview.thumbnailSize ?? stats.size, base64: preview.base64, mimeType: preview.mimeType, fileVersion: preview.fileVersion };
      }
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
    return { ok: true, size: stats.size, base64: content.toString("base64"), mimeType, fileVersion: finalVersion };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function readLocalFile(absolutePath: string, imageMetadataOnly = false): Promise<{
  ok: boolean;
  error?: string;
  content?: string;
  truncated?: boolean;
  size?: number;
  binary?: boolean;
  base64?: string;
  mimeType?: string;
}> {
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(absolutePath, "r");
    const stats = await handle.stat();
    if (!stats.isFile()) return { ok: false, error: "Path is not a regular file" };
    const size = stats.size;
    if (imageMetadataOnly) {
      const header = Buffer.alloc(Math.min(size, 32));
      let bytesRead = 0;
      while (bytesRead < header.length) {
        const result = await handle.read(header, bytesRead, header.length - bytesRead, bytesRead);
        if (result.bytesRead === 0) break;
        bytesRead += result.bytesRead;
      }
      const mimeType = imageMimeType(header.subarray(0, bytesRead));
      if (mimeType) {
        if (fileVersion(await handle.stat()) !== fileVersion(stats)) {
          return { ok: false, error: "The file changed while it was being read" };
        }
        return { ok: true, mimeType, size };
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
      truncated,
      size,
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function openDownload(filePath: string) {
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

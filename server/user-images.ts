import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { access, mkdtemp, open, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { RpcInput } from "@getpaseo/plugin";
import type { userImageLookupsRpc, UserImageResult } from "../shared/review.ts";

type Lookup = RpcInput<typeof userImageLookupsRpc>["messages"][number];

type ImageRef = { path: string | null; mime: string; index: number; hash: string };
type Row = { id: string; textHash: string; timestamp: number; offset: number; bytes: number; images: ImageRef[] };
type Index = { file: string; size: number; mtime: number; inode: number; offset: number; partialStart: boolean; rows: Row[] };
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const MAX_RECORD = 64 * 1024 * 1024;
const MAX_SCAN = 256 * 1024 * 1024;
const MAX_BACKUP = 32 * 1024 * 1024;
const extensions: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif", "image/avif": "avif" };

function imageRecord(line: string, offset: number, bytes: number): Row | null {
  const event = JSON.parse(line);
  const message = event.payload;
  if (event.type !== "response_item" || message?.role !== "user" || !Array.isArray(message.content)) return null;
  const images: ImageRef[] = [];
  const text: string[] = [];
  let taggedPath: string | null = null;
  for (const [index, part] of message.content.entries()) {
    if (part.type === "input_text" && typeof part.text === "string") {
      const imageTag = /^<image\b[^>]*path="([^"]+)"[^>]*>\s*$/.exec(part.text);
      if (imageTag) {
        taggedPath = imageTag[1];
        continue;
      }
      if (part.text.trim() !== "</image>") text.push(part.text);
    } else if (part.type === "input_image" && typeof part.image_url === "string") {
      const mime = /^data:(image\/[\w.+-]+);base64,/.exec(part.image_url)?.[1];
      // Use the original content position. Unsupported or untagged images
      // must never shift another attachment's path or embedded bytes.
      if (mime && extensions[mime]) images.push({ path: taggedPath, mime, index, hash: hash(part.image_url) });
    }
    taggedPath = null;
  }
  if (images.length > 20) throw new Error("A user message has too many image attachments.");
  return { id: typeof message.id === "string" ? message.id : "", textHash: hash(text.join("\n")), timestamp: Date.parse(event.timestamp), offset, bytes, images };
}

/** Stream records with byte offsets; incomplete last writes are retried next time. */
async function scan(file: string, start: number, end: number, consume: (row: Row) => void, maxBytes: number, skipFirst: boolean): Promise<number> {
  if (end - start > maxBytes) throw new Error("The Codex session exceeds the image-index scan budget.");
  let offset = start, pieces: Buffer[] = [], length = 0;
  const deadline = Date.now() + 10_000;
  if (start >= end) return start;
  for await (const chunk of createReadStream(file, { start, end: end - 1 })) {
    if (Date.now() > deadline) throw new Error("The Codex image index took too long to read.");
    const buffer = chunk as Buffer;
    let from = 0;
    while (from < buffer.length) {
      const newline = buffer.indexOf(10, from);
      const until = newline < 0 ? buffer.length : newline + 1;
      // A recent window may begin inside a record; discard that fragment without buffering it.
      if (skipFirst) { offset += until - from; if (newline >= 0) skipFirst = false; from = until; continue; }
      pieces.push(buffer.subarray(from, until)); length += until - from;
      if (length > MAX_RECORD) throw new Error("A Codex session record exceeds the image-index budget.");
      if (newline >= 0) {
        const line = Buffer.concat(pieces, length).toString("utf8").trimEnd();
        if (line) { const row = imageRecord(line, offset, length); if (row) consume(row); }
        offset += length; pieces = []; length = 0;
      }
      from = until;
    }
  }
  return offset;
}

export function createUserImageService({ codexHome = process.env.CODEX_HOME ?? path.join(os.homedir(), ".codex"), maxBackupBytes = MAX_BACKUP, maxScanBytes = MAX_SCAN } = {}) {
  const indexes = new Map<string, Index>();
  const pending = new Map<string, Promise<Index>>();
  const pendingBackups = new Map<string, Promise<void>>();
  const backups = new Map<string, { sessionId: string; file: string; row: Row; image: ImageRef; bytes: number }>();
  let cacheDirectory: Promise<string> | null = null, cachedBytes = 0, disposed = false;
  let backupWrites = Promise.resolve();
  let scans = 0, scannedBytes = 0;

  async function locate(sessionId: string): Promise<string> {
    if (!UUID.test(sessionId)) throw new Error("Unsupported Codex session identifier.");
    const created = Number.parseInt(sessionId.replaceAll("-", "").slice(0, 12), 16);
    const directories = [-1, 0, 1].map(day => {
      const date = new Date(created + day * 86_400_000);
      return path.join(codexHome, "sessions", `${date.getUTCFullYear()}`, `${date.getUTCMonth() + 1}`.padStart(2, "0"), `${date.getUTCDate()}`.padStart(2, "0"));
    });
    directories.push(path.join(codexHome, "archived_sessions"));
    const candidates: string[] = [];
    for (const directory of directories) {
      let files: string[];
      try { files = await readdir(directory); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
      const matches = files.filter(file => file.endsWith(`-${sessionId}.jsonl`));
      candidates.push(...matches.map(file => path.join(directory, file)));
    }
    if (candidates.length > 1) throw new Error("The Codex session has multiple rollout files.");
    if (candidates[0]) return candidates[0];
    throw new Error("The Codex session file is unavailable.");
  }

  async function index(sessionId: string): Promise<Index> {
    const running = pending.get(sessionId); if (running) return running;
    if (pending.size >= 4) throw new Error("Image recovery is busy. Please retry.");
    const operation = (async () => {
      if (disposed) throw new Error("Image recovery is stopped.");
      const previous = indexes.get(sessionId);
      let file = previous?.file ?? await locate(sessionId);
      let info;
      try { info = await stat(file); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; file = await locate(sessionId); info = await stat(file); }
      if (previous && info.size === previous.size && info.mtimeMs === previous.mtime) {
        previous.file = file;
        indexes.delete(sessionId); indexes.set(sessionId, previous); return previous;
      }
      const append = previous && info.ino === previous.inode && info.size > previous.size && info.size - previous.offset <= maxScanBytes;
      const start = append ? previous.offset : Math.max(0, info.size - maxScanBytes);
      const next: Index = { file, size: info.size, mtime: info.mtimeMs, inode: info.ino, offset: start, partialStart: append ? previous.partialStart : start > 0, rows: append ? [...previous.rows] : [] };
      let metadataBytes = next.rows.reduce((sum, row) => sum + JSON.stringify(row).length * 2, 0);
      next.offset = await scan(file, start, info.size, row => {
        next.rows.push(row); metadataBytes += JSON.stringify(row).length * 2;
        while (next.rows.length > 2_000 || metadataBytes > 2 * 1024 * 1024) { metadataBytes -= JSON.stringify(next.rows.shift()!).length * 2; next.partialStart = true; }
      }, maxScanBytes, !append && start > 0);
      scans++; scannedBytes += info.size - start;
      if (!disposed) {
        indexes.delete(sessionId); indexes.set(sessionId, next);
        while (indexes.size > 4) indexes.delete(indexes.keys().next().value!);
      }
      return next;
    })();
    pending.set(sessionId, operation);
    try { return await operation; } finally { if (pending.get(sessionId) === operation) pending.delete(sessionId); }
  }

  async function original(file: string | null): Promise<string | null> {
    if (!file) return null;
    // Only Paseo's materialized, content-named attachments can be returned.
    const root = await realpath(os.tmpdir());
    try {
      const resolved = await realpath(file);
      const relative = path.relative(root, resolved);
      if (!/^paseo-attachments-[^/\\]+[/\\][a-f0-9]{64}\.[a-z0-9]+$/i.test(relative)) return null;
      const info = await stat(resolved); return info.isFile() ? resolved : null;
    } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
  }

  async function backup(sessionId: string, file: string, row: Row, image: ImageRef): Promise<string> {
    if (disposed) throw new Error("Image recovery is stopped.");
    cacheDirectory ??= mkdtemp(path.join(os.tmpdir(), "inline-review-user-images-"));
    const directory = await cacheDirectory;
    const target = path.join(directory, `${hash(`${file}:${row.id}:${image.index}:${image.hash}`)}.${extensions[image.mime]}`);
    if (!backups.has(target)) backups.set(target, { sessionId, file, row, image, bytes: 0 });
    while (backups.size > 512) {
      const oldPath = backups.keys().next().value!; const old = backups.get(oldPath)!;
      if (pendingBackups.has(oldPath)) throw new Error("Image recovery is busy. Please retry.");
      backups.delete(oldPath); await rm(oldPath, { force: true }); cachedBytes -= old.bytes;
    }
    await preparePath(target); return target;
  }

  async function preparePath(target: string): Promise<void> {
    const ref = backups.get(target); if (!ref) return;
    const running = pendingBackups.get(target); if (running) return running;
    const operation = backupWrites.catch(() => {}).then(() => materialize(target, ref));
    backupWrites = operation;
    pendingBackups.set(target, operation);
    try { await operation; } finally { if (pendingBackups.get(target) === operation) pendingBackups.delete(target); }
  }

  async function materialize(target: string, ref: { sessionId: string; file: string; row: Row; image: ImageRef; bytes: number }): Promise<void> {
    backups.delete(target); backups.set(target, ref);
    try { await access(target); return; } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    let handle;
    try { handle = await open(ref.file, "r"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; ref.file = await locate(ref.sessionId); handle = await open(ref.file, "r"); }
    let line: Buffer;
    try { line = Buffer.alloc(ref.row.bytes); const read = await handle.read(line, 0, line.length, ref.row.offset); if (read.bytesRead !== line.length) throw new Error("The Codex session was truncated."); } finally { await handle.close(); }
    const event = JSON.parse(line.toString("utf8"));
    if (event.type !== "response_item" || event.payload?.role !== "user" || (event.payload.id ?? "") !== ref.row.id) {
      throw new Error("The Codex session changed while loading the image.");
    }
    const part = event.payload.content?.[ref.image.index];
    const data = part?.type === "input_image" ? part.image_url : undefined;
    if (typeof data !== "string" || !data.startsWith(`data:${ref.image.mime};base64,`) || hash(data) !== ref.image.hash) throw new Error("The stored image changed.");
    const buffer = Buffer.from(data.slice(data.indexOf(",") + 1), "base64");
    if (!buffer.length || buffer.length > Math.min(20 * 1024 * 1024, maxBackupBytes)) throw new Error("The stored attachment exceeds the recovery limit.");
    for (const [oldPath, old] of backups) {
      if (cachedBytes + buffer.length <= maxBackupBytes) break;
      if (oldPath === target || !old.bytes) continue;
      await rm(oldPath, { force: true }); cachedBytes -= old.bytes; old.bytes = 0;
    }
    if (disposed) throw new Error("Image recovery is stopped.");
    await writeFile(target, buffer, { mode: 0o600 }); ref.bytes = buffer.length; cachedBytes += buffer.length;
  }

  async function resolve(sessionId: string, input: Lookup): Promise<UserImageResult> {
    try {
      const source = await index(sessionId);
      const id = input.messageId?.replace(/^msg_/, "");
      const exact = id ? source.rows.filter(row => row.id.replace(/^msg_/, "") === id) : [];
      // Near a clipped start, an omitted earlier message could make a text/time match ambiguous.
      if (!exact.length && source.partialStart && source.rows[0] && input.timestamp - 2_000 < source.rows[0].timestamp) return { status: "unavailable", images: [] };
      const textHash = "textHash" in input ? input.textHash : hash(input.text);
      const candidates = exact.length ? exact : source.rows.filter(row => row.textHash === textHash && row.timestamp >= input.timestamp - 2_000 && row.timestamp <= input.timestamp + 60_000);
      if (candidates.length > 1) return { status: "ambiguous", images: [] };
      const row = candidates[0];
      if (!row) return { status: Date.now() - input.timestamp < 15_000 ? "pending" : "unavailable", images: [] };
      const images = [];
      for (const image of row.images) {
        const imagePath = await original(image.path) ?? await backup(sessionId, source.file, row, image);
        images.push({ path: imagePath, alt: "Image" });
      }
      return { status: "ready", images };
    } catch (error) { return { status: "error", images: [], error: error instanceof Error ? error.message : "Could not recover user images." }; }
  }

  return {
    resolve, preparePath,
    diagnostics: () => ({ scans, scannedBytes, sessions: indexes.size, cachedBytes, references: backups.size }),
    async dispose() { disposed = true; indexes.clear(); await backupWrites.catch(() => {}); if (cacheDirectory) await rm(await cacheDirectory, { recursive: true, force: true }); backups.clear(); },
  };
}

export const userImageService = createUserImageService();
const snapshots = new Map<string, { expires: number; sessionId: string | null }>();
const snapshotRequests = new Map<string, Promise<string | null>>();
export async function userImages(input: Lookup & { agentId: string }, { paseo }: PluginHandlerContext): Promise<UserImageResult> {
  let request = snapshotRequests.get(input.agentId);
  if (!request) {
    const cached = snapshots.get(input.agentId);
    if (cached && cached.expires > Date.now()) return cached.sessionId ? userImageService.resolve(cached.sessionId, input) : { status: "unsupported", images: [] };
    request = (async () => {
      const agent = paseo.agents.ref(input.agentId); await agent.refresh(); const snapshot = agent.current();
      const sessionId = snapshot?.provider === "codex" ? snapshot.runtimeInfo?.sessionId ?? snapshot.persistence?.sessionId ?? null : null;
      snapshots.delete(input.agentId); snapshots.set(input.agentId, { expires: Date.now() + 2_000, sessionId });
      while (snapshots.size > 32) snapshots.delete(snapshots.keys().next().value!);
      return sessionId;
    })();
    snapshotRequests.set(input.agentId, request);
  }
  try { const sessionId = await request; return sessionId ? userImageService.resolve(sessionId, input) : { status: "unsupported", images: [] }; }
  catch { return { status: "error", images: [], error: "Could not read the agent session." }; }
  finally { if (snapshotRequests.get(input.agentId) === request) snapshotRequests.delete(input.agentId); }
}

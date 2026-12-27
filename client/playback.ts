import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import { MEDIA_PART_BYTES, type mediaInfoRpc, type mediaSegmentRpc } from "../shared/media.ts";
import type { downloadChunkRpc } from "../shared/review.ts";
import { encodeBytes } from "./bytes.ts";

export type Media = { path: string; type: string; fileVersion: string; size: number };
export type Failure = "mediaError" | "mediaUnsupported" | "mediaLarge";
type Index = RpcOutput<typeof mediaInfoRpc>;
export type PlaybackIO = {
  info(input: RpcInput<typeof mediaInfoRpc>): Promise<Index>;
  segment(input: RpcInput<typeof mediaSegmentRpc>): Promise<Uint8Array>;
  read(input: RpcInput<typeof downloadChunkRpc>): Promise<Uint8Array>;
  post(value: unknown): void;
  progress(value: number | null): void;
  failed(reason: Failure): void;
};
const MAX_BUFFERED_BYTES = 24 * 1024 * 1024;

/** One outstanding read per player. The frame can pick a seek point in the
 * index but never supplies a path, version or byte range to the daemon. */
export function createPlayback(file: Media, io: PlaybackIO) {
  const source = { path: file.path, fileVersion: file.fileVersion };
  let manifest: Index = null;
  let offset = 0, current = -1;
  let busy = false, stopped = false, started = false, fallbackPending = false;
  function fail(reason: Failure) {
    if (!stopped) io.failed(reason);
    stopped = true;
  }
  function buffered() {
    manifest = null;
    fallbackPending = false;
    offset = 0;
    if (file.size > MAX_BUFFERED_BYTES) return fail("mediaLarge");
    io.post({ op: "open", type: file.type });
  }
  async function receive(message: unknown) {
    if (stopped) return;
    if (message === "unsupported") return fail("mediaUnsupported");
    if (message === "loaded") return io.progress(null);
    if (busy) {
      if (message === "fallback" && manifest) fallbackPending = true;
      return;
    }
    const request = message as { op?: string; streaming?: boolean; index?: unknown } | null;
    busy = true;
    try {
      if (!started) {
        if (request?.op !== "ready") return;
        started = true;
        if (!Number.isSafeInteger(file.size) || file.size < 1) return fail("mediaUnsupported");
        if (request.streaming === true && /\/(mp4|quicktime)$/.test(file.type)) {
          manifest = await io.info(source);
          if (stopped) return;
          if (manifest) return io.post({ op: "open", type: file.type, stream: manifest });
        }
        return buffered();
      }
      if (manifest) {
        if (message === "fallback") return buffered();
        const index = request?.index;
        if (request?.op !== "segment" || typeof index !== "number" || !Number.isInteger(index) ||
            index < 0 || index > manifest.starts.length) return;
        if (index !== current) { current = index; offset = 0; }
        const part = await io.segment({ ...source, index, offset });
        if (stopped) return;
        if (fallbackPending) return buffered();
        if (part.byteLength > MEDIA_PART_BYTES || (!part.byteLength && !offset)) return fail("mediaError");
        const end = part.byteLength < MEDIA_PART_BYTES;
        offset = end ? 0 : offset + part.byteLength;
        io.post({ op: "part", index, bytes: encodeBytes(part), end });
      } else if (message === "next" && offset < file.size) {
        const length = Math.min(file.size - offset, MEDIA_PART_BYTES);
        const bytes = await io.read({ ...source, offset, length });
        if (stopped) return;
        if (length !== bytes.byteLength) return fail("mediaError");
        offset += length;
        io.progress(offset / file.size);
        io.post({ op: "bytes", bytes: encodeBytes(bytes), end: offset === file.size });
      }
    } catch { fail("mediaError"); }
    finally { busy = false; }
  }
  return { receive, stop() { stopped = true; } };
}

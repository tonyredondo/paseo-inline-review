import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import {
  DESKTOP_FILE_TRANSFER_CHUNK_BYTES,
  FILE_TRANSFER_CHUNK_BYTES,
  MAX_DOWNLOAD_BYTES,
  type downloadInfoRpc,
  type downloadChunkRpc,
} from "../shared/review.ts";
import type { ProgressiveDownload } from "./web.ts";

type OpenDestination = (fileName: string) => Promise<ProgressiveDownload>;
type LocalSource = (offset: number, length: number) => Uint8Array | undefined;

export class DownloadCancelledError extends Error {
  constructor() {
    super("Download cancelled");
    this.name = "DownloadCancelledError";
  }
}

export class DownloadLimitError extends Error {
  readonly limit: number;
  constructor(limit: number) {
    super("File exceeds the device transfer limit");
    this.limit = limit;
  }
}

const openDefaultDestination: OpenDestination = async fileName => {
  const { openProgressiveDownload } = await import("./web.ts");
  return openProgressiveDownload(fileName);
};

export async function downloadLocalFileProgressively({
  path,
  info,
  readChunk,
  original,
  onProgress,
  cancelled,
  chunkBytes = DESKTOP_FILE_TRANSFER_CHUNK_BYTES,
  openDestination = openDefaultDestination,
}: {
  path: string;
  info(input: RpcInput<typeof downloadInfoRpc>): Promise<RpcOutput<typeof downloadInfoRpc>>;
  readChunk(input: RpcInput<typeof downloadChunkRpc>): Promise<Uint8Array>;
  original?(path: string, version: string, size: number): LocalSource | undefined;
  onProgress?(progress: number | null): void;
  cancelled?(): boolean;
  chunkBytes?: number;
  openDestination?: OpenDestination;
}): Promise<number> {
  if (!Number.isSafeInteger(chunkBytes) || chunkBytes < 1 || chunkBytes > FILE_TRANSFER_CHUNK_BYTES) {
    throw new Error("Invalid download chunk size");
  }
  // Ask for a destination during the user gesture, before requesting any data.
  const destination = await openDestination(path.split(/[\\/]/).pop() || "download");
  function checkActive() {
    if (cancelled?.()) throw new DownloadCancelledError();
  }
  try {
    checkActive();
    const { size, fileVersion } = await info({ path });
    checkActive();
    if (!Number.isSafeInteger(size) || size < 0 || !fileVersion) throw new Error("Invalid download metadata");
    if (size > MAX_DOWNLOAD_BYTES) throw new Error("File exceeds the download cap");
    if (destination.maxBytes !== undefined && size > destination.maxBytes) {
      throw new DownloadLimitError(destination.maxBytes);
    }
    let local: LocalSource | undefined;
    for (let offset = 0; offset < size;) {
      const length = Math.min(chunkBytes, size - offset);
      let cached: Uint8Array | undefined;
      try {
        if (!offset) local = original?.(path, fileVersion, size);
        cached = local?.(offset, length);
      } catch {
        // A missing or partially implemented device codec is recoverable.
        // Version checks and destination failures must still abort the save.
        local = undefined;
      }
      if (cached) {
        const current = await info({ path });
        if (current.fileVersion !== fileVersion || current.size !== size) throw new Error("The file changed during download");
      }
      const bytes = cached ?? await readChunk({ path, fileVersion, offset, length });
      checkActive();
      if (bytes.byteLength !== length) throw new Error("Unexpected download chunk size");
      await destination.write(bytes);
      checkActive();
      offset += length;
      onProgress?.(offset / size);
    }
    await destination.close();
    return size;
  } catch (error) {
    await destination.abort().catch(() => {});
    throw error;
  } finally {
    onProgress?.(null);
  }
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

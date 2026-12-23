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

const openDefaultDestination: OpenDestination = async fileName => {
  const { openProgressiveDownload } = await import("./web.ts");
  return openProgressiveDownload(fileName);
};

export async function downloadLocalFileProgressively({
  path,
  info,
  readChunk,
  onProgress,
  chunkBytes = DESKTOP_FILE_TRANSFER_CHUNK_BYTES,
  openDestination = openDefaultDestination,
}: {
  path: string;
  info(input: RpcInput<typeof downloadInfoRpc>): Promise<RpcOutput<typeof downloadInfoRpc>>;
  readChunk(input: RpcInput<typeof downloadChunkRpc>): Promise<Uint8Array>;
  onProgress?(progress: number | null): void;
  chunkBytes?: number;
  openDestination?: OpenDestination;
}): Promise<number> {
  if (!Number.isSafeInteger(chunkBytes) || chunkBytes < 1 || chunkBytes > FILE_TRANSFER_CHUNK_BYTES) {
    throw new Error("Invalid download chunk size");
  }
  // Ask for a destination during the user gesture, before requesting any data.
  const destination = await openDestination(path.split(/[\\/]/).pop() || "download");
  try {
    const { size, fileVersion } = await info({ path });
    if (!Number.isSafeInteger(size) || size < 0 || !fileVersion) throw new Error("Invalid download metadata");
    if (size > MAX_DOWNLOAD_BYTES) throw new Error("File exceeds the download cap");
    for (let offset = 0; offset < size;) {
      const length = Math.min(chunkBytes, size - offset);
      const bytes = await readChunk({ path, fileVersion, offset, length });
      if (bytes.byteLength !== length) throw new Error("Unexpected download chunk size");
      await destination.write(bytes);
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

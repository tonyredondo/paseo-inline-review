import { useReviewTranslation } from "./translations";
import { useRpc } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState } from "react";
import {
  COMPACT_FILE_TRANSFER_CHUNK_BYTES,
  DESKTOP_FILE_TRANSFER_CHUNK_BYTES,
  downloadChunkRpc,
  downloadInfoRpc,
} from "../shared/review";
import { downloadLocalFileProgressively, formatFileSize } from "./file-download";
import { DownloadCancelledError, supportsDownloads } from "./web";

export function useDownload(compact: boolean) {
  const t = useReviewTranslation();
  const toast = useToast();
  const info = useRpc(downloadInfoRpc);
  const readChunk = useRpc(downloadChunkRpc);
  const [progress, setProgress] = useState<number | null>(null);
  const downloading = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  async function download(path: string, label?: string) {
    if (downloading.current) return;
    downloading.current = true;
    setProgress(0);
    try {
      const size = await downloadLocalFileProgressively({
        path, info, readChunk,
        chunkBytes: compact ? COMPACT_FILE_TRANSFER_CHUNK_BYTES : DESKTOP_FILE_TRANSFER_CHUNK_BYTES,
        onProgress: value => { if (mounted.current && value !== null) setProgress(value); },
      });
      if (mounted.current) {
        const description = label ? `${label} (${formatFileSize(size)})` : formatFileSize(size);
        toast.show(t("downloaded", { description }));
      }
    } catch (error) {
      if (mounted.current && !(error instanceof DownloadCancelledError)) {
        toast.error(error instanceof Error ? error.message : t("downloadError"));
      }
    } finally {
      downloading.current = false;
      if (mounted.current) setProgress(null);
    }
  }

  return { progress, download, supported: supportsDownloads() };
}

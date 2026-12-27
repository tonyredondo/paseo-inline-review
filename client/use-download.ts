import { useReviewTranslation } from "./translations";
import { usePaseo, useRpc } from "@getpaseo/plugin/client";
import { openOriginalImage } from "./image-preview-store";
import { imageByteSource, textByteSource, type OpenText } from "./bytes";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState } from "react";
import {
  COMPACT_FILE_TRANSFER_CHUNK_BYTES,
  DESKTOP_FILE_TRANSFER_CHUNK_BYTES,
  downloadChunkRpc,
  downloadInfoRpc,
} from "../shared/review";
import { DownloadCancelledError, DownloadLimitError, downloadLocalFileProgressively, formatFileSize } from "./file-download";
import { downloadLimit, downloadMethod, openProgressiveDownload, saveDocument } from "./web";

export function useDownload(compact: boolean, text?: OpenText) {
  const t = useReviewTranslation();
  const toast = useToast();
  const host = usePaseo();
  const info = useRpc(downloadInfoRpc);
  const readChunk = useRpc(downloadChunkRpc);
  const [progress, setProgress] = useState<number | null>(null);
  const downloading = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const method = downloadMethod();
  async function download(path: string, label?: string, type?: string, target?: number | string, documentUrl?: string) {
    if (downloading.current) return;
    downloading.current = true;
    setProgress(0);
    try {
      const anchor = Number(target) > 0 ? Number(target) : undefined;
      if (documentUrl) {
        const name = path.split(/[\\/]/).pop() || "document.pdf";
        await saveDocument(name, documentUrl, anchor);
        if (mounted.current && method !== "share") toast.show(t("downloadStarted", { description: name }));
        return;
      }
      const size = await downloadLocalFileProgressively({
        path, info, readChunk,
        original: (path, version, size) => text
          ? textByteSource(text, host, path, version)
          : imageByteSource(openOriginalImage(host, path, version), size),
        cancelled: () => !mounted.current,
        openDestination: name => openProgressiveDownload(name, type, anchor),
        chunkBytes: compact ? COMPACT_FILE_TRANSFER_CHUNK_BYTES : DESKTOP_FILE_TRANSFER_CHUNK_BYTES,
        onProgress: value => { if (mounted.current && value !== null) setProgress(value); },
      });
      if (mounted.current && method !== "share") {
        const description = label ? `${label} (${formatFileSize(size)})` : formatFileSize(size);
        toast.show(t(method === "browser" ? "downloadStarted" : "downloaded", { description }));
      }
    } catch (error) {
      if (mounted.current && !(error instanceof DownloadCancelledError)) {
        toast.error(error instanceof DownloadLimitError
          ? t("downloadLimit", { limit: formatFileSize(error.limit) })
          : error instanceof Error ? error.message : t("downloadError"));
      }
    } finally {
      downloading.current = false;
      if (mounted.current) setProgress(null);
    }
  }

  return { progress, download, supported: method !== null, limit: downloadLimit(method) };
}

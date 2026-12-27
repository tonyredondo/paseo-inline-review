import { useRpc, useWorkspaceLayout, type PluginFile, type PluginFilePanelProps } from "@getpaseo/plugin/client";
import { DocumentFrame } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import { COMPACT_FILE_TRANSFER_CHUNK_BYTES, downloadChunkRpc } from "../shared/review";
import { readableInk } from "./colors";
import { downloadLocalFileProgressively } from "./file-download";
import { FileToolbar } from "./file-toolbar";
import { useReviewTranslation } from "./translations";
import { browserBlobUrl } from "./web";

type Document = PluginFile | { path: string; size: number; fileVersion: string };
type Props = Pick<PluginFilePanelProps, "theme" | "layout" | "workspaceId"> & {
  file: Document; tab?: PluginFilePanelProps["tab"]; retry?(): void;
};
type Preview = { file: Document } & (
  | { status: "ready"; url: string }
  | { status: "pdfLarge" | "pdfUnsupported" | "fileMissing" | "pdfError" | "loadingPreview" }
);

export function PdfPanel({ file, tab, theme, layout, workspaceId, retry }: Props) {
  const t = useReviewTranslation();
  const readChunk = useRpc(downloadChunkRpc);
  const [attempt, setAttempt] = useState(0);
  const [preview, setPreview] = useState<Preview>();
  const { colors, fontSize } = theme;
  const compact = layout.compact;
  const inFileTab = "url" in file;
  // Only an overlay has a title bar. A wide tab stays a tab when resized.
  const sheet = useWorkspaceLayout(workspaceId, state =>
    compact && !!tab && state.tabs.some(item => item.id === tab.id && item.paneId === null));
  const limit = (compact || Platform.OS === "ios" ? 32 : 64) * 1024 * 1024;

  useEffect(() => {
    // file.url() materializes the entire file. Check the stat on every change,
    // including replacements, before asking Paseo for a new device copy.
    let generation = 0;
    let ownedUrl: string | undefined;
    async function load() {
      const current = ++generation;
      if (Platform.OS === "android" || (inFileTab ? file.mimeType !== "application/pdf" : Platform.OS !== "web")) {
        return setPreview({ file, status: "pdfUnsupported" });
      }
      if (file.size > limit) return setPreview({ file, status: "pdfLarge" });
      setPreview({ file, status: "loadingPreview" });
      try {
        let url: string;
        if (inFileTab) {
          url = await file.url();
        } else {
          // A signature-only PDF has no .pdf file panel. Browsers can create
          // the local URL themselves, using the same versioned binary reads.
          const chunks: Uint8Array[] = [];
          await downloadLocalFileProgressively({
            path: file.path, info: async () => file, readChunk, cancelled: () => current !== generation,
            chunkBytes: compact ? COMPACT_FILE_TRANSFER_CHUNK_BYTES : undefined,
            openDestination: async () => ({
              maxBytes: limit, async write(bytes) { chunks.push(bytes); },
              async close() {}, async abort() { chunks.length = 0; },
            }),
          });
          if (current !== generation) return;
          ownedUrl = browserBlobUrl(chunks, "application/pdf");
          url = ownedUrl;
        }
        if (generation !== current) return;
        setPreview(url.startsWith(Platform.OS === "web" ? "blob:" : "file:")
          ? { file, status: "ready", url } : { file, status: "pdfUnsupported" });
      } catch {
        if (generation === current) setPreview({ file, status: "pdfError" });
      }
    }
    void load();
    const unwatch = inFileTab && file.watch(event => {
      if (event.type === "changed") void load();
      else {
        generation++;
        setPreview({ file, status: "fileMissing" });
      }
    });
    return () => {
      generation++;
      if (unwatch) unwatch();
      if (ownedUrl) URL.revokeObjectURL(ownedUrl);
    };
  }, [file, inFileTab, limit, compact, attempt, readChunk]);

  const current: Preview = preview?.file === file ? preview : { file, status: "loadingPreview" };
  const { status } = current;
  return (
    <View style={{ flex: 1, minHeight: 0, padding: compact ? 8 : 16, gap: 8, backgroundColor: colors.surface0 }}>
      <FileToolbar {...{ theme, layout, workspaceId }} path={file.path} type="application/pdf" size={file.size}
        fileTab={inFileTab ? (sheet ? "sheet" : "tab") : undefined}
        documentUrl={status === "ready" ? current.url : undefined} unavailable={status === "fileMissing"} />
      {status === "ready" ? <DocumentFrame key={current.url} url={current.url} testID="inline-review-pdf" /> :
        <View style={{ paddingVertical: 24, gap: 8, alignItems: "center" }}>
          <Text accessibilityLiveRegion="polite" style={{ color: readableInk(colors.foregroundMuted, colors.surface0),
            fontSize: fontSize?.base ?? 14, textAlign: "center" }}>{t(status)}</Text>
          {(status === "pdfError" || status === "fileMissing") &&
            <Pressable accessibilityRole="button" onPress={retry ?? (() => setAttempt(n => n + 1))}
              style={{ minHeight: 44, justifyContent: "center" }}>
              <Text style={{ color: readableInk(colors.accent, colors.surface0) }}>{t("retry")}</Text>
            </Pressable>}
        </View>}
    </View>
  );
}

import type { PluginHostProps } from "@getpaseo/plugin/client";
import { useRpc, useWorkspaceLayout } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import { openLocalFileRpc } from "../shared/review";
import { readableInk } from "./colors";
import type { OpenText } from "./bytes";
import { formatFileSize } from "./file-download";
import { fileLabel } from "./file-ui";
import { useReviewTranslation } from "./translations";
import { useCopy } from "./use-copy";
import { useDownload } from "./use-download";
import { hasTouchInput } from "./web";

type Props = Pick<PluginHostProps, "theme" | "layout"> & {
  path: string;
  workspaceId: string;
  unavailable: boolean;
  fileTab?: "sheet" | "tab";
  documentUrl?: string;
  text?: OpenText;
  type?: string;
  size?: number;
  truncated?: boolean;
  toggle?: { label: string; preview: boolean; press(): void };
};

function fileType(name: string, type?: string) {
  if (type === "audio/mp4") return "M4A";
  const ext = name.match(/\.([a-z0-9]{1,9})$/i)?.[1];
  return (type?.split("/")[1]?.replace("quicktime", "mov").replace("mpeg", "mp3") ?? ext)?.toUpperCase();
}

function downloadHint(layout: Props["layout"], fileTab: Props["fileTab"], touch: boolean) {
  if (layout.compact) return fileTab === "tab" ? "paseoTabListHint" : "paseoDownloadHint";
  if (layout.platform !== "web") return "paseoTabletDownloadHint";
  return touch ? "paseoTouchWebDownloadHint" : "paseoDesktopDownloadHint";
}

// Paseo owns large native transfers. The public plugin API can open the
// file tab but cannot start its Download action on the user's behalf.
function PaseoDownload({ path, workspaceId, theme, touch, showLabel, hint, disclosure }: Pick<Props, "path" | "workspaceId" | "theme"> & {
  touch: boolean; showLabel: boolean; hint: string; disclosure?: { expanded: boolean; toggle(): void };
}) {
  const tabs = useWorkspaceLayout(workspaceId);
  const t = useReviewTranslation();
  const toast = useToast();
  const ink = readableInk(theme.colors.accentForeground, theme.colors.accent);
  return <Pressable accessibilityRole="button" accessibilityLabel={t("paseoDownload")}
    accessibilityHint={hint} aria-expanded={disclosure?.expanded}
    onPress={() => {
      if (disclosure) return disclosure.toggle();
      try {
        tabs.open({ panelId: "paseo/file", params: { path } }, { placement: { type: "beside" } });
        toast.show(hint);
      } catch { toast.error(t("downloadError")); }
    }}
    style={{ flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6, borderRadius: 9,
      backgroundColor: theme.colors.accent, minHeight: touch ? 44 : 36, minWidth: touch ? 44 : 36, paddingHorizontal: 11 }}>
    <Icon name="Download" size={17} color={ink} />
    {showLabel && <Text style={{ color: ink, fontWeight: "600", fontSize: theme.fontSize?.sm ?? 13 }}>{t("download")}</Text>}
  </Pressable>;
}

/** Keep all actions in the same order when the pane gets narrower. The full
 * daemon path and host-side open only appear on explicit disclosure. */
export function FileToolbar({ path, type, size, truncated, toggle, theme, layout, workspaceId, unavailable,
  documentUrl, fileTab, text }: Props) {
  const t = useReviewTranslation();
  const toast = useToast();
  const { colors, fontSize } = theme;
  const open = useRpc(openLocalFileRpc);
  const { progress, download, supported: canDownload, limit } = useDownload(layout.compact, text);
  const { copied, copy } = useCopy(path);
  const [section, setSection] = useState<"actions" | "download" | null>(null);
  const expanded = section === "actions";
  const [width, setWidth] = useState(layout.compact ? 360 : 560);
  const name = path.split(/[\\/]/).pop() || path;
  const details = [fileType(name, type), size === undefined ? "" : formatFileSize(size), truncated && t("truncated")]
    .filter(Boolean).join(" · ");
  const touch = layout.compact || hasTouchInput(layout);
  const hint = t(downloadHint(layout, fileTab, touch));
  const height = touch ? 44 : 36;
  const showLabel = width >= (toggle ? 338 : 270) + (name.length > 18 ? 56 : 0);
  const viaPaseo = workspaceId && (!canDownload || (size !== undefined && size > limit)) &&
    /^(?:\/|[A-Za-z]:[\\/])/.test(path) && path === path.trim();
  const namedByHost = fileTab === "sheet";
  const ink = readableInk(colors.foregroundMuted, colors.surface0);
  const onAccent = readableInk(colors.accentForeground, colors.accent);
  const button = {
    flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6,
    minWidth: height, minHeight: height, borderRadius: 9, paddingHorizontal: 8,
  } as const;
  const label = { color: colors.foreground, fontSize: fontSize?.sm ?? 13, fontWeight: "500" } as const;

  async function openOnHost() {
    setSection(null);
    try {
      const result = await open({ path, mode: "open" });
      if (!result.ok) toast.error(result.error ?? t("openError"));
    } catch { toast.error(t("openError")); }
  }

  return <>
    <View onLayout={event => setWidth(event.nativeEvent.layout.width)}
      style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
      <View style={{ flex: 1, minWidth: 0, gap: 2, paddingRight: 2 }}>
        {!namedByHost && <View style={{ flexDirection: "row", minWidth: 0 }}>
          {fileLabel(name, { color: colors.foreground, fontSize: fontSize?.base ?? 14, fontWeight: "600" })}
        </View>}
        {!!details && <Text numberOfLines={1}
          style={namedByHost ? label : { color: ink, fontSize: fontSize?.sm ?? 12 }}>{details}</Text>}
      </View>
      {toggle && <Pressable accessibilityRole="button" accessibilityLabel={toggle.label} onPress={toggle.press}
        style={{ ...button, backgroundColor: colors.surface1 }}>
        <Icon name={toggle.preview ? "Code" : "Eye"} size={17} color={colors.foreground} />
        {width >= 460 && <Text style={label}>{t(toggle.preview ? "source" : "rendered")}</Text>}
      </Pressable>}
      {!unavailable && (viaPaseo ? <PaseoDownload {...{ path, workspaceId, theme, touch, showLabel, hint }}
        disclosure={fileTab ? {
          expanded: section === "download",
          toggle: () => setSection(value => value === "download" ? null : "download"),
        } : undefined} /> :
      canDownload && <Pressable accessibilityRole="button"
        accessibilityLabel={progress === null ? t("downloadFile") : t("downloading")}
        accessibilityHint={Platform.OS === "ios" ? t("saveToFiles") : undefined}
        aria-busy={progress !== null}
        disabled={progress !== null} onPress={event => download(path, undefined, type, event?.nativeEvent?.target, documentUrl)}
        style={{ ...button, backgroundColor: colors.accent, paddingHorizontal: 11 }}>
        {progress !== null ? (
          <Text accessibilityLiveRegion="polite" style={{ ...label, color: onAccent }}>{Math.round(progress * 100)}%</Text>
        ) : <>
          <Icon name="Download" size={17} color={onAccent} />
          {showLabel &&
            <Text style={{ ...label, fontWeight: "600", color: onAccent }}>{t("download")}</Text>}
        </>}
      </Pressable>)}
      <Pressable accessibilityRole="button" accessibilityLabel={t("fileActions")}
        aria-expanded={expanded} onPress={() => setSection(value => value === "actions" ? null : "actions")}
        style={{ ...button, backgroundColor: expanded ? colors.surface2 : colors.surface1 }}>
        <Icon name={expanded ? "ChevronUp" : "Ellipsis"} size={19} color={colors.foreground} />
      </Pressable>
    </View>
    {/* Keep the file tab and its menu clear of transient messages. */}
    {section === "download" && !!viaPaseo && fileTab && !unavailable &&
      <Text accessibilityLiveRegion="polite" style={{ ...label, padding: 10, backgroundColor: colors.surface1, borderRadius: 10 }}>
        {hint}
      </Text>}
    {expanded && <View style={{ gap: 2, padding: 8, backgroundColor: colors.surface1, borderRadius: 10 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text selectable numberOfLines={4}
            style={{ color: readableInk(colors.foregroundMuted, colors.surface1), fontSize: fontSize?.sm ?? 12 }}>{path}</Text>
        </View>
        <Pressable accessibilityRole="button" accessibilityLabel={t("copyPath")} onPress={copy} style={button}>
          <Icon name={copied ? "Check" : "Copy"} size={16} color={colors.foreground} />
        </Pressable>
      </View>
      <Pressable accessibilityRole="button" accessibilityLabel={t("openFile")} onPress={openOnHost}
        style={{ ...button, justifyContent: "flex-start", paddingHorizontal: 0 }}>
        <Icon name="ExternalLink" size={16} color={colors.foreground} />
        <Text style={{ ...label, flexShrink: 1 }}>{t("openOnHost")}</Text>
      </Pressable>
    </View>}
  </>;
}

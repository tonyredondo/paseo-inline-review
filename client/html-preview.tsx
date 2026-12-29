import type { PluginTheme } from "@getpaseo/plugin";
import { openExternalUrl } from "@getpaseo/plugin/client";
import { HtmlFrame, Icon, Modal } from "@getpaseo/plugin/client/ui";
import { useMemo, useRef, useState } from "react";
import { Platform, Pressable, ScrollView, Text, View } from "react-native";
import type { LocalFileResolver, LocalFileTarget } from "../shared/markdown-parse";
import { readableInk } from "./colors";
import { linkTarget } from "./link-targets";
import { useReviewTranslation } from "./translations";

type Props = {
  html: string;
  theme: PluginTheme;
  localFileResolver?: LocalFileResolver;
  onLocalFilePress?: (file: LocalFileTarget) => void;
};

export function isHtmlDocument(source: string) {
  if (!/^\s*</.test(source)) return false;
  // Exporters often add comments before and after the document. Inspect only
  // its boundaries, leaving comments in scripts and the preview source intact.
  let html = source.trim();
  let doctype = false;
  while (html.startsWith("<!--") || !doctype && /^<!doctype\s+html\s*>/i.test(html)) {
    if (html.startsWith("<!--")) {
      const end = html.indexOf("-->", 4);
      if (end < 0) return false;
      html = html.slice(end + 3).trimStart();
    } else {
      doctype = true;
      html = html.slice(html.indexOf(">") + 1).trimStart();
    }
  }
  if (!/^<html(?:\s[^>]*)?>/i.test(html)) return false;
  while (html.endsWith("-->")) {
    const start = html.lastIndexOf("<!--");
    if (start < 0 || html.indexOf("-->", start + 4) !== html.length - 3) return false;
    html = html.slice(0, start).trimEnd();
  }
  return /<\/html\s*>$/i.test(html);
}

// Read the original attribute. An iframe's resolved href can point at the
// Paseo web client instead of the directory containing the document. Paseo
// already prevents navigation before this listener runs. Keep it cancelled.
const captureLinks = `<script>
document.addEventListener("click", event => {
  if (!event.isTrusted || event.button !== 0) return;
  const anchor = event.target.closest?.("a,area");
  const href = (anchor?.getAttribute("href") || anchor?.getAttribute("xlink:href"))?.trim();
  if (!href) return;
  event.preventDefault();
  if (href.startsWith("#")) {
    // Paseo already scrolls to named anchors, but ignores the top fallback.
    const id = href.slice(1);
    if (!id || (id.toLowerCase() === "top" && !document.getElementById(id) && !document.getElementsByName(id).length)) {
      window.scrollTo(0, 0);
    }
    return;
  }
  window.parent.postMessage({type:"inline-review-link", href}, "*");
}, true);
</script>`;

const unsafeDisplay = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/;

function previewDestination(href: string, resolveFile?: LocalFileResolver) {
  if (unsafeDisplay.test(href)) return null;
  const target = linkTarget(href, resolveFile);
  if (!target) return null;
  if (typeof target !== "string") {
    if (unsafeDisplay.test(target.path)) return null;
    const lines = target.lineStart ? `#L${target.lineStart}` + (target.lineEnd ? `-L${target.lineEnd}` : "") : "";
    return { target, label: target.path + lines };
  }
  // Never hand custom protocols, credentials or opaque URLs to the OS.
  if (!/^https?:\/\//i.test(target)) return null;
  const url = new URL(target);
  return url.username || url.password ? null : { target: url.href, label: url.href };
}

/** Untrusted HTML can propose a destination, never open it or receive a result. */
export function HtmlPreview({ html, theme, localFileResolver, onLocalFilePress }: Props) {
  const t = useReviewTranslation();
  const { colors } = theme;
  const [error, setError] = useState<"htmlError" | "htmlLinkError" | null>(null);
  const document = useMemo(() => /<(?:a|area)\s/i.test(html) ? captureLinks + html : html, [html]);
  type Proposal = { destination: ReturnType<typeof previewDestination> };
  const [pending, setPending] = useState<Proposal | null>(null);
  const active = useRef<Proposal | null>(null);

  function receive(message: unknown) {
    if (active.current || !message || typeof message !== "object" || !("type" in message) ||
      message.type !== "inline-review-link" || !("href" in message) || typeof message.href !== "string") return;
    const href = message.href.trim();
    if (!href || href.length > 8192 || href.startsWith("#")) return;
    // Pin the first proposal until the host dismisses it. A page must not
    // replace the target under a pending tap, even between React renders.
    active.current = { destination: previewDestination(href, onLocalFilePress && localFileResolver) };
    setPending(active.current);
  }
  async function finish(open: boolean) {
    if (!pending || active.current !== pending) return;
    active.current = null;
    setPending(null);
    if (!open || !pending.destination) return;
    const { target } = pending.destination;
    if (typeof target === "string") {
      try { await openExternalUrl(target); } catch { setError("htmlLinkError"); }
    } else onLocalFilePress?.(target);
  }
  const destination = pending?.destination;
  const primary = readableInk(colors.accentForeground, colors.accent);
  return (
    <View style={{ flex: 1, minHeight: 0 }}>
      {error && <Text accessibilityRole="alert" style={{ color: colors.statusDanger, padding: 10 }}>
        {t(error)}
      </Text>}
      {/* An unpainted document expects the browser's white canvas. Keep it
          behind the frame so author styles and the source stay intact. */}
      <View style={{ flex: 1, minHeight: 0, backgroundColor: "#ffffff" }}>
        <HtmlFrame html={document} fill onError={() => setError("htmlError")}
          onMessage={document === html ? undefined : receive} />
      </View>
      {pending && <View style={{ gap: 8, padding: 12, borderTopWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 }}>
        <Text accessibilityLiveRegion="polite" style={{ color: colors.foreground, fontWeight: "600", fontSize: theme.fontSize?.base ?? 14 }}>
          {t(!destination ? "htmlLinkBlocked" : typeof destination.target === "string" ? "htmlWebLink" : "htmlFileLink")}
        </Text>
        {destination && <ScrollView style={{ maxHeight: 88, flexGrow: 0 }}>
          <Text selectable style={{ color: colors.foreground, fontSize: theme.fontSize?.base ?? 14,
            ...(Platform.OS === "web" && { overflowWrap: "anywhere" }) }}>
            {destination.label}
          </Text>
        </ScrollView>}
        <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: 8 }}>
          <Pressable accessibilityRole="button" accessibilityLabel={t("cancel")} onPress={() => finish(false)}
            style={{ minHeight: 44, maxWidth: "100%", paddingHorizontal: 12, justifyContent: "center" }}>
            <Text style={{ color: colors.foreground }}>{t("cancel")}</Text>
          </Pressable>
          {destination && <Pressable accessibilityRole="button" accessibilityLabel={t("openLink")} onPress={() => finish(true)}
            style={{ flexDirection: "row", gap: 6, alignItems: "center", minHeight: 44, maxWidth: "100%",
              paddingHorizontal: 14, borderRadius: 9, backgroundColor: colors.accent }}>
            <Icon name={typeof destination.target === "string" ? "ExternalLink" : "FileText"} size={16} color={primary} />
            <Text style={{ color: primary, fontWeight: "600", flexShrink: 1 }}>{t("openLink")}</Text>
          </Pressable>}
        </View>
      </View>}
    </View>
  );
}

export function HtmlPreviewButton({ html, theme, compact, code, localFileResolver, onLocalFilePress }: Props & { compact: boolean; code?: boolean }) {
  const t = useReviewTranslation();
  const trigger = useRef<View>(null);
  const [source, setSource] = useState<string | null>(null);
  const color = code ? "#79b8ff" : readableInk(theme.colors.accent, theme.colors.surface1);
  return <>
    <Pressable ref={trigger} accessibilityRole="button" accessibilityLabel={t("viewHtml")}
      onPress={() => setSource(html)}
      style={{ minHeight: compact ? 40 : 32, flexDirection: "row", alignItems: "center", gap: 5, alignSelf: "flex-start" }}>
      <Icon name="Eye" size={15} color={color} />
      <Text style={{ color, fontSize: theme.fontSize?.sm ?? 12, fontWeight: "600" }}>{t("viewHtml")}</Text>
    </Pressable>
    {source !== null && <Modal title={t("htmlTitle")} open onOpenChange={open => {
      if (open) return;
      setSource(null);
      if (Platform.OS === "web") trigger.current?.focus();
    }}>
      <Modal.Content scrollable={false} contentContainerStyle={{ flex: 1, padding: 0 }}>
        <HtmlPreview html={source} theme={theme} localFileResolver={localFileResolver}
          onLocalFilePress={onLocalFilePress && (file => { setSource(null); onLocalFilePress(file); })} />
      </Modal.Content>
    </Modal>}
  </>;
}

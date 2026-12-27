import type { PluginTheme } from "@getpaseo/plugin";
import { HtmlFrame, Icon, Modal } from "@getpaseo/plugin/client/ui";
import { useRef, useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import { readableInk } from "./colors";
import { useReviewTranslation } from "./translations";

type Props = { html: string; theme: PluginTheme };

export function isHtmlDocument(source: string) {
  return /^\s*(?:<!doctype\s+html\s*>\s*)?<html(?:\s[^>]*)?>/i.test(source) && /<\/html>\s*$/i.test(source);
}

/** Mount only after a deliberate preview action. No network allowlist or message bridge. */
export function HtmlPreview({ html, theme }: Props) {
  const t = useReviewTranslation();
  const [failed, setFailed] = useState(false);
  return (
    <View style={{ flex: 1 }}>
      {failed && <Text accessibilityRole="alert" style={{ color: theme.colors.statusDanger, padding: 10 }}>
        {t("htmlError")}
      </Text>}
      <HtmlFrame html={html} fill onError={() => setFailed(true)} />
    </View>
  );
}

export function HtmlPreviewButton({ html, theme, compact, code }: Props & { compact: boolean; code?: boolean }) {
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
        <HtmlPreview html={source} theme={theme} />
      </Modal.Content>
    </Modal>}
  </>;
}

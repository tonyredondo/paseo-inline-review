import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useLayoutEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { readableInk } from "./colors";
import { bindNativeToolRows } from "./native-gallery-tools";
import type { PeerActivity } from "./peer-groups";
import type { GalleryTools } from "./timeline-gallery";
import { useReviewTranslation } from "./translations";
import { bindToolRows, useDisclosureHeader } from "./web";

export function ToolSummary({ tools, theme, compact, nativeScope }: {
  tools: GalleryTools | PeerActivity; theme: PluginTheme; compact: boolean; nativeScope?: string;
}) {
  const t = useReviewTranslation();
  const [visible, setVisible] = useState(false);
  const [open, setOpen] = useState<boolean>();
  const [hovered, setHovered] = useState(false);
  const { header, toggle } = useDisclosureHeader(!!open, setOpen);
  useLayoutEffect(() => {
    if (nativeScope && !("finished" in tools)) {
      return bindNativeToolRows(header.current, nativeScope, tools, !!open, setVisible);
    }
    return bindToolRows(header.current, tools, open, (show, preserve) => {
      if (preserve) setOpen(true);
      setVisible(show);
    });
  }, [header, tools, open, nativeScope]);
  const peer = "finished" in tools;
  const failures = peer ? 0 : tools.failed;
  const counts = [
    peer && t("peerNotices", { count: tools.finished }),
    tools.commands && t("galleryCommands", { count: tools.commands }),
    tools.others && t("galleryTools", { count: tools.others }),
  ].filter(Boolean).join(" · ");
  const alert = failures ? t("galleryFailures", { count: failures }) : "";
  const label = alert ? counts + " · " + alert : counts;
  const { colors } = theme;
  const ink = readableInk(colors.foregroundMuted, colors.surface2);
  const danger = readableInk(colors.statusDanger, colors.surface2);
  const fontSize = theme.fontSize?.sm ?? 12;
  return (
    <Pressable ref={header} testID={peer ? "inline-review-peer-activity" : "inline-review-gallery-tools"} accessibilityRole="button"
      accessibilityLabel={label} aria-expanded={!!open} onPress={toggle}
      onHoverIn={() => setHovered(true)} onHoverOut={() => setHovered(false)}
      style={({ pressed }) => ({
        display: visible ? "flex" : "none", flexDirection: "row", alignItems: "center",
        alignSelf: "flex-start", maxWidth: "100%", gap: compact ? 5 : 8, minHeight: 44,
        // On iOS keep all 44 points inside the card's touchable bounds.
        ...(peer ? { marginTop: 8 } : { marginBottom: nativeScope ? -10 : -16 }),
        borderRadius: 10, paddingHorizontal: compact ? 5 : 10, paddingVertical: 6,
        backgroundColor: pressed || hovered ? colors.surface2 : colors.surface1,
      })}>
      <Icon name="Wrench" size={15} color={ink} />
      <Text style={{ color: ink, fontSize, flexShrink: 1 }}>
        {alert ? counts.replace(/(\d) /g, "$1\u00a0") : counts}
      </Text>
      {!!alert && <View style={{ flexDirection: "row", alignItems: "center", gap: 4, maxWidth: "44%" }}>
        <Icon name="TriangleAlert" size={14} color={danger} />
        <Text style={{ color: danger, fontSize, fontWeight: "600", flexShrink: 1 }}>{alert}</Text>
      </View>}
      <Icon name={open ? "ChevronUp" : "ChevronDown"} size={16} color={ink} />
    </Pressable>
  );
}

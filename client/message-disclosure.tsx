import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useMemo, useState, type ReactNode, type RefObject } from "react";
import { Pressable, Text, View } from "react-native";
import { readerRowMargins, useActivityMargins } from "./card-spacing";
import { messageColors, readableInk, withAlpha } from "./colors";
import { turnFinalScopeKey } from "./turn-final-store";
import { useReviewTranslation } from "./translations";
import { messageCardSpacing, useDisclosureHeader } from "./web";

export type MessageCardProps<Data = unknown> = PluginTimelineItemProps<Data> & {
  inReader?: boolean;
  rowRef?: RefObject<View | null>;
};

export function timestampLabel(timestamp: Date): string {
  return timestamp.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

// Callers own expansion so a change in sender lookup cannot close the message.
export function useMessageDisclosure(
  kind: "peer" | "review",
  { theme, layout, timestamp, host, agentId, inReader, rowRef }: MessageCardProps,
  id: string | null,
  open: boolean,
  setOpen: (open: boolean) => void,
) {
  const { header, toggle } = useDisclosureHeader(open, setOpen);
  const activity = useActivityMargins(
    layout, turnFinalScopeKey(host.id, agentId), kind === "peer" ? "peer" : "user", id, inReader ? null : timestamp,
  );
  const margins = inReader ? readerRowMargins : { marginHorizontal: messageCardSpacing(layout).margin, ...activity };
  const { surface0, foregroundMuted } = theme.colors;
  const palette = useMemo(() => {
    const colors = messageColors(kind, surface0);
    return { ...colors, muted: readableInk(foregroundMuted, colors.badge) };
  }, [kind, surface0, foregroundMuted]);
  return { kind, theme, layout, timestamp, margins, open, header, toggle, rowRef: inReader ? undefined : rowRef, ...palette };
}

export function MessageDisclosure({ row, title, children, peers, grouped }: {
  row: ReturnType<typeof useMessageDisclosure>;
  title: string;
  children: ReactNode;
  peers?: string;
  grouped?: boolean;
}) {
  const t = useReviewTranslation();
  const [focused, setFocused] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [width, setWidth] = useState(Infinity);
  const { theme, layout, timestamp, open, header, toggle, background, badge, border, ink, muted } = row;
  const review = row.kind === "review";
  const { colors, fontSize } = theme;
  const small = fontSize?.sm ?? 12;
  const padding = grouped ? 6 : layout.compact ? 10 : 14;
  const gap = layout.compact ? 7 : 10;
  const time = useMemo(() => timestampLabel(timestamp), [timestamp]);
  // Keep the count and clock together even in a split pane. The two icons
  // and the badge's padding and gap use 52 px in addition to the row spacing.
  const textWidth = width - 2 * padding - 3 * gap - 52;
  const showLabel = !(review || peers) || textWidth >= 16 * small;
  const label = review ? t(textWidth < 20 * small ? "review" : "sentCard") : t(peers ? "peerGroup" : "peerAgent");
  return (
    <View ref={row.rowRef} testID={review ? "inline-review-sent" : "inline-review-agent-message"} style={grouped ? { minWidth: 0 } : {
      alignSelf: "stretch", ...row.margins,
      minWidth: 0, borderRadius: 10, backgroundColor: background,
      borderWidth: 1, borderColor: focused ? ink : border,
    }}>
      <Pressable
        ref={header}
        onLayout={review || peers ? event => setWidth(event.nativeEvent.layout.width) : undefined}
        accessibilityRole="button"
        accessibilityLabel={peers ? `${label} · ${title} · ${peers} · ${time}` :
          review ? t("sentMessage", { comments: title, time }) : t("peerMessage", { sender: title, time })}
        aria-expanded={open}
        onPress={toggle}
        onHoverIn={() => setHovered(true)}
        onHoverOut={() => setHovered(false)}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        style={({ pressed }) => ({
          flexDirection: "row", alignItems: "center", gap,
          minHeight: 46, paddingHorizontal: padding, paddingVertical: 9, borderRadius: 9,
          backgroundColor: pressed || hovered || (grouped && focused) ? withAlpha(ink, pressed || focused ? 0.12 : 0.06) : "transparent",
        })}
      >
        {!grouped && <View style={{
          flexDirection: "row", alignItems: "center", gap: 5, backgroundColor: badge,
          borderRadius: 6, paddingVertical: 4, paddingHorizontal: 7,
        }}>
          <Icon name={review ? "MessageSquareQuote" : "Bot"} size={16} color={ink} />
          {showLabel && <Text style={{ color: ink, fontWeight: "600", fontSize: small }}>{label}</Text>}
        </View>}
        {peers ? <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <Text style={{ color: colors.foreground, fontWeight: "600", fontSize: fontSize?.base ?? 14 }}>{title}</Text>
          <Text numberOfLines={1} style={{ color: muted, fontSize: small }}>{peers}</Text>
        </View> : <Text numberOfLines={open || (review && width !== Infinity) ? undefined : grouped ? 2 : 1} style={{
          flex: 1, minWidth: 0, textAlign: "left", color: colors.foreground, fontWeight: "600", fontSize: fontSize?.base ?? 14,
        }}>{title}</Text>}
        <Text style={{ color: muted, fontSize: small }}>{time}</Text>
        <Icon name={open ? "ChevronUp" : "ChevronDown"} size={17} color={ink} />
      </Pressable>
      {children && (
        <View style={{ marginHorizontal: padding, borderTopWidth: grouped ? 0 : 1, borderTopColor: withAlpha(ink, 0.22) }}>
          {children}
        </View>
      )}
    </View>
  );
}

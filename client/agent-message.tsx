import { useAgent, useAgents, useHosts, type AgentRef, type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { z } from "zod";
import { messageColors, readableInk, withAlpha } from "./colors";
import { useReviewTranslation } from "./translations";
import { useCopy } from "./use-copy";
import { revealExpandedHeader } from "./web";

export const agentMessageSchema = z.object({
  callId: z.string(),
  sender: z.object({ id: z.string(), serverId: z.string().optional(), title: z.string().optional() }),
  text: z.string(),
});

type Props = PluginTimelineItemProps<z.output<typeof agentMessageSchema>>;
type RowProps = Props & { open: boolean; setOpen(open: boolean): void };

export function AgentMessageCard(props: Props) {
  // A sender may go offline while the recipient is reading the message.
  // Keep the disclosure independent of the current name lookup.
  const [open, setOpen] = useState(false);
  const { sender } = props.item.data;
  const row = { ...props, open, setOpen };
  if (sender.serverId && sender.serverId !== props.host.id) {
    return <RemoteMessage {...row} serverId={sender.serverId} />;
  }
  return sender.title?.trim()
    ? <Message {...row} name={sender.title.trim()} />
    : <NamedMessage {...row} source={sender.id} />;
}

// Remote deliveries can omit the title. Never look up a bare agent ID on
// the receiving host, where it could belong to a different conversation.
function RemoteMessage(props: RowProps & { serverId: string }) {
  const { serverId, item: { data: { sender } } } = props;
  const host = useHosts().find(h => h.serverId === serverId);
  const from = host?.label?.trim() || serverId;
  if (sender.title?.trim() || !host) return <Message {...props} name={sender.title?.trim() || sender.id} from={from} />;
  return <RemoteSender {...props} from={from} />;
}

function RemoteSender(props: RowProps & { serverId: string; from: string }) {
  const { id } = props.item.data.sender;
  const [ref] = useAgents({ hosts: [props.serverId], where: agent => agent.id === id });
  return ref ? <NamedMessage {...props} source={ref} /> : <Message {...props} name={id} />;
}

function NamedMessage(props: RowProps & { source: string | AgentRef; from?: string }) {
  const name = useAgent(props.source, agent => agent.title);
  return <Message {...props} name={name?.trim() || props.item.data.sender.id} />;
}

function Message({ name, from, open, setOpen, item, timestamp, theme, layout }: RowProps & { name: string; from?: string }) {
  const t = useReviewTranslation();
  const header = useRef<View>(null);
  const openedHere = useRef(false);
  useLayoutEffect(() => {
    if (open && openedHere.current) return revealExpandedHeader(header.current);
  }, [open]);
  const [focused, setFocused] = useState(false);
  const [hovered, setHovered] = useState(false);
  const { copied, copy } = useCopy(item.data.text);
  const { colors, fontSize } = theme;
  const { background, ink, badge, border } = useMemo(() => messageColors("peer", colors.surface0), [colors.surface0]);
  const muted = readableInk(colors.foregroundMuted, badge);
  const small = fontSize?.sm ?? 12;
  const content = fontSize?.content ?? 15;
  const padding = layout.compact ? 10 : 14;
  const time = timestamp.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const sender = from ? `${from} · ${name}` : name;
  const action = { flexDirection: "row", alignItems: "center", gap: 5, minHeight: layout.compact ? 44 : 36 } as const;
  return (
    <View testID="inline-review-agent-message" style={{
      alignSelf: "stretch", minWidth: 0, borderRadius: 10, backgroundColor: background,
      borderWidth: 1, borderColor: focused ? ink : border,
    }}>
      <Pressable
        ref={header}
        accessibilityRole="button"
        accessibilityLabel={t("peerMessage", { sender, time })}
        aria-expanded={open}
        onPress={() => {
          openedHere.current = !open;
          setOpen(!open);
        }}
        onHoverIn={() => setHovered(true)}
        onHoverOut={() => setHovered(false)}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        style={({ pressed }) => ({
          flexDirection: "row", alignItems: "center", gap: layout.compact ? 7 : 10,
          minHeight: 46, paddingHorizontal: padding, paddingVertical: 9, borderRadius: 9,
          backgroundColor: pressed || hovered ? withAlpha(ink, pressed ? 0.12 : 0.06) : "transparent",
        })}
      >
        <View style={{
          flexDirection: "row", alignItems: "center", gap: 5, backgroundColor: badge,
          borderRadius: 6, paddingVertical: 4, paddingHorizontal: 7,
        }}>
          <Icon name="Bot" size={16} color={ink} />
          <Text style={{ color: ink, fontWeight: "600", fontSize: small }}>{t("peerAgent")}</Text>
        </View>
        <Text numberOfLines={open ? undefined : 1} style={{
          flex: 1, minWidth: 0, textAlign: "left", color: colors.foreground, fontWeight: "600", fontSize: fontSize?.base ?? 14,
        }}>{sender}</Text>
        <Text style={{ color: muted, fontSize: small }}>{time}</Text>
        <Icon name={open ? "ChevronUp" : "ChevronDown"} size={17} color={ink} />
      </Pressable>
      {open && (
        <View style={{ marginHorizontal: padding, borderTopWidth: 1, borderTopColor: withAlpha(ink, 0.22) }}>
          <Text selectable style={{
            color: colors.foreground, fontSize: content, lineHeight: Math.round(content * 1.5), paddingVertical: 12,
          }}>{item.data.text}</Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", columnGap: 12 }}>
            <Pressable accessibilityRole="button" onPress={() => void copy()} style={action} accessibilityLiveRegion="polite">
              <Icon name={copied ? "Check" : "Copy"} size={14} color={ink} />
              <Text style={{ color: ink, fontSize: small }}>{t(copied ? "copied" : "copyPeer")}</Text>
            </Pressable>
            <Pressable accessibilityRole="button" onPress={() => {
              header.current?.focus();
              setOpen(false);
            }} style={action}>
              <Icon name="ChevronUp" size={14} color={muted} />
              <Text style={{ color: muted, fontSize: small }}>{t("collapsePeer")}</Text>
            </Pressable>
          </View>
        </View>
      )}
    </View>
  );
}

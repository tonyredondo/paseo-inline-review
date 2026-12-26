import { useAgent, useAgents, useHosts, type AgentRef, type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { z } from "zod";
import { MessageDisclosure, useMessageDisclosure } from "./message-disclosure";
import { useReviewTranslation } from "./translations";
import { useCopy } from "./use-copy";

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

function Message(props: RowProps & { name: string; from?: string }) {
  const { name, from, open, setOpen, item, theme, layout } = props;
  const t = useReviewTranslation();
  const row = useMessageDisclosure("peer", props, item.data.callId, open, setOpen);
  const { header, ink, muted } = row;
  const { copied, copy } = useCopy(item.data.text);
  const { colors, fontSize } = theme;
  const small = fontSize?.sm ?? 12;
  const content = fontSize?.content ?? 15;
  const sender = from ? `${from} · ${name}` : name;
  const action = { flexDirection: "row", alignItems: "center", gap: 5, minHeight: layout.compact ? 44 : 36 } as const;
  return (
    <MessageDisclosure row={row} title={sender}>
      {open && (
        <>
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
        </>
      )}
    </MessageDisclosure>
  );
}

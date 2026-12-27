import { useAgent, useAgents, useHosts, type AgentRef, type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View, type StyleProp, type TextStyle } from "react-native";
import { z } from "zod";
import { classifyLocalFileLink, type LocalFileTarget } from "../shared/markdown-parse";
import { InlineReport } from "./markdown";
import { MessageDisclosure, useMessageDisclosure } from "./message-disclosure";
import { FileRequest } from "./panel";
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

type BodyProps = Pick<Props, "theme" | "layout" | "agentId"> & {
  children: string;
  senderId?: string;
  selectable: boolean;
  style?: StyleProp<TextStyle>;
};

export function LocalReport(props: BodyProps) {
  // Resolve on the sender but open in the tab group the user is looking at.
  // Two agents can have different workspaces even for the same directory.
  const cwd = useAgent(props.senderId ?? props.agentId, agent => agent.cwd);
  const workspaceId = useAgent(props.agentId, agent => agent.workspaceId);
  const [file, setFile] = useState<LocalFileTarget | null>(null);
  return <>
    <Body {...props} cwd={cwd} open={setFile} />
    {file && <FileRequest target={file} workspaceId={workspaceId ?? null} agentId={props.agentId}
      theme={props.theme} layout={props.layout} close={() => setFile(null)} />}
  </>;
}

function Body({ children, selectable, style, theme, layout, cwd, open }: BodyProps & {
  cwd?: string | null;
  open?: (target: LocalFileTarget) => void;
}) {
  const size = theme.fontSize?.content ?? 15;
  return <Text selectable={selectable} style={style ?? {
    color: theme.colors.foreground, fontSize: size, lineHeight: Math.round(size * 1.5), paddingVertical: 12,
  }}>
    <InlineReport theme={theme} compact={layout.compact} onLocalFilePress={open}
      localFileResolver={open && (href => classifyLocalFileLink(href, { workspaceRoot: cwd }))}>{children}</InlineReport>
  </Text>;
}

function Message(props: RowProps & { name: string; from?: string }) {
  const { name, from, open, setOpen, item, theme, layout } = props;
  const t = useReviewTranslation();
  const row = useMessageDisclosure("peer", props, item.data.callId, open, setOpen);
  const { header, ink, muted } = row;
  const { copied, copy } = useCopy(item.data.text);
  const small = theme.fontSize?.sm ?? 12;
  const sender = from ? `${from} · ${name}` : name;
  // Plugin RPCs are scoped to this installation. A remote sender must never
  // resolve a path or a bare agent ID on the recipient's host.
  const Report = from ? Body : LocalReport;
  const action = { flexDirection: "row", alignItems: "center", gap: 5, minHeight: layout.compact ? 44 : 36 } as const;
  return (
    <MessageDisclosure row={row} title={sender}>
      {open && (
        <>
          <Report selectable theme={theme} layout={layout} agentId={props.agentId} senderId={item.data.sender.id}>
            {item.data.text}
          </Report>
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

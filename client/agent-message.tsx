import { useAgent, useAgents, useHosts, type AgentRef } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useCallback, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Pressable, Text, View, type StyleProp, type TextStyle } from "react-native";
import { z } from "zod";
import { classifyLocalFileLink, type LocalFileTarget } from "../shared/markdown-parse";
import { InlineReport } from "./markdown";
import { MessageDisclosure, useMessageDisclosure, type MessageCardProps } from "./message-disclosure";
import { FileRequest } from "./panel";
import { useReviewTranslation } from "./translations";
import { useCopy } from "./use-copy";
import type { PeerDelivery } from "./peer-groups";
import { getPeerGroup, retainTurnIndex, subscribePeerGroup, turnFinalScopeKey } from "./turn-final-store";
import { useHistorySource } from "./use-history-source";
import { ToolSummary } from "./tool-summary";
import { hasTouchInput, peerSlot } from "./web";

export const agentMessageSchema = z.object({
  callId: z.string(),
  sender: z.object({ id: z.string(), serverId: z.string().optional(), title: z.string().optional() }),
  text: z.string(),
});

type Props = MessageCardProps<z.output<typeof agentMessageSchema>> & { grouped?: boolean };
type RowProps = Props & { open: boolean; setOpen(open: boolean): void };

export function TimelinePeer(props: Props) {
  const { agentId, host, item, timestamp } = props;
  const scope = turnFinalScopeKey(host.id, agentId);
  const timeline = useHistorySource(agentId);
  const rowRef = useRef<View>(null);
  const { sender: { id, title, serverId }, text, callId } = item.data;
  const time = timestamp.getTime();
  const delivery = useMemo(() => ({ callId, time, sender: { id, title, serverId }, text }),
    [callId, time, id, title, serverId, text]);
  const listen = useCallback((notify: () => void) => {
    const release = retainTurnIndex(scope, timeline());
    const stop = subscribePeerGroup(scope, delivery, notify, peerSlot(rowRef.current, delivery.callId));
    return () => { stop(); release(); };
  }, [scope, timeline, delivery]);
  const group = useSyncExternalStore(listen, () => getPeerGroup(scope, delivery));
  if (group === null) return <View ref={rowRef} testID="inline-review-peer-continuation" collapsable={false} style={{ height: 1 }} />;
  if (!group) return <AgentMessageCard {...props} rowRef={rowRef} />;
  return <>
    <PeerGroup {...props} rowRef={rowRef} deliveries={group.deliveries} />
    {group.activity && <ToolSummary key={group.activity.turnId} tools={group.activity}
      theme={props.theme} compact={props.layout.compact} />}
  </>;
}

export function PeerGroup({ deliveries, startAt, ...props }: Props & { deliveries: PeerDelivery[]; startAt?: string }) {
  // A file can come from the middle of a long run. Start at its sender
  // without mounting every preceding card or changing the chat default.
  const [first, setFirst] = useState(() => startAt ? Math.max(0, deliveries.findIndex(d => d.callId === startAt)) : 0);
  const [open, setOpen] = useState(!!startAt && deliveries[first].callId === startAt);
  const [limit, setLimit] = useState(first + 12);
  const t = useReviewTranslation();
  const row = useMessageDisclosure("peer", props, deliveries[0].callId, open, setOpen);
  const names = useMemo(() => {
    const distinct = new Set<string>();
    for (const { sender } of deliveries) distinct.add(sender.title?.trim() || sender.id);
    const labels = [...distinct];
    if (labels.length > 3) labels.splice(2, labels.length - 2, "+" + (labels.length - 2));
    return labels.join(" · ");
  }, [deliveries]);
  return <MessageDisclosure row={{ ...row, timestamp: new Date(deliveries[deliveries.length - 1].time) }}
    title={t("peerCount", { count: deliveries.length })} peers={names}>
    {open && <View>
      {first > 0 && <Pressable accessibilityRole="button" onPress={() => setFirst(n => Math.max(0, n - 12))}
        style={{ minHeight: 44, justifyContent: "center" }}>
        <Text style={{ color: row.ink, fontSize: props.theme.fontSize?.base ?? 14 }}>{t("earlierPeers")}</Text>
      </Pressable>}
      {deliveries.slice(first, limit).map((data, index) => (
        <View key={data.callId} style={index ? { borderTopWidth: 1, borderTopColor: row.border } : undefined}>
          <AgentMessageCard {...props} grouped startOpen={data.callId === startAt} inReader timestamp={new Date(data.time)}
            item={{ ...props.item, data }} />
        </View>
      ))}
      {limit < deliveries.length && <Pressable accessibilityRole="button" onPress={() => setLimit(n => n + 12)}
        style={{ minHeight: 44, justifyContent: "center" }}>
        <Text style={{ color: row.ink, fontSize: props.theme.fontSize?.base ?? 14 }}>{t("morePeers")}</Text>
      </Pressable>}
    </View>}
  </MessageDisclosure>;
}

export function AgentMessageCard({ startOpen, ...props }: Props & { startOpen?: boolean }) {
  // A sender may go offline while the recipient is reading the message.
  // Keep the disclosure independent of the current name lookup.
  const [open, setOpen] = useState(!!startOpen);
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
  const action = { flexDirection: "row", alignItems: "center", gap: 5, minHeight: layout.compact || hasTouchInput(layout) ? 44 : 36 } as const;
  return (
    <MessageDisclosure row={row} title={sender} grouped={props.grouped}>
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

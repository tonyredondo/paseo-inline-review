import { useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useAgent, useWorkspaceLayout, type PluginAgentPanelProps, type PluginWorkspaceLayout } from "@getpaseo/plugin/client";
import { FlatList, Icon, Loading, useToast } from "@getpaseo/plugin/client/ui";
import { classifyLocalFileLink, type LocalFileTarget } from "../shared/markdown-parse";
import { looksLikeSentReview } from "../shared/review";
import { AgentMessageCard } from "./agent-message";
import { messageColors, readableInk } from "./colors";
import { HtmlPreviewButton, isHtmlDocument } from "./html-preview";
import { MarkdownText } from "./markdown";
import { timestampLabel } from "./message-disclosure";
import { FileRequest } from "./panel";
import { createResumeSearch, type ReaderRow, type SearchResult } from "./resume-history";
import { FinalCardControls, SentReviewCard } from "./timeline";
import { useReviewTranslation } from "./translations";
import { UserImageAttachments } from "./user-image-attachments";
import { useHistorySource } from "./use-history-source";

export function openReader(workspace: PluginWorkspaceLayout, agentId: string) {
  // Splitting the chat can leave less than 250px for the reader on a tablet.
  workspace.open({ panelId: "resume", params: { agentId } }, { placement: { type: "focused" } });
}

export function ResumePanel(props: PluginAgentPanelProps) {
  const { host, workspaceId, params, revision } = props;
  return <Reader key={JSON.stringify([host.id, workspaceId, params.agentId, revision])} {...props} />;
}

type Snapshot = SearchResult | { kind: "changed" | "error" };

// Keep the reader still when a new message arrives. Only a rewind or replacement
// invalidates an open snapshot. Never retain the content outside this panel.
function useHistory(agentId: string) {
  const getTimeline = useHistorySource(agentId, "reader");
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [busy, setBusy] = useState(true);
  const [updated, setUpdated] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const more = useRef<(() => void) | null>(null);
  useEffect(() => {
    let active = true;
    let stop: (() => void) | undefined;
    const invalidate = (kind: "changed" | "error") => {
      if (!active) return;
      active = false;
      stop?.();
      setSnapshot({ kind });
      setBusy(false);
    };
    setBusy(true);
    setUpdated(false);
    try {
      const timeline = getTimeline();
      const search = createResumeSearch(timeline, agentId);
      const subscription = timeline.subscribe(({ agentId: source, event }) => {
        if (!active || source !== agentId) return;
        if (event.type === "replacement" || event.type === "rewind" || event.type === "subscription_restored") {
          invalidate("changed");
        } else if (event.type === "error") invalidate("error");
        else if (event.type === "updated" || (event.type === "timeline" && (event.item?.type === "user_message" ||
          event.item?.type === "assistant_message" || event.item?.type === "error" ||
          (event.item?.type === "tool_call" && event.item.agentMessage?.event === "message")))) setUpdated(true);
      });
      stop = () => {
        more.current = null;
        search.cancel();
        subscription();
      };
      if (!active) stop();
      async function read() {
        if (!active) return;
        more.current = null;
        setBusy(true);
        const result = await search.read();
        if (!active || result.kind === "cancelled") return;
        if (result.kind === "older") more.current = () => void read().catch(() => invalidate("error"));
        setSnapshot(result);
        setBusy(false);
      }
      void subscription.ready.then(read).catch(() => invalidate("error"));
    } catch {
      invalidate("error");
    }
    return () => { if (active) stop?.(); active = false; };
  }, [getTimeline, agentId, attempt]);
  return { snapshot, busy, updated, refresh: () => setAttempt(n => n + 1), next: () => more.current?.() };
}

function Reader(props: PluginAgentPanelProps) {
  const { params: { agentId }, workspaceId, layout, theme } = props;
  const t = useReviewTranslation();
  const toast = useToast();
  const workspace = useWorkspaceLayout(workspaceId);
  const root = useAgent(agentId, agent => agent.cwd);
  const { snapshot, busy, updated, refresh, next } = useHistory(agentId);
  const [file, setFile] = useState<LocalFileTarget | null>(null);
  const { colors, fontSize } = theme;
  const accent = readableInk(colors.accent, colors.surface0);
  const padding = layout.compact ? 12 : 18;
  const action = { flexDirection: "row", alignItems: "center", gap: 6, minHeight: 44 } as const;
  const label = { color: accent, fontSize: fontSize?.base ?? 14 };
  return <View style={{ flex: 1, width: "100%", maxWidth: 860, alignSelf: "center", backgroundColor: colors.surface0 }}>
    <View style={{ flexDirection: "row", justifyContent: "space-between", flexWrap: "wrap", paddingHorizontal: padding }}>
      <Pressable accessibilityRole="button" style={action} onPress={() => {
        try { workspace.open({ panelId: "paseo/agent", params: { agentId } }); }
        catch { toast.error(t("historyError")); }
      }}>
        <Icon name="ArrowLeft" size={16} color={colors.foreground} />
        <Text style={{ ...label, color: colors.foreground }}>{t("backToChat")}</Text>
      </Pressable>
      {snapshot?.kind === "ready" || snapshot?.kind === "empty" ? (
        <Pressable accessibilityRole="button" disabled={busy} onPress={refresh} style={action}>
          <Icon name="RefreshCw" size={15} color={accent} />
          <Text style={label}>{t(busy ? "loading" : updated ? "readNew" : "refresh")}</Text>
        </Pressable>
      ) : null}
    </View>
    {snapshot?.kind === "ready" ? (
      <FlatList
        key={JSON.stringify([snapshot.epoch, snapshot.rows[0].seq])}
        data={snapshot.rows} keyExtractor={row => String(row.seq)}
        initialNumToRender={6} maxToRenderPerBatch={6} windowSize={5}
        contentContainerStyle={{ paddingHorizontal: padding, paddingBottom: 28 }}
        ListFooterComponent={snapshot.rows.length === 1 ? <Text style={{ ...label, color: colors.foregroundMuted }}>{t("noReplies")}</Text> : null}
        renderItem={({ item }) => <Message row={item} panel={props} root={root} open={setFile} />}
      />
    ) : busy ? <Loading /> : (
      <View style={{ flex: 1, justifyContent: "center", alignItems: "center", padding }}>
        <Text accessibilityLiveRegion="polite" style={{ ...label, textAlign: "center", color: colors.foregroundMuted }}>
          {t(snapshot?.kind === "empty" ? "noPrompt" : snapshot?.kind === "older" ? "olderPrompt"
            : snapshot?.kind === "changed" ? "historyChanged" : "historyError")}
        </Text>
        {snapshot?.kind !== "empty" && <Pressable accessibilityRole="button" style={action}
          onPress={snapshot?.kind === "older" ? next : refresh}>
          <Text style={label}>{t(snapshot?.kind === "older" ? "keepLooking" : "retry")}</Text>
        </Pressable>}
      </View>
    )}
    {file && <FileRequest target={file} {...{ workspaceId, agentId, theme, layout }} close={() => setFile(null)} />}
  </View>;
}

function Message({ row, panel, root, open }: {
  row: ReaderRow;
  panel: PluginAgentPanelProps;
  root?: string | null;
  open(file: LocalFileTarget): void;
}) {
  const t = useReviewTranslation();
  const { theme, layout, host, params: { agentId } } = panel;
  const { colors, fontSize } = theme;
  const { text, sender } = row;
  const timestamp = new Date(row.timestamp ?? NaN);
  const props = { theme, layout, host, agentId, timestamp };
  if (row.kind === "peer" && sender) return <AgentMessageCard {...props}
    item={{ type: "plugin", version: 1, kind: "inline-review-agent-message", data: { sender, callId: String(row.seq), text } }} />;
  const user = row.kind === "user";
  if (user && !row.images?.length && looksLikeSentReview(text)) return <SentReviewCard {...props}
    item={{ type: "plugin", version: 1, kind: "inline-review-sent", data: { messageId: row.messageId ?? null, text } }} />;
  const palette = user ? messageColors("user", colors.surface1) : null;
  const background = palette?.background ?? colors.surface1;
  const ink = row.kind === "error" ? colors.statusDanger : palette?.ink ?? readableInk(colors.accent, background);
  return <View style={{ marginVertical: 6, padding: 12, borderRadius: 10, backgroundColor: background,
    borderLeftWidth: 3, borderLeftColor: ink }}>
    <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
      <Text style={{ color: ink, fontWeight: "600", fontSize: fontSize?.sm ?? 12 }}>{t(user ? "you" : row.kind === "error" ? "error" : "assistant")}</Text>
      {row.kind === "reply" ?
        <FinalCardControls timestamp={timestamp} text={text} theme={theme} platform={layout.platform} compact={layout.compact} /> :
        <Text style={{ color: readableInk(colors.foregroundMuted, background), fontSize: fontSize?.sm ?? 12 }}>
          {Number.isFinite(timestamp.getTime()) ? timestampLabel(timestamp) : ""}
        </Text>}
    </View>
    {row.images?.length ? <UserImageAttachments images={row.images} compact={layout.compact} theme={theme} /> : null}
    {row.kind === "reply" || user ? <>
      {isHtmlDocument(text) && <HtmlPreviewButton html={text} theme={theme} compact={layout.compact}
        localFileResolver={href => classifyLocalFileLink(href, { workspaceRoot: root })} onLocalFilePress={open} />}
      <MarkdownText text={text || (row.images?.length ? "" : t("attachmentOnly"))} theme={theme} compact={layout.compact} selectable={layout.platform === "android" || undefined}
        localFileResolver={(href, options) => classifyLocalFileLink(href, { workspaceRoot: root, ...options })}
        onLocalFilePress={open} />
    </> : <Text selectable style={{ color: colors.foreground }}>{text}</Text>}
  </View>;
}

import { memo, useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { Pressable, Text, View, type FlatList as NativeList } from "react-native";
import { useAgent, useWorkspaceLayout, type PluginAgentPanelProps, type PluginWorkspaceLayout } from "@getpaseo/plugin/client";
import { FlatList, Icon, Loading, useToast } from "@getpaseo/plugin/client/ui";
import type { HistoryPage } from "../shared/history";
import { classifyLocalFileLink, type LocalFileTarget } from "../shared/markdown-parse";
import { looksLikeSentReview } from "../shared/review";
import { AgentMessageCard } from "./agent-message";
import { readerRowMargins } from "./card-spacing";
import { messageColors, readableInk } from "./colors";
import { HtmlPreviewButton, isHtmlDocument } from "./html-preview";
import { MarkdownText } from "./markdown";
import { completedSourceKey } from "./markdown-compile";
import { timestampLabel } from "./message-disclosure";
import { FileRequest } from "./panel";
import { createStableParagraphs } from "./paragraph-stream";
import { createResumeSearch, type ReaderRow, type SearchResult } from "./resume-history";
import { retryRead } from "./review-sync";
import { FinalCardControls, SentReviewCard, useReplyReview, type ReviewSlice } from "./timeline";
import { useReviewTranslation } from "./translations";
import { UserImageAttachments } from "./user-image-attachments";
import { useHistorySource } from "./use-history-source";
import { usePendingCount, useReviewSender } from "./use-review";
import { centerEditor } from "./web";

export function openReader(workspace: PluginWorkspaceLayout, agentId: string) {
  // Splitting the chat can leave less than 250px for the reader on a tablet.
  workspace.open({ panelId: "resume", params: { agentId } }, { placement: { type: "focused" } });
}

export function ResumePanel(props: PluginAgentPanelProps) {
  const { host, workspaceId, params, revision } = props;
  return <Reader key={JSON.stringify([host.id, workspaceId, params.agentId, revision])} {...props} />;
}

type Drafts = { epoch: string; prompt: ReaderRow; edits: Map<string, ReviewSlice["editor"]> };
type Snapshot = { kind: Exclude<SearchResult["kind"], "ready"> | "changed" | "error"; drafts?: Drafts }
  | { kind: "ready"; epoch: string; rows: Cell[] };

function replyDocument(row: ReaderRow) {
  const stream = createStableParagraphs();
  const paragraphs = stream.update(row.text);
  return {
    text: row.text, paragraphs, refs: stream.refs,
    commentKey: completedSourceKey(Date.parse(row.timestamp ?? ""), row.text),
  };
}

type Cell = ReaderRow & { slice?: ReviewSlice; document?: ReturnType<typeof replyDocument> };
const cellKey = (row: Cell) => row.slice ? `${row.seq}/${row.slice.offset}/${row.messageId ?? row.timestamp ?? ""}` : String(row.seq);

function sameSource(a: ReaderRow, b: ReaderRow) {
  return a.seq === b.seq && a.messageId === b.messageId && a.timestamp === b.timestamp && a.text === b.text;
}

function dirty(row: Cell) {
  const editor = row.slice?.editor;
  return !!editor && editor.draft.read() !== (editor.anchor.original?.text ?? "");
}

// Keep only unsaved inputs while the panel waits for the connection.
// The old document and view refs must not survive a reconnect.
const draftKey = (row: Cell) => JSON.stringify([row.seq, row.messageId, row.timestamp, row.slice?.offset]);
function interrupted(snapshot: Snapshot | null): Drafts | undefined {
  if (snapshot?.kind !== "ready") return snapshot?.drafts;
  const edits: Drafts["edits"] = new Map();
  for (const row of snapshot.rows) {
    const editor = row.slice?.editor;
    if (editor && dirty(row)) edits.set(draftKey(row), { ...editor, trigger: undefined });
  }
  if (edits.size) return { epoch: snapshot.epoch, prompt: snapshot.rows[0], edits };
}

// FlatList can recycle whole messages, but a single answer can be many
// screens long. Only split at chat paragraph boundaries, keeping fences,
// image groups, references and comment positions in the original document.
function cells(rows: ReaderRow[], previous?: Cell[]) {
  const items: Cell[] = [];
  for (const row of rows) {
    if (row.kind !== "reply") { items.push(row); continue; }
    // Read updates usually appends to the same prompt. Keep the mounted
    // reply and every offscreen slice when its exact source is unchanged.
    const old = previous?.[items.length];
    if (previous && old?.slice?.offset === 0 && sameSource(old, row)) {
      do { items.push(previous[items.length]); } while (previous[items.length]?.slice?.offset);
      continue;
    }
    if (row.text.length < 2048) {
      items.push({ ...row, slice: { offset: 0 } });
      continue;
    }
    const document = replyDocument(row);
    const { paragraphs } = document;
    const groups: ReviewSlice["groups"] = new WeakMap();
    let offset = 0;
    do {
      let end = offset, length = 0;
      while (end < paragraphs.length && end - offset < 8 && length < 1600) length += paragraphs[end++].length;
      items.push({ ...row, document, slice: { offset, paragraphs: paragraphs.slice(offset, end), groups } });
      offset = end;
    } while (offset < paragraphs.length);
  }
  return items;
}

// Keep the reader still when a new message arrives. Only a rewind or replacement
// invalidates an open snapshot. Never retain the content outside this panel.
function useHistory(agentId: string) {
  const getTimeline = useHistorySource(agentId, "reader");
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [busy, setBusy] = useState(true);
  const [updated, setUpdated] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const more = useRef<(() => void) | null>(null);
  const previous = useRef<HistoryPage | undefined>(undefined);
  useEffect(() => {
    let active = true;
    let stop: (() => void) | undefined;
    const invalidate = (kind: "changed" | "error", discard = false) => {
      if (!active) return;
      active = false;
      previous.current = undefined;
      stop?.();
      setSnapshot(last => ({ kind, drafts: discard ? undefined : interrupted(last) }));
      setBusy(false);
    };
    setBusy(true);
    setUpdated(false);
    try {
      const timeline = getTimeline(previous);
      const search = createResumeSearch(timeline, agentId);
      const subscription = timeline.subscribe(({ agentId: source, event }) => {
        if (!active || source !== agentId) return;
        if (event.type === "replacement" || event.type === "rewind" || event.type === "subscription_restored") {
          invalidate("changed", event.type !== "subscription_restored");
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
        const prior = previous.current;
        const result = await search.read();
        if (!active || result.kind === "cancelled") return;
        if (result.kind === "older") more.current = () => void read().catch(() => invalidate("error"));
        // A verified, identical first page that contains the prompt covers
        // the complete snapshot. Keep the mounted list and its scroll offset.
        if (result.kind !== "ready") {
          setSnapshot(last => result.kind === "older" && last?.kind !== "ready" ? { ...result, drafts: last?.drafts } : result);
        } else if (!prior?.receipt || prior.receipt !== previous.current?.receipt ||
            prior.entries[0]?.item.type !== "user_message") {
          setSnapshot(last => {
            const rows = cells(result.rows, last?.kind === "ready" &&
              last.epoch === result.epoch && sameSource(last.rows[0], result.rows[0]) ? last.rows : undefined);
            const drafts = last?.kind === "ready" ? undefined : last?.drafts;
            if (drafts?.epoch === result.epoch && sameSource(drafts.prompt, result.rows[0])) {
              for (const row of rows) {
                if (!row.slice) continue;
                const editor = drafts.edits.get(draftKey(row));
                if (editor?.atOpen === row.text) row.slice.editor = editor;
              }
            }
            return { ...result, rows };
          });
        }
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
  const count = usePendingCount(agentId);
  const sender = useReviewSender(agentId);
  const [file, setFile] = useState<LocalFileTarget | null>(null);
  const list = useRef<NativeList<Cell>>(null);
  const inner = useRef<View>(null);
  const seeking = useRef<number | null>(null);
  const items = snapshot?.kind === "ready" ? snapshot.rows : [];
  const { host } = props;
  const renderItem = useCallback(({ item }: { item: Cell }) => item.slice
    ? <Reply row={item} slice={item.slice} theme={theme} layout={layout} agentId={agentId} root={root} open={setFile} />
    : <Message row={item} theme={theme} layout={layout} host={host} agentId={agentId} root={root} open={setFile} />,
  [agentId, host, layout, theme, root]);
  // After reconnect the new list has never measured the offscreen draft.
  // Advance as it lays out more cells, stopping as soon as the target
  // mounts or the user takes over. No scroll listener or polling loop.
  const seek = useCallback((index: number) => {
    seeking.current = null;
    if (items[index]?.slice?.onReveal) list.current?.scrollToIndex({ index, animated: false, viewPosition: 0.5 });
  }, [items]);
  const advance = useCallback(({ index, averageItemLength }: { index: number; averageItemLength: number }) => {
    seeking.current = index;
    list.current?.scrollToOffset({ offset: index * averageItemLength, animated: false });
  }, []);
  const measured = useCallback(() => {
    if (seeking.current !== null) seek(seeking.current);
  }, [seek]);
  const cancelSeek = useCallback(() => {
    if (seeking.current === null) return;
    const slice = items[seeking.current]?.slice;
    if (slice) slice.onReveal = undefined;
    seeking.current = null;
  }, [items]);
  const editing = () => {
    const index = items.findIndex(dirty);
    if (index < 0) return false;
    // The cell can be taller than the viewport. Only measure an editor
    // when the user asks to return to it, never during ordinary scrolling.
    const slice = items[index].slice!;
    const reveal = (view: View) => {
      if (layout.platform === "web") return centerEditor(view);
      if (inner.current) view.measureLayout(inner.current, (_, y) => {
        if (slice.view === view) list.current?.scrollToOffset({ offset: Math.max(0, y - 64), animated: false });
      });
    };
    if (slice.view) reveal(slice.view);
    else {
      slice.onReveal = reveal;
      seek(index);
    }
    toast.show(t("finishComment"));
    return true;
  };
  const { colors, fontSize } = theme;
  const accent = readableInk(colors.accent, colors.surface0);
  const padding = layout.compact ? 12 : 18;
  const content = useMemo(() => ({ paddingHorizontal: padding, paddingBottom: 28 }), [padding]);
  const action = { flexDirection: "row", alignItems: "center", gap: 6, minHeight: 44 } as const;
  const label = { color: accent, fontSize: fontSize?.base ?? 14 };
  const sendLabel = t(sender.running ? "queue" : "sendReview");
  const refreshLabel = t(busy ? "loading" : updated ? "readNew" : "refresh");
  const disabled = sender.busy || sender.status !== "ready";
  return <View style={{ flex: 1, width: "100%", maxWidth: 860, alignSelf: "center", backgroundColor: colors.surface0 }}>
    <View style={{ flexDirection: "row", justifyContent: "space-between", flexWrap: "wrap", columnGap: 6, paddingHorizontal: padding }}>
      <Pressable accessibilityRole="button" style={action} onPress={() => {
        if (editing()) return;
        try { workspace.open({ panelId: "paseo/agent", params: { agentId } }); }
        catch { toast.error(t("historyError")); }
      }}>
        <Icon name="ArrowLeft" size={16} color={colors.foreground} />
        <Text style={{ ...label, color: colors.foreground }}>{t("backToChat")}</Text>
      </Pressable>
      {count > 0 && <Pressable accessibilityRole="button" accessibilityLabel={`${sendLabel} · ${t("pendingCount", { count })}`}
        disabled={disabled} onPress={() => { if (!editing()) void sender.send(); }}
        style={[action, disabled && { opacity: 0.55 }]}>
        <Icon name="Send" size={15} color={accent} />
        <Text style={{ ...label, fontWeight: "600" }}>{layout.compact ? t("send") : sendLabel} ({count})</Text>
      </Pressable>}
      {snapshot?.kind === "ready" || snapshot?.kind === "empty" ? (
        <Pressable accessibilityRole="button" accessibilityLabel={refreshLabel} disabled={busy}
          onPress={() => { if (!editing()) refresh(); }} style={action}>
          <Icon name="RefreshCw" size={15} color={accent} />
          <Text style={label}>{refreshLabel}</Text>
        </Pressable>
      ) : null}
    </View>
    {sender.status === "failed" && <Pressable accessibilityRole="button" onPress={() => void retryRead()}
      style={{ ...action, paddingHorizontal: padding }}>
      <Text style={label}>{t("readFailed")} {t("retry")}</Text>
    </Pressable>}
    {snapshot?.kind === "ready" ? (
      <FlatList
        key={JSON.stringify([snapshot.epoch, snapshot.rows[0].seq])}
        ref={list} innerViewRef={layout.platform === "web" ? undefined : inner as RefObject<View>}
        data={items} keyExtractor={cellKey} renderItem={renderItem}
        onScrollToIndexFailed={advance} onContentSizeChange={measured} onScrollBeginDrag={cancelSeek}
        initialNumToRender={layout.compact ? 3 : 5} maxToRenderPerBatch={4} windowSize={layout.compact ? 3 : 5}
        keyboardShouldPersistTaps="handled" contentContainerStyle={content}
        ListFooterComponent={snapshot.rows.length === 1 ? <Text style={{ ...label, color: colors.foregroundMuted }}>{t("noReplies")}</Text> : null}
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

type CellProps = Pick<PluginAgentPanelProps, "theme" | "layout"> & {
  row: Cell;
  agentId: string;
  root?: string | null;
  open(file: LocalFileTarget): void;
};

const Reply = memo(function Reply({ row, slice, theme, layout, agentId, root, open }: CellProps & { slice: ReviewSlice }) {
  const t = useReviewTranslation();
  const { colors, fontSize } = theme;
  const document = useMemo(() => row.document ?? replyDocument(row), [row]);
  const { text, paragraphs, refs, commentKey } = document;
  const { body, responseButton, commentResponse } = useReplyReview({
    agentId, data: { messageId: row.messageId ?? null, text, phase: "complete" },
    theme, layout, paragraphs, refs, commentKey, stream: document, revealed: text, slice,
    workspaceRoot: root ?? null, onLocalFilePress: open,
  });
  const first = !slice.offset;
  const last = !slice.paragraphs || slice.offset + slice.paragraphs.length === paragraphs.length;
  const ink = readableInk(colors.accent, colors.surface1);
  return <View style={{
    ...readerRowMargins, gap: layout.compact ? 6 : 8, paddingHorizontal: 12, paddingVertical: 12,
    borderRadius: 10, backgroundColor: colors.surface1, borderLeftWidth: 3, borderLeftColor: ink,
    ...(!first && { marginTop: 0, paddingTop: layout.compact ? 6 : 8, borderTopLeftRadius: 0, borderTopRightRadius: 0 }),
    ...(!last && { marginBottom: 0, paddingBottom: 0, borderBottomLeftRadius: 0, borderBottomRightRadius: 0 }),
  }}>
    {first && <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", justifyContent: "space-between" }}>
      <View style={{ flexDirection: "row", alignItems: "center" }}>
        <Text style={{ color: ink, fontWeight: "600", fontSize: fontSize?.sm ?? 12 }}>{t("assistant")}</Text>
        <Pressable ref={responseButton} accessibilityRole="button" accessibilityLabel={t("commentResponse")}
          onPress={commentResponse} hitSlop={6} style={{ paddingHorizontal: 12, minHeight: 32, justifyContent: "center" }}>
          <Icon name="MessageSquare" size={15} color={readableInk(colors.foregroundMuted, colors.surface1)} />
        </Pressable>
      </View>
      <FinalCardControls timestamp={new Date(row.timestamp ?? NaN)} text={text} theme={theme} platform={layout.platform} compact={layout.compact} />
    </View>}
    {body}
  </View>;
});

const Message = memo(function Message({ row, host, layout, theme, agentId, root, open }: CellProps & Pick<PluginAgentPanelProps, "host">) {
  const t = useReviewTranslation();
  const { colors, fontSize } = theme;
  const { text, sender } = row;
  const timestamp = new Date(row.timestamp ?? NaN);
  const props = { theme, layout, host, agentId, timestamp, inReader: true };
  if (row.kind === "peer" && sender) return <AgentMessageCard {...props}
    item={{ type: "plugin", version: 1, kind: "inline-review-agent-message", data: { sender, callId: String(row.seq), text } }} />;
  const user = row.kind === "user";
  if (user && !row.images?.length && looksLikeSentReview(text)) return <SentReviewCard {...props}
    item={{ type: "plugin", version: 1, kind: "inline-review-sent", data: { messageId: row.messageId ?? null, text } }} />;
  const palette = user ? messageColors("user", colors.surface1) : null;
  const background = palette?.background ?? colors.surface1;
  const ink = row.kind === "error" ? colors.statusDanger : palette?.ink ?? readableInk(colors.accent, background);
  return <View style={{ ...readerRowMargins, padding: 12, borderRadius: 10, backgroundColor: background,
    borderLeftWidth: 3, borderLeftColor: ink }}>
    <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
      <Text style={{ color: ink, fontWeight: "600", fontSize: fontSize?.sm ?? 12 }}>{t(user ? "you" : row.kind === "error" ? "error" : "assistant")}</Text>
      <Text style={{ color: readableInk(colors.foregroundMuted, background), fontSize: fontSize?.sm ?? 12 }}>
        {Number.isFinite(timestamp.getTime()) ? timestampLabel(timestamp) : ""}
      </Text>
    </View>
    {row.images?.length ? <UserImageAttachments images={row.images} compact={layout.compact} theme={theme} /> : null}
    {user ? <>
      {isHtmlDocument(text) && <HtmlPreviewButton html={text} theme={theme} compact={layout.compact}
        localFileResolver={href => classifyLocalFileLink(href, { workspaceRoot: root })} onLocalFilePress={open} />}
      <MarkdownText text={text || (row.images?.length ? "" : t("attachmentOnly"))} theme={theme} compact={layout.compact} selectable={layout.platform === "android" || undefined}
        localFileResolver={(href, options) => classifyLocalFileLink(href, { workspaceRoot: root, ...options })}
        onLocalFilePress={open} />
    </> : <Text selectable style={{ color: colors.foreground }}>{text}</Text>}
  </View>;
});

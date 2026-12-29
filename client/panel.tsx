import { outgoingColors, readableInk, withAlpha } from "./colors";
import type { PluginAgentPanelProps, PluginComposer } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import type { ReactNode } from "react";
import {
  useActionHandler, useActionScope, useComposers, usePaseo, useRpc, useSettings, useTabState,
  useWorkspace, useWorkspaceLayout,
} from "@getpaseo/plugin/client";
import { Icon, Loading, Modal, ScrollView, Shortcut, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Pressable, Text, View, type ScrollView as NativeScrollView } from "react-native";
import {
  isMarkdownPath,
  previewLanguage,
  shortenQuote,
  type ReviewComment,
} from "../shared/review";
import { openLocalFileRpc } from "./image-rpc";
import type { OpenText } from "./bytes";
import { classifyLocalFileLink, type LocalFileResolver, type LocalFileTarget } from "../shared/markdown-parse";
import {
  clearAgent,
  hasSaveError,
  subscribePersistence,
  markCommentsSent,
  persistAgentNow,
  removeComment,
  reopenComment,
  editConflict,
  saveCommentEdit,
} from "./review-store";
import { z } from "zod";
import { CommentInput, commentForm } from "./comment-input";
import { openFileTab, openFolderTab } from "./file-tabs";
import { FolderBrowser } from "./folder-browser";
import { preferences } from "./preferences";
import { useReviewComments, useReviewSender } from "./use-review";
import { readStatus, retryRead } from "./review-sync";
import { insertReview } from "./review-actions";
import { targetLabel, useReviewTranslation } from "./translations";
import { FileCodeBlock, MarkdownText } from "./markdown";
import { HtmlPreview } from "./html-preview";
import { MediaPlayer } from "./media-player";
import { FullImage } from "./image-gallery";
import { FileToolbar } from "./file-toolbar";
import { fileNotice } from "./file-ui";
import { PdfPanel } from "./pdf-panel";
import { hasTouchInput } from "./web";

type FileProps = Pick<PluginAgentPanelProps, "theme" | "layout" | "workspaceId"> & { agentId: string };

export function FilePreviewPanel({ params, tab, workspaceId, revision, theme, layout }: PluginAgentPanelProps<LocalFileTarget>) {
  const { setTitle } = tab;
  const { agentId, path } = params;
  useEffect(() => {
    setTitle(path.split(/[\\/]/).pop() || path);
  }, [setTitle, path]);
  return <PanelFilePreview key={revision} target={{ ...params, requestId: revision }}
    {...{ workspaceId, agentId, theme, layout }} />;
}

/** Only a clicked link subscribes to workspace layout and file preferences. */
export function FileRequest({ target, workspaceId, agentId, theme, layout, close }: {
  target: LocalFileTarget;
  workspaceId: string | null;
  agentId: string;
  theme: PluginTheme;
  layout: PluginAgentPanelProps["layout"];
  close(): void;
}) {
  const [fallback, setFallback] = useState(!workspaceId);
  const t = useReviewTranslation();
  if (workspaceId && !fallback) {
    return <OpenFile {...{ target, workspaceId, agentId }} touchTablet={!layout.compact && hasTouchInput(layout)} onResult={opened => {
      if (opened) close();
      else setFallback(true);
    }} />;
  }
  return (
    <Modal title={t("preview")} open onOpenChange={open => { if (!open) close(); }}>
      <Modal.Content scrollable={false} contentContainerStyle={{ flex: 1, padding: 0 }}>
        <PanelFilePreview key={target.path} workspaceId={workspaceId ?? ""} agentId={agentId}
          target={{ ...target, requestId: 0 }} theme={theme} layout={layout} />
      </Modal.Content>
    </Modal>
  );
}

function OpenFile({ target, workspaceId, agentId, touchTablet, onResult }: {
  target: LocalFileTarget;
  workspaceId: string;
  agentId: string;
  touchTablet: boolean;
  onResult(opened: boolean): void;
}) {
  const layout = useWorkspaceLayout(workspaceId);
  const directory = useWorkspace(workspaceId, workspace => workspace.directory);
  const settings = useSettings(preferences);
  const readFile = useRpc(openLocalFileRpc);
  const ready = settings.status !== "loading";
  const nativeFiles = settings.status === "ready" && settings.values.nativeFiles;
  const result = useRef(onResult);
  const handled = useRef<LocalFileTarget | null>(null);
  result.current = onResult;
  useEffect(() => {
    if (!ready || handled.current === target) return;
    let active = true;
    function open(path?: string) {
      if (!active) return;
      handled.current = target;
      result.current(openFileTab(layout, agentId, path ? { ...target, path } : target, directory, nativeFiles, { touchTablet }));
    }
    // Stat only on a click. Extensions are unreliable for both files and folders.
    if (target.image) open();
    else void readFile({ path: target.path, mode: "inspect", workspaceRoot: directory ?? undefined })
      .then(info => {
        if (!active) return;
        if (!info.ok) result.current(false);
        else if (info.directory && info.resolvedPath) {
          handled.current = target;
          result.current(openFolderTab(layout, agentId, info.resolvedPath, info.reveal, info.home));
        } else open(info.resolvedPath);
      }, () => open());
    return () => { active = false; };
  }, [agentId, directory, layout, target, ready, nativeFiles, readFile, touchTablet]);
  return null;
}

function PanelFilePreview({ target, theme, layout, agentId, workspaceId }: FileProps & {
  target: LocalFileTarget & { requestId: number };
}): ReactNode {
  const t = useReviewTranslation();
  const [attempt, setAttempt] = useState(0);
  const [linked, setLinked] = useState<LocalFileTarget | null>(null);
  const [resolvedPath, setResolvedPath] = useState<string>();
  const [short, setShort] = useState(false);
  const host = usePaseo();
  const openFile = useRpc(openLocalFileRpc);
  const [textView, setTextView] = useState<"source" | "preview">("source");
  const [state, setState] = useState<
    | { kind: "loading" }
    | { kind: "folder"; path: string; home?: string }
    | { kind: "error"; message?: string }
    | { kind: "binary"; size?: number; type?: string }
    | { kind: "pdf"; path: string; size: number; fileVersion: string }
    | { kind: "media"; size: number; type: string; fileVersion: string; attempt: number }
    | ({ kind: "text"; size?: number; truncated: boolean } & OpenText)
    | { kind: "image"; type: string; size?: number }
  >({ kind: "loading" });
  const canPreviewMarkdown = state.kind === "text" && isMarkdownPath(target.path);
  const canPreviewHtml = state.kind === "text" && !state.truncated && /\.html?$/i.test(target.path);
  const markdownRoot = useMemo(() => {
    const normalized = target.path.replace(/\\/g, "/");
    // Keep the slash in volume roots such as C:/ and let the classifier
    // validate the directory, including homes resolved by the daemon.
    return normalized.slice(0, normalized.lastIndexOf("/") + 1);
  }, [target.path]);
  const resolveMarkdownLink = useCallback<LocalFileResolver>(
    (href, options) => classifyLocalFileLink(href, { workspaceRoot: markdownRoot, ...options }),
    [markdownRoot],
  );
  useEffect(() => {
    let cancelled = false;
    setState({ kind: "loading" });
    void openFile({
      path: target.path,
      lineStart: target.lineStart,
      lineEnd: target.lineEnd,
      mode: "read",
      imageMetadataOnly: true,
      previewMetadata: true,
    })
      .then((result) => {
        if (cancelled) return;
        setResolvedPath(result.resolvedPath);
        if (result.ok && result.directory && result.resolvedPath) {
          setState({ kind: "folder", path: result.resolvedPath, home: result.home });
        } else if (result.ok && result.mimeType) {
          setState({ kind: "image", type: result.mimeType, size: result.size });
        } else if (result.ok && result.previewType === "application/pdf" && result.fileVersion && result.size !== undefined) {
          setState({ kind: "pdf", path: result.resolvedPath ?? target.path, size: result.size, fileVersion: result.fileVersion });
        } else if (result.ok && result.previewType && /^(audio|video)\//.test(result.previewType) &&
          result.fileVersion && result.size !== undefined) {
          // A fast retry can skip rendering "loading". Remount only when its new metadata arrives.
          setState({ kind: "media", type: result.previewType, size: result.size, fileVersion: result.fileVersion, attempt });
        } else if (result.ok && result.binary) {
          setState({ kind: "binary", type: result.previewType, size: result.size });
        } else if (result.ok) {
          setState({ kind: "text", size: result.size, content: result.content ?? "", truncated: result.truncated ?? false,
            host, path: result.resolvedPath ?? target.path, fileVersion: result.fileVersion });
        } else {
          setState({ kind: "error", message: result.error });
        }
      })
      .catch(() => {
        if (!cancelled) setState({ kind: "error" });
      });
    return () => {
      cancelled = true;
    };
  }, [target.requestId, target.path, target.lineStart, target.lineEnd, openFile, host, attempt]);

  const styles = useMemo(
    () => ({
      root: { flex: 1, padding: layout.compact ? 12 : 20, gap: 8, backgroundColor: theme.colors.surface0 } as const,
      body: { flex: 1 } as const,
      markdownBody: { paddingHorizontal: 8, paddingTop: 4, paddingBottom: 28 } as const,
    }),
    [theme, layout.compact],
  );

  if (state.kind === "folder") {
    return <>
      <FolderBrowser initialPath={state.path} home={state.home} {...{ layout, theme }} onFile={path => setLinked({ path })} />
      {linked && <FileRequest target={linked} {...{ workspaceId, agentId, theme, layout }} close={() => setLinked(null)} />}
    </>;
  }
  if (state.kind === "pdf") {
    return <PdfPanel file={state} {...{ theme, layout, workspaceId }} retry={() => setAttempt(n => n + 1)} />;
  }
  const toolbar = <FileToolbar path={resolvedPath ?? target.path} theme={theme} layout={layout} workspaceId={workspaceId}
    text={state.kind === "text" && !state.truncated ? state : undefined}
    unavailable={state.kind === "error" || state.kind === "loading"}
    type={"type" in state ? state.type : undefined} size={"size" in state ? state.size : undefined}
    truncated={state.kind === "text" && state.truncated}
    toggle={canPreviewMarkdown || canPreviewHtml ? {
      preview: textView === "preview",
      label: canPreviewHtml
        ? t(textView === "preview" ? "htmlSource" : "htmlPreview")
        : t(textView === "preview" ? "markdownSource" : "markdownPreview"),
      press: () => setTextView(current => current === "source" ? "preview" : "source"),
    } : undefined} />;
  if (state.kind === "loading" || state.kind === "error" || state.kind === "binary") {
    const notice = { toolbar, short };
    return <View style={styles.root} onLayout={({ nativeEvent }) => setShort(nativeEvent.layout.height < 270)}>
      {state.kind === "loading" ? fileNotice(theme, "loading", t("loading"), undefined, notice) :
        state.kind === "binary" ? fileNotice(theme, "unsupported", t("binary"), undefined, notice) :
        fileNotice(theme, "error", state.message?.startsWith("ENOENT") ? t("fileMissing") :
          /^(?:EPERM|EACCES)/.test(state.message ?? "") ? t("fileDenied") : state.message ?? t("readError"),
          { label: t("retry"), press: () => setAttempt(n => n + 1) }, notice)}
    </View>;
  }
  return (
    <View style={styles.root}>
      {linked && <FileRequest target={linked} {...{ workspaceId, agentId, theme, layout }} close={() => setLinked(null)} />}
      {toolbar}
      {state.kind === "media" ? (
        <MediaPlayer key={`${state.fileVersion}:${state.attempt}`} path={target.path} type={state.type} size={state.size}
          fileVersion={state.fileVersion} theme={theme} retry={() => setAttempt(n => n + 1)} />
      ) : state.kind === "image" ? (
        <View key={target.requestId} style={[styles.body, { padding: 4 }]}>
          <FullImage
            image={{ type: "image", alt: "", url: target.path }}
            target={target}
            theme={theme}
            compact={layout.compact}
            openFile={openFile}
          />
        </View>
      ) : textView === "preview" && canPreviewHtml ? (
        <HtmlPreview html={state.content} theme={theme} localFileResolver={resolveMarkdownLink} onLocalFilePress={setLinked} />
      ) : textView === "preview" && canPreviewMarkdown ? (
        <ScrollView
          key={target.requestId}
          style={styles.body}
          contentContainerStyle={styles.markdownBody}
          showsVerticalScrollIndicator
        >
          <MarkdownText
            text={state.content}
            streaming={state.truncated}
            theme={theme}
            compact={layout.compact}
            selectable={layout.platform === "web" ? undefined : layout.platform !== "ios"}
            cacheKey={target.path}
            localFileResolver={resolveMarkdownLink}
            onLocalFilePress={setLinked}
          />
        </ScrollView>
      ) : (
        <View key={target.requestId} style={[styles.body, { padding: 4 }]}>
          <FileCodeBlock
            code={state.content}
            language={previewLanguage(target.path)}
            theme={theme}
            compact={layout.compact}
            virtualized
            highlightStart={target.lineStart}
            highlightEnd={target.lineEnd}
          />
        </View>
      )}
    </View>
  );
}

const noteSchema = z.string();

type PanelAction = "header" | "clear" | "cancel" | `edit:${string}`;

function editAction(comment?: ReviewComment): PanelAction {
  return comment ? `edit:${comment.id}` : "header";
}

export function ReviewPanel({ params: { agentId }, tab, theme, layout, getComposer }: PluginAgentPanelProps & {
  getComposer(): PluginComposer | undefined;
}) {
  const toast = useToast();
  const t = useReviewTranslation();
  const { comments, pending } = useReviewComments(agentId);
  const { busy, running, status, send } = useReviewSender(agentId);
  const saveFailed = useSyncExternalStore(subscribePersistence, () => hasSaveError(agentId));
  const [composer] = useComposers({ agentId });
  const [note, setNote] = useTabState(tab, noteSchema, "");
  const [editing, setEdit] = useState<{ original: ReviewComment; text: string; index: number } | null>(null);
  const returnFocus = useRef<PanelAction | null>(null);
  const [confirmClear, setConfirmClear] = useState<ReviewComment[] | null>(null);
  useEffect(() => {
    if (confirmClear && confirmClear !== comments) {
      setConfirmClear(null);
      toast.show(t("clearChanged"));
    }
  }, [comments, confirmClear, toast, t]);
  const conflict = editing ? editConflict(editing.original) : false;

  const hasContent = pending.length > 0 || note.trim().length > 0;
  const canSend = hasContent && !busy && !editing && !confirmClear && status === "ready";
  const title = pending.length ? `${t("review")} (${pending.length})` : t("title");
  const { setTitle, setModified } = tab;
  const dirty = Boolean((editing && editing.text !== editing.original.text) || note.trim());
  useEffect(() => { setTitle(title); }, [title, setTitle]);
  useEffect(() => { setModified(dirty); }, [dirty, setModified]);

  const { colors, fontSize } = theme;
  const touch = layout.compact || hasTouchInput(layout);
  const form = useMemo(() => commentForm(theme, touch), [theme, touch]);
  const personal = useMemo(() => outgoingColors(colors), [colors]);
  const content = fontSize?.content ?? 14;
  const [short, setShort] = useState(false);
  const [narrow, setNarrow] = useState(false);
  const muted = { color: readableInk(colors.foregroundMuted, colors.surface1), fontSize: fontSize?.sm ?? 12 };
  const button = { color: readableInk(colors.accent, colors.surface0), fontSize: fontSize?.base ?? 14, fontWeight: "500" } as const;
  const danger = { ...button, color: readableInk(colors.statusDanger, colors.surface0) };
  const action = { minHeight: touch ? 44 : 32, minWidth: 44, justifyContent: "center", alignItems: "center", flexShrink: 1 } as const;
  const stale = status !== "ready";
  const changeAction = { ...action, opacity: stale ? 0.5 : 1 };
  const row = { flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: 14, rowGap: 4 } as const;
  const input = { ...form.input, maxHeight: 160 };
  const quote = { borderLeftWidth: 2, borderLeftColor: colors.border, paddingLeft: 8, gap: 3 };

  // Actions can replace the focused button or move a saved draft to another
  // card. Only the requested control should reclaim focus after the update.
  function actionRef(key: PanelAction) {
    return (view: View | null) => {
      if (!view || returnFocus.current !== key) return;
      returnFocus.current = null;
      if (layout.platform === "web") view.focus();
    };
  }

  function finishEdit(comment?: ReviewComment) {
    returnFocus.current = editAction(comment);
    setEdit(null);
  }

  function cancelEdit() {
    if (!editing) return;
    finishEdit(comments.find(comment => comment.id === editing.original.id)
      ?? comments[Math.min(editing.index, comments.length - 1)]);
  }

  function saveEdit() {
    if (!editing?.text.trim() || readStatus(agentId) !== "ready") return;
    const saved = saveCommentEdit(editing.original, editing.text, conflict);
    if (saved) finishEdit(saved);
  }

  async function submit() {
    if (!canSend) return;
    if (await send(note)) setNote("");
  }

  async function insert() {
    if (!composer || !canSend) return;
    try {
      if (await insertReview(agentId, getComposer, note)) toast.show(t("inserted"));
      else toast.show(t("insertChanged"));
    } catch {
      toast.error(t("insertFailed"));
    }
  }

  function saveStatus(marked = false) {
    void persistAgentNow(agentId).then(() => {
      if (marked) toast.show(t("marked"), { variant: "success" });
    }).catch(() => toast.error(t("statusError")));
  }

  const showCardActions = !editing && !confirmClear;

  function renderCard(comment: ReviewComment, index: number, draft: typeof editing) {
    const sent = comment.status === "sent";
    const statusColor = sent ? muted.color : personal.ink;
    return (
      <View key={comment.id} style={{
        borderRadius: 10, backgroundColor: colors.surface1, borderColor: colors.border, borderWidth: 1,
        borderLeftWidth: 3, borderLeftColor: sent ? colors.border : personal.ink,
        paddingHorizontal: 12, paddingTop: showCardActions ? 2 : 12, paddingBottom: 12, gap: 8,
      }}>
        <View style={{ ...row, columnGap: narrow ? 0 : 14, justifyContent: "space-between", marginBottom: showCardActions ? -5 : 0 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1 }}>
            {!narrow && <Icon name={sent ? "Check" : "MessageSquare"} size={14} color={statusColor} />}
            <Text style={{ ...muted, color: statusColor, fontWeight: "600", flexShrink: 1 }}>{t(comment.status)}</Text>
          </View>
          {showCardActions && (
            <View style={{ ...row, columnGap: narrow ? 0 : 14 }}>
              <Pressable ref={actionRef(editAction(comment))} accessibilityRole="button" accessibilityLabel={t("edit")} style={action}
                onPress={() => setEdit({ original: comment, text: comment.text, index })}>
                {narrow ? <Icon name="Pencil" size={16} color={muted.color} /> : <Text style={button}>{t("edit")}</Text>}
              </Pressable>
              {sent ? (
                <Pressable accessibilityRole="button" accessibilityLabel={t("reopen")} style={changeAction} disabled={stale} onPress={() => {
                  if (readStatus(agentId) !== "ready") return;
                  returnFocus.current = editAction(comment);
                  reopenComment(comment);
                  saveStatus();
                }}>
                  {narrow ? <Icon name="RotateCcw" size={16} color={button.color} /> : <Text style={button}>{t("reopen")}</Text>}
                </Pressable>
              ) : (
                <Pressable accessibilityRole="button" accessibilityLabel={t("delete")} style={changeAction} disabled={stale}
                  onPress={() => {
                    if (readStatus(agentId) !== "ready") return;
                    returnFocus.current = editAction(comments[index + 1] ?? comments[index - 1]);
                    removeComment(comment);
                  }}>
                  {narrow ? <Icon name="Trash2" size={16} color={danger.color} /> : <Text style={danger}>{t("delete")}</Text>}
                </Pressable>
              )}
            </View>
          )}
        </View>
        {draft && conflict && <Text accessibilityRole="alert" style={danger}>{t("editConflict")}</Text>}
        {comment.codeAnchor ? (
          <View style={quote}>
            <Text style={muted}>{t("codeLine", { block: comment.codeAnchor.blockIndex + 1, line: comment.codeAnchor.lineIndex + 1 })}</Text>
            <Text style={{ ...muted, fontFamily: "monospace" }} numberOfLines={3}>{comment.codeAnchor.lineText}</Text>
          </View>
        ) : comment.target?.kind === "response" || comment.target?.kind === "image" ? (
          <Text style={muted}>{targetLabel(comment.target, t)}</Text>
        ) : (
          <View style={quote}>
            <Text style={{ ...muted, lineHeight: Math.round(muted.fontSize * 1.45) }} numberOfLines={4}>
              {comment.target ? targetLabel(comment.target, t) + " · " : ""}
              {shortenQuote(comment.target && "text" in comment.target ? comment.target.text : comment.paragraphText)}
            </Text>
          </View>
        )}
        {draft ? (
          <>
            <CommentInput
              value={draft.text}
              onChangeText={text => setEdit({ ...draft, text })}
              save={saveEdit}
              cancel={cancelEdit}
              style={input}
            />
            <View style={row}>
              <Pressable accessibilityRole="button" accessibilityLabel={t(conflict ? "saveAsNew" : "saveComment")}
                style={{ ...form.save, opacity: stale || !draft.text.trim() ? 0.5 : 1 }}
                disabled={stale || !draft.text.trim()} onPress={saveEdit}>
                <Text style={form.saveText}>{t(conflict ? "saveAsNew" : "save")}</Text>
              </Pressable>
              {!touch && <Shortcut action="save-comment" />}
              <Pressable accessibilityRole="button" style={form.cancel} onPress={cancelEdit}>
                <Text style={form.cancelText}>{t("cancel")}</Text>
              </Pressable>
            </View>
          </>
        ) : (
          <Text selectable style={{ color: colors.foreground, fontSize: content, lineHeight: Math.round(1.45 * content) }}>{comment.text}</Text>
        )}
      </View>
    );
  }

  // The host updates the tab on every keystroke. Keep the read-only rows
  // mounted and render only the editor with the current draft and handlers.
  const staticCards = useMemo(() => comments.map((comment, index) => renderCard(comment, index, null)),
    [comments, showCardActions, stale, agentId, t, toast, colors, fontSize, touch, narrow, layout.platform]);
  let cards = staticCards;
  if (editing) {
    const index = comments.findIndex(comment => comment.id === editing.original.id);
    // Keep a remotely deleted draft in its slot until the user decides.
    const card = renderCard(comments[index] ?? editing.original, index, editing);
    cards = staticCards.slice();
    if (index < 0) cards.splice(editing.index, 0, card);
    else cards[index] = card;
  }

  const [noteFocused, setNoteFocused] = useState(false);
  const panel = useRef<NativeScrollView>(null);
  const showNote = () => panel.current?.scrollToEnd({ animated: false });
  const panelScope = useActionScope("review-panel", { active: noteFocused && canSend });
  useActionHandler("send", submit, { scope: panelScope });

  // Keep the note mounted when the keyboard or a split pane reduces the
  // available height. Let the whole panel scroll before the cards disappear.
  return (
    <ScrollView ref={panel} onLayout={({ nativeEvent: { layout: { width, height } } }) => {
      setShort(height < (width < 360 ? 430 : 390));
      setNarrow(width < 284);
      if (noteFocused) showNote();
    }}
      style={{ flex: 1, backgroundColor: colors.surface0 }}
      contentContainerStyle={{ flexGrow: 1, width: "100%", maxWidth: 860, alignSelf: "center",
        paddingHorizontal: narrow ? 8 : layout.compact ? 12 : 20,
        paddingVertical: short ? 4 : layout.compact ? 12 : 20, gap: short ? 6 : 10 }}
      keyboardShouldPersistTaps="handled">
      <View ref={actionRef("header")} tabIndex={layout.platform === "web" ? -1 : undefined}
        style={{ ...row, justifyContent: "space-between" }}>
        <Text style={{ color: colors.foreground, fontSize: fontSize?.xl ?? 19, fontWeight: "600" }}>{title}</Text>
        {!confirmClear && !editing && !busy && (
          <View style={{ ...row, flexWrap: "nowrap", columnGap: narrow ? 6 : 14, flexShrink: 1 }}>
            {pending.length > 0 && (
              <Pressable accessibilityRole="button" disabled={stale} style={changeAction} hitSlop={6} onPress={() => {
                if (readStatus(agentId) !== "ready") return;
                returnFocus.current = editAction(pending[0]);
                markCommentsSent(pending);
                saveStatus(true);
              }}>
                <Text style={narrow ? { ...button, fontSize: muted.fontSize } : button}>{t("markAll")}</Text>
              </Pressable>
            )}
            {(comments.length > 0 || Boolean(note)) && (
              <Pressable ref={actionRef("clear")} accessibilityRole="button" disabled={stale} style={changeAction} hitSlop={6} onPress={() => {
                returnFocus.current = "cancel";
                setConfirmClear(comments);
              }}>
                <Text style={danger}>{t("clear")}</Text>
              </Pressable>
            )}
          </View>
        )}
      </View>
      {status === "failed" && (
        <View style={row}>
          <Text accessibilityRole="alert" style={{ ...danger, flexShrink: 1 }}>{t("readFailed")}</Text>
          <Pressable accessibilityRole="button" style={action} hitSlop={6} onPress={() => void retryRead()}>
            <Text style={button}>{t("retry")}</Text>
          </Pressable>
        </View>
      )}
      {saveFailed && <Text accessibilityRole="alert" style={danger}>{t("saveFailed")}</Text>}
      {confirmClear && (
        <View style={{ padding: 12, paddingBottom: 4, borderRadius: 10, borderWidth: 1,
          borderColor: withAlpha(danger.color, 0.35), backgroundColor: withAlpha(danger.color, 0.05), gap: 5 }}>
          <Text style={{ color: colors.foreground, fontSize: content, fontWeight: "500" }}>{t("confirmClear")}</Text>
          <View style={{ ...row, justifyContent: "flex-end", columnGap: 22 }}>
            <Pressable ref={actionRef("cancel")} accessibilityRole="button" style={action} hitSlop={6} onPress={() => {
              returnFocus.current = "clear";
              setConfirmClear(null);
            }}>
              <Text style={{ ...button, color: colors.foreground }}>{t("cancel")}</Text>
            </Pressable>
            <Pressable accessibilityRole="button" style={changeAction} hitSlop={6} disabled={stale} onPress={() => {
              if (readStatus(agentId) !== "ready") return;
              if (!clearAgent(agentId, confirmClear)) {
                setConfirmClear(null);
                toast.show(t("clearChanged"));
                return;
              }
              returnFocus.current = "header";
              setNote("");
              setConfirmClear(null);
              saveStatus();
            }}>
              <Text style={danger}>{t("deleteAll")}</Text>
            </Pressable>
          </View>
        </View>
      )}
      <ScrollView style={{ flexGrow: 1, flexShrink: 1, flexBasis: 0, minHeight: short && !editing ? 74 : 160 }}
        contentContainerStyle={{ gap: 10, flexGrow: 1 }} nestedScrollEnabled keyboardShouldPersistTaps="handled">
        {cards.length === 0 && status === "loading" && <Loading />}
        {cards.length === 0 && status === "ready" && (
          <View style={{ flexGrow: 1, paddingVertical: 20, paddingHorizontal: 10, gap: 8,
            alignItems: "center", justifyContent: "center" }}>
            <Icon name="MessageSquareQuote" size={26} color={personal.ink} />
            <Text style={{ color: colors.foreground, fontSize: content, textAlign: "center", fontWeight: "600" }}>{t("empty")}</Text>
            <Text style={{ ...muted, fontSize: content, lineHeight: Math.round(content * 1.45), maxWidth: 340, textAlign: "center" }}>
              {t(hasTouchInput(layout) ? "touchHint" : "desktopHint")}
            </Text>
          </View>
        )}
        {cards}
      </ScrollView>
      {!editing && !confirmClear && (
        <View style={{ borderTopWidth: 1, borderTopColor: colors.border, paddingTop: short ? 6 : 10, gap: short ? 6 : 8 }}>
          <TextInput value={note} onChangeText={setNote} placeholder={t("note")} accessibilityLabel={t("note")}
            placeholderTextColor={form.placeholder}
            onFocus={() => { setNoteFocused(true); showNote(); }} onBlur={() => setNoteFocused(false)}
            editable={!busy} multiline style={short ? { ...input, minHeight: 44, height: 44 } : input} />
          <View style={{ ...row, flexWrap: "nowrap", justifyContent: "flex-end" }}>
            {composer && hasContent && (
              <Pressable accessibilityRole="button" accessibilityLabel={t("insert")} style={{ ...action, opacity: canSend ? 1 : 0.5 }}
                hitSlop={6} disabled={!canSend} onPress={insert}>
                {narrow ? <Icon name="MessageSquarePlus" size={17} color={button.color} /> : <Text style={button}>{t("insert")}</Text>}
              </Pressable>
            )}
            {!touch && <Shortcut action="send" />}
            <Pressable accessibilityRole="button" disabled={!canSend} onPress={submit}
              style={{ ...form.save, opacity: canSend ? 1 : 0.5, paddingHorizontal: 16 }}>
              <Text style={form.saveText}>
                {busy ? "…" : t(running ? "queue" : "send")}
              </Text>
            </Pressable>
          </View>
        </View>
      )}
    </ScrollView>
  );
}

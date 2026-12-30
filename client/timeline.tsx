import { outgoingColors, readableInk, withAlpha } from "./colors";
import { targetLabel, useReviewTranslation } from "./translations";
import type { PluginClientContext, PluginHostProps, PluginTimelineItemProps } from "@getpaseo/plugin/client";
import type { PluginCleanup, PluginTheme } from "@getpaseo/plugin";
import {
  Icon,
  Markdown,
  Modal,
  Shortcut,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useAgent, useWorkspaceLayout } from "@getpaseo/plugin/client";
import { useUserImageLoader } from "./use-user-images";
import { reviewPromptKey } from "../shared/history";
import { useHistorySource } from "./use-history-source";
import { classifyLocalFileLink, compactQuotedImages, type LocalFileTarget } from "../shared/markdown-parse";
import { CommentInput, commentForm } from "./comment-input";
import { useActivityMargins } from "./card-spacing";
import { TimelinePeer, agentMessageSchema, LocalReport } from "./agent-message";
import { MessageDisclosure, timestampLabel, useMessageDisclosure, type MessageCardProps } from "./message-disclosure";
import { FileRequest } from "./panel";
import { useCopy } from "./use-copy";
import { useReviewAgent, useReviewMatches, useReviewReadStatus } from "./use-review";
import { readStatus, retryRead } from "./review-sync";
import {
  getTurnFinalCardPosition,
  getTimelineGallery,
  reviewFragmentRole,
  getTurnFinalCardText,
  matchesFinalText,
  mountTurnFinalFragment,
  retainTurnIndex,
  retainTimelineUser,
  subscribeTurnIndex,
  subscribeTimelineGallery,
  subscribeTurnFinalFragments,
  turnFinalScopeKey,
  turnFinalFragmentVersion,
  turnIndexVersion,
  updateTurnAgentStatus,
} from "./turn-final-store";
import { z } from "zod";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode, type Ref, type RefObject } from "react";
import { Platform, Pressable, ScrollView, StyleSheet, Text, View, type StyleProp, type TextInputProps, type TextStyle, type ViewStyle } from "react-native";
import {
  reviewItemSchema,
  sentReviewSchema,
  userMessageCardSchema,
  type UserImageResult,
  userMessageHasHostAttachments,
  locateReviewComment,
  type CommentAnchor,
  sameCodeLineAnchor,
  sameReviewTarget,
  shortenQuote,
  type ReviewTarget,
  looksLikeSentReview,
  parseCodeReviewQuote,
  parseReviewMessage,
  type ReviewComment,
  type CodeLineAnchor,
  type ReviewItemData,
  type SentReviewData,
  type UserMessageCardData,
} from "../shared/review";
import {
  addComment,
  createCommentDraft,
  finishStreamingComments,
  getCommentsForAgent,
  getCommentsForSource,
  subscribe as subscribeComments,
  relocateComment,
  removeComment,
  reopenComment,
  subscribeCommentsForSource,
  editConflict,
  saveCommentEdit,
} from "./review-store";
import { compileMarkdown, completedSourceKey, type CompiledMarkdown } from "./markdown-compile";
import { singleLineTokens } from "./markdown-line";
import { buildReadingPlan, hasReadingHeading, type ReaderSections, type ReadingRow } from "./reading-sections";
import { useReading, type CommentLayouts } from "./reading";
import { MarkdownText, renderReviewLine } from "./markdown";
import { HtmlPreviewButton, isHtmlDocument } from "./html-preview";
import { retainUserImages } from "./user-image-store";
import { subscribeTimelineUsers, timelineUser } from "./timeline-users";
import { UserImageAttachments } from "./user-image-attachments";
import { centerEditor, hasTouchInput, messageCardSpacing } from "./web";
import { createStableParagraphs, locateDraft } from "./paragraph-stream";
import { createStreamingTextCoalescer } from "./stream-text";
import { HostCardController } from "./host-card-controller";
import type { HostCardAnchorRef, WideFrameLease } from "./host-cards";
import { isReviewTargetAtPath } from "../shared/review-target";
import { finalCardHoverStore } from "./final-card-hover";
import { ToolSummary } from "./tool-summary";
import { gallerySource, type TimelineGallery } from "./timeline-gallery";
import { GAP, markerHeight, stageMarker, updateGallerySpacing } from "./native-gallery-spacing";
import { trackGalleryRow } from "./native-gallery-tools";

/** Data for the dotted compaction divider replacing the host's hairline. */
const compactionDividerSchema = z.object({
  status: z.enum(["loading", "completed"]),
  trigger: z.string().nullable(),
  preTokens: z.number().nullable(),
});

type CompactionDividerData = z.output<typeof compactionDividerSchema>;

type EditingTarget = CommentAnchor & {
  galleryId?: string;
  /** When set, the editor updates an existing comment instead of adding one. */
  original?: ReviewComment;
};
type EditorButton = RefObject<View | null>;
type EditorRequest = EditingTarget & { draft: string; trigger?: EditorButton };

type CodeLineComment = ReviewComment & { codeAnchor: CodeLineAnchor };
const NO_COMMENTS: ReviewComment[] = [];
type CommentGroups = {
  byParagraph: Map<number, ReviewComment[]>;
  responseComments: ReviewComment[];
  unattachedComments: ReviewComment[];
};
const NO_GROUPS: CommentGroups = { byParagraph: new Map(), responseComments: NO_COMMENTS, unattachedComments: NO_COMMENTS };

function useMessageComments(agentId: string, data: ReviewItemData, sourceKey: string, gallery?: TimelineGallery) {
  const owner = gallery?.owner.id === data.messageId;
  const subscribeToSource = useCallback(
    (listener: () => void) => owner ? subscribeComments(agentId, listener)
      : subscribeCommentsForSource(agentId, data.messageId, sourceKey, listener),
    [agentId, data.messageId, sourceKey, owner],
  );
  const getSourceSnapshot = useCallback(
    () => owner ? getCommentsForAgent(agentId) : getCommentsForSource(agentId, data.messageId, sourceKey),
    [agentId, data.messageId, sourceKey, owner],
  );
  const comments = useSyncExternalStore(subscribeToSource, getSourceSnapshot, getSourceSnapshot);
  return useMemo(() => !gallery ? comments : owner
    ? comments.filter(comment => comment.messageId && gallery.byId.has(comment.messageId))
    : NO_COMMENTS, [comments, gallery, owner]);
}

function useTimelineGallery(scope: string, id: string | null, text: string, paragraphs: string[], refs: Map<string, string>,
  platform: PluginHostProps["layout"]["platform"]) {
  // The host can leave the last photo streaming until the next activity.
  // Only the text actually displayed can match the timeline's snapshot.
  const source = useMemo(() => {
    const row = id ? gallerySource(id, text, paragraphs, refs) : undefined;
    if (row && (platform === "ios" || platform === "web")) row.virtualized = platform;
    return row;
  }, [id, text, paragraphs, refs, platform]);
  const subscribe = useCallback((listener: () => void) =>
    source ? subscribeTimelineGallery(scope, source, listener) : () => {}, [scope, source]);
  const read = useCallback(() => source && getTimelineGallery(scope, source), [scope, source]);
  return useSyncExternalStore(subscribe, read, read);
}

let nextMessageSourceKey = 1;

type LiveHostCardAnchorRef = HostCardAnchorRef & {
  attach(node: View | null): void;
};

function createLiveHostCardAnchorRef(): LiveHostCardAnchorRef {
  let current: View | null = null;
  const listeners = new Set<(anchor: unknown) => void>();
  return {
    get current() {
      return current;
    },
    attach(node) {
      if (current === node) return;
      current = node;
      for (const listener of listeners) listener(node);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** Bounds streaming reparse frequency while returning the final snapshot synchronously. */
function useCoalescedStreamingText(text: string, phase: ReviewItemData["phase"]): string {
  const [coalesced, setCoalesced] = useState(text);
  const coalescer = useRef<ReturnType<typeof createStreamingTextCoalescer> | null>(null);
  useEffect(() => {
    const active = createStreamingTextCoalescer({ publish: setCoalesced });
    coalescer.current = active;
    return () => active.dispose();
  }, []);
  useEffect(() => {
    coalescer.current?.update(text, phase === "complete");
  }, [text, phase]);
  return phase === "complete" ? text : coalesced;
}

// Native refs exist only while this slice is mounted. A number identifies a
// paragraph, a string identifies the actual comment card (including replies
// whose original paragraph has moved).
type Anchors = Map<string | number, View | Text>;
function anchor(layouts: CommentLayouts | Anchors | undefined, id: number | string) {
  if (layouts instanceof Map) return (view: Text | View | null) => {
    if (view) layouts.set(id, view);
    else layouts.delete(id);
  };
}

function CommentCard({
  comment,
  theme,
  targetLabel,
  commentLayouts,
  onEdit,
  onRemove,
}: {
  comment: ReviewComment;
  theme: PluginTheme;
  targetLabel?: string;
  commentLayouts?: CommentLayouts | Anchors;
  onEdit(trigger: EditorButton): void;
  onRemove(comment: ReviewComment): void;
}) {
  const t = useReviewTranslation();
  const editButton = useRef<View>(null);
  const layouts = commentLayouts instanceof Map ? undefined : commentLayouts;
  useLayoutEffect(() => layouts?.attach(comment.id), [layouts, comment.id]);
  const sent = comment.status === "sent";
  const stale = useReviewReadStatus(sent ? undefined : comment.agentId) !== "ready";
  const styles = useMemo(() => {
    const { colors, fontSize } = theme;
    const { background, ink } = outgoingColors(colors);
    const surface = sent ? colors.surface1 : background;
    const muted = readableInk(colors.foregroundMuted, surface);
    const size = fontSize?.content ?? 14;
    return {
      card: {
        borderRadius: 8,
        backgroundColor: surface,
        borderColor: theme.colors.border,
        borderWidth: 1,
        borderLeftWidth: 3,
        borderLeftColor: sent ? colors.border : ink,
        marginHorizontal: 4,
        marginVertical: 4,
        paddingHorizontal: 10,
        paddingBottom: 10,
      } as const,
      header: { flexDirection: "row", alignItems: "center", gap: 6, marginRight: -8 } as const,
      status: { color: sent ? muted : ink, fontSize: fontSize?.sm ?? 12, fontWeight: "600", flex: 1 } as const,
      target: { color: muted, fontSize: fontSize?.sm ?? 12, marginBottom: 4 },
      text: { color: sent ? muted : colors.foreground, fontSize: size, lineHeight: Math.round(size * 1.45) },
      action: { width: 44, height: 44, borderRadius: 8, alignItems: "center", justifyContent: "center" } as const,
      edit: muted, remove: readableInk(colors.statusDanger, surface),
    };
  }, [theme, sent]);
  const status = sent ? t("sent") : t("pending");
  return (
    <View ref={anchor(commentLayouts, comment.id)} style={styles.card}>
      {layouts && <View pointerEvents="none" aria-hidden style={StyleSheet.absoluteFill}
        onLayout={({ nativeEvent: { layout } }) =>
          layouts.measure(comment.id, layout.height + 2 * (styles.card.marginVertical + styles.card.borderWidth))} />}
      <View style={styles.header}>
        <Icon name={sent ? "Check" : "MessageSquare"} size={14} color={styles.status.color} />
        <Text style={styles.status} accessibilityLabel={t("yourComment") + " · " + status}>{status}</Text>
        <Pressable ref={editButton} accessibilityRole="button" accessibilityLabel={t("editComment")} onPress={() => onEdit(editButton)}
          style={({ pressed }) => [styles.action, pressed && { backgroundColor: theme.colors.border }]}>
          <Icon name="Pencil" size={16} color={styles.edit} />
        </Pressable>
        {!sent && (
          <Pressable accessibilityRole="button" accessibilityLabel={t("deleteComment")} disabled={stale}
            onPress={() => { if (readStatus(comment.agentId) === "ready") onRemove(comment); }}
            style={({ pressed }) => [styles.action, stale && { opacity: 0.5 }, pressed && { backgroundColor: theme.colors.border }]}>
            <Icon name="Trash2" size={16} color={styles.remove} />
          </Pressable>
        )}
      </View>
      {targetLabel && <Text style={styles.target}>{targetLabel}</Text>}
      <Text style={styles.text}>{comment.text}</Text>
    </View>
  );
}

type ParagraphProps = {
  paragraph: string;
  reading?: ReadingRow;
  onToggleSection?: (id: number) => void;
  commentLayouts?: CommentLayouts | Anchors;
  gallery?: TimelineGallery;
  index: number;
  messageId: string | null;
  phase: ReviewItemData["phase"];
  sourceKey: string;
  theme: PluginTheme;
  compact: boolean;
  platform: string;
  refs: Map<string, string>;
  workspaceRoot: string | null;
  comments: ReviewComment[];
  editing: EditingTarget | null;
  editorNode: ReactNode;
  onBlocked(): void;
  onRemove(comment: ReviewComment): void;
  onSetEditing(next: EditorRequest): void;
  onCommentPress(anchor: CommentAnchor, event?: unknown, explicit?: boolean): void;
  onLocalFilePress(target: LocalFileTarget): void;
};

const ReviewParagraph = memo(function ReviewParagraph(props: ParagraphProps) {
  const { paragraph, reading, gallery, index, messageId, phase, sourceKey, theme, compact, platform, refs, workspaceRoot } = props;
  const hidden = reading?.every(block => block === "hidden");
  const skip = hidden || (gallery && gallery.owner.id !== messageId);
  const key = phase === "complete" ? `${messageId ?? sourceKey}:${index}` : undefined;
  const compiled = useMemo(() => skip ? undefined : compileMarkdown(paragraph, refs, key), [skip, paragraph, refs, key]);
  if (hidden) return null;
  if (compiled && !reading?.[0] && !props.editing && !props.comments.length) {
    const tokens = singleLineTokens(compiled);
    if (tokens) return renderReviewLine({
      tokens, theme, refs, selectable: platform === "web" ? undefined : platform !== "ios",
      localFileResolver: (url, options) => classifyLocalFileLink(url, { workspaceRoot, ...options }),
      onLocalFilePress: props.onLocalFilePress,
    }, compact, (event?: unknown) => props.onCommentPress({ paragraphIndex: index, paragraphText: paragraph }, event),
    anchor(props.commentLayouts, index));
  }
  return <ParagraphWithBlocks {...props} compiled={compiled} />;
});

function ParagraphWithBlocks({
  compiled,
  paragraph,
  reading,
  onToggleSection,
  commentLayouts,
  gallery,
  index,
  messageId,
  phase,
  theme,
  compact,
  platform,
  refs,
  workspaceRoot,
  comments,
  editing,
  editorNode,
  onBlocked,
  onRemove,
  onSetEditing,
  onCommentPress,
  onLocalFilePress,
}: ParagraphProps & { compiled?: CompiledMarkdown }) {
  const t = useReviewTranslation();
  // The message renderer has already resolved and grouped all anchors.
  const anchored = comments.length ? comments.filter(comment => comment.itemIndex == null && !comment.codeAnchor && !comment.target) : NO_COMMENTS;
  const commentsByCodeBlock = useMemo(() => {
    if (!comments.length) return;
    const grouped = new Map<number, CodeLineComment[]>();
    for (const comment of comments) {
      if (!comment.codeAnchor) continue;
      const bucket = grouped.get(comment.codeAnchor.blockIndex) ?? [];
      bucket.push(comment as CodeLineComment);
      grouped.set(comment.codeAnchor.blockIndex, bucket);
    }
    return grouped;
  }, [comments]);
  const itemEditing = editing?.itemIndex !== null && editing?.itemIndex !== undefined;
  const codeEditing = editing?.codeAnchor !== null && editing?.codeAnchor !== undefined;
  const resolvedTargets = useMemo(() => comments.flatMap(comment =>
    comment.target ? [{ comment, target: comment.target }] : [],
  ), [comments]);
  const activeTarget = editing?.target;
  const targetExtras = (path: number[]): ReactNode => {
    const field = activeTarget && isReviewTargetAtPath(activeTarget, path) ? editorNode : null;
    // On compact web the live chat keeps following the bottom. Avoid pushing
    // the editor behind the header when the tool rows below it are expanded.
    const editorLast = platform === "web" && compact && gallery?.tools;
    return (
      <>
        {!editorLast && field}
        {resolvedTargets.filter(entry => isReviewTargetAtPath(entry.target, path)).map(({ comment, target }) => (
          <CommentCard key={comment.id} comment={comment} theme={theme} targetLabel={targetLabel(target, t, gallery?.byId.get(comment.messageId ?? "")?.offset)}
            commentLayouts={commentLayouts}
            onEdit={trigger => onSetEditing({ paragraphIndex: index, paragraphText: gallery ? comment.paragraphText : paragraph, target, draft: comment.text, original: comment, trigger })}
            onRemove={onRemove} />
        ))}
        {editorLast && field}
      </>
    );
  };
  const openTargetEditor = (target: ReviewTarget, event?: unknown, explicit = false): void => {
    onCommentPress({ paragraphIndex: index, paragraphText: paragraph, target }, event, explicit);
  };
  const openParagraphEditor = (): void => {
    onSetEditing({ paragraphIndex: index, paragraphText: paragraph, draft: "" });
  };
  const pressParagraph = (event?: unknown) =>
    onCommentPress({ paragraphIndex: index, paragraphText: paragraph }, event);
  const listExtras = (itemIndex: number): ReactNode => (
    <>
      {editing?.itemIndex === itemIndex ? editorNode : null}
      {comments.filter(comment => comment.itemIndex === itemIndex).map((comment) => (
        <CommentCard
          key={comment.id}
          commentLayouts={commentLayouts}
          comment={comment}
          theme={theme}
          onEdit={trigger =>
            onSetEditing({
              trigger,
              paragraphIndex: index,
              itemIndex,
              paragraphText: comment.paragraphText,
              draft: comment.text,
              original: comment,
            })
          }
          onRemove={onRemove}
        />
      ))}
    </>
  );
  const openCodeLineEditor = (anchor: CodeLineAnchor, event?: unknown): void => {
    onCommentPress({ paragraphIndex: index, paragraphText: paragraph, codeAnchor: anchor }, event);
  };
  const codeExtras = (blockIndex: number): ReactNode => {
    const blockComments = commentsByCodeBlock && commentsByCodeBlock.get(blockIndex);
    const editorHere = editing?.codeAnchor?.blockIndex === blockIndex;
    if (!editorHere && !blockComments?.length) return null;
    return (
      <View style={{ gap: 4, marginTop: 2 }}>
        {editorHere ? editorNode : null}
        {blockComments?.map((comment) => (
          <CommentCard
            key={comment.id}
            commentLayouts={commentLayouts}
            comment={comment}
            theme={theme}
            targetLabel={t("line", { line: comment.codeAnchor.lineIndex + 1 })}
            onEdit={trigger =>
              onSetEditing({
                trigger,
                paragraphIndex: index,
                paragraphText: comment.paragraphText,
                codeAnchor: comment.codeAnchor,
                draft: comment.text,
                original: comment,
              })
            }
            onRemove={onRemove}
          />
        ))}
      </View>
    );
  };
  const annotatedCodeLines = (blockIndex: number): ReadonlySet<number> => {
    const lines = new Set(
      (commentsByCodeBlock?.get(blockIndex) ?? [])
        .map((comment) => comment.codeAnchor.lineIndex),
    );
    if (editing?.codeAnchor?.blockIndex === blockIndex) lines.add(editing.codeAnchor.lineIndex);
    return lines;
  };
  const markdown = gallery && gallery.owner.id !== messageId ? targetExtras([0]) : (
    <MarkdownText
      imageNotes={activeTarget?.kind === "image" || resolvedTargets.length ? (path, offset) => {
        const imageAt = (id: string | null | undefined, index: number) =>
          (gallery?.byId.get(id ?? "")?.offset ?? 0) + index - offset;
        const notes = new Set<number>();
        for (const { comment, target } of resolvedTargets) {
          if (comment.status === "pending" && target.kind === "image" && isReviewTargetAtPath(target, path)) {
            notes.add(imageAt(comment.messageId, target.imageIndex));
          }
        }
        const activeImage = activeTarget?.kind === "image" && isReviewTargetAtPath(activeTarget, path)
          ? imageAt(editing?.galleryId ?? editing?.original?.messageId ?? messageId, activeTarget.imageIndex) : undefined;
        return { activeImage, notes };
      } : undefined}
      gallery={gallery && { images: gallery.images, position: gallery.position, comment: selected => {
        const anchor = gallery.anchor(selected);
        if (anchor) onSetEditing({ ...anchor, draft: "" });
      } }}
      text={paragraph}
      streaming={phase !== "complete"}
      reading={reading}
      onToggleSection={onToggleSection}
      compiled={compiled}
      theme={theme}
      compact={compact}
      refs={refs}
      selectable={platform === "web" ? undefined : platform !== "ios"}
      onChunkPress={platform === "web" && !compact ? undefined : pressParagraph}
      onCommentRequest={openParagraphEditor}
      onCodeLinePress={openCodeLineEditor}
      codeBlockExtras={commentsByCodeBlock || codeEditing ? codeExtras : undefined}
      annotatedCodeLines={commentsByCodeBlock || codeEditing ? annotatedCodeLines : undefined}
      localFileResolver={(url, options) => classifyLocalFileLink(url, { workspaceRoot, ...options })}
      onLocalFilePress={onLocalFilePress}
      onListItemPress={(itemIndex, itemText, event) =>
        onCommentPress({ paragraphIndex: index, paragraphText: itemText, itemIndex }, event)}
      listItemExtras={comments.length || itemEditing ? listExtras : undefined}
      onTargetPress={openTargetEditor}
      targetExtras={resolvedTargets.length || activeTarget ? targetExtras : undefined}
      editingPath={activeTarget && activeTarget.kind !== "response" ? activeTarget.path : undefined}
      onBlocked={onBlocked}
      annotatedTargets={resolvedTargets.length || activeTarget
        ? [...resolvedTargets.map(entry => entry.target), ...(activeTarget ? [activeTarget] : [])] : undefined}
    />
  );

  return (
    <View ref={anchor(commentLayouts, index)} style={{ gap: 4, marginTop: 2 }}>
      {platform === "web" ? (
        <Pressable
          style={{ cursor: "text", userSelect: "text" } as object}
          onPress={pressParagraph}
        >
          {markdown}
        </Pressable>
      ) : (
        <View>{markdown}</View>
      )}
      {editing && !itemEditing && !codeEditing && !activeTarget ? editorNode : null}
      {(!reading || reading.some(block => block === null || (block !== "hidden" && block.open))) && anchored.map((comment) => (
        <CommentCard
          key={comment.id}
          commentLayouts={commentLayouts}
          comment={comment}
          theme={theme}
          onEdit={trigger =>
            onSetEditing({
              trigger,
              paragraphIndex: index,
              paragraphText: comment.paragraphText,
              draft: comment.text,
              original: comment,
            })
          }
          onRemove={onRemove}
        />
      ))}
    </View>
  );
}

/** Dotted-line divider for compaction markers (replaces the host hairline). */
const NATIVE_COMPACTION_DOTS = "● ".repeat(160);

function CompactionRule({
  platform,
  theme,
}: {
  platform: "web" | "native";
  theme: PluginTheme;
}) {
  if (platform === "web") {
    return (
      <View
        style={{
          flex: 1,
          borderBottomWidth: 4,
          borderBottomColor: theme.colors.border,
          borderStyle: "dotted",
        }}
      />
    );
  }

  return (
    <Text
      accessible={false}
      numberOfLines={1}
      ellipsizeMode="clip"
      style={{
        flex: 1,
        height: 9,
        overflow: "hidden",
        color: theme.colors.border,
        fontSize: 9,
        lineHeight: 9,
        letterSpacing: 2,
      }}
    >
      {NATIVE_COMPACTION_DOTS}
    </Text>
  );
}

function CompactionDivider({
  host,
  agentId,
  item,
  theme,
  layout,
}: PluginTimelineItemProps<CompactionDividerData>) {
  const styles = useMemo(
    () => ({
      root: {
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        paddingVertical: 14,
      } as const,
      label: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 } as const,
    }),
    [theme],
  );
  const t = useReviewTranslation();
  const label =
    item.data.status === "loading" ? t("compacting") : t("compacted");
  const rulePlatform = layout.platform === "web" ? "web" : "native";
  const divider = useRef<View>(null);
  const completed = item.data.status === "completed";
  useLayoutEffect(() => {
    if (completed && layout.platform === "ios") {
      return trackGalleryRow(divider.current, { scope: turnFinalScopeKey(host.id, agentId), id: null, kind: "compaction" });
    }
  }, [completed, layout.platform, host.id, agentId]);
  return (
    <View testID="inline-review-root" style={styles.root} ref={divider}>
      <CompactionRule platform={rulePlatform} theme={theme} />
      <Icon name="Link" size={12} color={theme.colors.foregroundMuted} />
      <Text testID={completed ? "inline-review-compaction-complete" : undefined} style={styles.label}>{label}</Text>
      <CompactionRule platform={rulePlatform} theme={theme} />
    </View>
  );
}

// The native list estimates at most 480pt for a new plugin row. Measure
// the full card inside that footprint until finality, the full layout and
// the Sections choice have settled. Never wait on a missing layout event.
function IOSReadingFrame({ rootRef, children }: { rootRef: Ref<View>; children: ReactNode }) {
  const [measuring, setMeasuring] = useState(true);
  useLayoutEffect(() => {
    let remaining = 3;
    let frame: number;
    const advance = () => {
      if (--remaining) frame = requestAnimationFrame(advance);
      else setMeasuring(false);
    };
    frame = requestAnimationFrame(advance);
    return () => cancelAnimationFrame(frame);
  }, []);
  return <View ref={rootRef} style={measuring ? { maxHeight: 480 - GAP, overflow: "hidden" } : undefined}>
    {children}
  </View>;
}

/** Keeps hover subscriptions inside the controls so markdown never rerenders. */
const FinalCardShell = memo(function FinalCardShell({
  children,
  footer,
  measureOnMount,
  rootRef,
  style,
  timestamp,
  text,
  theme,
  platform,
  hoverKey,
  compact,
}: {
  children: ReactNode;
  footer?: ReactNode;
  measureOnMount: boolean;
  rootRef: Ref<View>;
  style: StyleProp<ViewStyle>;
  timestamp: Date;
  text: string | null;
  theme: PluginTheme;
  platform: PluginHostProps["layout"]["platform"];
  compact: boolean;
  hoverKey: string | null;
}) {
  // Keep the text under the card in Fabric. Otherwise moving a list
  // container can recreate every flattened paragraph in the buffer.
  const card = (
    <View
      ref={measureOnMount ? undefined : rootRef}
      testID="inline-review-root"
      collapsable={platform === "ios" ? false : undefined}
      style={style}
      onPointerMove={hoverKey !== null && platform === "web"
        ? () => finalCardHoverStore.show(hoverKey)
        : undefined}
      onPointerLeave={hoverKey !== null && platform === "web"
        ? () => finalCardHoverStore.hide(hoverKey)
        : undefined}
    >
      {children}
      {text !== null && hoverKey !== null ? (
        <FinalCardControls
          timestamp={timestamp}
          text={text}
          footer={footer}
          theme={theme}
          platform={platform}
          hoverKey={hoverKey}
          compact={compact}
        />
      ) : null}
    </View>
  );
  return measureOnMount ? <IOSReadingFrame rootRef={rootRef}>{card}</IOSReadingFrame> : card;
});

export const FinalCardControls = memo(function FinalCardControls({
  timestamp,
  text,
  footer,
  theme,
  platform,
  hoverKey,
  compact,
}: {
  timestamp: Date;
  text: string;
  footer?: ReactNode;
  theme: PluginTheme;
  platform: PluginHostProps["layout"]["platform"];
  compact: boolean;
  /** Only the native chat has shared hover state across multiple slices. */
  hoverKey?: string;
}) {
  const t = useReviewTranslation();
  const subscribeHover = useCallback(
    (listener: () => void) => hoverKey ? finalCardHoverStore.subscribe(hoverKey, listener) : () => {},
    [hoverKey],
  );
  const hovered = useSyncExternalStore(
    subscribeHover,
    () => !!hoverKey && finalCardHoverStore.isHovered(hoverKey),
    () => false,
  );
  const [focused, setFocused] = useState(false);
  const { copied, copy } = useCopy(text);
  const [selection, setSelection] = useState<string | null>(null);
  const selectButton = useRef<View>(null);
  const touch = compact || hasTouchInput({ platform, compact });
  const controlsVisible = !hoverKey || touch || hovered || focused || copied || selection !== null;
  const muted = readableInk(theme.colors.foregroundMuted, theme.colors.surface1);
  const action = { minWidth: touch ? 44 : 28, minHeight: touch ? (hoverKey ? 36 : 44) : 26,
    alignItems: "center", justifyContent: "center" } as const;
  const hit = touch ? { top: 4, bottom: 4, left: 0, right: 0 } : 3;
  const edge = { position: "absolute", right: touch ? 0 : 7, bottom: 1, zIndex: 3 } as const;
  const buttons = (
    <View
      style={{
        ...(hoverKey && !footer && edge),
        flexDirection: "row",
        alignItems: "center",
        gap: touch ? 0 : 6,
        opacity: controlsVisible ? 1 : 0,
      }}
    >
      <Text style={{ color: muted, fontSize: theme.fontSize?.sm ?? 11, marginRight: touch ? 3 : 0 }}>
        {Number.isFinite(timestamp.getTime()) ? timestampLabel(timestamp) : ""}
      </Text>
      <Pressable
        ref={selectButton}
        accessibilityRole="button"
        accessibilityLabel={t("selectText")}
        hitSlop={hit}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onPress={() => setSelection(text)}
        style={action}
      >
        <Icon name="TextSelect" size={touch ? 17 : 15} color={muted} />
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("copyAgent")}
        hitSlop={hit}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onPress={() => void copy()}
        style={action}
      >
        <Icon
          name={copied ? "Check" : "Copy"}
          size={touch ? 16 : 14}
          color={copied ? readableInk(theme.colors.accent, theme.colors.surface1) : muted}
        />
      </Pressable>
      {/* Keep the original text stable while the user adjusts the native selection. */}
      {selection !== null && (
        <Modal title={t("selectText")} open onOpenChange={open => {
          if (open) return;
          setSelection(null);
          if (platform === "web") selectButton.current?.focus();
        }}>
          <Modal.Content contentContainerStyle={{ padding: compact ? 16 : 24, gap: 12 }}>
            {touch && (
              <Text style={{ color: readableInk(theme.colors.foregroundMuted, theme.colors.surface0), fontSize: theme.fontSize?.base ?? 14 }}>
                {t("selectionHint")}
              </Text>
            )}
            <Markdown>{selection}</Markdown>
          </Modal.Content>
        </Modal>
      )}
    </View>
  );
  // The clock can grow with the text size or include AM/PM. Share the
  // available width with the reading action, which stays visible on hover out.
  if (!footer) return buttons;
  return <View pointerEvents="box-none" style={{ ...edge, left: messageCardSpacing({ platform, compact }).padding,
    flexDirection: "row", alignItems: "center", gap: 6, minHeight: 28 }}>
    <View style={{ flex: 1, minWidth: 0, alignItems: "flex-start" }}>{footer}</View>
    {buttons}
  </View>;
});

/**
 * Native equivalent of the desktop user-message card. Web keeps Paseo's host
 * row so its image rail and edit/copy controls remain available; iOS and
 * Android need a React Native renderer because there is no DOM styling pass.
 */
function UserMessageCard({
  item,
  timestamp,
  theme,
  layout,
  host,
  agentId,
}: PluginTimelineItemProps<UserMessageCardData>) {
  const t = useReviewTranslation();
  const loadImages = useUserImageLoader();
  const provider = useAgent(agentId, agent => agent.provider);
  const getTimeline = useHistorySource(agentId);
  const scope = turnFinalScopeKey(host.id, agentId);
  const { messageId, clientMessageId, text } = item.data;
  const time = timestamp.getTime();
  useLayoutEffect(() => {
    return retainTurnIndex(scope, getTimeline());
  }, [getTimeline, scope]);
  useLayoutEffect(() => retainTimelineUser(scope, clientMessageId ?? messageId, time),
    [scope, clientMessageId, messageId, time]);
  const subscribe = useCallback((listener: () => void) => subscribeTimelineUsers(scope, listener), [scope]);
  const read = useCallback(() => timelineUser(scope, clientMessageId ?? messageId, text, time),
    [scope, clientMessageId, messageId, text, time]);
  const user = useSyncExternalStore(subscribe, read, read);
  const [media, setMedia] = useState<{ identity: typeof user; result: UserImageResult } | null>(null);
  useEffect(() => {
    // Only old Codex rows need session recovery. All providers use the public images first.
    if (provider !== "codex" || !user || user.images?.length) return;
    return retainUserImages(host.id, { agentId, messageId: user.messageId, text, timestamp: user.timestamp },
      loadImages, result => setMedia({ identity: user, result }));
  }, [provider, host.id, agentId, user, text, loadImages]);
  const images = user?.images?.length ? user.images : media && media.identity === user ? media.result.images : [];
  const hasText = Boolean(text.trim());
  const { copied, copy } = useCopy(item.data.text);
  const { ink, muted, background } = useMemo(() => outgoingColors(theme.colors), [theme.colors]);
  const spacing = messageCardSpacing(layout);
  const { marginTop, marginBottom } = useActivityMargins(
    layout, scope, "user", messageId ?? clientMessageId ?? null, timestamp,
  );
  const styles = useMemo(
    () => ({
      // Widen the available row, leaving the bubble free to fit a short prompt.
      row: { marginHorizontal: spacing.margin, marginTop, marginBottom },
      root: {
        alignSelf: "flex-end",
        maxWidth: "100%",
        backgroundColor: background,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderLeftWidth: 5,
        borderRightWidth: 5,
        borderLeftColor: withAlpha(ink, 0.35),
        borderRightColor: withAlpha(ink, 0.35),
        paddingHorizontal: spacing.padding,
        paddingBottom: 4,
        marginVertical: 2,
      } as const,
      sender: {
        color: ink, fontSize: theme.fontSize?.sm ?? 12, fontWeight: "600",
        lineHeight: layout.compact ? 27 : 32, marginLeft: 8 - spacing.padding,
      } as const,
      time: {
        color: muted,
        fontSize: theme.fontSize?.sm ?? 12,
        textAlign: "right",
      } as const,
      // Match the reply's 12px right inset and 18px control, keeping a 32px pressable.
      footer: {
        flexDirection: "row", alignItems: "center", justifyContent: "flex-end",
        gap: 8, marginRight: 12 - spacing.padding, marginBottom: hasText ? (18 - 32) / 2 : 0,
      } as const,
      copy: { minHeight: 32, minWidth: 18, alignItems: "center", justifyContent: "center" } as const,
    }),
    [theme, ink, muted, background, layout.compact, hasText, spacing, marginTop, marginBottom],
  );
  return (
    <View style={styles.row}>
      <View testID="inline-review-user-message" collapsable={layout.platform === "ios" ? false : undefined} style={styles.root}>
        <Text style={styles.sender}>{t("you")}</Text>
        {images.length > 0 ? <UserImageAttachments images={images} theme={theme} compact={layout.compact} /> : null}
        {hasText ? <Markdown>{text}</Markdown> : null}
        <View style={styles.footer}>
          <Text style={styles.time}>{timestampLabel(timestamp)}</Text>
          {hasText ? <Pressable accessibilityRole="button" accessibilityLabel={copied ? t("copiedUser") : t("copyUser")} accessibilityLiveRegion="polite" hitSlop={13} onPress={() => void copy()} style={styles.copy}>
            <Icon name={copied ? "Check" : "Copy"} size={14} color={copied ? ink : styles.time.color} />
          </Pressable> : null}
        </View>
      </View>
    </View>
  );
}

type SentProps = MessageCardProps<SentReviewData> & { after?: () => void; startOpen?: boolean };

function ChatFollowup({ props, color }: { props: SentProps; color: string }) {
  const workspaceId = useAgent(props.agentId, agent => agent.workspaceId);
  return workspaceId ? <ReviewLink {...{ props, color, workspaceId }} /> : null;
}

function ReviewLink({ props, color, workspaceId }: { props: SentProps; color: string; workspaceId: string }) {
  const workspace = useWorkspaceLayout(workspaceId);
  const t = useReviewTranslation();
  const toast = useToast();
  function open() {
    const { messageId, text } = props.item.data;
    const reviewKey = reviewPromptKey(messageId, text, props.timestamp.getTime());
    try {
      workspace.open({ panelId: "resume", params: { agentId: props.agentId, reviewKey } }, { placement: { type: "focused" } });
    } catch { toast.error(t("historyError")); }
  }
  return <FollowupButton color={color} after={open} />;
}

function FollowupButton({ after, color }: { after?: () => void; color: string }) {
  const t = useReviewTranslation();
  return after ? <Pressable accessibilityRole="button" onPress={after}
    style={{ flexDirection: "row", alignItems: "center", gap: 7, minHeight: 44 }}>
    <Icon name="ArrowDownRight" color={color} size={16} />
    <Text style={{ color, fontWeight: "500", flexShrink: 1 }}>{t("afterReview")}</Text>
  </Pressable> : <Text style={{ color, paddingVertical: 8 }}>{t("noResult")}</Text>;
}

export function SentReviewCard(props: SentProps) {
  const { item, theme } = props;
  const t = useReviewTranslation();
  const parsed = useMemo(() => parseReviewMessage(item.data.text), [item.data.text]);
  const [open, setOpen] = useState(!!props.startOpen);
  const matches = useReviewMatches(open ? props.agentId : undefined, parsed.entries, props.timestamp.getTime());
  const row = useMessageDisclosure("review", props, item.data.messageId, open, setOpen);
  const { ink, muted, background, border, quote } = row;
  const content = theme.fontSize?.content ?? 14;
  const quoteSize = Math.max(theme.fontSize?.sm ?? 12, content - 2);
  const styles = useMemo(
    () => ({
      entry: { paddingVertical: 11, gap: 6 } as const,
      entryBorder: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: withAlpha(ink, 0.22) } as const,
      quoteBar: { borderLeftWidth: 2, borderLeftColor: border, paddingLeft: 9 } as const,
      quote: { color: quote ?? muted, fontSize: quoteSize, lineHeight: Math.round(quoteSize * 1.5) } as const,
      codeHeader: {
        color: muted,
        fontSize: theme.fontSize?.sm ?? 11,
        fontWeight: "600",
        marginBottom: 4,
      } as const,
      codeFrame: {
        backgroundColor: theme.colors.surface0,
        borderColor: theme.colors.border,
        borderWidth: StyleSheet.hairlineWidth,
        borderRadius: 7,
        overflow: "hidden",
        marginBottom: 3,
      } as const,
      codeRow: {
        flexDirection: "row",
        alignItems: "stretch",
        borderLeftWidth: 3,
        borderLeftColor: "transparent",
        minHeight: 22,
      } as const,
      codeSelectedRow: {
        backgroundColor: background,
        borderLeftColor: ink,
      } as const,
      codeLineNumber: {
        color: theme.colors.foregroundMuted,
        fontSize: theme.fontSize?.sm ?? 11,
        lineHeight: Math.max(22, (theme.fontSize?.code ?? 11) + 6),
        width: 34,
        paddingRight: 8,
        textAlign: "right",
        userSelect: "none",
      } as const,
      codeSelectedLineNumber: { color: ink } as const,
      codeLineText: {
        color: theme.colors.foreground,
        fontFamily: Platform.OS === "ios"
          ? "Menlo"
          : Platform.OS === "android"
            ? "monospace"
            : "ui-monospace, 'SF Mono', Menlo, Consolas, 'Liberation Mono', monospace",
        fontSize: theme.fontSize?.sm ?? 11,
        lineHeight: Math.max(22, (theme.fontSize?.code ?? 11) + 6),
        paddingRight: 10,
      } as const,
      comment: { color: theme.colors.foreground, fontSize: content, lineHeight: Math.round(content * 1.5) } as const,
    }),
    [theme, ink, muted, background, border, content, quote, quoteSize],
  );
  const count = parsed.entries.length;
  // Expired reviews can have many quotes. Keep per-entry status when
  // any comment can still be reopened or has already been reopened.
  const allUnavailable = count > 1 && matches && !matches.some(Boolean);
  // Keep plain review passages cheap and verbatim. Resolve files only in
  // expanded passages with an address, path or conventional filename.
  const passage = (text: string, style: StyleProp<TextStyle>) =>
    /[.]\w|@|(?:^|[\s(`])(?:[~/\\]|Makefile|Dockerfile|README|LICENSE)|:\/\//.test(text)
      ? <LocalReport selectable style={style} theme={theme} layout={props.layout} agentId={props.agentId}>{text}</LocalReport>
      : <Text selectable style={style}>{text}</Text>;
  return (
    <MessageDisclosure row={row} title={t("commentCount", { count })}>
      {open || count === 0 ? (
        <>
          {count > 0 && (props.inReader ? <FollowupButton color={ink} after={props.after} /> :
            <ChatFollowup props={props} color={ink} />)}
          {allUnavailable && <Text style={{ color: muted, fontSize: theme.fontSize?.sm ?? 12, paddingVertical: 6 }}>
            {t("unavailableComments")}
          </Text>}
          {parsed.note.length > 0 && passage(parsed.note, [styles.comment, { paddingVertical: 11 }])}
          {parsed.entries.map((entry, index) => {
            const codeQuote = parseCodeReviewQuote(entry.quote);
            const record = matches?.[index];
            return (
              <View key={index} style={[styles.entry, index > 0 || parsed.note ? styles.entryBorder : null]}>
                {codeQuote ? (
                  <View>
                    <Text style={styles.codeHeader}>
                      {t("codeLine", { block: codeQuote.blockNumber, line: codeQuote.lineNumber })}
                    </Text>
                    <View style={styles.codeFrame}>
                      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ minWidth: "100%" }}>
                        <View style={{ minWidth: "100%" }}>
                          {codeQuote.lines.map((codeLine) => (
                            <View
                              key={codeLine.lineNumber}
                              style={[styles.codeRow, codeLine.selected ? styles.codeSelectedRow : null]}
                            >
                              <Text
                                style={[
                                  styles.codeLineNumber,
                                  codeLine.selected ? styles.codeSelectedLineNumber : null,
                                ]}
                              >
                                {codeLine.lineNumber}
                              </Text>
                              <Text style={styles.codeLineText}>
                                {codeLine.text.length > 0 ? codeLine.text : " "}
                              </Text>
                            </View>
                          ))}
                        </View>
                      </ScrollView>
                    </View>
                  </View>
                ) : (
                  <View style={styles.quoteBar}>
                    {passage(compactQuotedImages(entry.quote), styles.quote)}
                  </View>
                )}
                {passage(entry.comment, styles.comment)}
                {matches && !allUnavailable && (record?.status === "sent" ? <Pressable accessibilityRole="button"
                  accessibilityLabel={t("reopenNote", { index: index + 1 })} onPress={() => {
                    if (readStatus(props.agentId) === "ready") reopenComment(record);
                  }} style={{ flexDirection: "row", gap: 6, alignItems: "center", alignSelf: "flex-start", minHeight: 40 }}>
                    <Icon name="RotateCcw" size={14} color={ink} /><Text style={{ color: ink }}>{t("reopen")}</Text>
                  </Pressable> : <Text style={{ color: record ? ink : muted, fontSize: quoteSize }}>
                    {t(record ? "reopened" : "unavailableReview")}
                  </Text>)}
              </View>
            );
          })}
        </>
      ) : null}
    </MessageDisclosure>
  );
}

const galleryMarker = { testID: "inline-review-gallery-continuation", collapsable: false, style: { height: 1 } };

function IOSGalleryContinuation({ scope, id, token }: { scope: string; id: string; token: object }) {
  const marker = useRef<View>(null);
  const gap = useRef<ReturnType<typeof updateGallerySpacing>>(undefined);
  const [height, setHeight] = useState(() => markerHeight(token));
  const recycled = useRef(height === 1);
  useLayoutEffect(() => height > 1
    ? stageMarker(marker.current, token, () => setHeight(1))
    : trackGalleryRow(marker.current, { scope, id, kind: "marker" }), [scope, id, token, height]);
  useLayoutEffect(() => {
    if (height === 1) gap.current = updateGallerySpacing(marker.current, gap.current, recycled.current);
  });
  // Restore after Fabric commits the replacement (e.g. the photo editor).
  // A layout cleanup can still be writing to the outgoing tree.
  useEffect(() => () => {
    gap.current = updateGallerySpacing(null, gap.current);
  }, []);
  return <View {...galleryMarker} ref={marker} style={height === 1 ? galleryMarker.style : { height }} />;
}

function ReviewAssistantMessage({
  agentId,
  host,
  item,
  timestamp,
  theme,
  layout,
  hostCardLease,
}: PluginTimelineItemProps<ReviewItemData> & { hostCardLease: WideFrameLease }) {
  const t = useReviewTranslation();
  const data = item.data;
  const turnScopeId = turnFinalScopeKey(host.id, agentId);
  const sourceKeyRef = useRef<string | null>(null);
  if (sourceKeyRef.current === null) sourceKeyRef.current = `stream-${timestamp.getTime()}-${nextMessageSourceKey++}`;
  const sourceKey = sourceKeyRef.current;
  useReviewAgent(agentId);
  const getTimeline = useHistorySource(agentId);
  const subscribeToTurnIndex = useCallback(
    (listener: () => void) => subscribeTurnIndex(turnScopeId, listener),
    [turnScopeId],
  );
  // Turn-final card: derive finality from ordered timeline data on every
  // platform. Merged history rows intentionally cannot identify their still-
  // separate live fragments by messageId; those fragments remain plain until
  // Paseo supplies the consolidated final text.
  const turnVersion = useSyncExternalStore(
    subscribeToTurnIndex,
    () => turnIndexVersion(turnScopeId),
    () => turnIndexVersion(turnScopeId),
  );
  const subscribeToFinalFragments = useCallback(
    (listener: () => void) => subscribeTurnFinalFragments(turnScopeId, sourceKey, listener),
    [turnScopeId, sourceKey],
  );
  const fragmentVersion = useSyncExternalStore(
    subscribeToFinalFragments,
    () => turnFinalFragmentVersion(turnScopeId, sourceKey),
    () => turnFinalFragmentVersion(turnScopeId, sourceKey),
  );
  const timestampValue = timestamp.getTime();
  const finalCardPosition = useMemo(() => {
    // These versions are the external-store snapshots that invalidate the lookup.
    void turnVersion;
    void fragmentVersion;
    return getTurnFinalCardPosition(turnScopeId, sourceKey);
  }, [turnVersion, fragmentVersion, turnScopeId, sourceKey]);
  const finalCardText = useMemo(() => {
    void turnVersion;
    void fragmentVersion;
    return getTurnFinalCardText(turnScopeId, sourceKey);
  }, [turnVersion, fragmentVersion, turnScopeId, sourceKey]);
  const finalCardHoverKey = finalCardPosition === "none"
    ? null
    : `${turnScopeId}:${data.messageId ?? sourceKey}`;
  useLayoutEffect(() => {
    try {
      return retainTurnIndex(turnScopeId, getTimeline());
    } catch {
      return;
    }
  }, [getTimeline, turnScopeId]);
  const [filePreview, setFilePreview] = useState<LocalFileTarget | null>(null);
  const hostCardAnchorRef = useRef<LiveHostCardAnchorRef | null>(null);
  if (!hostCardAnchorRef.current) {
    hostCardAnchorRef.current = createLiveHostCardAnchorRef();
  }
  const hostCardAnchor = hostCardAnchorRef.current;
  // Host-maintained state updates when the agent snapshot arrives or its cwd changes.
  const agentSnapshot = useAgent(agentId, (agent) => agent
    ? { workspaceId: agent.workspaceId, cwd: agent.cwd, status: agent.status }
    : null);
  const agentWorkspaceId = agentSnapshot?.workspaceId ?? null;
  // The workspace root lives on the daemon machine; relative file links
  // resolve against it.
  const workspaceRoot = agentSnapshot?.cwd ?? null;
  useLayoutEffect(() => {
    updateTurnAgentStatus(turnScopeId, agentSnapshot?.status);
  }, [turnScopeId, agentSnapshot?.status]);
  const revealed = useCoalescedStreamingText(data.text, data.phase);
  const paragraphStream = useRef<ReturnType<typeof createStableParagraphs> | null>(null);
  if (!paragraphStream.current) paragraphStream.current = createStableParagraphs();
  const finalFragmentHandle = useRef<ReturnType<typeof mountTurnFinalFragment> | null>(null);
  useLayoutEffect(() => {
    const handle = mountTurnFinalFragment({
      agentId: turnScopeId,
      sourceKey,
      virtualized: layout.platform === "ios" || layout.platform === "web",
      messageId: data.messageId,
      text: revealed,
      timestamp: timestampValue,
      phase: data.phase,
    });
    finalFragmentHandle.current = handle;
    return () => {
      if (finalFragmentHandle.current === handle) finalFragmentHandle.current = null;
      handle.release();
    };
  }, [turnScopeId, sourceKey]);
  useLayoutEffect(() => {
    finalFragmentHandle.current?.update({
      messageId: data.messageId,
      text: revealed,
      timestamp: timestampValue,
      phase: data.phase,
    });
  }, [data.messageId, data.phase, revealed, timestampValue]);
  const paragraphs = useMemo(
    () => paragraphStream.current!.update(revealed, data.phase !== "complete"),
    [revealed, data.phase],
  );
  const refs = paragraphStream.current.refs;
  // Live fragments can share a timestamp. Preserve their per-mount identity
  // until the host publishes the final text, then use a reproducible key.
  const commentKey = useMemo(() => data.phase === "complete"
    ? completedSourceKey(timestampValue, data.text)
    : sourceKey, [data.phase, data.text, timestampValue, sourceKey]);
  useLayoutEffect(() => {
    if (commentKey !== sourceKey) finishStreamingComments(agentId, sourceKey, commentKey, data.messageId);
  }, [agentId, sourceKey, commentKey, data.messageId]);
  const gallery = useTimelineGallery(turnScopeId, data.messageId, revealed, paragraphs, refs, layout.platform);
  const follower = gallery && gallery.owner.id !== data.messageId;
  const fragmentRole = reviewFragmentRole(turnScopeId, sourceKey);
  const review = useReplyReview({
    agentId, data, theme, layout, workspaceRoot, paragraphs, refs, commentKey, gallery, fragmentRole,
    turnScopeId, stream: paragraphStream.current, revealed, finalCardText, onLocalFilePress: setFilePreview,
    canSection: data.phase === "complete" && finalCardPosition === "single" && fragmentRole === "only" && !gallery,
  });
  const { reading, responseButton, commentResponse } = review;
  // Keep the frame stable through streaming, mode switches and editing.
  const [measureOnMount] = useState(() => layout.platform === "ios" && data.phase === "complete" &&
    typeof requestAnimationFrame === "function" && hasReadingHeading(data.text));
  const spacing = messageCardSpacing(layout);
  const touch = layout.compact || hasTouchInput(layout);
  const footerHeight = touch ? 38 : 28;
  // A steered prompt can give a plain progress note its own turn footer.
  const plainReply = finalCardPosition === "none" && data.phase === "complete" && fragmentRole === "only";
  const { marginTop, marginBottom } = useActivityMargins(
    layout, turnScopeId, "reply", data.messageId, finalCardPosition === "single" || plainReply ? timestamp : null,
  );
  const styles = useMemo(
    () => {
      const inFinalCard = finalCardPosition !== "none";
      const startsFinalCard = finalCardPosition === "single" || finalCardPosition === "start";
      const endsFinalCard = finalCardPosition === "single" || finalCardPosition === "end";
      const bridgeHeight = layout.compact ? 16 : 22;
      return {
        root: {
        gap: layout.compact ? 6 : 8,
        paddingBottom: inFinalCard ? (endsFinalCard ? footerHeight : 4) : 10,
        marginTop: startsFinalCard ? marginTop : Math.min(0, marginTop),
        marginBottom,
        // Live merged fragments become adjacent slices of one final card.
        // Every source row keeps its own content and measured height.
        ...(inFinalCard
          ? {
              backgroundColor: theme.colors.surface1,
              borderRightWidth: 5,
              borderRightColor: withAlpha(theme.colors.accent, 0.35),
              borderLeftWidth: 5,
              borderLeftColor: withAlpha(theme.colors.accent, 0.35),
              borderTopWidth: startsFinalCard ? 1 : 0,
              borderTopColor: theme.colors.border,
              borderBottomWidth: endsFinalCard ? 1 : 0,
              borderBottomColor: theme.colors.border,
              borderTopLeftRadius: startsFinalCard ? 8 : 0,
              borderTopRightRadius: startsFinalCard ? 8 : 0,
              borderBottomLeftRadius: endsFinalCard ? 8 : 0,
              borderBottomRightRadius: endsFinalCard ? 8 : 0,
              marginHorizontal: spacing.margin,
              paddingHorizontal: spacing.padding,
              paddingTop: startsFinalCard ? (touch ? 36 : 32) : 4,
              position: "relative" as const,
            }
          : {}),
        } as const,
        cardBridge: {
          position: "absolute" as const,
          left: -5,
          right: -5,
          bottom: -bridgeHeight,
          height: bridgeHeight,
          backgroundColor: theme.colors.surface1,
          borderLeftWidth: 5,
          borderLeftColor: withAlpha(theme.colors.accent, 0.35),
          borderRightWidth: 5,
          borderRightColor: withAlpha(theme.colors.accent, 0.35),
        } as const,
      };
    },
    [theme, layout.compact, finalCardPosition, spacing, marginTop, marginBottom, touch, footerHeight],
  );

  // Paseo keeps the previous measurement when a virtualized row disappears.
  // Give the host a real, small measurement and retain each source's editor.
  const marker = follower && !review.editing && !filePreview;
  const nativeKind = !gallery ? "reply" : !follower ? "gallery" : undefined;
  useLayoutEffect(() => {
    if (layout.platform === "ios" && data.messageId && nativeKind) {
      return trackGalleryRow(hostCardAnchor.current, { scope: turnScopeId, id: data.messageId, kind: nativeKind });
    }
  }, [layout.platform, turnScopeId, data.messageId, nativeKind, hostCardAnchor]);
  if (marker) {
    return layout.platform === "ios" && data.messageId
      ? <IOSGalleryContinuation scope={turnScopeId} id={data.messageId}
          token={gallery?.byId.get(data.messageId)?.images ?? data} /> : <View {...galleryMarker} />;
  }
  return (
    <>
      <FinalCardShell
        rootRef={hostCardAnchor.attach}
        measureOnMount={measureOnMount}
        style={reading.selector ? [styles.root, { paddingTop: 6, paddingBottom: Math.max(footerHeight, 36) }] : styles.root}
        footer={reading.footer}
        timestamp={timestamp}
        text={finalCardText && gallery ? gallery.sources.map(row => row.text).join("\n\n") : finalCardText}
        theme={theme}
        platform={layout.platform}
        hoverKey={finalCardHoverKey}
        compact={layout.compact}
      >
        {/* RN Web observes onLayout only if present at mount. Finality arrives
            later, so measure eligible cards without remounting their editors. */}
        {reading.onLayout && <View key={commentKey} pointerEvents="none" style={StyleSheet.absoluteFill}
          aria-hidden onLayout={reading.onLayout} />}
        {finalCardPosition === "single" || finalCardPosition === "start" ? (
          <View style={reading.selector
            ? { flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", columnGap: 6 }
            : { position: "absolute", top: 0, left: 4 }}>
            <Pressable ref={responseButton} accessibilityRole="button" accessibilityLabel={t("commentResponse")}
              onPress={commentResponse}
              style={{ minHeight: reading.selector ? 44 : touch ? 36 : 32,
                paddingHorizontal: 4, flexDirection: "row", alignItems: "center", gap: 6 }}>
              <Icon name="MessageSquare" size={14} color={theme.colors.foregroundMuted} />
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 }}>
                {t(reading.shortLabel ? "comment" : "onResponse")}
              </Text>
            </Pressable>
            {reading.selector}
          </View>
        ) : null}
        {review.body}
        {(layout.platform === "web" || layout.platform === "ios") && !follower && gallery?.tools && (
          <ToolSummary key={gallery.tools.turnId} tools={gallery.tools} theme={theme} compact={layout.compact}
            nativeScope={layout.platform === "ios" ? turnScopeId : undefined} />
        )}
      {finalCardPosition === "start" || finalCardPosition === "middle" ? (
        <View pointerEvents="none" style={styles.cardBridge} />
      ) : null}
      {filePreview && <FileRequest target={filePreview} workspaceId={agentWorkspaceId}
        {...{ agentId, theme, layout }} close={() => setFilePreview(null)} />}
      </FinalCardShell>
      <HostCardController
        theme={theme}
        layout={layout}
        host={host}
        hostCardLease={hostCardLease}
        anchorRef={hostCardAnchor}
        agentId={agentId}
      />
</>
  );
}

let nextEditorId = 0;
type Editor = { id: number; anchor: EditingTarget; atOpen: string; draft: ReturnType<typeof createCommentDraft>; trigger?: EditorButton };

function DraftFields({ draft, children }: {
  draft: Editor["draft"];
  children(input: Pick<TextInputProps, "value" | "defaultValue">, hasText: boolean): ReactNode;
}) {
  // Rewriting the web textarea's text node wakes the timeline scroll
  // observer. Seed each mount, including moved drafts, and subscribe only
  // to changes that enable Save. Native inputs remain controlled.
  const [initial] = useState(draft.read);
  const read = Platform.OS === "web" ? draft.hasText : draft.read;
  const snapshot = useSyncExternalStore<boolean | string>(draft.subscribe, read, read);
  return typeof snapshot === "boolean"
    ? children({ defaultValue: initial }, snapshot)
    : children({ value: snapshot }, !!snapshot.trim());
}

// A reader cell can leave the virtualized window while the user is typing.
// Keep the draft with this panel's slice, never with the global chat index.
export type ReviewSlice = {
  offset: number;
  sections?: ReaderSections;
  comment?: (anchor: CommentAnchor & { galleryId?: string }) => void;
  mounted?: boolean;
  paragraphs?: string[];
  groups?: WeakMap<ReviewComment[], CommentGroups>;
  editor?: Editor | null;
  view?: View | null;
  onReveal?: (view: View) => void;
  anchors?: Anchors;
  onMount?: () => void;
};

export function useReplyReview({
  agentId, data, theme, layout, workspaceRoot, onLocalFilePress,
  paragraphs: all, refs, commentKey, stream, revealed, gallery, fragmentRole = "only",
  turnScopeId = "", canSection = false, finalCardText = null, slice,
}: {
  agentId: string;
  data: ReviewItemData;
  theme: PluginTheme;
  layout: PluginHostProps["layout"];
  workspaceRoot: string | null;
  onLocalFilePress(file: LocalFileTarget): void;
  paragraphs: string[];
  refs: Map<string, string>;
  commentKey: string;
  stream: { readonly text: string };
  revealed: string;
  gallery?: TimelineGallery;
  fragmentRole?: ReturnType<typeof reviewFragmentRole>;
  turnScopeId?: string;
  canSection?: boolean;
  finalCardText?: string | null;
  slice?: ReviewSlice;
}) {
  const t = useReviewTranslation();
  const sourceComments = useMessageComments(agentId, data, commentKey, gallery?.sources.length === 1 ? undefined : gallery);
  // The rendered anchor can be relative to a fragment. A delete must compare
  // the stored version from this render, before projecting it onto that fragment.
  const removeSourceComment = useCallback((displayed: ReviewComment) => {
    const source = sourceComments.find(comment => comment.id === displayed.id);
    if (source) removeComment(source);
  }, [sourceComments]);
  // Slices of a long reply all resolve anchors against the full document.
  // The store replaces this snapshot on edits, removals and incoming sync.
  const groups = slice?.groups;
  const { byParagraph, responseComments, unattachedComments } = useMemo(() => {
    if (!sourceComments.length || fragmentRole === "hidden") return NO_GROUPS;
    const cached = groups?.get(sourceComments);
    if (cached) return cached;
    const byParagraph = new Map<number, ReviewComment[]>();
    const responseComments: ReviewComment[] = [];
    const unattachedComments: ReviewComment[] = [];
    for (const comment of sourceComments) {
      if (comment.target?.kind === "response") {
        if (fragmentRole !== "part") responseComments.push(comment);
        continue;
      }
      if (fragmentRole !== "only" && comment.sourceKey && comment.sourceKey !== commentKey) continue;
      const source = gallery?.byId.get(comment.messageId ?? "");
      const resolved = source ? locateReviewComment(comment, [source.paragraph], source.refs)
        : locateReviewComment(comment, all, refs);
      if (!resolved) {
        // Another fragment of the same message may own this passage.
        if (fragmentRole === "only") unattachedComments.push(comment);
        continue;
      }
      const bucket = byParagraph.get(resolved.paragraphIndex) ?? [];
      bucket.push(resolved);
      byParagraph.set(resolved.paragraphIndex, bucket);
    }
    const resolved = { byParagraph, responseComments, unattachedComments };
    groups?.set(sourceComments, resolved);
    return resolved;
  }, [sourceComments, all, refs, fragmentRole, commentKey, gallery, groups]);

  // A fragment's local paragraph numbers cannot replace positions in the
  // completed message. Wait until the consolidated row owns the anchors.
  useEffect(() => {
    if (slice || data.messageId === null || data.phase !== "complete" || fragmentRole !== "only") return;
    for (const group of [...byParagraph.values(), responseComments, unattachedComments]) {
      for (const comment of group) {
        relocateComment(comment, comment.messageId ?? data.messageId, comment.paragraphIndex,
          comment.codeAnchor, comment.target, comment.itemIndex ?? undefined);
      }
    }
  }, [byParagraph, responseComments, unattachedComments, data.messageId, data.phase, fragmentRole, slice]);
  const responseButton = useRef<View>(null);
  const [editor, setEditor] = useState<Editor | null>(() => slice?.editor ?? null);
  const currentEditor = useRef(editor);
  useLayoutEffect(() => {
    currentEditor.current = editor;
    if (slice) slice.editor = editor;
  }, [slice, editor]);
  // Moving the draft can remount its input while the user is typing elsewhere.
  const [focusEditor, setFocusEditor] = useState(!slice?.editor);
  const editorSelection = useRef<TextInputProps["selection"]>(undefined);
  const { anchor, atOpen } = editor ?? {};
  const editingId = anchor?.galleryId ?? anchor?.original?.messageId ?? data.messageId;
  const editingSource = gallery?.byId.get(editingId ?? "");
  const resolved = useMemo(() => {
    if (!anchor || atOpen === undefined) return null;
    if (editingSource) return locateDraft(anchor, null, editingSource.text, [editingSource.paragraph], editingSource.refs);
    if (editingId !== data.messageId) return null;
    return locateDraft(anchor, anchor.original ? null : atOpen, revealed, all, refs);
  }, [anchor, atOpen, editingSource, editingId, data.messageId, revealed, all, refs]);
  // If the passage vanishes, keep one editable copy below the answer. Save
  // still quotes the original passage, never the text now occupying its slot.
  const editing = resolved ?? anchor;
  const plan = useMemo(() => slice?.sections?.plan ?? (canSection && finalCardText !== null && matchesFinalText(data.text, finalCardText)
    ? buildReadingPlan(all, refs, data.messageId ?? commentKey, data.text) : null),
    [slice, canSection, finalCardText, data.text, all, refs, data.messageId, commentKey]);
  const reading = useReading(plan, turnScopeId, plan ? JSON.stringify([data.messageId, commentKey]) : "",
    byParagraph, resolved, { theme, compact: layout.compact }, slice?.sections);
  useLayoutEffect(() => { slice?.sections?.edit(slice.offset, resolved); }, [slice, resolved]);
  const toast = useToast();
  const conflict = editing?.original ? editConflict(editing.original) : false;
  const editorView = useRef<View | null>(null);
  const revealEditor = useCallback(() => {
    if (layout.platform !== "web" || !editorView.current) return;
    centerEditor(editorView.current);
  }, [layout.platform]);
  // The host's floating bottom controls can cover Save or Cancel after
  // the reader navigates back to a heading. Reveal both without refocusing.
  const onBlocked = useCallback(() => {
    revealEditor();
    toast.show(t("finishComment"));
  }, [revealEditor, toast, t]);
  const lastTap = useRef<{ anchor: CommentAnchor; time: number; source: string } | null>(null);
  const openEditor = useCallback(({ draft, trigger, ...anchor }: EditorRequest) => {
    lastTap.current = null;
    const active = currentEditor.current;
    if (conflict || (active && active.draft.read() !== (active.anchor.original?.text ?? ""))) {
      onBlocked();
      return;
    }
    editorSelection.current = undefined;
    setFocusEditor(true);
    setEditor({ id: ++nextEditorId, anchor, atOpen: stream.text, draft: createCommentDraft(draft), trigger });
  }, [conflict, onBlocked, stream]);
  useLayoutEffect(() => {
    if (!slice) return;
    slice.comment = anchor => openEditor({ ...anchor, draft: "" });
    return () => { slice.comment = undefined; };
  }, [slice, openEditor]);
  function closeEditor() {
    // Paragraph gestures have no button, and a moved or deleted card can unmount its own.
    if (layout.platform === "web") editor?.trigger?.current?.focus();
    setEditor(null);
  }
  // Reveal the mounted editor before the next paint. A delayed scroll can
  // move Save under a user's finger and steal focus from a different target.
  const editorRef = useCallback((view: View | null) => {
    editorView.current = view;
    if (slice) {
      slice.view = view;
      if (view && slice.onReveal) {
        slice.onReveal(view);
        slice.onReveal = undefined;
      }
    }
    if (view && focusEditor) revealEditor();
  }, [focusEditor, revealEditor, slice]);

  const styles = useMemo(() => !anchor ? null : ({
    ...commentForm(theme, layout.compact || hasTouchInput(layout)),
    editor: {
      backgroundColor: theme.colors.surface1,
      borderColor: theme.colors.border,
      borderWidth: 1,
      borderRadius: 8,
      padding: 10,
      gap: 8,
    } as const,
    actions: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 } as const,
  }), [theme, anchor, layout.compact, layout.platform]);

  // All passages in this reply share one gesture. Two events can arrive
  // together after a busy frame, so measure the taps on the input clock.
  const handleCommentPress = useCallback((anchor: CommentAnchor, event?: unknown, explicit = false) => {
    const carrier = event as {
      preventDefault?(): void;
      stopPropagation?(): void;
      timeStamp?: number;
      nativeEvent?: {
        metaKey?: boolean; ctrlKey?: boolean; timeStamp?: number; timestamp?: number;
        pointerType?: string; sourceCapabilities?: { firesTouchEvents?: boolean };
      };
    } | undefined;
    const native = carrier?.nativeEvent;
    const direct = explicit || native?.metaKey || native?.ctrlKey;
    if (!direct && layout.platform === "web") {
      // Tablets can have a wide layout and a mouse can select words in a narrow pane.
      const touch = native?.pointerType
        ? native.pointerType === "touch" || native.pointerType === "pen"
        : native?.sourceCapabilities?.firesTouchEvents ?? hasTouchInput(layout);
      if (!touch) {
        lastTap.current = null;
        return;
      }
    }
    if (direct || anchor.target || anchor.codeAnchor) {
      carrier?.preventDefault?.();
      carrier?.stopPropagation?.();
    }
    if (!direct) {
      const time = native?.timeStamp ?? native?.timestamp ?? carrier?.timeStamp ?? Date.now();
      const source = stream.text;
      const last = lastTap.current;
      const previous = last?.anchor;
      const repeat = last && previous && time >= last.time && time - last.time < 350 &&
        previous.paragraphIndex === anchor.paragraphIndex && previous.itemIndex === anchor.itemIndex &&
        sameReviewTarget(previous.target, anchor.target) && sameCodeLineAnchor(previous.codeAnchor, anchor.codeAnchor) &&
        (anchor.target || anchor.codeAnchor || previous.paragraphText === anchor.paragraphText ||
          (anchor.paragraphText.startsWith(previous.paragraphText) && source.startsWith(last.source)));
      if (!repeat) {
        lastTap.current = { anchor, time, source };
        return;
      }
    }
    openEditor({ ...anchor, draft: "" });
  }, [layout.platform, layout.compact, openEditor, stream]);

  const editStatus = useReviewReadStatus(editing?.original?.agentId);
  function save() {
    if (!editing || !editor || currentEditor.current !== editor || editStatus !== "ready") return;
    const draft = editor.draft.read();
    if (!draft.trim()) return;
    if (editing.original) {
      if (readStatus(agentId) !== "ready") return;
      if (!saveCommentEdit(editing.original, draft, conflict)) return;
    } else {
      addComment({
        agentId,
        messageId: editingId,
        paragraphIndex: editing.paragraphIndex,
        itemIndex: editing.itemIndex ?? null,
        codeAnchor: editing.codeAnchor ?? null,
        target: editing.target?.kind === "image" && editingSource?.offset
          ? { ...editing.target, galleryOffset: editingSource.offset } : editing.target ?? null,
        paragraphText: editing.paragraphText,
        text: draft.trim(),
        sourceKey: data.messageId === null || (fragmentRole !== "only" && data.phase === "complete") ? commentKey : null,
      });
    }
    closeEditor();
  }

  // The inline editor renders either at chunk level (paragraph comments) or
  // inside the tapped list item (per-item comments).
  const editorNode = editor && editing && styles ? (
    <View key={gallery ? "photo-editor" : undefined} ref={editorRef} style={styles.editor}>
      {!resolved && <Text style={styles.cancelText} numberOfLines={3}>
        {t("sourceChanged")} · {shortenQuote(editing.codeAnchor?.lineText ?? editing.paragraphText)}
      </Text>}
      {editing.target ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 11 }}>{targetLabel(editing.target, t, editingSource?.offset)}</Text> : null}
      {editing.codeAnchor ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 11 }}>
          {t("codeLine", { block: editing.codeAnchor.blockIndex + 1, line: editing.codeAnchor.lineIndex + 1 })}
        </Text>
      ) : null}
      {conflict && <Text accessibilityRole="alert" style={styles.cancelText}>{t("editConflict")}</Text>}
      {editStatus === "failed" && (
        <Pressable accessibilityRole="button" onPress={() => void retryRead()} style={styles.cancel}>
          <Text style={styles.cancelText}>{t("readFailed")} {t("retry")}</Text>
        </Pressable>
      )}
      <DraftFields key={editor.id} draft={editor.draft}>{(input, hasText) => {
        const canSave = hasText && editStatus === "ready";
        return <>
          <CommentInput
            {...input}
            autoFocus={focusEditor}
            onFocusChange={setFocusEditor}
            selectionRef={editorSelection}
            save={save}
            cancel={closeEditor}
            onChangeText={editor.draft.write}
            placeholder={t(editing.target?.kind === "response" ? "responseHint" : "commentHint")}
            placeholderTextColor={styles.placeholder}
            style={styles.input}
          />
          <View style={styles.actions}>
            <Shortcut action="save-comment" />
            <Pressable accessibilityRole="button" accessibilityLabel={t(conflict ? "saveAsNew" : "saveComment")} disabled={!canSave}
              style={[styles.save, !canSave && { opacity: 0.5 }]} onPress={save}>
              <Text style={styles.saveText}>{t(conflict ? "saveAsNew" : editing.original ? "update" : "save")}</Text>
            </Pressable>
            <Pressable accessibilityRole="button" accessibilityLabel={t("cancelComment")} style={styles.cancel} onPress={closeEditor}>
              <Text style={styles.cancelText}>{t("cancel")}</Text>
            </Pressable>
          </View>
        </>;
      }}</DraftFields>
    </View>
  ) : null;

  const paragraphs = slice?.paragraphs ?? all;
  const offset = slice?.offset ?? 0;
  const commentResponse = () => openEditor({
    paragraphIndex: -1, paragraphText: shortenQuote(data.text), target: { kind: "response" }, draft: "", trigger: responseButton,
  });
  const anchors = slice && (slice.anchors ??= new Map());
  const body = (
    <>
      {!offset && (editing?.target?.kind === "response" || responseComments.length > 0) ? <View style={{ gap: 4 }}>
        {editing?.target?.kind === "response" ? editorNode : null}
        {responseComments.map(comment => (
          <CommentCard key={comment.id} comment={comment} theme={theme} targetLabel={t("entireResponse")}
            commentLayouts={anchors ?? reading.commentLayouts}
            onEdit={trigger => openEditor({ paragraphIndex: -1, paragraphText: comment.paragraphText, target: comment.target, draft: comment.text, original: comment, trigger })}
            onRemove={removeComment} />
        ))}
      </View> : null}
      {!offset && data.phase === "complete" && isHtmlDocument(data.text) && (
        <HtmlPreviewButton html={data.text} theme={theme} compact={layout.compact}
          localFileResolver={href => classifyLocalFileLink(href, { workspaceRoot })} onLocalFilePress={onLocalFilePress} />
      )}
      {paragraphs.map((paragraph, index) => (
        <ReviewParagraph
          key={index}
          paragraph={paragraph}
          reading={reading.rows?.[index + offset]}
          onToggleSection={reading.rows ? reading.toggle : undefined}
          commentLayouts={anchors ?? (byParagraph.has(index + offset) ? reading.commentLayouts : undefined)}
          gallery={gallery}
          index={index + offset}
          messageId={data.messageId}
          phase={data.phase}
          sourceKey={commentKey}
          theme={theme}
          compact={layout.compact}
          platform={layout.platform}
          refs={refs}
          workspaceRoot={workspaceRoot}
          comments={byParagraph.get(index + offset) ?? NO_COMMENTS}
          editing={resolved?.paragraphIndex === index + offset ? resolved : null}
          editorNode={resolved?.paragraphIndex === index + offset ? editorNode : null}
          onBlocked={onBlocked}
          onRemove={removeSourceComment}
          onSetEditing={openEditor}
          onCommentPress={handleCommentPress}
          onLocalFilePress={onLocalFilePress}
        />
      ))}
      {!resolved ? editorNode : null}
      {offset + paragraphs.length === all.length && unattachedComments.map(comment => (
        <CommentCard key={comment.id} comment={comment} theme={theme}
          commentLayouts={anchors ?? reading.commentLayouts}
          targetLabel={comment.target ? `${targetLabel(comment.target, t)} · ${t("sourceChanged")}` : t("sourceChanged")}
          onEdit={trigger => openEditor({ ...comment, draft: comment.text, original: comment, trigger })}
          onRemove={removeComment} />
      ))}
    </>
  );
  return { responseButton, commentResponse, reading, body, editing };
}

/** Registers review renderers before claiming source messages from the host. */
export function registerTimeline(
  client: PluginClientContext,
  hostCardLease: WideFrameLease,
  cleanups: PluginCleanup[],
): void {
  // Make every renderer available before a transformer can replace a native
  // row. Hosts that publish registrations incrementally never observe a plugin
  // item without the component that draws it.
  cleanups.push(client.addTimelineRenderer({
    kind: "inline-review",
    version: 1,
    schema: reviewItemSchema,
    Component(props) {
      // Reusing a host cell must not rebind an editor to another reply.
      // Assigning a provider ID to the same live row is not a replacement.
      const id = props.item.data.messageId;
      const time = props.timestamp.getTime();
      const [row, setRow] = useState({ id, time, generation: 0 });
      if (row.id !== id || (id === null && row.time !== time)) {
        const assigned = row.id === null && id !== null && row.time === time;
        setRow({ id, time, generation: assigned ? row.generation : row.generation + 1 });
      }
      const key = JSON.stringify([props.host.id, props.agentId, row.generation]);
      return <ReviewAssistantMessage key={key} {...props} hostCardLease={hostCardLease} />;
    },
  }));
  cleanups.push(client.addTimelineRenderer({
    kind: "inline-review-sent",
    version: 1,
    schema: sentReviewSchema,
    Component: props => (
      <SentReviewCard key={JSON.stringify([props.host.id, props.agentId, props.item.data.messageId ?? props.timestamp.getTime()])} {...props} />
    ),
  }));
  cleanups.push(client.addTimelineRenderer({
    kind: "inline-review-agent-message",
    version: 1,
    schema: agentMessageSchema,
    Component: props => (
      <TimelinePeer key={JSON.stringify([props.host.id, props.agentId, props.item.data.callId])} {...props} />
    ),
  }));
  cleanups.push(client.addTimelineRenderer({
    kind: "user-message-card",
    version: 1,
    schema: userMessageCardSchema,
    Component: props => (
      <UserMessageCard key={JSON.stringify([props.host.id, props.agentId, props.item.data.clientMessageId ?? props.item.data.messageId ?? props.timestamp.getTime()])} {...props} />
    ),
  }));
  cleanups.push(client.addTimelineRenderer({
    kind: "compaction-divider",
    version: 1,
    schema: compactionDividerSchema,
    Component: CompactionDivider,
  }));

  cleanups.push(client.addTimelineTransformer({
    id: "inline-review",
    query: { itemType: "assistant_message" },
    transform({ item, phase }) {
      // Streaming can emit the host's visual separator as its own source row.
      // Removing that formatting-only row at the transformer avoids an empty
      // measured item without discarding any assistant content.
      if (/^(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/.test(item.text.trim())) {
        return { items: [] };
      }
      return {
        items: [
          {
            type: "plugin",
            kind: "inline-review",
            version: 1,
            data: {
              messageId: item.messageId ?? null,
              text: item.text,
              phase,
            },
          },
        ],
      };
    },
  }));
  // Paseo delivers peer messages as tool calls. Lifecycle notifications
  // can carry the same tool name, so only claim an actual message event.
  cleanups.push(client.addTimelineTransformer({
    id: "inline-review-agent-message",
    query: { itemType: "tool_call" },
    transform({ item }) {
      const message = item.agentMessage;
      if (message?.event !== "message" || item.status !== "completed") return undefined;
      return {
        items: [{
          type: "plugin",
          kind: "inline-review-agent-message",
          version: 1,
          data: { callId: item.callId, sender: message.sender, text: message.text },
        }],
      };
    },
  }));
  // Reviews sent through the panel become a compact review card. Plain user
  // messages keep the host row on web and use the native card below on mobile.
  cleanups.push(client.addTimelineTransformer({
    id: "inline-review-sent",
    query: { itemType: "user_message" },
    transform({ item }) {
      if (userMessageHasHostAttachments(item)) return undefined;
      if (looksLikeSentReview(item.text)) {
        return {
          items: [
            {
              type: "plugin",
              kind: "inline-review-sent",
              version: 1,
              data: { messageId: item.messageId ?? item.clientMessageId ?? null, text: item.text },
            },
          ],
        };
      }
      // Web owns the attachment rail, lightbox, timestamp and actions. Native
      // has no DOM pass, so use the cross-platform card unless the client has
      // supplied host-owned attachment metadata that must stay native.
      if (Platform.OS === "web") return undefined;
      return {
        items: [
          {
            type: "plugin",
            kind: "user-message-card",
            version: 1,
            data: { messageId: item.messageId ?? null, ...(item.clientMessageId ? { clientMessageId: item.clientMessageId } : {}), text: item.text },
          },
        ],
      };
    },
  }));
  // Keep the host compaction label between the dotted rules.
  cleanups.push(client.addTimelineTransformer({
    id: "inline-review-compaction",
    query: { itemType: "compaction" },
    transform({ item }) {
      return {
        items: [
          {
            type: "plugin",
            kind: "compaction-divider",
            version: 1,
            data: {
              status: item.status,
              trigger: item.trigger ?? null,
              preTokens: typeof item.preTokens === "number" ? item.preTokens : null,
            },
          },
        ],
      };
    },
  }));
}

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { Pressable, Text, View, type FlatList as NativeList } from "react-native";
import { openExternalUrl, useAgent, useWorkspaceLayout, type PluginAgentPanelProps, type PluginWorkspaceLayout } from "@getpaseo/plugin/client";
import { FlatList, Icon, Loading, useToast } from "@getpaseo/plugin/client/ui";
import { HistoryChanged, readerChanged, type HistoryPage } from "../shared/history";
import { classifyLocalFileLink, type LocalFileTarget } from "../shared/markdown-parse";
import { locateReviewComment, looksLikeSentReview, type ReviewComment } from "../shared/review";
import { AgentMessageCard, PeerGroup } from "./agent-message";
import { readerRowMargins } from "./card-spacing";
import { messageColors, readableInk, readingColors } from "./colors";
import { HtmlPreviewButton, isHtmlDocument } from "./html-preview";
import { ImageGallery } from "./image-gallery";
import { MarkdownText } from "./markdown";
import { completedSourceKey } from "./markdown-compile";
import { timestampLabel } from "./message-disclosure";
import { FileRequest } from "./panel";
import { createStableParagraphs } from "./paragraph-stream";
import { positionForView, readingMark, resumeOffer, type ReadingPoint } from "./reader-mark";
import { photoAnchor, photoNotes, readerPhotos, type ReaderPhoto } from "./reader-photos";
import { questionPages } from "./reader-index";
import { buildReadingPlan, readerSections } from "./reading-sections";
import { getReadingChoice, turnFinalScopeKey } from "./turn-final-store";
import { ReaderMenu } from "./reader-menu";
import { collectResources, groupReaderRows, pendingScope, sinceReading, visibleInResults, type GroupedRow, type Resource, type ResourceSource } from "./reader-tools";
import { followup } from "./review-followup";
import { createResumeSearch, matchesReply, reviewKey, type ReaderDirection, type ReaderPosition, type ReaderRow, type ReaderStep, type SearchResult } from "./resume-history";
import { retryRead } from "./review-sync";
import { FinalCardControls, SentReviewCard, useReplyReview, type ReviewSlice } from "./timeline";
import { useReviewTranslation } from "./translations";
import { useCopy } from "./use-copy";
import { UserImageAttachments } from "./user-image-attachments";
import { useHistorySource } from "./use-history-source";
import { useReaderPosition } from "./use-reader-position";
import { usePendingComments, useReviewSender } from "./use-review";
import { centerEditor, hasTouchInput, revealClippedEditor } from "./web";

export function openReader(workspace: PluginWorkspaceLayout, agentId: string) {
  // Splitting the chat can leave less than 250px for the reader on a tablet.
  workspace.open({ panelId: "resume", params: { agentId } }, { placement: { type: "focused" } });
}

type ReaderProps = PluginAgentPanelProps<{ reviewKey?: string }>;

export function ResumePanel(props: ReaderProps) {
  const { host, workspaceId, params, revision } = props;
  // Paseo reuses the same tab when a review in chat targets this reader.
  // A new revision must not remount an unsaved editor, nor fire the jump
  // later when the user eventually saves it.
  const scope = JSON.stringify([host.id, workspaceId, params.agentId]);
  const guard = useRef<(() => boolean) | null>(null);
  const [accepted, accept] = useState({ scope, revision, params });
  useLayoutEffect(() => {
    if (scope === accepted.scope && (revision === accepted.revision || guard.current?.())) return;
    accept({ scope, revision, params });
  }, [scope, revision]);
  if (scope !== accepted.scope) return null;
  return <Reader key={scope + "/" + accepted.revision} {...props} params={accepted.params} guard={guard} />;
}

type Drafts = { epoch: string; prompt: ReaderRow; edits: Map<string, ReviewSlice["editor"]> };
type Snapshot = { kind: Exclude<SearchResult["kind"], "ready"> | "changed" | "error"; drafts?: Drafts; restore?: ReaderPosition }
  | { kind: "ready"; epoch: string; messages: ReaderRow[]; rows: Cell[]; position: ReaderPosition; hasPrevious: boolean };

function replyDocument(row: ReaderRow) {
  const stream = createStableParagraphs();
  const paragraphs = stream.update(row.text);
  return {
    text: row.text, paragraphs, refs: stream.refs,
    commentKey: completedSourceKey(Date.parse(row.timestamp ?? ""), row.text),
  };
}

type Cell = GroupedRow & { slice?: ReviewSlice; document?: ReturnType<typeof replyDocument> };
const empty: Cell[] = [];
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
function cells(rows: ReaderRow[], scope: string, previous?: Cell[]) {
  const items: Cell[] = [];
  for (const row of groupReaderRows(rows)) {
    if (row.kind !== "reply") { items.push(row); continue; }
    // Read updates usually appends to the same prompt. Keep the mounted
    // reply and every offscreen slice when its exact source is unchanged.
    const candidate = row.result && !row.gallery && /^(?: {0,3}#{1,6}\s|(?:=+|-+)[ \t]*$)/m.test(row.text);
    const old = previous?.[items.length];
    if (previous && old?.slice?.offset === 0 && sameSource(old, row) && (old.result === row.result || (!candidate && !old.slice.sections)) &&
        old.members?.length === row.members?.length && old.members?.every((member, i) => sameSource(member, row.members![i])) !== false) {
      do { items.push(previous[items.length]); } while (previous[items.length]?.slice?.offset);
      continue;
    }
    const sliced = !row.gallery && row.text.length >= 2048;
    if (!candidate && !sliced) {
      items.push({ ...row, slice: { offset: 0 } });
      continue;
    }
    const document = replyDocument(row);
    const { paragraphs, refs, commentKey } = document;
    const plan = candidate && buildReadingPlan(paragraphs, refs, row.messageId ?? commentKey, row.text);
    const sections = plan ? readerSections(plan, sliced,
      getReadingChoice(scope, JSON.stringify([row.messageId ?? null, commentKey]))) : undefined;
    if (!sliced) {
      items.push({ ...row, document, slice: { offset: 0, sections } });
      continue;
    }
    const groups: ReviewSlice["groups"] = new WeakMap();
    let offset = 0;
    do {
      let end = offset, length = 0;
      while (end < paragraphs.length && end - offset < 8 && length < 1600) length += paragraphs[end++].length;
      items.push({ ...row, document, slice: { offset, paragraphs: paragraphs.slice(offset, end), groups, sections } });
      offset = end;
    } while (offset < paragraphs.length);
  }
  return items;
}

// Keep the reader still when a new message arrives. Only a rewind or replacement
// invalidates an open snapshot. Never retain the content outside this panel.
function useHistory(agentId: string, scope: string, initialReview?: string) {
  const requested = useRef(initialReview);
  const getTimeline = useHistorySource(agentId, "reader");
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [busy, setBusy] = useState(true);
  const [updated, setUpdated] = useState(false);
  const [attempt, setAttempt] = useState<{ restore?: ReaderPosition }>({});
  const questions = useMemo(() => questionPages(getTimeline, agentId), [getTimeline, agentId, attempt]);
  const [more, setMore] = useState(false);
  const move = useRef<((direction?: ReaderStep) => void) | null>(null);
  const recent = useRef<ReturnType<typeof createResumeSearch>["recent"]>(() => []);
  const previous = useRef<HistoryPage | undefined>(undefined);
  useEffect(() => {
    let active = true;
    let stop: (() => void) | undefined;
    const invalidate = (kind: "changed" | "error", discard = false) => {
      if (!active) return;
      active = false;
      previous.current = undefined;
      stop?.();
      setSnapshot(last => {
        if (discard) return { kind };
        const restore = last?.kind === "ready" ? last.position : last?.restore;
        return { kind, drafts: interrupted(last), restore: restore?.next ? restore : undefined };
      });
      setBusy(false);
    };
    const failed = (error: unknown) => error instanceof HistoryChanged ? invalidate("changed", true) : invalidate("error");
    setBusy(true);
    setUpdated(false);
    setMore(false);
    try {
      // Reconnect directly at the interrupted block. Asking for an initial
      // tail as well would download an unrelated answer on mobile.
      const timeline = getTimeline(attempt.restore ? undefined : previous);
      const search = createResumeSearch(timeline, agentId, attempt.restore);
      recent.current = search.recent;
      const subscription = timeline.subscribe(({ agentId: source, event }) => {
        if (!active || source !== agentId) return;
        if (event.type === "replacement" || event.type === "rewind" || event.type === "subscription_restored") {
          invalidate("changed", event.type !== "subscription_restored");
        } else if (event.type === "error") invalidate("error");
        else if (readerChanged(event)) setUpdated(true);
      });
      stop = () => {
        move.current = null;
        search.cancel();
        subscription();
      };
      if (!active) stop();
      let browsing = false;
      async function read(direction?: ReaderStep) {
        if (!active) return;
        move.current = null;
        setBusy(true);
        setMore(false);
        const prior = previous.current;
        let result = await search.read(direction);
        if (!active) return;
        if (result.kind === "ready" && requested.current && reviewKey(result.rows[0]) !== requested.current) {
          result = await search.read({ reviewKey: requested.current });
          if (!active) return;
        }
        if (result.kind !== "older") requested.current = undefined;
        move.current = step => void read(step).catch(failed);
        if (result.kind === "older") {
          setMore(true);
          if (!browsing) setSnapshot(last => ({ ...result, ...(last?.kind !== "ready" && {
            drafts: last?.drafts, restore: last?.restore,
          }) }));
        } else if (result.kind === "missing" && !browsing) {
          setSnapshot(result);
        } else if (result.kind === "empty") {
          // A tools-only lead-in isn't a block. Keep the first prompt visible.
          if (browsing) setSnapshot(last => last?.kind === "ready" ? { ...last, hasPrevious: false } : last);
          else setSnapshot(result);
        } else if (result.kind === "ready") {
          const unchanged = !browsing && prior?.receipt && prior.receipt === previous.current?.receipt &&
            prior.entries[0]?.item.type === "user_message" && prior.running === previous.current.running && prior.through === previous.current.through &&
            JSON.stringify(prior.ends) === JSON.stringify(previous.current.ends) &&
            JSON.stringify(prior.hints) === JSON.stringify(previous.current.hints);
          browsing = true;
          setSnapshot(last => {
            const same = last?.kind === "ready" && last.epoch === result.epoch && sameSource(last.rows[0], result.rows[0]);
            if (unchanged && same) return last;
            const rows = cells(result.rows, scope, same ? last.rows : undefined);
            const drafts = last?.kind === "ready" ? undefined : last?.drafts;
            if (drafts?.epoch === result.epoch && sameSource(drafts.prompt, result.rows[0])) {
              for (const row of rows) {
                if (!row.slice) continue;
                const editor = drafts.edits.get(draftKey(row));
                if (editor?.atOpen === row.text) row.slice.editor = editor;
              }
            }
            return { ...result, messages: result.rows, rows };
          });
        }
        setBusy(false);
      }
      void subscription.ready.then(() => read()).catch(failed);
    } catch (error) {
      failed(error);
    }
    return () => { if (active) stop?.(); active = false; };
  }, [getTimeline, agentId, attempt, scope]);
  function refresh() {
    if (busy) return;
    setBusy(true);
    move.current = null;
    setAttempt({ restore: snapshot?.kind === "ready" ? undefined : snapshot?.restore });
  }
  return { snapshot, busy, updated, refresh, more, recent, questions, move: (direction?: ReaderStep) => move.current?.(direction) };
}

type Destination = ReadingPoint & { photo?: ResourceSource; revealPeer?: boolean; imageIndex?: number } | ReviewComment;

function findCell(rows: Cell[], destination: Destination) {
  if ("prompt" in destination) {
    const { seq, paragraph } = destination;
    return rows.find(row => (row.seq === seq || row.members?.some(m => m.seq === seq) || row.deliveries?.some(d => d.callId === String(seq))) &&
      (!row.slice?.paragraphs || (row.slice.offset <= paragraph && row.slice.offset + row.slice.paragraphs.length > paragraph)));
  }
  const first = rows.find(row => !row.slice?.offset && (matchesReply(row, destination) || row.members?.some(m => matchesReply(m, destination))));
  if (!first?.document || !first.slice?.paragraphs || destination.target?.kind === "response") return first;
  const { paragraphs, refs } = first.document;
  const index = locateReviewComment(destination, paragraphs, refs)?.paragraphIndex ?? paragraphs.length - 1;
  return rows.find(row => row.seq === first.seq && row.slice?.paragraphs &&
    row.slice.offset <= index && row.slice.offset + row.slice.paragraphs.length > index);
}

function Reader(props: ReaderProps & { guard: RefObject<(() => boolean) | null> }) {
  const { params: { agentId }, workspaceId, layout, theme } = props;
  const t = useReviewTranslation();
  const toast = useToast();
  const workspace = useWorkspaceLayout(workspaceId);
  const root = useAgent(agentId, agent => agent.cwd);
  const turnScopeId = turnFinalScopeKey(props.host.id, agentId);
  const { snapshot, busy, updated, refresh, more, recent, questions, move } = useHistory(agentId, turnScopeId, props.params.reviewKey);
  const pending = usePendingComments(agentId);
  const count = pending.length;
  const sender = useReviewSender(agentId);
  const [file, setFile] = useState<LocalFileTarget | null>(null);
  const selectedFile = useRef<{ block: string; key: string } | null>(null);
  const list = useRef<NativeList<Cell>>(null);
  const inner = useRef<View>(null);
  const seeking = useRef<number | null>(null);
  const seekVersion = useRef(0);
  const realign = useRef<(() => void) | null>(null);
  const progress = useRef<(() => void) | null>(null);
  const { host } = props;
  const initialReview = useRef(props.params.reviewKey);
  const [returnTo, setReturnTo] = useState<number>();
  const [peer, setPeer] = useState<{ row: Cell; callId: string; version: number }>();
  const [results, setResults] = useState(false);
  const [menu, setMenu] = useState<"options" | "index" | { files: Resource[] } | false>(false);
  const [destination, setDestination] = useState<Destination | null>(null);
  const [gallery, setGallery] = useState<{ photos: ReaderPhoto[]; initialIndex: number } | null>(null);
  const block = snapshot?.kind === "ready" ? snapshot : null;
  const rows = block?.rows ?? empty;
  // An appended reply can change which earlier message closes the turn.
  // Keep the mounted slices intact and filter against the fresh timeline.
  const items = useMemo(() => {
    if (!results || !block) return rows;
    return visibleInResults(rows, block.messages);
  }, [block, rows, results]);
  const scope = useMemo(() => block && count ? pendingScope(block.messages, items, pending) : undefined,
    [block, items, count, pending]);
  const scopeLabel = scope && (scope.hidden.length || scope.elsewhere.length) ? [
    t("pendingHere", { count: scope.visible.length }),
    scope.hidden.length ? t("pendingHidden", { count: scope.hidden.length }) : "",
    scope.elsewhere.length ? t("pendingElsewhere", { count: scope.elsewhere.length }) : "",
  ].filter(Boolean).join(" · ") : "";
  const { offer, viewport, remember, restore, ...tracking } = useReaderPosition(host.id, agentId, block?.epoch, block?.messages ?? empty, items);
  const updates = useMemo(() => offer?.count && block && !block.position.next
    ? sinceReading(block.messages, offer.mark, host.id, root) : [], [offer, block, host.id, root]);
  const hiddenPhotos = useMemo(() => {
    if (!results || !block) return [];
    const visible = new Set(items.flatMap(item => item.members?.map(m => m.seq) ?? [item.seq]));
    const photos = collectResources(block.messages.filter(row => row.kind === "reply" && !visible.has(row.seq) && row.text.includes("![")),
      host.id, root);
    return readerPhotos(photos, block.messages);
  }, [block, host.id, items, results, root]);
  const viewer = useMemo(() => gallery && block && {
    images: gallery.photos.map(p => p.image), initialIndex: gallery.initialIndex,
    notes: photoNotes(gallery.photos, block.messages, pending),
  }, [gallery, block, pending]);
  const following = useMemo(() => block && looksLikeSentReview(block.messages[0].text) ? followup(block.messages) : null, [block]);
  const after = useRef<() => void>(() => {});
  const showAfter = useCallback(() => after.current(), []);
  const renderItem = useCallback(({ item }: { item: Cell }) => item.slice
    ? <Reply row={item} slice={item.slice} turnScopeId={turnScopeId} theme={theme} layout={layout} agentId={agentId} root={root} open={setFile} progress={progress} />
    : <Message key={peer?.row === item ? peer.version : undefined} row={item} startAt={peer?.row === item ? peer.callId : undefined}
        after={following ? showAfter : undefined} startOpen={returnTo === item.seq || !!initialReview.current}
        theme={theme} layout={layout} host={host} agentId={agentId} root={root} open={setFile} />,
  [agentId, host, layout, theme, root, turnScopeId, returnTo, following, showAfter, peer]);
  // After reconnect the new list has never measured the offscreen draft.
  // Advance as it lays out more cells, stopping as soon as the target
  // mounts or the user takes over. The estimated total height can stay the
  // same even after taller cells mount, so retry on a new batch too.
  const seek = useCallback((index: number) => {
    seeking.current = null;
    const row = items[index];
    if (row && (!row.slice || row.slice.onReveal || row.slice.onMount)) {
      list.current?.scrollToIndex({ index, animated: false, viewPosition: row.slice?.onReveal ? 0.5 : 0 });
    }
  }, [items]);
  const advance = useCallback(({ index, averageItemLength }: { index: number; averageItemLength: number }) => {
    seeking.current = index;
    list.current?.scrollToOffset({ offset: index * averageItemLength, animated: false });
  }, []);
  const measured = useCallback(() => {
    if (seeking.current !== null) seek(seeking.current);
    realign.current?.();
  }, [seek]);
  const cancelSeek = useCallback(() => {
    seekVersion.current++;
    realign.current = null;
    progress.current = null;
    if (seeking.current === null) return;
    const slice = items[seeking.current]?.slice;
    if (slice) slice.onReveal = slice.onMount = undefined;
    seeking.current = null;
  }, [items]);
  useEffect(() => cancelSeek, [cancelSeek]);
  const blockId = block && JSON.stringify([block.epoch, block.position.seq]);
  const viewId = blockId && blockId + "/" + results;
  const previousView = useRef<string | null>(null);
  const hiddenPosition = useRef<ReadingPoint | null>(null);
  useLayoutEffect(() => {
    if (!block || viewId === previousView.current) return;
    previousView.current = viewId;
    setPeer(undefined);
    if (destination) return;
    const saved = restore();
    const point = saved && positionForView(saved, items);
    if (point) setDestination(point);
  }, [block, viewId, destination, restore, items]);
  function toggleResults() {
    setMenu(false);
    if (!block || busy || editing()) return;
    cancelSeek();
    remember();
    const point = restore();
    if (!results) {
      hiddenPosition.current = point && !visibleInResults(rows, block.messages).some(row => row.seq === point.seq)
        ? point : null;
    } else {
      const original = hiddenPosition.current;
      if (original && original.prompt === block.position.seq && original.epoch === block.epoch) setDestination(original);
      hiddenPosition.current = null;
    }
    setResults(!results);
  }
  useEffect(() => {
    if (!destination || busy || more) return;
    if (!block) { setDestination(null); return; }
    const marked = "prompt" in destination;
    const target = marked ? destination.prompt === block.position.seq &&
      resumeOffer([destination], host.id, agentId, block.epoch, block.messages)?.mark : destination;
    const row = target && findCell(rows, target);
    if (row && results && !items.includes(row)) { setResults(false); return; }
    setDestination(null);
    if (!row) { toast.show(t("missingPosition")); return; }
    const index = items.indexOf(row);
    const slice = row.slice;
    if (!slice) {
      if (marked && destination.revealPeer && row.kind === "peer") {
        setPeer({ row, callId: String(destination.seq), version: seekVersion.current });
      }
      return seek(index);
    }
    if (marked && destination.imageIndex != null && row.gallery) {
      const id = row.members?.find(m => m.seq === destination.seq)?.messageId;
      const member = id && row.gallery.byId.get(id);
      if (member && destination.imageIndex < member.images.length) {
        const position = row.gallery.position;
        const index = member.offset + destination.imageIndex;
        if (position.reveal?.current) position.reveal.current(index);
        else position.remember(index, false, false);
      }
    }
    const key = marked ? destination.paragraph : destination.id;
    const photo = marked ? destination.photo : undefined;
    const source = photo && block.messages.find(m => m.seq === photo.seq);
    const galleryId = row.gallery ? source?.messageId : undefined;
    const inset = marked ? destination.inset : undefined;
    const paragraph = marked ? destination.paragraph : row.document
      ? locateReviewComment(destination, row.document.paragraphs, row.document.refs)?.paragraphIndex : undefined;
    const expanded = paragraph !== undefined && (inset === undefined || !slice.anchors?.has(paragraph))
      && slice.sections?.reveal(paragraph);
    const version = seekVersion.current;
    function reveal() {
      if (version !== seekVersion.current) return;
      progress.current = null;
      seeking.current = null;
      if (photo) {
        const anchor = source && photoAnchor(photo, source);
        if (!anchor || !slice?.comment) return toast.show(t("missingPosition"));
        if (layout.platform !== "web") slice.onReveal = view => {
          if (inner.current) view.measureLayout(inner.current, (_, y) => {
            if (version === seekVersion.current) list.current?.scrollToOffset({ offset: Math.max(0, y - 64), animated: false });
          });
        };
        slice.comment({ ...anchor, galleryId });
        return;
      }
      const view = slice?.anchors?.get(key);
      if (!view) return toast.show(t("missingPosition"));
      if (layout.platform === "web") return centerEditor(view, marked ? "start" : "center", inset);
      if (inner.current) view.measureLayout(inner.current, (_, y) => {
        if (version === seekVersion.current && slice?.anchors?.get(key) === view) {
          list.current?.scrollToOffset({ offset: Math.max(0, y - (marked ? inset ?? 8 : 64)), animated: false });
        }
      });
    }
    // Even a mounted paragraph can be clamped to the first batch. Its
    // initial size event can arrive after the jump, before the list grows.
    const align = () => {
      if (version !== seekVersion.current) return;
      if (photo) return reveal();
      const deadline = Date.now() + 1000;
      realign.current = () => {
        const retry = Date.now() < deadline && slice.anchors?.has(key);
        // Comments get one correction. Bookmarks follow later batches
        // until the user takes over or the initial layout window ends.
        if (!marked || !retry) realign.current = null;
        if (retry) reveal();
      };
      reveal();
    };
    if (slice.mounted || slice.anchors?.size) {
      if (expanded) requestAnimationFrame(() => requestAnimationFrame(align));
      else if (marked) align();
      else reveal();
    } else {
      let scheduled = false;
      progress.current = () => {
        if (scheduled || seeking.current === null) return;
        scheduled = true;
        requestAnimationFrame(() => requestAnimationFrame(() => {
          scheduled = false;
          if (version === seekVersion.current) measured();
        }));
      };
      // Wait for the list's leading spacer to settle before measuring the
      // paragraph. Do not steal the scroll back after a touch or navigation.
      slice.onMount = () => {
        progress.current = null;
        seeking.current = null;
        requestAnimationFrame(() => requestAnimationFrame(align));
      };
      seek(index);
    }
  }, [block, items, rows, results, busy, more, destination, layout.platform, host.id, agentId, seek, measured, t, toast]);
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
  useLayoutEffect(() => {
    props.guard.current = () => {
      if (snapshot?.kind === "ready" || !snapshot?.drafts) return editing();
      toast.show(t("finishComment"));
      return true;
    };
    return () => { props.guard.current = null; };
  });
  after.current = () => {
    if (!block || !following || busy || editing()) return;
    setReturnTo(block.position.seq);
    jumpTo({ seq: following.seq, paragraph: 0 });
  };
  useEffect(() => {
    if (!block || busy || more || !initialReview.current) return;
    const matches = reviewKey(block.messages[0]) === initialReview.current;
    initialReview.current = undefined;
    if (matches) after.current();
  }, [block, busy, more]);
  function visit(prompt: number) {
    setMenu(false);
    if (!block || busy || editing()) return;
    cancelSeek();
    remember();
    setDestination(null);
    if (prompt === block.position.seq) list.current?.scrollToOffset({ offset: 0, animated: false });
    else move({ prompt });
  }
  function jumpTo({ seq, paragraph, image }: ResourceSource) {
    const row = block?.messages.find(row => row.seq === seq);
    if (block && row) locate({ ...readingMark(host.id, agentId, block.epoch, block.messages[0], row, paragraph),
      revealPeer: row.kind === "peer", imageIndex: image?.index });
  }
  function locate(target: Destination) {
    setMenu(false);
    if (!block || busy || editing()) return;
    cancelSeek();
    remember();
    if ("prompt" in target) {
      if (target.prompt !== block.position.seq) move({ prompt: target.prompt });
    } else if (!block.messages.some(row => matchesReply(row, target))) {
      if (target.messageId) move({ messageId: target.messageId });
      else if (target.sourceKey) move({ sourceKey: target.sourceKey });
      else return toast.show(t("missingPosition"));
    }
    setDestination(target);
  }
  function commentPhoto(index: number) {
    const photo = gallery?.photos[index];
    const row = photo && block?.messages.find(m => m.seq === photo.source.seq);
    setGallery(null);
    if (!photo?.editable || !row || !block) return;
    locate({ ...readingMark(host.id, agentId, block.epoch, block.messages[0], row, photo.source.paragraph), photo: photo.source });
  }
  function openResource(resource: Resource, files: Resource[]) {
    setMenu(false);
    const { target } = resource;
    if (resource.kind === "image") {
      if (!block) return;
      const photos = readerPhotos(files, block.messages);
      const initialIndex = photos.findIndex(photo => photo.resource === resource);
      if (initialIndex >= 0) setGallery({ photos, initialIndex });
    } else if (typeof target === "string") {
      void openExternalUrl(target).catch(() => toast.error(t("missingLink")));
    } else setFile(target);
  }
  const { colors, fontSize } = theme;
  const accent = readableInk(colors.accent, colors.surface0);
  const padding = layout.compact ? 12 : 18;
  const content = useMemo(() => ({ paddingHorizontal: padding, paddingBottom: 28 }), [padding]);
  const label = { color: accent, fontSize: fontSize?.base ?? 14 };
  const viewportHeight = useRef(0);
  const [width, setWidth] = useState(layout.compact ? 360 : 640);
  const earlier = snapshot?.kind === "ready" && !!snapshot.position.next;
  const arrows = snapshot?.kind === "ready" && (snapshot.hasPrevious || earlier);
  // Reserve the same space for Refresh, Latest and Read updates. The arrows
  // must stay under the user's finger when a block or the live status changes.
  // Six touch targets plus the separator can fit a narrow split pane if
  // we give up the outer gutters before wrapping the last button.
  const barPadding = Math.min(padding, Math.max(0, (width - 6 * 44 - 1) / 2));
  const scale = Math.max(1, (fontSize?.base ?? 14) / 14);
  const space = (width - barPadding * 2 - (arrows ? 95 : 0) - (block ? 48 : 0)) / scale;
  const tight = space < (count ? 400 : 250);
  const narrow = count > 0 && space < 285;
  const iconsOnly = space < (count ? 220 : 184);
  const endWidth = iconsOnly ? 44 : tight ? 90 : 120;
  const action = { flexDirection: "row", alignItems: "center", gap: tight ? 4 : 6, minHeight: 44, minWidth: 44 } as const;
  const sendLabel = t(sender.running ? "queue" : "sendReview");
  const refreshLabel = t(busy ? "loading" : updated ? "readNew" : earlier ? "latestBlock" : "refresh");
  const jump = earlier && !busy && !updated;
  const disabled = sender.busy || sender.status !== "ready";
  const onAccent = count ? readableInk(colors.accentForeground, colors.accent) : "";
  const filter = results ? readingColors(colors) : null;
  function navigate(direction?: ReaderDirection) {
    if (busy || editing()) return;
    if (direction) { cancelSeek(); remember(); setDestination(null); }
    move(direction);
  }
  const continuation = offer && !earlier ? <Pressable accessibilityRole="button" disabled={busy}
          onPress={() => locate(offer.mark)} style={{ ...action, marginVertical: 6, paddingHorizontal: 10, paddingVertical: 8,
            borderRadius: 10, backgroundColor: colors.surface1, gap: 10 }}>
          <Icon name="Bookmark" color={accent} size={16} />
          <View style={{ flex: 1, gap: 3 }}>
            <Text style={{ ...label, fontWeight: "500" }}>{t("continueFrom", { time: timestampLabel(new Date(offer.mark.time)) })}</Text>
            {!!offer.count && <Text style={{ color: colors.foregroundMuted, fontSize: fontSize?.sm ?? 12 }}>
              {t("newMessages", { count: offer.count })}
            </Text>}
          </View>
          <Icon name="ArrowRight" color={accent} size={16} />
        </Pressable> : null;
  // A mobile browser dispatches a click at the release coordinates.
  // Mounting the sheet under a finger would send that click to its backdrop.
  const held = useRef<ReaderDirection | null>(null);
  function arrow(direction: ReaderDirection, available: boolean) {
    const back = direction === "previous";
    return <Pressable accessibilityRole="button" accessibilityLabel={t(back ? "previousBlock" : "nextBlock")}
      disabled={!available || busy} onPress={() => navigate(direction)} accessibilityHint={t("questions")}
      onLongPress={() => {
        if (layout.platform === "web") held.current = direction;
        else setMenu("index");
      }}
      onPressOut={() => {
        if (held.current !== direction) return;
        held.current = null;
        requestAnimationFrame(() => setMenu("index"));
      }}
      style={({ pressed }) => ({
        width: 44, height: 44, alignItems: "center", justifyContent: "center",
        opacity: !available || busy ? 0.4 : pressed ? 0.65 : 1,
      })}>
      <Icon name={back ? "ChevronLeft" : "ChevronRight"} size={18} color={available ? colors.foreground : colors.foregroundMuted} />
    </Pressable>;
  }
  return <View style={{ flex: 1, width: "100%", maxWidth: 860, alignSelf: "center", backgroundColor: colors.surface0 }}>
    <View onLayout={event => setWidth(event.nativeEvent.layout.width)}
      style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap",
        columnGap: width < 310 ? 0 : narrow ? 4 : 6, paddingHorizontal: barPadding }}>
      <Pressable accessibilityRole="button" accessibilityLabel={t("backToChat")}
        style={[action, arrows && !count && { minWidth: endWidth }]} onPress={() => {
        if (editing()) return;
        try { workspace.open({ panelId: "paseo/agent", params: { agentId } }); }
        catch { toast.error(t("historyError")); }
      }}>
        <Icon name="ArrowLeft" size={16} color={colors.foreground} />
        {!iconsOnly && <Text style={{ ...label, color: colors.foreground }}>{t(tight ? "shortChat" : "backToChat")}</Text>}
      </Pressable>
      {arrows && <View style={{ flexDirection: "row", alignItems: "center" }}>
        <View pointerEvents="none" style={{ position: "absolute", top: 4, bottom: 4, left: 0, right: 0,
          borderRadius: 9, backgroundColor: colors.surface1 }} />
        {arrow("previous", snapshot.hasPrevious)}
        <View style={{ width: 1, height: 16, backgroundColor: colors.border }} />
        {arrow("next", earlier)}
      </View>}
      {count > 0 && <Pressable accessibilityRole="button" accessibilityLabel={[sendLabel, t("pendingCount", { count }), scopeLabel].filter(Boolean).join(" · ")}
        disabled={disabled} onPress={() => { if (!editing()) void sender.send(); }}
        style={({ pressed }) => ({ ...action, justifyContent: "center", opacity: disabled ? 0.55 : pressed ? 0.8 : 1 })}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "center", minHeight: 36, minWidth: 44,
          paddingHorizontal: narrow ? 5 : 10, gap: narrow ? 4 : 6, borderRadius: 9, backgroundColor: colors.accent }}>
          <Icon name="Send" size={15} color={onAccent} />
          <Text style={{ ...label, color: onAccent, fontWeight: "600" }}>
            {narrow ? count : `${layout.compact || tight ? t("send") : sendLabel} (${count})`}
          </Text>
        </View>
      </Pressable>}
      {block && <Pressable accessibilityRole="button" accessibilityLabel={t("readerOptions")} disabled={busy}
        accessibilityState={{ selected: results }} onPress={() => setMenu("options")}
        style={{ ...action, justifyContent: "center" }}>
        <View style={{ justifyContent: "center", alignItems: "center", width: 36, height: 36, borderRadius: 9,
          backgroundColor: filter?.badge }}>
          <Icon name="ListFilter" size={18} color={filter?.ink ?? colors.foreground} />
          {filter && <View style={{ position: "absolute", right: 4, top: 4, width: 6, height: 6, borderRadius: 3, backgroundColor: filter.ink }} />}
        </View>
      </Pressable>}
      {snapshot?.kind === "ready" || snapshot?.kind === "empty" ? (
        <Pressable accessibilityRole="button" accessibilityLabel={refreshLabel} disabled={busy}
          onPress={() => { if (!editing()) { remember(); setDestination(null); refresh(); } }}
          style={{ ...action, minWidth: endWidth, justifyContent: iconsOnly ? "center" : "flex-end" }}>
          <Icon name={jump ? "ChevronsRight" : "RefreshCw"} size={16} color={accent} />
          {!iconsOnly && <Text style={label}>{jump ? t("latest") : !busy && updated && tight ? t("shortUpdates") : refreshLabel}</Text>}
          {iconsOnly && updated && <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: accent }} />}
        </Pressable>
      ) : null}
    </View>
    {returnTo !== undefined && returnTo === block?.position.seq &&
      <Pressable accessibilityRole="button" onPress={() => {
        if (busy || editing()) return;
        cancelSeek();
        setReturnTo(undefined);
        list.current?.scrollToOffset({ offset: 0, animated: false });
      }} style={{ ...action, gap: 6, paddingHorizontal: padding }}>
        <Icon name="ArrowUpLeft" size={16} color={accent} /><Text style={label}>{t("returnReview")}</Text>
      </Pressable>}
    {!!scopeLabel && <Pressable accessibilityRole="button" onPress={() => setMenu("options")} disabled={busy}
      style={{ flexDirection: "row", alignItems: "center", justifyContent: "center", paddingHorizontal: padding,
        minHeight: 40, gap: 5, paddingVertical: 5 }}>
      <Icon name="MessageSquareText" size={14} color={accent} />
      <Text style={{ flexShrink: 1, color: readableInk(colors.foregroundMuted, colors.surface0), fontSize: fontSize?.sm ?? 12 }}>{scopeLabel}</Text>
      <Icon name="ChevronRight" color={colors.foregroundMuted} size={13} />
    </Pressable>}
    {snapshot?.kind === "ready" && more && <Pressable accessibilityRole="button" style={{ ...action, paddingHorizontal: padding }}
      onPress={() => navigate()}>
      <Text style={label}>{t("keepLooking")}</Text>
    </Pressable>}
    {sender.status === "failed" && <Pressable accessibilityRole="button" onPress={() => void retryRead()}
      style={{ ...action, paddingHorizontal: padding }}>
      <Text style={label}>{t("readFailed")} {t("retry")}</Text>
    </Pressable>}
    {snapshot?.kind === "ready" ? (
      <View ref={viewport} collapsable={false} onTouchStart={cancelSeek} style={{ flex: 1 }}
        onLayout={layout.platform !== "web" ? undefined : ({ nativeEvent: { layout: { height } } }) => {
          const previous = viewportHeight.current;
          viewportHeight.current = height;
          if (!viewport.current || !height || height >= previous) return;
          for (const { slice } of items) if (slice?.view) revealClippedEditor(viewport.current, slice.view);
        }}>
      <FlatList
        key={JSON.stringify([snapshot.epoch, snapshot.rows[0].seq, results])}
        ref={list} innerViewRef={layout.platform === "web" ? undefined : inner as RefObject<View>}
        data={items} keyExtractor={cellKey} renderItem={renderItem}
        {...tracking} scrollEventThrottle={120}
        onScrollToIndexFailed={advance} onContentSizeChange={measured} onScrollBeginDrag={cancelSeek}
        initialNumToRender={layout.compact ? 3 : 5} maxToRenderPerBatch={4} windowSize={layout.compact ? 3 : 5}
        keyboardShouldPersistTaps="handled" contentContainerStyle={content} pointerEvents={busy ? "none" : "auto"}
        ListHeaderComponent={!updates.length && !hiddenPhotos.length ? continuation : <>
        {continuation}
        {!!updates.length && <View style={{ paddingVertical: 6, gap: 4 }}>
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize?.sm ?? 12 }}>{t("sinceReading")}</Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {updates.map(({ kind, count, files, ...source }) => <Pressable key={kind} accessibilityRole="button"
              onPress={() => files ? setMenu({ files }) : jumpTo(source)}
              style={{ ...action, minHeight: 40, backgroundColor: colors.surface1, borderRadius: 9, paddingHorizontal: 10 }}>
              <Icon name={({ answers: "MessageSquare", peers: "Bot", errors: "TriangleAlert", photos: "Images", files: "Paperclip" })[kind]}
                color={kind === "errors" ? colors.statusDanger : accent} size={15} />
              <Text style={{ color: colors.foreground, fontSize: fontSize?.sm ?? 12 }}>
                {t(({ answers: "updatesAnswers", peers: "updatesPeers", errors: "updatesErrors", photos: "updatesPhotos",
                  files: "updatesFiles" } as const)[kind], { count })}
              </Text>
            </Pressable>)}
          </View>
        </View>}
        {!!hiddenPhotos.length && <Pressable accessibilityRole="button" onPress={() => setGallery({ photos: hiddenPhotos, initialIndex: 0 })}
          style={{ ...action, alignSelf: "flex-start", gap: 6, paddingHorizontal: 10, backgroundColor: colors.surface1, borderRadius: 9 }}>
          <Icon name="Images" color={accent} size={16} /><Text style={label}>{t("showPhotos", { count: hiddenPhotos.length })}</Text>
        </Pressable>}
        </>}
        ListFooterComponent={items.length === 1 ? <View style={{ alignItems: "center", paddingVertical: 16, gap: 4 }}>
          <Text style={{ ...label, textAlign: "center", color: readableInk(colors.foregroundMuted, colors.surface0) }}>{t(results ? "noResult" : "noReplies")}</Text>
          {results && <Pressable accessibilityRole="button" style={action} onPress={toggleResults}>
            <Text style={label}>{t("showProgress")}</Text>
          </Pressable>}
        </View> : null}
      />
      </View>
    ) : busy ? <Loading /> : (
      <View style={{ flex: 1, justifyContent: "center", alignItems: "center", padding }}>
        <Text accessibilityLiveRegion="polite" style={{ ...label, textAlign: "center", color: colors.foregroundMuted }}>
          {t(snapshot?.kind === "empty" ? "noPrompt" : snapshot?.kind === "older" ? "olderPrompt"
            : snapshot?.kind === "changed" ? "historyChanged" : snapshot?.kind === "missing" ? "missingPosition" : "historyError")}
        </Text>
        {snapshot?.kind !== "empty" && <Pressable accessibilityRole="button" style={action}
          onPress={snapshot?.kind === "older" ? () => navigate() : refresh}>
          <Text style={label}>{t(snapshot?.kind === "older" ? "keepLooking" : "retry")}</Text>
        </Pressable>}
      </View>
    )}
    {menu && block && <ReaderMenu theme={theme} host={host.id} loadQuestions={questions.load} root={root} messages={block.messages}
      results={results} toggle={toggleResults} scope={scope} mode={menu} jump={jumpTo}
      index={() => questions.current(block, recent.current())} visit={visit}
      headings={rows.flatMap(row => row.slice?.offset === 0 && row.slice.sections
        ? row.slice.sections.plan.sections.map(({ title, paragraph }) => ({ title, paragraph, seq: row.seq })) : [])}
      last={selectedFile.current?.block === blockId ? selectedFile.current.key : undefined}
      select={key => { if (blockId) selectedFile.current = { block: blockId, key }; }}
      close={() => setMenu(false)} locate={locate} open={openResource} />}
    {viewer && gallery && <ImageGallery {...viewer} theme={theme} compact={layout.compact} viewerOnly
      canComment={index => gallery.photos[index].editable} onImageComment={(_, index) => commentPhoto(index)}
      resolveFile={href => /^(?:https?:\/\/|data:image\/)/i.test(href) ? null : { path: href }}
      onLocalFilePress={target => { setGallery(null); setFile(target); }} onViewerClose={() => setGallery(null)} />}
    {file && <FileRequest target={file} {...{ workspaceId, agentId, theme, layout }} close={() => setFile(null)} />}
  </View>;
}

type CellProps = Pick<PluginAgentPanelProps, "theme" | "layout"> & {
  row: Cell;
  agentId: string;
  root?: string | null;
  open(file: LocalFileTarget): void;
};

const Reply = memo(function Reply({ row, slice, theme, layout, agentId, root, open, progress, turnScopeId }: CellProps & {
  slice: ReviewSlice; turnScopeId: string; progress: RefObject<(() => void) | null>;
}) {
  const t = useReviewTranslation();
  const { colors, fontSize } = theme;
  const document = useMemo(() => row.document ?? replyDocument(row), [row]);
  useLayoutEffect(() => {
    slice.mounted = true;
    const reveal = slice.onMount;
    slice.onMount = undefined;
    if (reveal) reveal();
    else progress.current?.();
    return () => { slice.mounted = false; };
  }, [slice, progress]);
  const { text, paragraphs, refs, commentKey } = document;
  const { body, responseButton, commentResponse, reading } = useReplyReview({
    agentId, data: { messageId: row.messageId ?? null, text, phase: "complete" },
    theme, layout, paragraphs, refs, commentKey, stream: document, revealed: text, slice, gallery: row.gallery, turnScopeId,
    workspaceRoot: root ?? null, onLocalFilePress: open,
  });
  const first = !slice.offset;
  const last = !slice.paragraphs || slice.offset + slice.paragraphs.length === paragraphs.length;
  const touch = layout.compact || hasTouchInput(layout);
  const ink = readableInk(colors.accent, colors.surface1);
  const projection = reading.rows;
  if (!first && !last && projection && slice.paragraphs?.every((_, i) =>
      projection[i + slice.offset]?.every(part => part === "hidden"))) return null;
  return <View onLayout={reading.onLayout} style={{
    ...readerRowMargins, gap: layout.compact ? 6 : 8, paddingHorizontal: 12, paddingTop: touch ? 2 : 12, paddingBottom: 12,
    borderRadius: 10, backgroundColor: colors.surface1, borderLeftWidth: 3, borderLeftColor: ink,
    ...(!first && { marginTop: 0, paddingTop: layout.compact ? 6 : 8, borderTopLeftRadius: 0, borderTopRightRadius: 0 }),
    ...(!last && { marginBottom: 0, paddingBottom: 0, borderBottomLeftRadius: 0, borderBottomRightRadius: 0 }),
  }}>
    {first && <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", justifyContent: "space-between",
      marginRight: touch ? -6 : 0 }}>
      <View style={{ flexDirection: "row", alignItems: "center" }}>
        <Text style={{ color: ink, fontWeight: "600", fontSize: fontSize?.sm ?? 12 }}>{t("assistant")}</Text>
        <Pressable ref={responseButton} accessibilityRole="button" accessibilityLabel={t("commentResponse")}
          onPress={commentResponse} hitSlop={touch ? 0 : 6}
          style={{ minWidth: touch ? 44 : 36, minHeight: touch ? 44 : 32, justifyContent: "center", alignItems: "center" }}>
          <Icon name="MessageSquare" size={touch ? 16 : 15} color={readableInk(colors.foregroundMuted, colors.surface1)} />
        </Pressable>
      </View>
      <FinalCardControls timestamp={new Date(row.timestamp ?? NaN)} text={text} theme={theme} platform={layout.platform} compact={layout.compact} />
    </View>}
    {first && reading.selector && <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center",
      justifyContent: "space-between", gap: 6 }}>
      {reading.selector}
      {projection && reading.footer}
    </View>}
    {body}
    {last && !projection && reading.footer}
  </View>;
});

const Message = memo(function Message(input: CellProps & Pick<PluginAgentPanelProps, "host"> & { after?: () => void; startOpen?: boolean; startAt?: string }) {
  const { row, host, layout, theme, agentId } = input;
  const { text, sender } = row;
  const timestamp = new Date(row.timestamp ?? NaN);
  const props = { theme, layout, host, agentId, timestamp, inReader: true };
  if (row.kind === "peer" && sender) {
    const item = { type: "plugin", version: 1, kind: "inline-review-agent-message", data: { sender, callId: String(row.seq), text } } as const;
    return row.deliveries ? <PeerGroup {...props} item={item} deliveries={row.deliveries} startAt={input.startAt} />
      : <AgentMessageCard {...props} item={item} startOpen={!!input.startAt} />;
  }
  if (row.kind === "user" && !row.images?.length && looksLikeSentReview(text)) return <SentReviewCard {...props} after={input.after} startOpen={input.startOpen}
    item={{ type: "plugin", version: 1, kind: "inline-review-sent", data: { messageId: row.messageId ?? null, text } }} />;
  return <PlainMessage {...input} timestamp={timestamp} />;
});

function PlainMessage({ row, layout, theme, root, open, timestamp }: CellProps & { timestamp: Date }) {
  const t = useReviewTranslation();
  const { colors, fontSize } = theme;
  const { text } = row;
  const { copied, copy } = useCopy(text);
  const user = row.kind === "user";
  const touch = user && !!text.trim() && (layout.compact || hasTouchInput(layout));
  const palette = user ? messageColors("user", colors.surface1) : null;
  const background = palette?.background ?? colors.surface1;
  if (row.kind === "failure") return <View style={{ ...readerRowMargins, flexDirection: "row", gap: 8,
    alignItems: "center", padding: 12, backgroundColor: colors.surface1, borderRadius: 10 }}>
    <Icon name="TriangleAlert" size={16} color={colors.statusDanger} />
    <Text style={{ flex: 1, color: colors.foreground, fontSize: fontSize?.base ?? 14 }}>{t("toolFailure")}</Text>
    {Number.isFinite(timestamp.getTime()) && <Text style={{ color: colors.foregroundMuted, fontSize: fontSize?.sm ?? 12 }}>
      {timestampLabel(timestamp)}
    </Text>}
  </View>;
  const ink = row.kind === "error" ? colors.statusDanger : palette?.ink ?? readableInk(colors.accent, background);
  return <View style={{ ...readerRowMargins, paddingHorizontal: 12, paddingTop: touch ? 2 : 12, paddingBottom: 12,
    borderRadius: 10, backgroundColor: background,
    borderLeftWidth: 3, borderLeftColor: ink }}>
    <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center",
      marginBottom: touch ? 4 : 8, marginRight: touch ? -6 : 0 }}>
      <Text style={{ color: ink, fontWeight: "600", fontSize: fontSize?.sm ?? 12 }}>{t(user ? "you" : row.kind === "error" ? "error" : "assistant")}</Text>
      <View style={{ flexDirection: "row", alignItems: "center", gap: touch ? 3 : 6 }}>
        <Text style={{ color: readableInk(colors.foregroundMuted, background), fontSize: fontSize?.sm ?? 12 }}>
          {Number.isFinite(timestamp.getTime()) ? timestampLabel(timestamp) : ""}
        </Text>
        {user && !!text.trim() && <Pressable accessibilityRole="button" accessibilityLiveRegion="polite"
          accessibilityLabel={t(copied ? "copiedUser" : "copyUser")} onPress={() => void copy()} hitSlop={touch ? 0 : 8}
          style={{ minWidth: touch ? 44 : 28, minHeight: touch ? 44 : 26, alignItems: "center", justifyContent: "center" }}>
          <Icon name={copied ? "Check" : "Copy"} size={touch ? 16 : 14} color={copied ? ink : readableInk(colors.foregroundMuted, background)} />
        </Pressable>}
      </View>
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
}

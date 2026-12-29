import { readableInk } from "./colors";
import { fileLabel } from "./file-ui";
import { useReviewTranslation } from "./translations";
import type { PluginTheme } from "@getpaseo/plugin";
import { usePaseo, useRpc } from "@getpaseo/plugin/client";
import { FlatList, Icon } from "@getpaseo/plugin/client/ui";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type Ref } from "react";
import {
  ActivityIndicator, Image, Modal, PanResponder, Platform, Pressable, SafeAreaView, ScrollView, Text, View,
  type FlatList as NativeFlatList, type ImageStyle, type StyleProp,
} from "react-native";
import { decodeMarkdownPath, type InlineToken, type LocalFileResolver, type LocalFileTarget } from "../shared/markdown-parse";
import { descriptiveImageAlt } from "../shared/review-target";
import { COMPACT_IMAGE_VIEWER_MAX_BYTES, FILE_TRANSFER_CHUNK_BYTES, downloadInfoRpc } from "../shared/review";
import { localImagePreviewRpc, openLocalFileRpc } from "./image-rpc";
import { retainFullImage, retainImagePreview, retryFullImage, retryImagePreview, type FullImageLoader, type ThumbnailState } from "./image-preview-store";
import { hasTouchInput, listenImageViewerKeys, useStepFocus } from "./web";
import { useDownload } from "./use-download";
import { comparisonIndex, matchesSlot, updateComparison, type Comparison, type SharedZoom } from "./compare";
import { ZoomableImage } from "./image-zoom";
import type { TimelineGallery } from "./timeline-gallery";

export type GalleryImage = Extract<InlineToken, { type: "image" }> & { sourceId?: string };
type ImageTarget = LocalFileTarget & { literalPath?: string; checkLiteral?(path: string): void };

// Provider paths can contain a literal "%23" whereas Markdown uses it for
// "#". Prefer Markdown. Only consider another basename in the same folder
// after ENOENT, never another directory or an alternate URL.
function literalImagePath(url: string, path: string): string | undefined {
  if (!url.includes("%") || /^(?:[a-z][a-z0-9+.-]*:|[~/\\])/i.test(url) || /[?#]/.test(url)) return;
  const name = url.split(/[\\/]/).pop()!;
  const decoded = decodeMarkdownPath(name);
  if (name === decoded || /[\\/\0]/.test(decoded) || !path.endsWith("/" + decoded)) return;
  return path.slice(0, -decoded.length) + name;
}

function checkMissingImage(target: ImageTarget, next: ThumbnailState) {
  if (target.literalPath && next.status === "error" && next.message.startsWith("ENOENT:")) {
    target.checkLiteral?.(target.literalPath);
  }
}

function useImageTarget(resolveFile?: LocalFileResolver) {
  const info = useRpc(downloadInfoRpc);
  const [literals, setLiterals] = useState<{ owner: typeof info; paths: Set<string> }>();
  const lookup = useMemo(() => {
    const pending = new Set<string>();
    function checkLiteral(path: string) {
      if (pending.has(path)) return;
      pending.add(path);
      // Check existence without fetching the original. If neither name
      // exists, keep the first one so Retry can recover a delayed file.
      void info({ path }).then(() => {
        if (!pending.delete(path)) return;
        setLiterals(current => ({
          owner: info, paths: new Set(current?.owner === info ? current.paths : []).add(path),
        }));
      }, () => pending.delete(path));
    }
    return { pending, checkLiteral };
  }, [info]);
  // Late replies from the old host must not replace the new host's choices.
  useEffect(() => () => lookup.pending.clear(), [lookup]);
  return (item: GalleryImage): ImageTarget | null => {
    const target = resolveFile?.(item.url, { image: true });
    if (!target) return null;
    const literalPath = literalImagePath(item.url, target.path);
    if (!literalPath) return target;
    if (literals?.owner === info && literals.paths.has(literalPath)) return { path: literalPath };
    return { ...target, literalPath, checkLiteral: lookup.checkLiteral };
  };
}

const THUMBNAIL_WIDTH = 76;
const THUMBNAIL_HEIGHT = 58;
const GENERATED_IMAGE_NAME = /^(?:[a-f0-9]{24,}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})(?:\.[a-z0-9]+)?$/i;

function imageLabel(image: GalleryImage, t: ReturnType<typeof useReviewTranslation>, target: LocalFileTarget | null): string {
  const alt = descriptiveImageAlt(image.alt);
  const label = alt ? alt
    : target ? target.path.split(/[\\/]/).pop()
    : /^data:/i.test(image.url) ? ""
    : decodeMarkdownPath(image.url.split(/[?#]/)[0].split(/[\\/]/).pop() || "");
  return !label || GENERATED_IMAGE_NAME.test(label) ? t("unnamedImage") : label;
}

function ImageCaption({ label, theme, fontSize = 12 }: {
  label: string;
  theme: PluginTheme;
  fontSize?: number;
}) {
  return (
    <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center" }}>
      {fileLabel(label, { color: theme.colors.foreground, fontSize, fontWeight: "500" })}
    </View>
  );
}

function previewProfile(compact: boolean) {
  const maxEdge = compact ? 320 : 640;
  const quality = compact ? 65 : 78;
  return { maxEdge, quality };
}

function ImagePreview({ image, target, theme, compact, enabled, count = 1, thumbnail, onLoad, onOpen, buttonRef }: {
  image: GalleryImage;
  target: ImageTarget | null;
  theme: PluginTheme;
  compact: boolean;
  enabled: boolean;
  count?: number;
  thumbnail?: boolean;
  onLoad(): void;
  onOpen(): void;
  buttonRef?: Ref<View>;
}) {
  const t = useReviewTranslation();
  // The installation API is shared by the main preview and its thumbnail
  // strip, while identical paths on other daemons have a different owner.
  const scope = usePaseo();
  const loadThumbnail = useRpc(localImagePreviewRpc);
  const [state, setState] = useState<ThumbnailState>({ status: "idle" });
  const [remoteError, setRemoteError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const { maxEdge, quality } = previewProfile(compact);
  useEffect(() => {
    if (!target) return;
    return retainImagePreview(target.path, loadThumbnail, next => {
      if (enabled) checkMissingImage(target, next);
      setState(next);
    }, {
      autoLoad: enabled, maxEdge, quality, scope,
    });
  }, [enabled, loadThumbnail, maxEdge, quality, scope, target?.path, target?.literalPath, target?.checkLiteral]);

  const label = imageLabel(image, t, target);
  const uri = remoteError ? null : target
    ? (state.status === "ready" ? state.dataUri : null)
    : (enabled ? image.url : null);
  const error = remoteError || (target && state.status === "error");
  const loading = target && (state.status === "loading" || (enabled && state.status === "idle"));
  const imageStyle: StyleProp<ImageStyle> = { width: "100%", height: "100%" };
  if (uri) {
    const preview = <Image key={attempt} source={{ uri }} style={imageStyle} resizeMode="contain" accessibilityLabel={label} onError={() => setRemoteError(true)} />;
    return thumbnail ? preview : (
      <Pressable ref={buttonRef} accessibilityRole={Platform.OS === "web" ? "button" : "imagebutton"}
        accessibilityLabel={t("enlargeNamed", { label })} onPress={onOpen} style={{ flex: 1, width: "100%" }}>
        {preview}
      </Pressable>
    );
  }
  if (thumbnail) {
    return <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}><Icon name={error ? "ImageOff" : "Image"} size={18} color={theme.colors.foregroundMuted} /></View>;
  }
  return (
    <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 10, padding: 16 }}>
      {loading ? <ActivityIndicator color={theme.colors.foregroundMuted} /> : <Icon name={error ? "ImageOff" : "Image"} size={28} color={theme.colors.foregroundMuted} />}
      <Text accessibilityLiveRegion="polite" style={{ color: readableInk(error ? theme.colors.statusDanger : theme.colors.foregroundMuted, theme.colors.surface0), fontSize: 13, textAlign: "center" }}>
        {error ? t("imageError") : loading ? t("loadingPreview") : t("updatesPhotos", { count })}
      </Text>
      {!loading ? (
        <Pressable accessibilityRole="button" accessibilityLabel={error ? t("retryImage") : t("loadImages")} onPress={() => {
          onLoad();
          setRemoteError(false);
          setAttempt((value) => value + 1);
          if (target) retryImagePreview(target.path, { maxEdge, quality, scope });
        }} style={{ minHeight: compact || hasTouchInput() ? 44 : 32, justifyContent: "center", paddingVertical: 8, paddingHorizontal: 14, borderRadius: 8, backgroundColor: theme.colors.surface2 }}>
          <Text style={{ color: readableInk(theme.colors.accent, theme.colors.surface2), fontSize: 13 }}>{t(error ? "retry" : "loadPreviews")}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

/** Shared detailed image preview for galleries, file tabs and linked-file sheets. */
export function FullImage({ image, target, theme, compact, openFile, onOpenFile, onNavigate, sideControlWidth, zoom }: {
  image: GalleryImage;
  target: ImageTarget | null;
  theme: PluginTheme;
  compact: boolean;
  openFile: FullImageLoader;
  onOpenFile?: () => void;
  onNavigate?(direction: -1 | 1): void;
  sideControlWidth?: number;
  zoom?: SharedZoom;
}) {
  const [attempt, setAttempt] = useState(0);
  const t = useReviewTranslation();
  const scope = usePaseo();
  const [state, setState] = useState<{ uri?: string; error?: string }>({});
  const imageMaxBytes = compact || Platform.OS === "ios" || Platform.OS === "android" ? COMPACT_IMAGE_VIEWER_MAX_BYTES : FILE_TRANSFER_CHUNK_BYTES;
  useEffect(() => {
    setState({});
    if (!target) {
      setState({ uri: image.url });
    } else {
      // The parent owns the stable host RPC callback across image remounts.
      // Releasing a subscription ignores late replies while retaining the
      // bounded payload for navigation and sharing any pending request.
      return retainFullImage(target.path, openFile, (next) => {
        checkMissingImage(target, next);
        if (next.status === "ready") {
          setState({ uri: next.dataUri });
          // A provider can finish writing after the thumbnail failed, even
          // before the user opens the viewer for the first time.
          retryImagePreview(target.path, { ...previewProfile(compact), scope, onlyIfFailed: true });
        } else if (next.status === "error") setState({ error: next.message });
        else setState({});
      }, imageMaxBytes, scope);
    }
  }, [attempt, compact, image.url, imageMaxBytes, openFile, scope, target?.path, target?.literalPath, target?.checkLiteral]);
  if (state.uri) {
    return <ZoomableImage key={attempt} zoom={zoom} uri={state.uri} label={imageLabel(image, t, target)} theme={theme} sideControlWidth={sideControlWidth} onNavigate={onNavigate} onError={() => setState({ error: t("fullImageError") })} />;
  }
  // Filesystem errors can include the daemon's absolute path. Keep specific
  // viewer guidance such as size limits, but don't print system diagnostics.
  const message = state.error ?? t("loadingImage");
  const detail = /^(ENOENT|ENOTDIR):/.test(message) ? t("imageMissing")
    : /^E[A-Z0-9_]+:/.test(message) ? t("fullImageError") : message;
  const action = { minHeight: compact || sideControlWidth || hasTouchInput() ? 44 : 36, paddingHorizontal: 8, justifyContent: "center" } as const;
  const link = { color: readableInk(theme.colors.accent, theme.colors.surface0), textAlign: "center" } as const;
  return (
    <ScrollView contentContainerStyle={{ flexGrow: 1, alignItems: "center", justifyContent: "center", gap: sideControlWidth ? 2 : 8, padding: sideControlWidth ? 4 : 20 }}>
      {state.error
        ? !sideControlWidth && <Icon name="ImageOff" size={32} color={theme.colors.foregroundMuted} />
        : <ActivityIndicator color={theme.colors.foregroundMuted} />}
      <Text accessibilityRole={state.error ? "alert" : undefined} style={{ color: readableInk(state.error ? theme.colors.statusDanger : theme.colors.foregroundMuted, theme.colors.surface0), textAlign: "center" }}>{detail}</Text>
      {state.error ? <Pressable accessibilityRole="button" accessibilityLabel={t("retryFull")} style={action} onPress={() => {
        if (target) retryFullImage(target.path, openFile, imageMaxBytes, scope);
        setAttempt((value) => value + 1);
      }}><Text style={link}>{t("retry")}</Text></Pressable> : null}
      {state.error && onOpenFile ? <Pressable accessibilityRole="button" accessibilityLabel={t("openImageFile")} style={action} onPress={onOpenFile}><Text style={link}>{t("inPreview")}</Text></Pressable> : null}
    </ScrollView>
  );
}

/** A consecutive image run, with bounded previews and an explicit full viewer. */
export function ImageGallery({ images, position, theme, compact, resolveFile, onLocalFilePress, linkActionFor, onImageComment, canComment, activeImage, notes, viewerOnly = false, initialIndex = 0, onViewerClose }: {
  images: GalleryImage[];
  position?: TimelineGallery["position"];
  theme: PluginTheme;
  compact: boolean;
  resolveFile?: LocalFileResolver;
  onLocalFilePress?: (target: LocalFileTarget) => void;
  linkActionFor?: (href: string) => (() => void) | undefined;
  onImageComment?: (image: GalleryImage, index: number) => void;
  canComment?: (index: number) => boolean;
  activeImage?: number;
  notes?: ReadonlySet<number>;
  /** Reuse the full viewer for the user message's compact attachment rail. */
  viewerOnly?: boolean;
  initialIndex?: number;
  onViewerClose?: () => void;
}) {
  const t = useReviewTranslation();
  const openFile = useRpc(openLocalFileRpc);
  const { progress: downloadProgress, download, supported } = useDownload(compact);
  const [selected, setSelected] = useState({ index: initialIndex, image: images[initialIndex] });
  const interacted = useRef(viewerOnly || initialIndex !== 0);
  const [openedFrom, setOpenedFrom] = useState<"preview" | "controls" | false>(viewerOnly ? "controls" : false);
  const [enabled, setEnabled] = useState(!compact || viewerOnly);
  // A desktop split pane can be narrower than the phone layout.
  const [pane, setPane] = useState<"tiny" | "narrow" | "wide">("wide");
  const stackPreview = compact || pane !== "wide";
  // The host can report desktop width for a phone turned sideways. Measure
  // the modal itself and keep both toolbars off the image on short screens.
  const [pinned, setPinned] = useState<Comparison>();
  const zoom = useRef<SharedZoom>({}).current;
  const [viewerWidth, setViewerWidth] = useState<number>();
  const [sideWidth, setSideWidth] = useState<number>();
  // The final row can mount before its earlier photos arrive. Start at the
  // beginning, then follow the selected file once the user has interacted.
  const matches = (item?: GalleryImage) => item?.sourceId === selected.image?.sourceId &&
    item?.url === selected.image?.url && item?.alt === selected.image?.alt;
  const saved = !interacted.current || selected.image !== images[selected.index] ? position?.read() : undefined;
  const moved = !saved && interacted.current && selected.image && !matches(images[selected.index]) ? images.findIndex(matches) : -1;
  const index = saved?.index ?? (moved >= 0 ? moved : Math.max(0, Math.min(selected.index, images.length - 1)));
  const image = images[index];
  // The old owner can briefly render alone during a handoff. Its fallback
  // photo must neither replace the selection nor start a full-size download.
  const displaced = !saved && !!selected.image?.sourceId && !matches(image);
  const expanded = !displaced && openedFrom;
  const pair = expanded && pinned && matchesSlot(pinned.a, images) && (!pinned.b || matchesSlot(pinned.b, images)) ? pinned : undefined;
  const other = pair && comparisonIndex(pair, images, index);
  const side = pair && (pair.a.index === index ? "A" : "B");
  const annotate = canComment && !canComment(index) ? undefined : onImageComment;
  const stacked = viewerWidth !== undefined ? viewerWidth < (sideWidth ? 552 : 590) : compact;
  useLayoutEffect(() => {
    if (pinned && !pair) { setPinned(undefined); zoom.current = undefined; }
  }, [pinned, pair, zoom]);
  const sideControls = expanded && sideWidth !== undefined;
  const thumbnailWidth = sideControls ? sideWidth : THUMBNAIL_WIDTH;
  const stride = (sideControls ? THUMBNAIL_HEIGHT : THUMBNAIL_WIDTH) + 8;
  // The host can replace the entire row, including our local React state.
  // Only restore an explicit choice, before painting the replacement.
  useLayoutEffect(() => {
    if (displaced) {
      interacted.current = false;
      setOpenedFrom(false);
      return;
    }
    if (!position || !image) return;
    if (interacted.current) return position.remember(index, enabled, !!expanded);
    if (!saved) return;
    interacted.current = true;
    setSelected({ index: saved.index, image: images[saved.index] });
    if (saved.enabled) setEnabled(true);
    if (saved.open) setOpenedFrom("controls");
  }, [position, index, enabled, expanded, image, displaced]);
  const imageTarget = useImageTarget(resolveFile);
  const target = image ? imageTarget(image) : null;
  const canDownload = supported && target !== null;
  const closeRef = useRef<View>(null);
  const previewRef = useRef<View>(null);
  const enlargeRef = useRef<View>(null);
  const afterClose = useRef<(() => void) | undefined>(undefined);
  const thumbnails = useRef<NativeFlatList<GalleryImage>>(null);
  const previewFocus = useStepFocus(index, 0, images.length - 1);
  const viewerFocus = useStepFocus(index, 0, images.length - 1);
  const select = (next: number): void => {
    interacted.current = true;
    if (!images[next] || next === index) return;
    if (pair) setPinned(updateComparison(images, next, pair));
    else zoom.current = undefined;
    (expanded ? viewerFocus : previewFocus).remember();
    setSelected({ index: next, image: images[next] });
  };
  useLayoutEffect(() => {
    const reveal = position?.reveal;
    if (!reveal) return;
    reveal.current = select;
    return () => { reveal.current = undefined; };
  });
  useLayoutEffect(() => {
    if (activeImage == null || !images[activeImage]) return;
    if (activeImage !== index) select(activeImage);
    setEnabled(true);
  }, [activeImage]);
  const dismiss = (next?: () => void): void => {
    zoom.current = undefined;
    setPinned(undefined);
    afterClose.current = next;
    setOpenedFrom(false);
  };
  const close = (): void => {
    dismiss(expanded === "preview" && Platform.OS === "web"
      ? () => (previewRef.current ?? enlargeRef.current)?.focus() : undefined);
    onViewerClose?.();
  };
  // Wait for the modal to release focus before opening an editor or file.
  // Navigation can also replace the preview the modal would refocus.
  useEffect(() => {
    if (expanded) return;
    const next = afterClose.current;
    afterClose.current = undefined;
    next?.();
  }, [expanded]);
  // A newly mounted strip can still have zero measured width. Keep its
  // first item at the start and recenter later selections after layout.
  const revealThumbnail = (): void => {
    if (images.length > 1) thumbnails.current?.scrollToIndex({ index, viewPosition: index === 0 ? 0 : 0.5, animated: false });
  };
  useEffect(() => {
    if (selected.index !== index || !matches(image)) setSelected({ index, image });
    if (images.length === 0) setOpenedFrom(false);
    revealThumbnail();
  }, [index, image?.url, image?.alt, image?.sourceId, images.length, selected, expanded, sideControls]);
  useEffect(() => {
    if (!expanded || images.length === 0) return;
    return listenImageViewerKeys((key) => {
      if (key === "Escape") close();
      else select(index + (key === "ArrowRight" ? 1 : -1));
    });
  }, [expanded, index, images, pair]);
  const swipe = useMemo(() => PanResponder.create({
    onMoveShouldSetPanResponder: (_event, gesture) => gesture.numberActiveTouches === 1 && Math.abs(gesture.dx) > 12 && Math.abs(gesture.dx) > Math.abs(gesture.dy) * 1.5,
    onPanResponderRelease: (_event, gesture) => {
      if (Math.abs(gesture.dx) >= 40 && Math.abs(gesture.dx) > Math.abs(gesture.dy) * 1.5) select(index + (gesture.dx < 0 ? 1 : -1));
    },
    onPanResponderTerminationRequest: () => true,
  }), [index, images]);
  if (!image) return null;
  const label = imageLabel(image, t, target);
  const enable = () => { interacted.current = true; setEnabled(true); };
  const open = (source: "preview" | "controls"): void => { enable(); setOpenedFrom(source); };
  const touch = compact || hasTouchInput();
  const controlSize = touch ? 44 : 36;
  const arrow = (direction: -1 | 1, size: number, focus: typeof previewFocus) => {
    const disabled = direction < 0 ? index === 0 : index === images.length - 1;
    return (
      <Pressable
        ref={direction < 0 ? focus.previous : focus.next}
        accessibilityRole="button"
        accessibilityLabel={direction < 0 ? t("previousImage") : t("nextImage")}
        accessibilityState={{ disabled }}
        disabled={disabled}
        onPress={() => select(index + direction)}
        style={{ width: size, height: size, borderRadius: 8, alignItems: "center", justifyContent: "center", opacity: disabled ? 0.3 : 1, backgroundColor: theme.colors.surface2 }}
      >
        <Icon name={direction < 0 ? "ChevronLeft" : "ChevronRight"} size={18} color={theme.colors.foreground} />
      </Pressable>
    );
  };
  const compareControls = images.length > 1 && <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
    <Pressable accessibilityRole="button" accessibilityLabel={t(pair ? "compareStop" : "comparePhoto")}
      accessibilityState={{ selected: !!pair }} onPress={() => setPinned(pair ? undefined : updateComparison(images, index))}
      style={{ minWidth: 44, height: 44, paddingHorizontal: 8, flexDirection: "row", gap: 6, alignItems: "center",
        justifyContent: "center", backgroundColor: theme.colors.surface2, borderRadius: 8 }}>
      <Icon name={pair ? "PinOff" : "Pin"} size={17} color={pair ? readableInk(theme.colors.accent, theme.colors.surface2) : theme.colors.foreground} />
      {(!pair && (viewerWidth ?? 0) >= 760) && <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>{t("comparePhoto")}</Text>}
    </Pressable>
    {other !== undefined && <Pressable accessibilityRole="button"
      accessibilityLabel={t("compareSwitch", { side: side === "A" ? "B" : "A", index: other + 1 })} onPress={() => select(other)}
      style={{ minWidth: 62, height: 44, paddingHorizontal: 8, flexDirection: "row", gap: 5, alignItems: "center",
        justifyContent: "center", backgroundColor: theme.colors.surface2, borderRadius: 8 }}>
      <Icon name="ArrowLeftRight" size={16} color={theme.colors.foreground} />
      <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>{side === "A" ? "B" : "A"} {other + 1}</Text>
    </Pressable>}
  </View>;
  const strip = images.length > 1 ? (
    <FlatList
      key={sideControls ? "vertical" : "horizontal"}
      ref={thumbnails}
      onLayout={revealThumbnail}
      horizontal={!sideControls}
      data={images}
      showsHorizontalScrollIndicator={false}
      showsVerticalScrollIndicator={false}
      initialNumToRender={6}
      maxToRenderPerBatch={6}
      windowSize={3}
      style={sideControls ? { width: thumbnailWidth, flexGrow: 0 } : { flexGrow: 0, height: 60 }}
      contentContainerStyle={sideControls ? undefined : { paddingHorizontal: 12 }}
      keyExtractor={(item, itemIndex) => `${itemIndex}:${item.url}`}
      getItemLayout={(_data, itemIndex) => ({ length: stride, offset: stride * itemIndex, index: itemIndex })}
      renderItem={({ item, index: itemIndex }) => {
        const itemTarget = imageTarget(item);
        const mark = pair?.a.index === itemIndex ? "A" : pair?.b?.index === itemIndex ? "B" : undefined;
        const note = notes?.has(itemIndex);
        // A block's file list may mix local previews with external originals.
        // Reading a local photo must not fetch unrelated sites for the strip.
        const load = enabled && (!viewerOnly || itemTarget !== null || itemIndex === index || /^data:/i.test(item.url));
        return (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={[t("showImage", { index: itemIndex + 1, total: images.length, label: imageLabel(item, t, itemTarget) }),
              mark, note && t("photoNoteBadge")].filter(Boolean).join(" · ")}
            aria-pressed={itemIndex === index} accessibilityState={{ selected: itemIndex === index }}
            onPress={() => { select(itemIndex); setEnabled(true); }}
            style={{ width: thumbnailWidth, height: THUMBNAIL_HEIGHT, marginRight: sideControls ? 0 : 8, marginBottom: sideControls ? 8 : 0, padding: 3, borderRadius: 8, borderWidth: 2, borderColor: itemIndex === index ? theme.colors.accent : theme.colors.border, backgroundColor: theme.colors.surface0, overflow: "hidden" }}
          >
            <ImagePreview image={item} target={itemTarget} theme={theme} compact={compact} enabled={load} thumbnail onLoad={() => setEnabled(true)} onOpen={() => open("controls")} />
            {(note || mark) && <View pointerEvents="none" style={{ position: "absolute", bottom: 1, right: 1, borderRadius: 5,
              paddingHorizontal: 4, paddingVertical: 2, flexDirection: "row", alignItems: "center", gap: 3, backgroundColor: theme.colors.surface0 }}>
              {!!mark && <Text style={{ color: theme.colors.foreground, fontWeight: "700", fontSize: 11 }}>{mark}</Text>}
              {note && <Icon name="MessageSquareText" size={12} color={readableInk(theme.colors.accent, theme.colors.surface0)} />}
            </View>}
          </Pressable>
        );
      }}
    />
  ) : null;
  const count = <Text accessibilityLiveRegion="polite" style={{ color: theme.colors.foregroundMuted,
    fontSize: 12, minWidth: 38, textAlign: "center" }}>{`${index + 1} / ${images.length}`}</Text>;
  const countByName = pane === "tiny" || (stackPreview && images.length > 99);
  const controls = (focus: typeof previewFocus, size = controlSize, spread = false) => images.length > 1 ? (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 8, marginRight: spread ? "auto" : undefined }}>
      {arrow(-1, size, focus)}
      {!(countByName && focus === previewFocus) && count}
      {arrow(1, size, focus)}
    </View>
  ) : null;
  // Keep the full width for the name and allow both sets of buttons to
  // share a single line. Very narrow panes can wrap the actions as a pair.
  const separateCaption = stackPreview && images.length > 1;
  const previewCaption = <ImageCaption label={label} theme={theme} />;
  const previewButton = { width: controlSize, height: controlSize, alignItems: "center", justifyContent: "center",
    borderRadius: 8, backgroundColor: theme.colors.surface2 } as const;
  const compareCaption = side ? side + " · " + (other === undefined ? t("compareOther") : label) : label;
  const caption = <ImageCaption label={compareCaption} theme={theme} fontSize={14} />;
  const linkAction = image.linkUrl && linkActionFor?.(image.linkUrl);
  return (
    <View ref={previewFocus.group} accessibilityLabel={t("gallery")}
      onLayout={viewerOnly ? undefined : ({ nativeEvent: { layout: { width } } }) => {
        setPane(width < 266 ? "tiny" : width < 352 ? "narrow" : "wide");
      }}
      style={viewerOnly ? { position: "absolute", width: 0, height: 0 } : { alignSelf: "center", width: "100%", maxWidth: compact ? 380 : 560, borderWidth: 1, borderColor: theme.colors.border, borderRadius: 12, backgroundColor: theme.colors.surface1, overflow: "hidden" }}>
      {!viewerOnly ? <>
      <View {...swipe.panHandlers} style={{ height: stackPreview ? 210 : 300, padding: 8, backgroundColor: theme.colors.surface0 }}>
        <ImagePreview key={target?.path ?? image.url} buttonRef={previewRef} image={image} target={target} theme={theme} compact={compact} enabled={enabled} count={images.length} onLoad={enable} onOpen={() => open("preview")} />
      </View>
      {separateCaption && <View style={{ flexDirection: "row", gap: 8, paddingHorizontal: 12, paddingTop: 10 }}>
        {previewCaption}
        {countByName && count}
      </View>}
      <View style={{ flexDirection: "row", alignItems: "center", gap: separateCaption ? 6 : 10,
        flexWrap: separateCaption ? "wrap" : "nowrap", padding: separateCaption ? 8 : 12 }}>
        {!separateCaption && previewCaption}
        {controls(previewFocus, controlSize, separateCaption)}
        <View style={{ flexDirection: "row", gap: separateCaption ? 6 : 10 }}>
          {onImageComment ? <Pressable accessibilityRole="button" accessibilityLabel={t("commentImage")}
            onPress={() => { interacted.current = true; onImageComment(image, index); }} style={previewButton}>
            <Icon name="MessageSquare" size={17} color={theme.colors.foreground} />
          </Pressable> : null}
          <Pressable ref={enlargeRef} accessibilityRole="button" accessibilityLabel={t("enlarge")}
            onPress={() => open("controls")} style={previewButton}>
            <Icon name="Maximize2" size={17} color={theme.colors.foreground} />
          </Pressable>
        </View>
      </View>
      {linkAction ? <Pressable accessibilityRole="link" accessibilityLabel={t("imageLink")} onPress={linkAction} style={{ minHeight: touch ? 44 : 32, justifyContent: "center", paddingHorizontal: 12 }}><Text style={{ color: readableInk(theme.colors.accent, theme.colors.surface1), fontSize: 12 }}>{t("openLink")}</Text></Pressable> : null}
      {!expanded && strip ? <View style={{ paddingBottom: 12 }}>{strip}</View> : null}
      </> : null}
      {expanded ? (
        <Modal
          visible
          transparent
          accessibilityLabel={t("viewer")}
          animationType="none"
          presentationStyle="overFullScreen"
          supportedOrientations={["portrait", "landscape"]}
          onRequestClose={close}
          onShow={() => closeRef.current?.focus()}
        >
          <SafeAreaView ref={viewerFocus.group} accessibilityLabel={t("viewerContent")} style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
            onLayout={({ nativeEvent: { layout: { width, height } } }) => {
              // Stacked controls use up to 260 points, even in a square split pane.
              const short = height <= 420 || (height <= 500 && width > height);
              setViewerWidth(width);
              setSideWidth(short ? (width < 380 ? THUMBNAIL_HEIGHT : THUMBNAIL_WIDTH) : undefined);
            }}>
            <View style={{ padding: sideControls ? 8 : compact ? 12 : 20, gap: sideControls ? 4 : 8 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: sideControls ? 6 : compact ? 8 : 12 }}>
                {caption}
                {!stacked && <>{controls(viewerFocus, 44)}{compareControls}</>}
                {canDownload ? <Pressable accessibilityRole="button" accessibilityLabel={t("original")} accessibilityState={{ disabled: downloadProgress !== null }}
                  disabled={downloadProgress !== null} onPress={event => download(target.path, label, undefined, event?.nativeEvent?.target)}
                  style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center", borderRadius: 8, backgroundColor: theme.colors.surface2 }}>
                  {downloadProgress === null ? <Icon name="Download" size={18} color={theme.colors.foreground} /> : <Text accessibilityLiveRegion="polite" style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{`${Math.round(downloadProgress * 100)}%`}</Text>}
                </Pressable> : null}
                {annotate ? <Pressable accessibilityRole="button"
                  accessibilityLabel={pair ? t("photoNote", { index: index + 1 }) + " · " + side : t("commentImage")}
                  onPress={() => dismiss(() => annotate(image, index))} style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center", borderRadius: 8, backgroundColor: theme.colors.surface2 }}><Icon name="MessageSquare" size={17} color={theme.colors.foreground} /></Pressable> : null}
                <Pressable ref={closeRef} accessibilityRole="button" accessibilityLabel={t("closeViewer")} onPress={close} style={{ width: 44, height: 44, borderRadius: 8, alignItems: "center", justifyContent: "center", backgroundColor: theme.colors.surface2 }}><Icon name="X" size={20} color={theme.colors.foreground} /></Pressable>
              </View>
              {stacked && images.length > 1 && <View style={{ flexDirection: "row", gap: 10, justifyContent: "center", alignItems: "center" }}>
                {controls(viewerFocus, 44)}
                {compareControls}
              </View>}
            </View>
            <View style={[{ flex: 1, minHeight: 0 }, sideControls
              ? { flexDirection: "row", paddingHorizontal: 8, paddingBottom: 8, gap: 8 }
              : { paddingBottom: strip ? 12 : 16, gap: 16 }]}>
              <View style={{
                flex: 1, minHeight: 0, minWidth: 0, paddingHorizontal: sideControls ? 0 : compact ? 8 : 24,
                // Balance the zoom controls even when there is no thumbnail strip.
                marginRight: sideControls && !strip ? thumbnailWidth + 8 : 0,
              }}>
                <FullImage key={target?.path ?? image.url} image={image} target={target} theme={theme} compact={compact} openFile={openFile}
                  sideControlWidth={sideWidth} zoom={zoom}
                  onNavigate={(direction) => select(index + direction)}
                  onOpenFile={target && onLocalFilePress ? () => dismiss(() => onLocalFilePress({ path: target.path, image: true })) : undefined} />
              </View>
              {strip}
            </View>
          </SafeAreaView>
        </Modal>
      ) : null}
    </View>
  );
}

import { readableInk } from "./colors";
import { useReviewTranslation } from "./translations";
import type { PluginTheme } from "@getpaseo/plugin";
import { usePaseo, useRpc } from "@getpaseo/plugin/client";
import { FlatList, Icon } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator, Image, Modal, PanResponder, Platform, Pressable, SafeAreaView, Text, View,
  type FlatList as NativeFlatList, type ImageStyle, type StyleProp,
} from "react-native";
import { decodeMarkdownPath, type InlineToken, type LocalFileTarget } from "../shared/markdown-parse";
import { COMPACT_IMAGE_VIEWER_MAX_BYTES, FILE_TRANSFER_CHUNK_BYTES, localImagePreviewRpc, openLocalFileRpc } from "../shared/review";
import { retainFullImage, retainImagePreview, retryFullImage, retryImagePreview, type FullImageLoader, type ThumbnailState } from "./image-preview-store";
import { listenImageViewerKeys } from "./web";
import { useDownload } from "./use-download";
import { ZoomableImage } from "./image-zoom";

export type GalleryImage = Extract<InlineToken, { type: "image" }>;
const THUMBNAIL_WIDTH = 76;
const THUMBNAIL_HEIGHT = 58;
const GENERATED_IMAGE_NAME = /^(?:[a-f0-9]{24,}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})(?:\.[a-z0-9]+)?$/i;

function imageLabel(image: GalleryImage, t: ReturnType<typeof useReviewTranslation>): string {
  const alt = image.alt.trim();
  const name = image.url.split(/[?#]/)[0].split(/[\\/]/).pop() || "";
  const label = alt && !/^image$/i.test(alt) ? alt : decodeMarkdownPath(name);
  return !label || GENERATED_IMAGE_NAME.test(label) ? t("unnamedImage") : label;
}

function ImageCaption({ image, theme, fontSize = 12 }: {
  image: GalleryImage;
  theme: PluginTheme;
  fontSize?: number;
}) {
  const label = imageLabel(image, useReviewTranslation());
  const extension = /\.[a-z0-9]{1,10}$/i.exec(label)?.[0] ?? "";
  const name = extension ? label.slice(0, -extension.length) : label;
  const textStyle = { color: theme.colors.foreground, fontSize, fontWeight: "500" as const };
  return (
    <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center" }}>
      <Text numberOfLines={1} accessibilityLabel={label} style={[textStyle, { flexShrink: 1, minWidth: 0 }]}>{name}</Text>
      {extension ? <Text aria-hidden importantForAccessibility="no" style={[textStyle, { flexShrink: 0 }]}>{extension}</Text> : null}
    </View>
  );
}

function ImagePreview({ image, target, theme, compact, enabled, thumbnail, onLoad, onOpen }: {
  image: GalleryImage;
  target: LocalFileTarget | null;
  theme: PluginTheme;
  compact: boolean;
  enabled: boolean;
  thumbnail?: boolean;
  onLoad(): void;
  onOpen(): void;
}) {
  const t = useReviewTranslation();
  // The installation API is shared by the main preview and its thumbnail
  // strip, while identical paths on other daemons have a different owner.
  const scope = usePaseo();
  const loadThumbnail = useRpc(localImagePreviewRpc);
  const [state, setState] = useState<ThumbnailState>({ status: "idle" });
  const [remoteError, setRemoteError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const maxEdge = compact ? 320 : 640;
  const quality = compact ? 65 : 78;
  useEffect(() => {
    if (!target) return;
    return retainImagePreview(target.path, loadThumbnail, setState, {
      autoLoad: enabled, maxEdge, quality, scope,
    });
  }, [enabled, loadThumbnail, maxEdge, quality, scope, target?.path]);

  const label = imageLabel(image, t);
  const uri = remoteError ? null : target
    ? (state.status === "ready" ? state.dataUri : null)
    : (enabled ? image.url : null);
  const error = remoteError || (target && state.status === "error");
  const loading = target && state.status === "loading";
  const imageStyle: StyleProp<ImageStyle> = { width: "100%", height: "100%" };
  if (uri) {
    const preview = <Image key={attempt} source={{ uri }} style={imageStyle} resizeMode="contain" accessibilityLabel={label} onError={() => setRemoteError(true)} />;
    return thumbnail ? preview : (
      <Pressable accessibilityRole="imagebutton" accessibilityLabel={t("enlargeNamed", { label })} onPress={onOpen} style={{ flex: 1, width: "100%" }}>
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
      <Text style={{ color: error ? theme.colors.statusDanger : theme.colors.foregroundMuted, fontSize: 13, textAlign: "center" }}>
        {error ? t("imageError") : loading ? t("loadingPreview") : t("loadImages")}
      </Text>
      {!loading ? (
        <Pressable accessibilityRole="button" accessibilityLabel={error ? t("retryImage") : t("loadImages")} onPress={() => {
          onLoad();
          setRemoteError(false);
          setAttempt((value) => value + 1);
          if (target) retryImagePreview(target.path, { maxEdge, quality, scope });
        }} style={{ paddingVertical: 8, paddingHorizontal: 14, borderRadius: 8, backgroundColor: theme.colors.surface2 }}>
          <Text style={{ color: readableInk(theme.colors.accent, theme.colors.surface1), fontSize: 13 }}>{t(error ? "retry" : "loadPreviews")}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

/** Shared detailed image preview for galleries, file tabs and linked-file sheets. */
export function FullImage({ image, target, theme, compact, openFile, onOpenFile, onNavigate, sideControlWidth }: {
  image: GalleryImage;
  target: LocalFileTarget | null;
  theme: PluginTheme;
  compact: boolean;
  openFile: FullImageLoader;
  onOpenFile?: () => void;
  onNavigate?(direction: -1 | 1): void;
  sideControlWidth?: number;
}) {
  const [attempt, setAttempt] = useState(0);
  const t = useReviewTranslation();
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
        if (next.status === "ready") setState({ uri: next.dataUri });
        else if (next.status === "error") setState({ error: next.message });
        else setState({});
      }, imageMaxBytes);
    }
  }, [attempt, image.url, imageMaxBytes, openFile, target?.path]);
  if (state.uri) {
    return <ZoomableImage key={attempt} uri={state.uri} label={imageLabel(image, t)} theme={theme} sideControlWidth={sideControlWidth} onNavigate={onNavigate} onError={() => setState({ error: t("fullImageError") })} />;
  }
  // Filesystem errors can include the daemon's absolute path. Keep specific
  // viewer guidance such as size limits, but don't print system diagnostics.
  const message = state.error ?? t("loadingImage");
  const detail = /^(ENOENT|ENOTDIR):/.test(message) ? t("imageMissing")
    : /^E[A-Z0-9_]+:/.test(message) ? t("fullImageError") : message;
  return (
    <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 16, padding: 20 }}>
      {state.error ? <Icon name="ImageOff" size={32} color={theme.colors.foregroundMuted} /> : <ActivityIndicator color={theme.colors.foregroundMuted} />}
      <Text style={{ color: state.error ? theme.colors.statusDanger : theme.colors.foregroundMuted, textAlign: "center" }}>{detail}</Text>
      {state.error ? <Pressable accessibilityRole="button" accessibilityLabel={t("retryFull")} onPress={() => {
        if (target) retryFullImage(target.path, openFile, imageMaxBytes);
        setAttempt((value) => value + 1);
      }}><Text style={{ color: readableInk(theme.colors.accent, theme.colors.surface1) }}>{t("retry")}</Text></Pressable> : null}
      {state.error && onOpenFile ? <Pressable accessibilityRole="button" accessibilityLabel={t("openImageFile")} onPress={onOpenFile}><Text style={{ color: readableInk(theme.colors.accent, theme.colors.surface1) }}>{t("inPreview")}</Text></Pressable> : null}
    </View>
  );
}

/** A consecutive image run, with bounded previews and an explicit full viewer. */
export function ImageGallery({ images, theme, compact, resolveFile, onLocalFilePress, onLinkPress, onImageComment, viewerOnly = false, initialIndex = 0, onViewerClose }: {
  images: GalleryImage[];
  theme: PluginTheme;
  compact: boolean;
  resolveFile?: (href: string) => LocalFileTarget | null;
  onLocalFilePress?: (target: LocalFileTarget) => void;
  onLinkPress?: (href: string) => void;
  onImageComment?: (image: GalleryImage, index: number) => void;
  /** Reuse the full viewer for the user message's compact attachment rail. */
  viewerOnly?: boolean;
  initialIndex?: number;
  onViewerClose?: () => void;
}) {
  const t = useReviewTranslation();
  const openFile = useRpc(openLocalFileRpc);
  const { progress: downloadProgress, download, supported } = useDownload(compact);
  const [selected, setSelected] = useState(initialIndex);
  const [expanded, setExpanded] = useState(viewerOnly);
  const [enabled, setEnabled] = useState(!compact || viewerOnly);
  // The host can report desktop width for a phone turned sideways. Measure
  // the modal itself and keep both toolbars off the image on short screens.
  const [shortWide, setShortWide] = useState(false);
  const sideControls = expanded && shortWide;
  const stride = (sideControls ? THUMBNAIL_HEIGHT : THUMBNAIL_WIDTH) + 8;
  const index = Math.max(0, Math.min(selected, images.length - 1));
  const image = images[index];
  const target = image ? resolveFile?.(image.url) ?? null : null;
  const canDownload = supported && target !== null;
  const closeRef = useRef<View>(null);
  const thumbnails = useRef<NativeFlatList<GalleryImage>>(null);
  const select = (next: number): void => { setSelected(Math.max(0, Math.min(next, images.length - 1))); };
  const close = (): void => { setExpanded(false); onViewerClose?.(); };
  // A newly mounted strip can still have zero measured width. Keep its
  // first item at the start and recenter later selections after layout.
  const revealThumbnail = (): void => {
    if (images.length > 1) thumbnails.current?.scrollToIndex({ index, viewPosition: index === 0 ? 0 : 0.5, animated: false });
  };
  useEffect(() => {
    if (selected !== index) setSelected(index);
    if (images.length === 0) setExpanded(false);
    revealThumbnail();
  }, [index, images.length, selected, expanded, sideControls]);
  useEffect(() => {
    if (!expanded || images.length === 0) return;
    return listenImageViewerKeys((key) => {
      if (key === "Escape") close();
      else select(index + (key === "ArrowRight" ? 1 : -1));
    });
  }, [expanded, index, images.length]);
  const swipe = useMemo(() => PanResponder.create({
    onMoveShouldSetPanResponder: (_event, gesture) => gesture.numberActiveTouches === 1 && Math.abs(gesture.dx) > 12 && Math.abs(gesture.dx) > Math.abs(gesture.dy) * 1.5,
    onPanResponderRelease: (_event, gesture) => {
      if (Math.abs(gesture.dx) >= 40 && Math.abs(gesture.dx) > Math.abs(gesture.dy) * 1.5) select(index + (gesture.dx < 0 ? 1 : -1));
    },
    onPanResponderTerminationRequest: () => true,
  }), [index, images.length]);
  if (!image) return null;
  const open = (): void => { setEnabled(true); setExpanded(true); };
  const controlSize = compact ? 44 : 36;
  const arrow = (direction: -1 | 1, size: number) => {
    const disabled = direction < 0 ? index === 0 : index === images.length - 1;
    return (
      <Pressable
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
      style={sideControls ? { width: THUMBNAIL_WIDTH, flexGrow: 0 } : { flexGrow: 0, height: 60 }}
      contentContainerStyle={sideControls ? undefined : { paddingHorizontal: 12 }}
      keyExtractor={(item, itemIndex) => `${itemIndex}:${item.url}`}
      getItemLayout={(_data, itemIndex) => ({ length: stride, offset: stride * itemIndex, index: itemIndex })}
      renderItem={({ item, index: itemIndex }) => (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("showImage", { index: itemIndex + 1, total: images.length, label: imageLabel(item, t) })}
          accessibilityState={{ selected: itemIndex === index }}
          onPress={() => { select(itemIndex); setEnabled(true); }}
          style={{ width: THUMBNAIL_WIDTH, height: THUMBNAIL_HEIGHT, marginRight: sideControls ? 0 : 8, marginBottom: sideControls ? 8 : 0, padding: 3, borderRadius: 8, borderWidth: 2, borderColor: itemIndex === index ? theme.colors.accent : theme.colors.border, backgroundColor: theme.colors.surface0, overflow: "hidden" }}
        >
          <ImagePreview image={item} target={resolveFile?.(item.url) ?? null} theme={theme} compact={compact} enabled={enabled} thumbnail onLoad={() => setEnabled(true)} onOpen={open} />
        </Pressable>
      )}
    />
  ) : null;
  const controls = (size: number) => images.length > 1 ? (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
      {arrow(-1, size)}
      <Text accessibilityLiveRegion="polite" style={{ color: theme.colors.foregroundMuted, fontSize: 12, minWidth: 38, textAlign: "center" }}>{`${index + 1} / ${images.length}`}</Text>
      {arrow(1, size)}
    </View>
  ) : null;
  // Keep the 44-point navigation targets out of the caption row on narrow screens.
  const navigationRow = compact && images.length > 1 ? <View style={{ alignItems: "center" }}>{controls(controlSize)}</View> : null;
  return (
    <View accessibilityLabel={t("gallery")} style={viewerOnly ? { position: "absolute", width: 0, height: 0 } : { alignSelf: "center", width: "100%", maxWidth: compact ? 380 : 560, borderWidth: 1, borderColor: theme.colors.border, borderRadius: 12, backgroundColor: theme.colors.surface1, overflow: "hidden" }}>
      {!viewerOnly ? <>
      <View {...swipe.panHandlers} style={{ height: compact ? 210 : 300, padding: 8, backgroundColor: theme.colors.surface0 }}>
        <ImagePreview key={`${index}:${target?.path ?? image.url}`} image={image} target={target} theme={theme} compact={compact} enabled={enabled} onLoad={() => setEnabled(true)} onOpen={open} />
      </View>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 10, padding: 12 }}>
        <ImageCaption image={image} theme={theme} />
        {compact ? null : controls(controlSize)}
        {onImageComment ? <Pressable accessibilityRole="button" accessibilityLabel={t("commentImage")} onPress={() => onImageComment(image, index)} style={{ width: controlSize, height: controlSize, alignItems: "center", justifyContent: "center", borderRadius: 8, backgroundColor: theme.colors.surface2 }}><Icon name="MessageSquare" size={17} color={theme.colors.foreground} /></Pressable> : null}
        <Pressable accessibilityRole="button" accessibilityLabel={t("enlarge")} onPress={open} style={{ width: controlSize, height: controlSize, borderRadius: 8, alignItems: "center", justifyContent: "center", backgroundColor: theme.colors.surface2 }}><Icon name="Maximize2" size={17} color={theme.colors.foreground} /></Pressable>
      </View>
      {navigationRow && <View style={{ paddingBottom: 8 }}>{navigationRow}</View>}
      {image.linkUrl && onLinkPress ? <Pressable accessibilityRole="link" accessibilityLabel={t("imageLink")} onPress={() => onLinkPress(image.linkUrl!)} style={{ paddingHorizontal: 12, paddingBottom: 10 }}><Text style={{ color: readableInk(theme.colors.accent, theme.colors.surface1), fontSize: 12 }}>{t("openLink")}</Text></Pressable> : null}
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
          <SafeAreaView accessibilityLabel={t("viewerContent")} style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
            onLayout={({ nativeEvent: { layout: { width, height } } }) => setShortWide(width >= 380 && height <= 500 && width > height)}>
            <View style={{ padding: sideControls ? 8 : compact ? 12 : 20, gap: 8 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: compact || sideControls ? 8 : 12 }}>
                <ImageCaption image={image} theme={theme} fontSize={14} />
                {sideControls ? controls(44) : compact ? null : controls(controlSize)}
                {canDownload ? <Pressable accessibilityRole="button" accessibilityLabel={t("original")} accessibilityState={{ disabled: downloadProgress !== null }}
                  disabled={downloadProgress !== null} onPress={() => download(target.path, imageLabel(image, t))}
                  style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center", borderRadius: 8, backgroundColor: theme.colors.surface2 }}>
                  {downloadProgress === null ? <Icon name="Download" size={18} color={theme.colors.foreground} /> : <Text accessibilityLiveRegion="polite" style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{`${Math.round(downloadProgress * 100)}%`}</Text>}
                </Pressable> : null}
                {onImageComment ? <Pressable accessibilityRole="button" accessibilityLabel={t("commentImage")} onPress={() => { setExpanded(false); onImageComment(image, index); }} style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center", borderRadius: 8, backgroundColor: theme.colors.surface2 }}><Icon name="MessageSquare" size={17} color={theme.colors.foreground} /></Pressable> : null}
                <Pressable ref={closeRef} accessibilityRole="button" accessibilityLabel={t("closeViewer")} onPress={close} style={{ width: 44, height: 44, borderRadius: 8, alignItems: "center", justifyContent: "center", backgroundColor: theme.colors.surface2 }}><Icon name="X" size={20} color={theme.colors.foreground} /></Pressable>
              </View>
              {!sideControls && navigationRow}
            </View>
            <View style={[{ flex: 1, minHeight: 0 }, sideControls
              ? { flexDirection: "row", paddingHorizontal: 8, paddingBottom: 8, gap: 8 }
              : { paddingBottom: strip ? 12 : 16, gap: 16 }]}>
              <View style={{
                flex: 1, minHeight: 0, minWidth: 0, paddingHorizontal: sideControls ? 0 : compact ? 8 : 24,
                // Balance the zoom controls even when there is no thumbnail strip.
                marginRight: sideControls && !strip ? THUMBNAIL_WIDTH + 8 : 0,
              }}>
                <FullImage key={`${index}:${target?.path ?? image.url}`} image={image} target={target} theme={theme} compact={compact} openFile={openFile}
                  sideControlWidth={sideControls ? THUMBNAIL_WIDTH : undefined}
                  onNavigate={(direction) => select(index + direction)}
                  onOpenFile={target && onLocalFilePress ? () => { setExpanded(false); onLocalFilePress(target); } : undefined} />
              </View>
              {strip}
            </View>
          </SafeAreaView>
        </Modal>
      ) : null}
    </View>
  );
}

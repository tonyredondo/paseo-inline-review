import { useReviewTranslation } from "./translations";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import { useAgent, useRpc } from "@getpaseo/plugin/client";
import { useLayoutEffect, useRef, useState } from "react";
import type { UserImageResult } from "../shared/review";
import { localImagePreviewRpc } from "./image-rpc";
import { useUserImageLoader } from "./use-user-images";
import { createDesktopUserImages } from "./desktop-user-images";
import { outgoingColors } from "./colors";
import { ImageGallery } from "./image-gallery";
import {
  configureHostCardLease,
  type HostCardAnchorRef,
  type WideFrameLease,
} from "./host-cards";
import {
  registerWideFrameOwner,
  type WideFrameOwnerCandidate,
} from "./wide-frame-owner";

type TimelineRoot = (NonNullable<WideFrameOwnerCandidate["root"]> & {
  parentElement?: TimelineRoot;
  matches?(selector: string): boolean;
}) | null;

function timelineRootFor(anchor: unknown): TimelineRoot {
  if (!anchor || typeof anchor !== "object") return null;
  let current: TimelineRoot = anchor as NonNullable<TimelineRoot>;
  while (current) {
    if (current.matches?.('[data-testid="agent-chat-scroll"]')) return current;
    current = current.parentElement ?? null;
  }
  return null;
}

/** Registers one row as a candidate; the global registry applies only its elected owner. */
export function HostCardController({
  theme,
  layout,
  host,
  hostCardLease,
  anchorRef,
  agentId,
}: Pick<PluginHostProps, "theme" | "layout" | "host"> & {
  hostCardLease: WideFrameLease;
  anchorRef?: HostCardAnchorRef;
  agentId: string;
}) {
  const t = useReviewTranslation();
  const load = useUserImageLoader();
  const loadPreview = useRpc(localImagePreviewRpc);
  const provider = useAgent(agentId, agent => agent?.provider ?? null);
  const [opened, setOpened] = useState<{ images: UserImageResult["images"]; index: number } | null>(null);
  const registration = useRef<ReturnType<typeof registerWideFrameOwner> | null>(null);
  const current = useRef({ theme, layout, host });
  current.current = { theme, layout, host };

  useLayoutEffect(() => {
    const root = timelineRootFor(anchorRef?.current);
    const media = layout.platform === "web" ? createDesktopUserImages({
      hostId: host.id, agentId, load: provider === "codex" ? load : null, loadPreview,
      labels: {
        open: t("openAttachment"), openAt: index => t("openAttachmentAt", { index }),
        alt: t("attachment"), gallery: t("viewGallery"),
      },
      open: (images, index) => setOpened({ images, index }), border: theme.colors.border, surface: theme.colors.surface0,
    }) : null;
    const owner = registerWideFrameOwner(root, host.id, (active) => {
      media?.setRoot(active ? timelineRootFor(anchorRef?.current) : null);
      if (!active) return;
      const value = current.current;
      if (value.layout.platform !== "web") return;
      const { ink, background, muted } = outgoingColors(value.theme.colors);
      configureHostCardLease(
        hostCardLease,
        value.host.id,
        {
          accent: ink, raised: background, border: value.theme.colors.border, muted,
          label: t("you"), small: value.theme.fontSize?.sm,
        },
        anchorRef,
      );
    }, undefined, { lease: hostCardLease, agentId });
    const unsubscribeAnchor = anchorRef?.subscribe?.((anchor) => {
      owner.setRoot(timelineRootFor(anchor));
    });
    registration.current = owner;
    return () => {
      unsubscribeAnchor?.();
      if (registration.current === owner) registration.current = null;
      owner.release();
      media?.dispose();
    };
  }, [anchorRef, hostCardLease, provider, agentId, host.id, load, loadPreview, layout.platform, t]);

  // Theme updates do not change the registered candidate. Ask
  // the registry to reapply the elected owner's latest snapshot instead.
  useLayoutEffect(() => {
    registration.current?.reconcile();
  }, [
    host.id,
    layout.platform,
    theme.colors.surface1,
    theme.colors.foregroundMuted,
    theme.fontSize?.sm,
    theme.colors.border,
  ]);

  return opened ? <ImageGallery key={`${opened.images[opened.index]?.path}:${opened.index}`} images={opened.images.map(image => ({ type: "image", url: image.path, alt: image.alt }))} theme={theme} compact={layout.compact} resolveFile={href => ({ path: href })} viewerOnly initialIndex={opened.index} onViewerClose={() => setOpened(null)} /> : null;
}

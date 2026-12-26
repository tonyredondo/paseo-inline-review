import { readableInk } from "./colors";
import type { PluginCleanup } from "@getpaseo/plugin";
import {
  useAgent,
  useAgents,
  usePaseo,
  useWorkspaceLayout,
  type PluginChatFooterItemProps,
  type PluginClientContext,
  type PluginComposerPillItemProps,
  type PluginWorkspaceRowBadgeItemProps,
} from "@getpaseo/plugin/client";
import { ComposerPill, Icon, useToast, WorkspaceRowBadge } from "@getpaseo/plugin/client/ui";
import { useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { AppState, Pressable, Text, View } from "react-native";
import { HostCardController } from "./host-card-controller";
import type { WideFrameLease } from "./host-cards";
import { retainTurnIndex, turnFinalScopeKey } from "./turn-final-store";
import { pendingCount, registerReviewSync, subscribeReviewSync } from "./review-sync";
import { messages, useReviewTranslation } from "./translations";
import { openReview, usePendingCount, useReviewSender } from "./use-review";
import { usePreferences } from "./preferences";
import { hasTouchInput } from "./web";

function useOpenReview(workspaceId: string, agentId: string) {
  const layout = useWorkspaceLayout(workspaceId);
  const toast = useToast();
  const t = useReviewTranslation();
  return () => {
    try { openReview(layout, agentId); }
    catch { toast.error(t("openFailed")); }
  };
}

function ReviewPill({ agentId, workspaceId, layout }: PluginComposerPillItemProps) {
  const count = usePendingCount(agentId);
  const open = useOpenReview(workspaceId, agentId);
  const t = useReviewTranslation();
  const label = count ? `${t("review")} (${count})` : t("review");
  return (
    <ComposerPill
      icon="MessageSquareQuote"
      title={`${label} · ${t(hasTouchInput(layout) ? "touchHint" : "desktopHint")}`}
      label={label}
      onPress={open}
    />
  );
}

function SendPill({ agentId }: PluginComposerPillItemProps) {
  const count = usePendingCount(agentId);
  const { busy, running, status, send } = useReviewSender(agentId);
  const { showSend } = usePreferences();
  const t = useReviewTranslation();
  if (!showSend || !count) return null;
  const label = t(running ? "queue" : "sendReview");
  return (
    <ComposerPill
      icon="Send"
      label={label}
      title={`${label} · ${t("pendingCount", { count })}`}
      disabled={busy || status !== "ready"}
      onPress={() => void send()}
    />
  );
}

function Footer({ agentId, theme, layout, host, hostCardLease }: PluginChatFooterItemProps & { hostCardLease: WideFrameLease }) {
  const { showFooter } = usePreferences();
  const workspaceId = useAgent(agentId, agent => agent.workspaceId);
  const count = usePendingCount(agentId);
  // The first user upload can precede every assistant row. Anchor to this
  // chat even when the pending-review action is hidden. Reply rows share
  // the same timeline index and owner registry as the footer.
  const anchor = useRef<View>(null);
  const paseo = usePaseo();
  useLayoutEffect(() => {
    if (layout.platform !== "web") return;
    return retainTurnIndex(turnFinalScopeKey(host.id, agentId), paseo.agents.ref(agentId).timeline);
  }, [paseo, host.id, agentId, layout.platform]);
  return <>
    {layout.platform === "web" && <>
      <View ref={anchor} style={{ display: "none" }} />
      <HostCardController {...{ agentId, theme, layout, host, hostCardLease }} anchorRef={anchor} />
    </>}
    {showFooter && workspaceId && count > 0
      ? <FooterButton {...{ workspaceId, agentId, theme, count }} />
      : null}
  </>;
}

function FooterButton({ workspaceId, agentId, theme, count }: Pick<PluginComposerPillItemProps, "workspaceId" | "agentId" | "theme"> & { count: number }) {
  const open = useOpenReview(workspaceId, agentId);
  const t = useReviewTranslation();
  return (
    <Pressable accessibilityRole="button" onPress={open}
      style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingVertical: 10 }}>
      <Icon name="MessageSquareQuote" color={readableInk(theme.colors.accent, theme.colors.surface1)} size={16} />
      <Text style={{ color: readableInk(theme.colors.accent, theme.colors.surface1), fontSize: theme.fontSize?.base }}>{t("pendingCount", { count })}</Text>
    </Pressable>
  );
}

function ReviewBadge({ workspaceId, host }: PluginWorkspaceRowBadgeItemProps) {
  const agents = useAgents({ hosts: [host.id], where: agent => agent.workspaceId === workspaceId });
  const count = useSyncExternalStore(subscribeReviewSync, () =>
    agents.reduce((total, agent) => total + pendingCount(agent.id), 0));
  const t = useReviewTranslation();
  if (!count) return null;
  return <WorkspaceRowBadge icon="MessageSquareQuote" tone="info" label={String(count)}
    accessibilityLabel={t("pendingCount", { count })} />;
}

export function registerPills(client: PluginClientContext, cleanups: PluginCleanup[], hostCardLease: WideFrameLease) {
  const catalog = messages();
  cleanups.push(client.addComposerPillItem({ id: "review", title: catalog.message("review"), Component: ReviewPill }));
  cleanups.push(client.addComposerPillItem({ id: "review-send", title: catalog.message("sendReview"), Component: SendPill }));
  cleanups.push(client.addChatFooterItem({
    id: "pending",
    Component: props => <Footer key={turnFinalScopeKey(props.host.id, props.agentId)} {...props} hostCardLease={hostCardLease} />,
  }));
  cleanups.push(client.addWorkspaceRowBadgeItem({
    id: "pending-review", title: catalog.message("reviews"), icon: "MessageSquareQuote", Component: ReviewBadge,
  }));
  const sync = registerReviewSync(client, AppState.currentState !== "background" && AppState.currentState !== "inactive");
  cleanups.push(sync.dispose);
  const subscription = AppState.addEventListener("change", state => sync.setActive(state === "active"));
  cleanups.push(() => subscription.remove());
}

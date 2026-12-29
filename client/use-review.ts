import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { useAgent, usePaseo, type PluginWorkspaceLayout } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { orderReviewComments, type ParsedReview, type ReviewComment } from "../shared/review";
import { reviewMatches } from "./review-followup";
import { readStatus, retainReviewAgent, subscribeReviewSync } from "./review-sync";
import { getCommentsForAgent, getPendingCount, subscribe } from "./review-store";
import { isReviewBusy, sendReview, subscribeReviewBusy } from "./review-actions";
import { useReviewTranslation } from "./translations";

export function openReview(layout: PluginWorkspaceLayout, agentId: string) {
  layout.open({ panelId: "review", params: { agentId } }, { placement: { type: "beside" } });
}

export function useReviewAgent(agentId?: string) {
  useEffect(() => agentId ? retainReviewAgent(agentId) : undefined, [agentId]);
}

// Timeline rows without an active edit need no subscription to read status.
const noSubscription = () => () => {};
export function useReviewReadStatus(agentId?: string) {
  return useSyncExternalStore(agentId ? subscribeReviewSync : noSubscription,
    () => agentId ? readStatus(agentId) : "ready");
}

function useReviewSubscription(agentId: string) {
  useReviewAgent(agentId);
  return useCallback((listener: () => void) => subscribe(agentId, listener), [agentId]);
}

const empty: ReviewComment[] = [];
export function useReviewMatches(agentId: string | undefined, entries: ParsedReview["entries"], sentAt: number) {
  useReviewAgent(agentId);
  const status = useReviewReadStatus(agentId);
  const listen = useCallback((listener: () => void) => agentId ? subscribe(agentId, listener) : () => {}, [agentId]);
  const comments = useSyncExternalStore(listen, () => agentId ? getCommentsForAgent(agentId) : empty);
  return useMemo(() => agentId && status === "ready" ? reviewMatches(entries, comments, sentAt) : undefined,
    [agentId, status, entries, comments, sentAt]);
}

export function usePendingCount(agentId: string) {
  const listen = useReviewSubscription(agentId);
  return useSyncExternalStore(listen, () => getPendingCount(agentId));
}

export function usePendingComments(agentId: string) {
  const listen = useReviewSubscription(agentId);
  const rows = useSyncExternalStore(listen, () => getCommentsForAgent(agentId));
  return useMemo(() => orderReviewComments(rows.filter(comment => comment.status === "pending")), [rows]);
}

export function useReviewComments(agentId: string) {
  const listen = useReviewSubscription(agentId);
  const rows = useSyncExternalStore(listen, () => getCommentsForAgent(agentId));
  return useMemo(() => {
    const comments = orderReviewComments(rows);
    return { comments, pending: comments.filter(comment => comment.status === "pending") };
  }, [rows]);
}

export function useReviewSender(agentId: string) {
  const paseo = usePaseo();
  const toast = useToast();
  const t = useReviewTranslation();
  const busy = useSyncExternalStore(subscribeReviewBusy, () => isReviewBusy(agentId));
  const status = useReviewReadStatus(agentId);
  const running = useAgent(agentId, agent => agent.status === "running");
  async function send(note = "") {
    const result = await sendReview(agentId, (message, options) =>
      paseo.agents.ref(agentId).send(message, options), note);
    switch (result) {
      case "stale": toast.error(t("readFailed")); break;
      case "failed": toast.error(t("sendError")); break;
      case "unsaved": toast.error(t("unsaved")); break;
      case "empty": toast.error(t("nothing")); break;
      case "sent": toast.show(t(running ? "queued" : "sentReview"), { variant: "success" }); break;
    }
    return result === "sent" || result === "unsaved";
  }
  return { busy, running, status, send };
}

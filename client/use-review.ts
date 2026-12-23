import { useEffect, useMemo, useSyncExternalStore } from "react";
import { useAgent, usePaseo, type PluginWorkspaceLayout } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { orderReviewComments } from "../shared/review";
import { retainReviewAgent } from "./review-sync";
import { getCommentsForAgent, subscribe } from "./review-store";
import { isSending, sendReview, subscribeSending } from "./review-actions";
import { useReviewTranslation } from "./translations";

export function openReview(layout: PluginWorkspaceLayout, agentId: string) {
  layout.open({ panelId: "review", params: { agentId } }, { placement: { type: "beside" } });
}

export function useReviewAgent(agentId: string) {
  useEffect(() => retainReviewAgent(agentId), [agentId]);
}

export function useReviewComments(agentId: string) {
  useReviewAgent(agentId);
  const rows = useSyncExternalStore(subscribe, () => getCommentsForAgent(agentId));
  return useMemo(() => {
    const comments = orderReviewComments(rows);
    return { comments, pending: comments.filter(comment => comment.status === "pending") };
  }, [rows]);
}

export function useReviewSender(agentId: string) {
  const paseo = usePaseo();
  const toast = useToast();
  const t = useReviewTranslation();
  const busy = useSyncExternalStore(subscribeSending, () => isSending(agentId));
  const running = useAgent(agentId, agent => agent.status === "running");
  async function send(note = "", behavior: "queue" | "interrupt" = "queue") {
    const result = await sendReview(agentId, (message, options) =>
      paseo.agents.ref(agentId).send(message, options), note, behavior);
    switch (result) {
      case "failed": toast.error(t("sendError")); break;
      case "unsaved": toast.error(t("unsaved")); break;
      case "empty": toast.error(t("nothing")); break;
      case "sent": toast.show(t(running && behavior === "queue" ? "queued" : "sentReview"), { variant: "success" }); break;
    }
    return result === "sent" || result === "unsaved";
  }
  return { busy, running, send };
}

import { z } from "zod";
import type { PluginCleanup } from "@getpaseo/plugin";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { FilePreviewPanel, ReviewPanel } from "./panel";
import { PdfPanel } from "./pdf-panel";
import { openReader, ResumePanel } from "./resume";
import { fileIdentity, fileParams, folderParams } from "./file-tabs";
import { FolderPanel } from "./folder-browser";
import { Preferences } from "./preferences";
import { registerPills } from "./pills";
import { registerTimeline } from "./timeline";
import { messages } from "./translations";
import { openReview } from "./use-review";
import { disposeTurnIndexes } from "./turn-final-store";
import { registerHistory } from "./history-subscription";
import { disposeImagePreviews } from "./image-preview-store";
import { disposeUserImages } from "./user-image-store";
import { clearMarkdownCache } from "./markdown-compile";
import { releaseHostCardLease, retainHostCardLease } from "./host-cards";
import { pruneReleasedWideFrameOwners } from "./wide-frame-lease";
import { releaseUserCardStyles, retainUserCardStyles } from "./user-card-styles";

export default function contribute(client: PluginClientContext) {
  const hostCardLease = retainHostCardLease();
  const cleanups: PluginCleanup[] = [];
  let disposed = false;
  async function dispose() {
    if (disposed) return;
    disposed = true;
    releaseHostCardLease(hostCardLease);
    // Start every cleanup synchronously, including when a later registration failed.
    const results = await Promise.allSettled(cleanups.splice(0).reverse().map(async cleanup => cleanup()));
    const failure = results.find(result => result.status === "rejected");
    if (failure) throw failure.reason;
  }

  try {
    registerTimeline(client, hostCardLease, cleanups);
    pruneReleasedWideFrameOwners();
    cleanups.push(registerHistory(client));
    const catalog = messages();
    const userCardStyles = retainUserCardStyles(client.i18n.t(catalog, "you"));
    cleanups.push(() => releaseUserCardStyles(userCardStyles),
      disposeTurnIndexes, disposeImagePreviews, disposeUserImages, clearMarkdownCache);

    cleanups.push(client.addAgentPanel({
      id: "review", title: catalog.message("title"), icon: "MessageSquareQuote",
      Component: props => (
        <ReviewPanel {...props} getComposer={() => client.composers({ agentId: props.params.agentId })[0]} />
      ),
    }));
    cleanups.push(client.addAgentPanel({
      id: "file-preview", title: catalog.message("preview"), icon: "FileText",
      params: fileParams, identity: fileIdentity, Component: FilePreviewPanel,
    }));
    cleanups.push(client.addAgentPanel({
      id: "folder", title: catalog.message("folder"), icon: "Folder", locations: ["explorer"],
      params: folderParams, Component: FolderPanel,
    }));
    cleanups.push(client.addFilePanel({
      id: "pdf", title: catalog.message("pdf"), icon: "FileText",
      files: { extensions: ["pdf"] }, Component: PdfPanel,
    }));
    cleanups.push(client.addSettingsScreen({
      id: "preferences", title: catalog.message("preferences"), icon: "MessageSquareQuote", Component: Preferences,
    }));
    cleanups.push(client.addAction({
      id: "open", context: "agent", title: catalog.message("open"), icon: "MessageSquareQuote",
      run: ({ workspaceLayout, agent }) => openReview(workspaceLayout, agent.id),
    }));
    cleanups.push(client.addCommandCenterItem({ id: "open", action: "open", keywords: ["review", "comments", "revisión"] }));
    cleanups.push(client.addAgentPanel({
      id: "resume", title: catalog.message("resume"), icon: "BookOpen", Component: ResumePanel,
      params: z.object({ reviewKey: z.string().min(1).optional() }),
    }));
    cleanups.push(client.addAction({
      id: "resume", context: "agent", title: catalog.message("resumeReading"), icon: "BookOpen",
      run: ({ workspaceLayout, agent }) => openReader(workspaceLayout, agent.id),
    }));
    cleanups.push(client.addCommandCenterItem({ id: "resume", action: "resume", keywords: ["resume", "retomar", "último mensaje"] }));
    for (const [action, title, combo, scope] of [
      ["send", "sendReview", "Mod+Shift+Enter", "review-panel"],
      ["save-comment", "saveComment", "Mod+Enter", "comment-editor"],
      ["cancel-comment", "cancel", "Escape", "comment-editor"],
    ] as const) {
      cleanups.push(client.addAction({ id: action, context: "global", title: catalog.message(title) }));
      cleanups.push(client.addKeybinding({ action, combo, when: { scope } }));
    }
    registerPills(client, cleanups, hostCardLease);
    return dispose;
  } catch (error) {
    void dispose().catch(() => {});
    throw error;
  }
}

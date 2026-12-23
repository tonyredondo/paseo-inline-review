import { subscribeTimelineUsers, timelineUser, type TimelineUser } from "./timeline-users.ts";
import { turnFinalScopeKey } from "./turn-final-store.ts";
import { retainUserImages, type UserImageLoader, type UserImageRequest } from "./user-image-store.ts";
import { retainImagePreview, retryImagePreview } from "./image-preview-store.ts";
import type { localImagePreviewRpc, UserImageResult } from "../shared/review";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";

type Node = {
  dataset: Record<string, string>; style: Record<string, string>; textContent: string | null;
  parentElement: Node | null; firstChild: Node | null; isConnected: boolean;
  ownerDocument: { createElement(tag: string): Node };
  querySelector(selector: string): Node | null; querySelectorAll(selector: string): ArrayLike<Node>;
  insertBefore(node: Node, before: Node | null): void; appendChild(node: Node): void; remove(): void;
  setAttribute(name: string, value: string): void; addEventListener(type: string, listener: () => void): void;
};
type Entry = { key: string | TimelineUser; release: () => void; previews: Array<() => void>; element: Node | null };

/** Match only a host-owned row in this agent's public timeline snapshot. */
function desktopUser(node: unknown, hostId: string, agentId: string) {
  if (!node || typeof node !== "object" || !("querySelector" in node)) return null;
  const message = node as Node;
  let row: Node | null = message;
  while (row && !row.dataset.messageId && row.dataset.testid !== "agent-chat-scroll") row = row.parentElement;
  const id = row?.dataset.messageId;
  if (!id) return null;
  const text = message.querySelector('[data-message-text="true"]')?.textContent ?? "";
  return timelineUser(turnFinalScopeKey(hostId, agentId), id, text);
}

/** Recovery is only for messages missing public images. */
export function readDesktopUserIdentity(node: unknown, hostId: string, agentId: string): UserImageRequest | null {
  const user = desktopUser(node, hostId, agentId);
  if (!user || user.images?.length) return null;
  return { agentId, messageId: user.messageId, text: user.text, timestamp: user.timestamp };
}

export function createDesktopUserImages({ hostId, agentId, load, loadPreview, open, border, surface, labels }: {
  hostId: string; agentId: string; load: UserImageLoader | null;
  loadPreview: (input: RpcInput<typeof localImagePreviewRpc>) => Promise<RpcOutput<typeof localImagePreviewRpc>>;
  open(images: UserImageResult["images"], index: number): void;
  border: string; surface: string;
  labels: { open: string; openAt(index: number): string; alt: string; gallery: string };
}) {
  let root: Node | null = null, timer: ReturnType<typeof setTimeout> | null = null;
  let unsubscribe: (() => void) | undefined;
  let observer: { disconnect(): void; observe(node: unknown, options: object): void } | null = null;
  const entries = new Map<Node, Entry>();
  function release(node: Node): void {
    const entry = entries.get(node);
    if (!entry) return;
    entries.delete(node);
    entry.release();
    entry.previews.forEach(release => release());
    entry.element?.remove();
  }
  // Keep the host's picker and lightbox intact. Only open files from the
  // public timeline entry that still owns this row when the user clicks.
  function syncGallery(node: Node, container: Node): void {
    const user = desktopUser(node, hostId, agentId);
    if (!user?.images || user.images.length < 2) { release(node); return; }
    const previous = entries.get(node);
    // Refetches produce fresh records for unchanged rows. Keep the dialog's
    // focus target and bind it to the latest validated attachments.
    if (previous?.element?.parentElement === container && typeof previous.key !== "string" &&
        previous.key.messageId === user.messageId && previous.key.clientMessageId === user.clientMessageId &&
        previous.key.timestamp === user.timestamp) {
      previous.key = user;
      return;
    }
    release(node);
    const button = node.ownerDocument.createElement("button");
    button.dataset.inlineReviewGallery = "1";
    button.setAttribute("type", "button");
    button.setAttribute("aria-haspopup", "dialog");
    button.textContent = labels.gallery;
    button.addEventListener("click", () => {
      const current = entries.get(node);
      if (current?.element !== button || !button.isConnected) return;
      const row = desktopUser(node, hostId, agentId);
      if (row?.images && row === current.key) open(row.images, 0);
    });
    entries.set(node, { key: user, release: () => {}, previews: [], element: button });
    container.appendChild(button);
  }
  function nativeRail(node: Node): boolean {
    return Array.from(node.querySelectorAll("img")).some(button => {
      let parent: Node | null = button;
      while (parent && parent !== node) { if (parent.dataset.inlineReviewRecoveredImages === "1") return false; parent = parent.parentElement; }
      return true;
    });
  }
  function schedule(): void { if (!timer) timer = setTimeout(() => { timer = null; sweep(); }, 16); }
  function sweep(): void {
    if (!root) return;
    const nodes = new Set(Array.from(root.querySelectorAll('[data-testid="user-message"]')));
    for (const node of entries.keys()) if (!nodes.has(node)) release(node);
    for (const node of nodes) {
      const container = node.querySelector('[data-testid="attachment-line"]')?.parentElement;
      if (container) { syncGallery(node, container); continue; }
      if (!load) { release(node); continue; }
      const identity = readDesktopUserIdentity(node, hostId, agentId);
      if (!identity || nativeRail(node)) { release(node); continue; }
      const key = JSON.stringify(identity);
      if (entries.get(node)?.key === key) continue;
      release(node);
      const entry: Entry = { key, release: () => {}, previews: [], element: null }; entries.set(node, entry);
      entry.release = retainUserImages(hostId, identity, load, result => {
        if (entries.get(node) !== entry || !node.isConnected || nativeRail(node) || !result.images.length) return;
        // A virtualized row can be rebound while recovery is in flight.
        if (entry.element || JSON.stringify(readDesktopUserIdentity(node, hostId, agentId)) !== key) return;
        const bubble = node.querySelector('[data-inline-review-user-inner="1"]') ?? node.firstChild?.firstChild;
        if (!bubble) return;
        const rail = node.ownerDocument.createElement("div"); rail.dataset.inlineReviewRecoveredImages = "1";
        Object.assign(rail.style, { display: "flex", gap: "8px", maxWidth: "100%", overflowX: "auto", marginBottom: "8px" });
        entry.element = rail;
        for (const [index, image] of result.images.entries()) {
          const button = node.ownerDocument.createElement("button");
          button.setAttribute("aria-label", result.images.length > 1 ? labels.openAt(index + 1) : labels.open);
          button.setAttribute("aria-haspopup", "dialog");
          button.setAttribute("type", "button");
          button.dataset.inlineReviewRecoveredImage = "1";
          Object.assign(button.style, { width: "80px", height: "80px", padding: "0", borderRadius: "8px", border: `1px solid ${border}`, background: surface, overflow: "hidden", flexShrink: "0", cursor: "pointer" });
          const preview = node.ownerDocument.createElement("img"); preview.setAttribute("alt", labels.alt);
          Object.assign(preview.style, { width: "100%", height: "100%", objectFit: "cover" }); button.appendChild(preview); rail.appendChild(button);
          // A daemon may serve the original even when it cannot resize it.
          const fallback = node.ownerDocument.createElement("span");
          fallback.textContent = labels.alt;
          fallback.style.display = "none";
          button.style.color = "inherit";
          button.appendChild(fallback);
          const options = { maxEdge: 160, quality: 65, variant: hostId };
          button.addEventListener("click", () => {
            if (entries.get(node) !== entry || !node.isConnected ||
                JSON.stringify(readDesktopUserIdentity(node, hostId, agentId)) !== key) return;
            open(result.images, index);
            if (fallback.style.display !== "none") retryImagePreview(image.path, options);
          });
          entry.previews.push(retainImagePreview(image.path, loadPreview, state => {
            if (entries.get(node) !== entry) return;
            if (state.status !== "ready" && state.status !== "error") return;
            preview.style.display = state.status === "ready" ? "block" : "none";
            fallback.style.display = state.status === "ready" ? "none" : "inline";
            if (state.status === "ready") preview.setAttribute("src", state.dataUri);
          }, options));
        }
        bubble.insertBefore(rail, bubble.firstChild);
      });
    }
  }
  function setRoot(value: unknown): void {
    if (root === value) return;
    unsubscribe?.(); unsubscribe = undefined;
    observer?.disconnect(); observer = null; for (const node of entries.keys()) release(node);
    root = value && typeof value === "object" && "querySelectorAll" in value ? value as Node : null;
    if (!root) return;
    unsubscribe = subscribeTimelineUsers(turnFinalScopeKey(hostId, agentId), schedule);
    const Observer = (globalThis as unknown as { window?: { MutationObserver?: new (callback: () => void) => NonNullable<typeof observer> } }).window?.MutationObserver;
    if (Observer) { observer = new Observer(schedule); observer.observe(root, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["data-testid", "data-message-id", "data-message-text"] }); }
    schedule();
  }
  return { setRoot, dispose() { setRoot(null); if (timer) clearTimeout(timer); timer = null; } };
}

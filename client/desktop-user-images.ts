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
type Fiber = { return?: Fiber; memoizedProps?: Record<string, unknown>; alternate?: Fiber; stateNode?: { current?: Fiber } };
type Entry = { key: string; release: () => void; previews: Array<() => void>; rail: Node | null };

/** Read only the enclosing UserMessage's identity, never image data or siblings. */
export function readDesktopUserIdentity(node: unknown, hostId: string, agentId: string): UserImageRequest | null {
  try {
    if (!node || typeof node !== "object") return null;
    const record = node as Record<string, unknown>;
    const key = Object.keys(record).find(key => key.startsWith("__reactFiber$"));
    let fiber = key ? record[key] as Fiber : undefined;
    if (!fiber) return null;
    let top = fiber;
    const ancestors = new Set<Fiber>();
    while (top.return && ancestors.size < 2_048 && !ancestors.has(top)) { ancestors.add(top); top = top.return; }
    if (top.return) return null;
    const committed = top.stateNode?.current;
    if (committed && committed !== top) { if (committed !== top.alternate) return null; fiber = fiber.alternate; }
    const seen = new Set<Fiber>();
    for (let depth = 0; fiber && depth < 40 && !seen.has(fiber); depth++) {
      seen.add(fiber); const props = fiber.memoizedProps;
      if (props && typeof props.message === "string" && typeof props.timestamp === "number" && "agentId" in props) {
        if (props.serverId !== hostId || props.agentId !== agentId || !Number.isFinite(props.timestamp)) return null;
        const text = (node as Node).querySelector('[data-message-text]')?.textContent;
        if (text != null && text !== props.message) return null;
        return { agentId, messageId: typeof props.messageId === "string" ? props.messageId : null, text: props.message, timestamp: props.timestamp };
      }
      fiber = fiber.return;
    }
  } catch { /* A changed host renderer must leave its native row intact. */ }
  return null;
}

export function createDesktopUserImages({ hostId, agentId, load, loadPreview, open, border, surface }: {
  hostId: string; agentId: string; load: UserImageLoader;
  loadPreview: (input: RpcInput<typeof localImagePreviewRpc>) => Promise<RpcOutput<typeof localImagePreviewRpc>>;
  open(images: UserImageResult["images"], index: number): void;
  border: string; surface: string;
}) {
  let root: Node | null = null, timer: ReturnType<typeof setTimeout> | null = null;
  let observer: { disconnect(): void; observe(node: unknown, options: object): void } | null = null;
  const entries = new Map<Node, Entry>();
  function release(node: Node): void { const entry = entries.get(node); if (!entry) return; entries.delete(node); entry.release(); entry.previews.forEach(release => release()); entry.rail?.remove(); }
  function nativeRail(node: Node): boolean {
    return Array.from(node.querySelectorAll('[aria-label="Open image attachment"]')).some(button => {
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
      const identity = readDesktopUserIdentity(node, hostId, agentId);
      if (!identity || nativeRail(node)) { release(node); continue; }
      const key = JSON.stringify(identity);
      if (entries.get(node)?.key === key) continue;
      release(node);
      const entry: Entry = { key, release: () => {}, previews: [], rail: null }; entries.set(node, entry);
      entry.release = retainUserImages(hostId, identity, load, result => {
        if (entries.get(node) !== entry || !node.isConnected || nativeRail(node) || !result.images.length) return;
        if (entry.rail) return;
        const bubble = node.querySelector('[data-inline-review-user-inner="1"]') ?? node.firstChild?.firstChild;
        if (!bubble) return;
        const rail = node.ownerDocument.createElement("div"); rail.dataset.inlineReviewRecoveredImages = "1";
        Object.assign(rail.style, { display: "flex", gap: "8px", maxWidth: "100%", overflowX: "auto", marginBottom: "8px" });
        entry.rail = rail;
        for (const [index, image] of result.images.entries()) {
          const button = node.ownerDocument.createElement("button"); button.setAttribute("aria-label", "Open image attachment"); button.setAttribute("type", "button");
          Object.assign(button.style, { width: "80px", height: "80px", padding: "0", borderRadius: "8px", border: `1px solid ${border}`, background: surface, overflow: "hidden", flexShrink: "0", cursor: "pointer" });
          const preview = node.ownerDocument.createElement("img"); preview.setAttribute("alt", "Image attachment");
          Object.assign(preview.style, { width: "100%", height: "100%", objectFit: "cover" }); button.appendChild(preview); rail.appendChild(button);
          let failed = false;
          button.addEventListener("click", () => failed ? retryImagePreview(image.path, { maxEdge: 160, quality: 65 }) : open(result.images, index));
          entry.previews.push(retainImagePreview(image.path, loadPreview, state => {
            if (entries.get(node) !== entry) return;
            if (state.status === "ready") { failed = false; button.setAttribute("aria-label", "Open image attachment"); preview.setAttribute("src", state.dataUri); }
            if (state.status === "error") { failed = true; button.setAttribute("aria-label", "Retry image attachment"); }
          }, { maxEdge: 160, quality: 65 }));
        }
        bubble.insertBefore(rail, bubble.firstChild);
      });
    }
  }
  function setRoot(value: unknown): void {
    if (root === value) return;
    observer?.disconnect(); observer = null; for (const node of entries.keys()) release(node);
    root = value && typeof value === "object" && "querySelectorAll" in value ? value as Node : null;
    if (!root) return;
    const Observer = (globalThis as unknown as { window?: { MutationObserver?: new (callback: () => void) => NonNullable<typeof observer> } }).window?.MutationObserver;
    if (Observer) { observer = new Observer(schedule); observer.observe(root, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["data-testid"] }); }
    schedule();
  }
  return { setRoot, dispose() { setRoot(null); if (timer) clearTimeout(timer); timer = null; } };
}

import type { PluginHostProps } from "@getpaseo/plugin/client";
import { useLayoutEffect, useRef } from "react";
import { ActionSheetIOS, Platform, type Text, type View } from "react-native";
import { encodeBytes } from "./bytes";
import { MAX_DOWNLOAD_BYTES } from "../shared/review";
import { DownloadCancelledError } from "./file-download";
import type { GalleryTools } from "./timeline-gallery";
import type { PeerActivity, PeerSlot } from "./peer-groups";

/** Use the device for hints and as a fallback for clicks without pointer metadata. */
export function hasTouchInput(layout?: PluginHostProps["layout"]) {
  if ((layout?.platform ?? Platform.OS) !== "web") return true;
  const points = (globalThis.navigator as { maxTouchPoints?: number } | undefined)?.maxTouchPoints;
  return points === undefined ? !!layout?.compact : points > 0;
}

// Paseo reserves 8px inside each timeline row in addition to the chat gutter.
// On compact web the gutter alone is only 8px, so keep 4px of the row inset.
const desktop = { margin: 0, padding: 16 };
const tablet = { margin: -8, padding: 12 };
const phone = { margin: -8, padding: 8 };
const webPhone = { margin: -4, padding: 8 };

export function messageCardSpacing(layout: PluginHostProps["layout"]) {
  if (!hasTouchInput(layout)) return desktop;
  if (!layout.compact) return tablet;
  return layout.platform === "web" ? webPhone : phone;
}

type Bounds = { getBoundingClientRect(): { top: number; bottom: number } };
type ChatPane = EventTarget & { scrollTop: number; scrollHeight: number; clientHeight: number };
type Header = {
  isConnected: boolean;
  ownerDocument: EventTarget;
  closest(selector: string): ChatPane | null;
  getAttribute(name: string): string | null;
  scrollIntoView(options: { block: string; behavior: string }): void;
};

export function centerEditor(view: View | Text, block = "center", inset?: number) {
  const element = view as unknown as Partial<Header> & { style?: { scrollMarginTop: string } };
  const style = inset !== undefined ? element.style : undefined;
  const previous = style?.scrollMarginTop;
  if (style) style.scrollMarginTop = inset + "px";
  try { element.scrollIntoView?.({ block, behavior: "instant" }); }
  finally { if (style) style.scrollMarginTop = previous ?? ""; }
}

// On mobile web a keyboard can resize the panel after the initial reveal.
// Read bounds only on shrink, and never move a draft the user has left.
export function revealClippedEditor(frame: View, editor: View) {
  const element = editor as unknown as Bounds & { ownerDocument?: { activeElement?: unknown }; contains(node: unknown): boolean };
  const focused = element.ownerDocument?.activeElement;
  if (!focused || !element.contains(focused)) return;
  const panel = (frame as unknown as Bounds).getBoundingClientRect();
  const box = element.getBoundingClientRect();
  if (box.bottom > panel.bottom || box.top < panel.top) {
    centerEditor(editor, box.bottom - box.top > panel.bottom - panel.top ? "end" : "center");
  }
}

function chatPane(header: Header) {
  return header.closest('[data-testid="agent-chat-scroll"]');
}

function atEnd(pane: ChatPane | null): boolean {
  return !!pane && pane.scrollHeight - pane.clientHeight - pane.scrollTop <= 1;
}

type HostRow = Bounds & EventTarget & {
  getAttribute(key: string): string | null;
  matches(selector: string): boolean;
  querySelector(selector: string): unknown;
  parentElement: HostRow | null;
  nextElementSibling: HostRow | null;
  firstElementChild: HostRow | null;
  childElementCount: number;
  style: { display: string; minHeight: string };
};
type HostView = {
  closest(selector: string): HostRow | null;
  ownerDocument: { defaultView?: { MutationObserver?: new (update: () => void) => {
    observe(target: HostRow, options: object): void;
    disconnect(): void;
  } } };
};

// Folding badges in the leading virtual buffer can evict their gallery,
// restore the badges and immediately mount the same gallery again. Wait for
// a pause before measuring and never resize that buffer in a layout effect.
function whenGallerySettles(pane: HostRow, anchor: HostRow, start: () => void) {
  let timer: ReturnType<typeof setTimeout>;
  let frame: number | undefined;
  function cancel() {
    clearTimeout(timer);
    if (frame !== undefined) cancelAnimationFrame(frame);
  }
  function stop() {
    cancel();
    pane.removeEventListener("scroll", schedule);
  }
  function check() {
    frame = undefined;
    const bounds = pane.getBoundingClientRect();
    const photo = anchor.getBoundingClientRect();
    // A clipped photo still owns its disclosure. Require a button's height
    // of the row in view so its trailing gap can't move the reply below.
    const visible = Math.min(photo.bottom, bounds.bottom) - Math.max(photo.top, bounds.top);
    if (visible < 44) return;
    stop();
    start();
  }
  function schedule() {
    cancel();
    // Let pending scroll events run before measuring a busy frame.
    timer = setTimeout(() => { frame = requestAnimationFrame(check); }, 350);
  }
  pane.addEventListener("scroll", schedule, { passive: true });
  schedule();
  return stop;
}

// Peers have their own virtualized host rows. Watch only direct insertions
// and removals, once per pane, never the body of a streaming reply.
const peerPanes = new WeakMap<HostRow, { listeners: Map<() => void, number>; disconnect(): void }>();

export function peerSlot(view: unknown, callId: string): PeerSlot | undefined {
  if (Platform.OS !== "web" || !view) return;
  const header = view as HostView;
  const Observer = header.ownerDocument.defaultView?.MutationObserver;
  const row = header.closest("[data-message-id]");
  const parent = row?.parentElement;
  if (!Observer || !row || !parent || !header.closest('[data-testid="agent-chat-scroll"]')) return;
  const id = row.getAttribute("data-message-id");
  if (!id?.startsWith("agent_tool_turn:") || !id.endsWith("/" + encodeURIComponent(callId))) return;
  return {
    // Check both ends of a link. The list can reuse the last host before
    // React has unsubscribed the corresponding card.
    get row() {
      return row.parentElement === parent && row.childElementCount === 1 && row.getAttribute("data-message-id") === id
        ? row : null;
    },
    next: () => row.nextElementSibling,
    watch(changed) {
      let pane = peerPanes.get(parent);
      if (!pane) {
        const listeners = new Map<() => void, number>();
        const observer = new Observer(() => { for (const listener of listeners.keys()) listener(); });
        observer.observe(parent, { childList: true });
        pane = { listeners, disconnect: () => observer.disconnect() };
        peerPanes.set(parent, pane);
      }
      const { listeners } = pane;
      listeners.set(changed, (listeners.get(changed) ?? 0) + 1);
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        const remaining = listeners.get(changed)! - 1;
        if (remaining) listeners.set(changed, remaining);
        else listeners.delete(changed);
        if (!listeners.size) {
          pane.disconnect();
          peerPanes.delete(parent);
        }
      };
    },
  };
}

type Control = { testID: string; nested?: boolean; thought?: boolean };
const badge: Control = { testID: "tool-call-badge" };
const group: Control = { testID: "tool-call-group" };
const summary: Control = { testID: "turn-summary" };

// Paseo uses the first step's ID for a run. Even one command can render
// as a group when the run also contains a thinking step.
function peerControls({ steps }: PeerActivity) {
  const grouped: Control[] = [], collapsed = [summary], detailed = [summary];
  for (let i = 0; i < steps.length;) {
    if (steps[i] === "finished") {
      grouped.push(badge);
      collapsed.push(badge);
      detailed.push(badge);
      i++;
      continue;
    }
    const start = i;
    while (i < steps.length && steps[i] !== "finished") {
      detailed.push({ ...badge, nested: true, thought: steps[i++] === "thought" });
    }
    grouped.push(steps[start] === "thought" ? { ...group, thought: true } : i - start === 1 ? badge : group);
  }
  return { grouped, collapsed, detailed };
}

function nativeControl(body: HostRow, control: Control) {
  const child = body.firstElementChild;
  if (!child) return;
  if (body.childElementCount !== 1) {
    // Narrow layouts mount a sheet provider. An open turn summary has
    // a spacer. Don't hide either sibling if it contains another action.
    const extra = child.nextElementSibling;
    if (body.childElementCount !== 2 || !extra) return;
    if (control === summary) {
      if (extra.style.display || !extra.matches("div:empty:not([role]):not([tabindex]):not([data-testid])")) return;
    } else if (extra.style.display !== "contents" || !extra.matches(":empty")) return;
  }
  if (control.nested && (child.childElementCount !== 1 || child.getAttribute("data-testid") !== null)) return;
  const tool = control.nested ? child.firstElementChild : child;
  if (tool?.getAttribute("data-testid") === control.testID) return tool;
}

/** Paseo owns command details. Keep its actual rows mounted, and restore
 * them together if the virtual list recycles even one message boundary. */
export function bindToolRows(
  view: unknown, tools: GalleryTools | PeerActivity, expanded: boolean | undefined,
  update: (visible: boolean, preserveOpen: boolean) => void,
) {
  if (Platform.OS !== "web" || !view) return;
  const header = view as HostView;
  const Observer = header.ownerDocument.defaultView?.MutationObserver;
  const anchor = header.closest("[data-message-id]");
  const parent = anchor?.parentElement;
  const pane = header.closest('[data-testid="agent-chat-scroll"]');
  if (!Observer || !anchor || !parent || !pane) return;
  const hidden = new Map<HostRow, HostRow>();
  const anchorId = anchor.getAttribute("data-message-id");
  const prefix = "agent_tool_turn:" + tools.turnId + "/";
  const peer = "after" in tools ? peerControls(tools) : undefined;
  const virtualGallery = !peer && /^\d+$/.test(anchor.getAttribute("data-index") ?? "");
  const observer = new Observer(refresh);
  const changes = { childList: true, attributes: true, attributeFilter: ["data-message-id", "data-testid", "role", "tabindex"] };
  function restore() {
    for (const [row, body] of hidden) {
      if (body.style.display === "none") body.style.display = "";
      if (row.style.minHeight === "1px") row.style.minHeight = "";
    }
    hidden.clear();
  }
  function match(row: HostRow | null) {
    const matched = new Map<HostRow, HostRow>();
    let preserve = false;
    let rows: GalleryTools["rows"] | Control[];
    if ("after" in tools) {
      // Start after the last peer in this group, not after an arbitrary
      // tool row. A collapsed Overview projects all commands into one row
      // before the finish badges. The detailed view interleaves them.
      const last = prefix + encodeURIComponent(tools.after);
      do {
        row = row?.nextElementSibling ?? null;
        if (!row) return;
        observer.observe(row, { ...changes, subtree: true });
        if (row.childElementCount !== 1 || !row.querySelector('[data-testid="inline-review-peer-continuation"]')) return;
      } while (row.getAttribute("data-message-id") !== last);
      row = row.nextElementSibling;
      const id = row?.getAttribute("data-message-id");
      if (row && id?.startsWith("turn-summary:")) {
        observer.observe(row, { ...changes, subtree: true });
        if (!tools.end || !tools.commands && !tools.others ||
            id !== "turn-summary:" + JSON.stringify(["inline-review", last, last + "/0"])) return;
        // Opening Overview adds a spacer and a wrapped badge per call.
        // Keep the outer disclosure available across both layouts.
        const detailed = row.firstElementChild?.childElementCount === 2;
        rows = detailed ? peer!.detailed : peer!.collapsed;
        preserve = detailed && expanded === undefined;
      } else rows = peer!.grouped;
    } else rows = tools.rows;
    for (const [i, expected] of rows.entries()) {
      if (!row) return;
      const id: string | null = row.getAttribute("data-message-id");
      observer.observe(row, { ...changes, subtree: typeof expected !== "string" || (i !== 0 && i < rows.length - 1) });
      if (typeof expected === "string") {
        if (id !== expected || (i > 0 && i < rows.length - 1 &&
            !row.querySelector('[data-testid="inline-review-gallery-continuation"]'))) return;
      } else if (typeof expected === "object" && "compaction" in expected) {
        if (i !== rows.length - 1 || !id?.startsWith("compaction_") ||
            !row.querySelector('[data-testid="inline-review-compaction-complete"]')) return;
      } else {
        const control = typeof expected === "number" ? (expected > 1 ? group : badge) : expected;
        if (control !== summary && !id?.startsWith(control.thought ? "thought_" : prefix)) return;
        const body = row.firstElementChild;
        if (row.childElementCount !== 1 || !body || (hidden.get(row) !== body && (body.style.display || row.style.minHeight))) return;
        const tool = nativeControl(body, control);
        if (!tool) return;
        if (expanded === undefined && (tool.childElementCount > 1 || row.matches(":focus-within"))) preserve = true;
        matched.set(row, body);
      }
      row = row.nextElementSibling;
    }
    if ("after" in tools) {
      if (row) observer.observe(row, changes);
      if (tools.end ? row?.getAttribute("data-message-id") !== tools.end : row) return;
    }
    return { matched, preserve };
  }
  function refresh() {
    observer.disconnect();
    // Observe sibling insertions, never the full chat subtree or its text.
    observer.observe(parent!, { childList: true });
    observer.observe(anchor!, { attributes: true, attributeFilter: ["data-message-id"] });
    const mounted = anchor!.parentElement === parent && anchor!.getAttribute("data-message-id") === anchorId;
    // Opening a long group can evict the reply. Dropping the button then
    // brings the reply back, toggling both on every measurement. Nothing
    // is hidden while open. Revalidate the full run on the next fold.
    if (mounted && virtualGallery && expanded) {
      update(true, false);
      return;
    }
    const found = mounted ? match(anchor) : undefined;
    if (!found || expanded || found.preserve) restore();
    else {
      for (const [host, body] of hidden) {
        if (found.matched.get(host) !== body) {
          restore();
          break;
        }
      }
      for (const [host, body] of found.matched) {
        if (hidden.has(host)) continue;
        // A zero-size row leaves the old measurement in Paseo's virtual list.
        host.style.minHeight = "1px";
        body.style.display = "none";
        hidden.set(host, body);
      }
    }
    update(!!found, !!found?.preserve);
  }
  let cancel: (() => void) | undefined;
  if (virtualGallery && expanded === undefined) {
    cancel = whenGallerySettles(pane, anchor, refresh);
  } else refresh();
  return () => { cancel?.(); observer.disconnect(); restore(); };
}

/** Expansion changes the scroll height before the host follows the new content. */
export function useDisclosureHeader(open: boolean, setOpen: (open: boolean) => void) {
  const header = useRef<View>(null);
  const pinned = useRef<boolean | null>(null);
  useLayoutEffect(() => {
    // Reconnecting to a sender can remount an already expanded row.
    if (open && pinned.current !== null) return revealExpandedHeader(header.current, pinned.current);
  }, [open]);
  function toggle() {
    if (Platform.OS === "web" && header.current) {
      pinned.current = open ? null : atEnd(chatPane(header.current as unknown as Header));
    }
    setOpen(!open);
  }
  return { header, toggle };
}

/** Keep a newly opened report visible through Paseo's delayed bottom alignment. */
export function revealExpandedHeader(view: unknown, wasPinned = false) {
  if (Platform.OS !== "web" || !view) return;
  const header = view as Header;
  const pane = chatPane(header);
  const input = new AbortController();
  const { signal } = input;
  const reveal = () => {
    // Both disclosures and the Full reading-mode button can grow a pinned row.
    if (!signal.aborted && header.isConnected &&
        (header.getAttribute("aria-expanded") ?? header.getAttribute("aria-pressed")) === "true") {
      header.scrollIntoView({ block: wasPinned ? "start" : "nearest", behavior: "instant" });
    }
  };
  const stop = () => input.abort();
  for (const event of ["pointerdown", "wheel", "keydown", "focusin", "visibilitychange"]) {
    header.ownerDocument.addEventListener(event, stop, { capture: true, passive: true, signal });
  }
  requestAnimationFrame(() => {
    const pinned = wasPinned || atEnd(pane);
    reveal();
    if (!pinned || atEnd(pane)) return stop();
    pane?.addEventListener("scroll", () => { if (atEnd(pane)) reveal(); }, { signal, passive: true });
  });
  return stop;
}

interface WritableFile {
  write(data: Uint8Array): Promise<void>;
  close(): Promise<void>;
  abort?(): Promise<void>;
}

interface SaveFileHandle {
  createWritable(): Promise<WritableFile>;
}

type WebGlobals = typeof globalThis & {
  showSaveFilePicker?(options: { suggestedName: string }): Promise<SaveFileHandle>;
  document?: { createElement(tag: "a"): { href: string; download: string; click(): void } };
};

type FocusDocument = { activeElement: unknown; body: unknown };

/** Browsers drop focus when a step disables its button or replaces the
 * image's zoom controls. Continue in the same direction when possible. */
export function useStepFocus(value: number, min: number, max: number) {
  const group = useRef<View>(null);
  const previous = useRef<View>(null);
  const next = useRef<View>(null);
  const pending = useRef<{ page: FocusDocument; from: number } | null>(null);
  function remember() {
    if (Platform.OS !== "web" || !group.current) return;
    const root = group.current as unknown as { ownerDocument: FocusDocument; contains(node: unknown): boolean };
    const page = root.ownerDocument;
    pending.current = root.contains(page.activeElement) ? { page, from: value } : null;
  }
  useLayoutEffect(() => {
    const saved = pending.current;
    pending.current = null;
    if (!saved || saved.page.activeElement !== saved.page.body || min === max) return;
    const forward = value === min || (value < max && value > saved.from);
    (forward ? next : previous).current?.focus();
  }, [value, min, max]);
  return { group, previous, next, remember };
}

/** Keyboard navigation belongs only to an open image viewer. */
export function listenImageViewerKeys(onKey: (key: "ArrowLeft" | "ArrowRight" | "Escape") => void): () => void {
  if (Platform.OS !== "web") return () => {};
  const web = globalThis as unknown as {
    addEventListener?(name: string, listener: (event: ImageViewerKeyEvent) => void): void;
    removeEventListener?(name: string, listener: (event: ImageViewerKeyEvent) => void): void;
  };
  const listener = (event: ImageViewerKeyEvent): void => {
    if (event.altKey || event.ctrlKey || event.metaKey || /^(INPUT|TEXTAREA|SELECT)$/.test(event.target?.tagName ?? "")) return;
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight" && event.key !== "Escape") return;
    event.preventDefault();
    onKey(event.key);
  };
  web.addEventListener?.("keydown", listener);
  return () => web.removeEventListener?.("keydown", listener);
}

interface ImageViewerKeyEvent {
  key: string;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  target?: { tagName?: string };
  preventDefault(): void;
}

export interface ProgressiveDownload {
  maxBytes?: number;
  write(bytes: Uint8Array): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
}

export function downloadMethod() {
  if (Platform.OS === "ios" && typeof ActionSheetIOS?.showShareActionSheetWithOptions === "function") return "share";
  if (Platform.OS !== "web") return null;
  const web = globalThis as WebGlobals;
  if (typeof web.showSaveFilePicker === "function") return "picker";
  if (web.document && typeof Blob === "function" && typeof URL.createObjectURL === "function") return "browser";
  return null;
}

export function downloadLimit(method: ReturnType<typeof downloadMethod>) {
  if (method === "share") return 32 * 1024 * 1024;
  if (method === "browser") return 64 * 1024 * 1024;
  return method === "picker" ? MAX_DOWNLOAD_BYTES : 0;
}

function shareFileUrl(fileName: string, url: string, anchor?: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    ActionSheetIOS.showShareActionSheetWithOptions({
      url, subject: fileName, ...(typeof anchor === "number" && { anchor }),
    }, reject, completed => completed ? resolve() : reject(new DownloadCancelledError()));
  });
}

function saveBlob(fileName: string, url: string) {
  const link = (globalThis as WebGlobals).document!.createElement("a");
  link.download = fileName;
  link.href = url;
  link.click();
}

/** Only for device copies created by Paseo or the PDF viewer. Never pass a link from chat. */
export async function saveDocument(fileName: string, url: string, anchor?: number) {
  if (Platform.OS === "ios" && url.startsWith("file:")) return shareFileUrl(fileName, url, anchor);
  if (Platform.OS === "web" && url.startsWith("blob:")) return saveBlob(fileName, url);
  throw new Error("Invalid local document URL");
}

// React Native's Blob declaration excludes byte array views. Browser Blobs support them.
export function browserBlobUrl(chunks: Uint8Array[], type: "application/pdf" | "application/octet-stream") {
  const BrowserBlob = Blob as unknown as new (parts: Uint8Array[], options: { type: string }) => Blob;
  return URL.createObjectURL(new BrowserBlob(chunks, { type }));
}

/** Mobile share sheets and browsers without writable files need a bounded copy.
 * The native sheet takes a local data URL. Never share the host's path as a URL. */
function bufferedDownload(fileName: string, share: boolean, type?: string, anchor?: number): ProgressiveDownload {
  const chunks: Uint8Array[] = [];
  return {
    maxBytes: downloadLimit(share ? "share" : "browser"),
    async write(bytes) { chunks.push(bytes); },
    async abort() { chunks.length = 0; },
    async close() {
      if (share) {
        const size = chunks.reduce((total, chunk) => total + chunk.length, 0);
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
        chunks.length = 0;
        const mime = type && /^(?:image|audio|video)\/[\w.+-]+$|^application\/pdf$/.test(type)
          ? type : "application/octet-stream";
        const url = `data:${mime};base64,${encodeBytes(bytes)}`;
        await shareFileUrl(fileName, url, anchor);
        return;
      }

      // Never let an HTML or SVG download execute in the app's origin.
      const url = browserBlobUrl(chunks, "application/octet-stream");
      chunks.length = 0;
      try {
        saveBlob(fileName, url);
      } finally {
        // Safari starts reading the object URL asynchronously.
        setTimeout(() => URL.revokeObjectURL(url), 30_000);
      }
    },
  };
}

/** Opens the destination before any file data crosses the RPC boundary. */
export async function openProgressiveDownload(fileName: string, type?: string, anchor?: number): Promise<ProgressiveDownload> {
  const method = downloadMethod();
  if (method === "share" || method === "browser") return bufferedDownload(fileName, method === "share", type, anchor);
  const web = globalThis as WebGlobals;
  if (Platform.OS !== "web" || !web.showSaveFilePicker) {
    throw new Error("Progressive downloads are not supported on this platform");
  }

  let handle: SaveFileHandle;
  try {
    handle = await web.showSaveFilePicker({ suggestedName: fileName });
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      throw new DownloadCancelledError();
    }
    throw error;
  }
  const writable = await handle.createWritable();
  return {
    write: bytes => writable.write(bytes),
    close: () => writable.close(),
    async abort(): Promise<void> {
      // Closing after an error would commit a truncated replacement.
      await writable.abort?.();
    },
  };
}

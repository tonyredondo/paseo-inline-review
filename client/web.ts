import type { PluginHostProps } from "@getpaseo/plugin/client";
import { useLayoutEffect, useRef } from "react";
import { ActionSheetIOS, Platform, type Text, type View } from "react-native";
import { encodeBytes } from "./bytes";
import { MAX_DOWNLOAD_BYTES } from "../shared/review";
import { DownloadCancelledError } from "./file-download";

/** Use the device for hints and as a fallback for clicks without pointer metadata. */
export function hasTouchInput(layout: PluginHostProps["layout"]) {
  if (layout.platform !== "web") return true;
  const points = (globalThis.navigator as { maxTouchPoints?: number } | undefined)?.maxTouchPoints;
  return points === undefined ? layout.compact : points > 0;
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

type ChatPane = EventTarget & { scrollTop: number; scrollHeight: number; clientHeight: number };
type Header = {
  isConnected: boolean;
  ownerDocument: EventTarget;
  closest(selector: string): ChatPane | null;
  getAttribute(name: string): string | null;
  scrollIntoView(options: { block: string; behavior: string }): void;
};

export function centerEditor(view: View | Text, block = "center") {
  (view as unknown as Partial<Header>).scrollIntoView?.({ block, behavior: "instant" });
}

function chatPane(header: Header) {
  return header.closest('[data-testid="agent-chat-scroll"]');
}

function atEnd(pane: ChatPane | null): boolean {
  return !!pane && pane.scrollHeight - pane.clientHeight - pane.scrollTop <= 1;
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

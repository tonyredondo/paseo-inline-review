import type { PluginHostProps } from "@getpaseo/plugin/client";
import { useLayoutEffect, useRef } from "react";
import { Platform, type View } from "react-native";

/** Use the device for hints and as a fallback for clicks without pointer metadata. */
export function hasTouchInput(layout: PluginHostProps["layout"]) {
  if (layout.platform !== "web") return true;
  const points = (globalThis.navigator as { maxTouchPoints?: number } | undefined)?.maxTouchPoints;
  return points === undefined ? layout.compact : points > 0;
}

type ChatPane = EventTarget & { scrollTop: number; scrollHeight: number; clientHeight: number };
type Header = {
  isConnected: boolean;
  ownerDocument: EventTarget;
  closest(selector: string): ChatPane | null;
  getAttribute(name: string): string | null;
  scrollIntoView(options: { block: string; behavior: string }): void;
};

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
    if (!signal.aborted && header.isConnected && header.getAttribute("aria-expanded") === "true") {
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
};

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

export class DownloadCancelledError extends Error {
  constructor() {
    super("Download cancelled");
    this.name = "DownloadCancelledError";
  }
}

export interface ProgressiveDownload {
  write(bytes: Uint8Array): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
}

export function supportsDownloads(): boolean {
  return Platform.OS === "web" && typeof (globalThis as WebGlobals).showSaveFilePicker === "function";
}

/** Opens the destination before any file data crosses the RPC boundary. */
export async function openProgressiveDownload(fileName: string): Promise<ProgressiveDownload> {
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

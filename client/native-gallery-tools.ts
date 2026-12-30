import {
  GAP, LAYOUT_FRAMES, afterPrefetch, distantTop, galleryScroll, samePoint, soleParent, type NativeView,
} from "./native-gallery-spacing.ts";
import type { GalleryTools } from "./timeline-gallery";

type Anchor = { scope: string; id: string; kind: "gallery" | "marker" | "reply" };
type Badge = { wrapper: NativeView; badge: NativeView };
const anchors = new WeakMap<object, Anchor>();
const watchers = new Set<(anchor: Anchor) => void>();

// Native rows have no data-message-id. Identify only our own React roots,
// including the reply which seals the last group of finished calls.
export function trackGalleryRow(view: unknown, anchor: Anchor) {
  if (!view || typeof view !== "object") return;
  anchors.set(view, anchor);
  for (const notify of watchers) notify(anchor);
  return () => {
    if (anchors.get(view) !== anchor) return;
    anchors.delete(view);
    for (const notify of watchers) notify(anchor);
  };
}

function onlyChild(view: NativeView) {
  const children = view.childNodes;
  if (children.length === 1 && children[0].tagName === "RN:View" && children[0].isConnected) return children[0];
}

// Paseo 0.22.4's closed ExpandableBadge has one header, one disclosure
// and a 22pt icon beside its labels. A detail, active shimmer, second
// action, sheet, or a different layout must leave the entire run alone.
function closedBadge(wrapper: NativeView, badge: NativeView, calls: number) {
  const header = onlyChild(badge);
  const button = header && onlyChild(header);
  if (!button || button.childNodes.length !== 2) return false;
  const [icon, labels] = Array.from(button.childNodes);
  if (icon.tagName !== "RN:View" || labels.tagName !== "RN:View" || !icon.childNodes.length ||
    !labels.childNodes.length || labels.childNodes.length > (calls === 1 ? 2 : 1) ||
    !Array.from(labels.childNodes).every(node => node.tagName === "RN:Paragraph")) return false;
  const outer = wrapper.getBoundingClientRect();
  const box = badge.getBoundingClientRect();
  const mark = icon.getBoundingClientRect();
  return (box.height > 32 || samePoint(box.height, 32)) && samePoint(box.height, outer.height) &&
    samePoint(box.y, outer.y) && samePoint(box.x, outer.x - 5) && samePoint(box.width, outer.width + 10) &&
    samePoint(mark.width, 22) && samePoint(mark.height, 22) && samePoint(mark.x, box.x + 9);
}

function match(header: NativeView, scope: string, tools: GalleryTools, previousTop?: number) {
  if (!header.isConnected) return;
  const root = header.parentElement;
  const wrapper = root && soleParent(root);
  const first = wrapper && soleParent(wrapper);
  const list = first?.parentElement;
  const scroll = first && galleryScroll(first);
  if (!first || !list || !scroll) return;
  const box = first.getBoundingClientRect();
  const viewport = scroll.getBoundingClientRect();
  if (!(viewport.height > 0) || !(box.height > 0)) return;
  const top = distantTop(box, viewport, previousTop);
  if (top !== undefined) return { top };
  // LegendList reuses its absolute-positioned containers in arbitrary order.
  // Require a contiguous slice with every photo and the reply mounted.
  const cells = Array.from(list.childNodes, cell => ({ cell, box: cell === first ? box : cell.getBoundingClientRect() }))
    .filter(({ box }) => box.height > 0).sort((a, b) => a.box.y - b.box.y);
  const start = cells.findIndex(({ cell }) => cell === first);
  if (start < 0 || start + tools.rows.length > cells.length) return;
  const matches: Badge[] = [];
  const owners = new Set<Anchor>();
  let calls = 0;
  let bottom = cells[start].box.y;
  for (const [i, expected] of tools.rows.entries()) {
    const { cell, box } = cells[start + i];
    if (Math.abs(box.y - bottom) > 0.5) return;
    bottom = box.y + box.height;
    const body = onlyChild(cell);
    const child = body && onlyChild(body);
    if (!body || !child) return;
    if (typeof expected === "string") {
      const anchor = anchors.get(child);
      const kind = !i ? "gallery" : i === tools.rows.length - 1 ? "reply" : "marker";
      if (anchor?.scope !== scope || anchor.id !== expected || anchor.kind !== kind) return;
      owners.add(anchor);
    } else {
      if (!Number.isSafeInteger(expected) || expected < 1) return;
      calls += expected;
      const bounds = body.getBoundingClientRect();
      if (!samePoint(bounds.y, box.y) || !samePoint(box.height, bounds.height + GAP) || !closedBadge(body, child, expected)) return;
      matches.push({ wrapper: body, badge: child });
    }
  }
  return matches.length >= (tools.failed ? 1 : 2) && calls === tools.commands + tools.others ? { matches, owners } : undefined;
}

function restore(rows: Badge[]) {
  for (const { wrapper, badge } of rows) {
    try {
      if (badge.isConnected) badge.setNativeProps({ style: { display: "flex" } });
    } catch { /* Detached during a Fabric commit. */ }
    try {
      if (wrapper.isConnected) wrapper.setNativeProps({ style: { marginBottom: GAP } });
    } catch { /* The host may have already discarded the cell. */ }
  }
  rows.length = 0;
}

export function bindNativeToolRows(view: unknown, scope: string, tools: GalleryTools, expanded: boolean,
  show: (visible: boolean) => void) {
  if (!view || !Number.isSafeInteger(tools.failed) || tools.failed < 0 ||
      tools.failed > tools.commands + tools.others || typeof requestAnimationFrame !== "function") return;
  if (expanded) {
    show(true);
    return;
  }
  let frame: number | undefined;
  let deferred: (() => void) | undefined;
  let owners: Set<Anchor> | undefined;
  const hidden: Badge[] = [];
  let attempts = 0;
  function check(previousTop?: number) {
    frame = undefined;
    deferred = undefined;
    try {
      const found = match(view as NativeView, scope, tools, previousTop);
      if (found) {
        if ("top" in found) {
          if (previousTop === undefined && ++attempts < LAYOUT_FRAMES) frame = requestAnimationFrame(() => check());
          else deferred = afterPrefetch(() => check(found.top));
          return;
        }
        for (const row of found.matches) {
          // Keep the list's measured height positive. Hide only the verified
          // control so that any new sibling is always visible.
          row.wrapper.setNativeProps({ style: { marginBottom: 1 } });
          hidden.push(row);
          row.badge.setNativeProps({ style: { display: "none" } });
        }
        owners = found.owners;
        show(true);
        return;
      }
      // Cells are positioned after the first native measurement.
      if (++attempts < LAYOUT_FRAMES) {
        frame = requestAnimationFrame(() => check());
        return;
      }
    } catch {
      restore(hidden);
    }
    show(false);
  }
  function schedule(anchor?: Anchor) {
    if (anchor && (anchor.scope !== scope || !tools.rows.includes(anchor.id))) return;
    // The same thread can be open in a second pane.
    if (anchor && owners && !owners.has(anchor)) return;
    owners = undefined;
    restore(hidden);
    attempts = 0;
    deferred?.();
    if (frame === undefined) frame = requestAnimationFrame(() => check());
  }
  watchers.add(schedule);
  schedule();
  return () => {
    watchers.delete(schedule);
    if (frame !== undefined) cancelAnimationFrame(frame);
    deferred?.();
    restore(hidden);
  };
}

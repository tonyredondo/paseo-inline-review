import {
  GAP, LAYOUT_FRAMES, afterPrefetch, allowGalleryResize, distantTop, galleryClock, galleryScroll, samePoint, soleParent, type NativeView,
} from "./native-gallery-spacing.ts";
import type { GalleryTools } from "./timeline-gallery";

type Anchor = { scope: string } & (
  | { id: string; kind: "gallery" | "marker" | "reply" }
  | { id: null; kind: "compaction" }
);
type Badge = { wrapper: NativeView; badge: NativeView };
const anchors = new WeakMap<object, Anchor>();
const watchers = new Set<(anchor: Anchor) => void>();

// Native rows have no data-message-id. Identify only our own React roots,
// including the reply or divider sealing the last group of finished calls.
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

function match(header: NativeView, scope: string, tools: GalleryTools, extent: number, previousTop?: number, waited = false) {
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
  const top = distantTop(box, viewport, previousTop, waited, extent);
  if (top !== undefined) return { top };
  const y = box.y - viewport.y;
  const settled = waited && previousTop !== undefined && samePoint(y, previousTop);
  // Scrolling up shrinks the buffer below the viewport. Resizing its
  // trailing row can repeatedly evict and remount the closing anchor.
  if (y > viewport.height && (previousTop === undefined || y > previousTop)) return { top: y };
  // LegendList reuses its absolute-positioned containers in arbitrary order.
  // Require a contiguous slice with every photo and its closing row mounted.
  const cells = Array.from(list.childNodes, cell => ({ cell, box: cell === first ? box : cell.getBoundingClientRect() }))
    .filter(({ box }) => box.height > 0).sort((a, b) => a.box.y - b.box.y);
  const start = cells.findIndex(({ cell }) => cell === first);
  if (start < 0 || start + tools.rows.length > cells.length) return;
  const matches: Badge[] = [];
  const owners = new Set<Anchor>();
  let calls = 0;
  let points = 0;
  let bottom = cells[start].box.y;
  for (const [i, expected] of tools.rows.entries()) {
    const { cell, box } = cells[start + i];
    if (Math.abs(box.y - bottom) > 0.5) return;
    bottom = box.y + box.height;
    const body = onlyChild(cell);
    const child = body && onlyChild(body);
    if (!body || !child) return;
    if (typeof expected !== "number") {
      const anchor = anchors.get(child);
      if (anchor?.scope !== scope) return;
      if (typeof expected === "object") {
        if (i !== tools.rows.length - 1 || anchor.kind !== "compaction") return;
      } else {
        const kind = !i ? "gallery" : i === tools.rows.length - 1 ? "reply" : "marker";
        if (anchor.id !== expected || anchor.kind !== kind) return;
      }
      owners.add(anchor);
    } else {
      if (!Number.isSafeInteger(expected) || expected < 1) return;
      calls += expected;
      const bounds = body.getBoundingClientRect();
      if (!samePoint(bounds.y, box.y) || !samePoint(box.height, bounds.height + GAP) || !closedBadge(body, child, expected)) return;
      points += box.height - 1;
      matches.push({ wrapper: body, badge: child });
    }
  }
  if (matches.length >= (tools.failed ? 1 : 2) && calls === tools.commands + tools.others) {
    // The gallery may remount while its controls are still in view. Keep
    // the whole changing range clear of the reader during a fling, with
    // a short lead for pending native layouts. Recheck after it settles.
    const end = cells[start + tools.rows.length - 1].box.y - viewport.y;
    const margin = Math.min(420, viewport.height * 0.6);
    // Large folds can move a buffered gallery out of the list and
    // immediately back in at full height. Keep the whole approach
    // window stable for these, even when the reply is still offscreen.
    const large = points > viewport.height / 4;
    const lead = large ? 2 : 1;
    if (!settled && y + box.height < viewport.height + margin && end > -lead * viewport.height) return { top: y };
    // The disclosure sits at the bottom of the photo, before the host
    // gap. Cropping the photo is fine unless a late fold would shift a
    // visible reply by more than a quarter of the viewport.
    const disclosureTop = y + box.height - GAP;
    const crossesTop = end > 0 && (disclosureTop < 0 || (large && y < 0 && end < viewport.height));
    return { matches, owners, scroll, points, height: viewport.height, crossesTop };
  }
}

function crossingTop({ wrapper, badge }: Badge) {
  try {
    const cell = wrapper.parentElement;
    const scroll = cell && galleryScroll(cell);
    if (!scroll || !wrapper.isConnected || onlyChild(wrapper) !== badge) return false;
    const box = cell.getBoundingClientRect();
    const viewport = scroll.getBoundingClientRect();
    const top = box.y - viewport.y;
    return samePoint(box.height, 1) && top > -viewport.height * 0.2 && top < viewport.height * 0.15;
  } catch {
    return false;
  }
}

function restore(rows: Badge[], remainingFrames = 0) {
  // During recycling the photo can leave up to two frames before its
  // folded badges. Expanding those cells at y=0 pushes the reader down.
  // Explicit opens and any unrecognized structure restore immediately.
  if (remainingFrames > 0 && rows.some(crossingTop)) {
    const leaving = rows.splice(0);
    requestAnimationFrame(() => restore(leaving, remainingFrames - 1));
    return;
  }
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
  // The last badge, not the gallery, reaches the reader first on the
  // way up. This estimate only decides when to inspect the actual cells.
  const extent = tools.rows.slice(1, -1).reduce<number>((sum, row) =>
    sum + (typeof row === "number" ? 32 + GAP : 1), 0);
  let attempts = 0;
  let resizeWaits = 0;
  let lastMotion = 0;
  let moved = false;
  let paused = false;
  function check(previousTop?: number, waited = false) {
    frame = undefined;
    deferred = undefined;
    try {
      const found = match(view as NativeView, scope, tools, extent, previousTop, waited);
      if (found) {
        if (found.top !== undefined) {
          // A recycled row can join a shared 50ms timer just as it fires.
          // Require a quiet interval for this row before assuming a stop.
          if (previousTop === undefined || !samePoint(previousTop, found.top)) {
            lastMotion = galleryClock();
            if (previousTop !== undefined) moved = true;
          }
          if (++attempts < LAYOUT_FRAMES) frame = requestAnimationFrame(() => check(found.top));
          else deferred = afterPrefetch(() => check(found.top, galleryClock() - lastMotion >= 42));
          return;
        }
        // A stop inside the group leaves part of the reply on screen.
        // Don't pull it up under the reader. A change to this timeline's
        // mounted window will trigger a fresh check, without idle polling.
        if (moved && found.crossesTop) {
          paused = true;
          show(false);
          return;
        }
        if (resizeWaits < 11 && !allowGalleryResize(found.scroll, found.height, found.points)) {
          resizeWaits++;
          frame = requestAnimationFrame(() => check(previousTop, waited));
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
    if (anchor && anchor.scope !== scope) return;
    if (anchor && !paused && (anchor.kind === "compaction"
      ? typeof tools.rows.at(-1) !== "object" : !tools.rows.includes(anchor.id))) return;
    // The same thread can be open in a second pane.
    if (anchor && owners && !owners.has(anchor)) return;
    const recycling = anchor && owners?.has(anchor) && (anchor.kind === "marker" || anchor.kind === "gallery");
    paused = false;
    owners = undefined;
    restore(hidden, recycling ? 2 : 0);
    attempts = 0;
    resizeWaits = 0;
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

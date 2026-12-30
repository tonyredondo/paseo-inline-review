// Paseo 0.22.4 keeps a StreamItemWrapper for each grouped photo. Its gap
// belongs to the wrapper, outside the marker's one-point measurement.
type Bounds = { x: number; y: number; width: number; height: number };
export type NativeView = {
  id: string;
  tagName: string;
  isConnected: boolean;
  childNodes: ArrayLike<NativeView>;
  parentElement: NativeView | null;
  getBoundingClientRect(): Bounds;
  setNativeProps(props: { style: Record<string, number | string> }): void;
};

export function soleParent(view: NativeView) {
  const parent = view.parentElement;
  if (parent?.tagName !== "RN:View" || !parent.isConnected) return;
  const children = parent.childNodes;
  return children.length === 1 && children[0] === view ? parent : undefined;
}

// Fabric derives bounds from screen coordinates. A 32pt control can be
// reported as 31.999999999999943 when the scroll offset is fractional.
export function samePoint(a: number, b: number) {
  return Math.abs(a - b) < 0.01;
}

function fits(parent: Bounds, child: Bounds, left: number, right: number) {
  return samePoint(parent.y, child.y) && samePoint(child.x - parent.x, left) &&
    samePoint(parent.width - child.width, left + right);
}

export const GAP = 16;
// The list first measures the individual photos, then positions the group.
export const LAYOUT_FRAMES = 4;
type Gap = {
  target: NativeView;
  property: "marginBottom" | "paddingBottom";
  applied?: boolean;
  top?: number;
  cancel?: () => void;
};

export function galleryScroll(cell: NativeView) {
  const scroll = cell.parentElement?.parentElement?.parentElement;
  return scroll?.tagName === "RN:ScrollView" && scroll.id === "agent-chat-scroll-native-virtualized" ? scroll : undefined;
}

// LegendList changes the prefetch window when scrolling reverses. Reducing
// the height of a distant cell can evict and remount it at its original
// height indefinitely. Leave it alone until it gets close or stops moving.
export function distantTop(row: Bounds, viewport: Bounds, previous?: number) {
  const top = row.y - viewport.y;
  if (!(viewport.height > 0) || (previous !== undefined && samePoint(previous, top))) return;
  // During a fling the reply can enter the viewport before the next
  // sample. Allow one extra screen of lead only on the approaching side.
  const approaching = previous !== undefined && (top < 0 ? top > previous : top < previous);
  const lead = viewport.height * (approaching ? 2 : 1);
  if (top + row.height < -lead || top > viewport.height + lead) return top;
}

const pending = new Set<() => void>();
let timer: ReturnType<typeof setTimeout> | undefined;
export function afterPrefetch(check: () => void) {
  pending.add(check);
  timer ??= setTimeout(() => {
    timer = undefined;
    for (const run of [...pending]) if (pending.delete(run)) run();
  }, 50);
  return () => {
    if (pending.delete(check) && !pending.size) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
}

function galleryGap(ref: unknown, current?: Gap): Gap | undefined {
  try {
    const marker = ref as NativeView | null;
    if (marker?.tagName !== "RN:View" || !marker.isConnected || marker.childNodes.length) return;
    const box = marker.getBoundingClientRect();
    if (!samePoint(box.height, 1) || !(box.width > 0)) return;
    const parent = soleParent(marker);
    if (!parent) return;
    const inner = parent.getBoundingClientRect();
    // Expanded turns add an IndentRail. The last row has the rail but
    // carries the gap on the outer wrapper like a normal row.
    const indented = fits(inner, box, 20, 0);
    const wrapper = indented ? soleParent(parent) : parent;
    if (!wrapper) return;
    const outer = indented ? wrapper.getBoundingClientRect() : inner;
    if (indented ? !fits(outer, inner, 9, 8) : !fits(outer, box, 8, 8)) return;
    const cell = soleParent(wrapper);
    if (!cell) return;
    const row = cell.getBoundingClientRect();
    if (!samePoint(row.y, outer.y) || !samePoint(outer.height, inner.height)) return;
    // StreamItemWrapper is centered and may be narrower on a tablet.
    if (row.width < outer.width || Math.abs(outer.x - row.x - (row.width - outer.width) / 2) > 0.5) return;
    if (current?.applied && samePoint(row.height, 1) && samePoint(inner.height, 1) &&
      (current?.target === wrapper || current?.target === parent)) return current;
    if (!samePoint(row.height, 1 + GAP)) return;
    const padded = indented && samePoint(inner.height, row.height);
    if (!padded && !samePoint(inner.height, 1)) return;
    const scroll = galleryScroll(cell);
    const top = scroll && distantTop(row, scroll.getBoundingClientRect(), current?.top);
    return padded ? { target: parent, property: "paddingBottom", top } : { target: wrapper, property: "marginBottom", top };
  } catch {
    // Older hosts may not expose native element measurements.
  }
}

function setGap({ target, property }: Gap, value: number) {
  try {
    if (!target.isConnected) return false;
    // A host rerender can replace our zero with a new gap before cleanup.
    if (value) {
      const child = property === "marginBottom" ? target : target.childNodes[0];
      const parent = child && soleParent(child);
      if (parent && parent.getBoundingClientRect().height > child.getBoundingClientRect().height) return false;
    }
    target.setNativeProps({ style: { [property]: value } });
    return true;
  } catch {
    // The native list may have already detached the cell.
    return false;
  }
}

/** Recheck on render in case Paseo adds a sibling without replacing the marker. */
export function updateGallerySpacing(ref: unknown, current?: Gap) {
  const next = galleryGap(ref, current);
  if (next === current) return current;
  if (current?.cancel) {
    if (current.target === next?.target) return current;
    current.cancel();
  } else if (current?.applied && current.target !== next?.target) setGap(current, GAP);
  if (next && next.top !== undefined) {
    let attempts = 0;
    const schedule = (gap: Gap) => {
      if (++attempts < LAYOUT_FRAMES && typeof requestAnimationFrame === "function") {
        next.cancel = () => cancelAnimationFrame(frame);
        const frame = requestAnimationFrame(() => check());
      } else next.cancel = afterPrefetch(() => check(gap));
    };
    const check = (previous?: Gap) => {
      next.cancel = undefined;
      const gap = galleryGap(ref, previous);
      if (gap?.target !== next.target || gap.property !== next.property) return;
      if (gap.top !== undefined) schedule(gap);
      else next.applied = setGap(gap, 0);
    };
    schedule(next);
    return next;
  }
  if (next && setGap(next, 0)) {
    next.applied = true;
    return next;
  }
}

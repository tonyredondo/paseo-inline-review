// Paseo 0.22.4 keeps a StreamItemWrapper for each grouped photo. Its gap
// belongs to the wrapper, outside the marker's one-point measurement.
type Bounds = { x: number; y: number; width: number; height: number };
type NativeView = {
  tagName: string;
  isConnected: boolean;
  childNodes: ArrayLike<NativeView>;
  parentElement: NativeView | null;
  getBoundingClientRect(): Bounds;
  setNativeProps(props: { style: Record<string, number> }): void;
};

function soleParent(view: NativeView) {
  const parent = view.parentElement;
  if (parent?.tagName !== "RN:View" || !parent.isConnected) return;
  const children = parent.childNodes;
  return children.length === 1 && children[0] === view ? parent : undefined;
}

function fits(parent: Bounds, child: Bounds, left: number, right: number) {
  return parent.y === child.y && child.x - parent.x === left && parent.width - child.width === left + right;
}

const GAP = 16;
type Gap = { target: NativeView; property: "marginBottom" | "paddingBottom" };

function galleryGap(ref: unknown, current?: Gap): Gap | undefined {
  try {
    const marker = ref as NativeView | null;
    if (marker?.tagName !== "RN:View" || !marker.isConnected || marker.childNodes.length) return;
    const box = marker.getBoundingClientRect();
    if (box.height !== 1 || !(box.width > 0)) return;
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
    if (row.y !== outer.y || outer.height !== inner.height) return;
    // StreamItemWrapper is centered and may be narrower on a tablet.
    if (row.width < outer.width || Math.abs(outer.x - row.x - (row.width - outer.width) / 2) > 0.5) return;
    if (row.height === 1 && inner.height === 1 &&
      (current?.target === wrapper || current?.target === parent)) return current;
    if (row.height !== 1 + GAP) return;
    const padded = indented && inner.height === row.height;
    if (!padded && inner.height !== 1) return;
    return padded ? { target: parent, property: "paddingBottom" } : { target: wrapper, property: "marginBottom" };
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
  if (current && current.target !== next?.target) setGap(current, GAP);
  return next && setGap(next, 0) ? next : undefined;
}

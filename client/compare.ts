import type { GalleryImage } from "./image-gallery";

type Size = { width: number; height: number };
export type ZoomPosition = { scale: number; x: number; y: number };
export type SharedZoom = { current?: ZoomPosition };

// x/y represent a displacement from the center as a fraction of the
// rendered photo. Re-clamp for the new aspect ratio, retaining the original
// point for the trip back even if one of the photos is letterboxed.
export function relativeView({ scale, x, y }: ZoomPosition, fitted: Size): ZoomPosition | undefined {
  if (!fitted.width || !fitted.height) return;
  return { scale, x: x / (fitted.width * scale), y: y / (fitted.height * scale) };
}

export function fitView({ scale, x, y }: ZoomPosition, fitted: Size, frame: Size): ZoomPosition {
  function axis(offset: number, image: number, viewport: number) {
    const limit = Math.max(0, (image * scale - viewport) / 2);
    return Math.max(-limit, Math.min(limit, offset * image * scale)) || 0;
  }
  return { scale, x: axis(x, fitted.width, frame.width), y: axis(y, fitted.height, frame.height) };
}

type Slot = { index: number; image: GalleryImage };
export type Comparison = { a: Slot; b?: Slot };

export function matchesSlot({ index, image }: Slot, images: GalleryImage[]) {
  const other = images[index];
  return other && other.url === image.url && other.sourceId === image.sourceId && other.alt === image.alt;
}

export function updateComparison(images: GalleryImage[], index: number, pair?: Comparison): Comparison {
  const selected = { index, image: images[index] };
  if (!pair || !matchesSlot(pair.a, images)) return { a: selected };
  return index === pair.a.index ? pair : { a: pair.a, b: selected };
}

export function comparisonIndex({ a, b }: Comparison, images: GalleryImage[], index: number) {
  if (b && matchesSlot(a, images) && matchesSlot(b, images)) {
    if (index === a.index) return b.index;
    if (index === b.index) return a.index;
  }
}

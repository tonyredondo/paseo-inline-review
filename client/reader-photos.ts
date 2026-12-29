import { extractRefDefs } from "../shared/markdown-parse.ts";
import { locateReviewTarget, splitParagraphs, type CommentAnchor, type ReviewComment } from "../shared/review.ts";
import type { GalleryImage } from "./image-gallery";
import type { Resource, ResourceSource } from "./reader-tools.ts";
import { matchesReply, type ReaderRow } from "./resume-history.ts";

export type ReaderPhoto = { image: GalleryImage; source: ResourceSource; editable: boolean; resource: Resource };

// Files coalesces repeated paths. Undo just that part for the photo strip:
// the second occurrence of the same PNG can have its own comment.
export function readerPhotos(files: Resource[], rows: ReaderRow[]) {
  const sources = new Map(rows.map(row => [row.seq, row]));
  const photos: ReaderPhoto[] = [];
  for (const resource of files) {
    if (resource.kind !== "image") continue;
    const url = typeof resource.target === "string" ? resource.target : resource.target.path;
    for (const source of resource.sources) {
      const row = sources.get(source.seq);
      if (!row) continue;
      const image: GalleryImage = { type: "image", url, alt: source.image?.alt || resource.title, sourceId: row.messageId };
      photos.push({ image, resource, source, editable: row.kind === "reply" });
    }
  }
  return photos.sort(({ source: a }, { source: b }) => a.seq - b.seq || a.paragraph - b.paragraph ||
    (a.image?.index ?? 0) - (b.image?.index ?? 0));
}

export function photoNotes(photos: ReaderPhoto[], rows: ReaderRow[], pending: readonly ReviewComment[]) {
  const notes = new Set<number>();
  if (!pending.length) return notes;
  const bySeq = new Map(rows.map(row => [row.seq, row]));
  photos.forEach(({ source }, i) => {
    const row = bySeq.get(source.seq);
    if (row && pending.some(comment => comment.paragraphIndex === source.paragraph && matchesReply(row, comment)
      && comment.target?.kind === "image" && comment.target.url === source.image?.url
      && comment.target.imageIndex === source.image.index)) notes.add(i);
  });
  return notes;
}

export function photoAnchor(source: ResourceSource, row: ReaderRow): CommentAnchor | undefined {
  if (row.kind !== "reply" || row.seq !== source.seq) return;
  const paragraphText = splitParagraphs(row.text)[source.paragraph];
  if (!paragraphText) return;
  const { image } = source;
  const anchor = { paragraphText, paragraphIndex: source.paragraph };
  // An ordinary link to an image is reviewable at its enclosing paragraph.
  if (!image) return anchor;
  const target = locateReviewTarget(paragraphText, { kind: "image", url: image.url, alt: image.alt,
    path: [0], imageIndex: image.index }, extractRefDefs(row.text));
  return target ? { ...anchor, target } : anchor;
}

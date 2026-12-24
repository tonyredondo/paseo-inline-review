import { extractRefDefs } from "../shared/markdown-parse.ts";
import { imageReviewTarget, isImageParagraph, splitParagraphs } from "../shared/review.ts";
import type { GalleryImage } from "./image-gallery";

export type GallerySource = {
  id: string;
  text: string;
  paragraph: string;
  refs: Map<string, string>;
  images: GalleryImage[];
};

/** Resolve reference labels within each message, before combining the images. */
export function gallerySource(
  id: string, text: string, paragraphs = splitParagraphs(text), refs = extractRefDefs(text),
): GallerySource | undefined {
  const paragraph = paragraphs[0];
  if (paragraphs.length !== 1) return;
  const images: GalleryImage[] = [];
  if (!isImageParagraph(paragraph, refs, undefined, images) || !images.length) return;
  return { id, text, paragraph, refs, images };
}

type Entry = {
  id: string | null;
  seq: number;
  previousSeq: number | null;
  turnId: string | null;
  text: string | null;
  idSafe: boolean;
};

function combine(sources: GallerySource[], owner: GallerySource) {
  const images: GalleryImage[] = [];
  const byId = new Map<string, GallerySource & { offset: number }>();
  for (const source of sources) {
    byId.set(source.id, { ...source, offset: images.length });
    // The owner's tokens keep their standalone identity when neighbors mount.
    for (const image of source.images) images.push(source === owner ? image : { ...image, sourceId: source.id });
  }
  return {
    owner, sources, images, byId,
    // Persist the original anchor. The global photo number is presentation only.
    anchor(index: number) {
      if (index < 0 || !Number.isInteger(index)) return;
      for (const source of sources) {
        if (index < source.images.length) return {
          galleryId: source.id, paragraphIndex: 0, paragraphText: source.paragraph,
          target: imageReviewTarget(source.images[index], [0], index),
        };
        index -= source.images.length;
      }
    },
  };
}

export type TimelineGallery = ReturnType<typeof combine>;

/** One per host/agent. Intermediate galleries always have a mounted owner.
 * The final answer stays outside Paseo's collapsible turn details. */
export function createTimelineGalleries(at: (seq: number) => Entry | undefined) {
  const listeners = new Map<GallerySource, () => void>();
  let groups = new Map<GallerySource, TimelineGallery>();
  let entries: ReadonlyMap<string, Entry | null> = new Map();
  let finals: ReadonlyMap<string, string> = new Map();
  const collapsed = new WeakMap<Entry, GallerySource | null>();

  function refresh() {
    if (!listeners.size) {
      groups.clear();
      return;
    }
    const mounted = new Map<number, GallerySource | null>();
    for (const row of listeners.keys()) {
      const entry = entries.get(row.id);
      if (!entry?.turnId || !entry.idSafe) continue;
      // A stale or duplicated row is a barrier, even in a collapsed turn.
      mounted.set(entry.seq, entry.text !== row.text || mounted.has(entry.seq) ? null : row);
    }
    // A collapsed turn can mount just its final image. Walk only the proven
    // adjacent predecessors of that message, stopping at any other content.
    for (const row of listeners.keys()) {
      if (!finals.has(row.id)) continue;
      let entry = entries.get(row.id);
      if (!entry || mounted.get(entry.seq) !== row) continue;
      while (entry.previousSeq !== null && entry.previousSeq < entry.seq) {
        const previous = at(entry.previousSeq);
        if (!previous?.id || !previous.idSafe || !previous.text || previous.turnId !== entry.turnId ||
            entries.get(previous.id) !== previous || mounted.get(previous.seq) === null) break;
        if (!mounted.has(previous.seq)) {
          let source = collapsed.get(previous);
          if (source === undefined) {
            source = previous.text.includes("![") ? gallerySource(previous.id, previous.text) ?? null : null;
            collapsed.set(previous, source);
          }
          if (!source) break;
          mounted.set(previous.seq, source);
        }
        entry = previous;
      }
    }
    const next = new Map<GallerySource, TimelineGallery>();
    let run: GallerySource[] = [];
    function finish() {
      if (run.length < 2) return;
      const last = run[run.length - 1];
      const owner = finals.has(last.id) ? last : run[0];
      if (!listeners.has(owner)) return;
      const old = groups.get(owner);
      const group = old?.owner === owner && old.sources.length === run.length &&
        old.sources.every((row, i) => row === run[i]) ? old : combine(run, owner);
      for (const row of run) next.set(row, group);
    }
    let previous: Entry | undefined;
    for (const seq of [...mounted.keys()].sort((a, b) => a - b)) {
      const row = mounted.get(seq);
      if (!row) continue;
      const entry = entries.get(row.id)!;
      if (!previous || previous.turnId !== entry.turnId || previous.seq !== entry.previousSeq) {
        finish();
        run = [];
      }
      run.push(row);
      previous = entry;
    }
    finish();
    const before = groups;
    groups = next;
    for (const [row, listener] of listeners) {
      if (before.get(row) !== next.get(row)) listener();
    }
  }

  return {
    publish(messages: ReadonlyMap<string, Entry | null>, completed: ReadonlyMap<string, string>) {
      entries = messages;
      finals = completed;
      refresh();
    },
    subscribe(source: GallerySource, listener: () => void) {
      listeners.set(source, listener);
      refresh();
      return () => {
        listeners.delete(source);
        refresh();
      };
    },
    get: (source: GallerySource) => groups.get(source),
  };
}

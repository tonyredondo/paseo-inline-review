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
  seqStart?: number;
  seq: number;
  turnId: string | null;
  text: string | null;
  idSafe: boolean;
};

export type GalleryTools = {
  turnId: string;
  commands: number;
  others: number;
  failed: number;
  // Message IDs bracket each group. A number is the call count of one
  // native row, not an instruction to hide that many timeline entries.
  rows: (string | number)[];
};

function sameTools(a?: GalleryTools, b?: GalleryTools) {
  return a === b || !!a && !!b && a.turnId === b.turnId && a.commands === b.commands &&
    a.others === b.others && a.failed === b.failed &&
    a.rows.length === b.rows.length && a.rows.every((row, i) => row === b.rows[i]);
}

type Selection = { id: string; text: string; local: number; enabled: boolean; open: boolean; until?: number };
// Host row replacement can span multiple renders and a 50 ms index update.
// Only carry the modal and preview opt-in across that brief handoff.
const HANDOFF_MS = 500;

export function combine(sources: GallerySource[], owner: GallerySource, selection: {
  current?: Selection;
  reveal?: { current?: (index: number) => void };
}) {
  const images: GalleryImage[] = [];
  const byId = new Map<string, GallerySource & { offset: number }>();
  for (const source of sources) {
    byId.set(source.id, { ...source, offset: images.length });
    // The owner's tokens keep their standalone identity when neighbors mount.
    for (const image of source.images) images.push(source === owner ? image : { ...image, sourceId: source.id });
  }
  return {
    owner, sources, images, byId,
    // Paseo can move the gallery to a new row when a turn ends. Save the
    // source and local index, since even two identical photos can be distinct.
    position: {
      // Only the reader can jump to an image from outside the card.
      reveal: selection.reveal,
      read() {
        const saved = selection.current;
        if (!saved) return;
        const source = byId.get(saved.id);
        if (source?.text !== saved.text) return;
        const active = saved.until === undefined || Date.now() < saved.until;
        return { index: source.offset + saved.local, enabled: active && saved.enabled, open: active && saved.open };
      },
      remember(index: number, enabled: boolean, open: boolean) {
        const id = images[index].sourceId ?? owner.id;
        const source = byId.get(id)!;
        const saved: Selection = { id, text: source.text, local: index - source.offset, enabled, open };
        selection.current = saved;
        return () => { saved.until = Date.now() + HANDOFF_MS; };
      },
    },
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

export type TimelineGallery = ReturnType<typeof combine> & { tools?: GalleryTools };

/** One per host/agent. Intermediate galleries always have a mounted owner.
 * The final answer stays outside Paseo's collapsible turn details. */
export function createTimelineGalleries(
  previousMessage: (seq: number) => Entry | undefined,
  toolsFor?: (start: number, sources: GallerySource[]) => GalleryTools | undefined,
) {
  const listeners = new Map<GallerySource, () => void>();
  const selection: { current?: Selection } = {};
  const spans: Array<{ start: number; end: number }> = [];
  let groups = new Map<GallerySource, TimelineGallery>();
  let entries: ReadonlyMap<string, Entry | null> = new Map();
  let finals: ReadonlyMap<string, string> = new Map();
  const collapsed = new WeakMap<Entry, GallerySource | null>();

  function refresh() {
    spans.length = 0;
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
    // A collapsed turn can mount just its final image. Follow the same
    // message boundaries we use when all the photos are on screen.
    for (const row of listeners.keys()) {
      if (!finals.has(row.id)) continue;
      let entry = entries.get(row.id);
      if (!entry || mounted.get(entry.seq) !== row) continue;
      while (true) {
        const previous = previousMessage(entry.seq);
        if (!previous?.id || !previous.idSafe || !previous.text ||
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
      // One message can itself contain a carousel. Keep its selection ready
      // if another image arrives and becomes the final row.
      if (!run.length || (run.length === 1 && run[0].images.length < 2)) return;
      const last = run[run.length - 1];
      const owner = finals.has(last.id) ? last : run[0];
      if (!listeners.has(owner)) return;
      const old = groups.get(owner);
      let group: TimelineGallery = old?.owner === owner && old.sources.length === run.length &&
        old.sources.every((row, i) => row === run[i]) ? old : combine(run, owner, selection);
      // When a photo ends a turn, Paseo already folds the preceding work.
      let tools: GalleryTools | undefined;
      if (run.length > 1) {
        const first = entries.get(run[0].id)!;
        const start = first.seqStart ?? first.seq;
        if (owner === run[0]) tools = toolsFor?.(start, run);
        const id = tools?.rows.at(-1);
        const boundary = typeof id === "string" ? entries.get(id) : undefined;
        if (!boundary) tools = undefined;
        // Include the message sealing the last group, but no later replies.
        spans.push({ start, end: Math.max(entries.get(last.id)!.seq, boundary?.seq ?? 0) });
      }
      if (!sameTools(group.tools, tools)) group = { ...group, tools };
      for (const row of run) next.set(row, group);
    }
    let previous: Entry | undefined;
    for (const seq of [...mounted.keys()].sort((a, b) => a - b)) {
      const row = mounted.get(seq);
      if (!row) continue;
      const entry = entries.get(row.id)!;
      if (!previous || previousMessage(seq) !== previous) {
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
    // A projected command may finish after the run that contains it.
    covers(seqStart: number) {
      for (const span of spans) {
        if (span.start > seqStart) return false;
        if (span.end >= seqStart) return true;
      }
      return false;
    },
    publish(messages: ReadonlyMap<string, Entry | null>, completed: ReadonlyMap<string, string>) {
      entries = messages;
      finals = completed;
      const saved = selection.current;
      if (saved && entries.get(saved.id)?.text !== saved.text) selection.current = undefined;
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

import { extractRefDefs } from "../shared/markdown-parse.ts";
import { imageReviewTarget, isImageParagraph, splitParagraphs } from "../shared/review.ts";
import type { GalleryImage } from "./image-gallery";

export type GallerySource = {
  id: string;
  text: string;
  paragraph: string;
  refs: Map<string, string>;
  images: GalleryImage[];
  virtualized?: "ios" | "web";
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
  // native row. A compaction can seal the run but must itself stay visible.
  rows: (string | number | { compaction: number })[];
};

function sameTools(a?: GalleryTools, b?: GalleryTools) {
  return a === b || !!a && !!b && a.turnId === b.turnId && a.commands === b.commands &&
    a.others === b.others && a.failed === b.failed &&
    a.rows.length === b.rows.length && a.rows.every((row, i) => {
      const other = b.rows[i];
      return row === other || (typeof row === "object" && typeof other === "object" && row.compaction === other.compaction);
    });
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

/** One per host/agent. The final answer stays outside Paseo's collapsible turn details. */
export function createTimelineGalleries(
  previousMessage: (seq: number) => Entry | undefined,
  toolsFor?: (start: number, sources: GallerySource[], native: boolean) => GalleryTools | undefined,
  nextMessage?: (start: number) => Entry | undefined,
  pendingEnd?: (start: number) => number | undefined,
) {
  const listeners = new Map<GallerySource, () => void>();
  const selection: { current?: Selection } = {};
  const spans: Array<{ start: number; end: number }> = [];
  let groups = new Map<GallerySource, TimelineGallery>();
  let entries: ReadonlyMap<string, Entry | null> = new Map();
  let finals: ReadonlyMap<string, string> = new Map();
  const collapsed = new WeakMap<Entry, GallerySource | null>();
  const projected = {
    ios: new Map<Entry, TimelineGallery | undefined>(),
    web: new Map<Entry, TimelineGallery | undefined>(),
  };

  function indexedSource(entry?: Entry) {
    if (!entry?.id || !entry.idSafe || !entry.turnId || !entry.text || entries.get(entry.id) !== entry) return;
    let source = collapsed.get(entry);
    if (source === undefined) {
      source = entry.text.includes("![") ? gallerySource(entry.id, entry.text) ?? null : null;
      collapsed.set(entry, source);
    }
    return source;
  }

  function groupFor(run: GallerySource[], old?: TimelineGallery, platform?: GallerySource["virtualized"]) {
    // Keep a single carousel's selection ready for the next image.
    if (!run.length || (run.length === 1 && run[0].images.length < 2)) return;
    const last = run[run.length - 1];
    const owner = finals.has(last.id) ? last : run[0];
    // A timeline refetch can replace the entries without changing a pixel.
    // Only the virtualized rows use canonical, independently parsed sources.
    const same = old && old.owner.id === owner.id && old.sources.length === run.length &&
      old.sources.every((row, i) => row === run[i] || (platform && row.id === run[i].id && row.text === run[i].text));
    const group: TimelineGallery = same ? old : combine(run, owner, selection);
    // When a photo ends a turn, Paseo already folds the preceding work.
    let tools: GalleryTools | undefined;
    if (run.length > 1 && owner === run[0]) {
      const first = entries.get(owner.id)!;
      const native = platform === "ios";
      tools = toolsFor?.(first.seqStart ?? first.seq, run, native);
      const id = tools?.rows.at(-1);
      if (typeof id !== "object") {
        const end = typeof id === "string" ? entries.get(id) : undefined;
        if (!end || (native && (!end.idSafe || !end.text?.trim() || indexedSource(end)))) tools = undefined;
      }
    }
    return sameTools(group.tools, tools) ? group : { ...group, tools };
  }

  // Both virtual lists can mount the tail first. Transferring ownership to
  // the next mounted photo changes its height by a whole gallery, which
  // can make the desktop list repeatedly mount and evict the same range.
  function virtualGroup(row: GallerySource): TimelineGallery | undefined {
    const current = entries.get(row.id);
    if (!current || row.text !== current.text || !row.virtualized) return;
    const cache = projected[row.virtualized];
    if (cache.has(current)) return cache.get(current);
    if (!indexedSource(current)) return;
    let first = current;
    for (;;) {
      const earlier = previousMessage(first.seq);
      if (!earlier || !indexedSource(earlier)) break;
      first = earlier;
    }
    const run: GallerySource[] = [];
    for (let entry: Entry | undefined = first; entry; entry = nextMessage?.(entry.seqStart ?? entry.seq)) {
      const source = indexedSource(entry);
      if (!source) break;
      run.push(source);
    }
    const group = groupFor(run, groups.get(row), row.virtualized);
    for (const source of run) cache.set(entries.get(source.id)!, group);
    // Both directions must agree before replacing this row with a marker.
    return cache.get(current);
  }

  function refresh() {
    spans.length = 0;
    if (!listeners.size) {
      groups.clear();
      return;
    }
    const next = new Map<GallerySource, TimelineGallery>();
    const mounted = new Map<number, GallerySource | null>();
    for (const row of listeners.keys()) {
      if (row.virtualized) {
        const group = virtualGroup(row);
        if (group) next.set(row, group);
        continue;
      }
      const entry = entries.get(row.id);
      if (!entry?.turnId || !entry.idSafe) continue;
      // A stale or duplicated row is a barrier, even in a collapsed turn.
      mounted.set(entry.seq, entry.text !== row.text || mounted.has(entry.seq) ? null : row);
    }
    // A collapsed turn can mount just its final image. Follow the same
    // message boundaries we use when all the photos are on screen.
    for (const row of listeners.keys()) {
      if (row.virtualized || !finals.has(row.id)) continue;
      let entry = entries.get(row.id);
      if (!entry || mounted.get(entry.seq) !== row) continue;
      while (true) {
        const previous = previousMessage(entry.seq);
        if (!previous?.id || !previous.idSafe || !previous.text ||
            entries.get(previous.id) !== previous || mounted.get(previous.seq) === null) break;
        if (!mounted.has(previous.seq)) {
          const source = indexedSource(previous);
          if (!source) break;
          mounted.set(previous.seq, source);
        }
        entry = previous;
      }
    }
    let run: GallerySource[] = [];
    function finish() {
      if (!run.length) return;
      const group = groupFor(run, groups.get(run[0]) ?? groups.get(run[run.length - 1]));
      if (!group || !listeners.has(group.owner)) return;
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
    // A live call can still join the next photo or the last disclosure.
    // Remember the interval without folding anything until it finishes.
    function keepPending(last: Entry) {
      const start = last.seqStart ?? last.seq;
      const end = pendingEnd?.(start);
      if (end !== undefined) spans.push({ start, end });
    }
    for (const row of listeners.keys()) {
      if (next.has(row)) continue;
      const entry = entries.get(row.id);
      if (entry?.idSafe && entry.text === row.text) keepPending(entry);
    }
    for (const group of new Set(next.values())) {
      if (group.sources.length < 2) continue;
      const first = entries.get(group.sources[0].id)!;
      const last = entries.get(group.sources.at(-1)!.id)!;
      keepPending(last);
      // Include the closing row so it survives a live tail eviction.
      const id = group.tools?.rows.at(-1);
      const boundary = typeof id === "object" ? id.compaction : typeof id === "string" ? entries.get(id)?.seq : undefined;
      spans.push({ start: first.seqStart ?? first.seq, end: Math.max(last.seq, boundary ?? 0) });
    }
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
        if (span.start <= seqStart && span.end >= seqStart) return true;
      }
      return false;
    },
    publish(messages: ReadonlyMap<string, Entry | null>, completed: ReadonlyMap<string, string>) {
      entries = messages;
      finals = completed;
      projected.ios.clear();
      projected.web.clear();
      const saved = selection.current;
      if (saved && entries.get(saved.id)?.text !== saved.text) selection.current = undefined;
      refresh();
    },
    subscribe(source: GallerySource, listener: () => void) {
      // The virtualized snapshot was already available during render.
      const current = source.virtualized && virtualGroup(source);
      if (current) groups.set(source, current);
      listeners.set(source, listener);
      refresh();
      return () => {
        listeners.delete(source);
        refresh();
      };
    },
    get: (source: GallerySource) => source.virtualized ? virtualGroup(source) : groups.get(source),
  };
}

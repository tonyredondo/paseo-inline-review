import { defineSettings } from "@getpaseo/plugin";
import { useSettings } from "@getpaseo/plugin/client";
import { useCallback, useEffect, useMemo, useRef } from "react";
import type { NativeScrollEvent, NativeSyntheticEvent, View, ViewToken } from "react-native";
import { z } from "zod";
import { markSchema, readingMark, resumeOffer, updateMarks, type ReadingMark, type ReadingPoint } from "./reader-mark";
import type { ReaderRow } from "./resume-history";
import type { ReviewSlice } from "./timeline";

const createPositions = () => defineSettings({
  id: "reading-positions", version: 1, scope: "device",
  schema: z.object({ marks: z.array(markSchema()).max(32).default([]) }),
});
let positions: ReturnType<typeof createPositions> | undefined;
const viewabilityConfig = { viewAreaCoveragePercentThreshold: 1 };
type Row = ReaderRow & { slice?: ReviewSlice };

// Keep the initial offer steady during scrolling. In particular a save must
// not insert a new header above the user's finger or re-render the list.
export function useReaderPosition(host: string, agent: string, epoch: string | undefined, messages: ReaderRow[], items: Row[]) {
  const state = useSettings(positions ??= createPositions());
  const settings = useRef(state);
  settings.current = state;
  const queued = useRef<ReadingMark | null>(null);
  const persist = useCallback((mark: ReadingMark) => {
    const current = settings.current;
    if (current.status !== "ready") return;
    if (current.saving) { queued.current = mark; return; }
    queued.current = null;
    const marks = updateMarks(current.values.marks, mark);
    if (marks !== current.values.marks) void current.save({ marks }, current.revision);
  }, []);
  useEffect(() => {
    if (queued.current && !state.saving && state.status === "ready") persist(queued.current);
  }, [state.saving, state.status, persist]);
  const initial = useRef<ReadingMark[] | undefined>(undefined);
  if (!initial.current && state.status === "ready") initial.current = state.values.marks;
  const marks = initial.current;
  const offer = useMemo(() => marks && epoch ? resumeOffer(marks, host, agent, epoch, messages) : undefined,
    [marks, host, agent, epoch, messages]);
  const viewport = useRef<View>(null);
  const recent = useRef(new Map<string, ReadingPoint>());
  const offset = useRef(0);
  const slot = JSON.stringify([epoch, messages[0]?.seq]);
  const keep = useCallback((point: ReadingPoint) => {
    const cache = recent.current;
    cache.delete(slot);
    cache.set(slot, point);
    if (cache.size > 16) cache.delete(cache.keys().next().value!);
  }, [slot]);
  const restore = useCallback(() => {
    const saved = recent.current.get(slot);
    if (!saved || !epoch) return;
    const match = resumeOffer([saved], host, agent, epoch, messages);
    return match && { ...match.mark, inset: saved.inset };
  }, [slot, agent, host, messages, epoch]);
  const first = useRef<ViewToken<Row> | null>(null);
  const visible = useCallback(({ viewableItems }: { viewableItems: ViewToken<Row>[] }) => {
    first.current = viewableItems[0] ?? null;
  }, []);
  // A tap can come before the idle timer fires. On web the element bounds
  // are available synchronously, including just before a list remount.
  const remember = useCallback(() => {
    const active = first.current;
    if (!epoch || active?.index == null || items[active.index] !== active.item) return;
    if (!active.index || offset.current < 8) { recent.current.delete(slot); return; }
    const row = active.item;
    const saved = recent.current.get(slot);
    let paragraph = row.slice?.offset ?? 0;
    let inset: number | undefined;
    const top = (ref: unknown) => (ref as { getBoundingClientRect?(): { top: number } })?.getBoundingClientRect?.().top;
    const y = top(viewport.current);
    if (y != null && row.slice?.anchors) {
      for (const [id, view] of row.slice.anchors) {
        if (typeof id !== "number") continue;
        const value = top(view);
        if (value !== undefined && (inset === undefined || value <= y + 8 && value >= y + inset)) {
          paragraph = id;
          inset = value - y;
        }
      }
    } else if (saved?.seq === row.seq && saved.paragraph >= paragraph) return;
    keep({ ...readingMark(host, agent, epoch, messages[0], row, paragraph, messages.at(-1)!.seq), inset });
  }, [slot, agent, host, messages, epoch, items, keep]);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const generation = useRef(0);
  const cancel = useCallback(() => {
    generation.current++;
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
  }, []);
  useEffect(() => cancel, [cancel, items, epoch]);
  useEffect(() => { offset.current = 0; }, [slot]);
  const onScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    cancel();
    offset.current = event.nativeEvent.contentOffset.y;
    if (!epoch || offset.current < 8) return;
    const token = generation.current;
    timer.current = setTimeout(() => {
      timer.current = null;
      const active = first.current;
      if (active?.index == null || !active.index || items[active.index] !== active.item) return;
      const row = active.item;
      let inset: number | undefined;
      const save = (paragraph: number) => {
        if (token !== generation.current) return;
        const mark = readingMark(host, agent, epoch, messages[0], row, paragraph, messages[messages.length - 1].seq);
        keep({ ...mark, inset });
        persist(mark);
      };
      // Only measure the first visible slice, and only after scrolling stops.
      // Native coordinates stay valid across font size and orientation changes.
      const anchors = row.slice?.anchors;
      let paragraph = row.slice?.offset ?? 0;
      if (!viewport.current || !anchors || !anchors.size) return save(paragraph);
      viewport.current.measureInWindow((_, top) => {
        if (token !== generation.current) return;
        let pending = 0;
        for (const id of anchors.keys()) if (typeof id === "number") pending++;
        if (!pending) return save(paragraph);
        for (const [id, view] of anchors) if (typeof id === "number") {
          view.measureInWindow((_, y) => {
            if (inset === undefined || y <= top + 8 && y >= top + inset) {
              paragraph = id;
              inset = y - top;
            }
            if (!--pending) save(paragraph);
          });
        }
      });
    }, 350);
  }, [agent, host, items, epoch, messages, cancel, persist, keep]);
  return { offer, viewport, remember, restore, onScroll, onViewableItemsChanged: visible, viewabilityConfig };
}

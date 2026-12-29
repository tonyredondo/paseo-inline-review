import { defineSettings } from "@getpaseo/plugin";
import { useSettings } from "@getpaseo/plugin/client";
import { useCallback, useEffect, useMemo, useRef } from "react";
import type { NativeScrollEvent, NativeSyntheticEvent, View, ViewToken } from "react-native";
import { z } from "zod";
import { markSchema, readingMark, resumeOffer, updateMarks, type ReadingMark } from "./reader-mark";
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
  const first = useRef<ViewToken<Row> | null>(null);
  const visible = useCallback(({ viewableItems }: { viewableItems: ViewToken<Row>[] }) => {
    first.current = viewableItems[0] ?? null;
  }, []);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const generation = useRef(0);
  const cancel = useCallback(() => {
    generation.current++;
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
  }, []);
  useEffect(() => cancel, [cancel, items, epoch]);
  const onScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    cancel();
    if (!epoch || event.nativeEvent.contentOffset.y < 8 || settings.current.status !== "ready") return;
    const token = generation.current;
    timer.current = setTimeout(() => {
      timer.current = null;
      const active = first.current;
      if (active?.index == null || !active.index || items[active.index] !== active.item) return;
      const row = active.item;
      const save = (paragraph: number) => {
        if (token !== generation.current) return;
        persist(readingMark(host, agent, epoch, messages[0], row, paragraph, messages[messages.length - 1].seq));
      };
      // Only measure the first visible slice, and only after scrolling stops.
      // Native coordinates stay valid across font size and orientation changes.
      const anchors = row.slice?.anchors;
      let paragraph = row.slice?.offset ?? 0;
      if (!viewport.current || !anchors || anchors.size < 2) return save(paragraph);
      viewport.current.measureInWindow((_, top) => {
        if (token !== generation.current) return;
        let pending = 0;
        for (const id of anchors.keys()) if (typeof id === "number") pending++;
        if (!pending) return save(paragraph);
        for (const [id, view] of anchors) if (typeof id === "number") {
          view.measureInWindow((_, y) => {
            if (y <= top + 8) paragraph = Math.max(paragraph, id);
            if (!--pending) save(paragraph);
          });
        }
      });
    }, 350);
  }, [agent, host, items, epoch, messages, cancel, persist]);
  return { offer, viewport, onScroll, onViewableItemsChanged: visible, viewabilityConfig };
}

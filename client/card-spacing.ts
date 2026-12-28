import type { PluginHostProps } from "@getpaseo/plugin/client";
import { useCallback, useSyncExternalStore } from "react";
import { subscribeTurnIndex, timelineCardKey, turnCardActivity, type TimelineCard } from "./turn-final-store";
import { hasTouchInput } from "./web";

// The reader list supplies the horizontal inset and has no turn footers or work rows.
export const readerRowMargins = { marginVertical: 6 } as const;

/** Reclaim only the gutters around Paseo's turn footer and work rows.
 * The host still lays out and handles all of its own buttons. */
export function useActivityMargins(
  layout: PluginHostProps["layout"],
  scope: string,
  kind: TimelineCard,
  id: string | null,
  timestamp: Date | null,
) {
  const key = timestamp && hasTouchInput(layout) ? timelineCardKey(kind, id, timestamp.getTime()) : null;
  const subscribe = useCallback((listener: () => void) =>
    key ? subscribeTurnIndex(scope, listener) : () => {}, [scope, key]);
  const read = () => key ? turnCardActivity(scope, key) : null;
  const activity = useSyncExternalStore(subscribe, read, read);
  const above = activity === "above" || activity === "both";
  const below = activity === "below" || activity === "both";
  // Footer: 20 + 24 + 32 becomes 7 + 24 + 15 on phones.
  // Work: 16 + 32 + 20 (including the reply's 4) becomes 6 + 32 + 6.
  if (kind === "reply") return {
    marginTop: above ? (layout.compact ? -10 : -3) : 4,
    marginBottom: below ? (layout.compact ? -13 : -6) : 0,
  };
  return {
    marginTop: above ? (layout.compact ? -17 : -9) : 0,
    marginBottom: below ? (layout.compact ? -10 : -5) : 0,
  };
}

import { visibleReplyText } from "../shared/assistant.ts";

export type PeerDelivery = {
  callId: string;
  time: number;
  sender: { id: string; title?: string; serverId?: string };
  text: string;
};

export type PeerSlot = {
  readonly row: object | null;
  next(): object | null;
  watch(changed: () => void): () => void;
};

export type PeerActivity = {
  turnId: string;
  after: string;
  end?: string;
  commands: number;
  others: number;
  finished: number;
  // Paseo may fold a thinking step into a tool group. Only the sequence
  // matters for matching the controls. No reasoning text is retained.
  steps: ("finished" | "call" | "thought")[];
};

type Group = { deliveries: PeerDelivery[]; activity?: PeerActivity };
type Entry = {
  promptKey?: string; timestamp?: number; seqStart: number; seq: number;
  peerStart?: number; kind?: string; text?: string | null;
};

function sameActivity(a?: PeerActivity, b?: PeerActivity) {
  return a === b || !!a && !!b && a.turnId === b.turnId && a.after === b.after && a.end === b.end &&
    a.commands === b.commands && a.others === b.others && a.finished === b.finished &&
    a.steps.length === b.steps.length && a.steps.every((step, i) => step === b.steps[i]);
}

// A chat can be mounted in several panes. On web the host rows establish
// adjacency within one pane, even when the index no longer covers that page.
// Without host rows require unique, consecutive deliveries in the timeline.
export function createPeerGroups(
  entries: () => readonly Entry[],
  activityFor?: (last: PeerDelivery, seq: number) => { activity: PeerActivity; through: number } | undefined,
) {
  const mounted = new Map<PeerDelivery, { notify: () => void; slot?: PeerSlot }>();
  const groups = new Map<PeerDelivery, Group | null>();
  const spans: { start: number; end: number }[] = [];
  let positions: Map<string, number | null> | undefined;
  let scheduled = false;

  // A virtual list mounts and recycles rows in batches. Publish the final
  // group once instead of sorting the growing run on every subscription.
  function schedule() {
    if (scheduled) return;
    scheduled = true;
    void Promise.resolve().then(() => { if (scheduled) refresh(); });
  }

  function refresh() {
    scheduled = false;
    spans.length = 0;
    if (mounted.size < 2) {
      positions = undefined;
      if (!groups.size) return;
      groups.clear();
      for (const { notify } of mounted.values()) notify();
      return;
    }
    const rows = entries();
    if (!positions) {
      positions = new Map();
      for (let i = 0; i < rows.length; i++) {
        const key = rows[i].promptKey;
        if (key?.startsWith("peer:")) positions.set(key, positions.has(key) ? null : i);
      }
    }
    const active = new Map<number, PeerDelivery | null>();
    const hosts = new Map<object, PeerDelivery | null>();
    for (const [row, { slot }] of mounted) {
      if (slot) {
        const host = slot.row;
        if (host) hosts.set(host, hosts.has(host) ? null : row);
        continue;
      }
      const i = positions.get("peer:" + row.callId);
      if (i != null) active.set(i, active.has(i) || row.time !== rows[i].timestamp ? null : row);
    }

    const following = new Map<PeerDelivery, PeerDelivery>();
    const continuations = new Set<PeerDelivery>();
    function link(first: PeerDelivery, second: PeerDelivery) {
      following.set(first, second);
      continuations.add(second);
    }
    for (const row of hosts.values()) {
      if (!row) continue;
      const sibling = mounted.get(row)!.slot!.next();
      const neighbor = sibling && hosts.get(sibling);
      if (neighbor) link(row, neighbor);
    }
    for (const [i, row] of active) {
      if (!row) continue;
      let start = rows[i].peerStart ?? rows[i].seqStart;
      let j = i - 1;
      // Only step over proven formatting rows. A hole can hide a failure,
      // a user prompt or a page that hasn't been fetched yet.
      while (j >= 0 && rows[j].seq + 1 === start && rows[j].kind === "assistant" &&
          rows[j].text != null && !visibleReplyText(rows[j].text!)) {
        start = rows[j].peerStart ?? rows[j].seqStart;
        j--;
      }
      const previous = active.get(j);
      if (previous && rows[j].seq + 1 === start) link(previous, row);
    }
    const next = new Map<PeerDelivery, Group | null>();
    for (const first of following.keys()) {
      if (continuations.has(first)) continue;
      const deliveries = [first];
      let last = first;
      for (let row = following.get(first); row; row = following.get(row)) {
        deliveries.push(row);
        last = row;
      }
      // Reusing a call ID within one pane makes the nested cards ambiguous.
      if (new Set(deliveries.map(row => row.callId)).size !== deliveries.length) continue;
      for (let i = 1; i < deliveries.length; i++) next.set(deliveries[i], null);
      const index = positions.get("peer:" + last.callId);
      let activity: PeerActivity | undefined;
      if (index != null && rows[index].timestamp === last.time) {
        const seq = rows[index].seq;
        if (mounted.get(last)?.slot) {
          const match = activityFor?.(last, seq);
          if (match) {
            activity = match.activity;
            spans.push({ start: seq, end: match.through });
          }
        } else {
          const start = positions.get("peer:" + first.callId);
          if (start != null) spans.push({ start: rows[start].seq, end: seq });
        }
      }
      next.set(first, { deliveries, activity });
    }
    for (const [row, { notify }] of mounted) {
      const prior = groups.get(row), current = next.get(row);
      if (prior === current || (prior && current && sameActivity(prior.activity, current.activity) &&
          prior.deliveries.length === current.deliveries.length &&
          prior.deliveries.every((v, i) => v === current.deliveries[i]))) continue;
      if (current === undefined) groups.delete(row);
      else groups.set(row, current);
      notify();
    }
  }
  return {
    // Keep only the proof used by mounted runs when the live tail rolls.
    covers(seq: number) {
      return spans.some(span => span.start <= seq && seq <= span.end);
    },
    publish() { positions = undefined; refresh(); },
    get(row: PeerDelivery) { return groups.get(row); },
    subscribe(row: PeerDelivery, notify: () => void, slot?: PeerSlot) {
      mounted.set(row, { notify, slot });
      const stop = slot?.watch(schedule);
      schedule();
      return () => { stop?.(); mounted.delete(row); groups.delete(row); schedule(); };
    },
  };
}

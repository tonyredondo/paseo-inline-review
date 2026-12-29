export type PeerDelivery = {
  callId: string;
  time: number;
  sender: { id: string; title?: string; serverId?: string };
  text: string;
};

type Entry = { promptKey?: string; timestamp?: number; seqStart: number; seq: number };

// Host rows can mount in any order, including two copies of the same chat.
// Only combine proven neighbors. An ambiguous delivery always stays visible.
export function createPeerGroups(entries: () => readonly Entry[]) {
  const mounted = new Map<PeerDelivery, () => void>();
  const groups = new Map<PeerDelivery, PeerDelivery[] | null>();
  let positions: Map<string, Entry | null> | undefined;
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
    if (mounted.size < 2) {
      positions = undefined;
      if (!groups.size) return;
      groups.clear();
      for (const notify of mounted.values()) notify();
      return;
    }
    if (!positions) {
      positions = new Map();
      for (const entry of entries()) {
        const key = entry.promptKey;
        if (key?.startsWith("peer:")) positions.set(key, positions.has(key) ? null : entry);
      }
    }
    const active = new Map<Entry, PeerDelivery | null>();
    for (const row of mounted.keys()) {
      const entry = positions.get("peer:" + row.callId);
      if (entry) active.set(entry, active.has(entry) || row.time !== entry.timestamp ? null : row);
    }
    const next = new Map<PeerDelivery, PeerDelivery[] | null>();
    let run: PeerDelivery[] = [];
    let end: number | undefined;
    for (const [entry, row] of [...active].sort(([a], [b]) => a.seq - b.seq)) {
      if (!row) continue;
      if (entry.seqStart !== end) run = [];
      run.push(row);
      end = entry.seq + 1;
      if (run.length === 2) next.set(run[0], run);
      if (run.length > 1) next.set(row, null);
    }
    for (const [row, notify] of mounted) {
      const prior = groups.get(row), current = next.get(row);
      if (prior === current || (prior && current && prior.length === current.length &&
          prior.every((v, i) => v === current[i]))) continue;
      if (current === undefined) groups.delete(row);
      else groups.set(row, current);
      notify();
    }
  }
  return {
    publish() { positions = undefined; refresh(); },
    get(row: PeerDelivery) { return groups.get(row); },
    subscribe(row: PeerDelivery, notify: () => void) {
      mounted.set(row, notify);
      schedule();
      return () => { mounted.delete(row); groups.delete(row); schedule(); };
    },
  };
}

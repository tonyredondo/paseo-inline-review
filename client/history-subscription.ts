import type { PluginClientContext } from "@getpaseo/plugin/client";
import { historyUpdates, READER_LIMIT, READER_PAGES, readerPassage, type HistoryPage, type HistoryScope, type HistoryUpdate } from "../shared/history.ts";

export type HistoryListener = (message: { agentId: string; event: HistoryUpdate; seq?: number; epoch?: string; timestamp?: string }) => void;
type Handle = (() => void) & { ready: Promise<void> };
type Host = Pick<PluginClientContext, "paseo" | "subscribe">;

type Passage = { receipt: string; epoch: string; entries: HistoryPage["entries"] };
type Reader = { prior?: HistoryPage; receive(page: HistoryPage): void };
const installations = new WeakMap<object, { client: Host; cards: Map<string, Passage[]> }>();

export function registerHistory(client: Host) {
  const instance = { client, cards: new Map<string, Passage[]>() };
  installations.set(client.paseo, instance);
  return () => {
    if (installations.get(client.paseo) === instance) installations.delete(client.paseo);
    instance.cards.clear();
  };
}

// Share the chat index's strings only while it owns a subscription. Bound
// the handoff even if a long-running conversation keeps replacing its tail.
export function rememberCardPage(host: object, page: HistoryPage) {
  const cards = installations.get(host)?.cards.get(page.agentId);
  if (!cards || !page.receipt) return;
  const entries = readerPassage(page.entries);
  if (!entries.length || entries.length > READER_LIMIT * READER_PAGES) return;
  cards.unshift({ receipt: page.receipt, epoch: page.epoch, entries });
  let size = 0;
  const starts = new Set<number>();
  const keep = cards.filter(block => {
    const start = block.entries[0].seqEnd;
    if (block.epoch !== page.epoch || starts.has(start)) return false;
    starts.add(start);
    for (const { item } of block.entries) {
      size += item.text?.length ?? 0;
      if (item.images) for (const image of item.images) size += image.path.length + image.fileName.length;
    }
    return size <= 512 * 1024;
  });
  cards.splice(0, cards.length, ...keep.slice(0, READER_PAGES));
}

function restorePage(page: NonNullable<HistoryUpdate["page"]>, blocks: Passage[], agentId: string): HistoryPage {
  if (page.agentId !== agentId) throw new Error("Timeline agent changed");
  const { reuse, ...rest } = page;
  if (!reuse?.length) return rest;
  rest.entries = rest.entries.slice();
  let end = 0;
  for (const { at, receipt } of reuse) {
    const block = blocks.find(block => block.receipt === receipt && block.epoch === page.epoch);
    if (!block || at < end || at > rest.entries.length) throw new Error("Missing reader passage");
    rest.entries.splice(at, 0, ...block.entries);
    end = at + block.entries.length;
  }
  return rest;
}

export function subscribeHistory(host: object, scope: HistoryScope, native: (listen: HistoryListener) => Handle,
  listen: HistoryListener, reader?: Reader): Handle {
  const instance = installations.get(host);
  if (!instance) return native(listen);
  const { client, cards } = instance;
  const { agentId } = scope;
  const index: Passage[] = [];
  if (scope.view === "cards") cards.set(agentId, index);
  const { prior, receive } = reader ?? {};
  const blocks = prior?.receipt && prior.entries.length && prior.entries.length <= READER_LIMIT * READER_PAGES && prior.agentId === agentId
    ? [{ receipt: prior.receipt, epoch: prior.epoch, entries: prior.entries }]
    : reader ? cards.get(agentId)?.slice() ?? [] : [];
  if (reader) scope = { ...scope, resume: blocks.map(({ receipt, entries }) =>
    ({ seq: entries[0].seqEnd, count: entries.length, receipt })) };
  let joined = false, stopped = false, switched = false;
  let resolve!: () => void, reject!: (error: unknown) => void;
  const ready = new Promise<void>((ok, fail) => { resolve = ok; reject = fail; });
  const membership = () => {
    if (stopped) return;
    if (joined) listen({ agentId, event: { type: "subscription_restored" } });
    else { joined = true; resolve(); }
  };
  let current: Handle | undefined;
  function failed(error: unknown) {
    if (stopped) return;
    if (joined) listen({ agentId, event: { type: "error" } });
    else reject(error);
  }
  // On an older host, or if the plugin stream ends, resume on the same
  // agent's native stream. Reconcile any gap after the new membership.
  function fallback() {
    if (stopped || switched) return;
    switched = true;
    current?.();
    try {
      current = native(listen);
      void current.ready.then(membership, failed);
    } catch (error) { failed(error); }
  }
  try {
    const sub = client.subscribe(historyUpdates, scope, event => {
      if (stopped || switched) return;
      if (event.type === "ready") {
        if (receive && !joined && event.page) {
          try { receive(restorePage(event.page, blocks, agentId)); }
          catch (error) { failed(error); return; }
        }
        blocks.length = 0;
        membership();
        return;
      }
      if (event.type === "rewind" || event.type === "replacement" || event.type === "subscription_restored") index.length = 0;
      for (const row of event.batch ?? [event]) {
        if (stopped || switched) break;
        listen({ agentId, event: row, seq: row.seq, timestamp: row.timestamp, epoch: row.epoch });
      }
    }, { onClosed: fallback });
    if (switched) sub();
    else current = sub;
    void sub.ready.catch(fallback);
  } catch { fallback(); }
  return Object.assign(() => {
    if (stopped) return;
    stopped = true;
    if (cards.get(agentId) === index) cards.delete(agentId);
    blocks.length = index.length = 0;
    current?.();
  }, { ready });
}

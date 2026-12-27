import type { PluginClientContext } from "@getpaseo/plugin/client";
import { historyUpdates, type HistoryScope, type HistoryUpdate } from "../shared/history.ts";

export type HistoryListener = (message: { agentId: string; event: HistoryUpdate; seq?: number; epoch?: string; timestamp?: string }) => void;
type Handle = (() => void) & { ready: Promise<void> };
type Host = Pick<PluginClientContext, "paseo" | "subscribe">;

const installations = new WeakMap<object, Host>();

export function registerHistory(client: Host) {
  installations.set(client.paseo, client);
  return () => {
    if (installations.get(client.paseo) === client) installations.delete(client.paseo);
  };
}

export function subscribeHistory(host: object, scope: HistoryScope, native: (listen: HistoryListener) => Handle, listen: HistoryListener): Handle {
  const client = installations.get(host);
  if (!client) return native(listen);
  const { agentId } = scope;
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
      if (event.type === "ready") membership();
      else listen({ agentId, event, seq: event.seq, timestamp: event.timestamp, epoch: event.epoch });
    }, { onClosed: fallback });
    if (switched) sub();
    else current = sub;
    void sub.ready.catch(fallback);
  } catch { fallback(); }
  return Object.assign(() => {
    if (stopped) return;
    stopped = true;
    current?.();
  }, { ready });
}

import { usePaseo, useRpc } from "@getpaseo/plugin/client";
import { useCallback } from "react";
import { HistoryChanged, historyPageRpc, type HistoryPage, type HistoryRequest } from "../shared/history.ts";
import { rememberCardPage, subscribeHistory, type HistoryListener } from "./history-subscription.ts";
import { missingRpc } from "./rpc-compat.ts";

type Options = Omit<HistoryRequest, "view" | "agentId"> & { projection?: "projected" };

// Both paths bind to this surface's installation, including during upgrades.
export function useHistorySource(agentId: string, view: HistoryRequest["view"] = "cards") {
  const paseo = usePaseo();
  const read = useRpc(historyPageRpc);
  return useCallback((reader?: { current: HistoryPage | undefined }) => {
    const timeline = paseo.agents.ref(agentId).timeline;
    let first: HistoryPage | undefined;
    return {
      subscribe: (listen: HistoryListener) => subscribeHistory(paseo, {
        agentId, view, ...(view === "cards" && { batch: true }),
      }, timeline.subscribe.bind(timeline), listen, reader && {
        prior: reader.current,
        receive(page) { first = page; },
      }),
      async refetch(options: Options): Promise<HistoryPage> {
        const { direction, limit, cursor, wholeTurns, readerPages, find, questions } = options;
        if (reader && direction === "tail") {
          // Old servers acknowledge membership without an initial snapshot.
          const page = first;
          first = undefined;
          reader.current = page?.receipt ? page : undefined;
          if (page) return page;
        }
        let page: HistoryPage;
        try {
          page = await read({ agentId, view, direction, limit, cursor, wholeTurns, readerPages, find, questions, ...(view === "cards" && { receipt: true }) });
        } catch (error) {
          if (!missingRpc(error, historyPageRpc.name)) throw error;
          page = await timeline.refetch({ direction, limit, cursor, wholeTurns, projection: options.projection });
        }
        if (page.agentId !== agentId) throw new HistoryChanged("Timeline agent changed");
        if (view === "cards" && page.receipt) rememberCardPage(paseo, page);
        return page;
      },
    };
  }, [paseo, agentId, view, read]);
}

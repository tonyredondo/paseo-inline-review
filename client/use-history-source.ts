import { usePaseo, useRpc } from "@getpaseo/plugin/client";
import { useCallback } from "react";
import { historyPageRpc, type HistoryPage, type HistoryRequest } from "../shared/history.ts";
import { subscribeHistory, type HistoryListener } from "./history-subscription.ts";
import { missingRpc } from "./rpc-compat.ts";

type Options = Omit<HistoryRequest, "view" | "agentId"> & { projection?: "projected" };

// Both paths bind to this surface's installation, including during upgrades.
export function useHistorySource(agentId: string, view: HistoryRequest["view"] = "cards") {
  const paseo = usePaseo();
  const read = useRpc(historyPageRpc);
  return useCallback(() => {
    const timeline = paseo.agents.ref(agentId).timeline;
    return {
      subscribe: (listen: HistoryListener) =>
        subscribeHistory(paseo, { agentId, view }, timeline.subscribe.bind(timeline), listen),
      async refetch(options: Options): Promise<HistoryPage> {
        const { direction, limit, cursor, wholeTurns } = options;
        let page: HistoryPage;
        try {
          page = await read({ agentId, view, direction, limit, cursor, wholeTurns });
        } catch (error) {
          if (!missingRpc(error, historyPageRpc.name)) throw error;
          page = await timeline.refetch(options);
        }
        if (page.agentId !== agentId) throw new Error("Timeline agent changed");
        return page;
      },
    };
  }, [paseo, agentId, view, read]);
}

import { usePaseo, useRpc } from "@getpaseo/plugin/client";
import { useMemo } from "react";
import { userImageLookupsRpc, userImagesRpc } from "../shared/review.ts";
import { createUserImageLoader } from "./user-image-store.ts";

export function useUserImageLoader() {
  const host = usePaseo();
  const load = useRpc(userImagesRpc);
  const lookup = useRpc(userImageLookupsRpc);
  return useMemo(() => createUserImageLoader(load, lookup, undefined, host), [load, lookup, host]);
}

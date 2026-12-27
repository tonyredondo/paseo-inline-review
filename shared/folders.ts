import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const FOLDER_PAGE_SIZE = 100;
const entry = z.object({
  name: z.string().min(1),
  kind: z.enum(["folder", "file", "link"]),
});
export type FolderEntry = z.infer<typeof entry>;

export const listFolderRpc = defineRpc({
  name: "review.list-folder",
  input: z.object({
    path: z.string().min(1),
    query: z.string().max(512).optional(),
    hidden: z.boolean().optional(),
    after: entry.optional(),
  }),
  output: z.discriminatedUnion("ok", [
    z.object({
      ok: z.literal(true),
      entries: z.array(entry).max(FOLDER_PAGE_SIZE),
      more: z.boolean(),
      hiddenMatches: z.boolean(),
    }),
    z.object({
      ok: z.literal(false),
      reason: z.enum(["missing", "denied", "unavailable"]),
    }),
  ]),
});

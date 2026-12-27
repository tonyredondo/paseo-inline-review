import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

// Keep both the binary RPC and its base64 representation inside the
// HtmlFrame message budget. A short (possibly empty) part ends a segment.
export const MEDIA_PART_BYTES = 768 * 1024;
export const MAX_SEGMENTS = 16_384;
export const MAX_SEGMENT_BYTES = 64 * 1024 * 1024;
const source = z.object({ path: z.string().min(1), fileVersion: z.string().min(1) });
export const mediaInfoRpc = defineRpc({
  name: "review.media-info",
  input: source,
  output: z.object({
    codec: z.string().min(1).max(192),
    duration: z.number().positive(),
    starts: z.array(z.number().nonnegative()).min(1).max(MAX_SEGMENTS),
  }).nullable(),
});

export const mediaSegmentRpc = defineRpc({
  name: "review.media-segment",
  input: source.extend({
    /** Zero is the initialization segment, one is the first playable segment. */
    index: z.number().int().min(0).max(MAX_SEGMENTS),
    offset: z.number().int().min(0).max(MAX_SEGMENT_BYTES),
  }),
  output: z.instanceof(Uint8Array),
});

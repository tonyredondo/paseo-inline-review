import { z } from "zod";
import { localImagePreviewRpc as thumbnail, openLocalFileRpc as file, FILE_TRANSFER_CHUNK_BYTES, IMAGE_THUMBNAIL_MAX_BYTES } from "../shared/review.ts";
import { encodeBytes } from "./bytes.ts";

// Decode before applying the same output schema used by JSON-only hosts.
function decode(value: unknown, limit: number) {
  if (!(value instanceof Uint8Array)) return value;
  const end = 2 + (value[0] << 8 | value[1]);
  if (end <= 2 || end > 1026 || end >= value.length || value.length - end > limit) throw new Error("Invalid image frame");
  const header = JSON.parse(String.fromCharCode(...value.subarray(2, end)));
  if (!header?.ok || !header.mimeType?.startsWith("image/") ||
      (header.thumbnailSize ?? header.size) !== value.length - end) throw new Error("Invalid image metadata");
  return { ...header, base64: encodeBytes(value.subarray(end)) };
}

export const localImagePreviewRpc = {
  ...thumbnail, output: z.preprocess(value => decode(value, IMAGE_THUMBNAIL_MAX_BYTES), thumbnail.output),
};
export const openLocalFileRpc = {
  ...file, output: z.preprocess(value => decode(value, FILE_TRANSFER_CHUNK_BYTES), file.output),
};

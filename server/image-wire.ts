import { z } from "zod";
import { localImagePreviewRpc, openLocalFileRpc } from "../shared/review.ts";

// Old clients receive JSON. Paseo only transports a top-level byte array
// as a binary frame, so the metadata travels in a short prefix.
const bytes = z.instanceof(Uint8Array);
export const localImageWire = { ...localImagePreviewRpc, output: bytes.or(localImagePreviewRpc.output) };
export const openFileWire = { ...openLocalFileRpc, output: bytes.or(openLocalFileRpc.output) };

export function imageResponse<T extends { ok: boolean; base64?: string }>(result: T, binary?: boolean): T | Uint8Array {
  if (!binary || !result.ok || !result.base64) return result;
  const { base64, ...metadata } = result;
  const header = JSON.stringify(metadata);
  // Success metadata only contains numbers, MIME types and file versions.
  if (header.length > 1024 || /[^\x20-\x7e]/.test(header)) return result;
  const length = Buffer.byteLength(base64, "base64");
  const frame = Buffer.allocUnsafe(2 + header.length + length);
  frame.writeUInt16BE(header.length);
  frame.write(header, 2, "ascii");
  if (frame.write(base64, header.length + 2, "base64") !== length) return result;
  return frame;
}

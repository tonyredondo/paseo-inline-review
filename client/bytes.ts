/** Binary RPCs stay binary until the last hop to a JSON frame or an iOS data URL. */
export function encodeBytes(bytes: Uint8Array): string {
  const native = (bytes as Uint8Array & { toBase64?(): string }).toBase64;
  if (native) return native.call(bytes);
  const parts: string[] = [];
  // Some native engines have neither btoa nor Uint8Array.toBase64. Work on
  // small triples of bytes rather than spreading large buffers onto the stack.
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  for (let i = 0; i < bytes.length; i += 3072) {
    const stop = Math.min(i + 3072, bytes.length);
    if (typeof btoa === "function") {
      parts.push(btoa(String.fromCharCode(...bytes.subarray(i, stop))));
      continue;
    }
    let text = "";
    for (let j = i; j < stop; j += 3) {
      const value = (bytes[j] << 16) | (bytes[j + 1] << 8) | bytes[j + 2];
      text += alphabet[value >>> 18] + alphabet[(value >>> 12) & 63] +
        (j + 1 < stop ? alphabet[(value >>> 6) & 63] : "=") + (j + 2 < stop ? alphabet[value & 63] : "=");
    }
    parts.push(text);
  }
  return parts.join("");
}

/** Reuse an existing viewer image without decoding a second full copy. */
export function imageByteSource(uri: string | undefined, size: number) {
  if (!uri) return;
  const start = uri.indexOf(",") + 1;
  const padding = uri.endsWith("==") ? 2 : uri.endsWith("=") ? 1 : 0;
  if (!start || (uri.length - start) * 3 / 4 - padding !== size) return;
  const native = (Uint8Array as typeof Uint8Array & { fromBase64?(input: string): Uint8Array }).fromBase64;
  if (!native && typeof atob !== "function") return;
  return (offset: number, length: number): Uint8Array | undefined => {
    // Chunks may straddle either side of a three-byte base64 group.
    const skip = offset % 3;
    const encoded = uri.slice(start + (offset - skip) / 3 * 4, start + Math.ceil((offset + length) / 3) * 4);
    try {
      if (native) {
        const bytes = native(encoded);
        if (bytes.length >= skip + length) return bytes.subarray(skip, skip + length);
        return;
      }
      const decoded = atob(encoded);
      if (decoded.length < skip + length) return;
      const bytes = new Uint8Array(length);
      for (let i = 0; i < length; i++) bytes[i] = decoded.charCodeAt(skip + i);
      return bytes;
    } catch { return; }
  };
}

export type OpenText = { host: object; path: string; fileVersion?: string; content: string };

/** Re-encode only the next chunk of the currently displayed lossless preview. */
export function textByteSource(preview: OpenText, host: object, path: string, version: string) {
  if (preview.host !== host || preview.path !== path || preview.fileVersion !== version ||
      typeof TextEncoder === "undefined" || !TextEncoder.prototype.encodeInto) return;
  const encoder = new TextEncoder();
  let rest = preview.content, cursor = 0;
  let carry = new Uint8Array(0);
  return (offset: number, length: number) => {
    if (cursor !== offset) return;
    // encodeInto never splits a code point. Keep up to three bytes for the
    // next write so even a four-byte character can cross the RPC boundary.
    const chunk = new Uint8Array(length + 3);
    chunk.set(carry);
    const { read, written } = encoder.encodeInto(rest, chunk.subarray(carry.length));
    const end = carry.length + written;
    if (end < length) return;
    rest = rest.slice(read);
    carry = chunk.slice(length, end);
    cursor += length;
    return chunk.subarray(0, length);
  };
}

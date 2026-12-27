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

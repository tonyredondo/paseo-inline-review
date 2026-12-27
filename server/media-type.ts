/** Only use an extension to disambiguate a known container. Check image brands first. */
export function mediaType(header: Buffer, path: string): string | undefined {
  const tag = header.toString("latin1", 0, 4);
  if (tag === "%PDF" && header[4] === 45) return "application/pdf";
  const format = header.toString("latin1", 8, 12);
  if (header.length >= 16 && header.toString("latin1", 4, 8) === "ftyp" && header.readUInt32BE(0) >= 16) {
    if (/^(M4A |M4B )$/.test(format) || /\.m4a$/i.test(path)) return "audio/mp4";
    if (format === "qt  ") return "video/quicktime";
    if (/^(iso.|mp4.|avc1|M4V |dash|3gp.)$/.test(format) || /\.(mp4|mov|m4v)$/i.test(path)) return "video/mp4";
  }
  if (tag === "RIFF" && format === "WAVE") return "audio/wav";
  if (tag === "fLaC") return "audio/flac";
  if (tag === "OggS") return /\.ogv$/i.test(path) ? "video/ogg" : "audio/ogg";
  if (tag === "\x1a\x45\xdf\xa3") return /\.weba$/i.test(path) ? "audio/webm" : "video/webm";
  if (tag.startsWith("ID3") && header.length >= 10 && header[3] >= 2 && header[3] <= 4) return "audio/mpeg";
  if (header.length >= 4 && header[0] === 255 && (header[1] & 0xe0) === 0xe0) {
    if ((header[1] & 0xf6) === 0xf0) return "audio/aac";
    if ((header[1] & 6) === 2) return "audio/mpeg";
  }
}

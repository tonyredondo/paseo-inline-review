import type { FileHandle } from "node:fs/promises";
import { MAX_SEGMENTS, MAX_SEGMENT_BYTES, MEDIA_PART_BYTES } from "../shared/media.ts";

// A narrow ISO BMFF reader for unencrypted AVC/HEVC + AAC. Unknown sample
// descriptions, edits and table layouts go to the device's ordinary decoder.
// Only metadata is retained. Media bytes are fetched after a segment request.
const MAX_INDEX_BYTES = 8 * 1024 * 1024;
const MAX_SAMPLES = 512_000;
const MAX_BOXES = 8192;
class Unsupported extends Error {}
function check(ok: unknown): asserts ok {
  if (!ok) throw new Unsupported();
}

async function fill(file: FileHandle, position: number, data: Uint8Array, offset = 0) {
  while (offset < data.length) {
    const { bytesRead } = await file.read(data, offset, data.length - offset, position);
    if (!bytesRead) throw new Error("The media file changed while reading");
    offset += bytesRead;
    position += bytesRead;
  }
}

async function readAt(file: FileHandle, start: number, size: number) {
  const data = Buffer.alloc(size);
  await fill(file, start, data);
  return data;
}

type Span = { start: number; end: number };
type Fragment = Span & { header: Buffer };
export type Movie = {
  info: { codec: string; duration: number; starts: number[] };
  fragment(index: number): Fragment;
};

export async function readPart(file: FileHandle, movie: Movie, index: number, offset: number) {
  const { header, start, end } = movie.fragment(index);
  const size = header.length + end - start;
  if (offset > size || size > MAX_SEGMENT_BYTES) throw new Error("Invalid media range");
  const limit = Math.min(size, offset + MEDIA_PART_BYTES);
  const prefix = header.subarray(offset, limit);
  const bytes = new Uint8Array(limit - offset);
  bytes.set(prefix);
  await fill(file, start + Math.max(0, offset - header.length), bytes, prefix.length);
  return bytes;
}

// Child box views include their eight-byte header. Only top-level boxes such
// as mdat need a 64-bit size. All reads and table counts are bounded.
function children(data: Buffer, offset = 8) {
  const list: Buffer[] = [];
  while (offset < data.length) {
    const size = data.readUInt32BE(offset);
    check(size >= 8 && size <= data.length - offset && list.length < MAX_BOXES);
    list.push(data.subarray(offset, offset + size));
    offset += size;
  }
  return list;
}
const tag = (b: Buffer) => b.toString("latin1", 4, 8);
const find = (list: Buffer[], type: string) => list.find(box => tag(box) === type);
function get(list: Buffer[], type: string) {
  const b = find(list, type);
  check(b);
  return b;
}
function words(...values: number[]) {
  const b = Buffer.alloc(values.length * 4);
  values.forEach((v, i) => b.writeUInt32BE(v >>> 0, i * 4));
  return b;
}
function box(name: string, ...data: Buffer[]) {
  const size = data.reduce((n, b) => n + b.length, 8);
  return Buffer.concat([words(size), Buffer.from(name), ...data], size);
}
function wide(b: Buffer, at: number) {
  const n = Number(b.readBigUInt64BE(at));
  check(Number.isSafeInteger(n));
  return n;
}
function clockField(b: Buffer) {
  check(b[8] <= 1);
  const value = b.readUInt32BE(b[8] ? 28 : 20);
  check(value);
  return value;
}

function videoCodec(entry: Buffer) {
  const type = tag(entry), config = children(entry, 86);
  if (type === "avc1" || type === "avc3") {
    const avc = get(config, "avcC");
    check(avc.length >= 12 && avc[8] === 1);
    return type + "." + avc.toString("hex", 9, 12);
  }
  check(type === "hvc1" || type === "hev1");
  const hevc = get(config, "hvcC");
  check(hevc.length >= 31 && hevc[8] === 1);
  const profile = hevc[9], space = ["", "A", "B", "C"][profile >> 6];
  // ISO 14496-15 codec strings reverse the bit order of the compatibility
  // field and omit trailing zero constraint bytes.
  const bits = hevc.readUInt32BE(10);
  let compat = 0;
  for (let i = 0; i < 32; i++) compat = compat * 2 + ((bits >>> i) & 1);
  const constraints = hevc.toString("hex", 14, 20).match(/../g)!;
  while (constraints.at(-1) === "00") constraints.pop();
  return [type, space + (profile & 31), compat.toString(16).toUpperCase(),
    (profile & 32 ? "H" : "L") + hevc[20], ...constraints.map(c => c.toUpperCase())].join(".");
}

function audioDescription(stsd: Buffer, entry: Buffer) {
  const version = entry.readUInt16BE(16);
  if (!version) return stsd;
  // QuickTime puts the AAC decoder configuration in a nested wave box.
  // Chromium's MP4 stream parser expects it directly after a v0 sound entry.
  check(version === 1);
  const wave = get(children(entry, 52), "wave");
  const esds = get(children(wave), "esds");
  const sound = box("mp4a", entry.subarray(8, 16), words(0, 0), entry.subarray(24, 28),
    words(0), entry.subarray(32, 36), esds);
  return box("stsd", words(0, 1), sound);
}

function tracks(moov: Buffer[]) {
  const entries = moov.filter(t => tag(t) === "trak");
  check(entries.length >= 1 && entries.length <= 2);
  const tracks = entries.map(trak => {
    const meta = children(trak), tkhd = get(meta, "tkhd"), edts = find(meta, "edts");
    const mdia = children(get(meta, "mdia")), mdhd = get(mdia, "mdhd");
    const minf = children(get(mdia, "minf")), tables = children(get(minf, "stbl"));
    const stsd = get(tables, "stsd");
    check(stsd.readUInt32BE(12) === 1);
    const [entry] = children(stsd, 16);
    check(entry);
    const video = tag(entry) !== "mp4a";
    const codec = video ? videoCodec(entry) : "mp4a.40.2";
    let edit = 0;
    if (edts) {
      const elst = get(children(edts), "elst");
      check(elst.readUInt32BE(12) === 1 && elst[8] <= 1);
      edit = elst[8] ? wide(elst, 24) : elst.readInt32BE(20);
      check(edit >= 0 && elst.readUInt32BE(elst[8] ? 32 : 24) === 0x10000);
    }
    const description = video ? stsd : audioDescription(stsd, entry);
    const empty = box("stbl", description, box("stts", words(0, 0)), box("stsc", words(0, 0)),
      box("stsz", words(0, 0, 0)), box("stco", words(0, 0)));
    const init = box("trak", tkhd, ...(edts ? [edts] : []), box("mdia", mdhd, get(mdia, "hdlr"),
      box("minf", get(minf, video ? "vmhd" : "smhd"), get(minf, "dinf"), empty)));
    return { id: clockField(tkhd), scale: clockField(mdhd), edit, video, codec, init, tables };
  });
  check(tracks.length === 1 || (tracks.length === 2 && tracks[0].video !== tracks[1].video &&
    tracks[0].id !== tracks[1].id));
  return tracks.sort((a, b) => Number(b.video) - Number(a.video));
}
type Track = ReturnType<typeof tracks>[number];

function table(b: Buffer, width: number) {
  const count = b.readUInt32BE(12);
  check(count > 0 && count <= MAX_SAMPLES && b.length === 16 + width * count);
  return count;
}

function timing(data: Buffer, count: number, clock: boolean) {
  const n = table(data, 8);
  const values = new Float64Array(count + 1);
  let sample = 0;
  for (let i = 0; i < n; i++) {
    const end = sample + data.readUInt32BE(16 + i * 8);
    const value = data[8] ? data.readInt32BE(20 + i * 8) : data.readUInt32BE(20 + i * 8);
    check(end > sample && end <= count && (clock ? value > 0 : value <= 0x7fffffff));
    for (; sample < end; sample++) {
      if (clock) values[sample + 1] = values[sample] + value;
      else values[sample] = value;
    }
  }
  check(sample === count);
  return values;
}

function sampleMap(track: Track, media: Span) {
  const { tables, edit, scale } = track;
  const stsz = get(tables, "stsz"), fixed = stsz.readUInt32BE(12), count = stsz.readUInt32BE(16);
  check(count && count <= MAX_SAMPLES && stsz.length === 20 + (fixed ? 0 : count * 4));
  const size = (i: number) => fixed || stsz.readUInt32BE(20 + i * 4);
  const clock = timing(get(tables, "stts"), count, true);
  const ctts = find(tables, "ctts");
  const delta = ctts ? timing(ctts, count, false) : undefined;
  const stsc = get(tables, "stsc"), changes = table(stsc, 12);
  const chunks = find(tables, "stco") ?? get(tables, "co64");
  const width = tag(chunks) === "stco" ? 4 : 8, length = table(chunks, width);
  const positions = new Float64Array(count);
  let sample = 0, change = 0, perChunk = 0;
  for (let i = 0; i < length; i++) {
    if (change < changes && stsc.readUInt32BE(16 + change * 12) === i + 1) {
      perChunk = stsc.readUInt32BE(20 + change * 12);
      check(stsc.readUInt32BE(24 + change * 12) === 1);
      change++;
    }
    check(perChunk > 0 && sample + perChunk <= count);
    let pos = width === 4 ? chunks.readUInt32BE(16 + i * width) : wide(chunks, 16 + i * width);
    check(pos >= media.start && (!sample || pos >= positions[sample - 1] + size(sample - 1)));
    for (let j = 0; j < perChunk; j++, sample++) {
      positions[sample] = pos;
      pos += size(sample);
    }
    check(pos <= media.end);
  }
  check(sample === count && change === changes);
  const seconds = (i: number) => (clock[i] + (delta?.[i] ?? 0) - edit) / scale;
  return { ...track, count, size, clock, delta, positions, seconds };
}
type Samples = ReturnType<typeof sampleMap>;

function keyframes(track: Samples) {
  const points = [0];
  const sync = find(track.tables, "stss");
  if (sync) {
    const n = table(sync, 4);
    check(sync.readUInt32BE(16) === 1 && n <= MAX_SEGMENTS);
    for (let i = 1; i < n; i++) {
      const sample = sync.readUInt32BE(16 + i * 4) - 1;
      check(sample > points[i - 1] && sample < track.count);
      points.push(sample);
    }
  } else {
    // All samples are independently decodable, as in audio-only files.
    for (let i = 1; i < track.count; i++) {
      if (track.seconds(i) - track.seconds(points[points.length - 1]) >= 2) points.push(i);
    }
  }
  check(points.length <= MAX_SEGMENTS);
  return points;
}

// Keep the original interleaving. Each trun points into a single bounded
// slice of mdat. No encoder, filesystem output or read of intervening GOPs.
function fragment(tracks: Samples[], cuts: number[][], index: number): Fragment {
  let start = Infinity, end = 0;
  const patches: { offset: number; pos: number }[] = [];
  const mfhd = box("mfhd", words(0, index));
  let base = 8 + mfhd.length;
  const parts: Buffer[] = [];
  for (const [k, t] of tracks.entries()) {
    const first = cuts[k][index - 1], stop = cuts[k][index];
    if (stop === first) continue;
    const time = t.clock[first];
    // Audio and fixed-rate video often have hundreds of equal durations per
    // fragment. Store the duration and sync flags once in the track header.
    const allSync = !t.video || !find(t.tables, "stss");
    const duration = t.clock[first + 1] - t.clock[first];
    const tfhd = box("tfhd", words(0x020028, t.id, duration, allSync ? 0x02000000 : 0x01010000));
    const tfdt = box("tfdt", words(0x01000000, time / 2 ** 32, time));
    base += 8 + tfhd.length + tfdt.length;
    const runs: Buffer[] = [];
    for (let i = first; i < stop;) {
      const pos = t.positions[i];
      let to = i + 1;
      while (to < stop && t.positions[to] === t.positions[to - 1] + t.size(to - 1)) to++;
      start = Math.min(start, pos);
      end = Math.max(end, t.positions[to - 1] + t.size(to - 1));
      let variable = false;
      for (let j = i; j < to; j++) if (t.clock[j + 1] - t.clock[j] !== duration) variable = true;
      const key = !allSync && i === first;
      // Each run carries the data offset and sample sizes. Its first sample
      // overrides the default flags only at a video random-access point.
      const flags = 0x201 | (variable ? 0x100 : 0) | (t.delta ? 0x800 : 0) | (key ? 4 : 0);
      const data = Buffer.alloc((to - i) * (4 + (variable ? 4 : 0) + (t.delta ? 4 : 0)));
      let at = 0;
      for (let sample = i; sample < to; sample++) {
        if (variable) at = data.writeUInt32BE(t.clock[sample + 1] - t.clock[sample], at);
        at = data.writeUInt32BE(t.size(sample), at);
        if (t.delta) at = data.writeInt32BE(t.delta[sample], at);
      }
      const run = box("trun", words(0x01000000 | flags, to - i, 0, ...(key ? [0x02000000] : [])), data);
      patches.push({ offset: base + 16, pos });
      runs.push(run);
      base += run.length;
      i = to;
    }
    parts.push(box("traf", tfhd, tfdt, ...runs));
  }
  check(end > start && base + 8 + end - start <= MAX_SEGMENT_BYTES);
  const header = Buffer.concat([box("moof", mfhd, ...parts), words(8 + end - start), Buffer.from("mdat")]);
  for (const { offset, pos } of patches) header.writeUInt32BE(header.length + pos - start, offset);
  return { header, start, end };
}

function progressive(ftyp: Buffer, moov: Buffer[], descriptions: Track[], codec: string, media: Span): Movie {
  const tracks = descriptions.map(track => sampleMap(track, media));
  const main = tracks[0], frames = keyframes(main);
  const duration = main.clock[main.count] / main.scale;
  const starts = frames.map(i => Math.max(0, main.seconds(i)));
  check(starts[0] === 0 && duration > starts[starts.length - 1]);
  const cuts = tracks.map(track => {
    if (track === main) return [...frames, track.count];
    let last = 0;
    return [...starts.map((time, i) => {
      if (!i) return 0;
      // Interleaving follows decode order. Cutting audio by the displayed
      // time of a B-frame group can put the same bytes in two adjacent mdats,
      // which WebKit rejects. Split both tracks at the keyframe's byte offset.
      while (last < track.count && track.positions[last] < main.positions[frames[i]]) last++;
      // A file storing entire tracks separately needs a different remuxer.
      check(Math.abs(track.seconds(last) - time) <= 1);
      return last;
    }), track.count];
  });
  for (let i = 0; i < starts.length; i++) {
    check(!i || starts[i] > starts[i - 1]);
    let first = Infinity, last = 0;
    for (const [k, track] of tracks.entries()) {
      const a = cuts[k][i], b = cuts[k][i + 1];
      if (a === b) continue;
      check(b - a <= 16_384);
      first = Math.min(first, track.positions[a]);
      last = Math.max(last, track.positions[b - 1] + track.size(b - 1));
    }
    check(last - first < MAX_SEGMENT_BYTES && (i + 1 === starts.length || last <= main.positions[frames[i + 1]]));
  }
  const mvex = box("mvex", ...tracks.map(t => box("trex", words(0, t.id, 1, 0, 0, 0))));
  const header = Buffer.concat([ftyp, box("moov", get(moov, "mvhd"), ...tracks.map(t => t.init), mvex)]);
  return {
    info: { codec, duration, starts },
    fragment: i => i ? fragment(tracks, cuts, i) : { header, start: 0, end: 0 },
  };
}

// Existing fMP4 is already consumable by MSE when each fragment is
// independently decodable and its offsets refer to its own moof.
function fragmentClock(moof: Buffer, track: Track, trex: Buffer) {
  const traf = children(moof).filter(b => tag(b) === "traf").map(b => children(b));
  check(traf.length >= 1 && traf.length <= 2);
  for (const boxes of traf) {
    const flags = get(boxes, "tfhd").readUInt32BE(8);
    check((flags & 0x020001) === 0x020000);
  }
  const main = traf.find(t => get(t, "tfhd").readUInt32BE(12) === track.id);
  check(main);
  const tfdt = get(main, "tfdt"), tfhd = get(main, "tfhd");
  const start = tfdt[8] ? wide(tfdt, 12) : tfdt.readUInt32BE(12);
  const flags = tfhd.readUInt32BE(8);
  let at = flags & 2 ? 20 : 16;
  const defaultDuration = flags & 8 ? tfhd.readUInt32BE(at) : trex.readUInt32BE(20);
  at += (flags & 8 ? 4 : 0) + (flags & 16 ? 4 : 0);
  const defaultFlags = flags & 32 ? tfhd.readUInt32BE(at) : trex.readUInt32BE(28);
  let duration = 0;
  for (const run of main.filter(b => tag(b) === "trun")) {
    const f = run.readUInt32BE(8), count = run.readUInt32BE(12);
    const offset = 16 + (f & 1 ? 4 : 0);
    const first = offset + (f & 4 ? 4 : 0);
    const step = [0x100, 0x200, 0x400, 0x800].filter(bit => bit & f).length * 4;
    check(count && count <= MAX_SAMPLES && first + count * step === run.length);
    if (!duration) {
      const sampleFlags = f & 4 ? run.readUInt32BE(offset) :
        f & 0x400 ? run.readUInt32BE(first + (f & 0x100 ? 4 : 0) + (f & 0x200 ? 4 : 0)) : defaultFlags;
      check(!(sampleFlags & 0x10000));
    }
    if (f & 0x100) {
      for (let i = 0; i < count; i++) duration += run.readUInt32BE(first + step * i);
    } else duration += count * defaultDuration;
  }
  check(duration > 0);
  return { start: start / track.scale, end: (start + duration) / track.scale };
}

async function parse(file: FileHandle, size: number): Promise<Movie> {
  let ftyp: Buffer | undefined, moov: Buffer | undefined, media: Span | undefined;
  let metadata = 0, boxes = 0;
  const fragments: { moof: Buffer; start: number; end: number }[] = [];
  for (let start = 0; start < size;) {
    check(++boxes <= MAX_SEGMENTS * 2 + 16 && size - start >= 8);
    const header = await readAt(file, start, Math.min(16, size - start));
    const length = header.readUInt32BE(0);
    const bytes = length === 1 ? wide(header, 8) : length || size - start;
    const end = start + bytes;
    check(bytes >= (length === 1 ? 16 : 8) && end <= size);
    const kind = tag(header);
    if (kind === "ftyp" || kind === "moov" || kind === "moof") {
      metadata += bytes;
      check(metadata <= MAX_INDEX_BYTES && length >= 8);
      if (kind === "ftyp") {
        check(!ftyp && bytes <= 1024);
        ftyp = await readAt(file, start, bytes);
      } else if (kind === "moov") {
        check(!moov);
        moov = await readAt(file, start, bytes);
      } else {
        check(moov && !media && fragments.length < MAX_SEGMENTS && fragments.at(-1)?.end !== 0);
        fragments.push({ moof: await readAt(file, start, bytes), start, end: 0 });
      }
    } else if (kind === "mdat") {
      const part = fragments.at(-1);
      if (part) {
        check(!part.end && part.start + part.moof.length === start && end - part.start <= MAX_SEGMENT_BYTES);
        part.end = end;
      } else {
        check(!media);
        media = { start: start + (length === 1 ? 16 : 8), end };
      }
    }
    start = end;
  }
  check(ftyp && moov);
  const data = children(moov);
  const descriptions = tracks(data);
  const codec = `${descriptions[0].video ? "video" : "audio"}/mp4; codecs="${descriptions.map(t => t.codec).join(", ")}"`;
  if (media) return progressive(ftyp, data, descriptions, codec, media);
  const main = descriptions[0];
  const trex = children(get(data, "mvex")).find(b => tag(b) === "trex" && b.readUInt32BE(12) === main.id);
  check(fragments.length && trex);
  const ranges = [{ header: Buffer.concat([ftyp, moov]), start: 0, end: 0 }];
  const starts: number[] = [];
  let duration = 0;
  for (const { moof, start, end } of fragments) {
    const clock = fragmentClock(moof, main, trex);
    check(end && Math.abs(clock.start - duration) < 0.001);
    starts.push(clock.start);
    duration = clock.end;
    ranges.push({ header: Buffer.alloc(0), start, end });
  }
  return { info: { codec, duration, starts }, fragment: i => ranges[i] };
}

export async function inspectMovie(file: FileHandle, size: number): Promise<Movie | null> {
  try {
    return await parse(file, size);
  } catch (error) {
    // Invalid lengths and missing fields can make bounded Buffer reads fail.
    if (error instanceof Unsupported || error instanceof RangeError) return null;
    throw error;
  }
}

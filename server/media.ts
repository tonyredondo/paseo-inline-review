import type { RpcInput } from "@getpaseo/plugin";
import type { FileHandle } from "node:fs/promises";
import { MAX_SEGMENT_BYTES, MEDIA_PART_BYTES, type mediaInfoRpc, type mediaSegmentRpc } from "../shared/media.ts";
import { versionOf } from "./image-preview.ts";
import { openDownload } from "./review.ts";
import { inspectMovie, readPart, type Movie } from "./mp4.ts";

// Parsing the sample tables on each control event would walk the whole
// movie repeatedly. Retain at most two indices and no open file handles.
const indices = new Map<string, Promise<Movie | null>>();
export function clearMediaIndices() {
  indices.clear();
}

async function withMovie<T>(
  input: RpcInput<typeof mediaInfoRpc>,
  action: (file: FileHandle, movie: Movie | null) => Promise<T>,
) {
  const file = await openDownload(input.path);
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw new Error("Path is not a regular file");
    const key = versionOf(stat);
    if (key !== input.fileVersion) throw new Error("The media file changed");
    let pending = indices.get(key);
    if (!pending) {
      pending = inspectMovie(file, stat.size);
      if (indices.size >= 2) indices.delete(indices.keys().next().value!);
      indices.set(key, pending);
    }
    let movie: Movie | null;
    try { movie = await pending; }
    catch (error) {
      if (indices.get(key) === pending) indices.delete(key);
      throw error;
    }
    const result = await action(file, movie);
    if (versionOf(await file.stat()) !== key) throw new Error("The media file changed");
    return result;
  } finally { await file.close(); }
}

export async function mediaInfo(input: RpcInput<typeof mediaInfoRpc>) {
  return withMovie(input, async (_, movie) => movie?.info ?? null);
}

export async function mediaSegment(input: RpcInput<typeof mediaSegmentRpc>) {
  const { index, offset } = input;
  if (!Number.isSafeInteger(index) || index < 0 || !Number.isSafeInteger(offset) ||
      offset < 0 || offset > MAX_SEGMENT_BYTES || offset % MEDIA_PART_BYTES) {
    throw new Error("Invalid media range");
  }
  return withMovie(input, async (file, movie) => {
    if (!movie || index > movie.info.starts.length) throw new Error("Invalid media segment");
    return readPart(file, movie, index, offset);
  });
}

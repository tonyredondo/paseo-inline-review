import assert from "node:assert/strict";
import { test } from "node:test";

import { downloadLocalFileProgressively } from "../client/file-download.ts";
import { MAX_DOWNLOAD_BYTES } from "../shared/review.ts";

function fixture(size = 5) {
  const writes: string[] = [];
  const events: string[] = [];
  const progress: Array<number | null> = [];
  const input: Parameters<typeof downloadLocalFileProgressively>[0] = {
    path: "/data/example.bin",
    chunkBytes: 3,
    onProgress: value => progress.push(value),
    async info() { events.push("info"); return { size, fileVersion: "v1" }; },
    async readChunk({ offset, length, fileVersion }) {
      assert.equal(fileVersion, "v1");
      events.push(`read ${offset} ${length}`);
      return Buffer.from("abcde").subarray(offset, offset + length);
    },
    async openDestination(fileName) {
      assert.equal(fileName, "example.bin");
      events.push("open");
      return {
        async write(bytes) { writes.push(Buffer.from(bytes).toString()); events.push("write"); },
        async close() { events.push("close"); },
        async abort() { events.push("abort"); },
      };
    },
  };
  return { input, events, writes, progress };
}

test("binary downloads write each exact chunk before requesting the next", async () => {
  const { input, events, writes, progress } = fixture();
  assert.equal(await downloadLocalFileProgressively(input), 5);
  assert.deepEqual(events, ["open", "info", "read 0 3", "write", "read 3 2", "write", "close"]);
  assert.deepEqual(writes, ["abc", "de"]);
  assert.deepEqual(progress, [0.6, 1, null]);
});

test("a failed source chunk aborts the destination without closing it", async () => {
  const { input, events, writes } = fixture();
  input.path = "C:\\data\\example.bin";
  input.readChunk = async ({ offset }) => {
    if (offset > 0) throw new Error("source changed");
    return Buffer.from("abc");
  };
  await assert.rejects(downloadLocalFileProgressively(input), /source changed/);
  assert.deepEqual(writes, ["abc"]);
  assert.deepEqual(events, ["open", "info", "write", "abort"]);
});

test("empty sources close without a data call", async () => {
  const { input, events } = fixture(0);
  assert.equal(await downloadLocalFileProgressively(input), 0);
  assert.deepEqual(events, ["open", "info", "close"]);
});

test("truncated, empty and oversized chunks never commit a partial file", async () => {
  for (const size of [0, 1, 4]) {
    const { input, events } = fixture();
    input.readChunk = async () => new Uint8Array(size);
    await assert.rejects(downloadLocalFileProgressively(input), /chunk size/);
    assert.deepEqual(events, ["open", "info", "abort"]);
  }
});

test("invalid metadata and caps fail before any bytes are requested", async () => {
  for (const size of [NaN, -1, 1.1, MAX_DOWNLOAD_BYTES + 1]) {
    const { input, events } = fixture(size);
    await assert.rejects(downloadLocalFileProgressively(input), /metadata|cap/);
    assert.deepEqual(events, ["open", "info", "abort"]);
  }
});

test("picker cancellation requests no source data", async () => {
  const { input, events } = fixture();
  input.openDestination = async () => { throw new Error("cancel"); };
  await assert.rejects(downloadLocalFileProgressively(input), /cancel/);
  assert.deepEqual(events, []);
});

test("destination failure preserves the original error even if abort fails", async () => {
  const { input, events } = fixture();
  input.openDestination = async () => ({
    async write() { throw new Error("full"); },
    async close() { assert.fail(); },
    async abort() { events.push("abort"); throw new Error("aborted"); },
  });
  await assert.rejects(downloadLocalFileProgressively(input), /full/);
  assert.deepEqual(events, ["info", "read 0 3", "abort"]);
});

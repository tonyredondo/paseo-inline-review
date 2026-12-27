import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";

import { downloadLocalFileProgressively } from "../client/file-download.ts";
import { MAX_DOWNLOAD_BYTES } from "../shared/review.ts";
import { createPlayback, type PlaybackIO } from "../client/playback.ts";
import { encodeBytes, imageByteSource, textByteSource } from "../client/bytes.ts";
import { playerDocument } from "../client/player-document.ts";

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

test("an open original image can be saved byte for byte without fetching the same chunks again", async () => {
  for (const size of [1, 2, 3, 5, 37]) {
    const bytes = Buffer.from(Array.from({ length: size }, (_, i) => (i * 97 + 191) & 255));
    for (const chunkBytes of [1, 2, 3, 4, 17]) {
      const { input, events } = fixture(size);
      const chunks: Buffer[] = [];
      await downloadLocalFileProgressively({
        ...input, chunkBytes,
        original(path, version, currentSize) {
          assert.equal(path, input.path);
          assert.equal(version, "v1");
          return imageByteSource("data:image/png;base64," + bytes.toString("base64"), currentSize);
        },
        async openDestination() {
          return { async write(chunk) { chunks.push(Buffer.from(chunk)); }, async close() {}, async abort() {} };
        },
      });
      assert.deepEqual(Buffer.concat(chunks), bytes);
      assert.ok(!events.some(event => event.startsWith("read")));
      assert.equal(chunks.length, Math.ceil(size / chunkBytes));
    }
  }
});

test("older image decoders read bounded slices or defer to the remote source", () => {
  const uri = "data:image/png;base64,YWJjZGVmZ2hp";
  const read = runInNewContext("Uint8Array.fromBase64 = undefined; (" + imageByteSource.toString() + ")", {
    atob(value: string) {
      assert.equal(value.length, 4);
      return atob(value);
    },
  });
  assert.equal(Buffer.from(read(uri, 9)(4, 2)).toString(), "ef");
  assert.equal(read("data:image/png;base64,!!!!", 3)(0, 3), undefined);
  const unsupported = runInNewContext("Uint8Array.fromBase64 = undefined; (" + imageByteSource.toString() + ")");
  assert.equal(unsupported(uri, 9), undefined);
});

test("saving a cached original still checks for replacements and falls back on a size mismatch", async () => {
  const { input, events, writes } = fixture();
  let version = "v1";
  input.info = async () => ({ size: 5, fileVersion: version });
  input.onProgress = () => { version = "v2"; };
  await assert.rejects(downloadLocalFileProgressively({
    ...input, original: (_, __, size) => imageByteSource("data:image/png;base64,YWJjZGU=", size),
  }), /changed/);
  assert.deepEqual(writes, ["abc"]);
  assert.deepEqual(events, ["open", "write", "abort"]);
  const stale = fixture();
  await downloadLocalFileProgressively({ ...stale.input, original: (_, __, size) => imageByteSource("data:image/png;base64,YQ==", size) });
  assert.deepEqual(stale.events, ["open", "info", "read 0 3", "write", "read 3 2", "write", "close"]);
});

test("text saves keep CRLF, BOM and multibyte characters crossing any chunk boundary", async () => {
  const host = {}, path = "/data/example.bin";
  const content = "\ufeffÁ雪📖\r\n".repeat(5);
  const preview = { host, path, fileVersion: "v1", content };
  const expected = Buffer.from(content);
  for (const chunkBytes of [1, 2, 3, 5, 6, 8, 41, 1000]) {
    const { input, events } = fixture(expected.length);
    const parts: Buffer[] = [];
    await downloadLocalFileProgressively({
      ...input, chunkBytes,
      original: (path, version) => textByteSource(preview, host, path, version),
      async openDestination() {
        return { async write(bytes) { parts.push(Buffer.from(bytes)); }, async close() {}, async abort() {} };
      },
    });
    assert.deepEqual(Buffer.concat(parts), expected);
    assert.ok(!events.some(event => event.startsWith("read")));
    assert.equal(parts.length, Math.ceil(expected.length / chunkBytes));
  }
  assert.equal(textByteSource(preview, {}, path, "v1"), undefined);
  assert.equal(textByteSource(preview, host, path, "v2"), undefined);
  assert.equal(textByteSource(preview, host, path + "2", "v1"), undefined);
  assert.equal(textByteSource({ ...preview, fileVersion: undefined }, host, path, "v1"), undefined);
});

test("if a local codec fails mid-save only the remaining blocks come from the daemon", async () => {
  const { input, events, writes } = fixture();
  await downloadLocalFileProgressively({
    ...input, original: () => (offset, length) => {
      if (offset > 0) throw new TypeError("Unsupported encoder");
      return Buffer.from("abc").subarray(0, length);
    },
  });
  assert.deepEqual(events, ["open", "info", "info", "write", "read 3 2", "write", "close"]);
  assert.deepEqual(writes, ["abc", "de"]);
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

test("refuse an oversized in-memory handoff before transferring any data", async () => {
  const { input, events } = fixture();
  const open = input.openDestination!;
  input.openDestination = async name => ({ ...await open(name), maxBytes: 4 });
  await assert.rejects(downloadLocalFileProgressively(input), /limit/i);
  assert.deepEqual(events, ["open", "info", "abort"]);
});

test("leaving a preview cancels in-flight reads before writing or showing a share sheet", async () => {
  const { input, events } = fixture();
  let closed = false;
  const read = input.readChunk;
  input.readChunk = async request => { closed = true; return read(request); };
  await assert.rejects(downloadLocalFileProgressively({ ...input, cancelled: () => closed }), /cancel/i);
  assert.deepEqual(events, ["open", "info", "read 0 3", "abort"]);
});

test("cancel while the picker or last write is pending, including an empty file", async () => {
  for (const size of [0, 3]) {
    const { input, events } = fixture(size);
    await assert.rejects(downloadLocalFileProgressively({
      ...input, cancelled: () => events.includes(size ? "write" : "open"),
    }), /cancel/i);
    assert.deepEqual(events, size ? ["open", "info", "read 0 3", "write", "abort"] : ["open", "abort"]);
  }
});

test("the browser fallback saves a named, inert original and releases it after dispatch", async () => {
  const bundle = await build({
    entryPoints: ["client/web.ts"], platform: "node", external: ["react-native", "react"],
    format: "cjs", bundle: true, write: false,
  });
  const module = { exports: {} as typeof import("../client/web.ts") };
  const events: string[] = [];
  let blob: Blob | undefined;
  const link = { href: "", download: "", click() { events.push(this.href); } };
  let cleanup: (() => void) | undefined;
  runInNewContext(bundle.outputFiles[0].text, {
    module, require: () => ({ Platform: { OS: "web" } }), Blob,
    document: { createElement: (tag: string) => { assert.equal(tag, "a"); return link; } },
    URL: {
      createObjectURL(value: Blob) { blob = value; return "blob:local"; },
      revokeObjectURL(value: string) { events.push("release " + value); },
    },
    setTimeout(callback: () => void) { cleanup = callback; },
  });
  const { openProgressiveDownload } = module.exports;
  const { input } = fixture();
  await downloadLocalFileProgressively({ ...input, path: "/dir/notes.html", openDestination: openProgressiveDownload });
  assert.equal(link.download, "notes.html");
  assert.equal(blob?.type, "application/octet-stream");
  assert.equal(await blob?.text(), "abcde");
  assert.deepEqual(events, ["blob:local"]);
  cleanup!();
  assert.deepEqual(events, ["blob:local", "release blob:local"]);
  const failed = await openProgressiveDownload("cancel.bin");
  await failed.write(new Uint8Array(1));
  await failed.abort();
  assert.equal(events.length, 2);
});

test("the player accepts only indices into the selected file and serializes bridge reads", async () => {
  const file = { path: "/demo.mp4", fileVersion: "v1", type: "video/mp4", size: 128 * 1024 * 1024 };
  const messages: unknown[] = [], requests: unknown[] = [];
  let release!: (value: Uint8Array) => void;
  const io: PlaybackIO = {
    async info(input) { requests.push(input); return { codec: "video/mp4", duration: 12, starts: [0, 5, 10] }; },
    async read() { return assert.fail("a large file must not be loaded as a blob"); },
    segment(input) { requests.push(input); return new Promise(resolve => { release = resolve; }); },
    post(message) { messages.push(message); },
    progress() {}, failed(reason) { assert.fail(reason); },
  };
  const session = createPlayback(file, io);
  const source = { path: file.path, fileVersion: "v1" };
  await session.receive({ op: "ready", streaming: true });
  assert.deepEqual(requests, [source]);
  assert.equal(messages.length, 1);
  assert.doesNotMatch(JSON.stringify(messages), /demo\.mp4|v1/);
  for (const index of [-1, 1.5, 4, NaN, "1"]) await session.receive({ op: "segment", index });
  assert.equal(requests.length, 1);
  const first = session.receive({ op: "segment", index: 0, path: "/another", offset: 123 });
  await session.receive({ op: "segment", index: 0 });
  assert.deepEqual(requests, [source, { ...source, index: 0, offset: 0 }]);
  release(new Uint8Array([0, 1, 2]));
  await first;
  assert.equal(messages.length, 2);
  const seek = session.receive({ op: "segment", index: 3 });
  assert.deepEqual(requests.at(-1), { ...source, index: 3, offset: 0 });
  session.stop();
  release(new Uint8Array([4]));
  await seek;
  assert.equal(messages.length, 2, "stale bytes must not reach a replacement frame");
});

test("native JS engines can send arbitrary bytes even without browser base64 helpers", () => {
  const encode = runInNewContext("(" + encodeBytes.toString() + ")");
  for (const n of [0, 1, 2, 3, 3072, 3073, 786431]) {
    const data = Uint8Array.from({ length: n + 4 }, (_, i) => i * 251).subarray(3, 3 + n);
    Object.defineProperty(data, "toBase64", { value: undefined });
    assert.ok(encode(data) === Buffer.from(data).toString("base64"), String(n));
  }
});

test("unsupported streaming is bounded, pinned to the original and never accepts short reads", async () => {
  const file = { path: "/demo.mp4", type: "video/mp4", fileVersion: "v2", size: 256 * 1024 * 1024 };
  const errors: string[] = [], requests: unknown[] = [];
  const io: PlaybackIO = {
    async info() { return null; },
    async read(input) { requests.push(input); return new Uint8Array(1); },
    async segment() { return assert.fail(); },
    post() {}, progress() {}, failed(reason) { errors.push(reason); },
  };
  const large = createPlayback(file, io);
  await large.receive({ op: "ready", streaming: false });
  await large.receive("next");
  assert.deepEqual(errors, ["mediaLarge"]);
  assert.deepEqual(requests, []);
  const small = createPlayback({ ...file, size: 3 }, io);
  await small.receive({ op: "ready", streaming: false });
  await small.receive("next");
  assert.deepEqual(requests, [{ path: "/demo.mp4", fileVersion: "v2", offset: 0, length: 3 }]);
  assert.deepEqual(errors, ["mediaLarge", "mediaError"]);
});

test("a decoder error while another part is being fetched never strands the fallback", async () => {
  const file = { path: "/demo.mp4", fileVersion: "v1", type: "video/mp4", size: 15 };
  const messages: unknown[] = [];
  let release!: (value: Uint8Array) => void;
  const session = createPlayback(file, {
    async info() { return { codec: "video/mp4", duration: 10, starts: [0] }; },
    async read() { return new Uint8Array(15); },
    segment() { return new Promise(resolve => { release = resolve; }); },
    post(message) { messages.push(message); }, progress() {}, failed(reason) { assert.fail(reason); },
  });
  await session.receive({ op: "ready", streaming: true });
  const first = session.receive({ op: "segment", index: 0 });
  await session.receive("fallback");
  release(new Uint8Array([0]));
  await first;
  assert.equal(JSON.stringify(messages[1]), JSON.stringify({ op: "open", type: "video/mp4" }));
  await session.receive("next");
  assert.match(JSON.stringify(messages.at(-1)), /"op":"bytes"/);
});

// Exercise the script that actually ships, as well as the readable source.
const bundledPlayer = readFileSync("client/generated-entry.js", "utf8").match(/String\.raw`([^`]*<script>[^`]*)`/)?.[1];
const scriptTag = /<script>([\s\S]+?)<\/script>/;

test("the built player compacts only its trusted script and preserves the enclosing document", () => {
  assert.ok(bundledPlayer);
  assert.equal(bundledPlayer.replace(scriptTag, ""), playerDocument.replace(scriptTag, ""));
  assert.ok(bundledPlayer.length < playerDocument.length * 0.7);
});

function testPlayer(name: string, run: (script: string) => void) {
  for (const [label, html] of [["source", playerDocument], ["prebundle", bundledPlayer]] as const) {
    test(name + " (" + label + ")", () => {
      const script = html?.match(scriptTag)?.[1];
      assert.ok(script);
      run(script);
    });
  }
}

testPlayer("switching a Paseo tab or host pauses the hidden player without losing its position or resuming automatically", script => {
  for (const type of ["audio/mpeg", "video/mp4"]) {
    let update: ((entries: { isIntersecting: boolean; target: unknown }[]) => void) | undefined;
    let observing = false;
    const player = Object.assign(new EventTarget(), {
      paused: false, currentTime: 19, setAttribute() {}, remove() {}, canPlayType: () => "probably",
      pause() { this.paused = true; },
    });
    class Visibility {
      constructor(notify: typeof update) { update = notify; }
      observe(node: unknown) { assert.equal(node, player); observing = true; }
      disconnect() { observing = false; }
    }
    const parent = { postMessage() {} };
    const frame = Object.assign(new EventTarget(), { parent, IntersectionObserver: Visibility });
    const document = Object.assign(new EventTarget(), { hidden: false, createElement: () => player, body: { append() {} } });
    runInNewContext(script, {
      window: frame, document, IntersectionObserver: Visibility,
    });
    frame.dispatchEvent(Object.assign(new Event("message"), { data: { op: "open", type }, source: parent }));
    assert.ok(observing && update);
    update([{ target: player, isIntersecting: false }]);
    assert.equal(player.paused, false, "an iframe can report zero area before its first layout");
    update([{ target: player, isIntersecting: true }]);
    assert.equal(player.paused, false);
    update([{ target: player, isIntersecting: false }]);
    assert.equal(player.paused, true);
    update([{ target: player, isIntersecting: true }]);
    assert.equal(player.paused, true);
    assert.equal(player.currentTime, 19);
    frame.dispatchEvent(new Event("pagehide"));
    assert.equal(observing, false);
  }
});

testPlayer("the frame bounds prefetch even with delayed first samples and seeks without filling gaps", script => {
  const requests: number[] = [];
  const parent = { postMessage(v: { op: string; index: number }) {
    if (v.op === "segment") requests.push(v.index);
  } };
  const frame = Object.assign(new EventTarget(), { parent });
  const ranges = { length: 0, start: () => 1 / 12, end: () => 2 };
  const player = Object.assign(new EventTarget(), {
    paused: true, currentTime: 0, buffered: ranges, setAttribute() {}, pause() {}, remove() {},
  });
  const removed: number[] = [];
  const buffer = Object.assign(new EventTarget(), {
    buffered: ranges, appendBuffer() {}, abort() {}, remove(from: number, to: number) {
      removed.push(from, to);
      ranges.length = 0;
    },
  });
  let source!: Source;
  class Source extends EventTarget {
    static isTypeSupported() { return true; }
    constructor() { super(); source = this; }
    addSourceBuffer() { return buffer; }
  }
  const document = Object.assign(new EventTarget(), { createElement: () => player, body: { append() {} } });
  runInNewContext(script, {
    window: Object.assign(frame, { ManagedMediaSource: Source }), document, atob,
    URL: { createObjectURL: () => "blob:local" },
  });
  function send(data: unknown, from = parent) {
    frame.dispatchEvent(Object.assign(new Event("message"), { data, source: from }));
  }
  const config = { op: "open", type: "video/mp4", stream: {
    codec: "video/mp4", duration: 90, starts: Array.from({ length: 45 }, (_, i) => i * 2),
  } };
  send(config, { postMessage() { assert.fail("foreign sender"); } });
  assert.equal(source, undefined);
  send(config);
  (source as Source).dispatchEvent(new Event("sourceopen"));
  function receive(index: number) {
    send({ op: "part", bytes: "AA==", end: true, index });
    buffer.dispatchEvent(new Event("updateend"));
  }
  receive(0);
  ranges.length = 1;
  receive(1);
  assert.deepEqual(requests, [0, 1], "the paused player only needs its first keyframe group");
  player.currentTime = 79;
  player.dispatchEvent(new Event("seeking"));
  assert.deepEqual(removed, [0, 59]);
  buffer.dispatchEvent(new Event("updateend"));
  assert.deepEqual(requests, [0, 1, 40]);
  // Repeat the seek while the corresponding read is still in flight.
  player.dispatchEvent(new Event("seeking"));
  ranges.length = 1;
  ranges.start = () => 78;
  ranges.end = () => 80;
  receive(40);
  assert.deepEqual(requests, [0, 1, 40], "the in-flight group must not be fetched twice");
});

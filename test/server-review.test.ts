import assert from "node:assert/strict";
import { after, test } from "node:test";
import { execFileSync } from "node:child_process";
import { randomFillSync } from "node:crypto";
import { deflateSync } from "node:zlib";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { COMPACT_IMAGE_VIEWER_MAX_BYTES, FILE_TRANSFER_CHUNK_BYTES, reviewCommentSchema } from "../shared/review.ts";

const tempRoots: string[] = [];
const importServer = (tag: string) => import(`../server/review.ts?${tag}`);
function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "inline-review-test-"));
  tempRoots.push(root);
  return root;
}

after(() => {
  for (const root of tempRoots) rmSync(root, { recursive: true, force: true });
});

test("save resolves only after comments are durably written", async () => {
  const root = tempRoot();
  process.env.PASEO_HOME = root;
  const server = await importServer("persist-success");
  const comment = {
    id: "c1",
    agentId: "a1",
    messageId: "m1",
    paragraphIndex: 0,
    itemIndex: null,
    paragraphText: "paragraph",
    text: "comment",
    createdAt: "2026-09-22T00:00:00.000Z",
    updatedAt: "2026-09-22T00:00:00.000Z",
    revision: 1,
    status: "pending" as const,
  };
  assert.deepEqual(await server.saveComments({ agentId: "a1", comments: [comment] }), { ok: true });
  const stored = JSON.parse(readFileSync(join(root, "plugin-data/inline-review/comments.json"), "utf8"));
  assert.equal(stored.agents.a1[0].id, "c1");
});

test("save rejects when the store is unavailable", async () => {
  const root = tempRoot();
  const notDirectory = join(root, "not-a-directory");
  writeFileSync(notDirectory, "file");
  process.env.PASEO_HOME = notDirectory;
  const server = await importServer("persist-failure");
  await assert.rejects(
    server.saveComments({ agentId: "a1", comments: [] }),
    /Could not load inline-review comments/i,
  );
});

test("precise targets and general feedback survive daemon restart and device synchronization", async () => {
  const root = tempRoot();
  process.env.PASEO_HOME = root;
  const server = await importServer("target-persistence");
  const base = {
    agentId: "a1", messageId: "m1", paragraphIndex: 0, paragraphText: "source", text: "Feedback",
    createdAt: "2026-10-01T00:00:00.000Z", revision: 1, status: "pending",
  };
  const comments = [
    { ...base, id: "legacy" },
    { ...base, id: "general", paragraphIndex: -1, target: { kind: "response" } },
    { ...base, id: "cell", target: { kind: "table-cell", path: [0], row: 0, column: 1, text: "20", header: ["Name", "Price"], rowText: ["Phone", "20"] } },
    { ...base, id: "image", target: { kind: "image", path: [1], imageIndex: 1, url: "/tmp/image.png", alt: "Diagram" } },
  ].map(comment => reviewCommentSchema.parse(comment));
  await server.saveCommentDelta({ agentId: "a1", upserts: comments, deleted: [] });
  const restarted = await importServer("target-persistence-restarted");
  assert.deepEqual((await restarted.loadComments({ agentId: "a1" })).comments, comments);
  const synced = await restarted.syncComments({ agents: [{ agentId: "a1" }] });
  assert.deepEqual(synced.buckets[0].comments, comments);
  const changed = { ...comments[2], revision: 2, text: "Updated cell feedback" };
  await restarted.saveCommentDelta({ agentId: "a1", upserts: [changed], deleted: ["image"] });
  const next = await restarted.syncComments({ epoch: synced.epoch, agents: [{ agentId: "a1", revision: synced.buckets[0].revision }] });
  assert.deepEqual(next.buckets[0].comments.find((comment: { id: string }) => comment.id === "cell"), changed);
  assert.deepEqual(next.buckets[0].deleted, ["image"]);
});

test("corrupt stores fail closed instead of looking empty", async () => {
  const root = tempRoot();
  const directory = join(root, "plugin-data/inline-review");
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "comments.json"), "{not-json");
  process.env.PASEO_HOME = root;
  const server = await importServer("corrupt-store");
  await assert.rejects(server.loadComments({ agentId: "a1" }), /Could not load inline-review comments/);
  assert.equal(readFileSync(join(directory, "comments.json"), "utf8"), "{not-json");
});

test("a misplaced comment on disk cannot appear in another conversation or be overwritten", async () => {
  const root = tempRoot();
  const directory = join(root, "plugin-data/inline-review");
  mkdirSync(directory, { recursive: true });
  const file = join(directory, "comments.json");
  const misplaced = reviewCommentSchema.parse({
    id: "c", agentId: "other", messageId: "m", paragraphIndex: 0, paragraphText: "body",
    text: "Feedback", status: "pending", createdAt: "2026-10-01T00:00:00.000Z",
  });
  const original = JSON.stringify({ agents: { a: [misplaced] } });
  writeFileSync(file, original);
  process.env.PASEO_HOME = root;
  const server = await importServer("misplaced-comment");
  await assert.rejects(server.loadComments({ agentId: "a" }), /Could not load inline-review comments/);
  await assert.rejects(server.saveComments({ agentId: "a", comments: [], deleted: ["c"] }));
  assert.equal(readFileSync(file, "utf8"), original);
  writeFileSync(file, JSON.stringify({ agents: { other: [misplaced] } }));
  assert.deepEqual((await server.loadComments({ agentId: "other" })).comments, [misplaced]);
});

test("preview and download never read more than a 5 MB chunk", async () => {
  const root = tempRoot();
  process.env.PASEO_HOME = root;
  const server = await importServer("file-transfer");
  const filePath = join(root, "large.txt");
  writeFileSync(filePath, "a".repeat(FILE_TRANSFER_CHUNK_BYTES + 1024));

  const preview = await server.openLocalFile({ path: filePath, mode: "read" });
  assert.equal(preview.ok, true);
  assert.equal(preview.truncated, true);
  assert.equal(preview.content?.length, FILE_TRANSFER_CHUNK_BYTES);

  const info = await server.downloadInfo({ path: filePath });
  assert.equal(info.size, FILE_TRANSFER_CHUNK_BYTES + 1024);
  const request = { path: filePath, fileVersion: info.fileVersion, offset: 0, length: FILE_TRANSFER_CHUNK_BYTES };
  const first = await server.downloadChunk(request);
  assert.ok(first instanceof Uint8Array);
  assert.equal(first.byteLength, FILE_TRANSFER_CHUNK_BYTES);
  assert.equal(first[0], 97);
  await assert.rejects(server.downloadChunk({ ...request, length: FILE_TRANSFER_CHUNK_BYTES + 1 }), /range/);
  await assert.rejects(server.downloadChunk({ ...request, offset: FILE_TRANSFER_CHUNK_BYTES }), /range/);
  await assert.rejects(server.downloadChunk({ ...request, offset: -1 }), /range/);
  await assert.rejects(server.downloadInfo({ path: root }), /regular file/);

});

test("local image previews return a complete typed data payload", async () => {
  const root = tempRoot();
  process.env.PASEO_HOME = root;
  const server = await importServer("image-preview");
  const filePath = join(root, "pixel.png");
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
  writeFileSync(filePath, png);

  const result = await server.openLocalFile({ path: filePath, mode: "image" });
  assert.equal(result.ok, true);
  assert.equal(result.mimeType, "image/png");
  assert.deepEqual(Buffer.from(result.base64 ?? "", "base64"), png);
  const optimized = await server.openLocalFile({ path: filePath, mode: "image", optimizeImage: true });
  assert.deepEqual(Buffer.from(optimized.base64 ?? "", "base64"), png);
  assert.ok(result.fileVersion);
  const cached = await server.openLocalFile({ path: filePath, mode: "image", fileVersion: result.fileVersion });
  assert.equal(cached.unchanged, true);
  assert.equal(cached.fileVersion, result.fileVersion);
  assert.equal(cached.base64, undefined);
  writeFileSync(filePath, Buffer.concat([png, Buffer.from("changed")]));
  const changed = await server.openLocalFile({ path: filePath, mode: "image", fileVersion: result.fileVersion });
  assert.equal(changed.ok, true);
  assert.notEqual(changed.fileVersion, result.fileVersion);
  assert.ok(changed.base64);
});

function noisyPng(width: number, height: number, alpha: boolean): Buffer {
  const stride = width * (alpha ? 4 : 3) + 1;
  const pixels = randomFillSync(Buffer.alloc(stride * height));
  for (let row = 0; row < height; row++) pixels[row * stride] = 0;
  const chunk = (type: string, content: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type), content]);
    let crc = 0xffffffff;
    for (const byte of body) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
    const prefix = Buffer.alloc(4), suffix = Buffer.alloc(4);
    prefix.writeUInt32BE(content.length);
    suffix.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
    return Buffer.concat([prefix, body, suffix]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width); header.writeUInt32BE(height, 4);
  header[8] = 8; header[9] = alpha ? 6 : 2;
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]), chunk("IHDR", header), chunk("IDAT", deflateSync(pixels)), chunk("IEND", Buffer.alloc(0))]);
}

test("oversized viewer images are compressed, decodable, bounded and leave the source intact", { timeout: 120_000 }, async () => {
  const root = tempRoot();
  const server = await importServer("optimized-viewer");
  for (const alpha of [false, true]) {
    const original = noisyPng(4097, 1400, alpha);
    assert.ok(original.length > FILE_TRANSFER_CHUNK_BYTES);
    const input = join(root, alpha ? "transparent.png" : "photo.png");
    writeFileSync(input, original);
    const legacy = await server.openLocalFile({ path: input, mode: "image" });
    assert.equal(legacy.ok, false);
    const result = await server.openLocalFile({ path: input, mode: "image", optimizeImage: true });
    if (process.platform !== "darwin") {
      assert.equal(result.ok, false);
      assert.match(result.error ?? "", /unavailable on this daemon platform/);
      continue;
    }
    assert.equal(result.ok, true, result.error);
    const output = Buffer.from(result.base64 ?? "", "base64");
    assert.ok(output.length <= FILE_TRANSFER_CHUNK_BYTES);
    assert.equal(result.size, output.length);
    assert.equal(result.mimeType, alpha ? "image/png" : "image/jpeg");
    const cached = await server.openLocalFile({ path: input, mode: "image", optimizeImage: true, fileVersion: result.fileVersion });
    assert.equal(cached.unchanged, true);
    assert.equal(cached.base64, undefined);
    const derived = join(root, alpha ? "derived.png" : "derived.jpg");
    writeFileSync(derived, output);
    const info = execFileSync('/usr/bin/sips', ['--getProperty','pixelWidth','--getProperty','pixelHeight','--getProperty','hasAlpha',derived], { encoding: 'utf8', timeout: 15_000 });
    const width = Number(/pixelWidth:\s*(\d+)/.exec(info)?.[1]);
    const height = Number(/pixelHeight:\s*(\d+)/.exec(info)?.[1]);
    assert.ok(width >= 1400 && width <= 4096, info);
    assert.ok(Math.abs(width / height - 4097 / 1400) < 0.01);
    assert.equal(/hasAlpha:\s*yes/.test(info), alpha);
    assert.deepEqual(readFileSync(input), original);
    const mobile = await server.openLocalFile({ path: input, mode: "image", optimizeImage: true, imageMaxBytes: COMPACT_IMAGE_VIEWER_MAX_BYTES });
    assert.equal(mobile.ok, true, mobile.error);
    assert.ok(Buffer.from(mobile.base64 ?? "", "base64").length <= COMPACT_IMAGE_VIEWER_MAX_BYTES);
    console.log(JSON.stringify({ originalBytes: original.length, viewerBytes: output.length, width, height, alpha }));
  }
});

test("images between 3 and 5 MiB stay original on desktop and are compressed on mobile", { timeout: 120_000 }, async () => {
  const root = tempRoot(), server = await importServer("mobile-viewer-limit");
  const original = noisyPng(1400, 800, false), input = join(root, "medium.png");
  assert.ok(original.length > COMPACT_IMAGE_VIEWER_MAX_BYTES && original.length < FILE_TRANSFER_CHUNK_BYTES);
  writeFileSync(input, original);
  const desktop = await server.openLocalFile({ path: input, mode: "image", optimizeImage: true });
  assert.deepEqual(Buffer.from(desktop.base64 ?? "", "base64"), original);
  const mobile = await server.openLocalFile({ path: input, mode: "image", optimizeImage: true, imageMaxBytes: COMPACT_IMAGE_VIEWER_MAX_BYTES });
  if (process.platform === "darwin") {
    assert.equal(mobile.ok, true, mobile.error);
    assert.ok(Buffer.from(mobile.base64 ?? "", "base64").length <= COMPACT_IMAGE_VIEWER_MAX_BYTES);
    assert.equal(mobile.mimeType, "image/jpeg");
    assert.deepEqual(readFileSync(input), original);
  } else {
    assert.equal(mobile.ok, false);
    assert.match(mobile.error ?? "", /unavailable on this daemon platform/);
  }
});

test("the normal file preview recognizes images instead of reporting binary", async () => {
  const root = tempRoot();
  process.env.PASEO_HOME = root;
  const server = await importServer("file-preview-image");
  const filePath = join(root, "pixel.png");
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
  writeFileSync(filePath, png);

  const result = await server.openLocalFile({ path: filePath, mode: "read" });
  assert.equal(result.ok, true);
  assert.equal(result.binary, undefined);
  assert.equal(result.mimeType, "image/png");
  assert.deepEqual(Buffer.from(result.base64 ?? "", "base64"), png);

  const largePath = join(root, "large.png");
  const largePng = Buffer.alloc(FILE_TRANSFER_CHUNK_BYTES + 1);
  png.subarray(0, 8).copy(largePng);
  writeFileSync(largePath, largePng);
  const largeResult = await server.openLocalFile({ path: largePath, mode: "read" });
  assert.equal(largeResult.ok, true);
  assert.equal(largeResult.binary, undefined);
  assert.equal(largeResult.mimeType, "image/png");
  assert.equal(largeResult.truncated, true);
  assert.equal(largeResult.base64, undefined);
});

test("image metadata detection never transfers small or oversized image payloads", async () => {
  const root = tempRoot();
  process.env.PASEO_HOME = root;
  const server = await importServer("image-metadata");
  const signatures = [
    ["image/png", Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])],
    ["image/jpeg", Buffer.from([255, 216, 255, 224])],
    ["image/gif", Buffer.from("GIF89a")],
    ["image/webp", Buffer.from("RIFF\0\0\0\0WEBP")],
  ] as const;
  for (const [mimeType, signature] of signatures) {
    for (const size of [64, COMPACT_IMAGE_VIEWER_MAX_BYTES + 1, FILE_TRANSFER_CHUNK_BYTES + 1]) {
      const bytes = Buffer.alloc(size, 1);
      signature.copy(bytes);
      const path = join(root, "extensionless-image");
      writeFileSync(path, bytes);
      const detected = await server.openLocalFile({ path, mode: "read", imageMetadataOnly: true });
      assert.deepEqual(detected, { ok: true, mimeType, size });
      assert.deepEqual(readFileSync(path), bytes, "metadata detection preserves the original");
    }
  }
});

test("image metadata detection keeps text, binary, missing-file and directory previews intact", async () => {
  const root = tempRoot();
  process.env.PASEO_HOME = root;
  const server = await importServer("image-metadata-fallbacks");
  for (const [name, bytes] of [
    ["empty", Buffer.alloc(0)],
    ["short", Buffer.from("hello")],
    ["source.ts", Buffer.from("const text = 'ordinary source';\n".repeat(8))],
    ["binary", Buffer.from([0, 0, 1, 0, 2])],
  ] as const) {
    const path = join(root, name);
    writeFileSync(path, bytes);
    assert.deepEqual(
      await server.openLocalFile({ path, mode: "read", imageMetadataOnly: true }),
      await server.openLocalFile({ path, mode: "read" }),
    );
  }
  for (const path of [root, join(root, "missing")]) {
    assert.equal((await server.openLocalFile({ path, mode: "read", imageMetadataOnly: true })).ok, false);
  }
});

test("download rejects a same-size file replacement between chunks", async () => {
  const root = tempRoot();
  process.env.PASEO_HOME = root;
  const server = await importServer("file-version");
  const filePath = join(root, "changing.txt");
  const size = FILE_TRANSFER_CHUNK_BYTES + 16;
  writeFileSync(filePath, "a".repeat(size));
  const { fileVersion } = await server.downloadInfo({ path: filePath });
  await server.downloadChunk({ path: filePath, fileVersion, offset: 0, length: FILE_TRANSFER_CHUNK_BYTES });
  writeFileSync(filePath, "b".repeat(size));
  const changedTime = new Date(Date.now() + 2000);
  utimesSync(filePath, changedTime, changedTime);
  await assert.rejects(server.downloadChunk({
    path: filePath, offset: FILE_TRANSFER_CHUNK_BYTES, length: 16, fileVersion,
  }), /changed during download/);
});

test("stale comment revisions cannot overwrite newer server state", async () => {
  const root = tempRoot();
  process.env.PASEO_HOME = root;
  const server = await importServer("comment-revision");
  const base = {
    id: "shared",
    agentId: "a1",
    messageId: "m1",
    paragraphIndex: 0,
    itemIndex: null,
    paragraphText: "paragraph",
    createdAt: "2026-09-22T00:00:00.000Z",
    status: "pending" as const,
  };
  await server.saveComments({
    agentId: "a1",
    comments: [{ ...base, text: "new", revision: 2, updatedAt: "2026-09-22T00:02:00.000Z" }],
  });
  await server.saveComments({
    agentId: "a1",
    comments: [{ ...base, text: "stale", revision: 1, updatedAt: "2026-09-22T00:01:00.000Z" }],
  });
  const loaded = await server.loadComments({ agentId: "a1" });
  assert.equal(loaded.comments[0].text, "new");
  assert.equal(loaded.comments[0].revision, 2);
});

test("comment sync revisions change only for semantic mutations", async () => {
  const root = tempRoot();
  process.env.PASEO_HOME = root;
  const server = await importServer("comment-sync-revisions");
  const comment = {
    id: "c1", agentId: "a1", messageId: "m1", paragraphIndex: 0, itemIndex: null,
    paragraphText: "p", text: "first", createdAt: "2026-09-22T00:00:00.000Z",
    updatedAt: "2026-09-22T00:00:00.000Z", revision: 1, status: "pending" as const,
  };
  const initial = await server.syncComments({ agents: [{ agentId: "a1" }] });
  assert.equal(initial.buckets[0].revision, 0);
  await server.saveComments({ agentId: "a1", comments: [comment] });
  const changed = await server.syncComments({ epoch: initial.epoch, agents: [{ agentId: "a1", revision: 0 }] });
  assert.equal(changed.buckets[0].revision, 1);
  await server.saveComments({ agentId: "a1", comments: [comment] });
  const unchanged = await server.syncComments({
    epoch: initial.epoch,
    agents: [{ agentId: "a1", revision: changed.buckets[0].revision }],
  });
  assert.deepEqual(unchanged.buckets, []);
  await server.saveComments({ agentId: "a1", comments: [], deleted: ["c1"] });
  const deleted = await server.syncComments({
    epoch: initial.epoch,
    agents: [{ agentId: "a1", revision: changed.buckets[0].revision }],
  });
  assert.equal(deleted.buckets[0].revision, 2);
  assert.deepEqual(deleted.buckets[0].deleted, ["c1"]);
});

test("a daemon epoch replacement forces a complete comment refresh", async () => {
  const root = tempRoot();
  process.env.PASEO_HOME = root;
  const first = await importServer("comment-sync-first-process");
  const firstSync = await first.syncComments({ agents: [{ agentId: "a1" }] });
  const restarted = await importServer("comment-sync-restarted-process");
  const afterRestart = await restarted.syncComments({
    epoch: firstSync.epoch,
    agents: [{ agentId: "a1", revision: 0 }],
  });
  assert.notEqual(afterRestart.epoch, firstSync.epoch);
  assert.equal(afterRestart.buckets.length, 1);
});

test("delta saves merge only changed comments and keep tombstones authoritative", async () => {
  const root = tempRoot();
  process.env.PASEO_HOME = root;
  const server = await importServer("comment-delta-server");
  const base = {
    agentId: "a1", messageId: "m1", paragraphIndex: 0, itemIndex: null,
    paragraphText: "p", createdAt: "2026-09-22T00:00:00.000Z", status: "pending" as const,
  };
  const first = { ...base, id: "one", text: "one", revision: 1, updatedAt: "2026-09-22T00:00:01.000Z" };
  const second = { ...base, id: "two", text: "two", revision: 1, updatedAt: "2026-09-22T00:00:01.000Z" };
  await server.saveComments({ agentId: "a1", comments: [first, second] });
  await server.saveCommentDelta({
    agentId: "a1",
    upserts: [{ ...second, text: "two edited", revision: 2, updatedAt: "2026-09-22T00:00:02.000Z" }],
    deleted: ["one"],
  });
  const loaded = await server.loadComments({ agentId: "a1" });
  assert.deepEqual(loaded.comments.map((comment: { id: string; text: string }) => [comment.id, comment.text]), [["two", "two edited"]]);
  assert.deepEqual(loaded.deleted, ["one"]);
  await server.saveCommentDelta({ agentId: "a1", upserts: [first], deleted: [] });
  assert.deepEqual((await server.loadComments({ agentId: "a1" })).comments.map((comment: { id: string }) => comment.id), ["two"]);
});

test("server file and store I/O uses asynchronous handles", () => {
  const source = readFileSync(join(process.cwd(), "server/review.ts"), "utf8");
  assert.doesNotMatch(source, /\b(?:open|read|writeFile|readFile|stat|rename|mkdir|close)Sync\b/);
  assert.match(source, /node:fs\/promises/);
});

test("failed replacement never advances a revision or acknowledges an unwritten retry", async () => {
  const root = tempRoot();
  process.env.PASEO_HOME = root;
  const server = await importServer("durable-retry");
  const directory = join(root, "plugin-data/inline-review");
  const store = join(directory, "comments.json");
  const initial = await server.syncComments({ agents: [{ agentId: "a" }] });
  mkdirSync(store, { recursive: true });
  const input = {
    agentId: "a", deleted: [], upserts: [reviewCommentSchema.parse({
      id: "c", agentId: "a", messageId: "m", paragraphIndex: 0, paragraphText: "body",
      text: "feedback", createdAt: "2026-12-01", status: "pending",
    })],
  };
  await assert.rejects(server.saveCommentDelta(input));
  const unchanged = await server.syncComments({
    epoch: initial.epoch, agents: [{ agentId: "a", revision: initial.buckets[0].revision }],
  });
  assert.deepEqual(unchanged.buckets, []);
  rmSync(store, { recursive: true });
  await server.saveCommentDelta(input);
  assert.deepEqual(JSON.parse(readFileSync(store, "utf8")).agents.a, input.upserts);
});

test("concurrent saves cannot drop another agent or accept misplaced comments", async () => {
  const root = tempRoot();
  process.env.PASEO_HOME = root;
  const server = await importServer("concurrent-agents");
  const comment = (agentId: string, id: string) => reviewCommentSchema.parse({
    id, agentId, messageId: "m", paragraphIndex: 0, paragraphText: "body",
    text: "feedback", createdAt: "2026-12-01", status: "pending",
  });
  const a = comment("a", "1");
  const b = comment("b", "2");
  const c = comment("a", "3");
  await Promise.all([a, b, c].map(item => server.saveCommentDelta({
    agentId: item.agentId, upserts: [item], deleted: [],
  })));
  await assert.rejects(server.saveCommentDelta({ agentId: "a", upserts: [b], deleted: [] }), /agent/i);
  const reopened = await importServer("concurrent-agents-read");
  assert.deepEqual(await reopened.getAgentComments("a"), [a, c]);
  assert.deepEqual(await reopened.getAgentComments("b"), [b]);
});

test("clearing a large review prevents a stale device from restoring the oldest comment", async () => {
  process.env.PASEO_HOME = tempRoot();
  const server = await importServer("large-delete");
  const comment = reviewCommentSchema.parse({
    id: "c0", agentId: "a", messageId: "m", paragraphIndex: 0, paragraphText: "body",
    text: "feedback", createdAt: "2026-12-01", status: "pending",
  });
  const deleted = Array.from({ length: 205 }, (_, i) => "c" + i);
  await server.saveCommentDelta({ agentId: "a", deleted, upserts: [] });
  await server.saveCommentDelta({ agentId: "a", deleted: [], upserts: [comment] });
  assert.deepEqual(await server.getAgentComments("a"), []);
});

test("subscriptions send counts on connect, then publish only committed changes", async () => {
  process.env.PASEO_HOME = tempRoot();
  const server = await importServer("push");
  const events: unknown[] = [];
  const controller = new AbortController();
  const context = { signal: controller.signal, async push(value: unknown) { events.push(value); } };
  const unsubscribe = await server.subscribeComments({}, context);
  const comment = reviewCommentSchema.parse({
    id: "c", agentId: "a", messageId: "m", paragraphIndex: 0, paragraphText: "body",
    text: "feedback", createdAt: "2026-12-01", status: "pending",
  });
  const input = { agentId: "a", deleted: [], upserts: [comment] };
  await server.saveCommentDelta(input);
  await server.saveCommentDelta(input);
  unsubscribe();
  const release = await server.subscribeComments({}, context);
  await server.saveCommentDelta({ agentId: "a", deleted: ["c"], upserts: [] });
  release();
  await server.saveCommentDelta({ agentId: "a", deleted: ["other"], upserts: [] });
  assert.deepEqual(events, [
    { type: "snapshot", pending: [] },
    { type: "changed", agentId: "a", count: 1 },
    { type: "snapshot", pending: [{ agentId: "a", count: 1 }] },
    { type: "changed", agentId: "a", count: 0 },
  ]);
});

test("a closing subscription cannot turn a committed write into an RPC failure", async () => {
  process.env.PASEO_HOME = tempRoot();
  const server = await importServer("push-closed");
  const signal = new AbortController().signal;
  const release = await server.subscribeComments({}, {
    signal,
    push(event: { type: string }) {
      if (event.type === "changed") throw new Error("transport closed");
      return Promise.resolve();
    },
  });
  const changes: unknown[] = [];
  const releaseSecond = await server.subscribeComments({}, {
    signal, async push(value: unknown) { changes.push(value); },
  });
  const input = { agentId: "a", deleted: ["comment"], upserts: [] };
  assert.deepEqual(await server.saveCommentDelta(input), { ok: true });
  assert.deepEqual((await server.loadComments({ agentId: "a" })).deleted, ["comment"]);
  assert.deepEqual(changes.at(-1), { type: "changed", agentId: "a", count: 0 });
  release();
  releaseSecond();
});

test("file reads and downloads require an absolute path on this daemon", async () => {
  const server = await importServer("daemon-path");
  const foreign = process.platform === "win32" ? "/Users/example/notes.md" : "C:/work/notes.md";
  for (const path of [foreign, "docs/notes.md"]) {
    for (const mode of ["read", "image"] as const) {
      const result = await server.openLocalFile({ path, mode });
      assert.equal(result.ok, false);
      assert.match(result.error ?? "", /absolute/);
    }
    await assert.rejects(server.downloadInfo({ path }), /absolute/);
  }
});

test("the polling fallback can request counts without loading unseen agents' text", async () => {
  process.env.PASEO_HOME = tempRoot();
  const server = await importServer("counts-without-subscription");
  const comment = {
    agentId: "hidden", id: "c", messageId: "m", paragraphText: "body", paragraphIndex: 0,
    text: "hidden feedback", createdAt: "2026-01-01", status: "pending" as const, revision: 1,
  };
  await server.saveCommentDelta({ agentId: "hidden", upserts: [comment], deleted: [] });
  const initial = await server.syncComments({ agents: [{ agentId: "visible" }] });
  assert.equal(initial.pending, undefined);
  const recent = { epoch: initial.epoch, agents: [{ agentId: "visible", revision: initial.buckets[0].revision }] };
  const polled = await server.syncComments({ ...recent, includePending: true });
  assert.deepEqual(polled.buckets, []);
  assert.deepEqual(polled.pending, [{ agentId: "hidden", count: 1 }]);
  await server.saveCommentDelta({ agentId: "hidden", upserts: [], deleted: [comment.id] });
  assert.deepEqual((await server.syncComments({ ...recent, includePending: true })).pending, []);
});

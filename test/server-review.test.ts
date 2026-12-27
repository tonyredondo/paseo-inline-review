import assert from "node:assert/strict";
import { after, test } from "node:test";
import { execFileSync } from "node:child_process";
import { randomFillSync } from "node:crypto";
import { deflateSync, gunzipSync } from "node:zlib";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { COMPACT_IMAGE_VIEWER_MAX_BYTES, FILE_TRANSFER_CHUNK_BYTES, reviewCommentSchema } from "../shared/review.ts";
import { FOLDER_PAGE_SIZE, listFolderRpc } from "../shared/folders.ts";
import { listFolder } from "../server/folders.ts";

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

test("inspect expands the daemon home and only reveals real workspace descendants in Files", async () => {
  const home = tempRoot();
  const workspaceRoot = join(home, "work");
  const external = join(home, "Library", "Application Support");
  const docs = join(workspaceRoot, "docs");
  mkdirSync(docs, { recursive: true });
  mkdirSync(external, { recursive: true });
  mkdirSync(join(workspaceRoot, ".private"));
  mkdirSync(join(workspaceRoot, "empty"));
  mkdirSync(join(workspaceRoot, "reports"));
  const reports = join(home, "Library", "reports");
  mkdirSync(reports);
  mkdirSync(join(home, "work-old"));
  writeFileSync(join(docs, ".DS_Store"), "");
  writeFileSync(join(docs, "first.txt"), "never sent by inspect");
  symlinkSync(external, join(workspaceRoot, "outside"), "junction");
  const { openLocalFile } = await importServer("folders");
  const inspect = (path: string) => openLocalFile({ mode: "inspect", path, workspaceRoot });
  const homeKey = process.platform === "win32" ? "USERPROFILE" : "HOME";
  const previous = process.env[homeKey];
  try {
    process.env[homeKey] = home;
    assert.deepEqual(await inspect("~/Library/Application Support"), { ok: true, directory: true, resolvedPath: external, home });
    assert.deepEqual(await inspect("~/work/docs/first.txt"), { ok: true, resolvedPath: join(docs, "first.txt") });
    assert.equal((await inspect("~/work/docs/")).reveal, "docs/first.txt");
    const sheet = await openLocalFile({ mode: "read", path: external, previewMetadata: true });
    assert.ok(sheet.ok && sheet.directory && sheet.resolvedPath === external);
    assert.equal((await inspect(join(workspaceRoot, "empty"))).reveal, "empty");
    // POSIX walks the symlink before evaluating "..". Windows normalizes it first.
    if (process.platform !== "win32") for (const root of [workspaceRoot, "~/work"]) {
      const sibling = await inspect(root + "/outside/../reports");
      assert.equal(sibling.resolvedPath, realpathSync(reports));
      assert.equal(sibling.reveal, undefined);
    }
    for (const dir of ["work-old", "work/outside", "work/.private"]) {
      const result = await inspect(join(home, dir));
      assert.equal(result.directory, true);
      assert.equal(result.reveal, undefined, dir);
    }
    assert.equal((await inspect("docs")).ok, false);
  } finally {
    if (previous === undefined) delete process.env[homeKey];
    else process.env[homeKey] = previous;
  }
});

test("folder pages stay bounded, stable and searchable without reading linked or nested directories", async () => {
  const path = tempRoot();
  const count = FOLDER_PAGE_SIZE * 2 + 17;
  for (let i = count; i > 0; i--) writeFileSync(join(path, `Report ${i}.txt`), "private content");
  mkdirSync(join(path, "Zeta"));
  mkdirSync(join(path, "Alpha"));
  writeFileSync(join(path, "Alpha", "nested.txt"), "not listed");
  writeFileSync(join(path, ".hidden"), "not listed by default");
  writeFileSync(join(path, "Guía #1.md"), "data");
  symlinkSync(join(path, "Alpha"), join(path, "Shortcut"), "junction");
  const first = await listFolder({ path });
  assert.ok(first.ok && first.more);
  assert.ok(listFolderRpc.output.safeParse(first).success);
  assert.equal(first.entries.length, FOLDER_PAGE_SIZE);
  assert.deepEqual(first.entries.slice(0, 2), [{ name: "Alpha", kind: "folder" }, { name: "Zeta", kind: "folder" }]);
  // An insertion before the cursor must not repeat the preceding page's last entry.
  writeFileSync(join(path, "Added.txt"), "");
  const second = await listFolder({ path, after: first.entries.at(-1) });
  assert.ok(second.ok && second.more && second.entries.length === FOLDER_PAGE_SIZE);
  const last = await listFolder({ path, after: second.entries.at(-1) });
  assert.ok(last.ok && !last.more);
  const all = [...first.entries, ...second.entries, ...last.entries];
  assert.equal(all.length, count + 4);
  assert.deepEqual(all.slice(3, -1).map(entry => entry.name),
    Array.from({ length: count }, (_, i) => `Report ${i + 1}.txt`));
  assert.deepEqual(all.at(-1), { name: "Shortcut", kind: "link" });
  assert.ok(!JSON.stringify(all).includes("private content"));
  const match = await listFolder({ path, query: ` REPORT ${count}.TXT ` });
  assert.ok(match.ok && !match.more && match.entries.length === 1);
  const accents = await listFolder({ path, query: "GUI\u0301A" });
  assert.ok(accents.ok && accents.entries[0].name.normalize() === "Guía #1.md");
  const hidden = await listFolder({ path, hidden: true, query: ".hidden" });
  assert.ok(hidden.ok && hidden.entries[0].name === ".hidden");
  const concealed = await listFolder({ path, query: ".hidden" });
  assert.ok(concealed.ok && !concealed.entries.length && concealed.hiddenMatches);
  assert.ok(!JSON.stringify(concealed).includes(".hidden"));
  const empty = await listFolder({ path: join(path, "Zeta") });
  assert.ok(empty.ok && !empty.more && !empty.entries.length && !empty.hiddenMatches);
  for (const invalid of ["../other", "//host/share", "file:///etc", "C:relative", "not-a-path\0"]) {
    assert.deepEqual(await listFolder({ path: invalid }), { ok: false, reason: "unavailable" });
  }
  assert.deepEqual(await listFolder({ path: join(path, "absent") }), { ok: false, reason: "missing" });
  assert.deepEqual(await listFolder({ path: join(path, "Report 1.txt") }), { ok: false, reason: "missing" });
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

test("only complete UTF-8 previews can supply original text for a versioned download", async () => {
  const root = tempRoot();
  const server = await importServer("text-original");
  const path = join(root, "preview.md");
  const request = { path, mode: "read" as const, imageMetadataOnly: true, previewMetadata: true };
  const text = "\ufeff# Versión\r\n" + "Repasar 📌 y 中文.\n".repeat(200);
  writeFileSync(path, text);
  const preview = await server.openLocalFile(request);
  assert.equal(preview.content, text);
  assert.equal(preview.fileVersion, (await server.downloadInfo({ path })).fileVersion);
  assert.equal((await server.openLocalFile({ path, mode: "read" })).fileVersion, undefined);
  for (const data of [Buffer.concat([Buffer.from(text), Buffer.from([0xff])]), Buffer.alloc(FILE_TRANSFER_CHUNK_BYTES + 1, 65)]) {
    writeFileSync(path, data);
    const invalid = await server.openLocalFile(request);
    assert.ok(invalid.content);
    assert.equal(invalid.fileVersion, undefined);
  }
});

test("media previews identify the original by signature and version without sending its contents", async () => {
  const root = tempRoot();
  const server = await importServer("media-probe");
  for (const [name, data, mime] of [
    ["demo.MP4", "\0\0\0\x18ftypisom\0\0\0\0isommp42", "video/mp4"],
    ["no-extension", "\0\0\0\x18ftypmp42\0\0\0\0isommp42", "video/mp4"],
    ["sound.m4a", "\0\0\0\x18ftypM4A \0\0\0\0isommp42", "audio/mp4"],
    ["sound.wav", "RIFF\0\0\0\0WAVEfmt ", "audio/wav"],
    ["voice.mp3", "ID3\x03\0\0\0\0\0\0", "audio/mpeg"],
    ["report", "%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n", "application/pdf"],
  ]) {
    const path = join(root, name);
    writeFileSync(path, data, "latin1");
    const result = await server.openLocalFile({ path, mode: "read", imageMetadataOnly: true, previewMetadata: true });
    assert.equal(result.previewType, mime, name);
    assert.equal(result.binary, true);
    assert.equal(result.mimeType, undefined, "older clients reserve mimeType for images");
    assert.equal(result.fileVersion, (await server.downloadInfo({ path })).fileVersion);
    assert.equal(result.size, data.length);
    assert.equal(result.content, undefined);
    assert.equal(result.base64, undefined);
  }
  const path = join(root, "text.mp4");
  writeFileSync(path, "plain text under the wrong extension");
  const text = await server.openLocalFile({ path, mode: "read", imageMetadataOnly: true, previewMetadata: true });
  assert.equal(text.previewType, undefined);
  assert.equal(text.content, "plain text under the wrong extension");
  const before = process.env.HOME;
  if (process.platform !== "win32") {
    try {
      process.env.HOME = root;
      const viaHome = await server.openLocalFile({ path: "~/text.mp4", mode: "read", previewMetadata: true });
      assert.equal(viaHome.resolvedPath, path);
    } finally {
      if (before === undefined) delete process.env.HOME;
      else process.env.HOME = before;
    }
  }
});

// Six 32x32 black AVC frames, one per second. The moov follows mdat. Created with
// ffmpeg -f lavfi -i color=black:s=32x32:d=6:r=1 -c:v libx264 -g 2 -bf 0
// -pix_fmt yuv420p -bsf:v filter_units=remove_types=6 fixture.mp4
const movie = Buffer.from(
  "AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAAIZnJlZQAAAHdtZGF0AAAAFGWIhAX//vfUt8yy7gcitguGP6P/AAAACUGaOxBb//" +
  "7W4AAAABRliIIBf/731LfMsu4HIrYLhj+j/wAAAAlBmjsQW//+1uAAAAAUZYiEBf/+99S3zLLuByK2C4Y/o/8AAAAJQZo7EFf//tbhAAADSW1v" +
  "b3YAAABsbXZoZAAAAAAAAAAAAAAAAAAAA+gAABdwAAEAAAEAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAQAAAAA" +
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAIAAAJzdHJhawAAAFx0a2hkAAAAAwAAAAAAAAAAAAAAAQAAAAAAABdwAAAAAAAAAAAAAAAAAAAA" +
  "AAABAAAAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAQAAAAAAgAAAAIAAAAAAAJGVkdHMAAAAcZWxzdAAAAAAAAAABAAAXcAAAAAAAAQAAAA" +
  "AB621kaWEAAAAgbWRoZAAAAAAAAAAAAAAAAAAAQAAAAYAAVcQAAAAAAC1oZGxyAAAAAAAAAAB2aWRlAAAAAAAAAAAAAAAAVmlkZW9IYW5kbGVy" +
  "AAAAAZZtaW5mAAAAFHZtaGQAAAABAAAAAAAAAAAAAAAkZGluZgAAABxkcmVmAAAAAAAAAAEAAAAMdXJsIAAAAAEAAAFWc3RibAAAAL5zdHNkAA" +
  "AAAAAAAAEAAACuYXZjMQAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAgACAASAAAAEgAAAAAAAAAARVMYXZjNjMuMjQuMTAwIGxpYngyNjQAAAAA" +
  "AAAAAAAAABj//wAAADRhdmNDAWQACv/hABdnZAAKrLIS2AiAAAADAIAAAAMBB4kTJAEABmjrw8siwP34+AAAAAAQcGFzcAAAAAEAAAABAAAAFG" +
  "J0cnQAAAAAAAAAlAAAAAAAAAAYc3R0cwAAAAAAAAABAAAABgAAQAAAAAAcc3RzcwAAAAAAAAADAAAAAQAAAAMAAAAFAAAAHHN0c2MAAAAAAAAA" +
  "AQAAAAEAAAAGAAAAAQAAACxzdHN6AAAAAAAAAAAAAAAGAAAAGAAAAA0AAAAYAAAADQAAABgAAAANAAAAFHN0Y28AAAAAAAAAAQAAADAAAABidW" +
  "R0YQAAAFptZXRhAAAAAAAAACFoZGxyAAAAAAAAAABtZGlyYXBwbAAAAAAAAAAAAAAAAC1pbHN0AAAAJal0b28AAAAdZGF0YQAAAAEAAAAATGF2" +
  "ZjYzLjE2LjEwMA==", "base64");

test("short media reads fill the exact RPC buffer across header and chunk boundaries", async () => {
  const { readPart } = await import("../server/mp4.ts");
  const { MEDIA_PART_BYTES } = await import("../shared/media.ts");
  const header = Buffer.from("init");
  const data = Buffer.alloc(MEDIA_PART_BYTES + 19, 0x5c);
  data[MEDIA_PART_BYTES - 4] = 0xff;
  const segment = { header, start: 17, end: data.length };
  const index = { info: { codec: "video/mp4", duration: 1, starts: [0] }, fragment: () => segment };
  const reads: Uint8Array[] = [];
  const file = {
    async read(bytes: Uint8Array, offset: number, length: number, position: number) {
      reads.push(bytes);
      const count = Math.min(37_123, length);
      return { bytesRead: data.copy(bytes, offset, position, position + count) };
    },
  } as unknown as Parameters<typeof readPart>[0];
  const first = await readPart(file, index, 1, 0);
  assert.equal(first.byteLength, MEDIA_PART_BYTES);
  assert.ok(reads.length > 1 && reads.every(b => b === first), "avoid copying the entire payload per part");
  reads.length = 0;
  const last = await readPart(file, index, 1, MEDIA_PART_BYTES);
  assert.equal(last.byteLength, 6);
  assert.ok(reads.length === 1 && reads[0] === last);
  assert.deepEqual(Buffer.concat([first, last]), Buffer.concat([header, data.subarray(17)]));
});

test("the daemon streams a tail-indexed MP4 and supports independent random-access fragments", async () => {
  const { mediaInfo, mediaSegment } = await import("../server/media.ts");
  const { downloadInfo } = await importServer("media-stream");
  const path = join(tempRoot(), "movie.mp4");
  writeFileSync(path, movie);
  const source = { path, fileVersion: (await downloadInfo({ path })).fileVersion };
  const info = await mediaInfo(source);
  assert.ok(info);
  assert.match(info.codec, /video\/mp4.*avc1\./);
  assert.deepEqual(info.starts, [0, 2, 4]);
  assert.equal(info.duration, 6);
  const part = (index: number, offset = 0) => mediaSegment({ ...source, index, offset });
  const init = Buffer.from(await part(0));
  assert.ok(init.includes("mvex") && !init.includes("mdat"));
  const last = Buffer.from(await part(3));
  assert.ok(last.includes("moof") && last.includes("tfdt"));
  const samples = last.subarray(last.indexOf("mdat") + 4);
  assert.deepEqual(samples, movie.subarray(movie.indexOf("moov") - 4 - samples.length, movie.indexOf("moov") - 4));
  assert.ok(samples.length > 12);
  assert.notDeepEqual(await part(1), await part(3));
  const alreadyFragmented = join(tempRoot(), "fragmented.mp4");
  const pieces = await Promise.all([0, 1, 2, 3].map(i => part(i)));
  writeFileSync(alreadyFragmented, Buffer.concat(pieces));
  const copy = { path: alreadyFragmented, fileVersion: (await downloadInfo({ path: alreadyFragmented })).fileVersion };
  assert.deepEqual(await mediaInfo(copy), info, "an existing fragment index must remain seekable");
  for (const index of [0, 3, 1, 2]) {
    assert.deepEqual(await mediaSegment({ ...copy, index, offset: 0 }), pieces[index]);
  }
  await assert.rejects(part(4), /range|segment/i);
  await assert.rejects(part(-1), /range|segment/i);
  await assert.rejects(part(0, -1), /range|offset/i);
  await assert.rejects(part(0, init.length + 200), /range|offset/i);
  writeFileSync(path, Buffer.concat([movie, Buffer.from("new version")]));
  await assert.rejects(part(1), /changed/i);
  await assert.rejects(mediaInfo(source), /changed/i);
});

test("reordered video with AAC never duplicates bytes across media fragments", async () => {
  // Six seconds of black frames and silence, compressed with gzip -n.
  // ffmpeg -f lavfi -i color=black:s=32x32:d=6:r=4 -f lavfi -i anullsrc=channel_layout=mono:sample_rate=8000
  // -t 6 -c:v libx264 -g 8 -bf 2 -pix_fmt yuv420p -bsf:v filter_units=remove_types=6 -c:a aac fixture.mov
  const data = gunzipSync(Buffer.from(
    "H4sIAAAAAAAAA9WWTWgTQRTHZzetRo2aYqNRqm5tKwq1tlqLF2kWrVSxIIhFUNRtJmmqu03MblP10lgKflwUL2LFgoL4eVChKAq2hSKKvdWLCI" +
    "qIeLDgsYKY9T+b2Waz1vp9cJJf5s3He/Pm7bzZEEKKo8aRxCFDkggRSbYm3s42GkF7h0YVA+1A5EQPmWdmxu+cPtb0rLHh3PqzxBzCwAy5t0yV" +
    "V2f6B1+JZJuSCtetrVpTW1VTXY3B0BxmSu6TD3fXr75EiDQ9C/EKfS0H5LnrJEffXLk3uuWaHDu/zVthZvqHHEMz5b6ehqLKItNt5AozUppv5C" +
    "qMqDBS5jKCLXSTwoHM+Gj9yN2x3vL+t8cH7mUcE3JbcS7ye94P/gPve8h880fe1/+x92W/5L00ufelZubmsdyQE+9yLR5PYbqqpWKU5JWlIUIe" +
    "polA2DdXhPxZ7naITFk8+D4xkspByHuMg9aanm+tYV13+Zl1JQ4h5RFq6KhLIqpu5DSYXYnrekIabVOYhkbde4c1IU26TKuxKkbVJBO0mJpMWa" +
    "mYK75mdMQblXaqRjBJ/KC1tUfRX5zSLKNONyttQxSGOpKq5DQ0a5NiKBN2SDnN2imhyUjUsWUf14MsdulGiwr5pm7o1DHnAjK/xhmmzZubtrP7" +
    "xELCpxFioz0jkHdTSGpby+E1dbUO14ImC8Q6zNooUDLTfEOCrahvvdiiFoTY82M/omf4ZCQtkGmxD2+fLRv88ukTU/UnFD3B3WAEdcN6LrZrQU" +
    "xhcgm2YPd7+NgMUATOhHM6/uyYxPVDJLsn/2Rt8S/Ps9ddAV/D3B+R++quGQbmHXWGESwEs4GPMw/Mcch/Oo7THo7z9RaAcrAPsPgdB5fBfTAC" +
    "3sNNL1gMcFyEBrAf4D4QToEr4DF4CT5ia3gu4hKAoyHi8HieTpHHYrbKy2NB4FHMK1PfH1PkcYGdx/L385jdYYOT5rEe72h3zvTtQAfN5fEYz2" +
    "O/ruUZ/ds53MNz+IErh29oiVploi1MSH4zk92WFYBcYQHf26mk2OXkiyY1hev7HHbqIjq1EsmTTqcroFKAekEoYA2ykAr+QvQUBk40vyPTIAnM" +
    "qpdrB8MxJRsymvfQ3CldzT2rdaSJndI2/CqyZHZMC7n83JUy7H9LgG/1f8WdklsBS5su0Atug2HwmocH+xVWgg1gF0DMhW5wETwCo4Cl7meEcD" +
    "6oBCGwG8qL9NYEZVaScVW1Y2zd3iV6Syu7iO0R/qSsurSDGuyMLLyudybJ7J3DeCFE8UKoqWMvhK/QTx6glQoAAA==", "base64"));
  const { mediaInfo, mediaSegment } = await import("../server/media.ts");
  const { downloadInfo } = await importServer("media-bframes");
  const path = join(tempRoot(), "bframes.mov");
  writeFileSync(path, data);
  const source = { path, fileVersion: (await downloadInfo({ path })).fileVersion };
  const info = await mediaInfo(source);
  assert.deepEqual(info?.starts, [0, 2, 4]);
  const payloads = await Promise.all([1, 2, 3].map(async index => {
    const part = Buffer.from(await mediaSegment({ ...source, index, offset: 0 }));
    return part.subarray(part.indexOf("mdat") + 4);
  }));
  const original = data.subarray(data.indexOf("mdat") + 4, data.indexOf("moov") - 4);
  assert.equal(Buffer.concat(payloads).length, original.length);
  assert.deepEqual(Buffer.concat(payloads), original);
  const init = Buffer.from(await mediaSegment({ ...source, index: 0, offset: 0 }));
  const audio = init.indexOf("mp4a") - 4;
  assert.ok(audio > 0);
  assert.equal(init.readUInt16BE(audio + 16), 0, "use the ISO sample entry for QuickTime audio");
  assert.equal(init.indexOf("esds"), audio + 40);
  const esds = data.indexOf("esds") - 4;
  assert.ok(init.includes(data.subarray(esds, esds + data.readUInt32BE(esds))));
});

test("MOV streams advertise the HEVC profile, compatibility bits, tier and constraints to the device", async () => {
  const { mediaInfo } = await import("../server/media.ts");
  const { downloadInfo } = await importServer("media-hevc");
  // Only test the sample description here. The samples themselves are never read.
  for (const [type, header, codec] of [
    ["hvc1", "0101600000009000000000003c", "hvc1.1.6.L60.90"],
    ["hev1", "01628000000190010000000078", "hev1.A2.80000001.H120.90.01"],
    ["hvc1", "0201600000009000000000003c", null],
  ] as const) {
    const data = Buffer.from(movie);
    data.write(type, data.indexOf("avc1", data.indexOf("stsd")));
    const config = data.indexOf("avcC");
    data.write("hvcC", config);
    data.write(header, config + 4, "hex");
    const path = join(tempRoot(), type + ".mov");
    writeFileSync(path, data);
    const info = await mediaInfo({ path, fileVersion: (await downloadInfo({ path })).fileVersion });
    assert.equal(info?.codec ?? null, codec && `video/mp4; codecs="${codec}"`);
  }
});

test("malformed container tables and unsupported files fall back without reading sample data", async () => {
  const { mediaInfo } = await import("../server/media.ts");
  const { downloadInfo } = await importServer("media-tables");
  const root = tempRoot();
  for (const [i, offset] of [0, movie.indexOf("stsz") + 12, movie.indexOf("stco") + 12,
    movie.indexOf("stss") + 12, movie.indexOf("stsc") + 16, movie.indexOf("stts") + 12].entries()) {
    const data = Buffer.from(movie);
    data.writeUInt32BE(0xffffffff, offset);
    const path = join(root, "bad" + i + ".mp4");
    writeFileSync(path, data);
    const source = { path, fileVersion: (await downloadInfo({ path })).fileVersion };
    assert.equal(await mediaInfo(source), null, String(offset));
  }
  await assert.rejects(mediaInfo({ path: "relative.mp4", fileVersion: "v1" }), /absolute/);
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
  const desktop = await server.openLocalFile({ path: input, mode: "image", optimizeImage: true, binaryImage: true });
  assert.equal(desktop.original, true);
  assert.deepEqual(Buffer.from(desktop.base64 ?? "", "base64"), original);
  const mobile = await server.openLocalFile({ path: input, mode: "image", optimizeImage: true, binaryImage: true, imageMaxBytes: COMPACT_IMAGE_VIEWER_MAX_BYTES });
  assert.equal(mobile.original, undefined);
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

test("image identification uses bounded file headers, including HEIF compatible brands", async () => {
  const root = tempRoot(), server = await importServer("image-headers");
  const path = join(root, "Imagen");
  for (const [mime, header] of [
    ["image/heic", "00000018667479706d696631000000006d69663168656963"],
    ["image/avif", "000000146674797061766966000000006d696631"],
    ["image/tiff", "49492a0008000000"],
    ["image/tiff", "4d4d002a00000008"],
    ["image/bmp", "424d3a000000000000003600000028000000"],
  ]) {
    const bytes = Buffer.alloc(58);
    Buffer.from(header, "hex").copy(bytes);
    writeFileSync(path, bytes);
    const meta = await server.openLocalFile({ path, mode: "read", imageMetadataOnly: true });
    assert.deepEqual(meta, { ok: true, mimeType: mime, size: bytes.length });
    const direct = await server.openLocalFile({ path, mode: "image" });
    assert.equal(direct.mimeType, mime);
    assert.deepEqual(Buffer.from(direct.base64 ?? "", "base64"), bytes);
  }
  for (const bytes of [
    Buffer.from("BMP is a file format"), Buffer.from("MM\0*"), Buffer.from("<svg></svg>"),
    Buffer.from("00000010667479706d6966310000000061766966", "hex"), // outside ftyp
    Buffer.from("000000106674797069736f6d00000000", "hex"), // MP4
    Buffer.from("000000106674797068656963", "hex"), // truncated
  ]) {
    writeFileSync(path, bytes);
    assert.equal((await server.openLocalFile({ path, mode: "read", imageMetadataOnly: true })).mimeType, undefined);
    assert.equal((await server.openLocalFile({ path, mode: "image" })).ok, false);
    assert.equal((await server.localImagePreview({ path })).error, "Unsupported local image format");
  }
});

test("macOS previews convert small provider attachments even under a generated .bin name", {
  skip: process.platform !== "darwin", timeout: 60_000,
}, async () => {
  const root = tempRoot(), server = await importServer("provider-attachments");
  const png = join(root, "source.png");
  writeFileSync(png, noisyPng(48, 32, false));
  const sips = (...args: string[]) => execFileSync("/usr/bin/sips", args, { encoding: "utf8", timeout: 10_000 });
  for (const format of ["bmp", "tiff", "heic", "avif"]) {
    const generated = join(root, "source." + format);
    sips("-s", "format", format, png, "--out", generated);
    const path = join(root, "c4".repeat(32) + ".bin");
    const original = readFileSync(generated);
    writeFileSync(path, original);
    const thumbnail = await server.localImagePreview({ path, maxEdge: 320 });
    assert.ok(thumbnail.ok, format + " " + thumbnail.error);
    assert.match(thumbnail.mimeType!, /^image\/(png|jpeg)$/);
    assert.ok(thumbnail.base64);
    const request = { path, mode: "image", optimizeImage: true, imageMaxBytes: COMPACT_IMAGE_VIEWER_MAX_BYTES } as const;
    const viewer = await server.openLocalFile(request);
    assert.ok(viewer.ok, format + " " + viewer.error);
    assert.equal(viewer.original, undefined);
    assert.match(viewer.mimeType!, /^image\/(png|jpeg)$/);
    const output = Buffer.from(viewer.base64!, "base64");
    assert.ok(output.length > 0 && output.length <= request.imageMaxBytes);
    const preview = join(root, "result");
    writeFileSync(preview, output);
    assert.match(sips("-g", "pixelWidth", "-g", "pixelHeight", preview), /pixelWidth: 48\s+pixelHeight: 32/);
    const cached = await server.openLocalFile({ ...request, fileVersion: viewer.fileVersion });
    assert.equal(cached.unchanged, true);
    assert.equal(cached.base64, undefined);
    assert.deepEqual(readFileSync(path), original);
  }
});

test("a failed optimized preview keeps the file size without returning invalid image data", async () => {
  const root = tempRoot(), server = await importServer("failed-preview-size");
  const path = join(root, "Imagen");
  const bytes = Buffer.from("Not an image");
  writeFileSync(path, bytes);
  const result = await server.openLocalFile({ path, mode: "image", optimizeImage: true, imageMaxBytes: 4 });
  assert.equal(result.ok, false);
  assert.equal(result.size, bytes.length);
  assert.equal(result.base64, undefined);
});

test("an encoded space at the end of an image name never selects its trimmed neighbor", async () => {
  if (process.platform === "win32") return;
  const root = tempRoot(), server = await importServer("trailing-space");
  const path = join(root, "image ");
  const first = Buffer.from("GIF89a12"), second = Buffer.from("GIF89a34");
  writeFileSync(path.trim(), first);
  writeFileSync(path, second);
  const image = await server.openLocalFile({ path, mode: "image" });
  assert.equal(image.base64, second.toString("base64"));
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

const DAY = 86_400_000;
const now = Date.parse("2026-03-01T10:00:00Z");
function feedback(id: string, agentId = "a") {
  return reviewCommentSchema.parse({
    id, agentId, messageId: "m", paragraphIndex: 0, paragraphText: "quote " + id,
    text: "note " + id, createdAt: "2020-01-01", updatedAt: "2020-01-02", revision: 1, status: "pending",
  });
}

test("stale clear snapshots reject the whole delta and retry only matching comments after a restart", async () => {
  process.env.PASEO_HOME = tempRoot();
  const first: typeof import("../server/review.ts") = await importServer("clear-first");
  const agentId = "a";
  const original = [feedback("one"), feedback("two")];
  await first.saveComments({ agentId, comments: original });
  const { epoch, buckets } = await first.syncComments({ agents: [{ agentId }] });
  const revision = buckets[0].revision;
  const server: typeof first = await importServer("clear-restarted");
  const delta = { agentId, upserts: [feedback("three")], deleted: ["one", "two"] };
  const fresh = await server.syncComments({ agents: [{ agentId }] });
  assert.equal(fresh.buckets[0].revision, revision);
  assert.deepEqual(await server.saveCommentDelta({ ...delta, deleteFrom: { epoch, revision } }), { ok: false });
  assert.deepEqual(await server.loadComments({ agentId }), { comments: original, deleted: [] });

  // Two devices can edit at the same revision and timestamp with different anchors.
  const moved = { ...original[1], paragraphIndex: 1 };
  await server.saveCommentDelta({ agentId, upserts: [moved], deleted: [] });
  assert.deepEqual(await server.saveCommentDelta({ ...delta, deleteFrom: { epoch: fresh.epoch, revision } }), { ok: false });
  assert.deepEqual(await server.loadComments({ agentId }), { comments: [original[0], moved], deleted: [] });
  assert.deepEqual(await server.saveCommentDelta({ ...delta, deleteIfUnchanged: original }), { ok: true });
  const persisted: typeof first = await importServer("clear-persisted");
  assert.deepEqual(await persisted.loadComments({ agentId }), { comments: [moved, feedback("three")], deleted: ["one"] });
});

test("legacy sent comments get one full grace period, even across restarts", async t => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const root = process.env.PASEO_HOME = tempRoot();
  const directory = join(root, "plugin-data/inline-review");
  const file = join(directory, "comments.json");
  mkdirSync(directory, { recursive: true });
  const sent = { ...feedback("legacy"), status: "sent" as const };
  const draft = feedback("pending");
  writeFileSync(file, JSON.stringify({ agents: { a: [sent, draft] }, deleted: { a: ["old"] } }));
  const first = await importServer("legacy-retention");
  const initial = await first.loadComments({ agentId: "a" });
  assert.equal(initial.comments[0].sentAtMs, now);
  assert.deepEqual(initial.comments[1], draft);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).agents.a[0].sentAtMs, now);
  t.mock.timers.tick(30 * DAY - 1);
  const reopened = await importServer("legacy-restart");
  await reopened.saveComments({ agentId: "a", comments: [sent] });
  assert.deepEqual(await reopened.getAgentComments("a"), initial.comments);
  t.mock.timers.tick(1);
  assert.deepEqual(await reopened.getAgentComments("a"), [draft]);
  const stored = readFileSync(file, "utf8");
  assert.doesNotMatch(stored, /quote legacy|note legacy/);
  const restarted = await importServer("legacy-expired");
  await restarted.saveCommentDelta({ agentId: "a", upserts: [sent, feedback("old")], deleted: [] });
  assert.deepEqual(await restarted.getAgentComments("a"), [draft]);
});

test("expiry changes only affected revisions and publishes after removing the stored text", async t => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const root = process.env.PASEO_HOME = tempRoot();
  const server: typeof import("../server/review.ts") = await importServer("expiry-revisions");
  const sent = { ...feedback("sent"), status: "sent" as const, sentAtMs: now };
  const pending = feedback("draft");
  await server.saveCommentDelta({ agentId: "a", upserts: [sent, pending], deleted: [] });
  t.mock.timers.tick(DAY);
  await server.saveComments({ agentId: "b", comments: [{ ...sent, agentId: "b", sentAtMs: now + DAY }] });
  const { epoch, buckets } = await server.syncComments({ agents: [{ agentId: "a" }, { agentId: "b" }] });
  const agents = buckets.map(({ agentId, revision }) => ({ agentId, revision }));
  const events: unknown[] = [];
  const off = await server.subscribeComments({}, {
    signal: new AbortController().signal,
    async push(event) {
      events.push(event);
      if (event.type === "changed") {
        const saved = JSON.parse(readFileSync(join(root, "plugin-data/inline-review/comments.json"), "utf8"));
        events.push(saved.agents.a.length);
      }
    },
  });
  t.mock.timers.tick(29 * DAY);
  const [updates, concurrent] = await Promise.all([
    server.syncComments({ epoch, agents, includePending: true }),
    server.loadComments({ agentId: "a" }),
  ]);
  assert.deepEqual(updates.buckets, [{ ...agents[0], revision: agents[0].revision + 1, comments: [pending], deleted: ["sent"] }]);
  assert.deepEqual(concurrent, { comments: [pending], deleted: ["sent"] });
  assert.deepEqual(updates.pending, [{ agentId: "a", count: 1 }]);
  assert.deepEqual(events, [
    { type: "snapshot", pending: [{ agentId: "a", count: 1 }] },
    { type: "changed", agentId: "a", count: 1 }, 1,
  ]);
  off();
  assert.equal((await server.getAgentComments("b")).length, 1);
});

test("an offline reopen survives expiry, but stale copies and explicitly deleted IDs stay out", async t => {
  t.mock.timers.enable({ apis: ["Date"], now });
  process.env.PASEO_HOME = tempRoot();
  const server = await importServer("expiry-reopen");
  const sent = { ...feedback("c"), status: "sent" as const, sentAtMs: now };
  await server.saveComments({ agentId: "a", comments: [sent], deleted: ["manual"] });
  t.mock.timers.tick(31 * DAY);
  assert.deepEqual(await server.getAgentComments("a"), []);
  const resumed = await importServer("expiry-offline");
  await resumed.saveCommentDelta({ agentId: "a", upserts: [feedback("c"), sent], deleted: [] });
  assert.deepEqual(await resumed.getAgentComments("a"), []);
  const edited = { ...feedback("c"), revision: 2, text: "offline draft" };
  await resumed.saveCommentDelta({ agentId: "a", upserts: [edited, { ...edited, id: "manual" }], deleted: [] });
  assert.deepEqual(await resumed.getAgentComments("a"), [edited]);
  t.mock.timers.tick(35 * DAY);
  assert.deepEqual(await resumed.loadComments({ agentId: "a" }), { comments: [edited], deleted: ["manual"] });
});

test("delivery time is independent of creation and a duplicate receipt cannot extend it", async t => {
  t.mock.timers.enable({ apis: ["Date"], now });
  process.env.PASEO_HOME = tempRoot();
  const server = await importServer("expiry-receipt");
  const sent = { ...feedback("sent"), status: "sent" as const, sentAtMs: now };
  await server.saveComments({ agentId: "a", comments: [sent] });
  t.mock.timers.tick(29 * DAY);
  await server.saveCommentDelta({ agentId: "a", upserts: [{ ...sent, sentAtMs: Date.now() }], deleted: [] });
  assert.deepEqual(await server.getAgentComments("a"), [sent]);
  t.mock.timers.tick(DAY);
  assert.deepEqual(await server.getAgentComments("a"), []);
});

test("compact sync leaves historical deletion markers on the daemon", async t => {
  t.mock.timers.enable({ apis: ["Date"], now });
  process.env.PASEO_HOME = tempRoot();
  const server = await importServer("retention-compact");
  const deleted = Array.from({ length: 500 }, (_, i) => "old-" + i);
  const draft = feedback("draft");
  await server.saveComments({ agentId: "a", comments: [draft], deleted });
  const args = { agents: [{ agentId: "a" }], omitDeleted: true };
  const { buckets } = await server.syncComments(args);
  assert.deepEqual(buckets[0].comments, [draft]);
  assert.deepEqual(buckets[0].deleted, []);
  assert.deepEqual((await server.syncComments({ agents: args.agents })).buckets[0].deleted, deleted);
});

test("idle expiry spans the 32-bit timer limit and plugin shutdown cancels later work", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
  const root = process.env.PASEO_HOME = tempRoot();
  const file = join(root, "plugin-data/inline-review/comments.json");
  const server = await importServer("idle-expiry");
  const sent = { ...feedback("first"), status: "sent" as const, sentAtMs: now };
  await server.saveComments({ agentId: "a", comments: [sent] });
  t.mock.timers.tick(DAY);
  await server.saveComments({ agentId: "b", comments: [{ ...sent, agentId: "b", sentAtMs: Date.now() }] });
  t.mock.timers.tick(25 * DAY);
  // Drain the first bounded timer without performing a read at the deadline.
  await server.saveComments({ agentId: "a", comments: [] });
  assert.equal(JSON.parse(readFileSync(file, "utf8")).agents.a.length, 1);
  t.mock.timers.tick(4 * DAY);
  await server.disposeComments();
  const after = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(after.agents.a, undefined);
  assert.equal(after.agents.b.length, 1);
  t.mock.timers.tick(2 * DAY);
  await server.disposeComments();
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), after);
});

test("shutdown drains the first legacy write without attaching a late subscriber", async t => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const root = process.env.PASEO_HOME = tempRoot();
  const directory = join(root, "plugin-data/inline-review");
  const file = join(directory, "comments.json");
  mkdirSync(directory, { recursive: true });
  const sent = { ...feedback("legacy"), status: "sent" };
  writeFileSync(file, JSON.stringify({ agents: { a: [sent] } }));
  const server: typeof import("../server/review.ts") = await importServer("shutdown-during-load");
  const events: unknown[] = [];
  const subscribing = server.subscribeComments({}, {
    signal: new AbortController().signal,
    async push(event) { events.push(event); },
  });
  await server.disposeComments();
  const saved = JSON.parse(readFileSync(file, "utf8"));
  const off = await subscribing;
  off();
  assert.equal(saved.agents.a[0].sentAtMs, now);
  assert.deepEqual(events, []);
});

test("a failed expiry write publishes nothing and a retry keeps a concurrent reopen", async t => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const root = process.env.PASEO_HOME = tempRoot();
  const file = join(root, "plugin-data/inline-review/comments.json");
  const server: typeof import("../server/review.ts") = await importServer("expiry-retry");
  const sent = { ...feedback("first"), status: "sent" as const, sentAtMs: now };
  const alsoSent = { ...sent, id: "second" };
  await server.saveComments({ agentId: "a", comments: [sent, alsoSent] });
  const first = await server.syncComments({ agents: [{ agentId: "a" }] });
  const events: unknown[] = [];
  const off = await server.subscribeComments({}, {
    signal: new AbortController().signal, async push(event) { events.push(event); },
  });
  const original = readFileSync(file);
  rmSync(file);
  mkdirSync(file);
  t.mock.timers.tick(30 * DAY);
  await assert.rejects(server.loadComments({ agentId: "a" }));
  assert.deepEqual(events, [{ type: "snapshot", pending: [] }]);
  rmSync(file, { recursive: true });
  writeFileSync(file, original);
  const reopened = { ...feedback("second"), revision: 2 };
  await server.saveCommentDelta({ agentId: "a", upserts: [reopened], deleted: [] });
  const last = await server.syncComments({
    agents: [{ agentId: "a", revision: first.buckets[0].revision }], epoch: first.epoch,
  });
  assert.deepEqual(last.buckets, [{
    agentId: "a", revision: first.buckets[0].revision + 1, deleted: ["first"], comments: [reopened],
  }]);
  assert.deepEqual(events, [{ type: "snapshot", pending: [] }, { type: "changed", agentId: "a", count: 1 }]);
  off();
});

test("malformed expiry metadata never gets overwritten during legacy backfill", async () => {
  const root = process.env.PASEO_HOME = tempRoot();
  const file = join(root, "plugin-data/inline-review/comments.json");
  mkdirSync(join(root, "plugin-data/inline-review"), { recursive: true });
  const sent = { ...feedback("old"), status: "sent" as const };
  const original = JSON.stringify({ agents: { a: [sent] }, expired: { a: { id: "broken" } } });
  writeFileSync(file, original);
  const server = await importServer("bad-retention-state");
  await assert.rejects(server.loadComments({ agentId: "a" }), /Could not load/);
  assert.equal(readFileSync(file, "utf8"), original);
});

test("expiry keeps replay protection out of the active file and away from ordinary edits", async t => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const root = process.env.PASEO_HOME = tempRoot();
  const agentId = "../agent/β";
  const directory = join(root, "plugin-data/inline-review");
  const file = join(directory, "comments.json");
  const server = await importServer("expiry-index");
  const sent = Array.from({ length: 1_000 }, (_, i) => ({
    ...feedback("archived-" + i, agentId), status: "sent" as const, sentAtMs: now,
  }));
  const pending = feedback("pending", agentId);
  await server.saveComments({ agentId, comments: [...sent, pending] });
  t.mock.timers.tick(30 * DAY);
  assert.deepEqual(await server.getAgentComments(agentId), [pending]);
  const active = readFileSync(file, "utf8");
  assert.doesNotMatch(active, /archived-/);
  assert.ok(active.length < 1_000);
  const index = join(directory, "expired");
  const files = readdirSync(index);
  assert.equal(files.length, 1);
  const path = join(index, files[0]);
  const data = readFileSync(path, "utf8");
  assert.doesNotMatch(data, /quote |note /);
  assert.match(data, /archived-0/);
  const restarted = await importServer("expiry-index-restart");
  await restarted.saveCommentDelta({ agentId, upserts: sent, deleted: [] });
  assert.deepEqual(await restarted.getAgentComments(agentId), [pending]);
  const known = await restarted.syncComments({ agents: [{ agentId }], omitDeleted: true });
  assert.deepEqual(known.buckets[0].deleted, []);
  assert.equal((await restarted.loadComments({ agentId })).deleted.length, sent.length);
  rmSync(path);
  const edit = { ...pending, revision: 2, text: "latest" };
  await restarted.saveCommentDelta({ agentId, upserts: [edit], deleted: [] });
  assert.deepEqual(await restarted.getAgentComments(agentId), [edit]);
  await assert.rejects(restarted.saveCommentDelta({ agentId, upserts: [sent[0]], deleted: [] }));
  writeFileSync(path, data.slice(0, -1));
  await assert.rejects(restarted.saveCommentDelta({ agentId, upserts: [sent[0]], deleted: [] }));
  writeFileSync(path, data);
  assert.deepEqual((await restarted.loadComments({ agentId })).comments, [edit]);
});

test("expiry stays atomic across conversations when one archive is unavailable", async t => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const root = process.env.PASEO_HOME = tempRoot();
  const directory = join(root, "plugin-data/inline-review");
  const file = join(directory, "comments.json");
  mkdirSync(directory, { recursive: true });
  const agents = Array.from({ length: 10 }, (_, i) => ({ agentId: "chat-" + i }));
  const rows = Object.fromEntries(agents.map(({ agentId }) => [agentId, [
    { ...feedback("same", agentId), status: "sent", sentAtMs: now },
    feedback("pending", agentId),
  ]]));
  const original = JSON.stringify({ agents: rows });
  writeFileSync(file, original);
  const server: typeof import("../server/review.ts") = await importServer("expiry-batch");
  const first = await server.syncComments({ agents, omitDeleted: true });
  const { appendExpired } = await import("../server/expired-comments.ts");
  const index = join(directory, "expired");
  await appendExpired(index, "chat-4", 0, [["orphan", 1]]);
  const blocked = join(index, readdirSync(index)[0]);
  rmSync(blocked);
  mkdirSync(blocked);
  t.mock.timers.tick(30 * DAY);
  await assert.rejects(server.syncComments({ agents, omitDeleted: true }));
  assert.equal(readFileSync(file, "utf8"), original);
  rmSync(blocked, { recursive: true });
  const retried = await server.syncComments({ agents, epoch: first.epoch });
  assert.equal(retried.buckets.length, agents.length);
  for (const bucket of retried.buckets) {
    assert.equal(bucket.revision, 2);
    assert.deepEqual(bucket.comments, [feedback("pending", bucket.agentId)]);
    assert.deepEqual(bucket.deleted, ["same"]);
  }
});

test("repeated inserts reuse only a verified committed index and ignore failed tails", async () => {
  const { appendExpired, readExpired } = await import("../server/expired-comments.ts");
  const directory = join(tempRoot(), "expired");
  const agentId = "review";
  const first = await appendExpired(directory, agentId, 0, [["old-β", 1]]);
  const known = await readExpired(directory, agentId, first);
  assert.equal(await readExpired(directory, agentId, first), known);
  // A concurrent legacy read can still request the previous committed prefix.
  await appendExpired(directory, agentId, first, [["abandoned-after-failure", 2]]);
  assert.deepEqual(await readExpired(directory, agentId, first), new Map([["old-β", 1]]));
  const next = await appendExpired(directory, agentId, first, [["next", 2]]);
  const actual = await readExpired(directory, agentId, next);
  assert.deepEqual(actual, new Map([["old-β", 1], ["next", 2]]));
  const file = join(directory, readdirSync(directory)[0]);
  const committed = readFileSync(file);
  assert.equal(committed.length, next);
  // An invalid checkpoint must never overwrite the middle of a record.
  await assert.rejects(appendExpired(directory, agentId, next - 1, [["invalid", 3]]));
  assert.deepEqual(readFileSync(file), committed);
  rmSync(file);
  await assert.rejects(readExpired(directory, agentId, next));
  writeFileSync(file, committed.toString().replace("next", "else"));
  assert.deepEqual(await readExpired(directory, agentId, next), new Map([["old-β", 1], ["else", 2]]));
  writeFileSync(file, committed.toString().replace("2]", "x]"));
  await assert.rejects(readExpired(directory, agentId, next));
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

test("one comment change only transfers the changed range to an up-to-date client", async () => {
  process.env.PASEO_HOME = tempRoot();
  const server = await importServer("sync-patches");
  const agentId = "review";
  const rows = Array.from({ length: 240 }, (_, index) => reviewCommentSchema.parse({
    agentId, id: String(index), messageId: "m", paragraphIndex: index, paragraphText: "quote ".repeat(100),
    text: "original", createdAt: new Date(index * 1000).toISOString(), status: "pending",
  }));
  await server.saveCommentDelta({ agentId, upserts: rows, deleted: [] });
  const first = await server.syncComments({ agents: [{ agentId }], omitDeleted: true, acceptPatches: true });
  assert.deepEqual(first.buckets[0].comments, rows);
  const request = { epoch: first.epoch, agents: [{ agentId, revision: first.buckets[0].revision }],
    omitDeleted: true, acceptPatches: true };
  const edited = { ...rows[123], text: "replacement", revision: 1 };
  await server.saveCommentDelta({ agentId, upserts: [edited], deleted: [] });
  const [edit] = (await server.syncComments(request)).buckets;
  assert.deepEqual(edit.patch, { length: 240, prefix: 123, suffix: 116 });
  assert.deepEqual(edit.comments, [edited]);
  assert.ok(JSON.stringify(edit).length < 1500);
  rows[123] = edited;
  for (const change of [{ epoch: "other" }, { acceptPatches: undefined }, { omitDeleted: false }]) {
    const [full] = (await server.syncComments({ ...request, ...change })).buckets;
    assert.equal(full.patch, undefined);
    assert.deepEqual(full.comments, rows);
  }
  await server.saveCommentDelta({ agentId, upserts: [], deleted: ["123"] });
  const next = { ...request, agents: [{ agentId, revision: edit.revision }] };
  const [deletion] = (await server.syncComments(next)).buckets;
  assert.deepEqual(deletion.patch, { length: 240, prefix: 123, suffix: 116 });
  assert.deepEqual(deletion.comments, []);
  rows.splice(123, 1);
  const [missed] = (await server.syncComments(request)).buckets;
  assert.equal(missed.patch, undefined);
  assert.deepEqual(missed.comments, rows);
  const restarted = await importServer("sync-patches-restart");
  assert.deepEqual((await restarted.syncComments(next)).buckets[0].comments, rows);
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

import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createHash } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createUserImageService } from "../server/user-images.ts";
import { createUserImageLoader, disposeUserImages, retainUserImages } from "../client/user-image-store.ts";
import { userImageLookupsRpc } from "../shared/review.ts";

const sessionId = "01a0f6b5-3b31-7703-a23f-71a383ef9cc9";
const time = Date.parse("2026-10-13T14:16:16Z");
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
const roots: string[] = [];
after(async () => { for (const root of roots) await rm(root, { recursive: true, force: true }); });
async function fixture(maxScanBytes?: number) {
  const home = await mkdtemp(join(tmpdir(), "inline-review-codex-")); roots.push(home);
  const directory = join(home, "sessions", "2026", "10", "01"); await mkdir(directory, { recursive: true });
  const file = join(directory, `rollout-fixture-${sessionId}.jsonl`);
  const service = createUserImageService({ codexHome: home, maxBackupBytes: png.length, maxScanBytes });
  const request = { messageId: "client-id", text: "Photo", timestamp: time };
  return { file, service, request };
}
function row(id = "provider-id", text = "Photo", timestamp = time + 602, imagePath?: string, hasImage = true) {
  return JSON.stringify({ type: "response_item", timestamp: new Date(timestamp).toISOString(), payload: { id, role: "user", content: [
    { type: "input_text", text },
    ...(imagePath ? [{ type: "input_text", text: `<image name=[Image #1] path="${imagePath}">` }] : []),
    ...(hasImage ? [{ type: "input_image", image_url: `data:image/png;base64,${png.toString("base64")}` }] : []),
    ...(imagePath ? [{ type: "input_text", text: "</image>" }] : []),
  ] } });
}

test("long attachment lookups send only the existing index key and preserve text, time and ID matching", async () => {
  const f = await fixture();
  const text = "línea 📸\r\n".repeat(900);
  const request = { ...f.request, agentId: "a", text };
  await writeFile(f.file, row("one", text) + "\n");
  const seen: string[] = [];
  const load = createUserImageLoader(async () => { throw new Error("unexpected legacy lookup"); }, async input => {
    const body = JSON.stringify(input);
    seen.push(body);
    assert.ok(body.length < 200);
    assert.ok(!body.includes("línea"));
    const { messages: [wire] } = userImageLookupsRpc.input.parse(JSON.parse(body));
    assert.ok("textHash" in wire);
    assert.equal(wire.textHash, createHash("sha256").update(text).digest("hex"));
    return [await f.service.resolve(sessionId, wire)];
  });
  try {
    const result = await load(request);
    assert.equal(result.images.length, 1);
    assert.deepEqual(result, await f.service.resolve(sessionId, request));
    await appendFile(f.file, row("two", text) + "\n");
    assert.equal((await load(request)).status, "ambiguous");
    assert.deepEqual(await load({ ...request, messageId: "msg_one" }), result);
    assert.equal((await load({ ...request, timestamp: time + 120_000 })).status, "unavailable");
    assert.equal(seen.length, 4);
    assert.equal(userImageLookupsRpc.input.safeParse({ agentId: "a", messages: [{ ...request, textHash: "bad" }] }).success, false);
  } finally { await f.service.dispose(); }
});

test("short messages, missing Web Crypto and older daemons use the original attachment request", async () => {
  const seen: string[] = [];
  const text = "photo".repeat(400);
  const request = { agentId: "a", messageId: null, timestamp: time, text };
  let attempts = 0;
  const legacy = async (input: { text: string }) => {
    seen.push(input.text);
    return { status: "ready" as const, images: [] };
  };
  const compact = async () => { attempts++; throw new Error("Unknown RPC method: review.user-image-lookups"); };
  const load = createUserImageLoader(legacy, compact);
  await load({ ...request, text: "short" });
  await createUserImageLoader(legacy, compact, null)(request);
  await load(request);
  assert.deepEqual(seen, ["short", text, text]);
  assert.equal(attempts, 1);
  await assert.rejects(createUserImageLoader(legacy, async () => { throw new Error("offline"); })(request), /offline/);
  assert.equal(seen.length, 3);
});

test("attachment retries stay batched across timer turns and drop ready and unmounted rows", async t => {
  const timers = new Map<symbol, { run(): void; delay: number }>();
  t.mock.method(globalThis, "setTimeout", (run: () => void, delay: number) => {
    const key = Symbol();
    timers.set(key, { run, delay });
    return key;
  });
  t.mock.method(globalThis, "clearTimeout", (key: symbol) => timers.delete(key));
  t.after(disposeUserImages);
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const calls: string[][] = [], paths: string[] = [];
  const load = createUserImageLoader(async row => {
    calls.push([row.text]);
    return { status: "pending", images: [] };
  }, async ({ messages }) => {
    calls.push(messages.map(row => row.messageId!));
    return messages.map(({ messageId }) => messageId === "now" || calls.length === 4
      ? { status: "ready" as const, images: [{ path: messageId!, alt: "Image" }] }
      : { status: messageId === "late" ? "pending" as const : "error" as const, images: [] });
  });
  const rows = ["now", "late", "offline", "leave"];
  const retain = (agentId: string, messageId: string) => retainUserImages("host",
    { agentId, messageId, text: messageId, timestamp: time }, load,
    result => { if (result.images.length) paths.push(result.images[0].path); });
  const releases = rows.map(id => retain("agent", id));
  await flush();
  releases[3]();
  for (const delay of [250, 800, 2_000]) {
    // Real timers drain microtasks between callbacks. A synchronous fake
    // clock would accidentally batch separate requests in the old path.
    const pending = [...timers];
    assert.ok(pending.length);
    for (const [key, timer] of pending) {
      assert.equal(timer.delay, delay);
      timers.delete(key);
      timer.run();
      await flush();
    }
  }
  assert.deepEqual(calls, [rows, ...Array(3).fill(["late", "offline"])]);
  assert.deepEqual(paths, ["now", "late", "offline"]);
  assert.equal(timers.size, 0);
  const stop = retain("other", "retry");
  await flush();
  assert.equal(timers.size, 1);
  stop();
  assert.equal(timers.size, 0);
});

test("simultaneous attachment requests share one bounded batch per installation and agent, in row order", async () => {
  const calls: string[] = [];
  function loader(host: object, label: string) {
    return createUserImageLoader(async input => {
      calls.push(label + " legacy " + input.agentId);
      return { status: "ready", images: [] };
    }, async input => {
      const { agentId, messages } = userImageLookupsRpc.input.parse(input);
      calls.push(label + " " + agentId + " " + messages.length);
      return messages.map(row => ({ status: "ready" as const, images: [{ path: label + row.messageId, alt: "Image" }] }));
    }, undefined, host);
  }
  const host = {}, first = loader(host, "a"), second = loader(host, "a"), other = loader({}, "b");
  const results = await Promise.all(Array.from({ length: 23 }, (_, i) =>
    (i < 21 ? i % 2 ? first : second : other)({
      messageId: String(i), agentId: i === 20 ? "y" : "x", timestamp: time + i, text: i === 4 ? "A".repeat(600) : "OK",
    })));
  assert.deepEqual(calls.sort(), ["a legacy y", "a x 16", "a x 4", "b x 2"]);
  assert.deepEqual(results.map(r => r.images[0]?.path), Array.from({ length: 23 }, (_, i) =>
    i === 20 ? undefined : (i < 21 ? "a" : "b") + i));
  const one = { agentId: "x", timestamp: time, text: "short", messageId: null };
  const missing = createUserImageLoader(async () => ({ status: "unavailable", images: [] }), async () => []);
  await assert.rejects(Promise.all([missing(one), missing(one)]), /Incomplete/);
  const legacy = createUserImageLoader(async input => ({ status: "ready", images: [{ path: input.text, alt: "" }] }),
    async () => { throw new Error("Request failed: Plugin inline-review does not contribute RPC review.user-image-lookups"); });
  const old = await Promise.all([legacy(one), legacy({ ...one, text: "Second" })]);
  assert.deepEqual(old.map(r => r.images[0].path), ["short", "Second"]);
});

test("a uniquely matched iPhone attachment uses the original daemon file without decoding a backup", async () => {
  const f = await fixture(); const directory = await mkdtemp(join(tmpdir(), "paseo-attachments-")); roots.push(directory);
  const imagePath = join(directory, `${createHash("sha256").update(png).digest("hex")}.png`); await writeFile(imagePath, png);
  await writeFile(f.file, row(undefined, undefined, undefined, imagePath) + "\n");
  try {
    const result = await f.service.resolve(sessionId, f.request);
    assert.equal(result.status, "ready"); assert.equal(result.images.length, 1);
    assert.deepEqual(await readFile(result.images[0].path), png);
    assert.equal(f.service.diagnostics().cachedBytes, 0);
    await Promise.all(Array.from({ length: 10 }, () => f.service.resolve(sessionId, f.request)));
    assert.equal(f.service.diagnostics().scans, 1, "warm cards reuse the session index");
  } finally { await f.service.dispose(); }
});

test("missing originals use exact embedded copies, with one shared scan and backup", async () => {
  const f = await fixture(); await writeFile(f.file, row() + "\n");
  try {
    const results = await Promise.all(Array.from({ length: 8 }, () => f.service.resolve(sessionId, f.request)));
    assert.ok(results.every(result => result.status === "ready"));
    assert.equal(new Set(results.map(result => result.images[0].path)).size, 1);
    assert.deepEqual(await readFile(results[0].images[0].path), png);
    assert.equal(f.service.diagnostics().scans, 1); assert.equal(f.service.diagnostics().cachedBytes, png.length);
  } finally { await f.service.dispose(); }
});

test("ambiguous repeats, including a later message without media, never acquire another message's photo", async () => {
  const f = await fixture(); await writeFile(f.file, row() + "\n" + row("plain", "Photo", time + 2_000, undefined, false) + "\n");
  try {
    assert.equal((await f.service.resolve(sessionId, f.request)).status, "ambiguous");
    const exact = await f.service.resolve(sessionId, { ...f.request, messageId: "plain" });
    assert.equal(exact.status, "ready"); assert.deepEqual(exact.images, []);
    assert.equal((await f.service.resolve(sessionId, { ...f.request, text: "Other", timestamp: 1 })).status, "unavailable");
  } finally { await f.service.dispose(); }
});

test("canonical Codex message IDs and image-only messages survive host ID projection", async () => {
  const f = await fixture(); const id = "01a1359f-05f0-7d72-a57c-b88c4aab0538";
  await writeFile(f.file, row(`msg_${id}`, "") + "\n");
  try { assert.equal((await f.service.resolve(sessionId, { ...f.request, text: "", messageId: id })).images.length, 1); }
  finally { await f.service.dispose(); }
});

test("appends are incremental, incomplete records wait for completion, and truncation rebuilds the index", async () => {
  const f = await fixture(); await writeFile(f.file, row() + "\n");
  try {
    await f.service.resolve(sessionId, f.request); const initial = f.service.diagnostics().scannedBytes;
    const next = row("second", "Next", time + 100_000); await appendFile(f.file, next);
    assert.equal((await f.service.resolve(sessionId, { ...f.request, text: "Next", timestamp: time + 100_000 })).images.length, 0);
    await appendFile(f.file, "\n");
    assert.equal((await f.service.resolve(sessionId, { ...f.request, text: "Next", timestamp: time + 100_000 })).images.length, 1);
    assert.ok(f.service.diagnostics().scannedBytes < initial * 4);
    await writeFile(f.file, row("replacement", "Replaced") + "\n");
    assert.equal((await f.service.resolve(sessionId, f.request)).images.length, 0);
  } finally { await f.service.dispose(); }
});

test("backup byte eviction regenerates a previously returned path for the existing preview RPC", async () => {
  const f = await fixture(); await writeFile(f.file, row("one", "One") + "\n" + row("two", "Two") + "\n");
  try {
    const one = await f.service.resolve(sessionId, { ...f.request, messageId: "one" });
    await f.service.resolve(sessionId, { ...f.request, messageId: "two" });
    assert.equal(f.service.diagnostics().cachedBytes, png.length);
    await f.service.preparePath(one.images[0].path);
    assert.deepEqual(await readFile(one.images[0].path), png);
    assert.equal(f.service.diagnostics().cachedBytes, png.length);
  } finally { await f.service.dispose(); }
});

test("a quoted arbitrary file path cannot become an attachment, and invalid sessions fail safely", async () => {
  const f = await fixture(); const secret = join(roots[0], "not-a-paseo-image.png"); await writeFile(secret, "unrelated");
  await writeFile(f.file, row(undefined, undefined, undefined, secret) + "\n");
  try {
    const result = await f.service.resolve(sessionId, f.request);
    assert.notEqual(result.images[0].path, secret); assert.deepEqual(await readFile(result.images[0].path), png);
    assert.equal((await f.service.resolve("../other-session", f.request)).status, "error");
  } finally { await f.service.dispose(); }
});

test("large sessions index a bounded recent window and preserve backup offsets across window resets", async () => {
  const limit = 1_024; const f = await fixture(limit);
  const padding = JSON.stringify({ type: "event_msg", payload: { padding: "x".repeat(2_000) } }) + "\n";
  await writeFile(f.file, row("outside", "Boundary", time - 500) + "\n" + padding + row("boundary", "Boundary", time) + "\n" + row("recent", "Photo", time + 10_000) + "\n");
  try {
    const recent = await f.service.resolve(sessionId, { ...f.request, timestamp: time + 10_000 });
    assert.ok(f.service.diagnostics().scannedBytes <= limit, "initial reads must remain inside the scan budget");
    assert.equal(recent.status, "ready"); assert.deepEqual(await readFile(recent.images[0].path), png);
    assert.equal((await f.service.resolve(sessionId, { ...f.request, text: "Boundary" })).status, "unavailable", "a clipped time window cannot prove a unique match");
    assert.equal((await f.service.resolve(sessionId, { ...f.request, messageId: "boundary" })).status, "ready");
    const previousBytes = f.service.diagnostics().scannedBytes;
    await appendFile(f.file, padding + row("newest", "New", time + 100_000) + "\n");
    const newest = await f.service.resolve(sessionId, { ...f.request, messageId: "newest" });
    assert.equal(newest.status, "ready"); assert.deepEqual(await readFile(newest.images[0].path), png);
    assert.ok(f.service.diagnostics().scannedBytes - previousBytes <= limit);
    await f.service.preparePath(recent.images[0].path);
    assert.deepEqual(await readFile(recent.images[0].path), png);
  } finally { await f.service.dispose(); }
});

test("archiving a rollout preserves index lookup and regenerates an evicted backup", async () => {
  const f = await fixture(); await writeFile(f.file, row("one", "One") + "\n" + row("two", "Two") + "\n");
  try {
    const one = await f.service.resolve(sessionId, { ...f.request, messageId: "one" });
    await f.service.resolve(sessionId, { ...f.request, messageId: "two" });
    const archived = join(f.file, "..", "..", "..", "..", "..", "archived_sessions"); await mkdir(archived, { recursive: true });
    await rename(f.file, join(archived, `rollout-fixture-${sessionId}.jsonl`));
    await f.service.preparePath(one.images[0].path); assert.deepEqual(await readFile(one.images[0].path), png);
    assert.equal((await f.service.resolve(sessionId, { ...f.request, messageId: "one" })).status, "ready");
  } finally { await f.service.dispose(); }
});

for (const variant of ["no message ID", "unsupported image first", "both"] as const) {
  test(`a unique Codex row still restores its PNG with ${variant}`, async () => {
    const f = await fixture();
    const event = JSON.parse(row());
    if (variant !== "unsupported image first") delete event.payload.id;
    if (variant !== "no message ID") {
      event.payload.content.splice(1, 0, { type: "input_image", image_url: "data:image/tiff;base64,AA==" });
    }
    await writeFile(f.file, JSON.stringify(event) + "\n");
    try {
      const result = await f.service.resolve(sessionId, f.request);
      assert.equal(result.status, "ready", result.error ?? "Image recovery failed");
      assert.equal(result.images.length, 1);
      assert.deepEqual(await readFile(result.images[0].path), png);
    } finally {
      await f.service.dispose();
    }
  });
}

test("a later tagged attachment is never used for an earlier embedded image", async () => {
  const f = await fixture();
  const directory = await mkdtemp(join(tmpdir(), "paseo-attachments-"));
  roots.push(directory);
  const path = join(directory, `${createHash("sha256").update(png).digest("hex")}.png`);
  await writeFile(path, png);
  const event = JSON.parse(row(undefined, undefined, undefined, path));
  const gif = "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==";
  event.payload.content.splice(1, 0, { type: "input_image", image_url: "data:image/gif;base64," + gif });
  await writeFile(f.file, JSON.stringify(event) + "\n");
  try {
    const result = await f.service.resolve(sessionId, f.request);
    assert.equal(result.status, "ready", result.error ?? "Image recovery failed");
    assert.equal(result.images.length, 2);
    assert.deepEqual(await readFile(result.images[0].path), Buffer.from(gif, "base64"));
    assert.deepEqual(await readFile(result.images[1].path), png);
    assert.equal(f.service.diagnostics().cachedBytes, Buffer.byteLength(gif, "base64"));
  } finally { await f.service.dispose(); }
});

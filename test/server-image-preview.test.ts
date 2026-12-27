import assert from "node:assert/strict";
import { after, test } from "node:test";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createImagePreviewService, type ImageProcessor } from "../server/image-preview.ts";
import { imageResponse, localImageWire, openFileWire } from "../server/image-wire.ts";
import { localImagePreviewRpc, openLocalFileRpc } from "../client/image-rpc.ts";
import { COMPACT_IMAGE_VIEWER_MAX_BYTES, FILE_TRANSFER_CHUNK_BYTES, IMAGE_THUMBNAIL_MAX_BYTES } from "../shared/review.ts";

const roots: string[] = [];

test("binary and legacy image RPCs reconstruct identical previews, versions and original bytes", async () => {
  for (const [wire, rpc] of [[localImageWire, localImagePreviewRpc], [openFileWire, openLocalFileRpc]] as const) {
    assert.equal(wire.name, rpc.name);
    for (const size of [3071, 3072, 3073, IMAGE_THUMBNAIL_MAX_BYTES]) {
      const bytes = Buffer.from(Array.from({ length: size }, (_, i) => (i * 13) & 255));
      const preview = { ok: true, mimeType: "image/png", fileVersion: "1:123:5:123.9:456", base64: bytes.toString("base64"),
        ...(wire === localImageWire ? { thumbnailSize: size, originalSize: 400_000, width: 123, height: 456 } : { size, original: true }) };
      assert.deepEqual(imageResponse(preview, false), preview);
      assert.deepEqual(await rpc.output.parseAsync(preview), preview);
      const output = await wire.output.parseAsync(imageResponse(preview, true));
      assert.ok(output instanceof Uint8Array);
      assert.ok(output.length < bytes.length + 256);
      assert.deepEqual(await rpc.output.parseAsync(new Uint8Array(output)), preview);
    }
    for (const result of [{ ok: false, error: "unavailable" }, { ok: true, fileVersion: "v", unchanged: true }]) {
      assert.deepEqual(await rpc.output.parseAsync(imageResponse(result, true)), result);
    }
    for (const bytes of [[], [0, 0], [1, 0, 2], [0, 2, 123, 125, 9]]) {
      await assert.rejects(rpc.output.parseAsync(new Uint8Array(bytes)));
    }
  }
});
function imageFile(name: string): string {
  const root = mkdtempSync(join(tmpdir(), "inline-review-image-"));
  roots.push(root);
  const path = join(root, name);
  writeFileSync(path, Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  ));
  return path;
}

after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const fakeProcessor = (buffer = Buffer.from("thumbnail")): ImageProcessor => async () => ({
  buffer, mimeType: "image/webp", originalWidth: 1200, originalHeight: 800, width: 640, height: 427,
});

// File metadata and signature reads run before the processor. Synchronize on
// the processor itself so filesystem latency cannot exhaust a polling budget.
function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>(ready => { resolve = ready; });
  return { promise, resolve };
}

test("thumbnail requests are singleflight, cached, and bounded", { timeout: 10_000 }, async () => {
  const path = imageFile("singleflight.png");
  let calls = 0;
  const started = signal(), release = signal();
  const service = createImagePreviewService({
    processor: async (...args) => {
      calls += 1;
      started.resolve();
      await release.promise;
      return fakeProcessor()(...args);
    },
  });
  const first = service.request({ path });
  const second = service.request({ path });
  await started.promise;
  assert.equal(calls, 1);
  release.resolve();
  const [one, two] = await Promise.all([first, second]);
  assert.equal(one.thumbnailSize, Buffer.byteLength("thumbnail"));
  assert.deepEqual(two, one);
  const cached = await service.request({ path });
  assert.equal(calls, 1);
  assert.deepEqual(cached, one);
  assert.ok((cached.thumbnailSize ?? Infinity) <= IMAGE_THUMBNAIL_MAX_BYTES);
  assert.ok(service.diagnostics().cachedBytes >= (cached.base64?.length ?? 0));
  service.dispose();
});

test("thumbnail revalidation survives daemon cache eviction and only suppresses bytes for the matching caller", async () => {
  const path = imageFile("evicted.png");
  const service = createImagePreviewService({ processor: fakeProcessor(), cacheBytes: 0 });
  try {
    const first = await service.request({ path });
    assert.ok(first.ok && first.fileVersion && first.base64);
    assert.equal(service.diagnostics().cacheEntries, 0);
    const known = { path, knownFileVersion: first.fileVersion };
    const cold = await service.request(known);
    assert.deepEqual(cold, { ...first, unchanged: true, base64: undefined });
    const [normal, cached] = await Promise.all([service.request({ path }), service.request(known)]);
    assert.deepEqual(normal, first);
    assert.deepEqual(cached, cold);
    utimesSync(path, 1, 1);
    const changed = await service.request(known);
    assert.notEqual(changed.fileVersion, first.fileVersion);
    assert.ok(changed.base64 && !changed.unchanged);
  } finally { service.dispose(); }
});

test("server thumbnail processing concurrency never exceeds two", { timeout: 10_000 }, async () => {
  let active = 0;
  let maxActive = 0;
  const bothStarted = signal(), release = signal();
  const processor: ImageProcessor = async () => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    if (active === 2) bothStarted.resolve();
    await release.promise;
    active -= 1;
    return { buffer: Buffer.from("x"), mimeType: "image/webp", originalWidth: 1, originalHeight: 1, width: 1, height: 1 };
  };
  const service = createImagePreviewService({ processor, concurrency: 2 });
  const requests = [0, 1, 2, 3].map((index) => service.request({ path: imageFile(`${index}.png`) }));
  await bothStarted.promise;
  assert.equal(maxActive, 2);
  release.resolve();
  for (const result of await Promise.all(requests)) assert.equal(result.ok, true);
  assert.equal(maxActive, 2);
  assert.equal(service.diagnostics().maxActive, 2);
  service.dispose();
});

test("viewer derivatives have a separate high-resolution profile and retain the 5 MiB bound", async () => {
  const path = imageFile("viewer-profile.png");
  const inputs: { maxEdge: number; quality: number; maxBytes: number }[] = [];
  const service = createImagePreviewService({ processor: async (_path, input) => {
    inputs.push(input);
    return fakeProcessor(Buffer.alloc(input.maxBytes > IMAGE_THUMBNAIL_MAX_BYTES ? IMAGE_THUMBNAIL_MAX_BYTES + 1 : 32))(_path, input);
  } });
  try {
    const viewer = await service.request({ path, variant: "viewer" });
    assert.equal(viewer.ok, true);
    assert.deepEqual(inputs[0], { maxEdge: 4096, quality: 88, maxBytes: FILE_TRANSFER_CHUNK_BYTES });
    assert.ok((viewer.thumbnailSize ?? Infinity) <= FILE_TRANSFER_CHUNK_BYTES);
    const thumbnail = await service.request({ path });
    assert.equal(thumbnail.ok, true);
    assert.equal(inputs.length, 2);
    assert.ok((thumbnail.thumbnailSize ?? Infinity) <= IMAGE_THUMBNAIL_MAX_BYTES);
    assert.deepEqual(await service.request({ path, variant: "viewer" }), viewer);
    assert.equal(inputs.length, 2);
    const mobile = await service.request({ path, variant: "viewer", maxBytes: COMPACT_IMAGE_VIEWER_MAX_BYTES });
    assert.equal(mobile.ok, true);
    assert.equal(inputs.length, 3);
    assert.equal(inputs[2].maxBytes, COMPACT_IMAGE_VIEWER_MAX_BYTES);
    assert.deepEqual(await service.request({ path, variant: "viewer" }), viewer);
    assert.equal(inputs.length, 3);
  } finally { service.dispose(); }
  const oversized = createImagePreviewService({ processor: fakeProcessor(Buffer.alloc(FILE_TRANSFER_CHUNK_BYTES + 1)) });
  assert.equal((await oversized.request({ path, variant: "viewer" })).ok, false);
  const mobileOversized = createImagePreviewService({ processor: fakeProcessor(Buffer.alloc(COMPACT_IMAGE_VIEWER_MAX_BYTES + 1)) });
  assert.equal((await mobileOversized.request({ path, variant: "viewer", maxBytes: COMPACT_IMAGE_VIEWER_MAX_BYTES })).ok, false);
  mobileOversized.dispose();
  oversized.dispose();
});

test("oversized processor output and same-size file replacement are rejected", async () => {
  const oversizedPath = imageFile("oversized.png");
  const oversized = createImagePreviewService({ processor: fakeProcessor(Buffer.alloc(IMAGE_THUMBNAIL_MAX_BYTES + 1)) });
  assert.equal((await oversized.request({ path: oversizedPath })).ok, false);
  oversized.dispose();

  const replacedPath = imageFile("replaced.png");
  const replacing = createImagePreviewService({
    processor: async (...args) => {
      const original = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        "base64",
      );
      writeFileSync(replacedPath, Buffer.alloc(original.length, 1));
      const changed = new Date(Date.now() + 2000);
      utimesSync(replacedPath, changed, changed);
      return fakeProcessor()(...args);
    },
  });
  const result = await replacing.request({ path: replacedPath });
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /changed while it was being processed/);
  replacing.dispose();
});

test("unsupported input and processor failures stay explicit", async () => {
  const root = mkdtempSync(join(tmpdir(), "inline-review-image-"));
  roots.push(root);
  const unsupportedPath = join(root, "unsupported.bin");
  writeFileSync(unsupportedPath, Buffer.from("not an image"));
  let processorCalls = 0;
  const unsupported = createImagePreviewService({
    processor: async (...args) => {
      processorCalls += 1;
      return fakeProcessor()(...args);
    },
  });
  const unsupportedResult = await unsupported.request({ path: unsupportedPath });
  assert.equal(unsupportedResult.ok, false);
  assert.match(unsupportedResult.error ?? "", /Unsupported local image format/);
  assert.equal(processorCalls, 0);
  unsupported.dispose();

  const failing = createImagePreviewService({
    processor: async () => { throw new Error("processor unavailable"); },
  });
  const failedResult = await failing.request({ path: imageFile("failure.png") });
  assert.equal(failedResult.ok, false);
  assert.match(failedResult.error ?? "", /processor unavailable/);
  failing.dispose();
});

test("the production platform adapter emits a decodable bounded thumbnail", async () => {
  const path = imageFile("platform.png");
  const service = createImagePreviewService();
  const result = await service.request({ path });
  if (process.platform !== "darwin") {
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /unavailable on this daemon platform/);
    service.dispose();
    return;
  }
  assert.equal(result.ok, true);
  assert.equal(result.mimeType, "image/png");
  assert.ok((result.thumbnailSize ?? Infinity) <= IMAGE_THUMBNAIL_MAX_BYTES);
  assert.ok((result.base64?.length ?? 0) > 0);
  service.dispose();
});

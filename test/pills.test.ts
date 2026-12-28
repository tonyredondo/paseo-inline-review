import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { runInThisContext } from "node:vm";
import { build } from "esbuild";
import type { PluginClientContext, PluginSubscribeOptions, PluginSubscriptionHandle } from "@getpaseo/plugin/client";
import { reviewCommentSchema, syncCommentsRpc, type CommentChange } from "../shared/review.ts";
import { pendingCount, readStatus, registerReviewSync, retainReviewAgent, retryRead, subscribeReviewSync } from "../client/review-sync.ts";
import { addComment, clearAgent, getComments, getCommentsForAgent, persistAgentNow, removeComment, updateComment } from "../client/review-store.ts";
import { insertReview, sendReview } from "../client/review-actions.ts";

function add(agentId: string) {
  return addComment({
    agentId, messageId: "m", paragraphText: "body", paragraphIndex: 0, text: "feedback",
  });
}

function fakeClient() {
  const calls: string[][] = [];
  const events: ((event: CommentChange) => void)[] = [];
  const closes: (() => void)[] = [];
  let releases = 0;
  const client = {
    subscribe(_contract: unknown, _input: unknown, callback: (event: CommentChange) => void, options?: PluginSubscribeOptions) {
      events.push(callback);
      closes.push(() => options?.onClosed?.({}));
      const release = () => { releases++; };
      return Object.assign(release, { ready: Promise.resolve(), async release() { release(); } }) as PluginSubscriptionHandle;
    },
    async rpc(contract: { name: string }, input: { agents: { agentId: string }[] }) {
      if (contract.name === "review.save-comment-delta") return { ok: true };
      calls.push(input.agents.map(agent => agent.agentId));
      return { epoch: "live", buckets: [] };
    },
  } as unknown as PluginClientContext;
  return { client, calls, events, closes, releases: () => releases };
}

const flush = () => new Promise<void>(resolve => setImmediate(resolve));

async function buildClient() {
  // Paseo evaluates one copy per host. Share the JS realm and SDK just as the app does.
  const bundle = await build({
    stdin: {
      contents: `export { registerReviewSync, pendingCount, readStatus } from "./client/review-sync";
        export { addComment, clearAgent, getCommentsForAgent, persistAgentNow, removeComment, updateComment } from "./client/review-store";
        export { sendReview } from "./client/review-actions";`,
      resolveDir: process.cwd(),
    },
    bundle: true, write: false, format: "cjs", platform: "node", packages: "external",
  });
  const load = runInThisContext(`(require, module = {}) => {
    ${bundle.outputFiles[0].text}
    return module.exports;
  }`) as (require: NodeJS.Require) => {
    registerReviewSync: typeof registerReviewSync;
    pendingCount: typeof pendingCount;
    readStatus: typeof readStatus;
    addComment: typeof addComment;
    getCommentsForAgent: typeof getCommentsForAgent;
    clearAgent: typeof clearAgent;
    removeComment: typeof removeComment;
    persistAgentNow: typeof persistAgentNow;
    updateComment: typeof updateComment;
    sendReview: typeof sendReview;
  };
  return () => load(createRequire(import.meta.url));
}

test("two installations in one window isolate identical IDs, sends, badges and teardown", async () => {
  const load = await buildClient();
  const agentId = "shared-agent";
  function install(host: string) {
    const api = load();
    const { client, events } = fakeClient();
    const row = {
      agentId, id: "shared-comment", messageId: "shared-message", paragraphText: "body",
      paragraphIndex: 0, text: host, status: "pending", createdAt: "2026-01-01",
    };
    const writes: unknown[] = [];
    client.rpc = (async (rpc: { name: string }, input: unknown) => {
      if (rpc.name === "review.sync-comments") {
        return { epoch: host, buckets: [{ agentId, revision: 1, comments: [row], deleted: [] }] };
      }
      writes.push(input);
      return { ok: true };
    }) as PluginClientContext["rpc"];
    const sync = api.registerReviewSync(client, true);
    sync.retain(agentId);
    events[0]({ type: "snapshot", pending: [{ agentId, count: 1 }] });
    return { api, sync, writes, change: events[0] };
  }
  const a = install("Alpha"), b = install("Bravo");
  try {
    await flush();
    assert.equal(await a.api.sendReview(agentId, async text => {
      assert.match(text, /Alpha/);
      assert.doesNotMatch(text, /Bravo/);
    }), "sent");
    assert.equal(a.writes.length, 1);
    assert.equal(b.writes.length, 0);
    await a.sync.dispose();
    a.change({ type: "changed", agentId, count: 0 });
    assert.equal(b.api.pendingCount(agentId), 1);
    assert.equal(await b.api.sendReview(agentId, async text => {
      assert.match(text, /Bravo/);
      assert.doesNotMatch(text, /Alpha/);
    }), "sent");
    assert.equal(b.writes.length, 1);
  } finally { await Promise.all([a.sync.dispose(), b.sync.dispose()]); }
});

async function sharedReview(t: TestContext) {
  const load = await buildClient();
  const home = mkdtempSync(join(tmpdir(), "review-delivery-"));
  const previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  });
  const server: typeof import("../server/review.ts") = await import(`../server/review.ts?delivery=${home}`);
  t.after(() => server.disposeComments());
  const agentId = "shared-agent";
  const original = {
    agentId, id: "edited", messageId: "message", paragraphIndex: 0, paragraphText: "body",
    createdAt: "2026-01-01", revision: 1, status: "pending" as const, text: "original",
  };
  const unchanged = { ...original, id: "unchanged", text: "another comment" };
  await server.saveComments({ agentId, comments: [original, unchanged] });

  async function connect() {
    const api = load();
    const { client, events } = fakeClient();
    let hold: Promise<void> | undefined;
    let writing: Promise<void> | undefined;
    let beforeFailure: (() => Promise<void>) | undefined;
    const writes: Parameters<typeof server.saveCommentDelta>[0][] = [];
    client.rpc = (async ({ name }: { name: string }, input: unknown) => {
      if (name === "review.save-comment-delta") {
        await writing;
        const request = input as Parameters<typeof server.saveCommentDelta>[0];
        writes.push(request);
        const result = await server.saveCommentDelta(request);
        if (beforeFailure) {
          const run = beforeFailure;
          beforeFailure = undefined;
          await run();
          throw new Error("lost save response");
        }
        return result;
      }
      assert.equal(name, "review.sync-comments");
      const request = input as Parameters<typeof server.syncComments>[0];
      assert.equal(request.omitDeleted, true);
      assert.equal(request.columns, true);
      const response = await server.syncComments(syncCommentsRpc.input.parse(request));
      await hold;
      return syncCommentsRpc.output.parse(JSON.parse(JSON.stringify(response)));
    }) as PluginClientContext["rpc"];
    const sync = api.registerReviewSync(client, true);
    const off = await server.subscribeComments({}, {
      signal: new AbortController().signal,
      async push(event) { events[0](event); },
    });
    sync.retain(agentId);
    await flush();
    assert.equal(api.readStatus(agentId), "ready");
    return {
      api,
      writes,
      delayReads(until: Promise<void>) { hold = until; },
      loseResponseAfter(run: () => Promise<void>) { beforeFailure = run; },
      delayWrites() {
        let resume!: () => void;
        writing = new Promise<void>(resolve => { resume = resolve; });
        return resume;
      },
      async close() { off(); await sync.dispose(); },
    };
  }
  return { agentId, home, original, unchanged, server, connect };
}

test("sync transfers a shared code block once and restores exact anchors, versions and optional fields", async t => {
  const { agentId, original, unchanged, server, connect } = await sharedReview(t);
  const paragraphText = "```ts\n" + "const sample = 42;\n".repeat(3000) + "```";
  const comments = Array.from({ length: 12 }, (_, lineIndex) => reviewCommentSchema.parse({
    ...original, id: "line" + lineIndex, paragraphText, updatedAt: "2026-02-01",
    codeAnchor: { blockIndex: 0, lineIndex, lineText: "const sample = 42;", contextBefore: [], contextAfter: [] },
    ...(lineIndex === 2 && { status: "sent", sentAtMs: Date.now() }),
    ...(lineIndex === 3 && { messageId: null, target: null, sourceKey: "source", itemIndex: null }),
  }));
  await server.saveCommentDelta({ agentId, upserts: comments, deleted: [] });
  const expected = [original, unchanged, ...comments];
  const input = { agents: [{ agentId }], omitDeleted: true };
  const legacy = await server.syncComments(input);
  assert.deepEqual(legacy.buckets[0].comments, expected);
  const compact = await server.syncComments(syncCommentsRpc.input.parse({ ...input, columns: true }));
  const wire = JSON.stringify(syncCommentsRpc.output.parse(compact));
  assert.ok(wire.length < JSON.stringify(legacy).length / 8, "one copy of the large quote");
  const reader = await connect();
  try {
    assert.deepEqual(reader.api.getCommentsForAgent(agentId), expected);
  } finally { await reader.close(); }
});

test("incomplete columns or a missing quote never replace a good snapshot or authorize a send", async t => {
  const { agentId, original, unchanged, server } = await sharedReview(t);
  const { client, events } = fakeClient();
  const api = (await buildClient())();
  const input = { agents: [{ agentId }], columns: true };
  const result = await server.syncComments(input);
  const bucket = result.buckets[0];
  assert.ok(bucket.columns);
  let packet = result;
  client.rpc = (async () => syncCommentsRpc.output.parse(packet)) as PluginClientContext["rpc"];
  const sync = api.registerReviewSync(client, true);
  try {
    sync.retain(agentId);
    events[0]({ type: "snapshot", pending: [{ agentId, count: 2 }] });
    await flush();
    assert.equal(api.readStatus(agentId), "ready");
    for (const patch of [
      { columns: { ...bucket.columns, text: [] } },
      { columns: { ...bucket.columns, paragraphText: [1, "body"] } },
      { comments: [original] },
    ]) {
      packet = { ...result, buckets: [{ ...bucket, revision: bucket.revision + 1, ...patch }] };
      events[0]({ type: "changed", agentId, count: 2 });
      await flush();
      assert.equal(api.readStatus(agentId), "failed");
      assert.deepEqual(api.getCommentsForAgent(agentId), [original, unchanged]);
      assert.equal(await api.sendReview(agentId, async () => assert.fail()), "stale");
    }
    packet = result;
    await sync.refresh();
    assert.equal(api.readStatus(agentId), "ready");
  } finally { await sync.dispose(); }
});

test("a delayed send receipt cannot replace an edit already saved by another device", async t => {
  const { agentId, home, original, unchanged, server, connect } = await sharedReview(t);
  const sender = await connect(), editor = await connect();
  let releaseRead!: () => void;
  sender.delayReads(new Promise<void>(resolve => { releaseRead = resolve; }));
  try {
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-01-02") });
    let acknowledge!: () => void;
    const sending = sender.api.sendReview(agentId, async message => {
      assert.match(message, /original/);
      assert.match(message, /another comment/);
      await new Promise<void>(resolve => { acknowledge = resolve; });
    });
    const edited = editor.api.updateComment(original, "saved elsewhere")!;
    await editor.api.persistAgentNow(agentId);
    await flush();
    assert.equal(sender.api.readStatus(agentId), "loading");
    assert.deepEqual((await server.getAgentComments(agentId))[0], edited);
    t.mock.timers.tick(1000);
    acknowledge();
    assert.equal(await sending, "sent");
    releaseRead();
    await flush();
    const reopened = await import(`../server/review.ts?reopen=${home}`);
    const expected = [edited, { ...unchanged, status: "sent", sentAtMs: Date.now() }];
    assert.deepEqual(await reopened.getAgentComments(agentId), expected);
    for (const { api } of [sender, editor]) {
      assert.equal(api.readStatus(agentId), "ready");
      assert.deepEqual(api.getCommentsForAgent(agentId), expected);
      assert.equal(api.pendingCount(agentId), 1);
    }
  } finally {
    releaseRead();
    await Promise.all([sender.close(), editor.close()]);
  }
});

test("clearing an up-to-date review does not upload the quoted passages again", async t => {
  const { agentId, original, server, connect } = await sharedReview(t);
  const comments = Array.from({ length: 244 }, (_, i) => ({
    ...original, id: "large-" + i, paragraphText: "X".repeat(4096),
  }));
  await server.saveCommentDelta({ agentId, upserts: comments, deleted: [] });
  const clearing = await connect();
  try {
    assert.equal(clearing.api.clearAgent(agentId, clearing.api.getCommentsForAgent(agentId)), true);
    await clearing.api.persistAgentNow(agentId);
    await flush();
    assert.equal(clearing.writes.length, 1);
    assert.ok(JSON.stringify(clearing.writes).length < 8192);
    assert.deepEqual(await server.getAgentComments(agentId), []);
    assert.equal(clearing.api.pendingCount(agentId), 0);
  } finally { await clearing.close(); }
});

test("a delayed deletion cannot erase a newer edit saved on another device", async t => {
  const { agentId, original, unchanged, server, connect } = await sharedReview(t);
  const deleting = await connect(), editor = await connect();
  const resume = deleting.delayWrites();
  try {
    deleting.api.removeComment(deleting.api.getCommentsForAgent(agentId)[0]);
    const saving = deleting.api.persistAgentNow(agentId);
    const edited = editor.api.updateComment(original, "keep the new feedback")!;
    await editor.api.persistAgentNow(agentId);
    resume();
    await saving;
    await flush();
    const expected = [edited, unchanged];
    assert.deepEqual(await server.loadComments({ agentId }), { comments: expected, deleted: [] });
    for (const { api } of [deleting, editor]) {
      assert.deepEqual(api.getCommentsForAgent(agentId), expected);
      assert.equal(api.pendingCount(agentId), 2);
      assert.equal(api.readStatus(agentId), "ready");
    }
    deleting.api.removeComment(deleting.api.getCommentsForAgent(agentId)[0]);
    await deleting.api.persistAgentNow(agentId);
    await flush();
    assert.deepEqual(await server.loadComments({ agentId }), { comments: [unchanged], deleted: [edited.id] });
  } finally {
    resume();
    await Promise.all([deleting.close(), editor.close()]);
  }
});

test("losing the first save response cannot turn a queued delete into an unconditional delete", async t => {
  const { agentId, server, connect } = await sharedReview(t);
  const device = await connect(), other = await connect();
  const { api } = device;
  const local = api.addComment({ agentId, messageId: "m", paragraphText: "quote", paragraphIndex: 2, text: "first" });
  const resume = device.delayWrites();
  const log = t.mock.method(console, "error", () => {});
  try {
    device.loseResponseAfter(async () => {
      await flush();
      assert.equal(other.api.readStatus(agentId), "ready");
      assert.ok(other.api.updateComment(local, "edited elsewhere"));
      await other.api.persistAgentNow(agentId);
    });
    const first = api.persistAgentNow(agentId);
    assert.equal(api.readStatus(agentId), "ready");
    api.removeComment(local);
    const deletion = api.persistAgentNow(agentId);
    resume();
    await assert.rejects(first, /lost save response/);
    await deletion;
    await flush();
    assert.equal(log.mock.callCount(), 1);
    const saved = await server.loadComments({ agentId });
    assert.equal(saved.comments.find(c => c.id === local.id)?.text, "edited elsewhere");
    assert.deepEqual(saved.deleted, []);
    assert.deepEqual(api.getCommentsForAgent(agentId), saved.comments);
  } finally {
    resume();
    await Promise.all([device.close(), other.close()]);
  }
});

test("a delete still accepts the user's own edit if only its save response was lost", async t => {
  const { agentId, original, unchanged, server, connect } = await sharedReview(t);
  const device = await connect();
  const { api } = device;
  const edit = api.updateComment(original, "local revision")!;
  const resume = device.delayWrites();
  const log = t.mock.method(console, "error", () => {});
  try {
    device.loseResponseAfter(flush);
    const write = api.persistAgentNow(agentId);
    api.removeComment(edit);
    const deletion = api.persistAgentNow(agentId);
    resume();
    await assert.rejects(write, /lost save response/);
    await deletion;
    await flush();
    assert.equal(log.mock.callCount(), 1);
    assert.deepEqual(await server.loadComments({ agentId }), { comments: [unchanged], deleted: [edit.id] });
    assert.deepEqual(api.getCommentsForAgent(agentId), [unchanged]);
  } finally {
    resume();
    await device.close();
  }
});

test("a delayed clear only deletes the versions the user confirmed", async t => {
  const { agentId, original, unchanged, server, connect } = await sharedReview(t);
  const clearing = await connect(), sender = await connect();
  const resume = clearing.delayWrites();
  try {
    assert.equal(clearing.api.clearAgent(agentId, clearing.api.getCommentsForAgent(agentId)), true);
    const saving = clearing.api.persistAgentNow(agentId);
    const sent = { ...original, status: "sent" as const, sentAtMs: Date.now() };
    await server.saveCommentDelta({ agentId, upserts: [sent], deleted: [] });
    resume();
    await saving;
    await flush();
    assert.deepEqual(await server.loadComments({ agentId }), { comments: [sent], deleted: [unchanged.id] });
    for (const { api } of [clearing, sender]) {
      assert.deepEqual(api.getCommentsForAgent(agentId), [sent]);
      assert.equal(api.pendingCount(agentId), 0);
    }
  } finally {
    resume();
    await Promise.all([clearing.close(), sender.close()]);
  }
});

test("expiry updates live devices while a disconnected edit survives and starts a fresh period on resend", async t => {
  const { agentId, original, server, connect } = await sharedReview(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-03-01") });
  const retention = 30 * 86_400_000;
  const sender = await connect(), editor = await connect();
  const unblock = editor.delayWrites();
  try {
    assert.equal(await sender.api.sendReview(agentId, async () => {}), "sent");
    await flush();
    assert.equal(editor.api.getCommentsForAgent(agentId)[0].status, "sent");
    t.mock.timers.tick(retention - 1);
    const edited = editor.api.updateComment(original, "offline change")!;
    const saving = editor.api.persistAgentNow(agentId);
    t.mock.timers.tick(1);
    assert.deepEqual(await server.getAgentComments(agentId), []);
    await flush();
    assert.deepEqual(sender.api.getCommentsForAgent(agentId), []);
    assert.equal(editor.api.getCommentsForAgent(agentId)[0], edited);
    unblock();
    await saving;
    await flush();
    for (const { api } of [sender, editor]) {
      assert.deepEqual(api.getCommentsForAgent(agentId), [edited]);
      assert.equal(api.pendingCount(agentId), 1);
    }
    assert.equal(await editor.api.sendReview(agentId, async () => {}), "sent");
    t.mock.timers.tick(retention - 1);
    assert.equal((await server.getAgentComments(agentId)).length, 1);
    t.mock.timers.tick(1);
    assert.deepEqual(await server.getAgentComments(agentId), []);
    await server.saveCommentDelta({ agentId, upserts: [edited], deleted: [] });
    assert.deepEqual(await server.getAgentComments(agentId), []);
  } finally {
    unblock();
    await Promise.all([sender.close(), editor.close()]);
  }
});

test("mounted surfaces share one live stream and only open conversations fetch comments", async () => {
  const { client, calls, events, releases } = fakeClient();
  const sync = registerReviewSync(client, true);
  try {
    const off = retainReviewAgent("a")!;
    const alsoOff = retainReviewAgent("a")!;
    const other = retainReviewAgent("b")!;
    events[0]({ type: "snapshot", pending: [{ agentId: "hidden", count: 2 }] });
    await flush();
    assert.deepEqual(calls, [["a", "b"]]);
    assert.equal(pendingCount("hidden"), 2);
    events[0]({ type: "changed", agentId: "hidden", count: 1 });
    await flush();
    assert.equal(calls.length, 1);
    off();
    events[0]({ type: "changed", agentId: "a", count: 3 });
    await flush();
    assert.deepEqual(calls, [["a", "b"], ["a"]]);
    const leave = retainReviewAgent("c")!;
    await flush();
    assert.deepEqual(calls[2], ["c"]);
    leave();
    alsoOff();
    events[0]({ type: "changed", agentId: "a", count: 4 });
    await flush();
    assert.equal(calls.length, 3);
    sync.setActive(false);
    assert.equal(releases(), 1);
    events[0]({ type: "changed", agentId: "hidden", count: 5 });
    assert.equal(pendingCount("hidden"), 1);
    sync.setActive(true);
    events[1]({ type: "snapshot", pending: [] });
    await flush();
    assert.deepEqual(calls.at(-1), ["b"]);
    assert.equal(pendingCount("hidden"), 0);
    other();
  } finally {
    await sync.dispose();
  }
  assert.equal(releases(), 2);
  events[1]({ type: "changed", agentId: "late", count: 4 });
  assert.equal(pendingCount("late"), 0);
  assert.equal(retainReviewAgent("late"), undefined);
});

test("unmounting an agent does not clear comments or send a deletion", async () => {
  const { client } = fakeClient();
  const sync = registerReviewSync(client, true);
  try {
    const off = retainReviewAgent("kept")!;
    const comment = add("kept");
    await persistAgentNow("kept");
    off();
    assert.ok(getComments().includes(comment));
  } finally {
    await sync.dispose();
  }
});

test("a clean full sync drops expired local copies without replaying them on the next save", async () => {
  const agentId = "full-sync";
  const { client, events } = fakeClient();
  const old = {
    agentId, id: "c", messageId: "m", paragraphText: "p", paragraphIndex: 0,
    createdAt: "2020-01-01", text: "should expire", status: "sent", revision: 1,
  };
  let comments = [old];
  const writes: unknown[] = [];
  let revision = 0;
  client.rpc = (async ({ name }: { name: string }, input: unknown) => {
    if (name === "review.sync-comments") return {
      epoch: "live", buckets: [{ agentId, revision: ++revision, comments, deleted: [] }],
    };
    writes.push(input);
    return { ok: true };
  }) as PluginClientContext["rpc"];
  const sync = registerReviewSync(client, true);
  try {
    sync.retain(agentId);
    await flush();
    assert.deepEqual(getCommentsForAgent(agentId), [old]);
    comments = [];
    events[0]({ type: "changed", agentId, count: 0 });
    await flush();
    assert.deepEqual(getCommentsForAgent(agentId), []);
    const fresh = add(agentId);
    await persistAgentNow(agentId);
    assert.deepEqual(writes, [{ agentId, upserts: [fresh], deleted: [] }]);
  } finally { await sync.dispose(); }
});

test("closing the last surface releases sent history, including after a send in flight", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-03-01") });
  const agentId = "closed-review";
  const { client } = fakeClient();
  const writes: { upserts: unknown[] }[] = [];
  let saved: unknown[] = [];
  const initial = {
    agentId, id: "c", messageId: "m", paragraphText: "body", paragraphIndex: 0,
    createdAt: "2020-01-01", text: "sent", status: "sent", revision: 1,
  };
  client.rpc = (async ({ name }: { name: string }, input: unknown) => {
    if (name === "review.sync-comments") return {
      epoch: "live", buckets: [{ agentId, revision: 1, comments: [initial, ...saved], deleted: [] }],
    };
    const write = input as { upserts: unknown[] };
    writes.push(write);
    saved = write.upserts;
    return { ok: true };
  }) as PluginClientContext["rpc"];
  const sync = registerReviewSync(client, true);
  try {
    const off = sync.retain(agentId);
    const panel = sync.retain(agentId);
    await flush();
    off();
    assert.deepEqual(getCommentsForAgent(agentId), [initial]);
    panel();
    assert.deepEqual(getCommentsForAgent(agentId), []);
    assert.deepEqual(writes, []);
    const reopen = sync.retain(agentId);
    await flush();
    assert.deepEqual(getCommentsForAgent(agentId), [initial]);
    const pending = add(agentId);
    await persistAgentNow(agentId);
    await flush();
    let finish!: () => void;
    const sending = sendReview(agentId, () => new Promise(resolve => { finish = resolve; }));
    reopen();
    assert.deepEqual(getCommentsForAgent(agentId), [pending]);
    finish();
    assert.equal(await sending, "sent");
    assert.deepEqual(getCommentsForAgent(agentId), []);
    assert.deepEqual(writes, [
      { agentId, upserts: [pending], deleted: [] },
      { agentId, upserts: [{ ...pending, status: "sent", sentAtMs: Date.now() }], deleted: [] },
    ]);
  } finally { await sync.dispose(); }
});

test("a pill and a panel cannot send twice or mark a concurrent edit sent", async () => {
  const sync = registerReviewSync(fakeClient().client, true);
  try {
    sync.retain("send");
    await flush();
    const original = add("send");
    let finish!: () => void;
    const first = sendReview("send", async (message, options) => {
      assert.match(message, /^Extra context\n\nReview:/);
      assert.equal(options.activeTurnBehavior, "queue");
      await new Promise<void>(resolve => { finish = resolve; });
    }, " Extra context ");
    assert.equal(await sendReview("send", async () => assert.fail()), "busy");
    updateComment(original, "updated");
    finish();
    assert.equal(await first, "sent");
    assert.equal(getComments().find(comment => comment.id === original.id)?.status, "pending");
    assert.equal(await sendReview("send", async () => { throw new Error("offline"); }), "failed");
    assert.equal(getComments().find(comment => comment.id === original.id)?.status, "pending");
    assert.equal(await sendReview("send", async (message, options) => {
      assert.match(message, /updated/);
      assert.equal(options.activeTurnBehavior, "queue");
    }), "sent");
    assert.equal(await sendReview("send", async () => assert.fail()), "empty");
  } finally {
    await sync.dispose();
  }
});

test("a note-only review requests queue delivery once, including after a rejected send", async () => {
  const sync = registerReviewSync(fakeClient().client, true);
  try {
    sync.retain("notes");
    await flush();
    const calls: unknown[] = [];
    const send = async (message: string, options: unknown) => {
      calls.push([message, options]);
      if (calls.length === 1) throw new Error("queue unavailable");
    };
    assert.equal(await sendReview("notes", send, "  Full review  "), "failed");
    assert.deepEqual(calls, [["Full review", { activeTurnBehavior: "queue" }]]);
    assert.equal(await sendReview("notes", send, "Full review"), "sent");
    assert.deepEqual(calls, Array(2).fill(["Full review", { activeTurnBehavior: "queue" }]));
  } finally { await sync.dispose(); }
});

test("a sent review with a failed save is not offered for immediate redelivery", async () => {
  let first = true;
  const { client } = fakeClient();
  const rpc = client.rpc;
  client.rpc = (contract, input) => {
    if (first && contract.name === "review.save-comment-delta") {
      first = false;
      return Promise.reject(new Error("offline"));
    }
    return rpc(contract, input);
  };
  const sync = registerReviewSync(client, true);
  try {
    sync.retain("unsaved");
    await flush();
    add("unsaved");
    assert.equal(await sendReview("unsaved", async () => {}), "unsaved");
    assert.equal(await sendReview("unsaved", async () => assert.fail()), "empty");
  } finally {
    await sync.dispose();
  }
});

test("an unreadable comment store has a retryable state distinct from an empty review", async () => {
  const { client } = fakeClient();
  const first = client.rpc;
  client.rpc = async () => { throw new Error("unreadable"); };
  const id = "could-not-read";
  const sync = registerReviewSync(client, true);
  const statuses: string[] = [];
  const off = subscribeReviewSync(() => statuses.push(readStatus(id)));
  try {
    assert.equal(readStatus(id), "loading");
    const release = retainReviewAgent(id)!;
    await flush();
    assert.equal(readStatus(id), "failed");
    client.rpc = first;
    await retryRead();
    assert.equal(readStatus(id), "ready");
    assert.deepEqual(statuses, ["failed", "ready"]);
    release();
    assert.equal(readStatus(id), "loading");
  } finally {
    off();
    await sync.dispose();
  }
});

test("a failed subscription still updates workspace badges from visible agents' revision reads", async () => {
  const { client } = fakeClient();
  const agentId = "polled";
  const comment = {
    id: "c", agentId, messageId: "m", paragraphText: "body", paragraphIndex: 0,
    text: "pending feedback", createdAt: "2026-01-01", status: "pending" as const,
  };
  let sent = false;
  client.subscribe = () => { throw new Error("no stream"); };
  client.rpc = (async () => ({
    epoch: "live", buckets: [{
      agentId, revision: sent ? 2 : 1,
      comments: [sent ? { ...comment, status: "sent", revision: 2 } : comment], deleted: [],
    }],
  })) as PluginClientContext["rpc"];
  const sync = registerReviewSync(client, true);
  const counts: number[] = [];
  const off = subscribeReviewSync(() => counts.push(pendingCount(agentId)));
  try {
    sync.retain(agentId);
    await flush();
    assert.equal(readStatus(agentId), "ready");
    assert.equal(pendingCount(agentId), 1);
    sent = true;
    await sync.refresh();
    assert.equal(pendingCount(agentId), 0);
    assert.deepEqual([...new Set(counts)], [1, 0], "the badge rerenders even if read status stays ready");
  } finally {
    off();
    await sync.dispose();
  }
});

test("a late fallback read never rolls back the newer badge from a reconnected stream", async () => {
  const { client, events } = fakeClient();
  let resolve!: () => void;
  const waiting = new Promise<void>(done => { resolve = done; });
  const agentId = "reconnected";
  client.rpc = (async () => {
    await waiting;
    return { epoch: "live", buckets: [{ agentId, revision: 1, comments: [], deleted: [] }] };
  }) as PluginClientContext["rpc"];
  const sync = registerReviewSync(client, true);
  try {
    sync.retain(agentId);
    await flush();
    events[0]({ type: "snapshot", pending: [{ agentId, count: 2 }] });
    resolve();
    await flush();
    assert.equal(pendingCount(agentId), 2);
  } finally {
    await sync.dispose();
  }
});

test("a remote invalidation blocks stale sends through a slow read, failure and retry", async () => {
  const agentId = "slow-fleet-client";
  const comment = {
    agentId, messageId: "m", id: "c", paragraphIndex: 0, paragraphText: "body",
    text: "removed at another client", status: "pending" as const, createdAt: "2026-01-01",
  };
  const { client, events } = fakeClient();
  let rev = 1;
  let finish!: () => void;
  const delayed = new Promise<void>(resolve => { finish = resolve; });
  client.rpc = (async (rpc: { name: string }) => {
    if (rpc.name !== "review.sync-comments") return { ok: true };
    if (rev === 2) {
      await delayed;
      throw new Error("temporary disconnect");
    }
    return { epoch: "live", buckets: [{
      agentId, revision: rev,
      comments: rev === 1 ? [comment] : [], deleted: rev === 1 ? [] : [comment.id],
    }] };
  }) as PluginClientContext["rpc"];
  const sync = registerReviewSync(client, true);
  const sent: string[] = [];
  const send = async (message: string) => { sent.push(message); };
  try {
    sync.retain(agentId);
    events[0]({ type: "snapshot", pending: [{ agentId, count: 1 }] });
    await flush();
    assert.equal(readStatus(agentId), "ready");
    rev = 2;
    events[0]({ type: "changed", agentId, count: 0 });
    assert.equal(pendingCount(agentId), 0);
    assert.equal(await sendReview(agentId, send), "stale");
    assert.equal(readStatus(agentId), "loading");
    finish();
    await flush();
    assert.equal(readStatus(agentId), "failed");
    assert.equal(await sendReview(agentId, send), "stale");
    rev = 3;
    await retryRead();
    assert.equal(readStatus(agentId), "ready");
    assert.equal(await sendReview(agentId, send), "empty");
    assert.deepEqual(sent, []);
  } finally {
    finish();
    await sync.dispose();
  }
});

test("a broken subscription refreshes hidden badges without requesting their comments", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { client, events, closes } = fakeClient();
  const inputs: { includePending?: boolean; agents: { agentId: string }[] }[] = [];
  client.rpc = (async (_contract: unknown, input: typeof inputs[number]) => {
    inputs.push(input);
    return {
      epoch: "live", buckets: [],
      ...(input.includePending ? { pending: [{ agentId: "hidden", count: 3 }] } : {}),
    };
  }) as PluginClientContext["rpc"];
  const sync = registerReviewSync(client, true);
  try {
    sync.retain("visible");
    events[0]({ type: "snapshot", pending: [{ agentId: "hidden", count: 1 }] });
    await flush();
    assert.equal(pendingCount("hidden"), 1);
    assert.equal(inputs[0].includePending, undefined);
    closes[0]();
    assert.equal(readStatus("visible"), "loading");
    assert.equal(await sendReview("visible", async () => assert.fail(), "note"), "stale");
    await flush();
    assert.equal(readStatus("visible"), "ready");
    assert.deepEqual(inputs[1].agents.map(item => item.agentId), ["visible"]);
    assert.equal(inputs[1].includePending, true);
    assert.equal(pendingCount("hidden"), 3);
    t.mock.timers.tick(1000);
    events[1]({ type: "snapshot", pending: [] });
    await flush();
    assert.equal(pendingCount("hidden"), 0);
    assert.equal(inputs.length, 3);
    assert.equal(inputs[2].includePending, undefined);
  } finally { await sync.dispose(); }
});

test("a host with only a sidebar badge keeps its count current after losing the stream", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { client, events, closes } = fakeClient();
  const inputs: unknown[] = [];
  client.rpc = (async (_contract: unknown, input: unknown) => {
    inputs.push(input);
    return { epoch: "live", buckets: [], pending: [{ agentId: "sidebar", count: 4 }] };
  }) as PluginClientContext["rpc"];
  const sync = registerReviewSync(client, true);
  const off = subscribeReviewSync(() => {});
  try {
    events[0]({ type: "snapshot", pending: [{ agentId: "sidebar", count: 1 }] });
    await flush();
    assert.deepEqual(inputs, []);
    closes[0]();
    await flush();
    assert.deepEqual(inputs, [{ agents: [], epoch: undefined, includePending: true }]);
    assert.equal(pendingCount("sidebar"), 4);
    off();
    t.mock.timers.tick(70_000);
    await flush();
    assert.equal(inputs.length, 1, "no polling without a mounted surface");
  } finally { off(); await sync.dispose(); }
});

test("sidebar counts survive failed subscription retries and foreground resume", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { client } = fakeClient();
  let attempts = 0, count = 1;
  let finish!: () => void;
  const first = new Promise<void>(resolve => { finish = resolve; });
  client.subscribe = () => { attempts++; throw new Error("no stream"); };
  client.rpc = (async (_contract: unknown, input: { includePending?: boolean; agents: unknown[] }) => {
    assert.deepEqual(input.agents, []);
    assert.equal(input.includePending, true);
    await first;
    return { epoch: "e", buckets: [], pending: [{ agentId: "sidebar", count }] };
  }) as PluginClientContext["rpc"];
  const sync = registerReviewSync(client, true);
  const off = subscribeReviewSync(() => {});
  try {
    await flush();
    t.mock.timers.tick(1000);
    assert.equal(attempts, 2);
    finish();
    await flush();
    assert.equal(pendingCount("sidebar"), 1, "an unsuccessful reconnect did not supersede the read");
    sync.setActive(false);
    count = 4;
    sync.setActive(true);
    await flush();
    assert.equal(pendingCount("sidebar"), 4, "the first read after resume updates a badge-only host");
  } finally { finish(); off(); await sync.dispose(); }
});

test("an older count read cannot overwrite a stream snapshot even after the stream closes again", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { client, events, closes } = fakeClient();
  const reads: (() => void)[] = [];
  client.rpc = (async () => {
    const count = reads.length + 1;
    await new Promise<void>(resolve => reads.push(resolve));
    return { epoch: "e", buckets: [], pending: [{ agentId: "sidebar", count }] };
  }) as PluginClientContext["rpc"];
  const sync = registerReviewSync(client, true);
  const off = subscribeReviewSync(() => {});
  try {
    events[0]({ type: "snapshot", pending: [] });
    closes[0]();
    await flush();
    t.mock.timers.tick(1000);
    events[1]({ type: "snapshot", pending: [{ agentId: "sidebar", count: 5 }] });
    closes[1]();
    reads[0]();
    await flush();
    assert.equal(pendingCount("sidebar"), 5);
    reads[1]();
    await flush();
    assert.equal(pendingCount("sidebar"), 2);
  } finally { off(); await sync.dispose(); }
});

test("composer focus cannot append stale feedback or overwrite a changed prompt", async () => {
  const { client, events } = fakeClient();
  const agentId = "delayed-focus";
  const sync = registerReviewSync(client, true);
  let release!: () => void;
  let composer = {
    prompt: "Keep this",
    focus: () => new Promise<void>(resolve => { release = resolve; }),
    insertText: (text: string) => { composer = { ...composer, prompt: composer.prompt + text }; },
  };
  try {
    sync.retain(agentId);
    await flush();
    const comment = add(agentId);
    await persistAgentNow(agentId);
    await flush();
    let available = true;
    const insert = () => insertReview(agentId, () => available ? composer : undefined, "Note");
    const invalidated = insert();
    events[0]({ type: "changed", agentId, count: 0 });
    release();
    assert.equal(await invalidated, false);
    await flush();
    const changed = insert();
    updateComment(comment, "Latest feedback");
    release();
    assert.equal(await changed, false);
    assert.equal(composer.prompt, "Keep this");
    const typed = insert();
    // Paseo publishes a new snapshot. The previous object's prompt never changes.
    composer = { ...composer, prompt: composer.prompt + " draft" };
    release();
    assert.equal(await typed, false);
    assert.equal(composer.prompt, "Keep this draft");
    const closed = insert();
    available = false;
    release();
    assert.equal(await closed, false);
    assert.equal(await insert(), false);
    available = true;
    const current = composer;
    composer = { ...current, insertText() { assert.fail("stale composer handle"); } };
    const latest = insert();
    composer = current;
    release();
    assert.equal(await latest, true);
    assert.match(composer.prompt, /^Keep this draft\n\nNote\n\nReview:/);
    assert.match(composer.prompt, /Latest feedback/);
  } finally { await sync.dispose(); }
});

test("insertion excludes duplicate presses and sends, and releases the guard after focus fails", async () => {
  const agentId = "insert-once";
  const sync = registerReviewSync(fakeClient().client, true);
  const inserted: string[] = [];
  let focusCalls = 0;
  let release!: () => void;
  const focused = new Promise<void>(resolve => { release = resolve; });
  const composer = {
    prompt: "",
    async focus() {
      if (++focusCalls === 1) throw new Error("focus failed");
      await focused;
    },
    insertText: (text: string) => { inserted.push(text); },
  };
  try {
    sync.retain(agentId);
    await flush();
    const insert = () => insertReview(agentId, () => composer, "Note");
    await assert.rejects(insert(), /focus failed/);
    const first = insert(), second = insert();
    const sent = await sendReview(agentId, async () => {}, "Note");
    release();
    assert.deepEqual(await Promise.all([first, second]), [true, false]);
    assert.equal(sent, "busy");
    assert.equal(focusCalls, 2);
    assert.deepEqual(inserted, ["Note"]);
  } finally { release(); await sync.dispose(); }
});

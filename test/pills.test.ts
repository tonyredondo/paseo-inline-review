import assert from "node:assert/strict";
import { test } from "node:test";
import type { PluginClientContext, PluginSubscriptionHandle } from "@getpaseo/plugin/client";
import { type CommentChange } from "../shared/review.ts";
import { pendingCount, readStatus, registerReviewSync, retainReviewAgent, retryRead, subscribeReviewSync } from "../client/review-sync.ts";
import { addComment, getComments, persistAgentNow, registerPersist, updateComment } from "../client/review-store.ts";
import { sendReview } from "../client/review-actions.ts";

function add(agentId: string) {
  return addComment({
    agentId, messageId: "m", paragraphText: "body", paragraphIndex: 0, text: "feedback",
  });
}

function fakeClient() {
  const calls: string[][] = [];
  const events: ((event: CommentChange) => void)[] = [];
  let releases = 0;
  const client = {
    subscribe(_contract: unknown, _input: unknown, callback: (event: CommentChange) => void) {
      events.push(callback);
      const release = () => { releases++; };
      return Object.assign(release, { ready: Promise.resolve(), async release() { release(); } }) as PluginSubscriptionHandle;
    },
    async rpc(contract: { name: string }, input: { agents: { agentId: string }[] }) {
      if (contract.name === "review.save-comment-delta") return { ok: true };
      calls.push(input.agents.map(agent => agent.agentId));
      return { epoch: "live", buckets: [] };
    },
  } as unknown as PluginClientContext;
  return { client, calls, events, releases: () => releases };
}

const flush = () => new Promise<void>(resolve => setImmediate(resolve));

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
    assert.equal(calls.length, 2);
    alsoOff();
    events[0]({ type: "changed", agentId: "a", count: 4 });
    await flush();
    assert.equal(calls.length, 2);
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

test("a pill and a panel cannot send twice or mark a concurrent edit sent", async () => {
  const unregister = registerPersist(async () => {});
  try {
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
      assert.equal(options.activeTurnBehavior, "interrupt");
    }, "", "interrupt"), "sent");
    assert.equal(await sendReview("send", async () => assert.fail()), "empty");
  } finally {
    await unregister();
  }
});

test("a sent review with a failed save is not offered for immediate redelivery", async () => {
  let first = true;
  const unregister = registerPersist(async () => {
    if (first) { first = false; throw new Error("offline"); }
  });
  try {
    add("unsaved");
    assert.equal(await sendReview("unsaved", async () => {}), "unsaved");
    assert.equal(await sendReview("unsaved", async () => assert.fail()), "empty");
  } finally {
    await unregister();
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

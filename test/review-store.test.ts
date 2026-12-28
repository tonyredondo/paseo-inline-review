import assert from "node:assert/strict";
import { test } from "node:test";
import {
  addComment,
  createCommentDraft,
  clearAgent,
  editConflict,
  finishStreamingComments,
  getCommentsForAgent,
  getCommentsForSource,
  getComments,
  getPendingCount,
  hasPendingSaves,
  hasSaveError,
  subscribePersistence,
  hydrate,
  markCommentsSent,
  persistAgentNow,
  relocateComment,
  registerPersist,
  saveCommentEdit,
  subscribe,
  removeComment,
  reopenComment,
  subscribeCommentsForSource,
  updateComment,
} from "../client/review-store.ts";

test("typing updates only the open draft and recycling its input keeps the latest value", () => {
  const first = createCommentDraft("old");
  const second = createCommentDraft("");
  assert.equal(first.hasText(), true);
  assert.equal(second.hasText(), false);
  second.write(" \n\t ");
  assert.equal(second.hasText(), false);
  const changes: string[] = [];
  const unmount = first.subscribe(() => changes.push(first.read()));
  second.write("separate");
  first.write("new");
  first.write("new");
  unmount();
  first.write("new text");
  assert.deepEqual(changes, ["new"]);
  assert.equal(first.read(), "new text");
  assert.equal(second.read(), "separate");
  const close = first.subscribe(() => changes.push(first.read()));
  first.write("");
  close();
  assert.deepEqual(changes, ["new", ""]);
});

test("immediate saves are serialized and preserve the latest status", async () => {
  const agentId = `save-order-${Date.now()}`;
  const calls: Array<{
    comments: Array<{ status: "pending" | "sent" }>;
    release: () => void;
  }> = [];
  const unregister = registerPersist((input) => new Promise<void>((resolve) => {
    calls.push({ comments: input.comments, release: resolve });
  }));

  addComment({
    agentId,
    messageId: "m1",
    paragraphIndex: 0,
    paragraphText: "paragraph",
    text: "comment",
  });
  const first = persistAgentNow(agentId);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].comments[0].status, "pending");

  markCommentsSent(getCommentsForAgent(agentId));
  const second = persistAgentNow(agentId);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 1, "the second RPC waits for the first");
  calls[0].release();
  await first;
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 2);
  assert.equal(calls[1].comments[0].status, "sent");
  calls[1].release();
  await second;
  assert.equal(getComments().find((comment) => comment.agentId === agentId)?.status, "sent");
  await unregister();
});

test("immediate persistence exposes RPC failures", async () => {
  const agentId = `save-failure-${Date.now()}`;
  let attempts = 0;
  const unregister = registerPersist(async () => {
    attempts += 1;
    if (attempts === 1) throw new Error("disk full");
  });
  addComment({
    agentId,
    messageId: null,
    paragraphIndex: 0,
    paragraphText: "paragraph",
    text: "comment",
  });
  const failures: boolean[] = [];
  const release = subscribePersistence(id => { if (id === agentId) failures.push(hasSaveError(id)); });
  await assert.rejects(persistAgentNow(agentId), /disk full/);
  assert.equal(hasPendingSaves(agentId), true);
  assert.deepEqual(failures, [true]);
  await unregister();
  release();
  assert.deepEqual(failures, [true, false]);
});

test("a comment edited during a send stays pending", async () => {
  const agentId = `edited-during-send-${Date.now()}`;
  const unregister = registerPersist(async () => {});
  const original = addComment({
    agentId,
    messageId: "m1",
    paragraphIndex: 0,
    paragraphText: "paragraph",
    text: "original",
  });
  updateComment(original, "edited");
  markCommentsSent([original]);
  assert.equal(getComments().find((comment) => comment.id === original.id)?.status, "pending");
  await persistAgentNow(agentId);
  await unregister();
});

test("a comment changed and restored during a send stays pending", async () => {
  const agentId = `restored-during-send-${Date.now()}`;
  const unregister = registerPersist(async () => {});
  const original = addComment({
    agentId,
    messageId: "m1",
    paragraphIndex: 0,
    paragraphText: "paragraph",
    text: "original",
  });
  updateComment(original, "temporary edit");
  updateComment(original, "original");
  markCommentsSent([original]);
  assert.equal(getComments().find((comment) => comment.id === original.id)?.status, "pending");
  await persistAgentNow(agentId);
  await unregister();
});

test("failed saves retry and clear dirty state after recovery", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const agentId = `save-retry-${Date.now()}`;
  let calls = 0;
  const unregister = registerPersist(async () => {
    calls += 1;
    if (calls === 1) throw new Error("temporary outage");
  });
  addComment({
    agentId,
    messageId: "m1",
    paragraphIndex: 0,
    paragraphText: "paragraph",
    text: "comment",
  });
  await assert.rejects(persistAgentNow(agentId), /temporary outage/);
  t.mock.timers.tick(500);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(calls, 2);
  assert.equal(hasPendingSaves(agentId), false);
  await unregister();
});

test("persistence cleanup waits for the final dirty snapshot", async () => {
  const agentId = `cleanup-flush-${Date.now()}`;
  let release: (() => void) | null = null;
  const unregister = registerPersist(() => new Promise<void>((resolve) => {
    release = resolve;
  }));
  addComment({
    agentId,
    messageId: "m1",
    paragraphIndex: 0,
    paragraphText: "paragraph",
    text: "comment",
  });
  let finished = false;
  const cleanup = unregister().then(() => {
    finished = true;
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(finished, false);
  assert.ok(release);
  (release as unknown as () => void)();
  await cleanup;
  assert.equal(finished, true);
});

test("persistence cleanup retries a transient final-save failure", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const agentId = `cleanup-retry-${Date.now()}`;
  let attempts = 0;
  const unregister = registerPersist(async () => {
    attempts += 1;
    if (attempts < 3) throw new Error("daemon restarting");
  });
  addComment({
    agentId,
    messageId: "m1",
    paragraphIndex: 0,
    paragraphText: "paragraph",
    text: "comment",
  });
  const cleanup = unregister();
  for (const delay of [100, 200]) {
    await new Promise<void>(resolve => setImmediate(resolve));
    t.mock.timers.tick(delay);
  }
  await cleanup;
  assert.equal(attempts, 3);
  assert.equal(hasPendingSaves(agentId), false);
});

test("persistence cleanup is bounded when the daemon never answers", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const agentId = `cleanup-timeout-${Date.now()}`;
  let releaseSave: (() => void) | null = null;
  const unregister = registerPersist(
    () => new Promise<void>((resolve) => { releaseSave = resolve; }),
    { cleanupTimeoutMs: 5 },
  );
  addComment({
    agentId,
    messageId: "m1",
    paragraphIndex: 0,
    paragraphText: "paragraph",
    text: "comment",
  });

  try {
    let finished = false;
    const cleanup = unregister().then(() => { finished = true; });
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(finished, false);
    t.mock.timers.tick(5);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(finished, true);
    await cleanup;
    assert.equal(hasPendingSaves(agentId), true, "the unsaved snapshot must remain dirty");
  } finally {
    (releaseSave as unknown as (() => void) | null)?.();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(hasPendingSaves(agentId), false, "a late successful RPC must still clear dirty state");
  }
});

test("newer hydrated edits win and stale copies cannot overwrite them", async () => {
  const agentId = `hydrate-version-${Date.now()}`;
  const unregister = registerPersist(async () => {});
  const local = addComment({
    agentId,
    messageId: "m1",
    paragraphIndex: 0,
    paragraphText: "paragraph",
    text: "local",
  });
  hydrate(agentId, [{
    ...local,
    text: "remote newer",
    revision: local.revision + 1,
    updatedAt: "9999-01-01T00:00:00.000Z",
  }]);
  assert.equal(getComments().find((comment) => comment.id === local.id)?.text, "remote newer");
  hydrate(agentId, [{
    ...local,
    text: "remote stale",
    revision: local.revision,
    updatedAt: local.updatedAt,
  }]);
  assert.equal(getComments().find((comment) => comment.id === local.id)?.text, "remote newer");
  await persistAgentNow(agentId);
  await unregister();
});

test("duplicate detection keeps identical comments on different list items", async () => {
  const agentId = `list-duplicates-${Date.now()}`;
  const unregister = registerPersist(async () => {});
  const first = addComment({
    agentId,
    messageId: "m1",
    paragraphIndex: 0,
    itemIndex: 0,
    paragraphText: "first item",
    text: "same comment",
  });
  const second = addComment({
    agentId,
    messageId: "m1",
    paragraphIndex: 0,
    itemIndex: 1,
    paragraphText: "second item",
    text: "same comment",
  });
  assert.notEqual(first.id, second.id);
  assert.equal(getComments().filter((comment) => comment.agentId === agentId).length, 2);
  await persistAgentNow(agentId);
  await unregister();
});

test("duplicate detection keeps identical comments on repeated code lines with different context", async () => {
  const agentId = `code-duplicates-${Date.now()}`;
  const unregister = registerPersist(async () => {});
  const base = {
    agentId,
    messageId: "m1",
    paragraphIndex: 0,
    itemIndex: null,
    paragraphText: "```ts\nrepeat()\n```",
    text: "same comment",
  };
  const first = addComment({
    ...base,
    codeAnchor: {
      blockIndex: 0,
      lineIndex: 1,
      lineText: "repeat()",
      contextBefore: ["first()"],
      contextAfter: ["afterFirst()"],
    },
  });
  const second = addComment({
    ...base,
    codeAnchor: {
      blockIndex: 0,
      lineIndex: 4,
      lineText: "repeat()",
      contextBefore: ["second()"],
      contextAfter: ["afterSecond()"],
    },
  });
  assert.notEqual(first.id, second.id);
  assert.equal(getComments().filter((comment) => comment.agentId === agentId).length, 2);
  await persistAgentNow(agentId);
  await unregister();
});

test("editing, relocating and sending in one conversation never reindex another", () => {
  let visits = 0;
  const other = {
    id: "shared", agentId: "unrelated", get messageId() { visits++; return "other"; },
    paragraphIndex: 0, paragraphText: "other", text: "other",
    createdAt: "2026-01-01", revision: 1, status: "pending" as const,
  };
  hydrate(other.agentId, [other]);
  const snapshot = getCommentsForSource(other.agentId, "other", "");
  visits = 0;
  const agentId = "local-changes";
  const item = addComment({ agentId, messageId: "msg", paragraphIndex: 0, paragraphText: "body", text: "note" });
  updateComment(item, "changed");
  const relocated = relocateComment(item, "after", 2)!;
  markCommentsSent([relocated]);
  assert.equal(getCommentsForSource(agentId, "after", "")[0].status, "sent");
  assert.equal(getCommentsForSource(other.agentId, "other", ""), snapshot);
  assert.equal(visits, 0);
});

test("editing one anchor leaves the other source indexes in its own conversation untouched", () => {
  const agentId = "same-source-edit";
  let visits = 0;
  const history = Array.from({ length: 240 }, (_, i) => ({
    agentId, id: String(i), get messageId() { if (i !== 2) visits++; return "m" + i; },
    paragraphIndex: 0, paragraphText: "body", text: "sent", createdAt: "2026-01-01", revision: 1, status: "sent" as const,
  }));
  hydrate(agentId, history);
  const original = getCommentsForAgent(agentId);
  const other = getCommentsForSource(agentId, "m120", "");
  const before = getCommentsForSource(agentId, "m2", "");
  const events: string[] = [];
  const stop = subscribe(agentId, () => events.push("agent:" + getPendingCount(agentId)));
  const unsubscribe = subscribeCommentsForSource(agentId, "m2", "", () =>
    events.push(getCommentsForSource(agentId, "m2", "")[0].text));
  visits = 0;
  updateComment(history[2], "first");
  updateComment(history[2], "second");
  assert.equal(visits, 0);
  assert.deepEqual(events, ["agent:1", "first", "agent:1", "second"]);
  assert.equal(getCommentsForSource(agentId, "m120", ""), other);
  assert.equal(original[2].text, "sent");
  assert.equal(before[0].status, "sent");
  assert.equal(getCommentsForAgent(agentId)[2], getCommentsForSource(agentId, "m2", "")[0]);
  stop();
  unsubscribe();
});

test("one comment mutation notifies only its mounted message source", () => {
  const agentId = `source-notifications-${Date.now()}`;
  const notifications = Array.from({ length: 300 }, () => 0);
  const unsubscribers = notifications.map((_, index) =>
    subscribeCommentsForSource(agentId, `message-${index}`, `source-${index}`, () => {
      notifications[index] += 1;
    }),
  );

  addComment({
    agentId,
    messageId: "message-137",
    paragraphIndex: 0,
    paragraphText: "paragraph",
    text: "comment",
  });

  assert.equal(notifications.reduce((total, count) => total + count, 0), 1);
  assert.equal(notifications[137], 1);
  assert.equal(getCommentsForSource(agentId, "message-137", "source-137").length, 1);
  assert.equal(getCommentsForSource(agentId, "message-138", "source-138").length, 0);
  unsubscribers.forEach((unsubscribe) => unsubscribe());
});

test("relocating a streaming comment notifies its old and completed sources", () => {
  const agentId = `source-relocation-${Date.now()}`;
  let streamingNotifications = 0;
  let completedNotifications = 0;
  const unsubscribeStreaming = subscribeCommentsForSource(agentId, null, "stream-source", () => {
    streamingNotifications += 1;
  });
  const unsubscribeCompleted = subscribeCommentsForSource(agentId, "message-final", "unused", () => {
    completedNotifications += 1;
  });
  const comment = addComment({
    agentId,
    messageId: null,
    sourceKey: "stream-source",
    paragraphIndex: 0,
    paragraphText: "paragraph",
    text: "comment",
  });

  assert.equal(streamingNotifications, 1);
  assert.equal(completedNotifications, 0);
  relocateComment(comment, "message-final", 0);
  assert.equal(streamingNotifications, 2);
  assert.equal(completedNotifications, 1);
  assert.equal(getCommentsForSource(agentId, null, "stream-source").length, 0);
  assert.equal(getCommentsForSource(agentId, "message-final", "unused").length, 1);
  unsubscribeStreaming();
  unsubscribeCompleted();
});

test("relocating a streaming code comment persists its final line context", () => {
  const agentId = `code-relocation-${Date.now()}`;
  const originalAnchor = {
    blockIndex: 0,
    lineIndex: 1,
    lineText: "repeat()",
    contextBefore: ["before()"],
    contextAfter: [] as string[],
  };
  const finalAnchor = {
    blockIndex: 0,
    lineIndex: 3,
    lineText: "repeat()",
    contextBefore: ["inserted()", "before()"],
    contextAfter: ["after()"],
  };
  const comment = addComment({
    agentId,
    messageId: null,
    sourceKey: "stream-code",
    paragraphIndex: 0,
    paragraphText: "```ts\nbefore()\nrepeat()",
    codeAnchor: originalAnchor,
    text: "comment",
  });
  relocateComment(comment, "message-final", 2, finalAnchor);
  const relocated = getComments().find((candidate) => candidate.id === comment.id);
  assert.equal(relocated?.paragraphIndex, 2);
  assert.deepEqual(relocated?.codeAnchor, finalAnchor);
  assert.equal(relocated?.sourceKey, null);
});

test("a streaming comment stays reachable when its renderer acquires a message ID", () => {
  const agentId = "stream-upgrade";
  const comment = addComment({
    agentId, messageId: null, sourceKey: "local", paragraphIndex: 0,
    paragraphText: "body", text: "feedback",
  });
  assert.deepEqual(getCommentsForSource(agentId, "final", "local"), [comment]);
  assert.equal(getCommentsForSource(agentId, "final", "other").length, 0);
  relocateComment(comment, "final", 0);
  assert.equal(getCommentsForSource(agentId, "final", "local")[0]?.messageId, "final");
});

test("a remote target-only correction reaches the same-version local snapshot", () => {
  const agentId = "target-only";
  const comment = addComment({
    agentId, messageId: "m", paragraphIndex: 0, paragraphText: "body", text: "feedback",
  });
  const corrected = { ...comment, target: { kind: "response" as const } };
  hydrate(agentId, [corrected]);
  assert.equal(getCommentsForSource(agentId, "m", "source")[0]?.target?.kind, "response");
});

test("relocation invalidates a combined source once and a repeated sent comment is pending again", () => {
  const agentId = "relocated-twice";
  const input = { agentId, messageId: null, sourceKey: "src", paragraphIndex: 0, paragraphText: "OK", text: "Check" };
  const existing = addComment(input);
  let calls = 0;
  const off = subscribeCommentsForSource(agentId, "finished", "src", () => { calls++; });
  relocateComment(existing, "finished", 0);
  off();
  assert.equal(calls, 1);
  markCommentsSent(getCommentsForAgent(agentId));
  const added = addComment({ ...input, messageId: "finished", sourceKey: null });
  assert.equal(added.status, "pending");
  assert.notEqual(added.id, existing.id);
  assert.equal(addComment({ ...input, messageId: "finished", sourceKey: null }), added);
});


test("anonymous completed comments survive remounts without taking a sibling stream's drafts", async () => {
  const { completedSourceKey } = await import("../client/markdown-compile.ts");
  const agentId = "id-less-complete";
  const base = { agentId, messageId: null, paragraphIndex: 0, paragraphText: "Same text", text: "Check" };
  const draft = addComment({ ...base, sourceKey: "live-one" });
  const sibling = addComment({ ...base, sourceKey: "live-two" });
  const completed = completedSourceKey(10, "Same text");
  finishStreamingComments(agentId, "live-one", completed, null);
  const mounted = getCommentsForSource(agentId, null, completedSourceKey(10, "Same text"));
  assert.equal(mounted.length, 1);
  assert.equal(mounted[0].id, draft.id);
  assert.equal(getCommentsForSource(agentId, null, completedSourceKey(11, "Same text")).length, 0);
  assert.equal(getCommentsForSource(agentId, null, completedSourceKey(10, "Different")).length, 0);
  assert.equal(getCommentsForSource(agentId, null, "live-two")[0], sibling);
  finishStreamingComments(agentId, "live-two", completed, "named");
  assert.equal(getCommentsForSource(agentId, "named", "other")[0]?.id, sibling.id);
  assert.equal(getCommentsForSource(agentId, null, "live-two").length, 0);
});

test("hydrating a changed bucket preserves unaffected row snapshots and subscriptions", () => {
  const agentId = "hydrate-isolated-rows";
  const comment = (id: string) => ({
    id, agentId, messageId: id, paragraphIndex: 0, paragraphText: id, text: id,
    createdAt: "2026-01-01", revision: 1, status: "pending" as const,
  });
  hydrate(agentId, [comment("a"), comment("b")]);
  const original = getCommentsForSource(agentId, "a", "source");
  let notified = 0;
  const unsubscribe = subscribeCommentsForSource(agentId, "a", "source", () => { notified++; });
  hydrate(agentId, [comment("a"), { ...comment("b"), text: "edited", revision: 2 }]);
  unsubscribe();
  assert.equal(notified, 0);
  assert.equal(getCommentsForSource(agentId, "a", "source"), original);
  assert.equal(getCommentsForSource(agentId, "b", "source")[0].text, "edited");
});

test("sending one agent's review never changes another agent's copy of a legacy ID", () => {
  const comment = {
    id: "c123-0", messageId: "body", paragraphIndex: 0, paragraphText: "body", text: "same feedback",
    status: "pending" as const, revision: 1, createdAt: "2026-10-01",
  };
  const first = { ...comment, agentId: "legacy-first" };
  const second = { ...comment, agentId: "legacy-second" };
  hydrate(first.agentId, [first]);
  hydrate(second.agentId, [second]);
  const otherAgent = getCommentsForAgent(second.agentId);
  const before = getCommentsForSource(second.agentId, "body", "");
  markCommentsSent([first]);
  assert.equal(getCommentsForSource(first.agentId, "body", "")[0].status, "sent");
  assert.equal(getCommentsForSource(second.agentId, "body", "")[0].status, "pending");
  assert.equal(getCommentsForSource(second.agentId, "body", ""), before);
  reopenComment(getCommentsForAgent(first.agentId)[0]);
  assert.equal(getCommentsForAgent(first.agentId)[0].status, "pending");
  updateComment(first, "changed");
  relocateComment(first, "moved", 1);
  assert.equal(getCommentsForAgent(first.agentId)[0].messageId, "moved");
  removeComment(getCommentsForAgent(first.agentId)[0]);
  assert.equal(getCommentsForAgent(first.agentId).length, 0);
  assert.equal(getCommentsForAgent(second.agentId), otherAgent);
  assert.deepEqual(getCommentsForAgent(second.agentId), [second]);
});

test("delivery marks the original version, an older device clock cannot undo a later edit or reopen", t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-03-01") });
  const agentId = "delivery-clock";
  const original = {
    agentId, id: "c", messageId: "m", paragraphIndex: 0, paragraphText: "body", text: "original",
    revision: 1, createdAt: "2026-01-01", updatedAt: "2026-01-02", status: "pending" as const,
  };
  hydrate(agentId, [original]);
  markCommentsSent([original]);
  const sent = getCommentsForAgent(agentId)[0];
  assert.deepEqual(sent, { ...original, status: "sent", sentAtMs: Date.now() });
  hydrate(agentId, [original]);
  assert.equal(getCommentsForAgent(agentId)[0], sent);
  reopenComment(sent);
  hydrate(agentId, [sent]);
  const reopened = getCommentsForAgent(agentId)[0];
  assert.equal(reopened.status, "pending");
  assert.equal(reopened.sentAtMs, undefined);
  t.mock.timers.tick(1000);
  markCommentsSent([reopened]);
  assert.equal(getCommentsForAgent(agentId)[0].sentAtMs, Date.now());
  const edited = { ...reopened, text: "edited", revision: reopened.revision + 1, updatedAt: "2025-01-01" };
  hydrate(agentId, [edited]);
  assert.equal(getCommentsForAgent(agentId)[0], edited);
});

test("a full refresh uses the daemon's receipt time when a client clock was ahead", () => {
  const agentId = "receipt-clock";
  const sent = {
    agentId, id: "c", messageId: "m", paragraphIndex: 0, paragraphText: "body", text: "original",
    revision: 1, createdAt: "2026-01-01", status: "sent" as const, sentAtMs: Date.parse("2026-03-01"),
  };
  hydrate(agentId, [{ ...sent, sentAtMs: sent.sentAtMs + 86_400_000 }]);
  hydrate(agentId, [sent], [], { complete: true });
  assert.equal(getCommentsForAgent(agentId)[0].sentAtMs, sent.sentAtMs);
  const moved = relocateComment(sent, "linked", 1)!;
  assert.equal(moved.sentAtMs, sent.sentAtMs);
});

test("a stale delete button cannot erase a remote edit or a comment that was just sent", () => {
  const agentId = "pending-delete";
  const original = addComment({ agentId, messageId: "m", paragraphIndex: 0, paragraphText: "body", text: "original" });
  const remote = { ...original, revision: 3, text: "edit from another device" };
  hydrate(agentId, [remote]);
  removeComment(original);
  assert.deepEqual(getCommentsForAgent(agentId), [remote]);
  markCommentsSent([remote]);
  removeComment(remote);
  assert.equal(getCommentsForAgent(agentId)[0].status, "sent");
});

test("a stale delete does not erase the same text after a reopen or a concurrent anchor change", () => {
  for (const change of ["reopen", "anchor"]) {
    const agentId = "delete-after-" + change;
    const original = addComment({ agentId, messageId: "m", paragraphIndex: 0, paragraphText: "body", text: "same" });
    if (change === "reopen") {
      markCommentsSent([original]);
      reopenComment(getCommentsForAgent(agentId)[0]);
    } else {
      hydrate(agentId, [{ ...original, paragraphIndex: 1 }]);
    }
    const [current] = getCommentsForAgent(agentId);
    assert.notEqual(current, original);
    assert.equal(current.status, "pending");
    removeComment(original);
    assert.deepEqual(getCommentsForAgent(agentId), [current], change);
    removeComment(current);
    assert.deepEqual(getCommentsForAgent(agentId), []);
  }
});

test("a same-clock anchor correction during delivery leaves the new version pending", () => {
  const agentId = "equal-clock-send";
  const first = {
    id: "sent-copy", messageId: "m", paragraphIndex: 0, paragraphText: "body", text: "same feedback",
    agentId, status: "pending" as const, revision: 1, createdAt: "2026-10-01",
  };
  hydrate(agentId, [first]);
  hydrate(agentId, [{ ...first, paragraphIndex: 1 }]);
  markCommentsSent([first]);
  assert.equal(getCommentsForSource(agentId, "m", "")[0].status, "pending");
});

test("an edit cannot erase a remote change or restore a deleted comment without a new ID", () => {
  const agentId = "conflicting-draft";
  const original = addComment({ agentId, messageId: "m", paragraphText: "body", paragraphIndex: 2, text: "first" });
  assert.equal(editConflict(original), false);
  const remote = { ...original, text: "other edit", revision: 3 };
  hydrate(agentId, [remote]);
  assert.equal(editConflict(original), true);
  assert.equal(saveCommentEdit(original, "local edit", false), null);
  const copy = saveCommentEdit(original, "local edit", true)!;
  assert.notEqual(copy.id, original.id);
  assert.equal(copy.paragraphIndex, 2);
  assert.deepEqual(getCommentsForAgent(agentId), [remote, copy]);
  hydrate(agentId, [], [remote.id]);
  assert.equal(editConflict(remote), true);
  assert.equal(saveCommentEdit(remote, "last edit", false), null);
  const replacement = saveCommentEdit(remote, "last edit", true)!;
  assert.notEqual(replacement.id, remote.id);
  assert.deepEqual(getCommentsForAgent(agentId), [copy, replacement]);
});

test("relocation while editing preserves the current anchor", () => {
  const original = addComment({ agentId: "draft-move", messageId: "m", paragraphText: "p", paragraphIndex: 0, text: "old" });
  relocateComment(original, "m", 2);
  assert.equal(editConflict(original), false);
  const moved = saveCommentEdit(original, "new", false)!;
  assert.equal(moved.id, original.id);
  assert.equal(moved.paragraphIndex, 2);
  assert.equal(moved.text, "new");
});

test("a bulk clear only applies to the versions present when confirmation opened", async () => {
  const agentId = "confirm-bulk";
  const deleted: string[][] = [];
  const unregister = registerPersist(async input => { deleted.push(input.deleted ?? []); });
  const first = {
    agentId, id: "original", messageId: "m", paragraphText: "body", paragraphIndex: 0,
    text: "existing", createdAt: "2026-01-01", status: "pending" as const, revision: 1,
  };
  const second = { ...first, id: "incoming", text: "new on a second device" };
  try {
    hydrate(agentId, [first]);
    const opened = getCommentsForAgent(agentId);
    hydrate(agentId, [first, second]);
    assert.equal(clearAgent(agentId, opened), false);
    assert.deepEqual(getCommentsForAgent(agentId), [first, second]);
    const beforeEdit = getCommentsForAgent(agentId);
    const edited = { ...first, text: "updated remotely", revision: 2 };
    hydrate(agentId, [edited, second]);
    assert.equal(clearAgent(agentId, beforeEdit), false);
    assert.deepEqual(getCommentsForAgent(agentId), [edited, second]);
    assert.equal(hasPendingSaves(agentId), false);
    const current = getCommentsForAgent(agentId);
    hydrate(agentId, [{ ...edited }, { ...second }]);
    assert.equal(clearAgent(agentId, current), true);
    assert.equal(getCommentsForAgent(agentId).length, 0);
    await persistAgentNow(agentId);
    assert.deepEqual(deleted, [[first.id, second.id]]);
  } finally { await unregister(); }
});

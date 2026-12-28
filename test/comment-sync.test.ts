import assert from "node:assert/strict";
import { test } from "node:test";
import { createCommentSyncController } from "../client/comment-sync.ts";

test("one synchronization tick batches every registered agent", async () => {
  const calls: unknown[] = [];
  const hydrated: string[] = [];
  const controller = createCommentSyncController({
    sync: async (input) => {
      calls.push(input);
      return {
        epoch: "epoch-1",
        buckets: input.agents.map(({ agentId }) => ({
          agentId,
          revision: 0,
          comments: [],
          deleted: [],
        })),
      };
    },
    hydrate(agentId) {
      hydrated.push(agentId);
    },
    hasPendingSaves: () => false,
    schedule: () => ({}) as ReturnType<typeof setTimeout>,
    cancel: () => {},
  });

  for (let index = 0; index < 9; index += 1) controller.addAgent(`agent-${index}`);
  await controller.refresh();

  assert.equal(calls.length, 1);
  assert.deepEqual(hydrated.sort(), Array.from({ length: 9 }, (_, index) => `agent-${index}`));
  controller.stop();
});

test("live saves select one bucket, but a new daemon or an explicit retry reconciles every visible agent", async () => {
  const calls: string[][] = [], failed: string[] = [];
  let epoch = "old";
  const controller = createCommentSyncController({
    async sync({ agents }) {
      calls.push(agents.map(row => row.agentId));
      return { epoch, buckets: agents.map(({ agentId }) => ({
        agentId, revision: calls.length, comments: [], deleted: [],
      })) };
    },
    hydrate() {},
    hasPendingSaves: () => false,
    onRead(id, ok) { if (!ok) failed.push(id); },
  });
  try {
    controller.addAgent("a");
    controller.addAgent("b");
    controller.setLive(true);
    await controller.refresh();
    controller.notifySaveSettled("a");
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(calls, [["a", "b"], ["a"]]);
    assert.deepEqual(controller.snapshot("b"), { epoch, revision: 1 });
    epoch = "new";
    controller.notifySaveSettled("b");
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(calls.slice(2), [["b"], ["a", "b"]]);
    assert.deepEqual(failed, ["a"]);
    assert.deepEqual(controller.snapshot("a"), { epoch, revision: 4 });
    controller.notifySaveSettled("a");
    const retry = controller.refresh();
    controller.notifySaveSettled("b");
    await retry;
    assert.deepEqual(calls.slice(4), [["a"], ["a", "b"]]);
    controller.setLive(false);
    controller.notifySaveSettled("a");
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(calls.slice(6), [["a", "b"]]);
  } finally { controller.stop(); }
});

test("overlapping synchronization requests share one flight and keep one trailing refresh", async () => {
  const releases: Array<() => void> = [];
  let calls = 0;
  const controller = createCommentSyncController({
    sync: async () => {
      calls += 1;
      await new Promise<void>((resolve) => releases.push(resolve));
      return { epoch: "epoch-1", buckets: [] };
    },
    hydrate: () => {},
    hasPendingSaves: () => false,
    schedule: () => ({}) as ReturnType<typeof setTimeout>,
    cancel: () => {},
  });
  controller.addAgent("agent");

  const first = controller.refresh();
  const second = controller.refresh();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(calls, 1);
  releases.shift()?.();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(calls, 2);
  releases.shift()?.();
  await Promise.all([first, second]);
  controller.stop();
});

test("background state stops scheduled synchronization and resume refreshes once", async () => {
  const scheduled: Array<() => void> = [];
  let cancelled = 0;
  let calls = 0;
  const controller = createCommentSyncController({
    sync: async () => {
      calls += 1;
      return { epoch: "epoch-1", buckets: [] };
    },
    hydrate: () => {},
    hasPendingSaves: () => false,
    schedule(callback) {
      scheduled.push(callback);
      return callback as unknown as ReturnType<typeof setTimeout>;
    },
    cancel() {
      cancelled += 1;
    },
  });
  controller.addAgent("agent");
  controller.start();
  assert.equal(scheduled.length, 1);
  controller.setActive(false);
  assert.equal(cancelled, 1);
  controller.setActive(true);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(calls, 1);
  controller.stop();
});

test("one request covers one, nine, and one hundred agents", async () => {
  for (const count of [1, 9, 100]) {
    let calls = 0;
    const controller = createCommentSyncController({
      async sync(input) {
        calls += 1;
        assert.equal(input.agents.length, count);
        return { epoch: "e", buckets: [] };
      },
      hydrate() {},
      hasPendingSaves: () => false,
    });
    for (let index = 0; index < count; index += 1) controller.addAgent(`a${index}`);
    await controller.refresh();
    assert.equal(calls, 1);
    controller.stop();
  }
});

test("only changed buckets hydrate and an epoch replacement refreshes every bucket", async () => {
  const hydrated: string[] = [];
  let call = 0;
  const controller = createCommentSyncController({
    async sync(input) {
      call += 1;
      if (call === 1) {
        return {
          epoch: "first",
          buckets: input.agents.map(({ agentId }) => ({ agentId, revision: 1, comments: [], deleted: [] })),
        };
      }
      if (call === 2) {
        assert.deepEqual(input.agents.map((agent) => agent.revision), [1, 1]);
        return { epoch: "first", buckets: [{ agentId: "b", revision: 2, comments: [], deleted: [] }] };
      }
      return {
        epoch: "replacement",
        buckets: input.agents.map(({ agentId }) => ({ agentId, revision: 1, comments: [], deleted: [] })),
      };
    },
    hydrate(agentId) { hydrated.push(agentId); },
    hasPendingSaves: () => false,
  });
  controller.addAgent("a");
  controller.addAgent("b");
  await controller.refresh();
  await controller.refresh();
  await controller.refresh();
  assert.deepEqual(hydrated, ["a", "b", "b", "a", "b"]);
  controller.stop();
});

test("patched edits and deletions hydrate the exact original ordering, even after a local save", async () => {
  const history: string[][] = [];
  let busy = false;
  const controller = createCommentSyncController<string>({
    async sync({ agents: [{ revision }] }) {
      const base = { agentId: "a", deleted: [] };
      return { epoch: "e", buckets: [revision === undefined
        ? { ...base, revision: 1, comments: ["first", "old", "last"] }
        : { ...base, revision: revision + 1, comments: revision === 1 ? ["new"] : [],
          patch: { length: 3, prefix: 1, suffix: 1 } }] };
    },
    hydrate(_, comments) { history.push(comments); },
    hasPendingSaves: () => busy,
  });
  controller.addAgent("a");
  await controller.refresh();
  busy = true;
  await controller.refresh();
  assert.equal(controller.snapshot("a")?.revision, 1);
  busy = false;
  await controller.refresh();
  await controller.refresh();
  assert.deepEqual(history, [["first", "old", "last"], ["first", "new", "last"], ["first", "last"]]);
  assert.equal(controller.snapshot("a")?.revision, 3);
  controller.stop();
});

test("a mismatched range, revision or epoch cannot replace local comments with a partial bucket", async () => {
  for (const fault of ["length", "overlap", "revision", "epoch"]) {
    const history: string[][] = [];
    const known: (number | undefined)[] = [];
    const controller = createCommentSyncController<string>({
      async sync({ agents: [{ revision }] }) {
        known.push(revision);
        const common = { agentId: "a", deleted: [] };
        if (known.length === 2) return { epoch: fault === "epoch" ? "b" : "a", buckets: [{
          ...common, revision: fault === "revision" ? 9 : 2, comments: ["partial"],
          patch: { length: fault === "length" ? 4 : 2, prefix: 1, suffix: fault === "overlap" ? 2 : 0 },
        }] };
        return { epoch: "a", buckets: [{ ...common, revision: 1, comments: ["one", "two"] }] };
      },
      hydrate(_, comments) { history.push(comments); },
      hasPendingSaves: () => false,
    });
    controller.addAgent("a");
    await controller.refresh();
    await controller.refresh();
    assert.deepEqual(known, [undefined, 1, undefined], fault);
    assert.deepEqual(history, [["one", "two"], ["one", "two"]], fault);
    controller.stop();
  }
});

test("a repeated invalid patch waits for the scheduled retry instead of refetching in a loop", async () => {
  const known: (number | undefined)[] = [];
  const delays: number[] = [];
  const controller = createCommentSyncController<string>({
    async sync({ agents: [{ revision }] }) {
      known.push(revision);
      if (known.length > 3) throw new Error("Unbounded reads");
      return { epoch: "e", buckets: [{
        agentId: "a", revision: known.length, deleted: [], comments: ["ok"],
        ...(known.length > 1 && { patch: { length: 10, prefix: 10, suffix: 0 } }),
      }] };
    },
    hydrate(_, comments) { assert.deepEqual(comments, ["ok"]); },
    hasPendingSaves: () => false, random: () => 0,
    schedule: (_, delay) => { delays.push(delay); return {} as ReturnType<typeof setTimeout>; },
    cancel() {},
  });
  controller.addAgent("a");
  controller.setLive(true);
  controller.start();
  await controller.refresh();
  await controller.refresh();
  assert.deepEqual(known, [undefined, 1, undefined]);
  assert.equal(controller.snapshot("a"), undefined);
  assert.deepEqual(delays, [30_000]);
  controller.stop();
});

test("dirty buckets are not hydrated and refresh as soon as their save settles", async () => {
  let dirty = true;
  let calls = 0;
  const hydrated: string[] = [];
  const controller = createCommentSyncController({
    async sync() {
      calls += 1;
      return { epoch: "e", buckets: [{ agentId: "a", revision: 1, comments: [], deleted: [] }] };
    },
    hydrate(agentId) { hydrated.push(agentId); },
    hasPendingSaves: () => dirty,
  });
  controller.addAgent("a");
  await controller.refresh();
  assert.deepEqual(hydrated, []);
  dirty = false;
  controller.notifySaveSettled("a");
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(calls, 2);
  assert.deepEqual(hydrated, ["a"]);
  controller.stop();
});

test("errors back off, success resets the delay, and cleanup suppresses work", async () => {
  const delays: number[] = [];
  const callbacks: Array<() => void> = [];
  let calls = 0;
  const controller = createCommentSyncController({
    async sync() {
      calls += 1;
      if (calls < 3) throw new Error("offline");
      return calls === 3
        ? { epoch: "e", buckets: [{ agentId: "a", revision: 1, comments: [], deleted: [] }] }
        : { epoch: "e", buckets: [] };
    },
    hydrate() {},
    hasPendingSaves: () => false,
    intervalMs: 100,
    random: () => 0,
    schedule(callback, delay) {
      callbacks.push(callback);
      delays.push(delay);
      return callbacks.length as unknown as ReturnType<typeof setTimeout>;
    },
    cancel() {},
  });
  controller.addAgent("a");
  controller.start();
  await controller.refresh();
  await controller.refresh();
  await controller.refresh();
  assert.deepEqual(delays.slice(-3), [200, 400, 100]);
  controller.stop();
  callbacks.at(-1)?.();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(calls, 3);
});

test("unchanged foreground ticks back off and a changed bucket resets the interval", async () => {
  const delays: number[] = [];
  let calls = 0;
  const controller = createCommentSyncController({
    async sync() {
      calls += 1;
      return calls === 3
        ? { epoch: "e", buckets: [{ agentId: "a", revision: 1, comments: [], deleted: [] }] }
        : { epoch: "e", buckets: [] };
    },
    hydrate() {},
    hasPendingSaves: () => false,
    intervalMs: 100,
    random: () => 0,
    schedule(_callback, delay) {
      delays.push(delay);
      return delays.length as unknown as ReturnType<typeof setTimeout>;
    },
    cancel() {},
  });
  controller.addAgent("a");
  controller.start();
  await controller.refresh();
  await controller.refresh();
  await controller.refresh();
  assert.deepEqual(delays.slice(-3), [200, 400, 100]);
  assert.equal(controller.diagnostics().unchangedStreak, 0);
  controller.stop();
});

test("live invalidations replace foreground polling while failures still retry", async () => {
  let failing = false;
  let calls = 0;
  const controller = createCommentSyncController({
    async sync() {
      calls++;
      if (failing) throw new Error("offline");
      return { epoch: "live", buckets: [] };
    },
    hasPendingSaves: () => false,
    hydrate() {},
    schedule: () => ({}) as ReturnType<typeof setTimeout>,
    cancel() {},
  });
  controller.addAgent("visible");
  controller.start();
  controller.setLive(true);
  await controller.refresh();
  assert.equal(controller.diagnostics().scheduled, false);
  failing = true;
  await controller.refresh();
  assert.equal(controller.diagnostics().scheduled, true);
  failing = false;
  await controller.refresh();
  assert.equal(controller.diagnostics().scheduled, false);
  controller.setLive(false);
  assert.equal(controller.diagnostics().scheduled, true);
  assert.equal(calls, 3);
  controller.stop();
});

test("releasing an agent during a request discards the response", async () => {
  type Response = { epoch: string; buckets: { agentId: string; revision: number; comments: string[]; deleted: string[] }[] };
  let resolve!: (value: Response) => void;
  const result = new Promise<Response>(done => { resolve = done; });
  const controller = createCommentSyncController({
    sync: () => result,
    hasPendingSaves: () => false,
    hydrate() { assert.fail("disposed agent was hydrated"); },
  });
  controller.addAgent("visible");
  const pending = controller.refresh();
  controller.removeAgent("visible");
  resolve({ epoch: "live", buckets: [{ agentId: "visible", revision: 1, comments: [], deleted: [] }] });
  await pending;
  controller.stop();
});

test("an invalidation during the last microtask of a live refresh cannot be stranded", async () => {
  let calls = 0;
  let trailing: Promise<void> | undefined;
  const controller = createCommentSyncController({
    async sync() {
      calls++;
      return { epoch: "live", buckets: [{ agentId: "visible", revision: calls, comments: [], deleted: [] }] };
    },
    hasPendingSaves: () => false,
    hydrate() {
      if (calls === 1) queueMicrotask(() => queueMicrotask(() => { trailing = controller.refresh(); }));
    },
  });
  controller.addAgent("visible");
  controller.setLive(true);
  controller.start();
  try {
    await controller.refresh();
    await trailing;
    assert.equal(calls, 2);
    assert.equal(controller.diagnostics().inFlight, false);
  } finally { controller.stop(); }
});

for (const transition of ["remount", "resume", "save"] as const) {
  test(`a read started before ${transition} cannot publish stale comments or read status`, async () => {
    let finish!: () => void;
    const delayed = new Promise<void>(resolve => { finish = resolve; });
    const hydrated: string[] = [];
    const read: boolean[] = [];
    let calls = 0;
    const sync = createCommentSyncController<string>({
      async sync() {
        if (++calls === 1) await delayed;
        return { epoch: "live", buckets: [
          { agentId: "a", revision: calls, comments: [calls === 1 ? "stale" : "fresh"], deleted: [] },
        ] };
      },
      hasPendingSaves: () => false,
      hydrate(_agentId, comments) { hydrated.push(...comments); },
      onRead(_agentId, success) { read.push(success); },
    });
    sync.addAgent("a");
    const result = sync.refresh();
    if (transition === "remount") {
      sync.removeAgent("a");
      sync.addAgent("a");
      void sync.refresh();
    } else if (transition === "resume") {
      sync.setActive(false);
      sync.setActive(true);
    } else {
      sync.notifySaveSettled("a");
    }
    finish();
    await result;
    sync.stop();
    assert.equal(calls, 2);
    assert.deepEqual(hydrated, ["fresh"]);
    assert.deepEqual(read, [true]);
  });
}

test("a late failure from a closed conversation leaves the new one loading", async () => {
  let fail!: (e: Error) => void;
  const delayed = new Promise<never>((_, reject) => { fail = reject; });
  const read: boolean[] = [];
  let calls = 0;
  const sync = createCommentSyncController({
    async sync() { return ++calls === 1 ? delayed : { epoch: "live", buckets: [] }; },
    hasPendingSaves: () => false,
    hydrate() {},
    onRead(_agentId, success) { read.push(success); },
  });
  sync.addAgent("a");
  const result = sync.refresh();
  sync.removeAgent("a");
  sync.addAgent("a");
  void sync.refresh();
  fail(new Error("previous connection closed"));
  await result;
  sync.stop();
  assert.deepEqual(read, [true]);
});

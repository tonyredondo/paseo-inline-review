import assert from "node:assert/strict";
import { test } from "node:test";
import { createResumeSearch, type HistorySource } from "../client/resume-history.ts";
import { projectHistory, publishHistory } from "../server/history.ts";
import { historyPageRpc, historyUpdates, type HistoryPage, type HistoryUpdate } from "../shared/history.ts";
import { registerHistory, subscribeHistory } from "../client/history-subscription.ts";

type Page = Awaited<ReturnType<HistorySource["refetch"]>>;
type Entry = HistoryPage["entries"][number];
const prompt = (seq: number, text: string): Entry => ({ seqEnd: seq, item: { type: "user_message", text } });
const reply = (seq: number, text: string): Entry => ({ seqEnd: seq, item: { type: "assistant_message", text } });
const tool = (seq: number): Entry => ({ seqEnd: seq, item: { type: "tool_call", status: "completed" } });

test("live delivery waits for agent membership, strips tool output and preserves every card sequence and lifecycle boundary", async () => {
  for (const view of ["cards", "reader"] as const) {
    const controller = new AbortController();
    const sent: HistoryUpdate[] = [];
    let joined!: () => void, emit!: (message: object) => void, stopped = 0;
    const ready = new Promise<void>(resolve => { joined = resolve; });
    const timeline = { subscribe(handler: typeof emit) {
      emit = handler;
      return Object.assign(() => { stopped++; }, { ready });
    } };
    const running = publishHistory({ agentId: "a", view }, {
      paseo: { agents: { ref: () => ({ timeline }) } } as unknown as Parameters<typeof publishHistory>[1]["paseo"],
      signal: controller.signal,
      async push(row) {
        const body = JSON.stringify(row);
        assert.ok(!body.includes("discard"));
        sent.push(historyUpdates.event.parse(JSON.parse(body)));
      },
    });
    assert.equal(sent.length, 0);
    joined(); await ready;
    assert.equal(sent[0]?.type, "ready");
    const rows = [
      { type: "tool_call", name: "test", status: "completed", callId: "one", detail: { output: "discard" } },
      { type: "reasoning", text: "discard" },
      { type: "assistant_message", text: "part 1", messageId: "reply" },
      { type: "assistant_message", text: "part 2", messageId: "reply" },
      { type: "user_message", text: "question", clientMessageId: "c", images: [{ path: "/p", fileName: "photo" }] },
    ];
    emit({ agentId: "other", event: { type: "turn_failed" } });
    emit({ agentId: "a", event: { type: "turn_started" } });
    for (const [seq, item] of rows.entries()) {
      emit({ agentId: "a", epoch: "e", seq, timestamp: "today", event: { type: "timeline", item, turnId: "t" } });
    }
    for (const type of ["turn_completed", "turn_canceled", "turn_failed", "rewind", "subscription_restored", "replacement", "error"]) {
      emit({ agentId: "a", event: { type, epoch: "next", error: "discard" } });
    }
    if (view === "cards") {
      assert.deepEqual(sent.map(s => s.type), ["ready", "turn_started", ...rows.map(() => "timeline"),
        "turn_completed", "turn_canceled", "turn_failed", "rewind", "subscription_restored", "replacement", "error"]);
      assert.deepEqual(sent[2], { type: "timeline", epoch: "e", seq: 0, timestamp: "today", turnId: "t",
        item: { type: "tool_call", status: "completed", name: "test", callId: "one" } });
      assert.deepEqual(sent.slice(4, 7).map(s => s.item), rows.slice(2));
    } else {
      assert.deepEqual(sent.map(s => s.type), ["ready", "updated", "rewind", "subscription_restored", "replacement", "error"]);
      assert.equal(sent[1].item, undefined);
    }
    assert.equal(sent.find(s => s.type === "rewind")?.epoch, "next");
    const count = sent.length;
    controller.abort(); await running;
    emit({ agentId: "a", event: { type: "error" } });
    assert.equal(stopped, 1);
    assert.equal(sent.length, count);
  }
});

test("history subscriptions are scoped by installation and reconcile lost membership before resuming", async () => {
  const host = {}, other = {};
  const scope = { agentId: "a", view: "cards" as const };
  let send!: (row: HistoryUpdate) => void, close!: () => void;
  let releases = 0, nativeReleases = 0, nativeCalls = 0;
  const register = registerHistory({
    paseo: host, subscribe(contract: unknown, input: unknown, next: typeof send, options: { onClosed(): void }) {
      assert.equal(contract, historyUpdates);
      assert.deepEqual(input, scope);
      send = next; close = () => options.onClosed();
      return Object.assign(() => { releases++; }, { ready: Promise.resolve() });
    },
  } as unknown as Parameters<typeof registerHistory>[0]);
  const native = () => { nativeCalls++; return Object.assign(() => { nativeReleases++; }, { ready: Promise.resolve() }); };
  const got: string[] = [];
  const sub = subscribeHistory(host, scope, native, msg => got.push(msg.event.type));
  let ready = false;
  void sub.ready.then(() => { ready = true; });
  await Promise.resolve();
  assert.equal(ready, false, "plugin acknowledgement is earlier than the agent acknowledgement");
  assert.equal(nativeCalls, 0);
  send({ type: "ready" }); await sub.ready;
  send({ type: "turn_started" });
  send({ type: "ready" });
  assert.deepEqual(got, ["turn_started", "subscription_restored"]);
  close(); await Promise.resolve();
  assert.equal(nativeCalls, 1);
  assert.deepEqual(got, ["turn_started", "subscription_restored", "subscription_restored"]);
  sub(); sub();
  send({ type: "turn_completed" });
  assert.equal(got.length, 3);
  assert.equal(releases, 1);
  assert.equal(nativeReleases, 1);
  subscribeHistory(other, scope, native, () => {})();
  register();
  subscribeHistory(host, scope, native, () => {})();
  assert.equal(nativeCalls, 3);
});
function history(entries: Entry[], epoch = "stable") {
  const calls: Parameters<HistorySource["refetch"]>[0][] = [];
  const source: HistorySource = {
    async refetch(options) {
      calls.push(options);
      const end = options.cursor ? entries.findIndex(entry => entry.seqEnd === options.cursor!.seq) : entries.length;
      const start = Math.max(0, end - options.limit);
      return {
        agentId: "a", epoch, hasOlder: start > 0, entries: entries.slice(start, end),
        startCursor: start < end ? { epoch, seq: entries[start].seqEnd } : null,
      };
    },
  };
  return { calls, source };
}

test("card pages preserve positions, attachment references and tool boundaries without transferring tool bodies", () => {
  const secret = "unneeded payload".repeat(4_000);
  const page = {
    agentId: "a", epoch: "e", startCursor: { epoch: "e", seq: 4 }, hasOlder: true,
    agent: { status: "running", instructions: secret },
    entries: [
      { seqStart: 4, seqEnd: 4, item: { type: "user_message", text: "read", clientMessageId: "client",
        messageId: "u", images: [{ path: "/dir/file", fileName: "photo", data: secret }] } },
      { seqStart: 5, seqEnd: 5, item: { type: "reasoning", text: secret } },
      { seqStart: 6, seqEnd: 8, item: { type: "tool_call", status: "completed", name: "shell",
        callId: "s", detail: { output: secret } } },
      { seqStart: 9, seqEnd: 9, item: { type: "plugin", data: secret } },
      { seqStart: 10, seqEnd: 11, item: { type: "assistant_message", text: "reply", messageId: "r" } },
      { seqStart: 12, seqEnd: 12, item: { type: "tool_call", status: "completed", callId: "peer",
        agentMessage: { event: "message", sender: { id: "p" }, text: secret } } },
    ].map(entry => ({ ...entry, turnId: "turn", timestamp: "2026-02-01T10:00:00Z", metrics: secret })),
  };
  const raw = JSON.stringify(projectHistory(page, "cards"));
  assert.ok(raw.length < 2000);
  assert.ok(!raw.includes("unneeded payload"));
  const result = historyPageRpc.output.parse(JSON.parse(raw));
  assert.deepEqual(result.agent, { status: "running" });
  assert.deepEqual(result.startCursor, page.startCursor);
  assert.equal(result.hasOlder, true);
  const positions = ({ entries }: HistoryPage) => entries.map(({ item, seqStart, seqEnd, turnId, timestamp }) =>
    [item.type, seqStart, seqEnd, turnId, timestamp]);
  assert.deepEqual(positions(result), positions(page));
  assert.deepEqual(result.entries.map(row => row.item), [
    { type: "user_message", text: "read", clientMessageId: "client", messageId: "u",
      images: [{ path: "/dir/file", fileName: "photo" }] },
    { type: "reasoning" }, { type: "tool_call", status: "completed", name: "shell", callId: "s" },
    { type: "plugin" }, { type: "assistant_message", text: "reply", messageId: "r" },
    { type: "tool_call", status: "completed", callId: "peer", agentMessage: { event: "message" } },
  ]);
});

test("reader projection skips overlapping prompts before trimming, keeping errors, photos and peer attribution", async () => {
  const sender = { id: "p", serverId: "other", title: "Worker", extra: "discard" };
  const earlier = {
    agentId: "a", epoch: "e", hasOlder: true, startCursor: { epoch: "e", seq: 1 },
    entries: [prompt(1, "discard"), { seqEnd: 2, timestamp: "today", item: { type: "user_message",
      text: "question", messageId: "u", images: [{ path: "/img", fileName: "Photo" }] } },
    { seqEnd: 3, item: { type: "tool_call", status: "completed", agentMessage: {
      sender, text: "note", event: "message" } } },
    { seqEnd: 4, item: { type: "error", message: "Failed" } }, prompt(5, "discard")],
  };
  const latest = { ...earlier, startCursor: { epoch: "e", seq: 5 }, entries: [tool(5), reply(6, "done")] };
  const read = (compact: boolean) => createResumeSearch({ async refetch({ cursor }) {
    const page = cursor ? earlier : latest;
    if (!compact) return page;
    const body = JSON.stringify(projectHistory(page, "reader", cursor));
    assert.ok(!body.includes("discard"));
    return historyPageRpc.output.parse(JSON.parse(body));
  } }, "a").read();
  const result = await read(true);
  const reference = await read(false);
  assert.equal(reference.kind, "ready");
  assert.deepEqual(reference.rows.map(r => r.text), ["question", "note", "Failed", "done"]);
  assert.deepEqual(result, { ...reference, rows: reference.rows.map(row => row.sender
    ? { ...row, sender: { id: "p", title: "Worker", serverId: "other" } } : row) });
  const empty = projectHistory({ ...earlier, entries: [tool(1)], staleCursor: true, reset: true, gap: true }, "reader");
  assert.deepEqual(empty.entries, []);
  assert.deepEqual(empty.startCursor, earlier.startCursor);
  assert.ok(empty.hasOlder && empty.staleCursor && empty.reset && empty.gap);
});

test("resume reads projected history on demand through thousands of events, keeping only the latest prompt and replies", async () => {
  const { calls, source } = history([
    prompt(1, "old"), reply(2, "old reply"), prompt(3, "latest"), reply(4, "first"),
    ...Array.from({ length: 1200 }, (_, i) => tool(i + 5)),
    { seqEnd: 1205, item: { type: "reasoning", text: "hidden" } },
    { seqEnd: 1206, item: { type: "tool_call", status: "completed",
      agentMessage: { event: "message", sender: { id: "p", serverId: "other", title: "Worker" }, text: "Update" } } },
    reply(1207, "last"),
  ]);
  const search = createResumeSearch(source, "a");
  assert.equal(calls.length, 0);
  const result = await search.read();
  assert.equal(result.kind, "ready");
  assert.deepEqual(result.rows.map(row => [row.kind, row.text]), [
    ["user", "latest"], ["reply", "first"], ["peer", "Update"], ["reply", "last"],
  ]);
  assert.equal(calls.length, 7);
  assert.equal(calls[0].direction, "tail");
  assert.ok(calls.slice(1).every(input => input.direction === "before" && input.cursor?.epoch === "stable"));
  assert.ok(calls.every(input => input.projection === "projected" && input.limit === 200));
});

test("equal conversation ids on two hosts cannot share prompts, photos, reviews or replies", async () => {
  const a = history([prompt(1, "old"), { seqEnd: 2, item: { type: "user_message", text: "", images: [
    { path: "/demo/image", fileName: "Diagram" },
  ] } }, reply(3, "Photo reply")]);
  const review = 'Review:\n\n[1] On: "q"\nComment: "c"';
  const b = history([prompt(1, review), reply(2, "Review reply")]);
  const [first, second] = await Promise.all([a, b].map(({ source }) => createResumeSearch(source, "a").read()));
  assert.equal(first.kind, "ready");
  assert.equal(second.kind, "ready");
  assert.deepEqual(first.rows.map(row => row.text), ["", "Photo reply"]);
  assert.deepEqual(first.rows[0].images, [{ path: "/demo/image", alt: "Diagram" }]);
  assert.deepEqual(second.rows.map(row => row.text), [review, "Review reply"]);
});

test("no prompt, only a new prompt and a manual continuation are distinct", async () => {
  assert.equal((await createResumeSearch(history([reply(1, "orphan")]).source, "a").read()).kind, "empty");
  const single = await createResumeSearch(history([prompt(1, "pending")]).source, "a").read();
  assert.equal(single.kind, "ready");
  assert.equal(single.rows.length, 1);
  const long = history([prompt(1, "start"), ...Array.from({ length: 3000 }, (_, i) => tool(i + 2)), reply(3002, "end")]);
  const search = createResumeSearch(long.source, "a");
  assert.equal((await search.read()).kind, "older");
  const count = long.calls.length;
  assert.ok(count <= 12);
  const next = await search.read();
  assert.equal(next.kind, "ready");
  assert.deepEqual(next.rows.map(row => row.text), ["start", "end"]);
  assert.equal(long.calls[count].direction, "before");
});

test("navigation cancels outstanding reads and changed, stuck or wrong-agent cursors never splice conversations", async () => {
  const page: Page = {
    agentId: "a", epoch: "new", entries: [reply(6, "end")], hasOlder: true, startCursor: { epoch: "new", seq: 6 },
  };
  for (const patch of [{ epoch: "other" }, { agentId: "surprise" }, { reset: true }, { staleCursor: true },
    { gap: true }, { startCursor: null }, { startCursor: { epoch: "new", seq: 6 } }]) {
    let calls = 0;
    const search = createResumeSearch({ async refetch() { return ++calls === 1 ? page : { ...page, ...patch }; } }, "a");
    await assert.rejects(search.read());
    assert.equal(calls, 2);
  }
  let calls = 0;
  const search = createResumeSearch({ async refetch() { calls++; return page; } }, "a");
  const pending = search.read();
  search.cancel();
  assert.equal((await pending).kind, "cancelled");
  assert.equal(calls, 1);
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { createResumeSearch, type HistorySource } from "../client/resume-history.ts";
import { historyPage, projectHistory, publishHistory } from "../server/history.ts";
import { historyPageRpc, historyUpdates, type HistoryPage, type HistoryUpdate } from "../shared/history.ts";
import { rememberCardPage, registerHistory, subscribeHistory } from "../client/history-subscription.ts";
import { collectResources, groupPeers, resultOnly, splitPending } from "../client/reader-tools.ts";
import { completedSourceKey } from "../shared/assistant.ts";
import { reviewCommentSchema } from "../shared/review.ts";
import type { ReaderRow } from "../client/resume-history.ts";
import { readingMark, resumeOffer, updateMarks } from "../client/reader-mark.ts";

type Page = Awaited<ReturnType<HistorySource["refetch"]>>;
type Entry = HistoryPage["entries"][number];
const prompt = (seq: number, text: string): Entry => ({ seqEnd: seq, item: { type: "user_message", text } });
const reply = (seq: number, text: string): Entry => ({ seqEnd: seq, item: { type: "assistant_message", text } });
const tool = (seq: number): Entry => ({ seqEnd: seq, item: { type: "tool_call", status: "completed" } });

test("a bookmark stores no content, survives new prompts and never crosses a host, agent, or rewind", () => {
  const rows: ReaderRow[] = [
    { seq: 1, kind: "user", text: "private question" },
    { seq: 3, kind: "reply", text: "private answer", timestamp: "2026-01-02T03:04:05Z" },
    { seq: 5, kind: "peer", text: "private report" },
  ];
  const mark = readingMark("host", "a", "e", rows[0], rows[1], 7);
  assert.doesNotMatch(JSON.stringify(mark), /private/);
  assert.deepEqual(resumeOffer([mark], "host", "a", "e", rows), { mark, count: 1 });
  const seen = readingMark("host", "a", "e", rows[0], rows[1], 7, rows[2].seq);
  assert.deepEqual(resumeOffer([seen], "host", "a", "e", rows), { mark: seen, count: 0 });
  assert.equal(updateMarks([mark], seen)[0], seen);
  assert.equal(resumeOffer([seen], "host", "a", "e", [...rows, { seq: 9, kind: "reply", text: "new" }])?.count, 1);
  assert.deepEqual(resumeOffer([mark], "host", "a", "e", [{ ...rows[0], seq: 9 }]), { mark });
  for (const [host, agent, epoch] of [["other", "a", "e"], ["host", "b", "e"], ["host", "a", "rewound"]]) {
    assert.equal(resumeOffer([mark], host, agent, epoch, rows), undefined);
  }
  assert.equal(resumeOffer([mark], "host", "a", "e", [rows[0], { ...rows[1], text: "changed" }]), undefined);
  assert.equal(updateMarks([mark], { ...mark, time: mark.time + 100 }).length, 1);
  const stored = updateMarks(Array.from({ length: 60 }, (_, i) => ({ ...mark, agent: String(i) })), mark);
  assert.ok(stored.length <= 32);
  assert.equal(stored[0], mark);
  assert.equal(updateMarks(stored, { ...mark, time: mark.time + 5 }), stored);
});

test("a growing reply keeps the original paragraph only when the saved prefix still matches", () => {
  const prompt: ReaderRow = { seq: 1, kind: "user", text: "question" };
  const reply: ReaderRow = { seq: 2, kind: "reply", messageId: "reply", text: "One\n\nTwo" };
  const mark = readingMark("host", "a", "e", prompt, reply, 1);
  const more = { ...reply, seq: 5, text: reply.text + "\n\nThree" };
  const offer = (row: ReaderRow) => resumeOffer([mark], "host", "a", "e", [prompt, row,
    { seq: 7, kind: "reply", text: "Next message" }]);
  assert.equal(offer(more)?.mark.seq, 5);
  assert.equal(offer(more)?.mark.paragraph, 1);
  assert.equal(offer(more)?.count, 1);
  assert.equal(offer({ ...more, text: "Different answer" }), undefined);
  assert.equal(offer({ ...more, messageId: "replacement" }), undefined);
  assert.equal(offer({ ...more, seq: 2, text: "One" }), undefined);
});

test("reader groups never cross a reply or error and result mode keeps the prompt and failures", () => {
  const peer = (seq: number): ReaderRow => ({ seq, text: "report " + seq, kind: "peer", sender: { id: "p" } });
  const rows: ReaderRow[] = [
    { seq: 1, kind: "user", text: "Review:", images: [{ path: "/cover", alt: "x" }] },
    peer(2), peer(4), { seq: 5, kind: "reply", text: "progress" }, peer(6),
    { seq: 8, kind: "error", text: "error" }, peer(9), peer(10), { seq: 11, kind: "reply", text: "ready", result: true },
  ];
  const grouped = groupPeers(rows);
  assert.deepEqual(grouped.map(item => item.seq), [1, 2, 5, 6, 8, 9, 11]);
  assert.deepEqual(grouped[1].deliveries?.map(d => d.text), ["report 2", "report 4"]);
  assert.equal(grouped[3], rows[4]);
  assert.deepEqual(grouped.filter(resultOnly), [rows[0], rows[5], rows[8]]);
  assert.equal(rows[1].text, "report 2");
  assert.ok(!("deliveries" in rows[1]));
  assert.equal(groupPeers(grouped.filter(resultOnly))[0], rows[0]);
});

test("block resources follow Markdown, group photos and ignore code, false positives and foreign paths", () => {
  const rows: ReaderRow[] = [
    { seq: 1, kind: "user", text: "", images: [{ alt: "photo", path: "/photo" }] },
    { seq: 2, kind: "reply", text: [
      "[![Cover](./Imagen)](https://docs.example.com) ![cover](./Imagen) ![photo](/photo)",
      "", "**[video](demo.mp4)** and [notes][pdf].", "", "[pdf]: ./notes.pdf",
      "", "```js", "const file = '/secret.txt'; // https://code.example.org", "```",
      "", "| file | other |", "| --- | --- |", "| `src/x.ts:42` | [notes](notes.pdf) |",
      "", "<details><summary>More</summary>", "", "- [preview](http://localhost:5000)", "", "</details>",
      "", "`cat release.md` [unsafe](javascript:alert(1))",
    ].join("\n") },
    { seq: 3, kind: "peer", text: "file:///etc/hidden [leak](host.txt) ![file](/private) https://public.example.org",
      sender: { id: "a", serverId: "other" } },
    { seq: 4, kind: "peer", text: "[report](host.txt)", sender: { id: "a" } },
  ];
  const assets = collectResources(rows, "host", "/workspace", new Map([["a", "/sender"]]));
  assert.deepEqual(assets.map(a => [a.kind, typeof a.target === "string" ? a.target : a.target.path]), [
    ["image", "/photo"], ["image", "/workspace/Imagen"], ["link", "https://docs.example.com"],
    ["media", "/workspace/demo.mp4"], ["file", "/workspace/notes.pdf"], ["file", "/workspace/src/x.ts"],
    ["link", "http://localhost:5000"], ["link", "https://public.example.org"], ["file", "/sender/host.txt"],
  ]);
  assert.deepEqual(assets[5].target, { path: "/workspace/src/x.ts", lineStart: 42, lineEnd: undefined });
});

test("peer resources skip shorthand but keep adjacent files and explicit Markdown links on the sender", () => {
  const rows: ReaderRow[] = [{
    seq: 1, kind: "peer", sender: { id: "a" },
    text: "See :42/:83/:105, `worker_test.go:12/:25` and .../out/report.tsv,src/ok.go:18. " +
      "[Full report](docs/.../report.tsv) and [line](src/worker.go#L25).",
  }];
  const files = collectResources(rows, "host", "/workspace", new Map([["a", "/sender"]]));
  assert.deepEqual(files.map(({ title, target }) =>
    [title, typeof target === "string" ? target : target.path, typeof target === "string" ? undefined : target.lineStart]), [
    ["src/ok.go:18", "/sender/src/ok.go", 18],
    ["Full report", "/sender/docs/.../report.tsv", undefined],
    ["line", "/sender/src/worker.go", 25],
  ]);
});

test("standalone provider images, inline photos and the home directory are discoverable without a file suffix", () => {
  const uri = "data:image/png;base64,AAAA";
  const rows: ReaderRow[] = [
    { seq: 1, kind: "reply", text: "![Imagen](Imagen)" },
    { seq: 2, kind: "reply", text: "`~`" },
    { seq: 3, kind: "reply", text: "![Chart](" + uri + ") ![Broken](data:image/png;base64,AAA…)" },
    { seq: 4, kind: "reply", text: "![Web](https://img.example.org/image.png)" },
    { seq: 5, kind: "peer", text: "http://localhost:3000 ![Local](http://127.0.0.1:8080/private)",
      sender: { id: "p", serverId: "foreign" } },
  ];
  assert.deepEqual(collectResources(rows, "this", "/work").map(row => [row.kind, row.title,
    typeof row.target === "string" ? row.target : row.target.path]), [
    ["image", "Imagen", "/work/Imagen"], ["file", "~", "~"], ["image", "Chart", uri],
    ["image", "Web", "https://img.example.org/image.png"],
  ]);
});

test("pending jumps match stable identifiers or anonymous sources and ignore sent comments", () => {
  const rows: ReaderRow[] = [{ seq: 1, kind: "user", text: "ask" },
    { seq: 2, kind: "reply", text: "work", messageId: "a" },
    { seq: 3, kind: "reply", text: "ok", timestamp: "2026-01-02T03:04:05Z" }];
  const base = reviewCommentSchema.parse({ id: "1", status: "pending", agentId: "a", messageId: "a",
    paragraphIndex: 0, paragraphText: "work", text: "fix", createdAt: "2026-12-01" });
  const other = { ...base, id: "2", messageId: "old" };
  const anonymous = { ...base, id: "3", messageId: null, sourceKey: completedSourceKey(Date.parse(rows[2].timestamp!), "ok") };
  const unknown = { ...anonymous, id: "4", sourceKey: null };
  const { here, elsewhere } = splitPending(rows, [base, other, anonymous, unknown, { ...base, status: "sent" }]);
  assert.deepEqual(here, [base, anonymous]);
  assert.deepEqual(elsewhere, [other, unknown]);
});

test("the results filter keeps only answers that close a turn, including across sparse pages", async () => {
  const turn = (id: string, entry: Entry) => ({ ...entry, turnId: id });
  const entries = [
    prompt(1, "question"), turn("one", reply(2, "working")), turn("one", tool(3)),
    turn("one", reply(4, "first result")), turn("two", reply(5, "not a result")),
    ...Array.from({ length: 205 }, (_, i) => turn("two", tool(i + 6))),
    turn("three", reply(211, "second result")), turn("active", reply(212, "in progress")),
  ];
  for (const status of ["running", "idle"]) {
    const raw = history(entries).source;
    const search = createResumeSearch({ async refetch(options) {
      const page = await raw.refetch(options);
      return historyPageRpc.output.parse(JSON.parse(JSON.stringify(projectHistory(historyPageRpc.output.parse({ ...page, agent: { status } }),
        "reader", options.cursor))));
    } }, "a");
    const block = await search.read();
    assert.equal(block.kind, "ready");
    assert.deepEqual(block.rows.filter(row => row.result).map(row => row.seq), status === "running" ? [4, 211] : [4, 211, 212]);
    assert.equal(block.rows.length, 6);
  }
});

test("results ignore invisible separators and never promote a progress note before an error", async () => {
  const entries = [
    prompt(1, "ask"), { ...reply(2, "done"), turnId: "ok" }, { ...reply(3, "---"), turnId: "ok" },
    { ...reply(4, "getting started"), turnId: "failed" },
    { seqEnd: 5, turnId: "failed", item: { type: "error", message: "no access" } },
  ];
  const { source } = history(entries);
  const { first } = readerHost(source);
  for (const data of [source, { refetch: () => first([]) }]) {
    const block = await createResumeSearch(data, "a").read();
    assert.equal(block.kind, "ready");
    assert.deepEqual(block.rows.filter(resultOnly).map(row => row.text), ["ask", "done", "no access"]);
  }
});

test("results keep the last Paseo system notice in each run, even across pages of tools", async () => {
  const notice = "[System Error] Weekly limit reached\n\ncode: rate_limit";
  const entries = [
    prompt(1, "ask"), reply(2, notice), ...Array.from({ length: 205 }, (_, i) => tool(i + 3)),
    ...Array.from({ length: 20 }, (_, i) => reply(208 + i, notice)), tool(228),
    reply(229, "[System Error] Connection failed"), reply(230, notice), tool(231),
    reply(232, "retrying"), reply(233, notice), tool(234),
  ];
  const { source } = history(entries);
  const { first } = readerHost(source);
  for (const data of [source, { refetch: () => first([]) }]) {
    const block = await createResumeSearch(data, "a").read();
    assert.equal(block.kind, "ready");
    assert.deepEqual(block.rows.filter(resultOnly).map(row => row.seq), [1, 227, 229, 230, 233]);
    assert.equal(block.rows.filter(row => row.text === notice).length, 23);
  }
});

test("a quoted notice, peer delivery or normal repeated result is not a run of system errors", () => {
  const text = "[System Error] Try again";
  const rows: ReaderRow[] = [
    { seq: 1, kind: "user", text },
    { seq: 2, kind: "reply", text, result: true },
    { seq: 3, kind: "reply", text, messageId: "example" },
    { seq: 4, kind: "reply", text: "Example: " + text },
    { seq: 5, kind: "peer", text },
    { seq: 6, kind: "reply", text: "OK", result: true },
    { seq: 7, kind: "reply", text: "OK", result: true },
    { seq: 8, kind: "reply", text, result: true },
    { seq: 9, kind: "reply", text, result: true },
  ];
  assert.deepEqual(rows.filter(resultOnly).map(row => row.seq), [1, 2, 6, 7, 9]);
});

test("a forward jump to an evicted block keeps its original tool and running boundaries", async () => {
  for (const running of [false, true]) {
    const entries = [prompt(1, "first"), prompt(2, "next"), reply(3, "a".repeat(132 * 1024))];
    if (!running) entries.push(tool(4));
    const { source } = history(entries);
    const { first, paseo } = readerHost({ async refetch(options) {
      return { ...await source.refetch(options), agent: { status: running ? "running" : "idle" } };
    } });
    const search = createResumeSearch({ async refetch(options) {
      if (options.direction === "tail") return first([]);
      return historyPage(historyPageRpc.input.parse({ ...options, view: "reader", agentId: "a" }), { paseo });
    } }, "a");
    const latest = await search.read();
    assert.equal(latest.kind, "ready");
    assert.deepEqual(latest.rows.filter(resultOnly).map(row => row.seq), [2]);
    assert.equal((await search.read("previous")).kind, "ready");
    entries.push(reply(5, "sent later"));
    const again = await search.read("next");
    assert.equal(again.kind, "ready");
    assert.deepEqual(again.rows.map(row => row.seq), [2, 3]);
    assert.deepEqual(again.rows.filter(resultOnly).map(row => row.seq), [2]);
  }
});

test("a late message ID does not break anonymous comments or force a second download", async () => {
  const text = "formerly anonymous", timestamp = "2026-02-02T00:00:00Z";
  const entries = [prompt(1, "old"), { seqEnd: 2, timestamp,
    item: { type: "assistant_message", text, messageId: "confirmed" } }, prompt(3, "latest")];
  const { source, calls } = history(entries);
  const search = createResumeSearch(source, "a");
  await search.read();
  const target = await search.read({ sourceKey: completedSourceKey(Date.parse(timestamp), text) });
  assert.equal(target.kind, "ready");
  assert.equal(target.position.seq, 1);
  await search.read("next");
  const before = calls.length;
  assert.equal((await search.read({ messageId: "confirmed" })).kind, "ready");
  assert.equal(calls.length, before);
});

test("jumping to an older pending comment downloads only the matching block and keeps both arrows", async () => {
  const entries = Array.from({ length: 70 }, (_, i) => [prompt(i * 2 + 1, "question " + i),
    { seqEnd: i * 2 + 2, item: { type: "assistant_message", text: "answer " + i, messageId: "reply-" + i } }]).flat();
  const timeline = history(entries).source;
  const paseo = { agents: { ref: () => ({ timeline }) } } as unknown as Parameters<typeof historyPage>[1]["paseo"];
  const wire: string[] = [];
  const search = createResumeSearch({ async refetch(options) {
    const page = await historyPage(historyPageRpc.input.parse({ ...options, view: "reader", agentId: "a" }), { paseo });
    wire.push(JSON.stringify(page));
    return historyPageRpc.output.parse(JSON.parse(wire.at(-1)!));
  } }, "a");
  assert.equal((await search.read()).kind, "ready");
  const target = await search.read({ messageId: "reply-4" });
  assert.equal(target.kind, "ready");
  assert.equal(target.rows[0].text, "question 4");
  assert.equal(wire.length, 2, "one opening and one jump when the daemon already has the destination block");
  assert.doesNotMatch(wire.join(""), /answer 30|question 55|reply-22/);
  assert.equal((await search.read({ messageId: "deleted" })).kind, "missing");
  for (const [step, seq] of [["next", 11], ["previous", 9], ["previous", 7], [{ prompt: 119 }, 119], ["next", 121]] as const) {
    const result = await search.read(step);
    assert.equal(result.kind, "ready");
    assert.equal(result.rows[0].seq, seq);
  }
});

test("a jump never returns the last fragment of a block or skips the first half on page boundaries", async () => {
  const entries = [
    prompt(1, "old"), { ...reply(2, "target"), item: { ...reply(2, "target").item, messageId: "note" } },
    ...Array.from({ length: 244 }, (_, i) => tool(i + 3)), reply(247, "last"),
    prompt(248, "newer"), reply(249, "skip me"), prompt(250, "latest"),
  ];
  const { source } = history(entries);
  const { paseo } = readerHost(source);
  const wire: HistoryPage[] = [];
  const search = createResumeSearch({ async refetch(options) {
    const page = await historyPage(historyPageRpc.input.parse({ ...options, view: "reader", agentId: "a" }), { paseo });
    wire.push(historyPageRpc.output.parse(JSON.parse(JSON.stringify(page))));
    return wire.at(-1)!;
  } }, "a");
  await search.read();
  const jump = await search.read({ messageId: "note" });
  assert.equal(jump.kind, "ready");
  assert.deepEqual(jump.rows.map(row => row.text), ["old", "target", "last"]);
  assert.doesNotMatch(JSON.stringify(wire), /skip me/);
  assert.equal(jump.position.next?.seq, 248);
  assert.equal(jump.position.next?.next?.seq, 250);
});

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

test("finishing an already visible response notifies the reader once without sending the text again", async () => {
  const controller = new AbortController();
  const out: HistoryUpdate[] = [];
  let emit!: (message: object) => void;
  const timeline = { subscribe(handler: typeof emit) {
    emit = handler;
    return Object.assign(() => {}, { ready: Promise.resolve() });
  } };
  await publishHistory({ agentId: "a", view: "reader" }, {
    paseo: { agents: { ref: () => ({ timeline }) } } as unknown as Parameters<typeof publishHistory>[1]["paseo"],
    signal: controller.signal, async push(value) {
      out.push(value);
      if (value.type !== "ready") return;
      emit({ agentId: "a", event: { type: "turn_completed" } });
      emit({ agentId: "a", event: { type: "turn_completed" } });
      controller.abort();
    },
  });
  assert.deepEqual(out, [{ type: "ready" }, { type: "updated" }]);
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
      const after = options.cursor ? entries.findIndex(entry => entry.seqEnd >= options.cursor!.seq) : -1;
      const end = after < 0 ? entries.length : after;
      const start = Math.max(0, end - options.limit);
      return {
        agentId: "a", epoch, hasOlder: start > 0, entries: entries.slice(start, end),
        startCursor: start < end ? { epoch, seq: entries[start].seqEnd } : null,
      };
    },
  };
  return { calls, source };
}

test("reader handoff is per installation, reconciles multiple passages, and expires with the card subscription", async () => {
  const host = {}, other = {};
  const sent: { scope: { resume?: unknown[] }; send: (event: HistoryUpdate) => void }[] = [];
  const connect = (paseo: object) => registerHistory({
    paseo, subscribe(_: unknown, scope: { resume?: unknown[] }, send: (event: HistoryUpdate) => void) {
      sent.push({ scope, send });
      return Object.assign(() => {}, { ready: Promise.resolve() });
    },
  } as unknown as Parameters<typeof registerHistory>[0]);
  const dispose = connect(host), disposeOther = connect(other);
  const native = (): never => { throw Error("not expected"); };
  const stop = subscribeHistory(host, { agentId: "a", view: "cards" }, native, () => {});
  const first = "a".repeat(43), second = "b".repeat(43);
  const page = { agentId: "a", epoch: "e", startCursor: null, hasOlder: false };
  rememberCardPage(host, { ...page, receipt: first, entries: [prompt(1, "q"), tool(2), reply(3, "r")] });
  rememberCardPage(host, { ...page, receipt: second, entries: [reply(5, "tail")] });
  const frames: HistoryPage[] = [];
  function read(key: object, agentId = "a", prior?: HistoryPage) {
    const sub = subscribeHistory(key, { agentId, view: "reader" }, native, () => {}, {
      prior, receive: page => frames.push(page),
    });
    return { sub, ...sent.at(-1)! };
  }
  const current = read(host);
  assert.equal(current.scope.resume?.length, 2);
  for (const otherReader of [read(other), read(host, "other")]) {
    assert.deepEqual(otherReader.scope.resume, []);
    otherReader.send({ type: "ready" });
    await otherReader.sub.ready;
    otherReader.sub();
  }
  assert.equal(frames.length, 0, "old hosts fall back to regular pages");
  stop();
  const expired = read(host);
  assert.deepEqual(expired.scope.resume, []);
  expired.sub();
  const received = [reply(4, "new")];
  Object.freeze(received);
  current.send({ type: "ready", page: { ...page, pages: 3, entries: received,
    reuse: [{ at: 0, receipt: first }, { at: 3, receipt: second }], receipt: "r".repeat(43) } });
  await current.sub.ready;
  assert.equal(frames.length, 1);
  assert.equal(received.length, 1);
  assert.deepEqual(frames[0].entries.map(row => row.item.text), ["q", "r", "new", "tail"]);
  const refresh = read(host, "a", frames[0]);
  assert.deepEqual(refresh.scope.resume, [{ seq: 1, count: 4, receipt: frames[0].receipt }]);
  refresh.send({ type: "ready", page: { ...page, pages: 1, entries: [], reuse: [{ at: 0, receipt: second }] } });
  await assert.rejects(refresh.sub.ready);
  assert.equal(frames.length, 1);
  const oversized = read(host, "a", { ...frames[0], entries: Array(2401).fill(received[0]) });
  assert.deepEqual(oversized.scope.resume, []);
  oversized.sub();
  current.sub(); refresh.sub();
  dispose(); disposeOther();
});

test("a burst of card changes is delivered in order, flushes before boundaries and stops with the subscriber", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const controller = new AbortController();
  const host = {};
  const wire: HistoryUpdate[] = [], got: number[] = [];
  let emit!: (value: object) => void, running!: Promise<void>;
  const timeline = { subscribe(handler: typeof emit) {
    emit = handler;
    return Object.assign(() => {}, { ready: Promise.resolve() });
  } };
  const dispose = registerHistory({
    paseo: host, subscribe(_: unknown, input: unknown, send: (event: HistoryUpdate) => void) {
      running = publishHistory(historyUpdates.input.parse(input), {
        paseo: { agents: { ref: () => ({ timeline }) } } as unknown as Parameters<typeof publishHistory>[1]["paseo"],
        signal: controller.signal, async push(value) {
          wire.push(value);
          send(historyUpdates.event.parse(JSON.parse(JSON.stringify(value))));
        },
      });
      return Object.assign(() => controller.abort(), { ready: Promise.resolve() });
    },
  } as unknown as Parameters<typeof registerHistory>[0]);
  const sub = subscribeHistory(host, { agentId: "a", view: "cards", batch: true }, () => { throw Error("unexpected"); },
    row => got.push(row.seq ?? -1));
  await sub.ready;
  const row = (seq: number) => emit({ agentId: "a", seq, epoch: "e", event: { type: "timeline",
    item: { type: "tool_call", status: "completed", callId: "discard-id", detail: "discard" } } });
  for (let i = 1; i <= 130; ++i) row(i);
  emit({ agentId: "a", event: { type: "turn_completed" } });
  assert.deepEqual(got, [...Array.from({ length: 130 }, (_, i) => i + 1), -1]);
  assert.ok(wire.length < 10);
  assert.ok(!JSON.stringify(wire).includes("discard"));
  row(131);
  t.mock.timers.tick(50);
  assert.equal(got.at(-1), 131);
  // Galleries need to distinguish overlapping commands without shipping
  // provider IDs or the command details to the phone.
  const message = (seq: number, text: string) => emit({ agentId: "a", seq, epoch: "e",
    event: { type: "timeline", turnId: "turn", item: { type: "assistant_message", text } } });
  const step = (seq: number, status: string, callId: string) => emit({ agentId: "a", seq, epoch: "e",
    event: { type: "timeline", turnId: "turn", item: { type: "tool_call", name: "shell", status, callId } } });
  message(132, "Analyzing the logs");
  step(133, "running", "discard-text");
  step(134, "completed", "discard-text");
  t.mock.timers.tick(50);
  assert.ok(!JSON.stringify(wire.at(-1)).includes("callId"));
  message(135, "![one](/one.png)");
  t.mock.timers.tick(50);
  step(136, "running", "discard-one");
  step(137, "running", "discard-two");
  t.mock.timers.tick(50);
  step(138, "completed", "discard-two");
  step(139, "completed", "discard-one");
  t.mock.timers.tick(50);
  const keys = wire.slice(-2).flatMap(event => historyUpdates.event.parse(event).batch!.map(e => e.item?.callId));
  assert.ok(keys[0] && keys[1] && keys[0] !== keys[1]);
  assert.deepEqual(keys.slice(2), [keys[1], keys[0]]);
  assert.ok(!JSON.stringify(wire).includes("discard"));
  message(140, "Before the reports");
  emit({ agentId: "a", seq: 141, epoch: "e", event: { type: "timeline", turnId: "turn",
    item: { type: "tool_call", name: "agent_message", callId: "peer", status: "completed", agentMessage: { event: "message" } } } });
  emit({ agentId: "a", seq: 142, epoch: "e", event: { type: "timeline", turnId: "turn",
    item: { type: "reasoning", text: "discard-reasoning" } } });
  step(143, "running", "discard-after-peer");
  emit({ agentId: "a", seq: 144, epoch: "e", event: { type: "timeline", turnId: "turn",
    item: { type: "tool_call", name: "bash", status: "completed", callId: "discard-after-peer",
      detail: { type: "shell", exitCode: 2, output: "discard-output" } } } });
  t.mock.timers.tick(50);
  const calls = historyUpdates.event.parse(wire.at(-1)).batch!.slice(-2).map(row => row.item);
  assert.deepEqual(calls.map(item => item?.callId), ["143", "143"]);
  assert.equal(calls[1]?.status, "failed");
  assert.ok(!JSON.stringify(wire).includes("discard"));
  row(145);
  sub(); await running;
  t.mock.timers.tick(50);
  assert.equal(got.at(-1), 144);
  dispose();
});

test("a gallery opened mid-command correlates only its outstanding calls across the page and live stream", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const controller = new AbortController();
  const received: HistoryUpdate[] = [];
  let emit!: (value: object) => void;
  const timeline = { subscribe(handler: typeof emit) {
    emit = handler;
    return Object.assign(() => {}, { ready: Promise.resolve() });
  } };
  const running = publishHistory({ agentId: "a", view: "cards", batch: true }, {
    paseo: { agents: { ref: () => ({ timeline }) } } as unknown as Parameters<typeof publishHistory>[1]["paseo"],
    signal: controller.signal, async push(value) { received.push(historyUpdates.event.parse(value)); },
  });
  try {
    const step = (seq: number, status: string, callId: string) => ({
      seqEnd: seq, turnId: "t", item: { type: "tool_call", name: "shell", status, callId },
    });
    const image = { ...reply(1, "![one](/one.png)"), turnId: "t" };
    const entries = [image, step(2, "completed", "provider-old"), step(3, "running", "provider-one"),
      step(4, "running", "provider-two")];
    const page = projectHistory({ agentId: "a", epoch: "e", startCursor: null, hasOlder: false, entries }, "cards", undefined, true);
    for (const { seqEnd: seq, item } of [reply(5, "Finished report"), step(6, "failed", "provider-two"),
      reply(7, "![two](/two.png)"), step(8, "running", "provider-one"), step(9, "completed", "provider-one")]) {
      emit({ agentId: "a", seq, epoch: "e", event: { type: "timeline", turnId: "t", item } });
    }
    t.mock.timers.tick(50);
    const [, old, one, two] = page.entries.map(row => row.item.callId);
    assert.equal(old, undefined);
    assert.ok(one && two && one !== two);
    assert.deepEqual(received.flatMap(event => event.batch ?? []).map(row => row.item?.callId),
      [undefined, two, undefined, one, one]);
    assert.doesNotMatch(JSON.stringify([page, received]), /provider-/);
  } finally { controller.abort(); await running; }
});

test("reader keeps the assistant identity for comments and discounts pages already scanned on the host", async () => {
  const entries = [prompt(1, "question"), { seqEnd: 2, timestamp: "today",
    item: { type: "assistant_message", text: "answer", messageId: "reply" } }];
  const result = await createResumeSearch(history(entries).source, "a").read();
  assert.equal(result.kind, "ready");
  assert.equal(result.rows[1].messageId, "reply");
  let calls = 0;
  const source = history([prompt(1, "start"), ...Array.from({ length: 602 }, (_, i) => tool(i + 2))]);
  const search = createResumeSearch({ async refetch(options) {
    const page = await source.source.refetch(options);
    return ++calls === 1 ? { ...page, pages: 11 } : page;
  } }, "a");
  assert.equal((await search.read()).kind, "older");
  assert.equal(calls, 2);
  assert.equal((await search.read()).kind, "ready");
});

test("reader comments, selection and copy use only the visible assistant text", async () => {
  const hidden = "<oai-mem-citation>internal</oai-mem-citation>";
  const literal = "```html\n" + hidden + "\n```";
  const answer = "First\n\n---\n\nSecond";
  const result = await createResumeSearch(history([
    prompt(1, "---"), reply(2, " --- "), reply(3, hidden), reply(4, answer + "\n\n" + hidden),
    reply(5, literal), reply(6, "***\n___"),
  ]).source, "a").read();
  assert.equal(result.kind, "ready");
  assert.deepEqual(result.rows.map(row => [row.seq, row.text]), [[1, "---"], [4, answer], [5, literal]]);
});

function readerHost(source: HistorySource) {
  const timeline = { ...source, subscribe: () => Object.assign(() => {}, { ready: Promise.resolve() }) };
  const paseo = { agents: { ref: () => ({ timeline }) } } as unknown as Parameters<typeof publishHistory>[1]["paseo"];
  async function first(resume: unknown[]) {
    const controller = new AbortController();
    const out: HistoryUpdate[] = [];
    await publishHistory(historyUpdates.input.parse({ agentId: "a", view: "reader", resume }), {
      paseo, signal: controller.signal, async push(value) {
        out.push(historyUpdates.event.parse(JSON.parse(JSON.stringify(value))));
        controller.abort();
      },
    });
    assert.equal(out.length, 1);
    assert.equal(out[0].type, "ready");
    const page = out[0].page;
    assert.ok(page);
    return page;
  }
  return { paseo, first };
}

test("the daemon stops after twelve sparse pages and continues from the oldest real cursor on request", async () => {
  const { calls, source } = history([prompt(1, "start"),
    ...Array.from({ length: 2399 }, (_, i) => tool(i + 2)), reply(2401, "end")]);
  const { first } = readerHost(source);
  const page = await first([]);
  assert.equal(page.pages, 12);
  assert.equal(calls.length, 12);
  assert.equal(page.startCursor?.seq, 2);
  const search = createResumeSearch({ async refetch(options) {
    return options.direction === "tail" ? page : source.refetch(options);
  } }, "a");
  assert.equal((await search.read()).kind, "older");
  assert.equal(calls.length, 12);
  const result = await search.read();
  assert.equal(result.kind, "ready");
  assert.deepEqual(result.rows.map(row => row.text), ["start", "end"]);
  assert.deepEqual(calls[12].cursor, page.startCursor);
});

test("the first reader event searches locally, verifies chat text and only omits exact matches", async () => {
  const question = { ...prompt(1, "question"), timestamp: "now" };
  const body = "Original reply. ".repeat(600);
  const entries = [question, ...Array.from({ length: 440 }, (_, i) => tool(i + 2)), reply(442, body)];
  const { calls, source } = history(entries);
  const { paseo, first } = readerHost(source);
  const card = historyPageRpc.output.parse(await historyPage(historyPageRpc.input.parse({
    agentId: "a", view: "cards", direction: "tail", limit: 100, receipt: true,
  }), { paseo } as Parameters<typeof historyPage>[1]));
  assert.ok(card.receipt);
  const hints = [{ seq: 442, count: 1, receipt: card.receipt }];
  const initial = await first(hints);
  assert.equal(calls.length, 4);
  assert.equal(initial.pages, 3);
  assert.deepEqual(initial.entries, [question]);
  assert.deepEqual(initial.reuse, [{ at: 1, receipt: card.receipt }]);
  assert.ok(initial.receipt);
  const refresh = await first([{ seq: 1, count: 2, receipt: initial.receipt }]);
  assert.deepEqual(refresh.entries, []);
  assert.deepEqual(refresh.reuse, [{ at: 0, receipt: initial.receipt }]);
  entries.push(reply(443, "next"));
  const more = await first([{ seq: 1, count: 2, receipt: initial.receipt }]);
  assert.deepEqual(more.entries, [reply(443, "next")]);
  for (const change of [{ timestamp: "changed" }, { item: { type: "assistant_message", text: body, messageId: "id" } },
    { item: { type: "assistant_message", text: body + "!" } }]) {
    entries[441] = { ...reply(442, body), ...change };
    const changed = await first(hints);
    assert.equal(changed.reuse?.length ?? 0, 0);
    assert.deepEqual(changed.entries, [question, entries[441], entries[442]]);
  }
});

test("card pages preserve positions, attachment references and tool boundaries without transferring tool bodies", async () => {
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
  const timeline = { refetch: async () => page };
  const paseo = { agents: { ref: () => ({ timeline }) } } as unknown as Parameters<typeof historyPage>[1]["paseo"];
  const compact = await historyPage({ view: "cards", agentId: "a", direction: "tail", limit: 6, receipt: true }, { paseo });
  assert.equal(compact.entries[2].item.callId, undefined);
  assert.equal(compact.entries[5].item.callId, "peer");
  assert.equal(compact.entries[0].seqStart, undefined);
  assert.deepEqual(compact.entries.map(r => r.seqStart ?? r.seqEnd), page.entries.map(r => r.seqStart));
  assert.equal(compact.entries[2].item.name, "shell");
  assert.equal(compact.entries[4].item.messageId, "r");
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

test("reader arrows stop at each user message even inside a single projected page", async () => {
  const review = 'Review:\n\n[1] On: "q"\nComment: "c"';
  const entries = [
    tool(1), prompt(2, "one"), reply(3, "first"), prompt(4, review),
    { seqEnd: 5, item: { type: "tool_call", status: "completed", agentMessage: {
      sender: { id: "worker" }, event: "message", text: "Delivery",
    } } }, { seqEnd: 6, item: { type: "error", message: "Failed" } },
    { seqEnd: 7, item: { type: "user_message", images: [{ path: "/demo/image", fileName: "Photo" }] } },
    prompt(9, "four"), reply(10, "last"),
  ];
  const { calls, source } = history(entries);
  const { paseo, first } = readerHost(source);
  const search = createResumeSearch({ async refetch(options) {
    if (options.direction === "tail") return first([]);
    return historyPageRpc.output.parse(await historyPage({ view: "reader", agentId: "a", ...options }, { paseo }));
  } }, "a");
  const go = async (direction: "previous" | "next" | undefined, seq: number[]) => {
    const block = await search.read(direction);
    assert.equal(block.kind, "ready");
    assert.deepEqual(block.rows.map(row => row.seq), seq);
    assert.equal(block.hasPrevious, seq[0] !== 2);
    assert.equal(!!block.position.next, seq[0] !== 9);
    return block;
  };
  await go(undefined, [9, 10]);
  assert.equal(calls.length, 1, "opening must not request the previous block");
  const photo = await go("previous", [7]);
  assert.deepEqual(photo.rows[0].images, [{ path: "/demo/image", alt: "Photo" }]);
  const sent = await go("previous", [4, 5, 6]);
  assert.deepEqual(sent.rows.map(row => row.text), [review, "Delivery", "Failed"]);
  await go("previous", [2, 3]);
  assert.deepEqual(calls.map(c => c.cursor?.seq), [undefined, 9, 7, 4]);
  entries.push(prompt(11, "new during reading"));
  await go("next", [4, 5, 6]);
  await go("previous", [2, 3]);
  await go("next", [4, 5, 6]);
  await go("next", [7]);
  await go("next", [9, 10]);
  assert.equal(calls.length, 4, "recent blocks need no further mobile requests");
});

test("reader bookmarks survive cache eviction and reconnect without retaining or skipping replies", async () => {
  const entries = Array.from({ length: 10 }, (_, i) => [prompt(2*i+1, "same"), reply(2*i+2, "reply "+i)]).flat();
  const { source, calls } = history(entries);
  const first = createResumeSearch(source, "a");
  const block = async (search: typeof first, index: number, direction?: "next" | "previous") => {
    const result = await search.read(direction);
    assert.equal(result.kind, "ready");
    assert.deepEqual(result.rows.map(row => row.text), ["same", "reply " + index]);
    return result.position;
  };
  await block(first, 9);
  for (let i = 8; i >= 0; --i) await block(first, i, "previous");
  entries.push(reply(21, "more"), prompt(22, "new"));
  for (let i = 1; i < 10; ++i) await block(first, i, "next");
  assert.ok(calls.length > 10, "long browsing sessions must evict old blocks");
  const bookmark = await block(first, 8, "previous");
  assert.doesNotMatch(JSON.stringify(bookmark), /same|reply/);
  first.cancel();
  const again = createResumeSearch(source, "a", bookmark);
  await block(again, 8);
  await block(again, 9, "next");
  await assert.rejects(createResumeSearch(history(entries, "new epoch").source, "a", bookmark).read());
  entries.splice(16, 1);
  await assert.rejects(createResumeSearch(source, "a", bookmark).read(), "never substitute a different prompt");
});

test("previous blocks batch sparse pages on the daemon and still require explicit continuation", async () => {
  const { calls, source } = history([prompt(1, "first"),
    ...Array.from({ length: 2400 }, (_, i) => tool(i + 2)), reply(2402, "answer"), prompt(2403, "last")]);
  const { paseo, first } = readerHost(source);
  let requests = 0;
  const search = createResumeSearch({ async refetch(options) {
    requests++;
    if (options.direction === "tail") return first([]);
    const input = historyPageRpc.input.parse({ ...options, agentId: "a", view: "reader" });
    return historyPageRpc.output.parse(await historyPage(input, { paseo }));
  } }, "a");
  assert.equal((await search.read()).kind, "ready");
  const pending = search.read("previous");
  assert.equal((await search.read("previous")).kind, "cancelled");
  assert.equal((await pending).kind, "older");
  assert.equal(requests, 2);
  assert.equal(calls.length, 13);
  const old = await search.read("previous");
  assert.equal(old.kind, "ready");
  assert.deepEqual(old.rows.map(row => row.text), ["first", "answer"]);
  assert.equal(requests, 3);
  assert.equal(calls.at(-1)?.cursor?.seq, 3);
  const latest = await search.read("next");
  assert.equal(latest.kind, "ready");
  assert.deepEqual(latest.rows.map(row => row.text), ["last"]);
});

test("a stale earlier block never sends back part of a different timeline", async () => {
  const { paseo } = readerHost(history([prompt(1, "other conversation")], "new").source);
  const page = historyPageRpc.output.parse(await historyPage({
    view: "reader", agentId: "a", direction: "before", limit: 200, readerPages: 12, cursor: { epoch: "old", seq: 5 },
  }, { paseo }));
  assert.equal(page.staleCursor, true);
  assert.deepEqual(page.entries, []);
});

test("the first block stays first after finding a tools-only prelude", async () => {
  const { calls, source } = history([...Array.from({ length: 205 }, (_, i) => tool(i + 1)),
    prompt(206, "first"), prompt(207, "last")]);
  const search = createResumeSearch(source, "a");
  await search.read();
  await search.read("previous");
  assert.equal((await search.read("previous")).kind, "empty");
  const reads = calls.length;
  await search.read("next");
  const first = await search.read("previous");
  assert.equal(first.kind, "ready");
  assert.equal(first.hasPrevious, false);
  assert.equal(calls.length, reads);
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

test("card snapshots keep nonzero shell exits out of successful runs without sending their details", () => {
  const entries = [2, 0, null, 2, 2].map((exitCode, i) => ({
    seqEnd: i + 1, item: { type: "tool_call", name: "bash", status: i === 3 ? "running" : "completed",
      detail: { type: i === 4 ? "other" : "shell", exitCode, command: "private command", output: "private result" } },
  }));
  for (const compact of [false, true]) {
    const page = projectHistory({ agentId: "a", epoch: "e", startCursor: null, hasOlder: false, entries }, "cards", undefined, compact);
    assert.deepEqual(page.entries.map(row => row.item.status), ["failed", "completed", "completed", "running", "completed"]);
    assert.doesNotMatch(JSON.stringify(page), /private|exitCode/);
  }
});

test("card projection preserves hidden gallery boundaries without sending error or permission data", () => {
  const entries = [
    { status: "failed", error: { message: "private" }, detail: { type: "shell", exitCode: 1 } },
    { status: "failed", detail: { type: "permission_request", message: "private" } },
    { status: "completed", error: "private" },
    { status: "completed", detail: { type: "plan", text: "private" } },
    { status: "completed", detail: { type: "shell", exitCode: 1 } },
  ].map((item, i) => ({ seqEnd: i + 1, item: { type: "tool_call", name: "example", ...item } }));
  for (const compact of [false, true]) {
    const raw = projectHistory({ agentId: "a", epoch: "e", startCursor: null, hasOlder: false, entries }, "cards", undefined, compact);
    const page = historyPageRpc.output.parse(raw);
    assert.deepEqual(page.entries.map(row => row.item.galleryBarrier), [undefined, true, true, true, undefined]);
    assert.doesNotMatch(JSON.stringify(raw), /private|permission_request|exitCode/);
  }
});

test("Resume keeps a terminal tool failure without transmitting command data or stale attempts", async () => {
  const failed = (seq: number, turnId = "build"): Entry => ({ ...tool(seq), turnId, timestamp: "now",
    item: { type: "tool_call", status: "failed", name: "private command", text: "private details" } });
  const start = [prompt(1, "Start"), { ...reply(2, "Working"), turnId: "build" }, failed(3)];
  const failures = async (entries: Entry[], running = false) => {
    const { source } = history(entries);
    const page = await readerHost(source).first([]);
    assert.doesNotMatch(JSON.stringify(page), /private/);
    const rows = [];
    for (const raw of [true, false]) {
      const result = await createResumeSearch({ async refetch(opts) {
        return { ...(raw ? await source.refetch(opts) : page), running };
      } }, "a").read();
      assert.equal(result.kind, "ready");
      rows.push(result.rows.filter(resultOnly).map(row => [row.kind, row.seq]));
    }
    assert.deepEqual(rows[1], rows[0]);
    return rows[0];
  };
  assert.deepEqual(await failures(start), [["user", 1], ["failure", 3]]);
  const bash = { seqEnd: 3, turnId: "build", item: { type: "tool_call", name: "bash", status: "completed",
    detail: { type: "shell", exitCode: 2, command: "private command" } } };
  assert.deepEqual(await failures([...start.slice(0, 2), bash]), [["user", 1], ["failure", 3]]);
  assert.deepEqual(await failures(start, true), [["user", 1]]);
  assert.deepEqual(await failures([...start, failed(4)]), [["user", 1], ["failure", 4]]);
  assert.deepEqual(await failures([...start, { ...reply(4, "Done"), turnId: "build" }]), [["user", 1], ["reply", 4]]);
  assert.deepEqual(await failures([...start, { seqEnd: 4, item: { type: "error", message: "Failed" }, turnId: "build" }]),
    [["user", 1], ["error", 4]]);
  const retry = Array.from({ length: 205 }, (_, i) => ({ ...tool(i + 4), turnId: "build" }));
  assert.deepEqual(await failures([...start, ...retry]), [["user", 1]]);
  assert.deepEqual(await failures([...start, ...retry, failed(209, "next")]), [["user", 1], ["failure", 209]]);
});

test("the on-demand question index returns bounded previews, reviews and photos without reply payloads", async () => {
  const entries = [
    prompt(1, "First"), prompt(2, 'Review:\n\n[1] On: "old"\nComment: "Try again"'), reply(3, "private answer"),
    { seqEnd: 4, item: { type: "user_message", images: [{ path: "/private", fileName: "Photo" }] } },
    prompt(5, "  A  question\n" + "💬".repeat(220)), reply(6, "private output"),
  ];
  const { source, calls } = history(entries);
  const { paseo } = readerHost(source);
  const read = async (cursor: { seq: number; epoch: string }) => historyPageRpc.output.parse(await historyPage(
    historyPageRpc.input.parse({ agentId: "a", view: "reader", direction: "before", limit: 200, readerPages: 12, cursor,
      questions: true }), { paseo }));
  const page = await read({ seq: 7, epoch: "stable" });
  assert.equal(calls.length, 1);
  assert.deepEqual(page.entries, []);
  assert.doesNotMatch(JSON.stringify(page), /private/);
  assert.deepEqual(page.questions?.map(q => q.seq), [5, 4, 2, 1]);
  assert.match(page.questions![0].preview, /^A question /);
  assert.ok(page.questions![0].preview.length <= 160);
  assert.equal(page.questions![1].photos, 1);
  assert.equal(page.questions![2].comments, 1);
  assert.equal(page.questions![2].preview, "Try again");
  assert.equal(page.hasOlder, false);
  entries.push(...Array.from({ length: 40 }, (_, i) => prompt(i + 7, String(i))));
  const many = await read({ seq: 47, epoch: "stable" });
  assert.ok(many.hasOlder && many.startCursor && many.questions && many.questions.length <= 24);
  const more = await read(many.startCursor);
  assert.deepEqual([...many.questions, ...more.questions!].map(q => q.seq),
    entries.filter(e => e.item.type === "user_message").map(e => e.seqEnd).reverse());
  assert.equal((await read({ seq: 47, epoch: "other" })).staleCursor, true);
});

test("Resume groups photos across recovered failures on either side of a page boundary", async () => {
  const { groupReaderRows } = await import("../client/reader-tools.ts");
  const photo = (seq: number) => ({ turnId: "demo", seqEnd: seq,
    item: { type: "assistant_message", text: "![Same](./same.png)", messageId: "pic" + seq } });
  const fail = (seq: number) => ({ seqEnd: seq, turnId: "demo",
    item: { type: "tool_call", status: "failed", name: "shell", error: { message: "private" } } });
  const sequence = [prompt(1, "Show me"), photo(2), fail(3), photo(4), fail(5),
    ...Array.from({ length: 199 }, (_, i) => ({ ...tool(6 + i), turnId: "demo" })), photo(205), fail(206)];
  for (const raw of [true, false]) {
    const { source } = history(sequence);
    const block = await createResumeSearch(raw ? source : { refetch: () => readerHost(source).first([]) }, "a").read();
    assert.equal(block.kind, "ready");
    const rows = groupReaderRows(block.rows);
    assert.deepEqual(rows.map(row => row.kind), ["user", "reply", "failure"]);
    assert.equal(rows[1].gallery?.images.length, 3);
    assert.equal(rows[1].gallery?.anchor(2)?.galleryId, "pic205");
    assert.equal(rows[2].seq, 206);
  }
});

test("Resume groups seven images over successful tools and retains exact local anchors and barriers", async () => {
  const { groupReaderRows, visibleInResults } = await import("../client/reader-tools.ts");
  const photo = (seq: number, turnId = "demo"): Entry => ({ turnId, seqEnd: seq,
    item: { type: "assistant_message", text: "![Same](./same.png)", messageId: "pic" + seq } });
  const sequence = [prompt(1, "Show me"), photo(2), ...Array.from({ length: 205 }, (_, i) =>
    ({ ...tool(3 + i), turnId: "demo" })), photo(208), photo(209), photo(210), photo(211), photo(212), photo(213)];
  for (const raw of [true, false]) {
    const { source } = history(sequence);
    const block = await createResumeSearch(raw ? source : { refetch: () => readerHost(source).first([]) }, "a").read();
    assert.equal(block.kind, "ready");
    const cells = groupReaderRows(block.rows);
    assert.equal(cells.length, 2);
    const group = cells[1].gallery;
    assert.equal(group?.images.length, 7);
    assert.equal(group?.anchor(4)?.galleryId, "pic211");
    const target = group?.anchor(4)?.target;
    assert.equal(target?.kind, "image");
    assert.equal(target.imageIndex, 0);
    assert.deepEqual(visibleInResults(cells, block.rows), cells);
  }
  for (const separator of [
    { ...tool(3), item: { type: "tool_call", status: "canceled" } },
    { ...tool(3), item: { type: "tool_call", status: "failed", name: "ask_permission" } },
    { ...tool(3), item: { type: "tool_call", status: "running" } },
    { ...tool(3), item: { type: "notice" } },
    { ...tool(3), item: { type: "tool_call", status: "completed", agentMessage: { event: "finished" } } },
    reply(3, "This is separate"),
  ]) {
    const { source } = history([prompt(1, "show"), photo(2), { ...separator, turnId: "demo" }, photo(4), photo(5, "other")]);
    const block = await createResumeSearch({ refetch: () => readerHost(source).first([]) }, "a").read();
    assert.equal(block.kind, "ready");
    assert.ok(groupReaderRows(block.rows).every(row => !row.gallery));
  }
});

test("reader resources group exact destinations with distinct ranges and paragraph origins", async () => {
  const { groupResources, resourceRange } = await import("../client/reader-tools.ts");
  const rows: ReaderRow[] = [
    { seq: 10, kind: "reply", text: "Intro\n\n[one](./balance.md#L7-L9) and [two](./balance.md#L7-L14)" },
    { seq: 11, kind: "peer", text: "[another](balance.md#L7-L9)", sender: { id: "p" } },
    { seq: 12, kind: "reply", text: "[repeat](./balance.md#L7-L9)" },
  ];
  const resources = groupResources(collectResources(rows, "this", "/work", new Map([["p", "/other"]])));
  assert.equal(resources.length, 2);
  assert.deepEqual(resources[0].map(resourceRange), ["7–9", "7–14"]);
  assert.deepEqual(resources[0][0].sources.map(o => [o.seq, o.paragraph]), [[10, 1], [12, 0]]);
  assert.equal(resources[1][0].sources[0].seq, 11);
  assert.deepEqual(resources[0][0].sources.map(o => o.label), ["one", "repeat"]);
  const same = collectResources([{ seq: 10, kind: "reply",
    text: "[price](./bill.md#L7) and [deposit](./bill.md#L7)" }], "host", "/work");
  assert.deepEqual(same[0].sources.map(o => o.label), ["price", "deposit"]);
});

test("compact resource labels keep the filename, distinguish duplicate suffixes and never shorten URLs", async () => {
  const { resourceLabels } = await import("../client/reader-tools.ts");
  const root = "/Volumes/Data/reports/releases/spring/before/";
  const note = root + "docs/read me.md";
  const first = root + "screens/shot.png", other = root.replace("before", "after") + "screens/shot.png";
  const windows = "D:\\Work\\releases\\2026\\very long component\\src\\file.ts";
  const url = "https://example.test/guide/to/the/client/docs/read%20me.md";
  const files = [note, first, other, windows, "/tmp/a", url, "data:image/png;base64,abc"].map(path => [{
    kind: "file" as const, title: "details", sources: [],
    target: /^(?:https:|data:)/.test(path) ? path : { path, lineStart: 42 },
  }]);
  const names = resourceLabels(files);
  assert.equal(names.get(files[0]), "…/docs/read me.md");
  assert.notEqual(names.get(files[1]), names.get(files[2]));
  assert.equal(names.get(files[3]), "…\\src\\file.ts");
  assert.equal(names.get(files[4]), "/tmp/a");
  assert.equal(names.get(files[5]), url);
  assert.equal(names.get(files[6]), "");
  assert.deepEqual(files[0][0].target, { path: note, lineStart: 42 });
});

test("send scope counts filtered messages separately from a different block", async () => {
  const { pendingScope } = await import("../client/reader-tools.ts");
  const rows: ReaderRow[] = [{ seq: 1, kind: "user", text: "ask" },
    { seq: 2, kind: "reply", text: "work", messageId: "a" },
    { seq: 3, kind: "reply", text: "ok", messageId: "b", result: true }];
  const comments = ["a", "b", "c"].map(messageId => reviewCommentSchema.parse({ id: messageId, status: "pending",
    agentId: "a", messageId, paragraphIndex: 0, paragraphText: "work", text: "fix", createdAt: "2026-12-01" }));
  const counts = pendingScope(rows, rows.filter(resultOnly), comments);
  assert.deepEqual([counts.visible.length, counts.hidden.length, counts.elsewhere.length], [1, 1, 1]);
  assert.equal(counts.hidden[0], comments[0]);
  assert.equal(pendingScope(rows, rows, comments).visible.length, 2);
});

test("temporary reading positions restore a paragraph and fall forward only when a filter hides it", async () => {
  const { positionForView } = await import("../client/reader-mark.ts");
  const rows: ReaderRow[] = [
    { seq: 1, kind: "user", text: "question" },
    { seq: 3, kind: "reply", text: "progress" },
    { seq: 5, kind: "reply", text: "paragraph\n\ntwo", result: true },
    { seq: 6, kind: "reply", text: "late progress" },
  ];
  const mark = (index: number) => ({ ...readingMark("host", "a", "e", rows[0], rows[index], 1), inset: -23 });
  const visible = rows.filter(resultOnly);
  assert.deepEqual(positionForView(mark(2), visible), mark(2));
  assert.deepEqual(positionForView(mark(1), rows), mark(1));
  assert.equal(positionForView(mark(1), visible)?.seq, 5);
  assert.equal(positionForView(mark(1), visible)?.paragraph, 0);
  assert.equal(positionForView(mark(3), visible)?.seq, 5);
  assert.equal(positionForView(mark(2), [rows[0]]), undefined);
  assert.equal(positionForView(mark(2), [{ ...rows[0], seq: 9 }, ...visible]), undefined);
});

test("since reading uses the saved snapshot boundary, classifies updates, skips repeated notices and old replies", async () => {
  const { sinceReading } = await import("../client/reader-tools.ts");
  const rows: ReaderRow[] = [
    { seq: 1, kind: "user", text: "ask" },
    { seq: 2, kind: "reply", text: "old", result: true },
    { seq: 3, kind: "reply", text: "new", result: true },
    { seq: 4, kind: "reply", text: "[System Error] Retry" },
    { seq: 5, kind: "reply", text: "[System Error] Retry" },
    { seq: 6, kind: "peer", text: "note" },
    { seq: 7, kind: "reply", text: "![1](./1.png) ![2](./2.png)" },
    { seq: 8, kind: "failure", text: "" },
    { seq: 9, kind: "reply", text: "[report](./doc.md) [line](./doc.md#L4)" },
  ];
  const mark = readingMark("host", "a", "e", rows[0], rows[0], 0, 2);
  assert.deepEqual(sinceReading(rows, mark, "host", "/root").map(m => [m.kind, m.count, m.seq]),
    [["answers", 1, 3], ["peers", 1, 6], ["errors", 2, 5], ["photos", 2, 7], ["files", 1, 9]]);
  assert.deepEqual(sinceReading(rows, { ...mark, through: 9 }, "host"), []);
  assert.deepEqual(sinceReading(rows, { ...mark, prompt: 0 }, "host"), []);
});

test("update counts lead to the first new photo and only new file references, even in a growing gallery", async () => {
  const { sinceReading } = await import("../client/reader-tools.ts");
  const rows: ReaderRow[] = [
    { seq: 1, kind: "user", text: "previous [plan](./previous.md)" },
    { seq: 2, kind: "reply", text: "![1](./1.png)" },
    { seq: 3, kind: "reply", text: "![2](./repeat.png)" },
    { seq: 4, kind: "reply", text: "![3](./repeat.png)" },
    { seq: 5, kind: "reply", text: "[report](./doc.md) [lines](./doc.md#L7-L9)" },
  ];
  const changes = sinceReading(rows, { prompt: 1, seq: 1, through: 2 }, "this", "/work");
  const [photos, file] = changes;
  assert.equal(photos.count, 2);
  assert.equal(photos.seq, 3);
  assert.equal(photos.image?.index, 0);
  assert.equal(file.count, 1);
  assert.deepEqual(file.files?.map(entry => entry.title), ["report", "lines"]);
});

test("reopening the index reuses question previews and pending loads only inside this snapshot", async () => {
  const { questionPages } = await import("../client/reader-index.ts");
  const entries = Array.from({ length: 10 }, (_, n) => [prompt(n * 2 + 1, "Q" + n), reply(n * 2 + 2, "A")]).flat();
  const { calls, source } = history(entries);
  const search = createResumeSearch(source, "a");
  const latest = await search.read();
  assert.equal(latest.kind, "ready");
  const pages = questionPages(() => source, "a");
  const start = pages.current(latest, search.recent());
  const n = calls.length;
  const [a, b] = await Promise.all([pages.load(start), pages.load(start)]);
  assert.equal(calls.length, n + 1);
  assert.deepEqual(a, b);
  const jumped = await search.read({ prompt: 3 });
  assert.equal(jumped.kind, "ready");
  assert.deepEqual(pages.current(jumped, search.recent()).items.map(q => q.seq), [19, 17, 15, 13, 11, 9, 7, 5, 3, 1]);
  assert.equal(pages.current(jumped, search.recent()).cursor, undefined);
  const other = questionPages(() => source, "a");
  assert.equal(other.current(latest, []).items.length, 1);
});

test("opening the conversation index is local, pages by snapshot and jumps directly into history", async () => {
  const { questionIndex, moreQuestions } = await import("../client/reader-index.ts");
  const entries = Array.from({ length: 10 }, (_, n) => [prompt(n * 2 + 1, "Question " + n), reply(n * 2 + 2, "Answer " + n)]).flat();
  const { calls, source } = history(entries);
  const { paseo, first } = readerHost(source);
  const remote: HistorySource = { async refetch(options) {
    return options.direction === "tail" ? first([]) :
      historyPageRpc.output.parse(await historyPage({ view: "reader", agentId: "a", ...options }, { paseo }));
  } };
  const search = createResumeSearch(remote, "a");
  await search.read();
  const block = await search.read("previous");
  assert.equal(block.kind, "ready");
  const n = calls.length;
  const index = questionIndex(block, search.recent());
  assert.equal(calls.length, n);
  assert.deepEqual(index.items.map(i => i.seq), [19, 17]);
  assert.equal(index.cursor?.seq, 17);
  entries.push(prompt(21, "Outside snapshot"));
  const next = await moreQuestions(remote, "a", index);
  assert.equal(calls.length, n + 1);
  assert.deepEqual(next.items.map(i => i.seq), [19, 17, 15, 13, 11, 9, 7, 5, 3, 1]);
  assert.equal(next.cursor, undefined);
  const jump = await search.read({ prompt: 3 });
  assert.equal(jump.kind, "ready");
  assert.equal(jump.rows[0].seq, 3);
  assert.equal(jump.position.next?.seq, 5);
  assert.equal(calls.length, n + 2);
  const fallback = await moreQuestions(source, "a", index);
  assert.deepEqual(next.items, fallback.items);
  await assert.rejects(moreQuestions(history(entries, "rewound").source, "a", index));
});

test("photos from Files can start a comment at the exact occurrence without borrowing another sender's message", async () => {
  const { readerPhotos, photoAnchor } = await import("../client/reader-photos.ts");
  const rows: ReaderRow[] = [
    { seq: 1, kind: "user", text: "", images: [{ path: "/work/mine.jpg", alt: "Mine" }] },
    { seq: 2, kind: "reply", messageId: "a", text: "Intro\n\n![One](./shot.png) ![Two](./other.png) ![One](./shot.png)" },
    { seq: 3, kind: "peer", text: "![Foreign](/work/agent.png)", sender: { id: "p" } },
    { seq: 4, kind: "reply", messageId: "b", text: "![Three][x]\n\n[x]: ./shot.png" },
  ];
  const photos = readerPhotos(collectResources(rows, "this", "/work"), rows);
  assert.deepEqual(photos.map(p => p.image.alt), ["Mine", "One", "Two", "One", "Foreign", "Three"]);
  assert.equal(photos[0].editable, false);
  assert.equal(photos[4].editable, false);
  const anchor = photoAnchor(photos[3].source, rows[1]);
  assert.ok(anchor?.target?.kind === "image");
  assert.equal(anchor.paragraphIndex, 1);
  assert.equal(anchor.target.url, "./shot.png");
  assert.equal(anchor.target.imageIndex, 2);
  assert.equal(photoAnchor(photos[3].source, rows[3]), undefined);
  const ref = photoAnchor(photos[5].source, rows[3]);
  assert.equal(ref?.target?.kind, "image");
});

test("sent review jumps bind to the actual question and never infer resolution or reopen ambiguous receipts", async () => {
  const { followup, reviewMatches } = await import("../client/review-followup.ts");
  const { reviewPromptKey } = await import("../shared/history.ts");
  const text = 'Review:\n\n[1] On: "Line"\nComment: "Try again"';
  const review = { ...prompt(1, text), timestamp: "2026-07-12T10:00:00Z" };
  const duplicate = { ...prompt(5, text), timestamp: "2026-07-12T11:00:00Z" };
  const entries = [review, reply(2, "Working"), tool(3), reply(4, "Here is the result"),
    duplicate, reply(6, "Unrelated"), prompt(7, "Next")];
  const { source } = history(entries);
  const { paseo, first } = readerHost(source);
  const search = createResumeSearch({ async refetch(options) {
    return options.direction === "tail" ? first([]) :
      historyPageRpc.output.parse(await historyPage(historyPageRpc.input.parse({ ...options, view: "reader", agentId: "a" }), { paseo }));
  } }, "a");
  await search.read();
  const key = reviewPromptKey(null, text, Date.parse(review.timestamp));
  assert.doesNotMatch(key, /Line|Try again/);
  const result = await search.read({ reviewKey: key });
  assert.equal(result.kind, "ready");
  assert.equal(result.rows[0].seq, 1);
  assert.equal(followup(result.rows)?.seq, 4);
  assert.equal(followup(result.rows.slice(0, -1)), undefined);
  const record = reviewCommentSchema.parse({ id: "c", agentId: "a", messageId: "m", paragraphText: "Line", paragraphIndex: 1,
    text: "Try again", status: "sent", createdAt: "2026-07-12T09:00:00Z", revision: 3 });
  const targets = [{ quote: "Line", comment: "Try again" }];
  assert.equal(reviewMatches(targets, [record])[0], record);
  const reviewTime = Date.parse(review.timestamp);
  assert.equal(reviewMatches(targets, [record], reviewTime)[0], record);
  assert.equal(reviewMatches(targets, [{ ...record, createdAt: duplicate.timestamp }], reviewTime)[0], undefined);
  assert.equal(reviewMatches(targets, [{ ...record, createdAt: "invalid date" }], reviewTime)[0], undefined);
  assert.equal(reviewMatches(targets, [{ ...record, text: "Updated" }])[0], undefined);
  assert.equal(reviewMatches(targets, [record, { ...record, id: "second" }])[0], undefined);
  assert.equal(reviewMatches([...targets, ...targets], [record])[1], undefined);
  assert.equal(reviewMatches(targets, [])[0], undefined);
  assert.equal(reviewMatches(targets, [{ ...record, status: "pending" }])[0]?.status, "pending");
  assert.equal((await search.read({ reviewKey: "unknown" })).kind, "missing");
});

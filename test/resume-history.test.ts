import assert from "node:assert/strict";
import { test } from "node:test";
import { createResumeSearch, type HistorySource } from "../client/resume-history.ts";

type Page = Awaited<ReturnType<HistorySource["refetch"]>>;
type Entry = Page["entries"][number];
const prompt = (seq: number, text: string): Entry => ({ seqEnd: seq, item: { type: "user_message", text } });
const reply = (seq: number, text: string): Entry => ({ seqEnd: seq, item: { type: "assistant_message", text } });
const tool = (seq: number): Entry => ({ seqEnd: seq, item: { type: "tool_call", status: "completed" } });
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

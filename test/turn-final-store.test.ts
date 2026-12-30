import assert from "node:assert/strict";
import { createPeerGroups } from "../client/peer-groups.ts";
import { afterEach, test, type TestContext } from "node:test";
import {
  disposeTurnIndexes,
  getPeerGroup,
  getReadingChoice,
  getTimelineGallery,
  getTurnFinalCardPosition,
  getTurnFinalCardText,
  isTurnFinalMessage,
  isTurnFinalText,
  matchesFinalText,
  mountTurnFinalFragment,
  rememberReadingChoice,
  retainTurnFinalFragment,
  retainTurnIndex,
  reviewFragmentRole,
  subscribePeerGroup,
  subscribeTurnFinalFragments,
  subscribeTurnIndex,
  subscribeTimelineGallery,
  timelineCardKey,
  turnCardActivity,
  turnFinalFragmentDiagnostics,
  turnFinalScopeKey,
  turnIndexDiagnostics,
  turnIndexVersion,
  updateTurnAgentStatus,
} from "../client/turn-final-store.ts";
import { createTimelineGalleries, gallerySource, type GallerySource } from "../client/timeline-gallery.ts";

afterEach(() => disposeTurnIndexes());

const delivery = (callId: string, time: number) => ({ callId, text: "Report " + callId, sender: { id: callId }, time });
const incoming = (seqEnd: number, callId: string) => ({
  seqEnd, timestamp: new Date(seqEnd).toISOString(), turnId: "t",
  item: { type: "tool_call", name: "agent_message", callId, status: "completed", agentMessage: { event: "message" } },
});

test("the chat folds blank replies and separators between peers but never jumps a missing or visible row", async () => {
  const a = delivery("a", 1), b = delivery("b", 3);
  for (const [middle, group] of [
    [{ type: "assistant_message", text: "  \n " }, true],
    [{ type: "assistant_message", text: "---" }, true],
    [{ type: "assistant_message", text: "An update" }, false],
    [{ type: "user_message", text: "Wait" }, false],
    [{ type: "tool_call", name: "shell", status: "failed" }, false],
    [{ type: "tool_call", name: "agent_needs_permission", status: "completed" }, false],
    [{ type: "reasoning", text: "Check" }, false],
    [{ type: "error" }, false],
    [null, false],
  ] as const) {
    const entries = [incoming(1, "a"), ...(middle ? [{ seqEnd: 2, turnId: "t", item: middle }] : []), incoming(3, "b")];
    const release = retainTurnIndex("peers", {
      subscribe() { return () => {}; }, async refetch() { return { entries, hasOlder: false }; },
    }, 0);
    const stops = [a, b].map(row => subscribePeerGroup("peers", row, () => {}));
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(getPeerGroup("peers", a)?.deliveries, group ? [a, b] : undefined, JSON.stringify(middle));
    assert.equal(getPeerGroup("peers", b), group ? null : undefined);
    stops.forEach(stop => stop());
    release();
  }
});

test("visual peer runs follow each chat pane and release recycled rows even outside the last page", async () => {
  const groups = createPeerGroups(() => []);
  const a = delivery("a", 1), b = delivery("b", 2), copy = { ...a }, other = { ...b };
  let between = false;
  const observers = new Set<() => void>();
  const stop = [b, a, copy, other].map(row => groups.subscribe(row, () => {}, {
    row, next: () => row === a && !between ? b : row === copy ? other : null,
    watch(fn: () => void) { observers.add(fn); return () => observers.delete(fn); },
  }));
  await Promise.resolve();
  assert.deepEqual(groups.get(a)?.deliveries, [a, b]);
  assert.equal(groups.get(copy)?.deliveries[1], other);
  assert.equal(groups.get(b), null);
  const untouched = groups.get(copy);
  between = true;
  for (const notify of observers) notify();
  await Promise.resolve();
  assert.equal(groups.get(a), undefined);
  assert.equal(groups.get(b), undefined);
  assert.equal(groups.get(copy), untouched);
  stop[2]();
  await Promise.resolve();
  assert.equal(groups.get(other), undefined);
  stop.forEach(off => off());
  assert.equal(observers.size, 0);
});

test("recycled or repeated host rows cannot hide a peer or duplicate a disclosure key", async () => {
  const rows = [delivery("a", 1), delivery("b", 2), delivery("a", 3)];
  for (const duplicateHost of [true, false]) {
    const peers = createPeerGroups(() => []);
    const off = rows.map((row, i) => peers.subscribe(row, () => {}, {
      row: duplicateHost && i === 2 ? rows[1] : row,
      next: () => rows[i + 1] ?? null, watch: () => () => {},
    }));
    await Promise.resolve();
    assert.ok(rows.every(row => peers.get(row) === undefined));
    off.pop()!();
    await Promise.resolve();
    assert.deepEqual(peers.get(rows[0])?.deliveries, rows.slice(0, 2));
    off.forEach(stop => stop());
  }
});

test("peer activity counts only successful work after the last delivery, including legacy finish notices", async () => {
  const a = delivery("a", 1), b = delivery("b", 2);
  const tool = (seqEnd: number, name: string, status = "completed", event?: string) => ({
    seqEnd, turnId: "t", item: { type: "tool_call", name, status, ...(event && { agentMessage: { event } }) },
  });
  const done = tool(3, "agent_finished");
  const bash = tool(3, "bash");
  const nonzero = { ...bash, item: { ...bash.item, detail: { type: "shell", exitCode: 2 } } };
  const end = { seqEnd: 9, turnId: "t", item: { type: "assistant_message", text: "Done", messageId: "end" } };
  for (const marker of [done, tool(3, "agent_needs_permission"), tool(3, "agent_errored"), tool(3, "heartbeat"),
    tool(3, "shell", "running"), tool(3, "shell", "failed"), tool(3, "shell", "canceled"), nonzero,
    { ...done, turnId: "other" }, null, tool(3, "agent_message", "completed", "errored")]) {
    const entries = [incoming(1, "a"), incoming(2, "b"), ...(marker ? [marker] : []), tool(4, "exec_command"), tool(5, "send_message"),
      tool(6, "send_message"), tool(7, "agent_message", "completed", "finished"), tool(8, "shell"), end];
    const release = retainTurnIndex("activity", {
      subscribe() { return () => {}; }, async refetch() { return { entries, hasOlder: false }; },
    }, 0);
    const stops = [a, b].map(row => subscribePeerGroup("activity", row, () => {}, {
      row, next: () => row === a ? b : null, watch: () => () => {},
    }));
    await new Promise<void>(resolve => setImmediate(resolve));
    const group = getPeerGroup("activity", a);
    assert.deepEqual(group?.deliveries, [a, b]);
    assert.deepEqual(group.activity, marker === done ? {
      turnId: "t", after: "b", end: "end", commands: 2, others: 2, finished: 2,
      steps: ["finished", "call", "call", "call", "finished", "call"],
    } : undefined, JSON.stringify(marker));
    stops.forEach(stop => stop());
    release();
  }
});

test("Paseo can group a thinking step before or after a single command without adding another tool", async () => {
  const a = delivery("a", 1), b = delivery("b", 2);
  const notice = { type: "tool_call", name: "agent_finished", status: "completed" };
  const call = { type: "tool_call", name: "shell", status: "completed" };
  const thought = { type: "reasoning" };
  for (const [run, expected] of [
    [[thought, call], ["thought", "call"]],
    [[call, thought], ["call", "thought"]],
    [[thought], null],
    [[thought, { ...call, status: "failed" }], null],
    [[thought, { ...call, status: "running" }], null],
  ] as const) {
    const body = [notice, call, notice, ...run, { type: "assistant_message", text: "Done", messageId: "end" }];
    const entries = [incoming(1, "a"), incoming(2, "b"),
      ...body.map((item, i) => ({ seqEnd: 3 + i, turnId: "t", item }))];
    const release = retainTurnIndex("thought", {
      subscribe() { return () => {}; }, async refetch() { return { entries, hasOlder: false }; },
    }, 0);
    const stops = [a, b].map(row => subscribePeerGroup("thought", row, () => {}, {
      row, next: () => row === a ? b : null, watch: () => () => {},
    }));
    await new Promise<void>(resolve => setImmediate(resolve));
    const plan = getPeerGroup("thought", a)?.activity;
    assert.equal(plan?.commands, expected ? 2 : undefined);
    assert.deepEqual(plan?.steps, expected ? ["finished", "call", "finished", ...expected] : undefined);
    stops.forEach(stop => stop());
    release();
  }
});

test("live peer activity waits for the matching success, releases on failure and resets on rewind", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let push!: (message: unknown) => void;
  let reads = 0;
  const scope = "live-peers", a = delivery("a", 1), b = delivery("b", 3);
  const release = retainTurnIndex(scope, {
    subscribe(fn) { push = fn; return () => {}; },
    async refetch() { reads++; return { entries: [], startCursor: { epoch: "e", seq: 1 }, hasOlder: false }; },
  }, 0);
  const stops = [a, b].map(row => subscribePeerGroup(scope, row, () => {}, {
    row, next: () => row === a ? b : null, watch: () => () => {},
  }));
  const activity = () => getPeerGroup(scope, a)?.activity;
  const send = (seq: number, item: unknown) => push({
    epoch: "e", seq, timestamp: new Date(seq).toISOString(), event: { type: "timeline", turnId: "t", item },
  });
  const tool = (callId: string, status = "completed", name = "shell") => ({ type: "tool_call", callId, status, name });
  await advance(t, 0);
  push({ event: { type: "turn_started" } });
  send(1, incoming(1, "a").item);
  send(2, { type: "assistant_message", text: " " });
  send(3, incoming(3, "b").item);
  send(4, tool("notice", "completed", "agent_finished"));
  send(5, tool("x", "running"));
  send(6, tool("y"));
  await advance(t, 50);
  assert.deepEqual(getPeerGroup(scope, a)?.deliveries, [a, b]);
  assert.equal(activity(), undefined, "a different command finished");
  send(7, tool("x"));
  await advance(t, 50);
  assert.deepEqual(activity()?.steps, ["finished", "call", "call"]);
  send(8, tool("other", "running"));
  await advance(t, 50);
  assert.equal(activity(), undefined, "an outstanding request must remain visible");
  send(9, tool("other", "failed"));
  send(10, { type: "assistant_message", messageId: "end", text: "Done" });
  push({ event: { type: "turn_completed" } });
  await advance(t, 50);
  assert.equal(activity(), undefined);
  assert.equal(reads, 1, "no extra snapshot for the group");
  push({ event: { type: "rewind", epoch: "e" } });
  await advance(t, 0);
  assert.equal(activity(), undefined);
  stops.forEach(stop => stop());
  release();
});

test("mounted peer groups survive live window eviction without fetching more history", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const web of [false, true]) {
    let send!: (message: unknown) => void;
    let reads = 0;
    const scope = "rollover-" + web, a = delivery("a", 1), b = delivery("b", 2);
    const entries = [incoming(1, "a"), incoming(2, "b"),
      { seqEnd: 3, turnId: "t", item: { type: "tool_call", name: "agent_finished", status: "completed" } },
      { seqEnd: 4, turnId: "t", item: { type: "tool_call", name: "shell", status: "completed" } },
      photo("end", 5, "t", "Reply")];
    const release = retainTurnIndex(scope, {
      subscribe(fn) { send = fn; return () => {}; },
      async refetch() { reads++; return { entries: reads === 1 ? entries : [], startCursor: { epoch: "e", seq: 1 }, hasOlder: false }; },
    }, 0);
    const stops = [a, b].map(row => subscribePeerGroup(scope, row, () => {}, web ? {
      row, next: () => row === a ? b : null, watch: () => () => {},
    } : undefined));
    await advance(t, 0);
    const first = getPeerGroup(scope, a);
    assert.deepEqual(first?.deliveries, [a, b]);
    assert.equal(first.activity?.end, web ? "end" : undefined);
    for (let seq = 6; seq <= 120; seq++) {
      send({ epoch: "e", seq, event: { type: "timeline", turnId: "later", item: photo("reply" + seq, seq).item } });
      if (seq >= 101 && seq <= 105) {
        await advance(t, 50);
        assert.equal(getPeerGroup(scope, a), first, "history eviction must not expand the group");
      }
    }
    await advance(t, 50);
    assert.equal(getPeerGroup(scope, a), first);
    assert.equal(turnIndexDiagnostics(scope)?.tailEntries, 100);
    assert.equal(reads, 1);
    send({ event: { type: "rewind", epoch: "e" } });
    await advance(t, 0);
    assert.equal(getPeerGroup(scope, a)?.activity, undefined);
    if (!web) assert.equal(getPeerGroup(scope, a), undefined);
    stops.forEach(stop => stop());
    release();
  }
});

test("peer groups use only mounted, unique, adjacent deliveries and dissolve on recycle or a gap", async () => {
  const peer = (id: string, seq: number) => ({ callId: id, text: id, sender: { id }, time: seq });
  const a = peer("a", 1), b = peer("b", 2), c = peer("c", 3);
  const entries = [a, b, c].map(({ callId, time }) => ({
    promptKey: "peer:" + callId, timestamp: time, seq: time, seqStart: time,
  }));
  const peers = createPeerGroups(() => entries);
  const stop = peers.subscribe(a, () => {});
  const release = peers.subscribe(c, () => {});
  assert.equal(peers.get(a), undefined);
  const off = peers.subscribe(b, () => {});
  await Promise.resolve();
  const group = peers.get(a);
  assert.deepEqual(group?.deliveries, [a, b, c]);
  assert.equal(peers.get(c), null);
  peers.publish();
  assert.equal(peers.get(a), group);
  stop();
  await Promise.resolve();
  assert.deepEqual(peers.get(b)?.deliveries, [b, c]);
  entries.push({ ...entries[2], seq: 4, seqStart: 4 });
  peers.publish();
  assert.equal(peers.get(b), undefined);
  assert.equal(peers.get(c), undefined);
  entries.pop();
  entries[2].seqStart++;
  peers.publish();
  assert.equal(peers.get(b), undefined);
  entries[2].seqStart--;
  entries[2].timestamp = 99;
  peers.publish();
  assert.equal(peers.get(b), undefined);
  entries[2].timestamp = 3;
  peers.publish();
  const duplicate = peers.subscribe({ ...c }, () => {});
  await Promise.resolve();
  assert.equal(peers.get(b), undefined);
  duplicate();
  await Promise.resolve();
  assert.deepEqual(peers.get(b)?.deliveries, [b, c]);
  release(); off();
  await Promise.resolve();
  assert.equal(peers.get(b), undefined);
});

test("a batch of peer rows publishes once and cannot notify a recycled cell", async () => {
  const rows = Array.from({ length: 200 }, (_, i) => ({ callId: String(i), time: i, sender: { id: "worker" }, text: "done" }));
  const peers = createPeerGroups(() => rows.map(({ callId, time }) => ({
    promptKey: "peer:" + callId, seq: time, seqStart: time, timestamp: time,
  })));
  let published = 0;
  const stop = rows.map(row => peers.subscribe(row, () => published++));
  stop.pop()!();
  await Promise.resolve();
  assert.equal(published, rows.length - 1);
  assert.equal(peers.get(rows[0])?.deliveries.length, rows.length - 1);
  for (const unsubscribe of stop) unsubscribe();
  await Promise.resolve();
  assert.equal(published, rows.length - 1);
});

// Drain promise work on both sides of a scheduled refresh. Advancing a mock
// clock alone does not run refetch promises or their subscription callbacks.
async function advance(t: TestContext, milliseconds: number) {
  await new Promise<void>(resolve => setImmediate(resolve));
  t.mock.timers.tick(milliseconds);
  await new Promise<void>(resolve => setImmediate(resolve));
}

function photo(id: string, seq: number, turnId = "turn", text = `![Image](file:///${id}.png)`) {
  return { item: { type: "assistant_message", messageId: id, text }, turnId, seqStart: seq, seqEnd: seq };
}

function imageSource({ item }: ReturnType<typeof photo>): GallerySource {
  return gallerySource(item.messageId, item.text)!;
}

function iosPhoto(row: ReturnType<typeof photo>): GallerySource {
  return { ...imageSource(row), virtualized: "ios" };
}

test("gallery candidates are whole image messages with message-local references", () => {
  for (const text of [
    "[Photo](/one.jpg)", "![One](/one.jpg) and ![Two](/two.jpg)", "![Photo](/one.jpg)\n\ncaption",
    "Title\n\n![Photo](/one.jpg)", "![Photo](/partial", "![Photo][missing]", "```\n![test](/test.jpg)\n```",
  ]) assert.equal(gallerySource("id", text), undefined);
  const first = gallerySource("a", "![Alpha][p]\n\n![Extra](/extra.png)\n\n[p]: /a.png");
  const second = gallerySource("b", "[![Beta][p]](/original.png)\n\n[p]: /b.png");
  assert.deepEqual(first?.images.map(image => image.url), ["/a.png", "/extra.png"]);
  assert.deepEqual(second?.images, [{ type: "image", url: "/b.png", alt: "Beta", linkUrl: "/original.png" }]);
});

test("one gallery follows timeline order and routes each selection to its original message", async () => {
  const scope = turnFinalScopeKey("host", "agent");
  const entries = [photo("a", 1), photo("b", 2, "turn", "![x](/same.png) ![y](/same.png)"), photo("c", 3)];
  const [a, b, c] = entries.map(imageSource);
  const release = retainTurnIndex(scope, {
    subscribe: () => () => {},
    refetch: async () => ({ entries, agent: { status: "idle" } }),
  }, 0);
  const observe = (row: GallerySource) => subscribeTimelineGallery(scope, row, () => {});
  const leaveC = observe(c);
  const leaveB = observe(b);
  const leaveA = observe(a);
  await new Promise<void>(resolve => setImmediate(resolve));
  const gallery = getTimelineGallery(scope, a)!;
  assert.deepEqual(gallery.images.map(image => image.url), ["file:///a.png", "/same.png", "/same.png", "file:///c.png"]);
  assert.equal(gallery.owner, c);
  assert.equal(getTimelineGallery(scope, b)?.byId.get("b")?.offset, 1);
  assert.equal(getTimelineGallery(scope, c)?.byId.get("c")?.offset, 3);
  assert.deepEqual(gallery.anchor(2), {
    galleryId: "b", paragraphIndex: 0, paragraphText: entries[1].item.text,
    target: { kind: "image", path: [0], imageIndex: 1, url: "/same.png", alt: "y" },
  });
  assert.equal(gallery.anchor(0)?.galleryId, "a");
  assert.equal(gallery.anchor(3)?.galleryId, "c");
  // Paseo collapses the other rows behind the turn details disclosure.
  leaveA();
  leaveB();
  assert.equal(getTimelineGallery(scope, c)?.owner, c);
  assert.equal(getTimelineGallery(scope, c)?.images.length, 4);
  assert.equal(getTimelineGallery(scope, c)?.anchor(2)?.galleryId, "b");
  leaveC();
  release();
});

test("a stale mounted photo is not restored from the collapsed turn index", async () => {
  const entries = [photo("a", 1), photo("b", 2)];
  const scope = "edited-photos";
  const release = retainTurnIndex(scope, {
    subscribe: () => () => {},
    refetch: async () => ({ entries, agent: { status: "idle" } }),
  }, 0);
  const final = imageSource(entries[1]);
  const stop = subscribeTimelineGallery(scope, final, () => {});
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(getTimelineGallery(scope, final)?.images.length, 2);
  const changed = imageSource(photo("a", 1, "turn", "![Changed](/new.png)"));
  const unmount = subscribeTimelineGallery(scope, changed, () => {});
  assert.equal(getTimelineGallery(scope, final), undefined);
  assert.equal(getTimelineGallery(scope, changed), undefined);
  unmount();
  assert.equal(getTimelineGallery(scope, final)?.images.length, 2);
  stop();
  release();
});

function command(seqStart: number, seqEnd = seqStart, status = "completed", name = "shell") {
  return { seqStart, seqEnd, turnId: "turn", item: { type: "tool_call", name, status } };
}

test("virtualized photos have one stable owner before mount and across both scroll directions", async t => {
  const scope = "virtual-gallery";
  const photos = [1, 2, 5, 9].map((seq, i) => photo("p" + i, seq));
  const entries = [
    ...photos.slice(0, 2), command(3), command(4, 4, "completed", "read"), photos[2],
    command(6), command(7), command(8), photos[3], command(10), command(11), command(12),
    command(13, 13, "completed", "read"), photo("end", 14, "turn", "Here are the results"),
  ];
  t.after(retainTurnIndex(scope, {
    subscribe: () => () => {}, refetch: async () => ({ entries, agent: { status: "idle" } }),
  }, 0));
  await new Promise<void>(resolve => setImmediate(resolve));
  const sources = photos.map(iosPhoto);
  const [, middle, , last] = sources;
  const initial = getTimelineGallery(scope, last);
  assert.equal(initial?.owner.id, "p0", "the first paint of the bottom photo is a marker");
  assert.deepEqual(initial?.tools, {
    commands: 7, others: 2, failed: 0, turnId: "turn", rows: ["p0", "p1", 2, "p2", 3, "p3", 4, "end"],
  });
  let changes = 0;
  const watch = (s: GallerySource) => subscribeTimelineGallery(scope, s, () => { changes++; });
  const removeLast = watch(last);
  const removeMiddle = watch(middle);
  const mounted = changes;
  for (const source of [sources[0], sources[2], sources[0]]) {
    const leave = watch({ ...source });
    assert.equal(getTimelineGallery(scope, middle), initial);
    leave();
    assert.equal(getTimelineGallery(scope, last), initial);
  }
  assert.equal(changes, mounted);
  assert.equal(getTimelineGallery(scope, { ...middle, text: "edited" }), undefined);
  initial?.position.remember(2, false, false);
  removeMiddle();
  removeLast();
  const remount = getTimelineGallery(scope, { ...sources[0] });
  assert.equal(remount?.position.read()?.index, 2);
  assert.equal(remount?.anchor(2)?.galleryId, "p2");
});

test("paging past a parallel command keeps existing message IDs indexed and tools in launch order", async t => {
  const agentId = "parallel-history";
  const a = photo("first", 1), b = photo("middle", 3), c = photo("recent", 5);
  const end = photo("last", 7, "turn", "Finished");
  t.after(retainTurnIndex(agentId, {
    subscribe: () => () => {},
    async refetch({ direction }) {
      const older = direction === "before";
      return {
        entries: older ? [a, command(2, 8), b] : [command(4), c, command(6), end],
        startCursor: { epoch: "one", seq: older ? 1 : 4 }, hasOlder: !older,
        agent: { status: "idle" },
      };
    },
  }, 0));
  await new Promise<void>(resolve => setImmediate(resolve));
  const last = iosPhoto(c);
  t.after(subscribeTimelineGallery(agentId, last, () => {}));
  const insert = t.mock.method(Set.prototype, "add");
  t.after(mountTurnFinalFragment({
    agentId, sourceKey: "older", phase: "complete", timestamp: 1,
    messageId: a.item.messageId, text: a.item.text,
  }).release);
  await new Promise<void>(resolve => setImmediate(resolve));
  const ids = insert.mock.calls.map(call => call.arguments[0]);
  insert.mock.restore();
  assert.equal(getTimelineGallery(agentId, last)?.owner.id, "first");
  assert.deepEqual(getTimelineGallery(agentId, last)?.tools?.rows, ["first", 1, "middle", 1, "recent", 1, "last"]);
  assert.equal(isTurnFinalMessage(agentId, "last"), true);
  assert.ok(ids.includes("first"));
  assert.ok(!ids.includes("recent"), "reading a disjoint page must not re-index the entire conversation");
});

test("scrolling towards a split iOS gallery resolves its owner before measuring the next photo", async t => {
  const agentId = "ios-page-edge";
  const a = photo("a", 1), b = photo("b", 3), c = photo("c", 5);
  const notes = Array.from({ length: 10 }, (_, i) => photo("note" + i, 7 + i, "turn", "Step " + i));
  const requests: string[] = [];
  let answer!: () => void;
  const pending = new Promise<void>(resolve => { answer = resolve; });
  t.after(retainTurnIndex(agentId, {
    subscribe: () => () => {},
    async refetch({ direction, cursor }) {
      requests.push(cursor ? direction + ":" + cursor.seq : direction);
      const older = direction === "before";
      if (older) await pending;
      return {
        entries: older ? [a, command(2), b] : [command(4), c, command(6), ...notes],
        startCursor: { epoch: "one", seq: older ? 1 : 4 }, hasOlder: true,
        agent: { status: "idle" },
      };
    },
  }, 0));
  const mount = (i: number, virtualized = true) => {
    const { item, seqEnd } = notes[i];
    const row = mountTurnFinalFragment({
      agentId, sourceKey: "card" + seqEnd, phase: "complete", timestamp: seqEnd,
      messageId: item.messageId, text: item.text, virtualized,
    });
    t.after(row.release);
    return row.release;
  };
  await new Promise<void>(resolve => setImmediate(resolve));
  mount(9);
  mount(8);
  mount(0, false)();
  assert.deepEqual(requests, ["tail"], "no extra read at the end or for non-virtualized rows");
  mount(2);
  mount(1);
  assert.deepEqual(requests, ["tail", "before:4"], "share the page already on the way");
  answer();
  await new Promise<void>(resolve => setImmediate(resolve));
  const last = iosPhoto(c);
  const gallery = getTimelineGallery(agentId, last);
  assert.equal(gallery?.owner.id, "a");
  assert.deepEqual(gallery?.tools?.rows, ["a", 1, "b", 1, "c", 1, "note0"]);
  assert.deepEqual(requests, ["tail", "before:4"], "never walk the history speculatively");
});

for (const demand of ["before", "after"]) {
  test(`iOS retries a failed lookahead only for real demand arriving ${demand} the failure`, async t => {
    const agentId = "ios-lost-connection-" + demand;
    const notes = Array.from({ length: 10 }, (_, i) => photo("note" + i, 3 + i, "turn", "Step " + i));
    const first = photo("first", 1), last = photo("last", 2);
    let fail!: () => void;
    const pending = new Promise<void>(resolve => { fail = resolve; });
    let attempts = 0;
    t.after(retainTurnIndex(agentId, {
      subscribe: () => () => {},
      async refetch({ direction }) {
        if (direction === "tail") return {
          entries: [last, ...notes], startCursor: { epoch: "one", seq: 2 }, hasOlder: true,
          agent: { status: "idle" },
        };
        if (++attempts === 1) {
          await pending;
          throw new Error("Offline");
        }
        return { entries: [first], hasOlder: false };
      },
    }, 0));
    const settle = () => new Promise<void>(resolve => setImmediate(resolve));
    const mount = async ({ item, seqEnd }: ReturnType<typeof photo>) => {
      t.after(retainTurnFinalFragment({
        agentId, sourceKey: "card" + seqEnd, phase: "complete", timestamp: seqEnd,
        messageId: item.messageId, text: item.text, virtualized: true,
      }));
      await settle();
    };
    await settle();
    await mount(notes[9]);
    await mount(notes[1]);
    if (demand === "before") await mount(first);
    assert.equal(attempts, 1, "an older row joins the pending read");
    fail();
    await settle();
    const source = iosPhoto(last);
    if (demand === "before") assert.equal(attempts, 2, "the older row still needs its page");
    await mount(notes[0]);
    await mount(last);
    if (demand === "after") {
      assert.equal(attempts, 1);
      assert.equal(getTimelineGallery(agentId, source), undefined, "an unverified photo stays visible");
      await mount(first);
    }
    assert.equal(attempts, 2);
    assert.equal(getTimelineGallery(agentId, source)?.owner.id, "first");
  });
}

test("a refreshed iOS projection keeps a measured gallery, but never hides an unreachable photo", () => {
  const rows = ["a", "b", "c"].map((id, i) => iosPhoto(photo(id, i + 1)));
  let entries = rows.map(({ id, text }, i) => ({ id, text, seq: i + 1, turnId: "turn", idSafe: true }));
  let through = entries.length;
  const store = createTimelineGalleries(seq => entries[seq - 2], undefined, seq => seq < through ? entries[seq] : undefined);
  const publish = () => store.publish(new Map(entries.map(row => [row.id, row])), new Map());
  publish();
  const before = store.get(rows[2]);
  assert.equal(before?.images.length, 3);
  let updates = 0;
  const release = store.subscribe(rows[2], () => { updates++; });
  entries = structuredClone(entries);
  publish();
  assert.equal(updates, 0);
  assert.equal(store.get(rows[2]), before);
  through = 2;
  publish();
  assert.equal(store.get(rows[2]), undefined);
  assert.equal(updates, 1);
  release();
});

test("gallery failures between and after photos share one disclosure with exact counts", async t => {
  const first = photo("a", 1), second = photo("b", 4);
  const failed = { ...command(2).item, status: "failed", error: { message: "Failed" } };
  const entries = [
    first, { ...command(2), item: failed }, command(3), second,
    ...Array.from({ length: 15 }, (_, i) => {
      const step = command(i + 5);
      if (i === 6) return { ...step, item: { ...step.item, detail: { type: "shell", exitCode: 1 } } };
      if (i === 10) return { ...step, item: { ...failed, name: "fetch_file" } };
      return i === 13 ? command(i + 5, i + 5, "completed", "read") : step;
    }),
    photo("reply", 20, "turn", "Here are the results"),
  ];
  for (const virtualized of ["ios", "web", undefined] as const) {
    const scope = "gallery-alert-" + virtualized;
    t.after(retainTurnIndex(scope, {
      subscribe: () => () => {}, refetch: async () => ({ entries, agent: { status: "idle" } }),
    }, 0));
    const [a, b] = [first, second].map(row => ({ ...imageSource(row), virtualized }));
    for (const source of [b, a]) t.after(subscribeTimelineGallery(scope, source, () => {}));
    await new Promise<void>(resolve => setImmediate(resolve));
    const gallery = getTimelineGallery(scope, b);
    assert.equal(gallery?.images.length, 2);
    assert.equal(getTimelineGallery(scope, a), gallery);
    assert.equal(gallery.anchor(1)?.galleryId, "b");
    assert.deepEqual(gallery.tools, {
      turnId: "turn", commands: 15, others: 2, failed: 3, rows: ["a", 2, "b", 15, "reply"],
    });
  }
});

test("even one failed row between photos gets a warning when a reply seals it", async t => {
  const first = photo("a", 1), second = photo("b", 3);
  for (const status of ["completed", "failed"]) {
    const scope = "one-badge-" + status;
    const entries = [first, command(2, 2, status), second, photo("end", 4, "turn", "Done")];
    t.after(retainTurnIndex(scope, { subscribe: () => () => {}, refetch: async () => ({ entries }) }, 0));
    await new Promise<void>(resolve => setImmediate(resolve));
    const group = getTimelineGallery(scope, iosPhoto(first));
    assert.equal(group?.images.length, 2);
    assert.deepEqual(group.tools, status === "completed" ? undefined : {
      turnId: "turn", commands: 1, others: 0, failed: 1, rows: ["a", 1, "b", "end"],
    });
  }
});

test("native folding requires a reply and a complete run of ordinary tools", async t => {
  const first = photo("a", 1), second = photo("b", 3);
  const source = iosPhoto(first);
  const reply = photo("last", 7, "turn", "Here are the results");
  const variants = [
    { status: "running" }, { status: "pending" }, { status: "canceled" },
    { status: "failed", name: "ask_permission" }, { error: "failed" },
    { name: "ask_permission" }, { name: "speak" }, { detail: { type: "plan" } },
    { detail: { type: "permission_request" } }, { name: "   " },
    { name: "agent_finished" }, { type: "notification" }, { type: "permission_request" },
  ];
  for (const [i, override] of variants.entries()) {
    const scope = "unsafe-gallery-" + i;
    const entries = [first, command(2), second, command(4), {
      ...command(5), item: { ...command(5).item, ...override },
    }, command(6), reply];
    t.after(retainTurnIndex(scope, {
      subscribe: () => () => {}, refetch: async () => ({ entries }),
    }, 0));
    await new Promise<void>(resolve => setImmediate(resolve));
    const gallery = getTimelineGallery(scope, source);
    assert.equal(gallery?.images.length, 2);
    assert.equal(gallery?.tools, undefined, JSON.stringify(override));
  }
  const third = photo("c", 5);
  const scope = "unsealed-gallery";
  t.after(retainTurnIndex(scope, {
    subscribe: () => () => {}, refetch: async () => ({
      entries: [first, command(2), second, command(4), third], agent: { status: "running" },
    }),
  }, 0));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(getTimelineGallery(scope, source)?.images.length, 3);
  assert.equal(getTimelineGallery(scope, source)?.tools, undefined);
  updateTurnAgentStatus(scope, "idle");
  assert.equal(getTimelineGallery(scope, source)?.owner.id, "c", "a final image remains outside folded work");

  const sealed = "sealed-after-photo";
  t.after(retainTurnIndex(sealed, {
    subscribe: () => () => {}, refetch: async () => ({
      entries: [first, command(2), second, command(4), third, photo("reply", 6, "turn", "All done.")],
      agent: { status: "idle" },
    }),
  }, 0));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(getTimelineGallery(sealed, source)?.tools?.rows, ["a", 1, "b", 1, "c", "reply"]);
});

test("a compaction seals only the completed calls above it, including the last five after the photos", async t => {
  const photos = [1, 3, 4, 6].map((seq, i) => photo("p" + i, seq));
  const divider = (seq: number) => ({ seqEnd: seq, turnId: "turn", item: { type: "compaction" } });
  const entries = [
    photos[0], command(2), photos[1], photos[2], command(5), photos[3],
    command(7), command(8), command(9), command(10), command(11),
    divider(12), divider(13), command(14), photo("end", 15, "turn", "Next step"),
  ];
  for (const platform of ["ios", "web"] as const) {
    const scope = "gallery-compaction-" + platform;
    t.after(retainTurnIndex(scope, {
      subscribe: () => () => {}, refetch: async () => ({ entries }),
    }, 0));
    await new Promise<void>(resolve => setImmediate(resolve));
    const source = { ...imageSource(photos[0]), virtualized: platform };
    assert.deepEqual(getTimelineGallery(scope, source)?.tools, {
      turnId: "turn", commands: 7, others: 0, failed: 0,
      rows: ["p0", 1, "p1", "p2", 1, "p3", 5, { compaction: 12 }],
    });
  }
  const interrupted = "gallery-interrupted-before-compaction";
  t.after(retainTurnIndex(interrupted, {
    subscribe: () => () => {}, refetch: async () => ({ entries: [
      ...entries.slice(0, 11),
      { seqEnd: 12, turnId: "turn", item: { type: "user_message", messageId: "user", text: "Wait" } },
      divider(13),
    ] }),
  }, 0));
  await new Promise<void>(resolve => setImmediate(resolve));
  const gallery = getTimelineGallery(interrupted, iosPhoto(photos[0]));
  assert.equal(gallery?.images.length, 4);
  assert.equal(gallery?.tools, undefined,
    "a later divider must not fold tools across an intervening user message");
});

test("one gallery spans eight and four completed tools and retains all seven comment targets", async () => {
  const photos = [1, 2, 3, 17, 25, 26, 27].map((seq, i) => photo(`p${i}`, seq));
  const entries = [
    ...photos.slice(0, 3),
    command(4, 5), command(6), command(7, 8), command(9, 10), command(11), command(12, 13), command(14), command(15, 16),
    photos[3], command(18, 19), command(20), command(21, 22), command(23, 24),
    ...photos.slice(4), photo("end", 28, "turn", "All done"),
  ];
  const scope = "gallery-tools";
  const release = retainTurnIndex(scope, {
    subscribe: () => () => {},
    refetch: async () => ({ entries, agent: { status: "idle" } }),
  }, 0);
  const rows = photos.map(imageSource);
  const stop = rows.map(row => subscribeTimelineGallery(scope, row, () => {}));
  await new Promise<void>(resolve => setImmediate(resolve));
  const group = getTimelineGallery(scope, rows[0]);
  assert.equal(group?.images.length, 7);
  assert.equal(group.owner, rows[0]);
  for (const [i, row] of rows.entries()) {
    assert.equal(getTimelineGallery(scope, row), group);
    assert.equal(group.images[i].url, row.images[0].url);
    assert.equal(group.anchor(i)?.galleryId, row.id);
    assert.equal(group.anchor(i)?.target.imageIndex, 0);
  }
  stop.forEach(dispose => dispose());
  release();
});

test("gallery tools count sealed groups, including the last failure, without counting photos", async () => {
  const rows = [1, 2, 5, 6, 10, 11, 15].map((seq, i) => photo("p" + i, seq));
  const entries = [
    rows[0], rows[1], command(3, 3, "completed", "read"), command(4), rows[2], rows[3],
    command(7, 7, "completed", "Bash"), command(8, 8, "completed", "edit"), command(9), rows[4], rows[5],
    command(12), command(13, 13, "completed", "search"), command(14), rows[6],
    command(16, 16, "completed", "verify_step"), command(17), command(18, 19, "completed", "exec_command"),
    command(20, 21, "failed"), command(22), photo("end", 23, "turn", "Here is the report"),
    command(24), command(25, 25, "failed"),
  ];
  const scope = "gallery-tool-rows";
  const release = retainTurnIndex(scope, {
    subscribe: () => () => {},
    refetch: async () => ({ entries, agent: { status: "running" } }),
  }, 0);
  const sources = rows.map(imageSource);
  const stops = sources.map(source => subscribeTimelineGallery(scope, source, () => {}));
  await new Promise<void>(resolve => setImmediate(resolve));
  const gallery = getTimelineGallery(scope, sources[0])!;
  assert.deepEqual(gallery.tools, {
    turnId: "turn", commands: 9, others: 4, failed: 1,
    rows: ["p0", "p1", 2, "p2", "p3", 3, "p4", "p5", 3, "p6", 5, "end"],
  });
  assert.equal(gallery.anchor(6)?.galleryId, "p6");
  stops[2]();
  assert.equal(getTimelineGallery(scope, sources[0])?.tools, undefined, "a recycled photo interrupts the run");
  stops.forEach(stop => stop());
  release();
});

for (const mode of ["live", "snapshot"]) {
  test("gallery tools survive a long turn until rewind: " + mode, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const a = photo("a", 1), b = photo("b", 3);
    const prefix = [a, command(2), b, command(4, 4, "failed"), photo("end", 5, "turn", "Report")];
    const rest = Array.from({ length: 210 }, (_, i) => photo("text" + i, 6 + i, "turn", "More progress"));
    let send!: (message: unknown) => void;
    let reads = 0;
    const release = retainTurnIndex(mode, {
      subscribe(cb) { send = cb; return () => {}; },
      async refetch() {
        reads++;
        return {
          entries: reads > 1 ? rest : mode === "live" ? prefix : [...prefix, ...rest],
          agent: { status: "running" }, startCursor: { epoch: "e", seq: 1 }, hasOlder: false,
        };
      },
    }, 0);
    const first = imageSource(a);
    const stops = [first, imageSource(b)].map(row => subscribeTimelineGallery(mode, row, () => {}));
    await advance(t, 0);
    const get = () => getTimelineGallery(mode, first);
    const before = get();
    if (mode === "live") {
      for (const { seqEnd: seq, item } of rest) {
        send({ epoch: "e", seq, event: { type: "timeline", turnId: "turn", item } });
        if (seq >= 101 && seq <= 105) {
          await advance(t, 50);
          assert.equal(get(), before, "a partial eviction must not reopen any rows");
        }
      }
      await advance(t, 50);
    }
    assert.equal(get()?.images.length, 2, mode);
    assert.equal(get()?.tools?.failed, 1, mode);
    assert.equal(get()?.tools?.commands, 2, mode);
    assert.equal(turnIndexDiagnostics(mode)?.tailEntries, 100);
    assert.equal(reads, 1);
    send({ event: { type: "rewind", epoch: "e" } });
    await advance(t, 0);
    assert.equal(get(), undefined);
    stops.forEach(stop => stop());
    release();
  });
}

test("scrolling back to known photos and replies in a running turn does not reload the turn", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const agentId = "gallery-remount";
  const a = photo("a", 1), b = photo("b", 3);
  const report = photo("report", 5, "turn", "Report");
  const last = photo("latest", 6, "turn", "Next step");
  let calls = 0;
  const release = retainTurnIndex(agentId, {
    subscribe: () => () => {},
    async refetch() {
      calls++;
      return {
        entries: [a, command(2), b, command(4), report, last],
        agent: { status: "running" }, hasOlder: false,
      };
    },
  }, 0);
  const show = async ({ item, seqEnd }: ReturnType<typeof photo>) => {
    const fragment = mountTurnFinalFragment({
      agentId, sourceKey: "render" + seqEnd, timestamp: seqEnd, phase: "complete",
      messageId: item.messageId, text: item.text,
    });
    await advance(t, 0);
    fragment.release();
  };
  await advance(t, 0);
  for (const row of [report, b, a, b, report]) await show(row);
  assert.equal(calls, 1);
  await show(last);
  assert.equal(calls, 2, "still check a possible final reply");
  await show(photo("report", 5, "turn", "Revised report"));
  assert.equal(calls, 3, "a changed message can be a new final reply");
  release();
});

test("live commands don't rewind an iOS history walk or lose evicted rows on the way back", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const agentId = "ios-live-history";
  const rows = Array.from({ length: 315 }, (_, i) => ({
    ...photo("row" + i, i + 1, "turn", i === 214 || i === 215 ? undefined : "Step " + i),
    timestamp: new Date(i + 1).toISOString(),
  }));
  const pages: number[] = [];
  let send!: Parameters<Parameters<typeof retainTurnIndex>[1]["subscribe"]>[0];
  const append = (seq: number) => send({ epoch: "live", seq, event: {
    type: "timeline", item: command(seq).item, turnId: "turn",
  } });
  t.after(retainTurnIndex(agentId, {
    subscribe(handler) { send = handler; return () => {}; },
    async refetch({ cursor, limit, wholeTurns }) {
      const end = cursor ? cursor.seq - 1 : rows.length;
      const start = Math.max(0, end - limit);
      pages.push(wholeTurns ? -1 : end);
      return {
        entries: rows.slice(start, end), hasOlder: start > 0, agent: { status: "running" },
        startCursor: { epoch: "live", seq: start + 1 },
      };
    },
  }, 0));
  const mount = async (i: number) => {
    const { item, seqEnd } = rows[i];
    t.after(retainTurnFinalFragment({
      agentId, sourceKey: item.messageId, messageId: item.messageId, text: item.text,
      timestamp: seqEnd, phase: "complete", virtualized: true,
    }));
    await advance(t, 0);
  };
  await advance(t, 0);
  await mount(280);
  await mount(218);
  assert.deepEqual(pages, [315, 215]);
  append(316);
  await advance(t, 50);
  const last = iosPhoto(rows[215]);
  assert.equal(getTimelineGallery(agentId, last)?.owner.id, "row214", "retain the seam until its first measurement");
  await mount(23);
  assert.deepEqual(pages, [315, 215, 15], "keep a longer lead once the user is paging through history");
  await mount(18);
  assert.deepEqual(pages, [315, 215, 15], "keep the cursor below the 200 rows already read");
  for (let seq = 317; seq <= 329; seq++) append(seq);
  await advance(t, 50);
  await mount(225);
  assert.deepEqual(pages, [315, 215, 15, 229], "fill a later gap only on return");
});

test("an iOS scroll ahead of a slow history page doesn't restart a running tail", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const agentId = "ios-slow-active";
  const old = { ...photo("early", 1), timestamp: new Date(1000).toISOString() };
  const recent = { ...photo("recent", 2), timestamp: new Date(2000).toISOString() };
  const latest = { ...photo("latest", 4, "turn", "Done"), timestamp: new Date(3000).toISOString() };
  const reads: string[] = [];
  let answer!: () => void;
  const pending = new Promise<void>(resolve => { answer = resolve; });
  t.after(retainTurnIndex(agentId, {
    subscribe: () => () => {},
    async refetch({ direction, wholeTurns }) {
      reads.push(wholeTurns ? "whole" : direction);
      if (direction === "before") {
        await pending;
        return { entries: [old], hasOlder: false };
      }
      if (wholeTurns) return { entries: [old, recent, command(3), latest], agent: { status: "idle" }, hasOlder: false };
      return {
        entries: [recent, command(3, 3, "running")], agent: { status: "running" },
        startCursor: { epoch: "one", seq: 2 }, hasOlder: true,
      };
    },
  }, 0));
  const mount = ({ item, timestamp }: typeof old) => {
    const snapshot = { messageId: item.messageId, text: item.text, timestamp: Date.parse(timestamp), phase: "complete" as const };
    const row = mountTurnFinalFragment({ agentId, sourceKey: item.messageId, virtualized: true, ...snapshot });
    t.after(row.release);
    row.update(snapshot); // The renderer's update effect also runs on the initial mount.
  };
  await advance(t, 0);
  mount(recent);
  mount(old);
  await advance(t, 0);
  assert.deepEqual(reads, ["tail", "before"]);
  answer();
  await advance(t, 0);
  assert.equal(getTimelineGallery(agentId, iosPhoto(recent))?.owner.id, "early");
  mount(latest);
  await advance(t, 0);
  assert.deepEqual(reads, ["tail", "before", "whole"], "new replies must still check for a missed close");
  assert.equal(getTurnFinalCardPosition(agentId, "latest"), "single");
});

test("scrolling through known rows behind a tool does not repeatedly fetch the running turn", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const agentId = "scroll-behind-tool";
  const older = photo("older", 1, "previous");
  const notes = photo("notes", 4, "turn", "Checking the results");
  const first = photo("first", 5), last = photo("last", 7);
  const entries = [
    older, photo("done", 2, "previous", "Done"), notes, first, command(6), last,
    command(8, 8, "running"),
  ];
  const reads: boolean[] = [];
  t.after(retainTurnIndex(agentId, {
    subscribe: () => () => {},
    async refetch({ wholeTurns }) {
      reads.push(!!wholeTurns);
      return { entries, agent: { status: "running" }, hasOlder: false };
    },
  }, 0));
  await advance(t, 0);
  const visit = async ({ item, seqEnd }: ReturnType<typeof photo>) => {
    const row = mountTurnFinalFragment({
      agentId, sourceKey: "card" + seqEnd, phase: "complete", timestamp: seqEnd,
      messageId: item.messageId, text: item.text,
    });
    await advance(t, 0);
    row.release();
  };
  for (const row of [last, first, notes, older, notes, first, last]) await visit(row);
  assert.deepEqual(reads, [false]);
  await visit(photo("last", 7, "turn", "Revised result"));
  await visit(photo("new", 9, "turn", "The final answer"));
  assert.deepEqual(reads, [false, true, true], "still reconcile changed and unknown replies");
});

test("a tool summary never absorbs a live tail, a permission, an interruption or a different turn", async () => {
  const a = photo("a", 1), b = photo("b", 3), end = photo("end", 5, "turn", "Done");
  const call = command(4);
  for (const [scope, suffix] of Object.entries({
    normal: [call, end],
    pending: [command(4, 4, "running"), end],
    canceled: [command(4, 4, "canceled"), end],
    permission: [command(4, 4, "completed", "agent_needs_permission"), end],
    peer: [{ ...call, item: { ...call.item, agentMessage: { event: "message" } } }, end],
    tail: [call], interrupted: [call, { ...end, item: { type: "user_message", messageId: "prompt" } }],
    other: [call, { ...end, turnId: "other" }],
    missing: [call, { ...end, item: { type: "notification" } }, photo("z", 6, "turn", "Done")],
    ambiguous: [call, end, photo("end", 6, "turn", "Another message")],
  })) {
    const release = retainTurnIndex(scope, {
      subscribe: () => () => {},
      refetch: async () => ({ entries: [a, command(2), b, ...suffix], agent: { status: "running" } }),
    }, 0);
    const first = imageSource(a);
    const stops = [first, imageSource(b)].map(source => subscribeTimelineGallery(scope, source, () => {}));
    await new Promise<void>(resolve => setImmediate(resolve));
    const gallery = getTimelineGallery(scope, first)!;
    assert.deepEqual(gallery.tools?.rows, scope === "normal" ? ["a", 1, "b", 1, "end"] : undefined, scope);
    stops.forEach(stop => stop());
    release();
  }
});

test("a tool already running on entry stays visible until its own terminal event and a closing message", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let send!: (message: unknown) => void;
  const scope = "gallery-join";
  const [a, b, c] = [photo("a", 1), photo("b", 3), photo("c", 5)];
  const tool = (status: string, callId: string) => ({ ...command(6, 6, status).item, callId });
  const entries = [a, command(2), b, command(4), c, { ...command(6), item: tool("running", "busy") }];
  const release = retainTurnIndex(scope, {
    subscribe(cb) { send = cb; return () => {}; },
    refetch: async () => ({ entries, agent: { status: "running" } }),
  }, 0);
  const sources = [a, b, c].map(imageSource);
  const stop = sources.map(row => subscribeTimelineGallery(scope, row, () => {}));
  const group = () => getTimelineGallery(scope, sources[0])!;
  const emit = (seq: number, item: object) => send({ seq, event: { type: "timeline", turnId: "turn", item } });
  await advance(t, 0);
  const before = group();
  assert.equal(before.tools?.commands, 2);
  emit(7, tool("completed", "another"));
  emit(8, tool("failed", "busy"));
  await advance(t, 50);
  assert.equal(group(), before, "the native tail can still grow");
  emit(9, photo("done", 9, "turn", "Here is the report").item);
  await advance(t, 50);
  assert.equal(group().images, before.images);
  assert.deepEqual(group().tools, {
    turnId: "turn", commands: 4, others: 0, failed: 1, rows: ["a", 1, "b", 1, "c", 2, "done"],
  });
  const sealed = group();
  emit(10, photo("done", 10, "turn", " with the full report").item);
  await advance(t, 50);
  assert.equal(group(), sealed, "streaming the next paragraph must not reopen the last command group");
  stop.forEach(dispose => dispose());
  release();
});

for (const virtualized of [undefined, "web", "ios"] as const) {
  test("a live gallery absorbs late results at launch without refreshing: " + virtualized, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const scope = "gallery-late-" + virtualized;
    const [a, b, c, d] = [photo("a", 1), photo("b", 3), photo("c", 5), photo("d", 9)];
    const call = (seq: number, callId: string, status = "running") => ({
      ...command(seq), item: { ...command(seq, seq, status).item, callId },
    });
    const entries = [a, command(2), b, command(4), c, call(6, "late"), call(7, "late"),
      call(8, "parallel"), d, call(10, "last"), command(11, 11, "completed", "read"),
      photo("end", 12, "turn", "Report")];
    let send!: (message: unknown) => void;
    let reads = 0;
    const release = retainTurnIndex(scope, {
      subscribe(cb) { send = cb; return () => {}; },
      async refetch() { reads++; return { entries, agent: { status: "running" }, hasOlder: false }; },
    }, 0);
    const sources = [a, b, c, d].map(row => ({ ...imageSource(row), virtualized }));
    const stops = sources.map(source => subscribeTimelineGallery(scope, source, () => {}));
    const group = () => getTimelineGallery(scope, sources[0])!;
    let seq = 12;
    const emit = (item: object, turnId = "turn") => send({ seq: ++seq, event: { type: "timeline", turnId, item } });
    await advance(t, 0);
    assert.equal(group().images.length, 3);
    emit(call(13, "parallel", "failed").item);
    emit(call(14, "late", "completed").item, "other-turn");
    await advance(t, 50);
    assert.equal(group().images.length, 3, "another turn cannot finish this call");
    emit(call(15, "late", "completed").item);
    await advance(t, 50);
    const joined = group();
    assert.equal(joined.images.length, 4);
    if (virtualized !== "ios") assert.equal(joined.tools?.commands, 4, "only the sealed prefix may fold");
    else assert.equal(joined.tools, undefined, "a native fold needs a verified closing row");
    assert.equal(joined.tools?.rows.includes("end") ?? false, false);
    const progress = () => {
      for (let i = 0; i < 260; i++) emit(photo("progress-" + seq, seq + 1, "turn", "More progress").item);
    };
    progress();
    await advance(t, 50);
    emit(call(seq + 1, "last", "completed").item);
    await advance(t, 50);
    assert.equal(group().images, joined.images);
    assert.deepEqual(group().tools, {
      turnId: "turn", commands: 5, others: 1, failed: 1, rows: ["a", 1, "b", 1, "c", 2, "d", 2, "end"],
    });
    const sealed = group();
    progress();
    await advance(t, 50);
    assert.equal(group(), sealed, "evicting the terminal events preserves the mounted result");
    assert.equal(turnIndexDiagnostics(scope)?.tailEntries, 100);
    assert.equal(reads, 1);
    stops.forEach(stop => stop());
    release();
  });
}

test("a late gallery result keeps the reply commentable both live and on reopen", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const scope = "gallery-last-reply";
  const a = photo("a", 1), b = photo("b", 3), end = photo("reply", 5, "turn", "Here you go");
  const task = { ...command(4, 4, "running").item, callId: "late" };
  let send!: (message: unknown) => void;
  let reads = 0;
  const release = retainTurnIndex(scope, {
    subscribe(cb) { send = cb; return () => {}; },
    async refetch() {
      const call = ++reads === 1 ? { ...command(4), item: task } : command(4, 6);
      return { entries: [a, command(2), b, call, end], agent: { status: "idle" }, hasOlder: false };
    },
  }, 0);
  const first = imageSource(a);
  const stops = [first, imageSource(b)].map(row => subscribeTimelineGallery(scope, row, () => {}));
  await advance(t, 0);
  assert.equal(isTurnFinalMessage(scope, "reply"), true);
  send({ seq: 6, event: { type: "timeline", turnId: "turn", item: { ...task, status: "completed" } } });
  await advance(t, 50);
  assert.equal(isTurnFinalMessage(scope, "reply"), true, "finishing a call is not a new tool row");
  assert.equal(getTimelineGallery(scope, first)?.tools?.commands, 2);
  assert.equal(reads, 1);
  send({ event: { type: "subscription_restored" } });
  await advance(t, 0);
  assert.equal(reads, 2);
  assert.equal(isTurnFinalMessage(scope, "reply"), true, "projected calls follow launch order");
  send({ seq: 7, event: { type: "timeline", turnId: "turn", item: { ...task, callId: "new" } } });
  await advance(t, 50);
  assert.equal(isTurnFinalMessage(scope, "reply"), false, "a genuinely new call still supersedes the reply");
  stops.forEach(stop => stop());
  release();
});

test("a late gallery failure belongs only to its original pair of photos", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const scope = "gallery-overlap";
  const a = photo("a", 1), b = photo("b", 3), c = photo("c", 6), d = photo("d", 9);
  const task = { ...command(2, 2, "running").item, callId: "late" };
  const entries = [a, { ...command(2), item: task }, b, command(4),
    photo("report", 5, "turn", "First report"), c, command(7)];
  let send!: (message: unknown) => void;
  const release = retainTurnIndex(scope, {
    subscribe(cb) { send = cb; return () => {}; },
    refetch: async () => ({ entries, agent: { status: "running" }, hasOlder: false }),
  }, 0);
  const sources = [a, b, c, d].map(imageSource);
  const stops = sources.map(source => subscribeTimelineGallery(scope, source, () => {}));
  await advance(t, 0);
  assert.equal(getTimelineGallery(scope, sources[0]), undefined);
  for (const [i, item] of [{ ...task, status: "failed" }, d.item, command(10).item,
    photo("end", 11, "turn", "Last report").item].entries()) {
    send({ seq: i + 8, event: { type: "timeline", turnId: "turn", item } });
  }
  await advance(t, 50);
  assert.deepEqual(getTimelineGallery(scope, sources[0])?.tools, {
    turnId: "turn", commands: 2, others: 0, failed: 1, rows: ["a", 1, "b", 1, "report"],
  });
  assert.deepEqual(getTimelineGallery(scope, sources[2])?.tools, {
    turnId: "turn", commands: 2, others: 0, failed: 0, rows: ["c", 1, "d", 1, "end"],
  });
  stops.forEach(stop => stop());
  release();
});

test("a refreshed long turn replaces the running projection of a late command", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const agentId = "late-command-refresh";
  const a = photo("a", 11), b = photo("b", 14), c = photo("c", 16);
  const rest = Array.from({ length: 103 }, (_, i) => photo("tail" + i, 18 + i, "turn", "Report"));
  let calls = 0;
  const release = retainTurnIndex(agentId, {
    subscribe: () => () => {},
    async refetch() {
      const late = ++calls === 1 ? command(12, 12, "running") : command(12, 17);
      return {
        entries: [a, late, command(13), b, command(15), c, ...rest],
        startCursor: { epoch: "e", seq: 11 }, hasOlder: true, agent: { status: "running" },
      };
    },
  }, 0);
  const sources = [a, b, c].map(imageSource);
  const stops = sources.map(source => subscribeTimelineGallery(agentId, source, () => {}));
  await advance(t, 0);
  assert.equal(getTimelineGallery(agentId, sources[0]), undefined);
  const last = rest.at(-1)!;
  const fragment = mountTurnFinalFragment({
    agentId, sourceKey: "last", phase: "complete", timestamp: last.seqEnd,
    messageId: last.item.messageId, text: last.item.text,
  });
  await advance(t, 0);
  assert.equal(calls, 2);
  assert.deepEqual(getTimelineGallery(agentId, sources[0])?.tools?.rows, ["a", 2, "b", 1, "c"]);
  fragment.release();
  stops.forEach(stop => stop());
  release();
});

test("parallel commands keep their projected groups when history is reopened and the live window moves", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const agentId = "parallel-gallery";
  const a = photo("a", 1), b = photo("b", 6), c = photo("c", 11);
  let send!: (message: unknown) => void;
  const release = retainTurnIndex(agentId, {
    subscribe(cb) { send = cb; return () => {}; },
    refetch: async () => ({
      entries: [a, command(2, 15), command(3, 4), b, command(7, 10), command(8, 9), c,
        command(12, 12, "failed"), command(13), photo("end", 14, "turn", "Report")],
      agent: { status: "running" }, hasOlder: false,
    }),
  }, 0);
  const sources = [a, b, c].map(imageSource);
  const stops = sources.map(source => subscribeTimelineGallery(agentId, source, () => {}));
  await advance(t, 0);
  const group = getTimelineGallery(agentId, sources[0]);
  assert.deepEqual(group?.tools, {
    turnId: "turn", commands: 6, others: 0, failed: 1, rows: ["a", 2, "b", 2, "c", 2, "end"],
  });
  for (let seq = 16; seq < 116; seq++) {
    const { item } = photo("progress" + seq, seq, "turn", "More");
    send({ seq, event: { type: "timeline", turnId: "turn", item } });
  }
  await advance(t, 50);
  assert.equal(getTimelineGallery(agentId, sources[0]), group, "keep calls launched before the final anchor");
  stops.forEach(stop => stop());
  release();
});

test("a collapsed final gallery follows projected tool order even when a command finishes late", async () => {
  const first = photo("first", 1, "turn", "![a](/one.png) ![b](/two.png)");
  const last = photo("last", 7);
  const entries = [first, command(2, 6), command(3, 4), photo("middle", 5), last];
  const scope = "late-tools";
  const release = retainTurnIndex(scope, {
    subscribe: () => () => {},
    refetch: async () => ({ entries, agent: { status: "idle" } }),
  }, 0);
  const final = imageSource(last);
  const stop = subscribeTimelineGallery(scope, final, () => {});
  await new Promise<void>(resolve => setImmediate(resolve));
  const group = getTimelineGallery(scope, final);
  assert.equal(group?.images.length, 4);
  assert.equal(group.owner, final);
  assert.equal(group.anchor(1)?.galleryId, "first");
  assert.equal(group.anchor(1)?.target.imageIndex, 1);
  assert.equal(group.anchor(2)?.galleryId, "middle");
  stop();
  release();
});

test("a gallery stops at messages, notices, incomplete or special work and ambiguous turns", async () => {
  const tool = command(2);
  const boundaries = {
    ...Object.fromEntries(["user_message", "tool_call", "reasoning", "plugin", "notification", "compaction", "error", "assistant_message"]
      .map(type => [type, { ...photo("between", 2), item: { type, text: "caption" } }])),
    running: command(2, 2, "running"),
    permission: command(2, 2, "failed", "ask_permission"),
    special: { ...tool, item: { ...tool.item, detail: { type: "permission_request" } } },
    plan: command(2, 2, "completed", "plan"),
    canceled: command(2, 2, "canceled"),
    trigger: command(2, 2, "completed", "agent_finished"),
    agent: command(2, 2, "completed", "agent_message"),
    delivery: { ...tool, item: { ...tool.item, agentMessage: { event: "message" } } },
    "other-turn": { ...tool, turnId: "other" },
    turn: null, unknown: null, duplicate: null,
  };
  for (const [boundary, middle] of Object.entries(boundaries)) {
    const a = photo("a", 1, boundary === "unknown" ? "" : "turn");
    const b = photo("b", 3, boundary === "turn" ? "other" : a.turnId);
    const entries = middle ? [a, middle, b] : [a, b];
    if (boundary === "duplicate") entries.push(photo("a", 4));
    const release = retainTurnIndex(boundary, {
      subscribe: () => () => {},
      refetch: async () => ({ entries, agent: { status: "idle" } }),
    }, 0);
    const rows = [a, b].map(imageSource);
    const stop = rows.map(row => subscribeTimelineGallery(boundary, row, () => {}));
    await new Promise<void>(resolve => setImmediate(resolve));
    for (const row of rows) assert.equal(getTimelineGallery(boundary, row), undefined, boundary);
    stop.forEach(dispose => dispose());
    release();
  }
});

test("live galleries cross only matching terminal updates and count a failed call once", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let send!: (message: unknown) => void;
  const scope = "live-gallery-tools";
  const photos = [photo("a", 1), photo("b", 3), photo("c", 6)];
  const rows = photos.map(imageSource);
  const release = retainTurnIndex(scope, {
    subscribe(cb) { send = cb; return () => {}; },
    refetch: async () => ({ entries: [photos[0]], agent: { status: "running" } }),
  }, 0);
  const stop = rows.map(row => subscribeTimelineGallery(scope, row, () => {}));
  const emit = (seq: number, item: object) => send({ seq, event: { type: "timeline", turnId: "turn", item } });
  const tool = (seq: number, status: string, callId: string) => emit(seq, { ...command(seq, seq, status).item, callId });
  const group = () => getTimelineGallery(scope, rows[0]);
  await advance(t, 0);
  tool(2, "completed", "single");
  emit(3, photos[1].item);
  await advance(t, 50);
  assert.equal(group()?.images.length, 2);
  tool(4, "running", "two");
  tool(5, "completed", "unrelated");
  emit(6, photos[2].item);
  await advance(t, 50);
  assert.equal(group()?.images.length, 2);
  assert.equal(getTimelineGallery(scope, rows[2]), undefined);
  tool(5, "completed", "two");
  await advance(t, 50);
  assert.equal(group()?.images.length, 3);
  assert.equal(group()?.owner, rows[0]);
  assert.deepEqual(group()?.tools, {
    turnId: "turn", commands: 2, others: 0, failed: 0, rows: ["a", 1, "b", 1, "c"],
  }, "a running event and its completion count as one command");
  tool(5, "failed", "two");
  await advance(t, 50);
  assert.equal(group()?.images.length, 3);
  assert.equal(group()?.tools?.failed, 1);
  assert.equal(group()?.tools?.commands, 2);
  assert.equal(getTimelineGallery(scope, rows[2]), group());
  tool(5, "canceled", "two");
  await advance(t, 50);
  assert.equal(group()?.images.length, 2);
  assert.equal(getTimelineGallery(scope, rows[2]), undefined);
  stop.forEach(dispose => dispose());
  release();
});

test("visible galleries are scoped by host and agent, survive remounts and ignore unrelated updates", async () => {
  const entries = [photo("a", 1), photo("b", 2), photo("c", 4), photo("end", 5, "turn", "done")];
  const rows = entries.slice(0, 3).map(imageSource);
  const [a, b, c] = rows;
  const scope = turnFinalScopeKey("host", "agent");
  let notifications = 0;
  const listen = (row: GallerySource) => subscribeTimelineGallery(scope, row, () => { notifications++; });
  const release = retainTurnIndex(scope, {
    subscribe: () => () => {},
    refetch: async () => ({ entries, agent: { status: "idle" } }),
  }, 0);
  await new Promise<void>(resolve => setImmediate(resolve));
  const leaveC = listen(c);
  const leaveA = listen(a);
  assert.equal(getTimelineGallery(scope, a), undefined, "a missing middle row splits the run");
  const leaveB = listen(b);
  const all = getTimelineGallery(scope, a)!;
  assert.equal(all.images.length, 3, "the fetched projection proves b and c are adjacent despite a collapsed tool update");
  assert.equal(all.owner, a);
  assert.equal(getTimelineGallery(scope, b), all);
  const before = notifications;
  updateTurnAgentStatus(scope, "idle");
  assert.equal(getTimelineGallery(scope, a), all);
  assert.equal(notifications, before);
  for (const other of [turnFinalScopeKey("other", "agent"), turnFinalScopeKey("host", "other")]) {
    const releaseOther = retainTurnIndex(other, {
      subscribe: () => () => {},
      refetch: async () => ({ entries: [entries[0], entries[3]] }),
    }, 0);
    const stop = subscribeTimelineGallery(other, a, () => {});
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(getTimelineGallery(other, a), undefined);
    assert.equal(getTimelineGallery(scope, a), all);
    stop();
    releaseOther();
  }
  leaveA();
  assert.equal(getTimelineGallery(scope, b)?.owner, b);
  assert.equal(getTimelineGallery(scope, c)?.images.length, 2);
  const duplicate = listen({ ...b });
  assert.equal(getTimelineGallery(scope, c), undefined);
  duplicate();
  assert.equal(getTimelineGallery(scope, c)?.owner, b);
  leaveB();
  assert.equal(getTimelineGallery(scope, c), undefined);
  leaveC();
  release();
  assert.equal(getTimelineGallery(scope, a), undefined);
});

test("an image stream joins on confirmation, splits on text and drops obsolete groups on rewind", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let send!: (message: unknown) => void;
  const a = photo("a", 1), b = photo("b", 2);
  const [first, second] = [a, b].map(imageSource);
  const release = retainTurnIndex("live-images", {
    subscribe(cb) { send = cb; return () => {}; },
    refetch: async () => ({ entries: [a], agent: { status: "running" } }),
  }, 0);
  const stop = [first, second].map(row => subscribeTimelineGallery("live-images", row, () => {}));
  await advance(t, 0);
  const group = () => getTimelineGallery("live-images", first);
  const emit = (seq: number, item: typeof b.item) => send({ seq, event: { type: "timeline", turnId: "turn", item } });
  assert.equal(group(), undefined);
  emit(2, b.item);
  await advance(t, 50);
  assert.equal(group()?.owner, first);
  emit(3, { ...b.item, text: " caption" });
  await advance(t, 50);
  assert.equal(group(), undefined);
  emit(3, b.item);
  await advance(t, 50);
  assert.equal(group(), undefined, "the replay cannot restore a previous projection");
  send({ event: { type: "rewind" } });
  await advance(t, 0);
  emit(2, b.item);
  await advance(t, 50);
  assert.equal(group()?.images.length, 2);
  send({ event: { type: "replacement" } });
  assert.equal(group(), undefined);
  stop.forEach(dispose => dispose());
  release();
});

test("turn indexes are shared and release their timeline subscription", async () => {
  const agentId = `turn-index-${Date.now()}`;
  let subscriptions = 0;
  let cleanups = 0;
  const timeline = {
    subscribe(): () => void {
      subscriptions += 1;
      return () => {
        cleanups += 1;
      };
    },
    async refetch() {
      return {
        entries: [
          { item: { type: "assistant_message", messageId: "m1", text: "first" }, seqEnd: 1 },
          { item: { type: "user_message", messageId: "u1", text: "next" }, seqEnd: 2 },
          { item: { type: "assistant_message", messageId: "m2", text: "second" }, seqEnd: 3 },
        ],
        agent: { status: "idle" },
        hasOlder: false,
      };
    },
  };
  const releaseFirst = retainTurnIndex(agentId, timeline, 0);
  const releaseSecond = retainTurnIndex(agentId, timeline, 0);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(subscriptions, 1);
  assert.equal(isTurnFinalMessage(agentId, "m1"), true);
  assert.equal(isTurnFinalMessage(agentId, "m2"), true);
  releaseFirst();
  assert.equal(cleanups, 0);
  releaseSecond();
  assert.equal(cleanups, 1);
});

test("a single visible fragment must match the full response before it can be folded", () => {
  const text = "## One\nA\n## Two\nB";
  assert.equal(matchesFinalText(text, text + "\n## Three\nC"), false);
  assert.equal(matchesFinalText(text, "---\n" + text + "\n\n<oai-mem-citation>metadata</oai-mem-citation>"), true);
});

test("manual reading choices survive recycled rows, scoped to one host and conversation", () => {
  const first = turnFinalScopeKey("one", "agent");
  const otherHost = turnFinalScopeKey("two", "agent");
  const otherChat = turnFinalScopeKey("one", "other");
  const timeline = { subscribe: () => () => {}, refetch: async () => ({ entries: [] }) };
  const release = retainTurnIndex(first, timeline);
  retainTurnIndex(otherHost, timeline);
  retainTurnIndex(otherChat, timeline);
  const choice = { parts: true, expanded: new Set([0, 3]) };
  rememberReadingChoice(first, "message", choice);
  release();
  const close = retainTurnIndex(first, timeline, 0);
  assert.deepEqual(getReadingChoice(first, "message"), choice);
  assert.equal(getReadingChoice(first, "changed"), undefined);
  assert.equal(getReadingChoice(otherHost, "message"), undefined);
  assert.equal(getReadingChoice(otherChat, "message"), undefined);
  for (let i = 0; i < 64; i++) rememberReadingChoice(first, String(i), choice);
  assert.equal(getReadingChoice(first, "message"), undefined);
  assert.deepEqual(getReadingChoice(first, "63"), choice);
  close();
  assert.equal(getReadingChoice(first, "63"), undefined);
});

test("identical agent ids on different hosts keep independent turn indexes", async () => {
  const agentId = `shared-agent-${Date.now()}`;
  const firstScope = turnFinalScopeKey("M5", agentId);
  const secondScope = turnFinalScopeKey("M4", agentId);
  assert.notEqual(firstScope, secondScope);
  const timeline = (messageId: string) => ({
    subscribe(): () => void { return () => {}; },
    async refetch() {
      return {
        entries: [{
          item: { type: "assistant_message", messageId, text: messageId },
          turnId: "turn",
          seqEnd: 1,
        }],
        agent: { status: "idle" },
        hasOlder: false,
      };
    },
  });
  const releaseFirst = retainTurnIndex(firstScope, timeline("first"), 0);
  const releaseSecond = retainTurnIndex(secondScope, timeline("second"), 0);
  await new Promise<void>((resolve) => setImmediate(resolve));

  assert.equal(isTurnFinalMessage(firstScope, "first"), true);
  assert.equal(isTurnFinalMessage(firstScope, "second"), false);
  assert.equal(isTurnFinalMessage(secondScope, "second"), true);
  assert.equal(isTurnFinalMessage(secondScope, "first"), false);
  releaseSecond();
  releaseFirst();
});

test("reused message ids do not mark every streamed segment final", async () => {
  const agentId = `reused-id-${Date.now()}`;
  const timeline = {
    subscribe(): () => void {
      return () => {};
    },
    async refetch() {
      return {
        entries: [
          { item: { type: "assistant_message", messageId: "same", text: "partial" }, seqEnd: 1 },
          { item: { type: "assistant_message", messageId: "same", text: "complete" }, seqEnd: 2 },
          { item: { type: "user_message", messageId: "u1", text: "next" }, seqEnd: 3 },
        ],
        hasOlder: false,
      };
    },
  };
  const release = retainTurnIndex(agentId, timeline);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(isTurnFinalMessage(agentId, "same"), false);
  assert.equal(isTurnFinalText(agentId, "complete"), true);
  const row = { agentId, text: "complete", timestamp: 2, phase: "complete" as const };
  const match = mountTurnFinalFragment({ ...row, sourceKey: "match", messageId: "same" });
  const other = mountTurnFinalFragment({ ...row, sourceKey: "other", messageId: "unrelated" });
  assert.equal(getTurnFinalCardText(agentId, "match"), "complete");
  assert.equal(getTurnFinalCardText(agentId, "other"), null);
  match.release();
  other.release();
  release();
});

test("a merged history row with a unique id remains a safe final selector", async () => {
  const agentId = `merged-stream-${Date.now()}`;
  const timeline = {
    subscribe(): () => void {
      return () => {};
    },
    async refetch() {
      return {
        entries: [
          {
            item: {
              type: "assistant_message",
              messageId: "shared",
              text: "first paragraph\n\nsecond paragraph",
            },
            seqEnd: 2,
            collapsed: ["assistant_merge"],
          },
          { item: { type: "user_message", messageId: "u1", text: "next" }, seqEnd: 3 },
        ],
        hasOlder: false,
      };
    },
  };
  const release = retainTurnIndex(agentId, timeline);
  await new Promise<void>((resolve) => setImmediate(resolve));

  // assistant_merge describes replacements inside this one source row. Its id
  // is safe when it appears only once in the fetched timeline.
  assert.equal(isTurnFinalMessage(agentId, "shared"), true);
  assert.equal(isTurnFinalText(agentId, "first paragraph"), false);
  assert.equal(isTurnFinalText(agentId, "first paragraph\n\nsecond paragraph"), true);
  release();
});

test("live fragments sharing the final id form one continuous card", async () => {
  const agentId = `merged-live-fragments-${Date.now()}`;
  const timeline = {
    subscribe(): () => void {
      return () => {};
    },
    async refetch() {
      return {
        entries: [
          {
            item: {
              type: "assistant_message",
              messageId: "shared-final",
              text: "First paragraph.\n\nLast paragraph.",
            },
            turnId: "turn-1",
            seqEnd: 3,
            collapsed: ["assistant_merge"],
          },
        ],
        agent: { status: "idle" },
        hasOlder: false,
      };
    },
  };
  const releaseIndex = retainTurnIndex(agentId, timeline);
  const releaseFirst = retainTurnFinalFragment({
    agentId,
    sourceKey: "first",
    messageId: "shared-final",
    text: "First paragraph.",
    timestamp: 1,
    phase: "complete",
  });
  const releaseDivider = retainTurnFinalFragment({
    agentId,
    sourceKey: "divider",
    messageId: "shared-final",
    text: "---",
    timestamp: 2,
    phase: "complete",
  });
  const releaseLast = retainTurnFinalFragment({
    agentId,
    sourceKey: "last",
    messageId: "shared-final",
    text: "Last paragraph.",
    timestamp: 3,
    phase: "complete",
  });
  await new Promise<void>((resolve) => setImmediate(resolve));

  assert.equal(getTurnFinalCardPosition(agentId, "first"), "start");
  assert.equal(getTurnFinalCardPosition(agentId, "divider"), "none");
  assert.equal(getTurnFinalCardPosition(agentId, "last"), "end");
  assert.equal(
    getTurnFinalCardText(agentId, "last"),
    "First paragraph.\n\nLast paragraph.",
    "the final slice copies the exact consolidated response",
  );
  assert.equal(getTurnFinalCardText(agentId, "first"), null);
  assert.equal(getTurnFinalCardText(agentId, "divider"), null);

  assert.equal(reviewFragmentRole(agentId, "first"), "first");
  assert.equal(reviewFragmentRole(agentId, "last"), "part");
  assert.equal(reviewFragmentRole(agentId, "divider"), "hidden");
  const releaseComplete = retainTurnFinalFragment({
    agentId, sourceKey: "combined", messageId: "shared-final",
    text: "First paragraph.\n\nLast paragraph.", timestamp: 3, phase: "complete",
  });
  assert.equal(reviewFragmentRole(agentId, "combined"), "only");
  assert.equal(reviewFragmentRole(agentId, "first"), "hidden");
  assert.equal(reviewFragmentRole(agentId, "last"), "hidden");
  releaseComplete();
  releaseLast();
  releaseDivider();
  releaseFirst();
  releaseIndex();
});

test("a previous turn's final text cannot take comments away from another message's fragments", async () => {
  const agentId = "repeated-opening";
  const release = retainTurnIndex(agentId, {
    subscribe: () => () => {},
    async refetch() {
      return {
        entries: [
          { item: { type: "assistant_message", messageId: "old", text: "Done." }, turnId: "t1", seqEnd: 1 },
          { item: { type: "user_message", text: "Next?" }, turnId: "t2", seqEnd: 2 },
          { item: { type: "assistant_message", messageId: "new", text: "Done.\n\nNext step." },
            turnId: "t2", seqStart: 3, seqEnd: 4, collapsed: ["assistant_merge"] },
        ],
        agent: { status: "running" }, hasOlder: false,
      };
    },
  }, 0);
  const row = { agentId, messageId: "new", phase: "complete" as const };
  const first = mountTurnFinalFragment({ ...row, sourceKey: "first", text: "Done.", timestamp: 3 });
  const last = mountTurnFinalFragment({ ...row, sourceKey: "last", text: "Next step.", timestamp: 4 });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(getTurnFinalCardPosition(agentId, "first"), "none");
  assert.equal(reviewFragmentRole(agentId, "last"), "part");
  updateTurnAgentStatus(agentId, "idle");
  assert.equal(reviewFragmentRole(agentId, "first"), "first");
  assert.equal(reviewFragmentRole(agentId, "last"), "part");
  assert.equal(getTurnFinalCardText(agentId, "last"), "Done.\n\nNext step.");
  first.update({ ...row, text: "---\nDone.\n\nNext step.", timestamp: 3 });
  assert.equal(reviewFragmentRole(agentId, "first"), "only");
  assert.equal(reviewFragmentRole(agentId, "last"), "hidden");
  first.update({ ...row, text: "Done.", timestamp: 3 });
  assert.equal(reviewFragmentRole(agentId, "last"), "part");
  first.release();
  last.release();
  release();
});

test("streaming fragment text updates do not fan out to every sibling", async () => {
  const agentId = `fragment-updates-${Date.now()}`;
  let notifications = 0;
  const unsubscribe = subscribeTurnFinalFragments(agentId, "stream", () => { notifications += 1; });
  const mounted = mountTurnFinalFragment({
    agentId,
    sourceKey: "stream",
    messageId: "message",
    text: "start",
    timestamp: 1,
    phase: "streaming",
  });
  for (let index = 0; index < 100; index += 1) {
    mounted.update({ messageId: "message", text: `stream ${index}`, timestamp: 1, phase: "streaming" });
  }
  assert.equal(notifications, 1);
  mounted.release();
  assert.equal(notifications, 2);
  unsubscribe();
});

test("append-only streaming preserves visibility and rewrites can still hide a fragment", () => {
  const agentId = `fragment-visibility-${Date.now()}`;
  let notifications = 0;
  const unsubscribe = subscribeTurnFinalFragments(agentId, "stream", () => { notifications += 1; });
  const mounted = mountTurnFinalFragment({
    agentId,
    sourceKey: "stream",
    messageId: "message",
    text: "---",
    timestamp: 1,
    phase: "streaming",
  });
  assert.equal(notifications, 1);

  mounted.update({
    messageId: "message",
    text: "---\n\nvisible",
    timestamp: 1,
    phase: "streaming",
  });
  assert.equal(notifications, 2, "newly appended content makes the fragment visible");
  mounted.update({
    messageId: "message",
    text: "---\n\nvisible and still growing",
    timestamp: 1,
    phase: "streaming",
  });
  assert.equal(notifications, 2, "append-only text keeps the existing topology");
  mounted.update({ messageId: "message", text: "---", timestamp: 1, phase: "streaming" });
  assert.equal(notifications, 3, "a non-append rewrite is inspected in full");

  mounted.release();
  unsubscribe();
});

test("mounting unrelated fragments notifies only their own subscribers", () => {
  const agentId = `fragment-scoped-mounts-${Date.now()}`;
  const rowCount = 300;
  let notifications = 0;
  const unsubscribers = Array.from({ length: rowCount }, (_, index) =>
    subscribeTurnFinalFragments(agentId, `source-${index}`, () => {
      notifications += 1;
    }),
  );
  const fragments = Array.from({ length: rowCount }, (_, index) =>
    mountTurnFinalFragment({
      agentId,
      sourceKey: `source-${index}`,
      messageId: `message-${index}`,
      text: `message ${index}`,
      timestamp: index,
      phase: "streaming",
    }),
  );

  assert.equal(notifications, rowCount);

  for (const unsubscribe of unsubscribers) unsubscribe();
  for (const fragment of fragments) fragment.release();
});

test("fragment topology changes notify only siblings sharing the message id", () => {
  const agentId = `fragment-scoped-siblings-${Date.now()}`;
  const notifications = new Map<string, number>();
  const subscribe = (sourceKey: string) =>
    subscribeTurnFinalFragments(agentId, sourceKey, () => {
      notifications.set(sourceKey, (notifications.get(sourceKey) ?? 0) + 1);
    });
  const unsubscribeFirst = subscribe("first");
  const unsubscribeLast = subscribe("last");
  const unsubscribeOther = subscribe("other");
  const first = mountTurnFinalFragment({
    agentId, sourceKey: "first", messageId: "shared", text: "first", timestamp: 1, phase: "streaming",
  });
  const last = mountTurnFinalFragment({
    agentId, sourceKey: "last", messageId: "shared", text: "last", timestamp: 2, phase: "streaming",
  });
  const other = mountTurnFinalFragment({
    agentId, sourceKey: "other", messageId: "unrelated", text: "other", timestamp: 3, phase: "streaming",
  });
  notifications.clear();

  first.update({ messageId: "shared", text: "---", timestamp: 1, phase: "streaming" });

  assert.deepEqual(Object.fromEntries(notifications), { first: 1, last: 1 });

  notifications.clear();
  first.update({ messageId: "unrelated", text: "first", timestamp: 1, phase: "streaming" });
  assert.deepEqual(Object.fromEntries(notifications), { first: 1, last: 1, other: 1 });

  notifications.clear();
  first.update({ messageId: "unrelated", text: "---", timestamp: 1, phase: "streaming" });
  assert.deepEqual(Object.fromEntries(notifications), { first: 1, other: 1 });

  unsubscribeOther();
  unsubscribeLast();
  unsubscribeFirst();
  other.release();
  last.release();
  first.release();
});

test("mounting independent chat rows skips rebuilding every visible card position", async t => {
  const agentId = "position-simple";
  const entries = [photo("image", 1), photo("answer", 2, "turn", "Done")];
  t.after(retainTurnIndex(agentId, {
    subscribe: () => () => {},
    async refetch() { return { entries, agent: { status: "idle" }, hasOlder: false }; },
  }, 0));
  await new Promise<void>(resolve => setImmediate(resolve));
  for (const { item, seqEnd } of entries) {
    const sourceKey = item.messageId;
    assert.equal(getTurnFinalCardPosition(agentId, sourceKey), "none");
    t.after(retainTurnFinalFragment({
      agentId, sourceKey, messageId: sourceKey, text: item.text, timestamp: seqEnd, phase: "complete",
    }));
    assert.equal(getTurnFinalCardPosition(agentId, sourceKey), sourceKey === "image" ? "none" : "single");
  }
  assert.equal(turnFinalFragmentDiagnostics(agentId).positionBuilds, 0);
});

test("final card positions are built once per fragment and index version", async () => {
  const agentId = `position-cache-${Date.now()}`;
  const timeline = {
    subscribe(): () => void { return () => {}; },
    async refetch() {
      return {
        entries: [{
          item: { type: "assistant_message", messageId: "shared", text: "first\n\nlast" },
          turnId: "turn",
          seqEnd: 3,
        }],
        agent: { status: "idle" },
        hasOlder: false,
      };
    },
  };
  const releaseIndex = retainTurnIndex(agentId, timeline, 0);
  const first = mountTurnFinalFragment({ agentId, sourceKey: "first", messageId: "shared", text: "first", timestamp: 1, phase: "complete" });
  const last = mountTurnFinalFragment({ agentId, sourceKey: "last", messageId: "shared", text: "last", timestamp: 2, phase: "complete" });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(getTurnFinalCardPosition(agentId, "first"), "start");
  assert.equal(getTurnFinalCardPosition(agentId, "last"), "end");
  assert.equal(getTurnFinalCardPosition(agentId, "first"), "start");
  assert.deepEqual(turnFinalFragmentDiagnostics(agentId), { positionBuilds: 1 });
  last.release();
  first.release();
  releaseIndex();
});

test("a completed turn marks only the assistant message after its final tool call", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const agentId = `turn-tool-tail-${Date.now()}`;
  let agentStatus = "running";
  let notify: ((message: unknown) => void) | null = null;
  const timeline = {
    subscribe(handler: (message: unknown) => void): () => void {
      notify = handler;
      return () => {};
    },
    async refetch() {
      return {
        entries: [
          {
            item: { type: "user_message", messageId: "user", text: "task" },
            turnId: "turn-1",
            seqEnd: 1,
          },
          {
            item: { type: "assistant_message", messageId: "progress", text: "Working on it." },
            turnId: "turn-1",
            seqEnd: 2,
            collapsed: ["assistant_merge"],
          },
          {
            item: { type: "tool_call", status: "completed" },
            turnId: "turn-1",
            seqEnd: 3,
            collapsed: ["tool_lifecycle"],
          },
          {
            item: { type: "assistant_message", messageId: "final", text: "Finished." },
            turnId: "turn-1",
            seqEnd: 4,
            collapsed: ["assistant_merge"],
          },
        ],
        agent: { status: agentStatus },
        hasOlder: false,
      };
    },
  };
  const release = retainTurnIndex(agentId, timeline);
  await new Promise<void>((resolve) => setImmediate(resolve));

  // The assistant tail is still provisional until the turn actually ends.
  assert.equal(isTurnFinalMessage(agentId, "progress"), false);
  assert.equal(isTurnFinalMessage(agentId, "final"), false);
  assert.equal(isTurnFinalText(agentId, "Finished."), false);

  agentStatus = "idle";
  (notify as unknown as (message: unknown) => void)(undefined);
  await advance(t, 450);

  assert.equal(isTurnFinalMessage(agentId, "progress"), false);
  assert.equal(isTurnFinalText(agentId, "Working on it."), false);
  assert.equal(isTurnFinalMessage(agentId, "final"), true);
  assert.equal(isTurnFinalText(agentId, "Finished."), true);
  release();
});

test("a running completed-looking tail does not poll indefinitely without an event", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const agentId = `no-running-poll-${Date.now()}`;
  let calls = 0;
  const timeline = {
    subscribe(): () => void { return () => {}; },
    async refetch() {
      calls += 1;
      return {
        entries: [{
          item: { type: "assistant_message", messageId: "tail", text: "provisional" },
          turnId: "turn-1",
          seqEnd: 1,
        }],
        agent: { status: "running" },
        hasOlder: false,
      };
    },
  };

  const release = retainTurnIndex(agentId, timeline, 0);
  await advance(t, 950);
  assert.equal(calls, 1);
  release();
});

test("an agent status event finalizes the tail without another timeline request", async () => {
  const agentId = `status-finality-${Date.now()}`;
  let calls = 0;
  const timeline = {
    subscribe(): () => void { return () => {}; },
    async refetch() {
      calls += 1;
      return {
        entries: [{
          item: { type: "assistant_message", messageId: "tail", text: "done" },
          turnId: "turn-1",
          seqEnd: 1,
        }],
        agent: { status: "running" },
        hasOlder: false,
      };
    },
  };

  const release = retainTurnIndex(agentId, timeline, 0);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(isTurnFinalMessage(agentId, "tail"), false);
  updateTurnAgentStatus(agentId, "idle");
  assert.equal(isTurnFinalMessage(agentId, "tail"), true);
  assert.equal(calls, 1);
  release();
});

test("starting a new user turn keeps the previous final card while history catches up", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const agentId = `new-turn-card-continuity-${Date.now()}`;
  let notify: ((message: unknown) => void) | null = null;
  let entries: Array<{
    item: { type: string; messageId?: string; text?: string; status?: string };
    turnId: string;
    seqEnd: number;
  }> = [{
    item: { type: "assistant_message", messageId: "previous-final", text: "done" },
    turnId: "turn-1",
    seqEnd: 1,
  }];
  const timeline = {
    subscribe(handler: (message: unknown) => void): () => void {
      notify = handler;
      return () => {};
    },
    async refetch() {
      return {
        entries,
        agent: { status: "idle" },
        hasOlder: false,
      };
    },
  };

  const release = retainTurnIndex(agentId, timeline, 0);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(isTurnFinalMessage(agentId, "previous-final"), true);

  // Paseo publishes the running agent snapshot before the new user row reaches
  // the timeline. The previous completed card must remain visually stable in
  // that interval instead of briefly reverting to a plain message.
  updateTurnAgentStatus(agentId, "running");
  assert.equal(isTurnFinalMessage(agentId, "previous-final"), true);

  entries = [
    entries[0],
    {
      item: { type: "user_message", messageId: "new-user", text: "follow up" },
      turnId: "turn-2",
      seqEnd: 2,
    },
  ];
  (notify as unknown as (message: unknown) => void)(undefined);
  await advance(t, 450);
  assert.equal(isTurnFinalMessage(agentId, "previous-final"), true);

  // A real continuation of the same turn still removes the stale final card
  // once the timeline, rather than the earlier status snapshot, proves it.
  entries = [
    entries[0],
    {
      item: { type: "tool_call", status: "running" },
      turnId: "turn-1",
      seqEnd: 3,
    },
  ];
  (notify as unknown as (message: unknown) => void)(undefined);
  await advance(t, 450);
  assert.equal(isTurnFinalMessage(agentId, "previous-final"), false);

  release();
});

test("an identified user boundary closes a preceding anonymous assistant turn", async () => {
  const agentId = `mixed-turn-boundary-${Date.now()}`;
  const timeline = {
    subscribe(): () => void { return () => {}; },
    async refetch() {
      return {
        entries: [
          {
            item: {
              type: "assistant_message",
              messageId: "anonymous-final",
              text: "Previous final response.",
            },
            seqEnd: 1,
          },
          {
            item: { type: "user_message", messageId: "identified-user", text: "Follow up." },
            turnId: "turn-2",
            seqEnd: 2,
          },
        ],
        agent: { status: "running" },
        hasOlder: false,
      };
    },
  };

  const release = retainTurnIndex(agentId, timeline, 0);
  await new Promise<void>((resolve) => setImmediate(resolve));

  assert.equal(isTurnFinalMessage(agentId, "anonymous-final"), true);
  assert.equal(isTurnFinalText(agentId, "Previous final response."), true);
  release();
});

test("a native fragment without an id matches final text after host separators are removed", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const agentId = `native-normalized-final-${Date.now()}`;
  let notify: ((message: unknown) => void) | null = null;
  let status = "running";
  let entries = [
    {
      item: {
        type: "assistant_message",
        messageId: "previous-final",
        text: "\n\n---\n\nPrevious final response.",
      },
      turnId: "turn-1",
      seqEnd: 1,
    },
    {
      item: { type: "user_message", messageId: "new-user", text: "follow up" },
      turnId: "turn-2",
      seqEnd: 2,
    },
    {
      item: { type: "assistant_message", text: "Current progress." },
      turnId: "turn-2",
      seqEnd: 3,
    },
    {
      item: { type: "tool_call", status: "running" },
      turnId: "turn-2",
      seqEnd: 4,
    },
  ];
  const timeline = {
    subscribe(handler: (message: unknown) => void): () => void {
      notify = handler;
      return () => {};
    },
    async refetch() {
      return {
        entries,
        agent: { status },
        hasOlder: false,
      };
    },
  };

  const releaseIndex = retainTurnIndex(agentId, timeline, 0);
  const previous = mountTurnFinalFragment({
    agentId,
    sourceKey: "previous-visible-row",
    messageId: null,
    text: "Previous final response.",
    timestamp: 1,
    phase: "complete",
  });
  const current = mountTurnFinalFragment({
    agentId,
    sourceKey: "current-streaming-row",
    messageId: null,
    text: "Current progress.",
    timestamp: 2,
    phase: "streaming",
  });
  const internalRule = mountTurnFinalFragment({
    agentId,
    sourceKey: "internal-rule-row",
    messageId: null,
    text: "Previous final response.\n\n---\n\nDifferent content.",
    timestamp: 3,
    phase: "complete",
  });
  await new Promise<void>((resolve) => setImmediate(resolve));

  assert.equal(getTurnFinalCardPosition(agentId, "previous-visible-row"), "single");
  assert.equal(getTurnFinalCardText(agentId, "previous-visible-row"), "\n\n---\n\nPrevious final response.");
  assert.equal(getTurnFinalCardPosition(agentId, "current-streaming-row"), "none");
  assert.equal(getTurnFinalCardPosition(agentId, "internal-rule-row"), "none");

  status = "idle";
  entries = [
    ...entries.slice(0, 4),
    {
      item: {
        type: "assistant_message",
        messageId: "current-final",
        text: "\n\n---\n\nCurrent final response.",
      },
      turnId: "turn-2",
      seqEnd: 5,
    },
  ];
  current.update({
    messageId: null,
    text: "Current final response.",
    timestamp: 2,
    phase: "complete",
  });
  (notify as unknown as (message: unknown) => void)(undefined);
  await advance(t, 450);

  assert.equal(getTurnFinalCardPosition(agentId, "previous-visible-row"), "single");
  assert.equal(getTurnFinalCardPosition(agentId, "current-streaming-row"), "single");
  assert.equal(getTurnFinalCardText(agentId, "current-streaming-row"), "\n\n---\n\nCurrent final response.");

  internalRule.release();
  current.release();
  previous.release();
  releaseIndex();
});

test("a native fragment without an id matches a final hidden memory citation", async () => {
  const agentId = `native-hidden-memory-citation-${Date.now()}`;
  const visibleText = "Completed response.\n\n- `npm test`: passes.";
  const timelineText = `${visibleText}\n\n<oai-mem-citation>\n<citation_entries>\nMEMORY.md:43-43|note=[runtime lifecycle context]\n</citation_entries>\n<rollout_ids>\n01a0c817-5288-7160-af97-a566a2ad2e56\n</rollout_ids>\n</oai-mem-citation>`;
  const timeline = {
    subscribe(): () => void { return () => {}; },
    async refetch() {
      return {
        entries: [{
          item: { type: "assistant_message", text: timelineText },
          turnId: "turn-1",
          seqEnd: 1,
        }],
        agent: { status: "idle" },
        hasOlder: false,
      };
    },
  };

  const releaseIndex = retainTurnIndex(agentId, timeline, 0);
  const fragment = mountTurnFinalFragment({
    agentId,
    sourceKey: "visible-final-row",
    messageId: null,
    text: visibleText,
    timestamp: 1,
    // Codex can finish the turn without republishing the renderer row as complete.
    phase: "streaming",
  });
  await new Promise<void>((resolve) => setImmediate(resolve));

  assert.equal(getTurnFinalCardPosition(agentId, "visible-final-row"), "single");
  assert.equal(getTurnFinalCardText(agentId, "visible-final-row"), visibleText);

  fragment.release();
  releaseIndex();
});

test("a native fragment matches when an inline memory marker hides the remaining response", async () => {
  const agentId = `native-inline-memory-marker-${Date.now()}`;
  const visibleText = "Fixed. The timeline keeps the hidden block `";
  const timelineText = `${visibleText}<oai-mem-citation>\`.\n\nLater visible explanation.\n\n<oai-mem-citation>\n<citation_entries>\nMEMORY.md:43-43|note=[runtime lifecycle context]\n</citation_entries>\n<rollout_ids>\n01a0c817-5288-7160-af97-a566a2ad2e56\n</rollout_ids>\n</oai-mem-citation>`;
  const timeline = {
    subscribe(): () => void { return () => {}; },
    async refetch() {
      return {
        entries: [{
          item: { type: "assistant_message", text: timelineText },
          turnId: "turn-1",
          seqEnd: 1,
        }],
        agent: { status: "idle" },
        hasOlder: false,
      };
    },
  };

  const releaseIndex = retainTurnIndex(agentId, timeline, 0);
  const fragment = mountTurnFinalFragment({
    agentId,
    sourceKey: "truncated-visible-final-row",
    messageId: null,
    text: visibleText,
    timestamp: 1,
    phase: "streaming",
  });
  await new Promise<void>((resolve) => setImmediate(resolve));

  assert.equal(getTurnFinalCardPosition(agentId, "truncated-visible-final-row"), "single");
  assert.equal(getTurnFinalCardText(agentId, "truncated-visible-final-row"), visibleText);

  fragment.release();
  releaseIndex();
});

test("a live idle snapshot wins over an older timeline response", async () => {
  const agentId = `status-race-${Date.now()}`;
  type StatusPage = {
    entries: Array<{ item: { type: string; messageId: string; text: string }; turnId: string; seqEnd: number }>;
    agent: { status: string };
    hasOlder: boolean;
  };
  let resolveTimeline: ((page: StatusPage) => void) | null = null;
  const timeline = {
    subscribe(): () => void { return () => {}; },
    refetch() {
      return new Promise<StatusPage>((resolve) => { resolveTimeline = resolve; });
    },
  };

  const release = retainTurnIndex(agentId, timeline, 0);
  await new Promise<void>((resolve) => setImmediate(resolve));
  updateTurnAgentStatus(agentId, "idle");
  (resolveTimeline as unknown as (page: StatusPage) => void)({
    entries: [{
      item: { type: "assistant_message", messageId: "tail", text: "done" },
      turnId: "turn-1",
      seqEnd: 1,
    }],
    agent: { status: "running" },
    hasOlder: false,
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(isTurnFinalMessage(agentId, "tail"), true);
  release();
});

test("a closed snapshot reconciles a renderer-only final response once", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const agentId = `renderer-only-final-${Date.now()}`;
  let calls = 0;
  const timeline = {
    subscribe(): () => void { return () => {}; },
    async refetch() {
      calls += 1;
      if (calls === 1) {
        return {
          entries: [{
            item: { type: "assistant_message", messageId: "previous", text: "Previous response." },
            turnId: "turn-1",
            seqEnd: 1,
          }],
          agent: { status: "running" },
          hasOlder: false,
          startCursor: { epoch: "epoch-1", seq: 1 },
        };
      }
      return {
        entries: [
          {
            item: { type: "assistant_message", messageId: "previous", text: "Previous response." },
            turnId: "turn-1",
            seqEnd: 1,
          },
          {
            item: { type: "assistant_message", messageId: "current", text: "Current final response." },
            turnId: "turn-2",
            seqEnd: 2,
          },
        ],
        agent: { status: "idle" },
        hasOlder: false,
        startCursor: { epoch: "epoch-1", seq: 1 },
      };
    },
  };

  const releaseIndex = retainTurnIndex(agentId, timeline, 0);
  await new Promise<void>((resolve) => setImmediate(resolve));
  updateTurnAgentStatus(agentId, "running");
  const fragment = mountTurnFinalFragment({
    agentId,
    sourceKey: "renderer-only-response",
    messageId: "current",
    text: "Current final response.",
    timestamp: 2,
    // This is the observed Paseo path: the renderer never publishes complete.
    phase: "streaming",
  });

  assert.equal(getTurnFinalCardPosition(agentId, "renderer-only-response"), "none");
  updateTurnAgentStatus(agentId, "idle");
  await advance(t, 20);

  assert.equal(calls, 2, "closing the turn must reconcile the missed timeline tail exactly once");
  assert.equal(getTurnFinalCardPosition(agentId, "renderer-only-response"), "single");
  assert.equal(getTurnFinalCardText(agentId, "renderer-only-response"), "Current final response.");

  fragment.release();
  releaseIndex();
});

test("renderer updates after an early idle snapshot share one tail reconciliation", async () => {
  const agentId = `renderer-after-idle-${Date.now()}`;
  let calls = 0;
  let resolveReconciliation: ((page: {
    entries: Array<{
      item: { type: string; messageId: string; text: string };
      turnId: string;
      seqEnd: number;
    }>;
    agent: { status: string };
    hasOlder: false;
    startCursor: { epoch: string; seq: number };
  }) => void) | null = null;
  const timeline = {
    subscribe(): () => void { return () => {}; },
    refetch() {
      calls += 1;
      if (calls === 1) {
        return Promise.resolve({
          entries: [],
          agent: { status: "running" },
          hasOlder: false as const,
          startCursor: { epoch: "epoch-1", seq: 0 },
        });
      }
      return new Promise<{
        entries: Array<{
          item: { type: string; messageId: string; text: string };
          turnId: string;
          seqEnd: number;
        }>;
        agent: { status: string };
        hasOlder: false;
        startCursor: { epoch: string; seq: number };
      }>((resolve) => { resolveReconciliation = resolve; });
    },
  };

  const releaseIndex = retainTurnIndex(agentId, timeline, 0);
  await new Promise<void>((resolve) => setImmediate(resolve));
  updateTurnAgentStatus(agentId, "idle");
  const fragment = mountTurnFinalFragment({
    agentId,
    sourceKey: "late-renderer-response",
    messageId: "current",
    text: "Current",
    timestamp: 1,
    phase: "streaming",
  });
  fragment.update({
    messageId: "current",
    text: "Current final",
    timestamp: 1,
    phase: "streaming",
  });
  fragment.update({
    messageId: "current",
    text: "Current final response.",
    timestamp: 1,
    phase: "streaming",
  });

  assert.equal(calls, 2, "renderer chunks must share the in-flight reconciliation");
  (resolveReconciliation as unknown as (page: unknown) => void)({
    entries: [{
      item: { type: "assistant_message", messageId: "current", text: "Current final response." },
      turnId: "turn-1",
      seqEnd: 1,
    }],
    agent: { status: "idle" },
    hasOlder: false,
    startCursor: { epoch: "epoch-1", seq: 1 },
  });
  await new Promise<void>((resolve) => setImmediate(resolve));

  assert.equal(calls, 2);
  assert.equal(getTurnFinalCardPosition(agentId, "late-renderer-response"), "single");
  fragment.release();
  releaseIndex();
});

test("a timeline-backed live final does not trigger terminal reconciliation", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const agentId = `timeline-backed-final-${Date.now()}`;
  let notify: ((message: unknown) => void) | null = null;
  let calls = 0;
  const timeline = {
    subscribe(handler: (message: unknown) => void): () => void {
      notify = handler;
      return () => {};
    },
    async refetch() {
      calls += 1;
      return {
        entries: [],
        agent: { status: "running" },
        hasOlder: false,
        startCursor: { epoch: "epoch-1", seq: 0 },
      };
    },
  };

  const releaseIndex = retainTurnIndex(agentId, timeline, 0);
  await new Promise<void>((resolve) => setImmediate(resolve));
  const fragment = mountTurnFinalFragment({
    agentId,
    sourceKey: "timeline-backed-response",
    messageId: "current",
    text: "Current final response.",
    timestamp: 1,
    phase: "streaming",
  });
  (notify as unknown as (message: unknown) => void)({
    agentId,
    epoch: "epoch-1",
    seq: 1,
    event: {
      type: "timeline",
      turnId: "turn-1",
      item: { type: "assistant_message", messageId: "current", text: "Current final response." },
    },
  });
  updateTurnAgentStatus(agentId, "idle");
  await advance(t, 20);

  assert.equal(calls, 1, "the already indexed final must not refetch the tail");
  assert.equal(getTurnFinalCardPosition(agentId, "timeline-backed-response"), "single");
  fragment.release();
  releaseIndex();
});

test("a retained index performs no refetch after its last consumer releases", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const agentId = `inactive-index-${Date.now()}`;
  let calls = 0;
  let notify: (() => void) | null = null;
  const timeline = {
    subscribe(handler: (message: unknown) => void): () => void {
      notify = () => handler(undefined);
      return () => {};
    },
    async refetch() {
      calls += 1;
      return { entries: [], agent: { status: "idle" }, hasOlder: false };
    },
  };

  const release = retainTurnIndex(agentId, timeline, 2_000);
  await new Promise<void>((resolve) => setImmediate(resolve));
  release();
  (notify as unknown as () => void)();
  await advance(t, 450);
  assert.equal(calls, 1);
});

test("overlapping refresh requests are serialized and keep a trailing refresh", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const agentId = `serialized-refresh-${Date.now()}`;
  let notify: ((message: unknown) => void) | null = null;
  let active = 0;
  let maxActive = 0;
  const resolvers: Array<(page: {
    entries: Array<{ item: { type: string; messageId: string; text: string }; seqEnd: number }>;
    hasOlder: boolean;
  }) => void> = [];
  const timeline = {
    subscribe(handler: (message: unknown) => void): () => void {
      notify = handler;
      return () => {};
    },
    refetch() {
      active += 1;
      maxActive = Math.max(maxActive, active);
      return new Promise<{
        entries: Array<{ item: { type: string; messageId: string; text: string }; seqEnd: number }>;
        hasOlder: boolean;
      }>((resolve) => {
        resolvers.push((page) => {
          active -= 1;
          resolve(page);
        });
      });
    },
  };
  const release = retainTurnIndex(agentId, timeline);
  await new Promise<void>((resolve) => setImmediate(resolve));
  (notify as unknown as (message: unknown) => void)(undefined);
  await advance(t, 450);
  assert.equal(resolvers.length, 1);
  resolvers[0]({ entries: [], hasOlder: false });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(resolvers.length, 2);
  resolvers[1]({ entries: [], hasOlder: false });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(maxActive, 1);
  release();
});

test("timeline stream events update the tail without refetching the last 100 entries", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const agentId = `incremental-tail-${Date.now()}`;
  let notify: ((message: unknown) => void) | null = null;
  let calls = 0;
  const timeline = {
    subscribe(handler: (message: unknown) => void): () => void {
      notify = handler;
      return () => {};
    },
    async refetch() {
      calls += 1;
      return {
        entries: [{
          item: { type: "assistant_message", messageId: "tail", text: "start" },
          turnId: "turn-1",
          seqEnd: 1,
        }],
        agent: { status: "running" },
        hasOlder: false,
        startCursor: { epoch: "epoch-1", seq: 1 },
      };
    },
  };

  const release = retainTurnIndex(agentId, timeline, 0);
  await new Promise<void>((resolve) => setImmediate(resolve));
  for (let index = 0; index < 100; index += 1) {
    (notify as unknown as (message: unknown) => void)({
      agentId,
      epoch: "epoch-1",
      seq: 1,
      timestamp: new Date().toISOString(),
      event: {
        type: "timeline",
        provider: "codex",
        turnId: "turn-1",
        item: { type: "assistant_message", messageId: "tail", text: `stream ${index}` },
      },
    });
  }
  updateTurnAgentStatus(agentId, "idle");

  assert.equal(isTurnFinalText(agentId, "stream 99"), true);
  await advance(t, 450);
  assert.equal(calls, 1);
  release();
});

test("a stale bootstrap response cannot overwrite a newer timeline event", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const agentId = `incremental-bootstrap-race-${Date.now()}`;
  let notify: ((message: unknown) => void) | null = null;
  let calls = 0;
  let resolvePage: ((page: {
    entries: Array<{ item: { type: string; messageId: string; text: string }; turnId: string; seqEnd: number }>;
    agent: { status: string };
    hasOlder: false;
    startCursor: { epoch: string; seq: number };
  }) => void) | null = null;
  const timeline = {
    subscribe(handler: (message: unknown) => void): () => void {
      notify = handler;
      return () => {};
    },
    refetch() {
      calls += 1;
      return new Promise<{
        entries: Array<{ item: { type: string; messageId: string; text: string }; turnId: string; seqEnd: number }>;
        agent: { status: string };
        hasOlder: false;
        startCursor: { epoch: string; seq: number };
      }>((resolve) => { resolvePage = resolve; });
    },
  };

  const release = retainTurnIndex(agentId, timeline, 0);
  (notify as unknown as (message: unknown) => void)({
    agentId,
    epoch: "epoch-1",
    seq: 1,
    event: {
      type: "timeline",
      provider: "codex",
      turnId: "turn-1",
      item: { type: "assistant_message", messageId: "tail", text: "new " },
    },
  });
  (resolvePage as unknown as (page: unknown) => void)({
    entries: [{
      item: { type: "assistant_message", messageId: "tail", text: "stale page" },
      turnId: "turn-1",
      seqEnd: 1,
    }],
    agent: { status: "running" },
    hasOlder: false,
    startCursor: { epoch: "epoch-1", seq: 1 },
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  (notify as unknown as (message: unknown) => void)({
    agentId,
    epoch: "epoch-1",
    seq: 2,
    event: {
      type: "timeline",
      provider: "codex",
      turnId: "turn-1",
      item: { type: "assistant_message", messageId: "tail", text: "event" },
    },
  });
  await advance(t, 10);
  updateTurnAgentStatus(agentId, "idle");

  assert.equal(calls, 1, "the preserved event sequence must prevent a redundant gap refetch");
  assert.equal(isTurnFinalText(agentId, "new event"), true);
  assert.equal(isTurnFinalText(agentId, "stale page"), false);
  release();
});

test("a closed canonical snapshot replaces an incomplete live overlay for the final card", async () => {
  const agentId = `closed-snapshot-live-overlay-${Date.now()}`;
  let notify: ((message: unknown) => void) | null = null;
  let resolvePage: ((page: {
    entries: Array<{
      item: { type: string; messageId: string; text: string };
      turnId: string;
      seqStart: number;
      seqEnd: number;
    }>;
    agent: { status: string };
    hasOlder: false;
    startCursor: { epoch: string; seq: number };
  }) => void) | null = null;
  const timeline = {
    subscribe(handler: (message: unknown) => void): () => void {
      notify = handler;
      return () => {};
    },
    refetch() {
      return new Promise<{
        entries: Array<{
          item: { type: string; messageId: string; text: string };
          turnId: string;
          seqStart: number;
          seqEnd: number;
        }>;
        agent: { status: string };
        hasOlder: false;
        startCursor: { epoch: string; seq: number };
      }>((resolve) => { resolvePage = resolve; });
    },
  };

  const release = retainTurnIndex(agentId, timeline, 0);
  const fragment = mountTurnFinalFragment({
    agentId,
    sourceKey: "rendered-final",
    messageId: "final-message",
    text: "Complete final response.",
    timestamp: 1,
    phase: "complete",
  });
  const emit = (seq: number, text: string) =>
    (notify as unknown as (message: unknown) => void)({
      agentId,
      epoch: "epoch-1",
      seq,
      event: {
        type: "timeline",
        provider: "codex",
        turnId: "turn-1",
        item: { type: "assistant_message", messageId: "final-message", text },
      },
    });
  emit(1, "Complete ");
  emit(2, "final");
  (resolvePage as unknown as (page: unknown) => void)({
    entries: [{
      item: {
        type: "assistant_message",
        messageId: "final-message",
        text: "Complete final response.",
      },
      turnId: "turn-1",
      seqStart: 1,
      seqEnd: 2,
    }],
    agent: { status: "idle" },
    hasOlder: false,
    startCursor: { epoch: "epoch-1", seq: 1 },
  });
  await new Promise<void>((resolve) => setImmediate(resolve));

  assert.equal(getTurnFinalCardPosition(agentId, "rendered-final"), "single");
  assert.equal(getTurnFinalCardText(agentId, "rendered-final"), "Complete final response.");
  fragment.release();
  release();
});

test("a live continuation received during bootstrap joins its fetched prefix", async () => {
  const agentId = `incremental-bootstrap-fragment-${Date.now()}`;
  let notify: ((message: unknown) => void) | null = null;
  let resolvePage: ((page: {
    entries: Array<{ item: { type: string; messageId: string; text: string }; turnId: string; seqEnd: number }>;
    agent: { status: string };
    hasOlder: false;
    startCursor: { epoch: string; seq: number };
  }) => void) | null = null;
  const timeline = {
    subscribe(handler: (message: unknown) => void): () => void {
      notify = handler;
      return () => {};
    },
    refetch() {
      return new Promise<{
        entries: Array<{ item: { type: string; messageId: string; text: string }; turnId: string; seqEnd: number }>;
        agent: { status: string };
        hasOlder: false;
        startCursor: { epoch: string; seq: number };
      }>((resolve) => { resolvePage = resolve; });
    },
  };
  const release = retainTurnIndex(agentId, timeline, 0);
  const fragment = mountTurnFinalFragment({
    agentId,
    sourceKey: "bootstrap-fragment-response",
    messageId: "assistant-1",
    text: "Hello world",
    timestamp: 1,
    phase: "complete",
  });
  (notify as unknown as (message: unknown) => void)({
    agentId,
    epoch: "epoch-1",
    seq: 2,
    event: {
      type: "timeline",
      provider: "codex",
      turnId: "turn-1",
      item: { type: "assistant_message", messageId: "assistant-1", text: "world" },
    },
  });
  (resolvePage as unknown as (page: unknown) => void)({
    entries: [{
      item: { type: "assistant_message", messageId: "assistant-1", text: "Hello " },
      turnId: "turn-1",
      seqEnd: 1,
    }],
    agent: { status: "running" },
    hasOlder: false,
    startCursor: { epoch: "epoch-1", seq: 1 },
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  (notify as unknown as (message: unknown) => void)({
    agentId,
    event: { type: "turn_completed", provider: "codex", turnId: "turn-1" },
  });

  assert.equal(getTurnFinalCardPosition(agentId, "bootstrap-fragment-response"), "single");
  assert.equal(getTurnFinalCardText(agentId, "bootstrap-fragment-response"), "Hello world");
  fragment.release();
  release();
});

test("live spacing follows the last delta and updates when the next prompt arrives without a new final", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const scope = turnFinalScopeKey("host", "agent");
  let emit!: (event: unknown) => void;
  let reads = 0;
  const release = retainTurnIndex(scope, {
    subscribe(callback) { emit = callback; return () => {}; },
    async refetch() { reads++; return { entries: [], agent: { status: "idle" }, hasOlder: false }; },
  }, 0);
  await advance(t, 0);
  const edge = (time: number) => turnCardActivity(scope, timelineCardKey("reply", null, time)!);
  const append = (seq: number, turnId: string, item: object) =>
    emit({ seq, timestamp: new Date(seq).toISOString(), event: { type: "timeline", turnId, item } });
  append(1, "one", { type: "assistant_message", text: "Hello" });
  append(2, "one", { type: "assistant_message", text: " world" });
  emit({ event: { type: "turn_completed" } });
  assert.equal(edge(2), null);
  const version = turnIndexVersion(scope);
  const updates: unknown[] = [];
  const unsubscribe = subscribeTurnIndex(scope, () => updates.push(edge(2)));
  append(3, "two", { type: "tool_call", callId: "delivery", status: "completed", agentMessage: { event: "message" } });
  await advance(t, 50);
  assert.deepEqual(updates, ["below"]);
  assert.equal(edge(1), null);
  assert.equal(turnIndexVersion(scope), version);
  assert.equal(reads, 1);
  emit({ event: { type: "rewind" } });
  assert.equal(edge(2), null);
  unsubscribe();
  release();
});

test("agent notifications and messages split visual replies even when the provider keeps one turn", async () => {
  const reply = (messageId: string) => ({ type: "assistant_message", messageId, text: messageId });
  const peer = (callId: string) => ({
    type: "tool_call", name: "agent_message", callId, status: "completed", agentMessage: { event: "message" },
  });
  const work = { type: "tool_call", name: "shell", status: "completed" };
  for (const [scope, trigger, steered] of [
    ["separate", { name: "agent_finished" }, false],
    ["steered", { name: "agent_finished" }, true],
    ["legacy", { name: "agent_message", agentMessage: { event: "finished" } }, true],
  ] as const) {
    const notice = { type: "tool_call", callId: "done", status: "completed", ...trigger };
    const turns = steered ? ["a", "b", "b", "b", "b", "b"] : ["a", "b", "b", "c", "c", "d"];
    const entries = [reply("one"), notice, reply("two"), peer("a"), work, peer("b")].map((item, index) => ({
      item, seqEnd: index + 1, turnId: turns[index],
    }));
    const release = retainTurnIndex(scope, {
      subscribe: () => () => {},
      refetch: async () => ({ agent: { status: "idle" }, entries }),
    }, 0);
    await new Promise<void>(resolve => setImmediate(resolve));
    const edge = (kind: "reply" | "peer", id: string) => turnCardActivity(scope, timelineCardKey(kind, id, 0)!);
    assert.deepEqual([
      edge("reply", "one"), edge("peer", "done"), edge("reply", "two"), edge("peer", "a"), edge("peer", "b"),
    ], ["below", null, "both", "both", "above"], scope);
    assert.equal(isTurnFinalMessage(scope, "two"), !steered, "spacing must not promote a progress note");
    release();
  }
});

test("only a real response or tool footer closes the gap before another prompt", async () => {
  const tool = { type: "tool_call", status: "completed", name: "shell" };
  const question = { type: "user_message", messageId: "q", text: "Question" };
  for (const [scope, previous, expected] of [
    ["tool", tool, "above"],
    ["failed", { ...tool, status: "failed" }, "above"],
    ["running", { ...tool, status: "running" }, null],
    ["separator", { type: "assistant_message", text: "---", messageId: "divider" }, null],
    ["adjacent", { ...tool, name: "agent_message", agentMessage: { event: "message" } }, null],
    ["notification", { ...tool, name: "agent_finished" }, null],
    ["heartbeat", { ...tool, name: "heartbeat" }, null],
    ["gap", tool, null],
    ["unknown", tool, null],
  ] as const) {
    const entries = [
      { item: previous, seqEnd: 1, turnId: scope === "unknown" ? undefined : "t" },
      { item: question, seqEnd: scope === "gap" ? 3 : 2, turnId: "t" },
    ];
    const release = retainTurnIndex(scope, {
      subscribe: () => () => {},
      refetch: async () => ({ agent: { status: "idle" }, entries }),
    }, 0);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(turnCardActivity(scope, timelineCardKey("user", "q", 0)!), expected, scope);
    release();
  }
});

test("work folded behind progress notes keeps both gutters without crossing a missing row", async () => {
  const prompt = { type: "user_message", messageId: "q" };
  const progress = { type: "assistant_message", messageId: "update", text: "Checking" };
  const thought = { type: "reasoning", text: "Working" };
  const tool = { type: "tool_call", callId: "run", status: "completed" };
  const reply = { type: "assistant_message", messageId: "a", text: "Done" };
  for (const [scope, middle, expected] of [
    ["thinking", [thought], ["below", "above"]],
    ["progress", [progress, tool], ["below", "above"]],
    ["both", [progress, thought, tool, thought], ["below", "above"]],
    ["gap", [progress, null, tool], [null, "above"]],
    ["notice", [progress, { type: "notification" }, tool], [null, "above"]],
    ["no activity", [progress], [null, null]],
  ] as const) {
    const entries = [prompt, ...middle, reply].flatMap((item, index) =>
      item ? [{ seqEnd: index + 1, turnId: "t", item }] : []);
    const release = retainTurnIndex(scope, {
      subscribe() { return () => {}; },
      async refetch() { return { agent: { status: "idle" }, entries }; },
    }, 0);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual([
      turnCardActivity(scope, timelineCardKey("user", "q", 0)!),
      turnCardActivity(scope, timelineCardKey("reply", "a", 0)!),
    ], expected, scope);
    assert.equal(turnCardActivity(scope, timelineCardKey("reply", "update", 0)!), null);
    assert.equal(isTurnFinalText(scope, "Done"), true);
    release();
  }
});

test("reasoning deltas take one space in the live tail and never replace the final reply", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let emit!: (message: unknown) => void;
  const scope = "thoughts";
  const release = retainTurnIndex(scope, {
    subscribe(callback) { emit = callback; return () => {}; },
    async refetch() { return { entries: [], agent: { status: "running" }, hasOlder: false }; },
  }, 0);
  await advance(t, 0);
  const append = (seq: number, item: object) => emit({ seq, event: { type: "timeline", turnId: "t", item } });
  append(1, { type: "user_message", messageId: "q" });
  for (let seq = 2; seq <= 250; seq++) append(seq, { type: "reasoning", text: "x" });
  append(251, { type: "assistant_message", messageId: "a", text: "Done" });
  append(252, { type: "reasoning", text: "y" });
  emit({ event: { type: "turn_completed" } });
  assert.equal(turnCardActivity(scope, timelineCardKey("user", "q", 0)!), "below");
  assert.equal(turnCardActivity(scope, timelineCardKey("reply", "a", 0)!), "above");
  assert.equal(isTurnFinalText(scope, "Done"), true);
  assert.equal(turnIndexDiagnostics(scope).tailEntries, 4);
  release();
});

test("streaming a reply with no ID does not notify spacing readers on every timestamp change", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const scope = turnFinalScopeKey("host", "stream");
  let emit!: (event: unknown) => void;
  const release = retainTurnIndex(scope, {
    subscribe(callback) { emit = callback; return () => {}; },
    async refetch() {
      return { agent: { status: "running" }, entries: [
        { item: { type: "user_message", messageId: "q" }, turnId: "a", seqEnd: 1 },
        { item: { type: "tool_call", callId: "tool" }, turnId: "a", seqEnd: 2 },
      ] };
    },
  }, 0);
  await advance(t, 0);
  assert.equal(turnCardActivity(scope, timelineCardKey("user", "q", 0)!), "below");
  let notifications = 0;
  const unsubscribe = subscribeTurnIndex(scope, () => notifications++);
  for (let seq = 3; seq <= 10; seq++) {
    emit({ seq, timestamp: new Date(seq).toISOString(),
      event: { type: "timeline", turnId: "a", item: { type: "assistant_message", text: "x" } } });
    t.mock.timers.tick(50);
  }
  assert.equal(notifications, 0);
  emit({ event: { type: "turn_completed" } });
  assert.equal(notifications, 1);
  assert.equal(turnCardActivity(scope, timelineCardKey("reply", null, 10)!), "above");
  unsubscribe();
  release();
});

test("incremental timeline bursts coalesce final-index publications", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const agentId = `incremental-coalescing-${Date.now()}`;
  let notify: ((message: unknown) => void) | null = null;
  const timeline = {
    subscribe(handler: (message: unknown) => void): () => void {
      notify = handler;
      return () => {};
    },
    async refetch() {
      return {
        entries: [{
          item: { type: "assistant_message", messageId: "tail", text: "start" },
          turnId: "turn-1",
          seqEnd: 1,
        }],
        agent: { status: "idle" },
        hasOlder: false,
        startCursor: { epoch: "epoch-1", seq: 1 },
      };
    },
  };
  const release = retainTurnIndex(agentId, timeline, 0);
  await new Promise<void>((resolve) => setImmediate(resolve));
  let publications = 0;
  const unsubscribe = subscribeTurnIndex(agentId, () => { publications += 1; });

  for (let index = 0; index < 100; index += 1) {
    (notify as unknown as (message: unknown) => void)({
      agentId,
      epoch: "epoch-1",
      seq: 1,
      event: {
        type: "timeline",
        provider: "codex",
        turnId: "turn-1",
        item: { type: "assistant_message", messageId: "tail", text: `stream ${index}` },
      },
    });
  }

  assert.equal(publications, 0);
  context.mock.timers.tick(50);
  assert.equal(publications, 1);
  assert.equal(isTurnFinalText(agentId, "stream 99"), true);
  unsubscribe();
  release();
});

test("incremental timeline storage remains bounded across long turns", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const agentId = `incremental-bounds-${Date.now()}`;
  let notify: ((message: unknown) => void) | null = null;
  let calls = 0;
  const timeline = {
    subscribe(handler: (message: unknown) => void): () => void {
      notify = handler;
      return () => {};
    },
    async refetch() {
      calls += 1;
      return {
        entries: [{
          item: { type: "user_message", messageId: "user-1", text: "start" },
          turnId: "turn-1",
          seqEnd: 1,
        }],
        agent: { status: "running" },
        hasOlder: false,
        startCursor: { epoch: "epoch-1", seq: 1 },
      };
    },
  };
  const release = retainTurnIndex(agentId, timeline, 0);
  await new Promise<void>((resolve) => setImmediate(resolve));

  const minimum = context.mock.method(Math, "min");
  for (let seq = 2; seq <= 251; seq += 1) {
    (notify as unknown as (message: unknown) => void)({
      agentId,
      epoch: "epoch-1",
      seq,
      event: {
        type: "timeline",
        provider: "codex",
        turnId: `turn-${seq}`,
        item: { type: "user_message", messageId: `user-${seq}`, text: `message ${seq}` },
      },
    });
  }
  minimum.mock.restore();
  context.mock.timers.tick(50);

  assert.ok(minimum.mock.callCount() < 500, "rescanned every projected row for each new message");
  assert.deepEqual(turnIndexDiagnostics(agentId), { tailEntries: 100, liveEntries: 100 });
  assert.equal(calls, 1);
  release();
});

test("live frames leave older replies alone until their source is replaced", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const scope = "live-frames";
  const first = "First\r\n---\r\nbody\r\n<oai-mem-citation>old</oai-mem-citation>";
  let emit!: (message: unknown) => void;
  const release = retainTurnIndex(scope, {
    subscribe(handler) { emit = handler; return () => {}; },
    async refetch() { return {
      entries: [photo("a", 1, "old", first), photo("b", 2, "live", "writing")],
      hasOlder: false, agent: { status: "running" },
    }; },
  }, 0);
  t.after(release);
  await settle();
  assert.ok(isTurnFinalText(scope, "First\n---\nbody"));
  const send = (seq: number, turnId: string, messageId: string, text: string) => {
    emit({ seq, epoch: "live", event: { type: "timeline", turnId,
      item: { type: "assistant_message", messageId, text },
    } });
    t.mock.timers.tick(50);
  };
  const scan = t.mock.method(String.prototype, "lastIndexOf");
  for (let seq = 3; seq <= 8; seq++) send(seq, "live", "b", "!");
  scan.mock.restore();
  assert.equal(scan.mock.calls.filter(call => call.arguments[0] === "</oai-mem-citation>").length, 0);

  send(1, "old", "a", "---\r\nEdited\r\n***");
  assert.equal(isTurnFinalText(scope, "First\n---\nbody"), false);
  assert.ok(isTurnFinalText(scope, "Edited"));
  emit({ event: { type: "turn_completed", turnId: "live" } });
  assert.ok(isTurnFinalText(scope, "writing!!!!!!"));
});

test("ordered deltas roll the replay window without searching every stored sequence", async t => {
  const scope = "ordered-replay";
  let emit!: (message: unknown) => void;
  const release = retainTurnIndex(scope, {
    subscribe(handler) { emit = handler; return () => {}; },
    async refetch() { return { entries: [], hasOlder: false, agent: { status: "running" } }; },
  }, 0);
  t.after(release);
  await settle();
  const minimum = t.mock.method(Math, "min");
  for (let seq = 1; seq <= 120; seq++) {
    emit({ seq, epoch: "live", event: { type: "timeline", turnId: "turn",
      item: { type: "assistant_message", messageId: "answer", text: "x" },
    } });
  }
  minimum.mock.restore();
  assert.ok(minimum.mock.callCount() <= 120, "scanned the entire window on eviction");
  emit({ event: { type: "turn_completed", turnId: "turn" } });
  assert.deepEqual(turnIndexDiagnostics(scope), { tailEntries: 1, liveEntries: 100 });
  assert.ok(isTurnFinalText(scope, "x".repeat(120)));
});

test("a late arrival during bootstrap evicts the lowest sequence, even if it arrived last", async t => {
  const scope = "out-of-order-replay";
  let emit!: (message: unknown) => void;
  const release = retainTurnIndex(scope, {
    subscribe(handler) { emit = handler; return () => {}; },
    async refetch() { return { entries: [], hasOlder: false, agent: { status: "running" } }; },
  }, 0);
  t.after(release);
  const send = (seq: number, text: string) => emit({ seq, epoch: "live", event: {
    type: "timeline", turnId: "turn-" + seq, item: { type: "assistant_message", messageId: "m" + seq, text },
  } });
  for (let seq = 2; seq <= 101; seq++) send(seq, "row " + seq);
  send(2, "edited");
  send(1, "late");
  await settle();
  assert.deepEqual(turnIndexDiagnostics(scope), { tailEntries: 100, liveEntries: 100 });
  assert.ok(isTurnFinalText(scope, "edited"));
  assert.equal(isTurnFinalText(scope, "late"), false);
  assert.equal(isTurnFinalText(scope, "row 2"), false);

  // An integer successor is not necessarily the next retained key.
  send(3.5, "between");
  send(102, "new");
  send(103, "newest");
  emit({ event: { type: "turn_completed", turnId: "turn-103" } });
  assert.equal(isTurnFinalText(scope, "between"), false);
  assert.ok(isTurnFinalText(scope, "row 4"));
});

test("bootstrap overlap keeps evicted tail history demand-loadable", async () => {
  const agentId = `incremental-bootstrap-cursor-${Date.now()}`;
  type TestPage = {
    entries: Array<{
      item: { type: string; messageId: string; text: string };
      turnId: string;
      seqEnd: number;
    }>;
    agent: { status: string };
    hasOlder: boolean;
    startCursor: { epoch: string; seq: number } | null;
  };
  let notify: ((message: unknown) => void) | null = null;
  let resolveTail: ((page: TestPage) => void) | null = null;
  const beforeCursors: Array<{ epoch: string; seq: number } | undefined> = [];
  const timeline = {
    subscribe(handler: (message: unknown) => void): () => void {
      notify = handler;
      return () => {};
    },
    refetch(options?: { direction?: string; cursor?: { epoch: string; seq: number } }) {
      if (options?.direction === "before") {
        beforeCursors.push(options.cursor);
        return Promise.resolve({
          entries: [{
            item: { type: "assistant_message", messageId: "oldest", text: "oldest response" },
            turnId: "turn-1",
            seqEnd: 1,
          }],
          agent: { status: "running" },
          hasOlder: false,
          startCursor: null,
        });
      }
      return new Promise<TestPage>((resolve) => { resolveTail = resolve; });
    },
  };
  const release = retainTurnIndex(agentId, timeline, 0);
  (notify as unknown as (message: unknown) => void)({
    agentId,
    epoch: "epoch-1",
    seq: 101,
    event: {
      type: "timeline",
      provider: "codex",
      turnId: "turn-101",
      item: { type: "assistant_message", messageId: "newest", text: "newest response" },
    },
  });
  (resolveTail as unknown as (page: TestPage) => void)({
    entries: Array.from({ length: 100 }, (_, index) => ({
      item: {
        type: "assistant_message",
        messageId: index === 0 ? "oldest" : `message-${index + 1}`,
        text: index === 0 ? "oldest response" : `response ${index + 1}`,
      },
      turnId: `turn-${index + 1}`,
      seqEnd: index + 1,
    })),
    agent: { status: "running" },
    hasOlder: false,
    startCursor: { epoch: "epoch-1", seq: 1 },
  });
  await new Promise<void>((resolve) => setImmediate(resolve));

  const releaseFragment = retainTurnFinalFragment({
    agentId,
    sourceKey: "evicted-oldest",
    messageId: "oldest",
    text: "oldest response",
    timestamp: 1,
    phase: "complete",
  });
  await new Promise<void>((resolve) => setImmediate(resolve));

  assert.deepEqual(beforeCursors, [{ epoch: "epoch-1", seq: 2 }]);
  releaseFragment();
  release();
});

test("terminal and non-timeline stream events do not refetch history", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const agentId = `incremental-terminal-${Date.now()}`;
  let notify: ((message: unknown) => void) | null = null;
  let calls = 0;
  const timeline = {
    subscribe(handler: (message: unknown) => void): () => void {
      notify = handler;
      return () => {};
    },
    async refetch() {
      calls += 1;
      return {
        entries: [{
          item: { type: "assistant_message", messageId: "tail", text: "done" },
          turnId: "turn-1",
          seqEnd: 1,
        }],
        agent: { status: "running" },
        hasOlder: false,
        startCursor: { epoch: "epoch-1", seq: 1 },
      };
    },
  };

  const release = retainTurnIndex(agentId, timeline, 0);
  await new Promise<void>((resolve) => setImmediate(resolve));
  (notify as unknown as (message: unknown) => void)({
    agentId,
    epoch: "epoch-1",
    event: { type: "permission_requested", provider: "codex" },
  });
  (notify as unknown as (message: unknown) => void)({
    agentId,
    epoch: "epoch-1",
    event: { type: "turn_completed", provider: "codex", turnId: "turn-1" },
  });

  assert.equal(isTurnFinalMessage(agentId, "tail"), true);
  await advance(t, 450);
  assert.equal(calls, 1);
  release();
});

test("turn_started keeps an incrementally streamed tail provisional until completion", async () => {
  const agentId = `incremental-running-status-${Date.now()}`;
  let notify: ((message: unknown) => void) | null = null;
  let calls = 0;
  const timeline = {
    subscribe(handler: (message: unknown) => void): () => void {
      notify = handler;
      return () => {};
    },
    async refetch() {
      calls += 1;
      return {
        entries: [{
          item: { type: "assistant_message", messageId: "previous", text: "previous" },
          turnId: "turn-1",
          seqEnd: 1,
        }],
        agent: { status: "idle" },
        hasOlder: false,
        startCursor: { epoch: "epoch-1", seq: 1 },
      };
    },
  };
  const emit = (message: unknown) =>
    (notify as unknown as (message: unknown) => void)(message);

  const release = retainTurnIndex(agentId, timeline, 0);
  await new Promise<void>((resolve) => setImmediate(resolve));
  emit({ agentId, event: { type: "turn_started", provider: "codex", turnId: "turn-2" } });
  emit({
    agentId,
    epoch: "epoch-1",
    seq: 2,
    event: {
      type: "timeline",
      provider: "codex",
      turnId: "turn-2",
      item: { type: "assistant_message", messageId: "streaming", text: "still growing" },
    },
  });

  assert.equal(isTurnFinalMessage(agentId, "previous"), true);
  assert.equal(isTurnFinalMessage(agentId, "streaming"), false);
  emit({ agentId, event: { type: "turn_completed", provider: "codex", turnId: "turn-2" } });
  assert.equal(isTurnFinalMessage(agentId, "streaming"), true);
  assert.equal(calls, 1);
  release();
});

test("a completed renderer reconciles a missed running-to-idle snapshot transition", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const agentId = `missed-status-transition-${Date.now()}`;
  let notify: ((message: unknown) => void) | null = null;
  let calls = 0;
  const initialEntries = [
    {
      item: { type: "user_message", messageId: "user-1", text: "commit and push" },
      turnId: "turn-1",
      seqStart: 1,
      seqEnd: 1,
    },
    {
      item: { type: "assistant_message", messageId: "progress-1", text: "Checking the diff." },
      turnId: "turn-1",
      seqStart: 2,
      seqEnd: 4,
    },
    {
      item: { type: "tool_call", status: "completed" },
      turnId: "turn-1",
      seqStart: 5,
      seqEnd: 6,
    },
    {
      item: { type: "assistant_message", messageId: "progress-2", text: "Publishing now." },
      turnId: "turn-1",
      seqStart: 7,
      seqEnd: 9,
    },
    {
      item: { type: "tool_call", status: "completed" },
      turnId: "turn-1",
      seqStart: 10,
      seqEnd: 11,
    },
  ];
  const finalEntry = {
    item: {
      type: "assistant_message",
      messageId: "assistant-1",
      text: "\n\n---\n\nCommit and push completed.",
    },
    turnId: "turn-1",
    seqStart: 12,
    seqEnd: 20,
  };
  const timeline = {
    subscribe(handler: (message: unknown) => void): () => void {
      notify = handler;
      return () => {};
    },
    async refetch() {
      calls += 1;
      return {
        entries: calls === 1 ? initialEntries : [...initialEntries, finalEntry],
        // React can observe idle both before and after a short turn without
        // ever publishing the intermediate running snapshot to this renderer.
        agent: { status: "idle" },
        hasOlder: false,
        startCursor: { epoch: "epoch-1", seq: 1 },
      };
    },
  };
  const emit = (message: unknown) =>
    (notify as unknown as (message: unknown) => void)(message);

  const release = retainTurnIndex(agentId, timeline, 0);
  await new Promise<void>((resolve) => setImmediate(resolve));
  emit({ agentId, event: { type: "turn_started", provider: "codex", turnId: "turn-1" } });
  emit({
    agentId,
    epoch: "epoch-1",
    seq: 12,
    event: {
      type: "timeline",
      provider: "codex",
      turnId: "turn-1",
      item: finalEntry.item,
    },
  });
  const fragment = mountTurnFinalFragment({
    agentId,
    sourceKey: "rendered-final",
    messageId: "assistant-1",
    text: "Commit and push completed.",
    timestamp: 1,
    phase: "complete",
  });
  await advance(t, 20);

  assert.equal(calls, 2);
  assert.equal(getTurnFinalCardPosition(agentId, "rendered-final"), "single");
  assert.equal(getTurnFinalCardText(agentId, "rendered-final"), "\n\n---\n\nCommit and push completed.");
  fragment.release();
  release();
});

test("a closed response started before turn_started cannot finalize the active turn", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const agentId = `stale-closed-status-${Date.now()}`;
  let notify: ((message: unknown) => void) | null = null;
  let calls = 0;
  let resolveBootstrap: ((page: {
    entries: Array<{
      item: { type: string; messageId: string; text: string };
      turnId: string;
      seqStart: number;
      seqEnd: number;
    }>;
    agent: { status: string };
    hasOlder: false;
    startCursor: { epoch: string; seq: number };
  }) => void) | null = null;
  const finalEntry = {
    item: { type: "assistant_message", messageId: "assistant-1", text: "Still running." },
    turnId: "turn-1",
    seqStart: 1,
    seqEnd: 1,
  };
  const timeline = {
    subscribe(handler: (message: unknown) => void): () => void {
      notify = handler;
      return () => {};
    },
    refetch() {
      calls += 1;
      if (calls === 1) {
        return new Promise<{
          entries: Array<typeof finalEntry>;
          agent: { status: string };
          hasOlder: false;
          startCursor: { epoch: string; seq: number };
        }>((resolve) => { resolveBootstrap = resolve; });
      }
      return Promise.resolve({
        entries: [finalEntry],
        agent: { status: "running" },
        hasOlder: false as const,
        startCursor: { epoch: "epoch-1", seq: 1 },
      });
    },
  };
  const emit = (message: unknown) =>
    (notify as unknown as (message: unknown) => void)(message);

  const release = retainTurnIndex(agentId, timeline, 0);
  emit({ agentId, event: { type: "turn_started", provider: "codex", turnId: "turn-1" } });
  emit({
    agentId,
    epoch: "epoch-1",
    seq: 1,
    event: { type: "timeline", provider: "codex", turnId: "turn-1", item: finalEntry.item },
  });
  const fragment = mountTurnFinalFragment({
    agentId,
    sourceKey: "rendered-final",
    messageId: "assistant-1",
    text: "Still running.",
    timestamp: 1,
    phase: "complete",
  });
  (resolveBootstrap as unknown as (page: unknown) => void)({
    entries: [finalEntry],
    agent: { status: "idle" },
    hasOlder: false,
    startCursor: { epoch: "epoch-1", seq: 1 },
  });
  await advance(t, 20);

  assert.equal(calls, 2);
  assert.equal(getTurnFinalCardPosition(agentId, "rendered-final"), "none");
  emit({ agentId, event: { type: "turn_completed", provider: "codex", turnId: "turn-1" } });
  assert.equal(getTurnFinalCardPosition(agentId, "rendered-final"), "single");
  fragment.release();
  release();
});

test("fragmented assistant timeline events form the completed final card", async () => {
  const agentId = `incremental-fragmented-assistant-${Date.now()}`;
  let notify: ((message: unknown) => void) | null = null;
  const timeline = {
    subscribe(handler: (message: unknown) => void): () => void {
      notify = handler;
      return () => {};
    },
    async refetch() {
      return {
        entries: [{
          item: { type: "user_message", messageId: "user-1", text: "question" },
          turnId: "turn-1",
          seqEnd: 1,
        }],
        agent: { status: "running" },
        hasOlder: false,
        startCursor: { epoch: "epoch-1", seq: 1 },
      };
    },
  };
  const emit = (message: unknown) =>
    (notify as unknown as (message: unknown) => void)(message);
  const release = retainTurnIndex(agentId, timeline, 0);
  await new Promise<void>((resolve) => setImmediate(resolve));
  const fragment = mountTurnFinalFragment({
    agentId,
    sourceKey: "rendered-response",
    messageId: "assistant-1",
    text: "The first part.",
    timestamp: 1,
    phase: "complete",
  });

  emit({ agentId, event: { type: "turn_started", provider: "codex", turnId: "turn-1" } });
  emit({
    agentId,
    epoch: "epoch-1",
    seq: 2,
    event: {
      type: "timeline",
      provider: "codex",
      turnId: "turn-1",
      item: { type: "assistant_message", messageId: "assistant-1", text: "The first " },
    },
  });
  emit({
    agentId,
    epoch: "epoch-1",
    seq: 3,
    event: {
      type: "timeline",
      provider: "codex",
      turnId: "turn-1",
      item: { type: "assistant_message", messageId: "assistant-1", text: "part." },
    },
  });
  emit({ agentId, event: { type: "turn_completed", provider: "codex", turnId: "turn-1" } });

  assert.equal(getTurnFinalCardPosition(agentId, "rendered-response"), "single");
  assert.equal(getTurnFinalCardText(agentId, "rendered-response"), "The first part.");
  fragment.release();
  release();
});

test("fragmented final text preserves whitespace and does not cross tool boundaries", async () => {
  const agentId = `incremental-fragments-after-tool-${Date.now()}`;
  let notify: ((message: unknown) => void) | null = null;
  const timeline = {
    subscribe(handler: (message: unknown) => void): () => void {
      notify = handler;
      return () => {};
    },
    async refetch() {
      return {
        entries: [{
          item: { type: "user_message", messageId: "user-1", text: "question" },
          turnId: "turn-1",
          seqEnd: 1,
        }],
        agent: { status: "running" },
        hasOlder: false,
        startCursor: { epoch: "epoch-1", seq: 1 },
      };
    },
  };
  const emitTimeline = (seq: number, item: Record<string, unknown>) =>
    (notify as unknown as (message: unknown) => void)({
      agentId,
      epoch: "epoch-1",
      seq,
      event: { type: "timeline", provider: "codex", turnId: "turn-1", item },
    });
  const release = retainTurnIndex(agentId, timeline, 0);
  await new Promise<void>((resolve) => setImmediate(resolve));
  const fragment = mountTurnFinalFragment({
    agentId,
    sourceKey: "rendered-final-response",
    messageId: null,
    text: "Final answer\n\nDone.",
    timestamp: 1,
    phase: "complete",
  });

  emitTimeline(2, { type: "assistant_message", text: "Working " });
  emitTimeline(3, { type: "assistant_message", text: "now" });
  emitTimeline(4, { type: "tool_call", status: "completed" });
  emitTimeline(5, { type: "assistant_message", text: "Final answer" });
  emitTimeline(6, { type: "assistant_message", text: "\n\n" });
  emitTimeline(7, { type: "assistant_message", text: "Done." });
  (notify as unknown as (message: unknown) => void)({
    agentId,
    event: { type: "turn_completed", provider: "codex", turnId: "turn-1" },
  });

  assert.equal(isTurnFinalText(agentId, "Working now"), false);
  assert.equal(getTurnFinalCardPosition(agentId, "rendered-final-response"), "single");
  assert.equal(getTurnFinalCardText(agentId, "rendered-final-response"), "Final answer\n\nDone.");
  fragment.release();
  release();
});

test("a sequence gap refetches once instead of applying an incomplete tail", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const agentId = `incremental-gap-${Date.now()}`;
  let notify: ((message: unknown) => void) | null = null;
  let calls = 0;
  const timeline = {
    subscribe(handler: (message: unknown) => void): () => void {
      notify = handler;
      return () => {};
    },
    async refetch() {
      calls += 1;
      return {
        entries: [{
          item: { type: "assistant_message", messageId: "tail", text: calls === 1 ? "one" : "three" },
          turnId: "turn-1",
          seqEnd: calls === 1 ? 1 : 3,
        }],
        agent: { status: "idle" },
        hasOlder: false,
        startCursor: { epoch: "epoch-1", seq: calls === 1 ? 1 : 3 },
      };
    },
  };

  const release = retainTurnIndex(agentId, timeline, 0);
  await new Promise<void>((resolve) => setImmediate(resolve));
  (notify as unknown as (message: unknown) => void)({
    agentId,
    epoch: "epoch-1",
    seq: 3,
    event: {
      type: "timeline",
      provider: "codex",
      turnId: "turn-1",
      item: { type: "assistant_message", messageId: "tail", text: "three" },
    },
  });
  await advance(t, 10);

  assert.equal(calls, 2);
  assert.equal(isTurnFinalText(agentId, "three"), true);
  release();
});

test("an explicit epoch replacement clears stale finals and refetches once", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const agentId = `explicit-replacement-${Date.now()}`;
  let notify: ((message: unknown) => void) | null = null;
  let epoch = "first";
  let calls = 0;
  const timeline = {
    subscribe(handler: (message: unknown) => void): () => void {
      notify = handler;
      return () => {};
    },
    async refetch() {
      calls += 1;
      return {
        entries: [{
          item: { type: "assistant_message", messageId: epoch, text: epoch },
          turnId: epoch,
          seqEnd: 1,
        }],
        agent: { status: "idle" },
        hasOlder: false,
        startCursor: { epoch, seq: 1 },
      };
    },
  };

  const release = retainTurnIndex(agentId, timeline, 0);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(isTurnFinalMessage(agentId, "first"), true);
  epoch = "second";
  (notify as unknown as (message: unknown) => void)({
    agentId,
    event: { type: "replacement", epoch: "second" },
  });
  assert.equal(isTurnFinalMessage(agentId, "first"), false);
  await advance(t, 10);

  assert.equal(calls, 2);
  assert.equal(isTurnFinalMessage(agentId, "second"), true);
  release();
});

test("a timed-out refetch remains single-flight until its RPC settles", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const agentId = `bounded-refetch-${Date.now()}`;
  let calls = 0;
  const releases: Array<(page: { entries: []; hasOlder: false }) => void> = [];
  const timeline = {
    subscribe(): () => void { return () => {}; },
    refetch() {
      calls += 1;
      return new Promise<{ entries: []; hasOlder: false }>((resolve) => releases.push(resolve));
    },
  };

  const release = retainTurnIndex(agentId, timeline, 0);
  try {
    assert.equal(calls, 1);
    context.mock.timers.tick(4_000);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(calls, 1, "a timeout must not start compatibility RPCs beside the pending request");
    releases[0]({ entries: [], hasOlder: false });
    await new Promise<void>((resolve) => setImmediate(resolve));
    context.mock.timers.tick(0);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(calls, 2, "the index must retry once the owned RPC actually settles");
  } finally {
    release();
    for (const resolve of releases) resolve({ entries: [], hasOlder: false });
  }
});

test("failed history backfill is eligible for retry on the next update", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const agentId = `backfill-retry-${Date.now()}`;
  let notify: ((message: unknown) => void) | null = null;
  let beforeCalls = 0;
  const timeline = {
    subscribe(handler: (message: unknown) => void): () => void {
      notify = handler;
      return () => {};
    },
    async refetch(options?: { direction?: string }) {
      if (options?.direction === "before") {
        beforeCalls += 1;
        if (beforeCalls === 1) throw new Error("temporary history failure");
        return { entries: [], hasOlder: false, startCursor: null };
      }
      return {
        entries: [{ item: { type: "assistant_message", messageId: "m1", text: "tail" }, seqEnd: 10 }],
        hasOlder: true,
        startCursor: { epoch: "e", seq: 10 },
      };
    },
  };
  const releaseFragment = retainTurnFinalFragment({
    agentId,
    sourceKey: "old-row",
    messageId: "old",
    text: "old text",
    timestamp: 1,
    phase: "complete",
  });
  const release = retainTurnIndex(agentId, timeline, 0);
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(beforeCalls, 1);
  (notify as unknown as (message: unknown) => void)(undefined);
  await advance(t, 450);
  assert.equal(beforeCalls, 2);
  releaseFragment();
  release();
});

test("startup fetches one tail and no historical page until an old row is mounted", async () => {
  const agentId = `lazy-history-${Date.now()}`;
  let tailCalls = 0;
  let beforeCalls = 0;
  const requests: Array<{
    direction?: string;
    limit?: number;
    cursor?: { epoch: string; seq: number };
  } | undefined> = [];
  const timeline = {
    subscribe(): () => void { return () => {}; },
    async refetch(options?: {
      direction?: string;
      limit?: number;
      cursor?: { epoch: string; seq: number };
    }) {
      requests.push(options);
      if (options?.direction === "before") {
        beforeCalls += 1;
        return {
          entries: [{
            item: { type: "assistant_message", messageId: "old", text: "old final" },
            turnId: "old-turn", seqEnd: 10,
          }],
          agent: { status: "idle" },
          hasOlder: false,
          startCursor: null,
        };
      }
      tailCalls += 1;
      return {
        entries: [{
          item: { type: "assistant_message", messageId: "recent", text: "recent final" },
          turnId: "recent-turn", seqEnd: 1000,
        }],
        agent: { status: "idle" },
        hasOlder: true,
        startCursor: { epoch: "e", seq: 1000 },
      };
    },
  };
  const releaseIndex = retainTurnIndex(agentId, timeline, 0);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(tailCalls, 1);
  assert.equal(beforeCalls, 0);
  assert.deepEqual(requests, [{ direction: "tail", limit: 100 }]);
  assert.equal(isTurnFinalMessage(agentId, "recent"), true);

  const releaseFragment = retainTurnFinalFragment({
    agentId, sourceKey: "old-source", messageId: "old", text: "old final", timestamp: 1, phase: "complete",
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(beforeCalls, 1);
  assert.deepEqual(requests[1], {
    direction: "before",
    cursor: { epoch: "e", seq: 1000 },
    limit: 200,
  });
  assert.equal(isTurnFinalMessage(agentId, "old"), true);
  releaseFragment();
  releaseIndex();
});

test("a live id-less streaming fragment never requests historical pages", async () => {
  const agentId = `live-idless-${Date.now()}`;
  let beforeCalls = 0;
  const timeline = {
    subscribe(): () => void { return () => {}; },
    async refetch(options?: { direction?: string }) {
      if (options?.direction === "before") {
        beforeCalls += 1;
        return {
          entries: [],
          agent: { status: "running" },
          hasOlder: true,
          startCursor: { epoch: "e", seq: 100 - beforeCalls },
        };
      }
      return {
        entries: [],
        agent: { status: "running" },
        hasOlder: true,
        startCursor: { epoch: "e", seq: 100 },
      };
    },
  };
  const fragment = mountTurnFinalFragment({
    agentId,
    sourceKey: "live-row",
    messageId: null,
    text: "streaming prefix",
    timestamp: 1,
    phase: "streaming",
  });
  const releaseIndex = retainTurnIndex(agentId, timeline, 0);
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));

  assert.equal(beforeCalls, 0);
  fragment.release();
  releaseIndex();
});

test("an id-less fragment requests history once after it becomes complete", async () => {
  const agentId = `completed-idless-${Date.now()}`;
  let beforeCalls = 0;
  const timeline = {
    subscribe(): () => void { return () => {}; },
    async refetch(options?: { direction?: string }) {
      if (options?.direction === "before") {
        beforeCalls += 1;
        return {
          entries: [{
            item: { type: "assistant_message", text: "final text" },
            turnId: "old-turn",
            seqEnd: 1,
          }],
          agent: { status: "idle" },
          hasOlder: false,
          startCursor: null,
        };
      }
      return {
        entries: [],
        agent: { status: "idle" },
        hasOlder: true,
        startCursor: { epoch: "e", seq: 100 },
      };
    },
  };
  const fragment = mountTurnFinalFragment({
    agentId,
    sourceKey: "transitioning-row",
    messageId: null,
    text: "partial",
    timestamp: 1,
    phase: "streaming",
  });
  const releaseIndex = retainTurnIndex(agentId, timeline, 0);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(beforeCalls, 0);

  fragment.update({
    messageId: null,
    text: "final text",
    timestamp: 1,
    phase: "complete",
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(beforeCalls, 1);
  assert.equal(isTurnFinalText(agentId, "final text"), true);
  assert.equal(getTurnFinalCardText(agentId, "transitioning-row"), "final text");

  fragment.release();
  releaseIndex();
});

test("unmounting a historical fragment stops its page walk", async () => {
  const agentId = `cancelled-history-${Date.now()}`;
  let beforeCalls = 0;
  let resolveBefore: ((page: {
    entries: never[];
    hasOlder: boolean;
    startCursor: { epoch: string; seq: number };
  }) => void) | null = null;
  const timeline = {
    subscribe(): () => void { return () => {}; },
    refetch(options?: { direction?: string }) {
      if (options?.direction === "before") {
        beforeCalls += 1;
        return new Promise<{
          entries: never[];
          hasOlder: boolean;
          startCursor: { epoch: string; seq: number };
        }>((resolve) => { resolveBefore = resolve; });
      }
      return Promise.resolve({
        entries: [],
        agent: { status: "idle" },
        hasOlder: true,
        startCursor: { epoch: "e", seq: 100 },
      });
    },
  };
  const fragment = mountTurnFinalFragment({
    agentId,
    sourceKey: "old-row",
    messageId: "missing",
    text: "missing text",
    timestamp: 1,
    phase: "complete",
  });
  const releaseIndex = retainTurnIndex(agentId, timeline, 0);
  for (let attempt = 0; attempt < 20 && beforeCalls === 0; attempt += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assert.equal(beforeCalls, 1);

  fragment.release();
  (resolveBefore as unknown as (page: {
    entries: never[];
    hasOlder: boolean;
    startCursor: { epoch: string; seq: number };
  }) => void)({ entries: [], hasOlder: true, startCursor: { epoch: "e", seq: 99 } });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(beforeCalls, 1);
  releaseIndex();
});

test("two mounted historical rows share one demand-driven page walk", async () => {
  const agentId = `shared-history-${Date.now()}`;
  let beforeCalls = 0;
  const releaseFirstFragment = retainTurnFinalFragment({
    agentId, sourceKey: "one", messageId: "old-1", text: "old one", timestamp: 1, phase: "complete",
  });
  const releaseSecondFragment = retainTurnFinalFragment({
    agentId, sourceKey: "two", messageId: "old-2", text: "old two", timestamp: 2, phase: "complete",
  });
  const timeline = {
    subscribe(): () => void { return () => {}; },
    async refetch(options?: { direction?: string }) {
      if (options?.direction === "before") {
        beforeCalls += 1;
        return {
          entries: [
            { item: { type: "assistant_message", messageId: "old-1", text: "old one" }, turnId: "t1", seqEnd: 1 },
            { item: { type: "assistant_message", messageId: "old-2", text: "old two" }, turnId: "t2", seqEnd: 2 },
          ],
          agent: { status: "idle" }, hasOlder: false, startCursor: null,
        };
      }
      return {
        entries: [], agent: { status: "idle" }, hasOlder: true,
        startCursor: { epoch: "e", seq: 100 },
      };
    },
  };
  const releaseIndex = retainTurnIndex(agentId, timeline, 0);
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(beforeCalls, 1);
  assert.equal(isTurnFinalMessage(agentId, "old-1"), true);
  assert.equal(isTurnFinalMessage(agentId, "old-2"), true);
  releaseIndex();
  releaseSecondFragment();
  releaseFirstFragment();
});

test("an index remount inside the grace period reuses bootstrap and subscription", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const agentId = `index-grace-${Date.now()}`;
  let subscriptions = 0;
  let cleanups = 0;
  let tailCalls = 0;
  const timeline = {
    subscribe(): () => void {
      subscriptions += 1;
      return () => { cleanups += 1; };
    },
    async refetch() {
      tailCalls += 1;
      return { entries: [], hasOlder: false, startCursor: null };
    },
  };
  const releaseFirst = retainTurnIndex(agentId, timeline, 30);
  await new Promise<void>((resolve) => setImmediate(resolve));
  releaseFirst();
  const releaseSecond = retainTurnIndex(agentId, timeline, 30);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(subscriptions, 1);
  assert.equal(tailCalls, 1);
  assert.equal(cleanups, 0);
  releaseSecond();
  await advance(t, 40);
  assert.equal(cleanups, 1);
});

test("a paused index drops its live feed on the first missed row and reconciles on return", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const id = "paused-stream";
  const subscribers = new Set<(value: unknown) => void>();
  let reads = 0;
  const timeline = {
    subscribe(listener: (value: unknown) => void) {
      subscribers.add(listener);
      return () => { subscribers.delete(listener); };
    },
    async refetch() { return historyPage(++reads === 1 ? "before" : "after"); },
  };
  const release = retainTurnIndex(id, timeline, 1000);
  await advance(t, 1);
  release();
  assert.equal(subscribers.size, 1);
  for (const listener of subscribers) listener({ event: { type: "turn_started" } });
  assert.equal(subscribers.size, 0);
  assert.equal(reads, 1);
  const close = retainTurnIndex(id, timeline, 0);
  await advance(t, 1);
  assert.equal(subscribers.size, 1);
  assert.equal(reads, 2);
  assert.equal(isTurnFinalText(id, "before"), false);
  assert.equal(isTurnFinalText(id, "after"), true);
  close();
  assert.equal(subscribers.size, 0);
});

test("timeline epoch replacement drops stale final classifications", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const agentId = `epoch-replacement-${Date.now()}`;
  let notify: (() => void) | null = null;
  let epoch = "first";
  const timeline = {
    subscribe(handler: (message: unknown) => void): () => void {
      notify = () => handler(undefined);
      return () => {};
    },
    async refetch() {
      const first = epoch === "first";
      return {
        entries: [{
          item: { type: "assistant_message", messageId: first ? "old" : "new", text: first ? "old" : "new" },
          turnId: first ? "old-turn" : "new-turn",
          seqEnd: first ? 10 : 1,
        }],
        agent: { status: "idle" },
        hasOlder: false,
        startCursor: { epoch, seq: first ? 10 : 1 },
      };
    },
  };
  const release = retainTurnIndex(agentId, timeline, 0);
  const fragment = mountTurnFinalFragment({
    agentId,
    sourceKey: "epoch-row",
    messageId: "old",
    text: "old",
    timestamp: 1,
    phase: "complete",
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(isTurnFinalMessage(agentId, "old"), true);
  assert.equal(getTurnFinalCardText(agentId, "epoch-row"), "old");
  epoch = "second";
  (notify as unknown as () => void)();
  await advance(t, 450);
  assert.equal(isTurnFinalMessage(agentId, "old"), false);
  assert.equal(isTurnFinalMessage(agentId, "new"), true);
  assert.equal(getTurnFinalCardText(agentId, "epoch-row"), null);
  fragment.release();
  release();
});

test("a historical lookup completing after disposal cannot publish", async () => {
  const agentId = `disposed-backfill-${Date.now()}`;
  let resolveOlder: ((page: {
    entries: Array<{ item: { type: string; messageId: string; text: string }; turnId: string; seqEnd: number }>;
    agent: { status: string };
    hasOlder: boolean;
    startCursor: null;
  }) => void) | null = null;
  let cleanupCalls = 0;
  let beforeCalls = 0;
  const timeline = {
    subscribe(): () => void { return () => { cleanupCalls += 1; }; },
    async refetch(options?: { direction?: string }) {
      if (options?.direction === "before") {
        beforeCalls += 1;
        return new Promise<{
          entries: Array<{ item: { type: string; messageId: string; text: string }; turnId: string; seqEnd: number }>;
          agent: { status: string };
          hasOlder: boolean;
          startCursor: null;
        }>((resolve) => { resolveOlder = resolve; });
      }
      return {
        entries: [], agent: { status: "idle" }, hasOlder: true,
        startCursor: { epoch: "e", seq: 100 },
      };
    },
  };
  const releaseFragment = retainTurnFinalFragment({
    agentId, sourceKey: "old", messageId: "old", text: "old final", timestamp: 1, phase: "complete",
  });
  const releaseIndex = retainTurnIndex(agentId, timeline, 0);
  let publications = 0;
  const unsubscribe = subscribeTurnIndex(agentId, () => { publications += 1; });
  for (let attempt = 0; attempt < 20 && beforeCalls === 0; attempt += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assert.equal(beforeCalls, 1);
  releaseIndex();
  const beforeCompletion = publications;
  (resolveOlder as unknown as (page: {
    entries: Array<{ item: { type: string; messageId: string; text: string }; turnId: string; seqEnd: number }>;
    agent: { status: string };
    hasOlder: boolean;
    startCursor: null;
  }) => void)({
    entries: [{ item: { type: "assistant_message", messageId: "old", text: "old final" }, turnId: "t", seqEnd: 1 }],
    agent: { status: "idle" }, hasOlder: false, startCursor: null,
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(cleanupCalls, 1);
  assert.equal(publications, beforeCompletion);
  assert.equal(isTurnFinalMessage(agentId, "old"), false);
  unsubscribe();
  releaseFragment();
});

function historyPage(id: string, seq = 5) {
  return {
    entries: [{ item: { type: "assistant_message", messageId: id, text: id }, turnId: id, seqEnd: seq }],
    startCursor: { epoch: "history", seq },
    agent: { status: "idle" },
    hasOlder: false,
  };
}

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

for (const type of ["rewind", "subscription_restored"]) {
  test(type + " invalidates live overlays and re-reads history even within one epoch", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const id = "history-" + type;
    let emit!: (message: unknown) => void;
    let reads = 0;
    const release = retainTurnIndex(id, {
      subscribe(listener) { emit = listener; return () => {}; },
      async refetch() { return ++reads === 1 ? historyPage("retired") : historyPage("current", 8); },
    }, 0);
    t.after(release);
    await settle();
    emit({ seq: 6, epoch: "history", event: { type: "timeline", turnId: "live", item: {
      type: "assistant_message", messageId: "live", text: "live",
    } } });
    t.mock.timers.tick(50);
    assert.ok(isTurnFinalMessage(id, "retired"));
    assert.ok(isTurnFinalMessage(id, "live"));
    emit({ event: { type, epoch: "history", retireFromSeq: 5, seq: 7 } });
    t.mock.timers.tick(0);
    await settle();
    assert.equal(isTurnFinalMessage(id, "retired"), false);
    assert.equal(isTurnFinalMessage(id, "live"), false);
    assert.equal(isTurnFinalMessage(id, "current"), true);
    assert.equal(reads, 2);
  });
}

test("a rewind during bootstrap fences off the old response before the trailing read", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const id = "rewind-while-loading";
  let emit!: (message: unknown) => void;
  const responses: Array<(page: ReturnType<typeof historyPage>) => void> = [];
  const release = retainTurnIndex(id, {
    subscribe(listener) { emit = listener; return () => {}; },
    refetch() { return new Promise<ReturnType<typeof historyPage>>(resolve => responses.push(resolve)); },
  }, 0);
  t.after(release);
  emit({ event: { type: "rewind", epoch: "history", retireFromSeq: 5, seq: 6 } });
  t.mock.timers.tick(0);
  responses[0](historyPage("old"));
  await settle();
  assert.equal(isTurnFinalMessage(id, "old"), false);
  assert.equal(responses.length, 2);
  responses[1](historyPage("new", 7));
  await settle();
  assert.equal(isTurnFinalMessage(id, "new"), true);
});

test("subscription errors release once and recover through a fresh listener and snapshot", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const id = "history-error";
  const observers: Array<(message: unknown) => void> = [];
  let releases = 0;
  let reads = 0;
  const release = retainTurnIndex(id, {
    subscribe(listener) {
      observers.push(listener);
      return Object.assign(() => { releases++; }, { ready: Promise.resolve() });
    },
    async refetch() { return historyPage("page-" + ++reads); },
  }, 0);
  t.after(release);
  await settle();
  observers[0]({ event: { type: "error", error: "lost" } });
  t.mock.timers.tick(5_000);
  await settle();
  assert.equal(releases, 1);
  assert.equal(observers.length, 2);
  assert.equal(isTurnFinalMessage(id, "page-2"), true);
  observers[0]({ event: { type: "replacement", epoch: "stale" } });
  assert.equal(isTurnFinalMessage(id, "page-2"), true);
  release();
  t.mock.timers.tick(60_000);
  assert.equal(releases, 2);
  assert.equal(observers.length, 2);
});

test("the same history read supplies native images, drops rewound metadata and isolates hosts", async () => {
  const { timelineUser } = await import("../client/timeline-users.ts");
  const scope = turnFinalScopeKey("images", "a");
  let notify!: (event: unknown) => void;
  let reads = 0;
  const release = retainTurnIndex(scope, {
    subscribe(callback) { notify = callback; return () => {}; },
    async refetch() {
      reads++;
      return { entries: reads > 1 ? [] : [{
        seqEnd: 1, timestamp: "2026-10-25T01:00:00Z",
        item: { type: "user_message", text: "Photo", messageId: "m", clientMessageId: "c",
          images: [{ path: "/host/path", fileName: "photo.png" }] },
      }] };
    },
  }, 0);
  await new Promise(resolve => setImmediate(resolve));
  const user = timelineUser(scope, "c", "Photo");
  assert.equal(user?.images?.[0].path, "/host/path");
  assert.equal(timelineUser(scope, "m", "Photo"), user);
  assert.equal(timelineUser(scope, "c", "Other"), null);
  assert.equal(timelineUser(turnFinalScopeKey("other", "a"), "c", "Photo"), undefined);
  assert.equal(reads, 1);
  notify({ event: { type: "rewind", epoch: "one", seq: 2, retireFromSeq: 1 } });
  assert.equal(timelineUser(scope, "c", "Photo"), null);
  release();
  assert.equal(timelineUser(scope, "c", "Photo"), undefined);
});

test("an older mounted user card gets public media without an assistant row or a second subscription", async (t) => {
  const { timelineUser } = await import("../client/timeline-users.ts");
  const { retainTimelineUser } = await import("../client/turn-final-store.ts");
  const scope = "older-user-only";
  const directions: string[] = [];
  let subscriptions = 0;
  const release = retainTurnIndex(scope, {
    subscribe() { subscriptions++; return () => {}; },
    async refetch({ direction }) {
      directions.push(direction);
      const older = direction === "before";
      return {
        hasOlder: true,
        startCursor: { epoch: "one", seq: older ? 30 : 100 },
        entries: [{
          seqEnd: older ? 30 : 100, timestamp: older ? "2026-01-01T12:10:00Z" : "2026-01-01T12:32:00Z",
          item: { type: "user_message", messageId: older ? "old" : "recent", text: "Photo",
            images: [{ path: older ? "/old" : "/recent", fileName: "photo.png" }] },
        }],
      };
    },
  }, 0);
  t.after(release);
  const recent = retainTimelineUser(scope, "optimistic", Date.parse("2026-01-01T12:35:00Z"));
  await settle();
  assert.deepEqual(directions, ["tail"]);
  recent();
  const old = retainTimelineUser(scope, "old", Date.parse("2026-01-01T12:10:00Z"));
  await settle();
  assert.deepEqual(directions, ["tail", "before"]);
  assert.equal(subscriptions, 1);
  assert.equal(timelineUser(scope, "old", "Photo")?.images?.[0].path, "/old");
  old();
});

test("id-less timeline users cannot shadow a real message ID or another ambiguous row", async () => {
  const { timelineUser, publishTimelineUsers, forgetTimelineUsers } = await import("../client/timeline-users.ts");
  const scope = "user-identities";
  const anonymous = { messageId: null, timestamp: 9, text: "test" };
  const named = { ...anonymous, messageId: "timestamp:9", timestamp: 10 };
  publishTimelineUsers(scope, [{ user: anonymous }, { user: named }]);
  assert.equal(timelineUser(scope, null, "test", 9), anonymous);
  assert.equal(timelineUser(scope, "timestamp:9", "test"), named);
  publishTimelineUsers(scope, [{ user: anonymous }, { user: anonymous }, { user: named }]);
  assert.equal(timelineUser(scope, null, "test", 9), null);
  const optimistic = { ...named, clientMessageId: named.messageId };
  publishTimelineUsers(scope, [{ user: optimistic }]);
  assert.equal(timelineUser(scope, named.messageId, "test"), optimistic);
  forgetTimelineUsers(scope);
});

for (const [label, items, expected] of [
  ["repeated words", [{text: "ha"}, {text: "ha"}, {text: "haha!"}], "hahahaha!"],
  ["a repeated delivery", [{text: "Hello "}, {text: "world"}, {text: "world", seq: 2}], "Hello world"],
  ["an identified reply after an anonymous one", [{text: "Aside.", messageId: undefined}, {text: "Answer"}], "Answer"],
  ["a notification in a named stream", [{text: "First "}, {type: "notification"}, {type: "plugin"}, {text: "second"}], "First second"],
  ["a notification between anonymous messages", [{text: "First", messageId: undefined}, {type: "notification"}, {text: "Second", messageId: undefined}], "Second"],
] as const) {
  test("live final text matches Paseo's projection for " + label, async t => {
    let emit!: (message: unknown) => void;
    const release = retainTurnIndex(label, {
      subscribe(listener) { emit = listener; return () => {}; },
      async refetch() { return { entries: [], hasOlder: false, agent: { status: "running" } }; },
    }, 0);
    t.after(release);
    await settle();
    for (const [index, item] of items.entries()) {
      emit({ seq: "seq" in item ? item.seq : index + 1, epoch: "live", event: {
        type: "timeline", turnId: "turn", item: { type: "assistant_message", messageId: "answer", ...item },
      } });
    }
    emit({ event: { type: "turn_completed", turnId: "turn" } });
    assert.ok(isTurnFinalText(label, expected), expected);
  });
}

test("a running canonical row wins over its own live suffix when bootstrap overlaps the stream", async t => {
  const agentId = "running-bootstrap-overlap";
  let emit!: (message: unknown) => void;
  const release = retainTurnIndex(agentId, {
    subscribe(listener) { emit = listener; return () => {}; },
    async refetch() {
      return {
        entries: [{ seqStart: 1, seqEnd: 2, turnId: "turn", item: {
          type: "assistant_message", messageId: "m", text: "Hello world",
        } }],
        hasOlder: false, agent: { status: "running" },
      };
    },
  }, 0);
  t.after(release);
  for (const [seq, text] of [[2, "world"], [3, "!"]] as const) {
    emit({ seq, epoch: "live", event: { type: "timeline", turnId: "turn",
      item: { type: "assistant_message", messageId: "m", text },
    } });
  }
  await settle();
  emit({ event: { type: "turn_completed", turnId: "turn" } });
  assert.ok(isTurnFinalText(agentId, "Hello world!"));
});

test("a live renderer mounted as the previous refresh settles still reconciles its final turn", async () => {
  const agentId = "tail-while-settling";
  let calls = 0;
  let fragment: ReturnType<typeof mountTurnFinalFragment> | undefined;
  const unsubscribe = subscribeTurnIndex(agentId, () => {
    if (calls !== 1 || !isTurnFinalMessage(agentId, "first")) return;
    // The host can mount a new renderer just after the earlier page publishes.
    queueMicrotask(() => queueMicrotask(() => {
      fragment = mountTurnFinalFragment({
        agentId, sourceKey: "later", messageId: "last", text: "Last", timestamp: 2, phase: "streaming",
      });
    }));
  });
  const release = retainTurnIndex(agentId, {
    subscribe: () => () => {},
    async refetch() {
      const current = ++calls === 1 ? ["first", "First"] : ["last", "Last"];
      return {
        entries: [{ item: { type: "assistant_message", messageId: current[0], text: current[1] }, seqEnd: calls, turnId: "turn-" + calls }],
        hasOlder: false, agent: { status: "idle" },
      };
    },
  }, 0);
  try {
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.ok(fragment);
    assert.equal(calls, 2);
    assert.equal(isTurnFinalMessage(agentId, "last"), true);
  } finally {
    fragment?.release();
    unsubscribe();
    release();
  }
});

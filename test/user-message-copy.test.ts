import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";
import { messageColors } from "../client/colors.ts";
import { updateGallerySpacing } from "../client/native-gallery-spacing.ts";
import { readingMark, type ReadingMark } from "../client/reader-mark.ts";

type Element = { type: string | ((props: Record<string, unknown>) => unknown); props: Record<string, unknown>; key?: string };
type Slot = { value?: unknown; cleanup?: () => void; deps?: unknown[] };
const timers = new Map<number, { callback(): void; delay: number }>();
let frames: Set<() => void> | undefined;
let frameTime = 0;
const device: { maxTouchPoints?: number } = {};
let nextTimer = 0;
const bridge = {
  current: null as HookScope | null,
  subscribeToStores: false,
  paseo: undefined as object | undefined,
  platform: { OS: "ios" },
  errors: [] as string[],
  notices: [] as string[],
  copy: (_text: string): Promise<void> => Promise.reject(new Error("Missing fixture")),
  provider: "claude",
  settings: undefined as { readInParts?: boolean; marks?: ReadingMark[] } | undefined,
  positionWrites: [] as { marks: ReadingMark[] }[],
  saving: false,
  agents: [] as { id: string; hostId: string; title: string; status?: string; cwd?: string; workspaceId?: string }[],
  send: undefined as ((message: string, options: { activeTurnBehavior: string }) => Promise<void>) | undefined,
  loadImages: async (_input: unknown) => ({ status: "ready", images: [{ path: "/daemon/photo.png", alt: "Image" }] }),
  history: undefined as ((input: unknown) => Promise<unknown>) | undefined,
};
const hostModules: Record<string, string> = {
  react: `export const Fragment='Fragment', memo=fn=>fn, useMemo=(fn,deps)=>__bridge.current.memo(fn,deps), useCallback=(fn,deps)=>useMemo(()=>fn,deps);
    export const useState=value=>__bridge.current.state(value), useRef=value=>__bridge.current.ref(value);
    export const useEffect=(effect,deps)=>__bridge.current.effect(effect,deps), useLayoutEffect=useEffect;
    export const useSyncExternalStore=(subscribe,snapshot)=>{
      if (__bridge.subscribeToStores) useLayoutEffect(()=>subscribe(()=>{}),[subscribe]);
      return snapshot();
    };`,
  "react/jsx-runtime": "export const Fragment='Fragment', jsx=(type,props,key)=>({type,props,key}), jsxs=jsx;",
  "react-native": `export const AppState={}, ActionSheetIOS={}, View='View', Text='Text', Pressable='Pressable', Image='Image', ScrollView='ScrollView', Modal='Modal', SafeAreaView='SafeAreaView', ActivityIndicator='ActivityIndicator';
    export const Dimensions={get:()=>({height:844})}, Platform=__bridge.platform, StyleSheet={hairlineWidth:1,create:v=>v}, PanResponder={create:v=>({panHandlers:v})}, Linking={openURL:()=>{}};`,
  "@getpaseo/plugin": "export const defineRpc=v=>v, defineSettings=v=>v, defineSubscription=v=>v;",
  "@getpaseo/plugin/client": `export const openExternalUrl=url=>globalThis.open(url), useWorkspace=()=>null, useWorkspaceLayout=()=>null, useComposers=()=>[], useActionHandler=()=>{}, useActionScope=()=>null,
      useTabState=(tab,schema,fallback)=>__bridge.current.state(fallback), defineTranslations=v=>v,
      useTranslation=({resources})=>__bridge.current.memo(()=>({t:(key,args={})=>Object.entries(args).reduce((s,[k,v])=>s.replaceAll('{{'+k+'}}',String(v)),resources.en[key]??resources.en[key+(args.count===1?'_one':'_other')])}),[resources]);
    const unavailable=async()=>{throw new Error('Unknown RPC method: review.history-page')};
    const noBatch=async()=>{throw new Error('Unknown RPC method: review.user-image-lookups')};
    export const useRpc=contract=>contract.name==='review.history-page'?__bridge.history??unavailable:
      contract.name==='review.user-image-lookups'?noBatch:contract.name==='review.user-images'?__bridge.loadImages:()=>{};
    const installation={agents:{ref:()=>({send:__bridge.send,timeline:{subscribe:()=>Object.assign(()=>{},{ready:new Promise(()=>{})})}})}};
    export const usePaseo=()=>__bridge.paseo??installation;
    export const useSettings=contract=>__bridge.settings===undefined ? {status:'loading'} : {status:'ready',saving:__bridge.saving,values:contract.schema.parse(__bridge.settings),
      save:async values=>{__bridge.positionWrites.push(values);return true;}};
    export const useHosts=()=>[{serverId:"remote",label:"Build Mac"}],
      useAgents=({hosts,where})=>__bridge.agents.filter(a=>hosts.includes(a.hostId)&&where(a)),
      useAgent=(ref,selector)=>selector({provider:__bridge.provider,...(typeof ref==="string"
        ?__bridge.agents.find(a=>a.hostId==="host"&&a.id===ref):ref)});`,
  "@getpaseo/plugin/client/ui": `export const WorkspaceRowBadge='WorkspaceRowBadge', ComposerPill='ComposerPill', ScrollView='ScrollView', Loading='Loading', SettingsRow='SettingsRow', SettingsSection='SettingsSection', SettingsSwitch='SettingsSwitch', Shortcut='Shortcut', Markdown='Markdown';
    export const copyText=text=>__bridge.copy(text), useToast=()=>__bridge.current.memo(()=>({error:message=>__bridge.errors.push(message),show:message=>__bridge.notices.push(message)}),[]);
    export const Icon='Icon', Modal='Modal', HtmlFrame='HtmlFrame', DocumentFrame='DocumentFrame', TextInput='TextInput', FlatList='FlatList';`,
};
const bundle = await build({
  stdin: { contents: `
    export { AgentMessageCard, PeerGroup } from "./client/agent-message";
    export { ReviewPanel } from "./client/panel";
    export { ResumePanel } from "./client/resume";
    export { MarkdownText } from "./client/markdown";
    export { SendPill } from "./client/pills";
    export { registerReviewSync } from "./client/review-sync";
    export { getCommentsForAgent, hydrate } from "./client/review-store";
    export { UserMessageCard, SentReviewCard, FinalCardControls, DraftFields, registerTimeline } from "./client/timeline";
    export { publishTimelineUsers } from "./client/timeline-users";
    export { disposeTurnIndexes, retainTurnIndex } from "./client/turn-final-store";
    export { bindToolRows, peerSlot, revealExpandedHeader } from "./client/web";
    export { bindNativeToolRows, trackGalleryRow } from "./client/native-gallery-tools";
    export { updateGallerySpacing } from "./client/native-gallery-spacing";
    export * as nativeGallery from "./client/native-gallery-spacing";
  `, resolveDir: process.cwd(), loader: "tsx" },
  bundle: true, write: false, format: "cjs", platform: "node", jsx: "automatic",
  plugins: [{ name: "user-copy-host", setup(builder) {
    // Export the private components only in this test bundle.
    builder.onLoad({ filter: /client\/pills\.tsx$/ }, args => ({
      contents: readFileSync(args.path, "utf8").replace("function SendPill(", "export function SendPill("), loader: "tsx",
    }));
    builder.onLoad({ filter: /client\/timeline\.tsx$/ }, args => ({
      contents: readFileSync(args.path, "utf8")
        .replace("function UserMessageCard(", "export function UserMessageCard(")
        .replace("function DraftFields(", "export function DraftFields("), loader: "tsx",
    }));
    builder.onResolve({ filter: /^(react|react-native|@getpaseo\/plugin)(\/.*)?$/ }, args => ({ path: args.path, namespace: "host" }));
    builder.onLoad({ filter: /.*/, namespace: "host" }, args => ({ contents: hostModules[args.path], loader: "js" }));
  } }],
});
type Card = (props: Record<string, unknown>) => Element;
const module = { exports: {} as {
  AgentMessageCard: Card;
  PeerGroup: Card;
  DraftFields: Card;
  FinalCardControls: Card;
  ReviewPanel: Card;
  ResumePanel: Card;
  MarkdownText: Card;
  SendPill: Card;
  registerReviewSync: typeof import("../client/review-sync.ts").registerReviewSync;
  hydrate: typeof import("../client/review-store.ts").hydrate;
  getCommentsForAgent: typeof import("../client/review-store.ts").getCommentsForAgent;
  registerTimeline(client: object, lease: symbol, cleanups: unknown[]): void;
  UserMessageCard: Card;
  SentReviewCard: Card;
  revealExpandedHeader(view: unknown): (() => void) | undefined;
  bindToolRows: typeof import("../client/web.ts").bindToolRows;
  bindNativeToolRows: typeof import("../client/native-gallery-tools.ts").bindNativeToolRows;
  trackGalleryRow: typeof import("../client/native-gallery-tools.ts").trackGalleryRow;
  updateGallerySpacing: typeof updateGallerySpacing;
  nativeGallery: typeof import("../client/native-gallery-spacing.ts");
  peerSlot: typeof import("../client/web.ts").peerSlot;
  publishTimelineUsers(scope: string, rows: unknown[]): void;
  retainTurnIndex: typeof import("../client/turn-final-store.ts").retainTurnIndex;
  disposeTurnIndexes(): void;
} };
runInNewContext(`(function(module,exports){${bundle.outputFiles[0].text}})(module,module.exports);`, {
  module, __bridge: bridge, navigator: device, URL, AbortController,
  performance: { now: () => frameTime },
  requestAnimationFrame(fn: () => void) {
    if (!frames) return fn();
    frames.add(fn);
    return fn;
  },
  cancelAnimationFrame(fn: () => void) { frames?.delete(fn); },
  setTimeout(callback: () => void, delay: number) { const id = ++nextTimer; timers.set(id, { callback, delay }); return id; },
  clearTimeout(id: number) { timers.delete(id); },
});
function descendants(tree: unknown): Element[] {
  if (!tree || typeof tree !== "object") return [];
  if (Array.isArray(tree)) return tree.flatMap(descendants);
  const node = tree as Element;
  if (node.type === module.exports.DraftFields) {
    return [node, ...descendants(new HookScope().renderCard(module.exports.DraftFields, node.props))];
  }
  return [node, ...descendants(node.props.children)];
}
class HookScope {
  slots: Slot[] = [];
  cursor = 0;
  changed = false;
  state(initial: unknown): [unknown, (value: unknown) => void] {
    const slot = this.slots[this.cursor++] ??= { value: typeof initial === "function" ? initial() : initial };
    return [slot.value, value => {
      const next = typeof value === "function" ? value(slot.value) : value;
      if (!Object.is(slot.value, next)) { slot.value = next; this.changed = true; }
    }];
  }
  ref(initial: unknown): unknown { return (this.slots[this.cursor++] ??= { value: { current: initial } }).value; }
  memo(fn: () => unknown, deps?: unknown[]): unknown {
    const index = this.cursor++;
    const previous = this.slots[index];
    if (deps && previous?.deps?.length === deps.length && deps.every((value, i) => Object.is(value, previous.deps![i]))) {
      return previous.value;
    }
    return (this.slots[index] = { value: fn(), deps }).value;
  }
  effect(effect: () => (() => void) | undefined, deps?: unknown[]): void {
    const index = this.cursor++;
    const previous = this.slots[index];
    if (deps && previous?.deps?.length === deps.length && deps.every((value, i) => Object.is(value, previous.deps![i]))) return;
    previous?.cleanup?.();
    this.slots[index] = { deps, cleanup: effect() };
  }
  run(render: () => Element): Element {
    for (let pass = 0; pass < 10; pass++) {
      this.cursor = 0; this.changed = false; bridge.current = this;
      try {
        const node = render();
        if (!this.changed) return node;
      } finally { bridge.current = null; }
    }
    throw new Error("Component did not settle");
  }
  renderCard(card: Card, props: Record<string, unknown>): Element {
    return this.run(() => {
      let node = card(props);
      while (typeof node.type === "function") node = node.type(node.props) as Element;
      return node;
    });
  }
  dispose(): void { this.slots.forEach(slot => slot.cleanup?.()); }
}

class Fixture {
  scope = new HookScope();
  tree: unknown;
  requests: Array<{ text: string; resolve(): void; reject(error: Error): void }> = [];
  props: Record<string, unknown>;
  readonly card: Card;
  constructor(text: string, compact = true, sender?: { id: string; title?: string; serverId?: string } | "review") {
    this.card = sender === "review" ? module.exports.SentReviewCard
      : sender ? module.exports.AgentMessageCard : module.exports.UserMessageCard;
    bridge.errors = []; timers.clear();
    bridge.copy = text => new Promise<void>((resolve, reject) => this.requests.push({ text, resolve, reject }));
    this.props = { host: { id: "host" }, agentId: "agent", item: { data: { messageId: "m", text } }, timestamp: new Date(0), layout: { platform: bridge.platform.OS, compact }, theme: { colors: new Proxy({}, { get: () => "#aaaaaa" }) } };
    if (sender && sender !== "review") this.props.item = { data: { callId: "delivery", sender, text } };
    if (!sender) module.exports.publishTimelineUsers("4:hostagent", [{ user: { messageId: "m", timestamp: 0, text } }]);
    this.render();
  }
  render(): void { this.tree = this.scope.renderCard(this.card, this.props); }
  button(): Element { return descendants(this.tree).find(node => node.props.accessibilityRole === "button")!; }
  copied(): boolean { return descendants(this.button()).some(node => node.type === "Icon" && node.props.name === "Check"); }
  press(): void { (this.button().props.onPress as () => void)(); }
  async settle(): Promise<void> { await new Promise<void>(resolve => setImmediate(resolve)); this.render(); }
  dispose(): void { this.scope.dispose(); module.exports.disposeTurnIndexes(); }
}

test("large groups summarize distinct senders and mount extra deliveries only on request", () => {
  const f = new Fixture("report", true, { id: "worker", title: "Build" });
  const scope = new HookScope();
  const deliveries = Array.from({ length: 19 }, (_, i) => ({
    callId: String(i), time: i, sender: { id: String(i % 5), title: ["API", "Tests", "UI", "Docs", "CI"][i % 5] },
    text: "report " + i,
  }));
  const render = () => descendants(scope.renderCard(module.exports.PeerGroup, { ...f.props, deliveries }));
  const toggle = () => (render().find(node => node.props["aria-expanded"] !== undefined)!.props.onPress as () => void)();
  const messages = () => render().filter(node => node.type === module.exports.AgentMessageCard);
  try {
    assert.ok(render().some(node => String(node.props.accessibilityLabel).includes("API · Tests · +3")));
    assert.equal(messages().length, 0);
    toggle();
    assert.equal(messages().length, 12);
    const more = render().find(node => node.type === "Pressable" && descendants(node).some(el => el.props.children === "Show more messages"))!;
    (more.props.onPress as () => void)();
    assert.equal(messages().length, 19);
    toggle();
    assert.equal(messages().length, 0);
  } finally { scope.dispose(); f.dispose(); }
});

test("jumping to a peer source expands only the requested message without rendering all previous senders", () => {
  const f = new Fixture("report", true, { id: "worker", title: "Build" });
  const group = new HookScope();
  const card = new HookScope();
  const deliveries = Array.from({ length: 60 }, (_, i) => ({
    callId: String(i), time: i, sender: { id: "a" + i, title: "Agent " + i }, text: "Report " + i,
  }));
  const render = () => descendants(group.renderCard(module.exports.PeerGroup, {
    ...f.props, deliveries, inReader: true, startAt: "24",
  }));
  const messages = () => render().filter(node => node.type === module.exports.AgentMessageCard);
  try {
    assert.equal(messages().length, 12);
    const [target, other] = messages();
    assert.equal((target.props.item as { data: { callId: string } }).data.callId, "24");
    assert.equal(other.props.startOpen, false);
    const first = () => descendants(card.renderCard(module.exports.AgentMessageCard, target.props))
      .find(node => node.props["aria-expanded"] !== undefined)!;
    assert.equal(first().props["aria-expanded"], true);
    // Inside the group, the sender and time are the useful identifiers.
    // The parent already identifies the group as agent messages.
    const nested = descendants(card.renderCard(module.exports.AgentMessageCard, target.props));
    assert.ok(nested.some(n => n.props.children === "Agent 24"));
    assert.equal(nested.filter(n => n.props.children === "Agent").length, 0);
    assert.ok(String(first().props.accessibilityLabel).includes("Agent 24"));
    (first().props.onPress as () => void)();
    assert.equal(first().props["aria-expanded"], false);
    const earlier = render().find(node => node.type === "Pressable" && descendants(node)
      .some(el => el.props.children === "Show earlier messages"))!;
    (earlier.props.onPress as () => void)();
    assert.equal(messages().length, 24);
    assert.deepEqual(messages().filter(m => m.props.startOpen).map(m => (m.props.item as { data: { callId: string } }).data.callId), ["24"]);
  } finally { card.dispose(); group.dispose(); f.dispose(); }
});

test("an archived review shows one read-only notice but mixed reviews retain each action and explanation", async () => {
  const agentId = "archived-review";
  const sync = module.exports.registerReviewSync({
    subscribe: () => Object.assign(() => {}, { ready: Promise.resolve() }),
    rpc: async () => ({ epoch: "live", buckets: [{ agentId, revision: 1, comments: [], deleted: [] }] }),
  } as unknown as Parameters<typeof module.exports.registerReviewSync>[0], true);
  const review = new Fixture("Review:\n\n" + Array.from({ length: 4 }, (_, i) =>
    `[${i + 1}] On: "Paragraph ${i}"\nComment: "Note ${i}"`).join("\n\n"), true, "review");
  review.props.agentId = agentId;
  review.props.timestamp = new Date("2026-03-02");
  const notices = () => descendants(review.tree).filter(el => el.type === "Text" && /^Read only/.test(String(el.props.children)));
  try {
    review.press(); review.render();
    assert.equal(notices().length, 0, "avoid showing a mismatch while loading");
    await sync.refresh();
    review.render();
    assert.equal(notices().length, 1);
    assert.equal(descendants(review.tree).filter(el => /^Note \d$/.test(String(el.props.children))).length, 4);
    module.exports.hydrate(agentId, [{ id: "saved", agentId, messageId: "m", paragraphText: "Paragraph 1",
      paragraphIndex: 1, text: "Note 1", status: "sent", createdAt: "2026-03-01", revision: 2 }]);
    review.render();
    assert.equal(notices().length, 3);
    assert.ok(descendants(review.tree).some(el => el.props.children === "Reopen"));
  } finally {
    review.dispose();
    module.exports.hydrate(agentId, [], ["saved"]);
    await sync.dispose();
  }
});

test("pressing quick send on a running agent queues one review without opening a chooser", async () => {
  const agentId = "quick-queue";
  const scope = new HookScope();
  const comment = {
    agentId, id: "c", messageId: "m", paragraphText: "body", paragraphIndex: 0,
    text: "Check this", status: "pending", createdAt: "2026-03-01", revision: 1,
  };
  const deliveries: string[] = [];
  bridge.agents.push({ id: agentId, hostId: "host", title: "Test", status: "running" });
  bridge.send = async (message, options) => { deliveries.push(options.activeTurnBehavior + " " + message); };
  const sync = module.exports.registerReviewSync({
    subscribe: () => Object.assign(() => {}, { ready: Promise.resolve(), async release() {} }),
    rpc: async () => ({ epoch: "live", buckets: [{ agentId, revision: 1, comments: [comment], deleted: [] }] }),
  } as unknown as Parameters<typeof module.exports.registerReviewSync>[0], true);
  try {
    const render = () => scope.run(() => module.exports.SendPill({
      agentId, openPopover() { assert.fail("a running agent must queue on the first press"); },
    }));
    render();
    await sync.refresh();
    const pill = render();
    assert.equal(pill.props.disabled, false);
    (pill.props.onPress as () => void)();
    (pill.props.onPress as () => void)();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(pill.props.label, "Queue review");
    assert.equal(deliveries.length, 1);
    assert.match(deliveries[0], /^queue Review:[\s\S]*Check this/);
  } finally {
    scope.dispose();
    await sync.dispose();
    bridge.send = undefined;
    bridge.agents.pop();
    bridge.notices.length = 0;
  }
});

test("the reader keeps a stable snapshot until refresh and invalidates on rewind or reconnect", async () => {
  const scope = new HookScope();
  let send!: (event: object) => void;
  let subscriptions = 0, reads = 0, compactReads = 0;
  let prompt = "First";
  const timeline = {
    subscribe(onEvent: (event: object) => void) {
      subscriptions++;
      send = onEvent;
      return Object.assign(() => { subscriptions--; }, { ready: Promise.resolve() });
    },
    async refetch() {
      reads++;
      if (prompt === "offline") throw new Error("gone");
      return { epoch: "e", agentId: "a", hasOlder: false, startCursor: null,
        entries: !prompt ? [] : [
          { seqEnd: 1, item: { type: "user_message", text: prompt } },
          { seqEnd: 2, item: { type: "assistant_message", text: "Reply" } },
        ] };
    },
  };
  bridge.paseo = { agents: { ref: (id: string) => { assert.equal(id, "a"); return { timeline }; } } };
  bridge.history = async input => {
    compactReads++;
    assert.deepEqual(JSON.parse(JSON.stringify(input)), { agentId: "a", view: "reader", direction: "tail", limit: 200 });
    if (prompt === "First") throw new Error("Request failed: Plugin inline-review does not contribute RPC review.history-page");
    if (prompt === "offline") throw new Error("gone");
    return { epoch: "e", agentId: "a", hasOlder: false, startCursor: null,
      entries: prompt ? [{ seqEnd: 1, item: { type: "user_message", text: prompt } }] : [] };
  };
  const panel = new HookScope().run(() => module.exports.ResumePanel({ host: { id: "host" }, params: { agentId: "a" }, workspaceId: "w",
    layout: { platform: "ios", compact: true }, theme: { colors: new Proxy({}, { get: () => "#aaaaaa" }) } }));
  const render = () => descendants(scope.run(() => (panel.type as Card)(panel.props)));
  const refresh = (label: string) => {
    const btn = render().find(node => node.type === "Pressable" && descendants(node).some(el => el.props.children === label));
    assert.ok(btn, label);
    (btn.props.onPress as () => void)();
    render();
  };
  const list = () => render().find(el => el.type === "FlatList");
  const current = () => (list()?.props.data as { text: string }[] | undefined)?.[0].text;
  const settle = () => new Promise<void>(resolve => setImmediate(resolve));
  try {
    assert.equal(reads, 0);
    assert.ok(render().some(el => el.type === "Loading"));
    await settle();
    assert.equal(current(), "First");
    assert.equal(compactReads, 1);
    const { renderItem, data } = list()!.props;
    const row = (renderItem as Card)({ item: (data as object[])[1] });
    const rowScope = new HookScope();
    try {
      const reply = rowScope.run(() => (row.type as Card)(row.props));
      assert.ok(descendants(reply).some(el => el.type === module.exports.FinalCardControls && el.props.text === "Reply"));
    } finally { rowScope.dispose(); }
    prompt = "New";
    send({ agentId: "a", event: { type: "timeline", item: { type: "user_message" } } });
    assert.equal(current(), "First");
    assert.equal(reads, 1);
    refresh("Read updates"); await settle();
    assert.equal(current(), "New");
    assert.equal(compactReads, 2);
    assert.equal(reads, 1);
    assert.equal(subscriptions, 1);
    for (const type of ["rewind", "replacement", "subscription_restored"]) {
      send({ agentId: "a", event: { type } });
      assert.equal(current(), undefined);
      assert.equal(subscriptions, 0);
      refresh("Retry"); await settle();
      assert.equal(current(), "New");
    }
    prompt = "offline";
    refresh("Refresh"); await settle();
    assert.equal(current(), undefined);
    assert.equal(subscriptions, 0);
    prompt = "";
    refresh("Retry"); await settle();
    assert.ok(render().some(el => el.props.children === "You haven’t sent a message in this chat yet."));
    assert.equal(subscriptions, 1);
  } finally { scope.dispose(); bridge.paseo = undefined; bridge.history = undefined; }
  assert.equal(subscriptions, 0);
});

function readerFixture(platform = "ios") {
  const scope = new HookScope();
  const agentId = "reader-blocks";
  let epoch = "e";
  let dispatch!: (event: object) => void;
  const timeline = { subscribe(listener: typeof dispatch) {
    dispatch = listener;
    return Object.assign(() => {}, { ready: Promise.resolve() });
  } };
  bridge.paseo = { agents: { ref: () => ({ timeline }) } };
  const messages = [
    { type: "user_message", text: "First" },
    { type: "assistant_message", text: "Earlier answer", messageId: "reply" },
    { type: "user_message", text: "", images: [{ path: "/demo/image", fileName: "Photo" }] },
    { type: "user_message", text: "  **Last**\n\n[Guide](./guide.md) 📝  " },
  ];
  const requests: (number | undefined)[] = [];
  bridge.history = async input => {
    const cursor = (input as { cursor?: { seq: number } }).cursor;
    requests.push(cursor?.seq);
    return { agentId, epoch, startCursor: { epoch, seq: 1 }, hasOlder: false,
      entries: messages.map((item, i) => ({ item, seqEnd: i + 1 })).filter(e => !cursor || e.seqEnd < cursor.seq) };
  };
  const wrapper = new HookScope();
  const open = (revision: number, reviewKey?: string) => wrapper.run(() => module.exports.ResumePanel({
    host: { id: "host" }, params: { agentId, reviewKey }, workspaceId: "w", revision,
    layout: { platform, compact: true }, theme: { colors: new Proxy({}, { get: () => "#aaaaaa" }) },
  }));
  const panel = open(1);
  const render = () => descendants(scope.run(() => (panel.type as Card)(panel.props)));
  const list = () => render().find(node => node.type === "FlatList");
  const button = (label: string) => render().find(node => node.type === "Pressable" &&
    (node.props.accessibilityLabel === label || descendants(node).some(el => el.props.children === label)));
  const settle = () => new Promise<void>(resolve => setImmediate(resolve));
  const press = async (label: string) => {
    const control = button(label);
    assert.ok(control, label);
    assert.ok(!control.props.disabled, label);
    (control.props.onPress as () => void)();
    render(); await settle();
  };
  const mounted: HookScope[] = [];
  const mount = (index: number) => {
    const row = new HookScope();
    mounted.push(row);
    const { data, renderItem } = list()!.props;
    return () => descendants(row.renderCard(renderItem as Card, { item: (data as object[])[index] }));
  };
  const originalCopy = bridge.copy;
  const dispose = () => {
    scope.dispose();
    wrapper.dispose();
    mounted.forEach(row => row.dispose());
    bridge.paseo = bridge.history = undefined;
    bridge.copy = originalCopy;
  };
  render();
  return { open, panel, mount, list, messages, requests, button, press, settle, dispose, render,
    replace() { epoch = "replacement"; },
    current: () => (list()!.props.data as { text: string }[]).map(row => row.text).join("|"),
    emit: (type: string) => dispatch({ agentId, event: { type } }) };
}

test("opening a review from a chat tab preserves a dirty reader until the user finishes editing", async t => {
  const f = readerFixture();
  t.after(() => { f.dispose(); bridge.notices.length = 0; });
  f.messages.push({ type: "assistant_message", text: "Result", messageId: "current" });
  await f.settle();
  const item = (f.list()!.props.data as { slice: { editor?: object; view?: object } }[])[1];
  item.slice.editor = { atOpen: "Result", anchor: {}, draft: { read: () => "Keep my draft" } };
  item.slice.view = {};
  const guarded = f.open(2, "id:earlier");
  assert.equal(guarded.key, f.panel.key);
  assert.equal(bridge.notices.length, 1);
  item.slice.editor = undefined;
  assert.equal(f.open(2, "id:earlier").key, f.panel.key, "finishing the draft must not trigger a late jump");
  assert.notEqual(f.open(3, "id:earlier").key, f.panel.key);
});

test("the web reader only brings a clipped, focused editor back when the viewport shrinks", async t => {
  const f = readerFixture("web");
  f.messages.push({ type: "assistant_message", text: "Last photo", messageId: "m" });
  t.after(f.dispose);
  await f.settle();
  const frame = f.render().find(node => node.props.collapsable === false)!;
  let height = 800, bottom = 558, focused = true, moved = 0;
  (frame.props.ref as { current: object }).current = {
    getBoundingClientRect: () => ({ top: 44, bottom: height + 44 }),
  };
  const editor = { ownerDocument: { activeElement: {} }, contains: () => focused,
    getBoundingClientRect: () => ({ top: bottom - 150, bottom }), scrollIntoView: () => moved++ };
  const rows = f.list()!.props.data as { slice: { view?: object } }[];
  rows[1].slice.view = editor;
  const resize = (next: number) => {
    height = next;
    (frame.props.onLayout as Card)({ nativeEvent: { layout: { height } } });
  };
  resize(800);
  resize(650);
  assert.equal(moved, 0);
  resize(466);
  assert.equal(moved, 1);
  resize(466);
  focused = false;
  resize(380);
  focused = true;
  resize(600);
  bottom = 300;
  resize(370);
  assert.equal(moved, 1);
});

test("reader settings are updated once after scrolling stops and never with the text of the reply", async t => {
  bridge.settings = { marks: [] };
  const f = readerFixture();
  const secret = "PRIVATE TEXT ".repeat(30);
  f.messages.push({ type: "assistant_message", text: secret, messageId: "msg" });
  t.after(() => { f.dispose(); bridge.settings = undefined; bridge.positionWrites.length = 0; timers.clear(); });
  await f.settle();
  const list = f.list()!.props;
  const item = (list.data as { slice: { anchors: Map<number, object> } }[])[1];
  const measure = (y: number) => ({ measureInWindow: (callback: (x: number, y: number) => void) => callback(0, y) });
  const frame = f.render().find(node => node.props.collapsable === false)!;
  (frame.props.ref as { current: object }).current = measure(100);
  item.slice.anchors = new Map([[0, measure(-40)], [1, measure(86)], [2, measure(195)]]);
  (list.onViewableItemsChanged as Card)({ viewableItems: [{ item, index: 1 }] });
  const scroll = () => (list.onScroll as Card)({ nativeEvent: { contentOffset: { y: 180 } } });
  for (let i = 0; i < 80; i++) scroll();
  assert.equal(bridge.positionWrites.length, 0);
  const pending = [...timers.values()].filter(timer => timer.delay === 350);
  assert.equal(pending.length, 1);
  pending[0].callback();
  assert.equal(bridge.positionWrites.length, 1);
  const [mark] = bridge.positionWrites[0].marks;
  assert.equal(mark.agent, "reader-blocks");
  assert.equal(mark.prompt, 4);
  assert.equal(mark.seq, 5);
  assert.equal(mark.paragraph, 1);
  assert.doesNotMatch(JSON.stringify(bridge.positionWrites), /PRIVATE TEXT/);
  scroll();
  await f.press("Previous block");
  f.render();
  for (const timer of timers.values()) if (timer.delay === 350) timer.callback();
  assert.equal(bridge.positionWrites.length, 1, "an older view cannot overwrite the next block's marker");
});

test("overlapping saves keep only the latest settled position and merge other device markers", async t => {
  bridge.settings = { marks: [] };
  bridge.saving = true;
  const f = readerFixture();
  t.after(() => {
    f.dispose(); bridge.settings = undefined; bridge.saving = false; bridge.positionWrites.length = 0; timers.clear();
  });
  f.messages.push({ type: "assistant_message", text: "One" }, { type: "assistant_message", text: "Two" });
  await f.settle();
  const list = f.list()!.props;
  for (const index of [1, 2]) {
    const item = (list.data as object[])[index];
    (list.onViewableItemsChanged as Card)({ viewableItems: [{ item, index }] });
    (list.onScroll as Card)({ nativeEvent: { contentOffset: { y: 180 * index } } });
    [...timers.values()].findLast(timer => timer.delay === 350)!.callback();
  }
  assert.equal(bridge.positionWrites.length, 0);
  const other = readingMark("elsewhere", "other", "x", { seq: 1, kind: "user", text: "Hi" },
    { seq: 3, kind: "reply", text: "Hello" }, 0);
  bridge.settings = { marks: [other] };
  bridge.saving = false;
  f.render();
  assert.equal(bridge.positionWrites.length, 1);
  assert.deepEqual(Array.from(bridge.positionWrites[0].marks, mark => mark.seq), [6, 3]);
});

test("a bookmark can land in a prior block, measuring the actual paragraph after the list mounts", async t => {
  const mark = readingMark("host", "reader-blocks", "e", { seq: 1, kind: "user", text: "First" },
    { seq: 2, kind: "reply", text: "Earlier answer", messageId: "reply" }, 0);
  bridge.settings = { marks: [mark] };
  const f = readerFixture();
  t.after(() => { f.dispose(); bridge.settings = undefined; });
  await f.settle();
  const header = f.list()!.props.ListHeaderComponent as Element;
  assert.equal(header.type, "Pressable");
  (header.props.onPress as () => void)();
  f.render(); await f.settle();
  const jumps: number[] = [];
  const list = f.list()!.props;
  const inner = {};
  (list.innerViewRef as { current: object }).current = inner;
  (list.ref as { current: object }).current = { scrollToOffset: ({ offset }: { offset: number }) => jumps.push(offset) };
  assert.equal(f.current(), "First|Earlier answer");
  const item = (list.data as { slice: { anchors: Map<number, object>; onMount?(): void } }[])[1];
  item.slice.anchors = new Map([[0, { measureLayout: (parent: object, read: (x: number, y: number) => void) => {
    assert.equal(parent, inner); read(0, 1300);
  } }]]);
  item.slice.onMount!();
  assert.deepEqual(jumps, [1292]);
  // The target may be at the current, temporary bottom of a virtual list.
  (list.onContentSizeChange as Card)({});
  assert.deepEqual(jumps, [1292, 1292]);
  (list.onScrollBeginDrag as Card)({});
  (list.onContentSizeChange as Card)({});
  assert.deepEqual(jumps, [1292, 1292], "stop jumping when the user takes over");
  assert.equal(f.button("Next block")!.props.disabled, false);
  assert.equal(f.list()!.props.ListHeaderComponent, null);
});

test("a bookmark in an already mounted row realigns when later cells extend the list", async t => {
  const prompt = { seq: 4, kind: "user" as const, text: "Last" };
  const reply = { seq: 5, kind: "reply" as const, text: "Answer", messageId: "reply-5" };
  bridge.settings = { marks: [readingMark("host", "reader-blocks", "e", prompt, reply, 0)] };
  const f = readerFixture();
  t.after(() => { f.dispose(); bridge.settings = undefined; });
  f.messages.push({ type: "assistant_message", text: reply.text, messageId: reply.messageId });
  await f.settle();
  const list = f.list()!.props;
  const item = (list.data as { slice: { anchors: Map<number, object> } }[])[1];
  const jumps: number[] = [];
  let maximum = 23;
  (list.innerViewRef as { current: object }).current = {};
  (list.ref as { current: object }).current = {
    scrollToOffset: ({ offset }: { offset: number }) => jumps.push(Math.min(offset, maximum)),
  };
  item.slice.anchors = new Map([[0, {
    measureLayout: (_: object, read: (x: number, y: number) => void) => read(0, 293),
  }]]);
  const jump = (list.ListHeaderComponent as Element).props.onPress as () => void;
  jump(); f.render();
  assert.deepEqual(jumps, [23]);
  // The initial size notification can arrive *after* the first jump.
  const measured = list.onContentSizeChange as (width: number, height: number) => void;
  measured(393, 767);
  assert.equal(jumps.at(-1), 23);
  maximum = 285;
  measured(393, 1029);
  assert.equal(jumps.at(-1), 285);
  jump(); f.render();
  const count = jumps.length;
  (list.onScrollBeginDrag as Card)({});
  measured(393, 1300);
  assert.equal(jumps.length, count, "do not override a manual scroll");
});

test("a held reader arrow waits for web release so the touch cannot dismiss the sheet", async () => {
  for (const platform of ["web", "ios"]) {
    const f = readerFixture(platform);
    try {
      await f.settle();
      const arrow = f.button("Previous block")!.props;
      const menu = () => f.render().find(node => typeof node.props.toggle === "function" && node.props.locate);
      (arrow.onLongPress as Card)({});
      if (platform === "web") {
        assert.equal(menu()?.props.mode, undefined);
        (arrow.onPressOut as Card)({});
      }
      assert.equal(menu()?.props.mode, "index");
      assert.equal(f.requests.length, 1);
      (menu()!.props.close as () => void)();
      (arrow.onPressOut as Card | undefined)?.({});
      assert.equal(menu()?.props.mode, undefined);
      await f.press("Previous block");
      assert.equal(f.requests.length, 2);
    } finally { f.dispose(); }
  }
});

test("the results switch exposes its checked state on web and native", async t => {
  const f = readerFixture();
  t.after(f.dispose);
  await f.settle();
  for (const checked of [false, true]) {
    await f.press("Reading options");
    const panel = f.render().find(node => typeof node.props.toggle === "function" && node.props.locate)!;
    const child = new HookScope().renderCard(panel.type as Card, panel.props).props.children as Element;
    const content = new HookScope().renderCard(child.type as Card, child.props);
    const option = descendants(content).find(node => node.props.title === "Results only")!;
    const control = new HookScope().renderCard(option.type as Card, option.props).props;
    assert.equal(control.accessibilityRole, "switch");
    assert.equal((control.accessibilityState as { checked: boolean }).checked, checked);
    assert.equal(control["aria-checked"], checked);
    (control.onPress as () => void)();
  }
});

test("reader options hide progress on demand, restore the right response for pending notes and keep the latest block", async t => {
  const f = readerFixture();
  t.after(() => { f.dispose(); bridge.notices.length = 0; });
  f.messages.push({ type: "assistant_message", messageId: "draft", text: "Checking" },
    { type: "assistant_message", messageId: "done", text: "Result" });
  await f.settle();
  const options = async () => {
    await f.press("Reading options");
    const menu = f.render().find(node => typeof node.props.toggle === "function" && node.props.locate)!;
    return menu.props as { toggle(): void; locate(comment: object): void; results: boolean };
  };
  (await options()).toggle();
  assert.match(f.current(), /Last[\s\S]+\|Result$/);
  assert.doesNotMatch(f.current(), /Checking/);
  const menu = await options();
  assert.ok(menu.results);
  menu.locate({ id: "c", messageId: "draft", paragraphIndex: 0 });
  assert.match(f.current(), /\|Checking\|Result$/);
  assert.equal(f.requests.length, 1, "a local jump or filter must not refetch history");
  f.emit("turn_completed");
  assert.ok(f.button("Read updates"), "a native turn can end without another message");
  assert.equal(f.requests.length, 1);
  (await options()).locate({ id: "other", messageId: "gone", paragraphIndex: 0 });
  f.render(); await f.settle();
  assert.match(f.current(), /\|Checking\|Result$/);
  assert.ok(bridge.notices.some(text => text.includes("no longer available")));
});

test("the options scroll with a long list of notes so a short viewport can reach the last comment", async t => {
  const f = readerFixture();
  const agentId = "reader-blocks";
  const notes = Array.from({ length: 60 }, (_, i) => ({
    agentId, id: "landscape-" + i, messageId: "reply", paragraphIndex: i, paragraphText: "Source",
    status: "pending" as const, createdAt: "2026-01-02", text: "Note " + i, revision: 1,
  }));
  const menu = new HookScope(), options = new HookScope();
  t.after(() => {
    options.dispose(); menu.dispose(); f.dispose();
    module.exports.hydrate(agentId, [], notes.map(note => note.id));
  });
  module.exports.hydrate(agentId, notes);
  await f.settle();
  await f.press("Reading options");
  const panel = f.render().find(node => typeof node.props.toggle === "function" && node.props.locate)!;
  const child = menu.renderCard(panel.type as Card, panel.props).props.children as Element;
  const content = options.renderCard(child.type as Card, child.props);
  const list = descendants(content).find(node => node.type === "FlatList")!;
  assert.equal((list.props.data as object[]).length, notes.length);
  assert.ok(descendants(list.props.ListHeaderComponent).some(node => node.props.title === "Results only"),
    "fixed actions leave too little room to scroll in landscape");
  assert.ok(!(list.props.contentContainerStyle as { gap?: number }).gap,
    "the end of the render window must always intersect a measured row");
});

test("Resume copies the original user text and never offers to copy an attachment placeholder", async t => {
  const f = readerFixture();
  t.after(f.dispose);
  const copied: string[] = [];
  bridge.copy = async text => { copied.push(text); };
  await f.settle();
  const card = f.mount(0);
  const control = card().find(node => node.props.accessibilityLabel === "Copy user message");
  assert.ok(control);
  (control.props.onPress as () => void)();
  await f.settle();
  assert.deepEqual(copied, [f.messages[3].text]);
  assert.ok(card().some(node => node.props.accessibilityLabel === "User message copied"));
  await f.press("Previous block");
  assert.ok(!f.mount(0)().some(node => node.props.accessibilityLabel === "Copy user message"));
});

test("after a replacement during a disconnect, Retry can leave a stale reader bookmark", async t => {
  const f = readerFixture();
  t.after(f.dispose);
  await f.settle();
  await f.press("Previous block");
  f.emit("subscription_restored");
  f.replace();
  f.messages.push({ type: "user_message", text: "New conversation" });
  await f.press("Retry");
  assert.equal(f.list(), undefined, "a bookmark cannot cross timeline epochs");
  await f.press("Retry");
  assert.deepEqual(f.requests, [undefined, 4, 4, undefined]);
  assert.equal(f.current(), "New conversation");
});

test("reader arrows navigate in place, guard drafts, and return to the newest message on request", async t => {
  const f = readerFixture();
  t.after(f.dispose);
  await f.settle();
  const original = f.list()!.key;
  assert.equal(f.button("Next block")?.props.disabled, true);
  await f.press("Previous block");
  assert.notEqual(f.list()!.key, original);
  assert.equal(f.current(), "");
  await f.press("Previous block");
  assert.equal(f.current(), "First|Earlier answer");
  assert.equal(f.button("Previous block")?.props.disabled, true);
  assert.deepEqual(f.requests, [undefined, 4, 3]);
  const reply = f.mount(1);
  (reply().find(n => n.props.accessibilityLabel === "Comment on entire response")!.props.onPress as () => void)();
  (reply().find(n => n.props.onChangeText)!.props.onChangeText as (v: string) => void)("Keep me");
  await f.press("Next block");
  await f.press("Latest block");
  assert.equal(f.current(), "First|Earlier answer");
  f.emit("subscription_restored");
  assert.equal(f.list(), undefined);
  await f.press("Retry");
  assert.equal(f.current(), "First|Earlier answer");
  assert.deepEqual(f.requests, [undefined, 4, 3, 3]);
  const restored = f.mount(1);
  assert.equal(restored().find(n => n.props.onChangeText)!.props.value, "Keep me");
  (restored().find(n => n.props.onChangeText)!.props.cancel as () => void)();
  restored();
  f.messages.push({ type: "user_message", text: "New" });
  f.emit("updated");
  assert.equal(f.current(), "First|Earlier answer");
  await f.press("Next block");
  assert.equal(f.current(), "");
  await f.press("Next block");
  assert.equal(f.current(), f.messages[3].text);
  await f.press("Previous block");
  await f.press("Read updates");
  assert.equal(f.current(), "New");
  assert.equal(f.button("Next block")?.props.disabled, true);
});

test("the reader restores unsaved comments after reconnect only on the exact same source", async t => {
  const agentId = "reader-reconnect";
  const scope = new HookScope();
  let dispatch!: (event: object) => void;
  const timeline = { subscribe(listener: typeof dispatch) {
    dispatch = listener;
    return Object.assign(() => {}, { ready: Promise.resolve() });
  } };
  bridge.paseo = { agents: { ref: () => ({ timeline }) } };
  let offline = false, epoch = "a";
  const prompt = { type: "user_message", text: "First" };
  const reply = { type: "assistant_message", text: "Reply", messageId: "original" };
  bridge.history = async () => {
    if (offline) throw new Error("offline");
    return { agentId, epoch, startCursor: null, hasOlder: false,
      entries: [prompt, reply].map((item, i) => ({ item, seqEnd: i + 1 })) };
  };
  t.after(() => { scope.dispose(); bridge.paseo = undefined; bridge.history = undefined; });
  const panel = new HookScope().run(() => module.exports.ResumePanel({ host: { id: "host" }, params: { agentId }, workspaceId: "w",
    layout: { platform: "ios", compact: true }, theme: { colors: new Proxy({}, { get: () => "#aaaaaa" }) } }));
  const render = () => descendants(scope.run(() => (panel.type as Card)(panel.props)));
  const list = () => render().find(node => node.type === "FlatList")?.props;
  const mount = () => {
    const row = new HookScope();
    t.after(() => row.dispose());
    const { data, renderItem } = list()!;
    return () => descendants(row.renderCard(renderItem as Card, { item: (data as object[])[1] }));
  };
  const settle = () => new Promise<void>(resolve => setImmediate(resolve));
  const retry = async () => {
    assert.equal(list(), undefined, "a disconnected snapshot must not be editable");
    const button = render().find(n => n.type === "Pressable" && descendants(n).some(el => el.props.children === "Retry"));
    (button!.props.onPress as () => void)();
    render(); await settle();
  };
  render(); await settle();
  for (const change of ["same", "offline", "text", "id", "prompt", "epoch", "rewind", "replacement"]) {
    const card = mount();
    (card().find(n => n.props.accessibilityLabel === "Comment on entire response")!.props.onPress as () => void)();
    (card().find(n => n.props.onChangeText)!.props.onChangeText as (v: string) => void)("Draft " + change);
    assert.equal(card().find(n => n.props.onChangeText)!.props.value, "Draft " + change);
    dispatch({ agentId, event: { type: ["rewind", "replacement"].includes(change) ? change : "subscription_restored" } });
    if (change === "offline") { offline = true; await retry(); offline = false; }
    if (change === "text") reply.text += "!";
    if (change === "id") reply.messageId = "next";
    if (change === "prompt") prompt.text = "Second";
    if (change === "epoch") epoch = "b";
    await retry();
    const restored = mount();
    const field = restored().find(n => n.props.onChangeText);
    if (change === "same" || change === "offline") {
      assert.equal(field?.props.value, "Draft " + change);
      assert.equal(field?.props.autoFocus, false);
      (field!.props.cancel as () => void)();
      assert.equal(restored().some(n => n.props.onChangeText), false);
    } else assert.equal(field, undefined, change);
  }
});

test("single text paragraphs keep links and touch handlers without a stack of layout views", t => {
  const theme = { colors: new Proxy({}, { get: () => "#aaaaaa" }) };
  const onChunkPress = () => {};
  const render = (text: string, compact = true, palette = theme) => {
    const scope = new HookScope();
    t.after(() => scope.dispose());
    const nodes = descendants(scope.run(() => module.exports.MarkdownText({
      text, theme: palette, compact, onChunkPress, selectable: false,
    })));
    const span = nodes.find(n => n.props.onPress === onChunkPress);
    return { span, nodes };
  };
  const a = render("See [the manual](https://example.com/guide)");
  assert.ok(a.span);
  assert.equal(a.span.props.selectable, false);
  assert.deepEqual(Array.from((a.span.props.children as Element).props.tokens as object[], token => (token as { type: string }).type),
    ["text", "link"]);
  const b = render("Second paragraph");
  assert.equal(b.span?.props.style, a.span.props.style);
  assert.notEqual(render("Desktop", false).span?.props.style, a.span.props.style);
  assert.notEqual(render("Theme change", true, { ...theme }).span?.props.style, a.span.props.style);
  assert.equal(a.nodes.filter(node => node.type === "View").length, 0);
  assert.ok(render("![Photo](~/a.png)").nodes.some(n => n.props.images));
});

test("reader slices preserve chat anchors, draft text, Markdown references and one queued send", async t => {
  const agentId = "reader-edits", scope = new HookScope();
  const time = new Date(0).toISOString();
  const paragraphs = Array.from({ length: 128 }, (_, i) => `Passage ${i} with a [link][doc] and **emphasis**`);
  paragraphs.push("```ts\nconst open = true;\n\nconst close = false;\n```");
  const text = paragraphs.join("\n\n") + "\n\n[doc]: /guide.md";
  const replies = [{ type: "user_message", text: "Question" },
    { type: "assistant_message", text, messageId: "long" },
    { type: "assistant_message", text: "Summary", messageId: "short" }];
  const sent: string[] = [];
  bridge.agents.push({ id: agentId, hostId: "host", title: "Test", status: "running" });
  const timeline = { subscribe: () => Object.assign(() => {}, { ready: Promise.resolve() }) };
  bridge.paseo = { agents: { ref: () => ({ timeline, send: async (body: string, options: { activeTurnBehavior: string }) =>
    sent.push(options.activeTurnBehavior + " " + body) }) } };
  bridge.history = async () => ({ agentId, epoch: "e", startCursor: null, hasOlder: false,
    entries: replies.map((item, i) => ({ item, seqEnd: i + 1, timestamp: time })) });
  const sync = module.exports.registerReviewSync({
    subscribe: () => Object.assign(() => {}, { ready: Promise.resolve() }),
    rpc: async () => ({ epoch: "live", buckets: [] }),
  } as unknown as Parameters<typeof module.exports.registerReviewSync>[0], true);
  const rows: HookScope[] = [];
  t.after(async () => {
    rows.forEach(row => row.dispose());
    scope.dispose(); await sync.dispose();
    bridge.paseo = undefined; bridge.history = undefined; bridge.agents.pop();
    bridge.notices.length = bridge.errors.length = 0;
  });
  const panel = new HookScope().run(() => module.exports.ResumePanel({ host: { id: "host" }, params: { agentId }, workspaceId: "w",
    layout: { platform: "ios", compact: true }, theme: { colors: new Proxy({}, { get: () => "#aaaaaa" }) } }));
  const render = () => descendants(scope.run(() => (panel.type as Card)(panel.props)));
  render();
  await new Promise<void>(resolve => setImmediate(resolve));
  const list = () => render().find(node => node.type === "FlatList")!.props;
  const { data, renderItem } = list() as { data: object[]; renderItem: Card };
  assert.ok(Number(list().initialNumToRender) <= 3);
  assert.equal(list().windowSize, 3, "one extra screen on either side of the mobile viewport");
  assert.ok(data.length > 4, "a long single reply must not mount as one tall list cell");
  const mount = (item: object) => {
    const row = new HookScope();
    rows.push(row);
    return () => descendants(row.renderCard(renderItem, { item }));
  };
  const cells = Array.from(data, mount);
  const nodes = cells.map(cell => cell());
  const chunks = nodes.flat().filter(n => n.props.onCommentPress && n.props.messageId === "long");
  assert.deepEqual(chunks.map(n => n.props.paragraph), paragraphs);
  assert.deepEqual(chunks.map(n => n.props.index), paragraphs.map((_, i) => i));
  assert.equal((chunks[0].props.refs as Map<string, string>).get("doc"), "/guide.md");
  assert.equal(nodes[0].some(n => n.props.onSetEditing || n.props.accessibilityLabel === "Comment on entire response"), false);
  assert.equal(nodes.flat().filter(n => n.props.accessibilityLabel === "Comment on entire response").length, 2);
  assert.deepEqual(nodes.flat().filter(n => n.type === module.exports.FinalCardControls).map(n => n.props.text), [text, "Summary"]);
  const index = 97, part = chunks[index];
  const cellIndex = nodes.findIndex(row => row.includes(part));
  const input = (cell: () => Element[]) => descendants(cell().find(n => n.props.index === index)?.props.editorNode)
    .find(n => n.props.onChangeText)?.props;
  const tap = (timeStamp: number) => (part.props.onCommentPress as (anchor: object, event: object) => void)(
    { paragraphIndex: index, paragraphText: paragraphs[index] }, { timeStamp });
  tap(1);
  assert.equal(input(cells[cellIndex]), undefined);
  tap(210);
  (input(cells[cellIndex])!.onChangeText as (text: string) => void)("Fix this link");
  assert.equal(rows[cellIndex].changed, false, "typing should update the fields without invalidating the reply");
  assert.equal(input(cells[cellIndex])!.value, "Fix this link");
  rows[cellIndex].dispose();
  const jumps: number[] = [];
  const viewport = {};
  const listProps = list();
  (listProps.ref as { current: object }).current = {
    scrollToIndex({ index }: { index: number }) { jumps.push(index); },
    scrollToOffset({ offset }: { offset: number }) { jumps.push(offset); },
  };
  assert.ok(listProps.innerViewRef);
  (listProps.innerViewRef as { current: object }).current = viewport;
  const refresh = render().find(node => node.props.accessibilityLabel === "Refresh")!;
  (refresh.props.onPress as () => void)();
  assert.deepEqual(jumps, [cellIndex]);
  // After reconnect, a restored draft can be past the last measured row.
  const miss = listProps.onScrollToIndexFailed as (info: object) => void;
  const resized = listProps.onContentSizeChange as () => void;
  assert.equal(typeof miss, "function");
  miss({ index: cellIndex, highestMeasuredFrameIndex: 2, averageItemLength: 190 });
  assert.ok(jumps[1] > 0);
  resized();
  assert.equal(jumps[2], cellIndex);
  resized();
  assert.equal(jumps.length, 3, "a completed request does not keep moving the list");
  miss({ index: cellIndex, highestMeasuredFrameIndex: 2, averageItemLength: 190 });
  (listProps.onScrollBeginDrag as () => void)();
  resized();
  assert.equal(jumps.length, 4, "manual scrolling cancels the pending jump");
  (refresh.props.onPress as () => void)();
  assert.equal(jumps[4], cellIndex);
  const remount = mount(data[cellIndex]);
  assert.equal(input(remount)!.value, "Fix this link");
  assert.equal(input(remount)!.autoFocus, false, "scrolling back must not summon the keyboard");
  const editor = remount().find(n => n.props.index === index)?.props.editorNode as Element;
  const attach = editor.props.ref as (node: object | null) => void;
  const field = { measureLayout(parent: object, read: (x: number, y: number) => void) {
    assert.equal(parent, viewport);
    read(0, 4208);
  } };
  attach(field);
  assert.equal(jumps.length, 6);
  assert.ok(jumps[5] > 4000 && jumps[5] < 4208, "move to the exact editor inside the recovered cell");
  attach(null);
  attach(field);
  resized();
  assert.equal(jumps.length, 6, "subsequent remounts during scrolling must not reposition the reader");
  (input(remount)!.save as () => void)();
  assert.equal(input(remount), undefined);
  const saved = () => module.exports.getCommentsForAgent(agentId);
  assert.equal(saved()[0].messageId, "long");
  assert.equal(saved()[0].paragraphIndex, index);
  assert.equal(saved()[0].paragraphText, paragraphs[index]);
  assert.equal(saved()[0].status, "pending");
  const annotations = (cell: () => Element[]) => cell().find(n => n.props.index === index)!.props.comments as unknown[];
  const displayed = annotations(remount);
  assert.equal(displayed.length, 1, "saving must replace the empty snapshot for the whole reply");
  assert.equal(annotations(mount(data[cellIndex])), displayed,
    "returning to a reader slice should reuse the resolved anchors for that document");
  assert.equal(list().renderItem, renderItem);
  const reload = async () => {
    (refresh.props.onPress as () => void)();
    render();
    await new Promise<void>(resolve => setImmediate(resolve));
    return list().data as object[];
  };
  replies.push({ type: "assistant_message", text: "Later answer", messageId: "tail" });
  const appended = await reload();
  assert.equal(appended.length, data.length + 1);
  assert.ok(data.slice(1).every((item, index) => item === appended[index + 1]),
    "appending a reply must not rebuild earlier paragraphs or their review scopes");
  replies[3].text = "Changed in place";
  const changed = await reload();
  assert.notEqual(changed.at(-1), appended.at(-1));
  assert.equal(changed[cellIndex], data[cellIndex]);
  const short = cells.at(-1)!;
  (short().find(n => n.props.accessibilityLabel === "Comment on entire response")!.props.onPress as () => void)();
  (short().find(n => n.props.onChangeText)!.props.onChangeText as (value: string) => void)("Good summary");
  (short().find(n => n.props.onChangeText)!.props.save as () => void)();
  assert.ok(!short().some(n => n.props.onChangeText));
  assert.equal(saved()[1].target?.kind, "response");
  assert.equal(saved()[1].messageId, "short");
  const send = render().find(n => String(n.props.accessibilityLabel).startsWith("Queue review"));
  assert.ok(send && !send.props.disabled);
  (send.props.onPress as () => void)();
  (send.props.onPress as () => void)();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(sent.length, 1);
  assert.equal(sent[0], 'queue Review:\n\n[1] On: "Entire response: Summary"\nComment: "Good summary"\n\n' +
    `[2] On: "${paragraphs[index]}"\nComment: "Fix this link"`);
  assert.ok(saved().every(c => c.status === "sent"));
  assert.ok(!render().some(n => String(n.props.accessibilityLabel).startsWith("Queue review")));
});

test("phone and tablet selection opens the whole reply without changing copy or the selected text", () => {
  for (const compact of [true, false]) {
    const scope = new HookScope();
    const original = "**First**\n\nlongIdentifierWithoutSpaces 🖐🏾\n\nLast paragraph";
    const copied: string[] = [];
    bridge.copy = async text => { copied.push(text); };
    const render = (text = original) => descendants(scope.run(() => module.exports.FinalCardControls({
      platform: "ios", compact, hoverKey: "card", text, timestamp: new Date(0),
      theme: { colors: new Proxy({}, { get: () => "#aaaaaa" }) },
    })));
    try {
      const buttons = render();
      assert.ok(!buttons.some(node => node.type === "Modal"));
      const select = buttons.find(node => node.props.accessibilityLabel === "Select text");
      assert.ok(select);
      (select.props.onPress as () => void)();
      assert.deepEqual(copied, []);
      const open = render(original + " updated");
      const sheet = open.find(node => node.type === "Modal");
      assert.equal(sheet?.props.open, true);
      assert.equal(open.find(node => node.type === "Markdown")?.props.children, original);
      (sheet.props.onOpenChange as (open: boolean) => void)(false);
      const closed = render();
      assert.ok(!closed.some(node => node.type === "Markdown"));
      const copy = closed.find(node => node.props.accessibilityLabel === "Copy agent response")!;
      (copy.props.onPress as () => void)();
      assert.deepEqual(copied, [original]);
    } finally { scope.dispose(); }
  }
});

test("a wide touch browser exposes text actions without a mouse hover", () => {
  const scope = new HookScope();
  device.maxTouchPoints = 5;
  const props = { platform: "web", compact: false, hoverKey: "card", text: "A test response",
    timestamp: new Date(0), theme: { colors: new Proxy({}, { get: () => "#aaaaaa" }) } };
  const opacity = () => (scope.run(() => module.exports.FinalCardControls(props)).props.style as { opacity: number }).opacity;
  try {
    assert.equal(opacity(), 1);
    device.maxTouchPoints = 0;
    assert.equal(opacity(), 0);
  } finally { delete device.maxTouchPoints; scope.dispose(); }
});

test("reader touch controls have independent targets on phones and tablets", () => {
  for (const platform of ["ios", "android", "web"]) for (const compact of [true, false]) {
    const scope = new HookScope();
    device.maxTouchPoints = 5;
    try {
      const tree = scope.run(() => module.exports.FinalCardControls({
        platform, compact, text: "One answer", timestamp: new Date(0),
        theme: { colors: new Proxy({}, { get: () => "#aaaaaa" }) },
      }));
      const buttons = descendants(tree).filter(node => node.type === "Pressable");
      assert.deepEqual(buttons.map(b => b.props.accessibilityLabel), ["Select text", "Copy agent response"]);
      for (const button of buttons) {
        const { minWidth, minHeight } = button.props.style as { minWidth: number; minHeight: number };
        assert.ok(minWidth >= 44 && minHeight >= 44, String(button.props.accessibilityLabel));
      }
    } finally { delete device.maxTouchPoints; scope.dispose(); }
  }
});

test("phone and tablet user cards copy the original Markdown and confirm only clipboard success", async () => {
  const text = '**Hola**\n\n```ts\nconst price = "20 €";\n```';
  for (const OS of ["ios", "android"]) for (const compact of [true, false]) {
    bridge.platform.OS = OS;
    const fixture = new Fixture(text, compact);
    try {
      assert.ok(fixture.button());
      const bubble = descendants(fixture.tree).find(node => node.props.testID === "inline-review-user-message");
      assert.ok(bubble);
      assert.equal(bubble.props.collapsable, OS === "ios" ? false : undefined);
      const card = bubble.props.style as Record<string, number | string>;
      assert.equal(card.paddingHorizontal, compact ? 8 : 12);
      assert.equal(((fixture.tree as Element).props.style as { marginHorizontal: number }).marginHorizontal, -8);
      const sender = descendants(bubble).find(node => node.props.children === "You");
      assert.equal((sender?.props.style as { marginLeft: number }).marginLeft + card.paddingHorizontal, 8);
      assert.equal(card.alignSelf, "flex-end");
      assert.equal(card.maxWidth, "100%");
      assert.equal(card.borderLeftWidth, 5);
      assert.equal(card.borderRightWidth, 5);
      assert.equal(card.borderRightColor, card.borderLeftColor);
      const footer = descendants(fixture.tree).find(node => Array.isArray(node.props.children) && node.props.children.includes(fixture.button()));
      const layout = footer?.props.style as Record<string, number>;
      assert.equal(layout.gap, 8);
      assert.equal(layout.marginRight + Number(card.paddingHorizontal), 12);
      assert.equal(layout.marginBottom + Number(card.paddingBottom) + (fixture.button().props.style as { minHeight: number }).minHeight / 2, 13);
      assert.ok(descendants(fixture.tree).some(node => node.type === "Text" && node.props.children === "You"));
      assert.equal(descendants(fixture.tree).find(node => node.type === "Markdown")?.props.children, text);
      assert.equal(fixture.button().props.accessibilityLabel, "Copy user message");
      const target = fixture.button().props.style as { minHeight: number; minWidth: number };
      const hitSlop = (fixture.button().props.hitSlop as number | undefined) ?? 0;
      assert.ok(target.minHeight >= 32 && target.minWidth + hitSlop * 2 >= 44);
      assert.ok(target.minWidth <= 20, "the icon-only control must not retain the text button's empty width");
      fixture.press();
      assert.equal(fixture.requests[0].text, text);
      assert.equal(fixture.copied(), false);
      fixture.requests[0].resolve(); await fixture.settle();
      assert.equal(fixture.copied(), true);
      assert.equal(fixture.button().props.accessibilityLabel, "User message copied");
      assert.equal(timers.values().next().value?.delay, 1600);
      for (const [id, timer] of timers) { timers.delete(id); timer.callback(); }
      fixture.render();
      assert.equal(fixture.copied(), false);
    } finally { fixture.dispose(); }
  }
});

test("folded rows follow the native and web touch gutters without widening mouse layouts", () => {
  const previous = bridge.platform.OS;
  try {
    for (const [platform, touch, phone, tablet] of [
      ["ios", 0, -8, -8], ["android", 0, -8, -8], ["web", 5, -4, -8], ["web", 0, 0, 0],
    ] as const) {
      bridge.platform.OS = platform;
      device.maxTouchPoints = touch;
      for (const sender of ["review", { id: "peer", title: "Test runner" }] as const) {
        const fixture = new Fixture('Review:\n\n[1] On: "Text"\nComment: "Keep it"', true, sender);
        try {
          for (const compact of [true, false, true]) {
            fixture.props.layout = { platform, compact };
            fixture.render();
            const style = (fixture.tree as Element).props.style as Record<string, unknown>;
            assert.equal(style.marginHorizontal, compact ? phone : tablet);
            assert.equal(fixture.button().props["aria-expanded"], false);
          }
        } finally { fixture.dispose(); }
      }
    }
  } finally { bridge.platform.OS = previous; delete device.maxTouchPoints; }
});

test("clipboard rejection keeps the copy action available and reports the failure", async () => {
  const fixture = new Fixture("Message");
  try {
    fixture.press(); fixture.requests[0].reject(new Error("Clipboard denied")); await fixture.settle();
    assert.equal(fixture.copied(), false);
    assert.deepEqual(bridge.errors, ["Could not copy the message."]);
    assert.equal(timers.size, 0);
    fixture.press(); fixture.requests[1].resolve(); await fixture.settle();
    assert.equal(fixture.copied(), true);
  } finally { fixture.dispose(); }
});

test("repeated copies reset feedback and unmount cancels timers and late clipboard feedback", async () => {
  const fixture = new Fixture("First");
  fixture.press(); fixture.requests[0].resolve(); await fixture.settle();
  const firstTimer = timers.keys().next().value;
  fixture.props.item = { data: { messageId: "m", text: "Edited" } }; fixture.render();
  fixture.press(); fixture.requests[1].resolve(); await fixture.settle();
  assert.equal(fixture.requests[1].text, "Edited");
  assert.equal(timers.has(firstTimer!), false);
  assert.equal(timers.size, 1);
  fixture.press(); fixture.dispose();
  assert.equal(timers.size, 0);
  fixture.requests[2].resolve(); await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(timers.size, 0);
});

test("native user cards recover daemon image metadata omitted by the public transformer", async () => {
  bridge.platform.OS = "ios";
  bridge.provider = "codex";
  const fixture = new Fixture("Image attached");
  try {
    await fixture.settle();
    const rail = descendants(fixture.tree).find(node => typeof node.type === "function" && node.type.name === "UserImageAttachments");
    assert.ok(rail, "the recovered attachment must be visible inside our card");
    assert.equal((rail.props.images as Array<{ path: string }>)[0].path, "/daemon/photo.png");
  } finally { fixture.dispose(); bridge.provider = "claude"; }
});

test("four 80px thumbnails fit a 390px phone while tablets keep the wider gap", () => {
  const railScope = new HookScope();
  const fixture = new Fixture("Four photos");
  try {
    module.exports.publishTimelineUsers("4:hostagent", [{ user: {
      text: "Four photos", messageId: "m", timestamp: 0,
      images: Array.from({ length: 4 }, (_, n) => ({ path: "/paseo/" + n + ".png", alt: "Photo" })),
    } }]);
    for (const compact of [true, false]) {
      fixture.props.layout = { platform: "ios", compact };
      fixture.render();
      const rail = descendants(fixture.tree).find(node => node.props.images)!;
      const content = railScope.run(() => (rail.type as Card)(rail.props));
      const scroll = descendants(content).find(node => node.type === "ScrollView")!;
      const gap = (scroll.props.contentContainerStyle as { gap: number }).gap;
      const tiles = descendants(scroll).filter(node => node.props.accessibilityRole === "imagebutton");
      assert.equal(tiles.length, 4);
      assert.ok(tiles.every(tile => (tile.props.style as { width: number }).width === 80));
      assert.equal(gap, compact ? 6 : 8);
      if (compact) {
        const row = (fixture.tree as Element).props.style as { marginHorizontal: number };
        const bubble = descendants(fixture.tree).find(node => node.props.testID === "inline-review-user-message")!;
        const card = bubble.props.style as Record<string, number>;
        const inset = 20 + row.marginHorizontal + card.borderLeftWidth + card.paddingHorizontal;
        assert.ok(4 * 80 + 3 * gap <= 390 - 2 * inset);
      }
    }
  } finally { railScope.dispose(); fixture.dispose(); }
});

test("mobile uses public attachment metadata for every provider before session recovery", () => {
  for (const provider of ["codex", "claude"]) {
    bridge.provider = provider;
    const fixture = new Fixture("Uploaded image");
    try {
      module.exports.publishTimelineUsers("4:hostagent", [{ user: {
        text: "Uploaded image", messageId: "m", timestamp: 0,
        images: [{ path: "/paseo/attachment.png", alt: "Screenshot" }],
      } }]);
      fixture.render();
      const rail = descendants(fixture.tree).find(node => typeof node.type === "function" && node.type.name === "UserImageAttachments");
      assert.ok(rail);
      assert.equal((rail.props.images as Array<{ path: string }>)[0].path, "/paseo/attachment.png");
    } finally { fixture.dispose(); }
  }
});

function registeredCards() {
  const cards = new Map<string, Card>();
  module.exports.registerTimeline({
    addTimelineRenderer({ kind, Component }: { kind: string; Component: Card }) { cards.set(kind, Component); },
    addTimelineTransformer() {},
  }, Symbol(), []);
  return cards;
}

test("recycled rows isolate drafts, galleries and disclosures while a stream can acquire its ID", () => {
  const cards = registeredCards();
  for (const kind of ["inline-review", "inline-review-sent", "user-message-card"]) {
    const render = cards.get(kind)!;
    const scope = new HookScope();
    function key(id: string | null, agentId = "agent", hostId = "host", time = 1) {
      const props = { agentId, host: { id: hostId }, timestamp: new Date(time),
        item: { data: { messageId: id, text: "same text", phase: id ? "complete" : "streaming" } } };
      return scope.run(() => render(props)).key;
    }
    const stream = key(null);
    const original = key("one");
    if (kind === "inline-review") assert.equal(original, stream, "keep a live draft through ID assignment");
    assert.equal(key("one"), original);
    const second = key("two");
    assert.notEqual(second, original, kind + " changed message");
    const agent = key("two", "another");
    assert.notEqual(agent, second, kind + " changed agent");
    assert.notEqual(key("two", "another", "remote"), agent, kind + " changed host");
    assert.notEqual(key(null), key(null, "agent", "host", 2), kind + " different anonymous rows");
    scope.dispose();
  }
});

function draftFixture(compact = false) {
  const scope = new HookScope();
  const chunks = new Map<number, HookScope>();
  const render = registeredCards().get("inline-review")!;
  const props = {
    agentId: "agent", host: { id: "host" }, timestamp: new Date(0),
    item: { data: { messageId: "reply", text: "First\n\nSecond", phase: "complete" } },
    layout: { platform: "web", compact }, theme: { colors: new Proxy({}, { get: () => "#aaaaaa" }) },
  };
  function elements() {
    const row = scope.run(() => {
      const card = render(props);
      return (card.type as Card)(card.props);
    });
    return descendants(row);
  }
  const nodes = () => elements().filter(node => node.props.onSetEditing);
  const paragraphs = () => nodes().map(node => node.props);
  function start(index: number) {
    const paragraph = paragraphs()[index];
    (paragraph.onSetEditing as (next: object) => void)({ paragraphIndex: index, paragraphText: paragraph.paragraph, draft: "" });
  }
  function editor(index: number) {
    return descendants(paragraphs()[index].editorNode).find(node => node.props.onChangeText);
  }
  return {
    elements, paragraphs, start, layout: props.layout, data: props.item.data,
    markdown(index = 0) {
      const chunk = nodes()[index];
      const child = chunks.get(index) ?? new HookScope();
      chunks.set(index, child);
      const row = child.renderCard(chunk.type as Card, chunk.props);
      const elements = descendants(row);
      const md = elements.find(node => node.props.onTargetPress)?.props;
      // Simple lines own the text press, blocks delegate to MarkdownText
      // or the outer selectable press target on wide web layouts.
      if (!md) assert.equal(row.type, "Text");
      const onChunkPress = md ? md.onChunkPress ?? elements.find(node => node.type === "Pressable")?.props.onPress : row.props.onPress;
      assert.equal(typeof onChunkPress, "function");
      return { ...md, onChunkPress } as {
        onChunkPress(event: unknown): void;
        onListItemPress(index: number, text: string, event: unknown): void;
        onTargetPress(target: object, event: unknown, explicit?: boolean): void;
        onCodeLinePress(anchor: object, event: unknown): void;
      };
    },
    input: (index = 0) => editor(index)?.props,
    mount(index: number) {
      const field = editor(index)!;
      const childScope = new HookScope();
      return () => childScope.run(() => (field.type as Card)(field.props)).props;
    },
    update(text: string) { props.item.data.text = text; },
    dispose() { chunks.forEach(child => child.dispose()); scope.dispose(); module.exports.disposeTurnIndexes(); },
  };
}

const work = { type: "tool_call", callId: "shell", status: "completed" };
const peer = { ...work, callId: "delivery", agentMessage: { event: "message" } };
const prompt = { type: "user_message", messageId: "m", text: "Check" };
const answer = { type: "assistant_message", messageId: "reply", text: "First\n\nSecond" };
const first = { ...answer, messageId: "previous", text: "Ready" };

function activityTimeline(items: readonly (typeof peer | typeof prompt | typeof work | { type: string })[], scope = "4:hostagent") {
  const entries = items.map((item, index) => ({
    item, turnId: index === 0 ? "a" : index === 4 ? "c" : "b", seqEnd: index + 1,
  }));
  return module.exports.retainTurnIndex(scope, {
    subscribe: () => () => {}, refetch: async () => ({ agent: { status: "idle" }, entries }),
  });
}

test("reader reviews and peer messages keep the reader gutters even when the chat has work rows", async t => {
  const review = { ...prompt, text: 'Review:\n\n[1] On: "First"\nComment: "Try again"' };
  const report = { ...peer, agentMessage: { event: "message", sender: { id: "other", title: "QA" }, text: "Done" } };
  const release = activityTimeline([first, review, work, answer, report]);
  const timeline = { subscribe: () => Object.assign(() => {}, { ready: Promise.resolve() }) };
  bridge.paseo = { agents: { ref: () => ({ timeline }) } };
  t.after(() => { bridge.paseo = undefined; bridge.history = undefined; release(); module.exports.disposeTurnIndexes(); });
  const read = async (items: object[]) => {
    bridge.history = async () => ({ agentId: "agent", epoch: "e", startCursor: null, hasOlder: false,
      entries: items.map((item, i) => ({ item, seqEnd: i + 2, timestamp: new Date(0).toISOString() })) });
    const panel = new HookScope().run(() => module.exports.ResumePanel({ host: { id: "host" }, params: { agentId: "agent" }, workspaceId: "w",
      layout: { platform: "ios", compact: true }, theme: { colors: new Proxy({}, { get: () => "#aaaaaa" }) } }));
    const scope = new HookScope();
    t.after(() => scope.dispose());
    const render = () => scope.run(() => (panel.type as Card)(panel.props));
    render();
    await new Promise<void>(resolve => setImmediate(resolve));
    const { data, renderItem, ListFooterComponent } = descendants(render()).find(node => node.type === "FlatList")!.props;
    const margins = Array.from(data as object[], item => {
      const row = new HookScope();
      t.after(() => row.dispose());
      const card = row.renderCard(renderItem as Card, { item });
      const { marginHorizontal = 0, marginVertical = 0, marginTop = marginVertical, marginBottom = marginVertical } =
        card.props.style as Record<string, number>;
      return [card.props.testID ?? "reply", marginHorizontal, marginTop, marginBottom];
    });
    return { footer: Boolean(ListFooterComponent), margins };
  };
  const sent = ["inline-review-sent", 0, 6, 6];
  assert.deepEqual([await read([review, work]), await read([review, work, report, answer])], [
    { footer: true, margins: [sent] },
    { footer: false, margins: [sent, ["inline-review-agent-message", 0, 6, 6], ["reply", 0, 6, 6]] },
  ]);
});

test("touch cards reclaim only the space around turn actions and work, including on resize", async () => {
  for (const sender of [{ id: "agent-2", title: "Test" }, "review", undefined] as const) {
    const trigger = typeof sender === "object" ? peer : prompt;
    const release = activityTimeline([first, trigger, work, answer, prompt === trigger ? peer : prompt]);
    const incoming = new Fixture("Check", true, sender);
    const reply = draftFixture(true);
    try {
      reply.elements(); // mount the source fragment before the timeline arrives
      await incoming.settle();
      for (const [platform, touch, compact, expected] of [
        ["ios", 0, true, [46, 44]], ["android", 0, false, [61, 56]],
        ["web", 5, true, [46, 44]], ["web", 5, false, [61, 56]],
        ["web", 0, true, [76, 68]], ["web", 0, false, [76, 68]],
      ] as const) {
        device.maxTouchPoints = touch;
        incoming.props.layout = { platform, compact };
        incoming.render();
        Object.assign(reply.layout, { platform, compact });
        const triggerStyle = (incoming.tree as Element).props.style as Record<string, number>;
        const answerStyle = reply.elements().find(node => "hoverKey" in node.props)!.props.style as Record<string, number>;
        // Host footer = 20 inset + 24 controls + 32 clearance. Work = 16 + 32 + 16.
        assert.deepEqual([
          76 + (answerStyle.marginBottom ?? 0) + (triggerStyle.marginTop ?? 0),
          64 + (triggerStyle.marginBottom ?? 0) + answerStyle.marginTop,
        ], expected, platform);
        assert.ok(20 + (answerStyle.marginBottom ?? 0) >= 6);
        assert.ok(32 + (triggerStyle.marginTop ?? 0) >= 12);
        assert.ok(16 + (triggerStyle.marginBottom ?? 0) >= 6);
        assert.ok(16 + answerStyle.marginTop >= 6);
        if (sender) assert.equal((incoming.button().props.style as (state: object) => { minHeight: number })({}).minHeight, 46);
      }
    } finally { delete device.maxTouchPoints; release(); incoming.dispose(); reply.dispose(); }
  }
});

test("a plain reply between Agent finished and a steered message keeps its text and compact gutters", async () => {
  const notice = { ...work, callId: "done", name: "agent_finished" };
  const release = activityTimeline([first, notice, answer, peer, work]);
  const reply = draftFixture(true);
  const incoming = new Fixture("Check", true, { id: "agent-2", title: "Test" });
  try {
    reply.elements();
    await incoming.settle();
    for (const [platform, touch, compact, expected] of [
      ["ios", 0, true, [6, 46]], ["android", 0, false, [13, 61]],
      ["web", 5, true, [6, 46]], ["web", 5, false, [13, 61]], ["web", 0, true, [16, 76]],
    ] as const) {
      device.maxTouchPoints = touch;
      incoming.props.layout = { platform, compact };
      incoming.render();
      Object.assign(reply.layout, { platform, compact });
      const shell = reply.elements().find(node => "hoverKey" in node.props)!;
      const text = shell.props.style as Record<string, number>;
      const card = (incoming.tree as Element).props.style as Record<string, number>;
      assert.equal(shell.props.hoverKey, null);
      assert.equal(text.borderLeftWidth, undefined);
      assert.deepEqual([16 + (text.marginTop ?? 0), 76 + (text.marginBottom ?? 0) + (card.marginTop ?? 0)], expected);
    }
  } finally { delete device.maxTouchPoints; release(); incoming.dispose(); reply.dispose(); }
});

test("a review acknowledged only by its client ID uses the same spacing as a delivered review", async () => {
  const item = { type: "user_message", clientMessageId: "pending", text: 'Review:\n\n[1] On: "First"\nComment: "Check"' };
  let projected: unknown;
  module.exports.registerTimeline({
    addTimelineRenderer() {},
    addTimelineTransformer({ id, transform }: { id: string; transform(input: unknown): { items: unknown[] } }) {
      if (id === "inline-review-sent") projected = transform({ item }).items[0];
    },
  }, Symbol(), []);
  const release = activityTimeline([first, item, work, answer]);
  const review = new Fixture(item.text, true, "review");
  try {
    review.props.item = projected;
    review.props.layout = { platform: "ios", compact: true };
    await review.settle();
    const style = (review.tree as Element).props.style as Record<string, number>;
    assert.deepEqual([style.marginTop, style.marginBottom], [-17, -10]);
  } finally { release(); review.dispose(); }
});

test("replies without an ID use a unique timeline timestamp, never a match on text alone", async () => {
  for (const duplicate of [false, true]) {
    const item = { type: "assistant_message", text: answer.text };
    const entries = [
      { item, turnId: "a", timestamp: new Date(0).toISOString(), seqStart: 1, seqEnd: 2 },
      { item: peer, turnId: "b", seqEnd: 3 },
      { item, turnId: "b", timestamp: new Date(duplicate ? 0 : 1).toISOString(), seqEnd: 4 },
    ];
    const release = module.exports.retainTurnIndex("4:hostagent", {
      subscribe: () => () => {}, refetch: async () => ({ agent: { status: "idle" }, entries }),
    });
    const reply = draftFixture(true);
    try {
      Object.assign(reply.data, { messageId: null });
      device.maxTouchPoints = 5;
      const style = () => reply.elements().find(node => "hoverKey" in node.props)!.props.style as Record<string, number>;
      style();
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(style().marginBottom, duplicate ? 0 : -13);
    } finally { delete device.maxTouchPoints; release(); reply.dispose(); }
  }
});

test("adjacent disclosures, unknown neighbors and other hosts keep the original gaps", async () => {
  for (const [scope, items] of [
    ["4:hostagent", [prompt, peer, { ...peer, callId: "second" }]],
    ["4:hostagent", [first, { type: "notice" }, peer, { type: "notice" }, work]],
    ["4:hostagent", [first, peer, work, peer]],
    ["5:otheragent", [first, peer, work]],
  ] as const) {
    const release = activityTimeline(items, scope);
    const incoming = new Fixture("Check", true, { id: "agent-2", title: "Test" });
    try {
      await incoming.settle();
      for (const open of [false, true]) {
        if (open) { incoming.press(); incoming.render(); }
        const style = (incoming.tree as Element).props.style as Record<string, number>;
        assert.equal(style.marginTop ?? 0, 0);
        assert.equal(style.marginBottom ?? 0, 0);
      }
    } finally { release(); incoming.dispose(); }
  }
});

test("iOS gives text its own native card so moving a row does not repaint its paragraphs", () => {
  const f = draftFixture(true);
  try {
    for (const platform of ["ios", "android", "web"]) {
      f.layout.platform = platform;
      const shell = f.elements().find(node => "hoverKey" in node.props)!;
      const root = (shell.type as Card)(shell.props);
      assert.equal(root.props.testID, "inline-review-root");
      assert.equal(root.props.collapsable, platform === "ios" ? false : undefined);
    }
  } finally { f.dispose(); }
});

test("iOS measures a long structured reply inside its initial estimate without clipping the settled card", () => {
  const f = draftFixture(true);
  f.layout.platform = "ios";
  f.data.text = "## One\n\nFirst\n\n## Two\n\nSecond";
  const mount = () => f.elements().find(node => "hoverKey" in node.props)!;
  const card = new HookScope();
  const render = () => {
    const shell = mount();
    return card.renderCard(shell.type as Card, shell.props);
  };
  frames = new Set();
  try {
    const outer = render();
    const inner = outer.props.children as Element;
    assert.equal(inner.props.testID, "inline-review-root");
    assert.equal((outer.props.style as { maxHeight: number }).maxHeight + 16, 480);
    assert.equal((inner.props.style as { maxHeight?: number }).maxHeight, undefined, "measure full content");
    for (let i = 0; i < 3; i++) {
      for (const fn of [...frames]) if (frames.delete(fn)) fn();
    }
    const next = render();
    assert.equal(next.props.ref, outer.props.ref);
    assert.equal(next.props.style, undefined, "release even when there is no layout event");
    assert.equal((next.props.children as Element).type, inner.type);
    assert.equal(frames.size, 0);
    const recycled = new HookScope();
    const shell = mount();
    recycled.renderCard(shell.type as Card, shell.props);
    assert.equal(frames.size, 1);
    recycled.dispose();
    assert.equal(frames.size, 0, "an unmounted row cannot resize the next one");
  } finally { card.dispose(); f.dispose(); frames = undefined; }
});

test("only final replies expand into the touch gutter, including after a resize", async () => {
  const release = module.exports.retainTurnIndex("4:hostagent", {
    subscribe: () => () => {},
    refetch: async () => ({
      agent: { status: "idle" },
      entries: [{ item: { type: "assistant_message", messageId: "reply", text: "First\n\nSecond" }, turnId: "t", seqEnd: 1 }],
    }),
  });
  const f = draftFixture(true);
  const style = () => f.elements().find(node => "hoverKey" in node.props)!.props.style as Record<string, number>;
  try {
    device.maxTouchPoints = 5;
    assert.equal(style().marginHorizontal, undefined);
    await new Promise<void>(resolve => setImmediate(resolve));
    for (const [touch, compact, margin, padding] of [
      [5, true, -4, 8], [5, false, -8, 12], [0, false, 0, 16], [0, true, 0, 16],
    ] as const) {
      device.maxTouchPoints = touch;
      f.layout.compact = compact;
      const card = style();
      assert.equal(card.marginHorizontal, margin);
      assert.equal(card.paddingHorizontal, padding);
    }
  } finally { delete device.maxTouchPoints; release(); f.dispose(); }
});

test("eligible replies start in Sections, respect device and card choices and retain drafts on reflow", async () => {
  const text = "## One\n\nFirst\n\n## Two\n\nSecond";
  const release = module.exports.retainTurnIndex("4:hostagent", {
    subscribe: () => () => {},
    refetch: async () => ({
      agent: { status: "idle" },
      entries: [{ item: { type: "assistant_message", messageId: "reply", text }, turnId: "t", seqEnd: 1 }],
    }),
  });
  const f = draftFixture(true);
  const selector = new HookScope();
  const controls = new HookScope();
  const mode = () => f.elements().find(node => node.props.onDefault)?.props;
  const footer = () => {
    const shell = f.elements().find(node => node.props.hoverKey)!;
    const row = descendants((shell.type as Card)(shell.props)).find(node => node.type === module.exports.FinalCardControls)!;
    const tree = controls.renderCard(module.exports.FinalCardControls, row.props);
    return descendants(tree).find(node => node.props.onRead)?.props;
  };
  function applySettings(settings?: { readInParts?: boolean }) {
    bridge.settings = settings;
    const node = f.elements().find(node => node.props.onDefault)!;
    selector.run(() => (node.type as Card)(node.props));
  }
  function measure(width: number, height: number) {
    const probe = f.elements().find(node => node.props.onLayout);
    assert.ok(probe);
    (probe.props.onLayout as (event: unknown) => void)({ nativeEvent: { layout: { width, height } } });
  }
  try {
    f.update(text);
    f.data.phase = "streaming";
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(f.elements().some(node => node.props.onLayout), false);
    f.data.phase = "complete";
    f.elements();
    measure(360, 250);
    assert.equal(mode(), undefined);
    measure(360, 900);
    assert.equal(mode()?.parts, true, "fold on the first eligible layout");
    assert.equal(footer()?.open, 0);
    applySettings();
    assert.equal(mode()?.parts, true, "loading preferences keep the default");
    applySettings({ readInParts: false });
    assert.equal(mode()?.parts, false, "honor a saved preference for Full");
    applySettings({});
    assert.equal(mode()?.parts, true, "a missing preference defaults to Sections");
    (mode()!.onSelect as (parts: boolean) => void)(false);
    assert.equal(f.paragraphs()[1].reading, undefined);
    applySettings({ readInParts: false });
    applySettings({ readInParts: true });
    assert.equal(mode()?.parts, false, "the selector overrides a later device preference");
    f.start(3);
    (f.input(3)!.onChangeText as (text: string) => void)("Draft");
    (footer()!.onRead as () => void)();
    assert.equal(mode()?.parts, true);
    assert.equal(footer()?.open, 1);
    assert.equal(f.input(3)?.value, "Draft");
    assert.equal((f.paragraphs()[1].reading as unknown[])[0], "hidden");
    assert.equal((f.paragraphs()[3].reading as unknown[])[0], null);
    (f.input(3)!.cancel as () => void)();
    assert.equal(footer()?.open, 1);
    measure(360, 200);
    assert.equal(mode()?.parts, true, "folded height must not remove the switch");
    measure(840, 200);
    measure(840, 380);
    assert.equal(mode(), undefined);
    assert.equal(f.paragraphs()[1].reading, undefined);
    measure(360, 900);
    assert.equal(footer()?.open, 1);
    (mode()!.onSelect as (parts: boolean) => void)(false);
    assert.equal(mode()?.parts, false);
    assert.equal(f.elements().find(node => node.props.hoverKey)?.props.text, text);
  } finally { bridge.settings = undefined; controls.dispose(); selector.dispose(); release(); f.dispose(); }
});

test("the reading switch excludes visible notes in either layout order and ignores unmounted notes", async () => {
  const text = "## One\n\nFirst\n\n## Two\n\nSecond";
  for (const noteFirst of [false, true]) {
    const id = noteFirst ? "note-first" : "card-first";
    const release = module.exports.retainTurnIndex("4:hostagent", {
      subscribe: () => () => {},
      refetch: async () => ({
        agent: { status: "idle" },
        entries: [{ item: { type: "assistant_message", messageId: "reply", text }, turnId: "t", seqEnd: 1 }],
      }),
    });
    const f = draftFixture(true);
    const mode = () => f.elements().find(node => node.props.onDefault)?.props;
    const measure = (height: number) => {
      const probe = f.elements().find(node => node.props.onLayout)!;
      (probe.props.onLayout as (event: unknown) => void)({ nativeEvent: { layout: { width: 360, height } } });
    };
    const noteScope = new HookScope();
    try {
      f.update(text);
      module.exports.hydrate("agent", [{
        agentId: "agent", id, messageId: "reply", paragraphIndex: -1, paragraphText: text,
        target: { kind: "response" }, text: "Question. ".repeat(120), status: "pending", createdAt: "2026-01-02", revision: 1,
      }]);
      f.elements();
      await new Promise<void>(resolve => setImmediate(resolve));
      const note = f.elements().find(node => node.props.onEdit)!;
      const card = noteScope.run(() => (note.type as Card)(note.props));
      const probe = descendants(card).find(node => node.props.onLayout)!;
      const measureNote = () => (probe.props.onLayout as (event: unknown) => void)({
        nativeEvent: { layout: { width: 320, height: 590 } },
      });
      if (noteFirst) measureNote();
      measure(840);
      assert.equal(mode(), undefined, "a long note must not make a short reply eligible");
      if (!noteFirst) measureNote();
      assert.equal(mode(), undefined);
      measure(1500);
      assert.equal(mode()?.parts, true, "an annotated long reply stays eligible");
      (mode()!.onSelect as (parts: boolean) => void)(false);
      noteScope.dispose();
      measure(900);
      assert.equal(mode()?.parts, false, "a closed details block can hide a note without deleting it");
      module.exports.hydrate("agent", [], [id]);
      measure(900);
      assert.equal(mode()?.parts, false, "a deleted note no longer contributes height");
    } finally { noteScope.dispose(); release(); f.dispose(); module.exports.hydrate("agent", [], [id]); }
  }
});

test("web double taps follow the input device while mouse selection stays available at every width", () => {
  for (const compact of [false, true]) {
    const f = draftFixture(compact);
    try {
      const paragraph = f.markdown();
      const tap = (pointerType: string, timeStamp: number) =>
        paragraph.onChunkPress({ nativeEvent: { pointerType, timeStamp } });
      tap("mouse", 100);
      tap("mouse", 200);
      assert.equal(f.input(), undefined);
      tap("touch", 250);
      assert.equal(f.input(), undefined);
      tap("touch", 350);
      assert.ok(f.input());
      (f.input()!.cancel as () => void)();
      device.maxTouchPoints = compact ? 0 : 5;
      tap("", 500);
      tap("", 600);
      assert.equal(Boolean(f.input()), !compact, "use the device when click events lack a pointer type");
    } finally { delete device.maxTouchPoints; f.dispose(); }
  }
});

test("double taps use input timestamps when presses are delivered together", () => {
  for (const kind of ["paragraph", "list", "heading", "code"]) {
    const f = draftFixture(true);
    try {
      const heading = { kind: "block", path: [0], blockKind: "heading", text: "First" };
      const line = { blockIndex: 0, lineIndex: 0, lineText: "First", contextBefore: [], contextAfter: [] };
      f.update(({ paragraph: "First", list: "- First", heading: "## First", code: "```\nFirst\n```" })[kind]!);
      const md = f.markdown();
      const tap = (time: number) => {
        const event = { nativeEvent: kind === "paragraph" || kind === "heading" ? { timeStamp: time } : { timestamp: time } };
        if (kind === "heading") md.onTargetPress(heading, event);
        else if (kind === "code") md.onCodeLinePress(line, event);
        else if (kind === "list") md.onListItemPress(0, "First", event);
        else md.onChunkPress(event);
      };
      tap(1000); tap(1500);
      assert.equal(f.input(), undefined, kind);
      tap(1850);
      assert.equal(f.input(), undefined, "350 ms is outside the double-tap window");
      tap(1800);
      assert.equal(f.input(), undefined, "a backwards clock cannot complete a double tap");
      tap(1970);
      assert.ok(f.input(), kind);
    } finally { f.dispose(); }
  }
});

test("double taps cannot jump to replacement text or skip an intervening target", () => {
  const f = draftFixture(true);
  const press = (timeStamp: number) => ({ nativeEvent: { timeStamp } });
  try {
    f.markdown().onChunkPress(press(1000));
    f.update("Replacement\n\n## Second");
    f.markdown().onChunkPress(press(1100));
    assert.equal(f.input(), undefined);
    f.markdown(1).onTargetPress({ kind: "block", path: [0], blockKind: "heading", text: "Second" }, press(1150));
    f.markdown().onChunkPress(press(1200));
    assert.equal(f.input(), undefined);
    f.markdown().onChunkPress(press(1300));
    assert.ok(f.input());
    (f.input()!.cancel as () => void)();
    f.update("- First");
    f.markdown().onListItemPress(0, "First", press(1400));
    f.update("- Second");
    f.markdown().onListItemPress(0, "Second", press(1500));
    assert.equal(f.input(), undefined);
  } finally { f.dispose(); }
});

test("the web input owns its keystrokes and restores the exact draft when its anchor moves", () => {
  const platform = bridge.platform.OS;
  bridge.platform.OS = "web";
  const { start, mount, input, update, dispose } = draftFixture(true);
  try {
    start(1);
    const current = mount(1);
    assert.equal(current().value, undefined);
    assert.equal(current().defaultValue, "");
    (current().onChangeText as (text: string) => void)("Revisar el envío 📨\nOtra línea");
    assert.equal(current().defaultValue, "");
    update("Second");
    assert.equal(mount(0)().defaultValue, "Revisar el envío 📨\nOtra línea");
    (input()!.cancel as () => void)();
    start(0);
    assert.equal(mount(0)().defaultValue, "");
  } finally { dispose(); bridge.platform.OS = platform; }
});

test("the selected range moves with its draft once and resets for the next comment", () => {
  const { start, input, mount, update, dispose } = draftFixture();
  try {
    start(1);
    (input(1)!.onChangeText as (text: string) => void)("Which hosts?");
    const selection = { start: 2, end: 5 };
    const change = mount(1)().onSelectionChange as (event: unknown) => void;
    change({ nativeEvent: { selection } });
    update("Second");
    const moved = mount(0);
    assert.deepEqual(moved().selection, selection);
    (moved().onFocus as () => void)();
    assert.equal(moved().selection, undefined, "normal typing owns the caret after focus");
    (input()!.cancel as () => void)();
    start(0);
    assert.equal(mount(0)().selection, undefined);
  } finally { dispose(); }
});

test("a moved draft only reclaims the keyboard while the comment still has focus", () => {
  const { start, input, update, dispose } = draftFixture();
  try {
    start(1);
    assert.equal(input(1)?.autoFocus, true);
    (input(1)!.onChangeText as (text: string) => void)("Keep me");
    update("Second");
    assert.equal(input()?.autoFocus, true);
    (input()!.onFocusChange as (focused: boolean) => void)(false);
    update("First\n\nSecond");
    assert.equal(input(1)?.value, "Keep me");
    assert.equal(input(1)?.autoFocus, false);
    (input(1)!.cancel as () => void)();
    start(0);
    assert.equal(input()?.autoFocus, true);
  } finally { dispose(); }
});

test("a blocked action brings the draft and its buttons back into view without taking focus", () => {
  const { start, input, paragraphs, dispose } = draftFixture(true);
  const positions: string[] = [];
  try {
    start(0);
    (input()!.onChangeText as (text: string) => void)("Still typing");
    (input()!.onFocusChange as (focused: boolean) => void)(false);
    const view = (paragraphs()[0].editorNode as Element).props;
    (view.ref as ((el: unknown) => void) | undefined)?.({
      scrollIntoView: ({ block }: { block: string }) => positions.push(block),
      focus: () => assert.fail("leave focus on the disclosure"),
    });
    assert.deepEqual(positions, []);
    start(1);
    assert.deepEqual(positions, ["center"]);
    assert.equal(input()!.autoFocus, false);
    assert.equal(input()!.value, "Still typing");
  } finally { dispose(); }
});

test("closing the inline response editor returns to its button only for that draft", () => {
  const { elements, start, input, dispose } = draftFixture();
  const scope = new HookScope();
  try {
    module.exports.hydrate("agent", [{
      agentId: "agent", id: "feedback", messageId: "reply", paragraphIndex: -1, paragraphText: "First Second",
      target: { kind: "response" }, text: "Clarify this", status: "pending", createdAt: "2026-01-02", revision: 1,
    }]);
    let focused = 0;
    const card = elements().find(node => node.props.onEdit)!;
    const controls = descendants(scope.run(() => (card.type as Card)(card.props)));
    const button = controls.find(node => node.props.accessibilityLabel === "Edit comment")!;
    const ref = button.props.ref as { current: unknown } | undefined;
    if (ref) ref.current = { focus() { focused++; } };
    (button.props.onPress as () => void)();
    const response = elements().find(node => node.props.onChangeText)!;
    (response.props.cancel as () => void)();
    assert.equal(focused, 1);
    start(0);
    (input()!.cancel as () => void)();
    assert.equal(focused, 1, "a paragraph gesture must not refocus an unrelated button");
  } finally { scope.dispose(); dispose(); module.exports.hydrate("agent", [], ["feedback"]); }
});

test("a second comment gesture preserves unsaved text at its original paragraph", () => {
  const { paragraphs, start, input, dispose } = draftFixture();
  bridge.notices = [];
  try {
    start(1);
    start(0); // Untouched editors can move.
    (input()!.onChangeText as (text: string) => void)("Still typing");
    start(1);
    assert.equal(input()?.value, "Still typing");
    assert.equal(paragraphs()[1].editing, null);
    assert.equal(bridge.notices.length, 1);
    (input()!.cancel as () => void)();
    start(1);
    assert.ok(paragraphs()[1].editorNode);
  } finally { dispose(); }
});

function panelFixture(agentId: string) {
  const scope = new HookScope();
  const props = {
    params: { agentId }, layout: { platform: "web", compact: true },
    theme: { colors: new Proxy({}, { get: () => "#aaaaaa" }) },
    tab: { setTitle() {}, setModified() {} },
  };
  const render = () => descendants(scope.run(() => module.exports.ReviewPanel(props)));
  const comments = ["one", "two", "three"].map((id, paragraphIndex) => ({
    agentId, messageId: "reply", id, paragraphIndex, paragraphText: id, text: id,
    status: "pending" as const, createdAt: "2026-01-02", revision: 1,
  }));
  module.exports.hydrate(agentId, comments);
  return { scope, render, comments };
}

test("compact review actions and note inputs stay finger-sized with a separate placeholder color", () => {
  const { scope, render } = panelFixture("touch-panel");
  try {
    const nodes = render();
    const note = nodes.find(node => node.type === "TextInput")!;
    const field = note.props.style as { fontSize: number; lineHeight: number };
    assert.ok(field.fontSize >= 16 && field.lineHeight >= field.fontSize);
    assert.ok(note.props.placeholderTextColor);
    const actions = nodes.filter(node => node.type === "Pressable");
    assert.ok(actions.length >= 6);
    for (const action of actions) {
      const style = action.props.style as { minHeight?: number; minWidth?: number };
      assert.ok((style.minHeight ?? 0) >= 44 && (style.minWidth ?? 0) >= 44,
        String((action.props.children as Element).props.children));
    }
  } finally { scope.dispose(); }
});

test("the review note and list share short panels without pushing Send below a split pane", () => {
  const { scope, render } = panelFixture("short-panel");
  try {
    const read = () => {
      const nodes = render();
      const [panel, list] = nodes.filter(node => node.type === "ScrollView");
      const note = nodes.find(node => node.type === "TextInput")!;
      return {
        resize: (width: number, height: number) =>
          (panel.props.onLayout as (event: unknown) => void)({ nativeEvent: { layout: { width, height } } }),
        minHeight: (list.props.style as { minHeight: number }).minHeight,
        noteHeight: (note.props.style as { minHeight: number }).minHeight,
      };
    };
    read().resize(245, 267);
    const small = read();
    assert.ok(small.minHeight + small.noteHeight <= 122);
    assert.ok(small.noteHeight >= 44);
    small.resize(390, 750);
    assert.ok(read().noteHeight >= 66);
  } finally { scope.dispose(); }
});

test("clearing a review focuses Cancel first and returns to Clear on cancellation", () => {
  const { scope, render } = panelFixture("clear-focus");
  const focused: string[] = [];
  function actions() {
    const buttons = new Map<string, () => void>();
    for (const button of render().filter(node => node.type === "Pressable")) {
      const label = (button.props.children as Element).props.children as string;
      (button.props.ref as ((el: unknown) => void) | undefined)?.({ focus: () => focused.push(label) });
      buttons.set(label, button.props.onPress as () => void);
    }
    return buttons;
  }
  try {
    actions().get("Clear")!();
    const confirm = actions();
    assert.ok(confirm.has("Delete all"));
    assert.deepEqual(focused, ["Cancel"]);
    confirm.get("Cancel")!();
    actions();
    actions();
    assert.deepEqual(focused, ["Cancel", "Clear"]);
  } finally { scope.dispose(); }
});

test("typing a note or an edit reuses every unaffected review card", () => {
  const { scope, render } = panelFixture("panel-typing");
  const rows = () => render().filter(node => node.type === "View" && node.key);
  try {
    const initial = rows();
    const note = render().find(node => node.type === "TextInput")!;
    (note.props.onChangeText as (text: string) => void)("Optional context");
    const updated = rows();
    assert.equal(updated.length, 3);
    assert.ok(updated.every((node, i) => node === initial[i]), "the note must not redraw cards");
    const edit = descendants(updated[1]).find(node => node.type === "Pressable")!;
    (edit.props.onPress as () => void)();
    const active = rows();
    const input = descendants(active[1]).find(node => typeof node.props.save === "function")!;
    (input.props.onChangeText as (text: string) => void)("Still typing");
    const changed = rows();
    assert.equal(changed[0], active[0]);
    assert.notEqual(changed[1], active[1]);
    assert.equal(changed[2], active[2]);
    assert.equal(descendants(changed[1]).find(node => typeof node.props.save === "function")!.props.value, "Still typing");
  } finally { scope.dispose(); }
});

test("a remote deletion leaves the active editor between its neighbors until the user decides", () => {
  const agentId = "review-in-progress";
  const { scope, render, comments } = panelFixture(agentId);
  const rows = () => render().filter(node => node.type === "View" && node.key);
  const input = (row: Element) => descendants(row).find(node => typeof node.props.save === "function")!.props;
  try {
    const edit = descendants(rows()[1]).find(node => node.type === "Pressable")!;
    (edit.props.onPress as () => void)();
    (input(rows()[1]).onChangeText as (text: string) => void)("Still typing");
    module.exports.hydrate(agentId, [comments[0], comments[2]], ["two"]);
    const changed = rows();
    assert.deepEqual(changed.map(row => row.key), ["one", "two", "three"]);
    assert.equal(input(changed[1]).value, "Still typing");
    assert.ok(descendants(changed[1]).some(node => node.props.accessibilityLabel === "Save as new"));
    (input(changed[1]).cancel as () => void)();
    const remaining = rows();
    assert.deepEqual(remaining.map(row => row.key), ["one", "three"]);
    // Cancel should return to the next Edit button if the old one is gone.
    const focused: string[] = [];
    function mountActions() {
      for (const row of rows()) {
        const edit = descendants(row).find(node => node.type === "Pressable")!;
        (edit.props.ref as ((el: unknown) => void) | undefined)?.({ focus: () => focused.push(row.key!) });
      }
    }
    mountActions();
    mountActions();
    assert.deepEqual(focused, ["three"]);
    const first = descendants(remaining[0]).find(node => node.type === "Pressable")!;
    (first.props.onPress as () => void)();
    (input(rows()[0]).cancel as () => void)();
    mountActions();
    assert.deepEqual(focused, ["three", "one"]);
  } finally { scope.dispose(); }
});

test("resizing a short review panel follows the note only while it has focus", () => {
  const scope = new HookScope();
  const props = {
    params: { agentId: "agent" }, layout: { platform: "web", compact: true },
    theme: { colors: new Proxy({}, { get: () => "#aaaaaa" }) },
    tab: { setTitle() {}, setModified() {} },
  };
  const render = () => scope.run(() => module.exports.ReviewPanel(props));
  try {
    const panel = render();
    assert.equal(panel.type, "ScrollView");
    const cards = descendants(panel).find(child => child !== panel && child.type === "ScrollView");
    assert.ok((cards?.props.style as { minHeight: number }).minHeight > 0);
    let scrolls = 0;
    (panel.props.ref as { current: object }).current = { scrollToEnd() { scrolls++; } };
    const note = descendants(panel).find(child => child.type === "TextInput")!;
    const resize = (height: number) => (render().props.onLayout as (event: unknown) => void)({
      nativeEvent: { layout: { width: 320, height } },
    });
    resize(460);
    assert.equal(scrolls, 0);
    (note.props.onFocus as () => void)();
    assert.equal(scrolls, 1);
    resize(260);
    assert.equal(scrolls, 2);
    (note.props.onBlur as () => void)();
    resize(460);
    assert.equal(scrolls, 2);
  } finally { scope.dispose(); }
});

test("a photo-only message has no empty copy action", () => {
  const fixture = new Fixture("");
  try {
    module.exports.publishTimelineUsers("4:hostagent", [{ user: { messageId: "m", timestamp: 0, text: "",
      images: [{ path: "/p/one.jpg", alt: "one" }] } }]);
    fixture.render();
    assert.ok(descendants(fixture.tree).some(node => node.props.images));
    assert.equal(fixture.button(), undefined);
    assert.equal(descendants(fixture.tree).some(node => node.type === "Markdown"), false);
  } finally { fixture.dispose(); }
});

test("historical review cards hide a truncated embedded image only in the quote", () => {
  const uri = "data:image/jpeg;base64," + "ABCD".repeat(48) + "…";
  const message = `Review:\n\n[1] On: "Entire response: ![Chart](${uri}"\nComment: "Keep ${uri}"`;
  const fixture = new Fixture(message, true, "review");
  try {
    fixture.press(); fixture.render();
    const text = descendants(fixture.tree).filter(node => node.type === "Text").map(node => node.props.children);
    assert.ok(text.includes("Entire response: [Chart]…"));
    assert.ok(text.includes(`Keep ${uri}`));
  } finally { fixture.dispose(); }
});

test("sent reviews match the agent header and keep their own count, time and focus color", () => {
  const before = bridge.platform.OS;
  for (const [platform, compact] of [["ios", true], ["android", true], ["web", true], ["web", false]] as const) {
    bridge.platform.OS = platform;
    const sent = new Fixture('Review:\n\n[1] On: "First"\nComment: "Try again"', compact, "review");
    const peer = new Fixture("Report", compact, { id: "p", title: "Test runner" });
    const headerStyle = (item: Fixture, pressed = false) => {
      const style = item.button().props.style;
      return (typeof style === "function" ? style({ pressed }) : style) as Record<string, unknown>;
    };
    const card = (item: Fixture) => (item.tree as Element).props.style as Record<string, string>;
    try {
      const time = (sent.props.timestamp as Date).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      assert.equal(headerStyle(sent).minHeight, 46);
      for (const key of ["minHeight", "paddingVertical", "paddingHorizontal", "gap"]) {
        assert.equal(headerStyle(sent)[key], headerStyle(peer)[key], key);
      }
      assert.equal(card(sent).marginHorizontal, card(peer).marginHorizontal);
      assert.notEqual(card(sent).borderColor, card(peer).borderColor);
      const row = descendants(sent.button());
      const tag = row.find(node => node.type === "View" && descendants(node).some(el => el.props.children === "Review sent"))!;
      assert.ok(tag);
      const badge = (tag.props.style as Record<string, string>).backgroundColor;
      assert.ok(badge && badge !== card(sent).backgroundColor);
      const icon = descendants(tag).find(el => el.props.name === "MessageSquareQuote")!;
      assert.equal(icon.props.size, 16);
      assert.deepEqual(row.filter(n => n.type === "Text").map(n => n.props.children), ["Review sent", "1 comment", time]);
      assert.ok(String(sent.button().props.accessibilityLabel).includes("1 comment"));
      assert.ok(String(sent.button().props.accessibilityLabel).includes(time));
      const arrow = (name: string) => descendants(sent.button()).find(node => node.props.name === name);
      assert.equal(arrow("ChevronDown")?.props.color, icon.props.color);
      const border = card(sent).borderColor;
      assert.notEqual(border, "#aaaaaa");
      (sent.button().props.onFocus as () => void)(); sent.render();
      assert.equal(card(sent).borderColor, icon.props.color);
      (sent.button().props.onBlur as () => void)(); sent.render();
      assert.equal(card(sent).borderColor, border);
      const idle = headerStyle(sent).backgroundColor;
      (sent.button().props.onHoverIn as () => void)(); sent.render();
      assert.notEqual(headerStyle(sent).backgroundColor, idle);
      assert.notEqual(headerStyle(sent, true).backgroundColor, headerStyle(sent).backgroundColor);
      (sent.button().props.onHoverOut as () => void)(); sent.render();
      assert.equal(headerStyle(sent).backgroundColor, idle);
      sent.press(); sent.render();
      assert.equal(arrow("ChevronUp")?.props.color, icon.props.color);
      assert.equal(peer.button().props["aria-expanded"], false);
    } finally { sent.dispose(); peer.dispose(); bridge.platform.OS = before; }
  }
});

test("open agent cards keep touch-sized copy and collapse buttons on tablets", () => {
  const before = bridge.platform.OS;
  const points = device.maxTouchPoints;
  try {
    for (const [platform, touch, height] of [["ios", 0, 44], ["web", 5, 44], ["web", 0, 36]] as const) {
      bridge.platform.OS = platform;
      device.maxTouchPoints = touch;
      const peer = new Fixture("Report", false, { id: "p", title: "Test runner" });
      try {
        peer.press(); peer.render();
        const actions = descendants(peer.tree).filter(el => el.type === "Pressable" &&
          descendants(el).some(n => ["Copy message", "Collapse message"].includes(String(n.props.children))));
        assert.deepEqual(actions.map(el => (el.props.style as { minHeight: number }).minHeight), [height, height]);
      } finally { peer.dispose(); }
    }
  } finally { bridge.platform.OS = before; device.maxTouchPoints = points; }
});

test("narrow review headers shorten the badge without losing the count, time or open state", () => {
  const sent = new Fixture('Review:\n\n[1] On: "First"\nComment: "Try again"', true, "review");
  try {
    const resize = (width: number) => {
      const measure = sent.button().props.onLayout as (event: unknown) => void;
      measure({ nativeEvent: { layout: { width } } });
      sent.render();
    };
    const labels = () => descendants(sent.button()).filter(el => el.type === "Text").map(el => el.props.children);
    const original = labels();
    const accessible = sent.button().props.accessibilityLabel;
    resize(294);
    assert.deepEqual(labels(), ["Review", "1 comment", original[2]]);
    assert.equal(sent.button().props.accessibilityLabel, accessible);
    sent.press(); sent.render();
    resize(376);
    assert.deepEqual(labels(), original);
    assert.equal(sent.button().props["aria-expanded"], true);
    sent.props.theme = { ...sent.props.theme as object, fontSize: { base: 20, sm: 17 } };
    sent.render();
    assert.equal(labels()[0], "Review");
    resize(294);
    assert.deepEqual(labels(), ["1 comment", original[2]]);
    assert.ok(descendants(sent.button()).some(el => el.props.name === "MessageSquareQuote"));
    assert.equal(sent.button().props.accessibilityLabel, accessible);
    resize(700);
    assert.deepEqual(labels(), original);
  } finally { sent.dispose(); }
});

test("sent reviews separate the original passages from the comments and keep the note in order", () => {
  const message = 'Optional note\n\nReview:\n\n[1] On: "First passage"\nComment: "Try again"\n\n[2] On: "Second passage"\nComment: "Looks good"';
  const sent = new Fixture(message, true, "review");
  try {
    sent.props.theme = { ...sent.props.theme as object, fontSize: { sm: 12, content: 19 } };
    const labels = () => descendants(sent.tree).filter(el => el.type === "Text").map(el => el.props.children);
    assert.ok(labels().includes("2 comments"));
    assert.ok(!labels().includes("Optional note"));
    sent.press(); sent.render();
    assert.deepEqual(labels().slice(-5), ["Optional note", "First passage", "Try again", "Second passage", "Looks good"]);
    const quotes = descendants(sent.tree).filter(el => el.type === "View" &&
      (el.props.style as Record<string, unknown> | undefined)?.borderLeftWidth === 2);
    assert.equal(quotes.length, 2);
    for (const [index, node] of quotes.entries()) {
      const style = node.props.style as Record<string, unknown>;
      const quote = descendants(node)[1].props;
      assert.equal(quote.children, ["First passage", "Second passage"][index]);
      assert.ok(quote.selectable);
      assert.ok((quote.style as { fontSize: number }).fontSize > 12, "passages respect larger content text");
      assert.equal(style.borderLeftColor, ((sent.tree as Element).props.style as Record<string, unknown>).borderColor);
    }
    sent.press(); sent.render();
    assert.ok(!labels().includes("Try again"));
  } finally { sent.dispose(); }
});

test("sent reviews keep a full-width blue disclosure with the selected line highlighted", () => {
  const { background, ink } = messageColors("review", "#aaaaaa");
  for (const compact of [false, true]) {
    const fixture = new Fixture('Review:\n\n[1] On: "Code block 1, line 1:\\n>>> example"\nComment: "Review this"', compact, "review");
    try {
      for (const open of [false, true, false]) {
        const card = fixture.tree as Element;
        const style = card.props.style as Record<string, unknown>;
        assert.equal(style.alignSelf, "stretch");
        assert.equal(style.borderRadius, 10);
        assert.equal(style.borderWidth, 1);
        assert.equal(style.backgroundColor, background);
        assert.equal(descendants(card).find(node => node.props.name === "MessageSquareQuote")?.props.color, ink);
        assert.equal(fixture.button().props["aria-expanded"], open);
        assert.equal(descendants(card).some(node => node.props.children === "Review this"), open);
        if (open) {
          const scroll = descendants(card).find(node => node.type === "ScrollView" && node.props.horizontal);
          assert.equal((scroll?.props.contentContainerStyle as { minWidth?: string })?.minWidth, "100%");
          const line = descendants(card).find(node => Array.isArray(node.props.style) && node.props.style[1]?.borderLeftColor);
          const selected = (line?.props.style as Record<string, string>[])[1];
          assert.equal(selected.backgroundColor, background);
          assert.equal(selected.borderLeftColor, ink);
        }
        fixture.press(); fixture.render();
      }
    } finally { fixture.dispose(); }
  }
});

test("incoming messages default to a labeled disclosure and copy the full original report", async () => {
  const text = "Results\n\n  log.txt\n" + "x".repeat(4096);
  for (const os of ["ios", "android", "web"]) {
    bridge.platform.OS = os;
    const fixture = new Fixture(text, os !== "web", { id: "peer", title: "Test runner" });
    const body = () => descendants(fixture.tree).find(node => node.props.selectable);
    try {
      assert.match(String(fixture.button().props.accessibilityLabel), /^Message from agent Test runner at /);
      assert.equal(fixture.button().props["aria-expanded"], false);
      assert.equal(body(), undefined);
      fixture.press(); fixture.render();
      assert.equal(fixture.button().props["aria-expanded"], true);
      assert.equal(body()?.props.children, text);
      const [, copy, collapse] = descendants(fixture.tree).filter(node => node.props.accessibilityRole === "button");
      (copy.props.onPress as () => void)();
      assert.equal(fixture.requests[0].text, text);
      fixture.requests[0].resolve(); await fixture.settle();
      assert.ok(descendants(fixture.tree).some(node => node.props.children === "Copied"));
      (collapse.props.onPress as () => void)(); fixture.render();
      assert.equal(fixture.button().props["aria-expanded"], false);
      assert.equal(body(), undefined);
    } finally { fixture.dispose(); }
  }
});

test("review links use this workspace, peer links use their source directory and remote files stay inert", () => {
  const text = "`src/other.ts:7`, ~/report.html, [docs](https://example.org) and ![a](image.png)\n```\n/example/file.md\n```";
  const saved = bridge.agents;
  bridge.agents = [
    { hostId: "host", id: "agent", title: "Recipient", cwd: "/recipient", workspaceId: "here" },
    { hostId: "host", id: "peer", title: "Other", cwd: "/sender", workspaceId: "there" },
  ];
  try {
    for (const serverId of ["host", "remote", "review"]) {
      const review = serverId === "review";
      const fixture = review
        ? new Fixture(`Review:\n\n[1] On: "Please check"\nComment: ${JSON.stringify(text)}`, true, "review")
        : new Fixture(text, true, { id: "peer", title: "Other", serverId });
      const scope = new HookScope();
      const render = () => {
        const body = descendants(fixture.tree).find(n => n.props.children === text)!;
        const all: Element[] = [];
        function visit(item: unknown) {
          if (Array.isArray(item)) return item.forEach(visit);
          if (!item || typeof item !== "object") return;
          const element = item as Element;
          if (typeof element.type === "function" && element.type.name !== "FileRequest") visit(element.type(element.props));
          else { all.push(element); visit(element.props.children); }
        }
        scope.run(() => { visit(body); return body; });
        return all;
      };
      try {
        fixture.press(); fixture.render();
        const elements = render();
        assert.ok(elements.some(el => el.type === "Text" && el.props.selectable));
        assert.ok(!elements.some(el => el.type === "Image"));
        const links = elements.filter(el => el.props.accessibilityRole === "link");
        assert.equal(links.length, serverId === "remote" ? 1 : 3);
        if (serverId === "remote") {
          assert.ok(!elements.some(el => el.props.target));
          continue;
        }
        (links[0].props.onPress as () => void)();
        const file = render().find(el => el.props.target)!;
        // The sender can have a separate, inactive workspace even for the
        // same working directory. Opening a tab there is invisible here.
        assert.equal(file.props.agentId, "agent");
        assert.equal(file.props.workspaceId, "here");
        assert.equal((file.props.target as {path: string}).path, (review ? "/recipient" : "/sender") + "/src/other.ts");
      } finally { scope.dispose(); fixture.dispose(); }
    }
  } finally { bridge.agents = saved; }
});

test("expanding a sent review reveals its header once and collapsing stops following it", () => {
  bridge.platform.OS = "web";
  const fixture = new Fixture('Review:\n\n[1] On: "First"\nComment: "Review this"', true, "review");
  let reveals = 0;
  const pane = Object.assign(new EventTarget(), { scrollTop: 700, scrollHeight: 1300, clientHeight: 600 });
  try {
    const ref = fixture.button().props.ref as { current: unknown };
    assert.ok(ref);
    ref.current = {
      ownerDocument: new EventTarget(), isConnected: true, getAttribute: () => "true", closest: () => pane,
      scrollIntoView() { reveals++; pane.scrollTop = 90; },
    };
    fixture.press(); fixture.render(); fixture.render();
    assert.equal(reveals, 1);
    fixture.press(); fixture.render();
    pane.scrollTop = 700;
    pane.dispatchEvent(new Event("scroll"));
    assert.equal(reveals, 1);
  } finally { fixture.dispose(); }
});

function galleryCell(indent: "none" | "nested" | "lastNested" = "none") {
  const writes: [string, string, number][] = [];
  class View {
    tagName = "RN:View";
    isConnected = true;
    childNodes: View[] = [];
    parentElement: View | null;
    name: string;
    box: { x: number; y: number; width: number; height: number };
    constructor(name: string, parent: View | null, x: number, width: number, height: number) {
      this.name = name;
      this.parentElement = parent;
      parent?.childNodes.push(this);
      this.box = { x, y: 322, width, height };
    }
    getBoundingClientRect() { return this.box; }
    setNativeProps({ style }: { style: Record<string, number> }) {
      const [[property, value]] = Object.entries(style);
      writes.push([this.name, property, value]);
      if (property === "paddingBottom") this.box.height = wrapper.box.height = 1 + value;
      cell.box.height = 1 + value;
    }
  }
  const cell = new View("cell", null, 12, 378, 17);
  const wrapper = new View("wrapper", cell, 12, 378, indent === "nested" ? 17 : 1);
  const rail = indent === "none" ? null : new View("rail", wrapper, 21, 361, wrapper.box.height);
  const marker = new View("marker", rail ?? wrapper, rail ? 41 : 20, rail ? 341 : 362, 1);
  return { marker, wrapper, rail, cell, writes };
}

test("native gallery rows release only their own spacing on a sibling, editor or unmount", () => {
  for (const kind of ["none", "nested", "lastNested"] as const) {
    const { marker, wrapper, cell, writes } = galleryCell(kind);
    const prop = kind === "nested" ? ["rail", "paddingBottom"] : ["wrapper", "marginBottom"];
    let active = updateGallerySpacing(marker);
    assert.equal(cell.box.height, 1);
    assert.equal(updateGallerySpacing(marker, active), active);
    assert.deepEqual(writes, [[...prop, 0]]);
    wrapper.childNodes.push(galleryCell().marker);
    active = updateGallerySpacing(marker, active);
    assert.equal(active, undefined);
    assert.equal(cell.box.height, 17);
    wrapper.childNodes.pop();
    active = updateGallerySpacing(marker);
    assert.equal(updateGallerySpacing(null, active), undefined);
    assert.deepEqual(writes, [[...prop, 0], [...prop, 16], [...prop, 0], [...prop, 16]]);
  }
});

test("unrecognized or occupied native gallery rows keep the host's spacing", () => {
  for (const change of [
    ({ marker }) => { marker.childNodes.push(galleryCell().marker); },
    ({ marker }) => { marker.box.height = 2; },
    ({ marker }) => { marker.box.width = 0; },
    ({ marker }) => { marker.parentElement = null; },
    ({ wrapper }) => { wrapper.box.x++; },
    ({ wrapper }) => { wrapper.isConnected = false; },
    ({ wrapper }) => { wrapper.tagName = "RN:Text"; },
    ({ rail }) => { rail!.childNodes.push(galleryCell().marker); },
    ({ cell }) => { cell.childNodes.push(galleryCell().marker); },
    ({ cell }) => { cell.box.x += 8; },
    ({ cell }) => { cell.box.height = 5; },
    ({ cell }) => { cell.getBoundingClientRect = () => { throw new Error("detached"); }; },
  ] satisfies ((row: ReturnType<typeof galleryCell>) => void)[]) {
    const row = galleryCell("nested");
    change(row);
    assert.equal(updateGallerySpacing(row.marker), undefined);
    assert.deepEqual(row.writes, []);
  }
  assert.equal(updateGallerySpacing({}), undefined);
});

test("native gallery cleanup respects a host gap change and detached or unavailable views", () => {
  for (const kind of ["none", "nested"] as const) {
    const { marker, wrapper, rail, cell, writes } = galleryCell(kind);
    const active = updateGallerySpacing(marker);
    cell.box.height = 5;
    if (rail) wrapper.box.height = rail.box.height = 5;
    assert.equal(updateGallerySpacing(marker, active), undefined);
    assert.equal(cell.box.height, 5);
    assert.equal(writes.length, 1);
  }
  const { marker, wrapper, writes } = galleryCell();
  const active = updateGallerySpacing(marker);
  wrapper.isConnected = false;
  assert.equal(updateGallerySpacing(null, active), undefined);
  assert.equal(writes.length, 1);
  const stale = galleryCell();
  stale.wrapper.setNativeProps = () => { throw new Error("unavailable"); };
  assert.equal(updateGallerySpacing(stale.marker), undefined);
});

function nativeToolRun() {
  class View {
    tagName = "RN:View";
    id = "";
    isConnected = true;
    childNodes: View[] = [];
    parentElement: View | null;
    style: Record<string, unknown> = {};
    constructor(bounds: { x: number; y: number; width: number; height: number }, parent?: View) {
      this.box = bounds;
      this.parentElement = parent ?? null;
      parent?.childNodes.push(this);
    }
    box: { x: number; y: number; width: number; height: number };
    getBoundingClientRect() { return this.box; }
    setNativeProps({ style }: { style: object }) { Object.assign(this.style, style); }
  }
  const screen = { x: 0, y: 0, width: 402, height: 812 };
  const scroll = new View(screen);
  scroll.id = "agent-chat-scroll-native-virtualized";
  scroll.tagName = "RN:ScrollView";
  const list = new View(screen, new View(screen, scroll));
  const row = (y: number, height: number) => new View({ x: 12, y, width: 378, height }, list);
  const root = (y: number, height: number) => new View(screen, new View(screen, row(y, height)));
  const badge = (y: number, height = 32) => {
    const wrapper = new View({ x: 12, y, width: 378, height }, row(y, height + 16));
    const control = new View({ x: 7, y, width: 388, height }, wrapper);
    const button = new View(screen, new View(screen, control));
    const icon = new View({ x: 16, y: y + 5, width: 22, height: height - 10 }, button);
    new View(screen, icon);
    const labels = new View(screen, button);
    new View(screen, labels).tagName = "RN:Paragraph";
    return { wrapper, control, labels };
  };
  // LegendList's physical order is independent of the timeline.
  const end = root(498, 120), marker = root(449, 1), start = root(53, 348);
  const second = badge(450), first = badge(401, 31.999999999999943);
  const header = new View(screen, start);
  const track = module.exports.trackGalleryRow;
  const unmount = [
    track(start, { scope: "a", id: "p1", kind: "gallery" }),
    track(marker, { scope: "a", id: "p2", kind: "marker" }),
    track(end, { scope: "a", id: "end", kind: "reply" }),
  ];
  const plan: import("../client/timeline-gallery.ts").GalleryTools = {
    turnId: "t", commands: 3, others: 0, failed: 0, rows: ["p1", 1, "p2", 2, "end"],
  };
  let visible = false;
  const bind = (open = false) => module.exports.bindNativeToolRows(header, "a", plan, open, value => { visible = value; });
  return { first, second, end, plan, bind, scroll, list, unmount, visible: () => visible };
}

test("first measurements of an iOS photo burst share a resize budget with the tool disclosure", () => {
  const { markerHeight, stageMarker } = module.exports.nativeGallery;
  const run = nativeToolRun();
  const tick = (ms: number) => {
    frameTime += ms;
    for (const fn of [...frames!]) if (frames!.delete(fn)) fn();
  };
  // Place the tools beyond the protected area below the viewport so
  // the first frame competes with the photos for the same allowance.
  run.scroll.box = { ...run.scroll.box, y: -900 };
  const tokens = Array.from({ length: 5 }, () => ({}));
  const done: number[] = [];
  frames = new Set();
  const cancel = tokens.map((token, i) => {
    const row = galleryCell();
    Object.assign(row.cell, { parentElement: run.list });
    // Even the last photo just outside the viewport needs the allowance.
    row.marker.box.y = i === 3 ? -1135 : -2000;
    row.marker.box.height = markerHeight(token);
    assert.equal(row.marker.box.height + 16, 240);
    return stageMarker(row.marker, token, () => done.push(i));
  });
  const unbind = run.bind();
  try {
    cancel[4]?.();
    tick(16);
    assert.deepEqual(done, [0, 1]);
    assert.equal(run.first.control.style.display, undefined, "do not collapse both sets in one frame");
    tick(16);
    assert.deepEqual(done, [0, 1]);
    tick(16);
    assert.deepEqual(done, [0, 1, 2, 3]);
    tick(32);
    assert.equal(run.visible(), true);
    assert.equal(run.first.control.style.display, "none");
    assert.equal(markerHeight(tokens[1]), 1, "recycled rows keep the small height");
    assert.equal(markerHeight(tokens[4]), 224, "a never-committed measurement is not cached");
    assert.equal(frames.size, 0);
  } finally {
    unbind?.();
    cancel.forEach(stop => stop?.());
    frames = undefined;
    run.unmount.forEach(stop => stop?.());
  }
});

test("the iOS photo resize budget never holds a visible row, an unknown layout or a second pane", () => {
  const { stageMarker } = module.exports.nativeGallery;
  const a = nativeToolRun(), b = nativeToolRun();
  const done: number[] = [];
  frames = new Set();
  const start = (i: number, list?: object, y = -1400) => {
    const row = galleryCell();
    if (list) Object.assign(row.cell, { parentElement: list });
    Object.assign(row.marker.box, { height: 224, y });
    const stop = stageMarker(row.marker, {}, () => done.push(i));
    return { row, stop };
  };
  const cases = [start(0, a.list), start(1, a.list), start(2, a.list), start(3, a.list, 80),
    start(4), start(5, b.list), start(6, a.list)];
  const tick = () => {
    for (const fn of [...frames!]) if (frames!.delete(fn)) fn();
  };
  try {
    assert.deepEqual(done, [3, 4]);
    tick();
    assert.deepEqual(done, [3, 4, 0, 1, 5]);
    cases[2].row.marker.box.y = -10;
    tick();
    assert.equal(done.at(-1), 2);
    frameTime += 350;
    tick();
    assert.equal(done.at(-1), 6);
    assert.equal(frames.size, 0);
  } finally {
    cases.forEach(({ stop }) => stop?.());
    frames = undefined;
    for (const run of [a, b]) run.unmount.forEach(stop => stop?.());
  }
});

test("buffered iOS galleries do not resize distant moving cells or fold a discarded window", () => {
  const run = nativeToolRun();
  const count = timers.size;
  const advance = () => {
    assert.equal(timers.size, count + 1);
    const timer = timers.get(nextTimer)!;
    timers.delete(nextTimer);
    timer.callback();
  };
  run.scroll.box = { ...run.scroll.box, y: 3000 };
  let release = run.bind();
  try {
    assert.equal(run.visible(), false);
    run.scroll.box.y -= 200;
    advance();
    assert.equal(run.first.control.style.display, undefined);
    release?.();
    assert.equal(timers.size, count);
    release = run.bind();
    // At this speed (two viewports per sample), waiting for the owner
    // to get closer would fold the controls on top of a visible reply.
    run.scroll.box.y = 1360;
    advance();
    assert.equal(run.visible(), true);
    assert.equal(run.first.control.style.display, "none");
    release?.();
    release = run.bind(true);
    assert.equal(run.visible(), true);
    assert.equal(run.first.control.style.display, "flex");
    assert.equal(timers.size, count);
  } finally { release?.(); }
});

test("iOS leaves a receding gallery alone until it approaches from below", () => {
  const run = nativeToolRun();
  run.scroll.box = { ...run.scroll.box, y: -900 };
  frames = new Set();
  const frame = () => {
    for (const fn of [...frames!]) if (frames!.delete(fn)) fn();
  };
  const release = run.bind();
  try {
    frame();
    assert.equal(run.first.control.style.display, undefined, "wait for the direction of the recycled row");
    run.scroll.box.y = -970;
    frame();
    assert.equal(run.first.control.style.display, undefined, "don't resize the trailing edge");
    run.scroll.box.y = -880;
    frame();
    assert.equal(run.first.control.style.display, "none", "fold before the controls arrive");
    assert.equal(frames.size, 0);
  } finally { release?.(); frames = undefined; }
});

test("iOS uses the first positioned frames to compact approaching galleries before their tools come into view", () => {
  const { updateGallerySpacing: measure } = module.exports;
  const run = nativeToolRun();
  const row = galleryCell();
  Object.assign(row.cell, { parentElement: run.list });
  run.scroll.box = { ...run.scroll.box, y: 1900 };
  frames = new Set();
  const frame = () => {
    for (const fn of [...frames!]) if (frames!.delete(fn)) fn();
  };
  const release = run.bind();
  frame();
  const active = measure(row.marker);
  try {
    // Fabric can report the same position with fractional rounding.
    run.scroll.box.y -= 1e-12;
    frame();
    assert.equal(run.visible(), false, "two equal layout frames do not establish that scrolling has stopped");
    assert.equal(row.cell.box.height, 17);
    run.scroll.box.y = 1710;
    frame();
    // Both rows are still over a screen away, moving into the next screen.
    assert.deepEqual([run.visible(), row.cell.box.height], [true, 1]);
    assert.equal(run.first.control.style.display, "none");
  } finally { measure(null, active); release?.(); frames = undefined; }
});

function advanceNativePrefetch(elapsed = 50) {
  const timer = timers.get(nextTimer)!;
  assert.equal(timer.delay, 50);
  timers.delete(nextTimer);
  frameTime += elapsed;
  timer.callback();
}

test("a recycled iOS disclosure cannot take an older row's timer for an idle scroll", () => {
  const first = nativeToolRun();
  const second = nativeToolRun();
  const before = timers.size;
  const release = first.bind();
  frameTime += 47;
  const close = second.bind();
  try {
    assert.equal(timers.size, before + 1, "both rows share the native poll");
    advanceNativePrefetch(3);
    assert.ok(first.visible());
    assert.equal(second.visible(), false);
    assert.equal(second.first.control.style.display, undefined);
    advanceNativePrefetch();
    assert.ok(second.visible());
    assert.equal(timers.size, before);
  } finally { close?.(); release?.(); }
});

test("a long iOS fling does not exhaust the resize limit before any controls shrink", () => {
  const run = nativeToolRun();
  run.scroll.box = { ...run.scroll.box };
  const release = run.bind();
  try {
    for (let i = 0; i < 12; i++) {
      run.scroll.box.y -= 15;
      advanceNativePrefetch();
    }
    // Two distant photos have just used the allowance for this frame.
    frames = new Set();
    frameTime += 49;
    assert.ok(module.exports.nativeGallery.allowGalleryResize(run.scroll, run.scroll.box.height, 446));
    advanceNativePrefetch(1);
    assert.equal(run.first.control.style.display, undefined);
    assert.equal(frames.size, 1);
    frameTime += 26;
    for (const fn of [...frames]) if (frames.delete(fn)) fn();
    assert.equal(run.first.control.style.display, "none");
    assert.equal(frames.size, 0);
  } finally { release?.(); frames = undefined; }
});

test("iOS waits when folding the approaching tool run would remove over a quarter of the screen", () => {
  const count = timers.size;
  const run = nativeToolRun();
  // Two badges and a short viewport, as with the keyboard open.
  run.scroll.box = { ...run.scroll.box, height: 355, y: 1500 };
  const release = run.bind();
  try {
    run.scroll.box.y = 964;
    advanceNativePrefetch();
    assert.equal(run.first.control.style.display, undefined, "allow the moving window to finish recycling");
    advanceNativePrefetch();
    assert.equal(run.first.control.style.display, "none", "still compact the controls once settled");
    assert.equal(timers.size, count);
  } finally { release?.(); }
});

test("iOS keeps a large buffered run stable through a slow approach and folds it at rest", () => {
  const run = nativeToolRun();
  // With the keyboard open these two rows account for over a quarter of
  // the viewport. The reply is still more than a full screen away.
  run.scroll.box = { ...run.scroll.box, height: 355, y: 1300 };
  const release = run.bind();
  try {
    run.scroll.box.y = 1080;
    advanceNativePrefetch();
    assert.equal(run.first.control.style.display, undefined, "a premature fold can evict and remount the gallery");
    advanceNativePrefetch();
    assert.equal(run.visible(), true, "a stationary gallery can fold before the reply is on screen");
    assert.equal(run.first.control.style.display, "none");
  } finally { release?.(); }
});

test("iOS does not pull a visible reply up by a large fold after a fast swipe", () => {
  const run = nativeToolRun();
  run.scroll.box = { ...run.scroll.box, height: 355, y: 1300 };
  const release = run.bind();
  try {
    run.scroll.box.y = 230;
    advanceNativePrefetch();
    advanceNativePrefetch();
    assert.equal(run.visible(), false);
    assert.equal(run.first.control.style.display, undefined);
  } finally { release?.(); }
});

test("iOS does not fold controls across the reading position during a fling or reversal", () => {
  const count = timers.size;
  const run = nativeToolRun();
  // The last badge starts less than one screen above the reader.
  run.scroll.box = { ...run.scroll.box, y: 1080 };
  const release = run.bind();
  try {
    for (const y of [860, 540, 489, 418, 330, 405, 450, 0]) {
      assert.equal(run.first.control.style.display, undefined);
      assert.equal(run.visible(), false);
      run.scroll.box.y = y;
      advanceNativePrefetch();
    }
    assert.equal(run.visible(), false);
    advanceNativePrefetch();
    assert.equal(run.visible(), true, "fold once the visible controls stop moving");
    assert.equal(run.first.control.style.display, "none");
    assert.equal(timers.size, count);
  } finally { release?.(); }
});

test("iOS folds all the tools when a swipe stops partway through the photo", () => {
  const run = nativeToolRun();
  run.scroll.box = { ...run.scroll.box, y: 1080 };
  const release = run.bind();
  try {
    run.scroll.box.y = 230;
    advanceNativePrefetch();
    assert.equal(run.first.control.style.display, undefined, "wait for the swipe to settle");
    advanceNativePrefetch();
    assert.deepEqual([run.visible(), run.first.control.style.display, run.second.control.style.display],
      [true, "none", "none"]);
  } finally { release?.(); }
});

test("iOS keeps the reading position when a swipe stops inside a gallery's tool rows", () => {
  const count = timers.size;
  const run = nativeToolRun();
  run.scroll.box = { ...run.scroll.box, y: 1080 };
  const release = run.bind();
  try {
    run.scroll.box.y = 450;
    advanceNativePrefetch();
    advanceNativePrefetch();
    assert.equal(run.first.control.style.display, undefined, "a late fold would displace the visible reply");
    assert.equal(timers.size, count, "no idle polling");
    run.scroll.box.y = 0;
    module.exports.trackGalleryRow({}, { scope: "b", id: "another", kind: "reply" })?.();
    assert.equal(timers.size, count, "activity in another conversation leaves this run alone");
    module.exports.trackGalleryRow({}, { scope: "a", id: "next", kind: "reply" })?.();
    advanceNativePrefetch();
    assert.equal(run.first.control.style.display, "none", "fold once the gallery is back in view");
    assert.equal(timers.size, count);
  } finally { release?.(); }
});

test("a tool that changes while waiting for the iOS scroll to settle stays visible", () => {
  const count = timers.size;
  const run = nativeToolRun();
  const release = run.bind();
  try {
    assert.equal(run.visible(), false);
    run.second.control.childNodes.push(run.second.labels);
    advanceNativePrefetch();
    assert.equal(run.visible(), false);
    assert.equal(run.first.control.style.display, undefined);
    assert.equal(run.second.control.style.display, undefined);
    assert.equal(timers.size, count);
  } finally { release?.(); }
});

test("the first positioned iOS frame compacts empty markers but waits to fold visible tools", () => {
  const { updateGallerySpacing: measure } = module.exports;
  const before = timers.size;
  const run = nativeToolRun();
  const row = galleryCell();
  Object.assign(row.cell, { parentElement: run.list });
  run.scroll.box = { ...run.scroll.box, y: 3000 };
  frames = new Set();
  const frame = () => {
    for (const fn of [...frames!]) if (frames!.delete(fn)) fn();
  };
  const release = run.bind();
  frame();
  const active = measure(row.marker);
  try {
    frame(); // The first pass may still position each photo at its estimated height.
    assert.equal(run.visible(), false);
    assert.equal(row.cell.box.height, 17);
    run.scroll.box.y = 0;
    frame();
    assert.equal(row.cell.box.height, 1);
    assert.equal(run.visible(), false);
    frame();
    advanceNativePrefetch();
    assert.equal(run.visible(), true);
    assert.equal(timers.size, before);
  } finally { measure(null, active); release?.(); frames = undefined; }
});

test("reversing the scroll through distant iOS markers leaves their first measurements intact", () => {
  const { updateGallerySpacing: measure } = module.exports;
  const count = timers.size;
  const scroll = {
    tagName: "RN:ScrollView", id: "agent-chat-scroll-native-virtualized",
    y: 3400, getBoundingClientRect() { return { y: this.y, height: 812 }; },
  };
  const list = { parentElement: { parentElement: scroll } };
  const rows = Array.from({ length: 15 }, () => galleryCell());
  for (const { cell } of rows) Object.assign(cell, { parentElement: list });
  const active = rows.map(row => measure(row.marker));
  assert.ok(rows.every(row => row.cell.box.height === 17));
  const advance = () => {
    assert.equal(timers.size, count + 1);
    const timer = timers.get(nextTimer)!;
    timers.delete(nextTimer);
    timer.callback();
  };
  scroll.y -= 160;
  advance();
  assert.ok(rows.every(row => row.writes.length === 0));
  measure(null, active[0]);
  rows[1].wrapper.childNodes.push(galleryCell().marker);
  rows[2].cell.childNodes.push(galleryCell().wrapper);
  scroll.y = 0;
  advance();
  assert.equal(timers.size, count);
  assert.deepEqual(rows.slice(0, 4).map(row => row.cell.box.height), [17, 17, 17, 1]);
  rows.forEach((_, i) => measure(null, active[i]));
  assert.ok(rows.slice(0, 3).every(row => !row.writes.length));
  assert.ok(rows.every(row => row.cell.box.height === 17));
});

test("recycled iOS markers keep the measured one-point gap on their first frame", () => {
  const run = nativeToolRun();
  const row = galleryCell();
  run.scroll.box = { ...run.scroll.box, y: 3900 };
  Object.assign(row.cell, { parentElement: run.list });
  const measure = module.exports.updateGallerySpacing;
  const active = measure(row.marker, undefined, true);
  try {
    assert.equal(row.cell.box.height, 1);
    assert.equal(row.writes.length, 1);
  } finally { measure(null, active); }
  assert.equal(row.cell.box.height, 17);
});

test("iOS does not expand the last folded tool cells as they cross the top edge", () => {
  for (const owner of [0, 1]) {
    const run = nativeToolRun();
    const release = run.bind();
    advanceNativePrefetch();
    // The disappearing gallery leaves its zero-height controls in 1pt
    // cells for two native frames. Restoring them here pushes the reply.
    run.scroll.box = { ...run.scroll.box, y: 403 };
    Object.assign(run.first.wrapper.parentElement!.box, { y: 401, height: 1 });
    Object.assign(run.second.wrapper.parentElement!.box, { y: 403, height: 1 });
    frames = new Set();
    try {
      run.unmount[owner]?.();
      release?.();
      for (let i = 0; i < 2; i++) {
        assert.equal(run.first.control.style.display, "none");
        assert.equal(run.second.wrapper.style.marginBottom, 1);
        run.scroll.box.y += 53;
        for (const fn of [...frames]) if (frames.delete(fn)) fn();
      }
      assert.equal(frames.size, 0);
      assert.equal(run.first.control.style.display, "flex");
      assert.equal(run.second.wrapper.style.marginBottom, 16);
    } finally { frames = undefined; run.unmount.forEach(stop => stop?.()); }
  }
});

test("a user opening the iOS disclosure at the top still gets the original controls immediately", () => {
  const run = nativeToolRun();
  const release = run.bind();
  advanceNativePrefetch();
  run.scroll.box = { ...run.scroll.box, y: 403 };
  run.first.wrapper.parentElement!.box.height = 1;
  frames = new Set();
  try {
    release?.();
    run.bind(true)?.();
    assert.equal(frames.size, 0);
    assert.equal(run.first.control.style.display, "flex");
    assert.equal(run.first.wrapper.style.marginBottom, 16);
  } finally { frames = undefined; run.unmount.forEach(stop => stop?.()); }
});

test("native gallery rows tolerate Fabric rounding and restore all original controls on detach", () => {
  const run = nativeToolRun();
  const release = run.bind();
  try {
    advanceNativePrefetch();
    assert.ok(run.visible());
    for (const badge of [run.first, run.second]) {
      assert.equal(badge.control.style.display, "none");
      assert.equal(badge.wrapper.style.marginBottom, 1);
    }
    run.unmount[1]?.();
    assert.equal(run.visible(), false);
    for (const badge of [run.first, run.second]) {
      assert.equal(badge.control.style.display, "flex");
      assert.equal(badge.wrapper.style.marginBottom, 16);
    }
  } finally { release?.(); }
});

test("the same iOS conversation in two panes owns two independent tool disclosures", () => {
  const first = nativeToolRun();
  const release = first.bind();
  advanceNativePrefetch();
  const second = nativeToolRun();
  const close = second.bind();
  try {
    advanceNativePrefetch();
    assert.ok(first.visible() && second.visible());
    second.unmount[2]?.();
    assert.equal(second.visible(), false);
    assert.equal(second.first.wrapper.style.marginBottom, 16);
    assert.equal(first.visible(), true);
    assert.equal(first.first.wrapper.style.marginBottom, 1);
  } finally { close?.(); release?.(); }
});

test("a verified iOS gallery restores failed tool controls on expand and on list recycling", () => {
  const run = nativeToolRun();
  run.plan.failed = 3;
  let release = run.bind();
  try {
    advanceNativePrefetch();
    assert.ok(run.visible());
    assert.equal(run.first.control.style.display, "none");
    assert.equal(run.second.control.style.display, "none");
    release?.();
    release = run.bind(true);
    assert.equal(run.first.control.style.display, "flex");
    assert.equal(run.second.control.style.display, "flex");
    release?.();
    release = run.bind();
    advanceNativePrefetch();
    run.unmount[1]?.();
    assert.equal(run.visible(), false);
    assert.equal(run.first.control.style.display, "flex");
    assert.equal(run.second.control.style.display, "flex");
  } finally { release?.(); }
});

test("iOS requires the actual compaction divider in this chat and restores the tools when it leaves", () => {
  const run = nativeToolRun();
  run.plan.rows[4] = { compaction: 7 };
  const release = run.bind();
  try {
    assert(!run.visible(), "a reply cannot substitute for the divider");
    run.unmount[2]?.();
    const other = module.exports.trackGalleryRow(run.end, { scope: "b", id: null, kind: "compaction" });
    assert(!run.visible());
    other?.();
    const leave = module.exports.trackGalleryRow(run.end, { scope: "a", id: null, kind: "compaction" });
    assert.ok(timers.has(nextTimer), "the mounted divider schedules a position check");
    advanceNativePrefetch();
    assert.equal(run.first.control.style.display, "none");
    assert.equal(run.second.control.style.display, "none");
    assert.deepEqual(run.end.style, {});
    leave?.();
    assert(!run.visible());
    assert.equal(run.first.control.style.display, "flex");
    assert.equal(run.second.control.style.display, "flex");
  } finally { release?.(); }
});

test("unrecognized or unsealed native runs keep every badge visible", () => {
  const cases: ((run: ReturnType<typeof nativeToolRun>) => void)[] = [
    run => { run.plan.failed = 4; },
    run => { run.plan.failed = -1; },
    run => { run.plan.failed = NaN; },
    run => { run.plan.failed = 1; run.plan.rows[2] = "unknown"; },
    run => { run.scroll.id = "other-scroll"; },
    run => { run.second.control.childNodes.push(run.second.labels); },
    run => { run.second.labels.childNodes.push(run.second.labels); },
    run => { run.second.control.box.width -= 1; },
    run => { run.plan.rows[2] = "unknown"; },
    run => { run.first.wrapper.setNativeProps = () => { throw Error("detached"); }; },
    run => { run.second.control.setNativeProps = () => { throw Error("lost second badge"); }; },
    run => { run.first.control.isConnected = false; },
    run => { run.plan.rows[1] = 0; },
    run => { run.plan.rows[3] = 1; },
    run => { run.first.labels.childNodes[0].tagName = "RN:View"; },
    run => { run.second.control.parentElement!.childNodes.push(run.second.labels); },
    run => { run.list.childNodes[0].box.y += 1; },
  ];
  for (const change of cases) {
    const run = nativeToolRun();
    change(run);
    const release = run.bind();
    try {
      assert.equal(run.visible(), false, String(change));
      for (const badge of [run.first, run.second]) {
        assert.notEqual(badge.control.style.display, "none");
        assert.notEqual(badge.wrapper.style.marginBottom, 1);
      }
    } finally { release?.(); }
  }
});

for (const platform of ["ios", "web"]) {
  test(`${platform} keeps one gallery owner while the list recycles photos above the viewport`, async t => {
    const render = registeredCards().get("inline-review")!;
    const photos = Array.from({ length: 16 }, (_, i) => ({
      type: "assistant_message", messageId: "pic" + i, text: "![Picture](/" + i + ".png)",
    }));
    const shell = (count: number) => Array.from({ length: count }, (_, i) => ({
      ...work, name: i === 4 ? "read" : "shell",
    }));
    const items = [prompt, ...photos.slice(0, 6), ...shell(1), ...photos.slice(6, 10), ...shell(2),
      ...photos.slice(10, 13), ...shell(5), ...photos.slice(13), ...shell(1), answer];
    const entries = items.map((item, i) => ({
      item: item.type === "tool_call" ? { ...item, callId: "tool-" + i } : item,
      turnId: "turn", seqStart: i + 1, seqEnd: i + 1,
    }));
    const release = module.exports.retainTurnIndex("4:hostagent", {
      subscribe: () => () => {}, refetch: async () => ({ agent: { status: "idle" }, entries }),
    }, 0);
    bridge.subscribeToStores = true;
    const scopes = photos.map(() => new HookScope());
    t.after(() => {
      bridge.subscribeToStores = false;
      scopes.forEach(scope => scope.dispose());
      release();
      module.exports.disposeTurnIndexes();
    });
    const row = (i: number) => scopes[i].renderCard(render, {
      agentId: "agent", host: { id: "host" }, timestamp: new Date(i * 1000),
      item: { data: { ...photos[i], phase: "complete" } }, layout: { platform, compact: platform === "ios" },
      theme: { colors: new Proxy({}, { get: () => "#aaaaaa" }) },
    });
    await new Promise<void>(resolve => setImmediate(resolve));
    for (let i = photos.length - 1; i > 0; --i) assert.equal(row(i).props.testID, "inline-review-gallery-continuation");
    const summary = descendants(row(0)).find(node => node.props.tools)?.props.tools;
    assert.deepEqual(structuredClone(summary), {
      commands: 8, others: 1, failed: 0, turnId: "turn",
      rows: ["pic0", "pic1", "pic2", "pic3", "pic4", "pic5", 1, "pic6", "pic7", "pic8", "pic9", 2,
        "pic10", "pic11", "pic12", 5, "pic13", "pic14", "pic15", 1, "reply"],
    });
    // Leaving the overscan window must not move a full-height gallery to
    // the next marker. Otherwise the list immediately remounts this range.
    for (let i = 0; i < 4; ++i) {
      scopes[i].dispose();
      assert.equal(row(i + 1).props.testID, "inline-review-gallery-continuation");
    }
  });
}

test("Desktop resolves the previous page before measuring a split gallery on upward scroll", async t => {
  const render = registeredCards().get("inline-review")!;
  const entries = Array.from({ length: 14 }, (_, i) => ({
    turnId: "turn", seqEnd: i + 1,
    item: { ...answer, messageId: "r" + i, text: i < 6 ? `![Photo](/${i}.png)` : "Note " + i },
  }));
  const requests: string[] = [];
  const release = module.exports.retainTurnIndex("4:hostagent", {
    subscribe: () => () => {},
    async refetch({ direction }) {
      requests.push(direction);
      const older = direction === "before";
      return {
        entries: older ? entries.slice(0, 4) : entries.slice(4), agent: { status: "idle" },
        startCursor: { epoch: "one", seq: older ? 1 : 5 }, hasOlder: !older,
      };
    },
  }, 0);
  const scopes = entries.map(() => new HookScope());
  t.after(() => {
    scopes.forEach(scope => scope.dispose());
    release();
    module.exports.disposeTurnIndexes();
  });
  const mount = (i: number) => scopes[i].renderCard(render, {
    agentId: "agent", host: { id: "host" }, timestamp: new Date(i * 1000),
    item: { data: { ...entries[i].item, phase: "complete" } }, layout: { platform: "web", compact: false },
    theme: { colors: new Proxy({}, { get: () => "#aaaaaa" }) },
  });
  await new Promise<void>(resolve => setImmediate(resolve));
  mount(13);
  assert.deepEqual(requests, ["tail"]);
  mount(7);
  mount(6);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(requests, ["tail", "before"]);
  assert.equal(mount(4).props.testID, "inline-review-gallery-continuation");
});

test("grouping photos across tool calls only attaches native spacing to empty iOS rows", async t => {
  const render = registeredCards().get("inline-review")!;
  const photos = Array.from({ length: 17 }, (_, index) => ({
    type: "assistant_message", messageId: "photo" + index, text: "![Photo](/" + index + ".png)",
  }));
  const items = [prompt, ...photos.slice(0, 9), work, ...photos.slice(9, 14),
    { ...work, callId: "second" }, ...photos.slice(14), { ...work, callId: "third" }, answer];
  const entries = items.map((item, i) => ({ item, turnId: "turn", seqStart: i + 1, seqEnd: i + 1 }));
  const release = module.exports.retainTurnIndex("4:hostagent", {
    subscribe: () => () => {}, refetch: async () => ({ agent: { status: "idle" }, entries }),
  }, 0);
  bridge.subscribeToStores = true;
  const scopes = photos.map(() => new HookScope());
  t.after(() => {
    bridge.subscribeToStores = false;
    scopes.forEach(scope => scope.dispose());
    release();
    module.exports.disposeTurnIndexes();
  });
  const rows = (platform: string) => photos.map((photo, i) => scopes[i].renderCard(render, {
    agentId: "agent", host: { id: "host" }, timestamp: new Date(i * 1000),
    item: { data: { ...photo, phase: "complete" } }, layout: { platform, compact: true },
    theme: { colors: new Proxy({}, { get: () => "#aaaaaa" }) },
  }));
  rows("ios");
  await new Promise<void>(resolve => setImmediate(resolve));
  const ios = rows("ios");
  assert.notEqual(ios[0].props.testID, "inline-review-gallery-continuation");
  for (const { props } of ios.slice(1)) {
    assert.equal(props.testID, "inline-review-gallery-continuation");
    assert.equal((props.style as { height: number }).height, 1);
    assert.equal(props.collapsable, false);
    assert.ok(props.ref);
  }
  const { marker, writes } = galleryCell();
  (ios[1].props.ref as { current: unknown }).current = marker;
  rows("ios");
  assert.deepEqual(writes, [["wrapper", "marginBottom", 0]]);
  for (const { props } of rows("web").slice(1)) {
    assert.equal(props.testID, "inline-review-gallery-continuation");
    assert.equal(props.ref, undefined);
  }
});

test("compact gallery tool rows leave the photo editor below saved comments in a bottom-aligned chat", () => {
  const fixture = draftFixture(true);
  const target = { kind: "image", path: [0], imageIndex: 0, url: "one.png", alt: "One" };
  const comments = ["first", "second"].map(id => ({ id, messageId: "reply", target }));
  try {
    const chunk = fixture.elements().find(node => node.props.onSetEditing)!;
    for (const [platform, compact, grouped] of [
      ["web", true, true], ["web", false, true], ["ios", true, true], ["web", true, false],
    ] as const) {
      const scope = new HookScope();
      try {
        const row = scope.renderCard(chunk.type as Card, {
          ...chunk.props, platform, compact, comments, editing: { target }, editorNode: { type: "Editor", props: {} },
          gallery: { owner: { id: "reply" }, byId: new Map(), tools: grouped ? { turnId: "t" } : undefined },
        });
        const extras = descendants(row).find(node => node.props.targetExtras)!.props.targetExtras as (path: number[]) => Element;
        const children = descendants(extras([0])).filter(n => n.type === "Editor" || n.props.onEdit);
        const order = children.map(n => n.type === "Editor" ? "editor" : (n.props.comment as { id: string }).id);
        assert.deepEqual(order, platform === "web" && compact && grouped
          ? ["first", "second", "editor"] : ["editor", "first", "second"]);
        assert.equal(descendants(extras([1])).filter(n => n.type === "Editor").length, 0);
      } finally { scope.dispose(); }
    }
  } finally { fixture.dispose(); }
});

test("peer cards share one pane listener, ignore stale IDs and release the observer on the last unmount", () => {
  const { peerSlot } = module.exports;
  const parent = {};
  let observed = 0, released = 0, notifications = 0;
  let changed!: () => void;
  class Observer {
    constructor(update: () => void) { changed = update; }
    observe(target: object, options: { subtree?: boolean }) {
      assert.equal(target, parent);
      assert.ok(!options.subtree);
      observed++;
    }
    disconnect() { released++; }
  }
  const card = (id: string) => {
    const row = { id, parentElement: parent, childElementCount: 1, nextElementSibling: null as object | null,
      getAttribute() { return this.id; } };
    const view = { closest: (selector: string) => selector === "[data-message-id]" ? row : {},
      ownerDocument: { defaultView: { MutationObserver: Observer } } };
    return { row, view };
  };
  const first = card("agent_tool_turn:t/first"), last = card("agent_tool_turn:t/agent%3Alast");
  first.row.nextElementSibling = last.row;
  bridge.platform.OS = "ios";
  assert.equal(peerSlot(first.view, "first"), undefined);
  bridge.platform.OS = "web";
  assert.equal(peerSlot(last.view, "other"), undefined);
  const a = peerSlot(first.view, "first")!, b = peerSlot(last.view, "agent:last")!;
  assert.equal(a.next(), b.row);
  const refresh = () => notifications++;
  const offA = a.watch(refresh), offB = b.watch(refresh);
  assert.equal(observed, 1);
  changed();
  assert.equal(notifications, 1, "one notification per store, regardless of the run length");
  offA();
  assert.equal(released, 0);
  last.row.id = "agent_tool_turn:t/new";
  assert.equal(b.row, null);
  changed();
  assert.equal(notifications, 2);
  offB();
  assert.equal(released, 1);
});

test("the peer disclosure restores native controls on expand, focus, interruption and recycle", () => {
  bridge.platform.OS = "web";
  let notify!: () => void;
  class Observer {
    constructor(update: () => void) { notify = update; }
    observe() {}
    disconnect() {}
  }
  const parent = {};
  const make = (id: string, type = "tool-call-badge") => ({
    id, getAttribute() { return this.id; }, childElementCount: 1, parentElement: parent,
    matches: () => false, querySelector: () => type === "peer" ? {} : null,
    firstElementChild: { childElementCount: 1, style: { display: "" },
      firstElementChild: { childElementCount: 1, getAttribute: () => type, nextElementSibling: null } },
    nextElementSibling: null as unknown, style: { minHeight: "" },
  });
  const prefix = "agent_tool_turn:t/";
  const anchor = make(prefix + "a"), peer = make(prefix + "peer%3Ab", "peer");
  const header = {
    closest: (selector: string) => selector === "[data-message-id]" ? anchor : {},
    ownerDocument: { defaultView: { MutationObserver: Observer } },
  };
  const plan: import("../client/peer-groups.ts").PeerActivity = {
    turnId: "t", after: "peer:b", end: "end", commands: 2, others: 2, finished: 2,
    steps: ["finished", "call", "call", "call", "finished", "call"],
  };
  for (const summary of [false, true]) {
    const finish = make(prefix + "done1"), another = make(prefix + "done2"), end = make("end");
    const tools = summary ? [
      make("turn-summary:" + JSON.stringify(["inline-review", peer.id, peer.id + "/0"]), "turn-summary"), finish, another,
    ] : [finish, make(prefix + "shell", "tool-call-group"), another, make(prefix + "last")];
    const rows = [anchor, peer, ...tools, end];
    rows.forEach((row, i) => { row.nextElementSibling = rows[i + 1] ?? null; });
    const visible = () => tools.every(row => !row.firstElementChild.style.display && !row.style.minHeight);
    let active = false, preserved = false;
    const bind = (expanded?: boolean) => module.exports.bindToolRows(header, plan, expanded, (show, preserve) => {
      active = show; preserved = preserve;
    })!;
    const stop = bind();
    assert.ok(active && tools.every(row => row.firstElementChild.style.display === "none" && row.style.minHeight === "1px"));
    for (const row of [anchor, peer, end, tools[0]]) {
      const old = row.id;
      row.id = "unrelated";
      notify();
      assert.ok(!active && visible());
      row.id = old;
      notify();
      assert.ok(active && !visible());
    }
    finish.childElementCount++;
    notify();
    assert.ok(!active && visible());
    finish.childElementCount--;
    finish.matches = () => true;
    notify();
    assert.ok(active && preserved && visible());
    stop();
    finish.matches = () => false;
    const open = bind(true);
    assert.ok(active && visible());
    if (summary) {
      // Opening Paseo's Overview inserts an empty spacer and renders
      // each command in its own wrapper, interleaved with the notices.
      const body = tools[0].firstElementChild;
      let empty = true;
      body.childElementCount++;
      Object.assign(body.firstElementChild, { nextElementSibling: { style: { display: "" }, matches: () => empty } });
      const calls = Array.from({ length: 4 }, (_, n) => {
        const row = make(prefix + "command-" + n);
        const badge = row.firstElementChild.firstElementChild;
        Object.assign(row.firstElementChild, { firstElementChild: {
          childElementCount: 1, firstElementChild: badge, getAttribute: () => null, nextElementSibling: null,
        } });
        return row;
      });
      tools.splice(2, 0, ...calls.slice(0, 3));
      tools.push(calls[3]);
      tools.forEach((row, i) => { row.nextElementSibling = tools[i + 1] ?? end; });
      notify();
      assert.ok(active && visible(), "keep the parent disclosure while Paseo's summary is expanded");
      open();
      const existing = bind();
      assert.ok(active && preserved && visible(), "never auto-fold open details");
      existing();
      const closeDetails = bind(false);
      assert.ok(active && tools.every(row => row.firstElementChild.style.display === "none"));
      empty = false;
      notify();
      assert.ok(!active && visible(), "an action next to Overview must remain visible");
      empty = true;
      notify();
      assert.ok(active && !visible());
      calls[1].firstElementChild.firstElementChild.childElementCount++;
      notify();
      assert.ok(!active && visible(), "a second control in a call wrapper must stay visible");
      closeDetails();
      continue;
    }
    open();
    const closed = bind(false);
    assert.ok(active && !visible());
    closed();
    assert.ok(visible());
    // The last group displays "Ran 1 command" when Paseo also includes
    // a thinking step, using the first step as the host row's identity.
    tools[3] = make("thought_123_abc_4", "tool-call-group");
    another.nextElementSibling = tools[3];
    tools[3].nextElementSibling = end;
    const unrecognized = bind();
    assert.ok(!active && visible());
    unrecognized();
    plan.steps.splice(-1, 0, "thought");
    const grouped = bind();
    assert.ok(active && !visible());
    tools[3].id = prefix + "other";
    notify();
    assert.ok(!active && visible());
    grouped();
    plan.steps.splice(-2, 1);
  }
});

test("gallery disclosure binds only the matching siblings and releases all host styles on recycle", () => {
  let notify!: () => void, connected = false;
  class Observer {
    constructor(update: () => void) { notify = update; }
    observe() { connected = true; }
    disconnect() { connected = false; }
  }
  const group = "tool-call-group", badge = "tool-call-badge";
  const parent = {};
  const rows = ["a", "agent_tool_turn:t/first", "b", "agent_tool_turn:t/second", "c"].map((id, i) => {
    const tool = { childElementCount: 1, getAttribute: () => i === 1 ? group : badge,
      nextElementSibling: null as null | { style: { display: string }; matches(selector: string): boolean } };
    const inner = { style: { display: "" }, childElementCount: 1, firstElementChild: tool };
    return {
      id, getAttribute: () => rows[i].id, childElementCount: 1, firstElementChild: inner,
      parentElement: parent, style: { minHeight: "" }, querySelector: (_selector: string) => i === 2 ? {} : null,
      matches: () => false, nextElementSibling: null as unknown,
    };
  });
  rows.forEach((row, i) => { row.nextElementSibling = rows[i + 1]; });
  const header = {
    closest: (selector: string) => selector === "[data-message-id]" ? rows[0] : {},
    ownerDocument: { defaultView: { MutationObserver: Observer } },
  };
  const plan = { turnId: "t", commands: 2, others: 1, failed: 1, rows: ["a", 2, "b", 1, "c"] };
  const display = () => rows.map(row => row.firstElementChild.style.display);
  const plain = ["", "", "", "", ""];
  const folded = ["", "none", "", "none", ""];
  let visible = false, expanded = false;
  const update = (show: boolean, preserve: boolean) => { visible = show; expanded = preserve; };
  const bind = module.exports.bindToolRows;
  bridge.platform.OS = "ios";
  assert.equal(bind(header, plan, false, update), undefined);
  assert.deepEqual(display(), plain);
  bridge.platform.OS = "web";
  const stop = bind(header, plan, undefined, update)!;
  assert(visible && connected);
  assert.deepEqual(display(), folded);
  assert.deepEqual(rows.map(row => row.style.minHeight), ["", "1px", "", "1px", ""]);
  const body = rows[1].firstElementChild;
  body.childElementCount = 2;
  body.firstElementChild.nextElementSibling = { style: { display: "contents" }, matches: s => s === ":empty" };
  notify();
  assert.deepEqual(display(), folded, "Paseo adds an empty sheet provider on narrow screens");
  body.firstElementChild.nextElementSibling.matches = () => false;
  notify();
  assert.deepEqual(display(), plain, "a populated sibling is not safe to fold");
  body.firstElementChild.nextElementSibling = null;
  body.childElementCount = 1;
  for (const [i, id] of [[2, "replaced"], [3, "agent_tool_turn:other/second"], [4, "different"]] as const) {
    const old = rows[i].id;
    rows[i].id = id;
    notify();
    assert(!visible);
    assert.deepEqual(display(), plain);
    rows[i].id = old;
    notify();
    assert.deepEqual(display(), folded);
  }
  rows[1].childElementCount = 2;
  notify();
  assert(!visible, "a sibling control must stay accessible");
  assert.deepEqual(display(), plain);
  rows[1].childElementCount = 1;
  rows[1].firstElementChild.firstElementChild.childElementCount = 2;
  notify();
  assert(visible && expanded, "keep a detail that was opened before grouping");
  assert.deepEqual(display(), plain);
  stop();
  const close = bind(header, plan, false, update)!;
  assert.deepEqual(display(), folded);
  close();
  assert(!connected);
  assert.deepEqual(display(), plain);
  assert.deepEqual(rows.map(row => row.style.minHeight), plain);
  const open = bind(header, plan, true, update)!;
  assert.deepEqual(display(), plain);
  open();
  rows[4].id = "compaction_123";
  const divider = bind(header, { ...plan, rows: ["a", 2, "b", 1, { compaction: 7 }] }, false, update)!;
  assert.deepEqual(display(), plain, "a loading or unknown divider is not a boundary");
  rows[4].querySelector = (selector: string) => selector === '[data-testid="inline-review-compaction-complete"]' ? {} : null;
  notify();
  assert.deepEqual(display(), folded);
  rows[4].id = "other";
  notify();
  assert.deepEqual(display(), plain);
  divider();

  rows[4].id = "c";
  rows[1].firstElementChild.firstElementChild.childElementCount = 1;
  let scroll: (() => void) | undefined;
  const pane = {
    getBoundingClientRect: () => ({ top: 100, bottom: 800 }),
    addEventListener(type: string, callback: () => void) {
      assert.equal(type, "scroll");
      scroll = callback;
    },
    removeEventListener(_type: string, callback: () => void) { if (callback === scroll) scroll = undefined; },
  };
  let top = -500;
  const firstTimer = nextTimer;
  const settle = () => {
    for (const [id, timer] of [...timers]) if (id > firstTimer && timers.delete(id)) timer.callback();
  };
  const move = () => { assert(scroll); scroll(); };
  const virtual = {
    ...header, closest: (selector: string) => selector === "[data-message-id]" ? rows[0] : pane,
  };
  Object.assign(rows[0], {
    getAttribute: (key: string) => key === "data-index" ? "0" : rows[0].id,
    getBoundingClientRect: () => ({ top, bottom: top + 400 }),
  });
  const leave = bind(virtual, plan, undefined, update)!;
  assert.deepEqual(display(), plain, "a row entering the virtual buffer must not resize its own window");
  settle();
  assert.deepEqual(display(), plain);
  top = -277; // Just 23px of the row remain above the tools.
  move();
  settle();
  assert.deepEqual(display(), plain, "do not move the reply when only the edge of the gallery is visible");
  move();
  leave();
  assert(!scroll && !connected && !timers.has(nextTimer), "a queued check cannot rebind a recycled gallery");
  assert.deepEqual(display(), plain);
  const visibleRun = bind(virtual, plan, undefined, update)!;
  top = -30; // The first 130px of the photo have already scrolled out.
  const initial = nextTimer;
  move();
  assert(!timers.has(initial), "scrolling cancels the pending fold");
  frames = new Set();
  try {
    settle();
    assert.deepEqual(display(), plain, "a queued scroll can still arrive before the next paint");
    assert.equal(frames.size, 1);
    move();
    assert.equal(frames.size, 0, "a scroll at the frame boundary cancels the fold");
  } finally { frames = undefined; }
  settle();
  assert.deepEqual(display(), folded, "a cropped photo still has a visible disclosure");
  assert(!scroll && connected);
  visibleRun();
  assert.deepEqual(display(), plain);
  assert(!connected);
  const interrupted = bind(virtual, plan, undefined, update)!;
  rows[1].childElementCount = 2;
  settle();
  assert.deepEqual(display(), plain, "a control added during the gesture stays accessible");
  interrupted();
  rows[1].childElementCount = 1;
  const explicit = bind(virtual, plan, false, update)!;
  assert.deepEqual(display(), folded, "explicit toggles do not wait for scrolling");
  explicit();
  assert(!scroll && !connected);
  const opened = bind(virtual, plan, true, update)!;
  rows[3].nextElementSibling = null;
  notify();
  assert(visible, "expanding the tools can push the reply out of the virtual window");
  assert.deepEqual(display(), plain);
  rows[3].nextElementSibling = rows[4];
  notify();
  assert(visible);
  opened();
  assert(!scroll && !connected);
});

test("a late bottom alignment cannot hide the beginning of a report opened at the bottom", () => {
  bridge.platform.OS = "web";
  for (const sender of ["review", { id: "peer", title: "Test runner" }] as const) {
    const fixture = new Fixture('Review:\n\n[1] On: "First"\nComment: "Review this"', true, sender);
    const pane = Object.assign(new EventTarget(), { scrollTop: 400, scrollHeight: 900, clientHeight: 500 });
    const ownerDocument = new EventTarget();
    const ref = fixture.button().props.ref as { current: unknown };
    try {
      ref.current = {
        ownerDocument, isConnected: true, getAttribute: () => "true", closest: () => pane,
        scrollIntoView({ block }: { block: string }) {
          // A visible header can be the last visible line with its entire body below the fold.
          if (block === "start" || pane.scrollTop > 850) pane.scrollTop = 850;
        },
      };
      fixture.press();
      pane.scrollHeight += 1200;
      fixture.render();
      assert.equal(pane.scrollTop, 850, "show the first lines on expansion");
      pane.scrollTop = 1600;
      pane.dispatchEvent(new Event("scroll"));
      assert.equal(pane.scrollTop, 850, "restore the header after Paseo follows new content");
      ownerDocument.dispatchEvent(new Event("wheel"));
      pane.scrollTop = 1600;
      pane.dispatchEvent(new Event("scroll"));
      assert.equal(pane.scrollTop, 1600, "let the reader scroll to the end");
    } finally { fixture.dispose(); }
  }
});

test("only a pinned transcript follows an opened report until the reader interacts", () => {
  bridge.platform.OS = "web";
  for (const action of ["wheel", "pointerdown", "keydown", "unmount", "unpinned"]) {
    let reveals = 0;
    const ownerDocument = new EventTarget();
    const atEnd = 700;
    const pane = Object.assign(new EventTarget(), {
      scrollTop: action === "unpinned" ? 350 : atEnd, scrollHeight: 1300, clientHeight: 600,
    });
    const header = {
      ownerDocument, isConnected: true, getAttribute: () => "true", closest: () => pane,
      scrollIntoView() { reveals++; pane.scrollTop = 90; },
    };
    const scroll = (top: number) => {
      pane.scrollTop = top;
      pane.dispatchEvent(new Event("scroll"));
    };
    const release = module.exports.revealExpandedHeader(header);
    scroll(90);
    assert.equal(reveals, 1);
    scroll(atEnd);
    const expected = action === "unpinned" ? 1 : 2;
    assert.equal(reveals, expected, "only correct Paseo's return to the bottom");
    if (action === "unmount") release?.();
    else ownerDocument.dispatchEvent(new Event(action));
    scroll(atEnd);
    assert.equal(reveals, expected, "stop correcting once the reader takes over");
    release?.();
  }
});

test("returning to Full keeps the beginning of the reply in view until the reader scrolls", () => {
  bridge.platform.OS = "web";
  const ownerDocument = new EventTarget();
  const pane = Object.assign(new EventTarget(), { scrollTop: 600, scrollHeight: 1200, clientHeight: 600 });
  let pressed = true;
  const release = module.exports.revealExpandedHeader({
    ownerDocument, isConnected: true, closest: () => pane,
    getAttribute: (name: string) => name === "aria-pressed" ? String(pressed) : null,
    scrollIntoView() { pane.scrollTop = 100; },
  });
  assert.equal(pane.scrollTop, 100);
  pane.scrollTop = 600;
  pane.dispatchEvent(new Event("scroll"));
  assert.equal(pane.scrollTop, 100);
  pressed = false;
  pane.scrollTop = 600;
  pane.dispatchEvent(new Event("scroll"));
  assert.equal(pane.scrollTop, 600);
  release?.();
});

test("remote sender lookup is scoped to its host and missing metadata never borrows a local title", () => {
  bridge.agents = [
    { hostId: "host", id: "same", title: "Local title" },
    { hostId: "remote", id: "other", title: "Another build" },
    { hostId: "remote", id: "same", title: "Remote title" },
  ];
  const fixture = new Fixture("Report", true, { id: "same", serverId: "remote" });
  try {
    assert.match(String(fixture.button().props.accessibilityLabel), /Build Mac · Remote title/);
    fixture.press(); fixture.render();
    bridge.agents.pop(); fixture.render();
    assert.match(String(fixture.button().props.accessibilityLabel), /Build Mac · same/);
    assert.equal(fixture.button().props["aria-expanded"], true);
    assert.ok(descendants(fixture.tree).some(node => node.props.children === "Report"));
  } finally { fixture.dispose(); bridge.agents = []; }
});

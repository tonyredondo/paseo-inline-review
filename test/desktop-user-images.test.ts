import assert from "node:assert/strict";
import { test } from "node:test";
import { createDesktopUserImages, readDesktopUserIdentity } from "../client/desktop-user-images.ts";
import { disposeUserImages, retainUserImages } from "../client/user-image-store.ts";
import { publishTimelineUsers } from "../client/timeline-users.ts";
import { turnFinalScopeKey } from "../client/turn-final-store.ts";
import { disposeImagePreviews } from "../client/image-preview-store.ts";

const labels = { open: "Abrir adjunto", openAt: (index: number) => `Abrir adjunto ${index}`, alt: "Adjunto", gallery: "Ver galería" };

class Node {
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  attributes: Record<string, string> = {};
  textContent = ""; isConnected = true;
  parentElement: Node | null = null; children: Node[] = [];
  listeners = new Map<string, () => void>();
  ownerDocument = { createElement: (tag: string) => new Node(tag) };
  readonly tag: string;
  constructor(tag = "div") { this.tag = tag; }
  get firstChild(): Node | null { return this.children[0] ?? null; }
  appendChild(node: Node): void { this.insertBefore(node, null); }
  insertBefore(node: Node, before: Node | null): void { node.remove(); node.parentElement = this; const index = before ? this.children.indexOf(before) : -1; this.children.splice(index < 0 ? this.children.length : index, 0, node); }
  remove(): void { if (this.parentElement) this.parentElement.children = this.parentElement.children.filter(node => node !== this); this.parentElement = null; }
  setAttribute(key: string, value: string): void { this.attributes[key] = value; }
  addEventListener(type: string, listener: () => void): void { this.listeners.set(type, listener); }
  querySelector(selector: string): Node | null { return this.querySelectorAll(selector)[0] ?? null; }
  querySelectorAll(selector: string): Node[] {
    const all = this.children.flatMap(child => [child, ...child.querySelectorAll("*")]);
    if (selector === "*") return all;
    if (selector === "img") return all.filter(node => node.tag === "img");
    const match = /^\[([^=\]]+)(?:="([^"]+)")?\]$/.exec(selector)!;
    const key = match[1].startsWith("data-") ? match[1].slice(5).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase()) : match[1];
    return all.filter(node => { const value = match[1].startsWith("data-") ? node.dataset[key] : node.attributes[key]; return match[2] ? value === match[2] : value !== undefined; });
  }
}
function fixture(message = "Photo", hostId = "host") {
  const root = new Node(); const user = new Node(); user.dataset.testid = "user-message"; root.appendChild(user);
  const bubble = new Node(); bubble.dataset.inlineReviewUserInner = "1"; user.appendChild(bubble);
  const text = new Node(); text.dataset.messageText = "true"; text.textContent = message; bubble.appendChild(text);
  root.dataset.messageId = "client";
  publishTimelineUsers(turnFinalScopeKey(hostId, "agent"), [{ user: {
    clientMessageId: "client", messageId: "m", text: message, timestamp: 1,
  } }]);
  return { root, user, bubble, text };
}
const flush = () => new Promise(resolve => setImmediate(resolve));

test("desktop identity is scoped to the native user message and checks its rendered text", () => {
  const f = fixture(); assert.equal(readDesktopUserIdentity(f.user, "host", "agent")?.messageId, "m");
  assert.equal(readDesktopUserIdentity(f.user, "other", "agent"), null);
  assert.equal(readDesktopUserIdentity(f.user, "host", "other"), null);
  f.text.textContent = "Reused row"; assert.equal(readDesktopUserIdentity(f.user, "host", "agent"), null);
  assert.equal(readDesktopUserIdentity({}, "host", "agent"), null);
});

test("recycling a row requires a current, unique public identity and leaves native images alone", () => {
  const f = fixture();
  const scope = turnFinalScopeKey("host", "agent");
  f.root.dataset.messageId = "new";
  const read = () => readDesktopUserIdentity(f.user, "host", "agent");
  assert.equal(read(), null);
  const user = { messageId: "new", text: "Photo", timestamp: 2 };
  publishTimelineUsers(scope, [{ user }]);
  assert.equal(read()?.messageId, "new");
  publishTimelineUsers(scope, [{ user }, { user: { ...user, timestamp: 3 } }]);
  assert.equal(read(), null);
  publishTimelineUsers(scope, [{ user: { ...user, images: [{ path: "/p/photo.png", alt: "Photo" }] } }]);
  assert.equal(read(), null);
});

test("recovered desktop thumbnails preserve native text/actions, open the shared viewer and clean up", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  disposeUserImages(); disposeImagePreviews(); const f = fixture(); const action = new Node("button"); action.setAttribute("aria-label", "Copy message"); f.user.appendChild(action);
  let opened = -1; let calls = 0;
  const media = createDesktopUserImages({ labels, hostId: "host", agentId: "agent", border: "#333333", surface: "#222222",
    load: async () => { calls++; return { status: "ready", images: [
      { path: "/daemon/photo.png", alt: "Image" }, { path: "/daemon/detail.png", alt: "Image" },
    ] }; },
    loadPreview: async () => ({ ok: true, base64: "AA==", mimeType: "image/png", fileVersion: "v1" }),
    open: (_images, index) => { opened = index; },
  });
  t.after(() => { media.dispose(); disposeUserImages(); disposeImagePreviews(); });
  media.setRoot(f.root);
  t.mock.timers.tick(16);
  await flush();
  t.mock.timers.tick(80);
  await flush();
  const buttons = f.user.querySelectorAll('[data-inline-review-recovered-image="1"]');
  assert.deepEqual(buttons.map(b => b.attributes["aria-label"]), ["Abrir adjunto 1", "Abrir adjunto 2"]);
  const button = buttons[1];
  assert.equal(button.attributes["aria-haspopup"], "dialog");
  button.listeners.get("click")!();
  assert.equal(opened, 1);
  assert.ok(f.user.querySelector("img")?.attributes.src?.startsWith("data:image/png")); assert.equal(calls, 1);
  assert.equal(f.text.textContent, "Photo"); assert.equal(action.parentElement, f.user);
  // The host can reuse this row before the next MutationObserver sweep.
  opened = -1;
  f.root.dataset.messageId = "another";
  button.listeners.get("click")!();
  assert.equal(opened, -1);
  media.dispose(); assert.equal(f.user.querySelector('[data-inline-review-recovered-image="1"]'), null); assert.equal(action.parentElement, f.user);
});

test("existing native attachment rails remain untouched and do not trigger recovery", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  disposeUserImages(); const f = fixture(); const native = new Node("button"); native.setAttribute("aria-label", "Abrir imagen adjunta"); native.appendChild(new Node("img")); f.bubble.appendChild(native);
  let calls = 0; const media = createDesktopUserImages({ labels, hostId: "host", agentId: "agent", border: "#333", surface: "#222", load: async () => { calls++; return { status: "ready", images: [] }; }, loadPreview: async () => ({ ok: false }), open: () => {} });
  media.setRoot(f.root); t.mock.timers.tick(16); await flush(); media.dispose(); assert.equal(calls, 0); assert.equal(native.parentElement, f.bubble);
});

test("multiple public photos share one gallery beside Paseo's attachment line, even without text", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture("");
  f.text.remove();
  const line = new Node();
  line.dataset.testid = "attachment-line";
  const native = new Node("button");
  native.appendChild(new Node("img"));
  line.appendChild(native);
  f.bubble.appendChild(line);
  const scope = turnFinalScopeKey("host", "agent");
  const images = ["one", "two", "three"].map(alt => ({ path: "/p/" + alt + ".jpg", alt }));
  const user = { messageId: "client", timestamp: 5, text: "", images };
  const opened: string[][] = [];
  const media = createDesktopUserImages({
    labels, hostId: "host", agentId: "agent", border: "#333", surface: "#222",
    load: async () => assert.fail("public images must not use Codex recovery"),
    loadPreview: async () => assert.fail("wait for the user to open the gallery"),
    open: (group, index) => {
      assert.equal(index, 0);
      opened.push(group.map(image => image.alt));
    },
  });
  const gallery = () => f.bubble.querySelectorAll('[data-inline-review-gallery="1"]');
  try {
    media.setRoot(f.root);
    publishTimelineUsers(scope, [{ user: { ...user, images: images.slice(0, 1) } }]);
    t.mock.timers.tick(16);
    assert.equal(gallery().length, 0);
    publishTimelineUsers(scope, [{ user }]);
    t.mock.timers.tick(16);
    assert.equal(gallery().length, 1);
    const [button] = gallery();
    assert.equal(button.tag, "button");
    assert.equal(button.textContent, labels.gallery);
    assert.equal(button.parentElement, line.parentElement);
    assert.equal(native.parentElement, line);
    publishTimelineUsers(scope, [{ user: { ...user, images: images.map(image => ({ ...image })) } }]);
    t.mock.timers.tick(16);
    assert.ok(gallery()[0] === button, "preserve the focus target when the timeline refreshes");
    button.listeners.get("click")!();
    assert.deepEqual(opened, [["one", "two", "three"]]);
    publishTimelineUsers(scope, [{ user: { ...user, images: images.slice(1) } }]);
    button.listeners.get("click")!();
    assert.equal(opened.length, 1, "an older button must not open images that disappeared");
    t.mock.timers.tick(16);
    const [current] = gallery();
    current.listeners.get("click")!();
    assert.deepEqual(opened[1], ["two", "three"]);
    f.root.dataset.messageId = "recycled";
    current.listeners.get("click")!();
    assert.equal(opened.length, 2);
    f.root.dataset.messageId = "client";
    publishTimelineUsers(scope, [{ user }, { user: { ...user, timestamp: 6 } }]);
    t.mock.timers.tick(16);
    assert.equal(gallery().length, 0, "a reused ID must never expose another message's images");
    publishTimelineUsers(scope, [{ user }]);
    t.mock.timers.tick(16);
    assert.equal(gallery().length, 1);
  } finally {
    media.dispose();
  }
  assert.equal(gallery().length, 0);
  assert.equal(native.parentElement, line);
});

test("metadata subscriptions share requests, isolate hosts and ignore completions after disposal", async () => {
  disposeUserImages(); let calls = 0; let release: (() => void) | null = null; let updates = 0;
  const request = { agentId: "agent", messageId: "m", text: "Photo", timestamp: 1 };
  const load = async () => { calls++; await new Promise<void>(resolve => { release = resolve; }); return { status: "ready" as const, images: [] }; };
  const one = retainUserImages("host", request, load, () => { updates++; }); const two = retainUserImages("host", request, load, () => { updates++; });
  assert.equal(calls, 1); one(); two(); disposeUserImages(); const before = updates; (release as unknown as () => void)(); await flush(); assert.equal(updates, before);
  const done = retainUserImages("other", request, async () => { calls++; return { status: "ready", images: [] }; }, () => {}); await flush(); assert.equal(calls, 2); done(); disposeUserImages();
});

test("remounting after a failed metadata request allows recovery", async () => {
  disposeUserImages();
  let calls = 0;
  const request = { agentId: "agent", messageId: "m", text: "Photo", timestamp: 1 };
  const load = async () => {
    if (++calls === 1) throw new Error("offline");
    return { status: "ready" as const, images: [{ path: "/daemon/photo.png", alt: "Image" }] };
  };
  const first = retainUserImages("host", request, load, () => {});
  await new Promise(resolve => setImmediate(resolve));
  first();
  let status = "";
  const second = retainUserImages("host", request, load, result => { status = result.status; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 2);
  assert.equal(status, "ready");
  second();
  disposeUserImages();
});

test("a failed thumbnail still opens the viewer and retries the preview on demand", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  disposeUserImages();
  disposeImagePreviews();
  const f = fixture();
  const opened: string[] = [];
  let attempts = 0;
  const media = createDesktopUserImages({
    labels, hostId: "host", agentId: "agent", border: "#333", surface: "#222",
    load: async () => ({ status: "ready", images: [{ path: "/remote/demo.png", alt: "Demo" }] }),
    loadPreview: async () => ++attempts === 1
      ? { ok: false, error: "Thumbnail unavailable" }
      : { ok: true, base64: "AA==", fileVersion: "v2", mimeType: "image/png" },
    open: (images, index) => opened.push(images[index].path),
  });
  try {
    media.setRoot(f.root);
    t.mock.timers.tick(16);
    await flush();
    t.mock.timers.tick(80);
    await flush();
    const button = f.user.querySelector('[data-inline-review-recovered-image="1"]');
    assert.ok(button);
    const preview = button.querySelector("img")!;
    assert.equal(preview.style.display, "none");
    assert.equal(button.children[1].textContent, labels.alt);
    assert.equal(button.children[1].style.display, "inline");
    button.listeners.get("click")!();
    assert.deepEqual(opened, ["/remote/demo.png"]);
    assert.equal(button.attributes["aria-label"], labels.open);
    await flush();
    assert.equal(attempts, 2);
    assert.equal(preview.style.display, "block");
    assert.equal(preview.attributes.src, "data:image/png;base64,AA==");
    assert.equal(button.children[1].style.display, "none");
  } finally {
    media.dispose();
    disposeUserImages();
    disposeImagePreviews();
  }
});

test("the same recovered path on two hosts does not reuse thumbnail bytes", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  disposeUserImages();
  disposeImagePreviews();
  for (const [hostId, base64] of [["first", "AQ=="], ["second", "Ag=="], ["first", "AQ=="]]) {
    const f = fixture("Photo", hostId);
    const media = createDesktopUserImages({
      labels, hostId, agentId: "agent", border: "#333", surface: "#222",
      load: async () => ({ status: "ready", images: [{ path: "/demo/photo.png", alt: "Demo" }] }),
      loadPreview: async () => ({ ok: true, base64, fileVersion: "v1", mimeType: "image/png" }),
      open: () => {},
    });
    try {
      media.setRoot(f.root);
      t.mock.timers.tick(16);
      await flush();
      t.mock.timers.tick(80);
      await flush();
      assert.equal(f.user.querySelector("img")?.attributes.src, "data:image/png;base64," + base64);
    } finally { media.dispose(); }
  }
  disposeUserImages();
  disposeImagePreviews();
});

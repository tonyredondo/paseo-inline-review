import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { JsxEmit, ModuleKind, ScriptTarget, transpileModule } from "typescript";

import {
  classifyWideFrameMutations,
  pruneDisconnectedNodes,
} from "../client/wide-frame-mutations.ts";
import { registerWideFrameOwner, selectVisibleWideFrameOwner } from "../client/wide-frame-owner.ts";
import { HOST_SENDER } from "../client/user-card-styles.ts";
import { parseInline } from "../shared/markdown-parse.ts";

const testDirectory = dirname(fileURLToPath(import.meta.url));

function controllerUiFixture(source: string): string {
  return source
    .replace('"./colors"', JSON.stringify(pathToFileURL(resolve(testDirectory, "../client/colors.ts")).href))
    .replace(/import \{ useReviewTranslation \}[^;]+;/, "const t = key => key, useReviewTranslation = () => t;")
    .replace(/import \{ useAgent, useRpc \}[^;]+;/, 'const useAgent = () => "codex"; const useRpc = () => () => {};')
    .replace(/import \{ localImagePreviewRpc \}[^;]+;/, 'const localImagePreviewRpc = {};')
    .replace(/import \{ useUserImageLoader \}[^;]+;/, 'const useUserImageLoader = () => () => {};')
    .replace(/import \{ createDesktopUserImages \}[^;]+;/, 'const createDesktopUserImages = () => ({ setRoot() {}, dispose() {} });')
    .replace(/import \{ ImageGallery \}[^;]+;/, 'const ImageGallery = () => null; const React = { createElement: () => null }; const useState = () => [null, () => {}];')
    .replace('import { useLayoutEffect, useRef, useState } from "react";', 'import { useLayoutEffect, useRef } from "react";');
}

type FakeElement = {
  clientHeight: number;
  clientWidth: number;
  children: FakeElement[];
  parentElement: FakeElement | null;
  previousElementSibling: FakeElement | null;
  nextElementSibling: FakeElement | null;
  childElementCount: number;
  style: Record<string, string>;
  dataset: Record<string, string>;
  attributes: Record<string, string>;
  computedMaxWidth: string;
  computedBackgroundColor: string;
  textContent: string;
  setAttribute(name: string, value: string): void;
  insertBefore(node: FakeElement, before: FakeElement | null): void;
  cloneNode(deep?: boolean): FakeElement;
  remove(): void;
  matches(selector: string): boolean;
  querySelectorAll(selector: string): FakeElement[];
};

function dataKey(name: string): string {
  return name.slice(5).replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
}

function matches(node: FakeElement, selector: string): boolean {
  if (selector === "*") return true;
  const attribute = /^\[([^=]+)="([^"]+)"\]$/.exec(selector);
  if (!attribute) return false;
  const [, name, expected] = attribute;
  const actual = name.startsWith("data-") ? node.dataset[dataKey(name)] : node.attributes[name];
  return actual === expected;
}

function fakeElement({
  width = 0,
  height = 0,
  maxWidth = "none",
  backgroundColor = "transparent",
  attributes = {},
  text = "",
}: {
  width?: number;
  height?: number;
  maxWidth?: string;
  backgroundColor?: string;
  attributes?: Record<string, string>;
  text?: string;
} = {}): FakeElement {
  const node: FakeElement = {
    clientHeight: height,
    clientWidth: width,
    children: [],
    parentElement: null,
    previousElementSibling: null,
    nextElementSibling: null,
    childElementCount: 0,
    style: {},
    dataset: {},
    attributes: { ...attributes },
    computedMaxWidth: maxWidth,
    computedBackgroundColor: backgroundColor,
    textContent: text,
    setAttribute(name, value) {
      if (name.startsWith("data-")) this.dataset[dataKey(name)] = value;
      else this.attributes[name] = value;
    },
    insertBefore(child, before) {
      child.remove();
      const index = before ? this.children.indexOf(before) : -1;
      if (index >= 0) this.children.splice(index, 0, child);
      else this.children.push(child);
      child.parentElement = this;
      relink(this);
    },
    cloneNode(deep = false) {
      const clone = fakeElement({
        width: this.clientWidth,
        height: this.clientHeight,
        maxWidth: this.computedMaxWidth,
        backgroundColor: this.computedBackgroundColor,
        attributes: this.attributes,
        text: deep ? this.textContent : "",
      });
      clone.style = { ...this.style };
      clone.dataset = { ...this.dataset };
      if (deep) {
        for (const child of this.children) clone.insertBefore(child.cloneNode(true), null);
      }
      return clone;
    },
    remove() {
      const parent = this.parentElement;
      if (!parent) return;
      const index = parent.children.indexOf(this);
      if (index >= 0) parent.children.splice(index, 1);
      this.parentElement = null;
      relink(parent);
    },
    matches(selector) {
      return selector.split(",").some((candidate) => matches(this, candidate.trim()));
    },
    querySelectorAll(selector) {
      const selectors = selector.split(",").map((value) => value.trim());
      const result: FakeElement[] = [];
      const visit = (current: FakeElement): void => {
        for (const child of current.children) {
          if (selectors.some((candidate) => matches(child, candidate))) result.push(child);
          visit(child);
        }
      };
      visit(this);
      return result;
    },
  };
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  return node;
}

function relink(parent: FakeElement): void {
  parent.childElementCount = parent.children.length;
  parent.children.forEach((child, index) => {
    child.parentElement = parent;
    child.previousElementSibling = parent.children[index - 1] ?? null;
    child.nextElementSibling = parent.children[index + 1] ?? null;
  });
}

function append(parent: FakeElement, ...children: FakeElement[]): void {
  for (const child of children) parent.insertBefore(child, null);
}

test("wide-frame ownership follows the visible timeline across hosts", () => {
  const hiddenRemote = fakeElement({ width: 0, height: 0 });
  const visibleLocal = fakeElement({ width: 431, height: 642 });
  const owners = [
    { id: 1, root: hiddenRemote },
    { id: 2, root: visibleLocal },
  ];

  assert.equal(selectVisibleWideFrameOwner(owners, 1), 2);
  visibleLocal.clientWidth = 0;
  hiddenRemote.clientWidth = 1200;
  hiddenRemote.clientHeight = 800;
  assert.equal(selectVisibleWideFrameOwner(owners, 2), 1);
});

test("mounting a reply preserves the active chat's gallery until the chat or bundle changes", () => {
  const root = fakeElement({ width: 390, height: 800 });
  const chat = { lease: Symbol("bundle"), agentId: "first" };
  const footer = { id: 1, root, hostId: "host", chat };
  const reply = { ...footer, id: 2, chat: { ...chat } };
  assert.equal(selectVisibleWideFrameOwner([footer, reply], 1), 1);
  assert.equal(selectVisibleWideFrameOwner([reply], 1), 2);
  for (const change of [
    { hostId: "other" },
    { root: fakeElement({ width: 390, height: 800 }) },
    { chat: { ...chat, lease: Symbol("reload") } },
    { chat: { ...chat, agentId: "second" } },
  ]) {
    assert.equal(selectVisibleWideFrameOwner([footer, { ...reply, ...change }], 1), 2);
  }
});

test("a new or replaced workspace can attach its timeline after the owner registers", async () => {
  const sourcePath = resolve(testDirectory, "../client/wide-frame-owner.ts");
  const source = readFileSync(sourcePath, "utf8");
  const output = transpileModule(source, {
    compilerOptions: { module: ModuleKind.ESNext, target: ScriptTarget.ES2022 },
  }).outputText;
  const bundle = await import(
    `data:text/javascript;base64,${Buffer.from(output).toString("base64")}#owner-late-root-${Date.now()}`
  );
  const states: boolean[] = [];
  const visibleRoot = fakeElement({ width: 1200, height: 800 });
  const owner = bundle.registerWideFrameOwner(
    null,
    "srv_m2",
    (active: boolean) => states.push(active),
    {},
  );

  assert.deepEqual(states, [], "an owner without a mounted timeline stays provisional");
  owner.setRoot(visibleRoot);
  assert.deepEqual(states, [true], "the late timeline becomes authoritative without remounting the bundle");
  const replacementRoot = fakeElement({ width: 1200, height: 800 });
  owner.setRoot(replacementRoot);
  assert.deepEqual(
    states,
    [true, true],
    "a selected owner reapplies its policy when Paseo replaces the workspace timeline",
  );
  owner.release();
});

test("wide-frame ownership prefers the visible route's host on a shared timeline", () => {
  const sharedRoot = fakeElement({ width: 1200, height: 800 });
  const owners = [
    { id: 1, root: sharedRoot, hostId: "srv_maclinux" },
    { id: 2, root: sharedRoot, hostId: "srv_m5" },
  ];

  assert.equal(
    selectVisibleWideFrameOwner(owners, 2, "srv_maclinux"),
    1,
    "bundle mount order must not override the host selected by the Paseo route",
  );
});

test("a reused timeline cannot elect a foreign daemon while the selected host loads", () => {
  const root = fakeElement({ width: 1200, height: 800 });
  const host = { location: { href: "paseo://app/h/A/workspace/shared" } };
  const changes: string[] = [];
  const mount = (id: string) => registerWideFrameOwner(root, id, active => {
    changes.push(id + (active ? " selected" : " suspended"));
  }, host);
  const first = mount("A");
  const second = mount("B");
  host.location.href = "paseo://app/h/C/workspace/shared";
  second.reconcile();
  assert.deepEqual(changes, ["A selected", "A suspended"]);
  const third = mount("C");
  assert.equal(changes.at(-1), "C selected");
  third.release();
  assert.equal(changes.at(-1), "C selected", "no other installation is selected during teardown");
  host.location.href = "paseo://app/h/A?focus=1";
  first.reconcile();
  assert.equal(changes.at(-1), "A selected");
  first.release();
  second.release();
});

test("wide-frame ownership and visibility tracking are shared by independent bundles", async () => {
  const sourcePath = resolve(testDirectory, "../client/wide-frame-owner.ts");
  const source = readFileSync(sourcePath, "utf8");
  const output = transpileModule(source, {
    compilerOptions: { module: ModuleKind.ESNext, target: ScriptTarget.ES2022 },
  }).outputText;
  const firstBundle = await import(
    `data:text/javascript;base64,${Buffer.from(output).toString("base64")}#owner-first-${Date.now()}`
  );
  const secondBundle = await import(
    `data:text/javascript;base64,${Buffer.from(output).toString("base64")}#owner-second-${Date.now()}`
  );
  let observerConstructions = 0;
  let observerDisconnections = 0;
  const observerCallbacks: Array<() => void> = [];
  const sharedWindow = {
    ResizeObserver: class {
      constructor(callback: () => void) {
        observerConstructions += 1;
        observerCallbacks.push(callback);
      }
      observe(): void {}
      disconnect(): void {
        observerDisconnections += 1;
      }
    },
  };
  const hiddenRemote = fakeElement({ width: 0, height: 0 });
  const visibleLocal = fakeElement({ width: 431, height: 642 });
  const remoteStates: boolean[] = [];
  const localStates: boolean[] = [];

  const remote = firstBundle.registerWideFrameOwner(
    hiddenRemote,
    "srv_remote",
    (active: boolean) => remoteStates.push(active),
    sharedWindow,
  );
  const local = secondBundle.registerWideFrameOwner(
    visibleLocal,
    "srv_local",
    (active: boolean) => localStates.push(active),
    sharedWindow,
  );

  assert.deepEqual(remoteStates, []);
  assert.deepEqual(localStates, [true]);

  visibleLocal.clientWidth = 0;
  visibleLocal.clientHeight = 0;
  hiddenRemote.clientWidth = 1200;
  hiddenRemote.clientHeight = 800;
  observerCallbacks[0]();
  assert.deepEqual(localStates, [true, false]);
  assert.deepEqual(remoteStates, [true]);

  remote.release();
  local.release();
  assert.equal(observerConstructions, 2);
  assert.equal(observerDisconnections, 2);

  const sharedRoot = fakeElement({ width: 1200, height: 800 });
  const firstSharedStates: boolean[] = [];
  const secondSharedStates: boolean[] = [];
  const firstOnSharedRoot = firstBundle.registerWideFrameOwner(
    sharedRoot,
    "srv_first",
    (active: boolean) => firstSharedStates.push(active),
    sharedWindow,
  );
  firstOnSharedRoot.reconcile();
  assert.deepEqual(
    firstSharedStates,
    [true, true],
    "reconciliation reapplies the elected owner after a dropped state transition",
  );
  const secondOnSharedRoot = secondBundle.registerWideFrameOwner(
    sharedRoot,
    "srv_second",
    (active: boolean) => secondSharedStates.push(active),
    sharedWindow,
  );
  assert.deepEqual(
    firstSharedStates,
    [true, true, false],
    "a newer bundle on the same visible timeline replaces the stale owner",
  );
  assert.deepEqual(secondSharedStates, [true]);
  assert.equal(observerConstructions, 3, "one global observer tracks a root across bundles");
  firstOnSharedRoot.release();
  assert.equal(observerDisconnections, 2, "a peer still owns the shared root watch");
  secondOnSharedRoot.release();
  assert.equal(observerDisconnections, 3, "the final owner releases the global root watch");

  const routedRoot = fakeElement({ width: 1200, height: 800 });
  const routedWindow = {
    location: { href: "paseo://app/h/srv_maclinux/workspace/wks_test" },
  };
  const macLinuxStates: boolean[] = [];
  const m5States: boolean[] = [];
  const macLinux = firstBundle.registerWideFrameOwner(
    routedRoot,
    "srv_maclinux",
    (active: boolean) => macLinuxStates.push(active),
    routedWindow,
  );
  const m5 = secondBundle.registerWideFrameOwner(
    routedRoot,
    "srv_m5",
    (active: boolean) => m5States.push(active),
    routedWindow,
  );
  assert.deepEqual(macLinuxStates, [true]);
  assert.deepEqual(m5States, [], "a later foreign bundle cannot steal the routed host's timeline");

  routedWindow.location.href = "paseo://app/h/srv_m5/workspace/wks_other";
  m5.reconcile();
  assert.deepEqual(macLinuxStates, [true, false]);
  assert.deepEqual(m5States, [true], "route changes transfer ownership to the selected host");
  macLinux.release();
  m5.release();
});

test("host-card styling installs before paint and follows a late timeline anchor", async () => {
  const sourcePath = resolve(testDirectory, "../client/host-card-controller.tsx");
  const layoutEffects: Array<() => void | (() => void)> = [];
  const passiveEffects: Array<() => void | (() => void)> = [];
  const globals = globalThis as unknown as Record<string, unknown>;
  globals.__wideFrameLayoutEffects = layoutEffects;
  globals.__wideFramePassiveEffects = passiveEffects;
  globals.__wideFrameEnsureCalls = 0;
  globals.__wideFrameRootUpdates = [];
  globals.__hostCardAnchorListener = null;
  const source = controllerUiFixture(readFileSync(sourcePath, "utf8"))
    .replace(/import type \{ PluginHostProps \}[^;]+;/, "type PluginHostProps = any;")
    .replace('import { useLayoutEffect, useRef } from "react";', `
      const useEffect = (effect: () => void | (() => void)) => {
        globalThis.__wideFramePassiveEffects.push(effect);
      };
      const useLayoutEffect = (effect: () => void | (() => void)) => {
        globalThis.__wideFrameLayoutEffects.push(effect);
      };
      const useRef = (value: unknown) => ({ current: value });
    `)
    .replace(/import \{\s*configureHostCardLease,[^;]+;/, `
      const configureHostCardLease = (_lease, _hostId, colors) => {
        globalThis.__wideFrameEnsureCalls += 1;
        globalThis.__userCardColors = colors;
      };
    `)
    .replace(/import \{\s*registerWideFrameOwner,[\s\S]*?\} from "\.\/wide-frame-owner";/, `
      const registerWideFrameOwner = (root, _hostId, setActive) => {
        if (root) setActive(true);
        return ({
        id: Symbol("test-owner"),
        setRoot(root) {
          globalThis.__wideFrameRootUpdates.push(root);
          if (root) setActive(true);
        },
        reconcile() {},
        release() {},
        });
      };
    `);
  const output = transpileModule(source, {
    compilerOptions: { module: ModuleKind.ESNext, target: ScriptTarget.ES2022, jsx: JsxEmit.React },
  }).outputText;
  const controller = await import(
    `data:text/javascript;base64,${Buffer.from(output).toString("base64")}#wide-frame-layout-${Date.now()}`
  );
  const timelineRoot = fakeElement({ width: 1200, height: 800 });
  timelineRoot.matches = (selector: string) => selector === '[data-testid="agent-chat-scroll"]';
  const anchor = fakeElement({ width: 800, height: 400 });
  anchor.parentElement = timelineRoot;
  const anchorRef = {
    current: null,
    subscribe(listener: (nextAnchor: unknown) => void) {
      globals.__hostCardAnchorListener = listener;
      return () => {
        globals.__hostCardAnchorListener = null;
      };
    },
  };

  controller.HostCardController({
    theme: { colors: { accent: "#20744a", foreground: "#ffffff", surface1: "#1e2120", surface2: "#222222", border: "#333333" } },
    layout: { platform: "web", compact: false },
    host: { id: "M5", label: "M5" },
    hostCardLease: Symbol("test"),
    anchorRef,
  });
  assert.equal(globals.__wideFrameEnsureCalls, 0);
  for (const effect of layoutEffects) effect();
  assert.equal(globals.__wideFrameEnsureCalls, 0, "the owner stays provisional while the timeline is absent");
  assert.equal(typeof globals.__hostCardAnchorListener, "function");
  (globals.__hostCardAnchorListener as (nextAnchor: unknown) => void)(anchor);
  assert.equal(globals.__wideFrameEnsureCalls, 1);
  const { raised, accent, label } = globals.__userCardColors as Record<string, string>;
  assert.notEqual(raised, "#222222");
  assert.notEqual(accent, "#20744a", "do not reuse the assistant's green accent for the sender");
  assert.equal(label, "you");
  delete globals.__userCardColors;
  assert.deepEqual(globals.__wideFrameRootUpdates, [timelineRoot]);

  delete globals.__wideFrameLayoutEffects;
  delete globals.__wideFramePassiveEffects;
  delete globals.__wideFrameEnsureCalls;
  delete globals.__wideFrameRootUpdates;
  delete globals.__hostCardAnchorListener;
});

test("a virtualized controller unmount cannot tear down shared card styling", async () => {
  const sourcePath = resolve(testDirectory, "../client/host-card-controller.tsx");
  const cleanups: Array<() => void> = [];
  const globals = globalThis as unknown as Record<string, unknown>;
  globals.__wideFrameCleanups = cleanups;
  globals.__wideFrameEnsureCalls = 0;
  globals.__wideFrameDisabledCalls = 0;
  const source = controllerUiFixture(readFileSync(sourcePath, "utf8"))
    .replace(/import type \{ PluginHostProps \}[^;]+;/, "type PluginHostProps = any;")
    .replace('import { useLayoutEffect, useRef } from "react";', `
      const useEffect = (effect: () => void | (() => void)) => {
        const cleanup = effect();
        if (typeof cleanup === "function") globalThis.__wideFrameCleanups.push(cleanup);
      };
      const useLayoutEffect = useEffect;
      const useRef = (value: unknown) => ({ current: value });
    `)
    .replace(/import \{\s*configureHostCardLease,[^;]+;/, `
      const configureHostCardLease = (_lease, _hostId, _colors) => {
        globalThis.__wideFrameEnsureCalls += 1;
      };
    `)
    .replace(/import \{\s*registerWideFrameOwner,[\s\S]*?\} from "\.\/wide-frame-owner";/, `
      const registerWideFrameOwner = (_root, _hostId, setActive) => {
        setActive(true);
        return ({
        id: Symbol("test-owner"),
        setRoot() {},
        reconcile() {},
        release() {},
        });
      };
    `);
  const output = transpileModule(source, {
    compilerOptions: { module: ModuleKind.ESNext, target: ScriptTarget.ES2022, jsx: JsxEmit.React },
  }).outputText;
  const url = `${pathToFileURL(sourcePath).href}?host-card-controller-test=${Date.now()}`;
  const controller = await import(
    `data:text/javascript;base64,${Buffer.from(`${output}\n//# sourceURL=${url}`).toString("base64")}`
  );

  controller.HostCardController({
    theme: { colors: { accent: "#123456", foreground: "#ffffff", surface2: "#222222", border: "#333333" } },
    layout: { platform: "web", compact: false },
    host: { id: "M5", label: "M5" },
    hostCardLease: Symbol("test"),
  });
  assert.equal(globals.__wideFrameEnsureCalls, 1);
  assert.equal(globals.__wideFrameDisabledCalls, 0);

  for (const cleanup of cleanups.reverse()) cleanup();
  assert.equal(globals.__wideFrameDisabledCalls, 0);

  for (const platform of ["ios", "android"]) {
    cleanups.length = 0;
    globals.__wideFrameEnsureCalls = 0;
    controller.HostCardController({
      theme: { colors: { accent: "#123456", foreground: "#ffffff", surface2: "#222222", border: "#333333" } },
      layout: { platform, compact: true },
      host: { id: "M5", label: "M5" },
      hostCardLease: Symbol("native-test"),
    });
    assert.equal(globals.__wideFrameEnsureCalls, 0, "native cards never run DOM decoration");
    for (const cleanup of cleanups.reverse()) cleanup();
    assert.equal(globals.__wideFrameDisabledCalls, 0, "virtualized unmount never disposes the shared lease");
  }

  delete globals.__wideFrameCleanups;
  delete globals.__wideFrameEnsureCalls;
  delete globals.__wideFrameDisabledCalls;
});

test("host-card styling preserves native width, is bounded, and is completely reversible", async () => {
  const body = fakeElement({ width: 1440 });
  const sidebar = fakeElement({ width: 200 });
  const pane = fakeElement({
    width: 1200,
    attributes: { "data-testid": "agent-chat-scroll" },
  });
  const staleCapped = fakeElement({ width: 1040, maxWidth: "1240px" });
  const staleToolCall = fakeElement({ attributes: { "data-testid": "tool-call-group" } });
  staleCapped.dataset.inlineReviewWide = "1";
  staleCapped.style.maxWidth = "1240px";
  append(staleCapped, staleToolCall);
  const capped = fakeElement({ width: 820, maxWidth: "820px" });
  const message = fakeElement({ attributes: { "data-testid": "user-message" } });
  const bubble = fakeElement({ backgroundColor: "rgb(36, 38, 54)" });
  const images = fakeElement({ height: 90 });
  const imageOne = fakeElement({ attributes: { "data-inline-review-recovered-image": "1" } });
  const imageTwo = fakeElement({ attributes: { "data-inline-review-recovered-image": "1" } });
  const messageText = fakeElement({
    attributes: { "data-message-text": "true" },
    text: "tampoco estiramos `Context compacted` y **ancho**.",
  });
  const trail = fakeElement({ attributes: { "data-testid": "user-message-trailing-row" } });
  append(images, imageOne, imageTwo);
  append(bubble, images, messageText, trail);
  append(message, bubble);
  append(capped, message);
  // Paseo 0.22's attachment line contains painted chips inside an already
  // transparent bubble. A chip is neither the bubble nor a thumbnail rail.
  const uploaded = fakeElement({ attributes: { "data-testid": "user-message" } });
  const uploadedBubble = fakeElement();
  const attachmentLine = fakeElement({ attributes: { "data-testid": "attachment-line" } });
  const chip = fakeElement({ backgroundColor: "rgb(30, 33, 32)" });
  append(attachmentLine, chip);
  append(uploadedBubble, attachmentLine);
  append(uploaded, uploadedBubble);
  append(capped, uploaded);
  const reviewCapped = fakeElement({ width: 820, maxWidth: "820px" });
  const sentReview = fakeElement({ attributes: { "data-testid": "inline-review-sent" } });
  append(reviewCapped, sentReview);
  const compactionCapped = fakeElement({ width: 820, maxWidth: "820px" });
  const compactionDivider = fakeElement({ attributes: { "data-testid": "inline-review-root" } });
  append(compactionCapped, compactionDivider);
  // Production virtualizes each timeline item inside its own row. The anchor
  // therefore sits one level below the common chat root; selecting its first
  // 820px wrapper would scope the runtime to this row and miss every sibling.
  const anchorRow = fakeElement();
  append(anchorRow, compactionCapped);
  // Paseo 0.11 keeps native Claude reasoning in its own sibling row.
  const reasoningCapped = fakeElement({ width: 820, maxWidth: "820px" });
  const reasoning = fakeElement({ attributes: { "aria-label": "Thinking" } });
  append(reasoningCapped, reasoning);
  append(pane, staleCapped, capped, reviewCapped, anchorRow, reasoningCapped);
  const foreignPane = fakeElement({ width: 1200 });
  const foreignCapped = fakeElement({ width: 820, maxWidth: "820px" });
  const foreignMessage = fakeElement({ attributes: { "data-testid": "user-message" } });
  foreignMessage.style.borderRadius = "24px";
  append(foreignCapped, foreignMessage);
  append(foreignPane, foreignCapped);
  append(body, sidebar, pane, foreignPane);

  const resizeListeners = new Set<() => void>();
  const frames = new Map<number, () => void>();
  let observerConstructions = 0;
  let observerDisconnections = 0;
  let observerCallback: ((mutations: unknown) => void) | null = null;
  const observations: Array<{
    root: FakeElement;
    options: { childList: boolean; subtree: boolean; attributes?: boolean; attributeFilter?: string[] };
  }> = [];
  let nextFrame = 1;
  const document = {
    body,
    createElement: () => fakeElement(),
    querySelectorAll: (selector: string) => body.querySelectorAll(selector),
  };
  const globals = globalThis as unknown as Record<string, unknown>;
  globals.__wideFramePlatform = { OS: "web" };
  globals.__wideFrameDocument = document;
  globals.__wideFrameClassify = classifyWideFrameMutations;
  globals.__wideFramePrune = pruneDisconnectedNodes;
  globals.__wideFrameAdaptiveRun = null;
  let parseInlineCalls = 0;
  globals.__wideFrameParseInline = (text: string) => {
    parseInlineCalls += 1;
    return parseInline(text);
  };
  globals.__wideFrameScheduledRestore = null;
  globals.__wideFrameWindow = {
    document,
    innerWidth: 1200,
    getComputedStyle: (node: FakeElement) => ({
      maxWidth: node.computedMaxWidth,
      backgroundColor: node.computedBackgroundColor,
    }),
    requestAnimationFrame(callback: () => void) {
      const id = nextFrame++;
      frames.set(id, callback);
      return id;
    },
    cancelAnimationFrame(id: number) { frames.delete(id); },
    MutationObserver: class {
      constructor(callback: (mutations: unknown) => void) {
        observerConstructions += 1;
        observerCallback = callback;
      }
      observe(
        root: FakeElement,
        options: { childList: boolean; subtree: boolean; attributes?: boolean; attributeFilter?: string[] },
      ) {
        observations.push({ root, options });
      }
      disconnect() {
        observerDisconnections += 1;
      }
    },
    addEventListener(type: string, listener: () => void) {
      if (type === "resize") resizeListeners.add(listener);
    },
    removeEventListener(type: string, listener: () => void) {
      if (type === "resize") resizeListeners.delete(listener);
    },
  };

  const sourcePath = resolve(testDirectory, "../client/host-cards.ts");
  const source = readFileSync(sourcePath, "utf8")
    .replace('"./colors"', JSON.stringify(pathToFileURL(resolve(testDirectory, "../client/colors.ts")).href))
    .replace('import { Platform } from "react-native";', "const Platform = globalThis.__wideFramePlatform;")
    .replace('"./user-card-styles"', JSON.stringify(pathToFileURL(resolve(testDirectory, "../client/user-card-styles.ts")).href))

    .replace(/import \{ parseInline[^;]+;/, "const parseInline = globalThis.__wideFrameParseInline;")
    .replace(/import \{\s*acquireWideFrameLease,[\s\S]*?\} from "\.\/wide-frame-lease";/, `
      const WIDE_FRAME_CLEANUP_GRACE_MS = 5000;
      const acquireWideFrameLease = () => Symbol("test-wide-frame-lease");
      const cancelPendingWideFrameCleanup = () => {};
      const updateWideFrameLease = (_lease, options) => {
        if (options.enabled) return options.activate();
        options.deactivate();
        return true;
      };
      const releaseWideFrameCleanupLease = (_lease, cleanup, options) => {
        options?.prepareCleanup?.();
        globalThis.__wideFrameScheduledRestore = cleanup;
        return true;
      };
    `)
    .replace(/import \{ createAdaptiveSweep \}[^;]+;/, `
      const createAdaptiveSweep = ({ run }) => {
        globalThis.__wideFrameAdaptiveRun = run;
        return { start() {}, stop() {}, wake() {} };
      };
    `)
    .replace(/import \{\s*classifyWideFrameMutations[\s\S]*?\} from "\.\/wide-frame-mutations";/, `
      const classifyWideFrameMutations = globalThis.__wideFrameClassify;
      const pruneDisconnectedNodes = globalThis.__wideFramePrune;
      const lowestCommonAncestor = (nodes) => {
        if (nodes.length === 0) return null;
        for (let candidate = nodes[0]; candidate; candidate = candidate.parentElement) {
          if (nodes.every((node) => {
            for (let current = node; current; current = current.parentElement) {
              if (current === candidate) return true;
            }
            return false;
          })) return candidate;
        }
        return null;
      };
    `)
    .replace(
      "const g = globalThis as unknown as WWin & { document?: WDoc };",
      "const g = globalThis.__wideFrameWindow as WWin & { document?: WDoc };",
    );
  const output = transpileModule(source, {
    compilerOptions: { module: ModuleKind.ESNext, target: ScriptTarget.ES2022 },
  }).outputText;
  const module = await import(
    `data:text/javascript;base64,${Buffer.from(output).toString("base64")}#wide-frame-dom-${Date.now()}`
  );

  const anchorRef = { current: compactionDivider };
  const lease = module.retainHostCardLease();
  module.configureHostCardLease(
    lease,
    "M5",
    { accent: "#58a6ff", raised: "#242636", border: "#30363d" },
    anchorRef,
  );
  assert.equal(observerConstructions, 1, "cards install independently of the old widening flag");
  assert.equal(capped.style.maxWidth, undefined, "card styling keeps the host width");
  assert.equal(message.dataset.inlineReviewUser, "1", "the user card is always active");
  assert.equal(message.querySelectorAll('[data-inline-review-user-backdrop="1"]').length, 1);
  assert.equal(uploaded.style.backgroundColor, "#242636");
  assert.equal(chip.dataset.inlineReviewUserInner, undefined);
  assert.deepEqual(chip.style, {}, "keep the native attachment button intact");
  // Clearing the stale inline override exposes Paseo's stylesheet cap.
  staleCapped.computedMaxWidth = "820px";

  module.configureHostCardLease(
    lease,
    "M5",
    { accent: "#58a6ff", raised: "#242636", border: "#30363d" },
    anchorRef,
  );
  assert.equal(observerConstructions, 1);
  assert.equal(foreignCapped.style.maxWidth, undefined, "another workspace stays untouched");
  assert.equal(
    reviewCapped.style.maxWidth,
    reasoningCapped.style.maxWidth,
    "assistant cards and native Claude reasoning must share Paseo's content width",
  );
  for (const nativeWidth of ["600px", "1600px", "4000px"]) {
    for (const row of [capped, reviewCapped, compactionCapped, reasoningCapped]) row.computedMaxWidth = nativeWidth;
    module.configureHostCardLease(lease, "M5", undefined, anchorRef);
    for (const row of [capped, reviewCapped, compactionCapped, reasoningCapped]) {
      assert.equal(row.style.maxWidth, undefined, `Paseo's ${nativeWidth} preference remains authoritative`);
    }
  }
  compactionDivider.clientWidth = 1040;
  const disconnectionsBeforeHandoff = observerDisconnections;
  const secondModule = await import(
    `data:text/javascript;base64,${Buffer.from(output).toString("base64")}#wide-frame-dom-peer-${Date.now()}`
  );
  const replacementLease = secondModule.retainHostCardLease();
  secondModule.configureHostCardLease(
    replacementLease,
    "M5",
    { accent: "#58a6ff", raised: "#242636", border: "#30363d" },
  );
  assert.equal(
    observerConstructions,
    1,
    "a bundle without a mounted timeline cannot replace the active runtime",
  );
  assert.equal(observerDisconnections, disconnectionsBeforeHandoff);
  secondModule.configureHostCardLease(
    replacementLease,
    "M5",
    { accent: "#58a6ff", raised: "#242636", border: "#30363d" },
    anchorRef,
  );
  assert.equal(
    observerConstructions,
    2,
    "a replacement bundle installs its own observer implementation",
  );
  assert.ok(
    observerDisconnections > disconnectionsBeforeHandoff,
    "the replacement bundle stops the previous observer",
  );
  assert.equal(observations[0].root, pane, "the subtree observer must be scoped to the timeline root");
  assert.equal(observations[0].options.subtree, true);
  assert.deepEqual(observations[0].options.attributeFilter, ["style", "data-testid"]);
  assert.equal(
    observations[1].root,
    body,
    "a shallow parent sentinel may observe replacement of the timeline root",
  );
  assert.equal(observations[1].options.subtree, false);
  assert.equal(observations[1].options.attributes, undefined);
  assert.equal(
    staleCapped.style.maxWidth,
    "",
    "a replacement clears the previous plugin width override",
  );
  assert.equal(capped.style.maxWidth, undefined);
  assert.equal(
    reviewCapped.style.maxWidth,
    undefined,
    "sent reviews keep the native content width",
  );
  assert.equal(
    compactionCapped.style.maxWidth,
    undefined,
    "compaction keeps the native content width",
  );
  assert.equal(message.style.maxWidth, "100%");
  assert.equal(message.style.paddingBottom, "8px");
  assert.equal(bubble.style.paddingTop, "5px");
  assert.equal(bubble.style.paddingBottom, "5px");
  assert.equal(images.style.display, "flex");
  assert.equal(images.style.flexWrap, "nowrap");
  assert.equal(images.style.overflowX, "auto");
  assert.equal(images.style.maxWidth, "100%");
  assert.equal(images.style.paddingTop, "5px");
  assert.equal(images.style.marginBottom, "4px");
  assert.equal(imageOne.style.flexShrink, "0");
  assert.equal(trail.style.position, "relative");
  assert.equal(message.querySelectorAll('[data-inline-review-user-backdrop="1"]').length, 1);
  assert.equal(messageText.textContent, "tampoco estiramos `Context compacted` y **ancho**.");
  assert.equal(imageOne.parentElement, images, "Markdown must not move host-owned attachments");
  assert.equal(images.parentElement, bubble);
  assert.equal(messageText.style.display, "none", "the untouched host text is hidden, not rewritten");
  const renderedMarkdown = message.querySelectorAll('[data-inline-review-user-markdown="1"]');
  assert.equal(renderedMarkdown.length, 1, "a formatted message gets one visual Markdown clone");
  assert.ok(renderedMarkdown[0].children.length > 0, "formatting is composed from safe child nodes");
  const code = renderedMarkdown[0].querySelectorAll('[data-inline-review-markdown-kind="code"]');
  assert.equal(code.length, 1);
  assert.equal(code[0].textContent, "Context compacted");
  assert.equal(code[0].style.fontFamily.includes("monospace"), true);
  const strong = renderedMarkdown[0].querySelectorAll('[data-inline-review-markdown-kind="bold"]');
  assert.equal(strong.length, 1);
  assert.equal(strong[0].children[0]?.textContent, "ancho");
  assert.equal(strong[0].style.fontWeight, "700");
  assert.equal(parseInlineCalls, 1);

  const adaptiveRun = globals.__wideFrameAdaptiveRun as (() => void) | null;
  assert.equal(typeof adaptiveRun, "function");
  adaptiveRun?.();
  assert.equal(frames.size, 0, "a fully decorated timeline schedules no fallback work");

  // CSSOM writes made by the plugin are themselves observed. A synchronous
  // decoration pass must not clear and rebuild the image rail from inside the
  // observer callback: that creates another style mutation batch before the
  // browser can paint, and repeats until the renderer becomes unresponsive.
  const pluginStyleMutations: Array<{
    target: FakeElement;
    attributeName: string;
    addedNodes: FakeElement[];
  }> = [];
  const trackedNodes = [
    message,
    bubble,
    images,
    imageOne,
    imageTwo,
    trail,
    ...message.querySelectorAll('[data-inline-review-user-backdrop="1"]'),
    ...message.querySelectorAll('[data-inline-review-user-markdown="1"]'),
    messageText,
  ];
  for (const node of trackedNodes) {
    node.style = new Proxy(node.style, {
      set(target, property: string, value: string) {
        if (target[property] !== value) {
          target[property] = value;
          pluginStyleMutations.push({
            target: node,
            attributeName: "style",
            addedNodes: [],
          });
        }
        return true;
      },
    });
  }

  // React can update its own content width. Card repair must preserve it.
  capped.style.maxWidth = "820px";
  const deliverMutations = observerCallback as unknown as (mutations: unknown) => void;
  assert.equal(typeof deliverMutations, "function");
  deliverMutations([{
    target: images,
    attributeName: "style",
    addedNodes: [],
  }]);
  assert.equal(
    pluginStyleMutations.length,
    0,
    "an observed image style change cannot synchronously generate another image style batch",
  );
  assert.equal(frames.size, 0, "card repair completes while the observer is paused");
  assert.equal(
    pluginStyleMutations.length,
    0,
    "redecorating an image card is idempotent across every styled node",
  );
  assert.equal(parseInlineCalls, 1, "unchanged Markdown is not reparsed during style repair");
  deliverMutations([{
    target: capped,
    attributeName: "style",
    addedNodes: [],
  }]);
  assert.equal(capped.style.maxWidth, "820px", "host style rewrites remain untouched");

  const liveCapped = fakeElement({ width: 820, maxWidth: "820px" });
  const liveMessage = fakeElement({ attributes: { "data-testid": "user-message" } });
  append(liveCapped, liveMessage);
  append(pane, liveCapped);
  deliverMutations([{
    target: pane,
    addedNodes: [liveCapped],
  }]);
  assert.equal(liveCapped.style.maxWidth, undefined);
  assert.equal(liveMessage.style.backgroundColor, "#242636");
  assert.equal(frames.size, 0, "new content is fully decorated before the next paint");

  // During a host switch a recycled native row can gain a sender before the
  // corresponding plugin has installed its timeline transformer.
  const nativeMatches = liveMessage.matches.bind(liveMessage);
  liveMessage.matches = selector => selector === HOST_SENDER || nativeMatches(selector);
  deliverMutations([{ target: pane, addedNodes: [liveCapped] }]);
  assert.equal(liveMessage.style.backgroundColor, "");
  assert.notEqual(liveMessage.dataset.inlineReviewUser, "1");
  adaptiveRun?.();
  assert.equal(frames.size, 0, "native senders do not keep the repair sweep active");
  liveMessage.matches = nativeMatches;
  deliverMutations([{ target: pane, addedNodes: [liveCapped] }]);
  assert.equal(liveMessage.style.backgroundColor, "#242636");

  const liveReviewCapped = fakeElement({ width: 820, maxWidth: "820px" });
  const liveSentReview = fakeElement({ attributes: { "data-testid": "inline-review-sent" } });
  append(liveReviewCapped, liveSentReview);
  append(pane, liveReviewCapped);
  deliverMutations([{
    target: pane,
    addedNodes: [liveReviewCapped],
  }]);
  assert.equal(
    liveReviewCapped.style.maxWidth,
    undefined,
    "a sent review mounted after startup keeps Paseo's content width",
  );

  const reenteredCapped = fakeElement({ width: 820, maxWidth: "820px" });
  const reenteredMessage = fakeElement({ attributes: { "data-testid": "user-message" } });
  const reenteredBubble = fakeElement({ backgroundColor: "rgb(36, 38, 54)" });
  const reenteredText = fakeElement({
    attributes: { "data-message-text": "true" },
    text: "an unmatched ` stays literal",
  });
  append(reenteredBubble, reenteredText);
  append(reenteredMessage, reenteredBubble);
  append(reenteredCapped, reenteredMessage);
  append(pane, reenteredCapped);

  const disconnectionsBeforeRefresh = observerDisconnections;
  secondModule.configureHostCardLease(replacementLease, "M5", undefined, anchorRef);
  assert.equal(observerConstructions, 2, "same-generation refresh reuses the observer");
  assert.equal(observerDisconnections, disconnectionsBeforeRefresh);
  assert.equal(reenteredCapped.style.maxWidth, undefined);
  assert.equal(reenteredMessage.style.backgroundColor, "#242636");
  assert.equal(reenteredText.style.display, undefined, "plain or incomplete Markdown stays native");
  assert.equal(
    reenteredMessage.querySelectorAll('[data-inline-review-user-markdown="1"]').length,
    0,
  );
  const parseCallsAfterPlainMessage = parseInlineCalls;
  secondModule.configureHostCardLease(replacementLease, "M5", undefined, anchorRef);
  assert.equal(
    parseInlineCalls,
    parseCallsAfterPlainMessage,
    "unchanged plain messages are cached without creating a clone",
  );
  assert.equal(message.querySelectorAll('[data-inline-review-user-backdrop="1"]').length, 1);
  assert.equal(resizeListeners.size, 1);

  // Paseo can replace the complete timeline subtree during navigation or
  // re-entry. The shallow parent sentinel must discover the replacement and
  // move the detailed observer without falling back to a body-wide subtree.
  pane.remove();
  const unrelatedPane = fakeElement({ width: 1200 });
  const unrelatedCapped = fakeElement({ width: 820, maxWidth: "820px" });
  const unrelatedMessage = fakeElement({ attributes: { "data-testid": "user-message" } });
  append(unrelatedCapped, unrelatedMessage);
  append(unrelatedPane, unrelatedCapped);
  append(body, unrelatedPane);
  deliverMutations([{
    target: body,
    addedNodes: [unrelatedPane],
  }]);
  assert.equal(
    unrelatedCapped.style.maxWidth,
    undefined,
    "a disconnected timeline cannot adopt another workspace without its live anchor",
  );

  const replacementPane = fakeElement({ width: 1200, attributes: { "data-testid": "agent-chat-scroll" } });
  const replacementCapped = fakeElement({ width: 820, maxWidth: "820px" });
  const replacementMessage = fakeElement();
  const replacementBubble = fakeElement({ backgroundColor: "rgb(36, 38, 54)" });
  append(replacementMessage, replacementBubble);
  append(replacementCapped, replacementMessage);
  append(replacementPane, replacementCapped);
  const concurrentPane = fakeElement({ width: 1200 });
  const concurrentCapped = fakeElement({ width: 820, maxWidth: "820px" });
  const concurrentMessage = fakeElement({ attributes: { "data-testid": "user-message" } });
  append(concurrentCapped, concurrentMessage);
  append(concurrentPane, concurrentCapped);
  anchorRef.current = replacementMessage;
  append(body, concurrentPane);
  append(body, replacementPane);
  deliverMutations([{
    target: body,
    addedNodes: [concurrentPane, replacementPane],
  }]);
  assert.equal(
    replacementCapped.style.maxWidth,
    undefined,
    "a markerless replacement is adopted without styling unrelated wrappers",
  );
  assert.equal(
    concurrentCapped.style.maxWidth,
    undefined,
    "a replacement batch cannot widen a sibling workspace or fall back to body",
  );
  assert.equal(observations.at(-2)?.root, replacementPane);
  assert.equal(observations.at(-2)?.options.subtree, true);
  assert.equal(observations.at(-1)?.root, body);
  assert.equal(observations.at(-1)?.options.subtree, false);

  replacementMessage.setAttribute("data-testid", "user-message");
  deliverMutations([{
    target: replacementMessage,
    attributeName: "data-testid",
    addedNodes: [],
  }]);
  assert.equal(
    replacementCapped.style.maxWidth,
    undefined,
    "late user markers are styled without sizing their parent",
  );
  assert.equal(replacementMessage.style.backgroundColor, "#242636");
  assert.equal(
    concurrentCapped.style.maxWidth,
    undefined,
    "late marker handling remains scoped to the adopted timeline",
  );

  capped.style.maxWidth = "820px";
  deliverMutations([{
    target: replacementCapped,
    attributeName: "style",
    addedNodes: [],
  }]);
  assert.equal(
    capped.style.maxWidth,
    "820px",
    "detached wrappers are pruned instead of retained and repaired forever",
  );

  // React may append the row before assigning its test id. The attribute
  // transition itself must wake the card pass; otherwise the message keeps
  // Paseo's default bubble until some unrelated mutation happens later.
  for (const [frameId, callback] of [...frames]) {
    frames.delete(frameId);
    callback();
  }
  const lateCapped = fakeElement({ width: 820, maxWidth: "820px" });
  const lateMessage = fakeElement();
  const lateBubble = fakeElement({ backgroundColor: "rgb(36, 38, 54)" });
  append(lateMessage, lateBubble);
  append(lateCapped, lateMessage);
  append(replacementPane, lateCapped);
  deliverMutations([{ target: replacementPane, addedNodes: [lateCapped] }]);
  assert.equal(lateMessage.style.backgroundColor, undefined, "an unmarked row is ignored");
  lateMessage.setAttribute("data-testid", "user-message");
  deliverMutations([{
    target: lateMessage,
    attributeName: "data-testid",
    addedNodes: [],
  }]);
  assert.equal(lateCapped.style.maxWidth, undefined);
  assert.equal(lateMessage.style.backgroundColor, "#242636");
  assert.equal(frames.size, 0, "a late marker cannot expose an unstyled card for one frame");

  // A narrow pane intentionally keeps Paseo's native frame width, but user
  // messages must still receive the review-card skin. Previously the width
  // guard returned before the card pass and left newly mounted rows as gray
  // host bubbles.
  replacementPane.clientWidth = 880;
  (globals.__wideFrameWindow as { innerWidth: number }).innerWidth = 880;
  for (const listener of resizeListeners) listener();
  for (const [frameId, callback] of [...frames]) {
    frames.delete(frameId);
    callback();
  }
  const narrowCapped = fakeElement({ width: 820, maxWidth: "820px" });
  const narrowMessage = fakeElement({ attributes: { "data-testid": "user-message" } });
  const narrowBubble = fakeElement({ backgroundColor: "rgb(36, 38, 54)" });
  append(narrowMessage, narrowBubble);
  append(narrowCapped, narrowMessage);
  append(replacementPane, narrowCapped);
  deliverMutations([{ target: replacementPane, addedNodes: [narrowCapped] }]);
  assert.equal(narrowCapped.style.maxWidth, undefined, "narrow panes retain the host frame width");
  assert.equal(
    narrowMessage.style.backgroundColor,
    "#242636",
    "a narrow-pane user message still receives the review-card skin",
  );
  assert.equal(narrowMessage.style.width, "fit-content");
  assert.equal(narrowMessage.style.marginLeft, "auto");
  assert.equal(narrowMessage.style.maxWidth, "100%");
  assert.equal(narrowMessage.style.borderLeftWidth, "5px");
  assert.equal(narrowMessage.style.borderRightWidth, "5px");
  assert.equal(narrowMessage.style.borderRightColor, narrowMessage.style.borderLeftColor);

  // Reapplying card colors never changes the host reading frame.
  secondModule.configureHostCardLease(
    replacementLease,
    "M5",
    { accent: "#58a6ff", raised: "#242636", border: "#30363d" },
    anchorRef,
  );
  assert.equal(
    replacementCapped.style.maxWidth,
    undefined,
    "card refresh keeps the native timeline width",
  );
  assert.equal(
    narrowMessage.style.backgroundColor,
    "#242636",
    "refreshing card colors preserves the user-card skin",
  );
  assert.equal(narrowMessage.style.borderLeftWidth, "5px");
  assert.equal(narrowMessage.style.borderRightWidth, "5px");

  replacementPane.clientWidth = 1200;
  (globals.__wideFrameWindow as { innerWidth: number }).innerWidth = 1200;
  secondModule.configureHostCardLease(
    replacementLease,
    "M5",
    { accent: "#58a6ff", raised: "#242636", border: "#30363d" },
    anchorRef,
  );

  // Reattach the detached fixture so cleanup can prove complete reversibility
  // for both the old and replacement subtrees.
  append(body, pane);

  const staleResize = [...resizeListeners][0];
  const disconnectionsBeforeRelease = observerDisconnections;
  secondModule.releaseHostCardLease(replacementLease);
  assert.equal(
    observerDisconnections,
    disconnectionsBeforeRelease + 1,
    "plugin cleanup disconnects runtime work immediately",
  );
  assert.equal(resizeListeners.size, 0);
  assert.equal(capped.style.maxWidth, "820px", "visual rollback still waits for the grace period");
  const scheduledRestore = globals.__wideFrameScheduledRestore as (() => void) | null;
  assert.equal(typeof scheduledRestore, "function");
  scheduledRestore?.();
  assert.equal(capped.style.maxWidth, "820px", "cleanup preserves later host width changes");
  assert.equal(capped.dataset.inlineReviewWide, undefined);
  assert.equal(reviewCapped.style.maxWidth, undefined);
  assert.equal(compactionCapped.style.maxWidth, undefined);
  assert.equal(liveReviewCapped.style.maxWidth, undefined);
  assert.equal(message.style.paddingBottom, "");
  assert.equal(bubble.style.paddingTop, "");
  assert.equal(images.style.overflowX, "");
  assert.equal(imageOne.style.flexShrink, "");
  assert.equal(trail.style.position, "");
  assert.equal(message.querySelectorAll('[data-inline-review-user-backdrop="1"]').length, 0);
  assert.equal(message.querySelectorAll('[data-inline-review-user-markdown="1"]').length, 0);
  assert.equal(messageText.style.display, "", "cleanup restores the host text node");
  assert.equal(foreignMessage.style.borderRadius, "24px", "cleanup never clears styles on an unowned native row");

  staleResize();
  for (const callback of frames.values()) callback();
  assert.equal(capped.style.maxWidth, "820px", "cleanup preserves later host width changes");

  delete globals.__wideFramePlatform;
  delete globals.__wideFrameDocument;
  delete globals.__wideFrameClassify;
  delete globals.__wideFramePrune;
  delete globals.__wideFrameAdaptiveRun;
  delete globals.__wideFrameParseInline;
  delete globals.__wideFrameScheduledRestore;
  delete globals.__wideFrameWindow;
});

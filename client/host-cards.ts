/** Refines host user cards; Paseo 0.11 owns content width and row spacing. */
import { Platform } from "react-native";
import { parseInline, type InlineToken } from "../shared/markdown-parse";
import { createAdaptiveSweep } from "./adaptive-sweep";
import { updateUserCardStyles } from "./user-card-styles";
import {
  classifyWideFrameMutations,
  lowestCommonAncestor,
  type WideFrameMutation,
} from "./wide-frame-mutations";
import {
  acquireWideFrameLease,
  cancelPendingWideFrameCleanup,
  releaseWideFrameCleanupLease,
  updateWideFrameLease,
  WIDE_FRAME_CLEANUP_GRACE_MS,
  type WideFrameLease,
} from "./wide-frame-lease";

export { WIDE_FRAME_CLEANUP_GRACE_MS };
export type { WideFrameLease };

export interface HostCardColors {
  accent?: string;
  raised?: string;
  border?: string;
}

export interface HostCardAnchorRef {
  readonly current: unknown;
  subscribe?(listener: (anchor: unknown) => void): () => void;
}

type WNode = {
  clientHeight: number;
  clientWidth: number;
  children: ArrayLike<WNode>;
  parentElement: WNode | null;
  previousElementSibling: WNode | null;
  nextElementSibling: WNode | null;
  childElementCount: number;
  style: Record<string, string>;
  dataset: Record<string, string>;
  textContent: string | null;
  setAttribute(name: string, value: string): void;
  insertBefore(node: WNode, before: WNode | null): void;
  cloneNode(deep?: boolean): WNode;
  remove(): void;
  matches?(selector: string): boolean;
  querySelectorAll?(selector: string): ArrayLike<WNode>;
};
type WDoc = {
  querySelectorAll(selector: string): ArrayLike<WNode>;
  body?: WNode | null;
  createElement(tag: string): WNode;
};
type WWin = {
  getComputedStyle(el: WNode): { maxWidth: string };
  requestAnimationFrame(cb: () => void): number;
  cancelAnimationFrame?(id: number): void;
  MutationObserver?: new (cb: (mutations: unknown) => void) => {
    observe(
      target: WNode,
      options: { childList: boolean; subtree: boolean; attributes?: boolean; attributeFilter?: string[] },
    ): void;
    disconnect(): void;
  };
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
};

const USER_CARD_IMAGE_OVERLAP = 6;
const USER_CARD_TEXT_VERTICAL_PADDING = 5;
const USER_CARD_CONTROLS_BOTTOM_PADDING = 8;
const EMPTY_DISPLAY = "__inline_review_empty__";

/** Converts #rrggbb to rgba() so fills can fade without losing hue. */
function withAlpha(hex: string, alpha: number): string {
  const value = hex.replace("#", "");
  const r = parseInt(value.slice(0, 2), 16);
  const g = parseInt(value.slice(2, 4), 16);
  const b = parseInt(value.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

/** Lightens a hex color so inline code remains legible on a raised surface. */
function lighten(hex: string, factor: number): string {
  const match = /^#([0-9a-fA-F]{6})$/.exec(hex);
  if (!match) return hex;
  const value = parseInt(match[1], 16);
  const channels = [(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff];
  return `#${channels
    .map((channel) => Math.round(channel + (255 - channel) * factor))
    .map((channel) => channel.toString(16).padStart(2, "0"))
    .join("")}`;
}

function markdownFingerprint(text: string): string {
  // FNV-1a keeps the idempotency marker small even for long user messages.
  let hash = 0x811c9dc5;
  const input = `${userCardAccent}\0${userCardRaised}\0${userCardBorder}\0${text}`;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${input.length}:${(hash >>> 0).toString(16)}`;
}

function hasInlineMarkdown(tokens: InlineToken[]): boolean {
  return tokens.some((token) => token.type !== "text");
}

function safeLink(url: string): string | null {
  return /^(?:https?:|mailto:)/i.test(url) ? url : null;
}

function appendInlineMarkdown(parent: WNode, tokens: InlineToken[], doc: WDoc): void {
  for (const token of tokens) {
    if (token.type === "break") {
      const lineBreak = doc.createElement("br");
      lineBreak.dataset.inlineReviewMarkdownKind = "break";
      parent.insertBefore(lineBreak, null);
      continue;
    }

    const tag = token.type === "link" && safeLink(token.url) ? "a" : "span";
    const node = doc.createElement(tag);
    if (token.type !== "text") node.dataset.inlineReviewMarkdownKind = token.type;

    switch (token.type) {
      case "bold":
        node.style.fontWeight = "700";
        appendInlineMarkdown(node, token.tokens, doc);
        break;
      case "italic":
        node.style.fontStyle = "italic";
        appendInlineMarkdown(node, token.tokens, doc);
        break;
      case "strike":
        node.style.textDecoration = "line-through";
        appendInlineMarkdown(node, token.tokens, doc);
        break;
      case "code":
        node.style.color = lighten(userCardAccent, 0.45);
        node.style.backgroundColor = userCardBorder;
        node.style.fontFamily =
          "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, Liberation Mono, monospace";
        node.style.fontSize = "0.92em";
        node.style.padding = "2px 5px";
        node.style.borderRadius = "6px";
        node.style.whiteSpace = "pre-wrap";
        node.textContent = token.text;
        break;
      case "link": {
        node.style.color = userCardAccent;
        node.style.textDecoration = "none";
        const href = safeLink(token.url);
        if (href) {
          node.setAttribute("href", href);
          node.setAttribute("target", "_blank");
          node.setAttribute("rel", "noopener noreferrer");
        }
        if (token.tokens) appendInlineMarkdown(node, token.tokens, doc);
        else node.textContent = token.text;
        break;
      }
      case "image":
        // Do not turn Markdown image syntax into another eager image fetch.
        // The host attachment rail remains the only automatic image surface.
        node.style.color = userCardAccent;
        node.textContent = `[${token.alt}]`;
        break;
      case "footnoteRef":
        node.style.color = userCardAccent;
        node.style.fontSize = "0.85em";
        node.style.fontWeight = "600";
        node.textContent = `[^${token.label}]`;
        break;
      case "text":
        node.textContent = token.text;
        break;
    }
    parent.insertBefore(node, null);
  }
}

function restoreUserMessageText(source: WNode): void {
  const saved = source.dataset.inlineReviewMarkdownDisplay;
  if (saved === undefined) return;
  const display = saved === EMPTY_DISPLAY ? "" : saved;
  if (source.style.display !== display) source.style.display = display;
  delete source.dataset.inlineReviewMarkdownDisplay;
}

/**
 * Adds inline Markdown without taking ownership of Paseo's message node.
 * The original stays untouched (and continues to back Copy/rewind); a shallow
 * visual clone carries safe DOM nodes for code, emphasis and links.
 */
function renderUserMessageMarkdown(
  root: WNode,
  doc: WDoc,
  fallbackSource: WNode | null,
): void {
  const query = root.querySelectorAll?.bind(root);
  if (!query) return;
  const markedSources = Array.from(query('[data-message-text="true"]'));
  // Paseo 0.8.0 predates the data-message-text marker. In that release the
  // raw Text node is the only leaf directly inside the bubble; image and file
  // attachment rows are nested containers. Keep this structural fallback
  // until the installed host reaches the newer explicit marker contract.
  const sources = markedSources.length > 0
    ? markedSources
    : fallbackSource
      ? [fallbackSource]
      : [];
  const clones = (): WNode[] =>
    Array.from(query('[data-inline-review-user-markdown="1"]'));

  for (const source of sources) {
    source.dataset.inlineReviewUserMarkdownSource = "1";
    const text = source.textContent ?? "";
    const parent = source.parentElement;
    const existing = clones().find((candidate) => candidate.parentElement === parent) ?? null;

    if (!parent) {
      existing?.remove();
      restoreUserMessageText(source);
      continue;
    }

    const fingerprint = markdownFingerprint(text);
    if (existing?.dataset.inlineReviewMarkdownFingerprint === fingerprint) {
      if (source.style.display !== "none") source.style.display = "none";
      continue;
    }
    if (
      !existing &&
      source.dataset.inlineReviewMarkdownPlainFingerprint === fingerprint
    ) {
      continue;
    }

    const tokens = parseInline(text);
    if (!hasInlineMarkdown(tokens)) {
      existing?.remove();
      restoreUserMessageText(source);
      source.dataset.inlineReviewMarkdownPlainFingerprint = fingerprint;
      continue;
    }
    existing?.remove();
    delete source.dataset.inlineReviewMarkdownPlainFingerprint;

    if (source.dataset.inlineReviewMarkdownDisplay === undefined) {
      source.dataset.inlineReviewMarkdownDisplay = source.style.display || EMPTY_DISPLAY;
    }
    const display = source.dataset.inlineReviewMarkdownDisplay;
    const rendered = source.cloneNode(false);
    rendered.textContent = "";
    rendered.dataset.messageText = "";
    rendered.dataset.inlineReviewUserMarkdown = "1";
    rendered.dataset.inlineReviewMarkdownFingerprint = fingerprint;
    rendered.style.display = display === EMPTY_DISPLAY ? "" : display;
    rendered.style.whiteSpace = "pre-wrap";
    rendered.style.overflowWrap = "anywhere";
    appendInlineMarkdown(rendered, tokens, doc);
    parent.insertBefore(rendered, source.nextElementSibling);
    source.style.display = "none";
  }
}

/** Colors for the user-message card pass (set at install time). */
let userCardAccent = "#58a6ff";
let userCardRaised = "#1c2128";
let userCardBorder = "#30363d";

/**
 * Styles host user messages like the plugin's review cards: rounded card,
 * dimmed accent border on the left, and the card surface. The host renders
 * user messages right-aligned. Image attachments remain owned by the host,
 * but sit in a rail above the card instead of inside its painted surface.
 */
function queryWithin(root: WDoc | WNode, selector: string): WNode[] {
  const result = root.querySelectorAll ? Array.from(root.querySelectorAll(selector)) : [];
  const node = root as WNode;
  if (typeof node.matches === "function" && node.matches(selector)) result.unshift(node);
  return result;
}

function styleUserMessages(root: WDoc | WNode, win: WWin, doc: WDoc): void {
  type UNode = WNode & {
    querySelectorAll(selector: string): ArrayLike<WNode>;
  };
  type UWin = {
    getComputedStyle(el: WNode): { maxWidth: string; backgroundColor: string };
  };
  const nodes = queryWithin(root, '[data-testid="user-message"]');
  const cs = win as unknown as UWin;
  for (const el of Array.from(nodes)) {
    el.style.borderRadius = "8px";
    el.style.borderTopStyle = "solid";
    el.style.borderTopColor = userCardBorder;
    el.style.borderRightStyle = "solid";
    el.style.borderRightColor = userCardBorder;
    el.style.borderBottomStyle = "solid";
    el.style.borderBottomColor = userCardBorder;
    el.style.borderLeftStyle = "solid";
    el.style.borderLeftColor = withAlpha(userCardAccent, 0.35);
    // Chat-bubble sizing: the card hugs its text and sits at the right edge
    // (margin-left auto right-aligns a fit-content block), wrapping at the
    // pane width for long text.
    el.style.width = "fit-content";
    el.style.maxWidth = "100%";
    el.style.boxSizing = "border-box";
    el.style.marginLeft = "auto";
    el.style.position = "relative";
    el.style.overflow = "visible";
    el.style.paddingLeft = "10px";
    el.style.paddingRight = "10px";
    el.dataset.inlineReviewUser = "1";
    // Clear the first painted descendant (the host bubble background) and
    // tighten its vertical padding — the card ran taller than its text.
    const rootEl = el as unknown as UNode;
    let cardBubble =
      Array.from(rootEl.querySelectorAll('[data-inline-review-user-inner="1"]'))[0] ?? null;
    if (!cardBubble) {
      for (const inner of Array.from(rootEl.querySelectorAll("*"))) {
        const bg = cs.getComputedStyle(inner).backgroundColor;
        if (bg && bg !== "transparent" && bg !== "rgba(0, 0, 0, 0)") {
          cardBubble = inner;
          inner.dataset.inlineReviewUserInner = "1";
          break;
        }
      }
    }
    if (cardBubble) {
      cardBubble.style.backgroundColor = "transparent";
    }
    // Keep the host attachment buttons and their lightbox behavior intact.
    // The attachment row and text already share this painted host container,
    // so a one-column grid can size itself to whichever one is wider.
    const imageButtons = Array.from(
      rootEl.querySelectorAll('[aria-label="Open image attachment"]'),
    );
    const imageButton = imageButtons[0];
    let imageRow: WNode | null = imageButton ?? null;
    while (imageRow && imageRow.parentElement !== cardBubble) {
      imageRow = imageRow.parentElement;
    }
    let fallbackMessageText: WNode | null = null;
    if (cardBubble) {
      const directChildren = Array.from(cardBubble.children);
      for (let index = directChildren.length - 1; index >= 0; index -= 1) {
        const child = directChildren[index];
        if (
          child === imageRow ||
          child.dataset.inlineReviewUserMarkdown === "1" ||
          child.childElementCount > 0 ||
          (child.textContent ?? "").trim().length === 0
        ) {
          continue;
        }
        fallbackMessageText = child;
        break;
      }
    }
    for (const previous of Array.from(
      rootEl.querySelectorAll('[data-inline-review-user-images="1"]'),
    )) {
      // Keep the active rail intact. Clearing and rebuilding it makes the
      // plugin's own CSSOM writes wake the MutationObserver again.
      if (previous === imageRow) continue;
      previous.style.position = "";
      previous.style.bottom = "";
      previous.style.left = "";
      previous.style.zIndex = "";
      previous.style.display = "";
      previous.style.flexDirection = "";
      previous.style.flexWrap = "";
      previous.style.gap = "";
      previous.style.overflowX = "";
      previous.style.transform = "";
      previous.style.width = "";
      previous.style.maxWidth = "";
      previous.style.paddingTop = "";
      previous.style.marginBottom = "";
      previous.dataset.inlineReviewUserImages = "";
    }
    for (const previousImage of Array.from(
      rootEl.querySelectorAll('[data-inline-review-user-image="1"]'),
    )) {
      if (imageButtons.includes(previousImage)) continue;
      previousImage.style.flexShrink = "";
      previousImage.dataset.inlineReviewUserImage = "";
    }
    const previousBackdrops = Array.from(
      rootEl.querySelectorAll('[data-inline-review-user-backdrop="1"]'),
    );
    for (const previousBackdrop of previousBackdrops.slice(1)) {
      previousBackdrop.remove();
    }
    if (cardBubble && imageRow?.parentElement === cardBubble) {
      // The inert backdrop spans the complete host message, including its
      // trailing controls; its top edge still leaves the gallery protruding.
      // No Paseo content node is moved.
      el.style.backgroundColor = "transparent";
      el.style.borderTopWidth = "0px";
      el.style.borderRightWidth = "0px";
      el.style.borderBottomWidth = "0px";
      el.style.borderLeftWidth = "0px";
      el.style.paddingTop = "0px";
      el.style.paddingBottom = `${USER_CARD_CONTROLS_BOTTOM_PADDING}px`;
      el.style.isolation = "isolate";
      cardBubble.style.display = "grid";
      cardBubble.style.gridTemplateColumns = "minmax(0, 1fr)";
      cardBubble.style.gridAutoFlow = "row";
      cardBubble.style.justifyItems = "start";
      cardBubble.style.position = "relative";
      cardBubble.style.zIndex = "1";
      cardBubble.style.width = "100%";
      cardBubble.style.maxWidth = "100%";
      cardBubble.style.minWidth = "0px";
      cardBubble.style.overflowWrap = "anywhere";
      cardBubble.style.paddingTop = `${USER_CARD_TEXT_VERTICAL_PADDING}px`;
      cardBubble.style.paddingBottom = `${USER_CARD_TEXT_VERTICAL_PADDING}px`;

      for (const image of imageButtons) {
        image.style.flexShrink = "0";
        image.dataset.inlineReviewUserImage = "1";
      }
      imageRow.style.display = "flex";
      imageRow.style.flexDirection = "row";
      imageRow.style.flexWrap = "nowrap";
      imageRow.style.gap = "8px";
      imageRow.style.overflowX = "auto";
      imageRow.style.position = "relative";
      imageRow.style.zIndex = "2";
      imageRow.style.width = "max-content";
      imageRow.style.maxWidth = "100%";
      imageRow.style.minWidth = "0px";
      // Bring the gallery slightly into the card. The compact gap and balanced
      // text padding keep the images tied to the message without excess height.
      imageRow.style.paddingTop = "5px";
      imageRow.style.marginBottom = "4px";
      imageRow.dataset.inlineReviewUserImages = "1";

      let backdrop = previousBackdrops[0] ?? null;
      if (!backdrop) {
        backdrop = doc.createElement("div");
        backdrop.dataset.inlineReviewUserBackdrop = "1";
        backdrop.setAttribute("aria-hidden", "true");
      }
      if (backdrop.parentElement !== rootEl) {
        rootEl.insertBefore(backdrop, rootEl.children[0] ?? null);
      }
      backdrop.style.position = "absolute";
      backdrop.style.top = `${Math.max(imageRow.clientHeight - USER_CARD_IMAGE_OVERLAP, 0)}px`;
      backdrop.style.right = "0px";
      backdrop.style.bottom = "0px";
      backdrop.style.left = "0px";
      backdrop.style.zIndex = "0";
      backdrop.style.pointerEvents = "none";
      backdrop.style.backgroundColor = userCardRaised;
      backdrop.style.borderRadius = "8px";
      backdrop.style.borderTop = `1px solid ${userCardBorder}`;
      backdrop.style.borderRight = `1px solid ${userCardBorder}`;
      backdrop.style.borderBottom = `1px solid ${userCardBorder}`;
      backdrop.style.borderLeft = `5px solid ${withAlpha(userCardAccent, 0.35)}`;
    } else {
      // Solid raised fill + hairline border on the other sides for contrast
      // against the timeline; the accent stays on the left edge. Assign the
      // final no-image state directly so repeated passes do not oscillate
      // between regular and image-card styles.
      el.style.backgroundColor = userCardRaised;
      el.style.borderTopWidth = "1px";
      el.style.borderRightWidth = "1px";
      el.style.borderBottomWidth = "1px";
      el.style.borderLeftWidth = "5px";
      // The trailing row leaves dead space at the bottom; pad the top so the
      // text sits vertically centered in the card.
      el.style.paddingTop = "12px";
      el.style.paddingBottom = "2px";
      el.style.minWidth = "";
      el.style.isolation = "";
      for (const backdrop of previousBackdrops) backdrop.remove();
      if (cardBubble) {
        cardBubble.style.paddingTop = "6px";
        cardBubble.style.paddingBottom = "6px";
        cardBubble.style.display = "";
        cardBubble.style.gridTemplateColumns = "";
        cardBubble.style.gridAutoFlow = "";
        cardBubble.style.justifyItems = "";
        cardBubble.style.position = "";
        cardBubble.style.isolation = "";
        cardBubble.style.zIndex = "";
        cardBubble.style.width = "";
        cardBubble.style.maxWidth = "";
        cardBubble.style.minWidth = "";
        cardBubble.style.overflowWrap = "";
      }
    }
    // The trailing row (timestamp + actions) adds a band under the text;
    // pull it up so the card hugs the content.
    const trail = Array.from(rootEl.querySelectorAll('[data-testid="user-message-trailing-row"]'))[0];
    if (trail) {
      trail.style.marginTop = "-10px";
      trail.style.marginBottom = "0px";
      trail.style.position = "relative";
      trail.style.zIndex = "2";
    }
    renderUserMessageMarkdown(el, doc, fallbackMessageText);
  }
}

/** Restore only rows decorated by this plugin, preserving other host styles. */
function unstyleUserMessages(doc: WDoc): void {
  const nodes = doc.querySelectorAll('[data-testid="user-message"]');
  for (const el of Array.from(nodes)) {
    if (el.dataset.inlineReviewUser !== "1") continue;
    const rootEl = el as unknown as { querySelectorAll(selector: string): ArrayLike<WNode> };
    el.style.borderRadius = "";
    el.style.borderLeftWidth = "";
    el.style.borderLeftStyle = "";
    el.style.borderLeftColor = "";
    el.style.borderTopWidth = "";
    el.style.borderTopStyle = "";
    el.style.borderTopColor = "";
    el.style.borderRightWidth = "";
    el.style.borderRightStyle = "";
    el.style.borderRightColor = "";
    el.style.borderBottomWidth = "";
    el.style.borderBottomStyle = "";
    el.style.borderBottomColor = "";
    el.style.backgroundColor = "";
    el.style.width = "";
    el.style.maxWidth = "";
    el.style.minWidth = "";
    el.style.boxSizing = "";
    el.style.position = "";
    el.style.overflow = "";
    el.style.isolation = "";
    el.style.paddingLeft = "";
    el.style.paddingRight = "";
    el.style.paddingTop = "";
    el.style.paddingBottom = "";
    el.dataset.inlineReviewUser = "";
    el.style.marginLeft = "";
    el.style.marginTop = "";
    for (const inner of Array.from(rootEl.querySelectorAll('[data-inline-review-user-inner="1"]'))) {
      inner.style.backgroundColor = "";
      inner.style.paddingTop = "";
      inner.style.paddingBottom = "";
      inner.style.display = "";
      inner.style.gridTemplateColumns = "";
      inner.style.gridAutoFlow = "";
      inner.style.justifyItems = "";
      inner.style.position = "";
      inner.style.isolation = "";
      inner.style.zIndex = "";
      inner.style.width = "";
      inner.style.maxWidth = "";
      inner.style.minWidth = "";
      inner.style.overflowWrap = "";
      inner.dataset.inlineReviewUserInner = "";
    }
    for (const imageRow of Array.from(
      rootEl.querySelectorAll('[data-inline-review-user-images="1"]'),
    )) {
      imageRow.style.position = "";
      imageRow.style.bottom = "";
      imageRow.style.left = "";
      imageRow.style.zIndex = "";
      imageRow.style.display = "";
      imageRow.style.flexDirection = "";
      imageRow.style.flexWrap = "";
      imageRow.style.gap = "";
      imageRow.style.overflowX = "";
      imageRow.style.transform = "";
      imageRow.style.width = "";
      imageRow.style.maxWidth = "";
      imageRow.style.minWidth = "";
      imageRow.style.paddingTop = "";
      imageRow.style.marginBottom = "";
      imageRow.dataset.inlineReviewUserImages = "";
    }
    for (const image of Array.from(
      rootEl.querySelectorAll('[data-inline-review-user-image="1"]'),
    )) {
      image.style.flexShrink = "";
      image.dataset.inlineReviewUserImage = "";
    }
    for (const backdrop of Array.from(
      rootEl.querySelectorAll('[data-inline-review-user-backdrop="1"]'),
    )) {
      backdrop.remove();
    }
    for (const trail of Array.from(rootEl.querySelectorAll('[data-testid="user-message-trailing-row"]'))) {
      trail.style.marginTop = "";
      trail.style.marginBottom = "";
      trail.style.position = "";
      trail.style.zIndex = "";
    }
    for (const rendered of Array.from(
      rootEl.querySelectorAll('[data-inline-review-user-markdown="1"]'),
    )) {
      rendered.remove();
    }
    for (const source of Array.from(
      rootEl.querySelectorAll('[data-inline-review-user-markdown-source="1"]'),
    )) {
      restoreUserMessageText(source);
      delete source.dataset.inlineReviewMarkdownPlainFingerprint;
      delete source.dataset.inlineReviewUserMarkdownSource;
    }
  }
}

type HostCardRuntimeState = {
  stop: (() => void) | null;
  restore: (() => void) | null;
  document: WDoc | null;
  refresh: ((colors: HostCardColors | undefined) => void) | null;
  owner: WideFrameLease | symbol | null;
  hostId: string | null;
  scope: WNode | WDoc | null;
};
type RuntimeHost = typeof globalThis & { [key: symbol]: unknown };

// Keep the pre-0.11 key so reload can stop an older width controller safely.
const RUNTIME_STATE = Symbol.for("paseo.inline-review.wide-frame-runtime.v1");
const UNLEASED_RUNTIME_OWNER = Symbol("inline-review-unleased-runtime");

function runtimeState(host = globalThis as RuntimeHost): HostCardRuntimeState {
  const existing = host[RUNTIME_STATE] as HostCardRuntimeState | undefined;
  if (existing) return existing;
  const created: HostCardRuntimeState = {
    stop: null,
    restore: null,
    document: null,
    refresh: null,
    owner: null,
    hostId: null,
    scope: null,
  };
  host[RUNTIME_STATE] = created;
  return created;
}

function applyUserCardColors(colors?: HostCardColors): void {
  if (!colors) return;
  if (colors.accent) userCardAccent = colors.accent;
  if (colors.raised) userCardRaised = colors.raised;
  if (colors.border) userCardBorder = colors.border;
  updateUserCardStyles(colors);
}

function timelineScopeFor(anchor: unknown, doc: WDoc): WNode | null {
  if (!anchor || typeof anchor !== "object") return null;
  for (let node = anchor as WNode | null; node && node !== doc.body; node = node.parentElement) {
    if (node.matches?.('[data-testid="agent-chat-scroll"]')) return node;
  }
  return null;
}

/** Clear only width and spacing overrides owned by a pre-0.11 plugin bundle. */
function restoreLegacyLayout(root: WNode | WDoc): void {
  for (const node of queryWithin(root, '[data-inline-review-wide="1"]')) {
    node.style.maxWidth = "";
    delete node.dataset.inlineReviewWide;
  }
  for (const node of queryWithin(root, '[data-inline-review-tight="1"]')) {
    node.style.marginTop = "";
    node.style.marginBottom = "";
    delete node.dataset.inlineReviewTight;
  }
}

function isWithin(node: WNode, ancestor: WNode | WDoc): boolean {
  if (ancestor === (node as unknown as WDoc)) return true;
  for (let current: WNode | null = node; current; current = current.parentElement) {
    if (current === ancestor) return true;
  }
  return false;
}

function isConnectedTo(node: WNode, root: WNode): boolean {
  return isWithin(node, root);
}

/** Install scoped card refinements without sizing or spacing host rows. */
function ensureHostCardsRuntime(
  owner: WideFrameLease | symbol,
  hostId: string | null,
  colors: HostCardColors | undefined,
  anchorRef: HostCardAnchorRef | undefined,
  allowDocumentFallback: boolean,
): boolean {
  if (Platform.OS !== "web") return false;
  const g = globalThis as unknown as WWin & { document?: WDoc };
  const doc = g.document;
  if (!doc || typeof g.getComputedStyle !== "function") return false;
  const runtime = runtimeState();
  const requestedScope = timelineScopeFor(anchorRef?.current, doc);
  const scope = requestedScope ?? (allowDocumentFallback ? doc : null);
  if (!scope) {
    if (runtime.stop && runtime.owner === owner && runtime.hostId === hostId && runtime.refresh) {
      runtime.refresh(colors);
      return true;
    }
    return false;
  }
  if (runtime.stop && runtime.owner === owner && runtime.document === doc && runtime.scope === scope && runtime.refresh) {
    runtime.refresh(colors);
    return true;
  }
  if (runtime.stop) {
    const preserveDom = runtime.document === doc && runtime.hostId === hostId && runtime.scope === scope;
    const restore = stopHostCardRuntime();
    if (!preserveDom) restore?.();
  }
  runtime.document = doc;
  runtime.owner = owner;
  runtime.hostId = hostId;
  runtime.scope = scope;
  applyUserCardColors(colors);
  restoreLegacyLayout(scope);

  let timelineRoot: WNode | WDoc = scope;
  let raf = 0;
  let disposed = false;
  const cleanups: Array<() => void> = [];
  const markerSelector = '[data-testid="user-message"]';
  let rebindObserverRoot = (): void => {};
  const apply = (root: WNode | WDoc = timelineRoot): void => {
    styleUserMessages(root, g, doc);
  };
  const schedule = (): void => {
    if (raf || disposed) return;
    raf = g.requestAnimationFrame(() => {
      raf = 0;
      if (!disposed) apply();
    });
  };
  runtime.refresh = (nextColors) => {
    applyUserCardColors(nextColors);
    restoreLegacyLayout(timelineRoot);
    apply();
  };
  apply();

  const Observer = g.MutationObserver;
  if (Observer && doc.body) {
    const body = doc.body;
    const adaptiveSweep = createAdaptiveSweep({
      run: () => {
        if (queryWithin(timelineRoot, markerSelector).some(node => node.dataset.inlineReviewUser !== "1")) schedule();
      },
    });
    adaptiveSweep.start();
    cleanups.push(() => adaptiveSweep.stop());
    let observedRoot: WNode | null = null;
    let observedParent: WNode | null = null;
    const observer = new Observer((raw) => {
      if (disposed) return;
      const work = classifyWideFrameMutations<WNode>({ mutations: raw as WideFrameMutation[], markerSelector });
      const connected = timelineRoot === doc || isConnectedTo(timelineRoot as WNode, body);
      const replacementRoot = connected ? null : timelineScopeFor(anchorRef?.current, doc);
      if (!connected && (!replacementRoot || !isConnectedTo(replacementRoot, body))) return;
      const trustedRoot = replacementRoot ?? timelineRoot;
      const scopes = trustedRoot === doc ? work.scopes : work.scopes.filter(node => isWithin(node, trustedRoot));
      if (!replacementRoot && !work.repairWidenedStyles && scopes.length === 0) return;
      // Pause our own CSSOM notifications while preserving host React nodes.
      observer.disconnect();
      observedRoot = null;
      observedParent = null;
      try {
        if (replacementRoot) {
          timelineRoot = replacementRoot;
          runtime.scope = replacementRoot;
          restoreLegacyLayout(replacementRoot);
          apply();
        } else {
          if (work.repairWidenedStyles) restoreLegacyLayout(timelineRoot);
          const repairRoot = scopes.length === 1 ? scopes[0] : lowestCommonAncestor(scopes);
          if (repairRoot) apply(repairRoot);
        }
      } finally { rebindObserverRoot(); }
    });
    rebindObserverRoot = () => {
      const nextRoot = timelineRoot === doc ? body : timelineRoot as WNode;
      const nextParent = nextRoot.parentElement;
      if (nextRoot === observedRoot && nextParent === observedParent) return;
      if (observedRoot) observer.disconnect();
      observedRoot = nextRoot;
      observedParent = nextParent;
      observer.observe(nextRoot, { childList: true, subtree: true, attributes: true, attributeFilter: ["style", "data-testid"] });
      if (nextParent) observer.observe(nextParent, { childList: true, subtree: false });
    };
    rebindObserverRoot();
    cleanups.push(() => observer.disconnect());
  }
  g.addEventListener("resize", schedule);
  cleanups.push(() => g.removeEventListener("resize", schedule));
  runtime.stop = () => {
    if (disposed) return;
    disposed = true;
    if (raf) g.cancelAnimationFrame?.(raf);
    raf = 0;
    for (const cleanup of cleanups) cleanup();
    cleanups.length = 0;
  };
  runtime.restore = () => restoreHostCardDom(doc);
  return true;
}

/** Legacy/test entrypoint: intentionally owns the whole document. */
export function ensureHostCards(colors?: HostCardColors): void {
  ensureHostCardsRuntime(UNLEASED_RUNTIME_OWNER, null, colors, undefined, true);
}

function restoreHostCardDom(doc: WDoc): void {
  restoreLegacyLayout(doc);
  unstyleUserMessages(doc);
}

function stopHostCardRuntime(): (() => void) | null {
  const runtime = runtimeState();
  const stop = runtime.stop;
  const restore = runtime.restore;
  runtime.stop = null;
  runtime.restore = null;
  runtime.document = null;
  runtime.refresh = null;
  runtime.owner = null;
  runtime.hostId = null;
  runtime.scope = null;
  stop?.();
  return restore;
}

function restoreCurrentHostCardDom(): void {
  const g = globalThis as unknown as WWin & { document?: WDoc };
  if (g.document) restoreHostCardDom(g.document);
}

function undoHostCardsNow(): void {
  const restore = stopHostCardRuntime();
  if (restore) restore();
  else restoreCurrentHostCardDom();
}

/** Immediately restores every plugin-owned DOM change during full teardown. */
export function undoHostCards(): void {
  cancelPendingWideFrameCleanup();
  undoHostCardsNow();
}

export function retainHostCardLease(): WideFrameLease {
  return acquireWideFrameLease();
}

export function configureHostCardLease(
  lease: WideFrameLease,
  hostId: string,
  colors?: HostCardColors,
  anchorRef?: HostCardAnchorRef,
): void {
  updateWideFrameLease(lease, {
    hostId,
    // The lease owns card styling only; Paseo owns the content width.
    enabled: true,
    activate: () => ensureHostCardsRuntime(
      lease,
      hostId,
      colors,
      anchorRef,
      false,
    ),
    deactivate: undoHostCards,
  });
}

/**
 * Plugin disposal gets a grace period so reload/re-entry can transfer DOM
 * card ownership without flashing native bubbles between bundles.
 */
export function releaseHostCardLease(lease: WideFrameLease): void {
  let restore = restoreCurrentHostCardDom;
  releaseWideFrameCleanupLease(lease, () => restore(), {
    prepareCleanup: () => {
      if (runtimeState().owner !== lease) return false;
      restore = stopHostCardRuntime() ?? restoreCurrentHostCardDom;
      return true;
    },
  });
}

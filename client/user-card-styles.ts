export interface UserCardStyleColors {
  accent?: string;
  muted?: string;
  raised?: string;
  border?: string;
  label?: string;
  small?: number;
}

type StyleNode = {
  dataset: Record<string, string>;
  parentElement: unknown;
  textContent: string | null;
  remove(): void;
};

type StyleDocument = {
  head?: { appendChild(node: StyleNode): void } | null;
  createElement(tag: string): StyleNode;
};

type UserCardStyleHost = {
  document?: StyleDocument;
  [key: symbol]: unknown;
};

type UserCardStyleState = {
  colors: UserCardStyleColors;
  document: StyleDocument | null;
  owners: Set<symbol>;
  style: StyleNode | null;
};

const USER_CARD_STYLE_STATE = Symbol.for("paseo.inline-review.user-card-styles.v1");

// Until a host's transformer is active, Paseo can render a peer in a native
// user row. Its sender precedes the bubble and the trailing controls.
const SENDER_CONTENT = '> * > * + * + [data-testid="user-message-trailing-row"]';
export const HOST_SENDER = `:has(${SENDER_CONTENT})`;

function stateFor(host: UserCardStyleHost): UserCardStyleState {
  const existing = host[USER_CARD_STYLE_STATE] as UserCardStyleState | undefined;
  if (existing?.owners instanceof Set) return existing;
  const created: UserCardStyleState = {
    colors: {},
    document: null,
    owners: new Set(),
    style: null,
  };
  host[USER_CARD_STYLE_STATE] = created;
  return created;
}

function color(value: string | undefined, fallback: string): string {
  return value && /^#[0-9a-f]{6}$/i.test(value) ? value : fallback;
}

function stylesheet(colors: UserCardStyleColors): string {
  const surface = color(colors.raised, "rgba(37, 133, 245, 0.1)");
  const border = color(colors.border, "rgba(37, 133, 245, 0.15)");
  const accent = color(colors.accent, "light-dark(#1c64b8, #78b6ff)");
  const side = `color-mix(in srgb, ${accent} 35%, transparent)`;
  const small = typeof colors.small === "number" ? colors.small : 12;
  const chat = '[data-testid="agent-chat-scroll"]';
  // Paseo marks timeline rows with data-message-id. A universal sibling
  // here invalidates unrelated lists on every insert. Keep specificity.
  const messageRow = ':where([data-message-id])';
  const user = '[data-testid="user-message"]';
  const prompt = `${user}:not(${HOST_SENDER})`;
  // :has() cannot nest. Exclude native peer senders on the same adjacent row.
  const nextUser = `+ ${messageRow} > * > ${user}`;
  const beforePrompt = `${messageRow}:has(${nextUser}):not(:has(${nextUser} ${SENDER_CONTENT}))`;
  const card = `${chat} ${prompt}`;
  const tool = ':is([data-testid="tool-call-badge"], [data-testid="tool-call-group"])';
  const pluginRow = ':has(> * > * > * > :is([data-testid="inline-review-root"], [data-testid="inline-review-agent-message"], [data-testid="inline-review-sent"]))';
  const images = '[data-inline-review-user-images="1"]';
  const gallery = '[data-inline-review-gallery="1"]';
  // Match only the marker behind Paseo's two display:contents providers.
  // Opening an editor on a source photo restores the normal row spacing.
  const continuation = '> :only-child > :only-child > [data-testid="inline-review-gallery-continuation"]:only-child';
  const beforeHiddenPhoto = `${messageRow}:has(+ ${messageRow} > :only-child ${continuation})`;
  const plain = `${card}:not(:has(${images}))`;
  const grouped = `${plain}:has(${gallery})`;
  const footer = `${card} [data-testid="user-message-trailing-row"]`;
  // Keep the 1px marker for the virtual list. Live messages add a margin,
  // expanded turns add padding. Neither should accumulate per photo.
  return `${chat} div:has(${continuation}) {
  margin-bottom: 0 !important;
  padding-bottom: 0 !important;
}
${chat} div:has(> :only-child > :only-child > [data-testid="inline-review-peer-continuation"]:only-child) {
  margin-bottom: 0 !important;
}
${card} {
  --inline-review-padding: 16px;
  border-radius: 8px !important;
  box-sizing: border-box !important;
  width: fit-content !important;
  margin-left: auto !important;
  max-width: 100% !important;
  padding-inline: var(--inline-review-padding) !important;
  overflow: visible !important;
  position: relative !important;
}
${plain} {
  background-color: ${surface} !important;
  border-style: solid !important;
  border-width: 1px 5px !important;
  border-color: ${border} ${side} !important;
  padding-block: 32px 4px !important;
}
${plain} > *:first-child > *:first-child {
  background-color: transparent !important;
  padding: 0 !important;
  align-self: stretch !important;
}
${card} ${images} {
  margin-bottom: 32px !important;
}
/* The gallery's 44px target already adds 8px above and below the
   28px picker. Use that space for the label and the caption gap. */
${grouped} {
  --inline-review-padding: 12px;
  padding-top: 17px !important;
}
${grouped}::before {
  line-height: 24px !important;
  left: var(--inline-review-padding) !important;
}
${grouped}:not(:has([data-message-text="true"])) [data-testid="user-message-trailing-row"] {
  margin-top: 0 !important;
}
${card} :has(> ${gallery}) {
  flex-direction: row !important;
  flex-wrap: nowrap !important;
  align-items: center !important;
  gap: 6px !important;
  margin-bottom: 0 !important;
}
${card} :has(> ${gallery}) > [data-testid="attachment-line"] {
  align-self: center !important;
  flex-shrink: 1 !important;
  max-width: 100%;
  width: fit-content !important;
}
${card} ${gallery} {
  flex-shrink: 0;
  position: relative;
  cursor: pointer;
  appearance: none;
  background: transparent;
  color-scheme: light dark;
  color: ${accent};
  border: none;
  border-radius: 6px;
  padding: 0 4px;
  min-height: 44px;
  font: 600 ${small}px/1.3 system-ui, sans-serif;
  white-space: nowrap;
}
${card} ${gallery}:hover, ${card} ${gallery}:focus-visible {
  text-decoration: underline;
}
${card} ${gallery}:focus-visible {
  outline: 2px solid currentColor;
  outline-offset: -2px;
}
/* Sidebars and split panes can leave a narrow row in a wide window.
   Measure the host's reading column so the bubble can still fit its text. */
[data-testid="agent-chat-scroll"] :has(> [data-testid="user-message"] ${gallery}) {
  container: inline-review-attachments / inline-size;
}
@container inline-review-attachments (max-width: 432px) {
  /* Keep the native summary's count, thumbnails, disclosure and accessible
     name. Its secondary type breakdown would truncate beside View gallery. */
  ${grouped} [data-testid="attachment-summary"] > [dir="auto"] + [dir="auto"] {
    display: none !important;
  }
}
@container inline-review-attachments (max-width: 312px) {
  /* A two-digit count can squeeze the disclosure arrow down to zero. */
  ${grouped} [data-testid="attachment-summary"] {
    gap: 4px !important;
  }
  ${grouped} [data-testid="attachment-summary"] > [dir="auto"] {
    font-size: ${small}px !important;
  }
}
/* Place the label on the same frame as the body, below any attachment rail. */
${plain}::before, ${card} [data-inline-review-user-backdrop="1"]::before {
  content: ${JSON.stringify(colors.label ?? "")};
  position: absolute;
  top: 0;
  left: 8px;
  color-scheme: light dark;
  color: ${accent};
  font: 600 ${small}px/32px system-ui, sans-serif;
  user-select: none;
  pointer-events: none;
}
${footer} {
  margin: 6px calc(12px - var(--inline-review-padding)) 0 0 !important;
  height: auto !important;
  min-height: 18px !important;
  gap: 8px !important;
  align-items: center !important;
}
${footer} [role="button"] {
  min-width: 18px !important;
  min-height: 18px !important;
  padding: 0 !important;
  margin: 0 !important;
  justify-content: center !important;
  align-items: center !important;
}
${footer} [data-testid="user-message-timestamp"] {
  font-size: ${small}px !important;
}
/* Keep Paseo's truncation and controls. Only tint its fade once the
   theme provides an opaque background for the last line. */
${surface.startsWith("#") ? `${card} [id^="edge-fade-"] stop { stop-color: ${surface}; }` : ""}
/* Paseo places the toggle last, immediately after its text container.
   Anchor :has() on their parent so typing elsewhere does not invalidate
   every [dir="auto"] in the assistant's reply. */
${footer} [data-testid="user-message-timestamp"],
${card} :has(> :nth-last-child(2) [data-message-text="true"]) > button:last-child [dir="auto"] {
  color-scheme: light dark;
  color: ${color(colors.muted, accent)} !important;
}
${card}:focus-within [data-testid="user-message-trailing-row"] {
  opacity: 1 !important;
  pointer-events: auto !important;
}
/* Match messageCardSpacing on Paseo's own web rows, including the first
   prompt. Only the bubble may grow into the gutter, never the chat column. */
@media (any-pointer: coarse) {
  ${chat} {
    --inline-review-after-turn: -9px;
    --inline-review-tool-footer: 14px;
  }
  ${card} {
    --inline-review-margin: -8px;
    --inline-review-padding: 12px !important;
    --inline-review-before-work: -5px;
    align-self: flex-end !important;
    margin-inline: var(--inline-review-margin) !important;
    max-width: calc(100% - 2 * var(--inline-review-margin)) !important;
  }
  /* Keep the gap on the incoming footer. Prepending older turns must
     not shrink the prompt the reader is already looking at. */
  ${chat} ${beforePrompt} > [data-testid="turn-footer"] {
    margin-bottom: var(--inline-review-after-turn) !important;
  }
  ${chat} :has(+ * > * > :is([data-testid="turn-summary"], ${tool})) > * > ${prompt} {
    margin-bottom: var(--inline-review-before-work) !important;
  }
  /* Both sides of these gaps belong to Paseo. Adjust the footer only
     where an adjacent plugin row confirms the expected stream layout. */
  ${chat} ${pluginRow}:has(+ * > * > ${tool}) > [data-testid="turn-footer"] {
    margin-bottom: var(--inline-review-after-turn) !important;
  }
  ${chat} ${pluginRow} + ${messageRow} > :has(> ${tool}) + [data-testid="turn-footer"] {
    margin-top: var(--inline-review-tool-footer) !important;
  }
}
@media (any-pointer: coarse) and (width < 600px) {
  ${chat} {
    --inline-review-after-turn: -17px;
    --inline-review-tool-footer: 7px;
  }
  ${card} {
    --inline-review-margin: -4px;
    --inline-review-padding: 8px !important;
    /* Leave 10px for the 8px of the copy target below the bubble. */
    --inline-review-before-work: -6px;
  }
  ${card} ${images} {
    gap: 6px !important;
  }
}
@media (hover: none), (pointer: coarse) {
  ${footer} {
    opacity: 1 !important;
    pointer-events: auto !important;
    margin-top: 13px !important;
  }
  /* Match the reply's 18px control within a 44px touch target. Shift
     its hit area one pixel inwards to clear the five-pixel border. */
  ${footer} [role="button"] {
    min-width: 44px !important;
    min-height: 44px !important;
    margin: -13px 0 !important;
  }
  ${footer} [data-testid="user-message-timestamp"] + [role="button"] {
    margin-left: -14px !important;
  }
  ${footer} [role="button"]:last-child {
    margin-right: -12px !important;
    padding-left: 2px !important;
  }
}
${chat} ${beforeHiddenPhoto} > :only-child:has(> ${tool}) {
  margin-bottom: 8px !important;
}`;
}

function render(state: UserCardStyleState): void {
  if (state.style) state.style.textContent = stylesheet(state.colors);
}

/**
 * Keeps the baseline user-card skin independent of daemon ownership and DOM
 * timing. Every installed bundle shares one stylesheet in the Paseo window;
 * the observer-based pass only adds image, Markdown, and sizing refinements.
 */
export function retainUserCardStyles(
  label: string,
  host = globalThis as UserCardStyleHost,
): symbol {
  const owner = Symbol("inline-review-user-card-styles");
  const state = stateFor(host);
  state.owners.add(owner);
  const document = host.document;
  if (!document?.head) return owner;
  if (state.document !== document || !state.style?.parentElement) {
    state.style?.remove();
    state.colors = { label };
    const style = document.createElement("style");
    style.dataset.inlineReviewUserCardStyles = "1";
    state.document = document;
    state.style = style;
    render(state);
    document.head.appendChild(style);
  }
  return owner;
}

export function updateUserCardStyles(
  colors: UserCardStyleColors,
  host = globalThis as UserCardStyleHost,
): void {
  const state = stateFor(host);
  state.colors = { ...state.colors, ...colors };
  render(state);
}

export function releaseUserCardStyles(
  owner: symbol,
  host = globalThis as UserCardStyleHost,
): void {
  const state = stateFor(host);
  if (!state.owners.delete(owner) || state.owners.size > 0) return;
  state.style?.remove();
  state.style = null;
  state.document = null;
}

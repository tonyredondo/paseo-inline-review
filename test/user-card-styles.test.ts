import assert from "node:assert/strict";
import { test } from "node:test";

import {
  releaseUserCardStyles,
  retainUserCardStyles,
  updateUserCardStyles,
} from "../client/user-card-styles.ts";

type FakeStyle = {
  dataset: Record<string, string>;
  parentElement: FakeHead | null;
  textContent: string;
  remove(): void;
};

type FakeHead = {
  children: FakeStyle[];
  appendChild(style: FakeStyle): void;
};

function fakeDocument() {
  const head: FakeHead = {
    children: [],
    appendChild(style) {
      style.parentElement = this;
      this.children.push(style);
    },
  };
  return {
    head,
    createElement(): FakeStyle {
      return {
        dataset: {},
        parentElement: null,
        textContent: "",
        remove() {
          const index = head.children.indexOf(this);
          if (index >= 0) head.children.splice(index, 1);
          this.parentElement = null;
        },
      };
    },
  };
}

test("grouped photos leave no host gutters and tighten only the tool before a hidden row", () => {
  const document = fakeDocument();
  const host = { document };
  const owner = retainUserCardStyles("You", host);
  try {
    const css = document.head.children[0].textContent;
    const rule = (selector: string) =>
      css.split(`[data-testid="agent-chat-scroll"] ${selector} {`)[1]?.split("}")[0].trim() ?? "";
    const marker = '> :only-child > :only-child > [data-testid="inline-review-gallery-continuation"]:only-child';
    const hidden = rule(`div:has(${marker})`);
    assert.match(hidden, /margin-bottom: 0 !important/, "live messages have an outer margin");
    assert.match(hidden, /padding-bottom: 0 !important/, "expanded turns have inner padding");
    assert.doesNotMatch(hidden, /display:|height:/, "the host still measures each source");

    const row = ":where([data-message-id])";
    const tools = ':is([data-testid="tool-call-badge"], [data-testid="tool-call-group"])';
    const before = rule(`${row}:has(+ ${row} > :only-child ${marker}) > :only-child:has(> ${tools})`);
    assert.equal(before, "margin-bottom: 8px !important;");
  } finally { releaseUserCardStyles(owner, host); }
});

test("a peer continuation removes only its own host gutter until the last stylesheet releases", () => {
  const document = fakeDocument();
  const host = { document };
  const owner = retainUserCardStyles("You", host);
  try {
    assert.match(document.head.children[0].textContent,
      /agent-chat-scroll"\] div:has\(> :only-child > :only-child > \[data-testid="inline-review-peer-continuation"\]:only-child\) \{[^}]*margin-bottom: 0 !important/);
  } finally { releaseUserCardStyles(owner, host); }
  assert.equal(document.head.children.length, 0);
});

test("the native picker and gallery stay on one row with a full touch target", () => {
  const document = fakeDocument();
  const host = { document };
  const owner = retainUserCardStyles("Tú", host);
  try {
    const css = document.head.children[0].textContent;
    assert.match(css, /:has\(> \[data-inline-review-gallery="1"\]\)\s*\{[^}]*flex-wrap: nowrap/);
    assert.match(css, /\[data-testid="attachment-line"\]\s*\{[^}]*align-self: center/);
    assert.match(css, /\[data-inline-review-gallery="1"\]\s*\{[^}]*min-height: 44px/);
    assert.match(css, /\[data-inline-review-gallery="1"\]:focus-visible\s*\{[^}]*outline-offset: -2px/);
    assert.match(css, /:has\(> \[data-testid="user-message"\] \[data-inline-review-gallery="1"\]\)\s*\{[^}]*container: inline-review-attachments \/ inline-size/);
    assert.match(css, /@container inline-review-attachments \(max-width: 432px\)[\s\S]*attachment-summary"\][^}]*display: none/);
    assert.match(css, /@container inline-review-attachments \(max-width: 312px\)[\s\S]*attachment-summary"\]\s*\{[^}]*gap: 4px/);
    assert.match(css, /attachment-summary"\] > \[dir="auto"\]\s*\{[^}]*font-size: 12px/);
    assert.match(css, /:not\(:has\(\[data-message-text="true"\]\)\)[^{]*user-message-trailing-row[^}]*margin-top: 0/);
  } finally { releaseUserCardStyles(owner, host); }
});

test("touch prompts expand within the host row while the copy control keeps its inset", () => {
  const document = fakeDocument();
  const host = { document };
  const owner = retainUserCardStyles("You", host);
  try {
    const css = document.head.children[0].textContent;
    const touch = css.slice(css.indexOf("@media (any-pointer: coarse)"));
    assert.match(touch, /--inline-review-margin: -8px/);
    assert.match(touch, /--inline-review-padding: 12px/);
    assert.match(touch, /align-self: flex-end !important/);
    assert.match(touch, /margin-inline: var\(--inline-review-margin\) !important/);
    assert.match(touch, /max-width: calc\(100% - 2 \* var\(--inline-review-margin\)\)/);
    assert.match(touch, /width < 600px[\s\S]*--inline-review-margin: -4px/);
    assert.match(touch, /--inline-review-padding: 8px/);
    assert.match(touch, /data-inline-review-user-images="1"\]\s*\{[^}]*gap: 6px !important/);
    assert.match(css, /margin: 6px calc\(12px - var\(--inline-review-padding\)\) 0 0/);
  } finally { releaseUserCardStyles(owner, host); }
});

test("touch tool rows tighten only the edge of a footer next to an inline review row", () => {
  const document = fakeDocument();
  const host = { document };
  const owner = retainUserCardStyles("You", host);
  try {
    const css = document.head.children[0].textContent;
    const touch = css.slice(css.indexOf("@media (any-pointer: coarse)"));
    assert.match(touch, /inline-review-root"[^{}]*:has\(\+ [^{}]*tool-call-badge"[^{}]*> \[data-testid="turn-footer"\] \{\s*margin-bottom: var\(--inline-review-after-turn\)/);
    assert.match(touch, /inline-review-agent-message"[^{}]*\+ :where\(\[data-message-id\]\) > [^{}]*tool-call-group"[^{}]*\+ \[data-testid="turn-footer"\] \{\s*margin-top: var\(--inline-review-tool-footer\)/);
    assert.match(touch, /--inline-review-tool-footer: 14px/);
    assert.match(touch, /width < 600px[\s\S]*--inline-review-tool-footer: 7px/);
  } finally { releaseUserCardStyles(owner, host); }
});

test("only touch prompts adjacent to activity adjust their vertical margins", () => {
  const document = fakeDocument();
  const host = { document };
  const owner = retainUserCardStyles("You", host);
  try {
    const css = document.head.children[0].textContent;
    const touch = css.indexOf("@media (any-pointer: coarse)");
    assert.ok(touch > 0 && css.indexOf('[data-testid="turn-footer"]') > touch);
    assert.ok(css.indexOf('[data-testid="turn-summary"]') > touch);
    assert.ok(css.indexOf('[data-testid="tool-call-badge"]') > touch);
    // Prepending a page must not change the first visible prompt's height.
    assert.doesNotMatch(css, /turn-footer"[^{}]*user-message"[^{}]*\{\s*margin-top:/);
    const next = '+ :where([data-message-id]) > * > [data-testid="user-message"]';
    const sender = next + ' > * > * + * + [data-testid="user-message-trailing-row"]';
    const previous = ':has(' + next + '):not(:has(' + sender + ')) > [data-testid="turn-footer"]';
    assert.ok(css.slice(touch).replace(/\s+/g, " ").includes(
      previous + ' { margin-bottom: var(--inline-review-after-turn) !important;',
    ));
    assert.match(css, /:has\(\+ [^{]*turn-summary"[^{]*user-message"[^{}]*\{\s*margin-bottom:/);
    // The existing 44px copy button reaches 8px past the bubble.
    assert.match(css, /width < 600px[\s\S]*--inline-review-before-work: -6px/);
  } finally { releaseUserCardStyles(owner, host); }
});

test("user cards do not depend on timeline ownership or widening", () => {
  const document = fakeDocument();
  const host = { document };

  const first = retainUserCardStyles("Tú", host);
  assert.equal(document.head.children.length, 1);
  assert.match(document.head.children[0].textContent, /content: "Tú"/, "the first prompt precedes the first assistant card");
  assert.match(document.head.children[0].textContent, /\[data-testid="user-message"\]/);
  assert.match(document.head.children[0].textContent, /border-width:\s*1px 5px\s*!important/);
  assert.match(document.head.children[0].textContent, /width: fit-content !important/);
  assert.match(document.head.children[0].textContent, /margin-left: auto !important/);
  assert.match(document.head.children[0].textContent, /max-width: 100% !important/);
  assert.match(document.head.children[0].textContent, /background-color:.*!important/);

  const second = retainUserCardStyles("Tú", host);
  assert.equal(document.head.children.length, 1, "independent daemon bundles share one stylesheet");
  updateUserCardStyles({ label: "Tú", accent: "#8cc0ff", raised: "#192d45", border: "#345677", muted: "#aabbcc" }, host);
  const [style] = document.head.children;
  assert.match(style.textContent, /background-color: #192d45 !important/);
  assert.match(style.textContent, /user-backdrop="1"\]::before\s*\{\s*content: "Tú"/);
  assert.match(style.textContent, /color: #8cc0ff/);
  assert.match(style.textContent, /user-message-timestamp"\][^}]*color: #aabbcc !important/);
  assert.match(style.textContent, /user-message-timestamp"\]\s*\{[^}]*font-size: 12px !important/);
  assert.match(style.textContent, /user-message-trailing-row"\]\s*\{[^}]*gap: 8px !important/);
  assert.match(style.textContent, /@media \(hover: none\)[\s\S]*min-width: 44px !important;\s*min-height: 44px !important/);
  assert.match(style.textContent, /edge-fade-"\] stop\s*\{\s*stop-color: #192d45/);
  assert.match(style.textContent, /:has\(> :nth-last-child\(2\) \[data-message-text="true"\]\) > button:last-child \[dir="auto"\] \{[^}]*color: #aabbcc !important/);
  // An unqualified sibling after :has() invalidates unrelated rows when
  // the reader inserts a cell, even though its list isn't in the chat.
  assert.doesNotMatch(style.textContent, /\) \+ (?:\* >|button \[dir="auto"\])/);
  updateUserCardStyles({ label: "You" }, host);
  assert.match(style.textContent, /content: "You"/);
  assert.doesNotMatch(style.textContent, /Tú/);
  assert.equal(document.head.children.length, 1);

  releaseUserCardStyles(first, host);
  assert.equal(document.head.children.length, 1, "one daemon cannot remove another daemon's cards");
  releaseUserCardStyles(second, host);
  assert.equal(document.head.children.length, 0);
});

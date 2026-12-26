import assert from "node:assert/strict";
import { test } from "node:test";

import { clearMarkdownCache, compileMarkdown, markdownCacheDiagnostics } from "../client/markdown-compile.ts";
import { createStableReferenceDefinitions } from "../client/markdown-stream.ts";
import { buildReadingPlan } from "../client/reading-sections.ts";
import { codeHighlightWindow } from "../shared/code-window.ts";
import { extractRefDefs } from "../shared/markdown-parse.ts";

test("a compiled document tokenizes an identical paragraph line once", () => {
  clearMarkdownCache();
  const document = compileMarkdown("same **line**\n\nsame **line**");
  const first = document.inline("same **line**");
  const second = document.inline("same **line**");
  assert.equal(second, first);
});

test("completed markdown cache hits by identity and text and invalidates changed text", () => {
  clearMarkdownCache();
  const first = compileMarkdown("hello", undefined, "message-1");
  const second = compileMarkdown("hello", undefined, "message-1");
  const changed = compileMarkdown("hello changed", undefined, "message-1");
  assert.equal(second, first);
  assert.notEqual(changed, first);
  assert.equal(markdownCacheDiagnostics().hits, 1);
  assert.equal(markdownCacheDiagnostics().misses, 2);
});

test("a change to a reference label cannot reuse an old image destination", () => {
  clearMarkdownCache();
  const text = "![Device][device]";
  const render = (definition: string) => compileMarkdown(text, extractRefDefs(definition), "reply:0").inline(text);
  render("[device]: mode=small.jpg");
  assert.deepEqual(render("[device=mode]: small.jpg"), [{ type: "text", text }]);
});

test("Sections and Full share a single reference table and keep the parsed paragraphs", () => {
  clearMarkdownCache();
  const paragraphs = ["## First", ...Array.from({ length: 50 }, (_, i) => "See [ref" + i + "]."), "## Next", "Done"];
  const body = paragraphs.join("\n\n");
  const links = Array.from({ length: 500 }, (_, i) => "[ref" + i + "]: /" + "x".repeat(90) + i + ".md").join("\n");
  const stream = createStableReferenceDefinitions();
  const refs = stream.update(body + "\n\n" + links);
  let visits = 0;
  const iterate = refs[Symbol.iterator].bind(refs);
  refs[Symbol.iterator] = () => { visits++; return iterate(); };
  const plan = buildReadingPlan(paragraphs, refs, "answer", body);
  assert.ok(plan);
  const documents = paragraphs.map((text, i) => compileMarkdown(text, refs, "answer:" + i));
  assert.ok(visits <= 1, "visited the complete reference table " + visits + " times");
  assert.equal(markdownCacheDiagnostics().entries, paragraphs.length);
  assert.equal(markdownCacheDiagnostics().hits, paragraphs.length);
  assert.equal(documents[1].blocks, plan.rows[1].blocks);
  const updated = stream.update(body + "\n\n" + links + "\n[ref0]: /changed.md");
  const token = compileMarkdown(paragraphs[1], updated, "answer:1").inline(paragraphs[1])[1];
  assert.ok(token.type === "link" && token.url === "/changed.md");
});

test("evicting the last paragraph releases the table and a new mount counts it once", () => {
  clearMarkdownCache();
  const refs = createStableReferenceDefinitions().update("[x]: /" + "a".repeat(1024) + ".png");
  const mount = () => {
    compileMarkdown("[x]", refs, "first");
    compileMarkdown("[x]", refs, "second");
    return markdownCacheDiagnostics().cachedCharacters;
  };
  const charge = mount();
  assert.ok(charge > 1024 && charge < 2048);
  compileMarkdown("z".repeat(2_000_001), undefined, "giant");
  assert.equal(markdownCacheDiagnostics().cachedCharacters, 0);
  assert.equal(mount(), charge);
  clearMarkdownCache();
  assert.equal(mount(), charge);
});

test("editing a mutable reference map invalidates the previous destination", () => {
  const refs = new Map([["x", "/first.jpg"]]);
  const show = () => compileMarkdown("![x]", refs, "draft").inline("![x]")[0];
  const first = show();
  refs.set("x", "/second.jpg");
  const second = show();
  assert.ok(first.type === "image" && first.url === "/first.jpg");
  assert.ok(second.type === "image" && second.url === "/second.jpg");
});

test("completed markdown cache evicts by total character budget", () => {
  clearMarkdownCache();
  compileMarkdown("a".repeat(1_200_000), undefined, "large-a");
  compileMarkdown("b".repeat(1_200_000), undefined, "large-b");
  const diagnostics = markdownCacheDiagnostics();
  assert.ok(diagnostics.cachedCharacters <= 2_000_000);
  assert.equal(diagnostics.entries, 1);
});

test("collapsed code highlights only its visible prefix", () => {
  const code = Array.from({ length: 500 }, (_, index) => `line ${index}`).join("\n");
  const collapsed = codeHighlightWindow(code, false, 40);
  assert.equal(collapsed.collapsed, true);
  assert.equal(collapsed.visibleLines, 40);
  assert.equal(collapsed.code.split("\n").length, 40);
  const expanded = codeHighlightWindow(code, true, 40);
  assert.equal(expanded.collapsed, false);
  assert.equal(expanded.code, code);
});

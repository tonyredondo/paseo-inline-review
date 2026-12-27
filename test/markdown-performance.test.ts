import assert from "node:assert/strict";
import { test } from "node:test";

import { clearMarkdownCache, compileMarkdown, markdownCacheDiagnostics } from "../client/markdown-compile.ts";
import { createStableReferenceDefinitions } from "../client/markdown-stream.ts";
import { buildReadingPlan } from "../client/reading-sections.ts";
import { linkRuns } from "../client/link-targets.ts";
import { codeHighlightWindow } from "../shared/code-window.ts";
import { extractRefDefs, parseBlocks, parseInline } from "../shared/markdown-parse.ts";

test("a list consumes each marker once, including continued task items", t => {
  const first = "- [x] before";
  const exec = t.mock.method(RegExp.prototype, "exec");
  const [list, ordered] = parseBlocks(first + "\n  continued\n\n    next\n- end\n1. ordered\n2) next");
  exec.mock.restore();
  const matches = exec.mock.calls.filter(call => call.arguments[0] === first && call.result?.[0] === first);
  assert.equal(matches.length, 1);
  assert.ok(list.kind === "bullet");
  assert.deepEqual(list.items[0], {
    level: 0, task: true, checked: true, spans: [{ type: "text", text: "before\ncontinued\n\n  next" }],
  });
  assert.ok(ordered.kind === "ordered");
  assert.deepEqual(ordered.items.map(item => item.marker), ["1", "2"]);
});

test("ordinary links, images and mail can alternate inside nested formatting", () => {
  const label = { type: "text", text: "Manual" };
  const manual = { type: "link", text: label.text, url: "docs/guía.pdf", tokens: [label] };
  const link = "[Manual](docs/guía.pdf)";
  const cover = { type: "image", alt: "cover", url: "photo.png" };
  const space = { type: "text", text: " " };
  assert.deepEqual(parseInline(`**${link}** :rocket: \`a:b\``), [
    { type: "bold", text: link, tokens: [manual] }, { type: "text", text: " 🚀 " }, { type: "code", text: "a:b" },
  ]);
  assert.deepEqual(parseInline(`![cover](photo.png) ${link}`), [cover, space, manual]);
  assert.deepEqual(parseInline(`${link} ![cover](photo.png) x@example.org`), [
    manual, space, cover, space, { type: "link", text: "x@example.org", url: "mailto:x@example.org" },
  ]);
  assert.deepEqual(parseInline(link), [manual]);
});

test("punctuation next to a reference still gives each resolver the same file candidates", () => {
  const tokens = parseInline("a:b2.[tag]: a.md", new Map([["tag", "docs:a.md"]]));
  for (const root of ["/one", "/two"]) {
    const calls: string[] = [];
    const runs = linkRuns(tokens, value => {
      calls.push(value);
      return value === "a.md" ? { path: root + "/" + value } : null;
    });
    assert.deepEqual(calls, ["a:b2", "docs:a.md", "a.md"]);
    assert.deepEqual(runs.at(-1), { type: "link", text: "a.md", destination: { path: root + "/a.md" } });
  }
});

test("a compiled document tokenizes an identical paragraph line once", () => {
  clearMarkdownCache();
  const document = compileMarkdown("same **line**\n\nsame **line**");
  const first = document.inline("same **line**");
  const secondLine = document.inline("another *line*");
  const second = document.inline("same **line**");
  assert.equal(second, first);
  assert.equal(document.inline("another *line*"), secondLine);
  assert.notEqual(first, secondLine);
});

test("remounting the same completed rows skips rescanning their source", t => {
  clearMarkdownCache();
  const source = "Read the [manual][docs]. ".repeat(20);
  const refs = createStableReferenceDefinitions().update("[docs]: /old.md");
  const original = compileMarkdown(source, refs, "row");
  compileMarkdown("after", refs, "following");
  const inspect = t.mock.method(String.prototype, "charCodeAt");
  const restored = compileMarkdown(source, refs, "row");
  inspect.mock.restore();
  assert.equal(restored, original);
  assert.ok(inspect.mock.callCount() < source.length, "rescanned the entire row");
  const changed = source.replace("Read", "View");
  assert.notEqual(compileMarkdown(changed, refs, "row"), original);
  assert.equal(compileMarkdown(source, refs, "row"), original);
  assert.equal(markdownCacheDiagnostics().hits, 2);
});

test("a fast remount updates recency without retaining evicted or cleared documents", () => {
  clearMarkdownCache();
  const text = "a".repeat(700_000);
  const first = compileMarkdown(text, undefined, "first");
  const second = compileMarkdown(text, undefined, "second");
  assert.equal(compileMarkdown(text, undefined, "first"), first);
  compileMarkdown(text, undefined, "third");
  assert.equal(markdownCacheDiagnostics().entries, 2);
  assert.equal(compileMarkdown(text, undefined, "first"), first);
  assert.notEqual(compileMarkdown(text, undefined, "second"), second);
  clearMarkdownCache();
  assert.notEqual(compileMarkdown(text, undefined, "first"), first);
  clearMarkdownCache();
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

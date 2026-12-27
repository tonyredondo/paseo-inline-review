import assert from "node:assert/strict";
import { test } from "node:test";
import { parseBlocks, parseInline, classifyLocalFileLink, type Block, type InlineToken } from "../shared/markdown-parse.ts";
import { looksLikeSentReview } from "../shared/review.ts";
import * as syntax from "../shared/syntax.ts";

function first(blocks: Block[]): Block {
  assert.ok(blocks.length > 0, "expected at least one block");
  return blocks[0];
}

function kinds(blocks: Block[]): string[] {
  return blocks.map((block) => block.kind);
}

function inlineTypes(tokens: InlineToken[]): string[] {
  return tokens.map((token) => token.type);
}

test("Windows Markdown keeps the same headings, lists, quotes, code and footnotes as LF", () => {
  const text = "## Heading\n\n- One\n- Two\n\n> Details\n\n```ts\nfirst\nsecond\n```\n\n[^f]: Footnote\n";
  const windows = text.replaceAll("\n", "\r\n");
  assert.deepEqual(parseBlocks(windows), parseBlocks(text));
  assert.deepEqual(kinds(parseBlocks(windows)), ["heading", "bullet", "quote", "code", "footnote"]);
  assert.equal(extractRefDefs(windows).has("^f"), false);
});

test("headings levels 1-6", () => {
  const blocks = parseBlocks("# Title\n## Sub\n### Sub sub\n#### Deep\n##### Deeper\n###### Deepest");
  assert.deepEqual(kinds(blocks), ["heading", "heading", "heading", "heading", "heading", "heading"]);
  assert.ok(blocks.every((block) => block.kind === "heading"));
  assert.deepEqual(blocks.map((block) => (block.kind === "heading" ? block.level : 0)), [1, 2, 3, 4, 5, 6]);
});

test("fenced code block consumes language tag", () => {
  const blocks = parseBlocks("```ts\nconst a = 1;\n```\n");
  const block = first(blocks);
  if (block.kind !== "code") throw new Error("expected code");
  assert.equal(block.text, "const a = 1;");
});

test("4-backtick fence contains 3-backtick fences (CommonMark)", () => {
  const blocks = parseBlocks(
    "````markdown\nintro\n```bash\ndu -sh /tmp\n```\nmore text\n````\nafter\n",
  );
  const block = first(blocks);
  if (block.kind !== "code") throw new Error("expected code");
  assert.equal(block.text, "intro\n```bash\ndu -sh /tmp\n```\nmore text");
  const next = blocks[1];
  assert.equal(next.kind, "p");
});

test("unclosed fence while streaming consumes to the end", () => {
  const blocks = parseBlocks("```\npartial code without close");
  const block = first(blocks);
  if (block.kind !== "code") throw new Error("expected code");
  assert.equal(block.text, "partial code without close");
});

test("bullet lists: multiple items, nesting, and tabs as two spaces", () => {
  const blocks = parseBlocks("- a\n- b\n  - nested\n\t- tabbed");
  const block = first(blocks);
  if (block.kind !== "bullet") throw new Error("expected bullet");
  assert.deepEqual(
    block.items.map((item) => [item.level, item.spans[0].type === "text" ? item.spans[0].text : ""]),
    [
      [0, "a"],
      [0, "b"],
      [1, "nested"],
      [1, "tabbed"],
    ],
  );
});

test("task list items keep checked state", () => {
  const blocks = parseBlocks("- [ ] to do\n- [x] done\n- [X] also done");
  const block = first(blocks);
  if (block.kind !== "bullet") throw new Error("expected bullet");
  assert.deepEqual(
    block.items.map((item) => [item.task, item.checked]),
    [
      [true, false],
      [true, true],
      [true, true],
    ],
  );
  assert.ok(block.items[0].spans[0].type === "text" && block.items[0].spans[0].text === "to do");
});

test("ordered list keeps markers", () => {
  const blocks = parseBlocks("1. one\n2) two\n10. ten");
  const block = first(blocks);
  if (block.kind !== "ordered") throw new Error("expected ordered");
  assert.deepEqual(
    block.items.map((item) => item.marker),
    ["1", "2", "10"],
  );
});

test("multi-line quote merges into one block", () => {
  const blocks = parseBlocks("> line one\n> line two");
  const block = first(blocks);
  if (block.kind !== "quote") throw new Error("expected quote");
  assert.equal(block.text, "line one\nline two");
});

test("GFM table with alignment and short rows", () => {
  const blocks = parseBlocks(
    "| Name | Qty | Notes |\n| :--- | ---: | :---: |\n| alpha | 1 | first |\n| beta | | |",
  );
  const block = first(blocks);
  if (block.kind !== "table") throw new Error("expected table");
  assert.deepEqual(block.header.map((cell) => cell.text), ["Name", "Qty", "Notes"]);
  assert.deepEqual(
    block.header.map((cell) => cell.align),
    ["left", "right", "center"],
  );
  assert.equal(block.rows.length, 2);
  assert.equal(block.rows[0][2].text, "first");
  assert.deepEqual(block.rows[1].map((cell) => cell.text), ["beta", "", ""]);
  assert.equal(block.rows[1][2].align, "center");
});

test("table row missing cells pads with empty aligned cells", () => {
  const blocks = parseBlocks("| A | B | C |\n| --- | --- | --- |\n| only |");
  const block = first(blocks);
  if (block.kind !== "table") throw new Error("expected table");
  assert.equal(block.rows[0].length, 3);
  assert.equal(block.rows[0][1].text, "");
});

test("dashes under a paragraph make a setext heading; blank line keeps the hr", () => {
  assert.deepEqual(kinds(parseBlocks("above\n---\nbelow")), ["heading", "p"]);
  assert.deepEqual(kinds(parseBlocks("above\n\n---\n\nbelow")), ["p", "hr", "p"]);
});

test("asterisk and underscore rules are horizontal rules", () => {
  assert.equal(first(parseBlocks("***")).kind, "hr");
  assert.equal(first(parseBlocks("* * *")).kind, "hr");
  assert.equal(first(parseBlocks("___")).kind, "hr");
});

test("paragraphs merge consecutive plain lines and split on blank lines", () => {
  const blocks = parseBlocks("line one\nline two\n\nline three");
  assert.equal(blocks.length, 2);
  assert.ok(blocks[0].kind === "p" && blocks[0].lines.join(" ") === "line one line two");
  assert.ok(blocks[1].kind === "p");
});

test("paragraph stops at a following heading", () => {
  const blocks = parseBlocks("intro text\n## Heading");
  assert.deepEqual(kinds(blocks), ["p", "heading"]);
});

test("inline: bold, underscore bold, italic, code, strike, link, image, bare URL", () => {
  const tokens = parseInline("a **b** __c__ *d* `e` ~~f~~ [g](https://x) ![h](https://i.png) https://bare");
  assert.deepEqual(inlineTypes(tokens), [
    "text",
    "bold",
    "text",
    "bold",
    "text",
    "italic",
    "text",
    "code",
    "text",
    "strike",
    "text",
    "link",
    "text",
    "image",
    "text",
    "link",
  ]);
  const link = tokens.find((token) => token.type === "link");
  assert.ok(link && link.type === "link" && link.url === "https://x");
});

test("inline: unmatched markers stay plain text", () => {
  const tokens = parseInline("a ** b `c");
  assert.ok(tokens.every((token) => token.type === "text"));
  assert.equal(tokens.map((token) => (token.type === "text" ? token.text : "")).join(""), "a ** b `c");
});

test("inline: asterisks inside code are not styled", () => {
  const tokens = parseInline("`*not italic*`");
  assert.deepEqual(inlineTypes(tokens), ["code"]);
  assert.ok(tokens[0].type === "code" && tokens[0].text === "*not italic*");
});

test("table cells are inline-parsed", () => {
  const blocks = parseBlocks("| A | B |\n| --- | --- |\n| **bold** | plain |");
  const block = first(blocks);
  if (block.kind !== "table") throw new Error("expected table");
  assert.ok(block.rows[0][0].spans[0].type === "bold");
});

test("streaming table without separator line yet stays a paragraph", () => {
  const blocks = parseBlocks("| A | B |");
  assert.deepEqual(kinds(blocks), ["p"]);
});

test("plain table rows keep empty columns without scanning for code spans", t => {
  const scan = t.mock.method(String.prototype, "matchAll");
  const [table] = parseBlocks("A | B | C\n---|---|---\n||two||\n1||3\n|a|b|c|");
  scan.mock.restore();
  assert.equal(scan.mock.callCount(), 0);
  assert.equal(table.kind, "table");
  assert.deepEqual(table.rows.map(row => row.map(cell => cell.text)), [
    ["", "two", ""], ["1", "", "3"], ["a", "b", "c"],
  ]);
});

test("escaped pipes and inline code stay in the selected table column", () => {
  const blocks = parseBlocks("| A | B |\n| --- | --- |\n| `x|y` | plain |\n| x\\|y | z\\|\n| `open | next |");
  const block = first(blocks);
  if (block.kind !== "table") throw new Error("expected table");
  assert.deepEqual(block.rows.map(row => row.map(cell => cell.text)), [
    ["`x|y`", "plain"], ["x|y", "z|"], ["`open", "next"],
  ]);
  assert.deepEqual(block.rows[0][0].spans, [{ type: "code", text: "x|y" }]);
});

test("tables accept a single column and optional outer pipes without absorbing the next block", () => {
  const blocks = parseBlocks("| Host |\n| --- |\n| Alpha |\n\nHost | State\n:--- | ---:\nBeta | OK\n# Notes | Next");
  assert.deepEqual(kinds(blocks), ["table", "table", "heading"]);
  const [single, pair] = blocks;
  if (single.kind !== "table" || pair.kind !== "table") throw new Error("expected tables");
  assert.deepEqual(single.rows[0].map(cell => cell.text), ["Alpha"]);
  assert.deepEqual(pair.rows[0].map(cell => [cell.text, cell.align]), [["Beta", "left"], ["OK", "right"]]);
  assert.deepEqual(kinds(parseBlocks("A | B\n- | -\n1 | 2\n- next | item")), ["table", "bullet"]);
  assert.deepEqual(kinds(parseBlocks("a | b\n---")), ["heading"]);
  assert.deepEqual(kinds(parseBlocks("| A | B |\n| --- |")), ["p"]);
  assert.deepEqual(kinds(parseBlocks("x\\|y\n| --- |")), ["p"]);
});

test("a rule immediately following a table or pipe-prefixed text always advances the parser", () => {
  for (const rule of ["---", "***", "___"]) {
    for (const rows of ["", "\n| Alpha | OK |"]) {
      const source = `| Host | State |\n| --- | --- |${rows}\n${rule}\nDone`;
      assert.deepEqual(kinds(parseBlocks(source)), ["table", "hr", "p"]);
    }
  }
  assert.deepEqual(kinds(parseBlocks("| Heading\n___")), ["p", "hr"]);
});

test("paragraph line with pipe but no separator row stays a paragraph", () => {
  const blocks = parseBlocks("use | pipes | in prose");
  assert.deepEqual(kinds(blocks), ["p"]);
});

test("escaped characters never become inline styles", () => {
  const tokens = parseInline("\\*not italic\\* and \\*\\*not bold\\*\\* and \\`not code\\`");
  assert.ok(tokens.every((token) => token.type === "text"));
  assert.equal(tokens.map((token) => (token.type === "text" ? token.text : "")).join(""), "*not italic* and **not bold** and `not code`");
});

test("setext headings from === and --- underlines", () => {
  const blocks = parseBlocks("My title\n===\n\nother text\n---\ntrail");
  assert.deepEqual(kinds(blocks), ["heading", "heading", "p"]);
  assert.ok(blocks[0].kind === "heading" && blocks[0].level === 1);
  assert.ok(blocks[1].kind === "heading" && blocks[1].level === 2 && blocks[1].text === "other text");
});

test("lone dashes after a blank line are still an hr", () => {
  assert.deepEqual(kinds(parseBlocks("above\n\n---\n\nbelow")), ["p", "hr", "p"]);
});

test("angle autolinks become link tokens", () => {
  const tokens = parseInline("see <https://paseo.sh/docs> now");
  assert.deepEqual(inlineTypes(tokens), ["text", "link", "text"]);
  const link = tokens.find((token) => token.type === "link");
  assert.ok(link && link.type === "link" && link.url === "https://paseo.sh/docs");
});

test("link titles are ignored but the link survives", () => {
  const tokens = parseInline('[docs](https://paseo.sh "the docs")');
  assert.deepEqual(inlineTypes(tokens), ["link"]);
  assert.ok(tokens[0].type === "link" && tokens[0].url === "https://paseo.sh" && tokens[0].text === "docs");
});

test("nested quotes render as stacked depth levels", () => {
  const blocks = parseBlocks("> outer\n>> inner");
  if (blocks[0].kind !== "quote" || blocks[0].depth !== 1) throw new Error("expected outer quote");
  assert.equal(blocks[0].text, "outer");
  if (blocks[1].kind !== "quote" || blocks[1].depth !== 2) throw new Error("expected nested quote");
  assert.equal(blocks[1].text, "inner");
});

test("wrapped bullet lines stay inside the item", () => {
  const blocks = parseBlocks("- first item that wraps\n  over two lines");
  const block = first(blocks);
  if (block.kind !== "bullet") throw new Error("expected bullet");
  assert.equal(block.items.length, 1);
  const joined = block.items[0].spans.map((token) => (token.type === "text" ? token.text : "")).join("");
  assert.ok(joined.includes("over two lines"));
});

test("indented continuation after a blank line belongs to the list item", () => {
  const blocks = parseBlocks("- item\n\n  continued paragraph of the same item\n\nnext paragraph");
  const block = first(blocks);
  if (block.kind !== "bullet") throw new Error("expected bullet");
  assert.equal(block.items.length, 1);
  const joined = block.items[0].spans.map((token) => (token.type === "text" ? token.text : "")).join("");
  assert.ok(joined.includes("continued paragraph"));
  const last = blocks[blocks.length - 1];
  assert.ok(last.kind === "p" && last.lines[0] === "next paragraph");
});

test("indented code blocks after a blank line render as code", () => {
  const blocks = parseBlocks("text\n\n    const a = 1;\n    const b = 2;\n\nafter");
  assert.deepEqual(kinds(blocks), ["p", "code", "p"]);
  const block = blocks[1];
  if (block.kind !== "code") throw new Error("expected code");
  assert.equal(block.text, "const a = 1;\nconst b = 2;");
});

test("indented code cannot interrupt a paragraph", () => {
  const blocks = parseBlocks("paragraph start\n    still paragraph\n\n    code");
  assert.deepEqual(kinds(blocks), ["p", "code"]);
});

// --- syntax highlighting -----------------------------------------------------

import { highlightCode, normalizeLanguage } from "../shared/syntax.ts";

function tokenTypesPerLine(lines: { type: string; text: string }[][], lineIndex: number): string[] {
  return lines[lineIndex].map((token) => token.type);
}

test("highlightCode: keywords, strings, comments, numbers, functions", () => {
  const lines = highlightCode("const x = 1; // hi\nfunction foo() { return 'a' }", "ts");
  assert.deepEqual(tokenTypesPerLine(lines, 0), ["keyword", "plain", "number", "plain", "comment"]);
  assert.deepEqual(tokenTypesPerLine(lines, 1), ["keyword", "plain", "function", "plain", "keyword", "plain", "string", "plain"]);
  const joined = lines[1].map((token) => token.text).join("");
  assert.equal(joined, "function foo() { return 'a' }");
});

test("Python triple-quoted strings keep embedded quotes and blank lines inside the string", () => {
  for (const quotes of ['"""', "'''"]) {
    const code = [quotes + "Say " + quotes[0] + "return True" + quotes[0], "", "end" + quotes, "return True"];
    const tokens = highlightCode(code.join("\n"), "py");
    assert.deepEqual(tokens[0], [{ type: "string", text: code[0] }]);
    assert.deepEqual(tokens[1], []);
    assert.deepEqual(tokens[2], [{ type: "string", text: code[2] }]);
    assert.equal(tokens[3][0].type, "keyword");
  }
});

test("highlightCode: diff gets line colors", () => {
  const lines = highlightCode("+ added\n- removed\n@@ meta", "diff");
  assert.deepEqual(tokenTypesPerLine(lines, 0), ["added"]);
  assert.deepEqual(tokenTypesPerLine(lines, 1), ["removed"]);
  assert.deepEqual(tokenTypesPerLine(lines, 2), ["meta"]);
});

test("highlightCode: block comments span lines", () => {
  const lines = highlightCode("/* start\nstill comment\n*/ code", "js");
  assert.equal(lines[0][0].type, "comment");
  assert.equal(lines[1][0].type, "comment");
  assert.ok(lines[2].some((token) => token.type === "plain"));
});

test("highlightCode: unknown languages render plain", () => {
  const lines = highlightCode("anything here", "cobol");
  assert.deepEqual(tokenTypesPerLine(lines, 0), ["plain"]);
});

test("normalizeLanguage maps aliases", () => {
  assert.equal(normalizeLanguage("TypeScript"), "js");
  assert.equal(normalizeLanguage("c#"), "cs");
  assert.equal(normalizeLanguage("py"), "python");
  assert.equal(normalizeLanguage("golang"), "go");
  assert.equal(normalizeLanguage("rs"), "rust");
});

// --- references, <br>, emoji --------------------------------------------------

import { extractRefDefs } from "../shared/markdown-parse.ts";

test("reference definitions are extracted and skipped from blocks", () => {
  const text = "text [link][repo] more\n\n[repo]: https://github.com/getpaseo\n";
  const refs = extractRefDefs(text);
  assert.equal(refs.get("repo"), "https://github.com/getpaseo");
  const blocks = parseBlocks(text);
  // the definition line is not rendered
  assert.ok(!JSON.stringify(blocks).includes("github.com/getpaseo"));
});

test("resolved definitions following text or images do not expose the path as a second line", () => {
  for (const caption of ["See [notes]", "![Page][notes]"]) {
    const text = caption + "\n[notes]: </docs/meeting notes.jpg>\nAfter.";
    assert.equal(extractRefDefs(text).get("notes"), "/docs/meeting notes.jpg");
    assert.deepEqual(parseBlocks(text), [{ kind: "p", lines: [caption] }, { kind: "p", lines: ["After."] }]);
  }
});

test("parseInline resolves reference links when refs are provided", () => {
  const refs = new Map([["repo", "https://github.com/getpaseo"]]);
  const tokens = parseInline("see [repo] and [the repo][repo]", refs);
  const links = tokens.filter((token) => token.type === "link");
  assert.equal(links.length, 2);
  assert.ok(links.every((token) => token.type === "link" && token.url === "https://github.com/getpaseo"));
});

test("reference images retain their captions and resolve the complete file name", () => {
  const refs = extractRefDefs('[Shot]: <file:///My Files/shot (1).png> "Title"\n[detail]: /detail.jpg');
  assert.deepEqual(parseInline("![Mobile [v2]][SHOT]![detail][]![Shot]", refs), [
    { type: "image", alt: "Mobile [v2]", url: "file:///My Files/shot (1).png" },
    { type: "image", alt: "detail", url: "/detail.jpg" },
    { type: "image", alt: "Shot", url: "file:///My Files/shot (1).png" },
  ]);
  for (const raw of ["![Shot][missing]", "![Shot](partial", "![missing]", "![Shot][partial"]) {
    const tokens = parseInline(raw, refs);
    assert.ok(tokens.every(token => token.type === "text"));
    assert.equal(tokens.map(token => "text" in token ? token.text : "").join(""), raw);
  }
  assert.ok(!parseInline("\\![Shot]", refs).some(token => token.type === "image"));
});

test("linked photo references distinguish the thumbnail file from its destination", () => {
  const refs = extractRefDefs("[pic]: <thumb 1.jpg>\n[destination]: page.md");
  for (const text of ["[![Pic][pic]](page.md)", "[![Pic][]][destination]", "[![Pic]][destination]", "[![Pic](<thumb 1.jpg>)][destination]"]) {
    assert.deepEqual(parseInline(text, refs), [{ type: "image", alt: "Pic", url: "thumb 1.jpg", linkUrl: "page.md" }]);
  }
  for (const text of ["[![Pic][missing]][destination]", "[![Pic][pic]][unresolved]"]) {
    assert.deepEqual(parseInline(text, refs), [{ type: "text", text }]);
  }
});

test("parseInline without refs leaves shortcut brackets as text", () => {
  const tokens = parseInline("see [repo] now");
  assert.ok(tokens.every((token) => token.type !== "link"));
});

test("<br> becomes a break token", () => {
  const tokens = parseInline("one <br> two");
  assert.deepEqual(inlineTypes(tokens), ["text", "break", "text"]);
});

test("tool and document shortcodes render a single emoji and unknown names stay literal", () => {
  assert.deepEqual(parseInline(":wrench: :hammer: :memo: :book: :constructor:"), [
    { type: "text", text: "🔧 🔨 📝 📖 :constructor:" },
  ]);
});

test("unknown language names stay strings and do not build a language profile", () => {
  for (const language of ["constructor", "__proto__"]) {
    assert.equal(syntax.normalizeLanguage(language), language);
    assert.deepEqual(syntax.highlightCode("let x", language), [[{ type: "plain", text: "let x" }]]);
  }
});

test("backticks inside code spans keep punctuation and image examples literal", () => {
  assert.deepEqual(parseInline("```example `![a](x)` here```"), [{ type: "code", text: "example `![a](x)` here" }]);
  const table = first(parseBlocks("| Example | Text |\n| - | - |\n| ``x `|` y`` | OK |"));
  assert.equal(table.kind, "table");
  assert.deepEqual(table.rows[0][0].spans, [{ type: "code", text: "x `|` y" }]);
  assert.equal(table.rows[0][1].text, "OK");
});

test("emoji shortcodes convert outside code spans", () => {
  const tokens = parseInline("shipped :tada: with `:tada:` literal");
  const textToken = tokens[0];
  assert.ok(textToken.type === "text" && textToken.text.includes("\u{1F389}"));
  const codeToken = tokens.find((token) => token.type === "code");
  assert.ok(codeToken && codeToken.type === "code" && codeToken.text === ":tada:");
});

test("inline code inside bold renders nested", () => {
  const tokens = parseInline("**2. Alta — un `tracer.Start()` posterior sigue**");
  assert.deepEqual(inlineTypes(tokens), ["bold"]);
  const bold = tokens[0];
  assert.ok(bold.type === "bold");
  const kinds = bold.tokens.map((token) => token.type);
  assert.ok(kinds.includes("code"), "expected a code token inside bold");
  const code = bold.tokens.find((token) => token.type === "code");
  assert.ok(code && code.type === "code" && code.text === "tracer.Start()");
});

test("nested bold survives recursion", () => {
  const tokens = parseInline("**outer *inner* end**");
  assert.deepEqual(inlineTypes(tokens), ["bold"]);
  assert.ok(tokens[0].type === "bold" && tokens[0].tokens.some((token) => token.type === "italic"));
});

test("nested inline links resume the outer scan without allocating match iterators", t => {
  const scan = t.mock.method(String.prototype, "matchAll");
  const file = parseInline("**[one](a.md)** then `two` and *three*");
  const mail = parseInline("**a@b.co** and [two](f.md) _three_");
  scan.mock.restore();
  assert.equal(scan.mock.callCount(), 0);
  assert.deepEqual(inlineTypes(file), ["bold", "text", "code", "text", "italic"]);
  assert.deepEqual(inlineTypes(mail), ["bold", "text", "link", "text", "italic"]);
  for (const [outer, url] of [[file, "a.md"], [mail, "mailto:a@b.co"]] as const) {
    const first = outer[0];
    assert.equal(first.type, "bold");
    const inner = first.tokens[0];
    assert.equal(inner.type, "link");
    assert.equal(inner.url, url);
  }
});

test("link inside bold keeps its url", () => {
  const tokens = parseInline("**see [docs](https://paseo.sh)**");
  assert.ok(tokens[0].type === "bold");
  const link = tokens[0].tokens.find((token) => token.type === "link");
  assert.ok(link && link.type === "link" && link.url === "https://paseo.sh");
});

test("syntax: html tags, attributes and strings get color", () => {
  const tokens = syntax.highlightCode('<div class="a"><span>hi</span></div>', "html").flat();
  assert.ok(tokens.some((tk) => tk.type === "tag" && tk.text === "div"));
  assert.ok(tokens.some((tk) => tk.type === "type" && tk.text === "class"));
  assert.ok(tokens.some((tk) => tk.type === "string" && tk.text.includes("a")));
});

test("syntax: css properties, selectors and numbers get color", () => {
  const tokens = syntax.highlightCode(".a { max-width: 40rem; }", "css").flat();
  assert.ok(tokens.some((tk) => tk.type === "function" && tk.text === "max-width"));
  assert.ok(tokens.some((tk) => tk.type === "type" && tk.text === "a"));
  assert.ok(tokens.some((tk) => tk.type === "number" && tk.text === "40rem"));
});

test("syntax: shell flags and json keys get color", () => {
  assert.ok(syntax.highlightCode("git diff --check", "sh").flat().some((tk) => tk.type === "meta" && tk.text === "--check"));
  assert.ok(syntax.highlightCode('{ "a": 1 }', "json").flat().some((tk) => tk.type === "type" && tk.text === "\"a\""));
});

test("syntax: go and java builtins, java family, constants", () => {
  assert.ok(syntax.highlightCode("items := make([]string, 0)", "go").flat().some((tk) => tk.type === "function" && tk.text === "make"));
  assert.ok(syntax.highlightCode("public final class Foo {}", "java").flat().some((tk) => tk.type === "keyword" && tk.text === "class"));
  assert.ok(syntax.highlightCode("int MAX = 1;", "java").flat().some((tk) => tk.type === "number" && tk.text === "MAX"));
  assert.ok(syntax.highlightCode("var xs = new List<int>();", "cs").flat().some((tk) => tk.type === "function" && tk.text === "List"));
});

// --- intraword underscore (CommonMark left/right-flanking rule) ---

test("snake_case_word does not italicize", () => {
  assert.ok(parseInline("snake_case_word stays").every((tk) => tk.type !== "italic" && tk.type !== "bold"));
});

test("trailing underscore emphasis stays plain (my_var_)", () => {
  assert.ok(parseInline("value my_var_ here").every((tk) => tk.type !== "italic" && tk.type !== "bold"));
});

test("standalone _italic_ still works", () => {
  const tokens = parseInline("use _italics_ here");
  assert.deepEqual(inlineTypes(tokens), ["text", "italic", "text"]);
});

test("leading underscore variable does not italicize (_private)", () => {
  assert.ok(parseInline("field _private_thing_ ok").every((tk) => tk.type !== "italic" && tk.type !== "bold"));
});

test("intraword double underscore stays plain (foo__bar__baz)", () => {
  assert.ok(parseInline("foo__bar__baz").every((tk) => tk.type !== "bold"));
  assert.ok(parseInline("foo__bar__baz").every((tk) => tk.type !== "italic"));
});

test("star emphasis works intraword (a*b*c)", () => {
  assert.deepEqual(inlineTypes(parseInline("a*b*c")), ["text", "italic", "text"]);
});

test("underscore emphasis at punctuation boundaries still works", () => {
  assert.deepEqual(inlineTypes(parseInline("(_note_)")), ["text", "italic", "text"]);
});

test("bold containing snake_case keeps underscores plain", () => {
  const tokens = parseInline("**see snake_case_word now**");
  assert.ok(tokens[0].type === "bold");
  assert.ok(tokens[0].tokens.every((tk) => tk.type !== "italic"));
});

// --- www autolinks ---

test("www urls autolink with https", () => {
  const tokens = parseInline("go to www.example.com now");
  assert.deepEqual(inlineTypes(tokens), ["text", "link", "text"]);
  const link = tokens.find((tk) => tk.type === "link");
  assert.ok(link && link.type === "link" && link.url === "https://www.example.com");
});

test("www urls with paths autolink", () => {
  const link = parseInline("see www.paseo.sh/docs for more").find((tk) => tk.type === "link");
  assert.ok(link && link.type === "link" && link.url === "https://www.paseo.sh/docs");
});

test("existing http urls do not double-match", () => {
  const tokens = parseInline("visit https://www.example.com now");
  assert.deepEqual(inlineTypes(tokens), ["text", "link", "text"]);
  const link = tokens.find((tk) => tk.type === "link");
  assert.ok(link && link.type === "link" && link.url === "https://www.example.com");
});

test("bare domains without www stay plain", () => {
  assert.deepEqual(inlineTypes(parseInline("file example.com here")), ["text"]);
});

// --- hard line breaks ---

test("paragraph lines render as separate lines (hard-break design)", () => {
  const blocks = parseBlocks("trailing two spaces  \nnext line");
  assert.equal(blocks[0].kind, "p");
  assert.ok(blocks[0].kind === "p" && blocks[0].lines.length === 2);
  assert.equal(blocks[0].kind === "p" ? blocks[0].lines[0].trimEnd() : "", "trailing two spaces");
});

test("br tag still produces a break token", () => {
  assert.deepEqual(inlineTypes(parseInline("one<br>two")), ["text", "break", "text"]);
});

// --- GitHub alerts ---

test("alert block parses [!NOTE] quotes", () => {
  const blocks = parseBlocks("> [!NOTE]\n> Useful information.");
  assert.deepEqual(kinds(blocks), ["alert"]);
  const alert = blocks[0];
  assert.ok(alert.kind === "alert" && alert.alertType === "note");
  assert.ok(alert.kind === "alert" && alert.lines.join(" ").includes("Useful information."));
});

test("all five alert types parse case-insensitively", () => {
  for (const [marker, expected] of [
    ["[!TIP]", "tip"],
    ["[!IMPORTANT]", "important"],
    ["[!WARNING]", "warning"],
    ["[!CAUTION]", "caution"],
    ["[!note]", "note"],
  ] as const) {
    const blocks = parseBlocks(`> ${marker}\n> body`);
    assert.equal(blocks[0].kind, "alert");
    assert.ok(blocks[0].kind === "alert" && blocks[0].alertType === expected);
  }
});

test("alert with same-line content keeps it", () => {
  const blocks = parseBlocks("> [!WARNING] be careful here");
  assert.ok(blocks[0].kind === "alert");
  assert.ok(blocks[0].kind === "alert" && blocks[0].lines[0] === "be careful here");
});

test("alert keeps multi-line content", () => {
  const blocks = parseBlocks("> [!TIP]\n> first line\n> second line");
  assert.ok(blocks[0].kind === "alert");
  assert.ok(blocks[0].kind === "alert" && blocks[0].lines.join(" ") === "first line second line");
});

test("regular quotes without markers stay quotes", () => {
  assert.deepEqual(kinds(parseBlocks("> just a quote")), ["quote"]);
  assert.deepEqual(kinds(parseBlocks("> [!NOTREAL] nope")), ["quote"]);
});

// --- details/summary collapsible sections ---

test("details parses summary and body", () => {
  const blocks = parseBlocks("<details>\n<summary>More info</summary>\nBody paragraph.\n</details>");
  assert.deepEqual(kinds(blocks), ["details"]);
  const det = blocks[0];
  assert.ok(det.kind === "details");
  assert.ok(det.kind === "details" && det.summary === "More info");
  assert.ok(det.kind === "details" && det.lines.join("\n").includes("Body paragraph."));
});

test("compact details keep their summary, body and the text on both sides", () => {
  assert.deepEqual(parseBlocks("Before\n<details open><summary>Checks</summary>Passed</details>\nAfter"), [
    { kind: "p", lines: ["Before"] },
    { kind: "details", summary: "Checks", lines: ["Passed"] },
    { kind: "p", lines: ["After"] },
  ]);
});

test("a nested summary and literal details tags in a code sample stay inside their parent", () => {
  const body = [
    "<details>", "<summary>Inner</summary>", "Nested", "</details>",
    "", "```html", "<summary>Example</summary>", "</details>", "```", "", "More",
  ];
  assert.deepEqual(parseBlocks(["<details>", "<summary>Outer</summary>", ...body, "</details>"].join("\n")),
    [{ kind: "details", summary: "Outer", lines: body }]);
});

test("details body renders nested markdown blocks (code fence)", () => {
  const blocks = parseBlocks("<details>\n<summary>Code</summary>\n\n```go\nx := 1\n```\n\n</details>");
  assert.ok(blocks[0].kind === "details");
  assert.ok(blocks[0].kind === "details" && blocks[0].lines.join("\n").includes("```go"));
});

test("details without summary keeps body with empty summary", () => {
  const blocks = parseBlocks("<details>\nbody only\n</details>");
  assert.ok(blocks[0].kind === "details");
  assert.ok(blocks[0].kind === "details" && blocks[0].summary === "" && blocks[0].lines.join("\n") === "body only");
});

test("content before details is unaffected", () => {
  const blocks = parseBlocks("before\n\n<details>\n<summary>s</summary>\ninside\n</details>\n\nafter");
  assert.deepEqual(kinds(blocks), ["p", "details", "p"]);
});

test("unclosed details consumes to end", () => {
  const blocks = parseBlocks("<details>\n<summary>s</summary>\nnever closed");
  assert.deepEqual(kinds(blocks), ["details"]);
});

// --- rich content inside quotes (tables, fences, lists) ---

test("table inside a quote parses as nested markdown", () => {
  const blocks = parseBlocks("> | col a | col b |\n> | --- | --- |\n> | 1 | 2 |");
  assert.equal(blocks[0].kind, "quote");
  if (blocks[0].kind !== "quote") throw new Error("expected quote");
  assert.ok(blocks[0].text.includes("| 1 | 2 |"));
  const inner = parseBlocks(blocks[0].text);
  assert.deepEqual(kinds(inner), ["table"]);
});

test("fenced code inside a quote parses as code", () => {
  const blocks = parseBlocks("> ```go\n> x := 1\n> ```");
  if (blocks[0].kind !== "quote") throw new Error("expected quote");
  const inner = parseBlocks(blocks[0].text);
  assert.deepEqual(kinds(inner), ["code"]);
  assert.ok(inner[0].kind === "code" && inner[0].language === "go");
});

test("lists inside a quote parse as list blocks", () => {
  const blocks = parseBlocks("> - one\n> - two");
  if (blocks[0].kind !== "quote") throw new Error("expected quote");
  const inner = parseBlocks(blocks[0].text);
  assert.deepEqual(kinds(inner), ["bullet"]);
});

test("deep quotes still parse as separate depth blocks", () => {
  const blocks = parseBlocks("> outer\n>> inner");
  assert.ok(blocks[0].kind === "quote" && blocks[0].depth === 1);
  assert.ok(blocks[1].kind === "quote" && blocks[1].depth === 2);
});

// --- footnotes ---

test("inline footnote reference tokenizes", () => {
  const tokens = parseInline("as noted[^1] elsewhere");
  assert.deepEqual(inlineTypes(tokens), ["text", "footnoteRef", "text"]);
  const ref = tokens.find((tk) => tk.type === "footnoteRef");
  assert.ok(ref && ref.type === "footnoteRef" && ref.label === "1");
});

test("footnote definition parses with label and text", () => {
  const blocks = parseBlocks("[^1]: The source of this claim.");
  assert.deepEqual(kinds(blocks), ["footnote"]);
  const fn = blocks[0];
  assert.ok(fn.kind === "footnote");
  assert.ok(fn.kind === "footnote" && fn.label === "1" && fn.text === "The source of this claim.");
});

test("footnote definition keeps continuation lines", () => {
  const blocks = parseBlocks("[^note]: first part\n    second part");
  assert.ok(blocks[0].kind === "footnote");
  assert.ok(blocks[0].kind === "footnote" && blocks[0].text === "first part second part");
});

test("footnote label allows words and dashes", () => {
  const blocks = parseBlocks("[^my-source]: details here");
  assert.ok(blocks[0].kind === "footnote");
  assert.ok(blocks[0].kind === "footnote" && blocks[0].label === "my-source");
});

test("regular reference-style links are not footnote refs", () => {
  assert.deepEqual(inlineTypes(parseInline("[a link][ref]")), ["text"]);
  assert.deepEqual(inlineTypes(parseInline("[text]")), ["text"]);
  assert.ok(parseInline("[a link][ref]").every((tk) => tk.type !== "footnoteRef"));
});

test("footnote defs and paragraphs interleave", () => {
  const blocks = parseBlocks("body text[^1]\n\n[^1]: definition");
  assert.deepEqual(kinds(blocks), ["p", "footnote"]);
});

// --- new syntax families ---

test("syntax: swift keywords, types and builtins", () => {
  const tokens = syntax.highlightCode('class Foo { func greet() { print("hi") } }', "swift").flat();
  assert.ok(tokens.some((tk) => tk.type === "keyword" && tk.text === "func"));
  assert.ok(tokens.some((tk) => tk.type === "type" && tk.text === "Foo"));
  assert.ok(tokens.some((tk) => tk.type === "function" && tk.text === "print"));
});

test("syntax: php keywords and functions", () => {
  const tokens = syntax.highlightCode('function x(): string { return "a"; }', "php").flat();
  assert.ok(tokens.some((tk) => tk.type === "keyword" && tk.text === "function"));
  assert.ok(tokens.some((tk) => tk.type === "function" && tk.text === "x"));
  assert.ok(tokens.some((tk) => tk.type === "string" && tk.text.includes("a")));
});

test("syntax: dart keywords and types", () => {
  const tokens = syntax.highlightCode("void main() { final x = List<int>.filled(3, 0); }", "dart").flat();
  assert.ok(tokens.some((tk) => tk.type === "keyword" && tk.text === "final"));
  assert.ok(tokens.some((tk) => tk.type === "keyword" && tk.text === "List"));
  assert.ok(tokens.some((tk) => tk.type === "function" && tk.text === "main"));
});

test("syntax: toml and ini keys, comments, booleans", () => {
  assert.ok(syntax.highlightCode('key = "v"', "toml").flat().some((tk) => tk.type === "string"));
  assert.ok(syntax.highlightCode("flag = true", "toml").flat().some((tk) => tk.type === "keyword" && tk.text === "true"));
  assert.ok(syntax.highlightCode("; note\nkey=value", "ini").flat().some((tk) => tk.type === "comment" && tk.text.startsWith(";")));
});

test("syntax: dockerfile instructions and flags", () => {
  const tokens = syntax.highlightCode("FROM golang:1.22\nRUN go build .", "dockerfile").flat();
  assert.ok(tokens.some((tk) => tk.type === "keyword" && tk.text === "FROM"));
  assert.ok(tokens.some((tk) => tk.type === "keyword" && tk.text === "RUN"));
});

test("syntax: aliases resolve for new families", () => {
  for (const [alias, expected] of [["flutter", "dart"], ["containerfile", "dockerfile"], ["conf", "ini"], ["properties", "ini"]] as const) {
    assert.equal(syntax.normalizeLanguage(alias), expected);
  }
});

// --- rich alert bodies (markdown re-parsed like quotes) ---

test("alert body keeps line structure for nested markdown", () => {
  const blocks = parseBlocks("> [!NOTE]\n> - first\n> - second");
  assert.ok(blocks[0].kind === "alert");
  assert.ok(blocks[0].kind === "alert" && blocks[0].lines.join("\n") === "- first\n- second");
  const inner = parseBlocks(blocks[0].kind === "alert" ? blocks[0].lines.join("\n") : "");
  assert.deepEqual(kinds(inner), ["bullet"]);
});

test("alert body with code fence parses as code", () => {
  const blocks = parseBlocks("> [!TIP]\n> ```sh\n> npm test\n> ```");
  assert.ok(blocks[0].kind === "alert");
  const inner = parseBlocks(blocks[0].kind === "alert" ? blocks[0].lines.join("\n") : "");
  assert.deepEqual(kinds(inner), ["code"]);
});

test("alert body inline chips still parse", () => {
  const blocks = parseBlocks("> [!NOTE]\n> run `npm test` first");
  assert.ok(blocks[0].kind === "alert");
  const inner = parseInline(blocks[0].kind === "alert" ? blocks[0].lines.join("\n") : "");
  assert.ok(inner.some((tk) => tk.type === "code" && tk.text === "npm test"));
});

test("alert after other blocks stays isolated", () => {
  const blocks = parseBlocks("para\n\n> [!WARNING]\n> careful\n\ntail");
  assert.deepEqual(kinds(blocks), ["p", "alert", "p"]);
});

// --- email autolinks ---

test("emails autolink as mailto", () => {
  const tokens = parseInline("mail me at foo.bar@example.com now");
  assert.deepEqual(inlineTypes(tokens), ["text", "link", "text"]);
  const link = tokens.find((tk) => tk.type === "link");
  assert.ok(link && link.type === "link" && link.url === "mailto:foo.bar@example.com");
});

test("long identifiers never turn into a partial email link alongside real addresses", () => {
  const identifier = "a".repeat(8192);
  const email = "a".repeat(60) + "+log@example.test";
  const text = identifier + "@example.test and ";
  assert.deepEqual(parseInline(text + email), [
    { type: "text", text },
    { type: "link", text: email, url: "mailto:" + email },
  ]);
  assert.deepEqual(parseInline("![Preview](data:image/png;base64," + identifier), [
    { type: "text", text: "![Preview](data:image/png;base64," + identifier, literal: true },
  ]);
});

test("emails inside code spans stay code", () => {
  const tokens = parseInline("config `user@example.com` stays");
  assert.ok(tokens.some((tk) => tk.type === "code" && tk.text === "user@example.com"));
  assert.ok(tokens.every((tk) => tk.type !== "link"));
});

test("mentions without domain stay plain", () => {
  assert.ok(parseInline("ping @tony about it").every((tk) => tk.type !== "link"));
});

test("emails inside urls do not break url autolink", () => {
  const tokens = parseInline("see https://example.com/~user@mail.com/page");
  assert.deepEqual(inlineTypes(tokens), ["text", "link"]);
  const link = tokens.find((tk) => tk.type === "link");
  assert.ok(link && link.type === "link" && link.url.startsWith("https://"));
});

test("incomplete domains stay plain", () => {
  assert.ok(parseInline("write user@localhost").every((tk) => tk.type !== "link"));
});

// --- sent review detection (user_message transformer) ---

test("looksLikeSentReview detects formatted reviews with and without a note", () => {
  const review = "Review:\n\n[1] On: \"para one\"\nComment: fix this";
  assert.ok(looksLikeSentReview(review));
  assert.ok(looksLikeSentReview("here is my extra note\n\nReview:\n[1] On: \"x\"\nComment: y"));
  assert.ok(!looksLikeSentReview("regular user question about the code"));
  assert.ok(!looksLikeSentReview("Review:"));
});

// --- link support parity with the default renderer ---

test("links parse nested markdown in their text", () => {
  const tokens = parseInline("[**bold** and `code`](https://x.com)");
  const link = tokens.find((tk) => tk.type === "link");
  assert.ok(link && link.type === "link");
  assert.ok(link.type === "link" && link.tokens !== undefined && link.tokens.some((tk) => tk.type === "bold"));
  assert.ok(link.type === "link" && link.tokens!.some((tk) => tk.type === "code"));
});

test("bare urls strip trailing sentence punctuation", () => {
  const tokens = parseInline("visit https://example.com. next");
  const link = tokens.find((tk) => tk.type === "link");
  assert.ok(link && link.type === "link" && link.url === "https://example.com");
  assert.ok(tokens.some((tk) => tk.type === "text" && tk.text.startsWith(".")));
});

test("bare urls keep balanced parens but drop unbalanced ones", () => {
  const balanced = parseInline("docs at (https://en.wikipedia.org/wiki/Go_(programming)) done");
  const link = balanced.find((tk) => tk.type === "link");
  assert.ok(link && link.type === "link" && link.url === "https://en.wikipedia.org/wiki/Go_(programming)");
  const unbalanced = parseInline("a (https://example.com/x) b");
  const link2 = unbalanced.find((tk) => tk.type === "link");
  assert.ok(link2 && link2.type === "link" && link2.url === "https://example.com/x");
});

test("bare links retain paired parentheses before a long punctuation suffix", () => {
  const tail = ").".repeat(1024);
  for (const prefix of ["https://", "www."]) {
    const text = prefix + "example.test/guide_(mobile)";
    assert.deepEqual(parseInline(text + tail), [
      { type: "link", text, url: (prefix === "www." ? "https://" : "") + text },
      { type: "text", text: tail },
    ]);
  }
  const nested = "www.example.test/guide_(mobile_(1))";
  assert.deepEqual(parseInline("(" + nested + "),next"), [
    { type: "text", text: "(" },
    { type: "link", text: nested, url: "https://" + nested },
    { type: "text", text: "),next" },
  ]);
});

test("angle-bracket destinations work", () => {
  const link = parseInline("[text](<https://example.com/my page>)").find((tk) => tk.type === "link");
  assert.ok(link && link.type === "link" && link.url === "https://example.com/my page");
});

test("image inside a link parses as a clickable image", () => {
  const tokens = parseInline("[![img](https://i.png)](https://x.com)");
  assert.equal(tokens.length, 1);
  const image = tokens[0];
  assert.ok(image.type === "image" && image.linkUrl === "https://x.com" && image.url === "https://i.png");
});

test("images and links preserve whole destinations, optional titles and escaped punctuation", () => {
  const image = (url: string) => ({ type: "image", alt: "A", url });
  assert.deepEqual(parseInline('![A](</My photos/Blue (1).png> "After")'), [image("/My photos/Blue (1).png")]);
  assert.deepEqual(parseInline("![A](file:///Blue%20(1).png)![A](/Two(1(2)).jpg)"),
    [image("file:///Blue%20(1).png"), image("/Two(1(2)).jpg")]);
  assert.deepEqual(parseInline('[![A](/Blue\\(1\\).jpg "Before")](</My images/Full (1).jpg>)'),
    [{ ...image("/Blue(1).jpg"), linkUrl: "/My images/Full (1).jpg" }]);
  const [link] = parseInline("[code](src/module(1)/main.ts#L11)");
  assert.ok(link.type === "link" && link.url === "src/module(1)/main.ts#L11");
  assert.ok(!parseInline("![A](file:///Blue(1)").some(token => token.type === "image"));
});

test("local filenames with spaces survive combined thumbnail links, image queries and Markdown titles", () => {
  const image = (url: string) => ({ type: "image", alt: "Chart", url });
  assert.deepEqual(parseInline('[![Chart](img/my chart.png "Before")](docs/Report (QA).html "Open")'),
    [{ ...image("img/my chart.png"), linkUrl: "docs/Report (QA).html" }]);
  assert.deepEqual(parseInline('![Chart](img/blue (1).png "Wide chart")![Chart](img/Graph 2.png?raw=1#plot)'),
    [image("img/blue (1).png"), image("img/Graph 2.png?raw=1#plot")]);
  const refs = extractRefDefs("[chart]: img/Report 1.png?raw=true\n[doc]: docs/Guía de uso.md 'Title'");
  assert.deepEqual(parseInline("[![Chart][chart]][doc]", refs),
    [{ ...image("img/Report 1.png?raw=true"), linkUrl: "docs/Guía de uso.md" }]);
  const [link] = parseInline("[Doc](docs/Today's report.md)");
  assert.ok(link.type === "link" && link.url === "docs/Today's report.md");
  assert.ok(!parseInline('![Chart](img/draft (1).png "not finished').some(token => token.type === "image"));
});

test("Paseo assistant image outputs keep escaped closing parentheses and literal filename spaces", () => {
  assert.deepEqual(parseInline("![Image](file:///photos/Screen%20(2\\).png)"),
    [{ type: "image", alt: "Image", url: "file:///photos/Screen%20(2).png" }]);
  assert.deepEqual(parseInline("![Image](photos/Screen (2\\).png)"),
    [{ type: "image", alt: "Image", url: "photos/Screen (2).png" }]);
  assert.deepEqual(parseInline("![Image](photos/Phone screen.jpg)"),
    [{ type: "image", alt: "Image", url: "photos/Phone screen.jpg" }]);
  assert.deepEqual(parseInline("![Image](file:///photos/Screen%20(2\\).png)![B](/two.png)").map(token =>
    token.type === "image" ? token.url : null), ["file:///photos/Screen%20(2).png", "/two.png"]);
});

test("extensionless provider filenames can contain spaces and escaped closing parentheses", () => {
  for (const [source, expected] of [
    ["Fotos/Lago azul", "Fotos/Lago azul"],
    ["Imagen(2\\)", "Imagen(2)"],
    ["file:///tmp/Imagen%20(2\\)", "file:///tmp/Imagen%20(2)"],
    ["Fotos/Atardecer #2.png", "Fotos/Atardecer %232.png"],
  ]) {
    const [image] = parseInline("![Image](" + source + ")");
    assert.deepEqual(image, { type: "image", alt: "Image", url: expected });
  }
  for (const path of ["file:///tmp/partial(2", "file:///tmp/partial(2.png", "https://example.org/a b.png",
    "data:image/png;base64,abc def", "foo/.env secret", "javascript:image here"]) {
    assert.ok(!parseInline("![Image](" + path + ")").some(token => token.type === "image"), path);
  }
  assert.deepEqual(parseInline('![Image](photo "Title")'), [{ type: "image", alt: "Image", url: "photo" }]);
  assert.deepEqual(parseInline("![Image](photo (Title))"), [{ type: "image", alt: "Image", url: "photo" }]);
});

test("captions can contain brackets and whitespace around destinations does not hide a photo", () => {
  const expected = { type: "image", alt: "Build [iOS]", url: "/one.jpg" };
  for (const title of ["", " 'First'", ' "First"', " (First)"]) {
    assert.deepEqual(parseInline("![Build [iOS]]( /one.jpg" + title + " )"), [expected]);
  }
  assert.deepEqual(parseInline("[![Build [iOS]](/one.jpg)]( </Full size/one.jpg> 'Open' )"),
    [{ ...expected, linkUrl: "/Full size/one.jpg" }]);
  assert.deepEqual(parseInline("![A](/a.jpg)![B](/b.jpg)").map(token => token.type), ["image", "image"]);
});

test("escaped local destinations are decoded once, independently of the line fragment", () => {
  const root = { workspaceRoot: "/demo" };
  assert.equal(classifyLocalFileLink("photos/Blue%20Day.png", root)?.path, "/demo/photos/Blue Day.png");
  assert.equal(classifyLocalFileLink("./Planet%20%232.jpg", root)?.path, "/demo/Planet #2.jpg");
  assert.equal(classifyLocalFileLink("./Planet%2523.jpg", root)?.path, "/demo/Planet%23.jpg");
  assert.equal(classifyLocalFileLink("/photos/Blue%20Day.png")?.path, "/photos/Blue Day.png");
  assert.equal(classifyLocalFileLink("file:///photos/Blue%2520Day.png")?.path, "/photos/Blue%20Day.png");
  assert.equal(classifyLocalFileLink("photos/100%.png", root)?.path, "/demo/photos/100%.png");
  assert.deepEqual(classifyLocalFileLink("~/My%20Guide.md#L1-L4"),
    { path: "~/My Guide.md", lineStart: 1, lineEnd: 4 });
});

// --- local file link classifier ---

test("local file classifier: web urls and emails are never files", () => {
  assert.equal(classifyLocalFileLink("https://example.com/x.go"), null);
  assert.equal(classifyLocalFileLink("mailto:a@b.com"), null);
  assert.equal(classifyLocalFileLink("#anchor"), null);
  const options = { workspaceRoot: "/project" };
  for (const link of ["mailto:me@demo.zip", "https://example.org/a.bin", "ftp://example.org/a.pdf", "user@example.zip"]) {
    assert.equal(classifyLocalFileLink(link, options), null, link);
  }
});

test("local file classifier resolves links in documents at a volume root", () => {
  assert.equal(classifyLocalFileLink("guide.md", { workspaceRoot: "/" })?.path, "/guide.md");
  assert.equal(classifyLocalFileLink("guide.md", { workspaceRoot: "C:/" })?.path, "C:/guide.md");
});

test("links in home-relative previews stay relative to the daemon's home", () => {
  for (const workspaceRoot of ["~/manual/", "~\\manual\\"]) {
    const link = classifyLocalFileLink("./notes.md#L1-L2", { workspaceRoot });
    assert.deepEqual(link, { path: "~/manual/notes.md", lineStart: 1, lineEnd: 2 });
  }
  assert.equal(classifyLocalFileLink("logo.png", { workspaceRoot: "~/" })?.path, "~/logo.png");
  assert.equal(classifyLocalFileLink("notes.md", { workspaceRoot: "~other/" }), null);
});

test("local file classifier: file:// urls with and without line fragments", () => {
  const plain = classifyLocalFileLink("file:///Users/tony/x/main.go");
  assert.ok(plain && plain.path === "/Users/tony/x/main.go");
  const ranged = classifyLocalFileLink("file:///tmp/dd/x.go#L12-L20");
  assert.ok(ranged && ranged.path === "/tmp/dd/x.go" && ranged.lineStart === 12 && ranged.lineEnd === 20);
  const encoded = classifyLocalFileLink("file:///tmp/My%20Project/main.ts#L3");
  assert.ok(encoded && encoded.path === "/tmp/My Project/main.ts" && encoded.lineStart === 3);
});

test("local file classifier: absolute paths with vscode suffixes", () => {
  const colon = classifyLocalFileLink("/Users/tony/ddtrace/tracer/span.go:467");
  assert.ok(colon && colon.path === "/Users/tony/ddtrace/tracer/span.go" && colon.lineStart === 467);
  const range = classifyLocalFileLink("/x/main.go lines 10-20");
  assert.ok(range && range.path === "/x/main.go" && range.lineStart === 10 && range.lineEnd === 20);
});

test("local file classifier: home-relative and workspace-relative", () => {
  const home = classifyLocalFileLink("~/go/src/x/main.go");
  assert.ok(home && home.path === "~/go/src/x/main.go");
  const windowsHome = classifyLocalFileLink("~\\src\\main.cs");
  assert.ok(windowsHome && windowsHome.path === "~\\src\\main.cs");
  const relative = classifyLocalFileLink("ddtrace/tracer/span.go:23", {
    workspaceRoot: "/go/src/github.com/DataDog/dd-trace-go",
  });
  assert.ok(relative && relative.path === "/go/src/github.com/DataDog/dd-trace-go/ddtrace/tracer/span.go" && relative.lineStart === 23);
  const windowsRelative = classifyLocalFileLink("src\\main.cs:19", {
    workspaceRoot: "C:\\work\\project",
  });
  assert.ok(windowsRelative && windowsRelative.path === "C:/work/project/src/main.cs" && windowsRelative.lineStart === 19);
  // Non-source relative files do not resolve.
  assert.equal(classifyLocalFileLink("notes.txt.backup", { workspaceRoot: "/w" }), null);
  // Without a workspace root, relative paths stay unresolved.
  assert.equal(classifyLocalFileLink("main.go"), null);
});

test("local file classifier resolves relative Markdown images", () => {
  for (const image of ["diagram.png", "assets/photo.jpg", "images/flow.svg", "preview.webp"]) {
    const target = classifyLocalFileLink(image, { workspaceRoot: "/docs/report" });
    assert.equal(target?.path, `/docs/report/${image}`);
  }
});

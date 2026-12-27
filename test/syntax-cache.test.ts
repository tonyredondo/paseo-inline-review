import assert from "node:assert/strict";
import { test } from "node:test";

import {
  clearSyntaxScannerCache,
  highlightCode,
  syntaxScannerCacheDiagnostics,
} from "../shared/syntax.ts";

test("syntax scanners unpack once per canonical language and stay bounded", () => {
  clearSyntaxScannerCache();
  assert.deepEqual(syntaxScannerCacheDiagnostics(), {
    entries: 0,
    builds: 0,
    languages: [],
  });

  highlightCode("opaque text", "not-a-language");
  highlightCode("+added", "diff");
  assert.equal(syntaxScannerCacheDiagnostics().entries, 0);

  highlightCode("package main", "go");
  highlightCode("func main() {}", "golang");
  assert.deepEqual(syntaxScannerCacheDiagnostics(), {
    entries: 1,
    builds: 1,
    languages: ["go"],
  });

  highlightCode("const value: string = 'x';", "typescript");
  highlightCode("let other = 1;", "js");
  assert.deepEqual(syntaxScannerCacheDiagnostics(), {
    entries: 2,
    builds: 2,
    languages: ["go", "js"],
  });
});

test("cached templates never leak mutable HTML scanner state", () => {
  clearSyntaxScannerCache();
  const expected = highlightCode("<div class=\"one\">text</div>", "html");
  highlightCode("<span", "html");
  assert.deepEqual(highlightCode("<div class=\"one\">text</div>", "html"), expected);
  assert.deepEqual(syntaxScannerCacheDiagnostics(), {
    entries: 1,
    builds: 1,
    languages: ["html"],
  });
});

test("highlighting does not split every character of an indented line into rows", t => {
  const indent = " ".repeat(512);
  const split = t.mock.method(String.prototype, "split");
  const lines = highlightCode(indent + "return n + 4;", "ts");
  split.mock.restore();
  const rowSplits = split.mock.calls.filter(call => Object.is(call.arguments[0], "\n"));
  assert.ok(rowSplits.length <= 1, `split a single row ${rowSplits.length} times`);
  assert.deepEqual(lines, [[
    { type: "plain", text: indent }, { type: "keyword", text: "return" },
    { type: "plain", text: " n + " }, { type: "number", text: "4" }, { type: "plain", text: ";" },
  ]]);
});

test("ordinary identifiers and numbers do not allocate a regex match per token", t => {
  const source = "const value23 = render(1234); ".repeat(120);
  const exec = t.mock.method(RegExp.prototype, "exec");
  const [row] = highlightCode(source, "ts");
  exec.mock.restore();
  assert.equal(row.map(token => token.text).join(""), source);
  const scans = exec.mock.calls.filter(call => call.arguments[0] === source);
  assert.ok(scans.length <= 1, `matched the source ${scans.length} times`);
});

test("the dictionary checks whole identifiers without slicing every unknown word", t => {
  const source = "true type txpe trueish " + "localName ".repeat(120);
  const slice = t.mock.method(String.prototype, "slice");
  const [row] = highlightCode(source, "ts");
  slice.mock.restore();
  assert.deepEqual(row, [
    { type: "keyword", text: "true" }, { type: "plain", text: " " },
    { type: "keyword", text: "type" }, { type: "plain", text: source.slice(9) },
  ]);
  assert.ok(slice.mock.calls.length < 10, `sliced ${slice.mock.calls.length} times`);
  assert.deepEqual(highlightCode("sEleCt sxxxxt", "sql"), [[
    { type: "keyword", text: "sEleCt" }, { type: "plain", text: " sxxxxt" },
  ]]);
});

test("string scanning skips long bodies but respects escaped and overlapping delimiters", t => {
  const body = "block ".repeat(200);
  const literal = '"""' + body + '\\' + '""""';
  const start = t.mock.method(String.prototype, "startsWith");
  const rows = highlightCode(literal + " + 3", "python");
  start.mock.restore();
  assert.ok(start.mock.callCount() < 20, "checked each character of the literal");
  assert.deepEqual(rows, [[
    { type: "string", text: literal }, { type: "plain", text: " + " }, { type: "number", text: "3" },
  ]]);
  const even = '"' + "\\".repeat(4) + '"';
  assert.deepEqual(highlightCode(even + ' "open\\"', "js"), [[
    { type: "string", text: even }, { type: "plain", text: " " }, { type: "string", text: '"open\\"' },
  ]]);
});

test("token runs retain exact boundaries across comments, empty rows and adjacent strings", () => {
  const rows = (code: string, language: string) =>
    highlightCode(code, language).map(row => row.map(({ type, text }) => [type, text]));
  assert.deepEqual(rows('/* a\n\nb */ f\n  (s); "one""two" // ok', "js"), [
    [["comment", "/* a"]], [], [["comment", "b */"], ["plain", " "], ["function", "f"]],
    [["plain", "  (s); "], ["string", '"one""two"'], ["plain", " "], ["comment", "// ok"]],
  ]);
  assert.deepEqual(rows('<!DOCTYPE x><a data-id\n  ="one"><!--\n-->t</a>', "html"), [
    [["meta", "<!DOCTYPE x>"], ["plain", "<"], ["tag", "a"], ["plain", " data-"], ["type", "id"]],
    [["plain", "  ="], ["string", '"one"'], ["plain", ">"], ["comment", "<!--"]],
    [["comment", "-->"], ["plain", "t</"], ["tag", "a"], ["plain", ">"]],
  ]);
  assert.deepEqual(rows('x = """a\n\nb""" # end', "python"), [
    [["plain", "x = "], ["string", '"""a']], [], [["string", 'b"""'], ["plain", " "], ["comment", "# end"]],
  ]);
  assert.deepEqual(rows("call\u00a0\n (0x8 9.5_ms $v) foo#tag # tail", "py"), [
    [["function", "call"], ["plain", "\u00a0"]],
    [["plain", " ("], ["number", "0x8"], ["plain", " "], ["number", "9.5_ms"], ["plain", " "],
      ["keyword", "$v"], ["plain", ") foo#tag "], ["comment", "# tail"]],
  ]);
  assert.deepEqual(rows(".box-2 { --ink: 1.5rem; }", "css"), [
    [["plain", "."], ["type", "box-2"], ["plain", " { "], ["function", "--ink"],
      ["plain", ": "], ["number", "1.5rem"], ["plain", "; }"]],
  ]);
  assert.deepEqual(rows('{"sí"\u3000: "b"}', "json"), [
    [["plain", "{"], ["type", '"sí"'], ["plain", "\u3000: "], ["string", '"b"'], ["plain", "}"]],
  ]);
});

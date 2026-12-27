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
});

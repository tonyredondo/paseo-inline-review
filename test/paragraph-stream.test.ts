import assert from "node:assert/strict";
import { test } from "node:test";

import { createStableParagraphs, locateDraft } from "../client/paragraph-stream.ts";
import { createCodeLineAnchor, locateReviewComment, splitParagraphs } from "../shared/review.ts";
import { extractRefDefs, parseBlocks } from "../shared/markdown-parse.ts";

test("long updates detect a one-character correction anywhere in the previous answer", () => {
  const stream = createStableParagraphs();
  const part = "a".repeat(12_000) + " 📝\r\n\r\n";
  const first = part + "[x]: docs/A.md\n\n" + part + "See [x].";
  const corrected = first.replace("A.md", "B.md") + " Continued.";
  for (const text of [first, corrected, corrected + "\n\n尾", part, "", first]) {
    assert.deepEqual(stream.update(text), splitParagraphs(text));
    assert.deepEqual(stream.refs, extractRefDefs(text));
  }
  assert.equal(stream.diagnostics().fullRebuilds, 4);
});

test("late photo definitions join a gallery without consuming unresolved or fenced captions", () => {
  const a = "![A [v1]]( /a.jpg 'Photo' )";
  const b = "![B][second]";
  const c = "![Third][]";
  const defs = "[second]: </My photos/b.jpg>\n[Third]: /c.jpg";
  const text = [a, b, c, defs].join("\n\n");
  const stream = createStableParagraphs();
  for (let i = 1; i <= text.length; i++) {
    const current = text.slice(0, i);
    assert.deepEqual(stream.update(current), splitParagraphs(current));
  }
  assert.deepEqual(stream.update(text), [[a, b, c].join("\n")]);
  assert.deepEqual(stream.refs, extractRefDefs(defs));
  const target = { kind: "image" as const, path: [0], imageIndex: 0, url: "/My photos/b.jpg", alt: "B" };
  const found = locateReviewComment({ paragraphIndex: 1, paragraphText: b, target }, stream.update(text), extractRefDefs(text));
  assert.equal(found?.paragraphIndex, 0);
  assert.equal(found?.target.imageIndex, 1);
  const fenced = "```md\n" + defs + "\n```";
  assert.deepEqual(stream.update([a, b, c, fenced].join("\n\n")), [a, b, c, fenced]);
  assert.deepEqual(stream.update([a, b, c].join("\n\n")), [a, b, c]);
});

test("hidden definitions between or beside images do not insert empty review rows", () => {
  const first = "![North](north.jpg)";
  const second = "[![South][s]][source]";
  const labels = "[s]: south.jpg\n[source]: south.md";
  const caption = "The next day";
  for (const text of [
    [first, labels, second, caption].join("\n\n"),
    [first, second + "\n" + labels, caption].join("\n\n"),
    [first, labels + "\n" + second, caption].join("\n\n"),
  ]) {
    const stream = createStableParagraphs();
    for (let i = 1; i < text.length; i++) {
      assert.deepEqual(stream.update(text.slice(0, i)), splitParagraphs(text.slice(0, i)));
    }
    assert.deepEqual(stream.update(text), [first + "\n" + second, caption]);
  }
  for (const visible of ["[^s]: Footnote", "```\n" + labels + "\n```", "Some prose\n" + labels]) {
    assert.deepEqual(splitParagraphs([first, visible, second].join("\n\n")), [first, visible, second]);
  }
});

test("partial blank lines never reveal hidden definitions or hide footnotes", () => {
  for (const gap of ["\r\n\r", "\n ", "\r\n\t "]) {
    const stream = createStableParagraphs();
    const source = "![Pic][p]\n\n[p]: </photo 1.jpg>" + gap;
    assert.deepEqual(stream.update(source), ["![Pic][p]"]);
    assert.deepEqual(stream.update(source + "\n[^f]: Note" + gap), ["![Pic][p]", "[^f]: Note"]);
  }
});

test("resolving a sequence of late photo references never rescans completed lines", () => {
  const stream = createStableParagraphs();
  const photos = Array.from({ length: 60 }, (_, i) => `![Photo ${i}][p${i}]`);
  let text = photos.join("\n\n") + "\n\n";
  stream.update(text);
  for (let i = 0; i < photos.length; i++) {
    text += `[p${i}]: /photo-${i}.jpg\n`;
    assert.equal(stream.update(text)[0], photos.slice(0, i + 1).join("\n"));
  }
  assert.equal(stream.diagnostics().fullRebuilds, 1);
  assert.equal(stream.diagnostics().inspectedCharacters, text.length);
});

test("active drafts follow moved passages, leave missing targets unattached and can return", () => {
  const source = "First.\n\nSecond.";
  const anchor = { paragraphIndex: 1, paragraphText: "Second." };
  const resolve = (text: string) => locateDraft(anchor, source, text, splitParagraphs(text));
  assert.equal(resolve("Second.\n\nOther.")?.paragraphIndex, 0);
  assert.equal(resolve("Other."), null);
  assert.equal(resolve("Second.\n\nOther.\n\nSecond."), null);
  assert.deepEqual(resolve(source), anchor);
  const response = { paragraphIndex: -1, paragraphText: source, target: { kind: "response" as const } };
  assert.equal(locateDraft(response, source, "Other.", ["Other."]), response);
});

test("a draft on a short live paragraph quotes the appended text only on a continuous stream", () => {
  const source = "Intro\n\nPlan";
  const anchor = { paragraphIndex: 1, paragraphText: "Plan" };
  const next = source + " the rollout.\n\nPlan";
  const resolved = locateDraft(anchor, source, next, splitParagraphs(next));
  assert.deepEqual(resolved, { paragraphIndex: 1, paragraphText: "Plan the rollout." });
  const rewrite = "Changed\n\nPlanet";
  assert.equal(locateDraft(anchor, source, rewrite, splitParagraphs(rewrite)), null);
  const unrelated = "Intro\n\nPlanet";
  const appended = unrelated + " Earth";
  assert.equal(locateDraft(anchor, unrelated, appended, splitParagraphs(appended)), null);
  assert.equal(locateDraft(anchor, null, appended, splitParagraphs(appended)), null);
  assert.equal(locateReviewComment(anchor, ["Intro", "Planet"]), null);
});

test("a draft stays with its list item or line when Markdown shifts underneath it", () => {
  const source = "- First\n- Second";
  const item = { paragraphIndex: 0, paragraphText: "Second", itemIndex: 1 };
  assert.equal(locateDraft(item, source, "- Second", ["- Second"])?.itemIndex, 0);
  assert.equal(locateDraft(item, source, "- First", ["- First"]), null);
  const code = "one\ntwo";
  const fenced = "```txt\n" + code + "\n```";
  const line = { paragraphIndex: 0, paragraphText: fenced, codeAnchor: createCodeLineAnchor(code, 0, 1) };
  const moved = fenced.replace("one", "zero\none");
  assert.equal(locateDraft(line, fenced, moved, [moved])?.codeAnchor.lineIndex, 2);
  assert.equal(locateDraft(line, fenced, "Plain.", ["Plain."]), null);
});

test("streamed definitions do not publish partial filenames, even on a final update with identical text", () => {
  const stream = createStableParagraphs();
  const before = "![One][a]\n\n![Two][b]\n\n[a]: img/first.png\n";
  stream.update(before, true);
  const first = stream.refs;
  assert.deepEqual([...first], [["a", "img/first.png"]]);
  const tail = "[b]: img/Blue chart.png?raw=1";
  for (let i = 1; i <= tail.length; i++) {
    stream.update(before + tail.slice(0, i), true);
    assert.equal(stream.refs, first);
  }
  const text = before + tail;
  assert.deepEqual(stream.update(text, false), splitParagraphs(text));
  assert.deepEqual(stream.refs, extractRefDefs(text));
  assert.equal(stream.refs.get("b"), "img/Blue chart.png?raw=1");
  stream.update(text + "\nMore", true);
  assert.equal(stream.refs.get("b"), "img/Blue chart.png?raw=1");
});

test("list comments follow resolved labels and legacy reference markup when an item moves", () => {
  const refs = extractRefDefs("[doc]: ./guide.md");
  const paragraphs = ["Intro", "- More\n- See [the guide][doc]"];
  for (const paragraphText of ["See the guide", "See [the guide][doc]"]) {
    const comment = { paragraphIndex: 0, paragraphText, itemIndex: 0 };
    assert.deepEqual(locateReviewComment(comment, paragraphs, refs), { ...comment, paragraphIndex: 1, itemIndex: 1 });
    assert.equal(locateReviewComment(comment, ["- More\n- See [the guide][doc]\n- See [the guide][doc]"], refs), null);
  }
});

test("an image with an escaped name stays in the gallery and keeps its comment target", () => {
  const first = '![A](</My photos/Blue (1).png> "After")';
  const second = "[![B](/Blue\\(2\\).jpg)](</Full size/Blue.jpg>)";
  const text = first + "\n\n" + second;
  const stream = createStableParagraphs();
  for (let i = 0; i < text.length; i++) stream.update(text.slice(0, i));
  const paragraphs = stream.update(text);
  assert.deepEqual(paragraphs, [first + "\n" + second]);
  const located = locateReviewComment({
    paragraphIndex: 1, paragraphText: second,
    target: { kind: "image" as const, path: [0], imageIndex: 0, url: "/Blue(2).jpg", alt: "B" },
  }, paragraphs);
  assert.equal(located?.target.imageIndex, 1);
});

test("standalone photos across blank lines form one gallery as the answer streams", () => {
  const first = "![A](file:///a.jpg)";
  const second = "[![B](/b.jpg)](https://example.com)";
  const last = "![C](/c.jpg) ![D](/d.jpg)";
  const group = [first, second, last].join("\n");
  const stream = createStableParagraphs();
  for (const gap of ["\n\n", "\n \t\n\n", "\r\n\r\n"]) {
    const text = ["Photos", first, second, last, "Caption", first].join(gap);
    for (let i = 1; i < text.length; i++) {
      assert.deepEqual(stream.update(text.slice(0, i)), splitParagraphs(text.slice(0, i)));
    }
    const expected = ["Photos", group, "Caption", first];
    assert.deepEqual(stream.update(text), expected);
    assert.deepEqual(splitParagraphs(text), expected);
    const old = {
      paragraphIndex: 2, paragraphText: second,
      target: { kind: "image" as const, path: [0], imageIndex: 0, url: "/b.jpg", alt: "B" },
    };
    const resolved = locateReviewComment(old, stream.update(text));
    assert.equal(resolved?.paragraphIndex, 1);
    assert.equal(resolved?.target.imageIndex, 1);
  }
  for (const middle of ["Caption", "![C](/c.jpg) caption", "[Link](/c.jpg)", "![unfinished](/c", "```md\n" + first + "\n```", "<details>\n" + second + "\n</details>"]) {
    const parts = [first, middle, last];
    assert.deepEqual(stream.update(parts.join("\n\n")), parts);
  }
});

test("incremental paragraphs match the canonical splitter at every append boundary", () => {
  const paragraphs = createStableParagraphs();
  const complete = [
    "Intro text",
    "",
    "````md",
    "A fenced paragraph",
    "",
    "```",
    "````",
    "",
    "- first item",
    "  continued line",
    "- second item",
    "",
    "1. ordered item",
    "",
    "Final paragraph",
  ].join("\n");
  let streamed = "";
  for (const character of complete) {
    streamed += character;
    assert.deepEqual(paragraphs.update(streamed), splitParagraphs(streamed));
  }
});

test("non-append edits rebuild paragraph and fence state", () => {
  const paragraphs = createStableParagraphs();
  paragraphs.update("intro\n\n```md\nopen\n\nstill open");
  const replaced = "replacement\n\nsecond";
  assert.deepEqual(paragraphs.update(replaced), splitParagraphs(replaced));
  assert.equal(paragraphs.diagnostics().fullRebuilds, 2);
});

test("append-only paragraphs inspect new lines instead of the full message", () => {
  const paragraphs = createStableParagraphs();
  let text = "";
  let cumulativeCharacters = 0;
  for (let index = 0; index < 200; index += 1) {
    text += `paragraph ${index}\n\n`;
    cumulativeCharacters += text.length;
    paragraphs.update(text);
  }

  const diagnostics = paragraphs.diagnostics();
  assert.equal(diagnostics.fullRebuilds, 1);
  assert.ok(diagnostics.inspectedCharacters < cumulativeCharacters / 20);
  assert.ok(diagnostics.materializedCharacters < cumulativeCharacters / 20);
});

test("streaming a long fence does not rejoin all its lines on each edit", () => {
  const paragraphs = createStableParagraphs();
  let text = "Before\r\n\r\n~~~ts\r\n";
  const join = Array.prototype.join;
  let rebuilds = 0;
  try {
    Array.prototype.join = function (separator) {
      if (separator === "\n" && this[0] === "~~~ts\r") rebuilds++;
      return join.call(this, separator);
    };
    for (let i = 0; i < 80; i++) {
      text += `const line${i} = '🌊';\r\n`;
      paragraphs.update(text, true);
    }
  } finally {
    Array.prototype.join = join;
  }
  assert.equal(rebuilds, 0);
  const open = paragraphs.update(text, true);
  const finished = text + "~~~\r\n\r\nAfter\r\n\r\nOne more.\r\n";
  assert.deepEqual(paragraphs.update(finished), splitParagraphs(finished));
  assert.deepEqual(open, splitParagraphs(text));
  assert.equal(paragraphs.text, finished);
});

test("published paragraphs and reference destinations survive later batches and rewrites", () => {
  const stream = createStableParagraphs();
  const first = "Intro\n\nA complete paragraph that spans\ntwo lines.\n\n[photo";
  const second = first + "]: <docs/Día 2 📷.jpg>\n\n![A][photo]\n\n![B](/b.jpg)\n\nEnd";
  const before = stream.update(first, true);
  const after = stream.update(second, true);
  const refs = stream.refs;
  const corrected = second.replace("Día 2", "Día 3").replace("End", "End\n\nMore");
  assert.deepEqual(stream.update(corrected), splitParagraphs(corrected));
  assert.equal(stream.refs.get("photo"), "docs/Día 3 📷.jpg");
  assert.equal(refs.get("photo"), "docs/Día 2 📷.jpg");
  assert.deepEqual(after, splitParagraphs(second));
  assert.deepEqual(before, splitParagraphs(first));
});

test("an unchanged snapshot reuses its paragraph array", () => {
  const paragraphs = createStableParagraphs();
  const first = paragraphs.update("one\n\ntwo");
  assert.equal(paragraphs.update("one\n\ntwo"), first);
});

test("adjacent disclosures keep each body intact through streaming, including quoted closing tags", () => {
  const first = "<details><summary>One</summary>first</details>";
  const second = "<details><summary>Two</summary>Use ``</details>`` here.\n\nLast paragraph.\n</details>";
  const source = first + second + "\n\n## Next";
  const stream = createStableParagraphs();
  for (let i = 1; i <= source.length; i++) stream.update(source.slice(0, i));
  assert.deepEqual(splitParagraphs(source), [first + second, "## Next"]);
  assert.deepEqual(stream.update(source), [first + second, "## Next"]);
  assert.deepEqual(parseBlocks(first + second), [
    { kind: "details", summary: "One", lines: ["first"] },
    { kind: "details", summary: "Two", lines: ["Use ``</details>`` here.", "", "Last paragraph."] },
  ]);
});

test("a line starting with inline code never swallows the next section or its photo references", () => {
  const snippet = "```use `small` here```";
  const parts = [snippet, "## Next", "![Screen][shot]"];
  const source = [...parts, "[shot]: /screen.png"].join("\n\n");
  const stream = createStableParagraphs();
  for (let i = 1; i <= source.length; i++) stream.update(source.slice(0, i));
  assert.deepEqual(stream.update(source), parts);
  assert.deepEqual(splitParagraphs(source), parts);
  assert.deepEqual([...stream.refs], [["shot", "/screen.png"]]);
  assert.deepEqual(parseBlocks(snippet), [{ kind: "p", lines: [snippet] }]);
});

test("blank lines split after the outer details close, including one-line disclosures", () => {
  const outer = "<details>\n<summary>Report</summary>\n<details>\nNested\n</details>\n\nConclusion\n</details>";
  const inline = "<details><summary>Tests</summary>OK</details>";
  const parts = [outer, inline, "Next", "End"];
  const source = parts.join("\n\n");
  const stream = createStableParagraphs();
  for (const line of source.split("\n")) stream.update(stream.text + line + "\n");
  assert.deepEqual(stream.update(source + "\n"), parts);
  assert.deepEqual(splitParagraphs(source), parts);
});

for (const fence of ["```", "~~~~"]) {
  test(`only a matching standalone fence ends ${fence} code or enables image references`, () => {
    const code = [fence + "sh", "", "[shot]: /wrong.png", "## Example", "~~~", "```js"].join("\n");
    const sample = [fence + "md", code, fence + fence[0]].join("\n");
    const source = [sample, "![Photo][shot]", "[shot2]: /ok.png"].join("\n\n");
    const stream = createStableParagraphs();
    for (let i = 1; i <= source.length; i++) stream.update(source.slice(0, i));
    assert.deepEqual(parseBlocks(sample), [{ kind: "code", language: "md", text: code }]);
    assert.deepEqual(stream.update(source), [sample, "![Photo][shot]"]);
    assert.deepEqual(splitParagraphs(source), [sample, "![Photo][shot]"]);
    assert.deepEqual([...stream.refs], [["shot2", "/ok.png"]]);
    assert.deepEqual([...extractRefDefs(source)], [["shot2", "/ok.png"]]);
  });
}

test("details retain nested Markdown and blank lines at every streaming boundary", () => {
  const details = "<details>\n<summary>Devices</summary>\n\n| Name | Price |\n| --- | --- |\n| Phone | 20 |\n\n```html\n</details>\n```\n\n![Diagram](/tmp/image.png)\n</details>";
  const complete = `Intro\n\n${details}\n\nEnd`;
  const stream = createStableParagraphs();
  for (let length = 1; length <= complete.length; length++) {
    const text = complete.slice(0, length);
    assert.deepEqual(stream.update(text), splitParagraphs(text));
  }
  assert.deepEqual(stream.update(complete), ["Intro", details, "End"]);
  assert.deepEqual(stream.update("replacement\n\nsecond"), ["replacement", "second"]);
});

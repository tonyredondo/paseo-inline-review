import assert from "node:assert/strict";
import { test } from "node:test";

import { createStableParagraphs } from "../client/paragraph-stream.ts";
import { locateReviewComment, splitParagraphs } from "../shared/review.ts";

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

test("an unchanged snapshot reuses its paragraph array", () => {
  const paragraphs = createStableParagraphs();
  const first = paragraphs.update("one\n\ntwo");
  assert.equal(paragraphs.update("one\n\ntwo"), first);
});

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

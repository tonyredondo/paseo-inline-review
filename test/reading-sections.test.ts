import assert from "node:assert/strict";
import { test } from "node:test";

import { buildReadingPlan, projectSections, needsReadingControl } from "../client/reading-sections.ts";
import { compileMarkdown } from "../client/markdown-compile.ts";
import { createStableParagraphs } from "../client/paragraph-stream.ts";
import { blockReviewTarget, createCodeLineAnchor, tableCellReviewTarget, type ReviewComment } from "../shared/review.ts";

function plan(text: string) {
  const stream = createStableParagraphs();
  const paragraphs = stream.update(text);
  return buildReadingPlan(paragraphs, stream.refs, "answer", text);
}

test("only distinct peer headings with content make a sectioned answer", () => {
  for (const text of [
    "First paragraph.\n\nSecond paragraph.",
    "## Just one\n\nBody.",
    "## Parent\nBody\n### Child\nMore text",
    "**Results**\n\nBody.\n\n**Tests**\n\nMore text",
    "## A\n## B\nBody.",
    "## A\nBody.\n\n## B\n\n---",
    "## A\n\n```\n```\n\n## B\nBody.",
    "## A\n\n> \n\n## B\nBody.",
    "### Out of order\nText\n## A\nBody\n## B\nBody",
    "## [Open](file:///a)\nBody.\n## B\nText.",
    "## Read `docs/mi informe.html`\nBody.\n## B\nText.",
    "## See example.org/docs\nBody.\n## B\nText.",
    "## Image ![One](file:///a.jpg)\nBody.\n## B\nText.",
    "    ## First\n    Example\n\n    ## Second\n    Example",
    "<pre>\n## A\nBody.\n## B\nMore text\n</pre>",
    "## **Results**\nBody.\n## results\nMore text",
    "- ## A\n- ## B",
    "> ## A\n> In a quote\n> ## B\n> Also quoted",
    "````md\n## A\nBody.\n```\n## B\nMore text\n````",
    "~~~md\n## A\nBody.\n## B\nMore text\n~~~",
    "<details>\n<summary>Inside</summary>\n## A\nBody.\n## B\nText.\n</details>",
    "## A\nBody.\n\n```md\n## B\nMore text\n```",
    "| Column |\n|---|\n| ## One |\n| ## Two |",
  ]) assert.equal(plan(text), null, text);
});

test("a document title and introduction stay visible, subheadings stay inside their section", () => {
  const outline = plan("# Release\n\nIntro.\n\n## **Changes**\nSee [the patch](patch.diff).\n### More detail\nText.\n\n## Checks\n\n- First\n- Second");
  assert.ok(outline);
  assert.deepEqual(outline.sections.map(s => s.title), ["Changes", "Checks"]);
  assert.equal(outline.sections[0].preview, "See the patch.");
  assert.equal(outline.sections[1].preview, "");
  const folded = projectSections(outline, new Set(), new Map(), null);
  assert.deepEqual(folded[0], [null]);
  assert.deepEqual(folded[1], [null]);
  assert.deepEqual(folded[2].slice(1), ["hidden", "hidden", "hidden"]);
  assert.deepEqual(folded[4], ["hidden"]);
  const both = projectSections(outline, new Set([0, 1]), new Map(), null);
  assert.deepEqual(both[2].slice(1), [null, null, null]);
  assert.deepEqual(both[4], [null]);
  assert.deepEqual(plan("A\n===\nBody\n\nB\n===\nMore")?.sections.map(s => s.title), ["A", "B"]);
});

test("only headings outside disclosures and code examples become reading controls", () => {
  const hidden = "<details>\n<summary>Outer</summary>\n<details>\nNested\n</details>\n\n## A\nInside\n\n## B\nInside\n</details>";
  assert.equal(plan(hidden), null);
  const intro = "<details><summary>Output</summary>Text</details>";
  const sample = "~~~md\n## Example\nBody\n~~~";
  assert.deepEqual(plan([intro, "## First", sample, "## Second", "Body"].join("\n\n"))?.sections.map(s => s.title),
    ["First", "Second"]);
});

test("labels use the visible words, with only a short literal excerpt in the outline", () => {
  const text = "The original sentence. ".repeat(100);
  const outline = plan("## **First _with_ words**\n" + text + "\n## Notes\n~~Completed~~ Still working.");
  assert.ok(outline);
  assert.equal(outline.sections[0].title, "First with words");
  const excerpt = outline.sections[0].preview;
  assert.ok(excerpt.length < 170 && excerpt.endsWith("…") && text.startsWith(excerpt.slice(0, -1)));
  assert.equal(outline.sections[1].preview, "");
});

test("section controls depend on measured height, not paragraph count", () => {
  assert.equal(needsReadingControl(0, 844), false);
  assert.equal(needsReadingControl(900, 0), false);
  assert.equal(needsReadingControl(630, 844), false);
  assert.equal(needsReadingControl(700, 844), true);
  assert.equal(needsReadingControl(700, 1200), false);
});

test("comments retain their original block, list and code positions across adjacent headings", () => {
  const text = [
    "Intro", "## First", "- Apple", "```sh", "first", "```", "## Second", "- Pear",
    "```sh", "second", "```", "| Machine | Result |", "|---|---|", "| One | OK |",
  ].join("\n");
  const outline = plan(text);
  assert.ok(outline);
  const { blocks } = compileMarkdown(text);
  const table = blocks[7];
  assert.ok(table.kind === "table");
  const comment = (props: Partial<ReviewComment>) => ({
    paragraphIndex: 0, paragraphText: text, status: "pending", ...props,
  } as ReviewComment);
  const cell = comment({ target: tableCellReviewTarget(table, [7], 0, 1) });
  const comments = new Map([[0, [
    comment({ target: blockReviewTarget(blocks[1], [1]) }),
    comment({ itemIndex: 0, status: "sent" }),
    comment({ itemIndex: 1 }),
    comment({ codeAnchor: createCodeLineAnchor("second", 1, 0) }),
    cell,
  ]]]);
  const [closed] = projectSections(outline, new Set(), comments, null);
  assert.equal(closed[0], null);
  assert.deepEqual(closed.slice(2, 4), ["hidden", "hidden"]);
  assert.deepEqual(closed.slice(5), ["hidden", "hidden", "hidden"]);
  const one = closed[1], two = closed[4];
  assert.ok(one && one !== "hidden" && two && two !== "hidden");
  assert.equal(one.pending, 1);
  assert.equal(two.pending, 3);
  assert.equal(two.open, false);
  const [editing] = projectSections(outline, new Set(), comments, cell);
  const header = editing[4];
  assert.ok(header && header !== "hidden" && header.open && header.editing);
  assert.deepEqual(editing.slice(2, 4), ["hidden", "hidden"]);
  assert.deepEqual(editing.slice(5), [null, null, null]);
  assert.deepEqual(cell.target && "path" in cell.target && cell.target.path, [7]);
});

test("Resume slices share section expansion, comment jumps and the current editor without changing other answers", async () => {
  const { readerSections } = await import("../client/reading-sections.ts");
  const document = plan("## One\n\n" + "report ".repeat(600) + "\n\n## Two\n\nHere.\n\n## Three\n\nNotes.")!;
  const a = readerSections(document, true);
  const b = readerSections(document, true);
  let changes = 0;
  const stop = a.subscribe(() => changes++);
  a.reveal(3);
  assert.deepEqual([...a.current().expanded], [1]);
  assert.equal(changes, 1);
  assert.equal(b.current().expanded.size, 0);
  const comments = new Map<number, ReviewComment[]>();
  const first = a.project(comments);
  assert.equal(first[1][0], "hidden");
  assert.equal(first[3][0], null);
  assert.equal(a.project(comments), first);
  const edit = { paragraphIndex: 5, paragraphText: "Notes." };
  a.edit(4, edit);
  assert.equal(a.project(comments)[5][0], null);
  a.edit(2, null);
  assert.equal(a.project(comments)[5][0], null);
  a.edit(4, null);
  assert.ok(a.current().expanded.has(2));
  stop();
  a.choose(false, new Set());
  a.reveal(1);
  assert.equal(a.current().parts, false);
  assert.equal(changes, 3);
});

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  FILE_TRANSFER_CHUNK_BYTES,
  commentBelongsToReviewSource,
  compareReviewCommentVersions,
  createCodeLineAnchor,
  findReviewCommentParagraphIndex,
  formatReview,
  isMarkdownPath,
  locateCodeLineAnchor,
  locateListItem,
  looksLikeSentReview,
  downloadChunkRpc,
  parseCodeReviewQuote,
  parseReviewMessage,
  reviewCommentSchema,
  reviewCommentQuote,
  sameCodeLineAnchor,
  shortenQuote,
  splitParagraphs,
  userMessageHasHostAttachments,
} from "../shared/review.ts";

test("legacy and explicit empty anchors resolve simultaneous edits in the same order", () => {
  const a = {
    agentId: "agent", id: "c", messageId: "m", paragraphText: "body", paragraphIndex: 0,
    text: "a", status: "pending" as const, createdAt: "2026-01-01", revision: 1,
  };
  const b = { ...a, text: "b" };
  for (const empty of [{ codeAnchor: null }, { target: null }]) {
    const copy = { ...a, ...empty };
    assert.equal(compareReviewCommentVersions(a, copy), 0);
    assert.equal(compareReviewCommentVersions(copy, b), compareReviewCommentVersions(a, b));
    assert.equal(compareReviewCommentVersions({ ...b, ...empty }, a), compareReviewCommentVersions(b, a));
    assert.ok(compareReviewCommentVersions({ ...copy, status: "sent" }, b) < 0);
  }
});

test("Markdown preview recognizes common Markdown file extensions", () => {
  for (const path of ["README.md", "/tmp/report.MD", "guide.markdown", "notes.mdown", "doc.mkd", "doc.mkdn", "page.mdx"]) {
    assert.equal(isMarkdownPath(path), true, path);
  }
  for (const path of ["README", "report.txt", "/tmp/archive.md.bak", ".markdownlint.json"]) {
    assert.equal(isMarkdownPath(path), false, path);
  }
});

test("splitParagraphs splits on blank lines and trims empties", () => {
  assert.deepEqual(splitParagraphs("one\n\ntwo\n\n\n\nthree"), ["one", "two", "three"]);
  assert.deepEqual(splitParagraphs("\n\n  spaced  \n\n"), ["spaced"]);
  assert.deepEqual(splitParagraphs(""), []);
});

test("single newlines stay inside one paragraph", () => {
  assert.deepEqual(splitParagraphs("line a\nline b"), ["line a\nline b"]);
});

test("fenced code blocks stay whole even with blank lines inside", () => {
  const text = "intro\n\n```\nAntes:\ntest span \u2014\u2014\u2510\n\nhttp span \u2014\u2014\u2518\n```\n\ndespues";
  assert.deepEqual(splitParagraphs(text), ["intro", "```\nAntes:\ntest span \u2014\u2014\u2510\n\nhttp span \u2014\u2014\u2518\n```", "despues"]);
});

test("unclosed fence while streaming stays one chunk", () => {
  assert.deepEqual(splitParagraphs("```\npartial\n\nmore"), ["```\npartial\n\nmore"]);
});

test("blank lines inside indented text still split outside fences", () => {
  assert.deepEqual(splitParagraphs("a\n\n\tb\n\nc"), ["a", "b", "c"]);
});

test("shortenQuote flattens whitespace and truncates", () => {
  assert.equal(shortenQuote("a  \n b"), "a b");
  assert.equal(shortenQuote("x".repeat(400)).length, 280);
  assert.ok(shortenQuote("x".repeat(400)).endsWith("\u2026"));
  assert.equal(shortenQuote("short"), "short");
});

test("embedded pictures leave room for their labels and surrounding words in review quotes", () => {
  const uri = "data:image/jpeg;base64," + "ABCD".repeat(90);
  const text = `![Chart](${uri}) ![](<${uri}> "Photo")\n\nCheck the totals.`;
  const paragraphText = shortenQuote(text);
  assert.equal(paragraphText, "[Chart] [Image] Check the totals.");
  assert.equal(reviewCommentQuote({ paragraphText, target: { kind: "response" } }),
    "Entire response: [Chart] [Image] Check the totals.");
  assert.equal(reviewCommentQuote({ paragraphText: text }), paragraphText);
  assert.equal(shortenQuote("![File](file:///report.png)"), "![File](file:///report.png)");
  assert.doesNotMatch(shortenQuote(`![Chart][id]\n[id]: <${uri}>\nCheck the totals.`), /base64|ABCD/);
  assert.equal(shortenQuote(`![Chart](${uri}`), "[Chart]…", "a streaming URL need not be complete");
});

test("a truncated review never splits a non-BMP character at either quote boundary", () => {
  const nearEnd = "a".repeat(278);
  assert.equal(shortenQuote(nearEnd + "📷."), nearEnd + "…");
  assert.equal(shortenQuote(nearEnd + "📷"), nearEnd + "📷");
  assert.equal(shortenQuote("a".repeat(277) + "📷.."), "a".repeat(277) + "📷…");
  const prefix = "Entire response: ";
  const before = "a".repeat(278 - prefix.length);
  const comment = reviewCommentSchema.parse({
    agentId: "a", messageId: "m", paragraphText: shortenQuote(before + "📷 after"),
    paragraphIndex: -1, target: { kind: "response" }, status: "pending",
    id: "c", text: "Which camera?", createdAt: "2026-03-08",
  });
  assert.equal(parseReviewMessage(formatReview([comment])).entries[0].quote, prefix + before + "…");
});

test("formatReview emits numbered quotes and comments", () => {
  const out = formatReview([
    {
      id: "1",
      agentId: "a",
      messageId: "m",
      paragraphIndex: 0,
      paragraphText: "The bug is here",
      text: "Fix the null check",
      createdAt: new Date().toISOString(),
      revision: 1,
      status: "pending" as const,
    },
  ]);
  assert.match(out, /\[1\] On: "The bug is here"/);
  assert.match(out, /Comment: "Fix the null check"/);
  assert.equal(formatReview([]), "");
});

test("review comment schema accepts per-item comments with itemIndex", () => {
  const parsed = reviewCommentSchema.parse({
    id: "c1",
    agentId: "a",
    messageId: null,
    paragraphIndex: 2,
    itemIndex: 1,
    paragraphText: "item text",
    text: "comment",
    createdAt: "2026-01-01",
    status: "pending",
  });
  assert.equal(parsed.itemIndex, 1);
  // Legacy comments without itemIndex keep working (absent = paragraph-level).
  const legacy = reviewCommentSchema.parse({
    id: "c2",
    agentId: "a",
    messageId: null,
    paragraphIndex: 0,
    paragraphText: "p",
    text: "t",
    createdAt: "2026-01-01",
    status: "sent",
  });
  assert.equal(legacy.itemIndex, undefined);
  assert.equal(legacy.revision, 0);
});

test("code-line anchors persist surrounding context without breaking legacy comments", () => {
  const codeAnchor = createCodeLineAnchor(
    ["setup()", "const repeated = value", "target()", "const repeated = value", "cleanup()"].join("\n"),
    1,
    3,
  );
  assert.deepEqual(codeAnchor, {
    blockIndex: 1,
    lineIndex: 3,
    lineText: "const repeated = value",
    contextBefore: ["const repeated = value", "target()"],
    contextAfter: ["cleanup()"],
  });
  const parsed = reviewCommentSchema.parse({
    id: "code-line",
    agentId: "a",
    messageId: "m",
    paragraphIndex: 2,
    itemIndex: null,
    paragraphText: "```ts\nconst repeated = value\n```",
    codeAnchor,
    text: "comment",
    createdAt: "2026-01-01",
    status: "pending",
  });
  assert.deepEqual(parsed.codeAnchor, codeAnchor);
  assert.equal(sameCodeLineAnchor(undefined, null), true);
});

test("old Windows code anchors resolve through line ending changes and still check context", () => {
  const legacy = { blockIndex: 0, lineIndex: 1, lineText: "repeat()\r", contextBefore: ["one()\r"], contextAfter: ["two()\r"] };
  const code = "one()\nrepeat()\ntwo()";
  const expected = createCodeLineAnchor(code, 0, 1);
  for (const newline of ["\n", "\r\n"]) {
    const paragraph = ("```\n" + code + "\n```").replaceAll("\n", newline);
    assert.deepEqual(locateCodeLineAnchor(paragraph, legacy), expected);
    assert.deepEqual(locateCodeLineAnchor(paragraph, expected), expected);
    assert.equal(locateCodeLineAnchor(paragraph.replace("one", "other").replace("two", "last"), legacy), null);
  }
  const review = parseCodeReviewQuote("Code block 1, line 2:\r\none()\r\n>>> repeat()\r\ntwo()\r");
  assert.deepEqual(review?.lines.map(line => line.text), code.split("\n"));
});

test("code-line anchors use both previous and next context to disambiguate repeated lines", () => {
  const original = [
    "beforeFirst()",
    "repeat()",
    "afterFirst()",
    "beforeSecond()",
    "repeat()",
    "afterSecond()",
  ].join("\n");
  const anchor = createCodeLineAnchor(original, 0, 4);
  const shiftedParagraph = [
    "```ts",
    "inserted()",
    "beforeFirst()",
    "repeat()",
    "afterFirst()",
    "beforeSecond()",
    "repeat()",
    "afterSecond()",
    "```",
  ].join("\n");
  const located = locateCodeLineAnchor(shiftedParagraph, anchor);
  assert.equal(located?.blockIndex, 0);
  assert.equal(located?.lineIndex, 5);
  assert.equal(located?.lineText, "repeat()");
  assert.deepEqual(located?.contextBefore, ["afterFirst()", "beforeSecond()"]);
  assert.deepEqual(located?.contextAfter, ["afterSecond()"]);
});

test("code-line anchors do not attach to an unrelated occurrence with no matching context", () => {
  const anchor = createCodeLineAnchor("expectedBefore()\nrepeat()\nexpectedAfter()", 0, 1);
  const unrelated = "```ts\nunrelatedBefore()\nrepeat()\nunrelatedAfter()\n```";
  assert.equal(locateCodeLineAnchor(unrelated, anchor), null);
});

test("code-line block indexes count code blocks rather than surrounding Markdown blocks", () => {
  const anchor = createCodeLineAnchor("secondTarget()", 1, 0);
  const paragraph = [
    "intro text",
    "```ts",
    "firstTarget()",
    "```",
    "middle text",
    "```ts",
    "secondTarget()",
    "```",
  ].join("\n");
  assert.equal(locateCodeLineAnchor(paragraph, anchor)?.blockIndex, 1);
});

test("completed messages re-anchor code-line comments using their surrounding context", () => {
  const anchor = createCodeLineAnchor(
    ["firstContext()", "same()", "firstAfter()", "secondContext()", "same()", "secondAfter()"].join("\n"),
    0,
    4,
  );
  const comment = reviewCommentSchema.parse({
    id: "code-streaming",
    agentId: "a",
    messageId: null,
    sourceKey: "source-a",
    paragraphIndex: 0,
    paragraphText: "```ts\nsecondContext()\nsame()",
    codeAnchor: anchor,
    text: "this occurrence",
    createdAt: "2026-09-22T00:00:00.000Z",
    status: "pending",
  });
  const paragraphs = [
    "intro",
    "```ts\nfirstContext()\nsame()\nfirstAfter()\nsecondContext()\nsame()\nsecondAfter()\n```",
  ];
  assert.equal(findReviewCommentParagraphIndex(comment, paragraphs), 1);
  assert.equal(locateCodeLineAnchor(paragraphs[1], anchor)?.lineIndex, 4);
});

test("formatted code-line reviews identify the selected line and include its context", () => {
  const codeAnchor = createCodeLineAnchor("before()\nrepeat()\nafter()", 0, 1);
  const out = formatReview([{
    id: "code-format",
    agentId: "a",
    messageId: "m",
    paragraphIndex: 0,
    itemIndex: null,
    paragraphText: "```ts\nbefore()\nrepeat()\nafter()\n```",
    codeAnchor,
    text: "change only this occurrence",
    createdAt: "2026-09-22T00:00:00.000Z",
    revision: 1,
    status: "pending" as const,
  }]);
  assert.match(out, /Code block 1, line 2/);
  assert.match(out, /before\(\).*>>> repeat\(\).*after\(\)/s);
  assert.match(out, /Comment: "change only this occurrence"/);
  assert.deepEqual(parseReviewMessage(out).entries, [{
    quote: "Code block 1, line 2:\nbefore()\n>>> repeat()\nafter()",
    comment: "change only this occurrence",
  }]);
});

test("code review quotes become numbered context rows with one selected line", () => {
  assert.deepEqual(
    parseCodeReviewQuote([
      "Code block 2, line 7:",
      "beforeOne()",
      "beforeTwo()",
      ">>> target()",
      "afterOne()",
    ].join("\n")),
    {
      blockNumber: 2,
      lineNumber: 7,
      lines: [
        { lineNumber: 5, text: "beforeOne()", selected: false },
        { lineNumber: 6, text: "beforeTwo()", selected: false },
        { lineNumber: 7, text: "target()", selected: true },
        { lineNumber: 8, text: "afterOne()", selected: false },
      ],
    },
  );
  assert.equal(parseCodeReviewQuote("A normal paragraph quote"), null);
});

test("console prompts in code review context do not select a different source line", () => {
  const code = ">>> total = 2\n>>> print(total)\n2\n>>> total + 1\n3";
  const source = code.split("\n");
  for (const [index, text] of source.entries()) {
    const codeAnchor = createCodeLineAnchor(code, 1, index);
    const quote = reviewCommentQuote({ codeAnchor, paragraphText: code });
    const parsed = parseCodeReviewQuote(quote);
    assert.ok(parsed);
    assert.deepEqual(parsed.lines.filter(line => line.selected), [{ lineNumber: index + 1, text, selected: true }]);
    for (const line of parsed.lines) assert.equal(line.text, source[line.lineNumber - 1]);
  }
});

test("file RPC carries source identity and caps each transfer at 5 MB", () => {
  assert.throws(() => downloadChunkRpc.input.parse({
    path: "/tmp/file",
    offset: 0,
    fileVersion: "v1",
    length: FILE_TRANSFER_CHUNK_BYTES + 1,
  }));
  const parsed = downloadChunkRpc.input.parse({
    path: "/tmp/file",
    offset: 0,
    length: FILE_TRANSFER_CHUNK_BYTES,
    fileVersion: "v1",
  });
  assert.equal(parsed.fileVersion, "v1");
  assert.ok(downloadChunkRpc.output.safeParse(new Uint8Array([0, 255])).success);
  assert.equal(downloadChunkRpc.output.safeParse({ bytes: [0, 255] }).success, false);
});

test("native user cards defer to host-owned attachment rows", () => {
  assert.equal(userMessageHasHostAttachments({ text: "plain" }), false);
  assert.equal(userMessageHasHostAttachments({ text: "plain", images: [] }), false);
  assert.equal(userMessageHasHostAttachments({ text: "image", images: [{ mimeType: "image/png" }] }), true);
  assert.equal(userMessageHasHostAttachments({ text: "file", attachments: { count: 1 } }), true);
});

test("formatted reviews round-trip quotes, backslashes and multiline comments", () => {
  const text = formatReview([{
    id: "complex",
    agentId: "a",
    messageId: "m",
    paragraphIndex: 0,
    paragraphText: 'A "quoted" C:\\path',
    text: "first line\n\nsecond line",
    createdAt: "2026-09-22T00:00:00.000Z",
    revision: 1,
    status: "pending",
  }]);
  assert.deepEqual(parseReviewMessage(`Preface\n\n${text}`), {
    note: "Preface",
    entries: [{ quote: 'A "quoted" C:\\path', comment: "first line\n\nsecond line" }],
  });
});

test("streaming comments belong only to their mounted source", () => {
  const comment = reviewCommentSchema.parse({
    id: "streaming",
    agentId: "a",
    messageId: null,
    sourceKey: "source-a",
    paragraphIndex: 0,
    paragraphText: "same paragraph",
    text: "comment",
    createdAt: "2026-09-22T00:00:00.000Z",
    status: "pending",
  });
  assert.equal(commentBelongsToReviewSource(comment, null, "source-a"), true);
  assert.equal(commentBelongsToReviewSource(comment, null, "source-b"), false);
});

test("completed messages re-anchor streaming list-item comments", () => {
  const comment = reviewCommentSchema.parse({
    id: "list-streaming",
    agentId: "a",
    messageId: null,
    sourceKey: "source-a",
    paragraphIndex: 0,
    itemIndex: 1,
    paragraphText: "second item",
    text: "comment",
    createdAt: "2026-09-22T00:00:00.000Z",
    status: "pending",
  });
  assert.equal(findReviewCommentParagraphIndex(comment, ["intro", "- first item\n- second item"]), 1);
});

test("sent review detection never hides an incomplete or unrelated message", () => {
  for (const text of [
    'Review:\n[1] On: "Where is the button?"',
    'Review:\n\nSome instructions\n[1] On: "before"\nComment: "after"',
    'Review:\n\n[1] On: "before"\nComment: "after"\n\nKeep this question visible',
    'Review:\n\n[1] On: "before"\nComment: "after"\n[2] On: "incomplete"',
    'Review:\n[1] On: "before"\nComment: "missing end',
    'Review:\n[1] On: "before"\nComment: ""',
    'Review:\n[2] On: "before"\nComment: a partial copy',
  ]) {
    assert.equal(looksLikeSentReview(text), false, text);
  }
});

test("notes, legacy comments and JSON strings can share one review on Windows", () => {
  const text = 'Review:\r\nprevious context\r\n\r\nReview:\r\n\r\n[1] On: "one"\r\nComment: legacy\r\ncontinued\r\n\r\n[2] On: "two"\r\nComment: "current\\nline"';
  assert.equal(looksLikeSentReview(text), true);
  assert.deepEqual(parseReviewMessage(text), {
    note: "Review:\nprevious context",
    entries: [{ quote: "one", comment: "legacy\ncontinued" }, { quote: "two", comment: "current\nline" }],
  });
});

test("list anchors match the item text without losing Markdown or matching unrelated prose", () => {
  const anchor = { itemIndex: 0, paragraphIndex: 0, paragraphText: "A bold word" };
  assert.equal(findReviewCommentParagraphIndex(anchor, ["A bold word", "- A **bold** word"]), 1);
  assert.equal(locateListItem("- Other\n1. A **bold** word", 0, "A bold word"), 1);
  assert.equal(locateListItem("- Other\n1. A bold word\n2. A bold word", 0, "A bold word"), -1);
  assert.equal(findReviewCommentParagraphIndex(anchor, ["A bold word"]), -1);
  assert.equal(findReviewCommentParagraphIndex(anchor, ["- A bold wording"]), -1);
  assert.equal(findReviewCommentParagraphIndex(anchor, ["copy", "- A bold word", "- A bold word"]), -1);
});

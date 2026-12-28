import type { CompiledMarkdown } from "./markdown-compile.ts";

/** Reuse the parser's decision. A line with a preview or list spacing still
 * needs the block renderer, even if some of it looks like ordinary prose. */
export function singleLineTokens(document: CompiledMarkdown) {
  const [block] = document.blocks;
  if (document.blocks.length !== 1 || block.kind !== "p" || block.lines.length !== 1 ||
      /^\s*\d+[.)]\s/.test(block.lines[0])) return;
  const tokens = document.inline(block.lines[0]);
  return tokens.some(token => token.type === "image") ? undefined : tokens;
}

// iOS has no overflow-wrap. Give a long identifier break opportunities
// without allocating an array of words and whitespace for every text span.
export function iosWordBreaks(text: string): string {
  if (text.length < 14 || !/[._/\-][A-Za-z0-9]|[a-z0-9][A-Z]/.test(text)) return text;
  return text.replace(/\S{14,}/g, word => word.replace(/([._/\-](?=[A-Za-z0-9])|[a-z0-9](?=[A-Z]))/g, "$1\u200B"));
}

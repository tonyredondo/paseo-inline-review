import { appendReviewParagraph, isImageParagraph, locateReviewComment, type CommentAnchor } from "../shared/review.ts";
import { createStableReferenceDefinitions } from "./markdown-stream.ts";
import { reviewParagraphSource } from "../shared/markdown-parse.ts";

/** Project an open editor onto the current answer without changing its original anchor. */
export function locateDraft<T extends CommentAnchor>(
  anchor: T,
  atOpen: string | null,
  current: string,
  paragraphs: readonly string[],
  refs?: Map<string, string>,
): T | null {
  if (anchor.target?.kind === "response") return anchor;
  // Only an open editor has evidence of a continuous append. A short
  // persisted quote on its own cannot establish that the text grew in place.
  const paragraph = paragraphs[anchor.paragraphIndex];
  if (atOpen && !anchor.target && !anchor.codeAnchor && anchor.itemIndex == null &&
      paragraph !== anchor.paragraphText && paragraph?.startsWith(anchor.paragraphText) &&
      current.length > atOpen.length && current.startsWith(atOpen) && atOpen.trimEnd().endsWith(anchor.paragraphText)) {
    return { ...anchor, paragraphText: paragraph };
  }
  return locateReviewComment(anchor, paragraphs, refs);
}

export type StableParagraphDiagnostics = {
  updates: number;
  fullRebuilds: number;
  inspectedCharacters: number;
  materializedCharacters: number;
};

/**
 * Incremental counterpart to splitParagraphs for append-only assistant text.
 * Complete lines are inspected once; a non-append edit rebuilds the state.
 * The open paragraph is still materialized on every update because its text is
 * the value React renders, while completed paragraph strings remain stable.
 */
export function createStableParagraphs() {
  const definitions = createStableReferenceDefinitions();
  const imageRefs = new Map<number, Set<string>>();
  const images = new Set<number>();
  let refs = new Map<string, string>();
  let previousText = "";
  let processedOffset = 0;
  let committed: string[] = [];
  let grouped: string[] = [];
  let currentLines: string[] = [];
  let inFence = false;
  let fenceLength = 3;
  let inDetails = false;
  let lastResult: string[] = [];
  let hasUpdated = false;
  const diagnostics: StableParagraphDiagnostics = {
    updates: 0,
    fullRebuilds: 0,
    inspectedCharacters: 0,
    materializedCharacters: 0,
  };

  function reset(): void {
    images.clear();
    imageRefs.clear();
    processedOffset = 0;
    committed = [];
    grouped = [];
    currentLines = [];
    inFence = false;
    fenceLength = 3;
    inDetails = false;
  }

  function classify(index: number, labels: Map<string, string>): void {
    const chunk = committed[index];
    if (!chunk.includes("![")) return;
    const keys = new Set<string>();
    if (isImageParagraph(chunk, labels, keys)) images.add(index);
    else images.delete(index);
    if (keys.size) imageRefs.set(index, keys);
  }

  function appendCommitted(index: number): void {
    appendReviewParagraph(grouped, committed[index], images.has(index - 1), images.has(index));
  }

  function commitCurrent(): void {
    if (currentLines.length === 0) return;
    const chunk = reviewParagraphSource(currentLines.join("\n"));
    if (chunk.length > 0) {
      const index = committed.length;
      committed.push(chunk);
      classify(index, refs);
      appendCommitted(index);
    }
    currentLines = [];
  }

  function processCompleteLine(line: string): void {
    const fence = /^\s*(`{3,})/.exec(line);
    if (fence) {
      if (!inFence) {
        inFence = true;
        fenceLength = fence[1].length;
      } else if (fence[1].length >= fenceLength) {
        inFence = false;
      }
      currentLines.push(line);
      return;
    }
    if (!inFence) {
      if (/^\s*<details\b/i.test(line)) inDetails = true;
      else if (/^\s*<\/details>/i.test(line)) inDetails = false;
    }
    if (!inFence && !inDetails && line.trim().length === 0) {
      commitCurrent();
      return;
    }
    currentLines.push(line);
  }

  function update(text: string): string[] {
    diagnostics.updates += 1;
    if (hasUpdated && text === previousText) return lastResult;
    const next = definitions.update(text);
    if (!hasUpdated || !text.startsWith(previousText)) {
      reset();
      diagnostics.fullRebuilds += 1;
    } else if (next !== refs) {
      // Changing a URL does not split a gallery. Only the presence of
      // a referenced label changes whether its paragraph contains text.
      let regroup = false;
      for (const [index, keys] of imageRefs) {
        for (const key of keys) {
          if (refs.has(key) === next.has(key)) continue;
          const wasImage = images.has(index);
          classify(index, next);
          if (images.has(index) !== wasImage) regroup = true;
          break;
        }
      }
      if (regroup) {
        grouped = [];
        for (let i = 0; i < committed.length; i++) appendCommitted(i);
      }
    }
    refs = next;
    hasUpdated = true;

    let cursor = processedOffset;
    for (let newline = text.indexOf("\n", cursor); newline !== -1; newline = text.indexOf("\n", cursor)) {
      const line = text.slice(cursor, newline);
      diagnostics.inspectedCharacters += line.length + 1;
      processCompleteLine(line);
      cursor = newline + 1;
    }
    processedOffset = cursor;

    const suffix = text.slice(processedOffset);
    const pendingLines = suffix.length > 0 ? [...currentLines, suffix] : currentLines;
    const source = pendingLines.join("\n");
    diagnostics.materializedCharacters += source.length;
    const pending = reviewParagraphSource(source);
    lastResult = [...grouped];
    if (pending.length > 0) appendReviewParagraph(lastResult, pending, images.has(committed.length - 1), isImageParagraph(pending, refs));
    previousText = text;
    return lastResult;
  }

  return {
    update,
    get text() { return previousText; },
    get refs() { return refs; },
    diagnostics(): StableParagraphDiagnostics {
      return { ...diagnostics };
    },
  };
}

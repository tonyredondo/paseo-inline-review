import { appendReviewParagraph, isImageParagraph, locateReviewComment, type CommentAnchor } from "../shared/review.ts";
import { detachSnapshotRange } from "./stream-text.ts";
import { createStableReferenceDefinitions } from "./markdown-stream.ts";
import { createBlockScanner, reviewParagraphSource } from "../shared/markdown-parse.ts";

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
  let processedOffset = 0;
  let committed: string[] = [];
  let grouped: string[] = [];
  let currentStart = -1;
  let scope = createBlockScanner();
  let lastResult: string[] = [];
  let wasStreaming: boolean | undefined;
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
    currentStart = -1;
    scope = createBlockScanner();
  }

  function classify(index: number, labels: Map<string, string>): void {
    const chunk = committed[index];
    if (!chunk.startsWith("![") && !chunk.startsWith("[![")) return;
    const keys = new Set<string>();
    if (isImageParagraph(chunk, labels, keys)) images.add(index);
    else images.delete(index);
    if (keys.size) imageRefs.set(index, keys);
  }

  function appendCommitted(index: number): void {
    appendReviewParagraph(grouped, committed[index], images.has(index - 1), images.has(index));
  }

  function commit(source: string): void {
    const chunk = reviewParagraphSource(source);
    if (chunk.length > 0) {
      const index = committed.length;
      committed.push(chunk);
      classify(index, stream.refs);
      appendCommitted(index);
    }
  }

  function update(text: string, streaming = false): string[] {
    diagnostics.updates += 1;
    if (wasStreaming === streaming && text === stream.text) return lastResult;
    const next = definitions.update(text, streaming);
    // Both scanners consume the same snapshots. Reuse the exact prefix check.
    const { appendStart } = definitions;
    if (appendStart === null) {
      reset();
      diagnostics.fullRebuilds += 1;
    } else if (next !== stream.refs) {
      // Changing a URL does not split a gallery. Only the presence of
      // a referenced label changes whether its paragraph contains text.
      let regroup = false;
      for (const [index, keys] of imageRefs) {
        for (const key of keys) {
          if (stream.refs.has(key) === next.has(key)) continue;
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
    stream.refs = next;
    wasStreaming = streaming;

    let batch: string | undefined;
    // A snapshot can finish many paragraphs. Detach their shared range
    // once, only when we have something to keep across updates.
    const base = currentStart < 0 ? processedOffset : currentStart;
    let cursor = processedOffset;
    for (let newline = text.indexOf("\n", appendStart ?? 0); newline !== -1; newline = text.indexOf("\n", cursor)) {
      const line = text.slice(cursor, newline);
      diagnostics.inspectedCharacters += line.length + 1;
      if (line) scope.read(line);
      if ((!line || !line.trim()) && !scope.inside) {
        if (currentStart >= 0) {
          batch ??= base ? detachSnapshotRange(text.slice(base)) : text;
          // Exclude the newline immediately before the blank separator.
          commit(batch.slice(currentStart - base, cursor - base - 1));
        }
        currentStart = -1;
      } else if (currentStart < 0) {
        currentStart = cursor;
      }
      cursor = newline + 1;
    }
    processedOffset = cursor;

    // As with joining complete lines, omit the last line break until
    // more text arrives. Keep internal blank lines in fences and details.
    const source = currentStart < 0 ? text.slice(processedOffset)
      : text.slice(currentStart, processedOffset === text.length ? -1 : text.length);
    diagnostics.materializedCharacters += source.length;
    const pending = reviewParagraphSource(source);
    if (pending && !images.has(committed.length - 1)) {
      lastResult = grouped.concat([pending]);
    } else {
      lastResult = grouped.slice();
      if (pending) appendReviewParagraph(lastResult, pending, true, isImageParagraph(pending, stream.refs));
    }
    stream.text = text;
    return lastResult;
  }

  const stream = {
    update,
    text: "",
    refs: new Map<string, string>(),
    diagnostics(): StableParagraphDiagnostics {
      return { ...diagnostics };
    },
  };
  return stream as Readonly<typeof stream>;
}

import { collectReference } from "../shared/markdown-parse.ts";

// Published maps are snapshots. Mutable maps supplied by other callers
// must still be inspected if the same instance is reused after an edit.
const snapshots = new WeakSet<Map<string, string>>();

export function isReferenceSnapshot(refs: Map<string, string>): boolean {
  return snapshots.has(refs);
}

function sameDefinitions(left: Map<string, string>, right: Map<string, string>): boolean {
  if (left.size !== right.size) return false;
  for (const [label, target] of right) {
    if (left.get(label) !== target) return false;
  }
  return true;
}

/**
 * Keeps reference-link identity stable while streaming text appends ordinary
 * paragraphs. Markdown renderers use the map as a memo dependency, so
 * publishing a fresh equivalent map would invalidate every existing block.
 */
export function createStableReferenceDefinitions() {
  let current: Map<string, string> | null = null;
  let previousText: string | null = null;
  let committedEnd = 0;
  let committed = new Map<string, string>();
  let committedFence = "";
  let parses = 0;
  let publications = 0;
  let inspectedCharacters = 0;
  let fullScans = 0;

  function scanCompleteLines(text: string, completeEnd: number): void {
    while (committedEnd < completeEnd) {
      const newline = text.indexOf("\n", committedEnd);
      if (newline < 0 || newline >= completeEnd) break;
      const line = text.slice(committedEnd, newline);
      inspectedCharacters += newline - committedEnd + 1;
      committedFence = collectReference(line, committed, committedFence);
      committedEnd = newline + 1;
    }
  }

  function scan(text: string, streaming: boolean): Map<string, string> {
    if (previousText === null || !text.startsWith(previousText)) {
      fullScans += 1;
      committedEnd = 0;
      committed = new Map<string, string>();
      committedFence = "";
    }
    const completeEnd = text.lastIndexOf("\n") + 1;
    scanCompleteLines(text, completeEnd);

    const next = new Map(committed);
    // A reference can supply a file to a previously rendered image. Never
    // publish each prefix as a distinct filename while its line is arriving.
    if (!streaming && committedEnd < text.length) {
      const trailing = text.slice(committedEnd);
      inspectedCharacters += trailing.length;
      collectReference(trailing, next, committedFence);
    }
    previousText = text;
    return next;
  }

  return {
    update(text: string, streaming = false): Map<string, string> {
      parses += 1;
      const next = scan(text, streaming);
      if (current && sameDefinitions(current, next)) return current;
      current = next;
      if (current.size) snapshots.add(current);
      publications += 1;
      return current;
    },
    diagnostics(): {
      parses: number;
      publications: number;
      inspectedCharacters: number;
      fullScans: number;
    } {
      return { parses, publications, inspectedCharacters, fullScans };
    },
  };
}

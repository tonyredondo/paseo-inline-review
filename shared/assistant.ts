const MEMORY_CITATION_START = "<oai-mem-citation>";
const MEMORY_CITATION_END = "</oai-mem-citation>";
export const ASSISTANT_EDGE_SEPARATOR = /^(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/;

/** Mirrors Paseo hiding from the first memory marker through a valid trailing close. */
export function stripTrailingHiddenAssistantMetadata(text: string): string {
  if (!text.includes(MEMORY_CITATION_END)) return text;
  const normalized = text.replace(/\r\n/g, "\n");
  const closing = normalized.lastIndexOf(MEMORY_CITATION_END);
  if (closing < 0 || normalized.slice(closing + MEMORY_CITATION_END.length).trim().length > 0) {
    return text;
  }
  const opening = normalized.indexOf(MEMORY_CITATION_START);
  if (opening < 0 || opening > closing) return text;

  const visibleLines = normalized.slice(0, opening).split("\n");
  while (visibleLines.length > 0 && visibleLines[visibleLines.length - 1].trim().length === 0) {
    visibleLines.pop();
  }
  return visibleLines.join("\n");
}

// A projected reply can contain only a formatting rule or hidden metadata.
// The daemon and reader must agree on which reply can close a turn.
export function visibleReplyText(text: string): string {
  const visible = stripTrailingHiddenAssistantMetadata(text);
  return /[^\s*_-]/.test(visible) || hasNonSeparatorLine(visible) ? visible : "";
}

export function hasNonSeparatorLine(text: string): boolean {
  let lineStart = 0;
  while (lineStart <= text.length) {
    const newline = text.indexOf("\n", lineStart);
    const lineEnd = newline === -1 ? text.length : newline;
    const trimmed = text.slice(lineStart, lineEnd).trim();
    if (trimmed.length > 0 && !ASSISTANT_EDGE_SEPARATOR.test(trimmed)) return true;
    if (newline === -1) break;
    lineStart = newline + 1;
  }
  return false;
}

export function hashText(text: string): string {
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return `${text.length}:${(hash >>> 0).toString(16)}`;
}

/** Stable across virtualization, scoped to one agent by the comment store. */
export function completedSourceKey(timestamp: number, text: string): string {
  return `row:${timestamp}:${hashText(text)}`;
}

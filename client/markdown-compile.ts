import { parseBlocks, parseInline, type Block, type InlineToken } from "../shared/markdown-parse.ts";
import { isReferenceSnapshot } from "./markdown-stream.ts";

export type CompiledMarkdown = {
  blocks: Block[];
  inline(text: string): InlineToken[];
};

type ReferenceTable = { key: string; characters: number; users: number };
type CacheEntry = { document: CompiledMarkdown; characters: number; table?: ReferenceTable };
const completed = new Map<string, CacheEntry>();
let tables = new WeakMap<Map<string, string>, ReferenceTable>();
const MAX_CACHE_CHARACTERS = 2_000_000;
let cachedCharacters = 0;
let hits = 0;
let misses = 0;

function hashText(text: string): string {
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

function referenceTable(refs: Map<string, string>) {
  const cached = tables.get(refs);
  if (cached) return cached;
  // Both labels and destinations may contain "=". Preserve their boundaries.
  const data = JSON.stringify([...refs]);
  const table = { key: hashText(data), characters: data.length, users: 0 };
  if (isReferenceSnapshot(refs)) tables.set(refs, table);
  return table;
}

function createDocument(text: string, refs?: Map<string, string>): CompiledMarkdown {
  const inline = new Map<string, InlineToken[]>();
  return {
    blocks: parseBlocks(text, refs),
    inline(value: string): InlineToken[] {
      const cached = inline.get(value);
      if (cached) return cached;
      const tokens = parseInline(value, refs);
      inline.set(value, tokens);
      return tokens;
    },
  };
}

export function compileMarkdown(
  text: string,
  refs?: Map<string, string>,
  completedIdentity?: string,
): CompiledMarkdown {
  if (!completedIdentity) {
    misses += 1;
    return createDocument(text, refs);
  }
  const table = refs?.size ? referenceTable(refs) : undefined;
  const key = `${completedIdentity}:${hashText(text)}:${table?.key ?? ""}`;
  const cached = completed.get(key);
  if (cached) {
    hits += 1;
    completed.delete(key);
    completed.set(key, cached);
    return cached.document;
  }
  misses += 1;
  const document = createDocument(text, refs);
  const characters = text.length + key.length;
  completed.set(key, { document, characters, table });
  // Every paragraph in this answer retains the same definitions. Charge
  // them once, until the last cached paragraph using them is evicted.
  if (table && table.users++ === 0) cachedCharacters += table.characters;
  cachedCharacters += characters;
  while (cachedCharacters > MAX_CACHE_CHARACTERS && completed.size > 0) {
    const oldest = completed.keys().next().value as string | undefined;
    if (!oldest) break;
    const removed = completed.get(oldest)!;
    completed.delete(oldest);
    cachedCharacters -= removed.characters;
    if (removed.table && --removed.table.users === 0) cachedCharacters -= removed.table.characters;
  }
  return document;
}

export function clearMarkdownCache(): void {
  completed.clear();
  tables = new WeakMap();
  cachedCharacters = 0;
  hits = 0;
  misses = 0;
}

export function markdownCacheDiagnostics() {
  return { entries: completed.size, cachedCharacters, hits, misses };
}

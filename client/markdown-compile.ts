import { parseBlocks, parseInline, type Block, type InlineToken } from "../shared/markdown-parse.ts";
import { isReferenceSnapshot } from "./markdown-stream.ts";

export type CompiledMarkdown = {
  blocks: Block[];
  inline(text: string): InlineToken[];
};

type ReferenceTable = { key: string; characters: number; users: number };
type CacheEntry = {
  identity: string;
  key: string;
  text?: string;
  document: CompiledMarkdown;
  characters: number;
  table?: ReferenceTable;
};
// An index into the same bounded LRU. A remount (including Parts → Full)
// can compare the source directly before computing a key for another version.
const recent = new Map<string, CacheEntry>();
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
  // Most rows contain at most one line. Keep it directly and allocate
  // a table only if the renderer requests another distinct value.
  let first: string | undefined;
  let tokens: InlineToken[];
  let more: Map<string, InlineToken[]> | undefined;
  return {
    blocks: parseBlocks(text, refs),
    inline(value: string): InlineToken[] {
      if (value === first) return tokens;
      if (first === undefined) {
        tokens = parseInline(value, refs);
        first = value;
        return tokens;
      }
      const cached = more?.get(value);
      if (cached) return cached;
      const parsed = parseInline(value, refs);
      (more ??= new Map()).set(value, parsed);
      return parsed;
    },
  };
}

function reuse(entry: CacheEntry): CompiledMarkdown {
  hits++;
  completed.delete(entry.key);
  completed.set(entry.key, entry);
  return entry.document;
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
  const last = recent.get(completedIdentity);
  if (last && last.table === table && last.text === text) return reuse(last);
  const key = `${completedIdentity}:${hashText(text)}:${table?.key ?? ""}`;
  const cached = completed.get(key);
  if (cached) return reuse(cached);
  misses += 1;
  const document = createDocument(text, refs);
  const characters = text.length + key.length;
  // Invisible rows, such as reference definitions, have no rendered source to retain.
  const entry = { identity: completedIdentity, key, text: document.blocks.length ? text : undefined, document, characters, table };
  completed.set(key, entry);
  if (entry.text !== undefined) recent.set(completedIdentity, entry);
  // Every paragraph in this answer retains the same definitions. Charge
  // them once, until the last cached paragraph using them is evicted.
  if (table && table.users++ === 0) cachedCharacters += table.characters;
  cachedCharacters += characters;
  while (cachedCharacters > MAX_CACHE_CHARACTERS && completed.size > 0) {
    const removed = completed.values().next().value!;
    completed.delete(removed.key);
    if (recent.get(removed.identity) === removed) recent.delete(removed.identity);
    cachedCharacters -= removed.characters;
    if (removed.table && --removed.table.users === 0) cachedCharacters -= removed.table.characters;
  }
  return document;
}

export function clearMarkdownCache(): void {
  completed.clear();
  recent.clear();
  tables = new WeakMap();
  cachedCharacters = 0;
  hits = 0;
  misses = 0;
}

export function markdownCacheDiagnostics() {
  return { entries: completed.size, cachedCharacters, hits, misses };
}

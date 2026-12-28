import { parseBlocks, parseInline, type Block, type InlineToken } from "../shared/markdown-parse.ts";
import { isReferenceSnapshot } from "./markdown-stream.ts";

export type CompiledMarkdown = {
  blocks: Block[];
  inline(text: string): InlineToken[];
};

type ReferenceTable = { key: string; characters: number; users: number };
type CacheEntry = {
  identity: string;
  text: string;
  document: CompiledMarkdown;
  table?: ReferenceTable;
};
const completed = new Set<CacheEntry>();
// Most identities have one immutable version. A second version (an
// edited file, for example) promotes just that entry to a text index.
const versions = new Map<string, CacheEntry | Map<string, CacheEntry>>();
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
  // Keep the text as its own key. The engine can compare exact sources
  // natively, without copying or hashing the whole file on every remount.
  const identity = table ? `${table.key}:${completedIdentity}` : `:${completedIdentity}`;
  const rows = versions.get(identity);
  const cached = rows instanceof Map ? rows.get(text) : rows?.text === text ? rows : undefined;
  if (cached) {
    hits++;
    completed.delete(cached);
    completed.add(cached);
    return cached.document;
  }
  misses += 1;
  const document = createDocument(text, refs);
  const entry = { identity, text, document, table };
  if (!rows) versions.set(identity, entry);
  else if (rows instanceof Map) rows.set(text, entry);
  else versions.set(identity, new Map([[rows.text, rows], [text, entry]]));
  completed.add(entry);
  // Every paragraph in this answer retains the same definitions. Charge
  // them once, until the last cached paragraph using them is evicted.
  if (table && table.users++ === 0) cachedCharacters += table.characters;
  cachedCharacters += identity.length + text.length;
  while (cachedCharacters > MAX_CACHE_CHARACTERS && completed.size > 0) {
    const removed = completed.values().next().value!;
    completed.delete(removed);
    const bucket = versions.get(removed.identity);
    if (bucket instanceof Map) {
      bucket.delete(removed.text);
      if (bucket.size === 1) versions.set(removed.identity, bucket.values().next().value!);
    } else versions.delete(removed.identity);
    cachedCharacters -= removed.identity.length + removed.text.length;
    if (removed.table && --removed.table.users === 0) cachedCharacters -= removed.table.characters;
  }
  return document;
}

export function clearMarkdownCache(): void {
  completed.clear();
  versions.clear();
  tables = new WeakMap();
  cachedCharacters = 0;
  hits = 0;
  misses = 0;
}

export function markdownCacheDiagnostics() {
  return { entries: completed.size, cachedCharacters, hits, misses };
}

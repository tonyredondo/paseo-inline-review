import { classifyLocalFileLink, type Block, type InlineToken } from "../shared/markdown-parse.ts";
import type { CommentAnchor, ReviewComment } from "../shared/review.ts";
import { compileMarkdown } from "./markdown-compile.ts";
import { linkRuns } from "./link-targets.ts";

type Section = { title: string; preview: string; paragraph: number; block: number };
type Row = { blocks: Block[]; owners: number[] };
export type ReadingPlan = { sections: Section[]; rows: Row[] };
export type SectionHeader = Section & { id: number; pending: number; open: boolean; editing: boolean };
// null renders the original block. Never renumber a paragraph or Markdown path.
export type ReadingRow = (SectionHeader | "hidden" | null)[];

/** Leave room for the host's header and composer on both native and web. */
export function needsReadingControl(contentHeight: number, windowHeight: number) {
  return windowHeight > 0 && contentHeight > windowHeight * 0.75;
}

// Never turn an interactive heading into a toggle, or present struck-out
// words as a claim. A link in a preview still works in the expanded body.
function plainLabel(tokens: InlineToken[], heading: boolean): string | null {
  let text = "";
  const runs = heading ? linkRuns(tokens, href => classifyLocalFileLink(href, { workspaceRoot: "/" })) : tokens;
  for (const token of runs) {
    if (token.type === "image" || token.type === "footnoteRef" || token.type === "strike" ||
        (heading && token.type === "link")) return null;
    if (token.type === "break") text += " ";
    else if ("tokens" in token && token.tokens) {
      const nested = plainLabel(token.tokens, heading);
      if (nested === null) return null;
      text += nested;
    } else text += token.text;
  }
  return text;
}

function isBody(block: Block) {
  if (block.kind === "heading" || block.kind === "hr") return false;
  if ("text" in block) return !!block.text.trim();
  if ("lines" in block) return block.lines.some(line => line.trim());
  return true;
}

export function hasReadingHeading(source: string) {
  return /^(?: {0,3}#{1,6}\s|(?:=+|-+)[ \t]*$)/m.test(source);
}

/** Work only on finished cards. Use the same parsed blocks and identities as
 * MarkdownText, including when headings and their bodies share a paragraph. */
export function buildReadingPlan(
  paragraphs: readonly string[], refs: Map<string, string>, identity: string, source: string,
): ReadingPlan | null {
  // Inspect indentation before paragraph trimming. HTML code examples
  // aren't recognized by our block parser.
  if (!hasReadingHeading(source) ||
      /^(?:[ \t]*<(?:pre|code)\b|(?: {4}|\t)[ \t]*#{1,6}\s)/im.test(source)) return null;

  const headings: Extract<Block, { kind: "heading" }>[] = [];
  const docs = paragraphs.map((text, i) => {
    const doc = compileMarkdown(text, refs, `${identity}:${i}`);
    for (const block of doc.blocks) if (block.kind === "heading") headings.push(block);
    return doc;
  });
  if (headings.length < 2) return null;
  // A single H1 is the title, not a sibling of the sections below it.
  if (headings[0].level === 1 && headings.slice(1).every(b => b.level > 1)) headings.shift();
  const level = headings.reduce((min, b) => Math.min(min, b.level), 6);
  if (headings[0].level !== level || headings.filter(b => b.level === level).length < 2) return null;

  const sections: Section[] = [];
  const rows: Row[] = [];
  const titles = new Set<string>();
  let hasBody = false;
  for (let paragraph = 0; paragraph < docs.length; paragraph++) {
    const doc = docs[paragraph];
    const owners: number[] = [];
    for (let block = 0; block < doc.blocks.length; block++) {
      const b = doc.blocks[block];
      if (b.kind === "heading" && b.level === level) {
        const title = plainLabel(doc.inline(b.text), true)?.trim().replace(/\s+/g, " ");
        if (!title) return null;
        const key = title.toLowerCase();
        if (titles.has(key) || (sections.length && !hasBody)) return null;
        titles.add(key);
        sections.push({ title, preview: "", paragraph, block });
        hasBody = false;
      } else if (sections.length && !hasBody && isBody(b)) {
        hasBody = true;
        if (b.kind === "p") {
          const line = plainLabel(doc.inline(b.lines[0]), false)?.trim() ?? "";
          const prefix = line.length > 160 ? line.match(/^.{1,160}(?=\s)/u)?.[0] : line;
          if (prefix) sections[sections.length - 1].preview = prefix === line ? line : prefix + "…";
        }
      }
      owners.push(sections.length - 1);
    }
    rows.push({ blocks: doc.blocks, owners });
  }
  return hasBody ? { sections, rows } : null;
}

/** Targets store block paths, but list items and code blocks are numbered
 * independently within each paragraph. A plain comment covers the passage. */
export function sectionsForAnchor(plan: ReadingPlan, anchor: CommentAnchor): number[] {
  const row = plan.rows[anchor.paragraphIndex];
  if (!row) return [];
  const { target, codeAnchor, itemIndex } = anchor;
  if (target && target.kind !== "response") return [row.owners[target.path[0]]];
  if (codeAnchor || itemIndex != null) {
    let remaining = codeAnchor?.blockIndex ?? itemIndex!;
    for (const [i, block] of row.blocks.entries()) {
      if (codeAnchor && block.kind === "code") remaining--;
      if (!codeAnchor && (block.kind === "ordered" || block.kind === "bullet")) remaining -= block.items.length;
      if (remaining < 0) return [row.owners[i]];
    }
  }
  return [...new Set(row.owners)];
}

export function projectSections(
  plan: ReadingPlan,
  expanded: ReadonlySet<number>,
  comments: ReadonlyMap<number, readonly ReviewComment[]>,
  editor: CommentAnchor | null,
): ReadingRow[] {
  const headers = plan.sections.map((section, id) => ({
    ...section, id, pending: 0, open: expanded.has(id), editing: false,
  }));
  for (const list of comments.values()) {
    for (const comment of list) {
      if (comment.status !== "pending") continue;
      for (const id of sectionsForAnchor(plan, comment)) {
        if (headers[id]) headers[id].pending++;
      }
    }
  }
  if (editor) {
    for (const id of sectionsForAnchor(plan, editor)) {
      if (headers[id]) headers[id].open = headers[id].editing = true;
    }
  }
  return plan.rows.map(({ owners }, paragraph) => owners.map((id, block) => {
    const header = headers[id];
    if (!header) return null;
    if (header.paragraph === paragraph && header.block === block) return header;
    return header.open ? null : "hidden";
  }));
}

// A long answer is split into virtual cells. A single projection keeps the
// heading, distant body, editor and pending counts in sync across recycling.
export type ReaderSections = ReturnType<typeof readerSections>;
export function readerSections(plan: ReadingPlan, sliced: boolean, initial?: { parts: boolean; expanded: ReadonlySet<number> }) {
  type State = { parts?: boolean; expanded: ReadonlySet<number>; preferred?: boolean };
  let state: State = initial ?? { expanded: new Set() };
  const listeners = new Set<() => void>();
  const editors = new Map<number, CommentAnchor>();
  type Comments = ReadonlyMap<number, readonly ReviewComment[]>;
  let cached: { comments: Comments; rows: ReadingRow[] } | undefined;
  function change(next: State) {
    state = next;
    cached = undefined;
    for (const listener of listeners) listener();
  }
  function expand(ids: number[]) {
    const next = new Set(state.expanded);
    for (const id of ids) if (plan.sections[id]) next.add(id);
    return next;
  }
  return {
    plan, sliced,
    current: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    prefer(value: boolean) {
      if (state.preferred !== value) change({ ...state, preferred: value });
    },
    choose(parts: boolean, expanded: ReadonlySet<number>) {
      change({ ...state, parts, expanded });
    },
    reveal(paragraph: number) {
      const expanded = expand(plan.rows[paragraph]?.owners ?? []);
      if (expanded.size === state.expanded.size) return false;
      change({ ...state, expanded });
      return true;
    },
    edit(offset: number, anchor: CommentAnchor | null) {
      if (!anchor) {
        if (editors.delete(offset)) change({ ...state });
      } else if (editors.get(offset) !== anchor) {
        editors.set(offset, anchor);
        change({ ...state, expanded: expand(sectionsForAnchor(plan, anchor)) });
      }
    },
    project(comments: Comments) {
      if (cached?.comments === comments) return cached.rows;
      const rows = projectSections(plan, state.expanded, comments, null);
      for (const anchor of editors.values()) for (const id of sectionsForAnchor(plan, anchor)) {
        const section = plan.sections[id];
        const header = section && rows[section.paragraph][section.block];
        if (header && header !== "hidden") header.editing = true;
      }
      cached = { comments, rows };
      return rows;
    },
  };
}

/**
 * Pure markdown parsing for the inline-review plugin. No runtime imports, so
 * this module is testable with plain Node (node --test with type stripping)
 * and safe to use from both plugin runtimes.
 *
 * Supported: fenced code blocks, ATX headings, bullet lists (with nesting and
 * task items), ordered lists, block quotes, GFM tables (with alignment), GFM
 * tables with header-only rows, horizontal rules, paragraphs with hard line
 * breaks, and inline tokens: bold, italic, inline code, strikethrough, links,
 * images, and bare-URL autolinks.
 */

export type InlineToken =
  | { type: "text"; text: string }
  | { type: "break" }
  | { type: "bold"; text: string; tokens: InlineToken[] }
  | { type: "italic"; text: string; tokens: InlineToken[] }
  | { type: "code"; text: string }
  | { type: "strike"; text: string; tokens: InlineToken[] }
  | { type: "link"; text: string; url: string; tokens?: InlineToken[] }
  | { type: "image"; alt: string; url: string; linkUrl?: string }
  | { type: "footnoteRef"; label: string };

export type ListItem = {
  level: number;
  task: boolean;
  checked: boolean;
  spans: InlineToken[];
};

export type TableCell = { text: string; spans: InlineToken[]; align: "left" | "center" | "right" };

export type Block =
  | { kind: "p"; lines: string[] }
  | { kind: "code"; text: string; language: string | null }
  | { kind: "heading"; level: number; text: string }
  | { kind: "bullet"; items: ListItem[] }
  | { kind: "ordered"; items: { marker: string; level: number; spans: InlineToken[] }[] }
  | { kind: "quote"; depth: number; text: string }
  | { kind: "alert"; alertType: "note" | "tip" | "important" | "warning" | "caution"; lines: string[] }
  | { kind: "details"; summary: string; lines: string[] }
  | { kind: "footnote"; label: string; text: string }
  | { kind: "table"; header: TableCell[]; rows: TableCell[][] }
  | { kind: "hr" };

const fencePattern = /^\s*(`{3,})/;
const indentedCodePattern = /^(?:    |\t)/;
const headingPattern = /^(#{1,6})\s+(.*)$/;
const bulletPattern = /^(\s*)[-*+]\s+(.*)$/;
const orderedPattern = /^(\s*)(\d+)[.)]\s+(.*)$/;
const quotePattern = /^(\s*)(>+)\s?(.*)$/;
const hrPattern = /^\s*(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/;
const detailsOpenPattern = /^\s*<details\b/i;
const detailsClosePattern = /^\s*<\/details>/i;
const summaryPattern = /^\s*<summary>(.*)<\/summary>\s*$/i;
const footnoteDefPattern = /^\s*\[\^([^\]]+)\]:\s*(.*)$/;

function cellText(value: string): string {
  return value.trim().replace(/\\\|/g, "|");
}

function splitTableRow(line: string): string[] | null {
  if (!line.includes("|") || headingPattern.test(line) || quotePattern.test(line) ||
      bulletPattern.test(line) || orderedPattern.test(line) || fencePattern.test(line)) return null;
  const row = line.trim();
  const cells: string[] = [];
  let start = 0;
  // Only actual delimiters set the column for a review. An unfinished
  // code span in a streaming row must not hide the rest of the columns.
  for (const match of row.matchAll(/\\.|`[^`]+`|\|/g)) {
    if (match[0] !== "|") continue;
    if (match.index > 0) cells.push(cellText(row.slice(start, match.index)));
    start = match.index + 1;
  }
  if (start === 0) return null;
  if (start < row.length) cells.push(cellText(row.slice(start)));
  return cells.length ? cells : null;
}

function tableHeader(line: string, separator: string | undefined) {
  if (!separator?.includes("|") || !/^[\s:|-]+$/.test(separator)) return null;
  const columns = separator.trim().replace(/^\||\|$/g, "").split("|").map(cell => cell.trim());
  if (!columns.every(cell => /^:?-+:?$/.test(cell))) return null;
  const names = splitTableRow(line);
  return names?.length === columns.length ? { names, columns } : null;
}

function parseAlignment(separatorCell: string): "left" | "center" | "right" {
  const left = separatorCell.startsWith(":");
  const right = separatorCell.endsWith(":");
  if (left && right) return "center";
  if (right) return "right";
  return "left";
}

function makeCells(
  texts: string[],
  alignments: ("left" | "center" | "right")[],
): TableCell[] {
  return texts.map((text, index) => ({
    text,
    spans: parseInline(text),
    align: alignments[index] ?? "left",
  }));
}

function isTaskItem(text: string): { task: boolean; checked: boolean; rest: string } {
  const match = /^\[( |x|X)\]\s+(.*)$/.exec(text);
  if (match) return { task: true, checked: match[1] !== " ", rest: match[2] };
  return { task: false, checked: false, rest: text };
}

export function parseBlocks(text: string): Block[] {
  const blocks: Block[] = [];
  const lines = text.split(/\r?\n/);
  let index = 0;

  while (index < lines.length) {
    const line = lines[index];
    if (line.trim().length === 0) {
      index += 1;
      continue;
    }
    if (detailsOpenPattern.test(line)) {
      // <details>/<summary> collapsible section. Body lines are kept for the
      // renderer to parse as nested markdown.
      index += 1;
      const inner: string[] = [];
      while (index < lines.length && !detailsClosePattern.test(lines[index])) {
        inner.push(lines[index]);
        index += 1;
      }
      if (index < lines.length) index += 1; // consume </details>
      let summary = "";
      const body: string[] = [];
      for (const innerLine of inner) {
        const summaryMatch = summaryPattern.exec(innerLine);
        if (summaryMatch) {
          summary = summaryMatch[1];
        } else if (!summary && /^\s*<summary>/i.test(innerLine)) {
          // Summary split across lines: capture tag lines into the summary.
          continue;
        } else {
          body.push(innerLine);
        }
      }
      blocks.push({ kind: "details", summary, lines: body });
      continue;
    }
    const openFence = fencePattern.exec(line);
    if (openFence) {
      // CommonMark: a fence is closed only by a backtick run at least as
      // long as the opener — so ````markdown blocks can contain ``` code.
      const fenceLength = openFence[1].length;
      const closeFence = new RegExp("^\\s*`{" + fenceLength + ",}");
      const language = /^\s*`{3,}\s*([\w#+.-]*)/.exec(line)?.[1] ?? null;
      index += 1;
      const code: string[] = [];
      while (index < lines.length && !closeFence.test(lines[index])) {
        code.push(lines[index]);
        index += 1;
      }
      index += 1; // consume the closing fence, or run past the end while streaming
      blocks.push({ kind: "code", text: code.join("\n"), language: language && language.length > 0 ? language : null });
      continue;
    }
    const table = tableHeader(line, lines[index + 1]);
    if (table) {
      const alignments = table.columns.map(parseAlignment);
      const header = makeCells(table.names, alignments);
      index += 2;
      const rows: TableCell[][] = [];
      while (index < lines.length) {
        const cells = splitTableRow(lines[index]);
        if (!cells) break;
        // GFM pads short rows with empty cells.
        while (cells.length < header.length) cells.push("");
        rows.push(makeCells(cells, alignments));
        index += 1;
      }
      blocks.push({ kind: "table", header, rows });
      continue;
    }
    if (hrPattern.test(line)) {
      blocks.push({ kind: "hr" });
      index += 1;
      continue;
    }
    const heading = headingPattern.exec(line);
    if (heading) {
      blocks.push({ kind: "heading", level: heading[1].length, text: heading[2] });
      index += 1;
      continue;
    }
    const footnoteDef = footnoteDefPattern.exec(line);
    if (footnoteDef) {
      const label = footnoteDef[1];
      const content: string[] = [footnoteDef[2]];
      index += 1;
      while (index < lines.length && lines[index].trim().length > 0 && !quotePattern.test(lines[index]) && !fencePattern.test(lines[index])) {
        content.push(lines[index].replace(/^(?:    |\t)?/, ""));
        index += 1;
      }
      blocks.push({ kind: "footnote", label, text: content.join(" ").trim() });
      continue;
    }
    if (quotePattern.test(line)) {
      const first = quotePattern.exec(line)!;
      const depth = Math.min(4, first[2].length);
      const parts: string[] = [first[3]];
      index += 1;
      // Contiguous lines of the SAME depth merge; a depth change starts a
      // new nested quote block (renderer indents by depth).
      while (index < lines.length && quotePattern.test(lines[index])) {
        const match = quotePattern.exec(lines[index])!;
        if (Math.min(4, match[2].length) !== depth) break;
        parts.push(match[3]);
        index += 1;
      }
      // GitHub alerts: "> [!NOTE]" etc. become their own block with an icon.
      const alertMatch = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(.*)$/i.exec(parts[0].trim());
      if (alertMatch) {
        const alertLines = [alertMatch[2], ...parts.slice(1)].filter((part) => part.length > 0);
        blocks.push({
          kind: "alert",
          alertType: alertMatch[1].toLowerCase() as "note" | "tip" | "important" | "warning" | "caution",
          lines: alertLines,
        });
      } else {
        blocks.push({ kind: "quote", depth, text: parts.join("\n") });
      }
      continue;
    }
    const bullet = bulletPattern.exec(line);
    if (bullet) {
      const items: ListItem[] = [];
      while (index < lines.length && bulletPattern.test(lines[index]) && !fencePattern.test(lines[index])) {
        const match = bulletPattern.exec(lines[index])!;
        const indent = match[1].replace(/\t/g, "  ").length;
        const level = Math.min(4, Math.floor(indent / 2));
        const task = isTaskItem(match[2]);
        const content: string[] = [task.rest];
        index += 1;
        consumeListContinuation(lines, index, (nextIndex, extraLines) => {
          index = nextIndex;
          content.push(...extraLines);
        });
        items.push({
          level,
          task: task.task,
          checked: task.checked,
          spans: parseInline(content.join("\n")),
        });
      }
      blocks.push({ kind: "bullet", items });
      continue;
    }
    const ordered = orderedPattern.exec(line);
    if (ordered) {
      const items: { marker: string; level: number; spans: InlineToken[] }[] = [];
      while (index < lines.length && orderedPattern.test(lines[index]) && !fencePattern.test(lines[index])) {
        const match = orderedPattern.exec(lines[index])!;
        const indent = match[1].replace(/\t/g, "  ").length;
        const content: string[] = [match[3]];
        index += 1;
        consumeListContinuation(lines, index, (nextIndex, extraLines) => {
          index = nextIndex;
          content.push(...extraLines);
        });
        items.push({ marker: match[2], level: Math.min(4, Math.floor(indent / 2)), spans: parseInline(content.join("\n")) });
        index = index;
      }
      blocks.push({ kind: "ordered", items });
      continue;
    }
    // Indented code blocks (4 spaces / tab) — CommonMark requires the block
    // not to interrupt a paragraph, so only after a blank line or at the start.
    if (
      indentedCodePattern.test(line) &&
      !bulletPattern.test(line) &&
      !orderedPattern.test(line) &&
      !quotePattern.test(line) &&
      (index === 0 || lines[index - 1].trim().length === 0)
    ) {
      const code: string[] = [];
      while (
        index < lines.length &&
        indentedCodePattern.test(lines[index]) &&
        lines[index].trim().length > 0
      ) {
        code.push(lines[index].replace(/^(?:    |\t)/, ""));
        index += 1;
      }
      blocks.push({ kind: "code", text: code.join("\n"), language: null });
      continue;
    }
    if (refDefPattern.test(line)) {
      index += 1;
      continue;
    }
    const paragraph: string[] = [];
    while (
      index < lines.length &&
      lines[index].trim().length > 0 &&
      !fencePattern.test(lines[index]) &&
      !headingPattern.test(lines[index]) &&
      !footnoteDefPattern.test(lines[index]) &&
      !refDefPattern.test(lines[index]) &&
      !quotePattern.test(lines[index]) &&
      !(bulletPattern.test(lines[index]) && !fencePattern.test(lines[index])) &&
      !(orderedPattern.test(lines[index]) && !fencePattern.test(lines[index])) &&
      !hrPattern.test(lines[index]) &&
      !tableHeader(lines[index], lines[index + 1])
    ) {
      paragraph.push(lines[index]);
      index += 1;
      // Setext heading: a paragraph line followed by a === or --- underline.
      if (
        paragraph.length > 0 &&
        index < lines.length &&
        /^(=+|-+)\s*$/.test(lines[index])
      ) {
        blocks.push({
          kind: "heading",
          level: lines[index].trim().startsWith("=") ? 1 : 2,
          text: paragraph.join(" "),
        });
        paragraph.length = 0;
        index += 1;
        break;
      }
    }
    if (paragraph.length > 0) blocks.push({ kind: "p", lines: paragraph });
  }
  return blocks;
}

// Links, images and linked thumbnails use the same destination grammar.
// Angle brackets allow spaces. The bare form also accepts balanced filename
// suffixes such as "(1)" and "(copy(2))" without consuming the next image.
const destination = /\([ \t]*(<[^>\n]*>|(?:[^\s()<>]|\((?:[^\s()<>]|\([^\s()<>]*\))*\))+)(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'|\([^()\n]*\)))?[ \t]*\)/.source;
const linkLabel = /\[((?:[^\[\]\n]|\[[^\[\]\n]*\])*)\]/.source;
const reference = /\[([^\]\n]*)\]/.source;
const imageDestination = "(?:" + destination + "|" + reference + ")";
// Paseo escapes closing parentheses on provider paths but leaves opening
// parentheses and relative filename spaces literal. Only try this after a
// normal destination fails. Never span a closing delimiter or the next image.
const providerImagePath = /\(((?:[^)\n<>"\[\]]|\[[^\[\]()\n]*\])+)\)/.source;
const imageFileSuffix = /\.(?:avif|bmp|gif|heic|jpe?g|png|tiff?|webp|bin)$/i;
const partialImage = /\([ \t]*<?data:image\/[^\s)<>]*$/.source;
const quotedImage = new RegExp("!" + linkLabel + "(?:" + destination + "|" + partialImage + ")", "gi");

/** Leave original anchors intact. Only the short quote needs a readable
 * substitute for an embedded image, including a URL still streaming in. */
export function compactQuotedImages(text: string): string {
  if (!/data:image\//i.test(text)) return text;
  return text.replace(quotedImage, (markup, alt: string, url?: string) => {
    if (url && !/^<?data:image\//i.test(url)) return markup;
    // Older quotes can end mid-URL at the character limit.
    return `[${alt.trim() || "Image"}]${url ? "" : "…"}`;
  }).replace(/<?data:image\/[^\s,<>]+,[^\s)<>]*>?/gi, "…");
}

const inlinePattern = new RegExp([
  /\*\*(?:[^*]|\*(?!\*))+\*\*|__[^_]+__|~~[^~]+~~|`[^`]+`|\*[^*\n]+\*|_[^_\n]+_|<br\s*\/?>/.source,
  /\[!/.source + linkLabel + imageDestination + "?" + /\]/.source + imageDestination,
  /(!?)/.source + linkLabel + destination,
  "!" + linkLabel + "(?:" + reference + "|" + providerImagePath + ")?",
  /\[[^\]]+\]\[[^\]]*\]|\[\^[^\]\s]+\]|\[[^\]]+\]|<https?:\/\/[^>\s]+>|https?:\/\/[^\s]+|www\.[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+(?:\/[^\s)]*)?|[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/.source,
].join("|"), "g");

/**
 * Consumes wrapped and indented continuation lines of a list item:
 * - indented non-blank lines attach to the current item;
 * - after a blank line, further INDENTED lines still belong to the item
 *   (multi-paragraph items); any other line ends the item.
 */
function consumeListContinuation(
  lines: string[],
  startIndex: number,
  accept: (nextIndex: number, extraLines: string[]) => void,
): void {
  let index = startIndex;
  const extra: string[] = [];
  while (index < lines.length) {
    const line = lines[index];
    if (line.trim().length === 0) {
      const next = lines[index + 1];
      if (
        next !== undefined &&
        /^[ ]{2,}|\t/.test(next) &&
        !bulletPattern.test(next) &&
        !orderedPattern.test(next) &&
        !fencePattern.test(next)
      ) {
        extra.push("");
        index += 1;
        continue;
      }
      break;
    }
    if (
      fencePattern.test(line) ||
      headingPattern.test(line) ||
      quotePattern.test(line) ||
      bulletPattern.test(line) ||
      orderedPattern.test(line) ||
      hrPattern.test(line)
    ) {
      break;
    }
    if (/^[ ]{2,}|\t/.test(line)) {
      extra.push(line.replace(/^(?: {2}|\t+)/, ""));
      index += 1;
      continue;
    }
    break;
  }
  if (extra.length > 0) accept(index, extra);
}

/** Reference link definition lines are removed from rendering and resolved. */
const refDefPattern = /^\s{0,3}\[(?!\^)([^\]]+)\]:[ \t]*(?:<([^>\n]+)>(?=\s|$)|([^\s<]\S*))/;

export function collectReference(line: string, refs: Map<string, string>): void {
  const match = refDefPattern.exec(line);
  if (match) refs.set(match[1].toLowerCase(), match[2] ?? match[3]);
}

/** A definition is invisible between photos. Preserve the exact source
 * of other passages, including prose, code, footnotes and details. */
export function reviewParagraphSource(source: string): string {
  const raw = source.trim();
  if (!raw.includes("]:") || !(raw.startsWith("[") || raw.startsWith("!["))) return raw;
  const visible = source.trimEnd().split("\n").filter(line => !refDefPattern.test(line));
  return visible.every(line => /^\s*\[?!\[/.test(line)) ? visible.join("\n").trim() : raw;
}

export function extractRefDefs(text: string): Map<string, string> {
  const refs = new Map<string, string>();
  const lines = text.split("\n");
  let inFence = false;
  let fenceLength = 3;
  for (const line of lines) {
    const fence = /^\s*(`{3,})/.exec(line);
    if (fence) {
      if (!inFence) {
        inFence = true;
        fenceLength = fence[1].length;
      } else if (fence[1].length >= fenceLength) {
        inFence = false;
      }
      continue;
    }
    if (inFence) continue;
    collectReference(line, refs);
  }
  return refs;
}

/** Replaces backslash escapes with sentinels so they never match a pattern. */
function maskEscapes(text: string): { masked: string; restore: (value: string) => string } {
  const escaped: string[] = [];
  const masked = text.replace(/\\([\\`*_{}\[\]()#+\-.!>~])/g, (_match, character: string) => {
    escaped.push(character);
    return `\u0000${escaped.length - 1}\u0000`;
  });
  return {
    masked,
    restore: (value: string) =>
      value.replace(/\u0000(\d+)\u0000/g, (_match, index: string) => escaped[Number(index)] ?? ""),
  };
}

/** Tokenizes one line of text into typed inline spans. */
const emojiShortcodes: Record<string, string> = {
  tada: "\u{1F389}", rocket: "\u{1F680}", fire: "\u{1F525}", bug: "\u{1F41B}",
  warning: "\u26A0\uFE0F", white_check_mark: "\u2705", x: "\u274C", question: "\u2753",
  exclamation: "\u2757", heavy_check_mark: "\u2714\uFE0F", heart: "\u2764\uFE0F",
  star: "\u2B50", wrench: "\u1F527", hammer: "\u1F528", memo: "\u1F4DD",
  book: "\u1F4D6", bulb: "\u{1F4A1}", zap: "\u26A1", eyes: "\u{1F440}",
  "ok_hand": "\u{1F44C}", wave: "\u{1F44B}", clap: "\u{1F44F}", thinking: "\u{1F914}",
  "+1": "\u{1F44D}", "-1": "\u{1F44E}", smile: "\u{1F600}", laughing: "\u{1F606}",
  cry: "\u{1F62D}", praying: "\u{1F64F}", muscle: "\u{1F4AA}", mag: "\u{1F50D}",
  seedling: "\u{1F331}", sparkles: "\u2728", package: "\u{1F4E6}", lock: "\u{1F512}",
  ship: "\u{1F6A2}", construction: "\u{1F6A7}", memo_pencil: "\u{1F4DD}",
};

function replaceShortcodes(value: string): string {
  if (!value.includes(":")) return value;
  return value.replace(/:([a-z0-9_+-]{1,30}):/gi, (match, name: string) => {
    const emoji = emojiShortcodes[name.toLowerCase()];
    return emoji ?? match;
  });
}

/**
 * CommonMark rule: intraword underscores do not emphasize. `snake_case_word`
 * stays plain; `_word_` surrounded by non-word characters still italicizes.
 * `*` keeps intraword emphasis, matching CommonMark.
 */
function isIntrawordUnderscore(text: string, start: number, length: number): boolean {
  const before = start > 0 ? text[start - 1] : "";
  const after = text[start + length] ?? "";
  return /[A-Za-z0-9]/.test(before) || /[A-Za-z0-9]/.test(after);
}

export function parseInline(raw: string, refs?: Map<string, string>, imageRefs?: Set<string>): InlineToken[] {
  const { masked, restore } = maskEscapes(raw);
  return parseMasked(masked, restore, refs, imageRefs);
}

function parseMasked(masked: string, restore: (value: string) => string, refs?: Map<string, string>, imageRefs?: Set<string>): InlineToken[] {
  const nested = (text: string) => parseMasked(text, restore, refs);
  const href = (value: string) => restore(value.startsWith("<") ? value.slice(1, -1) : value);
  const imageReference = (value: string) => {
    const key = restore(value).toLowerCase();
    imageRefs?.add(key);
    return refs?.get(key);
  };
  const tokens: InlineToken[] = [];
  let lastIndex = 0;
  for (const match of masked.matchAll(inlinePattern)) {
    const [token, linkedAlt, thumbnail, thumbnailRef, target, targetRef, bang, label, url, imageAlt, imageRef, providerPath] = match;
    const start = match.index ?? 0;
    if (start > lastIndex) {
      tokens.push({ type: "text", text: masked.slice(lastIndex, start) });
    }
    if (linkedAlt !== undefined) {
      const source = thumbnail === undefined ? imageReference(thumbnailRef || linkedAlt) : href(thumbnail);
      const linkUrl = target === undefined ? imageReference(targetRef) : href(target);
      tokens.push(source && linkUrl ? { type: "image", alt: linkedAlt, url: source, linkUrl } : { type: "text", text: token });
    } else if (url !== undefined) {
      tokens.push(bang
        ? { type: "image", alt: label, url: href(url) }
        : { type: "link", text: label, url: href(url), tokens: nested(label) });
    } else if (providerPath !== undefined) {
      const path = restore(providerPath).trim();
      const local = /^file:\/\//i.test(path) || !/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(path);
      const complete = path.lastIndexOf("(") <= path.lastIndexOf(")");
      tokens.push(local && complete && (imageFileSuffix.test(path) || workspaceImagePath(path))
        ? { type: "image", alt: imageAlt, url: path.replace(/#/g, "%23") }
        : { type: "text", text: token });
    } else if (imageAlt !== undefined) {
      // Keep the leading bang with its label while the destination is
      // incomplete, so an unrelated shortcut link cannot take it over.
      const next = masked[start + token.length];
      const partial = imageRef === undefined && (next === "[" || next === "(");
      const resolved = !partial && imageReference(imageRef || imageAlt);
      tokens.push(resolved ? { type: "image", alt: imageAlt, url: resolved } : { type: "text", text: token });
    } else if (token.startsWith("**") && token.endsWith("**")) {
      tokens.push({ type: "bold", text: token.slice(2, -2), tokens: nested(token.slice(2, -2)) });
    } else if (token.startsWith("__") && token.endsWith("__")) {
      if (isIntrawordUnderscore(masked, start, token.length)) {
        // CommonMark: __ inside a word (snake__case) does not emphasize.
        tokens.push({ type: "text", text: token });
      } else {
        tokens.push({ type: "bold", text: token.slice(2, -2), tokens: nested(token.slice(2, -2)) });
      }
    } else if (token.startsWith("~~") && token.endsWith("~~")) {
      tokens.push({ type: "strike", text: token.slice(2, -2), tokens: nested(token.slice(2, -2)) });
    } else if (token.startsWith("`") && token.endsWith("`")) {
      tokens.push({ type: "code", text: token.slice(1, -1) });
    } else if (token.startsWith("*") && token.endsWith("*")) {
      tokens.push({ type: "italic", text: token.slice(1, -1), tokens: nested(token.slice(1, -1)) });
    } else if (token.startsWith("_") && token.endsWith("_")) {
      if (isIntrawordUnderscore(masked, start, token.length)) {
        tokens.push({ type: "text", text: token });
      } else {
        tokens.push({ type: "italic", text: token.slice(1, -1), tokens: nested(token.slice(1, -1)) });
      }
    } else if (token.startsWith("<br") && /^<br\s*\/?>$/i.test(token)) {
      tokens.push({ type: "break" });
    } else if (/^\[\^[^\]\s]+\]$/.test(token)) {
      tokens.push({ type: "footnoteRef", label: token.slice(2, -1) });
    } else if (token.startsWith("<")) {
      const text = token.slice(1, -1);
      tokens.push({ type: "link", text, url: restore(text), tokens: nested(text) });
    } else if (token.startsWith("[")) {
      // [text][label] and [label] resolve only when the reference exists.
      const ref = /^\[([^\]]+)\](?:\[([^\]]*)\])?$/.exec(token);
      const resolved = ref && refs?.get((ref[2] || ref[1]).toLowerCase());
      tokens.push(ref && resolved
        ? { type: "link", text: ref[1], url: resolved, tokens: nested(ref[1]) }
        : { type: "text", text: token });
    } else if (/^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+$/.test(token)) {
      tokens.push({ type: "link", text: token, url: `mailto:${token}` });
    } else {
      // Bare autolinks: strip trailing punctuation the sentence added
      // (markdown-it linkify behavior) so "https://x.com." does not link the
      // dot; unbalanced closing parens also fall off.
      const prefix = token.startsWith("www.") ? "https://" : "";
      const full = prefix + token;
      let end = full.length;
      while (end > 0) {
        const last = full[end - 1];
        if (". ,;:!?".includes(last)) {
          end -= 1;
          continue;
        }
        if (last === ")") {
          const opens = (full.slice(0, end).match(/\(/g) ?? []).length;
          const closes = (full.slice(0, end).match(/\)/g) ?? []).length;
          if (closes > opens) {
            end -= 1;
            continue;
          }
        }
        break;
      }
      const url = full.slice(0, end);
      const display = url.slice(prefix.length);
      tokens.push({ type: "link", text: display, url: restore(url) });
      const remainder = token.slice(display.length);
      if (remainder.length > 0) tokens.push({ type: "text", text: remainder });
    }
    lastIndex = start + token.length;
  }
  if (lastIndex < masked.length) {
    tokens.push({ type: "text", text: masked.slice(lastIndex) });
  }
  return tokens.map((token) => {
    if (token.type === "image") {
      return { ...token, alt: replaceShortcodes(restore(token.alt)) };
    }
    if (token.type === "code") {
      return { ...token, text: restore(token.text) };
    }
    if (token.type === "break") {
      return token;
    }
    if (token.type === "bold" || token.type === "italic" || token.type === "strike") {
      // Nested tokens are already unescaped by the recursive call.
      return { ...token, text: replaceShortcodes(restore(token.text)) };
    }
    if (token.type === "footnoteRef") {
      return token;
    }
    return { ...token, text: replaceShortcodes(restore(token.text)) };
  });
}


// --- Local file links --------------------------------------------------------
// Mirrors the host app's assistant-file-links classifier: file:// URLs,
// absolute paths (with VSCode-style line suffixes), home-relative paths and
// workspace-relative paths with known source extensions. Web URLs return null.

export type LocalFileTarget = {
  path: string;
  lineStart?: number;
  lineEnd?: number;
  /** Keep the gallery's file-preview action on the content-aware viewer. */
  image?: true;
};

export type LocalFileResolver = (href: string, options?: { image: true }) => LocalFileTarget | null;

/** Keep relative link recognition and the workspace tab choice in sync. */
export function needsFilePreview(path: string): boolean {
  return imageFileSuffix.test(path) || /\.(zip|gz|tar|7z|pdf)$/i.test(path);
}

const LOCAL_FILE_EXTENSIONS = new Set([
  "astro", "bash", "c", "cc", "cjs", "cpp", "cs", "css", "cts", "cxx", "env", "fish", "go",
  "gql", "gradle", "graphql", "h", "hpp", "htm", "html", "ini", "java", "js", "json", "jsonc",
  "jsx", "kt", "kts", "less", "lock", "lua", "md", "mdx", "mjs", "mts", "php", "proto", "py",
  "rb", "rs", "sass", "scss", "sh", "sql", "svelte", "swift", "toml", "ts", "tsx", "txt",
  "svg", "vue", "xml", "yaml", "yml", "zsh", "log", "conf",
]);

const LINE_FRAGMENT_PATTERNS = [
  /^(.+?):([0-9]+)(?::[0-9]+)?(?:-([0-9]+)(?::[0-9]+)?)?$/,
  /^(.+?)\(([0-9]+)(?:,[0-9]+)?(?:-([0-9]+)(?:,[0-9]+)?)?\)$/,
  /^(.+?)\s+[Ll]ines?\s+([0-9]+)(?:-([0-9]+))?$/,
];

/** Strict suffix parsers: `path:12`, `path(12,3)`, `path lines 10-20`. */
function parseInlineLineSuffix(value: string): { path: string; lineStart?: number; lineEnd?: number } | null {
  for (const pattern of LINE_FRAGMENT_PATTERNS) {
    const match = pattern.exec(value);
    if (!match) continue;
    const basePath = (match[1] ?? "").trim().replace(/^['"`]|['"`]$/g, "").replace(/\\/g, "/");
    if (!basePath || basePath.includes("://")) continue;
    const lineStart = parseInt(match[2], 10);
    if (!Number.isFinite(lineStart) || lineStart <= 0) continue;
    const lineEnd = match[3] ? parseInt(match[3], 10) : undefined;
    if (lineEnd !== undefined && (lineEnd <= 0 || lineEnd < lineStart)) continue;
    return { path: basePath, lineStart, lineEnd };
  }
  return null;
}

function splitHash(value: string): { path: string; fragment: string } {
  const hashIndex = value.indexOf("#");
  if (hashIndex === -1) return { path: value, fragment: "" };
  return { path: value.slice(0, hashIndex), fragment: value.slice(hashIndex + 1) };
}

/** A Markdown path may use URI escapes or contain a literal percent sign. */
export function decodeMarkdownPath(value: string): string {
  if (!value.includes("%")) return value;
  try { return decodeURIComponent(value); } catch { return value; }
}

function parseFragmentLines(fragment: string): { lineStart?: number; lineEnd?: number } | null {
  const raw = fragment.replace(/^L/i, "");
  if (!raw) return null;
  const range = /^([0-9]+)(?:-[Ll]?([0-9]+))?$/.exec(raw);
  if (!range) return null;
  const lineStart = parseInt(range[1], 10);
  if (!Number.isFinite(lineStart) || lineStart <= 0) return null;
  const lineEnd = range[2] ? parseInt(range[2], 10) : undefined;
  if (lineEnd !== undefined && (lineEnd <= 0 || lineEnd < lineStart)) return null;
  return { lineStart, lineEnd };
}

function isHomeRelative(value: string): boolean {
  return value === "~" || value.startsWith("~/") || value.startsWith("~\\");
}

function hasKnownFileExtension(path: string): boolean {
  const base = path.replace(/\\/g, "/").split("/").pop() ?? "";
  const lower = base.toLowerCase();
  if (lower === "dockerfile" || lower === "makefile") return true;
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return false;
  return LOCAL_FILE_EXTENSIONS.has(lower.slice(dot + 1)) || needsFilePreview(base);
}

// A provider may supply a bare hash or an explicit path whose suffix
// isn't an extension. Don't infer files from bare domains or hidden names.
function workspaceImagePath(path: string): boolean {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return !!name && !/[?\0]/.test(path) && !/(?:^|\/)\.(?!\/)/.test(path) &&
    (!name.includes(".") || path.startsWith("./") || /\.heif$/i.test(name));
}

/**
 * Classifies a link href as a local file target: `file://` URLs, absolute
 * paths (with VSCode-style line suffixes), home-relative paths, or
 * workspace-relative paths with a known file extension. Explicit Markdown
 * images can also name an extensionless file inside the workspace.
 */
export function classifyLocalFileLink(
  href: string,
  options: { workspaceRoot?: string | null; image?: boolean } = {},
): LocalFileTarget | null {
  const raw = (href ?? "").trim();
  if (!raw) return null;
  if (options.image && raw.startsWith("//")) return null;
  if (/^https?:\/\//i.test(raw) || raw.startsWith("#")) return null;
  if (/^[A-Za-z0-9._%+-]+@/.test(raw) && !(options.image && /@\d+x\./i.test(raw) && imageFileSuffix.test(raw))) return null;

  let path = "";
  let lineStart: number | undefined;
  let lineEnd: number | undefined;
  if (/^file:\/\//i.test(raw)) {
    let fileUrl: URL;
    try {
      fileUrl = new URL(raw);
    } catch {
      return null;
    }
    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(fileUrl.pathname);
    } catch {
      return null;
    }
    if (fileUrl.hostname && fileUrl.hostname !== "localhost") {
      decodedPath = `//${fileUrl.hostname}${decodedPath}`;
    } else if (/^\/[A-Za-z]:\//.test(decodedPath)) {
      decodedPath = decodedPath.slice(1);
    }
    const suffix = options.image ? null : parseInlineLineSuffix(decodedPath);
    if (suffix) {
      path = suffix.path;
      lineStart = suffix.lineStart;
      lineEnd = suffix.lineEnd;
    } else {
      path = decodedPath;
      const fragmentLines = parseFragmentLines(fileUrl.hash.replace(/^#/, ""));
      lineStart = fragmentLines?.lineStart;
      lineEnd = fragmentLines?.lineEnd;
    }
  } else {
    const suffix = options.image ? null : parseInlineLineSuffix(raw);
    if (suffix) {
      path = suffix.path;
      lineStart = suffix.lineStart;
      lineEnd = suffix.lineEnd;
    } else {
      const { path: hashless, fragment } = splitHash(raw);
      // The provider emits relative filenames verbatim. Never silently
      // select "Imagen" for "Imagen#1". Keep ordinary URL fragments on
      // names such as "photo.png#overview" and line links unchanged.
      if (options.image && raw.includes("#") && !/[\\/]/.test(fragment) &&
        (!hasKnownFileExtension(hashless) || imageFileSuffix.test(fragment))) {
        path = raw;
      } else {
        path = hashless;
        const fragmentLines = parseFragmentLines(fragment);
        lineStart = fragmentLines?.lineStart;
        lineEnd = fragmentLines?.lineEnd;
      }
    }
    // Split off line fragments before decoding a literal %23 in the filename.
    path = decodeMarkdownPath(path);
  }
  if (!path) return null;

  // Home-relative paths resolve on the daemon side (server expands ~).
  if (isHomeRelative(path)) return { path, lineStart, lineEnd };

  // Absolute paths.
  if (path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path)) {
    return { path: path.replace(/\\/g, "/"), lineStart, lineEnd };
  }

  // A URL scheme is not a workspace path, even if it ends in a known extension.
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(path)) return null;
  const normalizedPath = path.replace(/\\/g, "/");
  if (!hasKnownFileExtension(path) && !(options.image && workspaceImagePath(normalizedPath))) return null;
  const root = options.workspaceRoot?.trim().replace(/\\/g, "/");
  if (!root || (!root.startsWith("/") && !/^[A-Za-z]:\//.test(root) && !isHomeRelative(root))) return null;
  const normalizedRoot = root.replace(/\/+$/, "");
  return { path: `${normalizedRoot}/${normalizedPath.replace(/^\.\//, "")}`, lineStart, lineEnd };
}

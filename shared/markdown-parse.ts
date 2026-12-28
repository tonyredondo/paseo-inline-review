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
  | { type: "text"; text: string; literal?: true }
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
  | { kind: "code"; text: string; language: string | null; unclosed?: true }
  | { kind: "heading"; level: number; text: string }
  | { kind: "bullet"; items: ListItem[] }
  | { kind: "ordered"; items: { marker: string; level: number; spans: InlineToken[] }[] }
  | { kind: "quote"; depth: number; text: string }
  | { kind: "alert"; alertType: "note" | "tip" | "important" | "warning" | "caution"; lines: string[] }
  | { kind: "details"; summary: string; lines: string[] }
  | { kind: "footnote"; label: string; text: string }
  | { kind: "table"; header: TableCell[]; rows: TableCell[][] }
  | { kind: "hr" };

// A backtick fence cannot have another backtick in its info string.
const fencePattern = /^\s*(`{3,}(?=[^`]*$)|~{3,})/;
// Share the same literal spans when scanning tags, columns and inline text.
const codeSpan = /```(?:[^`]|`{1,2}(?!`))+```|``(?:[^`]|`(?!`))+``|`[^`]+`/.source;
const detailsTags = new RegExp([codeSpan, /<details(?:\s[^>]*)?>|<\/details\s*>/.source].join("|"), "gi");
const cellDelimiters = new RegExp([/\\./.source, codeSpan, /\|/.source].join("|"), "g");
const indentedCodePattern = /^(?:    |\t)/;
const headingPattern = /^(#{1,6})\s+(.*)$/;
const bulletPattern = /^(\s*)[-*+]\s+(.*)$/;
const orderedPattern = /^(\s*)(\d+)[.)]\s+(.*)$/;
const quotePattern = /^(\s*)(>+)\s?(.*)$/;
const hrPattern = /^\s*(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/;
const detailsOpenPattern = /^\s*<details(?:\s[^>]*)?>/i;
const footnoteDefPattern = /^\s*\[\^([^\]]+)\]:\s*(.*)$/;

// A shorter run, the other marker, or a run followed by text is literal
// code. Paragraphs, reference definitions and rendered blocks must agree.
function nextFence(line: string, marker: string): string {
  const match = fencePattern.exec(line);
  if (!match) return marker;
  if (!marker) return match[1];
  return match[1].startsWith(marker) && !line.slice(match[0].length).trim() ? "" : marker;
}

/** Keep blank lines inside disclosures and code, including during streaming. */
export function createBlockScanner() {
  let fence = "";
  let depth = 0;
  return {
    get inside() { return !!fence || depth > 0; },
    read(line: string, stopAtClose = false) {
      if (!line || (!depth && !fence && !/^[\s<~`]/.test(line))) return;
      const previous = fence;
      fence = nextFence(line, fence);
      if (previous || fence || !line.includes("<") || (!depth && !detailsOpenPattern.test(line))) return;
      for (const tag of line.matchAll(detailsTags)) {
        if (tag[0][0] === "`") continue;
        if (tag[0][1] !== "/") depth++;
        // The block parser consumes one disclosure. Paragraph splitting
        // also needs any following disclosure that starts on this line.
        else if (depth && --depth === 0 && stopAtClose) return tag;
      }
    },
  };
}

function cellText(value: string): string {
  return value.trim().replace(/\\\|/g, "|");
}

// Ignore only the optional outer pipes, preserving empty inner cells.
function plainCells(row: string): string[] {
  const cells: string[] = [];
  let start = row.startsWith("|") ? 1 : 0;
  for (let pipe = row.indexOf("|", start); pipe >= 0; pipe = row.indexOf("|", start)) {
    cells.push(row.slice(start, pipe).trim());
    start = pipe + 1;
  }
  if (start < row.length) cells.push(row.slice(start).trim());
  return cells;
}

function splitTableRow(line: string): string[] | null {
  if (!line.includes("|")) return null;
  const row = line.trim();
  if (!row.startsWith("|") && (headingPattern.test(line) || quotePattern.test(line) ||
      bulletPattern.test(line) || orderedPattern.test(line) || fencePattern.test(line))) return null;
  // Without escapes or code spans every pipe is a column boundary.
  if (!row.includes("\\") && !row.includes("`")) {
    const cells = plainCells(row);
    return cells.length ? cells : null;
  }

  const cells: string[] = [];
  let start = 0;
  // Only actual delimiters set the column for a review. An unfinished
  // code span in a streaming row must not hide the rest of the columns.
  for (const match of row.matchAll(cellDelimiters)) {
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
  const columns = plainCells(separator.trim());
  if (!columns.length || !columns.every(cell => /^:?-+:?$/.test(cell))) return null;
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
  refs?: Map<string, string>,
): TableCell[] {
  return texts.map((text, index) => ({
    text,
    spans: parseInline(text, refs),
    align: alignments[index] ?? "left",
  }));
}

function isTaskItem(text: string): { task: boolean; checked: boolean; rest: string } {
  const match = /^\[( |x|X)\]\s+(.*)$/.exec(text);
  if (match) return { task: true, checked: match[1] !== " ", rest: match[2] };
  return { task: false, checked: false, rest: text };
}

// A letter or emphasis followed by text cannot open a list or a rule.
// Only skip block parsing when there is no possible table or Setext line.
const proseStart = /^(?:[A-Za-z]|[*_]+[^\s*_])/;

export function parseBlocks(text: string, refs?: Map<string, string>): Block[] {
  if (proseStart.test(text) && !text.includes("\n")) return [{ kind: "p", lines: [text] }];
  const blocks: Block[] = [];
  const lines = text.includes("\r") ? text.split(/\r?\n/) : text.split("\n");
  let index = 0;

  while (index < lines.length) {
    const line = lines[index];
    // The same single-line shortcut applies between blank separators.
    if (!lines[index + 1] && proseStart.test(line)) {
      blocks.push({ kind: "p", lines: [line] });
      index++;
      continue;
    }
    // A heading cannot be a table header or the start of a disclosure.
    if (line[0] === "#") {
      const match = headingPattern.exec(line);
      if (match) {
        blocks.push({ kind: "heading", level: match[1].length, text: match[2] });
        index++;
        continue;
      }
    }
    if (!line || line.trim().length === 0) {
      index += 1;
      continue;
    }
    const opening = detailsOpenPattern.exec(line);
    if (opening) {
      const scope = createBlockScanner();
      const body: string[] = [];
      const start = index;
      while (index < lines.length) {
        const part = lines[index];
        const close = scope.read(part, true);
        const content = part.slice(index === start ? opening[0].length : 0, close?.index);
        if (content.trim() || (index !== start && !close)) body.push(content);
        index++;
        if (close) {
          const rest = part.slice(close.index + close[0].length).trimStart();
          if (rest) lines[--index] = rest;
          break;
        }
      }
      // Only a leading summary belongs to this disclosure. Preserve nested
      // summaries and literal HTML inside fenced examples for the next parse.
      const inner = body.join("\n");
      const label = /^\s*<summary(?:\s[^>]*)?>([\s\S]*?)<\/summary\s*>/i.exec(inner);
      const rest = label ? inner.slice(label[0].length).replace(/^[ \t]*\n/, "") : "";
      blocks.push({ kind: "details", summary: label?.[1].trim() ?? "", lines: label ? (rest ? rest.split("\n") : []) : body });
      continue;
    }
    const openFence = fencePattern.exec(line);
    if (openFence) {
      const language = /^\s*([\w#+.-]+)/.exec(line.slice(openFence[0].length))?.[1] ?? null;
      index += 1;
      const code: string[] = [];
      while (index < lines.length && nextFence(lines[index], openFence[1])) {
        code.push(lines[index]);
        index += 1;
      }
      blocks.push({ kind: "code", text: code.join("\n"), language, ...(index >= lines.length && { unclosed: true }) });
      index += 1;
      continue;
    }
    const table = tableHeader(line, lines[index + 1]);
    if (table) {
      const alignments = table.columns.map(parseAlignment);
      const header = makeCells(table.names, alignments, refs);
      index += 2;
      const rows: TableCell[][] = [];
      while (index < lines.length) {
        const cells = splitTableRow(lines[index]);
        if (!cells) break;
        // GFM pads short rows with empty cells.
        while (cells.length < header.length) cells.push("");
        rows.push(makeCells(cells, alignments, refs));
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
    const first = quotePattern.exec(line);
    if (first) {
      const depth = Math.min(4, first[2].length);
      const parts: string[] = [first[3]];
      index += 1;
      // Contiguous lines of the SAME depth merge; a depth change starts a
      // new nested quote block (renderer indents by depth).
      while (index < lines.length) {
        const match = quotePattern.exec(lines[index]);
        if (!match || Math.min(4, match[2].length) !== depth) break;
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
    let bullet = bulletPattern.exec(line);
    if (bullet) {
      const items: ListItem[] = [];
      while (bullet) {
        const match = bullet;
        const indent = match[1] ? match[1].replace(/\t/g, "  ").length : 0;
        const level = Math.min(4, Math.floor(indent / 2));
        const task = isTaskItem(match[2]);
        const content: string[] = [task.rest];
        index = consumeListContinuation(lines, index + 1, content);
        bullet = index < lines.length ? bulletPattern.exec(lines[index]) : null;
        items.push({
          level,
          task: task.task,
          checked: task.checked,
          spans: parseInline(content.length === 1 ? content[0] : content.join("\n"), refs),
        });
      }
      blocks.push({ kind: "bullet", items });
      continue;
    }
    let ordered = orderedPattern.exec(line);
    if (ordered) {
      const items: { marker: string; level: number; spans: InlineToken[] }[] = [];
      while (ordered) {
        const match = ordered;
        const indent = match[1] ? match[1].replace(/\t/g, "  ").length : 0;
        const content: string[] = [match[3]];
        index = consumeListContinuation(lines, index + 1, content);
        ordered = index < lines.length ? orderedPattern.exec(lines[index]) : null;
        items.push({
          marker: match[2],
          level: Math.min(4, Math.floor(indent / 2)),
          spans: parseInline(content.length === 1 ? content[0] : content.join("\n"), refs),
        });
      }
      blocks.push({ kind: "ordered", items });
      continue;
    }
    // Indented code blocks (4 spaces / tab) — CommonMark requires the block
    // not to interrupt a paragraph, so only after a blank line or at the start.
    if (
      indentedCodePattern.test(line) &&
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
    // The block checks above already ruled out every other first line.
    const paragraph: string[] = [];
    do {
      paragraph.push(lines[index]);
      index += 1;
      // Setext heading: a paragraph line followed by a === or --- underline.
      if (index < lines.length && /^(=+|-+)\s*$/.test(lines[index])) {
        blocks.push({
          kind: "heading",
          level: lines[index].trim().startsWith("=") ? 1 : 2,
          text: paragraph.join(" "),
        });
        paragraph.length = 0;
        index += 1;
        break;
      }
    } while (
      index < lines.length &&
      lines[index].trim().length > 0 &&
      !fencePattern.test(lines[index]) &&
      !detailsOpenPattern.test(lines[index]) &&
      !headingPattern.test(lines[index]) &&
      !footnoteDefPattern.test(lines[index]) &&
      !refDefPattern.test(lines[index]) &&
      !quotePattern.test(lines[index]) &&
      !bulletPattern.test(lines[index]) &&
      !orderedPattern.test(lines[index]) &&
      !hrPattern.test(lines[index]) &&
      !tableHeader(lines[index], lines[index + 1])
    );
    if (paragraph.length > 0) blocks.push({ kind: "p", lines: paragraph });
  }
  return blocks;
}

// Links, images and linked thumbnails use the same destination grammar.
// Angle brackets allow spaces. The bare form also accepts balanced filename
// suffixes such as "(1)" and "(copy(2))" without consuming the next image.
const standardPath = /<[^>\n]*>|(?:[^\s()<>]|\((?:[^\n()<>]|\([^\n()<>]*\))*\))+/.source;
const optionalTitle = /(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'|\([^()\n]*\)))?[ \t]*/.source;
// Agents sometimes omit the angle brackets around local filenames. Keep
// image-provider recovery separate and stop before a title or a second link.
const fileWord = /(?!')(?:[^\s()<>"\[\]]|\([^()\n]*\)|\[[^\[\]\n]*\](?!\())+/.source;
const spacedPath = /(?:(?=file:\/\/|sandbox:\/|[a-z]:[\\/])|(?![a-z][a-z0-9+.-]*:|\/\/))/.source +
  fileWord + "(?:[ \\t]+" + fileWord + ")+?";
const pathAndTitle = "(" + standardPath + "|" + spacedPath + ")" + optionalTitle;
const destination = "\\([ \\t]*" + pathAndTitle + "\\)";
const linkLabel = /\[((?:[^\[\]\n]|\[[^\[\]\n]*\])*)\]/.source;
const reference = /\[([^\]\n]*)\]/.source;
const imageDestination = "(?:" + destination + "|" + reference + ")";
// Paseo escapes closing parentheses on provider paths but leaves opening
// parentheses and relative filename spaces literal. Only try this after a
// normal destination fails. Never span a closing delimiter or the next image.
const providerImagePath = /\(((?:[^)\n<>"\[\]]|\[[^\[\]()\n]*\](?!\())+)\)/.source;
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

// Most passages need neither image destinations nor the email matcher.
// Build each variant only on first use, keeping the token precedence fixed.
function inlineGrammar(images: boolean, email = false): RegExp {
  const direct = /(!?)/.source + linkLabel + destination;
  const links = images ? [
    /\[!/.source + linkLabel + imageDestination + "?" + /\]/.source + imageDestination,
    direct,
    "!" + linkLabel + "(?:" + reference + "|" + providerImagePath + ")?",
  ] : [linkLabel + destination];
  const parts = [
    codeSpan,
    /\*\*(?:[^*]|\*(?!\*))+\*\*|__[^_]+__|~~[^~]+~~|\*[^*\n]+\*|_[^_\n]+_|<br\s*\/?>/.source,
    ...links,
    /\[[^\]]+\]\[[^\]]*\]|\[\^[^\]\s]+\]|\[[^\]]+\]|<(?:https?:\/\/|mailto:|paseo:\/\/)[^>\s]+>/.source,
    // A comma can separate bare URLs, but a query or fragment can itself contain URLs.
    /(?:https?:\/\/|mailto:|paseo:\/\/)(?:[^\s<>"“”«»‘’,?#]|,(?!https?:\/\/))+(?:[?#][^\s<>"“”«»‘’]*)?/.source,
    /www\.[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+(?::\d+)?(?:[/?#](?:[^\s()<>"“”«»‘’]|\((?:[^\s()]|\([^\s()]*\))*\))*)?/.source,
  ];
  // An unbounded local part retries every suffix of a log token or a partial
  // base64 image. Only scan for mail when needed, with the ASCII limit from RFC 5321.
  if (email) parts.push(/([A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)/.source);
  return new RegExp(parts.join("|"), "gi");
}

let inlineSimple: RegExp | undefined;
let inlinePattern: RegExp | undefined;
let inlineWithEmail: RegExp | undefined;
// Possible starts in the image-free, mail-free grammar. On long spans we
// can skip the prose between tokens before trying the expensive alternatives.
const inlineStart = /[`*_~<\[]|https?:\/\/|mailto:|paseo:\/\/|www\./gi;

/**
 * Consumes wrapped and indented continuation lines of a list item:
 * - indented non-blank lines attach to the current item;
 * - after a blank line, further INDENTED lines still belong to the item
 *   (multi-paragraph items); any other line ends the item.
 */
function consumeListContinuation(lines: string[], index: number, content: string[]): number {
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
        content.push("");
        index += 1;
        continue;
      }
      break;
    }
    if (!/^[ ]{2,}|\t/.test(line)) break;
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
    content.push(line.replace(/^(?: {2}|\t+)/, ""));
    index += 1;
  }
  return index;
}

/** Reference link definition lines are removed from rendering and resolved. */
const refDefPattern = /^\s{0,3}\[(?!\^|::1\]:\d)([^\]]+)\]:[ \t]*(?:<([^>\n]+)>(?=\s|$)|([^\s<]\S*))/;
const spacedDefinition = new RegExp("^" + pathAndTitle + "$", "i");

function referenceKey(label: string): string {
  return label.trim().replace(/\s+/g, " ").toLowerCase();
}

function markdownDestination(value: string): string {
  if (!value.includes("&") || !/^(?:https?:)?\/\//i.test(value)) return value;
  return value.replace(/&amp;/gi, "&");
}

export function collectReference(line: string, refs: Map<string, string>, fence: string): string {
  if (!line || !/^[\s\[~`]/.test(line)) return fence;
  const next = nextFence(line, fence);
  if (fence || next) return next;
  const match = refDefPattern.exec(line);
  if (match) {
    const spaced = !match[2] && match[0].length < line.length
      ? spacedDefinition.exec(line.slice(line.indexOf("]:") + 2).trim()) : null;
    refs.set(referenceKey(match[1]), markdownDestination(match[2] ?? spaced?.[1] ?? match[3]));
  }
  return "";
}

/** A definition is invisible between photos. Preserve the exact source
 * of other passages, including prose, code, footnotes and details. */
export function reviewParagraphSource(source: string): string {
  const raw = source.trim();
  if ((!raw.startsWith("[") && !raw.startsWith("![")) || !raw.includes("]:")) return raw;
  const visible = source.trimEnd().split("\n").filter(line => !refDefPattern.test(line));
  return visible.every(line => /^\s*\[?!\[/.test(line)) ? visible.join("\n").trim() : raw;
}

export function extractRefDefs(text: string): Map<string, string> {
  const refs = new Map<string, string>();
  let fence = "";
  for (const line of text.split("\n")) fence = collectReference(line, refs, fence);
  return refs;
}

const unchanged = (text: string) => text;

/** Replaces backslash escapes with sentinels so they never match a pattern. */
function maskEscapes(text: string): { masked: string; restore: (value: string) => string } {
  if (!text.includes("\\") && !text.includes("\0")) return { masked: text, restore: unchanged };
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
  star: "\u2B50", wrench: "\u{1F527}", hammer: "\u{1F528}", memo: "\u{1F4DD}",
  book: "\u{1F4D6}", bulb: "\u{1F4A1}", zap: "\u26A1", eyes: "\u{1F440}",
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
    return typeof emoji === "string" ? emoji : match;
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
  // Inline-only reports preserve the definition line for copying. Never
  // activate it a second time, or activate part of an unfinished <path>.
  if (raw.includes("]:") && (refs?.size && refDefPattern.test(raw) || /^\s{0,3}\[(?!\^)[^\]\n]+\]:[ \t]*<[^>\n]*$/.test(raw))) {
    return [{ type: "text", text: raw, literal: true }];
  }
  const { masked, restore } = maskEscapes(raw);
  return parseMasked(masked, restore, refs, imageRefs);
}

// Unquoted provider filenames may contain spaces, literal hashes and an
// escaped closing parenthesis. Require a complete local image in that form.
function providerImageUrl(path: string): string | undefined {
  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(path) && !/^(?:file:\/\/|sandbox:\/|[a-z]:[\\/])/i.test(path)) return;
  if (path.lastIndexOf("(") > path.lastIndexOf(")")) return;
  if (imageFileSuffix.test(path.split(/[?#]/, 1)[0])) return path;
  if (imageFileSuffix.test(path) || workspaceImagePath(path)) return path.replace(/#/g, "%23");
}

function parseMasked(masked: string, restore: (value: string) => string, refs?: Map<string, string>, imageRefs?: Set<string>): InlineToken[] {
  // Most link labels and many paragraphs are plain. They can still be paths
  // at render time, without running the Markdown grammar a second time.
  if (!masked) return [];
  if (!/[`*~_<\[@:]|www\./i.test(masked)) return [{ type: "text", text: restore(masked) }];
  const nested = (text: string) => parseMasked(text, restore, refs);
  const href = (value: string) => markdownDestination(restore(value.startsWith("<") ? value.slice(1, -1) : value));
  const imageHref = (value: string) => value.startsWith("<") || !/[ \t]/.test(value)
    ? href(value) : providerImageUrl(restore(value));
  const imageReference = (value: string) => {
    const key = referenceKey(restore(value));
    imageRefs?.add(key);
    return refs?.get(key);
  };
  const tokens: InlineToken[] = [];
  let lastIndex = 0;
  const pattern = masked.includes("@") ? (inlineWithEmail ??= inlineGrammar(true, true))
    : masked.includes("![") ? (inlinePattern ??= inlineGrammar(true))
    : (inlineSimple ??= inlineGrammar(false));
  // Nested spans can run the same pattern. Keep its cursor local and advance
  // even when a match is skipped and the pending text still starts at lastIndex.
  const simple = pattern === inlineSimple;
  let cursor = 0;
  for (;;) {
    if (simple && masked.length - cursor >= 40) {
      inlineStart.lastIndex = cursor;
      const start = inlineStart.exec(masked);
      if (!start) break;
      cursor = start.index;
    }
    pattern.lastIndex = cursor;
    const match = pattern.exec(masked);
    if (!match) break;
    cursor = pattern.lastIndex;
    // Only the first two captures exist in the image-free grammar.
    const [token, firstLabel, firstUrl, thumbnailRef, target, targetRef, bang, fullLabel, fullUrl,
      imageAlt, imageRef, providerPath, email] = match;
    const linkedAlt = simple ? undefined : firstLabel;
    const label = simple ? firstLabel : fullLabel;
    const url = simple ? firstUrl : fullUrl;
    const start = match.index;
    if (start < lastIndex) continue;
    // Never link just the tail of an overlong identifier.
    if (email && start > lastIndex && /[A-Za-z0-9._%+-]/.test(masked[start - 1])) continue;
    // Keep an identifier (including a file path) in a single text run.
    if (!email && token.startsWith("_") && isIntrawordUnderscore(masked, start, token.length)) continue;
    if (start > lastIndex) {
      tokens.push({ type: "text", text: masked.slice(lastIndex, start) });
    }
    if (url === undefined && linkedAlt === undefined && token.endsWith("]") && masked[start + token.length] === "(") {
      // Valid links already matched the full destination. Don't autolink
      // its partial URL or the last word of a filename while streaming.
      // Skip long partial data URLs in one scan. A new link or image on
      // the same line starts its own destination even if this one never closes.
      const boundary = /[()\n]|!?\[(?=[^\[\]\n]*\]\()/g;
      boundary.lastIndex = start + token.length + 1;
      let end = masked.length;
      let depth = 1;
      for (let mark; (mark = boundary.exec(masked));) {
        if (mark[0] === "(") depth++;
        else if (mark[0] !== ")") { end = mark.index; break; }
        else if (--depth === 0) { end = boundary.lastIndex; break; }
      }
      tokens.push({ type: "text", text: masked.slice(start, end), literal: true });
      lastIndex = end;
      if (end === masked.length) break;
      continue;
    }
    if (linkedAlt !== undefined) {
      const source = firstUrl === undefined ? imageReference(thumbnailRef || linkedAlt) : imageHref(firstUrl);
      const linkUrl = target === undefined ? imageReference(targetRef) : href(target);
      tokens.push(source && linkUrl ? { type: "image", alt: linkedAlt, url: source, linkUrl } : { type: "text", text: token });
    } else if (bang || providerPath !== undefined) {
      const source = bang ? imageHref(url) : providerImageUrl(restore(providerPath).trim());
      tokens.push(source ? { type: "image", alt: label ?? imageAlt, url: source } : { type: "text", text: token });
    } else if (url !== undefined) {
      tokens.push({ type: "link", text: label, url: href(url), tokens: nested(label) });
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
      tokens.push({ type: "bold", text: token.slice(2, -2), tokens: nested(token.slice(2, -2)) });
    } else if (token.startsWith("~~") && token.endsWith("~~")) {
      tokens.push({ type: "strike", text: token.slice(2, -2), tokens: nested(token.slice(2, -2)) });
    } else if (token.startsWith("`") && token.endsWith("`")) {
      const width = token.startsWith("```") ? 3 : token.startsWith("``") ? 2 : 1;
      tokens.push({ type: "code", text: token.slice(width, -width) });
    } else if (token.startsWith("*") && token.endsWith("*")) {
      tokens.push({ type: "italic", text: token.slice(1, -1), tokens: nested(token.slice(1, -1)) });
    } else if (token.startsWith("_") && token.endsWith("_")) {
      tokens.push({ type: "italic", text: token.slice(1, -1), tokens: nested(token.slice(1, -1)) });
    } else if (/^<br\s*\/?>$/i.test(token)) {
      tokens.push({ type: "break" });
    } else if (/^\[\^[^\]\s]+\]$/.test(token)) {
      tokens.push({ type: "footnoteRef", label: token.slice(2, -1) });
    } else if (token.startsWith("<")) {
      const text = token.slice(1, -1);
      tokens.push({ type: "link", text, url: restore(text), tokens: nested(text) });
    } else if (token.startsWith("[")) {
      // [text][label] and [label] resolve only when the reference exists.
      const ref = /^\[([^\]]+)\](?:\[([^\]]*)\])?$/.exec(token);
      const resolved = ref && refs?.get(referenceKey(restore(ref[2] || ref[1])));
      tokens.push(ref && resolved
        ? { type: "link", text: ref[1], url: resolved, tokens: nested(ref[1]) }
        : { type: "text", text: token });
    } else if (email) {
      tokens.push({ type: "link", text: token, url: `mailto:${token}` });
    } else {
      // Bare autolinks: strip trailing punctuation the sentence added
      // (markdown-it linkify behavior) so "https://x.com." does not link the
      // dot; unbalanced closing parens also fall off.
      const prefix = /^www\./i.test(token) ? "https://" : "";
      const full = prefix + token;
      let end = full.length;
      if (/[)\].,;:!?'…]$/.test(full)) {
        let depth = 0, brackets = 0;
        for (let i = 0; i < full.length; i++) {
          const char = full[i];
          if (char === "(") depth++;
          else if (char === ")") {
            if (!depth) continue;
            depth--;
          } else if (char === "[") brackets++;
          else if (char === "]") {
            if (!brackets) continue;
            brackets--;
          } else if (".,;:!?'…".includes(char)) {
            continue;
          }
          end = i + 1;
        }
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
  // All objects here belong to this invocation. Nested runs have already
  // restored their own escapes. A URL alone needs no shortcode pass.
  if (restore === unchanged && (!masked.includes(":") || !/:[a-z0-9_+-]{1,30}:/i.test(masked))) return tokens;
  for (const token of tokens) {
    if (token.type === "image") token.alt = replaceShortcodes(restore(token.alt));
    else if (token.type === "code") token.text = restore(token.text);
    else if ("text" in token) token.text = replaceShortcodes(restore(token.text));
  }
  return tokens;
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

export function isMediaPath(path: string): boolean {
  return /\.(mp4|mov|m4v|webm|mkv|avi|ogv|mp3|wav|m4a|aac|ogg|oga|opus|flac|weba)$/i.test(path);
}

/** Keep relative link recognition and the workspace tab choice in sync. */
export function needsFilePreview(path: string): boolean {
  return imageFileSuffix.test(path) || isMediaPath(path) || /\.(zip|gz|tar|7z|pdf)$/i.test(path);
}

const LOCAL_FILE_EXTENSIONS = new Set([
  "astro", "bash", "c", "cc", "cjs", "cpp", "cs", "css", "cts", "cxx", "env", "fish", "go",
  "gql", "gradle", "graphql", "h", "hpp", "htm", "html", "ini", "java", "js", "json", "jsonc",
  "jsx", "kt", "kts", "less", "lock", "lua", "md", "mdx", "mjs", "mts", "php", "proto", "py",
  "rb", "rs", "sass", "scss", "sh", "sql", "svelte", "swift", "toml", "ts", "tsx", "txt",
  "svg", "vue", "xml", "yaml", "yml", "zsh", "log", "conf", "csv", "tsv", "diff", "patch",
  "markdown", "mdown", "mkd", "mkdn", "ipynb", "plist", "xcconfig", "properties", "csproj", "sln",
]);

const LINE_FRAGMENT_PATTERNS = [
  /^(.+?):([0-9]+)(?::[0-9]+)?(?:-([0-9]+)(?::[0-9]+)?)?$/,
  /^(.+?)\(([0-9]+)(?:,[0-9]+)?(?:-([0-9]+)(?:,[0-9]+)?)?\)$/,
  /^(.+?)\s+[Ll]ines?\s+([0-9]+)(?:-([0-9]+))?$/,
];

/** Strict suffix parsers: `path:12`, `path(12,3)`, `path lines 10-20`. */
function parseInlineLineSuffix(value: string): { path: string; lineStart?: number; lineEnd?: number } | null {
  if (!/[0-9)]$/.test(value)) return null;
  for (const pattern of LINE_FRAGMENT_PATTERNS) {
    const match = pattern.exec(value);
    if (!match) continue;
    const basePath = (match[1] ?? "").trim().replace(/^['"`]|['"`]$/g, "").replace(/\\/g, "/");
    if (!basePath || basePath.includes("://")) continue;
    const lineStart = parseInt(match[2], 10);
    if (!Number.isSafeInteger(lineStart) || lineStart <= 0) continue;
    const lineEnd = match[3] ? parseInt(match[3], 10) : undefined;
    if (lineEnd !== undefined && (!Number.isSafeInteger(lineEnd) || lineEnd < lineStart)) continue;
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
  if (!fragment) return null;
  const raw = fragment.replace(/^L/i, "");
  if (!raw) return null;
  const range = /^(\d+)(?:C\d+)?(?:-L?(\d+)(?:C\d+)?)?$/i.exec(raw);
  if (!range) return null;
  const lineStart = parseInt(range[1], 10);
  if (!Number.isSafeInteger(lineStart) || lineStart <= 0) return null;
  const lineEnd = range[2] ? parseInt(range[2], 10) : undefined;
  if (lineEnd !== undefined && (!Number.isSafeInteger(lineEnd) || lineEnd < lineStart)) return null;
  return { lineStart, lineEnd };
}

function isHomeRelative(value: string): boolean {
  return value === "~" || value.startsWith("~/") || value.startsWith("~\\");
}

function hasKnownFileExtension(path: string): boolean {
  const base = path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
  const lower = base.toLowerCase();
  if (/^(?:dockerfile(?:\.[\w-]+)?|makefile|readme|license|\.gitignore|\.editorconfig|\.npmrc|\.nvmrc|\.env(?:\.[\w-]+)*)$/.test(lower)) return true;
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
 * workspace-relative paths with a known extension or a trailing slash. Explicit Markdown
 * images can also name an extensionless file inside the workspace.
 */
export function classifyLocalFileLink(
  href: string,
  options: { workspaceRoot?: string | null; image?: boolean } = {},
): LocalFileTarget | null {
  // Provider sandbox links refer to the agent filesystem. Never turn a
  // network authority into a path on whatever host happens to be active.
  let raw = (href ?? "").trim();
  if (/^sandbox:\/[^/]/i.test(raw)) raw = raw.slice("sandbox:".length);
  if (!raw || /^(?:\\|\/[\\/])/.test(raw)) return null;
  if (/^https?:\/\//i.test(raw) || raw.startsWith("#")) return null;
  // Query parameters on Markdown images describe the resource. Do not
  // reinterpret ambiguous provider names or strip an encoded question mark.
  const query = raw.indexOf("?");
  if (options.image && query > 0 && hasKnownFileExtension(raw.slice(0, query))) raw = raw.slice(0, query);
  if (raw.includes("@") && /^[A-Za-z0-9._%+-]+@/.test(raw) && !(options.image && /@\d+x\./i.test(raw) && imageFileSuffix.test(raw))) return null;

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
    if (fileUrl.hostname && fileUrl.hostname !== "localhost") return null;
    if (/^\/[A-Za-z]:\//.test(decodedPath)) {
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
    } else if (!raw.includes("#")) {
      path = raw;
    } else {
      const { path: hashless, fragment } = splitHash(raw);
      // The provider emits relative filenames verbatim. Never silently
      // select "Imagen" for "Imagen#1". Keep ordinary URL fragments on
      // names such as "photo.png#overview" and line links unchanged.
      if (!/[\\/]/.test(fragment) &&
        (options.image ? !hasKnownFileExtension(hashless) || imageFileSuffix.test(fragment)
          : !hasKnownFileExtension(hashless) && hasKnownFileExtension(raw))) {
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
  if (!path || /[\u0000-\u001f\u007f]/.test(path) || /^(?:\\|\/[\\/])/.test(path)) return null;

  // Home-relative paths resolve on the daemon side (server expands ~).
  if (isHomeRelative(path)) return { path, lineStart, lineEnd };

  // Absolute paths.
  if (path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path)) {
    return { path: path.replace(/\\/g, "/"), lineStart, lineEnd };
  }

  // A URL scheme is not a workspace path, even if it ends in a known extension.
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(path)) return null;
  const normalizedPath = path.includes("\\") ? path.replace(/\\/g, "/") : path;
  // A trailing slash identifies a folder. Keep ambiguous dotted names reserved
  // for provider images, apart from explicitly relative macOS package paths.
  const leaf = normalizedPath.slice(normalizedPath.lastIndexOf("/") + 1);
  const explicit = !options.image && (normalizedPath.endsWith("/") ||
    (/^\.\.?\//.test(normalizedPath) && (!leaf.includes(".") || /\.(app|bundle|framework|xcodeproj|xcworkspace)$/i.test(leaf))));
  if (!explicit && !hasKnownFileExtension(path) && !(options.image && workspaceImagePath(normalizedPath))) return null;
  let root = options.workspaceRoot?.trim();
  if (root?.includes("\\")) root = root.replace(/\\/g, "/");
  if (!root || (!root.startsWith("/") && !/^[A-Za-z]:\//.test(root) && !isHomeRelative(root))) return null;
  const normalizedRoot = root.endsWith("/") ? root.replace(/\/+$/, "") : root;
  const relative = normalizedPath.startsWith("./") ? normalizedPath.slice(2) : normalizedPath;
  return { path: `${normalizedRoot}/${relative}`, lineStart, lineEnd };
}

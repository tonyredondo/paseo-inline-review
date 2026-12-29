import type { InlineToken, LocalFileResolver, LocalFileTarget } from "../shared/markdown-parse.ts";
import { isValidHttpUrl } from "../shared/review.ts";

// Keep ambiguous suffixes such as .md and .ts available for workspace files.
const domain = /^(?:[a-z0-9][a-z0-9-]{0,62}\.)+(?:com|org|net|dev|io|app|ai|co|edu|gov|es|uk|de|fr|me|info|xyz|cloud|tech)(?::\d+)?(?:[/?#]|$)/i;
const mail = /^[\w.%+-]{1,64}@[\w-]+(?:\.[\w-]+)+$/;
const internal = /^paseo:\/\/(?:h\/[^/?#]+\/(?:workspace|agent)\/[^/?#]+|settings(?:\/(?:general|hosts|appearance|sidebar|chat|shortcuts|notifications|about))?|sessions|schedules|open-project|new)\/?$/;
const pathStart = /^(?:[a-z]:[\\/]|~[\\/]|\.\.?[\\/]|\/|file:\/\/|sandbox:\/)/i;
const loopback = /^(?:localhost|127\.0\.0\.1|\[::1\]):[1-9]\d{0,4}(?=[/?#]|$)/i;

function bareDomain(value: string) {
  // Dockerfile.dev:18 is a source location. Explicit URLs still take priority.
  return domain.test(value) && !/^Dockerfile\.dev(?:[#:?]|$)/.test(value);
}

function httpTarget(url: string): string | null {
  const encoded = url.includes(" ") ? url.replace(/ /g, "%20") : url;
  return !/[\s\\]/.test(encoded) && !/^https?:\/\/\//i.test(encoded) && isValidHttpUrl(encoded) ? encoded : null;
}

/** URL actions always go through Paseo. Files stay on the originating daemon. */
export function linkTarget(href: string, resolveFile?: LocalFileResolver): string | LocalFileTarget | null {
  const trimmed = href.trim();
  const value = trimmed.startsWith("`") ? trimmed.replace(/^`([^`]+)`$/, "$1") : trimmed;
  if (!value || /[\u0000-\u001f\u007f]/.test(value)) return null;
  if (/^https?:\/\//i.test(value)) return httpTarget(value);
  if (value.includes(":")) {
    if (internal.test(value) && !/\s|%(?![\da-f]{2})/i.test(value)) return value;
    if (/^mailto:[^\s?]+@[^\s?]+(?:\?\S*)?$/i.test(value) || /^tel:\+?[\d(). -]+$/i.test(value)) return value;
    if (loopback.test(value)) return httpTarget("http://" + value);
  }
  if (value.includes("@") && mail.test(value)) return "mailto:" + value;
  if (value.startsWith("//")) return httpTarget("https:" + value);
  if (bareDomain(value) || /^(?:www\.[^/\s]+\.\w+|paseo\.sh(?:[/?#]|$))/i.test(value)) return httpTarget("https://" + value);
  // A Markdown query string is not part of the filename. A literal '?' is %3F.
  const file = value.includes("?") ? value.replace(/\?[^#]*/, "") : value;
  return resolveFile?.(file.includes("\\ ") && file.includes("/") ? file.replace(/\\ /g, " ") : file) ?? null;
}

function automatic(text: string, resolveFile?: LocalFileResolver, code = false) {
  if (text.length > 8192 || !/[./\\@:]/.test(text) && !/^(?:Makefile|Dockerfile|README|LICENSE)$/.test(text)) return null;
  // Only an explicit Markdown link can opt into a protocol-relative URL.
  if (/^[\\/]{2}/.test(text)) return null;
  if (/^(?:https?:\/\/|paseo:\/\/|mailto:|www\.)/i.test(text) || loopback.test(text) || bareDomain(text) || (text.includes("@") && mail.test(text))) {
    return /\s/.test(text) ? null : linkTarget(text);
  }
  // Do not turn commands, expressions, slash commands or arbitrary code into paths.
  if (!resolveFile) return null;
  const end = text.search(/[?#]/);
  const path = end < 0 ? text : text.slice(0, end);
  if (/[=*|<>`"{};$]|&&/.test(path) || !code && /[&']/.test(path)) return null;
  if (path.includes("+") && path.replace(/\bC\+\+(?=[./\\])/gi, "").includes("+")) return null;
  if (code && /\s/.test(path) && /\s(?:-[-\w]|\.{0,2}\/|~\/)|\.[a-z]{1,8}\s+[^/\\]*[\\/]/i.test(path)) return null;
  if (/^\/[^/.]*$/.test(path) && !(code && /^\/(?:tmp|var|etc|usr|opt|home|Users|Volumes)$/.test(path))) return null;
  if (!pathStart.test(path)) {
    // Keep compiler locations and spaces in a path segment but reject command
    // prefixes such as `cat docs/foo.md` and expressions such as `call(f.ts)`.
    const name = path.endsWith(")") ? path.replace(/\(\d+(?:,\d+)?(?:-\d+(?:,\d+)?)?\)$/, "") : path;
    if (/^[^/\\]*[\s()[\]]/.test(name) || /^[^/\\]+\.env$/i.test(name)) return null;
  }
  const destination = linkTarget(text, resolveFile);
  // Consume abbreviated files as text (false). Retrying each word could
  // link the last word of a quoted path. URLs may legitimately contain "...".
  if (typeof destination !== "string" && /(?:^|[\\/])(?:\.{3}|…)(?:[\\/]|$)|:\d+[\\/]:\d+\b/.test(path)) return false;
  return destination;
}

type Link = { type: "link"; text: string; destination: string | LocalFileTarget; tokens?: InlineToken[] };
type Run = Exclude<InlineToken, { type: "link" }> | Link;

function proseRun(text: string, destination: Link["destination"] | false): Run {
  return destination ? { type: "link", text, destination } : { type: "text", text };
}

// Trim only sentence delimiters. Keep the matching parens in a URL or line suffix.
function candidate(word: string) {
  const start = word.startsWith("[::1]:") ? 0 : word.match(/^[([{<"'«“‘]+/)?.[0].length ?? 0;
  let end = word.length;
  let balance = 0;
  if (word.includes(")")) {
    for (let i = start; i < end; i++) {
      if (word[i] === "(") balance++;
      if (word[i] === ")") balance--;
    }
  }
  while (end > start) {
    const last = word[end - 1];
    if (last === ")" && balance < 0) balance++;
    else if (!".,;:!?]}>\"'»”’…".includes(last)) break;
    end--;
  }
  // In "./..." the ellipsis is a path segment, not sentence punctuation.
  if (word[end - 1] === "/" || word[end - 1] === "\\") {
    if (word.startsWith("...", end)) end += 3;
    else if (word[end] === "…") end++;
  }
  return { start, text: word.slice(start, end) };
}

// Only split a comma-separated list when each part is itself a file.
// Compiler locations, URLs and filenames in code keep their commas.
function fileList(text: string, resolveFile?: LocalFileResolver): Run[] | null {
  const runs: Run[] = [];
  for (const part of text.split(",")) {
    const destination = automatic(part, resolveFile);
    if (destination === null || typeof destination === "string") return null;
    if (runs.length) runs.push({ type: "text", text: "," });
    runs.push(proseRun(part, destination));
  }
  return runs;
}

const quoted = /"[^"\n]+"|'[^'\n]+'|«[^«»\n]+»|“[^“”\n]+”|‘[^‘’\n]+’|<[^<>\n]+>/g;

// Most text ends in sentence punctuation. Avoid scanning every word or
// allocating a new text run when there is no plausible link. A colon can
// still introduce a port or source location next to a reference.
function mayContainLink(text: string) {
  if (text.includes("/") || text.includes("\\") || text.includes("@")) return true;
  if (text.includes(":")) return text.includes(".") || /localhost:|\[::1\]:|Makefile|Dockerfile|README|LICENSE/i.test(text);
  return text.includes("Makefile") || text.includes("Dockerfile") || text.includes("README") || text.includes("LICENSE") ||
    (text.includes(".") && /\.\S/.test(text));
}

function appendProse(runs: Run[], source: string, resolveFile?: LocalFileResolver) {
  let offset = 0;
  function append(until: number) {
    if (until > offset) runs.push({ type: "text", text: source.slice(offset, until) });
  }
  function words(until: number) {
    const from = offset;
    const segment = source.slice(from, until);
    // Match whole candidate words in one pass. Anchor at a boundary so
    // a long unbroken identifier cannot retry every suffix. A trailing
    // period or colon is only sentence punctuation.
    const word = /(?:^|\s)(\S*(?:[/\\@]|[.:]\S|Makefile|Dockerfile|README|LICENSE)\S*)/g;
    for (let match; (match = word.exec(segment));) {
      const { start, text } = candidate(match[1]);
      const destination = automatic(text, resolveFile);
      if (destination === null) continue;
      const at = from + word.lastIndex - match[1].length + start;
      append(at);
      const list = typeof destination !== "string" && text.includes(",") && !text.includes("(")
        ? fileList(text, resolveFile) : null;
      if (list) runs.push(...list);
      else runs.push(proseRun(text, destination));
      offset = at + text.length;
    }
  }
  // Give an explicitly delimited path precedence over its individual words.
  if (resolveFile && /[\\/]/.test(source) && /["'«“‘<]/.test(source)) {
    for (const match of source.matchAll(quoted)) {
      if (match.index && !/[\s([{]/.test(source[match.index - 1])) continue;
      const text = match[0].slice(1, -1);
      if (!/[\\/]/.test(text)) continue;
      const destination = automatic(text, resolveFile, true);
      if (destination === null || typeof destination === "string") continue;
      words(match.index);
      append(match.index + 1);
      runs.push(proseRun(text, destination));
      offset = match.index + 1 + text.length;
    }
  }
  words(source.length);
  append(source.length);
}

/** Rendering only. Keep the cached Markdown, review anchors and clipboard source intact. */
export function linkRuns(tokens: InlineToken[], resolveFile?: LocalFileResolver): Run[] {
  const runs: Run[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.type === "link") {
      const destination = linkTarget(token.url, resolveFile);
      if (destination) runs.push({ ...token, destination });
      else runs.push({ type: "text", text: token.text });
    } else if (token.type === "code") {
      const destination = token.text === "~" ? resolveFile?.("~") : automatic(token.text, resolveFile, true);
      runs.push(destination ? { type: "link", text: token.text, tokens: [token], destination } : token);
    } else if (token.type === "text" && !token.literal) {
      // Reference-like route segments such as [id] split an otherwise
      // continuous path. Inspect the entire word, never its individual halves.
      let text = token.text;
      let next = tokens[i + 1];
      while (next?.type === "text" && !next.literal) {
        text += next.text;
        i++;
        next = tokens[i + 1];
      }
      if (mayContainLink(text)) appendProse(runs, text, resolveFile);
      else runs.push(text === token.text ? token : { type: "text", text });
    } else runs.push(token);
  }
  return runs;
}

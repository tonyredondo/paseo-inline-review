import type { InlineToken, LocalFileResolver, LocalFileTarget } from "../shared/markdown-parse.ts";
import { isValidHttpUrl } from "../shared/review.ts";

// Keep ambiguous suffixes such as .md and .ts available for workspace files.
const domain = /^(?:[a-z0-9][a-z0-9-]{0,62}\.)+(?:com|org|net|dev|io|app|ai|co|edu|gov|es|uk|de|fr|me|info|xyz|cloud|tech)(?::\d+)?(?:[/?#]|$)/i;
const mail = /^[\w.%+-]{1,64}@[\w-]+(?:\.[\w-]+)+$/;
const internal = /^paseo:\/\/(?:h\/[^/?#]+\/(?:workspace|agent)\/[^/?#]+|settings(?:\/(?:general|hosts|appearance|sidebar|chat|shortcuts|notifications|about))?|sessions|schedules|open-project|new)\/?$/;
const pathStart = /^(?:[a-z]:[\\/]|~[\\/]|\.\.?[\\/]|\/|file:\/\/|sandbox:\/)/i;

/** URL actions always go through Paseo. Files stay on the originating daemon. */
export function linkTarget(href: string, resolveFile?: LocalFileResolver): string | LocalFileTarget | null {
  const value = href.trim().replace(/^`([^`]+)`$/, "$1");
  if (!value || /[\u0000-\u001f\u007f]/.test(value)) return null;
  if (internal.test(value) && !/\s|%(?![\da-f]{2})/i.test(value)) return value;
  if (/^mailto:[^\s?]+@[^\s?]+(?:\?\S*)?$/i.test(value) || /^tel:\+?[\d(). -]+$/i.test(value)) return value;
  if (mail.test(value)) return "mailto:" + value;
  const url = value.startsWith("//") ? "https:" + value
    : domain.test(value) || /^(?:www\.[^/\s]+\.\w+|paseo\.sh(?:[/?#]|$))/i.test(value) ? "https://" + value : value;
  if (/^https?:\/\//i.test(url)) {
    return !/[\s\\]/.test(url) && !/^https?:\/\/\//i.test(url) && isValidHttpUrl(url) ? url : null;
  }
  // A Markdown query string is not part of the filename. A literal '?' is %3F.
  return resolveFile?.(value.replace(/\?[^#]*/, "")) ?? null;
}

function automatic(text: string, resolveFile?: LocalFileResolver) {
  if (text.length > 8192 || !/[./\\@]/.test(text) && !/^(?:Makefile|Dockerfile|README|LICENSE)$/.test(text)) return null;
  // Only an explicit Markdown link can opt into a protocol-relative URL.
  if (/^[\\/]{2}/.test(text)) return null;
  if (/^(?:https?:\/\/|paseo:\/\/|mailto:|www\.)/i.test(text) || domain.test(text) || mail.test(text)) {
    return linkTarget(text);
  }
  // Do not turn commands, expressions, slash commands or arbitrary code into paths.
  if (!resolveFile || /[=+*|<>`"'{};&$]/.test(text) || /^\/[^/.]*$/.test(text)) return null;
  if (!pathStart.test(text)) {
    // Keep compiler locations and spaces in a path segment but reject command
    // prefixes such as `cat docs/foo.md` and expressions such as `call(f.ts)`.
    const path = text.replace(/\(\d+(?:,\d+)?(?:-\d+(?:,\d+)?)?\)$/, "");
    if (/^[^/\\]*\s|[()[\]]/.test(path) || /^[^/\\]+\.env$/i.test(path)) return null;
  }
  return linkTarget(text, resolveFile);
}

type Link = { type: "link"; text: string; destination: string | LocalFileTarget; tokens?: InlineToken[] };
type Run = Exclude<InlineToken, { type: "link" }> | Link;

// Trim only sentence delimiters. Keep the matching parens in a URL or line suffix.
function candidate(word: string) {
  const start = word.match(/^[([{<"'«“‘]*/)?.[0].length ?? 0;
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
  return { start, text: word.slice(start, end) };
}

/** Rendering only. Keep the cached Markdown, review anchors and clipboard source intact. */
export function linkRuns(tokens: InlineToken[], resolveFile?: LocalFileResolver): Run[] {
  const runs: Run[] = [];
  for (const token of tokens) {
    if (token.type === "link") {
      const destination = linkTarget(token.url, resolveFile);
      if (destination) runs.push({ ...token, destination });
      else runs.push({ type: "text", text: token.text });
    } else if (token.type === "code") {
      const destination = token.text === "~" ? resolveFile?.("~") : automatic(token.text, resolveFile);
      runs.push(destination ? { type: "link", text: token.text, tokens: [token], destination } : token);
    } else if (token.type === "text" && /[./\\@]|Makefile|Dockerfile|README|LICENSE/.test(token.text)) {
      let offset = 0;
      for (const match of token.text.matchAll(/\S+/g)) {
        const { start, text } = candidate(match[0]);
        const destination = automatic(text, resolveFile);
        if (!destination) continue;
        const at = match.index + start;
        if (at > offset) runs.push({ type: "text", text: token.text.slice(offset, at) });
        runs.push({ type: "link", text, destination });
        offset = at + text.length;
      }
      if (!offset) runs.push(token);
      else if (offset < token.text.length) runs.push({ type: "text", text: token.text.slice(offset) });
    } else runs.push(token);
  }
  return runs;
}

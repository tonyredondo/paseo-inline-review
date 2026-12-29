import { completedSourceKey } from "../shared/assistant.ts";
import {
  classifyLocalFileLink, extractRefDefs, isMediaPath, parseBlocks, parseInline,
  type InlineToken, type LocalFileResolver, type LocalFileTarget,
} from "../shared/markdown-parse.ts";
import type { ReviewComment } from "../shared/review.ts";
import { linkRuns, linkTarget } from "./link-targets.ts";
import type { PeerDelivery } from "./peer-groups.ts";
import type { ReaderRow } from "./resume-history.ts";

type GroupedRow = ReaderRow & { deliveries?: PeerDelivery[] };

// Only Retomar owns the complete list. Hidden tools do not break a visible
// run here, whereas the native chat must prove adjacency before grouping.
export function groupPeers(rows: ReaderRow[]): GroupedRow[] {
  let groups: GroupedRow[] | undefined;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row.kind !== "peer" || !row.sender || rows[i + 1]?.kind !== "peer" || !rows[i + 1].sender) {
      groups?.push(row);
      continue;
    }
    groups ??= rows.slice(0, i);
    const deliveries: PeerDelivery[] = [];
    do {
      const { seq, timestamp, text, sender } = rows[i++];
      deliveries.push({ callId: String(seq), time: Date.parse(timestamp ?? ""), sender: sender!, text });
    } while (rows[i]?.kind === "peer" && rows[i].sender);
    i--;
    groups.push({ ...row, deliveries });
  }
  return groups ?? rows;
}

export function resultOnly(row: ReaderRow, index: number, rows: readonly ReaderRow[]) {
  // Paseo also reports provider failures as anonymous assistant messages.
  // Retries can leave the same notice between tools. Keep the last timestamp.
  if (row.kind === "reply" && row.messageId == null && row.text.startsWith("[System Error] ")) {
    const next = rows[index + 1];
    return next?.kind !== "reply" || next.messageId != null || next.text !== row.text;
  }
  return row.kind === "user" || row.kind === "error" || !!row.result;
}

export function splitPending(rows: ReaderRow[], comments: readonly ReviewComment[]) {
  const here: ReviewComment[] = [], elsewhere: ReviewComment[] = [];
  const ids = new Set<string>(), anonymous = new Set<string>();
  const needsKeys = comments.some(c => c.status === "pending" && !c.messageId && c.sourceKey);
  for (const row of rows) {
    if (row.kind !== "reply") continue;
    if (row.messageId != null) ids.add(row.messageId);
    if (needsKeys) anonymous.add(completedSourceKey(Date.parse(row.timestamp ?? ""), row.text));
  }
  for (const comment of comments) {
    if (comment.status !== "pending") continue;
    const match = comment.messageId != null ? ids.has(comment.messageId)
      : comment.sourceKey && anonymous.has(comment.sourceKey);
    (match ? here : elsewhere).push(comment);
  }
  return { here, elsewhere };
}

export type Resource = { kind: "image" | "media" | "file" | "link"; target: LocalFileTarget | string; title: string };

const embeddedPhoto = /^data:image\/(?:png|jpe?g|gif|webp|avif|bmp);base64,[a-z0-9+/]+={0,2}$/i;
const loopback = /^https?:\/\/(?:localhost|127(?:\.\d{1,3}){3}|\[::1\]|0\.0\.0\.0)(?:[/:?#]|$)/i;

// Run only on request, once per original message (not per virtual slice).
// Use exactly the renderer's link recognizer, including its code exclusions.
export function collectResources(rows: ReaderRow[], host: string, root?: string | null, senders?: Map<string, string>) {
  const resources = new Map<string, Resource>();
  function add(target: Resource["target"] | null, title: string, photo = false) {
    if (!target) return;
    const link = typeof target === "string";
    const path = link ? target : target.path;
    const key = link ? path : JSON.stringify([path, target.lineStart, target.lineEnd]);
    const image = photo || (!link && !target.lineStart && /\.(?:avif|bmp|gif|heic|jpe?g|png|tiff?|webp)$/i.test(path));
    const previous = resources.get(key);
    if (previous && (!image || previous.kind === "image")) return;
    const kind = image ? "image" : link ? "link" : isMediaPath(path) ? "media" : "file";
    const name = title.trim() || (link && /^data:/i.test(path) ? "" : path.split(/[\\/]/).pop() || path);
    resources.set(key, { kind, title: name, target });
  }
  for (const { text, sender, images } of rows) {
    const remote = sender?.serverId && sender.serverId !== host;
    const workspaceRoot = sender ? senders?.get(sender.id) : root;
    const resolve: LocalFileResolver | undefined = remote ? undefined
      : (href, options) => classifyLocalFileLink(href, { workspaceRoot, ...options });
    if (images && !remote) for (const { path, alt } of images) add({ path }, alt, true);
    if (!text || !/[./\\@:~]|!\[|Makefile|Dockerfile|README|LICENSE/.test(text)) continue;
    const refs = extractRefDefs(text);
    function link(target: Resource["target"] | null, title: string, photo = false) {
      // Paseo forwards loopback URLs through the active host. A remote
      // sender's localhost would otherwise open an unrelated service.
      if (remote && typeof target === "string" && loopback.test(target)) return;
      add(target, title, photo);
    }
    function inline(tokens: InlineToken[]) {
      for (const token of linkRuns(tokens, resolve)) {
        if (token.type === "link") link(token.destination, token.text);
        else if (token.type === "image") {
          if (embeddedPhoto.test(token.url)) add(token.url, token.alt, true);
          else {
            const target = resolve?.(token.url, { image: true }) ?? linkTarget(token.url);
            if (typeof target !== "string" || /^https?:\/\//i.test(target)) link(target, token.alt, true);
          }
          if (token.linkUrl) link(linkTarget(token.linkUrl, resolve), token.alt);
        } else if ("tokens" in token) inline(token.tokens);
      }
    }
    function visit(source: string, depth = 0) {
      for (const block of parseBlocks(source, refs)) {
        switch (block.kind) {
          case "p": case "alert": inline(parseInline(block.lines.join("\n"), refs)); break;
          case "heading": case "quote": case "footnote": inline(parseInline(block.text, refs)); break;
          case "bullet": case "ordered": for (const item of block.items) inline(item.spans); break;
          case "table":
            for (const cell of block.header) inline(cell.spans);
            for (const row of block.rows) for (const cell of row) inline(cell.spans);
            break;
          case "details":
            inline(parseInline(block.summary, refs));
            if (depth < 8) visit(block.lines.join("\n"), depth + 1);
        }
      }
    }
    visit(text);
  }
  return [...resources.values()];
}

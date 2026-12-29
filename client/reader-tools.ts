import { completedSourceKey } from "../shared/assistant.ts";
import {
  classifyLocalFileLink, extractRefDefs, isMediaPath, parseBlocks, parseInline,
  type InlineToken, type LocalFileResolver, type LocalFileTarget,
} from "../shared/markdown-parse.ts";
import { splitParagraphs, type ReviewComment } from "../shared/review.ts";
import { linkRuns, linkTarget } from "./link-targets.ts";
import type { PeerDelivery } from "./peer-groups.ts";
import { combine, gallerySource, type GallerySource, type TimelineGallery } from "./timeline-gallery.ts";
import type { ReaderRow } from "./resume-history.ts";

export type GroupedRow = ReaderRow & { deliveries?: PeerDelivery[]; gallery?: TimelineGallery; members?: ReaderRow[] };

// Match the chat's eligibility rules. Never guess adjacency from the
// filtered results, or a filename from which message to comment on.
export function groupReaderRows(rows: ReaderRow[]): GroupedRow[] {
  const peers = groupPeers(rows);
  if (!peers.some(row => row.photoGroup)) return peers;
  const seen = new Set<string>(), repeated = new Set<string>();
  for (const { messageId } of peers) if (messageId) {
    if (seen.has(messageId)) repeated.add(messageId);
    seen.add(messageId);
  }
  const groups: GroupedRow[] = [];
  let sources: GallerySource[] = [], members: ReaderRow[] = [];
  function flush() {
    if (!sources.length) return;
    if (sources.length === 1) groups.push(members[0]);
    else groups.push({ ...members[0], members, gallery: combine(sources, sources[0], { reveal: {} }) });
    sources = [];
    members = [];
  }
  for (const row of peers) {
    const source = row.photoGroup && row.messageId && !repeated.has(row.messageId) && gallerySource(row.messageId, row.text);
    if (!source || members[0]?.photoGroup !== row.photoGroup) flush();
    if (source) { sources.push(source); members.push(row); }
    else groups.push(row);
  }
  flush();
  return groups;
}

export function visibleInResults<T extends GroupedRow>(rows: T[], messages: ReaderRow[]) {
  const visible = new Set(messages.filter(resultOnly).map(row => row.seq));
  return rows.filter(row => visible.has(row.seq) || row.members?.some(m => visible.has(m.seq)));
}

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
  return row.kind === "user" || row.kind === "error" || row.kind === "failure" || !!row.result;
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

export function pendingScope(messages: ReaderRow[], items: GroupedRow[], comments: readonly ReviewComment[]) {
  const { here, elsewhere } = splitPending(messages, comments);
  const local = splitPending(items.flatMap(item => item.members ?? [item]), here);
  return { visible: local.here, hidden: local.elsewhere, elsewhere };
}

export type ResourceSource = {
  seq: number; paragraph: number; label?: string; image?: { url: string; alt: string; index: number };
};
export type Resource = { sources: ResourceSource[]; kind: "image" | "media" | "file" | "link"; target: LocalFileTarget | string; title: string };

// The list already belongs to one installation. Group only resolved local
// destinations on it. Keep different ranges and their source paragraphs.
export function groupResources(files: Resource[]) {
  const groups = new Map<string, Resource[]>();
  for (const item of files) {
    const key = typeof item.target === "string" ? "url:" + item.target : "path:" + item.target.path;
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return [...groups.values()];
}

// Web drops the end of multi-line paths. Shorten only the displayed
// directory prefix, and only if the resulting local name is unambiguous.
export function resourceLabels(groups: Resource[][]) {
  const labels = new Map<Resource[], string>();
  const seen = new Map<string, Resource[]>();
  for (const group of groups) {
    const { target } = group[0];
    if (typeof target === "string") {
      labels.set(group, /^data:/i.test(target) ? "" : target);
      continue;
    }
    const path = target.path;
    const suffix = path.length > 44 && path.match(/([\\/][^\\/]+){2}[\\/]?$/)?.[0];
    const label = suffix && suffix.length + 1 < path.length ? "…" + suffix : path;
    const prior = seen.get(label);
    if (prior) {
      const original = prior[0].target;
      if (typeof original !== "string") labels.set(prior, original.path);
      labels.set(group, path);
    } else {
      seen.set(label, group);
      labels.set(group, label);
    }
  }
  return labels;
}

export function resourceRange({ target }: Resource) {
  if (typeof target === "string" || !target.lineStart) return "";
  return String(target.lineStart) + (target.lineEnd && target.lineEnd !== target.lineStart ? "–" + target.lineEnd : "");
}

const embeddedPhoto = /^data:image\/(?:png|jpe?g|gif|webp|avif|bmp);base64,[a-z0-9+/]+={0,2}$/i;
const loopback = /^https?:\/\/(?:localhost|127(?:\.\d{1,3}){3}|\[::1\]|0\.0\.0\.0)(?:[/:?#]|$)/i;

// Run only on request, once per original message (not per virtual slice).
// Use exactly the renderer's link recognizer, including its code exclusions.
export function collectResources(rows: ReaderRow[], host: string, root?: string | null, senders?: Map<string, string>) {
  const resources = new Map<string, Resource>();
  let seq = 0, paragraph = 0, imageIndex = 0;
  function add(target: Resource["target"] | null, title: string, photo = false, original?: string) {
    if (!target) return;
    const link = typeof target === "string";
    const path = link ? target : target.path;
    const key = link ? path : JSON.stringify([path, target.lineStart, target.lineEnd]);
    const image = photo || (!link && !target.lineStart && /\.(?:avif|bmp|gif|heic|jpe?g|png|tiff?|webp)$/i.test(path));
    const previous = resources.get(key);
    const sources = previous?.sources ?? [];
    const last = sources.at(-1);
    if (original || last?.seq !== seq || last.paragraph !== paragraph || last.label !== title) {
      sources.push({ seq, paragraph, label: title, ...(original && { image: { url: original, alt: title, index: imageIndex } }) });
    }
    if (previous && (!image || previous.kind === "image")) return;
    const kind = image ? "image" : link ? "link" : isMediaPath(path) ? "media" : "file";
    const name = title.trim() || (link && /^data:/i.test(path) ? "" : path.split(/[\\/]/).pop() || path);
    resources.set(key, { kind, title: name, target, sources });
  }
  for (const row of rows) {
    const { text, sender, images } = row;
    seq = row.seq;
    paragraph = 0;
    const remote = sender?.serverId && sender.serverId !== host;
    const workspaceRoot = sender ? senders?.get(sender.id) : root;
    const resolve: LocalFileResolver | undefined = remote ? undefined
      : (href, options) => classifyLocalFileLink(href, { workspaceRoot, ...options });
    if (images && !remote) for (const { path, alt } of images) add({ path }, alt, true);
    if (!text || !/[./\\@:~]|!\[|Makefile|Dockerfile|README|LICENSE/.test(text)) continue;
    const refs = extractRefDefs(text);
    function link(target: Resource["target"] | null, title: string, original?: string) {
      // Paseo forwards loopback URLs through the active host. A remote
      // sender's localhost would otherwise open an unrelated service.
      if (remote && typeof target === "string" && loopback.test(target)) return;
      add(target, title, !!original, original);
    }
    function inline(tokens: InlineToken[]) {
      for (const token of linkRuns(tokens, resolve)) {
        if (token.type === "link") link(token.destination, token.text);
        else if (token.type === "image") {
          if (embeddedPhoto.test(token.url)) add(token.url, token.alt, true, token.url);
          else {
            const target = resolve?.(token.url, { image: true }) ?? linkTarget(token.url);
            if (typeof target !== "string" || /^https?:\/\//i.test(target)) link(target, token.alt, token.url);
          }
          imageIndex++;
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
    const chunks = row.kind === "reply" ? splitParagraphs(text) : [text];
    for (const chunk of chunks) {
      imageIndex = 0;
      visit(chunk);
      paragraph++;
    }
  }
  return [...resources.values()];
}

export type UpdateKind = "answers" | "peers" | "errors" | "photos" | "files";

export function sinceReading(messages: ReaderRow[], mark: { prompt: number; through: number; seq: number },
  host: string, root?: string | null) {
  if (messages[0]?.seq !== mark.prompt) return [];
  const changed = messages.filter(row => row.seq > Math.max(mark.seq, mark.through));
  if (!changed.length) return [];
  const updates: (ResourceSource & { kind: UpdateKind; count: number; files?: Resource[] })[] = [];
  function add(kind: UpdateKind, entries: ReaderRow[]) {
    if (entries.length) updates.push({ kind, count: entries.length, seq: entries[0].seq, paragraph: 0 });
  }
  const notice = (row: ReaderRow) => row.kind === "reply" && row.messageId == null && row.text.startsWith("[System Error] ");
  add("answers", changed.filter(row => row.result && !notice(row)));
  add("peers", changed.filter(row => row.kind === "peer"));
  add("errors", changed.filter(resultOnly).filter(row => row.kind === "error" || row.kind === "failure" || notice(row)));
  // Count occurrences just like the gallery, including repeated URLs.
  // Limit the file shortcut to the same references that its count covers.
  const resources = collectResources(changed, host, root);
  const photos = resources.filter(r => r.kind === "image");
  if (photos.length) updates.push({ ...photos[0].sources[0], kind: "photos",
    count: photos.reduce((count, item) => count + item.sources.length, 0) });
  const files = resources.filter(r => r.kind === "file" || r.kind === "media");
  if (files.length) updates.push({ ...files[0].sources[0], kind: "files", count: groupResources(files).length, files });
  return updates;
}

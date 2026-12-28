import { defineRpc, defineSubscription, type SubscriptionEvent } from "@getpaseo/plugin";
import { z } from "zod";
import { compactQuotedImages, createBlockScanner, extractRefDefs, parseBlocks, parseInline, reviewParagraphSource, type InlineToken } from "./markdown-parse.ts";
import { locateReviewTarget, reviewTargetQuote, reviewTargetSchema, sameReviewTarget } from "./review-target.ts";
export { blockReviewTarget, imageReviewTarget, locateReviewTarget, reviewTargetLabel, sameReviewTarget, tableCellReviewTarget } from "./review-target.ts";
export type { ReviewTarget } from "./review-target.ts";

/** Data carried by the plugin-owned replacement of an assistant message. */
export const reviewItemSchema = z.object({
  messageId: z.string().nullable(),
  text: z.string(),
  phase: z.enum(["streaming", "complete"]),
});

export type ReviewItemData = z.output<typeof reviewItemSchema>;

export const codeLineAnchorSchema = z.object({
  /** Code-block index inside the stable paragraph snapshot. */
  blockIndex: z.number().int().nonnegative(),
  /** Zero-based source line inside the fenced/indented code block. */
  lineIndex: z.number().int().nonnegative(),
  lineText: z.string(),
  /** Nearest source lines, stored in document order to disambiguate duplicates. */
  contextBefore: z.array(z.string()).max(4),
  contextAfter: z.array(z.string()).max(4),
});

export type CodeLineAnchor = z.output<typeof codeLineAnchorSchema>;

export const reviewCommentSchema = z.object({
  id: z.string(),
  agentId: z.string(),
  messageId: z.string().nullable(),
  /** Zero-based paragraph index inside the commented assistant message. */
  paragraphIndex: z.number().int(),
  /**
   * Zero-based position across all ordered and unordered lists in the
   * paragraph. Omit for comments that do not target a single item.
   */
  itemIndex: z.number().int().nullable().optional(),
  /** A precise source-line target inside this paragraph's Markdown code block. */
  codeAnchor: codeLineAnchorSchema.nullable().optional(),
  /** A response-wide, table-cell, image or structured Markdown block target. */
  target: reviewTargetSchema.nullable().optional(),
  /** Snapshot of the commented paragraph, used for quoting and anchoring. */
  paragraphText: z.string(),
  text: z.string(),
  createdAt: z.string(),
  /** Edits and reopens advance the version. Delivery acknowledges that exact version. */
  revision: z.number().int().nonnegative().default(0),
  /** Last edit time, independent of when a device received a delivery receipt. */
  updatedAt: z.string().optional(),
  /** Renderer identity while streaming or a stable key for an anonymous completed row. */
  sourceKey: z.string().nullable().optional(),
  /** Pending comments join the next review. Sent includes queued or manually marked comments. */
  status: z.enum(["pending", "sent"]),
  /** Receipt time, independent of the content revision and the device's last edit. */
  sentAtMs: z.number().int().nonnegative().optional(),
});

export type ReviewComment = z.output<typeof reviewCommentSchema>;

const CODE_CONTEXT_RADIUS = 2;

export function createCodeLineAnchor(
  code: string,
  blockIndex: number,
  lineIndex: number,
  contextRadius = CODE_CONTEXT_RADIUS,
): CodeLineAnchor {
  const lines = code.split(/\r?\n/);
  if (lineIndex < 0 || lineIndex >= lines.length) {
    throw new RangeError(`Code line ${lineIndex} is outside the ${lines.length}-line block.`);
  }
  const radius = Math.max(0, Math.min(4, contextRadius));
  return {
    blockIndex,
    lineIndex,
    lineText: lines[lineIndex],
    contextBefore: lines.slice(Math.max(0, lineIndex - radius), lineIndex),
    contextAfter: lines.slice(lineIndex + 1, lineIndex + 1 + radius),
  };
}

export function sameCodeLineAnchor(
  a: CodeLineAnchor | null | undefined,
  b: CodeLineAnchor | null | undefined,
): boolean {
  if (a === b) return true;
  if (!a && !b) return true;
  if (!a || !b) return false;
  return (
    a.blockIndex === b.blockIndex &&
    a.lineIndex === b.lineIndex &&
    a.lineText === b.lineText &&
    a.contextBefore.length === b.contextBefore.length &&
    a.contextBefore.every((line, index) => line === b.contextBefore[index]) &&
    a.contextAfter.length === b.contextAfter.length &&
    a.contextAfter.every((line, index) => line === b.contextAfter[index])
  );
}

// Older snapshots retained the carriage return in each line of a CRLF block.
function codeLineText(line: string): string {
  return line.endsWith("\r") ? line.slice(0, -1) : line;
}

function codeAnchorContextScore(lines: string[], lineIndex: number, anchor: CodeLineAnchor): number {
  let score = 0;
  for (let index = 0; index < anchor.contextBefore.length; index += 1) {
    const offset = anchor.contextBefore.length - index;
    if (lines[lineIndex - offset] === codeLineText(anchor.contextBefore[index])) score += 1;
  }
  for (let index = 0; index < anchor.contextAfter.length; index += 1) {
    if (lines[lineIndex + index + 1] === codeLineText(anchor.contextAfter[index])) score += 1;
  }
  return score;
}

/** Re-finds one selected source line after streaming inserts or re-chunks text. */
export function locateCodeLineAnchor(paragraph: string, anchor: CodeLineAnchor): CodeLineAnchor | null {
  const candidates: Array<{
    code: string;
    blockIndex: number;
    lineIndex: number;
    contextScore: number;
    sameBlock: boolean;
    distance: number;
  }> = [];
  let codeBlockIndex = 0;
  const selected = codeLineText(anchor.lineText);
  for (const block of parseBlocks(paragraph)) {
    if (block.kind !== "code") continue;
    const lines = block.text.split("\n");
    for (const [lineIndex, line] of lines.entries()) {
      if (line !== selected) continue;
      candidates.push({
        code: block.text,
        blockIndex: codeBlockIndex,
        lineIndex,
        contextScore: codeAnchorContextScore(lines, lineIndex, anchor),
        sameBlock: codeBlockIndex === anchor.blockIndex,
        distance: Math.abs(codeBlockIndex - anchor.blockIndex) + Math.abs(lineIndex - anchor.lineIndex),
      });
    }
    codeBlockIndex += 1;
  }
  candidates.sort((a, b) =>
    b.contextScore - a.contextScore ||
    Number(b.sameBlock) - Number(a.sameBlock) ||
    a.distance - b.distance ||
    a.blockIndex - b.blockIndex ||
    a.lineIndex - b.lineIndex,
  );
  const winner = candidates[0];
  if (!winner) return null;
  const storedContextLines = anchor.contextBefore.length + anchor.contextAfter.length;
  // A matching line with wholly different neighbours is more likely another
  // occurrence than the original target. Leave the comment unattached rather
  // than silently moving it to unrelated code.
  if (storedContextLines > 0 && winner.contextScore === 0) return null;
  const radius = Math.max(CODE_CONTEXT_RADIUS, anchor.contextBefore.length, anchor.contextAfter.length);
  return createCodeLineAnchor(winner.code, winner.blockIndex, winner.lineIndex, radius);
}

function commentVersionTime(comment: ReviewComment): string {
  return comment.updatedAt ?? comment.createdAt;
}

function sameCommentContent(a: ReviewComment, b: ReviewComment): boolean {
  return (
    a.id === b.id &&
    a.agentId === b.agentId &&
    a.createdAt === b.createdAt &&
    a.text === b.text &&
    a.paragraphIndex === b.paragraphIndex &&
    a.itemIndex === b.itemIndex &&
    sameCodeLineAnchor(a.codeAnchor, b.codeAnchor) &&
    sameReviewTarget(a.target, b.target) &&
    a.messageId === b.messageId &&
    a.paragraphText === b.paragraphText &&
    a.sourceKey === b.sourceKey &&
    a.revision === b.revision &&
    a.updatedAt === b.updatedAt
  );
}

function commentContentKey(comment: ReviewComment): string {
  // Schema order is stable across devices. Preserve the same null/absent
  // equivalence as sameCommentContent when comparing with a third edit.
  const parsed = reviewCommentSchema.parse(comment);
  return JSON.stringify({
    ...parsed,
    codeAnchor: parsed.codeAnchor ?? undefined,
    target: parsed.target ?? undefined,
    status: undefined,
    sentAtMs: undefined,
  });
}

/** Orders two copies so every client and the daemon resolve conflicts alike. */
export function compareReviewCommentVersions(a: ReviewComment, b: ReviewComment): number {
  if (a === b) return 0;
  const aRevision = a.revision ?? 0;
  const bRevision = b.revision ?? 0;
  if (aRevision !== bRevision) return aRevision - bRevision;
  const leftTime = commentVersionTime(a);
  const rightTime = commentVersionTime(b);
  if (leftTime !== rightTime) return leftTime < rightTime ? -1 : 1;
  if (!sameCommentContent(a, b)) {
    const left = commentContentKey(a);
    const right = commentContentKey(b);
    if (left !== right) return left < right ? -1 : 1;
  }
  // Only an exact match may advance from pending to sent. A reopen has a newer revision.
  return Number(a.status === "sent") - Number(b.status === "sent");
}

/** Prevents id-less streaming comments from leaking into sibling messages. */
export function commentBelongsToReviewSource(
  comment: ReviewComment,
  messageId: string | null,
  sourceKey: string,
): boolean {
  if (comment.messageId !== null) return comment.messageId === messageId;
  return comment.sourceKey !== null && comment.sourceKey !== undefined && comment.sourceKey === sourceKey;
}

/** Number items across all list blocks in one paragraph, in render order. */
export function listItemText(spans: readonly InlineToken[]): string {
  return spans.map(token => "text" in token ? token.text : "").join("");
}

export function locateListItem(paragraph: string, preferred: number, text: string, refs?: Map<string, string>): number {
  const items = parseBlocks(paragraph, refs).flatMap(block =>
    block.kind === "bullet" || block.kind === "ordered" ? block.items.map(item => listItemText(item.spans)) : [],
  );
  if (items[preferred] === text) return preferred;
  const found = items.indexOf(text);
  // Older comments quoted the literal [label][ref] before lists resolved links.
  if (found < 0 && refs?.size && text.includes("[")) return locateListItem(paragraph, preferred, text);
  return found >= 0 && items.lastIndexOf(text) === found ? found : -1;
}

export type CommentAnchor = Pick<ReviewComment, "codeAnchor" | "itemIndex" | "paragraphIndex" | "paragraphText" | "target">;

/** Resolve the paragraph and its precise inline anchor together, including after edits. */
export function locateReviewComment<T extends CommentAnchor>(
  comment: T,
  paragraphs: readonly string[],
  refs?: Map<string, string>,
): T | null {
  if (comment.target?.kind === "response") return null;
  function at(paragraphIndex: number): T | null {
    const paragraph = paragraphs[paragraphIndex];
    if (paragraph === undefined) return null;
    if (comment.target) {
      const target = locateReviewTarget(paragraph, comment.target, refs);
      return target ? { ...comment, paragraphIndex, target } : null;
    }
    if (comment.codeAnchor) {
      const codeAnchor = locateCodeLineAnchor(paragraph, comment.codeAnchor);
      return codeAnchor ? { ...comment, paragraphIndex, codeAnchor } : null;
    }
    if (comment.itemIndex != null) {
      const itemIndex = locateListItem(paragraph, comment.itemIndex, comment.paragraphText, refs);
      return itemIndex === -1 ? null : { ...comment, paragraphIndex, itemIndex };
    }
    // A snapshot taken during streaming may be a prefix of the final paragraph.
    if (paragraph !== comment.paragraphText &&
        !(comment.paragraphText.length >= 40 && paragraph.startsWith(comment.paragraphText))) return null;
    return paragraphIndex === comment.paragraphIndex ? comment : { ...comment, paragraphIndex };
  }
  const exact = at(comment.paragraphIndex);
  if (exact) return exact;
  let match: T | null = null;
  for (let index = 0; index < paragraphs.length; index++) {
    if (index === comment.paragraphIndex) continue;
    const candidate = at(index);
    if (!candidate) continue;
    if (match) return null;
    match = candidate;
  }
  return match;
}

export function findReviewCommentParagraphIndex(
  comment: CommentAnchor,
  paragraphs: readonly string[],
  refs?: Map<string, string>,
): number {
  return locateReviewComment(comment, paragraphs, refs)?.paragraphIndex ?? -1;
}

/** Pulls the persisted comments for one agent into the client store. */
export const loadCommentsRpc = defineRpc({
  name: "review.load-comments",
  input: z.object({ agentId: z.string() }),
  output: z.object({
    comments: z.array(reviewCommentSchema),
    /** Ids deleted on any device. Devices drop them instead of resurrecting. */
    deleted: z.array(z.string()).optional(),
  }),
});

const pendingCount = z.object({ agentId: z.string(), count: z.number().int().nonnegative() });

/** Send only counts and invalidations. Visible agents fetch the changed buckets. */
export const commentChanges = defineSubscription({
  name: "review.comment-changes",
  input: z.object({}),
  event: z.discriminatedUnion("type", [
    z.object({ type: z.literal("snapshot"), pending: z.array(pendingCount) }),
    pendingCount.extend({ type: z.literal("changed") }),
  ]),
});

export type CommentChange = SubscriptionEvent<typeof commentChanges>;

const commentPatch = z.object({
  length: z.number().int().nonnegative(),
  prefix: z.number().int().nonnegative(),
  suffix: z.number().int().nonnegative(),
});
export type CommentPatch = z.infer<typeof commentPatch>;

// Group common fields for transport. A numeric quote points to the first
// row in this same batch with the exact text, never to client-side state.
const field = reviewCommentSchema.shape;
const commentColumns = z.object({
  id: field.id.array(), messageId: field.messageId.array(), paragraphIndex: field.paragraphIndex.array(),
  paragraphText: z.array(field.paragraphText.or(z.number().int().nonnegative())),
  text: field.text.array(), createdAt: field.createdAt.array(), revision: field.revision.array(),
  status: field.status.array(), sentAtMs: field.sentAtMs.unwrap().nullable().array(),
  extra: reviewCommentSchema.pick({ itemIndex: true, codeAnchor: true, target: true, updatedAt: true, sourceKey: true }).array(),
});
export type CommentColumns = z.infer<typeof commentColumns>;

const commentSyncBucketSchema = z.object({
  agentId: z.string(),
  revision: z.number().int().nonnegative(),
  /** Reuse these edges of the previous revision around the replacement comments. */
  patch: commentPatch.optional(),
  comments: z.array(reviewCommentSchema),
  columns: commentColumns.optional(),
  deleted: z.array(z.string()),
});

/** Batches cross-device comment refreshes and omits unchanged agent payloads. */
export const syncCommentsRpc = defineRpc({
  name: "review.sync-comments",
  input: z.object({
    epoch: z.string().optional(),
    /** Piggyback badge counts only while the live subscription is unavailable. */
    includePending: z.boolean().optional(),
    /** A clean client can reconcile against the complete live list without old deletion IDs. */
    omitDeleted: z.boolean().optional(),
    /** Only clients holding the exact previous bucket can apply a range replacement. */
    acceptPatches: z.boolean().optional(),
    /** Older clients always receive complete comment objects. */
    columns: z.boolean().optional(),
    agents: z.array(z.object({
      agentId: z.string(),
      revision: z.number().int().nonnegative().optional(),
    })),
  }),
  output: z.object({
    epoch: z.string(),
    buckets: z.array(commentSyncBucketSchema),
    pending: z.array(pendingCount).optional(),
  }),
});

/** Replaces the stored comments for one agent. */
export const saveCommentsRpc = defineRpc({
  name: "review.save-comments",
  input: z.object({
    agentId: z.string(),
    comments: z.array(reviewCommentSchema),
    /** Ids removed by this device; the daemon keeps them as tombstones. */
    deleted: z.array(z.string()).optional(),
  }),
  output: z.object({ ok: z.boolean() }),
});

/** Applies only changed comment records and new tombstones. */
export const saveCommentDeltaRpc = defineRpc({
  name: "review.save-comment-delta",
  input: z.object({
    agentId: z.string(),
    upserts: z.array(reviewCommentSchema),
    deleted: z.array(z.string()),
    /** Reject the entire delta without writing if another save or restart intervened. */
    deleteFrom: z.object({ epoch: z.string(), revision: z.number().int().nonnegative() }).optional(),
    /** After a conflict, delete only the matching acknowledged versions. */
    deleteIfUnchanged: z.array(reviewCommentSchema).optional(),
  }),
  output: z.object({ ok: z.boolean() }),
});
/** Maximum bytes carried by one file-transfer RPC. */
export const FILE_TRANSFER_CHUNK_BYTES = 5 * 1024 * 1024;
export const COMPACT_IMAGE_VIEWER_MAX_BYTES = 3 * 1024 * 1024;
export const COMPACT_FILE_TRANSFER_CHUNK_BYTES = 768 * 1024;
export const DESKTOP_FILE_TRANSFER_CHUNK_BYTES = 2 * 1024 * 1024;
/** Total-size safety rail for one download. */
export const MAX_DOWNLOAD_BYTES = 1024 * 1024 * 1024;
export const IMAGE_THUMBNAIL_MAX_BYTES = 100 * 1024;

export const localImagePreviewRpc = defineRpc({
  name: "review.local-image-preview",
  input: z.object({
    path: z.string(),
    maxEdge: z.number().int().min(64).max(1280).optional(),
    quality: z.number().int().min(35).max(95).optional(),
    knownFileVersion: z.string().optional(),
    binaryImage: z.boolean().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    error: z.string().optional(),
    fileVersion: z.string().optional(),
    originalSize: z.number().int().nonnegative().optional(),
    originalWidth: z.number().int().positive().optional(),
    originalHeight: z.number().int().positive().optional(),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
    mimeType: z.string().optional(),
    base64: z.string().optional(),
    thumbnailSize: z.number().int().nonnegative().max(IMAGE_THUMBNAIL_MAX_BYTES).optional(),
    unchanged: z.boolean().optional(),
  }),
});

export const downloadInfoRpc = defineRpc({
  name: "review.download-info",
  input: z.object({ path: z.string().min(1) }),
  output: z.object({
    size: z.number().int().nonnegative().max(MAX_DOWNLOAD_BYTES),
    fileVersion: z.string().min(1),
  }),
});

export const downloadChunkRpc = defineRpc({
  name: "review.download-chunk",
  input: z.object({
    path: z.string().min(1),
    fileVersion: z.string().min(1),
    offset: z.number().int().nonnegative().max(MAX_DOWNLOAD_BYTES),
    length: z.number().int().positive().max(FILE_TRANSFER_CHUNK_BYTES),
  }),
  // A byte array must be the entire result to use Paseo's binary transport.
  output: z.instanceof(Uint8Array),
});

export const openLocalFileRpc = defineRpc({
  name: "review.open-local-file",
  input: z.object({
    path: z.string(),
    lineStart: z.number().int().optional(),
    lineEnd: z.number().int().optional(),
    mode: z.enum(["open", "read", "image", "inspect"]),
    /** Inspect only. Used to produce a workspace-relative Files reveal target. */
    workspaceRoot: z.string().optional(),
    /** Mode read: detect an image without transferring it; the viewer loads a bounded preview. */
    imageMetadataOnly: z.boolean().optional(),
    /** Identify playable files without sending the first few MiB as text. */
    previewMetadata: z.boolean().optional(),
    /** For mode image, derive a detailed preview when the original exceeds imageMaxBytes. */
    optimizeImage: z.boolean().optional(),
    binaryImage: z.boolean().optional(),
    /** Maximum image file bytes before Base64; defaults to 5 MiB independently of download chunks. */
    imageMaxBytes: z.number().int().positive().max(FILE_TRANSFER_CHUNK_BYTES).optional(),
    /** A cached image version to revalidate. */
    fileVersion: z.string().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    error: z.string().optional(),
    content: z.string().optional(),
    truncated: z.boolean().optional(),
    size: z.number().optional(),
    /** True when the file looks binary: no text content is served. */
    binary: z.boolean().optional(),
    /** Keep this distinct from mimeType, which older viewers interpret as an image. */
    previewType: z.string().optional(),
    /** Expanded home path for Paseo's native file tab on this same host. */
    resolvedPath: z.string().optional(),
    directory: z.boolean().optional(),
    /** For displaying ~ in a folder path that is already inside this home. */
    home: z.string().optional(),
    /** Absent for external folders. An empty string represents the workspace root. */
    reveal: z.string().optional(),
    /** Base64 for the complete image preview data URI. */
    base64: z.string().optional(),
    /** Only an unmodified source can back a download of the original. */
    original: z.literal(true).optional(),
    /** Validated image media type for mode "image". */
    mimeType: z.string().optional(),
    /** Stable source-file identity for previews. */
    fileVersion: z.string().optional(),
    /** Mode image: the client's cached version still matches; no payload is sent. */
    unchanged: z.boolean().optional(),
  }),
});

/** Data for the plugin-owned replacement of a sent review user message. */
export const sentReviewSchema = z.object({
  messageId: z.string().nullable(),
  text: z.string(),
});

export type SentReviewData = z.output<typeof sentReviewSchema>;

/** Data for the plugin-owned native card replacing a plain user message. */
export const userMessageCardSchema = z.object({
  messageId: z.string().nullable(),
  clientMessageId: z.string().optional(),
  text: z.string(),
});

export type UserMessageCardData = z.output<typeof userMessageCardSchema>;

/** Resolve user attachments on the owning daemon; no client-supplied file path. */
export const userImagesRpc = defineRpc({
  name: "review.user-images",
  input: z.object({ agentId: z.string(), messageId: z.string().nullable(), text: z.string(), timestamp: z.number().finite() }),
  output: z.object({
    status: z.enum(["ready", "unsupported", "pending", "unavailable", "ambiguous", "error"]),
    images: z.array(z.object({ path: z.string(), alt: z.string() })).max(20),
    error: z.string().optional(),
  }),
});
export type UserImageResult = z.output<typeof userImagesRpc.output>;
export const MAX_IMAGE_LOOKUPS = 16;
export const MAX_LOOKUP_TEXT = 255;
const identity = userImagesRpc.input.omit({ agentId: true, text: true });
export const userImageLookupsRpc = defineRpc({
  name: "review.user-image-lookups",
  input: z.object({
    agentId: z.string(),
    messages: z.array(z.union([
      identity.extend({ text: z.string().max(MAX_LOOKUP_TEXT) }),
      identity.extend({ textHash: z.string().regex(/^[0-9a-f]{64}$/) }),
    ])).min(1).max(MAX_IMAGE_LOOKUPS),
  }),
  output: z.array(userImagesRpc.output).max(MAX_IMAGE_LOOKUPS),
});

/**
 * The timeline projection can omit attachments. When it includes them,
 * leave their images, actions and viewer on the host's native row.
 */
export function userMessageHasHostAttachments(item: unknown): boolean {
  if (item === null || typeof item !== "object") return false;
  const record = item as Record<string, unknown>;
  return [record.images, record.attachments].some((value) =>
    Array.isArray(value) ? value.length > 0 : value !== undefined && value !== null,
  );
}

/** Matches the user messages produced by formatReview (optionally after a note). */
export function looksLikeSentReview(text: string): boolean {
  return text.includes("Review:") && parseReviewMessage(text).entries.length > 0;
}

/** Inspect one chunk, never the growing gallery prefix. Track reference
 * labels so the stream can revisit a chunk when a definition arrives. */
export function isImageParagraph(
  chunk: string, refs?: Map<string, string>, imageRefs?: Set<string>,
  images?: Extract<InlineToken, { type: "image" }>[],
): boolean {
  return (chunk.startsWith("![") || chunk.startsWith("[![")) && (chunk.endsWith(")") || chunk.endsWith("]")) &&
    chunk.split("\n").every(line => parseInline(line, refs, imageRefs).every(token => {
      if (token.type !== "image") return token.type === "text" && !token.text.trim();
      images?.push(token);
      return true;
    }));
}

/** Adjacent image-only paragraphs share one gallery and one set of image indices. */
export function appendReviewParagraph(chunks: string[], chunk: string, previousImages: boolean, images: boolean): boolean {
  if (images && previousImages) chunks[chunks.length - 1] += "\n" + chunk;
  else chunks.push(chunk);
  return images;
}

/** Splits comment-anchorable chunks while keeping fences and details whole,
 * including their internal blank lines and nested Markdown. */
export function splitParagraphs(text: string): string[] {
  const chunks: string[] = [];
  const refs = text.includes("![") ? extractRefDefs(text) : undefined;
  let current: string[] = [];
  let previousImages = false;
  const scope = createBlockScanner();
  for (const line of text.split("\n")) {
    scope.read(line);
    if (!scope.inside && line.trim().length === 0) {
      if (current.length > 0) {
        const chunk = reviewParagraphSource(current.join("\n"));
        if (chunk.length > 0) previousImages = appendReviewParagraph(chunks, chunk, previousImages, isImageParagraph(chunk, refs));
        current = [];
      }
      continue;
    }
    current.push(line);
  }
  if (current.length > 0) {
    const chunk = reviewParagraphSource(current.join("\n"));
    if (chunk.length > 0) appendReviewParagraph(chunks, chunk, previousImages, isImageParagraph(chunk, refs));
  }
  return chunks;
}

const quoteLimit = 280;

export function shortenQuote(text: string): string {
  const flat = compactQuotedImages(text).replace(/\s+/g, " ").trim();
  if (flat.length <= quoteLimit) return flat;
  // Keep the 280-unit limit without leaving half a surrogate pair before the ellipsis.
  const end = quoteLimit - 1;
  return flat.slice(0, /[\uD800-\uDBFF]/.test(flat[end - 1]) ? end - 1 : end) + "\u2026";
}

export function reviewCommentQuote(
  comment: Pick<ReviewComment, "codeAnchor" | "paragraphText" | "target">,
): string {
  if (comment.target?.kind === "response") return shortenQuote(`Entire response: ${comment.paragraphText}`);
  if (comment.target) return shortenQuote(reviewTargetQuote(comment.target));
  if (!comment.codeAnchor) return shortenQuote(comment.paragraphText);
  return [
    `Code block ${comment.codeAnchor.blockIndex + 1}, line ${comment.codeAnchor.lineIndex + 1}:`,
    ...comment.codeAnchor.contextBefore,
    `>>> ${comment.codeAnchor.lineText}`,
    ...comment.codeAnchor.contextAfter,
  ].join("\n");
}

/** General feedback precedes targeted feedback, preserving order within each group. */
export function orderReviewComments(comments: readonly ReviewComment[]): ReviewComment[] {
  return [...comments.filter(comment => comment.target?.kind === "response"), ...comments.filter(comment => comment.target?.kind !== "response")];
}

/** Renders the PENDING comments as a review block the user can attach, paste or send. */
export function formatReview(comments: readonly ReviewComment[]): string {
  const pending = orderReviewComments(comments.filter((comment) => comment.status === "pending"));
  if (pending.length === 0) return "";
  const lines: string[] = ["Review:", ""];
  pending.forEach((comment, index) => {
    // JSON strings preserve quotes, newlines and backslashes while keeping the
    // review readable to both the agent and the sent-review card parser.
    const quote = reviewCommentQuote(comment);
    lines.push(`[${index + 1}] On: ${JSON.stringify(quote)}`);
    lines.push(`Comment: ${JSON.stringify(comment.text.trim())}`);
    lines.push("");
  });
  return lines.join("\n").trimEnd();
}

export type ParsedReview = {
  note: string;
  entries: Array<{ quote: string; comment: string }>;
};

export type ParsedCodeReviewQuote = {
  blockNumber: number;
  lineNumber: number;
  lines: Array<{ lineNumber: number; text: string; selected: boolean }>;
};

/** Turns the stable code-line quote format into rows suitable for a compact preview. */
export function parseCodeReviewQuote(quote: string): ParsedCodeReviewQuote | null {
  const match = /^Code block (\d+), line (\d+):\r?\n([\s\S]*)$/.exec(quote);
  if (!match) return null;

  const blockNumber = Number(match[1]);
  const lineNumber = Number(match[2]);
  if (!Number.isSafeInteger(blockNumber) || blockNumber < 1 ||
      !Number.isSafeInteger(lineNumber) || lineNumber < 1) return null;

  const rawLines = match[3].split("\n").map(codeLineText);
  // Console prompts can look like the marker. Prefer the position captured
  // by createCodeLineAnchor, retaining support for older, shorter excerpts.
  const expected = Math.min(CODE_CONTEXT_RADIUS, lineNumber - 1);
  const selectedIndex = rawLines[expected]?.startsWith(">>> ")
    ? expected : rawLines.findIndex((line) => line.startsWith(">>> "));
  if (selectedIndex < 0) return null;

  const lines = rawLines.map((line, index) => ({
    lineNumber: lineNumber + index - selectedIndex,
    text: index === selectedIndex ? line.slice(4) : line,
    selected: index === selectedIndex,
  }));
  if (lines.some((line) => line.lineNumber < 1)) return null;
  return { blockNumber, lineNumber, lines };
}

/** Parses current JSON-escaped reviews and preserves compatibility with history. */
export function parseReviewMessage(text: string): ParsedReview {
  // A note can itself contain a Review: heading. Only a complete suffix
  // emitted by the plugin may replace the original row in the conversation.
  const raw = { note: text, entries: [] };
  const lines = text.replace(/\r\n?/g, "\n").trimEnd().split("\n");
  let header = lines.length - 1;
  while (header >= 0 && lines[header].trimEnd() !== "Review:") header--;
  if (header < 0) return raw;
  const entries: ParsedReview["entries"] = [];
  let i = header + 1;
  while (i < lines.length) {
    if (!lines[i].trim()) { i++; continue; }
    const match = /^\[(\d+)\] On: (".*")$/.exec(lines[i++]);
    if (!match || Number(match[1]) !== entries.length + 1 || !lines[i]?.startsWith("Comment: ")) return raw;
    const value = lines[i++].slice("Comment: ".length);
    if (value.startsWith('"')) {
      try {
        const quote: unknown = JSON.parse(match[2]);
        const comment: unknown = JSON.parse(value);
        if (typeof quote !== "string" || typeof comment !== "string" || !comment.trim()) return raw;
        entries.push({ quote, comment });
      } catch {
        return raw;
      }
    } else {
      // Early releases stored plain comments and unescaped quoted passages.
      const legacy = [value];
      while (i < lines.length && lines[i].trim() && !/^\[\d+\] On: /.test(lines[i])) {
        legacy.push(lines[i++]);
      }
      const comment = legacy.join("\n").trim();
      if (!comment) return raw;
      entries.push({ quote: match[2].slice(1, -1), comment });
    }
  }
  return { note: lines.slice(0, header).join("\n").trim(), entries };
}

/** Accepts only external links the client may hand to its local OS opener. */
export function isValidHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/** Best-effort syntax-highlight language for a file path (extension). */
export function previewLanguage(path: string): string {
  const base = path.replace(/\\/g, "/").split("/").pop() ?? "";
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : "txt";
}

const MARKDOWN_EXTENSIONS = new Set(["md", "markdown", "mdown", "mkd", "mkdn", "mdx"]);

/** Whether a file path should offer the rendered Markdown preview. */
export function isMarkdownPath(path: string): boolean {
  return MARKDOWN_EXTENSIONS.has(previewLanguage(path));
}

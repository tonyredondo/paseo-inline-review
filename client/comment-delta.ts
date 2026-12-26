import { compareReviewCommentVersions, type ReviewComment } from "../shared/review.ts";

type Snapshot = { agentId: string; comments: ReviewComment[]; deleted?: string[] };

/** Converts the existing full local snapshot boundary into acknowledged deltas. */
export function createCommentDeltaAdapter(
  send: (input: { agentId: string; upserts: ReviewComment[]; deleted: string[]; deleteIfUnchanged?: ReviewComment[] }) => Promise<unknown>,
) {
  const acknowledged = new Map<string, Map<string, ReviewComment>>();
  const acknowledgedDeletes = new Map<string, Set<string>>();
  // A transport failure can mean either the write or its reply went missing.
  // Keep the last attempted version per ID only until the next successful save.
  const unconfirmed = new Map<string, Map<string, ReviewComment>>();

  function forget(agentId: string) {
    acknowledged.delete(agentId);
    acknowledgedDeletes.delete(agentId);
    unconfirmed.delete(agentId);
  }

  function seed(agentId: string, comments: ReviewComment[], deleted: string[] = []): void {
    const versions = acknowledged.get(agentId) ?? new Map<string, ReviewComment>();
    const tombstones = acknowledgedDeletes.get(agentId) ?? new Set<string>();
    for (const id of deleted) {
      versions.delete(id);
      tombstones.add(id);
    }
    for (const comment of comments) {
      if (!tombstones.has(comment.id)) versions.set(comment.id, comment);
    }
    acknowledged.set(agentId, versions);
    acknowledgedDeletes.set(agentId, tombstones);
  }

  async function save({ agentId, comments, deleted: removed = [] }: Snapshot): Promise<void> {
    const versions = acknowledged.get(agentId) ?? new Map<string, ReviewComment>();
    const tombstones = acknowledgedDeletes.get(agentId) ?? new Set<string>();
    const upserts = comments.filter(comment => {
      const previous = versions.get(comment.id);
      return !tombstones.has(comment.id) && (!previous || compareReviewCommentVersions(comment, previous) > 0);
    });
    const deleted = removed.filter(id => !tombstones.has(id));
    if (upserts.length === 0 && deleted.length === 0) return;
    const attempted = unconfirmed.get(agentId);
    const deleteIfUnchanged: ReviewComment[] = [];
    for (const id of deleted) {
      const previous = versions.get(id);
      const uncertain = attempted?.get(id);
      if (previous) deleteIfUnchanged.push(previous);
      if (uncertain) deleteIfUnchanged.push(uncertain);
    }
    try {
      await send({ agentId, upserts, deleted, ...(deleted.length && { deleteIfUnchanged }) });
    } catch (error) {
      if (upserts.length) {
        const pending = attempted ?? new Map<string, ReviewComment>();
        for (const comment of upserts) pending.set(comment.id, comment);
        unconfirmed.set(agentId, pending);
      }
      throw error;
    }
    unconfirmed.delete(agentId);
    seed(agentId, upserts, deleted);
  }

  return { seed, save, forget };
}

import { compareReviewCommentVersions, type ReviewComment } from "../shared/review.ts";

type Snapshot = { agentId: string; comments: ReviewComment[]; deleted?: string[] };

/** Converts the existing full local snapshot boundary into acknowledged deltas. */
export function createCommentDeltaAdapter(
  send: (input: { agentId: string; upserts: ReviewComment[]; deleted: string[] }) => Promise<unknown>,
) {
  const acknowledged = new Map<string, Map<string, ReviewComment>>();
  const acknowledgedDeletes = new Map<string, Set<string>>();

  function forget(agentId: string) {
    acknowledged.delete(agentId);
    acknowledgedDeletes.delete(agentId);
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

  async function save(snapshot: Snapshot): Promise<void> {
    const versions = acknowledged.get(snapshot.agentId) ?? new Map<string, ReviewComment>();
    const tombstones = acknowledgedDeletes.get(snapshot.agentId) ?? new Set<string>();
    const upserts = snapshot.comments.filter(comment => {
      const previous = versions.get(comment.id);
      return !tombstones.has(comment.id) && (!previous || compareReviewCommentVersions(comment, previous) > 0);
    });
    const deleted = (snapshot.deleted ?? []).filter((id) => !tombstones.has(id));
    if (upserts.length === 0 && deleted.length === 0) return;
    await send({ agentId: snapshot.agentId, upserts, deleted });
    seed(snapshot.agentId, upserts, deleted);
  }

  return { seed, save, forget };
}

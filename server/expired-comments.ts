import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import { join } from "node:path";

function indexPath(directory: string, agentId: string) {
  // An agent ID comes from the RPC and is never a path component.
  return join(directory, createHash("sha256").update(JSON.stringify(agentId)).digest("hex") + ".jsonl");
}

/**
 * The atomic comments.json replacement commits a byte length per agent.
 * A failed save can leave a tail, but readers only see the committed prefix
 * and a retry starts at the same offset. No comment text goes into this file.
 */
export async function appendExpired(
  directory: string, agentId: string, offset: number, rows: [string, number][],
): Promise<number> {
  const data = Buffer.from(rows.map(row => JSON.stringify(row) + "\n").join(""));
  if (!offset) await mkdir(directory, { recursive: true });
  const flags = constants.O_RDWR | (offset ? 0 : constants.O_CREAT) | (constants.O_NOFOLLOW ?? 0);
  const handle = await open(indexPath(directory, agentId), flags, 0o600);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size < offset) throw new Error("Missing expired comment records");
    if (offset) {
      const end = Buffer.alloc(1);
      await handle.read(end, 0, 1, offset - 1);
      if (end[0] !== 10) throw new Error("Incomplete expired comment records");
    }
    let written = 0;
    while (written < data.length) {
      const { bytesWritten } = await handle.write(data, written, data.length - written, offset + written);
      if (!bytesWritten) throw new Error("Could not write expired comment records");
      written += bytesWritten;
    }
    if (stat.size > offset + written) await handle.truncate(offset + written);
    await handle.sync();
    return offset + written;
  } finally {
    await handle.close();
  }
}

// Cache one bounded index, never a conversation's text. Verify the bytes even
// on a hit so a missing, replaced or truncated file cannot authorize a replay.
let recent: { file: string; data: Buffer; revisions: ReadonlyMap<string, number> } | undefined;

export function clearExpiredCache() {
  recent = undefined;
}

/** Only an unfamiliar ID or a legacy client needs to consult this agent's history. */
export async function readExpired(directory: string, agentId: string, length: number): Promise<ReadonlyMap<string, number>> {
  const file = indexPath(directory, agentId);
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  const data = await handle.readFile().finally(() => handle.close());
  if (data.length < length || data[length - 1] !== 10) throw new Error("Incomplete expired comment records");
  if (recent?.file === file && recent.data.equals(data.subarray(0, length))) return recent.revisions;
  const revisions = new Map<string, number>();
  for (const line of data.toString("utf8", 0, length - 1).split("\n")) {
    const row: unknown = JSON.parse(line);
    if (!Array.isArray(row) || row.length !== 2 || typeof row[0] !== "string" ||
        !Number.isSafeInteger(row[1]) || row[1] < 0) {
      throw new Error("Invalid expired comment record");
    }
    revisions.set(row[0], row[1]);
  }
  if (data.length === length && length <= 2 * 1024 * 1024 && revisions.size <= 65_536) {
    recent = { file, data, revisions };
  }
  return revisions;
}

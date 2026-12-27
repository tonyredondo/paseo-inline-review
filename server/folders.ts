import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import { opendir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { FOLDER_PAGE_SIZE, listFolderRpc, type FolderEntry } from "../shared/folders.ts";
import type { openLocalFileRpc } from "../shared/review.ts";

export function expandHome(filePath: string): string | null {
  // Markdown whitespace is removed before decoding. A decoded trailing
  // space is part of the filename, including when downloading the original.
  if (filePath === "~") return homedir();
  if (filePath.startsWith("~/") || (process.platform === "win32" && filePath.startsWith("~\\"))) {
    // Let the filesystem walk symlink/.. before any lexical normalization.
    return homedir() + path.sep + filePath.slice(2);
  }
  // A drive path is relative on POSIX. A single leading slash on Windows
  // would silently select the daemon process's current drive.
  if (!path.isAbsolute(filePath)) return null;
  if (process.platform === "win32" && !/^(?:[A-Za-z]:|[\\/]{2})/.test(filePath)) return null;
  return filePath;
}

function local(pathname: string) {
  return !/^[\\/]{2}/.test(pathname) && !pathname.includes("\0");
}

// Files expands the ancestors of a reveal target. Select a real child without
// opening it. Revealing a dotfile would change the user's show-hidden setting.
async function nativeReveal(folder: string, root: string): Promise<string | undefined> {
  if (!path.isAbsolute(root) || !local(root)) return;
  const [base, target] = await Promise.all([realpath(root), realpath(folder)]);
  const relative = path.relative(base, target).split(path.sep).join("/");
  if (path.isAbsolute(relative) || /(^|\/)\.|[\\\0-\x1f]/.test(relative) || relative !== relative.trim()) return;
  let scanned = 0;
  for await (const child of await opendir(folder)) {
    if ((child.isDirectory() || child.isFile()) && !child.name.startsWith(".") &&
        !/[\\\0-\x1f]/.test(child.name) && child.name === child.name.trim()) {
      return relative ? relative + "/" + child.name : child.name;
    }
    if (++scanned >= 128) break;
  }
  // An empty directory can itself be selected. A hidden-only folder needs
  // the local toggle in our panel to be browsable without changing Files.
  return scanned ? undefined : relative;
}

export async function inspectPath(absolute: string, root?: string): Promise<RpcOutput<typeof openLocalFileRpc>> {
  if (!local(absolute)) return { ok: false, error: "Expected a local path" };
  try {
    const info = await stat(absolute);
    const resolvedPath = absolute.split(path.sep).includes("..") ? await realpath(absolute) : path.resolve(absolute);
    if (info.isFile()) return { ok: true, resolvedPath };
    if (!info.isDirectory()) return { ok: false, error: "Path is not a regular file or folder" };
    const reveal = root ? await nativeReveal(resolvedPath, root).catch(() => undefined) : undefined;
    const home = homedir();
    return { ok: true, directory: true, resolvedPath, ...(reveal !== undefined && { reveal }),
      ...((resolvedPath === home || resolvedPath.startsWith(home + path.sep)) && { home }) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

const collator = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
function compare(a: FolderEntry, b: FolderEntry) {
  return Number(b.kind === "folder") - Number(a.kind === "folder") ||
    collator.compare(a.name, b.name) || (a.name < b.name ? -1 : a.name === b.name ? 0 : 1);
}

/** Search a single directory. Keep only the next page, never stat or follow its links. */
export async function listFolder(input: RpcInput<typeof listFolderRpc>): Promise<RpcOutput<typeof listFolderRpc>> {
  const folder = expandHome(input.path);
  if (!folder || !local(folder)) return { ok: false, reason: "unavailable" };
  const query = input.query?.trim().normalize().toLowerCase();
  const entries: FolderEntry[] = [];
  let more = false;
  let hiddenMatches = false;
  try {
    for await (const item of await opendir(folder)) {
      const { name } = item;
      if (query && !name.normalize().toLowerCase().includes(query)) continue;
      const kind = item.isDirectory() ? "folder" : item.isFile() ? "file" : item.isSymbolicLink() ? "link" : null;
      if (!kind) continue;
      if (!input.hidden && name.startsWith(".")) {
        hiddenMatches = true;
        continue;
      }
      const entry: FolderEntry = { name, kind };
      if (input.after && compare(entry, input.after) <= 0) continue;
      entries.push(entry);
      if (entries.length >= 2 * FOLDER_PAGE_SIZE) {
        entries.sort(compare).length = FOLDER_PAGE_SIZE;
        more = true;
      }
    }
    return {
      ok: true, entries: entries.sort(compare).slice(0, FOLDER_PAGE_SIZE),
      more: more || entries.length > FOLDER_PAGE_SIZE, hiddenMatches,
    };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EACCES" || code === "EPERM") return { ok: false, reason: "denied" };
    return { ok: false, reason: code === "ENOENT" || code === "ENOTDIR" ? "missing" : "unavailable" };
  }
}

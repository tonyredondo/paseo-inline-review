import type { PluginWorkspaceLayout } from "@getpaseo/plugin/client";
import { z } from "zod";
import { isMediaPath, needsFilePreview, type LocalFileTarget } from "../shared/markdown-parse.ts";

export const fileParams = z.object({
  path: z.string().min(1),
  lineStart: z.number().int().positive().optional(),
  lineEnd: z.number().int().positive().optional(),
});

export const folderParams = z.object({ path: z.string().min(1), home: z.string().min(1).optional() });

/** Reuse Files when the daemon can name an item relative to this workspace. */
export function openFolderTab(
  layout: Pick<PluginWorkspaceLayout, "open">, agentId: string, path: string, reveal?: string, home?: string,
): boolean {
  const options = { placement: { type: "explorer" } } as const;
  if (reveal !== undefined) {
    try {
      layout.open({ panelId: "paseo/files", params: reveal ? { reveal } : {} }, options);
      return true;
    } catch {
      // Some hosts reject the requested reveal. Keep the same Explorer placement.
    }
  }
  try {
    layout.open({ panelId: "folder", params: { agentId, path, ...(home && { home }) } }, options);
    return true;
  } catch {
    return false;
  }
}

export function fileIdentity({ agentId, path }: { agentId: string; path: string }) {
  return JSON.stringify([agentId, path]);
}

function isWorkspaceFile(path: string, root: string | null): boolean {
  if (!root || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(path)) return false;
  const directory = root.replace(/\\/g, "/").replace(/\/+$/, "");
  return path.replace(/\\/g, "/").startsWith(directory + "/");
}

/** Let Paseo own tab identity, placement and line retargeting on every platform. */
export function openFileTab(
  layout: Pick<PluginWorkspaceLayout, "open">,
  agentId: string,
  target: LocalFileTarget,
  workspaceRoot: string | null,
  nativeFiles: boolean,
  { touchTablet, fromExplorer }: { touchTablet?: boolean; fromExplorer?: boolean } = {},
): boolean {
  const { path, lineStart, lineEnd } = target;
  const params = { path, lineStart, lineEnd: lineStart && lineEnd && lineEnd >= lineStart ? lineEnd : undefined };
  // Only Paseo's file panel can materialize a device-local document URL on iOS.
  // A line selection asks the host for source, which a PDF doesn't have.
  const pdf = !target.image && /\.pdf$/i.test(path) && /^(?:\/|[A-Za-z]:[\\/])/.test(path);
  // Only the plugin preview can confirm links outside the HTML document.
  // An explicit line location still requests the native source viewer.
  const htmlPreview = !lineStart && /\.html?$/i.test(path);
  // A second pane beside the chat can leave only 220px for a whole page or a video.
  const focused = touchTablet && (fromExplorer || pdf || isMediaPath(path));
  const options = { placement: { type: focused ? "focused" : "beside" } } as const;
  if (pdf || (nativeFiles && !target.image && !htmlPreview && !needsFilePreview(path) && isWorkspaceFile(path, workspaceRoot))) {
    try {
      layout.open({ panelId: "paseo/file", params: pdf ? { path } : params }, options);
      return true;
    } catch {
      // A host can reject a path or placement. The review viewer also handles remote files.
    }
  }
  try {
    layout.open({ panelId: "file-preview", params: { ...params, agentId } }, options);
    return true;
  } catch {
    return false;
  }
}

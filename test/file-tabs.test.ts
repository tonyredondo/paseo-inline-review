import assert from "node:assert/strict";
import { test } from "node:test";
import type { PluginOpenTabOptions, PluginPanelTarget } from "@getpaseo/plugin/client";
import { fileIdentity, fileParams, openFileTab, openFolderTab } from "../client/file-tabs.ts";
import { classifyLocalFileLink } from "../shared/markdown-parse.ts";
import { linkRuns } from "../client/link-targets.ts";

test("folder routing uses the native Explorer or one agent-scoped fallback in the same pane", () => {
  const calls: PluginPanelTarget[] = [];
  let reject = false;
  const layout = { open(target: PluginPanelTarget, options?: PluginOpenTabOptions) {
    assert.deepEqual(options, { placement: { type: "explorer" } });
    calls.push(target);
    if (reject && target.panelId === "paseo/files") throw new Error("unavailable");
    return { tabId: "tab", paneId: null };
  } };
  assert.ok(openFolderTab(layout, "a", "/repo/docs", "docs/manual.pdf"));
  assert.ok(openFolderTab(layout, "a", "/repo", ""));
  assert.ok(openFolderTab(layout, "b", "/other"));
  reject = true;
  assert.ok(openFolderTab(layout, "a", "/repo/docs", "docs"));
  assert.deepEqual(calls, [
    { panelId: "paseo/files", params: { reveal: "docs/manual.pdf" } },
    { panelId: "paseo/files", params: {} },
    { panelId: "folder", params: { agentId: "b", path: "/other" } },
    { panelId: "paseo/files", params: { reveal: "docs" } },
    { panelId: "folder", params: { agentId: "a", path: "/repo/docs" } },
  ]);
  assert.equal(openFolderTab({ open() { throw new Error("no workspace"); } }, "a", "/repo", "docs"), false);
});

test("prose scans keep extensionless files, port numbers and quoted paths amid ordinary punctuation", () => {
  const prose = "Just text. Next: more words. ".repeat(120);
  const text = prose + '(Makefile), README, "Dockerfile", «LICENSE». localhost:8080. [::1]:4000. notes.md. /dir/ "docs/a b.md".';
  const runs = linkRuns([{ type: "text", text }], href => classifyLocalFileLink(href, { workspaceRoot: "/project" }));
  assert.deepEqual(runs.flatMap(run => run.type === "link" ? [run.text] : []), [
    "Makefile", "README", "Dockerfile", "LICENSE", "localhost:8080", "[::1]:4000", "notes.md", "/dir/", "docs/a b.md",
  ]);
  assert.equal(runs.map(run => "text" in run ? run.text : "").join(""), text);
});

test("folder links preserve spaces and trailing separators without capturing commands or URLs", () => {
  const resolve = (href: string) => classifyLocalFileLink(href, { workspaceRoot: "/project" });
  const links = linkRuns([
    { type: "link", text: "Docs", url: "docs/" },
    { type: "code", text: "~/Library/Application Support" },
    { type: "text", text: "./out/ ../logs/ /tmp/ ~/ /review / //server/path/ https://example.com/" },
    { type: "code", text: "ls ./out/" },
  ], resolve).flatMap(run => run.type === "link"
    ? [typeof run.destination === "string" ? run.destination : run.destination.path] : []);
  assert.deepEqual(links, ["/project/docs/", "~/Library/Application Support", "/project/out/", "/project/../logs/",
    "/tmp/", "~/", "https://example.com/"]);
});

test("abbreviated paths and lists of line numbers stay readable without becoming file links", () => {
  const text = 'See .../logs/build.txt, "/tmp/.../March report.pdf", ~/src/…/a.ts, :42/:83 and src/x.go:7/:9. ' +
    "Skip ./... or logs/… but keep ../src/a.ts:42:8, logs/report...txt, https://example.org/.../guide and paseo.sh/.../docs.";
  const runs = linkRuns([
    { type: "text", text },
    { type: "code", text: "C:\\src\\...\\worker.go" },
  ], href => classifyLocalFileLink(href, { workspaceRoot: "/project" }));
  assert.deepEqual(runs.flatMap(run => run.type === "link" ? [run.text] : []), [
    "../src/a.ts:42:8", "logs/report...txt", "https://example.org/.../guide", "paseo.sh/.../docs",
  ]);
  assert.equal(runs.slice(0, -1).map(run => "text" in run ? run.text : "").join(""), text);
  assert.deepEqual(runs.at(-1), { type: "code", text: "C:\\src\\...\\worker.go" });
});

function fixture(failures = 0) {
  const calls: PluginPanelTarget[] = [];
  return {
    calls,
    open(target: PluginPanelTarget, options?: PluginOpenTabOptions) {
      assert.deepEqual(options, { placement: { type: "beside" } });
      calls.push(target);
      if (failures-- > 0) throw new Error("unavailable");
      return { tabId: "tab", paneId: null };
    },
  };
}

test("workspace tabs pass line ranges directly to Paseo and discard reversed end hints", () => {
  const layout = fixture();
  const target = { path: "/project/file.ts", lineStart: 10, lineEnd: 13 };
  assert.ok(openFileTab(layout, "a", target, "/project/", true));
  assert.deepEqual(layout.calls[0], { panelId: "paseo/file", params: target });
  openFileTab(layout, "a", { ...target, lineEnd: 5 }, "/project", true);
  assert.equal(layout.calls[1].params?.lineEnd, undefined);
  openFileTab(layout, "a", { path: "C:\\work\\src.ts", lineEnd: 7 }, "C:\\work", true);
  assert.equal(layout.calls[2].panelId, "paseo/file");
  assert.equal(layout.calls[2].params?.lineEnd, undefined);
});

test("workspace HTML uses the plugin for links and Paseo for explicit source locations", () => {
  const layout = fixture();
  for (const path of ["/project/guide.html", "/project/Index.HTM"]) {
    openFileTab(layout, "origin", { path }, "/project", true);
    assert.equal(layout.calls.at(-1)?.panelId, "file-preview");
    assert.equal(layout.calls.at(-1)?.params?.agentId, "origin");
    const source = { path, lineStart: 7, lineEnd: 15 };
    openFileTab(layout, "origin", source, "/project", true);
    assert.deepEqual(layout.calls.at(-1), { panelId: "paseo/file", params: source });
    openFileTab(layout, "origin", source, "/project", false);
    assert.equal(layout.calls.at(-1)?.panelId, "file-preview");
  }
  openFileTab(layout, "origin", { path: "/project/guide.md" }, "/project", true);
  assert.equal(layout.calls.at(-1)?.panelId, "paseo/file");
});

test("relative links to archives, binary files and images reach the specialized viewer", () => {
  const layout = fixture();
  for (const name of ["example.bin", "data.tar.gz", "export.zip", "docs/a.7z", "photo.tiff", "a.heic"]) {
    const target = classifyLocalFileLink(name, { workspaceRoot: "/project" });
    assert.ok(target, name);
    assert.equal(target.path, "/project/" + name);
    assert.ok(openFileTab(layout, "a", target, "/project", true));
    assert.equal(layout.calls.at(-1)?.panelId, "file-preview");
  }
});

test("PDF links reach the document panel in the originating workspace, without a source line selection", () => {
  for (const native of [true, false]) {
    for (const name of ["docs/manual.PDF", "/outside/Some%20report.pdf", "C:\\reports\\annual.pdf"]) {
      const target = classifyLocalFileLink(name, { workspaceRoot: "/project" });
      assert.ok(target, name);
      const layout = fixture();
      assert.ok(openFileTab(layout, "origin", { ...target, lineStart: 2, lineEnd: 4 }, "/project", native));
      assert.deepEqual(layout.calls, [{ panelId: "paseo/file", params: { path: target.path } }]);
      const rejected = fixture(1);
      assert.ok(openFileTab(rejected, "origin", target, "/project", native));
      assert.equal(rejected.calls[1]?.panelId, "file-preview");
      assert.equal(rejected.calls[1]?.params?.agentId, "origin");
    }
  }
});

test("a relative media link stays on the originating agent, even with native text tabs enabled", () => {
  const layout = fixture();
  for (const name of ["demo.mp4", "docs/Demo%202.MOV", "a.webm", "song.mp3", "intro.m4v", "note.m4a", "data.wav", "clip.ogg"]) {
    const target = classifyLocalFileLink(name, { workspaceRoot: "/project" });
    assert.ok(target, name);
    assert.equal(target.path, "/project/" + decodeURIComponent(name));
    assert.ok(openFileTab(layout, "origin", target, "/project", true));
    assert.equal(layout.calls.at(-1)?.panelId, "file-preview");
    assert.equal(layout.calls.at(-1)?.params?.agentId, "origin");
  }
  assert.equal(classifyLocalFileLink("https://example.org/demo.mp4", { workspaceRoot: "/project" }), null);
});

test("touch tablets give media and documents the focused pane, keeping existing placement for other links", () => {
  for (const [path, placement] of [
    ["/project/video.MOV", "focused"], ["/project/voice.wav", "focused"], ["/home/file.pdf", "focused"],
    ["/project/main.ts", "beside"], ["/tmp/photo.jpg", "beside"], ["/archive.zip", "beside"],
  ]) {
    let received: PluginOpenTabOptions | undefined;
    const tabs = { open(_target: PluginPanelTarget, options?: PluginOpenTabOptions) {
      received = options;
      return { tabId: "tab", paneId: null };
    } };
    assert.ok(openFileTab(tabs, "a", { path }, "/project", true, { touchTablet: true }));
    assert.deepEqual(received, { placement: { type: placement } }, path);
    assert.ok(openFileTab(tabs, "a", { path }, null, false, { touchTablet: true, fromExplorer: true }));
    assert.deepEqual(received, { placement: { type: "focused" } }, path);
  }
});

test("specialized and external files keep a stable agent-scoped preview without tab eviction", () => {
  const layout = fixture();
  for (const path of ["/project/a.PNG", "/project-old/src.ts", "/project/../external.ts", "~/README.md", "~/pending.pdf"]) {
    assert.ok(openFileTab(layout, "a", { path }, "/project", true));
  }
  for (let i = 0; i < 10; i++) {
    openFileTab(layout, "a", { path: "/project/" + i + ".md" }, "/project", false);
  }
  assert.equal(layout.calls.length, 15);
  for (const call of layout.calls) {
    assert.equal(call.panelId, "file-preview");
    assert.equal(call.params?.agentId, "a");
    assert.ok(fileParams.safeParse(call.params).success);
  }
  const input = { agentId: "a", path: "file.md", lineStart: 1 };
  const moved = { ...input, lineStart: 2 };
  assert.equal(fileIdentity(input), fileIdentity(moved));
  assert.notEqual(fileIdentity(input), fileIdentity({ ...input, agentId: "b" }));
});

test("if a tab cannot open, the caller can still present a sheet", () => {
  const layout = fixture(1);
  assert.ok(openFileTab(layout, "a", { path: "/p/f" }, "/p", true));
  assert.deepEqual(layout.calls.map(call => call.panelId), ["paseo/file", "file-preview"]);
  assert.equal(openFileTab(fixture(2), "a", { path: "/p/f" }, "/p", true), false);
});

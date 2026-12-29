import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";

import { classifyLocalFileLink, type LocalFileTarget } from "../shared/markdown-parse.ts";
import { openFileTab } from "../client/file-tabs.ts";
import { buildReadingPlan, projectSections } from "../client/reading-sections.ts";
import { createTimelineGalleries, gallerySource } from "../client/timeline-gallery.ts";
import { COMPACT_FILE_TRANSFER_CHUNK_BYTES, COMPACT_IMAGE_VIEWER_MAX_BYTES, DESKTOP_FILE_TRANSFER_CHUNK_BYTES, FILE_TRANSFER_CHUNK_BYTES } from "../shared/review.ts";

// Execute the real renderer with host primitives and synchronous hooks. Image
// loading and cache lifetimes are exercised separately by the preview tests.
const hostModules: Record<string, string> = {
  react: `
    export const Fragment = "Fragment";
    export const useMemo = (factory, deps) => __hooks.current ? __hooks.current.memo(factory, deps) : factory();
    export const useRef = current => __hooks.current ? __hooks.current.memo(() => ({ current }), []) : ({ current });
    export const useState = initial => __hooks.current ? __hooks.current.state(initial) : [typeof initial === "function" ? initial() : initial, () => {}];
    export const useEffect = (effect, deps) => __hooks.current?.effect(effect, deps);
    export const useLayoutEffect = useEffect;
    export const useCallback = fn => fn, useSyncExternalStore = (_subscribe, snapshot) => snapshot();
  `,
  "react/jsx-runtime": `
    export const Fragment = "Fragment";
    export const jsx = (type, props, key) => ({ type, props, key });
    export const jsxs = jsx;
  `,
  "react-native": `
    export const Image = Object.assign(props => ({type: "Image", props}), {getSize: (uri, success, failure) => __hooks.imageSize(uri, success, failure)});
    export const Text = "Text", View = "View", Pressable = "Pressable", ScrollView = "ScrollView", Modal = "Modal", SafeAreaView = "SafeAreaView", ActivityIndicator = "ActivityIndicator";
    export const PanResponder = { create: callbacks => ({ panHandlers: callbacks }) };
    export const Platform = __hooks.platform;
    export const ActionSheetIOS = { showShareActionSheetWithOptions: (...args) => __hooks.share(...args) };
    export const Dimensions = { get: () => ({ height: 844 }) };
    export const StyleSheet = { hairlineWidth: 1, create: value => value };
    export const Linking = { openURL: () => {} };
  `,
  "@getpaseo/plugin": "export const defineRpc = v=>v, defineSettings=v=>v, defineSubscription=v=>v;",
  "@getpaseo/plugin/client": "export const openExternalUrl=url=>globalThis.open(url), useWorkspace=()=>null, useWorkspaceLayout=(id,select)=>select?select({tabs:__hooks.layoutTabs}):({open:tab=>__hooks.tabs.push([id,tab.panelId,tab.params.path])}), useComposers=()=>[], useActionHandler=()=>{}, useActionScope=()=>null, useTabState=()=>[], defineTranslations=v=>v, useTranslation=({resources})=>({t:(key,args={})=>Object.entries(args).reduce((s,[k,v])=>s.replaceAll('{{'+k+'}}',String(v)),resources[__hooks.locale][key]??resources[__hooks.locale][key+(args.count===1?'_one':'_other')])}); export const useRpc = contract => __hooks.rpc(contract.name), usePaseo = () => __hooks.paseo, useAgent=()=>null, useSettings=()=>({status:\"ready\",values:{}});",
  "@getpaseo/plugin/client/ui": "export const ScrollView='ScrollView', Loading='Loading', SettingsRow='SettingsRow', SettingsSection='SettingsSection', SettingsSwitch='SettingsSwitch', Shortcut='Shortcut', Markdown='Markdown'; export const copyText = () => {}; export const Modal='Modal', DocumentFrame='DocumentFrame', HtmlFrame='HtmlFrame', Icon = 'Icon', TextInput = 'TextInput', useToast = () => __hooks.toast; export const FlatList = props => props.data.slice(0, props.initialNumToRender).map((item, index) => props.renderItem({ item, index }));",
};

const bundle = await build({
  stdin: {
    contents: 'export { FileCodeBlock, MarkdownText, InlineReport } from "./client/markdown"; export { ImageGallery } from "./client/image-gallery"; export { PanelFilePreview, OpenFile } from "./client/panel"; export { PdfPanel } from "./client/pdf-panel"; export { ZoomableImage } from "./client/image-zoom"; export { disposeImagePreviews } from "./client/image-preview-store";',
    resolveDir: process.cwd(),
    loader: "tsx",
  },
  bundle: true,
  platform: "node",
  format: "cjs",
  jsx: "automatic",
  write: false,
  plugins: [{
    name: "paseo-host-primitives",
    setup(builder) {
      // Exercise the private file-tab renderer without making it public API.
      builder.onLoad({ filter: /client\/panel\.tsx$/ }, args => ({
        contents: readFileSync(args.path, "utf8").replace("function PanelFilePreview(", "export function PanelFilePreview(")
          .replace("function OpenFile(", "export function OpenFile("), loader: "tsx",
      }));
      builder.onResolve({ filter: /^(react|react-native|@getpaseo\/plugin)(\/.*)?$/ }, (args) => ({
        path: args.path, namespace: "host",
      }));
      builder.onLoad({ filter: /.*/, namespace: "host" }, (args) => ({
        contents: hostModules[args.path], loader: "js",
      }));
    },
  }],
});
type Component = (props: Record<string, unknown>) => unknown;
const module = { exports: {} as { MarkdownText: Component; InlineReport: Component; FileCodeBlock: Component; ImageGallery: Component; PanelFilePreview: Component; OpenFile: Component; PdfPanel: Component; ZoomableImage: Component; disposeImagePreviews(): void } };
const openedUrls: string[] = [];
const keys = new Set<(event: Record<string, unknown>) => void>();
const hooks = {
  paseo: {},
  tabs: [] as string[][],
  layoutTabs: [] as { id: string; paneId: string | null }[],
  navigator: { maxTouchPoints: 0 },
  share: (_options: { url: string; subject: string; anchor?: number }, _fail: (error: Error) => void, _done: (saved: boolean) => void): void => { throw new Error("Unexpected iOS share sheet"); },
  locale: "en",
  toast: { show: (message: string) => notices.push(message), error: (message: string) => errors.push(message) },
  filePicker: async (_options: { suggestedName: string }): Promise<unknown> => { throw new Error("Unexpected download picker"); },
  platform: { OS: "web" },
  current: null as HookScope | null,
  imageSize: (_uri: string, success: (width: number, height: number) => void, _failure: () => void) => success(800, 400),
  rpc: (_name: string): ((input: Record<string, unknown>) => Promise<unknown>) => {
    return () => { throw new Error("Unexpected image RPC during render"); };
  },
};
const notices: string[] = [], errors: string[] = [];
runInNewContext(`(function(module, exports) {\n${bundle.outputFiles[0].text}\n})(module, exports);`, {
  module, exports: module.exports, URL, Blob, Error, atob, btoa, navigator: hooks.navigator,
  setTimeout: (callback: () => void, delay: number) => setTimeout(callback, delay),
  clearTimeout: (timer: ReturnType<typeof setTimeout>) => clearTimeout(timer),
  showSaveFilePicker: (options: { suggestedName: string }) => hooks.filePicker(options),
  __hooks: hooks,
  addEventListener: (_name: string, listener: (event: Record<string, unknown>) => void) => keys.add(listener),
  removeEventListener: (_name: string, listener: (event: Record<string, unknown>) => void) => keys.delete(listener),
  open: (url: string) => openedUrls.push(url),
});
const theme = { colors: new Proxy({}, { get: () => "#aaaaaa" }) };

type Element = { type: string | Component; props: Record<string, unknown>; key?: string };

function render(text: string, props: Record<string, unknown> = {}, component = module.exports.MarkdownText) {
  const images: string[] = [];
  const elements: Element[] = [];
  const parts: string[] = [];
  function visit(node: unknown, insideText = false): void {
    if (node === null || node === undefined || typeof node === "boolean") return;
    if (Array.isArray(node)) { node.forEach((child) => visit(child, insideText)); return; }
    if (typeof node === "string" || typeof node === "number") { parts.push(String(node)); return; }
    const element = node as Element;
    elements.push(element);
    if (typeof element.type === "function") { visit(element.type(element.props), insideText); return; }
    if (["View", "Pressable", "Image"].includes(element.type)) {
      assert.equal(insideText, false, `${element.type} cannot be nested inside native Text`);
    }
    if (element.type === "Image") {
      const uri = (element.props.source as { uri: string }).uri;
      images.push(uri);
      parts.push(`<image:${uri}>`);
    }
    visit(element.props.children, insideText || element.type === "Text");
  }
  visit(component({ text, theme, compact: false, ...props }));
  return { images, elements, text: parts.join("") };
}

const urls = ["one", "two", "three"].map((name) => `https://example.com/${name}.png`);
const markdown = urls.map((url) => `![Image](${url})`);

function followLinks(source: string, root: string | null = "/work", peer = false) {
  const files: LocalFileTarget[] = [];
  const start = openedUrls.length;
  const output = render(source, {
    children: source,
    localFileResolver: peer && !root ? undefined : (href: string) => classifyLocalFileLink(href, { workspaceRoot: root }),
    onLocalFilePress: peer && !root ? undefined : (target: LocalFileTarget) => files.push({ ...target }),
  }, peer ? module.exports.InlineReport : module.exports.MarkdownText);
  const actions = output.elements.filter(el => (el.type === "Text" || el.type === "Pressable") && el.props.accessibilityRole === "link");
  assert.equal(openedUrls.length, start, "rendering never opens links");
  assert.equal(files.length, 0);
  for (const action of actions) (action.props.onPress as () => void)();
  return { text: output.text, files, urls: openedUrls.slice(start), n: actions.length };
}

test("prose and standalone code paths open as files on the agent with original line ranges and spelling", () => {
  const source = "Read (src/my_long_name.ts:42), `./docs/weekly report.html#L11-L19` and file:///work/a%20b.md. " +
    "See ~/log.txt, **README.md**, /other/a.htm, sandbox:/work/demo.html or `C:\\dev\\main.cs:8:1`.";
  const result = followLinks(source);
  assert.deepEqual(result.files.map(file => [file.path, file.lineStart, file.lineEnd]), [
    ["/work/src/my_long_name.ts", 42, undefined], ["/work/docs/weekly report.html", 11, 19],
    ["/work/a b.md", undefined, undefined], ["~/log.txt", undefined, undefined], ["/work/README.md", undefined, undefined],
    ["/other/a.htm", undefined, undefined], ["/work/demo.html", undefined, undefined], ["C:/dev/main.cs", 8, undefined],
  ]);
  assert.equal(result.text, source.replace(/[`*]/g, ""));
  assert.deepEqual(result.urls, []);
  assert.equal(result.n, 8);
});

test("explicit paths and well-known extensionless files resolve without an extension", () => {
  const result = followLinks("[Report](./report) [Read](README) [Play](sandbox:/work/report) [notes](./c.md?raw=1#L8) [app](`src/file.ts`)");
  assert.deepEqual(result.files.map(file => file.path), ["/work/report", "/work/README", "/work/report", "/work/c.md", "/work/src/file.ts"]);
  assert.equal(result.files[3].lineStart, 8);
  assert.equal(followLinks("src/main.ts [file](README.md) `docs/a.md`", null).n, 0);
});

test("folder links in responses keep the daemon home, including a standalone tilde in code", () => {
  const result = followLinks("See `~`, `~/Library/Application Support`, `./My App.app` and [output](out/).");
  assert.deepEqual(result.files.map(file => file.path),
    ["~", "~/Library/Application Support", "/work/My App.app", "/work/out/"]);
  assert.equal(followLinks("~ 12 /help `cd ~/Library/` `ls ./docs/`").n, 0);
});

test("standalone filenames in code, compiler locations and paths with spaces keep their exact targets", () => {
  const result = followLinks("See `docs/mi informe.html`, main.ts:7, (main.ts(10,4)), " +
    "`src/Foo.swift(5,2-8,3)` and [here](example.cs:11:2). Open `src/plan de acción.md#L2-L5`.");
  assert.deepEqual(result.files.map(file => [file.path, file.lineStart, file.lineEnd]), [
    ["/work/docs/mi informe.html", undefined, undefined], ["/work/main.ts", 7, undefined],
    ["/work/main.ts", 10, undefined], ["/work/src/Foo.swift", 5, 8],
    ["/work/example.cs", 11, undefined], ["/work/src/plan de acción.md", 2, 5],
  ]);
});

test("an unfinished Markdown destination cannot turn its host or its last filename into a separate action", () => {
  for (const partial of ["[guide]: <notes/Report 1.md", "[guide]: <https://example.org/read"]) {
    assert.equal(followLinks(partial).n, 0, partial);
  }
  for (const link of [
    "[Report](https://example.org/docs?v=1)", "[Report](~/Library/Application Support/)",
    "[Notes](docs/Daily (AM) report.md#L4)", "![One](img/Chart 1.png?raw=true)",
  ]) {
    for (let i = link.indexOf("(") + 1; i < link.length; i++) {
      const source = "[Valid](guide.md) " + link.slice(0, i);
      const result = followLinks(source);
      assert.deepEqual(result.files.map(file => file.path), ["/work/guide.md"], source);
      assert.deepEqual(result.urls, [], source);
    }
  }
  assert.deepEqual(followLinks("[Report](https://example.org/docs?v=1)").urls, ["https://example.org/docs?v=1"]);
  assert.deepEqual(followLinks("[Report](~/Library/Application Support/)").files.map(file => file.path),
    ["~/Library/Application Support/"]);
});

test("a broken destination keeps the following link usable on the same line", () => {
  for (const prefix of ["[Draft](docs/Report 1.md", "[Draft](https://example.org/broken", "![Draft](img/Chart 1.png"]) {
    const result = followLinks(prefix + " [Manual](docs/Guide (2).html) and [Web](https://example.org/read)");
    assert.equal(result.text, prefix + " Manual and Web");
    assert.deepEqual(result.files.map(file => file.path), ["/work/docs/Guide (2).html"]);
    assert.deepEqual(result.urls, ["https://example.org/read"]);
  }
});

test("literal spaces in Markdown file links never send taps to a partial path or the title", () => {
  const result = followLinks('[Guide](docs/mi guía (2).html "Summary") and [Folder](~/Library/Application Support/) ' +
    "[Link](Report 2.pdf 'Title') [Script](./My Files/main.ts#L11C3-L19C4) [End](docs/final.md (more))");
  assert.equal(result.text, "Guide and Folder Link Script End");
  assert.deepEqual(result.files.map(file => file.path), [
    "/work/docs/mi guía (2).html", "~/Library/Application Support/", "/work/Report 2.pdf",
    "/work/My Files/main.ts", "/work/docs/final.md",
  ]);
  assert.equal(result.files[3].lineStart, 11);
  assert.equal(result.files[3].lineEnd, 19);
});

test("paths in prose and code retain route parameters, filename punctuation and line suffixes", () => {
  const result = followLinks("src/pages/[id]/index.tsx and `src/pages/[id]/index.tsx`, `docs/Plan (v2)/informe (2).html`, " +
    "`assets/C++/README.md`, `./notas#1.md`, .env.example, `/tmp`, src/a.ts,src/b.ts and `src/a,b.ts`.");
  assert.deepEqual(result.files.map(file => file.path), [
    "/work/src/pages/[id]/index.tsx", "/work/src/pages/[id]/index.tsx", "/work/docs/Plan (v2)/informe (2).html",
    "/work/assets/C++/README.md", "/work/notas#1.md", "/work/.env.example", "/tmp",
    "/work/src/a.ts", "/work/src/b.ts", "/work/src/a,b.ts",
  ]);
  assert.equal(followLinks("`fn(src/file.ts)` `cat src/[id]/a.ts` `cd docs/my folder/` `a+b.ts` `/help`").n, 0);
});

test("development filenames stay on the agent even with a .dev suffix or a line number", () => {
  const result = followLinks("`Dockerfile.dev:18`, [Build](Dockerfile.dev) and docker/Dockerfile.prod " +
    "use `.env.local`, .env.production.local, .npmrc and .nvmrc. Visit https://dockerfile.dev/ or docs.dev.");
  assert.deepEqual(result.files.map(file => file.path), [
    "/work/Dockerfile.dev", "/work/Dockerfile.dev", "/work/docker/Dockerfile.prod",
    "/work/.env.local", "/work/.env.production.local", "/work/.npmrc", "/work/.nvmrc",
  ]);
  assert.equal(result.files[0].lineStart, 18);
  assert.deepEqual(result.urls, ["https://dockerfile.dev/", "https://docs.dev"]);
  assert.equal(followLinks("`Dockerfile.dev`", null).n, 0);
});

test("quoted file paths have one action and keep their quotation marks outside the link", () => {
  const source = 'Open "~/Library/Application Support/test.pdf", «docs/Daily report.md», ' +
    "‘docs/Final (1).html’ or <./Reports/My report.md>. See “read src/other.ts for details”.";
  const result = followLinks(source);
  assert.equal(result.text, source);
  assert.deepEqual(result.files.map(file => file.path), [
    "~/Library/Application Support/test.pdf", "/work/docs/Daily report.md", "/work/docs/Final (1).html",
    "/work/Reports/My report.md", "/work/src/other.ts",
  ]);
  assert.deepEqual(followLinks('Compare "docs/one.md and docs/two.md".').files.map(file => file.path),
    ["/work/docs/one.md", "/work/docs/two.md"]);
});

test("file addresses keep local punctuation without turning commands and expressions into files", () => {
  const result = followLinks("src/doc.md?plain=1#L8, file:///C:/Users/Me/My%20Report.pdf#page=1, " +
    "`data/Guía de l'équipe.pdf`, `~/Pictures/Research & Development/file.mp4`, `~/Library/Application\\ Support/app/`.");
  assert.deepEqual(result.files.map(file => file.path), [
    "/work/src/doc.md", "C:/Users/Me/My Report.pdf", "/work/data/Guía de l'équipe.pdf",
    "~/Pictures/Research & Development/file.mp4", "~/Library/Application Support/app/",
  ]);
  assert.equal(result.files[0].lineStart, 8);
  for (const code of ["/bin/cat /tmp/foo.txt", "./tools/run.sh scripts/check.sh", "src/a.ts+src/b.ts",
    "./tool --flag ./file.ts", "src/foo.ts && cat bar.txt", "a/b.ts || c/d.ts"]) {
    assert.equal(followLinks("`" + code + "`").n, 0, code);
  }
});

test("Markdown URL destinations decode escaped ampersands and angle-delimited spaces once", () => {
  const result = followLinks('[Search](<https://example.org/a b?x=1&amp;y=2> "Find") ' +
    "[Two](https://example.org/?x=1&amp;amp;y=2) [Docs][REF   name]\n\n[ref name]: <https://example.org/one two>");
  assert.deepEqual(result.urls, [
    "https://example.org/a%20b?x=1&y=2", "https://example.org/?x=1&amp;y=2", "https://example.org/one%20two",
  ]);
  assert.equal(followLinks("[x](<https://bad host/a>) [x](<java script:alert(1)>)").n, 0);
});

test("bare links keep balanced URL punctuation and omit trailing sentence delimiters", () => {
  const source = "Read https://example.org/a_(b)… and 'https://example.org/next', then https://example.org/?q[]=yes].";
  const result = followLinks(source);
  assert.equal(result.text, source);
  assert.deepEqual(result.urls, ["https://example.org/a_(b)", "https://example.org/next", "https://example.org/?q[]=yes"]);
});

test("loopback addresses with explicit ports go to Paseo, never to the workspace", () => {
  const result = followLinks("localhost:3000/api?v=1, [Demo](localhost:4173) 127.0.0.1:8000 `[::1]:8080/index.html` [::1]:4000.");
  assert.deepEqual(result.urls, ["http://localhost:3000/api?v=1", "http://localhost:4173", "http://127.0.0.1:8000", "http://[::1]:8080/index.html", "http://[::1]:4000"]);
  assert.deepEqual(result.files, []);
  assert.equal(followLinks("localhost:0 localhost:65536 [x](localhost:10@host) `localhost` 127.0.0.1:").n, 0);
  assert.deepEqual(followLinks("[::1]:5173/test").urls, ["http://[::1]:5173/test"]);
});

test("web, mail and Paseo links go through the client, never the file viewer", () => {
  const result = followLinks("HTTPS://example.org/a?x=3, example.org/docs [web](//example.org/file.html) " +
    "`https://example.org/a_(1)` [web](example.org) www.example.org/foo, user@example.org " +
    "paseo://h/srv_a_b/agent/123 [workspace](paseo://h/server/workspace/id) <https://example.org/angle>.");
  assert.deepEqual(result.urls, [
    "HTTPS://example.org/a?x=3", "https://example.org/docs", "https://example.org/file.html", "https://example.org/a_(1)",
    "https://example.org", "https://www.example.org/foo", "mailto:user@example.org", "paseo://h/srv_a_b/agent/123",
    "paseo://h/server/workspace/id", "https://example.org/angle",
  ]);
  assert.deepEqual(result.files, []);
  assert.equal(result.n, result.urls.length);
});

test("a comma between two bare web addresses separates them, while queries and explicit links keep commas", () => {
  const source = "https://one.example.org/doc,https://two.example.org and https://example.org/?urls=a,https://b.org";
  const result = followLinks(source + " [one](https://one.example.org/doc,https://two.example.org)");
  assert.equal(result.text, source + " one");
  assert.deepEqual(result.urls, [
    "https://one.example.org/doc", "https://two.example.org", "https://example.org/?urls=a,https://b.org",
    "https://one.example.org/doc,https://two.example.org",
  ]);
});

test("bare www links keep ports, searches and anchors, while quoted prose keeps its punctuation", () => {
  const result = followLinks("See www.example.com:8443/search?q=one&lang=en#status, " +
    "www.example.org#updates and ‘https://example.org/a_(b)’.");
  assert.deepEqual(result.urls, [
    "https://www.example.com:8443/search?q=one&lang=en#status", "https://www.example.org#updates",
    "https://example.org/a_(b)",
  ]);
  assert.equal(result.text, "See www.example.com:8443/search?q=one&lang=en#status, " +
    "www.example.org#updates and ‘https://example.org/a_(b)’.");
});

test("one tap on a styled link invokes only the explicit destination, even when its label is a URL or path", () => {
  const result = followLinks("[**`src/a.ts`**](docs/a.md) [https://example.org](https://elsewhere.org)");
  assert.equal(result.n, 2);
  assert.deepEqual(result.urls, ["https://elsewhere.org"]);
  assert.deepEqual(result.files.map(file => file.path), ["/work/docs/a.md"]);
});

test("Enter activates a focused inline web link once, without hijacking other keys or native selection", () => {
  const action = () => render("See [the docs](https://example.org)").elements
    .find(el => el.type === "Text" && el.props.accessibilityRole === "link")!.props;
  const initial = hooks.platform.OS;
  try {
    hooks.platform.OS = "web";
    const handler = action().onKeyDown as (event: object) => void;
    let clicks = 0;
    const event = { key: "Enter", currentTarget: { click: () => clicks++ }, preventDefault() {}, stopPropagation() {} };
    for (const patch of [{ key: "Tab" }, { key: " " }, { repeat: true }, { defaultPrevented: true }]) handler({ ...event, ...patch });
    assert.equal(clicks, 0);
    handler(event);
    assert.equal(clicks, 1);
    hooks.platform.OS = "ios";
    assert.equal(action().onKeyDown, undefined);
  } finally { hooks.platform.OS = initial; }
});

test("blocked destinations, unavailable file actions and program snippets stay plain", () => {
  for (const source of [
    "[x](#top) [x](data:text/html,test) [x](javascript:alert(1)) [x](blob:local) [x](paseo://pair#offer=x)",
    "[x](file://other/work/a.md) [x](sandbox://other/doc.md) [x](file:///a%00.md) [x](//) [x](paseo://app/test)",
    "`curl https://example.org` `cat src/main.ts` `const x = foo.ts` `a/b` `foo(bar.md)`",
    "`cat test.ts` `cd ../src/main.ts` `print(src/file.ts)` `src/foo.ts && cat bar.txt`",
    "`//example/comment` `//header` `\\\\server\\share\\input.md`",
    "[x](///tmp/foo.txt) [x](https:///example.org) [x](https:////evil.org) [x](//\\server/file.ts)",
    "```sh\ncat /work/src/main.ts && curl https://example.org\n```",
    "a/b x.y 1.2.3 /help --out=demo.txt process.env if(x) a+b.ts [x](unknown)",
    "[![photo](/work/photo.png)](javascript:alert(1))",
  ]) assert.equal(followLinks(source).n, 0, source);
});

test("adjacent provider image outputs render all images instead of [Image][Image][Image]", () => {
  const output = render(markdown.join(""));
  assert.deepEqual([...new Set(output.images)], urls, output.text);
  assert.equal(output.elements.filter((element) => typeof element.type === "function" && element.type.name === "ImageGallery").length, 1);
  assert.doesNotMatch(output.text, /\[Image\]/);
});

test("images on consecutive lines and separated by spaces keep their order", () => {
  for (const separator of ["\n", " ", "\n\n"]) {
    assert.deepEqual([...new Set(render(markdown.join(separator)).images)], urls);
  }
});

test("text and formatting surrounding paragraph images remain in order", () => {
  const output = render(`Before **bold** ${markdown[0]} between ${markdown[1]} after`);
  assert.deepEqual(output.images, urls.slice(0, 2));
  assert.ok(output.text.indexOf("Before bold") < output.text.indexOf(" between "));
  assert.ok(output.text.indexOf(" between ") < output.text.indexOf(" after"));
});

test("grouped local images retain thumbnail and full-image targets", () => {
  const paths = ["/tmp/one.png", "/tmp/two.png", "/tmp/three.png"];
  const opened: string[] = [];
  const output = render(paths.map((path) => `![Image](${path})`).join(""), {
    localFileResolver: (href: string) => classifyLocalFileLink(href),
    onLocalFilePress: (target: { path: string }) => opened.push(target.path),
  });
  const previews = output.elements.filter((element) =>
    typeof element.type === "function" && element.type.name === "ImagePreview" && element.props.thumbnail,
  );
  assert.equal(previews.length, 3, output.text);
  assert.equal(output.elements.some(element => element.props.accessibilityLabel === "Load image previews"), false,
    "auto-loading previews must not flash a manual load action while waiting in the queue");
  const gallery = output.elements.find((element) => typeof element.type === "function" && element.type.name === "ImageGallery")!;
  for (const preview of previews) (gallery.props.onLocalFilePress as (target: unknown) => void)(preview.props.target);
  assert.deepEqual(opened, paths);
  assert.doesNotMatch(output.text, /\[Image\]/);
});

test("compact grouped remote images keep explicit loading controls", () => {
  const output = render(markdown.join(""), { compact: true });
  assert.equal(output.images.length, 0);
  assert.equal(output.elements.filter((element) =>
    element.type === "Pressable" && element.props.accessibilityLabel === "Load image previews",
  ).length, 1);
  assert.equal(output.elements.filter((element) => element.type === "Pressable" && /^Show image /.test(String(element.props.accessibilityLabel))).length, 3);
});

test("compact preview and image link actions have full touch targets", () => {
  const { elements } = render(`[${markdown[0]}](https://example.com/gallery)`, { compact: true });
  const targets = elements.filter(element => element.type === "Pressable" &&
    ["Load image previews", "Open image link"].includes(String(element.props.accessibilityLabel)));
  assert.deepEqual(targets.map(element => (element.props.style as { minHeight?: number }).minHeight), [44, 44]);
});

test("single images and reference links surrounding images still render", () => {
  assert.deepEqual(render(markdown[0]).images, [urls[0]]);
  const output = render(`${markdown[0]}[reference][two]${markdown[1]}`, {
    refs: new Map([["two", urls[1]]]),
  });
  assert.deepEqual(output.images, urls.slice(0, 2));
  assert.match(output.text, /reference/);
});

test("standalone Markdown previews resolve image and link references from the file", () => {
  const output = render("![One][photo]\n\nRead [guide].\n\n[photo]: </demo/One photo.jpg>\n[guide]: /demo/guide.md");
  assert.deepEqual(output.images, ["/demo/One photo.jpg"]);
  assert.match(output.text, /Read guide/);
});

test("lists and tables resolve the same document links as paragraphs, including inside quotes", () => {
  const result = followLinks([
    "See [Guide][doc].", "- [First][doc]\n- [x] [web][]", "1. [Two][doc]",
    "| [Heading][web] | Notes |\n| --- | --- |\n| [Manual][doc] | [web] |",
    "> - [Quoted][doc]", "[doc]: <docs/My file.pdf>\n[web]: https://example.org",
  ].join("\n\n"));
  assert.deepEqual(result.files.map(file => file.path), Array(5).fill("/work/docs/My file.pdf"));
  assert.deepEqual(result.urls, Array(3).fill("https://example.org"));
  assert.doesNotMatch(result.text, /\[doc\]|\[web\]/);
  assert.equal(followLinks("- [Missing][doc]\n\n[doc]: javascript:alert(1)").n, 0);
});

test("peer reports keep link references on the sender and leave fenced examples alone", () => {
  const source = ["See [Details][guide] and [web].", "~~~md", "[guide]: /ignored.md", "~~~",
    "[guide]: <docs/My file.pdf>", "[web]: https://example.org/demo"].join("\n");
  const local = followLinks(source, "/sender", true);
  assert.deepEqual(local.files.map(file => file.path), ["/sender/docs/My file.pdf"]);
  assert.deepEqual(local.urls, ["https://example.org/demo"]);
  assert.match(local.text, /See Details and web\./);
  assert.match(local.text, /\[guide\]: \/ignored\.md/);
  const remote = followLinks(source, null, true);
  assert.deepEqual(remote.files, []);
  assert.deepEqual(remote.urls, ["https://example.org/demo"]);
  assert.match(remote.text, /docs\/My file\.pdf/);
});

test("read-only Markdown tables never disable their nested links", () => {
  const table = "| [Guide](https://example.org) |\n| --- |\n| [Report](./result.pdf) |";
  const output = render(table, {
    localFileResolver: (href: string) => classifyLocalFileLink(href, { workspaceRoot: "/demo" }),
    onLocalFilePress: () => assert.fail("rendering should not open a file"),
  });
  assert.equal(output.elements.filter(node => node.type === "Text" && node.props.accessibilityRole === "link").length, 2);
  assert.equal(output.elements.some(node => node.type === "Pressable" && node.props.disabled), false);
});

test("table cells and structured text expose precise comment targets on native and web", () => {
  const events: unknown[] = [];
  for (const OS of ["web", "ios", "android"]) {
    hooks.platform.OS = OS;
    const output = render("## Heading\n\n| Name | Value |\n| --- | --- |\n| Phone | 20 |\n| Tablet | 20 |\n\n> Quote\n\n> [!NOTE]\n> Callout\n\n[^1]: Footnote", {
      onTargetPress: (target: unknown) => events.push(target),
    });
    const cell = output.elements.find(element => element.props.accessibilityLabel === "Comment on table row 2, Value: 20");
    assert.ok(cell);
    (cell.props.onPress as (event: unknown) => void)({ nativeEvent: {} });
    const target = events.pop() as { kind: string; row: number; column: number; rowText: string[] };
    assert.equal(target.kind, "table-cell");
    assert.equal(target.row, 1);
    assert.equal(target.column, 1);
    assert.deepEqual([...target.rowText], ["Tablet", "20"]);
    (cell.props.onAccessibilityAction as () => void)();
    assert.equal((events.pop() as { kind: string }).kind, "table-cell");
    if (OS === "web") {
      (cell.props.onPress as (event: unknown) => void)({ nativeEvent: { detail: 0 } });
      assert.equal((events.pop() as { kind: string }).kind, "table-cell");
    } else {
      (cell.props.onLongPress as () => void)();
      assert.equal((events.pop() as { kind: string }).kind, "table-cell");
    }
    for (const element of output.elements.filter(element => element.type === "Text" && typeof element.props.onPress === "function")) (element.props.onPress as () => void)();
    for (const blockKind of ["heading", "quote", "alert", "footnote"]) {
      assert.ok(events.some(target => (target as { kind: string; blockKind?: string }).kind === "block" && (target as { blockKind: string }).blockKind === blockKind), blockKind);
    }
    events.length = 0;
  }
  hooks.platform.OS = "web";
});

test("a projected gallery uses the whole selection and delegates the selected index to the source map", () => {
  const images = urls.map(url => ({ type: "image", url, alt: "Image" }));
  const selected: number[] = [];
  const output = render(markdown[2], {
    gallery: { images, comment: (index: number) => selected.push(index) },
    onTargetPress: () => assert.fail("the last message cannot own every image"),
  });
  const galleries = output.elements.filter(element => typeof element.type === "function" && element.type.name === "ImageGallery");
  assert.equal(galleries.length, 1);
  assert.equal(galleries[0].props.images, images);
  (galleries[0].props.onImageComment as (image: unknown, index: number) => void)(images[1], 1);
  assert.deepEqual(selected, [1]);
});

test("image comment buttons identify the selected image and distinct gallery runs", () => {
  const targets: Array<{ kind: string; imageIndex: number; url: string }> = [];
  const output = render(`${markdown[0]}${markdown[1]} intervening text ${markdown[2]}`, {
    onTargetPress: (target: { kind: string; imageIndex: number; url: string }) => targets.push(target),
  });
  const galleries = output.elements.filter(element => typeof element.type === "function" && element.type.name === "ImageGallery");
  assert.equal(galleries.length, 2);
  (galleries[0].props.onImageComment as (image: unknown, index: number) => void)((galleries[0].props.images as unknown[])[1], 1);
  (galleries[1].props.onImageComment as (image: unknown, index: number) => void)((galleries[1].props.images as unknown[])[0], 0);
  assert.deepEqual(targets.map(target => target.imageIndex), [1, 2]);
  assert.deepEqual(targets.map(target => target.url), urls.slice(1));
  assert.equal(output.elements.filter(element => element.props.accessibilityLabel === "Comment on image").length, 2);
});

test("embedded image captions and button labels never contain the encoded image", () => {
  const uri = "data:image/png;base64,ABCD0123456789";
  for (const alt of ["", "Image", "Receipt"]) {
    const output = render(`![${alt}](${uri})`);
    const labels = output.elements.map(element => element.props.accessibilityLabel);
    assert.ok(output.images.includes(uri));
    assert.ok(labels.includes(alt || "Image"));
    assert.doesNotMatch(labels.join(" "), /base64|ABCD0123456789/);
  }
});

test("generated hash and UUID filenames use a concise label without hiding descriptive alt text", () => {
  for (const name of ["63f90dd19679348dc002f2b73b0e3f385b906b02e1947323b56e954c38b2406e.png", "AEAC0436-098C-4469-B1FF-9DF5D44530C9.jpg"]) {
    for (const alt of ["Image", name]) {
      const output = render(`![${alt}](/tmp/${name})`);
      assert.ok(output.elements.some((element) => element.type === "Text" && element.props.children === "Image"));
      assert.equal(output.elements.some((element) => element.type === "Text" && element.props.children === name), false);
      assert.ok(output.images.includes(`/tmp/${name}`));
    }
    assert.match(render(`![Home screen](/tmp/${name})`).text, /Home screen/);
  }
});

test("gallery labels for generated image names follow the host language", () => {
  hooks.locale = "es";
  try {
    const output = render("![Image](/demo/AEAC0436-098C-4469-B1FF-9DF5D44530C9.jpg)");
    assert.ok(output.elements.some(el => el.props.accessibilityLabel === "Imagen"));
    assert.match(output.text, /Imagen/);
  } finally { hooks.locale = "en"; }
});

test("a Spanish image placeholder uses the available filename and keeps descriptive labels", () => {
  for (const locale of ["es", "en"]) {
    hooks.locale = locale;
    try {
      const caption = render("![ Imagen ](/demo/Ajustes%20en%20móvil)");
      assert.ok(caption.elements.some(el => el.props.accessibilityLabel === "Ajustes en móvil"));
      assert.match(render("![Imagen de inicio](/demo/01.jpg)").text, /Imagen de inicio/);
    } finally { hooks.locale = "en"; }
  }
});

test("gallery captions decode fallback filenames once without touching paths or custom alt text", () => {
  for (const [url, label] of [
    ["file:///demo/Gu%C3%ADa%20(2).jpg", "Guía (2).jpg"],
    ["/demo/Planet%20%232.jpg", "Planet #2.jpg"],
    ["/demo/100%.png", "100%.png"],
    ["/demo/100%2520.png", "100%20.png"],
  ]) {
    const output = render(`![Image](${url})`);
    assert.ok(output.elements.some(el => el.props.accessibilityLabel === label), output.text);
    assert.ok(output.images.includes(url));
  }
  assert.match(render("![Use %23](/demo/Planet%20%232.jpg)").text, /Use %23/);
});

test("long filenames keep their extension and full accessible name in desktop and compact captions", () => {
  const name = "Screenshot-of-the-home-screen-with-a-very-long-descriptive-file-name.png";
  for (const compact of [false, true]) {
    const output = render(`![Image](/tmp/${name})`, { compact });
    const caption = output.elements.find((element) => element.type === "Text" && element.props.accessibilityLabel === name)!;
    assert.ok(caption);
    assert.ok(output.text.endsWith(name), output.text);
    assert.ok(output.elements.some((element) => element.type === "Text" && element.props.children === ".png"));
  }
});

test("literal placeholders and inline code never become image requests", () => {
  const output = render(`[Image][Image] \`${markdown[0]}\``);
  assert.equal(output.images.length, 0);
  assert.equal(output.text, `[Image][Image] ${markdown[0]}`);
});

test("paragraph image links retain their remote destinations", () => {
  const destination = "https://example.com/gallery";
  const output = render(`Before [${markdown[0]}](${destination}) after`);
  assert.deepEqual(output.images, [urls[0]]);
  const link = output.elements.find((element) =>
    element.type === "Pressable" && element.props.accessibilityLabel === "Open image link",
  );
  assert.ok(link);
  (link.props.onPress as () => void)();
  assert.equal(openedUrls.at(-1), destination);
});

test("linked local thumbnails open the link target instead of the image path", () => {
  const opened: string[] = [];
  const output = render("Before [![Image](/tmp/image.png)](/tmp/report.md) after", {
    localFileResolver: (href: string) => classifyLocalFileLink(href),
    onLocalFilePress: (target: { path: string }) => opened.push(target.path),
  });
  const preview = output.elements.find((element) =>
    element.type === "Pressable" && element.props.accessibilityLabel === "Open image link",
  );
  assert.ok(preview);
  (preview.props.onPress as () => void)();
  assert.deepEqual(opened, ["/tmp/report.md"]);
});

type Slot = { value?: unknown; deps?: unknown[]; cleanup?: () => void };
function sameDeps(previous: unknown[] | undefined, next: unknown[]): boolean {
  return !!previous && previous.length === next.length && next.every((value, index) => Object.is(value, previous[index]));
}

// Drive the actual components through state changes and effect cleanup without
// adding a DOM or native renderer dependency to the plugin's test environment.
class HookScope {
  slots: Slot[] = [];
  cursor = 0;
  dirty = false;
  active = true;
  pending: (() => void)[] = [];
  state(initial: unknown): [unknown, (next: unknown) => void] {
    const index = this.cursor++;
    const slot = this.slots[index] ??= { value: typeof initial === "function" ? initial() : initial };
    return [slot.value, (next) => {
      if (!this.active) return;
      const value = typeof next === "function" ? next(slot.value) : next;
      if (!Object.is(value, slot.value)) { slot.value = value; this.dirty = true; }
    }];
  }
  memo(factory: () => unknown, deps: unknown[]): unknown {
    const slot = this.slots[this.cursor++] ??= {};
    if (!sameDeps(slot.deps, deps)) { slot.value = factory(); slot.deps = deps; }
    return slot.value;
  }
  effect(effect: () => (() => void) | undefined, deps: unknown[]): void {
    const slot = this.slots[this.cursor++] ??= {};
    if (sameDeps(slot.deps, deps)) return;
    slot.deps = deps;
    this.pending.push(() => { slot.cleanup?.(); slot.cleanup = effect(); });
  }
  render(component: Component, props: Record<string, unknown>): unknown {
    let output: unknown;
    for (let pass = 0; pass < 20; pass++) {
      this.cursor = 0; this.dirty = false; this.pending = [];
      hooks.current = this;
      try { output = component(props); } finally { hooks.current = null; }
      this.pending.forEach((effect) => effect());
      if (!this.dirty) return output;
    }
    throw new Error("Component did not settle");
  }
  dispose(): void {
    this.active = false;
    this.slots.forEach((slot) => slot.cleanup?.());
  }
}

function descendants(tree: unknown): Element[] {
  if (!tree || typeof tree !== "object") return [];
  if (Array.isArray(tree)) return tree.flatMap(descendants);
  const node = tree as Element;
  return [node, ...descendants(node.props.children)];
}

class GalleryFixture {
  scope = new HookScope();
  fullScope?: HookScope;
  fullKey?: string;
  tree: unknown;
  fullTree: unknown;
  requests: { input: Record<string, unknown>; path: string; optimizeImage: unknown; imageMaxBytes: unknown; resolve(value: unknown): void; reject(error: Error): void }[] = [];
  openedFiles: string[] = [];
  props: Record<string, unknown>;
  constructor(compact = false) {
    const fullLoader = (input: Record<string, unknown>) => new Promise((resolve, reject) => {
      this.requests.push({ input, path: String(input.path), optimizeImage: input.optimizeImage, imageMaxBytes: input.imageMaxBytes, resolve, reject });
    });
    hooks.rpc = () => fullLoader;
    this.props = {
      images: ["one", "two", "three"].map((name) => ({ type: "image", alt: name, url: `/tmp/${name}.png` })),
      compact, theme, resolveFile: classifyLocalFileLink,
      onLocalFilePress: (target: { path: string }) => this.openedFiles.push(target.path),
    };
    this.render();
  }
  render(): void {
    this.tree = this.scope.render(module.exports.ImageGallery, this.props);
    const full = descendants(this.tree).find((element) => typeof element.type === "function" && element.type.name === "FullImage");
    if (this.fullKey !== full?.key || !full) { this.fullScope?.dispose(); this.fullScope = undefined; this.fullKey = full?.key; }
    this.fullTree = full ? (this.fullScope ??= new HookScope()).render(full.type as Component, full.props) : null;
  }
  press(label: string, tree = this.tree): void {
    const button = descendants(tree).find((element) => element.type === "Pressable" && element.props.accessibilityLabel === label);
    assert.ok(button, `Missing ${label}`);
    assert.ok(!button.props.disabled, `${label} is disabled`);
    (button.props.onPress as () => void)();
    this.render();
  }
  key(key: string, target?: { tagName: string }): boolean {
    let prevented = false;
    [...keys].forEach((listener) => listener({ key, target, preventDefault: () => { prevented = true; } }));
    this.render();
    return prevented;
  }
  async settle(): Promise<void> { await new Promise((resolve) => setImmediate(resolve)); this.render(); }
  dispose(): void { this.scope.dispose(); this.fullScope?.dispose(); module.exports.disposeImagePreviews(); }
}

function visibleText(tree: unknown): string {
  if (tree === null || tree === undefined || typeof tree === "boolean") return "";
  if (typeof tree !== "object") return String(tree);
  if (Array.isArray(tree)) return tree.map(visibleText).join("");
  return visibleText((tree as Element).props.children);
}

test("extensionless assistant images use the workspace for previews and the expanded viewer", async () => {
  const hash = "c9".repeat(32);
  const localFileResolver = (href: string, options?: { image: true }) =>
    classifyLocalFileLink(href, { workspaceRoot: "/demo", ...options });
  for (const compact of [false, true]) {
    const output = render("![Image](./Imagen)![Image](photos/" + hash + ")", { compact, localFileResolver });
    const gallery = output.elements.find(el => el.type === module.exports.ImageGallery)!;
    const thumbnails = output.elements.filter(el =>
      typeof el.type === "function" && el.type.name === "ImagePreview" && el.props.thumbnail);
    assert.deepEqual(thumbnails.map(el => (el.props.target as { path: string } | null)?.path),
      ["/demo/Imagen", "/demo/photos/" + hash]);
    const fixture = new GalleryFixture(compact);
    try {
      fixture.props = gallery.props;
      fixture.render();
      fixture.press("Next image");
      fixture.press("Enlarge image");
      assert.equal(fixture.requests[0].path, "/demo/photos/" + hash);
      fixture.requests[0].resolve({ ok: true, mimeType: "image/png", base64: "FULL" });
      await fixture.settle();
      assert.equal(descendants(fixture.fullTree)[0].props.uri, "data:image/png;base64,FULL");
    } finally { fixture.dispose(); }
  }
});

test("only explicit image sources opt in to extensionless workspace paths", () => {
  const localFileResolver = (href: string, options?: { image: true }) =>
    classifyLocalFileLink(href, { workspaceRoot: "/project", ...options });
  const image = (url: string) => {
    const output = render("![Image](" + url + ")", { localFileResolver });
    return output.elements.find(el => typeof el.type === "function" && el.type.name === "ImagePreview")!;
  };
  assert.equal((image("images/Blue%20%231").props.target as { path: string }).path, "/project/images/Blue #1");
  assert.equal((image("file:///tmp/Photo(2)").props.target as { path: string }).path, "/tmp/Photo(2)");
  for (const url of ["https://example.org/Imagen", "//example.org/Imagen", "data:image/png;base64,ABCD", "blob:local",
    "ftp://example.org/photo", "user@example.org", "#section", "../private", "img/", "a/%2e%2e/private"]) {
    assert.equal(image(url).props.target, null, url);
  }
  assert.equal(localFileResolver("Imagen"), null);
  const links = render("[Imagen](Imagen) [![Image](./Imagen)](destination)", { localFileResolver,
    onLocalFilePress: () => assert.fail("ordinary links should not become file actions") });
  for (const el of links.elements.filter(el => el.props.accessibilityRole === "link" && el.props.onPress)) {
    (el.props.onPress as () => void)();
  }
});

test("local Markdown image queries never become part of a preview or download filename", () => {
  const localFileResolver = (href: string, options?: { image: true }) =>
    classifyLocalFileLink(href, { workspaceRoot: "/project", ...options });
  for (const [url, expected] of [
    ["assets/blue.png?raw=1", "/project/assets/blue.png"],
    ["./graph%202.png?raw=true#plot", "/project/graph 2.png"],
    ["icon@2x.png?v=2", "/project/icon@2x.png"],
    ["~/Images/what%3F%23.png?v=123", "~/Images/what?#.png"],
    ["file:///tmp/one%23two.jpeg?v=1", "/tmp/one#two.jpeg"],
  ]) {
    const row = render("![Chart](" + url + ")", { localFileResolver });
    const preview = row.elements.find(el => typeof el.type === "function" && el.type.name === "ImagePreview");
    assert.equal((preview?.props.target as LocalFileTarget | null)?.path, expected, url);
  }
  assert.equal(localFileResolver("avatar?size=2", { image: true }), null);
  assert.equal(localFileResolver("https://example.org/photo.jpg?foo=2", { image: true }), null);
});

test("provider image paths retain filename characters that also occur in links", () => {
  const localFileResolver = (href: string, options?: { image: true }) =>
    classifyLocalFileLink(href, { workspaceRoot: "/project", ...options });
  for (const name of ["Imagen#1", "fotos/Imagen#", "x#1.png", "photo 2[3].png", "user@2x.png", "photo.heif", "./captura.móvil"]) {
    const row = render("![Image](" + name + ")", { localFileResolver });
    const preview = row.elements.find(el => typeof el.type === "function" && el.type.name === "ImagePreview");
    assert.equal((preview?.props.target as { path: string } | null)?.path, "/project/" + name.replace(/^\.\//, ""), name);
  }
  assert.equal(localFileResolver("photo.png#overview", { image: true })?.path, "/project/photo.png");
  assert.equal(localFileResolver("user@2x.png"), null);
  assert.equal(localFileResolver("./captura.móvil"), null);
  assert.equal(localFileResolver("./.private", { image: true }), null);
  assert.equal(localFileResolver("other/../private.data", { image: true }), null);
  assert.equal(localFileResolver("src/app.ts#L3")?.lineStart, 3);
});

test("user attachment viewers open the selected daemon image without adding another inline gallery", () => {
  hooks.platform.OS = "ios";
  const scope = new HookScope();
  const images = ["one", "two"].map(name => ({ type: "image", alt: name, url: `/daemon/${name}.png` }));
  let closed = 0;
  try {
    const tree = scope.render(module.exports.ImageGallery, { images, theme, compact: true, viewerOnly: true, initialIndex: 1, resolveFile: classifyLocalFileLink, onViewerClose: () => { closed++; } });
    const full = descendants(tree).find(element => typeof element.type === "function" && element.type.name === "FullImage")!;
    assert.equal((full.props.target as { path: string }).path, "/daemon/two.png");
    assert.equal(descendants(tree).some(element => typeof element.type === "function" && element.type.name === "ImagePreview"), false);
    const close = descendants(tree).find(element => element.props.accessibilityLabel === "Close image viewer")!;
    (close.props.onPress as () => void)();
    assert.equal(closed, 1);
  } finally { scope.dispose(); hooks.platform.OS = "web"; }
});

test("the block viewer does not load external photos while viewing a local file", () => {
  const images = ["/local/image.png", "https://example.com/a.png", "https://example.com/b.png"].map(
    url => ({ type: "image", url, alt: "preview" }));
  for (const initialIndex of [0, 1]) {
    const scope = new HookScope();
    try {
      const tree = scope.render(module.exports.ImageGallery, { images, theme, compact: true, viewerOnly: true,
        initialIndex, resolveFile: classifyLocalFileLink });
      const strip = descendants(tree).find(el => el.props.data === images)!;
      const previews = images.map((item, index) => {
        const tile = (strip.props.renderItem as Component)({ item, index });
        return descendants(tile).find(el => typeof el.type === "function" && el.type.name === "ImagePreview")!.props.enabled;
      });
      assert.deepEqual(previews, [true, initialIndex === 1, false]);
    } finally { scope.dispose(); }
  }
});

test("expanded galleries download the selected original in bounded chunks while navigation stays usable", async () => {
  for (const compact of [true, false]) {
    hooks.platform.OS = "web";
    const fixture = new GalleryFixture(compact);
    const writes: Uint8Array[] = [];
    const chunkSize = compact ? COMPACT_FILE_TRANSFER_CHUNK_BYTES : DESKTOP_FILE_TRANSFER_CHUNK_BYTES;
    let picks = 0, finish: () => void = () => {};
    hooks.filePicker = async ({ suggestedName }) => {
      picks += 1;
      assert.equal(suggestedName, "two.png");
      return { createWritable: async () => ({
        write: async (bytes: Uint8Array) => { writes.push(bytes); },
        close: () => new Promise<void>(resolve => { finish = resolve; }),
        abort: async () => { assert.fail("Successful downloads must close the destination"); },
      }) };
    };
    const noticeCount = notices.length;
    try {
      assert.equal(descendants(fixture.tree).some(element => element.props.accessibilityLabel === "Download original image"), false);
      fixture.press("Next image"); fixture.press("Enlarge image");
      fixture.requests[0].resolve({ ok: true, mimeType: "image/jpeg", base64: "COMPRESSED_PREVIEW" });
      await fixture.settle();
      const button = descendants(fixture.tree).find(element => element.props.accessibilityLabel === "Download original image")!;
      (button.props.onPress as () => void)();
      (button.props.onPress as () => void)();
      await fixture.settle();
      assert.equal(picks, 1, "double clicks do not open a second picker");
      const info = fixture.requests[1];
      assert.deepEqual({ ...info.input }, { path: "/tmp/two.png" });
      info.resolve({ size: 2 * chunkSize, fileVersion: "v1" });
      await fixture.settle();
      const first = fixture.requests[2];
      assert.equal(first.path, "/tmp/two.png");
      assert.equal(first.input.offset, 0);
      assert.equal(first.input.length, chunkSize);
      fixture.press("Next image"); fixture.press("Close image viewer");
      const a = new Uint8Array(chunkSize).fill(1);
      first.resolve(a);
      await fixture.settle();
      const second = fixture.requests[4];
      assert.equal(second.path, "/tmp/two.png", "navigation never replaces an in-flight download source");
      assert.equal(second.input.offset, chunkSize);
      assert.equal(second.input.fileVersion, "v1");
      assert.equal(second.input.length, chunkSize);
      fixture.press("Enlarge image");
      assert.match(visibleText(fixture.tree), /50%/);
      const b = new Uint8Array(chunkSize).fill(2);
      second.resolve(b);
      await fixture.settle();
      assert.equal(writes.length, 2);
      assert.equal(writes[0], a);
      assert.equal(writes[1], b);
      assert.equal(descendants(fixture.tree).find(element => element.props.accessibilityLabel === "Download original image")?.props.disabled, true, "remain locked until the destination closes");
      finish(); await fixture.settle();
      assert.equal(descendants(fixture.tree).find(element => element.props.accessibilityLabel === "Download original image")?.props.disabled, false);
      assert.equal(notices[noticeCount], compact ? "Downloaded two (1.5 MB)." : "Downloaded two (4.0 MB).");
    } finally { fixture.dispose(); }
  }
});

test("gallery picker cancellation and transfer errors restore the download control for retry", async () => {
  for (const cancellation of [true, false]) {
    const fixture = new GalleryFixture(true);
    const errorCount = errors.length;
    let aborted = false;
    hooks.filePicker = cancellation
      ? async () => { const error = new Error("Picker dismissed"); error.name = "AbortError"; throw error; }
      : async () => ({ createWritable: async () => ({ write: async () => {}, close: async () => {}, abort: async () => { aborted = true; } }) });
    try {
      fixture.press("Enlarge image"); fixture.press("Download original image");
      await fixture.settle();
      if (!cancellation) { fixture.requests[1].reject(new Error("Transfer failed")); await fixture.settle(); }
      assert.equal(errors.length, errorCount + (cancellation ? 0 : 1));
      if (!cancellation) { assert.equal(errors.at(-1), "Transfer failed"); assert.equal(aborted, true); }
      assert.equal(descendants(fixture.tree).find(element => element.props.accessibilityLabel === "Download original image")?.props.disabled, false);
      hooks.filePicker = async () => ({ createWritable: async () => ({ write: async () => {}, close: async () => {} }) });
      fixture.press("Download original image"); await fixture.settle();
      const retry = fixture.requests.at(-1)!;
      assert.equal(retry.path, "/tmp/one.png");
      retry.resolve({ size: 0, fileVersion: "v1" });
      await fixture.settle();
      assert.equal(descendants(fixture.tree).find(element => element.props.accessibilityLabel === "Download original image")?.props.disabled, false);
    } finally { fixture.dispose(); }
  }
});

test("unmounted gallery downloads ignore late updates and still abort a failed destination", async () => {
  const fixture = new GalleryFixture(true);
  const errorCount = errors.length;
  let aborted = false;
  hooks.filePicker = async () => ({ createWritable: async () => ({ write: async () => {}, close: async () => {}, abort: async () => { aborted = true; } }) });
  fixture.press("Enlarge image"); fixture.press("Download original image");
  await fixture.settle();
  fixture.dispose();
  fixture.requests[1].reject(new Error("Connection lost after unmount"));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(errors.length, errorCount);
  assert.equal(fixture.scope.dirty, false);
  assert.equal(aborted, true);
});

test("gallery downloads match file-preview support and require a local target", () => {
  for (const OS of ["ios", "android", "web"]) {
    hooks.platform.OS = OS;
    const fixture = new GalleryFixture(true);
    try {
      fixture.press("Enlarge image");
      assert.equal(descendants(fixture.tree).some(element => element.props.accessibilityLabel === "Download original image"), OS !== "android");
      fixture.props.resolveFile = () => null;
      fixture.render();
      assert.equal(descendants(fixture.tree).some(element => element.props.accessibilityLabel === "Download original image"), false);
    } finally { fixture.dispose(); }
  }
  hooks.platform.OS = "web";
});

test("landscape comparison fits in one header and comments on the displayed shot", () => {
  const fixture = new GalleryFixture(true);
  try {
    let selected: number | undefined;
    fixture.props.onImageComment = (_: unknown, index: number) => { selected = index; };
    fixture.press("Enlarge image");
    const modal = () => descendants(fixture.tree).find(node => node.type === "SafeAreaView")!;
    (modal().props.onLayout as (event: unknown) => void)({ nativeEvent: { layout: { width: 568, height: 320 } } });
    fixture.render();
    fixture.press("Pin to compare");
    fixture.press("Next image", modal());
    const header = (modal().props.children as { props: { children: unknown[] } }[])[0];
    assert.equal(header.props.children.filter(Boolean).length, 1);
    fixture.press("Switch to A · Photo 1");
    fixture.press("Switch to B · Photo 2");
    fixture.press("Comment on photo 2 · B");
    assert.equal(selected, 1);
  } finally { fixture.dispose(); }
});

test("the viewer moves its controls to the sides on short screens without losing the selection", async () => {
  const fixture = new GalleryFixture(true);
  try {
    fixture.press("Next image");
    fixture.press("Enlarge image");
    fixture.requests[0].resolve({ ok: true, mimeType: "image/png", base64: "PHOTO" });
    await fixture.settle();
    for (const [width, height, side] of [
      [320, 568, false], [320, 300, true], [360, 280, true], [360, 360, true],
      [379, 300, true], [380, 300, true], [568, 320, true], [844, 390, true], [390, 844, false],
    ] as const) {
      const screen = descendants(fixture.tree).find(element => element.type === "SafeAreaView")!;
      assert.equal(typeof screen.props.onLayout, "function");
      (screen.props.onLayout as (event: unknown) => void)({ nativeEvent: { layout: { width, height } } });
      fixture.render();
      const strip = descendants(fixture.tree).find(element => element.props.renderItem)!;
      assert.equal(strip.props.horizontal, !side);
      const layout = (strip.props.getItemLayout as (rows: null, index: number) => { length: number; offset: number })(null, 2);
      assert.equal(layout.length, side ? 66 : 84);
      assert.equal(layout.offset, layout.length * 2);
      const photo = descendants(fixture.fullTree).find(element => element.type === module.exports.ZoomableImage)!;
      assert.equal(photo.props.sideControlWidth, side ? (width < 380 ? 58 : 76) : undefined);
      if (side) assert.equal((strip.props.style as { width: number }).width, photo.props.sideControlWidth);
      assert.match(visibleText(fixture.tree), /2 \/ 3/);
      assert.equal(fixture.requests.length, 1, "rotation must not re-download the photo");
    }
  } finally { fixture.dispose(); }
});

test("the strip positions the selected thumbnail after layout, including the first image", () => {
  const fixture = new GalleryFixture(true);
  try {
    const positions: number[] = [];
    const thumbLayout = () => {
      const { props } = descendants(fixture.tree).find(element => element.props.renderItem)!;
      (props.ref as { current: unknown }).current = {
        scrollToIndex: ({ index, viewPosition }: { index: number; viewPosition: number }) => {
          positions.push(index * 84 + 84 * viewPosition);
        },
      };
      assert.equal(typeof props.onLayout, "function");
      (props.onLayout as () => void)();
    };
    thumbLayout();
    assert.equal(positions.at(-1), 0);
    fixture.press("Next image");
    fixture.press("Enlarge image");
    thumbLayout();
    assert.equal(positions.at(-1), 126);
  } finally { fixture.dispose(); }
});

test("identical thumbnail paths on different installations never reuse the other host's bytes", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const fixture = new GalleryFixture();
  const preview = descendants(fixture.tree).find(element =>
    typeof element.type === "function" && element.type.name === "ImagePreview")!;
  const calls: string[] = [];
  const first = {}, second = {};
  try {
    for (const host of [first, second, first]) {
      hooks.paseo = host;
      const bytes = host === first ? "AQ==" : "Ag==";
      const load = async () => {
        calls.push(bytes);
        return { ok: true, base64: bytes, mimeType: "image/png", fileVersion: "1" };
      };
      hooks.rpc = () => load;
      const scope = new HookScope();
      const renderPreview = () => scope.render(preview.type as Component, preview.props);
      renderPreview();
      t.mock.timers.tick(80);
      await new Promise(resolve => setImmediate(resolve));
      const img = descendants(renderPreview()).find(el => el.props.source);
      assert.ok(img);
      assert.equal((img.props.source as { uri: string }).uri, "data:image/png;base64," + bytes);
      scope.dispose();
    }
    assert.deepEqual(calls, ["AQ==", "Ag=="]);
  } finally { hooks.paseo = {}; fixture.dispose(); }
});

test("gallery previews share a row of touch controls below the mobile caption, including on a split tablet", () => {
  const fixture = new GalleryFixture(true);
  const before = hooks.platform.OS;
  const points = hooks.navigator.maxTouchPoints;
  try {
    fixture.props.onImageComment = () => {};
    for (const [platform, width, compact, size] of [
      ["ios", 268, true, 44], ["ios", 560, false, 44], ["web", 336, false, 44], ["web", 560, false, 36],
      ["ios", 228, true, 44],
    ] as const) {
      hooks.platform.OS = platform;
      hooks.navigator.maxTouchPoints = width === 336 ? 5 : 0;
      fixture.props.compact = compact;
      const gallery = fixture.tree as Element;
      (gallery.props.onLayout as (event: unknown) => void)({ nativeEvent: { layout: { width } } });
      fixture.render();
      const buttons = ["Previous image", "Next image", "Comment on image", "Enlarge image"];
      const nodes = descendants(fixture.tree);
      const actions = nodes.filter(node => buttons.includes(String(node.props.accessibilityLabel)));
      assert.equal(actions.length, 4);
      assert.ok(actions.every(node => (node.props.style as { width: number }).width === size));
      const bar = nodes.filter(node => (node.props.style as { flexDirection?: string })?.flexDirection === "row" &&
        actions.every(action => descendants(node).includes(action))).at(-1);
      assert.ok(bar, "navigation and image actions can use the same row");
      assert.equal(descendants(bar).some(node => (node.type as Component)?.name === "ImageCaption"), width === 560);
      assert.equal(visibleText(bar).includes("1 / 3"), width !== 228, "move the count next to the name only if space runs out");
      assert.equal(visibleText(fixture.tree).match(/1 \/ 3/g)?.length, 1);
    }
  } finally {
    hooks.navigator.maxTouchPoints = points;
    hooks.platform.OS = before;
    fixture.dispose();
  }
});

test("a narrow chat moves gallery navigation below the caption without resetting the photo", () => {
  const fixture = new GalleryFixture();
  try {
    fixture.props.onImageComment = () => {};
    fixture.render();
    fixture.press("Next image");
    for (const width of [560, 210, 560]) {
      const gallery = fixture.tree as Element;
      (gallery.props.onLayout as (event: unknown) => void)({ nativeEvent: { layout: { width } } });
      fixture.render();
      const rows = descendants(fixture.tree);
      const caption = rows.find(row => (row.type as Component)?.name === "ImageCaption");
      assert.ok(caption);
      const toolbar = rows.find(row => row.props.children === caption ||
        (Array.isArray(row.props.children) && row.props.children.includes(caption)));
      assert.ok(toolbar);
      const hasNext = (nodes: Element[]) => nodes.some(node => node.props.accessibilityLabel === "Next image");
      assert.equal(hasNext(rows), true);
      assert.equal(hasNext(descendants(toolbar)), width === 560);
      assert.match(visibleText(fixture.tree), /2 \/ 3/);
    }
  } finally { fixture.dispose(); }
});

test("carousel selection, thumbnails and shrinking streamed groups retain a valid current image", () => {
  const fixture = new GalleryFixture(true);
  try {
    assert.equal(fixture.requests.length, 0);
    assert.match(visibleText(fixture.tree), /1 \/ 3/);
    assert.equal(descendants(fixture.tree).find((element) => element.props.accessibilityLabel === "Previous image")?.props.disabled, true);
    fixture.press("Next image");
    assert.match(visibleText(fixture.tree), /2 \/ 3/);
    const list = descendants(fixture.tree).find((element) => typeof element.type === "function" && element.props.renderItem)!;
    const item = (list.props.renderItem as (input: unknown) => unknown)({ item: (fixture.props.images as unknown[])[2], index: 2 });
    assert.equal((item as Element).props["aria-pressed"], false);
    fixture.press("Show image 3 of 3: three", item);
    assert.match(visibleText(fixture.tree), /3 \/ 3/);
    assert.equal(descendants(fixture.tree).find((element) => element.props.accessibilityLabel === "Next image")?.props.disabled, true);
    fixture.props.images = (fixture.props.images as unknown[]).slice(0, 2);
    fixture.render();
    assert.match(visibleText(fixture.tree), /2 \/ 2/);
    assert.equal(fixture.requests.length, 0);
    fixture.props.images = [];
    fixture.render();
    assert.equal(fixture.tree, null);
  } finally { fixture.dispose(); }
});

test("a late timeline group starts at the first photo unless the user already opened one", () => {
  for (const opened of [false, true]) {
    const fixture = new GalleryFixture();
    try {
      const all = fixture.props.images as unknown[];
      fixture.props.images = [all[2]];
      fixture.render();
      if (opened) fixture.press("Enlarge image");
      fixture.props.images = all;
      fixture.render();
      assert.match(visibleText(fixture.tree), opened ? /3 \/ 3/ : /1 \/ 3/);
    } finally { fixture.dispose(); }
  }
});

test("a growing gallery hands the selected photo and open viewer to its next owner", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const rows = ["a", "b", "c"].map(id => gallerySource(id, "![same](/tmp/same.png) ![same](/tmp/same.png)")!);
  const entries = rows.map(({ id, text }, i) => ({ id, text, seq: i + 1, turnId: "turn", idSafe: true }));
  const store = createTimelineGalleries(seq => entries[seq - 2]);
  function show(last: number) {
    const row = rows[last];
    store.publish(new Map(entries.slice(0, last + 1).map(entry => [entry.id, entry])), new Map([[row.id, row.text]]));
    const stop = store.subscribe(row, () => {});
    const group = store.get(row);
    const fixture = new GalleryFixture(true);
    Object.assign(fixture.props, { images: group?.images ?? row.images, position: group?.position });
    fixture.render();
    return { fixture, group, dispose() { fixture.dispose(); stop(); } };
  }
  const first = show(0);
  first.fixture.press("Next image");
  first.fixture.press("Enlarge image");
  assert.match(visibleText(first.fixture.tree), /2 \/ 2/);
  first.dispose();
  // The host can unmount the progress rows before it mounts the final one.
  await Promise.resolve();
  t.mock.timers.tick(50);
  const second = show(2);
  try {
    assert.match(visibleText(second.fixture.tree), /2 \/ 6/);
    assert.ok(second.fixture.fullTree);
    second.fixture.press("Next image");
    second.fixture.press("Next image");
    assert.match(visibleText(second.fixture.tree), /4 \/ 6/);
    const group = second.group!;
    let target: ReturnType<typeof group.anchor>;
    second.fixture.props.onImageComment = (_: unknown, i: number) => { target = group.anchor(i); };
    second.fixture.render();
    second.fixture.press("Comment on image", descendants(second.fixture.tree).find(node => node.type === "Modal"));
    assert.equal(target?.galleryId, "b");
    assert.equal(target?.target.imageIndex, 1);
  } finally { second.dispose(); }
  await Promise.resolve();
  const reopened = show(2);
  assert.match(visibleText(reopened.fixture.tree), /4 \/ 6/);
  assert.equal(reopened.fixture.fullTree, null);
  reopened.fixture.press("Enlarge image");
  reopened.dispose();
  t.mock.timers.tick(1000);
  const later = show(2);
  assert.equal(later.fixture.fullTree, null);
  later.dispose();
  store.publish(new Map(), new Map());
  const rewound = show(2);
  assert.match(visibleText(rewound.fixture.tree), /1 \/ 6/);
  rewound.dispose();
});

test("a departing gallery row never downloads its own full photo in place of the selected one", () => {
  const rows = ["a", "b", "c", "d"].map(id => gallerySource(id, `![${id}](/tmp/${id}.png)`)!);
  const entries = rows.map(({ id, text }, i) => ({ id, text, seq: i + 1, turnId: "turn", idSafe: true }));
  const store = createTimelineGalleries(seq => entries[seq - 2]);
  const messages = new Map(entries.map(entry => [entry.id, entry]));
  const stop = store.subscribe(rows[2], () => {});
  const fixture = new GalleryFixture(true);
  try {
    store.publish(messages, new Map([["c", rows[2].text]]));
    const group = store.get(rows[2])!;
    Object.assign(fixture.props, { images: group.images, position: group.position });
    fixture.render();
    fixture.press("Next image");
    fixture.press("Enlarge image");
    assert.deepEqual(fixture.requests.map(r => r.path), ["/tmp/b.png"]);
    // The old final row can render once on its own before it disappears.
    store.publish(messages, new Map([["d", rows[3].text]]));
    assert.equal(store.get(rows[2]), undefined);
    Object.assign(fixture.props, { images: rows[2].images, position: undefined });
    fixture.render();
    assert.deepEqual(fixture.requests.map(r => r.path), ["/tmp/b.png"]);
    assert.equal(fixture.fullTree, null);
    const release = store.subscribe(rows[3], () => {});
    try {
      assert.deepEqual(store.get(rows[3])?.position.read(), { index: 1, enabled: true, open: true });
    } finally { release(); }
  } finally { fixture.dispose(); stop(); }
});

test("loading earlier photos keeps the second of two identical images in the final message selected", () => {
  const rows = [gallerySource("a", "![a](/tmp/first.png)")!, gallerySource("b", "![b](/tmp/b.png) ![b](/tmp/b.png)")!];
  const entries = rows.map(({ id, text }, i) => ({ id, text, seq: i + 1, turnId: "turn", idSafe: true }));
  const store = createTimelineGalleries(seq => entries[seq - 2]);
  const stop = store.subscribe(rows[1], () => {});
  const fixture = new GalleryFixture(true);
  const show = (start: number) => {
    store.publish(new Map(entries.slice(start).map(e => [e.id, e])), new Map([["b", rows[1].text]]));
    const group = store.get(rows[1])!;
    Object.assign(fixture.props, { images: group.images, position: group.position });
    fixture.render();
  };
  try {
    show(1);
    fixture.press("Next image");
    show(0);
    assert.match(visibleText(fixture.tree), /3 \/ 3/);
  } finally { fixture.dispose(); stop(); }
});

test("prepending an identical photo from another message keeps the open viewer on its original source", () => {
  const fixture = new GalleryFixture();
  try {
    const [image] = fixture.props.images as { url: string; alt: string }[];
    fixture.props.images = [image];
    fixture.render();
    fixture.press("Enlarge image");
    fixture.props.images = [{ ...image, sourceId: "earlier" }, image];
    fixture.render();
    assert.match(visibleText(fixture.tree), /2 \/ 2/);
    let selected: number | undefined;
    fixture.props.onImageComment = (_: unknown, index: number) => { selected = index; };
    fixture.render();
    fixture.press("Comment on image", descendants(fixture.tree).find(node => node.type === "Modal"));
    assert.equal(selected, 1);
  } finally { fixture.dispose(); }
});

test("inserting and reordering photos keeps the viewer and comments on the selected file", () => {
  const fixture = new GalleryFixture();
  try {
    const [one, two, three] = fixture.props.images as { url: string; alt: string }[];
    let comment: unknown;
    fixture.props.onImageComment = (image: unknown, index: number) => { comment = { image, index }; };
    fixture.props.images = [one, two];
    fixture.render();
    fixture.press("Next image");
    fixture.press("Enlarge image");
    const original = fixture.fullKey;
    assert.equal(fixture.requests[0].path, two.url);
    fixture.props.images = [three, one, { ...two }];
    fixture.render();
    assert.match(visibleText(fixture.tree), /3 \/ 3/);
    assert.equal(fixture.fullKey, original, "preserve zoom by keeping the full image mounted");
    fixture.props.images = [two, three, one];
    fixture.render();
    assert.match(visibleText(fixture.tree), /1 \/ 3/);
    assert.equal(fixture.requests.length, 1);
    fixture.key("ArrowRight");
    assert.equal(fixture.requests[1].path, three.url);
    fixture.props.images = [three, one, two];
    fixture.render();
    fixture.press("Comment on image", descendants(fixture.tree).find(node => node.type === "Modal"));
    assert.deepEqual(comment, { image: three, index: 0 });
  } finally { fixture.dispose(); }
});

test("a web preview is a keyboard button and Escape returns focus to the current photo", () => {
  const fixture = new GalleryFixture();
  const scope = new HookScope();
  try {
    fixture.props.resolveFile = () => null;
    fixture.render();
    const preview = () => {
      const el = descendants(fixture.tree).find(node => typeof node.type === "function" && node.type.name === "ImagePreview")!;
      return descendants(scope.render(el.type as Component, el.props))[0];
    };
    const first = preview();
    assert.equal(first.props.accessibilityRole, "button");
    fixture.press("Enlarge image one", first);
    fixture.key("ArrowRight");
    const second = preview();
    assert.equal(second.props.accessibilityLabel, "Enlarge image two");
    let focused = 0;
    (second.props.ref as { current: unknown }).current = { focus() { focused++; } };
    fixture.key("Escape");
    assert.equal(focused, 1);
    fixture.press("Enlarge image");
    fixture.key("Escape");
    assert.equal(focused, 1, "the toolbar keeps its own focus target");
  } finally { scope.dispose(); fixture.dispose(); }
});

test("the viewer closes before the selected image opens its comment editor", () => {
  const fixture = new GalleryFixture();
  try {
    let selected: number | undefined;
    fixture.props.onImageComment = (_image: unknown, index: number) => { selected = index; };
    fixture.press("Enlarge image");
    fixture.key("ArrowRight");
    const modal = descendants(fixture.tree).find(node => node.type === "Modal")!;
    const comment = descendants(modal).find(node => node.props.accessibilityLabel === "Comment on image")!;
    (comment.props.onPress as () => void)();
    assert.equal(selected, undefined, "a live modal will steal the editor's initial focus");
    fixture.render();
    assert.equal(selected, 1);
    assert.equal(descendants(fixture.tree).some(node => node.type === "Modal"), false);
  } finally { fixture.dispose(); }
});

test("full images load only on expand, ignore late navigation replies, and close on Escape", async () => {
  const fixture = new GalleryFixture();
  try {
    fixture.press("Next image");
    assert.equal(fixture.requests.length, 0);
    fixture.press("Enlarge image");
    assert.equal(fixture.requests[0].path, "/tmp/two.png");
    assert.equal(fixture.requests[0].optimizeImage, true);
    assert.match(visibleText(fixture.fullTree), /Loading image/);
    assert.equal(fixture.key("ArrowRight"), true);
    fixture.requests[1].resolve({ ok: true, mimeType: "image/png", base64: "CURRENT" });
    await fixture.settle();
    fixture.requests[0].resolve({ ok: true, mimeType: "image/png", base64: "OLD" });
    await fixture.settle();
    assert.equal(descendants(fixture.fullTree)[0].props.uri, "data:image/png;base64,CURRENT");
    assert.equal(fixture.key("ArrowLeft", { tagName: "INPUT" }), false);
    assert.match(visibleText(fixture.tree), /3 \/ 3/);
    assert.equal(fixture.key("Escape"), true);
    assert.equal(descendants(fixture.tree).some((element) => element.type === "Modal"), false);
    assert.equal(keys.size, 0);
    assert.match(visibleText(fixture.tree), /3 \/ 3/);
  } finally { fixture.dispose(); }
});

test("expanded images request 3 MiB on mobile/compact layouts and discard stale desktop replies", async () => {
  const fixture = new GalleryFixture();
  try {
    fixture.press("Enlarge image");
    assert.equal(fixture.requests[0].imageMaxBytes, FILE_TRANSFER_CHUNK_BYTES);
    fixture.props.compact = true;
    fixture.render();
    assert.equal(fixture.requests[1].imageMaxBytes, COMPACT_IMAGE_VIEWER_MAX_BYTES);
    fixture.requests[1].resolve({ ok: true, mimeType: "image/png", base64: "COMPACT" });
    await fixture.settle();
    fixture.requests[0].resolve({ ok: true, mimeType: "image/png", base64: "DESKTOP" });
    await fixture.settle();
    assert.equal(descendants(fixture.fullTree)[0].props.uri, "data:image/png;base64,COMPACT");
  } finally { fixture.dispose(); }
  for (const platform of ["ios", "android"]) {
    hooks.platform.OS = platform;
    const mobile = new GalleryFixture(false);
    try {
      mobile.press("Enlarge image");
      assert.equal(mobile.requests[0].imageMaxBytes, COMPACT_IMAGE_VIEWER_MAX_BYTES);
    } finally { mobile.dispose(); hooks.platform.OS = "web"; }
  }
});

test("closing and reopening the same image shares its pending request", async () => {
  const fixture = new GalleryFixture();
  try {
    fixture.press("Enlarge image");
    fixture.press("Close image viewer");
    fixture.press("Enlarge image");
    assert.equal(fixture.requests.length, 1);
    fixture.requests[0].resolve({ ok: true, mimeType: "image/png", base64: "REOPENED" });
    await fixture.settle();
    assert.equal(descendants(fixture.fullTree)[0].props.uri, "data:image/png;base64,REOPENED");
  } finally { fixture.dispose(); }
});

test("returning to a loaded full image and reopening it reuses the cached payload", async () => {
  const fixture = new GalleryFixture(true);
  try {
    fixture.press("Enlarge image");
    fixture.requests[0].resolve({ ok: true, mimeType: "image/png", base64: "FIRST" });
    await fixture.settle();
    fixture.press("Next image");
    fixture.requests[1].resolve({ ok: true, mimeType: "image/png", base64: "SECOND" });
    await fixture.settle();
    fixture.press("Previous image");
    assert.equal(fixture.requests.length, 2);
    assert.equal(descendants(fixture.fullTree)[0].props.uri, "data:image/png;base64,FIRST");
    fixture.press("Close image viewer");
    fixture.press("Enlarge image");
    assert.equal(fixture.requests.length, 2);
    assert.equal(descendants(fixture.fullTree)[0].props.uri, "data:image/png;base64,FIRST");
  } finally { fixture.dispose(); }
});

test("an image arriving after its preview failed recovers on the first successful open", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const fixture = new GalleryFixture();
  const scope = new HookScope();
  try {
    fixture.props.images = [{ type: "image", alt: "Image", url: "/project/Imagen" }];
    fixture.render();
    const preview = descendants(fixture.tree).find(el =>
      typeof el.type === "function" && el.type.name === "ImagePreview")!;
    const renderPreview = () => scope.render(preview.type as Component, preview.props);
    renderPreview();
    t.mock.timers.tick(80);
    fixture.requests[0].resolve({ ok: false, error: "ENOENT: not ready" });
    await fixture.settle();
    assert.ok(descendants(renderPreview()).some(el => el.props.accessibilityLabel === "Retry image preview"));

    fixture.press("Enlarge image");
    assert.equal(fixture.requests[1].input.mode, "image");
    fixture.requests[1].resolve({ ok: true, base64: "FULL", mimeType: "image/png", fileVersion: "v1" });
    await fixture.settle();
    fixture.press("Close image viewer");
    assert.equal(fixture.requests[2]?.input.maxEdge, 640);
    fixture.requests[2].resolve({ ok: true, base64: "SMALL", mimeType: "image/jpeg", fileVersion: "v1" });
    await fixture.settle();
    const image = descendants(renderPreview()).find(el => el.props.source)!;
    assert.equal((image.props.source as { uri: string }).uri, "data:image/jpeg;base64,SMALL");
  } finally { scope.dispose(); fixture.dispose(); }
});

test("retrying a missing full image also recovers its failed preview without reloading healthy thumbnails", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const compact of [false, true]) {
    const fixture = new GalleryFixture(compact);
    const scope = new HookScope();
    try {
      fixture.press("Enlarge image");
      const preview = descendants(fixture.tree).find(el =>
        typeof el.type === "function" && el.type.name === "ImagePreview")!;
      const renderPreview = () => scope.render(preview.type as Component, preview.props);
      renderPreview();
      t.mock.timers.tick(80);
      const missing = { ok: false, error: "ENOENT: file not found" };
      fixture.requests[0].resolve(missing);
      fixture.requests[1].resolve(missing);
      await fixture.settle();
      assert.ok(descendants(renderPreview()).some(el => el.props.accessibilityLabel === "Retry image preview"));
      fixture.press("Retry full image", fixture.fullTree);
      const retries = fixture.requests.slice(2);
      const full = retries.find(request => request.input.mode === "image")!;
      full.resolve({ ok: true, base64: "FULL", mimeType: "image/png", fileVersion: "restored" });
      await fixture.settle();
      const thumbnails = fixture.requests.slice(2).filter(request => request.input.maxEdge);
      assert.equal(thumbnails.length, 1);
      assert.equal(thumbnails[0].path, full.path);
      assert.equal(thumbnails[0].input.maxEdge, compact ? 320 : 640);
      thumbnails[0].resolve({ ok: true, base64: "SMALL", mimeType: "image/png", fileVersion: "restored" });
      await fixture.settle();
      const image = descendants(renderPreview()).find(el => el.props.source)!;
      assert.equal((image.props.source as { uri: string }).uri, "data:image/png;base64,SMALL");
      (descendants(fixture.fullTree)[0].props.onError as () => void)();
      fixture.render();
      fixture.press("Retry full image", fixture.fullTree);
      assert.equal(fixture.requests.filter(request => request.input.maxEdge).length, 2);
    } finally { scope.dispose(); fixture.dispose(); }
  }
});

test("a missing encoded image can use a literal percent filename in the same folder", async () => {
  for (const [source, decoded, literal] of [["Img%23", "Img#", "Img%23"], ["photo%20", "photo ", "photo%20"]]) {
    const fixture = new GalleryFixture();
    try {
      fixture.props.resolveFile = (href: string, options?: { image: true }) =>
        classifyLocalFileLink(href, { workspaceRoot: "/project", ...options });
      fixture.props.images = [{ type: "image", alt: "Image", url: "photos/" + source }];
      fixture.render();
      fixture.press("Enlarge image");
      const first = fixture.requests[0];
      assert.equal(first.path, "/project/photos/" + decoded);
      first.resolve({ ok: false, error: "EACCES: denied" });
      await fixture.settle();
      assert.equal(fixture.requests.length, 1, "a read error must not select a different file");
      fixture.press("Retry full image", fixture.fullTree);
      fixture.requests[1].resolve({ ok: false, error: "ENOENT: missing file" });
      await fixture.settle();
      const path = "/project/photos/" + literal;
      assert.equal(fixture.requests[2]?.path, path);
      assert.equal(fixture.requests[2].input.mode, undefined, "verify existence before switching the whole gallery");
      fixture.requests[2].resolve({ size: 12, fileVersion: "v1" });
      await fixture.settle();
      assert.equal(fixture.requests[3].path, path);
      fixture.requests[3].resolve({ ok: true, base64: "LITERAL", mimeType: "image/png" });
      await fixture.settle();
      assert.equal(descendants(fixture.fullTree)[0].props.uri, "data:image/png;base64,LITERAL");
      assert.equal(descendants(fixture.fullTree)[0].props.label, literal);
      const caption = descendants(fixture.tree).find(el => typeof el.type === "function" && el.type.name === "ImageCaption")!;
      assert.equal(visibleText((caption.type as Component)(caption.props)), literal);
      const preview = descendants(fixture.tree).find(el => typeof el.type === "function" && el.type.name === "ImagePreview")!;
      assert.equal((preview.props.target as { path: string }).path, path);
    } finally { fixture.dispose(); }
  }
});

test("a missing encoded image and its late fallback stay on their original host", async () => {
  const fixture = new GalleryFixture();
  try {
    fixture.props.resolveFile = (href: string, options?: { image: true }) =>
      classifyLocalFileLink(href, { workspaceRoot: "/project", ...options });
    fixture.props.images = [{ type: "image", alt: "Lake", url: "photos/Img%23" }];
    fixture.render();
    fixture.press("Enlarge image");
    const missing = { ok: false, error: "ENOENT: missing file" };
    fixture.requests[0].resolve(missing);
    await fixture.settle();
    const firstHost = fixture.requests[1];
    assert.equal(firstHost.path, "/project/photos/Img%23");

    const load = hooks.rpc("openLocalFile");
    const otherHost = (input: Record<string, unknown>) => load(input);
    hooks.rpc = () => otherHost;
    fixture.render();
    assert.deepEqual(fixture.requests.slice(2).map(request => request.path), ["/project/photos/Img#"]);
    fixture.requests[2].resolve(missing);
    await fixture.settle();
    fixture.requests[3].resolve({ size: 12, fileVersion: "v2" });
    await fixture.settle();
    fixture.requests[4].resolve({ ok: true, base64: "SECOND", mimeType: "image/png" });
    await fixture.settle();
    firstHost.resolve({ size: 12, fileVersion: "v1" });
    await fixture.settle();
    assert.equal(fixture.requests.length, 5);
    assert.equal(fixture.fullKey, "/project/photos/Img%23");
    assert.equal(descendants(fixture.fullTree)[0].props.uri, "data:image/png;base64,SECOND");
    assert.equal(descendants(fixture.fullTree)[0].props.label, "Lake");
  } finally { fixture.dispose(); }
});

test("a missing encoded image can recover the decoded name if neither filename existed", async () => {
  const fixture = new GalleryFixture();
  try {
    fixture.props.resolveFile = (href: string, options?: { image: true }) =>
      classifyLocalFileLink(href, { workspaceRoot: "/project", ...options });
    fixture.props.images = [{ type: "image", alt: "", url: "photos/Lake%201" }];
    fixture.render();
    fixture.press("Enlarge image");
    fixture.requests[0].resolve({ ok: false, error: "ENOENT: not ready" });
    await fixture.settle();
    fixture.requests[1].reject(new Error("ENOENT: not ready"));
    await fixture.settle();
    fixture.press("Retry full image", fixture.fullTree);
    assert.equal(fixture.requests[2].path, "/project/photos/Lake 1");
    fixture.requests[2].resolve({ ok: true, base64: "PRIMARY", mimeType: "image/png" });
    await fixture.settle();
    assert.equal(descendants(fixture.fullTree)[0].props.label, "Lake 1");
    assert.equal(fixture.requests.length, 3);
  } finally { fixture.dispose(); }
});

test("the viewer explains missing images without rendering the daemon's filesystem paths", async () => {
  for (const [locale, expected] of [["es", "No se encontró la imagen."], ["en", "Image not found."]]) {
    hooks.locale = locale;
    const fixture = new GalleryFixture();
    try {
      fixture.press(locale === "es" ? "Ampliar imagen" : "Enlarge image");
      fixture.requests[0].resolve({ ok: false, error: "ENOENT: no such file or directory, open '/remote/private.jpg'" });
      await fixture.settle();
      assert.ok(visibleText(fixture.fullTree).includes(expected));
      assert.doesNotMatch(visibleText(fixture.fullTree), /ENOENT|private\.jpg/);
      fixture.press(locale === "es" ? "Reintentar imagen completa" : "Retry full image", fixture.fullTree);
      fixture.requests[1].resolve({ ok: false, error: "EACCES: permission denied, open '/remote/private.jpg'" });
      await fixture.settle();
      assert.doesNotMatch(visibleText(fixture.fullTree), /EACCES|private\.jpg/);
      assert.match(visibleText(fixture.fullTree), /No se pudo mostrar|Could not display/);
    } finally { fixture.dispose(); hooks.locale = "en"; }
  }
});

test("full-image recovery actions keep their touch targets when rotated", async () => {
  const fixture = new GalleryFixture(true);
  try {
    fixture.press("Enlarge image");
    fixture.requests[0].resolve({ ok: false, error: "ENOENT: missing file" });
    await fixture.settle();
    for (const [width, height] of [[390, 844], [320, 240]]) {
      const screen = descendants(fixture.tree).find(element => element.type === "SafeAreaView")!;
      (screen.props.onLayout as (event: unknown) => void)({ nativeEvent: { layout: { width, height } } });
      fixture.render();
      const actions = descendants(fixture.fullTree).filter(element => element.type === "Pressable");
      assert.deepEqual(actions.map(action => action.props.accessibilityLabel), ["Retry full image", "Open image in file preview"]);
      assert.deepEqual(actions.map(action => (action.props.style as { minHeight?: number } | undefined)?.minHeight), [44, 44]);
    }
  } finally { fixture.dispose(); }
});

test("full-image errors support retry, decode errors, and the existing file-preview fallback", async () => {
  const fixture = new GalleryFixture();
  try {
    fixture.press("Enlarge image");
    fixture.requests[0].reject(new Error("Disconnected"));
    await fixture.settle();
    assert.match(visibleText(fixture.fullTree), /Could not load the full image/);
    fixture.press("Retry full image", fixture.fullTree);
    fixture.requests[1].resolve({ ok: false, error: "Image exceeds limit" });
    await fixture.settle();
    assert.match(visibleText(fixture.fullTree), /Image exceeds limit/);
    fixture.press("Retry full image", fixture.fullTree);
    fixture.requests[2].resolve({ ok: true, mimeType: "image/png", base64: "INVALID" });
    await fixture.settle();
    (descendants(fixture.fullTree)[0].props.onError as () => void)();
    fixture.render();
    assert.match(visibleText(fixture.fullTree), /Could not display the full image/);
    fixture.press("Open image in file preview", fixture.fullTree);
    assert.deepEqual(fixture.openedFiles, ["/tmp/one.png"]);
    assert.equal(fixture.fullTree, null);
  } finally { fixture.dispose(); }
});

test("the image recovery action opens the plugin preview for extensionless workspace files", async () => {
  const fixture = new GalleryFixture();
  try {
    const path = "/project/" + "c2".repeat(32);
    const tabs: string[] = [];
    const layout = { open({ panelId }: { panelId: string }) {
      tabs.push(panelId);
      return { tabId: "tab", paneId: null };
    } };
    fixture.props.images = [{ type: "image", alt: "Image", url: path }];
    fixture.props.onLocalFilePress = (target: LocalFileTarget) => openFileTab(layout, "a", target, "/project", true);
    fixture.render();
    fixture.press("Enlarge image");
    fixture.requests[0].resolve({ ok: false, error: "ENOENT: not ready" });
    await fixture.settle();
    fixture.press("Open image in file preview", fixture.fullTree);
    assert.equal(fixture.fullTree, null);
    openFileTab(layout, "a", { path }, "/project", true);
    assert.deepEqual(tabs, ["file-preview", "paseo/file"], "the same path as an ordinary file still respects native tabs");
  } finally { fixture.dispose(); }
});

test("horizontal swipes navigate without claiming vertical scroll or multiple touches", () => {
  const fixture = new GalleryFixture();
  try {
    const frame = descendants(fixture.tree).find((element) => element.props.onMoveShouldSetPanResponder)!;
    const shouldClaim = frame.props.onMoveShouldSetPanResponder as (event: unknown, gesture: unknown) => boolean;
    assert.equal(shouldClaim(null, { dx: -80, dy: 4, numberActiveTouches: 1 }), true);
    assert.equal(shouldClaim(null, { dx: 4, dy: -80, numberActiveTouches: 1 }), false);
    assert.equal(shouldClaim(null, { dx: -80, dy: 4, numberActiveTouches: 2 }), false);
    (frame.props.onPanResponderRelease as (event: unknown, gesture: unknown) => void)(null, { dx: -80, dy: 4 });
    fixture.render();
    assert.match(visibleText(fixture.tree), /2 \/ 3/);
  } finally { fixture.dispose(); }
});

test("changing a resolved file target or clearing an open gallery discards its full image and keyboard handler", async () => {
  const fixture = new GalleryFixture();
  try {
    fixture.press("Enlarge image");
    fixture.props.resolveFile = (href: string) => classifyLocalFileLink(href.replace("/tmp/", "/tmp/new-workspace/"));
    fixture.render();
    assert.equal(fixture.requests[1].path, "/tmp/new-workspace/one.png");
    fixture.requests[0].resolve({ ok: true, mimeType: "image/png", base64: "OLD_WORKSPACE" });
    await fixture.settle();
    assert.match(visibleText(fixture.fullTree), /Loading image/);
    fixture.props.images = [];
    fixture.render();
    assert.equal(fixture.tree, null);
    assert.equal(fixture.fullTree, null);
    assert.equal(keys.size, 0);
  } finally { fixture.dispose(); }
});

class FilePreviewFixture {
  scope = new HookScope();
  toolbar = new HookScope();
  fullScope?: HookScope;
  tree: unknown;
  fullTree: unknown;
  requests: { input: Record<string, unknown>; resolve(value: unknown): void; reject(error: Error): void }[] = [];
  props: Record<string, unknown>;
  constructor(compact: boolean, path = "/tmp/linked-image") {
    const loader = (input: Record<string, unknown>) => new Promise((resolve, reject) => this.requests.push({ input, resolve, reject }));
    hooks.rpc = () => loader;
    this.props = { target: { path, requestId: "first", agentId: "a", workspaceId: "w" }, theme, layout: { compact, platform: hooks.platform.OS } };
    this.render();
  }
  render(): void {
    this.tree = this.scope.render(module.exports.PanelFilePreview, this.props);
    const toolbar = descendants(this.tree).find(node => typeof node.type === "function" && node.type.name === "FileToolbar");
    if (toolbar) this.tree = [this.tree, this.toolbar.render(toolbar.type as Component, toolbar.props)];
    const full = descendants(this.tree).find(element => typeof element.type === "function" && element.type.name === "FullImage");
    if (!full) { this.fullScope?.dispose(); this.fullScope = undefined; }
    this.fullTree = full ? (this.fullScope ??= new HookScope()).render(full.type as Component, full.props) : null;
  }
  async settle(): Promise<void> { await new Promise(resolve => setImmediate(resolve)); this.render(); }
  dispose(): void { this.scope.dispose(); this.toolbar.dispose(); this.fullScope?.dispose(); module.exports.disposeImagePreviews(); }
}

test("only complete HTML offers a preview and the isolated frame lives only while open", () => {
  const html = "<h1>Report</h1>\n<script>const ok = true;</script>";
  const source = "```HTML\n" + html + "\n```";
  const label = "View HTML";
  for (const [text, props] of [
    [source.slice(0, -1), {}], [source.replace("HTML", "jsx"), {}], [source, { streaming: true }],
    ["```html\n\n```", {}], ["````htm\n<div>\n```", {}],
  ] as const) {
    assert.ok(!render(text, props).elements.some(node => node.props.accessibilityLabel === label));
  }
  for (const text of [source, source.replaceAll("```", "~~~").replace("HTML", "htm")]) {
    const output = render(text);
    assert.ok(output.elements.some(node => node.props.accessibilityLabel === label));
    assert.ok(!output.elements.some(node => node.type === "HtmlFrame"));
    const action = output.elements.find(node => typeof node.type === "function" && node.type.name === "HtmlPreviewButton")!;
    const scope = new HookScope();
    const body = new HookScope();
    try {
      const read = () => descendants(scope.render(action.type as Component, action.props));
      (read().find(node => node.type === "Pressable")!.props.onPress as () => void)();
      const open = read();
      const content = open.find(node => typeof node.type === "function" && node.type.name === "HtmlPreview")!;
      const preview = descendants(body.render(content.type as Component, content.props));
      const frame = preview.find(node => node.type === "HtmlFrame")!;
      const canvas = preview.find(node => node.type === "View" && node.props.children === frame);
      assert.equal((canvas?.props.style as { backgroundColor?: string }).backgroundColor, "#ffffff",
        "unpainted documents need a browser canvas even in a dark chat");
      assert.equal(frame.props.html, html);
      assert.equal(frame.props.fill, true);
      assert.equal(frame.props.csp, undefined);
      assert.equal(frame.props.onMessage, undefined);
      (open.find(node => node.type === "Modal")!.props.onOpenChange as (open: boolean) => void)(false);
      assert.ok(!read().some(node => node.type === "Modal"));
    } finally { scope.dispose(); body.dispose(); }
  }
});

test("untagged complete HTML accepts surrounding comments, but never prose, examples or partial documents", () => {
  const page = '<html lang="es"><body>Done</body></html>';
  const full = "\ufeff<!-- Export -->\n<!DOCTYPE html>\n<!-- v2 -->\n" + page + "\n<!-- end -->\n<!-- eof -->";
  const preview = (source: string, streaming = false) => render("~~~\n" + source + "\n~~~", { streaming })
    .elements.find(node => typeof node.type === "function" && node.type.name === "HtmlPreviewButton");
  assert.equal(preview(full)?.props.html, full);
  assert.equal(preview("<!-- header -->" + page)?.props.html, "<!-- header -->" + page);
  assert.equal(preview(full, true), undefined);
  for (const text of [
    "Example\n" + full, full + " extra", "<!-- " + page + " -->", page + "\n<!-- unfinished",
    "<html>missing close<!-- </html> -->", "<!-- A --> example <!-- B -->" + page, "<html><body>Unfinished",
  ]) assert.equal(preview(text), undefined, text);
});

test("HTML files switch between preview and original source on demand, never executing a truncated read", async () => {
  for (const compact of [true, false]) for (const truncated of [true, false]) {
    const fixture = new FilePreviewFixture(compact, "/project/Report.HTM");
    try {
      const content = "<h2>Daily results</h2>";
      fixture.requests[0].resolve({ ok: true, content, truncated });
      await fixture.settle();
      const preview = () => descendants(fixture.tree).find(node => typeof node.type === "function" && node.type.name === "HtmlPreview");
      const button = (label: string) => descendants(fixture.tree).find(node => node.props.accessibilityLabel === label);
      assert.equal(preview(), undefined);
      assert.equal(!!button("Preview HTML"), !truncated);
      if (truncated) continue;
      (button("Preview HTML")!.props.onPress as () => void)();
      fixture.render();
      assert.equal(preview()?.props.html, content);
      (button("Show HTML source")!.props.onPress as () => void)();
      fixture.render();
      assert.equal(preview(), undefined);
      assert.equal(fixture.requests.length, 1);
      assert.equal(fixture.requests[0].input.mode, "read");
    } finally { fixture.dispose(); }
  }
});

test("HTML link proposals wait for a separate, single host action tied to the displayed destination", async () => {
  const file = new FilePreviewFixture(true, "/project/docs/report.html");
  const scope = new HookScope();
  const start = openedUrls.length;
  try {
    file.requests[0].resolve({ ok: true, content: '<a href="notes.md">Read</a>', truncated: false });
    await file.settle();
    const show = descendants(file.tree).find(node => node.props.accessibilityLabel === "Preview HTML")!;
    (show.props.onPress as () => void)();
    file.render();
    const preview = descendants(file.tree).find(node => typeof node.type === "function" && node.type.name === "HtmlPreview")!;
    const read = () => descendants(scope.render(preview.type as Component, preview.props));
    const button = (label: string) => read().find(node => node.type === "Pressable" && node.props.accessibilityLabel === label);
    const frame = read().find(node => node.type === "HtmlFrame")!;
    assert.equal(frame.props.csp, undefined);
    assert.match(String(frame.props.html), /isTrusted/);
    const send = frame.props.onMessage as (data: unknown) => void;
    const propose = (href: string) => send({ type: "inline-review-link", href });
    for (const data of [null, 1, {}, { href: "/file" }, { type: "inline-review-link", href: ["/file"] }]) send(data);
    for (const href of ["#part", "", "a".repeat(8193)]) propose(href);
    assert.equal(button("Open link"), undefined);
    assert.equal(button("Cancel"), undefined);
    for (const href of ["data:text/html,Hello", "javascript:alert(1)", "paseo://settings", "file://elsewhere/file",
      "https://name:pass@example.org", "https://a.org/\u202Eexample", "./report%00.md", "./doc%E2%80%AE.md"]) {
      propose(href);
      assert.equal(button("Open link"), undefined, href);
      (button("Cancel")?.props.onPress as (() => void) | undefined)?.();
    }
    propose("https://example.org/read more?x=1&y=two");
    propose("https://elsewhere.org");
    assert.ok(read().some(node => node.props.children === "https://example.org/read%20more?x=1&y=two"));
    // A tablet with the sidebar and two panes can leave just 160px for the prompt.
    const actions = read().find(node => node.type === "View" && Array.isArray(node.props.children)
      && node.props.children.every(child => child?.type === "Pressable"));
    assert.equal((actions?.props.style as { flexWrap?: string })?.flexWrap, "wrap");
    for (const label of ["Cancel", "Open link"]) {
      assert.ok((button(label)?.props.style as { minHeight: number }).minHeight >= 44);
    }
    assert.equal(openedUrls.length, start);
    const stale = button("Open link")!.props.onPress as () => void;
    (button("Cancel")!.props.onPress as () => void)();
    assert.equal(button("Open link"), undefined);
    propose("https://example.org/actual");
    stale();
    assert.equal(openedUrls.length, start);
    const open = button("Open link")!.props.onPress as () => void;
    open();
    open();
    assert.deepEqual(openedUrls.slice(start), ["https://example.org/actual"]);
    assert.equal(button("Open link"), undefined);
    propose("notes%202.md#L4-L8");
    const request = () => {
      file.render();
      return descendants(file.tree).find(node => typeof node.type === "function" && node.type.name === "FileRequest");
    };
    assert.equal(request(), undefined);
    assert.equal(file.requests.length, 1);
    assert.ok(read().some(node => String(node.props.children).includes("/project/docs/notes 2.md")));
    (button("Open link")!.props.onPress as () => void)();
    assert.deepEqual({ ...request()!.props.target as LocalFileTarget },
      { path: "/project/docs/notes 2.md", lineStart: 4, lineEnd: 8 });
    assert.equal(request()!.props.agentId, file.props.agentId);
  } finally { scope.dispose(); file.dispose(); }
});

test("HTML from a fenced reply uses its own file resolver and closes only after confirmation", () => {
  const files: string[] = [];
  const output = render('~~~html\n<a href="docs/guide.md">Guide</a>\n~~~', {
    localFileResolver: (href: string) => classifyLocalFileLink(href, { workspaceRoot: "/agent" }),
    onLocalFilePress: (file: LocalFileTarget) => files.push(file.path),
  });
  const action = output.elements.find(node => typeof node.type === "function" && node.type.name === "HtmlPreviewButton")!;
  const scope = new HookScope(), body = new HookScope();
  try {
    const read = () => descendants(scope.render(action.type as Component, action.props));
    (read().find(node => node.type === "Pressable")!.props.onPress as () => void)();
    const content = read().find(node => typeof node.type === "function" && node.type.name === "HtmlPreview")!;
    const ui = () => descendants(body.render(content.type as Component, content.props));
    const frame = ui().find(node => node.type === "HtmlFrame")!;
    // The host has already cancelled navigation in its capture listener.
    // Run only the plugin's static click handler with a synthetic anchor.
    let click!: (event: unknown) => void;
    const posted: unknown[] = [];
    const scrolls: number[][] = [];
    runInNewContext(/<script>([\s\S]*?)<\/script>/.exec(String(frame.props.html))![1], {
      document: {
        addEventListener: (type: string, handler: typeof click) => { if (type === "click") click = handler; },
        getElementById: (id: string) => id === "TOP" ? {} : null, getElementsByName: () => [],
      },
      window: { parent: { postMessage: (data: unknown) => posted.push(data) }, scrollTo: (...xy: number[]) => scrolls.push(xy) },
    });
    const tap = (href: string, isTrusted = true) => click({
      button: 0, isTrusted, defaultPrevented: true, preventDefault() {},
      target: { closest: () => ({ getAttribute: () => href }) },
    });
    tap("#section");
    tap("#TOP");
    assert.deepEqual(scrolls, []);
    tap("#");
    tap("#top");
    assert.deepEqual(scrolls, [[0, 0], [0, 0]]);
    tap("synthetic.md", false);
    assert.equal(posted.length, 0);
    tap("docs/guide.md");
    assert.equal(posted.length, 1);
    (frame.props.onMessage as (value: unknown) => void)(posted[0]);
    assert.deepEqual(files, []);
    assert.ok(read().some(node => node.type === "Modal"));
    (ui().find(node => node.props.accessibilityLabel === "Open link")!.props.onPress as () => void)();
    assert.deepEqual(files, ["/agent/docs/guide.md"]);
    assert.ok(!read().some(node => node.type === "Modal"));
  } finally { scope.dispose(); body.dispose(); }
});

test("the viewer offers the inline player and keeps Download reachable on a phone", async () => {
  for (const [type, extension] of [["video/mp4", "mp4"], ["audio/wav", "wav"]]) {
    const fixture = new FilePreviewFixture(true, "/demo/a long directory name/clip." + extension);
    try {
      assert.equal(fixture.requests[0].input.previewMetadata, true);
      fixture.requests[0].resolve({ ok: true, binary: true, size: 998316, previewType: type, fileVersion: "v1" });
      await fixture.settle();
      const elements = descendants(fixture.tree);
      const player = elements.find(node => typeof node.type === "function" && node.type.name === "MediaPlayer");
      assert.ok(player);
      assert.equal(player.props.type, type);
      assert.equal(player.props.path, "/demo/a long directory name/clip." + extension);
      assert.equal(player.props.fileVersion, "v1");
      assert.equal(elements.filter(node => node.props.accessibilityLabel === "Download the file").length, 1);
      const actions = () => descendants(fixture.tree).find(node => node.props.accessibilityLabel === "More file actions")!;
      assert.equal(actions().props["aria-expanded"], false);
      (actions().props.onPress as () => void)();
      fixture.render();
      assert.equal(actions().props["aria-expanded"], true);
      assert.doesNotMatch(visibleText(fixture.tree), /Binary file|No preview/);
      assert.equal(fixture.requests.length, 1);
    } finally { fixture.dispose(); }
  }
});

test("a player retry replaces the failed session even when metadata resolves immediately for the same file", async () => {
  const fixture = new FilePreviewFixture(true, "/demo/movie.mp4");
  const meta = { ok: true, binary: true, size: 998316, previewType: "video/mp4", fileVersion: "v1" };
  const player = () => descendants(fixture.tree)
    .find(node => typeof node.type === "function" && node.type.name === "MediaPlayer")!;
  try {
    fixture.requests[0].resolve(meta);
    await fixture.settle();
    const first = player();
    (first.props.retry as () => void)();
    fixture.render();
    fixture.requests[1].resolve(meta);
    await fixture.settle();
    assert.equal(player().props.fileVersion, first.props.fileVersion);
    assert.notEqual(player().key, first.key, "React can batch the loading state and the reply");
  } finally { fixture.dispose(); }
});

test("the loading indicator never covers a host without an HTML engine", async () => {
  const fixture = new FilePreviewFixture(true, "/demo/movie.mp4");
  const scope = new HookScope();
  try {
    fixture.requests[0].resolve({ ok: true, binary: true, size: 998316, previewType: "video/mp4", fileVersion: "v1" });
    await fixture.settle();
    const player = descendants(fixture.tree)
      .find(node => typeof node.type === "function" && node.type.name === "MediaPlayer")!;
    const render = () => scope.render(player.type as Component, player.props);
    const initial = render();
    const frame = descendants(initial).find(node => node.type === "HtmlFrame")!;
    assert.ok(frame);
    assert.doesNotMatch(visibleText(initial), /Loading preview/);
    (frame.props.onMessage as (v: unknown) => void)({ op: "ready", streaming: true });
    assert.match(visibleText(render()), /Loading preview/);
    assert.equal(fixture.requests.length, 2);
    (frame.props.onError as () => void)();
    assert.match(visibleText(render()), /Retry/);
  } finally { scope.dispose(); fixture.dispose(); }
});

test("binary and text previews offer exactly one download action on supported devices", async () => {
  for (const OS of ["web", "ios", "android"]) for (const binary of [true, false]) {
    hooks.platform.OS = OS;
    const fixture = new FilePreviewFixture(false, binary ? "/demo/archive.bin" : "/demo/doc.md");
    try {
      assert.ok(!descendants(fixture.tree).some(node => node.props.accessibilityLabel === "Download the file"),
        "wait for file size and availability before offering a transfer");
      fixture.requests[0].resolve({ ok: true, binary, size: 12, content: binary ? undefined : "Sample" });
      await fixture.settle();
      if (binary) assert.match(visibleText(fixture.tree), /No preview available for this file type/);
      const downloads = descendants(fixture.tree).filter(node => node.props.accessibilityLabel === "Download the file");
      assert.equal(downloads.length, OS === "android" ? 0 : 1, OS + (binary ? " binary" : " text"));
    } finally {
      fixture.dispose();
      hooks.platform.OS = "web";
    }
  }
});

test("iOS shares the exact original using a single local handoff and treats cancellation as neutral", async () => {
  const previous = hooks.share;
  hooks.platform.OS = "ios";
  const fixture = new FilePreviewFixture(true, "/agent/long path/🎥 demo.mp4");
  const length = COMPACT_FILE_TRANSFER_CHUNK_BYTES + 2;
  const original = Buffer.alloc(length, 237);
  const start = [errors.length, notices.length];
  const calls: Parameters<typeof hooks.share>[] = [];
  try {
    hooks.share = (...args) => { calls.push(args); };
    fixture.requests[0].resolve({ ok: true, binary: true, previewType: "video/mp4", size: length, fileVersion: "v1" });
    await fixture.settle();
    const press = () => {
      const button = descendants(fixture.tree).find(node => node.props.accessibilityLabel === "Download the file");
      assert.ok(button);
      assert.match(String(button.props.accessibilityHint), /Save to Files/);
      (button.props.onPress as (event: unknown) => void)({ nativeEvent: { target: 73 } });
    };
    press(); press();
    await fixture.settle();
    const active = descendants(fixture.tree).find(node => node.props.accessibilityLabel === "Downloading…")!;
    assert.equal(active.props["aria-busy"], true);
    assert.equal(active.props.disabled, true);
    assert.equal(fixture.requests.length, 2);
    fixture.requests[1].resolve({ size: length, fileVersion: "v1" });
    await fixture.settle();
    for (const index of [2, 3]) {
      assert.equal(calls.length, 0);
      const request = fixture.requests[index];
      assert.equal(request.input.path, "/agent/long path/🎥 demo.mp4");
      assert.equal(request.input.fileVersion, "v1");
      const offset = Number(request.input.offset);
      request.resolve(original.subarray(offset, offset + Number(request.input.length)));
      await fixture.settle();
    }
    assert.equal(calls.length, 1);
    const [item, , done] = calls[0];
    assert.equal(item.anchor, 73);
    assert.equal(item.subject, "🎥 demo.mp4");
    assert.ok(item.url.startsWith("data:video/mp4;base64,"));
    assert.deepEqual(Buffer.from(item.url.split(",")[1], "base64"), original);
    done(false);
    await fixture.settle();
    assert.deepEqual([errors.length, notices.length], start);
    press(); await fixture.settle();
    fixture.requests[4].resolve({ size: 128 * 1024 * 1024, fileVersion: "v2" });
    await fixture.settle();
    assert.equal(fixture.requests.length, 5, "no unbounded transfer to iOS");
    assert.equal(calls.length, 1);
    assert.match(errors.at(-1) ?? "", /MB/);
  } finally { fixture.dispose(); hooks.platform.OS = "web"; hooks.share = previous; }
});

test("home PDFs resolve on the active host and late replies cannot reopen the previous document", async () => {
  const scope = new HookScope();
  const requests: ((result: unknown) => void)[] = [];
  const rpc = hooks.rpc;
  const results: boolean[] = [];
  const props = { agentId: "a", workspaceId: "b", onResult: (opened: boolean) => results.push(opened) };
  const load = (params: Record<string, unknown>) => {
    assert.equal(params.mode, "inspect");
    return new Promise(resolve => requests.push(resolve));
  };
  try {
    hooks.rpc = () => load;
    for (const path of ["~/one.pdf", "~/two.PDF"]) {
      scope.render(module.exports.OpenFile, { ...props, target: { path } });
    }
    assert.equal(requests.length, 2);
    requests[1]({ ok: true, resolvedPath: "/b/two.PDF" });
    requests[0]({ ok: true, resolvedPath: "/a/one.pdf" });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(results, [true]);
    assert.deepEqual(Array.from(hooks.tabs.pop()!), ["b", "paseo/file", "/b/two.PDF"]);
  } finally { scope.dispose(); hooks.rpc = rpc; }
});

test("clicking a directory uses only metadata and ignores stale folder results", async () => {
  const scope = new HookScope();
  const pending: ((result: unknown) => void)[] = [];
  const rpc = hooks.rpc;
  const count = hooks.tabs.length;
  const props = { agentId: "agent", workspaceId: "here", onResult: (opened: boolean) => assert.ok(opened) };
  const load = (input: Record<string, unknown>) => {
    assert.equal(input.mode, "inspect");
    return new Promise(resolve => pending.push(resolve));
  };
  try {
    hooks.rpc = () => load;
    for (const path of ["/project/docs", "~/other"]) {
      scope.render(module.exports.OpenFile, { ...props, target: { path } });
    }
    assert.equal(hooks.tabs.length, count);
    pending[1]({ ok: true, directory: true, resolvedPath: "/home/other" });
    pending[0]({ ok: true, directory: true, resolvedPath: "/project/docs", reveal: "docs/a.txt" });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(hooks.tabs.length, count + 1);
    assert.deepEqual(Array.from(hooks.tabs.pop()!), ["here", "folder", "/home/other"]);
  } finally { scope.dispose(); hooks.rpc = rpc; hooks.tabs.length = count; }
});

test("a restored directory preview without an Explorer offers a browser, never a file download", async () => {
  const previous = hooks.rpc;
  const fixture = new FilePreviewFixture(true, "~/Library/Application Support");
  const browser = new HookScope();
  const listing = new HookScope();
  try {
    fixture.requests[0].resolve({ ok: true, directory: true, resolvedPath: "/host/Library/Application Support", home: "/host" });
    await fixture.settle();
    const nodes = descendants(fixture.tree);
    const view = nodes.find(node => typeof node.type === "function" && node.type.name === "FolderBrowser")!;
    assert.ok(view);
    assert.ok(!nodes.some(node => node.props.accessibilityLabel === "Download the file"));
    const panel = () => descendants(browser.render(view.type as Component, view.props));
    const root = panel();
    assert.equal(visibleText(root).includes("~/Library"), true);
    const items = root.find(node => typeof node.type === "function" && node.type.name === "Listing")!;
    const list = () => listing.render(items.type as Component, items.props);
    assert.match(visibleText(descendants(list())[0].props.ListFooterComponent), /Loading/);
    assert.equal(fixture.requests[1].input.path, view.props.initialPath);
    fixture.requests[1].resolve({ ok: true, entries: [], more: false, hiddenMatches: true });
    await new Promise(resolve => setImmediate(resolve));
    const footer = descendants(list())[0].props.ListFooterComponent;
    assert.match(visibleText(footer), /Show hidden items/);
    (panel().find(node => node.props.accessibilityLabel === "Go up one folder")!.props.onPress as () => void)();
    assert.equal(panel().find(node => node.type === items.type)?.props.path, "/host/Library");
  } finally { browser.dispose(); listing.dispose(); fixture.dispose(); hooks.rpc = previous; }
});

test("only current, bounded device copies reach the PDF frame, even when a file changes during loading", async () => {
  const scope = new HookScope();
  const pending: { resolve(url: string): void; reject(error: Error): void }[] = [];
  let notify: (event: { type: string }) => void = () => assert.fail();
  let watches = 0;
  const file = {
    name: "Report.pdf", path: "/agent/Report.pdf", mimeType: "application/pdf", size: 4000,
    url: () => new Promise<string>((resolve, reject) => pending.push({ resolve, reject })),
    watch: (fn: typeof notify) => { notify = fn; watches++; return () => { watches--; }; },
  };
  hooks.platform.OS = "ios";
  const render = () => scope.render(module.exports.PdfPanel, { file, workspaceId: "current", theme, layout: { compact: true } });
  const ui = () => descendants(render());
  const toolbar = () => ui().find(el => typeof el.type === "function" && el.type.name === "FileToolbar")!;
  try {
    assert.match(visibleText(render()), /Loading preview/);
    notify({ type: "changed" });
    pending[1].resolve("file:///cache/new.pdf");
    pending[0].resolve("file:///cache/old.pdf");
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(ui().find(el => el.type === "DocumentFrame")?.props.url, "file:///cache/new.pdf");
    assert.equal(toolbar().props.documentUrl, "file:///cache/new.pdf");
    assert.ok(!ui().some(el => el.type === "HtmlFrame"));
    file.size = 33 * 1024 * 1024;
    notify({ type: "changed" });
    assert.match(visibleText(render()), /too large/);
    assert.equal(pending.length, 2);
    assert.equal(toolbar().props.documentUrl, undefined);
    file.size = 4500;
    notify({ type: "changed" });
    pending[2].reject(new Error("Offline"));
    await new Promise(resolve => setImmediate(resolve));
    assert.match(visibleText(render()), /Could not open this PDF/);
    const retry = ui().find(el => el.type === "Pressable" && visibleText(el) === "Retry")!;
    (retry.props.onPress as () => void)();
    render();
    pending[3].resolve("https://example.org/not-local");
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(!ui().some(el => el.type === "DocumentFrame"));
    assert.equal(toolbar().props.documentUrl, undefined);
    notify({ type: "changed" });
    notify({ type: "deleted" });
    pending[4].resolve("file:///cache/removed.pdf");
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(toolbar().props.unavailable, true);
    assert.ok(!ui().some(el => el.type === "DocumentFrame"));
    assert.equal(watches, 1);
  } finally { scope.dispose(); hooks.platform.OS = "web"; }
  assert.equal(watches, 0);
});

test("a PDF without an extension uses the exact linked version and releases only its own browser URL", async () => {
  const fixture = new FilePreviewFixture(true, "~/attachment");
  const panel = new HookScope();
  let url: string | undefined;
  try {
    const bytes = Buffer.from("%PDF-1.6\n%%EOF\n");
    fixture.requests[0].resolve({ ok: true, binary: true, previewType: "application/pdf",
      size: bytes.length, fileVersion: "v7", resolvedPath: "/host/attachment" });
    await fixture.settle();
    const pdf = descendants(fixture.tree).find(el => typeof el.type === "function" && el.type.name === "PdfPanel");
    assert.ok(pdf);
    const render = () => panel.render(pdf.type as Component, pdf.props);
    render();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual({ ...fixture.requests[1].input }, { path: "/host/attachment", offset: 0, length: bytes.length, fileVersion: "v7" });
    fixture.requests[1].resolve(bytes);
    await new Promise(resolve => setImmediate(resolve));
    const body = descendants(render());
    url = body.find(el => el.type === "DocumentFrame")?.props.url as string;
    assert.match(url, /^blob:/);
    assert.equal(body.find(el => typeof el.type === "function" && el.type.name === "FileToolbar")?.props.documentUrl, url);
    const download = await fetch(url);
    assert.equal(download.headers.get("content-type"), "application/pdf");
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), bytes);
  } finally { panel.dispose(); fixture.dispose(); }
  await assert.rejects(fetch(url));
});

test("the iPad share sheet reuses the device PDF without transferring it again or sharing the host path", async () => {
  const previous = hooks.share;
  hooks.platform.OS = "ios";
  const fixture = new FilePreviewFixture(true, "/agent/Documents/report.pdf");
  const calls: Parameters<typeof hooks.share>[0][] = [];
  try {
    hooks.share = (options, _fail, done) => { calls.push(options); done(true); };
    const url = "file:///device/cache/report.pdf";
    const toolbar = descendants(fixture.tree).find(node => typeof node.type === "function" && node.type.name === "FileToolbar")!;
    const tree = fixture.toolbar.render(toolbar.type as Component, {
      ...toolbar.props, type: "application/pdf", size: 4000, unavailable: false, documentUrl: url, fileTab: "sheet",
    });
    assert.doesNotMatch(visibleText(tree), /report\.pdf/, "Paseo already shows the name in the mobile file header");
    assert.match(visibleText(tree), /PDF · 3.9 KB/);
    const button = descendants(tree).find(node => node.props.accessibilityLabel === "Download the file");
    assert.ok(button);
    (button.props.onPress as (event: unknown) => void)({ nativeEvent: { target: 73 } });
    await fixture.settle();
    assert.equal(fixture.requests.length, 1);
    assert.deepEqual(calls.map(c => ({ ...c })), [{ url, subject: "report.pdf", anchor: 73 }]);
  } finally { fixture.dispose(); hooks.platform.OS = "web"; hooks.share = previous; }
});

test("large downloads explain the tab menu for each input and reuse the same workspace", async () => {
  const path = "/elsewhere/video.mp4";
  hooks.platform.OS = "ios";
  const fixture = new FilePreviewFixture(true, path);
  const handoff = new HookScope();
  try {
    fixture.props.workspaceId = "current";
    fixture.requests[0].resolve({ ok: true, binary: true, size: 96 * 1024 * 1024, previewType: "video/mp4", fileVersion: "v1" });
    await fixture.settle();
    const native = descendants(fixture.tree).find(node => typeof node.type === "function" && node.type.name === "PaseoDownload");
    assert.ok(native);
    assert.equal(native.props.path, path);
    assert.equal(native.props.workspaceId, "current");
    const body = handoff.render(native.type as Component, native.props);
    const button = descendants(body).find(node => node.props.accessibilityLabel === "Download with Paseo");
    assert.ok(button);
    assert.equal(hooks.tabs.length, 0);
    (button.props.onPress as () => void)();
    assert.deepEqual(Array.from(hooks.tabs.pop()!), ["current", "paseo/file", path]);
    assert.match(notices.at(-1) ?? "", /Choose Download/);

    // A toast on top of the desktop tab would obscure its Download menu item.
    hooks.platform.OS = "web";
    const toolbar = descendants(fixture.tree).find(node => typeof node.type === "function" && node.type.name === "FileToolbar")!;
    const render = () => fixture.toolbar.render(toolbar.type as Component, {
      ...toolbar.props, path: "/report.pdf", type: "application/pdf", fileTab: "tab",
      size: 2 ** 31, layout: { compact: false, platform: "web" },
    });
    const desktop = descendants(render()).find(node => node.type === native.type)!;
    const buttonTree = handoff.render(desktop.type as Component, desktop.props);
    const action = descendants(buttonTree).find(node => node.props.accessibilityLabel === "Download with Paseo")!;
    const count = notices.length;
    (action.props.onPress as () => void)();
    assert.equal(notices.length, count);
    assert.match(visibleText(render()), /Right-click the file tab/);
    assert.match(String(action.props.accessibilityHint), /Right-click the file tab/);
    assert.equal(hooks.tabs.length, 0);
    assert.equal(fixture.requests.length, 1);
    assert.ok(!descendants(fixture.tree).some(node => node.props.accessibilityLabel === "Download the file"));
  } finally { fixture.dispose(); handoff.dispose(); hooks.platform.OS = "web"; }
});

test("compact file tabs keep the filename after resizing, sheets use the host title and tablets explain the right gesture", () => {
  const panel = new HookScope(), toolbar = new HookScope();
  const file = {
    path: "/demo/extenso.pdf", name: "extenso.pdf", mimeType: "application/pdf", size: 2 ** 31,
    url: () => assert.fail("an oversized file must not be loaded"), watch: () => () => {},
  };
  const tab = { id: "pdf", paneId: "main" as string | null };
  hooks.layoutTabs = [{ id: "other", paneId: null }, tab];
  hooks.navigator.maxTouchPoints = 5;
  function show(compact: boolean, platform = "web") {
    hooks.platform.OS = platform;
    const view = panel.render(module.exports.PdfPanel, { file, workspaceId: "here", tab, theme, layout: { compact, platform } });
    const bar = descendants(view).find(n => typeof n.type === "function" && n.type.name === "FileToolbar")!;
    const content = toolbar.render(bar.type as Component, bar.props);
    const handoff = descendants(content).find(n => typeof n.type === "function" && n.type.name === "PaseoDownload")!;
    return { name: visibleText(content), hint: String(handoff.props.hint) };
  }
  try {
    assert.match(show(true).name, /extenso\.pdf/);
    assert.match(show(true).hint, /tab list/);
    assert.match(show(false).hint, /narrow the window/);
    assert.match(show(false, "ios").hint, /Touch and hold/);
    tab.paneId = null;
    assert.doesNotMatch(show(true).name, /extenso\.pdf/);
    assert.match(show(true).hint, /Choose Download/);
  } finally {
    panel.dispose(); toolbar.dispose();
    hooks.platform.OS = "web"; hooks.layoutTabs = []; hooks.navigator.maxTouchPoints = 0;
  }
});

test("the file toolbar keeps the suffix readable without splitting dotfiles or repeating it to screen readers", async () => {
  for (const [name, suffix] of [
    ["travel-notes-for-saturday-before-the-ferry.md", ".md"],
    ["reports.2026.FINAL.PDF", ".PDF"], [".env", null], ["Makefile", null],
  ] as const) {
    const fixture = new FilePreviewFixture(true, "/demo/" + name);
    try {
      fixture.requests[0].resolve({ ok: true, content: "Hello", size: 5 });
      await fixture.settle();
      const text = descendants(fixture.tree).filter(el => el.type === "Text");
      const title = text.find(el => el.props.accessibilityLabel === name);
      assert.equal(title?.props.children, suffix ? name.slice(0, -suffix.length) : name);
      if (suffix) assert.ok(text.some(el => el.props.children === suffix && el.props["aria-hidden"]));
      assert.ok(visibleText(fixture.tree).includes(name));
    } finally { fixture.dispose(); }
  }
});

test("a missing file has a localized retry and no misleading download", async () => {
  const fixture = new FilePreviewFixture(true, "/demo/gone.m4a");
  try {
    fixture.requests[0].resolve({ ok: false, error: "ENOENT: no such file or directory" });
    await fixture.settle();
    assert.match(visibleText(fixture.tree), /file.*not found/i);
    assert.doesNotMatch(visibleText(fixture.tree), /ENOENT/);
    const retry = descendants(fixture.tree).find(node => node.type === "Pressable" && visibleText(node) === "Retry");
    assert.ok(retry && (retry.props.style as { minHeight?: number }).minHeight! >= 44);
    const scroller = descendants(fixture.tree).find(node => node.type === "ScrollView" && descendants(node).includes(retry));
    assert.ok(scroller, "a long error can scroll above Retry even in a short pane");
    assert.ok(descendants(scroller).some(node => typeof node.type === "function" && node.type.name === "FileToolbar"),
      "the open toolbar and Retry must share the scroll area in a short sheet");
    assert.ok(!descendants(fixture.tree).some(node => node.props.accessibilityLabel === "Download the file"));
    for (const height of [155, 520]) {
      const panel = (fixture.tree as Element[])[0];
      (panel.props.onLayout as (event: unknown) => void)({ nativeEvent: { layout: { height, width: 320 } } });
      fixture.render();
      const notice = descendants(fixture.tree).find(node => node.type === "View" &&
        Array.isArray(node.props.children) && node.props.children.some(child => child?.props?.accessibilityRole === "alert"));
      assert.ok(notice);
      assert.equal((notice.props.style as { flexDirection?: string }).flexDirection === "row", height === 155);
      assert.match(visibleText(notice), /file.*not found/i);
      assert.match(visibleText(notice), /Retry/);
    }
  } finally { fixture.dispose(); }
});

test("compact preview prioritizes the device, with the path and host action under More", async () => {
  const fixture = new FilePreviewFixture(true, "/demo/a long directory name/README.md");
  try {
    fixture.requests[0].resolve({ ok: true, content: "# Project", size: 1300 });
    await fixture.settle();
    const toolbar = descendants(fixture.tree).find(node => node.type === "View" &&
      (node.props.style as { flexDirection?: string })?.flexDirection === "row" &&
      descendants(node.props.children).some(child => child.props.accessibilityLabel === "Preview rendered Markdown"));
    assert.ok(toolbar);
    const controls = descendants(toolbar.props.children);
    assert.ok(!controls.some(child => child.props.children === "/demo/a long directory name/README.md"));
    const buttons = controls.filter(child => child.type === "Pressable");
    assert.deepEqual(Array.from(buttons, child => child.props.accessibilityLabel),
      ["Preview rendered Markdown", "Download the file", "More file actions"]);
    for (const button of buttons) assert.ok((button.props.style as { minHeight: number }).minHeight >= 44);
    assert.match(visibleText(fixture.tree), /README\.md/);
    assert.match(visibleText(fixture.tree), /1\.3 KB/);
    assert.doesNotMatch(visibleText(fixture.tree), /a long directory name/);
    (buttons[2].props.onPress as () => void)();
    fixture.render();
    const expanded = descendants(fixture.tree);
    assert.match(visibleText(fixture.tree), /a long directory name/);
    assert.ok(expanded.some(node => node.props.accessibilityLabel === "Copy file path"));
    const host = expanded.find(node => node.props.accessibilityLabel === "Open the file on the agent machine");
    assert.ok(host);
    assert.equal(fixture.requests.length, 1);
    (host.props.onPress as () => void)();
    assert.equal(fixture.requests[1].input.path, "/demo/a long directory name/README.md");
    assert.equal(fixture.requests[1].input.mode, "open");
    fixture.requests[1].resolve({ ok: true });
    await fixture.settle();
    assert.doesNotMatch(visibleText(fixture.tree), /a long directory name/);
  } finally { fixture.dispose(); }
});

test("file previews can retry a read and toggle localized Markdown controls without another read", async () => {
  for (const [locale, retry, preview, source] of [
    ["en", "Retry", "Preview rendered Markdown", "Show Markdown source"],
    ["es", "Reintentar", "Previsualizar Markdown", "Mostrar código Markdown"],
  ]) {
    hooks.locale = locale;
    const fixture = new FilePreviewFixture(true, "/demo/README.md");
    try {
      function press(label: string) {
        const button = descendants(fixture.tree).find(node => node.props.accessibilityLabel === label || node.type === "Pressable" &&
          descendants(node.props.children).some(child => child.props.children === label));
        assert.ok(button, label);
        (button.props.onPress as () => void)();
        fixture.render();
      }
      fixture.requests[0].reject(new Error("offline"));
      await fixture.settle();
      press(retry);
      fixture.requests[1].resolve({ ok: true, content: "# Project" });
      await fixture.settle();
      press(preview);
      assert.ok(descendants(fixture.tree).some(node => node.type === module.exports.MarkdownText));
      press(source);
      assert.ok(descendants(fixture.tree).some(node => node.type === module.exports.FileCodeBlock));
      assert.equal(fixture.requests.length, 2);
    } finally {
      fixture.dispose();
      hooks.locale = "en";
    }
  }
});

test("file tabs identify images first, load the shared bounded viewer and reuse its cached payload", async () => {
  for (const OS of ["ios", "android", "web"]) for (const compact of [true, false]) {
    hooks.platform.OS = OS;
    const fixture = new FilePreviewFixture(compact);
    try {
      assert.equal(fixture.requests.length, 1);
      assert.equal(fixture.requests[0].input.mode, "read");
      assert.equal(fixture.requests[0].input.imageMetadataOnly, true);
      fixture.requests[0].resolve({ ok: true, mimeType: "image/png", size: FILE_TRANSFER_CHUNK_BYTES + 1 });
      await fixture.settle();
      assert.equal(fixture.requests.length, 2);
      assert.equal(fixture.requests[1].input.mode, "image");
      assert.equal(fixture.requests[1].input.optimizeImage, true);
      assert.equal(fixture.requests[1].input.imageMaxBytes, compact || OS !== "web" ? COMPACT_IMAGE_VIEWER_MAX_BYTES : FILE_TRANSFER_CHUNK_BYTES);
      fixture.requests[1].resolve({ ok: true, mimeType: "image/jpeg", base64: "OPTIMIZED", fileVersion: "v1" });
      await fixture.settle();
      const zoom = descendants(fixture.fullTree).find(element => element.type === module.exports.ZoomableImage);
      assert.ok(zoom, "linked images use the same zoom component as the gallery");
      assert.equal(zoom.props.uri, "data:image/jpeg;base64,OPTIMIZED");
      fixture.props.target = { ...(fixture.props.target as object), requestId: "reopened" };
      fixture.render();
      assert.equal(fixture.requests.length, 3);
      fixture.requests[2].resolve({ ok: true, mimeType: "image/png", size: FILE_TRANSFER_CHUNK_BYTES + 1 });
      await fixture.settle();
      assert.equal(fixture.requests.length, 3, "reopening does not download the full preview again");
    } finally { fixture.dispose(); }
  }
  hooks.platform.OS = "web";
});

test("linked image errors retry the optimized preview and unmount ignores pending replies", async () => {
  hooks.platform.OS = "ios";
  const fixture = new FilePreviewFixture(true);
  try {
    fixture.requests[0].resolve({ ok: true, mimeType: "image/png" }); await fixture.settle();
    fixture.requests[1].reject(new Error("Connection lost")); await fixture.settle();
    assert.match(visibleText(fixture.fullTree), /Could not load the full image/);
    const retry = descendants(fixture.fullTree).find(element => element.props.accessibilityLabel === "Retry full image")!;
    (retry.props.onPress as () => void)(); fixture.render();
    assert.equal(fixture.requests[2].input.optimizeImage, true);
    assert.equal(fixture.requests[2].input.imageMaxBytes, COMPACT_IMAGE_VIEWER_MAX_BYTES);
    fixture.dispose();
    fixture.requests[2].resolve({ ok: true, mimeType: "image/jpeg", base64: "LATE" });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(fixture.fullScope?.dirty, false);
  } finally { fixture.dispose(); hooks.platform.OS = "web"; }
});

class ZoomFixture {
  scope = new HookScope();
  tree: unknown;
  navigation: number[] = [];
  props: Record<string, unknown> = { uri: "data:image/png;base64,IMAGE", label: "Screenshot", theme, onError: () => {}, onNavigate: (direction: number) => this.navigation.push(direction) };
  constructor() {
    this.render();
    this.call("onLayout", { nativeEvent: { layout: { width: 400, height: 300 } } });
  }
  render(): void { this.tree = this.scope.render(module.exports.ZoomableImage, this.props); }
  call(name: string, ...args: unknown[]): unknown {
    const element = descendants(this.tree).find((node) => typeof node.props[name] === "function");
    assert.ok(element, `Missing ${name}`);
    const result = (element.props[name] as (...args: unknown[]) => unknown)(...args);
    this.render();
    return result;
  }
  press(label: string): void {
    const node = descendants(this.tree).find((element) => element.props.accessibilityLabel === label)!;
    assert.ok(node && !node.props.disabled);
    (node.props.onPress as () => void)();
    this.render();
  }
  transform(): Array<{ translateX?: number; translateY?: number; scale?: number }> {
    return (descendants(this.tree).find((node) => (node.props.style as { pointerEvents?: string })?.pointerEvents === "none")!.props.style as { transform: Array<{ translateX?: number; translateY?: number; scale?: number }> }).transform;
  }
}
const touch = (...points: [number, number][]) => ({ nativeEvent: { touches: points.map(([locationX, locationY]) => ({ locationX, locationY })) } });

// Simulate the browser moving focus to the document when a control
// becomes disabled, or when changing photos replaces the zoom controls.
function focusGroup(tree: unknown, lower: string, higher: string) {
  const page = { body: {}, activeElement: {} };
  const button = (label: string) => {
    const el = descendants(tree).find(node => node.props.accessibilityLabel === label)!;
    const node = { focus() { page.activeElement = node; } };
    const ref = el.props.ref as { current: unknown } | undefined;
    if (ref) ref.current = node;
    return node;
  };
  const less = button(lower), more = button(higher), zoom = {};
  const root = tree as Element;
  const ref = root.props.ref as { current: unknown } | undefined;
  if (ref) ref.current = { ownerDocument: page, contains: (node: object) => [less, more, zoom].includes(node) };
  return { less, more, zoom, page };
}

test("gallery navigation restores lost focus at both ends without taking it from another control", () => {
  const gallery = new GalleryFixture();
  try {
    const { less, more, page } = focusGroup(gallery.tree, "Previous image", "Next image");
    const step = (name: string, after: object) => {
      const button = descendants(gallery.tree).find(node => node.props.accessibilityLabel === name)!;
      (button.props.onPress as () => void)();
      page.activeElement = after;
      gallery.render();
    };
    more.focus();
    step("Next image", more);
    assert.equal(page.activeElement, more);
    step("Next image", page.body);
    assert.equal(page.activeElement, less);
    step("Previous image", less);
    step("Previous image", page.body);
    assert.equal(page.activeElement, more);
    step("Next image", more);
    const other = {};
    step("Next image", other);
    assert.equal(page.activeElement, other);
  } finally { gallery.dispose(); }
});

test("arrow keys keep focus in the viewer when switching images replaces zoom buttons", () => {
  const gallery = new GalleryFixture();
  try {
    gallery.press("Enlarge image");
    const modal = descendants(gallery.tree).find(node => node.type === "SafeAreaView")!;
    const { more, zoom, page } = focusGroup(modal, "Previous image", "Next image");
    page.activeElement = zoom;
    for (const listener of keys) listener({ key: "ArrowRight", preventDefault() {} });
    page.activeElement = page.body;
    gallery.render();
    assert.equal(page.activeElement, more);
  } finally { gallery.dispose(); }
});

test("the keyboard can reverse zoom at either limit without losing focus", () => {
  const zoom = new ZoomFixture();
  try {
    const { less, more, page } = focusGroup(zoom.tree, "Zoom out", "Zoom in");
    for (const [label, from, to] of [["Zoom in", more, less], ["Zoom out", less, more]] as const) {
      from.focus();
      for (let i = 0; i < 3; i++) zoom.press(label);
      assert.equal(page.activeElement, from);
      const button = descendants(zoom.tree).find(node => node.props.accessibilityLabel === label)!;
      (button.props.onPress as () => void)();
      page.activeElement = page.body;
      zoom.render();
      assert.equal(page.activeElement, to);
    }
  } finally { zoom.scope.dispose(); }
});

test("zoom buttons follow visual order by keyboard and fit inside narrow side controls", () => {
  const fixture = new ZoomFixture();
  try {
    for (const width of [undefined, 76, 58]) {
      fixture.props.sideControlWidth = width;
      fixture.render();
      const buttons = descendants(fixture.tree).filter(el => el.type === "Pressable");
      assert.deepEqual(buttons.map(b => b.props.accessibilityLabel), width
        ? ["Zoom in", "Reset zoom", "Zoom out"] : ["Zoom out", "Reset zoom", "Zoom in"]);
      if (width) {
        const styles = buttons[1].props.style as Array<{ width: number }>;
        assert.ok(Object.assign({}, ...styles).width <= width);
      }
    }
  } finally { fixture.scope.dispose(); }
});

test("single-image file previews zoom and pan without a carousel navigation callback", () => {
  const fixture = new ZoomFixture();
  try {
    fixture.props = { ...fixture.props, onNavigate: undefined };
    fixture.render();
    fixture.call("onPanResponderGrant", touch([100, 100]));
    fixture.call("onPanResponderRelease", touch(), { dx: -80, dy: 0 });
    fixture.press("Zoom in");
    assert.match(visibleText(fixture.tree), /200%/);
    fixture.press("Reset zoom");
    assert.match(visibleText(fixture.tree), /100%/);
    assert.deepEqual(fixture.navigation, []);
  } finally { fixture.scope.dispose(); }
});

test("pinch owns the first finger at fit scale and responds as soon as the second finger moves", () => {
  const fixture = new ZoomFixture();
  try {
    const pinch = (): void => {
      // If an ancestor owns the first contact, responder negotiation for later
      // fingers starts at that ancestor and never reaches the image again.
      assert.equal(fixture.call("onStartShouldSetPanResponder", touch([150, 150])), true);
      fixture.call("onPanResponderGrant", touch([150, 150]));
      fixture.call("onPanResponderStart", touch([150, 150]));
      fixture.call("onPanResponderStart", touch([150, 150], [250, 150]));
      fixture.call("onPanResponderMove", touch([100, 150], [300, 150]));
      assert.match(visibleText(fixture.tree), /200%/);
      fixture.call("onPanResponderMove", touch([175, 150], [225, 150]));
      assert.match(visibleText(fixture.tree), /100%/);
      fixture.call("onPanResponderRelease", touch(), { dx: -900, dy: 0 });
      assert.deepEqual(fixture.navigation, []);
    };
    pinch();
    // Reacquire the gesture after pinching back to fit and after button reset.
    pinch();
    fixture.press("Zoom in");
    fixture.press("Reset zoom");
    pinch();
  } finally { fixture.scope.dispose(); }
});

test("pinch zoom anchors the midpoint, clamps scale and pan, and never changes images", () => {
  const fixture = new ZoomFixture();
  try {
    assert.equal(fixture.call("onStartShouldSetPanResponder", touch([150, 150], [250, 150])), true);
    fixture.call("onPanResponderGrant", touch([150, 150], [250, 150]));
    fixture.call("onPanResponderMove", touch([100, 150], [300, 150]));
    assert.match(visibleText(fixture.tree), /200%/);
    fixture.call("onPanResponderMove", touch([-1000, 150], [1400, 150]));
    assert.match(visibleText(fixture.tree), /500%/);
    fixture.call("onPanResponderMove", touch([100, 150]));
    fixture.call("onPanResponderMove", touch([10000, 10000]));
    assert.equal(fixture.transform()[0].translateX, 800);
    fixture.call("onPanResponderRelease", touch(), { dx: -900, dy: 0 });
    assert.deepEqual(fixture.navigation, []);
    fixture.press("Reset zoom");
    assert.match(visibleText(fixture.tree), /100%/);
    fixture.call("onPanResponderGrant", touch([150, 150], [250, 150]));
    fixture.call("onPanResponderMove", touch([195, 150], [205, 150]));
    fixture.call("onPanResponderRelease", touch(), { dx: -900, dy: 0 });
    assert.match(visibleText(fixture.tree), /100%/);
    assert.deepEqual(fixture.navigation, []);
  } finally { fixture.scope.dispose(); }
});

test("lifting one finger starts panning without losing its first movement or navigating", () => {
  const fixture = new ZoomFixture();
  try {
    fixture.call("onPanResponderGrant", touch([150, 150], [250, 150]));
    fixture.call("onPanResponderMove", touch([100, 150], [300, 150]));
    fixture.call("onPanResponderEnd", touch([300, 150]));
    fixture.call("onPanResponderMove", touch([350, 150]));
    assert.equal(fixture.transform()[0].translateX, 50);
    assert.match(visibleText(fixture.tree), /200%/);
    fixture.call("onPanResponderEnd", touch());
    fixture.call("onPanResponderRelease", touch(), { dx: -900, dy: 0 });
    assert.deepEqual(fixture.navigation, []);
  } finally { fixture.scope.dispose(); }
});

test("pinch reverses immediately after reaching either zoom limit without lifting fingers", () => {
  const fixture = new ZoomFixture();
  try {
    fixture.call("onPanResponderGrant", touch([150, 150], [250, 150]));
    fixture.call("onPanResponderMove", touch([100, 150], [300, 150]));
    fixture.call("onPanResponderMove", touch([190, 150], [210, 150]));
    assert.match(visibleText(fixture.tree), /100%/);
    fixture.call("onPanResponderMove", touch([180, 150], [220, 150]));
    assert.match(visibleText(fixture.tree), /200%/);
    fixture.call("onPanResponderMove", touch([-800, 150], [1200, 150]));
    assert.match(visibleText(fixture.tree), /500%/);
    fixture.call("onPanResponderMove", touch([-300, 150], [700, 150]));
    assert.match(visibleText(fixture.tree), /250%/);
    fixture.call("onPanResponderRelease", touch(), { dx: -900, dy: 0 });
    assert.deepEqual(fixture.navigation, []);
  } finally { fixture.scope.dispose(); }
});

test("zoom controls and dragging preserve carousel navigation only at fit scale", () => {
  const fixture = new ZoomFixture();
  try {
    fixture.press("Zoom in");
    fixture.call("onPanResponderGrant", touch([200, 150]));
    fixture.call("onPanResponderMove", touch([10000, -10000]));
    assert.equal(fixture.transform()[0].translateX, 200);
    assert.equal(fixture.transform()[1].translateY, -50);
    fixture.call("onPanResponderRelease", touch(), { dx: -900, dy: 0 });
    assert.deepEqual(fixture.navigation, []);
    fixture.press("Zoom out");
    assert.match(visibleText(fixture.tree), /100%/);
    fixture.call("onPanResponderGrant", touch([200, 150]));
    fixture.call("onPanResponderRelease", touch(), { dx: -80, dy: 4 });
    assert.deepEqual(fixture.navigation, [1]);
    fixture.press("Zoom in");
    fixture.call("onLayout", { nativeEvent: { layout: { width: 300, height: 400 } } });
    assert.match(visibleText(fixture.tree), /100%/);
    assert.equal(fixture.transform()[0].translateX, 0);
  } finally { fixture.scope.dispose(); }
});

test("an off-center pinch keeps the same image point under the fingers", () => {
  const fixture = new ZoomFixture();
  try {
    fixture.call("onPanResponderGrant", touch([100, 150], [200, 150]));
    fixture.call("onPanResponderMove", touch([50, 150], [250, 150]));
    assert.match(visibleText(fixture.tree), /200%/);
    assert.equal(fixture.transform()[0].translateX, 50);
    assert.equal(fixture.transform()[1].translateY, 0);
  } finally { fixture.scope.dispose(); }
});

test("Paseo content and code sizes drive text and measured virtual line offsets", () => {
  const scaled = { ...theme, fontSize: { base: 16, content: 22, code: 20, sm: 14 } };
  const rendered = render("Body", { theme: scaled });
  assert.ok(rendered.elements.some(element => (element.props.style as { fontSize?: number })?.fontSize === 22));
  const file = module.exports.FileCodeBlock({
    code: "first\nsecond\nthird", language: "ts", virtualized: true, compact: true, theme: scaled,
  }) as Element;
  const list = descendants((file.type as Component)(file.props)).find(element => element.props.getItemLayout)!;
  const layout = (list.props.getItemLayout as (data: null, index: number) => { length: number; offset: number })(null, 2);
  assert.ok(layout.length >= 24);
  assert.equal(layout.offset, layout.length * 2);
  const wrappedLine = (list.props.renderItem as (input: unknown) => Element)({ item: "first", index: 0 });
  const line = (wrappedLine.type as Component)(wrappedLine.props) as Element;
  assert.equal((line.props.style as { height: number }).height, layout.length);
  const text = descendants(line).find(element => Array.isArray(element.props.style) &&
    element.props.style.some(style => style?.fontSize === 20 && style?.lineHeight === layout.length));
  assert.ok(text);
});

test("bullet and numbered items in one paragraph have distinct anchors", () => {
  const anchors: number[] = [];
  render("- first\n- second\n1. third\n2. fourth", {
    listItemExtras: (index: number) => { anchors.push(index); return null; },
  });
  assert.deepEqual(anchors, [0, 1, 2, 3]);
});

test("nested details retain the draft on remount and refuse to hide its editor", () => {
  const text = "<details><summary>Outer</summary>\n> ## Heading\n</details>\n<details><summary>Other</summary>Body</details>";
  let blocked = 0;
  const props = { text, theme, compact: true, editingPath: [0, 0, 0], onBlocked: () => { blocked++; },
    targetExtras: (path: number[]) => path.length === 3 ? "Draft editor" : null };
  const result = render(text, props);
  assert.match(result.text, /Draft editor/);
  assert.doesNotMatch(result.text, /Body/);
  const scope = new HookScope();
  function outer(editingPath?: number[]) {
    const tree = module.exports.MarkdownText({ ...props, editingPath });
    const node = descendants(tree).find(el => (el.props.block as { summary?: string })?.summary === "Outer")!;
    const rendered = scope.render(node.type as Component, node.props);
    return descendants(rendered).find(el => el.props.accessibilityLabel === "Toggle Outer")!.props;
  }
  try {
    const press = (path?: number[]) => (outer(path).onPress as () => void)();
    press(props.editingPath);
    assert.equal(outer(props.editingPath)["aria-expanded"], true);
    assert.equal(blocked, 1);
    assert.equal(outer()["aria-expanded"], true);
    press([0]); // An editor on the summary itself is outside the disclosure.
    assert.equal(outer([0])["aria-expanded"], false);
    press();
    assert.equal(outer()["aria-expanded"], true);
  } finally { scope.dispose(); }
});

test("blank code lines occupy a selectable row before the next source line", () => {
  for (const [language, code] of [["markdown", "first\n\nlast"], ["diff", "+added\n\nlast"], ["go", "/*\n\nlast */"]]) {
    let selected = -1;
    const result = render("~~~" + language + "\n" + code + "\n~~~", {
      onCodeLinePress: (anchor: { lineIndex: number }) => { selected = anchor.lineIndex; },
    });
    const rows = result.elements.filter(el => el.type === "Pressable" && !el.props.accessibilityRole && el.props.onPress);
    const blank = descendants(rows[1]).find(el => el.type === "Text");
    assert.equal(blank?.props.children, " ", language);
    (rows[2].props.onPress as () => void)();
    assert.equal(selected, 2);
  }
});

test("folded sections preserve heading, list, code and image targets in the same paragraph", () => {
  const text = ["Intro", "## First", "- Apple", "- Berry", "```", "first()", "```",
    "## Second", "1. Pear", "```", "second()", "```", markdown[1]].join("\n");
  const plan = buildReadingPlan([text], new Map(), "mixed", text);
  assert.ok(plan);
  const [reading] = projectSections(plan, new Set([1]), new Map(), null);
  for (const OS of ["web", "ios", "android"]) {
    hooks.platform.OS = OS;
    const tapped: number[] = [], items: number[] = [], code: number[] = [], headings: number[] = [];
    const output = render(text, {
      reading, onToggleSection: (id: number) => tapped.push(id),
      onTargetPress: (target: { path: number[] }) => headings.push(target.path[0]),
      listItemExtras: (index: number) => { items.push(index); return null; },
      codeBlockExtras: (index: number) => { code.push(index); return null; },
    });
    assert.match(output.text, /Intro.*First.*Second.*Pear/);
    assert.doesNotMatch(output.text, /Apple|Berry|first\(\)/);
    assert.deepEqual(items, [2]);
    assert.deepEqual(code, [1]);
    assert.deepEqual(output.images, [urls[1]]);
    const press = (label: string) => {
      const el = output.elements.find(e => e.type === "Pressable" && e.props.accessibilityLabel === label);
      assert.ok(el, label);
      (el.props.onPress as (e: unknown) => void)({ nativeEvent: {}, stopPropagation() {} });
    };
    press("First");
    press("Comment on the heading Second");
    assert.deepEqual(tapped, [0]);
    assert.deepEqual(headings, [4]);
  }
  hooks.platform.OS = "web";
});

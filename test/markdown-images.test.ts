import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";

import { classifyLocalFileLink, type LocalFileTarget } from "../shared/markdown-parse.ts";
import { openFileTab } from "../client/file-tabs.ts";
import { buildReadingPlan, projectSections } from "../client/reading-sections.ts";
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
    export const Dimensions = { get: () => ({ height: 844 }) };
    export const StyleSheet = { hairlineWidth: 1, create: value => value };
    export const Linking = { openURL: () => {} };
  `,
  "@getpaseo/plugin": "export const defineRpc = v=>v, defineSettings=v=>v, defineSubscription=v=>v;",
  "@getpaseo/plugin/client": "export const openExternalUrl=url=>globalThis.open(url), useWorkspace=()=>null, useWorkspaceLayout=()=>null, useComposers=()=>[], useActionHandler=()=>{}, useActionScope=()=>null, useTabState=()=>[], defineTranslations=v=>v, useTranslation=({resources})=>({t:(key,args={})=>Object.entries(args).reduce((s,[k,v])=>s.replaceAll('{{'+k+'}}',String(v)),resources[__hooks.locale][key]??resources[__hooks.locale][key+(args.count===1?'_one':'_other')])}); export const useRpc = contract => __hooks.rpc(contract.name), usePaseo = () => __hooks.paseo, useAgent=()=>null, useSettings=()=>({status:\"ready\",values:{}});",
  "@getpaseo/plugin/client/ui": "export const ScrollView='ScrollView', Loading='Loading', SettingsRow='SettingsRow', SettingsSection='SettingsSection', SettingsSwitch='SettingsSwitch', Shortcut='Shortcut', Markdown='Markdown'; export const copyText = () => {}; export const Modal='Modal', HtmlFrame='HtmlFrame', Icon = 'Icon', TextInput = 'TextInput', useToast = () => __hooks.toast; export const FlatList = props => props.data.slice(0, props.initialNumToRender).map((item, index) => props.renderItem({ item, index }));",
};

const bundle = await build({
  stdin: {
    contents: 'export { FileCodeBlock, MarkdownText } from "./client/markdown"; export { ImageGallery } from "./client/image-gallery"; export { PanelFilePreview } from "./client/panel"; export { ZoomableImage } from "./client/image-zoom"; export { disposeImagePreviews } from "./client/image-preview-store";',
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
        contents: readFileSync(args.path, "utf8").replace("function PanelFilePreview(", "export function PanelFilePreview("), loader: "tsx",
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
const module = { exports: {} as { MarkdownText: Component; FileCodeBlock: Component; ImageGallery: Component; PanelFilePreview: Component; ZoomableImage: Component; disposeImagePreviews(): void } };
const openedUrls: string[] = [];
const keys = new Set<(event: Record<string, unknown>) => void>();
const hooks = {
  paseo: {},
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
  module, exports: module.exports, URL, Error, atob,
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

function render(text: string, props: Record<string, unknown> = {}) {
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
  visit(module.exports.MarkdownText({ text, theme, compact: false, ...props }));
  return { images, elements, text: parts.join("") };
}

const urls = ["one", "two", "three"].map((name) => `https://example.com/${name}.png`);
const markdown = urls.map((url) => `![Image](${url})`);

function followLinks(source: string, root: string | null = "/work") {
  const files: LocalFileTarget[] = [];
  const start = openedUrls.length;
  const output = render(source, {
    localFileResolver: (href: string) => classifyLocalFileLink(href, { workspaceRoot: root }),
    onLocalFilePress: (target: LocalFileTarget) => files.push({ ...target }),
  });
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

test("standalone filenames in code, compiler locations and paths with spaces keep their exact targets", () => {
  const result = followLinks("See `docs/mi informe.html`, main.ts:7, (main.ts(10,4)), " +
    "`src/Foo.swift(5,2-8,3)` and [here](example.cs:11:2). Open `src/plan de acción.md#L2-L5`.");
  assert.deepEqual(result.files.map(file => [file.path, file.lineStart, file.lineEnd]), [
    ["/work/docs/mi informe.html", undefined, undefined], ["/work/main.ts", 7, undefined],
    ["/work/main.ts", 10, undefined], ["/work/src/Foo.swift", 5, 8],
    ["/work/example.cs", 11, undefined], ["/work/src/plan de acción.md", 2, 5],
  ]);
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
      assert.equal(descendants(fixture.tree).some(element => element.props.accessibilityLabel === "Download original image"), OS === "web");
      fixture.props.resolveFile = () => null;
      fixture.render();
      assert.equal(descendants(fixture.tree).some(element => element.props.accessibilityLabel === "Download original image"), false);
    } finally { fixture.dispose(); }
  }
  hooks.platform.OS = "web";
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
      const toolbar = rows.find(row => Array.isArray(row.props.children) &&
        row.props.children.some(child => child?.props?.accessibilityLabel === "Enlarge image"));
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
    const full = descendants(this.tree).find(element => typeof element.type === "function" && element.type.name === "FullImage");
    if (!full) { this.fullScope?.dispose(); this.fullScope = undefined; }
    this.fullTree = full ? (this.fullScope ??= new HookScope()).render(full.type as Component, full.props) : null;
  }
  async settle(): Promise<void> { await new Promise(resolve => setImmediate(resolve)); this.render(); }
  dispose(): void { this.scope.dispose(); this.fullScope?.dispose(); module.exports.disposeImagePreviews(); }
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
      const frame = descendants(body.render(content.type as Component, content.props)).find(node => node.type === "HtmlFrame")!;
      assert.equal(frame.props.html, html);
      assert.equal(frame.props.fill, true);
      assert.equal(frame.props.csp, undefined);
      assert.equal(frame.props.onMessage, undefined);
      (open.find(node => node.type === "Modal")!.props.onOpenChange as (open: boolean) => void)(false);
      assert.ok(!read().some(node => node.type === "Modal"));
    } finally { scope.dispose(); body.dispose(); }
  }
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

test("binary and text previews offer exactly one download action on supported devices", async () => {
  for (const OS of ["web", "ios", "android"]) for (const binary of [true, false]) {
    hooks.platform.OS = OS;
    const fixture = new FilePreviewFixture(false, binary ? "/demo/archive.bin" : "/demo/doc.md");
    try {
      fixture.requests[0].resolve({ ok: true, binary, size: 12, content: binary ? undefined : "Sample" });
      await fixture.settle();
      const downloads = descendants(fixture.tree).filter(node => node.props.accessibilityLabel === "Download the file");
      assert.equal(downloads.length, OS === "web" ? 1 : 0, OS + (binary ? " binary" : " text"));
    } finally {
      fixture.dispose();
      hooks.platform.OS = "web";
    }
  }
});

test("compact preview actions stay together below the path with full touch targets", async () => {
  const fixture = new FilePreviewFixture(true, "/demo/a long directory name/README.md");
  try {
    fixture.requests[0].resolve({ ok: true, content: "# Project" });
    await fixture.settle();
    const toolbar = descendants(fixture.tree).find(node => node.type === "View" &&
      (node.props.style as { flexDirection?: string })?.flexDirection === "row" &&
      descendants(node.props.children).some(child => child.props.accessibilityLabel === "Preview rendered Markdown"));
    assert.ok(toolbar);
    const controls = descendants(toolbar.props.children);
    assert.ok(!controls.some(child => child.props.children === "/demo/a long directory name/README.md"));
    const buttons = controls.filter(child => child.type === "Pressable");
    assert.deepEqual(Array.from(buttons, child => child.props.accessibilityLabel),
      ["Preview rendered Markdown", "Open the file on the agent machine", "Download the file"]);
    for (const button of buttons) assert.ok((button.props.style as { minHeight: number }).minHeight >= 44);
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

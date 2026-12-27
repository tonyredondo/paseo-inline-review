/**
 * Pure syntax highlighting for fenced code blocks. No runtime imports, so it
 * is testable with plain Node and safe for both plugin runtimes. The design is
 * a small scanner over language families rather than a full grammar.
 */

export type CodeTokenType = "plain" | "keyword" | "string" | "comment" | "number" | "function" | "type" | "added" | "removed" | "meta" | "tag";
export type CodeToken = { type: CodeTokenType; text: string };

const C_TEMPLATE = 0;
const C_QUOTES = 1;
const C_DOUBLE = 2;
const HASH_QUOTES = 3;
const PYTHON = 4;
const POWERSHELL = 5;
const JSON_PROFILE = 6;
const SQL = 7;
const PHP = 8;
const INI = 9;
const DOCKERFILE = 10;
const HTML = 11;
const CSS = 12;

type Profile =
  | typeof C_TEMPLATE
  | typeof C_QUOTES
  | typeof C_DOUBLE
  | typeof HASH_QUOTES
  | typeof PYTHON
  | typeof POWERSHELL
  | typeof JSON_PROFILE
  | typeof SQL
  | typeof PHP
  | typeof INI
  | typeof DOCKERFILE
  | typeof HTML
  | typeof CSS;
type PackedFamily = readonly [keywords: string, builtins: string, profile: Profile];

/** Word lists stay packed until the first fenced block for that language. */
const PACKED_FAMILIES: Record<string, PackedFamily> = {
  js: [`abstract as async await break case catch class const constructor continue debugger default delete do else enum export extends false finally for from func function get go goto if implements import in instanceof interface internal is let lock mut namespace new null nullptr operator out override package private protected pub public readonly ref return sealed self set sizeof static struct super switch template this throw throws trait true try type typedef typeof union unsafe use using val var virtual void volatile where while with yield undefined NaN console`, "", C_TEMPLATE],
  go: [`package import func type struct interface map chan go defer select switch case default fallthrough for range if else return var const break continue goto nil true false string int int64 int32 int16 int8 uint uint64 uint32 uintptr byte rune float64 float32 complex64 complex128 bool error any`, `make len cap append copy new delete panic recover print println close min max clear`, C_TEMPLATE],
  cs: [`using namespace class struct interface record enum static public private protected internal readonly override virtual sealed abstract async await var new return if else switch case default for foreach while do break continue try catch finally throw null true false void bool string int long double float decimal object this base get set partial out ref is as where yield global file required init scoped nint nuint sbyte short ushort uint ulong nameof typeof sizeof checked unchecked lock params when event delegate explicit implicit unmanaged record`, `Console Math Environment Task List Dictionary HashSet Enumerable String Int32 Int64 Double Boolean Object Exception`, C_QUOTES],
  java: [`abstract assert boolean break byte case catch char class const continue default do double else enum extends final finally float for goto if implements import instanceof int interface long native new package private protected public return short static strictfp super switch synchronized this throw throws transient try void volatile while var record sealed yield permits true false null`, `String Integer Long Boolean Double Character Math System Objects Optional Arrays Collections List Map Set ArrayList HashMap HashSet`, C_QUOTES],
  c: [`#include #define #pragma #ifndef #endif #ifdef int char void long short unsigned signed float double struct union enum typedef static extern const volatile register return if else switch case default for while do break continue goto sizeof NULL`, "", C_QUOTES],
  cpp: [`#include #define #pragma class struct template typename namespace using public private protected virtual override inline constexpr static const auto new delete nullptr true false return if else switch case default for while do break continue try catch throw operator friend explicit enum union`, "", C_QUOTES],
  rust: [`fn let mut const static struct enum trait impl for in while loop if else match return break continue pub crate mod use as where unsafe async await move dyn ref self Self true false Some None Ok Err Vec String u8 u32 u64 usize i32 i64 isize f32 f64 bool char str`, "", C_DOUBLE],
  python: [`def class import from as return if elif else for while break continue pass with try except finally raise yield lambda global nonlocal assert del in is not and or True False None async await match case self print len range str int float bool list dict set tuple`, "", PYTHON],
  sh: [`if then elif else fi for while until do done case esac in function return export source local set unset shift trap exit echo cd printf read test eval exec`, "", HASH_QUOTES],
  ps: [`function param if elseif else switch foreach for while do until return throw try catch finally begin process end class enum break continue in true false null`, "", POWERSHELL],
  ruby: [`def end class module if elsif else unless while until for in do then return yield begin rescue ensure raise case when break next redo retry self nil true false and or not require puts print`, "", HASH_QUOTES],
  json: [`true false null`, "", JSON_PROFILE],
  yaml: [`true false null yes no on off`, "", HASH_QUOTES],
  sql: [`SELECT FROM WHERE INSERT INTO VALUES UPDATE SET DELETE JOIN LEFT RIGHT INNER OUTER ON GROUP BY ORDER HAVING LIMIT CREATE TABLE ALTER DROP AND OR NOT NULL AS DISTINCT UNION CASE WHEN THEN ELSE END PRIMARY KEY WITH RETURNING TRUE FALSE`, "", SQL],
  swift: [`associatedtype class deinit enum extension fileprivate func import init inout internal let open operator private protocol public rethrows static struct subscript typealias var break case continue default defer do else fallthrough for guard if in repeat return switch where while as catch is nil rethrows super self Self throw throws try await async true false some any`, `print String Int Double Bool Array Dictionary Set Optional`, C_DOUBLE],
  php: [`abstract and array as break callable case catch class clone const continue declare default do echo else elseif empty enddeclare endfor endforeach endif endswitch endwhile enum extends final finally fn for foreach function global if implements include include_once instanceof insteadof interface isset list match namespace new or print private protected public readonly require require_once return static switch throw trait try unset use var while xor yield true false null int string bool float array void mixed`, `strlen count array_map array_filter implode explode preg_match preg_replace sprintf printf json_encode json_decode var_dump print_r str_replace trim date time`, PHP],
  dart: [`abstract as assert async await break case catch class const continue covariant default deferred do dynamic else enum export extends extension external factory false final finally for get hide if implements import in interface is late library mixin new null on operator part required rethrow return sealed set show static super switch sync this throw true try typedef var void while with yield int double num bool String List Map Set Object`, `print main runApp setState build initState dispose`, C_QUOTES],
  toml: [`true false`, "", HASH_QUOTES],
  ini: [`true false`, "", INI],
  dockerfile: [`FROM AS RUN CMD LABEL MAINTAINER EXPOSE ENV ADD COPY ENTRYPOINT VOLUME USER WORKDIR ARG ONBUILD STOPSIGNAL HEALTHCHECK SHELL true false`, "", DOCKERFILE],
  html: ["", "", HTML],
  css: ["", "", CSS],
};

const ALIASES: Record<string, string> = {
  "javascript": "js",
  "jsx": "js",
  "mjs": "js",
  "node": "js",
  "typescript": "js",
  "tsx": "js",
  "ts": "js",
  "golang": "go",
  "c#": "cs",
  "csharp": "cs",
  "h": "c",
  "c++": "cpp",
  "cc": "cpp",
  "cxx": "cpp",
  "hpp": "cpp",
  "rs": "rust",
  "py": "python",
  "bash": "sh",
  "shell": "sh",
  "zsh": "sh",
  "console": "sh",
  "terminal": "sh",
  "shellsession": "sh",
  "jvm": "java",
  "kotlin": "java",
  "kt": "java",
  "scala": "java",
  "groovy": "java",
  "powershell": "ps",
  "pwsh": "ps",
  "ps1": "ps",
  "rb": "ruby",
  "jsonc": "json",
  "json5": "json",
  "yml": "yaml",
  "patch": "diff",
  "xml": "html",
  "svg": "html",
  "xhtml": "html",
  "vue": "html",
  "scss": "css",
  "less": "css",
  "flutter": "dart",
  "cfg": "ini",
  "conf": "ini",
  "properties": "ini",
  "docker": "dockerfile",
  "containerfile": "dockerfile",
};

export function normalizeLanguage(language: string): string {
  const key = language.trim().toLowerCase();
  const alias = ALIASES[key];
  return typeof alias === "string" ? alias : key;
}

type ScannerTemplate = {
  keywordSet: Set<string>;
  lineComments: string[];
  blockComments: [string, string][];
  stringDelims: string[];
  caseInsensitive: boolean;
  builtinSet: Set<string>;
  /** HTML mode: tag names, attributes and text need structural context. */
  isHtml?: boolean;
  /** CSS mode: brace depth separates selectors from properties. */
  isCss?: boolean;
};

const scannerTemplates = new Map<string, ScannerTemplate>();
let scannerTemplateBuilds = 0;

function words(packed: string): string[] {
  return packed.length > 0 ? packed.split(" ") : [];
}

function profile(kind: Profile): Pick<
  ScannerTemplate,
  "lineComments" | "blockComments" | "stringDelims" | "caseInsensitive"
> {
  switch (kind) {
    case C_TEMPLATE:
      return { lineComments: ["//"], blockComments: [["/*", "*/"]], stringDelims: ["\"", "'", "`"], caseInsensitive: false };
    case C_QUOTES:
      return { lineComments: ["//"], blockComments: [["/*", "*/"]], stringDelims: ["\"", "'"], caseInsensitive: false };
    case C_DOUBLE:
      return { lineComments: ["//"], blockComments: [["/*", "*/"]], stringDelims: ["\""], caseInsensitive: false };
    case HASH_QUOTES:
      return { lineComments: ["#"], blockComments: [], stringDelims: ["\"", "'"], caseInsensitive: false };
    case PYTHON:
      return { lineComments: ["#"], blockComments: [], stringDelims: ["\"\"\"", "'''", "\"", "'"], caseInsensitive: false };
    case POWERSHELL:
      return { lineComments: ["#"], blockComments: [["<#", "#>"]], stringDelims: ["\"", "'"], caseInsensitive: true };
    case JSON_PROFILE:
      return { lineComments: [], blockComments: [], stringDelims: ["\""], caseInsensitive: false };
    case SQL:
      return { lineComments: ["--"], blockComments: [["/*", "*/"]], stringDelims: [], caseInsensitive: true };
    case PHP:
      return { lineComments: ["//", "#"], blockComments: [["/*", "*/"]], stringDelims: ["\"", "'"], caseInsensitive: false };
    case INI:
      return { lineComments: ["#", ";"], blockComments: [], stringDelims: ["\""], caseInsensitive: false };
    case DOCKERFILE:
      return { lineComments: ["#"], blockComments: [], stringDelims: ["\""], caseInsensitive: false };
    case HTML:
      return { lineComments: [], blockComments: [["<!--", "-->"]], stringDelims: ["\"", "'"], caseInsensitive: false };
    case CSS:
      return { lineComments: [], blockComments: [["/*", "*/"]], stringDelims: ["\"", "'"], caseInsensitive: false };
  }
}

function scannerTemplate(language: string): ScannerTemplate | null {
  const cached = scannerTemplates.get(language);
  if (cached) return cached;
  const packed = PACKED_FAMILIES[language];
  if (!Array.isArray(packed)) return null;
  const config = profile(packed[2]);
  const normalize = (word: string): string => config.caseInsensitive ? word.toLowerCase() : word;
  const template: ScannerTemplate = {
    ...config,
    keywordSet: new Set(words(packed[0]).map(normalize)),
    builtinSet: new Set(words(packed[1]).map(normalize)),
    isHtml: language === "html",
    isCss: language === "css",
  };
  scannerTemplates.set(language, template);
  scannerTemplateBuilds += 1;
  return template;
}

export function syntaxScannerCacheDiagnostics(): {
  entries: number;
  builds: number;
  languages: string[];
} {
  return {
    entries: scannerTemplates.size,
    builds: scannerTemplateBuilds,
    languages: [...scannerTemplates.keys()],
  };
}

export function clearSyntaxScannerCache(): void {
  scannerTemplates.clear();
  scannerTemplateBuilds = 0;
}

/** Empty rows have zero tokens so the renderer reserves a full line for them. */
export function highlightCode(code: string, language: string): CodeToken[][] {
  const normalized = normalizeLanguage(language);
  if (normalized === "diff") {
    return code.split("\n").map((line) => {
      if (!line) return [];
      if (line.startsWith("+")) return [{ type: "added" as const, text: line }];
      if (line.startsWith("-")) return [{ type: "removed" as const, text: line }];
      if (line.startsWith("@@") || line.startsWith("**")) return [{ type: "meta" as const, text: line }];
      return [{ type: "plain" as const, text: line }];
    });
  }
  const template = scannerTemplate(normalized);
  if (!template) {
    return code.split("\n").map(line => line ? [{ type: "plain" as const, text: line }] : []);
  }
  // Match whole identifiers and numbers. Only punctuation that can open a
  // delimiter or change structure needs a visit. Keep the cursor local.
  const scan = template.isCss
    ? /[A-Za-z-][A-Za-z0-9-]*|\d[\d_.]*[a-zA-Z]*|["'/{}]/g
    : /[A-Za-z_#$][A-Za-z0-9_#$]*|\d[\d_.]*[a-zA-Z]*|["'`/;<>-]/g;
  const call = /\s*\(/y;
  const property = template.isHtml ? /\s*=/y : /\s*:/y;
  function follows(pattern: RegExp, start = scan.lastIndex) {
    // Sticky matching checks only this offset without slicing the whole tail.
    pattern.lastIndex = start;
    return pattern.test(code);
  }

  const lines: CodeToken[][] = [];
  let current: CodeToken[] = [];
  let inTag = false;
  let firstWordInTag = false;
  let braceDepth = 0;
  let plainStart = 0;
  let newline = code.indexOf("\n");

  function append(type: CodeTokenType, start: number, end: number) {
    if (start >= end) return;
    const text = code.slice(start, end);
    const previous = current[current.length - 1];
    if (previous?.type === type) previous.text += text;
    else current.push({ type, text });
  }

  // Token ranges are contiguous. Find each line break once, including
  // consecutive empty rows in a multiline comment or string.
  function push(type: CodeTokenType, start: number, end: number) {
    while (newline >= 0 && newline < end) {
      append(type, start, newline);
      lines.push(current);
      current = [];
      start = newline + 1;
      newline = code.indexOf("\n", start);
    }
    append(type, start, end);
  }

  function mark(type: CodeTokenType, start: number, end = scan.lastIndex) {
    push("plain", plainStart, start);
    push(type, start, end);
    plainStart = scan.lastIndex = end;
  }

  for (let match; (match = scan.exec(code));) {
    const word = match[0];
    const ch = word[0];
    const start = match.index;
    if (ch === '"' || ch === "'" || ch === "`") {
      const delim = template.stringDelims.find(d => code.startsWith(d, start));
      if (!delim) continue;
      let j = start + delim.length;
      while (j < code.length && !code.startsWith(delim, j)) {
        j += code[j] === "\\" ? 2 : 1;
      }
      const end = Math.min(code.length, j + delim.length);
      const key = normalized === "json" && follows(property, end);
      mark(key ? "type" : "string", start, end);
      continue;
    }
    if (ch === "/" || ch === "<" || ch === "#" || ch === "-" || ch === ";") {
      const block = template.blockComments.find(([open]) => code.startsWith(open, start));
      if (block) {
        const end = code.indexOf(block[1], start);
        mark("comment", start, end < 0 ? code.length : end + block[1].length);
        continue;
      }
      if (template.lineComments.some(prefix => code.startsWith(prefix, start))) {
        const end = code.indexOf("\n", start);
        mark("comment", start, end < 0 ? code.length : end);
        continue;
      }
    }
    if (ch >= "0" && ch <= "9") {
      mark("number", start);
    } else if (template.isHtml) {
      if (ch === "<") {
        if (code[start + 1] === "!") {
          const end = code.indexOf(">", start);
          mark("meta", start, end < 0 ? code.length : end + 1);
        } else {
          inTag = firstWordInTag = true;
        }
      } else if (ch === ">") {
        inTag = false;
      } else if (inTag && /[A-Za-z_#$]/.test(ch)) {
        if (firstWordInTag) {
          mark("tag", start);
          firstWordInTag = false;
        } else if (follows(property)) mark("type", start);
      }
    } else if (template.isCss) {
      if (ch === "{") braceDepth++;
      else if (ch === "}") braceDepth = Math.max(0, braceDepth - 1);
      else if (ch !== "/") {
        if (follows(property)) mark("function", start);
        else if (!braceDepth) mark("type", start);
      }
    } else if (ch === "-" && (normalized === "sh" || normalized === "ps")) {
      const flag = /^-{1,2}[A-Za-z][\w-]*/.exec(code.slice(start));
      if (flag) mark("meta", start, start + flag[0].length);
    } else if (/[A-Za-z_#$]/.test(ch)) {
      const probe = template.caseInsensitive ? word.toLowerCase() : word;
      if (template.keywordSet.has(probe)) mark("keyword", start);
      else if (template.builtinSet.has(probe) || follows(call)) mark("function", start);
      else if (ch === "$") mark("keyword", start);
      else if (ch >= "A" && ch <= "Z") mark(/^[A-Z][A-Z0-9_]{2,}$/.test(word) ? "number" : "type", start);
    }
  }
  push("plain", plainStart, code.length);
  lines.push(current);
  return lines;
}

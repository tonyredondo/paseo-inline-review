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

// Bit flags can overlap. For example, '#' starts a comment in Python but
// is an identifier character inside a word. CSS has different word boundaries.
const LETTER = 1;
const DIGIT = 2;
const IDENTIFIER = 4;
const NUMBER_PART = 8;
const QUOTE = 16;
const COMMENT = 32;
const STRUCTURE = 64;
const WORD_START = LETTER | IDENTIFIER;
const WORD_CHAR = WORD_START | DIGIT;
const NUMERIC = DIGIT | NUMBER_PART;
const MULTILINE = COMMENT | QUOTE | STRUCTURE;

function characterKinds(config: ReturnType<typeof profile>, language: string): Uint8Array {
  const kinds = new Uint8Array(128);
  function mark(chars: string, flag: number) {
    for (const ch of chars) kinds[ch.charCodeAt(0)] |= flag;
  }
  mark("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ", LETTER);
  mark("0123456789", DIGIT);
  mark("._", NUMBER_PART);
  mark(language === "css" ? "-" : "_#$", IDENTIFIER);
  for (const delim of config.stringDelims) mark(delim[0], QUOTE);
  for (const prefix of config.lineComments) mark(prefix[0], COMMENT);
  for (const [open] of config.blockComments) mark(open[0], COMMENT);
  if (language === "html") mark("<>", STRUCTURE);
  if (language === "css") mark("{}", STRUCTURE);
  if (language === "ps" || language === "sh") mark("-", STRUCTURE);
  return kinds;
}

type Word = { readonly value: string; readonly type: "keyword" | "function" };

// Most identifiers are user-defined. Narrow the dictionary by length and
// the two ASCII end characters, then verify every character in place.
function wordKey(text: string, start: number, end: number): number {
  return ((end - start) * 128 + text.charCodeAt(start)) * 128 + text.charCodeAt(end - 1);
}

type ScannerTemplate = {
  kinds: Readonly<Uint8Array>;
  dictionary: ReadonlyMap<number, readonly Word[]>;
  lineComments: string[];
  blockComments: [string, string][];
  stringDelims: string[];
  caseInsensitive: boolean;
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
  const dictionary = new Map<number, Word[]>();
  function insert(value: string, type: Word["type"]) {
    if (config.caseInsensitive) value = value.toLowerCase();
    const key = wordKey(value, 0, value.length);
    const bucket = dictionary.get(key);
    if (bucket) bucket.push({ value, type });
    else dictionary.set(key, [{ value, type }]);
  }
  // The first exact match wins, including words found in both lists.
  for (const word of words(packed[0])) insert(word, "keyword");
  for (const word of words(packed[1])) insert(word, "function");
  const template: ScannerTemplate = {
    ...config,
    dictionary,
    kinds: characterKinds(config, language),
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
  return tokenize(template, code, normalized);
}

function lookup(dictionary: ScannerTemplate["dictionary"], text: string, start: number, end: number) {
  const bucket = dictionary.get(wordKey(text, start, end));
  if (bucket) {
    for (let i = 0; i < bucket.length; i++) {
      if (text.startsWith(bucket[i].value, start)) return bucket[i];
    }
  }
}

function follows(code: string, offset: number, expected: string): boolean {
  const target = expected.charCodeAt(0);
  while (offset < code.length) {
    const ch = code.charCodeAt(offset++);
    if (ch === target) return true;
    if (ch === 32 || (ch >= 9 && ch <= 13)) continue;
    if (ch < 128 || !/\s/.test(code[offset - 1])) return false;
  }
  return false;
}

function endOfComment(template: ScannerTemplate, code: string, start: number): number {
  for (const [open, close] of template.blockComments) {
    if (!code.startsWith(open, start)) continue;
    const end = code.indexOf(close, start);
    return end < 0 ? code.length : end + close.length;
  }
  for (const prefix of template.lineComments) {
    if (!code.startsWith(prefix, start)) continue;
    const end = code.indexOf("\n", start);
    return end < 0 ? code.length : end;
  }
  return -1;
}

function endOfString(template: ScannerTemplate, code: string, start: number): number {
  for (const delim of template.stringDelims) {
    if (!code.startsWith(delim, start)) continue;
    // An odd run of backslashes escapes just the first quote. Resume one
    // character later because triple-quoted strings may overlap there.
    let end = code.indexOf(delim, start + delim.length);
    while (end !== -1) {
      let before = end;
      while (code[before - 1] === "\\") before--;
      if ((end - before) % 2 === 0) return end + delim.length;
      end = code.indexOf(delim, end + 1);
    }
    return code.length;
  }
  return -1;
}

function runEnd(kinds: ScannerTemplate["kinds"], code: string, offset: number, mask: number): number {
  while (offset < code.length && (kinds[code.charCodeAt(offset)] & mask)) offset++;
  return offset;
}

function tokenize(template: ScannerTemplate, code: string, language: string): CodeToken[][] {
  const { kinds, dictionary } = template;
  const lines: CodeToken[][] = [];
  let row: CodeToken[] = [];
  let inTag = false;
  let firstWordInTag = false;
  let braceDepth = 0;
  let plain = 0;
  let offset = 0;

  // Defer plain text until a colored token or a newline ends its run.
  // Only ASCII characters can start tokens. Keep all other text verbatim.
  while (offset < code.length) {
    const start = offset;
    const ch = code.charCodeAt(offset++);
    if (ch <= 32) {
      if (ch === 32 && code.charCodeAt(offset) === 32) {
        while (offset < code.length && code.charCodeAt(offset) === 32) offset++;
      } else if (ch === 10) {
        if (plain < start) row.push({ type: "plain", text: code.slice(plain, start) });
        lines.push(row);
        row = [];
        plain = offset;
      }
      continue;
    }
    const kind = kinds[ch];
    if (!kind) continue;
    let type: CodeTokenType | undefined;
    let word: string | undefined;
    const commentEnd = kind & COMMENT ? endOfComment(template, code, start) : -1;
    if (commentEnd >= 0) {
      offset = commentEnd;
      type = "comment";
    } else if (kind === DIGIT) {
      offset = runEnd(kinds, code, offset, NUMERIC);
      offset = runEnd(kinds, code, offset, LETTER);
      type = "number";
    } else if (kind & WORD_START) {
      offset = runEnd(kinds, code, offset, WORD_CHAR);
      if (template.isHtml) {
        if (!inTag) continue;
        if (firstWordInTag) {
          type = "tag";
          firstWordInTag = false;
        } else if (follows(code, offset, "=")) type = "type";
      } else if (template.isCss) {
        if (follows(code, offset, ":")) type = "function";
        else if (!braceDepth) type = "type";
      } else {
        const match = template.caseInsensitive
          ? lookup(dictionary, code.slice(start, offset).toLowerCase(), 0, offset - start)
          : lookup(dictionary, code, start, offset);
        if (match) {
          type = match.type;
          if (!template.caseInsensitive) word = match.value;
        } else {
          if (follows(code, offset, "(")) type = "function";
          else if (code[start] === "$") type = "keyword";
          else if (ch >= 65 && ch <= 90) type = /^[A-Z][A-Z0-9_]{2,}$/.test(code.slice(start, offset)) ? "number" : "type";
        }
      }
    } else if (kind & QUOTE) {
      const end = endOfString(template, code, start);
      if (end < 0) continue;
      offset = end;
      type = language === "json" && follows(code, offset, ":") ? "type" : "string";
    } else if (template.isHtml) {
      if (code[start] === "<") {
        if (code[start + 1] === "!") {
          const end = code.indexOf(">", start);
          offset = end < 0 ? code.length : end + 1;
          type = "meta";
        } else inTag = firstWordInTag = true;
      } else if (code[start] === ">") inTag = false;
    } else if (template.isCss) {
      if (code[start] === "{") braceDepth++;
      else if (code[start] === "}") braceDepth = Math.max(0, braceDepth - 1);
    } else if (kind & STRUCTURE) {
      const flag = /^-{1,2}[A-Za-z][\w-]*/.exec(code.slice(start));
      if (flag) {
        offset = start + flag[0].length;
        type = "meta";
      }
    }

    if (!type) continue;
    const text = word ?? code.slice(start, offset);
    if (plain < start) row.push({ type: "plain", text: code.slice(plain, start) });
    const adjacent = plain === start && row.length && row[row.length - 1].type === type;
    if (kind & MULTILINE && text.includes("\n")) {
      const parts = text.split("\n");
      if (adjacent) row[row.length - 1].text += parts[0];
      else row.push({ type, text: parts[0] });
      lines.push(row);
      for (let i = 1; i < parts.length - 1; i++) {
        lines.push(parts[i] ? [{ type, text: parts[i] }] : []);
      }
      const last = parts[parts.length - 1];
      row = last ? [{ type, text: last }] : [];
    } else if (adjacent) {
      row[row.length - 1].text += text;
    } else {
      row.push({ type, text });
    }
    plain = offset;
  }
  if (plain < code.length) row.push({ type: "plain", text: code.slice(plain) });
  lines.push(row);
  return lines;
}

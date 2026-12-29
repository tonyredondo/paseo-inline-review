import { readableInk, withAlpha } from "./colors";
import { useReviewTranslation } from "./translations";
import { createBlockScanner, extractRefDefs, parseInline, type Block, type InlineToken, type LocalFileResolver, type LocalFileTarget } from "../shared/markdown-parse";
import type { PluginTheme } from "@getpaseo/plugin";
import { Fragment, useLayoutEffect, useMemo, useState, type ReactNode } from "react";
import { Platform, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { MarkdownSpan } from "./markdown-span";
import {
  createCodeLineAnchor,
  listItemText,
  blockReviewTarget,
  tableCellReviewTarget,
  imageReviewTarget,
  type ReviewTarget,
  type CodeLineAnchor,
} from "../shared/review";
import { highlightCode, type CodeToken } from "../shared/syntax";
import { FlatList, Icon } from "@getpaseo/plugin/client/ui";
import { useDisclosureHeader } from "./web";
import { useCopy } from "./use-copy";
import { openExternalUrl } from "@getpaseo/plugin/client";
import { linkRuns, linkTarget } from "./link-targets";
import { HtmlPreviewButton, isHtmlDocument } from "./html-preview";
import { compileMarkdown, type CompiledMarkdown } from "./markdown-compile";
import { iosWordBreaks, singleLineTokens } from "./markdown-line";
import { ReadingHeading } from "./reading";
import type { ReadingRow } from "./reading-sections";
import { codeHighlightWindow } from "../shared/code-window";
import { ImageGallery, type GalleryImage } from "./image-gallery";
import type { TimelineGallery } from "./timeline-gallery";
import { isReviewTargetAtPath } from "../shared/review-target";

type MarkdownReviewProps = {
  streaming?: boolean;
  onTargetPress?: (target: ReviewTarget, event?: unknown, explicit?: boolean) => void;
  targetExtras?: (path: number[]) => ReactNode;
  imageNotes?: (path: number[], offset: number) => { activeImage?: number; notes?: ReadonlySet<number> };
  blockPath?: number[];
  editingPath?: readonly number[];
  onBlocked?(): void;
  annotatedTargets?: readonly ReviewTarget[];
};

// The host Markdown component renders read-only text. Review targets need
// precise block, code-line and table-cell handlers on the parsed source.

/** Code blocks longer than this collapse behind a "Show more" control. */
const CODE_COLLAPSE_LINES = 40;

/** Web-only pointer affordance; the native Pressable keeps its normal style. */
const WEB_COPY_BUTTON_STYLE = Platform.OS === "web"
  ? ({ cursor: "pointer", userSelect: "none" } as object)
  : undefined;

/** Keep browser selection ranges limited to code, never gutters or controls. */
const WEB_NONSELECTABLE_STYLE = Platform.OS === "web"
  ? ({ userSelect: "none", WebkitUserSelect: "none" } as object)
  : undefined;

/** Line-highlight band over the black code background (gutter included). */
const HIGHLIGHT_ALPHA = 0.38;

function breakLongWords(text: string): string {
  return Platform.OS === "ios" ? iosWordBreaks(text) : text;
}

async function openLink(url: string): Promise<void> {
  try {
    await openExternalUrl(url);
  } catch {
    console.warn("inline-review: could not open external link");
  }
}

function linkAction(target: string | LocalFileTarget | null, onFile?: (file: LocalFileTarget) => void) {
  if (typeof target === "string") return () => void openLink(target);
  return target && onFile ? () => onFile(target) : undefined;
}

function monospaceFont(): { fontFamily?: string } {
  if (Platform.OS === "ios") return { fontFamily: "Menlo" };
  if (Platform.OS === "android") return { fontFamily: "monospace" };
  // Web (desktop + browser): pass a CSS stack through react-native-web.
  return { fontFamily: "ui-monospace, 'SF Mono', Menlo, Consolas, 'Liberation Mono', monospace" };
}

/** Keep peer reports inline. Never lift images, mount HTML or linkify code blocks here. */
export function InlineReport({ children, theme, compact, localFileResolver, onLocalFilePress }: {
  children: string;
  theme: PluginTheme;
  compact: boolean;
  localFileResolver?: LocalFileResolver;
  onLocalFilePress?: (file: LocalFileTarget) => void;
}) {
  const styles = markdownStyles(theme, compact);
  const refs = useMemo(() => children.includes("]:") ? extractRefDefs(children) : undefined, [children]);
  const scanner = createBlockScanner();
  return <>{children.split("\n").map((line, index) => {
    const literal = scanner.inside;
    scanner.read(line);
    return <Fragment key={index}>{index > 0 && "\n"}{literal || scanner.inside ? line :
      <InlineRun tokens={parseInline(line, refs)} theme={theme} styles={styles}
        localFileResolver={localFileResolver} onLocalFilePress={onLocalFilePress} />}</Fragment>;
  })}</>;
}

type InlineProps = {
  tokens: InlineToken[];
  label?: boolean;
  theme: PluginTheme;
  styles: ReturnType<typeof markdownStyles>;
  refs?: Map<string, string>;
  /** Native: each word becomes its own selectable Text (word-level selection). */
  selectable?: boolean;
  localFileResolver?: LocalFileResolver;
  /** Pressed a local file link: (path, lineStart?, lineEnd?). */
  onLocalFilePress?: (target: LocalFileTarget) => void;
};

/** A plain review paragraph is already a text press target. It needs no
 * block containers, separate press responder or comment layout. */
export function renderReviewLine(props: Omit<InlineProps, "styles">, compact: boolean, press: (event: unknown) => void,
  anchor?: (view: Text | null) => void) {
  const styles = markdownStyles(props.theme, compact);
  return <Text ref={anchor} style={styles.reviewLine} selectable={props.selectable} onPress={press}
    {...(Platform.OS === "web" && { tabIndex: 0 })}>
    {renderInline({ ...props, styles })}
  </Text>;
}

function InlineRun(props: InlineProps) {
  return renderInline(props);
}

function renderInline({
  tokens,
  theme,
  styles,
  refs,
  selectable,
  localFileResolver,
  onLocalFilePress,
  label = false,
}: InlineProps): ReactNode {
  const runs = label ? tokens : linkRuns(tokens, onLocalFilePress && localFileResolver);
  if (!selectable && runs.length === 1 && runs[0].type === "text") return breakLongWords(runs[0].text);
  return (
    <>
      {runs.map((token, index) => {
        switch (token.type) {
          case "bold":
            return (
              <MarkdownSpan key={index} style={{ color: theme.colors.foreground, fontWeight: "700" }} selectable={selectable}>
                {token.tokens ? <InlineRun tokens={token.tokens} label={label} theme={theme} styles={styles} refs={refs} selectable={selectable} localFileResolver={localFileResolver} onLocalFilePress={onLocalFilePress} /> : breakLongWords(token.text)}
              </MarkdownSpan>
            );
          case "italic":
            return (
              <MarkdownSpan key={index} style={{ color: theme.colors.foreground, fontStyle: "italic" }} selectable={selectable}>
                {token.tokens ? <InlineRun tokens={token.tokens} label={label} theme={theme} styles={styles} refs={refs} selectable={selectable} localFileResolver={localFileResolver} onLocalFilePress={onLocalFilePress} /> : breakLongWords(token.text)}
              </MarkdownSpan>
            );
          case "strike":
            return (
              <MarkdownSpan
                key={index}
                style={{ color: theme.colors.foreground, textDecorationLine: "line-through" }}
                selectable={selectable}
              >
                {token.tokens ? <InlineRun tokens={token.tokens} label={label} theme={theme} styles={styles} refs={refs} selectable={selectable} localFileResolver={localFileResolver} onLocalFilePress={onLocalFilePress} /> : breakLongWords(token.text)}
              </MarkdownSpan>
            );
          case "code":
            return (
              <MarkdownSpan
                key={index}
                style={{
                  color: styles.accentText,
                  backgroundColor: theme.colors.surface2,
                  fontSize: styles.codeFontSize,
                  paddingHorizontal: 5,
                  paddingVertical: 2,
                  borderRadius: 6,
                  ...monospaceFont(),
                }}
                selectable={selectable}
              >
                {breakLongWords(token.text)}
              </MarkdownSpan>
            );
          case "image": {
            // Text-only contexts keep an alt label. Paragraphs lift images out
            // of Text so their native preview cards can render as siblings.
            const image = (
              <MarkdownSpan key={index} style={{ color: theme.colors.foregroundMuted }} selectable={selectable}>
                {`[${token.alt}]`}
              </MarkdownSpan>
            );
            if (label || !token.linkUrl) return image;
            const action = linkAction(linkTarget(token.linkUrl, localFileResolver), onLocalFilePress);
            if (!action) return image;
            return (
              <MarkdownSpan
                key={index}
                style={{ color: styles.accentText, textDecorationLine: "underline" }}
                accessibilityRole="link"
                onPress={action}
              >
                {image}
              </MarkdownSpan>
            );
          }
          case "footnoteRef":
            return (
              <MarkdownSpan
                key={index}
                style={{ color: styles.accentText, fontSize: styles.codeFontSize - 1, fontWeight: "600" }}
                selectable={selectable}
              >
                {`[^${token.label}]`}
              </MarkdownSpan>
            );
          case "link": {
            // Link text parses recursively: bold/code inside a link renders
            // styled inside the link instead of showing raw markdown.
            if (!("destination" in token)) return <Fragment key={index}>{breakLongWords(token.text)}</Fragment>;
            const nested = token.tokens ? (
              <InlineRun
                label
                tokens={token.tokens}
                theme={theme}
                styles={styles}
                refs={refs}
                selectable={selectable}
                localFileResolver={localFileResolver}
                onLocalFilePress={onLocalFilePress}
              />
            ) : (
              breakLongWords(token.text)
            );
            return (
              <MarkdownSpan
                key={index}
                style={{ color: styles.accentText, textDecorationLine: "underline" }}
                accessibilityRole="link"
                onPress={linkAction(token.destination, onLocalFilePress)}
              >
                {nested}
              </MarkdownSpan>
            );
          }
          case "break":
            return <Text key={index}>{"\n"}</Text>;
          case "text":
          default: {
            const broken = breakLongWords(token.text);
            if (!selectable) return <Fragment key={index}>{broken}</Fragment>;
            // Word-level selectable fragments: long-press selects the touched
            // word instead of the whole paragraph.
            return (
              <Fragment key={index}>
                {broken.split(/(\s+)/).map((piece, pieceIndex) =>
                  piece.length > 0 ? (
                    <MarkdownSpan key={pieceIndex} selectable>
                      {piece}
                    </MarkdownSpan>
                  ) : null,
                )}
              </Fragment>
            );
          }
        }
      })}
    </>
  );
}


/** Collapsible <details> section: tap the summary row to expand. */
function DetailsView({
  block,
  theme,
  compact,
  refs,
  selectable,
  localFileResolver,
  onLocalFilePress,
  onComment,
  reviewProps,
}: {
  block: Extract<Block, { kind: "details" }>;
  theme: PluginTheme;
  compact: boolean;
  refs?: Map<string, string>;
  selectable?: boolean;
  localFileResolver?: LocalFileResolver;
  onLocalFilePress?: (target: LocalFileTarget) => void;
  onComment?: () => void;
  reviewProps?: MarkdownReviewProps;
}) {
  const t = useReviewTranslation();
  const { blockPath, editingPath } = reviewProps ?? {};
  // The summary's own editor sits outside the body. Only a descendant
  // needs this disclosure open, including after a reading-mode change.
  const editing = !!(blockPath && editingPath && editingPath.length > blockPath.length &&
    blockPath.every((index, depth) => index === editingPath[depth]));
  const [open, setOpen] = useState(editing);
  const [focused, setFocused] = useState(false);
  useLayoutEffect(() => { if (editing) setOpen(true); }, [editing]);
  const { header, toggle } = useDisclosureHeader(open, setOpen);
  return (
    <View
      style={{
        borderColor: focused ? theme.colors.accent : theme.colors.border,
        borderWidth: 1,
        borderRadius: 8,
        backgroundColor: theme.colors.surface2,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center" }}><Pressable
        ref={header}
        accessibilityRole="button"
        aria-expanded={open}
        accessibilityLabel={t("toggleDetails", { label: block.summary || t("details") })}
        onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
        onPress={() => {
          if (editing) reviewProps?.onBlocked?.();
          else toggle();
        }}
        style={{ flex: 1, flexDirection: "row", alignItems: "center", minHeight: 44, paddingHorizontal: 10, paddingVertical: 8, gap: 6 }}
      >
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{open ? "▼" : "▶"}</Text>
        <MarkdownSpan style={{ color: theme.colors.foreground, fontWeight: "700", flex: 1, fontSize: theme.fontSize?.content ?? (compact ? 13 : 14) }}>
          {block.summary || t("details")}
        </MarkdownSpan>
      </Pressable>
      {onComment ? <Pressable accessibilityRole="button" accessibilityLabel={t("commentDetails")} onPress={onComment} style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}><Icon name="MessageSquare" size={16} color={theme.colors.foregroundMuted} /></Pressable> : null}</View>
      {open ? (
        <View style={{ paddingHorizontal: 10, paddingBottom: 8 }}>
          <MarkdownText
            text={block.lines.join("\n")}
            theme={theme}
            compact={compact}
            refs={refs}
            selectable={selectable}
            localFileResolver={localFileResolver}
            onLocalFilePress={onLocalFilePress}
            {...reviewProps}
          />
        </View>
      ) : null}
    </View>
  );
}

/** Self-contained code block for out-of-module callers (file preview sheet). */
export function FileCodeBlock({
  code,
  language,
  theme,
  compact,
  virtualized,
  highlightStart,
  highlightEnd,
}: {
  code: string;
  language: string;
  theme: PluginTheme;
  compact: boolean;
  /** File-preview mode: render only visible lines and highlight them lazily. */
  virtualized?: boolean;
  /** 1-based line range to highlight (from the file link's line suffix). */
  highlightStart?: number;
  highlightEnd?: number;
}): ReactNode {
  const styles = markdownStyles(theme, compact);
  if (virtualized) {
    return (
      <VirtualizedFileCodeBlock
        code={code}
        language={language}
        theme={theme}
        styles={styles}
        initialLine={highlightStart}
        highlightStart={highlightStart}
        highlightEnd={highlightEnd}
      />
    );
  }
  return (
    <CodeBlockView
      code={code}
      language={language}
      theme={theme}
      styles={styles}
      highlightStart={highlightStart}
      highlightEnd={highlightEnd}
    />
  );
}

const MAX_HIGHLIGHTED_LINE_LENGTH = 20_000;
const darkPalette = {
  plain: "#d7dce3",
  keyword: "#c678dd",
  string: "#98c379",
  comment: "#7f848e",
  number: "#d19a66",
  function: "#61afef",
  type: "#e5c07b",
  added: "#3fb950",
  removed: "#f85149",
  meta: "#c8b3ff",
  tag: "#e06c75",
};

function VirtualizedCodeLine({
  line,
  lineIndex,
  language,
  theme,
  styles,
  highlighted,
}: {
  line: string;
  lineIndex: number;
  language: string;
  theme: PluginTheme;
  styles: ReturnType<typeof markdownStyles>;
  highlighted: boolean;
}) {
  const tokens = useMemo<CodeToken[]>(() => {
    if (line.length > MAX_HIGHLIGHTED_LINE_LENGTH) return [{ type: "plain", text: line }];
    return highlightCode(line, language)[0] ?? [];
  }, [line, language]);
  const mono = monospaceFont();
  return (
    <View
      style={{
        height: styles.codeLineHeight,
        flexDirection: "row",
        backgroundColor: highlighted ? withAlpha(theme.colors.accent, HIGHLIGHT_ALPHA) : "transparent",
      }}
    >
      <Text
        selectable={false}
        style={[
          mono,
          WEB_NONSELECTABLE_STYLE,
          {
            width: Math.max(64, String(lineIndex + 1).length * styles.codeFontSize * 0.68 + 16),
            paddingRight: 10,
            color: "#88929e",
            borderRightWidth: StyleSheet.hairlineWidth,
            borderRightColor: "rgba(139,148,158,0.25)",
            fontSize: styles.codeFontSize,
            lineHeight: styles.codeLineHeight,
            textAlign: "right",
          },
        ]}
      >
        {lineIndex + 1}
      </Text>
      <Text
        numberOfLines={1}
        style={[
          mono,
          {
            color: darkPalette.plain,
            fontSize: styles.codeFontSize,
            lineHeight: styles.codeLineHeight,
            paddingLeft: 10,
          },
          Platform.OS === "web" ? ({ whiteSpace: "pre" } as object) : null,
        ]}
      >
        {tokens.length === 0
          ? " "
          : tokens.map((token, tokenIndex) => (
              <Text
                key={tokenIndex}
                style={[mono, { color: darkPalette[token.type] }]}
              >
                {token.text}
              </Text>
            ))}
      </Text>
    </View>
  );
}

function CopyCode({ code, styles }: { code: string; styles: ReturnType<typeof markdownStyles> }) {
  const { copied, copy } = useCopy(code, 2_000);
  const t = useReviewTranslation();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t(copied ? "copied" : "copyCode")}
      accessibilityLiveRegion="polite"
      pointerEvents="box-only"
      hitSlop={6}
      style={[styles.copyButton, WEB_COPY_BUTTON_STYLE]}
      onPress={() => void copy()}
    >
      <Icon name={copied ? "Check" : "Copy"} size={16} color={copied ? "#58a6ff" : "#adb6c2"} />
    </Pressable>
  );
}

function VirtualizedFileCodeBlock({
  code,
  language,
  theme,
  styles,
  initialLine,
  highlightStart,
  highlightEnd,
}: {
  code: string;
  language: string;
  theme: PluginTheme;
  styles: ReturnType<typeof markdownStyles>;
  initialLine?: number;
  highlightStart?: number;
  highlightEnd?: number;
}) {
  const lines = useMemo(() => code.split("\n"), [code]);
  const initialScrollIndex = Math.min(lines.length - 1, Math.max(0, (initialLine ?? 1) - 3));
  const highlightTo = highlightEnd ?? highlightStart;

  return (
    <View style={[styles.codeBlock, { flex: 1, padding: 0, overflow: "hidden" }]}>
      <View style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: 10 }}>
        <Text selectable={false} style={styles.codeAction}>{language}</Text>
        <CopyCode code={code} styles={styles} />
      </View>
      <ScrollView horizontal style={{ flex: 1 }} contentContainerStyle={{ minWidth: "100%" }}>
        <FlatList
          data={lines}
          initialScrollIndex={initialScrollIndex}
          getItemLayout={(_data, index) => ({ length: styles.codeLineHeight, offset: styles.codeLineHeight * index, index })}
          initialNumToRender={40}
          maxToRenderPerBatch={40}
          windowSize={7}
          keyExtractor={(_line, index) => String(index)}
          renderItem={({ item, index }) => (
            <VirtualizedCodeLine
              line={item}
              lineIndex={index}
              language={language}
              theme={theme}
              styles={styles}
              highlighted={highlightStart !== undefined && highlightTo !== undefined && index + 1 >= highlightStart && index + 1 <= highlightTo}
            />
          )}
          style={{ flex: 1, minWidth: "100%" }}
          contentContainerStyle={{ paddingBottom: 10, paddingRight: 10 }}
          showsVerticalScrollIndicator
        />
      </ScrollView>
    </View>
  );
}

export function CodeBlockView({
  code,
  language,
  preview,
  theme,
  styles,
  onComment,
  onLineComment,
  annotatedLines,
  highlightStart,
  highlightEnd,
}: {
  code: string;
  language: string;
  preview?: ReactNode;
  theme: PluginTheme;
  styles: ReturnType<typeof markdownStyles>;
  /** Opens the inline review editor for the code block's paragraph. */
  onComment?: () => void;
  /** One source line, selected by modifier-click or double tap. */
  onLineComment?: (lineIndex: number, event?: unknown) => void;
  /** Source lines with an open editor or an existing comment. */
  annotatedLines?: ReadonlySet<number>;
  /** 1-based line range to highlight (from the file link's line suffix). */
  highlightStart?: number;
  highlightEnd?: number;
}) {
  const t = useReviewTranslation();
  // Very long dumps collapse: first COLLAPSE_LINES + an expander.
  const [showAll, setShowAll] = useState(false);
  const codeWindow = useMemo(
    () => codeHighlightWindow(code, showAll, CODE_COLLAPSE_LINES),
    [code, showAll],
  );
  const lines = useMemo(
    () => highlightCode(codeWindow.code, language),
    [codeWindow.code, language],
  );
  // Scroll mode is the default everywhere; wrap is the secondary option.
  const [wrapMode, setWrapMode] = useState(false);
  const collapsed = codeWindow.collapsed;
  // Line highlight from the file link suffix (`span.go:467`, `#L12-L20`).
  const highlightFrom = highlightStart ?? null;
  const highlightTo = highlightEnd ?? highlightStart ?? null;
  const lineIsHighlighted = (lineIndex: number): boolean => {
    if (highlightFrom === null || highlightTo === null) return false;
    const line = lineIndex + 1;
    return line >= highlightFrom && line <= highlightTo;
  };
  const lineIsMarked = (lineIndex: number): boolean =>
    lineIsHighlighted(lineIndex) || (annotatedLines?.has(lineIndex) ?? false);
  const linePress = (lineIndex: number) =>
    onLineComment ? (event: unknown) => onLineComment(lineIndex, event) : undefined;
  const webLineText = Platform.OS === "web" && onLineComment
    ? ({ cursor: "text", userSelect: "text" } as object)
    : undefined;
  const mono = monospaceFont();
  // Web: code lines must not wrap; they scroll horizontally instead.
  const nowrap =
    Platform.OS === "web" ? ({ whiteSpace: "pre", flexWrap: "nowrap" } as object) : undefined;

  return (
    <View style={styles.codeBlock}>
      {(() => {
        // Line-number gutter. Web: a fixed column left of the scrolling code
        // (lines never wrap there, so heights align 1:1). Native: the number
        // rides on each line row so wrapped lines keep their number top-aligned.
        const digits = String(lines.length).length;
        // Generous mono width (0.68em per char) plus padding: a too-tight
        // fixed width makes the number itself wrap ("14" / "5") in wrap mode.
        const gutterWidth = Math.max(2, digits) * styles.codeFontSize * 0.68 + 16;
        const gutterColor = "#88929e";
        const gutterRule = "rgba(139,148,158,0.25)";
        if (showAll && lines.length > 200 && !wrapMode) {
          return (
            <ScrollView horizontal style={{ maxHeight: 720 }} contentContainerStyle={{ minWidth: "100%" }}>
              <FlatList
                data={lines}
                initialNumToRender={40}
                maxToRenderPerBatch={40}
                windowSize={7}
                getItemLayout={(_data, index) => ({ length: styles.codeLineHeight, offset: styles.codeLineHeight * index, index })}
                keyExtractor={(_line, index) => String(index)}
                renderItem={({ item: line, index: lineIndex }) => (
                  <View style={{
                    flexDirection: "row",
                    height: styles.codeLineHeight,
                    backgroundColor: lineIsMarked(lineIndex) ? withAlpha(theme.colors.accent, HIGHLIGHT_ALPHA) : "transparent",
                  }}>
                    <Text
                      selectable={false}
                      style={[
                        mono,
                        WEB_NONSELECTABLE_STYLE,
                        {
                          width: gutterWidth,
                          paddingRight: 10,
                          color: gutterColor,
                          borderRightWidth: StyleSheet.hairlineWidth,
                          borderRightColor: gutterRule,
                          fontSize: styles.codeFontSize,
                          lineHeight: styles.codeLineHeight,
                          textAlign: "right",
                        },
                      ]}
                    >
                      {lineIndex + 1}
                    </Text>
                    <Pressable
                      onPress={linePress(lineIndex)}
                      style={[webLineText, { flexDirection: "row", flexShrink: 0, paddingLeft: 10 }]}
                    >
                      <Text numberOfLines={1} style={[mono, nowrap, {
                        color: darkPalette.plain,
                        fontSize: styles.codeFontSize,
                        lineHeight: styles.codeLineHeight,
                      }]}>
                        {line.length === 0 ? " " : line.map((token, tokenIndex) => (
                          <Text key={tokenIndex} style={[mono, { color: darkPalette[token.type] }]}>{token.text}</Text>
                        ))}
                      </Text>
                    </Pressable>
                  </View>
                )}
                style={{ minWidth: "100%", height: 720 }}
              />
            </ScrollView>
          );
        }
        if (!wrapMode) {
          return (
            <View style={{ flexDirection: "row", alignItems: "stretch" }}>
              <View
                style={{
                  minWidth: gutterWidth,
                  paddingRight: 10,
                  borderRightWidth: StyleSheet.hairlineWidth,
                  borderRightColor: gutterRule,
                }}
              >
                {lines.map((_, lineIndex) => (
                  <Text
                    key={lineIndex}
                    selectable={false}
                    style={[
                      mono,
                      WEB_NONSELECTABLE_STYLE,
                      {
                        color: gutterColor,
                        fontSize: styles.codeFontSize,
                        lineHeight: styles.codeLineHeight,
                        textAlign: "right",
                        // Highlighted rows paint the gutter cell too.
                        ...(lineIsMarked(lineIndex) ? { backgroundColor: withAlpha(theme.colors.accent, HIGHLIGHT_ALPHA) } : null),
                      },
                    ]}
                  >
                    {lineIndex + 1}
                  </Text>
                ))}
              </View>
              <ScrollView horizontal showsHorizontalScrollIndicator
                style={{ flex: 1 }}
                contentContainerStyle={{ minWidth: "100%" }}
              >
                {/* Column layout: the container width grows to the longest
                    line, but never shrinks below the visible viewport. This
                    lets a selected short line paint one continuous band to
                    the right edge, matching the full-file viewer. */}
                <View style={{ alignItems: "flex-start", paddingLeft: 10, minWidth: "100%" }}>
                  {lines.map((line, lineIndex) => (
                    <Pressable
                      key={lineIndex}
                      onPress={linePress(lineIndex)}
                      style={[
                        webLineText,
                        {
                          flexDirection: "row",
                          flexShrink: 0,
                          // Highlighted rows paint the trailing empty space
                          // too: stretch the row to the container width
                          // (the longest line) instead of hugging the text.
                          ...(lineIsMarked(lineIndex)
                            ? { backgroundColor: withAlpha(theme.colors.accent, HIGHLIGHT_ALPHA), alignSelf: "stretch" as const }
                            : null),
                        },
                      ]}
                    >
                      <Text style={[mono, nowrap, {
                        color: darkPalette.plain,
                        fontSize: styles.codeFontSize,
                        lineHeight: styles.codeLineHeight,
                      }]}>
                        {line.length === 0
                          ? " "
                          : line.map((token: CodeToken, tokenIndex: number) => (
                              <Text key={tokenIndex} style={[mono, { color: darkPalette[token.type] }]}>
                                {token.text}
                              </Text>
                            ))}
                      </Text>
                    </Pressable>
                  ))}
                </View>
              </ScrollView>
            </View>
          );
        }
        const webWrap = Platform.OS === "web" && wrapMode;
        return (
          <View>
            {lines.map((line, lineIndex) => (
              <View
                key={lineIndex}
                style={{
                  flexDirection: "row",
                  backgroundColor: lineIsMarked(lineIndex) ? withAlpha(theme.colors.accent, HIGHLIGHT_ALPHA) : "transparent",
                }}
              >
                <Text
                  selectable={false}
                  style={[
                    mono,
                    WEB_NONSELECTABLE_STYLE,
                    {
                      color: gutterColor,
                      fontSize: styles.codeFontSize,
                      lineHeight: styles.codeLineHeight,
                      textAlign: "right",
                      width: gutterWidth,
                      paddingRight: 10,
                      // The number never wraps onto two lines.
                      ...(nowrap ?? null),
                    },
                  ]}
                >
                  {lineIndex + 1}
                </Text>
                <Pressable
                  onPress={linePress(lineIndex)}
                  style={[webLineText, {
                    flex: 1,
                    borderLeftWidth: StyleSheet.hairlineWidth,
                    borderLeftColor: gutterRule,
                    paddingLeft: 10,
                  }]}
                >
                  <Text
                    style={[
                      mono,
                      {
                        color: darkPalette.plain,
                        fontSize: styles.codeFontSize,
                        lineHeight: styles.codeLineHeight,
                        flex: 1,
                        ...(webWrap ? ({ whiteSpace: "pre-wrap" } as object) : null),
                      },
                    ]}
                  >
                    {line.map((token: CodeToken, tokenIndex: number) => (
                      <Text key={tokenIndex} style={[mono, { color: darkPalette[token.type] }]}>
                        {token.text}
                      </Text>
                    ))}
                  </Text>
                </Pressable>
              </View>
            ))}
          </View>
        );
      })()}
      {collapsed ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("showLines")}
          onPress={() => setShowAll(true)}
          style={[WEB_NONSELECTABLE_STYLE, { paddingTop: 6 }]}
        >
          <Text selectable={false} style={{ color: "#58a6ff", fontSize: 11 }}>
            {t("moreLines", { count: codeWindow.totalLines - codeWindow.visibleLines })}
          </Text>
        </Pressable>
      ) : null}
      <View
        style={[
          WEB_NONSELECTABLE_STYLE,
          { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 14, paddingTop: 4 },
        ]}
      >
        {preview}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={wrapMode ? t("scrollLines") : t("wrapLines")}
          style={styles.codeControl}
          onPress={() => setWrapMode((value) => !value)}
        >
          <Text selectable={false} style={styles.codeAction}>{t(wrapMode ? "scroll" : "wrap")}</Text>
        </Pressable>
        {onComment ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("commentCode")}
            style={styles.codeControl}
            onPress={onComment}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
              <Icon name="MessageSquareQuote" size={14} color="#adb6c2" />
              <Text selectable={false} style={styles.codeAction}>{t("comment")}</Text>
            </View>
          </Pressable>
        ) : null}
        <CopyCode code={code} styles={styles} />
      </View>
    </View>
  );
}

function Cell({
  cell,
  theme,
  styles,
  flex,
  localFileResolver,
  onLocalFilePress,
  onPress,
  onComment,
  label,
  marked,
}: {
  cell: { spans: InlineToken[]; align: string };
  theme: PluginTheme;
  styles: ReturnType<typeof markdownStyles>;
  flex: number;
  localFileResolver?: LocalFileResolver;
  onLocalFilePress?: (target: LocalFileTarget) => void;
  onPress?: (event?: unknown) => void;
  onComment?: () => void;
  label?: string;
  marked?: boolean;
}) {
  const style = { flex, padding: styles.cell.padding, minHeight: onPress ? styles.tableTouchHeight : undefined,
    justifyContent: "center" as const, backgroundColor: marked ? withAlpha(theme.colors.accent, 0.18) : undefined };
  const content = (
    <Text style={{ color: theme.colors.foreground, fontSize: styles.tableFontSize, textAlign: cell.align as "left" | "center" | "right" }}>
      <InlineRun tokens={cell.spans} theme={theme} styles={styles} localFileResolver={localFileResolver} onLocalFilePress={onLocalFilePress} />
    </Text>
  );
  // A disabled Pressable also marks its links disabled in read-only viewers.
  if (!onPress) return <View style={style}>{content}</View>;
  return (
    <Pressable onPress={event => {
      const native = event?.nativeEvent as unknown as { key?: string; detail?: number } | undefined;
      const key = (event as unknown as { key?: string })?.key ?? native?.key;
      // Native browser buttons dispatch a zero-detail click for keyboard activation.
      if (key === "Enter" || key === " " || Platform.OS === "web" && native?.detail === 0) onComment?.();
      else onPress(event);
    }} onLongPress={Platform.OS === "web" ? undefined : onComment}
      accessibilityRole="button" accessibilityLabel={label}
      accessibilityActions={onComment ? [{ name: "activate", label }] : undefined} onAccessibilityAction={onComment}
      style={style}>
      {content}
    </Pressable>
  );
}

// Every paragraph in a pane uses the same theme. Release both sizes with
// their theme instead of allocating the full palette in each recycled row.
type MarkdownStyles = ReturnType<typeof createMarkdownStyles>;
let palettes: WeakMap<PluginTheme, MarkdownStyles[]> | undefined;
function markdownStyles(theme: PluginTheme, compact: boolean) {
  palettes ??= new WeakMap();
  let sizes = palettes.get(theme);
  if (!sizes) palettes.set(theme, sizes = []);
  return sizes[compact ? 1 : 0] ??= createMarkdownStyles(theme, compact);
}

function createMarkdownStyles(theme: PluginTheme, compact: boolean) {
  const content = theme.fontSize?.content ?? (compact ? 14 : 15);
  const codeFontSize = theme.fontSize?.code ?? (Platform.OS === "ios" ? (compact ? 11 : 12) : compact ? 12 : 13);
  const lineHeight = Math.round(content * 1.48);
  const codeLineHeight = Math.max(18, Math.round(codeFontSize * 1.4));
  const paragraph = { color: theme.colors.foreground, fontSize: content, lineHeight, overflowWrap: "anywhere" } as const;
  return {
    accentText: readableInk(theme.colors.accent, theme.colors.surface2),
    codeFontSize,
    codeLineHeight,
    tableFontSize: content - 2,
    tableTouchHeight: compact ? 44 : 0,
    cell: { padding: 6 } as const,
    blockGap: { gap: compact ? 10 : 14 } as const,
    // Normal left alignment (user preference over justified text).
    // overflow-wrap still lets very long identifiers break instead of
    // overflowing narrow lines (web; iOS gets ZWSP breaks, Android native).
    paragraph,
    reviewLine: { ...paragraph, marginTop: 2,
      ...(Platform.OS === "web" && { cursor: "text", userSelect: "text" } as object) } as const,
    codeBlock: {
      backgroundColor: "#000000",
      borderColor: theme.colors.border,
      borderWidth: 1,
      borderRadius: 8,
      padding: 10,
    } as const,
    copyButton: {
      marginLeft: "auto",
      minWidth: compact ? 40 : 32,
      minHeight: compact ? 40 : 32,
      alignItems: "center",
      justifyContent: "center",
      borderRadius: 6,
    } as const,
    codeAction: { color: "#adb6c2", fontSize: theme.fontSize?.sm ?? 12 } as const,
    codeControl: { minHeight: compact ? 40 : 32, justifyContent: "center" } as const,
    codeText: { color: theme.colors.foreground, fontSize: codeFontSize, lineHeight: codeLineHeight } as const,
    headingSize: (level: number) => content + (
      level === 1 ? compact ? 6 : 7
        : level === 2 ? compact ? 3 : 4
        : level === 3 && !compact ? 2 : 1
    ),
    quote: { borderLeftColor: theme.colors.border, borderLeftWidth: 3, paddingLeft: 10 } as const,
    quoteText: { color: theme.colors.foregroundMuted, fontSize: content - 1, fontStyle: "italic" } as const,
    listRow: { flexDirection: "row", gap: 6 } as const,
    listText: { ...paragraph, flex: 1 } as const,
    marker: { color: theme.colors.foregroundMuted, fontSize: content, lineHeight } as const,
    taskDone: { color: theme.colors.statusSuccess, fontSize: content, lineHeight } as const,
    table: {
      borderWidth: 1,
      borderColor: theme.colors.border,
      borderRadius: 8,
      overflow: "hidden" as const,
    } as const,
    tableRow: { flexDirection: "row" } as const,
    headerRow: { backgroundColor: theme.colors.surface2 } as const,
    cellBorder: { borderColor: theme.colors.border } as const,
    paragraphGap: { gap: 0 } as const,
  };
}

export function MarkdownText({
  streaming = false,
  gallery,
  reading,
  onToggleSection,
  text,
  theme,
  compact,
  refs: suppliedRefs,
  selectable,
  onChunkPress,
  onCommentRequest,
  onCodeLinePress,
  codeBlockExtras,
  annotatedCodeLines,
  onListItemPress,
  listItemExtras,
  localFileResolver,
  onLocalFilePress,
  cacheKey,
  compiled: suppliedDocument,
  onTargetPress,
  targetExtras,
  imageNotes,
  blockPath = [],
  editingPath,
  onBlocked,
  annotatedTargets,
}: {
  text: string;
  streaming?: boolean;
  /** A verified run of image-only messages. */
  gallery?: Pick<TimelineGallery, "images" | "position"> & { comment(index: number): void };
  reading?: ReadingRow;
  onToggleSection?: (id: number) => void;
  theme: PluginTheme;
  compact: boolean;
  /** Reference link definitions extracted from the full message. */
  refs?: Map<string, string>;
  /** Native only: enables the platform text selection on rendered text. */
  selectable?: boolean;
  /** Native only: called when the user taps the chunk (used for double-tap). */
  onChunkPress?: (event?: unknown) => void;
  /** Rendered as a Comment control on code blocks; opens the review editor. */
  onCommentRequest?: () => void;
  /** Desktop modifier-click on one source line inside a code block. */
  onCodeLinePress?: (anchor: CodeLineAnchor, event?: unknown) => void;
  /** Inline review editor and cards rendered below one code block. */
  codeBlockExtras?: (blockIndex: number) => ReactNode;
  /** Lines with comments/editors, grouped by Markdown block index. */
  annotatedCodeLines?: (blockIndex: number) => ReadonlySet<number>;
  /** Tapped one markdown list item: (itemIndex, itemText, event). */
  onListItemPress?: (itemIndex: number, itemText: string, event?: unknown) => void;
  /** Per-item extras (comment cards) rendered below each list item. */
  listItemExtras?: (itemIndex: number) => ReactNode;
  /** Only the source of an explicit image can omit the usual file extension. */
  localFileResolver?: LocalFileResolver;
  /** Pressed a local file link: (path, lineStart?, lineEnd?). */
  onLocalFilePress?: (target: LocalFileTarget) => void;
  /** Stable only for complete history; streaming text is never globally cached. */
  cacheKey?: string;
  compiled?: CompiledMarkdown;
  onTargetPress?: MarkdownReviewProps["onTargetPress"];
  targetExtras?: MarkdownReviewProps["targetExtras"];
  imageNotes?: MarkdownReviewProps["imageNotes"];
  blockPath?: number[];
  editingPath?: MarkdownReviewProps["editingPath"];
  onBlocked?: MarkdownReviewProps["onBlocked"];
  annotatedTargets?: MarkdownReviewProps["annotatedTargets"];
}) {
  const t = useReviewTranslation();
  const refs = useMemo(() => suppliedRefs ?? extractRefDefs(text), [suppliedRefs, text]);
  const compiled = useMemo(() => suppliedDocument ?? compileMarkdown(text, refs, cacheKey), [suppliedDocument, text, refs, cacheKey]);
  const blocks = compiled.blocks;
  const codeBlockIndexes = useMemo(() => {
    let nextCodeBlock = 0;
    return blocks.map((block) => block.kind === "code" ? nextCodeBlock++ : -1);
  }, [blocks]);
  const styles = markdownStyles(theme, compact);

  function renderTextLines(lines: string[], style: object): ReactNode {
    return lines.map((line, index) => (
      <MarkdownSpan key={index} style={style} selectable={selectable} onPress={onChunkPress}>
        <InlineRun
          tokens={compiled.inline(line)}
          theme={theme}
          styles={styles}
          refs={refs}
          selectable={selectable}
          localFileResolver={localFileResolver}
          onLocalFilePress={onLocalFilePress}
        />
      </MarkdownSpan>
    ));
  }

  // A single text line needs neither inter-block nor inter-line spacing.
  // Keep the normal inline renderer for links, selection and comment gestures.
  const line = !reading?.[0] && singleLineTokens(compiled);
  if (line) {
    return <MarkdownSpan style={styles.paragraph} selectable={selectable} onPress={onChunkPress}>
      <InlineRun tokens={line} theme={theme} styles={styles} refs={refs} selectable={selectable}
        localFileResolver={localFileResolver} onLocalFilePress={onLocalFilePress} />
    </MarkdownSpan>;
  }
  let nextItem = 0;
  return (
    <View style={styles.blockGap}>
      {blocks.map((block, index) => {
        const section = reading?.[index];
        if (section === "hidden") {
          // List targets count items in the original passage, including folded lists.
          if (block.kind === "bullet" || block.kind === "ordered") nextItem += block.items.length;
          return null;
        }
        const path = [...blockPath, index];
        const blockTarget = onTargetPress ? blockReviewTarget(block, path) : null;
        if (section && blockTarget && onToggleSection) {
          return (
            <Fragment key={index}>
              <ReadingHeading theme={theme} compact={compact} section={section} onToggle={onToggleSection} onBlocked={onBlocked}
                onComment={() => onTargetPress?.(blockTarget, undefined, true)} />
              {section.open && targetExtras?.(path)}
            </Fragment>
          );
        }
        const blockPress = blockTarget ? (event?: unknown) => onTargetPress?.(blockTarget, event) : undefined;
        const nestedReview = { streaming, onTargetPress, targetExtras, imageNotes, annotatedTargets, editingPath, onBlocked, blockPath: path };
        const markedCells = block.kind === "table" ? new Set((annotatedTargets ?? []).flatMap(target =>
          target.kind === "table-cell" && isReviewTargetAtPath(target, path) ? [`${target.row}:${target.column}`] : [],
        )) : null;
        const startsNumbered =
          (block.kind === "p" && /^\s*\d+[.)]\s/.test(block.lines[0] ?? "")) ||
          block.kind === "ordered" || block.kind === "bullet";
        const blockSpacing = startsNumbered ? { marginTop: 10 } : null;
        const weights =
          block.kind === "table"
            ? block.header.map((cell, columnIndex) => {
                let max = cell.text.length;
                for (const row of block.rows) {
                  const candidate = (row[columnIndex]?.text ?? "").length;
                  if (candidate > max) max = candidate;
                }
                return Math.min(8, Math.max(1, Math.round(max / 14)));
              })
            : null;
        const renderBlock = (): ReactNode => {
          switch (block.kind) {
          case "code": {
            const codeBlockIndex = codeBlockIndexes[index];
            return (
              <Fragment key={index}>
                <CodeBlockView
                  code={block.text}
                  language={block.language ?? ""}
                  preview={!streaming && !block.unclosed && block.text.trim() &&
                    (/^html?$/i.test(block.language ?? "") || (!block.language && isHtmlDocument(block.text)))
                    ? <HtmlPreviewButton html={block.text} theme={theme} compact={compact} code
                        localFileResolver={localFileResolver} onLocalFilePress={onLocalFilePress} /> : null}
                  theme={theme}
                  styles={styles}
                  onComment={onCommentRequest}
                  onLineComment={onCodeLinePress
                    ? (lineIndex, event) => onCodeLinePress(createCodeLineAnchor(block.text, codeBlockIndex, lineIndex), event)
                    : undefined}
                  annotatedLines={annotatedCodeLines?.(codeBlockIndex)}
                />
                {codeBlockExtras?.(codeBlockIndex)}
              </Fragment>
            );
          }
          case "heading":
            return (
              <Fragment key={index}>
                <MarkdownSpan
                  onPress={blockPress}
                  style={{
                    color: theme.colors.foreground,
                    fontWeight: "700",
                    marginTop: block.level === 1 ? 16 : 12,
                    marginBottom: block.level <= 2 ? 2 : 8,
                    fontSize: styles.headingSize(block.level),
                  }}
                >
                  <InlineRun tokens={compiled.inline(block.text)} theme={theme} styles={styles} refs={refs} localFileResolver={localFileResolver} onLocalFilePress={onLocalFilePress} />
                </MarkdownSpan>
                {block.level <= 2 ? (
                  <View
                    style={{
                      height: StyleSheet.hairlineWidth,
                      backgroundColor: theme.colors.foregroundMuted,
                      opacity: 0.35,
                    }}
                  />
                ) : null}
              </Fragment>
            );
          case "bullet":
          case "ordered": {
            const offset = nextItem;
            nextItem += block.items.length;
            return (
              <View key={index} style={{ gap: 6, marginTop: 10 }}>
                {block.items.map((item, position) => {
                  const itemIndex = offset + position;
                  const text = (
                    <MarkdownSpan
                      style={listItemExtras ? styles.paragraph : styles.listText}
                      selectable={selectable}
                      onPress={onListItemPress ? event => onListItemPress(itemIndex, listItemText(item.spans), event) : undefined}
                    >
                      <InlineRun
                        tokens={item.spans}
                        theme={theme}
                        styles={styles}
                        selectable={selectable}
                        localFileResolver={localFileResolver}
                        onLocalFilePress={onLocalFilePress}
                      />
                    </MarkdownSpan>
                  );
                  return (
                    <View key={position} style={[styles.listRow, { paddingLeft: 14 * item.level }]}>
                      {"marker" in item ? (
                        <Text style={styles.marker}>{item.marker}.</Text>
                      ) : item.task ? (
                        <Text style={item.checked ? styles.taskDone : styles.marker}>{item.checked ? "✓" : "○"}</Text>
                      ) : (
                        <Text style={styles.marker}>•</Text>
                      )}
                      {listItemExtras ? <View style={{ flex: 1, gap: 4 }}>
                        {text}
                        {listItemExtras(itemIndex)}
                      </View> : text}
                    </View>
                  );
                })}
              </View>
            );
          }
          case "details": {
            return (
              <DetailsView
                key={index}
                block={block}
                theme={theme}
                compact={compact}
                refs={refs}
                selectable={selectable}
                localFileResolver={localFileResolver}
                onLocalFilePress={onLocalFilePress}
                onComment={blockTarget ? () => onTargetPress?.(blockTarget, undefined, true) : undefined}
                reviewProps={nestedReview}
              />
            );
          }
          case "footnote": {
            return (
              <View key={index} style={{ gap: 2 }}>
                <MarkdownSpan onPress={blockPress} style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.base ?? (compact ? 12 : 13) }} selectable={selectable}>
                  <Text style={{ color: styles.accentText, fontWeight: "700" }}>{`[^${block.label}]`}</Text>
                  {" "}
                  <InlineRun tokens={compiled.inline(block.text)} theme={theme} styles={styles} refs={refs} selectable={selectable} localFileResolver={localFileResolver} onLocalFilePress={onLocalFilePress} />
                </MarkdownSpan>
              </View>
            );
          }
          case "alert": {
            const alertColors: Record<string, string> = {
              note: "#58a6ff",
              tip: "#3fb950",
              important: "#ab7df8",
              warning: "#d29922",
              caution: "#f85149",
            };
            const alertLabels: Record<string, string> = {
              note: "Note",
              tip: "Tip",
              important: "Important",
              warning: "Warning",
              caution: "Caution",
            };
            const alertIcons: Record<string, string> = {
              note: "Info",
              tip: "Lightbulb",
              important: "CircleAlert",
              warning: "TriangleAlert",
              caution: "OctagonAlert",
            };
            const alertColor = alertColors[block.alertType] ?? "#58a6ff";
            return (
              <View
                key={index}
                style={{
                  borderLeftWidth: 3,
                  borderLeftColor: alertColor,
                  backgroundColor: theme.colors.surface2,
                  borderRadius: 6,
                  paddingHorizontal: 10,
                  paddingVertical: 8,
                  gap: 4,
                }}
              >
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                  <Icon name={alertIcons[block.alertType] ?? "Info"} size={14} color={alertColor} />
                  <MarkdownSpan onPress={blockPress} style={{ color: alertColor, fontWeight: "700", fontSize: theme.fontSize?.content ?? (compact ? 13 : 14) }}>
                    {alertLabels[block.alertType]}
                  </MarkdownSpan>
                </View>
                <MarkdownText
                  text={block.lines.join("\n")}
                  theme={theme}
                  compact={compact}
                  refs={refs}
                  selectable={selectable}
                  localFileResolver={localFileResolver}
                  onLocalFilePress={onLocalFilePress}
                  onChunkPress={blockPress}
                  {...nestedReview}
                />
              </View>
            );
          }
          case "quote":
            // Quote content re-parses as nested markdown, so tables, fences
            // and lists inside a quote render fully. Deep quotes keep their
            // indent through the recursive MarkdownText (depth via ">", ">>").
            return (
              <View
                key={index}
                style={[styles.quote, { marginLeft: 10 * Math.max(0, block.depth - 1) }]}
              >
                <MarkdownText text={block.text} theme={theme} compact={compact} refs={refs} selectable={selectable} localFileResolver={localFileResolver} onLocalFilePress={onLocalFilePress} onChunkPress={blockPress} {...nestedReview} />
              </View>
            );
          case "table":
            return (
              <View key={index} style={styles.table}>
                <View style={[styles.tableRow, styles.headerRow, styles.cellBorder, { borderBottomWidth: 1 }]}>
                  {block.header.map((cell, cellIndex) => (
                    <Cell key={cellIndex} cell={cell} theme={theme} styles={styles} flex={weights?.[cellIndex] ?? 1} localFileResolver={localFileResolver} onLocalFilePress={onLocalFilePress}
                      marked={markedCells?.has(`-1:${cellIndex}`)}
                      label={onTargetPress ? t("commentHeader", { text: cell.text }) : undefined}
                      onPress={onTargetPress ? event => onTargetPress(tableCellReviewTarget(block, path, -1, cellIndex), event) : undefined}
                      onComment={onTargetPress ? () => onTargetPress(tableCellReviewTarget(block, path, -1, cellIndex), undefined, true) : undefined} />
                  ))}
                </View>
                {block.rows.map((row, rowIndex) => (
                  <View
                    key={rowIndex}
                    style={[styles.tableRow, styles.cellBorder, rowIndex < block.rows.length - 1 ? { borderBottomWidth: 1 } : null]}
                  >
                    {row.map((cell, cellIndex) => (
                      <View key={cellIndex} style={[{ flex: weights?.[cellIndex] ?? 1 }, cellIndex < row.length - 1 ? { borderRightWidth: 1, borderColor: theme.colors.border } : null]}>
                        <Cell cell={cell} theme={theme} styles={styles} flex={weights?.[cellIndex] ?? 1} localFileResolver={localFileResolver} onLocalFilePress={onLocalFilePress}
                          marked={markedCells?.has(`${rowIndex}:${cellIndex}`)}
                          label={onTargetPress ? t("commentRow", { row: rowIndex + 1, header: block.header[cellIndex]?.text || t("column", { column: cellIndex + 1 }), text: cell.text }) : undefined}
                          onPress={onTargetPress ? event => onTargetPress(tableCellReviewTarget(block, path, rowIndex, cellIndex), event) : undefined}
                          onComment={onTargetPress ? () => onTargetPress(tableCellReviewTarget(block, path, rowIndex, cellIndex), undefined, true) : undefined} />
                      </View>
                    ))}
                  </View>
                ))}
              </View>
            );
          case "hr":
            // Host-style "---" rules read as stray lines between messages;
            // drop them (the paragraph spacing already separates sections).
            return null;
          case "p":
          default: {
            const hasImages = block.lines.some((line) =>
              compiled.inline(line).some((token) => token.type === "image"),
            );
            if (hasImages) {
              const content: ReactNode[] = [];
              let pendingImages: GalleryImage[] = [];
              let galleryKey = "";
              let imageIndex = 0;
              let firstImageIndex = 0;
              const flushImages = (): void => {
                if (pendingImages.length === 0) return;
                const offset = firstImageIndex;
                content.push(
                  <ImageGallery
                    key={galleryKey}
                    images={gallery?.images ?? pendingImages}
                    position={gallery?.position}
                    {...imageNotes?.(path, offset)}
                    theme={theme}
                    compact={compact}
                    resolveFile={localFileResolver}
                    onLocalFilePress={onLocalFilePress}
                    onImageComment={gallery ? (_, index) => gallery.comment(index)
                      : onTargetPress ? (selectedImage, selectedIndex) => onTargetPress(imageReviewTarget(selectedImage, path, offset + selectedIndex), undefined, true) : undefined}
                    linkActionFor={href => linkAction(linkTarget(href, localFileResolver), onLocalFilePress)}
                  />,
                );
                pendingImages = [];
              };
              block.lines.forEach((line, lineIndex) => {
                const tokens = compiled.inline(line);
                let textStart = 0;
                const flushText = (end: number): void => {
                  if (end === textStart) return;
                  const run = tokens.slice(textStart, end);
                  if (run.every((token) => token.type === "text" && !token.text.trim())) return;
                  flushImages();
                  content.push(
                    <MarkdownSpan key={`${lineIndex}:text:${textStart}`} style={styles.paragraph} selectable={selectable} onPress={onChunkPress}>
                      <InlineRun
                        tokens={run}
                        theme={theme}
                        styles={styles}
                        refs={refs}
                        selectable={selectable}
                        localFileResolver={localFileResolver}
                        onLocalFilePress={onLocalFilePress}
                      />
                    </MarkdownSpan>,
                  );
                };
                tokens.forEach((token, tokenIndex) => {
                  if (token.type !== "image") return;
                  flushText(tokenIndex);
                  textStart = tokenIndex + 1;
                  const key = `${lineIndex}:image:${tokenIndex}`;
                  if (pendingImages.length === 0) { galleryKey = key; firstImageIndex = imageIndex; }
                  pendingImages.push(token);
                  imageIndex++;
                });
                flushText(tokens.length);
              });
              flushImages();
              return <View key={index} style={[{ gap: 8 }, blockSpacing]}>{content}</View>;
            }
            return (
              <View key={index} style={[styles.paragraphGap, blockSpacing]}>
                {renderTextLines(block.lines, styles.paragraph)}
              </View>
            );
          }
          }
        };
        return <Fragment key={index}>{renderBlock()}{targetExtras?.(path)}</Fragment>;
      })}
    </View>
  );
}

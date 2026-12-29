import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useCallback, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type Ref } from "react";
import { Dimensions, Platform, Pressable, Text, View, type LayoutChangeEvent } from "react-native";
import type { CommentAnchor, ReviewComment } from "../shared/review";
import { readableInk, readingColors } from "./colors";
import { defaultPreferences, usePreferences } from "./preferences";
import { needsReadingControl, projectSections, sectionsForAnchor, type ReadingPlan, type ReaderSections, type SectionHeader } from "./reading-sections";
import { useReviewTranslation } from "./translations";
import { getReadingChoice, rememberReadingChoice, type ReadingChoice } from "./turn-final-store";
import { useDisclosureHeader } from "./web";

type Appearance = { theme: PluginTheme; compact: boolean };
type Measurement = { plan: ReadingPlan; width: number; height: number; fontSize: number };
export type CommentLayouts = {
  attach(id: string): () => void;
  measure(id: string, height: number): void;
};
const closed = new Set<number>();
const noSubscription = () => () => {};
const noHeight = () => 0;
const noReader = () => undefined;
const windowHeight = () => Dimensions.get("window").height;
function subscribeHeight(changed: () => void) {
  const sub = Dimensions.addEventListener("change", changed);
  return () => sub.remove();
}

/** Measure the full reply once, never the shorter projection. Keep the same
 * paragraph tree when a streaming answer becomes a completed response. */
export function useReading(
  plan: ReadingPlan | null,
  scope: string,
  sourceKey: string,
  comments: Map<number, ReviewComment[]>,
  editor: CommentAnchor | null,
  appearance: Appearance,
  reader?: ReaderSections,
) {
  const shared = useSyncExternalStore(reader?.subscribe ?? noSubscription, reader?.current ?? noReader);
  const height = useSyncExternalStore(plan ? subscribeHeight : noSubscription, plan ? windowHeight : noHeight);
  const [size, setSize] = useState<Measurement>();
  const [choice, setChoice] = useState<{ plan: ReadingPlan; value: ReadingChoice }>();
  const [preferred, setPreferred] = useState(defaultPreferences.readInParts);
  const sectionsButton = useRef<View>(null);
  const fontSize = appearance.theme.fontSize?.content ?? 15;
  const eligible = plan && (reader?.sliced || (size?.plan === plan && size.fontSize === fontSize && needsReadingControl(size.height, height)));
  const current = choice?.plan === plan ? choice.value : plan ? getReadingChoice(scope, sourceKey) : undefined;
  const parts = !!eligible && (shared?.parts ?? current?.parts ?? shared?.preferred ?? preferred);
  const expanded = shared?.expanded ?? current?.expanded ?? closed;
  // Layout events can arrive in either order. Subtract the mounted notes
  // only. A note inside a closed <details> has no layout until it opens.
  const measurements = useMemo(() => {
    if (!plan || reader?.sliced) return null;
    const notes = new Map<string, number | undefined>();
    let box: { width: number; height: number } | undefined;
    const publish = () => {
      if (!box) return;
      const { width } = box;
      let height = box.height;
      for (const note of notes.values()) {
        if (note === undefined) return;
        height -= note;
      }
      setSize(last => last?.plan === plan && last.width === width && last.height === height && last.fontSize === fontSize
        ? last : { plan, width, height, fontSize });
    };
    const comments: CommentLayouts = {
      attach(id) {
        notes.set(id, undefined);
        return () => { notes.delete(id); };
      },
      measure(id, height) {
        if (!notes.has(id) || notes.get(id) === height) return;
        notes.set(id, height);
        publish();
      },
    };
    return {
      comments,
      measure(layout: LayoutChangeEvent["nativeEvent"]["layout"]) { box = layout; publish(); },
      reset() { box = undefined; setSize(undefined); },
    };
  }, [plan, fontSize, reader]);
  const measure = useCallback(({ nativeEvent: { layout } }: LayoutChangeEvent) => {
    if (!measurements || !layout.width || !layout.height || editor) return;
    if (parts) {
      // A split pane can change width without a window resize.
      if (size && Math.abs(size.width - layout.width) > 1) measurements.reset();
      return;
    }
    measurements.measure(layout);
  }, [measurements, editor, parts, size]);

  const rows = useMemo(() => plan && parts
    ? reader ? reader.project(comments) : projectSections(plan, expanded, comments, editor) : null,
    [plan, parts, expanded, comments, editor, reader, shared]);
  const choose = useCallback((parts: boolean, expanded: ReadonlySet<number>) => {
    if (!plan) return;
    const value = { parts, expanded };
    rememberReadingChoice(scope, sourceKey, value);
    if (reader) reader.choose(parts, expanded);
    else setChoice({ plan, value });
  }, [plan, scope, sourceKey, reader]);
  // An editor can come from Full mode or a keyboard shortcut on a closed
  // heading. Keep its section visible after saving the comment.
  useLayoutEffect(() => {
    if (!plan || !parts || !editor || reader) return;
    const ids = sectionsForAnchor(plan, editor).filter(id => id >= 0);
    if (ids.some(id => !expanded.has(id))) choose(true, new Set([...expanded, ...ids]));
  }, [plan, parts, editor, expanded, choose, reader]);
  const toggle = useCallback((id: number) => {
    const next = new Set(expanded);
    if (!next.delete(id)) next.add(id);
    choose(true, next);
  }, [choose, expanded]);

  return {
    onLayout: measurements ? measure : undefined,
    commentLayouts: !parts && !editor ? measurements?.comments : undefined,
    rows,
    shortLabel: eligible && !!size && size.width < (appearance.theme.fontSize?.sm ?? 12) * 23 + 58,
    toggle,
    selector: eligible ? <ReadingSelector {...appearance} parts={parts} sectionsButton={sectionsButton} onDefault={reader?.prefer ?? setPreferred}
      onSelect={parts => choose(parts, expanded)} /> : null,
    footer: eligible ? <ReadingFooter theme={appearance.theme} total={plan.sections.length}
      open={parts ? expanded.size : null} onRead={() => {
        choose(true, expanded);
        if (Platform.OS === "web") sectionsButton.current?.focus();
      }} /> : null,
  };
}

function ReadingSelector({ theme, compact, parts, sectionsButton, onSelect, onDefault }: Appearance & {
  parts: boolean;
  sectionsButton: Ref<View>;
  onSelect(parts: boolean): void;
  onDefault(value: boolean): void;
}) {
  const t = useReviewTranslation();
  // Only cards that actually offer the switch subscribe to device preferences.
  const { readInParts } = usePreferences();
  useLayoutEffect(() => onDefault(readInParts === true), [readInParts, onDefault]);
  const { header, toggle } = useDisclosureHeader(!parts, full => onSelect(!full));
  const [focused, setFocused] = useState<boolean | null>(null);
  const { colors } = theme;
  return (
    <View testID="inline-review-reading-mode" style={{
      flexDirection: "row", alignItems: "stretch", backgroundColor: colors.surface2,
      padding: 3, borderRadius: 9, gap: 2, maxWidth: "100%",
    }}>
      {[true, false].map(value => {
        const selected = value === parts;
        const fill = selected ? colors.surface0 : colors.surface2;
        return (
          <Pressable key={String(value)} ref={value ? sectionsButton : header}
            accessibilityRole="button" aria-pressed={selected} accessibilityState={{ selected }}
            onFocus={() => setFocused(value)} onBlur={() => setFocused(null)}
            onPress={() => { if (!selected) toggle(); }}
            style={({ pressed }) => ({
              // Keep the entire toolbar and card rim above the first line.
              ...(Platform.OS === "web" && { scrollMarginTop: 18 }),
              minHeight: compact ? 38 : 30, justifyContent: "center", flexShrink: 1,
              paddingHorizontal: compact ? 8 : 11, paddingVertical: 4, borderRadius: 7,
              borderWidth: 1, borderColor: focused === value ? colors.accent : selected ? colors.border : "transparent",
              backgroundColor: pressed ? colors.surface1 : fill,
            })}>
            <Text style={{ color: readableInk(selected ? colors.accent : colors.foregroundMuted, fill),
              textAlign: "center", fontSize: theme.fontSize?.sm ?? 12, fontWeight: selected ? "700" : "500" }}>
              {t(value ? "bySection" : "fullReply")}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

// Paseo normally follows a finished turn to the bottom, past the selector.
function ReadingFooter({ theme, total, open, onRead }: {
  theme: PluginTheme;
  total: number;
  open: number | null;
  onRead(): void;
}) {
  const t = useReviewTranslation();
  const { colors } = theme;
  const fontSize = theme.fontSize?.sm ?? 12;
  if (open !== null) return (
    <Text numberOfLines={1} style={{ color: readableInk(colors.foregroundMuted, colors.surface1), fontSize }}>
      {t("sectionProgress", { open, total })}
    </Text>
  );
  const color = readableInk(colors.accent, colors.surface1);
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={t("readSections")} onPress={onRead} hitSlop={6}
      style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 5, minHeight: 28, opacity: pressed ? 0.75 : 1 })}>
      <Icon name="List" color={color} size={14} />
      <Text numberOfLines={1} style={{ color, fontSize, fontWeight: "600", flexShrink: 1 }}>{t("readSections")}</Text>
    </Pressable>
  );
}

export function ReadingHeading({ theme, compact, section, onToggle, onComment, onBlocked }: Appearance & {
  section: SectionHeader;
  onToggle(id: number): void;
  onComment(): void;
  onBlocked?(): void;
}) {
  const t = useReviewTranslation();
  const { open, title, preview, pending, editing } = section;
  const { header, toggle } = useDisclosureHeader(open, () => {
    if (editing) onBlocked?.();
    else onToggle(section.id);
  });
  const [focused, setFocused] = useState(false);
  const [hovered, setHovered] = useState(false);
  const { colors } = theme;
  const { ink: accent, muted, hover, badge } = useMemo(() => readingColors(colors), [colors]);
  const count = pending ? t("pendingCount", { count: pending }) : "";
  return (
    <View style={{ borderTopWidth: 1, borderColor: colors.border, flexDirection: "row", alignItems: "center" }}>
      <Pressable ref={header} accessibilityRole="button" aria-expanded={open}
        accessibilityLabel={count ? `${title}, ${count}` : title}
        onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
        onHoverIn={() => setHovered(true)} onHoverOut={() => setHovered(false)}
        onPress={event => {
          event.stopPropagation();
          const keys = event.nativeEvent as { ctrlKey?: boolean; metaKey?: boolean };
          if (keys.ctrlKey || keys.metaKey) onComment();
          else toggle();
        }}
        style={({ pressed }) => ({
          flex: 1, flexDirection: "row", alignItems: "center", minHeight: 44,
          paddingVertical: compact ? 9 : 11, paddingHorizontal: 4, gap: compact ? 7 : 10,
          borderRadius: 6, borderWidth: 1, borderColor: focused ? accent : "transparent",
          backgroundColor: pressed ? badge : hovered ? hover : "transparent",
        })}>
        <Icon name={open ? "ChevronUp" : "ChevronDown"} size={16} color={accent} />
        <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
          <Text style={{ color: colors.foreground, fontWeight: "600", fontSize: theme.fontSize?.content ?? 15 }}>{title}</Text>
          {!open && !!preview && <Text numberOfLines={1} style={{ color: muted, fontSize: theme.fontSize?.sm ?? 12 }}>{preview}</Text>}
        </View>
        {pending > 0 && <View style={{ flexDirection: "row", gap: 4, alignItems: "center", paddingHorizontal: 6,
          paddingVertical: 3, borderRadius: 6, backgroundColor: badge }}>
          <Icon name="MessageSquareText" size={14} color={accent} />
          <Text style={{ color: accent, fontSize: theme.fontSize?.sm ?? 12, fontWeight: "600" }}>{pending}</Text>
        </View>}
      </Pressable>
      {open && <Pressable accessibilityRole="button" accessibilityLabel={t("commentHeading", { title })}
        onPress={event => { event.stopPropagation(); onComment(); }}
        style={{ width: 44, minHeight: 44, alignItems: "center", justifyContent: "center" }}>
        <Icon name="MessageSquare" size={15} color={muted} />
      </Pressable>}
    </View>
  );
}

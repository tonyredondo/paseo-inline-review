import type { PluginTheme } from "@getpaseo/plugin";
import { useAgents } from "@getpaseo/plugin/client";
import { FlatList, Icon, Modal } from "@getpaseo/plugin/client/ui";
import { useMemo, useState, type ReactElement } from "react";
import { Pressable, Text, View } from "react-native";
import type { ReviewComment } from "../shared/review";
import { readableInk, readingColors } from "./colors";
import { timestampLabel } from "./message-disclosure";
import { collectResources, groupResources, resourceLabels, resourceRange, type pendingScope, type Resource, type ResourceSource } from "./reader-tools";
import type { ReaderRow } from "./resume-history";
import { useReviewTranslation } from "./translations";
import type { QuestionIndex } from "./reader-index";

type Props = {
  theme: PluginTheme;
  host: string;
  loadQuestions(index: QuestionIndex): Promise<QuestionIndex>;
  root?: string | null;
  messages: ReaderRow[];
  results: boolean;
  mode: "options" | "index" | "files" | { files: Resource[] };
  scope?: ReturnType<typeof pendingScope>;
  headings?: (ResourceSource & { title: string })[];
  last?: string;
  select(key: string): void;
  jump(target: ResourceSource): void;
  visit(seq: number): void;
  index(): QuestionIndex;
  close(): void;
  toggle(): void;
  locate(comment: ReviewComment): void;
  open(item: Resource, files: Resource[]): void;
};

function Option({ theme, icon, title, detail, press, checked, selected, expanded, accessibilityLabel }: {
  accessibilityLabel?: string;
  theme: PluginTheme; icon: string | number; title: string; detail?: string; press(): void; checked?: boolean; selected?: boolean; expanded?: boolean;
}) {
  const { colors, fontSize } = theme;
  const { ink, muted, badge, hover } = useMemo(() => readingColors(colors), [colors]);
  const [hovered, setHovered] = useState(false);
  return <Pressable accessibilityRole={checked === undefined ? "button" : "switch"} aria-checked={checked} accessibilityLabel={accessibilityLabel}
    accessibilityState={{ checked, selected, expanded }} onPress={press}
    onHoverIn={() => setHovered(true)} onHoverOut={() => setHovered(false)}
    style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 12,
      paddingVertical: 10, minHeight: typeof icon === "number" ? 44 : 50, borderRadius: 10,
      backgroundColor: pressed || checked || selected || expanded ? badge : hovered ? hover : colors.surface1 })}>
    {typeof icon === "number" ? <Text style={{ color: ink, minWidth: 18, textAlign: "center", fontSize: fontSize?.sm ?? 12,
      fontWeight: "600", fontVariant: ["tabular-nums"] }}>{icon}</Text> : <Icon name={icon} color={ink} size={18} />}
    <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
      <Text numberOfLines={2} style={{ color: colors.foreground, fontWeight: "500", fontSize: fontSize?.base ?? 14 }}>{title}</Text>
      {!!detail && detail !== title && <Text numberOfLines={2} ellipsizeMode="middle"
        style={{ color: muted, fontSize: fontSize?.sm ?? 12, lineHeight: Math.round((fontSize?.sm ?? 12) * 1.4) }}>{detail}</Text>}
    </View>
    {checked === undefined ? <Icon name={selected ? "Check" : expanded ? "ChevronDown" : "ChevronRight"}
      color={selected || expanded ? ink : muted} size={selected ? 17 : 15} /> :
      <View pointerEvents="none" style={{ width: 36, height: 22, padding: 3, borderRadius: 11,
        alignItems: checked ? "flex-end" : "flex-start", backgroundColor: checked ? ink : muted }}>
        <View style={{ width: 16, height: 16, borderRadius: 8, backgroundColor: colors.surface1 }} />
      </View>}
  </Pressable>;
}

function BackLink({ theme, label, press }: { theme: PluginTheme; label: string; press(): void }) {
  const color = readableInk(theme.colors.accent, theme.colors.surface0);
  return <Pressable accessibilityRole="button" onPress={press}
    style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", minHeight: 44, gap: 5, opacity: pressed ? 0.7 : 1 })}>
    <Icon name="ChevronLeft" color={color} size={16} />
    <Text style={{ color, fontSize: theme.fontSize?.base ?? 14, flexShrink: 1 }}>{label}</Text>
  </Pressable>;
}

const icons = { file: "FileText", media: "Play", image: "Image", link: "Link" };
const padding = { gap: 6, padding: 12 };

// Fit a short menu to its contents. Larger collections get their own
// virtualized list instead of mounting every file or comment at once.
function OptionList<T>({ items, header, footer, render, id }: {
  items: T[]; header: ReactElement; footer?: ReactElement; render(item: T, index: number): ReactElement; id(item: T, index: number): string;
}) {
  if (items.length <= 8) return <Modal.Content contentContainerStyle={padding}>
    {header}
    {items.map((item, index) => <View key={id(item, index)}>{render(item, index)}</View>)}
    {footer}
  </Modal.Content>;
  // Keep the actions inside the scroller in landscape. Spacing must be
  // measured with the row. When FlatList's window ends in a gap between
  // cells it can fall back to rendering through the end of the list.
  return <Modal.Content scrollable={false} contentContainerStyle={{ flexShrink: 1, ...padding }}>
    <FlatList data={items} keyExtractor={id} ListHeaderComponent={header} ListFooterComponent={footer} contentContainerStyle={{ paddingBottom: 8 }}
      initialNumToRender={8} windowSize={3} renderItem={({ item, index }) => (
        <View style={{ paddingTop: 6 }}>{render(item, index)}</View>
      )} />
  </Modal.Content>;
}

// Scope relative paths to the sender's working directory. Query only the
// client's existing agents and only while the resource list is open.
function Resources({ host, messages, root, theme, open, back, jump, last, select, mode }: Props & { back(): void }) {
  const t = useReviewTranslation();
  const senders = useMemo(() => new Set(messages.flatMap(row => row.sender && (!row.sender.serverId ||
    row.sender.serverId === host) ? [row.sender.id] : [])), [host, messages]);
  const groups = useAgents({ hosts: [host], where: agent => senders.has(agent.id), groupBy: agent => agent.cwd });
  const files = useMemo(() => {
    if (typeof mode === "object") return mode.files;
    const roots = new Map<string, string>();
    for (const group of groups) for (const peer of group.items) roots.set(peer.id, group.key);
    return collectResources(messages, host, root, roots);
  }, [groups, messages, host, root, mode]);
  const resources = useMemo(() => groupResources(files), [files]);
  const paths = useMemo(() => resourceLabels(resources), [resources]);
  const { colors, fontSize } = theme;
  const color = readableInk(colors.accent, colors.surface0);
  const [expanded, setExpanded] = useState(last);
  const [origins, setOrigins] = useState<Resource>();
  if (origins) return <OptionList items={origins.sources} id={(_, i) => String(i)}
    header={<BackLink theme={theme} press={() => setOrigins(undefined)} label={t("blockResources")} />} render={source => {
      const row = messages.find(row => row.seq === source.seq);
      const when = dateLabel(row?.timestamp);
      return <Option theme={theme} icon="MessageSquare" title={source.label || when || t("openSource")}
        detail={[source.label && when, row?.text.slice(0, 140)].filter(Boolean).join(" · ")} press={() => jump(source)} />;
    }} />;
  function source(item: Resource) {
    if (item.sources.length > 1) setOrigins(item);
    else jump(item.sources[0]);
  }
  const keyOf = ([{ target }]: Resource[]) => typeof target === "string" ? target : target.path;
  const selected = last && resources.find(group => keyOf(group) === last);
  const list = selected ? [selected, ...resources.filter(group => group !== selected)] : resources;
  return <OptionList items={list} id={(_, index) => String(index)} header={<>
    <BackLink theme={theme} press={back} label={t("readerOptions")} />
    {!files.length && <Text style={{ color: colors.foregroundMuted, padding: 12 }}>{t("noResources")}</Text>}
  </>} render={group => {
    const key = keyOf(group);
    const item = group[0];
    const multiple = group.length > 1;
    const path = paths.get(group)!;
    const label = multiple || (path !== key && item.title === key && path)
      ? key.split(/[\\/]/).pop() || key : item.title || t("unnamedImage");
    const range = resourceRange(item);
    const detail = (name: string) => multiple ? t("resourceCount", { count: group.length }) + " · " + name :
      name + (range ? ":" + range : "");
    const go = (entry: Resource) => {
      if (path) select(key);
      open(entry, files);
    };
    const origin = (entry: Resource, name: string) => <Pressable accessibilityRole="button"
      accessibilityLabel={t("openFileSource", { name })} onPress={() => source(entry)}
      style={{ minWidth: 44, minHeight: 44, alignItems: "center", justifyContent: "center" }}>
      <Icon name="MessageSquareText" size={16} color={color} />
    </Pressable>;
    return <View style={{ gap: 6 }}>
      <View style={{ flexDirection: "row", alignItems: "center" }}>
        <View style={{ flex: 1 }}>
          <Option theme={theme} icon={icons[item.kind]} title={label} detail={detail(path)}
            accessibilityLabel={path && path !== key ? label + " · " + detail(key) : undefined}
            expanded={multiple ? expanded === key : undefined}
            press={() => multiple ? setExpanded(expanded === key ? undefined : key) : go(item)} />
        </View>
        {!multiple && origin(item, label)}
      </View>
      {multiple && expanded === key && <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
        {group.map((entry, index) => {
          const line = resourceRange(entry);
          const title = entry.title && !entry.title.includes(label) ? entry.title : "";
          const name = [title, line].filter(Boolean).join(" · ") || label;
          return <View key={index} style={{ maxWidth: "100%", flexDirection: "row", borderRadius: 9, backgroundColor: colors.surface2 }}>
            <Pressable accessibilityRole="button" onPress={() => go(entry)}
              accessibilityLabel={line ? t("openLine", { name: title || label, range: line }) : name}
              style={{ flexShrink: 1, justifyContent: "center", paddingHorizontal: 10, minHeight: 44 }}>
              <Text numberOfLines={2} style={{ color: colors.foreground, fontSize: fontSize?.sm ?? 12 }}>{name}</Text>
            </Pressable>
            {origin(entry, name)}
          </View>;
        })}
      </View>}
    </View>;
  }} />;
}

function dateLabel(timestamp?: string) {
  const date = new Date(timestamp ?? "");
  return Number.isFinite(date.getTime()) ? date.toLocaleDateString() + " · " + timestampLabel(date) : "";
}

function Questions({ index, theme, loadQuestions, messages, visit, back }: Props & { back(): void }) {
  const t = useReviewTranslation();
  const [page, setPage] = useState(index);
  const [status, setStatus] = useState<"ready" | "loading" | "failed">("ready");
  const load = async () => {
    if (!page.cursor || status === "loading") return;
    setStatus("loading");
    try {
      setPage(await loadQuestions(page));
      setStatus("ready");
    } catch { setStatus("failed"); }
  };
  return <OptionList items={page.items} id={q => String(q.seq)} header={
    <BackLink theme={theme} press={back} label={t("readerOptions")} />
  } footer={page.cursor && <Pressable accessibilityRole="button" disabled={status === "loading"} onPress={() => void load()}
    style={{ minHeight: 48, justifyContent: "center", alignItems: "center" }}>
    <Text style={{ color: readableInk(theme.colors.accent, theme.colors.surface0) }}>
      {t(status === "loading" ? "loading" : status === "failed" ? "retry" : "moreQuestions")}
    </Text>
  </Pressable>} render={q => {
    const current = q.seq === messages[0].seq;
    const detail = [current && t("currentBlock"), dateLabel(q.timestamp), q.photos && t("updatesPhotos", { count: q.photos }),
      q.comments && t("commentCount", { count: q.comments })].filter(Boolean).join(" · ");
    return <Option theme={theme} icon={q.comments ? "MessageSquareQuote" : q.photos ? "Images" : "MessageSquare"}
      title={q.preview || t("attachmentOnly")} detail={detail} press={() => visit(q.seq)} selected={current} />;
  }} />;
}

function Options({ theme, results, scope, locate, toggle, files, showIndex, headings, jump }: Props & { files(): void; showIndex(): void }) {
  const t = useReviewTranslation();
  const groups = [
    { title: t("thisBlock"), entries: scope?.visible ?? [] },
    { title: t("filtered"), entries: scope?.hidden ?? [] },
    { title: t("otherBlocks"), entries: scope?.elsewhere ?? [] },
  ];
  const entries = groups.flatMap(group => group.entries);
  const heading = { marginTop: 12, marginBottom: 6, color: readableInk(theme.colors.foregroundMuted, theme.colors.surface0),
    fontSize: theme.fontSize?.sm ?? 12, fontWeight: "600" } as const;
  return <OptionList items={entries} id={item => item.id} header={<View style={{ gap: 6 }}>
      <Option theme={theme} title={t("resultsOnly")} detail={t("resultsSummary")} icon="ListFilter" checked={results} press={toggle} />
      <Option theme={theme} title={t("questions")} icon="ListOrdered" press={showIndex} />
      <Option theme={theme} title={t("blockResources")} icon="Paperclip" press={files} />
      {!!headings?.length && <View style={{ gap: 3 }}>
        <Text accessibilityRole="header" style={heading}>{t("headingList")}</Text>
        {headings.map((item, index) => <Option key={index} theme={theme} title={item.title} icon={index + 1}
          press={() => jump(item)} />)}
      </View>}
    </View>} render={item => {
      const group = groups.find(g => g.entries[0] === item);
      return <View>
        {group && <Text accessibilityRole="header" style={heading}>
          {group.title} · {t("pendingCount", { count: group.entries.length })}
        </Text>}
        <Option theme={theme} title={item.text} icon="MessageSquareText" press={() => locate(item)}
          detail={[dateLabel(item.createdAt), item.paragraphText.slice(0, 150)].filter(Boolean).join(" · ")} />
      </View>;
    }} />;
}

export function ReaderMenu(props: Props) {
  const t = useReviewTranslation();
  const [mode, show] = useState(props.mode);
  const back = () => show("options");
  const title = typeof mode === "object" ? "newFiles" : mode === "files" ? "blockResources"
    : mode === "index" ? "questions" : "readerOptions";
  return <Modal title={t(title)}
    open onOpenChange={open => { if (!open) props.close(); }}>
    {mode === "files" || typeof mode === "object" ? <Resources {...props} mode={mode} back={back} /> :
      mode === "index" ? <Questions {...props} back={back} /> :
      <Options {...props} files={() => show("files")} showIndex={() => show("index")} />}
  </Modal>;
}

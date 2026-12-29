import type { PluginTheme } from "@getpaseo/plugin";
import { useAgents } from "@getpaseo/plugin/client";
import { FlatList, Icon, Modal } from "@getpaseo/plugin/client/ui";
import { useMemo, useState, type ReactElement } from "react";
import { Pressable, Text, View } from "react-native";
import type { ReviewComment } from "../shared/review";
import { readableInk, withAlpha } from "./colors";
import { timestampLabel } from "./message-disclosure";
import { collectResources, splitPending, type Resource } from "./reader-tools";
import type { ReaderRow } from "./resume-history";
import { useReviewTranslation } from "./translations";
import { usePendingComments } from "./use-review";

type Props = {
  theme: PluginTheme;
  host: string;
  agent: string;
  root?: string | null;
  messages: ReaderRow[];
  results: boolean;
  close(): void;
  toggle(): void;
  locate(comment: ReviewComment): void;
  open(item: Resource, files: Resource[]): void;
};

function Option({ theme, icon, title, detail, press, checked }: {
  theme: PluginTheme; icon: string; title: string; detail?: string; press(): void; checked?: boolean;
}) {
  const { colors, fontSize } = theme;
  const ink = readableInk(colors.accent, colors.surface1);
  return <Pressable accessibilityRole={checked === undefined ? "button" : "switch"} aria-checked={checked}
    accessibilityState={checked === undefined ? undefined : { checked }} onPress={press}
    style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 12, padding: 12, minHeight: 52,
      backgroundColor: pressed || checked ? withAlpha(ink, 0.1) : colors.surface1, borderRadius: 10 })}>
    <Icon name={icon} color={ink} size={18} />
    <View style={{ flex: 1, gap: 3 }}>
      <Text numberOfLines={2} style={{ color: colors.foreground, fontWeight: "500", fontSize: fontSize?.base ?? 14 }}>{title}</Text>
      {!!detail && detail !== title && <Text numberOfLines={2} ellipsizeMode="middle"
        style={{ color: readableInk(colors.foregroundMuted, colors.surface1), fontSize: fontSize?.sm ?? 12 }}>{detail}</Text>}
    </View>
    <Icon name={checked === undefined ? "ChevronRight" : checked ? "CircleCheck" : "Circle"}
      color={checked ? ink : colors.foregroundMuted} size={checked === undefined ? 14 : 18} />
  </Pressable>;
}

const icons = { file: "FileText", media: "Play", image: "Image", link: "Link" };
const padding = { gap: 6, padding: 12 };

// Fit a short menu to its contents. Larger collections get their own
// virtualized list instead of mounting every file or comment at once.
function OptionList<T>({ items, header, render, id }: {
  items: T[]; header: ReactElement; render(item: T, index: number): ReactElement; id(item: T, index: number): string;
}) {
  if (items.length <= 8) return <Modal.Content contentContainerStyle={padding}>
    {header}
    {items.map((item, index) => <View key={id(item, index)}>{render(item, index)}</View>)}
  </Modal.Content>;
  // Keep the actions inside the scroller in landscape. Spacing must be
  // measured with the row. When FlatList's window ends in a gap between
  // cells it can fall back to rendering through the end of the list.
  return <Modal.Content scrollable={false} contentContainerStyle={{ flexShrink: 1, ...padding }}>
    <FlatList data={items} keyExtractor={id} ListHeaderComponent={header} contentContainerStyle={{ paddingBottom: 8 }}
      initialNumToRender={8} windowSize={3} renderItem={({ item, index }) => (
        <View style={{ paddingTop: 6 }}>{render(item, index)}</View>
      )} />
  </Modal.Content>;
}

// Scope relative paths to the sender's working directory. Query only the
// client's existing agents and only while the resource list is open.
function Resources({ host, messages, root, theme, open, back }: Props & { back(): void }) {
  const t = useReviewTranslation();
  const senders = useMemo(() => new Set(messages.flatMap(row => row.sender && (!row.sender.serverId ||
    row.sender.serverId === host) ? [row.sender.id] : [])), [host, messages]);
  const groups = useAgents({ hosts: [host], where: agent => senders.has(agent.id), groupBy: agent => agent.cwd });
  const files = useMemo(() => {
    const roots = new Map<string, string>();
    for (const group of groups) for (const peer of group.items) roots.set(peer.id, group.key);
    return collectResources(messages, host, root, roots);
  }, [groups, messages, host, root]);
  const color = readableInk(theme.colors.accent, theme.colors.surface0);
  return <OptionList items={files} id={(_, index) => String(index)} header={<>
    <Pressable accessibilityRole="button" onPress={back}
      style={{ flexDirection: "row", alignItems: "center", minHeight: 44, gap: 6 }}>
      <Icon name="ChevronLeft" color={color} size={16} /><Text style={{ color }}>{t("readerOptions")}</Text>
    </Pressable>
    {!files.length && <Text style={{ color: theme.colors.foregroundMuted, padding: 12 }}>{t("noResources")}</Text>}
  </>} render={item => {
      const { target } = item;
      const path = typeof target === "string" ? /^data:/i.test(target) ? undefined : target
        : target.path + (target.lineStart ? ":" + target.lineStart : "");
      return <Option theme={theme} icon={icons[item.kind]} title={item.title || t("unnamedImage")}
        detail={path} press={() => open(item, files)} />;
    }} />;
}

function Options({ theme, agent, results, messages, locate, toggle, files }: Props & { files(): void }) {
  const t = useReviewTranslation();
  const pending = usePendingComments(agent);
  const { here, elsewhere } = useMemo(() => splitPending(messages, pending), [messages, pending]);
  return <OptionList items={here.concat(elsewhere)} id={item => item.id} header={<View style={{ gap: 6 }}>
      <Option theme={theme} title={t("resultsOnly")} detail={t("resultsSummary")} icon="ListFilter" checked={results} press={toggle} />
      <Option theme={theme} title={t("blockResources")} icon="Paperclip" press={files} />
    </View>} render={(item, index) => {
      const local = index < here.length;
      const time = new Date(item.createdAt);
      const label = Number.isFinite(time.getTime()) ? timestampLabel(time) : "";
      return <View>
        {(!index || index === here.length) && <Text accessibilityRole="header"
          style={{ marginTop: 16, marginBottom: 8, color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 }}>
          {t(local ? "thisBlock" : "otherBlocks")} · {t("pendingCount", { count: local ? here.length : elsewhere.length })}
        </Text>}
        <Option theme={theme} title={item.text} icon="MessageSquareText" press={() => locate(item)}
          detail={[label, item.paragraphText.slice(0, 150)].filter(Boolean).join(" · ")} />
      </View>;
    }} />;
}

export function ReaderMenu(props: Props) {
  const t = useReviewTranslation();
  const [files, showFiles] = useState(false);
  return <Modal title={t(files ? "blockResources" : "readerOptions")} open onOpenChange={open => { if (!open) props.close(); }}>
    {files ? <Resources {...props} back={() => showFiles(false)} /> : <Options {...props} files={() => showFiles(true)} />}
  </Modal>;
}

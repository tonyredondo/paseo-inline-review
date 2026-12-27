import type { RpcOutput } from "@getpaseo/plugin";
import { useRpc, useTabState, useWorkspaceLayout, type PluginAgentPanelProps, type PluginHostProps } from "@getpaseo/plugin/client";
import { FlatList, Icon, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { z } from "zod";
import { listFolderRpc, type FolderEntry } from "../shared/folders";
import { openLocalFileRpc } from "../shared/review";
import { readableInk } from "./colors";
import { type folderParams, openFileTab } from "./file-tabs";
import { useReviewTranslation } from "./translations";
import { useCopy } from "./use-copy";
import { hasTouchInput } from "./web";

type Surface = Pick<PluginHostProps, "theme" | "layout">;
const location = z.object({ source: z.string(), revision: z.number(), path: z.string() });

// Paths here are already absolute and normalized on the originating daemon.
// In particular, a backslash in a POSIX filename is not a separator.
function parts(path: string) {
  const separator = /^[a-z]:\\/i.test(path) ? "\\" : "/";
  const root = /^[a-z]:[\\/]/i.test(path) ? 3 : 1;
  const at = path.lastIndexOf(separator);
  return {
    name: path.slice(at + 1) || path,
    parent: path.length > root ? path.slice(0, Math.max(at, root)) : null,
    prefix: path.endsWith(separator) ? path : path + separator,
  };
}

export function FolderPanel({ params, tab, revision, workspaceId, theme, layout }: PluginAgentPanelProps<z.infer<typeof folderParams>>) {
  const workspace = useWorkspaceLayout(workspaceId);
  const toast = useToast();
  const t = useReviewTranslation();
  const source = params.path;
  const [saved, save] = useTabState(tab, location, { source, revision, path: source });
  const path = saved.source === source && saved.revision === revision ? saved.path : source;
  const { setTitle } = tab;
  useEffect(() => { setTitle(layout.compact ? null : parts(path).name); }, [layout.compact, path, setTitle]);
  function open(path: string) {
    if (!openFileTab(workspace, params.agentId, { path }, null, false,
      { touchTablet: !layout.compact && hasTouchInput(layout), fromExplorer: true })) {
      toast.error(t("openError"));
      return;
    }
    if (layout.compact) workspace.explorer.hide();
  }
  return <FolderBrowser key={revision} initialPath={path} home={params.home} {...{ layout, theme }}
    onNavigate={path => save({ source, revision, path })} onFile={open} />;
}

export function FolderBrowser({ initialPath, home, onNavigate, onFile, theme, layout }: Surface & {
  initialPath: string; home?: string; onNavigate?(path: string): void; onFile(path: string): void;
}) {
  const t = useReviewTranslation();
  const toast = useToast();
  const inspect = useRpc(openLocalFileRpc);
  const [path, setPath] = useState(initialPath);
  const [query, setQuery] = useState("");
  const [searchFocused, setSearchFocused] = useState(false);
  const [hidden, setHidden] = useState(false);
  const [reload, setReload] = useState(0);
  const { copied, copy } = useCopy(path);
  const { parent, name, prefix } = parts(path);
  const breadcrumb = home && parent && (parent === home || parent.startsWith(parts(home).prefix))
    ? "~" + parent.slice(home.length) : parent;
  const { colors, fontSize } = theme;
  const touch = layout.compact || hasTouchInput(layout);
  const height = touch ? 44 : 32;
  const button = { minWidth: height, minHeight: height, justifyContent: "center", alignItems: "center", borderRadius: 8 } as const;
  const row = { flexDirection: "row", alignItems: "center" } as const;
  const muted = readableInk(colors.foregroundMuted, colors.surface0);
  const accent = readableInk(colors.accent, colors.surface0);
  const action = useRef(0);
  useEffect(() => () => { action.current++; }, [path, query, hidden, reload]);

  function navigate(next: string) {
    action.current++;
    setQuery("");
    setPath(next);
    onNavigate?.(next);
  }

  async function select(entry: FolderEntry) {
    const request = ++action.current;
    const next = prefix + entry.name;
    if (entry.kind === "folder") return navigate(next);
    if (entry.kind === "file") return onFile(next);
    // A symlink can point outside this listing. Resolve only the one tapped.
    const result = await inspect({ mode: "inspect", path: next }).catch(() => null);
    if (request !== action.current) return;
    if (!result?.ok) toast.error(t("openError"));
    else if (result.directory) navigate(next);
    else onFile(next);
  }

  return <View style={{ flex: 1, backgroundColor: colors.surface0 }}>
    <View style={{ padding: 8, gap: 6, borderBottomWidth: 1, borderColor: colors.border }}>
      <View style={row}>
        {parent && <Pressable accessibilityRole="button" accessibilityLabel={t("parentFolder")}
          onPress={() => navigate(parent)} style={button}>
          <Icon name="ArrowUp" size={18} color={colors.foreground} />
        </Pressable>}
        <View style={{ flex: 1, minWidth: 0, gap: 2, paddingHorizontal: 4 }}>
          <Text numberOfLines={1} ellipsizeMode="middle" style={{ fontSize: fontSize?.base ?? 14,
            fontWeight: "600", color: colors.foreground }}>{name}</Text>
          {parent && breadcrumb && <Text numberOfLines={1} ellipsizeMode="head" style={{ color: muted, fontSize: fontSize?.sm ?? 12 }}>
            {breadcrumb.length > 32 ? "…/" + parts(parent).name : breadcrumb}
          </Text>}
        </View>
        <Pressable accessibilityRole="button" accessibilityLabel={t(copied ? "copied" : "copyFolder")}
          onPress={copy} style={button}>
          <Icon name={copied ? "Check" : "Copy"} size={16} color={copied ? accent : muted} />
        </Pressable>
        <Pressable accessibilityRole="button" accessibilityLabel={t("refresh")} onPress={() => setReload(n => n + 1)} style={button}>
          <Icon name="RefreshCw" size={16} color={muted} />
        </Pressable>
      </View>
      <View style={{ ...row, gap: 4 }}>
        <View style={{ ...row, flex: 1, minWidth: 0, backgroundColor: colors.surface1, borderRadius: 9, paddingLeft: 10,
          borderWidth: 1, borderColor: searchFocused ? accent : "transparent" }}>
          <Icon name="Search" size={16} color={muted} />
          <TextInput value={query} onChangeText={setQuery} accessibilityLabel={t("searchFolder")} maxLength={512}
            onFocus={() => setSearchFocused(true)} onBlur={() => setSearchFocused(false)}
            autoCorrect={false} autoCapitalize="none" returnKeyType="search" placeholder={t("searchFolder")}
            placeholderTextColor={muted} style={{ flex: 1, minWidth: 0, minHeight: height, paddingHorizontal: 8,
              outlineWidth: 0, fontSize: Math.max(touch ? 16 : 0, fontSize?.base ?? 14), color: colors.foreground }} />
          {!!query && <Pressable accessibilityRole="button" accessibilityLabel={t("clear")} onPress={() => setQuery("")} style={button}>
            <Icon name="X" size={16} color={muted} />
          </Pressable>}
        </View>
        <Pressable accessibilityRole="button" accessibilityLabel={t(hidden ? "hideHidden" : "showHidden")}
          accessibilityState={{ selected: hidden }} onPress={() => setHidden(value => !value)} style={button}>
          <Icon name={hidden ? "EyeOff" : "Eye"} size={17} color={hidden ? accent : muted} />
        </Pressable>
      </View>
    </View>
    <Listing key={JSON.stringify([path, query.trim(), hidden, reload])}
      {...{ theme, path, hidden, touch, select }} query={query.trim()} showHidden={() => setHidden(true)} />
  </View>;
}

type ListingError = Extract<RpcOutput<typeof listFolderRpc>, { ok: false }>["reason"];

function Listing({ path, hidden, query, theme, touch, select, showHidden }: Pick<Surface, "theme"> & {
  path: string; hidden: boolean; query: string; touch: boolean; select(entry: FolderEntry): void; showHidden(): void;
}) {
  const t = useReviewTranslation();
  const list = useRpc(listFolderRpc);
  const [entries, setEntries] = useState<FolderEntry[]>([]);
  const [more, setMore] = useState(false);
  const [onlyHidden, setOnlyHidden] = useState(false);
  const [error, setError] = useState<ListingError>();
  const [busy, setBusy] = useState(true);
  const [page, setPage] = useState<{ after?: FolderEntry }>({});
  const { colors, fontSize } = theme;
  const accent = readableInk(colors.accent, colors.surface0);
  const muted = readableInk(colors.foregroundMuted, colors.surface0);

  useEffect(() => {
    let active = true;
    async function load() {
      const result = await list({ path, query, hidden, after: page.after }).catch(() => null);
      if (!active) return;
      if (result?.ok) {
        setEntries(previous => page.after ? [...previous, ...result.entries] : result.entries);
        setMore(result.more);
        setOnlyHidden(!page.after && !result.entries.length && result.hiddenMatches);
      } else setError(result?.reason ?? "unavailable");
      setBusy(false);
    }
    const timer = query && !page.after ? setTimeout(load, 180) : undefined;
    if (timer === undefined) void load();
    return () => { active = false; clearTimeout(timer); };
  }, [list, path, hidden, query, page]);

  const label = { color: muted, fontSize: fontSize?.base ?? 14, textAlign: "center" } as const;
  const footer = <View style={{ alignItems: "center", padding: 16 }}>
    {busy ? <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
      <ActivityIndicator size="small" color={muted} />
      <Text style={label} accessibilityLiveRegion="polite">{t(query ? "searchingFolder" : "loading")}</Text>
    </View> : <>
      {error ? <Text style={label} accessibilityLiveRegion="polite">
        {t(error === "missing" ? "folderMissing" : error === "denied" ? "folderDenied" : "folderError")}
      </Text> : !entries.length && <Text style={label} accessibilityLiveRegion="polite">
        {t(onlyHidden ? "onlyHidden" : query ? "noMatches" : "emptyFolder")}
      </Text>}
      {onlyHidden && <Pressable accessibilityRole="button" onPress={showHidden} style={{ minHeight: 44, justifyContent: "center" }}>
        <Text style={{ ...label, color: accent }}>{t("showHidden")}</Text>
      </Pressable>}
      {(error || more) && <Pressable accessibilityRole="button" onPress={() => {
        setBusy(true);
        setError(undefined);
        setPage({ after: entries.at(-1) });
      }} style={{ minHeight: 44, justifyContent: "center" }}>
        <Text style={{ ...label, color: accent }}>{t(error ? "retry" : "moreFiles")}</Text>
      </Pressable>}
    </>}
  </View>;
  return <FlatList data={entries} keyExtractor={item => item.name} initialNumToRender={28}
    windowSize={5} keyboardShouldPersistTaps="handled" ListFooterComponent={footer}
    contentContainerStyle={{ padding: 6, paddingBottom: 24 }}
    renderItem={({ item }) => <Entry {...{ item, theme, select, touch, muted, accent }} />} />;
}

function Entry({ item, theme, select, touch, muted, accent }: Pick<Surface, "theme"> & {
  item: FolderEntry; select(entry: FolderEntry): void; touch: boolean; muted: string; accent: string;
}) {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const folder = item.kind === "folder";
  const icon = folder ? "Folder" : item.kind === "link" ? "Link" :
    /\.(mp4|mov|webm|m4v|mkv)$/i.test(item.name) ? "Film" :
    /\.(mp3|wav|ogg|m4a|flac)$/i.test(item.name) ? "Music" :
    /\.(jpe?g|png|gif|webp|heic|avif|svg)$/i.test(item.name) ? "Image" :
    /\.(zip|gz|tar|7z)$/i.test(item.name) ? "FileArchive" : "FileText";
  // React Native Web truncates at the end even with ellipsizeMode="middle".
  const extension = !folder && item.name.match(/^.+(\.[a-z0-9]{1,10})$/i)?.[1];
  const text = { color: theme.colors.foreground, fontSize: theme.fontSize?.base ?? 14 };
  return <Pressable accessibilityRole="button" accessibilityLabel={item.name} onPress={() => select(item)}
    onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
    onHoverIn={() => setHovered(true)} onHoverOut={() => setHovered(false)}
    style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 10,
      borderWidth: 1, borderColor: focused ? accent : "transparent", outlineWidth: 0, minHeight: touch ? 46 : 32,
      borderRadius: 7, backgroundColor: pressed || hovered ? theme.colors.surface1 : "transparent" })}>
    <Icon name={icon} size={touch ? 18 : 16} color={folder ? accent : muted} />
    <View style={{ flex: 1, minWidth: 0, flexDirection: "row" }}>
      <Text numberOfLines={1} style={{ ...text, flexShrink: 1, minWidth: 0 }}>
        {extension ? item.name.slice(0, -extension.length) : item.name}
      </Text>
      {!!extension && <Text style={text}>{extension}</Text>}
    </View>
    {folder && <Icon name="ChevronRight" size={15} color={muted} />}
  </Pressable>;
}

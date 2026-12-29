import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import type { ReactNode } from "react";
import { ActivityIndicator, Pressable, Text, View, type TextStyle } from "react-native";
import { readableInk } from "./colors";

/** Web truncates at the end even with ellipsizeMode="middle". Keep a real
 * suffix separate and expose the original, unabridged name just once. */
export function fileLabel(name: string, style: TextStyle, directory = false) {
  const suffix = !directory && name.match(/^.+(\.[a-z0-9]{1,10})$/i)?.[1];
  return <>
    <Text numberOfLines={1} accessibilityLabel={name} style={{ ...style, minWidth: 0, flexShrink: 1 }}>
      {suffix ? name.slice(0, -suffix.length) : name}
    </Text>
    {!!suffix && <Text aria-hidden importantForAccessibility="no" numberOfLines={1}
      style={{ ...style, flexShrink: 0, maxWidth: "55%" }}>{suffix}</Text>}
  </>;
}

/** Scroll the toolbar with the notice. In a short sheet its open menu
 * can otherwise use up the entire viewport above Retry. */
export function fileNotice({ colors, fontSize }: PluginTheme, kind: "loading" | "error" | "unsupported",
  message: string, retry?: { label: string; press(): void }, panel?: { toolbar: ReactNode; short: boolean }) {
  const error = kind === "error";
  const short = panel?.short;
  const muted = readableInk(colors.foregroundMuted, colors.surface0);
  const size = short ? fontSize?.base ?? 14 : fontSize?.content ?? 14;
  return <ScrollView style={{ flex: 1, minHeight: 0 }} contentContainerStyle={{ flexGrow: 1, gap: 8 }}>
    {panel?.toolbar}
    <View style={{ flexGrow: 1, flexShrink: 0, alignSelf: "center", alignItems: "center", justifyContent: "center",
      width: "100%", maxWidth: short ? 520 : 370, flexDirection: short ? "row" : "column",
      padding: short ? 0 : 12, gap: short ? 8 : 12 }}>
      {kind === "loading" ? <ActivityIndicator size="small" color={muted} /> : short && retry ? null :
        <Icon name={error ? "FileWarning" : "File"} size={28}
          color={error ? readableInk(colors.statusDanger, colors.surface0) : muted} />}
      <Text accessibilityRole={error ? "alert" : undefined} accessibilityLiveRegion="polite"
        style={{ color: error ? colors.foreground : muted, fontSize: size, lineHeight: Math.round(1.45 * size),
          flexShrink: 1, textAlign: short ? "left" : "center" }}>
        {message}
      </Text>
      {retry && <Pressable accessibilityRole="button" onPress={retry.press}
        style={{ minHeight: 44, paddingHorizontal: short ? 12 : 18, borderRadius: 9, backgroundColor: colors.surface2, justifyContent: "center" }}>
        <Text style={{ color: readableInk(colors.accent, colors.surface2), fontSize: size, fontWeight: "600" }}>{retry.label}</Text>
      </Pressable>}
    </View>
  </ScrollView>;
}

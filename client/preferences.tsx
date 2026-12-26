import { readableInk } from "./colors";
import { defineSettings } from "@getpaseo/plugin";
import { useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Loading, SettingsRow, SettingsSection, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { Pressable, Text } from "react-native";
import { z } from "zod";
import { useReviewTranslation } from "./translations";

export const defaultPreferences = { showSend: true, showFooter: false, nativeFiles: true, readInParts: true };
export const preferences = defineSettings({
  id: "appearance",
  scope: "device",
  version: 1,
  schema: z.object({
    showSend: z.boolean().default(defaultPreferences.showSend),
    showFooter: z.boolean().default(defaultPreferences.showFooter),
    nativeFiles: z.boolean().default(defaultPreferences.nativeFiles),
    readInParts: z.boolean().default(defaultPreferences.readInParts),
  }),
});

export function usePreferences() {
  const state = useSettings(preferences);
  return state.status === "ready" ? state.values : defaultPreferences;
}

export function Preferences({ theme }: PluginSurfaceProps) {
  const state = useSettings(preferences);
  const t = useReviewTranslation();
  if (state.status === "loading") return <Loading />;
  const error = state.status === "ready" ? state.saveError : state.error;
  return (
    <SettingsSection title={t("device")}>
      {state.status === "ready" && (Object.keys(defaultPreferences) as Array<keyof typeof defaultPreferences>).map(key => (
        <SettingsSwitch
          key={key}
          label={t(key)}
          value={state.values[key]}
          disabled={state.saving}
          onValueChange={value => { void state.save({ ...state.values, [key]: value }, state.revision); }}
        />
      ))}
      {error && (
        <SettingsRow label={t("preferences")} error={error}>
          <Pressable accessibilityRole="button" disabled={state.saving} onPress={() => {
            if (state.status === "invalid") void state.reset();
            else void state.reload();
          }}>
            <Text style={{ color: readableInk(theme.colors.accent, theme.colors.surface1) }}>{t(state.status === "invalid" ? "reset" : "retry")}</Text>
          </Pressable>
        </SettingsRow>
      )}
    </SettingsSection>
  );
}

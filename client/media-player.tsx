import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { HtmlFrame, type HtmlFrameHandle } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { downloadChunkRpc } from "../shared/review";
import { mediaInfoRpc, mediaSegmentRpc } from "../shared/media";
import { createPlayback, type Media, type Failure } from "./playback";
import { readableInk } from "./colors";
import { playerDocument } from "./player-document";
import { useReviewTranslation } from "./translations";

export function MediaPlayer(props: Media & { theme: PluginTheme; retry(): void }) {
  const t = useReviewTranslation();
  const { colors } = props.theme;
  const read = useRpc(downloadChunkRpc);
  const info = useRpc(mediaInfoRpc);
  const segment = useRpc(mediaSegmentRpc);
  const frame = useRef<HtmlFrameHandle>(null);
  const session = useRef<ReturnType<typeof createPlayback> | null>(null);
  // Some Paseo builds render a native placeholder and never start a frame.
  // Only cover it once the playback document confirms it can receive data.
  const [progress, setProgress] = useState<number | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);
  useEffect(() => () => { session.current?.stop(); session.current = null; }, []);

  function receive(message: unknown) {
    if ((message as { op?: string } | null)?.op === "ready") {
      session.current?.stop();
      setProgress(0);
      session.current = createPlayback(props, {
        read, info, segment, post: value => frame.current?.postMessage(value), progress: setProgress, failed: setFailure,
      });
    }
    void session.current?.receive(message);
  }

  if (failure) return (
    <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 8, padding: 16 }}>
      <Text accessibilityRole="alert" style={{ textAlign: "center", color: colors.foreground }}>{t(failure)}</Text>
      {failure === "mediaError" && <Pressable accessibilityRole="button" onPress={props.retry}
        style={{ minHeight: 44, paddingHorizontal: 16, justifyContent: "center" }}>
        <Text style={{ color: readableInk(colors.accent, colors.surface0) }}>{t("retry")}</Text>
      </Pressable>}
    </View>
  );
  return (
    <View style={{ flex: 1, minHeight: 0, borderRadius: 10, overflow: "hidden" }}>
      <HtmlFrame html={playerDocument} ref={frame} fill scrollEnabled={false} onMessage={receive}
        onError={() => { session.current?.stop(); setFailure("mediaError"); }} />
      {progress !== null && <View pointerEvents="none"
        style={{ position: "absolute", inset: 0, backgroundColor: colors.surface0, alignItems: "center", justifyContent: "center" }}>
        <Text accessibilityLiveRegion="polite" style={{ color: colors.foregroundMuted }}>
          {progress > 0 && progress < 1 ? `${t("loadingPreview")} ${Math.round(progress * 100)}%` : t("loadingPreview")}
        </Text>
      </View>}
    </View>
  );
}

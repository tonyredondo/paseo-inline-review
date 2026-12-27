import { useReviewTranslation } from "./translations";
import type { PluginTheme } from "@getpaseo/plugin";
import { usePaseo, useRpc } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Image, Pressable, ScrollView, View } from "react-native";
import type { UserImageResult } from "../shared/review";
import { localImagePreviewRpc } from "./image-rpc";
import { retainImagePreview } from "./image-preview-store";
import { ImageGallery } from "./image-gallery";

export function UserImageAttachments({ images, theme, compact }: { images: UserImageResult["images"]; theme: PluginTheme; compact: boolean }) {
  const t = useReviewTranslation();
  const scope = usePaseo();
  const load = useRpc(localImagePreviewRpc);
  const [opened, setOpened] = useState<number | null>(null);
  const [previews, setPreviews] = useState<Record<string, string>>({});
  useEffect(() => {
    const releases = images.map(image => retainImagePreview(image.path, load, state => {
      if (state.status === "ready") setPreviews(previous => previous[image.path] === state.dataUri ? previous : { ...previous, [image.path]: state.dataUri });
    }, { maxEdge: 160, quality: 65, scope }));
    return () => { for (const release of releases) release(); };
  }, [images, load, scope]);
  return <>
    <ScrollView horizontal style={{ flexGrow: 0, height: 84, marginBottom: 8 }} contentContainerStyle={{ gap: compact ? 6 : 8 }}>
      {images.map((image, index) => <Pressable key={`${index}:${image.path}`} accessibilityRole="imagebutton" accessibilityLabel={t("openAttachmentAt", { index: index + 1 })} onPress={() => setOpened(index)} style={{ width: 80, height: 80, borderRadius: 8, borderWidth: 1, borderColor: theme.colors.border, backgroundColor: theme.colors.surface0, overflow: "hidden" }}>
        {previews[image.path] ? <Image source={{ uri: previews[image.path] }} resizeMode="cover" style={{ width: "100%", height: "100%" }} /> :
          <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
            <Icon name="Image" size={24} color={theme.colors.foregroundMuted} />
          </View>}
      </Pressable>)}
    </ScrollView>
    {opened !== null ? <ImageGallery key={`${images[opened]?.path}:${opened}`} images={images.map(image => ({ type: "image", url: image.path, alt: image.alt }))} theme={theme} compact={compact} resolveFile={href => ({ path: href })} viewerOnly initialIndex={opened} onViewerClose={() => setOpened(null)} /> : null}
  </>;
}

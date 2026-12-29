import type { PluginTheme } from "@getpaseo/plugin";
import { useActionHandler, useActionScope } from "@getpaseo/plugin/client";
import { TextInput } from "@getpaseo/plugin/client/ui";
import { useState, type RefObject } from "react";
import type { TextInputProps } from "react-native";
import { useReviewTranslation } from "./translations";
import { readableInk } from "./colors";

/** Match the inline editor, the review panel and its optional note. */
export function commentForm({ colors, fontSize }: PluginTheme, touch: boolean) {
  const size = fontSize?.content ?? 14;
  const field = touch ? Math.max(16, size) : size;
  const action = {
    minHeight: touch ? 44 : 34, minWidth: 44, paddingHorizontal: 12, paddingVertical: 6,
    borderRadius: 8, justifyContent: "center", alignItems: "center", flexShrink: 1,
  } as const;
  return {
    input: {
      color: colors.foreground, backgroundColor: colors.surface2,
      borderColor: colors.border, borderWidth: 1, borderRadius: 8, padding: 10,
      fontSize: field, lineHeight: Math.round(1.4 * field), minHeight: 66, textAlignVertical: "top",
    } as const,
    placeholder: readableInk(colors.foregroundMuted, colors.surface2),
    save: { ...action, backgroundColor: colors.accent },
    saveText: { color: readableInk(colors.accentForeground, colors.accent), fontSize: size, fontWeight: "600" } as const,
    cancel: action,
    cancelText: { color: readableInk(colors.foregroundMuted, colors.surface1), fontSize: size },
  };
}

/** Several timeline editors and a panel can be mounted in the same workspace. */
export function CommentInput({
  save, cancel, autoFocus = true, onFocusChange, selectionRef, ...props
}: Pick<TextInputProps, "value" | "defaultValue" | "onChangeText" | "placeholder" | "placeholderTextColor" | "style"> & {
  save(): void;
  cancel(): void;
  autoFocus?: boolean;
  onFocusChange?(focused: boolean): void;
  selectionRef?: RefObject<TextInputProps["selection"]>;
}) {
  const t = useReviewTranslation();
  const [focused, setFocused] = useState(false);
  // Restore a moved draft once. Controlling the selection as the user types
  // would move the caret back to the last selection event.
  const [selection, setSelection] = useState(() => autoFocus ? selectionRef?.current : undefined);
  const scope = useActionScope("comment-editor", { active: focused });
  useActionHandler("save-comment", save, { scope });
  useActionHandler("cancel-comment", cancel, { scope });
  return (
    <TextInput
      {...props}
      accessibilityLabel={t("editComment")}
      selection={selection}
      onSelectionChange={selectionRef ? event => { selectionRef.current = event.nativeEvent.selection; } : undefined}
      onFocus={() => { setSelection(undefined); setFocused(true); onFocusChange?.(true); }}
      onBlur={() => { setFocused(false); onFocusChange?.(false); }}
      multiline
      autoFocus={autoFocus}
    />
  );
}

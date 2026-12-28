import { useActionHandler, useActionScope } from "@getpaseo/plugin/client";
import { TextInput } from "@getpaseo/plugin/client/ui";
import { useState, type RefObject } from "react";
import type { TextInputProps } from "react-native";
import { useReviewTranslation } from "./translations";

/** Several timeline editors and a panel can be mounted in the same workspace. */
export function CommentInput({
  save, cancel, autoFocus = true, onFocusChange, selectionRef, ...props
}: Pick<TextInputProps, "value" | "defaultValue" | "onChangeText" | "placeholder" | "style"> & {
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

import { useActionHandler, useActionScope } from "@getpaseo/plugin/client";
import { TextInput } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import type { TextInputProps } from "react-native";
import { useReviewTranslation } from "./translations";

/** Several timeline editors and a panel can be mounted in the same workspace. */
export function CommentInput({ save, cancel, ...props }: Pick<TextInputProps, "value" | "onChangeText" | "placeholder" | "style"> & {
  save(): void;
  cancel(): void;
}) {
  const t = useReviewTranslation();
  const [focused, setFocused] = useState(false);
  const scope = useActionScope("comment-editor", { active: focused });
  useActionHandler("save-comment", save, { scope });
  useActionHandler("cancel-comment", cancel, { scope });
  return (
    <TextInput
      {...props}
      accessibilityLabel={t("editComment")}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      multiline
      autoFocus
    />
  );
}

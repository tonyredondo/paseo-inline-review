import { Platform, Text } from "react-native";
import type { StyleProp, TextProps, TextStyle } from "react-native";

// RN Web uses a focusable span for inline links, so Enter has no default click.
function activateLink(event: {
  key: string;
  repeat: boolean;
  defaultPrevented: boolean;
  currentTarget: { click(): void };
  preventDefault(): void;
  stopPropagation(): void;
}) {
  if (event.key !== "Enter" || event.repeat || event.defaultPrevented) return;
  event.preventDefault();
  event.stopPropagation();
  event.currentTarget.click();
}

/**
 * Markdown span primitive. Every platform ends up as a Text:
 * - Web: word-level selectable Texts are rendered by the caller.
 * - Android/iOS: <Text selectable> per span (Paseo's own Android-span model).
 *
 * A vendored react-native-uitextview (native UITextView selection like
 * Paseo's internal renderer) is not possible from a plugin: its codegen
 * module registers RNUITextView/RNUITextViewChild, which the app has already
 * registered - "Tried to register two views with the same name". That requires
 * Paseo to expose uitextview as a host module (upstream discussion 5055).
 */
export function MarkdownSpan({
  style,
  children,
  onPress,
  selectable,
  accessibilityRole,
}: {
  style?: StyleProp<TextStyle>;
  children: React.ReactNode;
  onPress?: TextProps["onPress"];
  selectable?: boolean;
  accessibilityRole?: TextProps["accessibilityRole"];
}) {
  return (
    <Text
      selectable={selectable}
      style={style}
      onPress={onPress}
      accessibilityRole={accessibilityRole}
      {...(Platform.OS === "web" && accessibilityRole === "link" && onPress && { onKeyDown: activateLink })}
    >
      {children}
    </Text>
  );
}

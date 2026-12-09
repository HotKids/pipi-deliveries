import { Text } from "scripting";
import type { ColorStringHex, ColorStringRGBA } from "scripting";

export type WidgetSenderTagColors = {
  background: { light: ColorStringRGBA; dark: ColorStringRGBA };
  foreground: { light: ColorStringHex; dark: ColorStringHex };
};

// An outgoing parcel's 寄 tag on both widget sizes. Owner 2026-12-08 (「保持跟状态词一模一样的框跟圆角
// 然后寄的圆角始终保留 即使状态词没外框」「颜色也跟随」「那就按照 11-27 定的」): it always keeps the
// 3-point continuous corners of the 4×2 status capsule and takes the status colours its call site passes
// (the 4×2 capsule's own fill and text, the 2×2 status word's tint), at the 2026-11-27 size one notch
// below the capsule, never compressed.
// Rendered only for sender rows: the call site leaves it out, because a component may not return null.
export function WidgetSenderTag(props: {
  font: number;
  verticalPadding: number;
  colors: WidgetSenderTagColors;
}) {
  return (
    <Text
      font={props.font}
      fontWeight="medium"
      foregroundStyle={props.colors.foreground}
      padding={{ horizontal: 3.5, vertical: props.verticalPadding }}
      background={props.colors.background}
      clipShape={{
        type: "rect",
        cornerRadius: 3,
        style: "continuous",
      }}
      lineLimit={1}
      fixedSize={{ horizontal: true, vertical: true }}
      layoutPriority={1}
    >
      寄
    </Text>
  );
}

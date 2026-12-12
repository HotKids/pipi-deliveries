import { Text, ZStack } from "scripting";
import type { ColorStringHex, ColorStringRGBA } from "scripting";
import type { measureInk } from "../services/express-capsule";

export type CapsuleReference = Pick<ReturnType<typeof measureInk>, "height">;
export type CapsuleColors = {
  background: { light: ColorStringRGBA; dark: ColorStringRGBA };
  foreground: { light: ColorStringHex; dark: ColorStringHex };
};

export function ExpressCapsule(props: {
  reference: CapsuleReference;
  colors: CapsuleColors;
  status?: string;
  horizontal: number;
  bold?: boolean;
}) {
  const sender = props.status == null;
  const label = props.status ?? "寄";
  return (
    <ZStack
      alignment="center"
      frame={{ height: props.reference.height, alignment: "center" }}
      padding={{ horizontal: props.horizontal }}
      background={{
        style: props.colors.background,
        shape: { type: "rect", cornerRadius: 6, style: "continuous" },
      }}
      fixedSize={{ horizontal: sender, vertical: true }}
      layoutPriority={sender ? 1 : 0}
    >
      <Text
        font={11}
        fontWeight={props.bold ? "bold" : "medium"}
        foregroundStyle={props.colors.foreground}
        lineLimit={1}
        fixedSize={{ horizontal: sender, vertical: true }}
      >
        {label}
      </Text>
    </ZStack>
  );
}

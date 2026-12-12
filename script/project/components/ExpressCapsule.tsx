import { Text, ZStack } from "scripting";
import type { ColorStringHex, ColorStringRGBA } from "scripting";
import { measureInk } from "../services/express-capsule";

export type CapsuleReference = Pick<ReturnType<typeof measureInk>, "height" | "offset">;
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
  const ink = measureInk(label, 11);
  return (
    <ZStack
      frame={{ height: props.reference.height, alignment: "center" }}
      padding={{ horizontal: props.horizontal }}
      background={props.colors.background}
      clipShape={{ type: "rect", cornerRadius: 6, style: "continuous" }}
      offset={{ x: 0, y: props.reference.offset }}
      fixedSize={{ horizontal: sender, vertical: true }}
      layoutPriority={sender ? 1 : 0}
    >
      <Text
        font={11}
        fontWeight={props.bold ? "bold" : "medium"}
        foregroundStyle={props.colors.foreground}
        lineLimit={1}
        fixedSize={{ horizontal: sender, vertical: true }}
        offset={{ x: 0, y: -ink.offset }}
      >
        {label}
      </Text>
    </ZStack>
  );
}

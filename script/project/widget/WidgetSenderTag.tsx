import { ExpressCapsule } from "../components/ExpressCapsule";
import type { CapsuleColors, CapsuleReference } from "../components/ExpressCapsule";

export const SENDER_INSET = 3.5;

export function WidgetSenderTag(props: { reference: CapsuleReference; colors: CapsuleColors }) {
  return <ExpressCapsule reference={props.reference} colors={props.colors} horizontal={SENDER_INSET} />;
}

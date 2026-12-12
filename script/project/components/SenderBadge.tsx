import type { StatusSemantic } from "../models";
import { formatCjkSpacing } from "../services/cjk-spacing";
import { measureInk } from "../services/express-capsule";
import { statusBadgeFillTint, statusTextTint } from "../services/status";
import { ExpressCapsule } from "./ExpressCapsule";

// A loading detail can show a different status while retaining the shipment's colour.
export function SenderBadge(props: { semantic: StatusSemantic; label: string; displayed?: string }) {
  return (
    <ExpressCapsule
      reference={measureInk(formatCjkSpacing(props.displayed ?? props.label), "body")}
      horizontal={6}
      bold
      colors={{
        foreground: statusTextTint(props.semantic, { label: props.label }),
        background: statusBadgeFillTint(props.semantic, { label: props.label }),
      }}
    />
  );
}

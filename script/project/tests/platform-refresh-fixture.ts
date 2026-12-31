import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { formatCjkSpacing } from "../services/cjk-spacing";
import { listHeadline, shipmentPresentationStatus } from "../services/status";
import { shipmentRowLabel } from "../services/ui-state";
import { formatListTime } from "../services/time-presentation";
import type { Shipment } from "../models";

// Periodic recovery and shared browser tests need an actual information gap.
export function platformShipment(now: number, sourceProvider = "jingdong", waybill = "YT000000000813"): Shipment {
  return {
    identity: { id: "fixture-" + waybill, bindingSource: null, sourceOwner: "manual", sourceId: waybill,
      sourceProvider, orderId: "98800000000813", manuallyAdded: false,
      phoneTail: "", courierCode: "YTO", companyName: "YTO", createdAtMs: now - 20000 },
    timeline: { provider: "picker", waybill, courierCode: "YTO", companyName: "YTO", semantic: "TRANSIT",
      statusEventAtMs: now - 10000, latestTimeText: "2026-09-08 13:59", latestDetail: "Synthetic",
      tracks: [{ timeMs: now - 10000, timeText: "2026-09-08 13:59", detail: "Synthetic", statusCode: "", raw: {} }],
      successAtMs: now - 10000 },
    updatedAtMs: now,
  };
}

export function evaluateShipmentRowHeader(shipment: Shipment): {
  statusLabel: string;
  headline: ReturnType<typeof listHeadline>;
  eventTime: string;
} {
  const source = readFileSync(new URL("../components/ShipmentRow.tsx", import.meta.url), "utf8");
  const fnStart = source.indexOf("export function ShipmentRow(");
  const returnStart = source.indexOf("  return (\n    <HStack", fnStart);
  assert.ok(fnStart > 0 && returnStart > fnStart);
  const statusLabel = source.match(/\{(formatCjkSpacing\(sender \? [^}]+)\}/)?.[1];
  assert.ok(statusLabel);
  const strippedHead = stripTypeScriptTypes(
    `${source.slice(fnStart, returnStart).replace(/^export\s+/, "")}\n` +
      `  return { statusLabel: ${statusLabel}, headline, eventTime };\n}`,
  );
  const runRow = new Function(
    "useMemo",
    "shipmentSwipeFeedback",
    "shipmentPresentationStatus",
    "listHeadline",
    "formatListTime",
    "shipmentRowLabel",
    "formatCjkSpacing",
    `${strippedHead}\nreturn ShipmentRow;`,
  )(
    <T>(compute: () => T) => compute(),
    () => ({}),
    shipmentPresentationStatus,
    listHeadline,
    formatListTime,
    shipmentRowLabel,
    formatCjkSpacing,
  ) as (props: {
    shipment: Shipment;
    onOpen: () => void;
    onDelete: () => void;
    onComplete: () => void;
  }) => { statusLabel: string; headline: ReturnType<typeof listHeadline>; eventTime: string };

  return runRow({
    shipment,
    onOpen: () => {},
    onDelete: () => {},
    onComplete: () => {},
  });
}

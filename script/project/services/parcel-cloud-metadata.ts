import type { Shipment } from "../models";
import { shipmentPresentationStatus, timelineLatestEventAt } from "./status";
import { cloudRecordTime } from "./value-guards";
import { matchesParcelMetadataLifecycle, shipmentReuseAnchorAtMs, WAYBILL_REUSE_MIN_GAP_MS } from "./waybill-reuse";

export function integer(value: unknown, minimum = 0): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum;
}

/** Matches Worker `mergeExpressMetadata` (`cloud_records.js:340-382`). */
export function mergeParcelCloudMetadata(
  previous: Record<string, unknown> | undefined,
  incoming: Record<string, unknown>,
): Record<string, unknown> {
  if (!previous) return { ...incoming };
  if (previous.waybill !== incoming.waybill) {
    throw new Error("invalid_cloud_record_payload");
  }
  const prevTerminal = integer(previous.terminalAt, 1) ? previous.terminalAt : 0;
  const nextTerminal = integer(incoming.terminalAt, 1) ? incoming.terminalAt : 0;
  const prevAnchor = integer(previous.anchorAt, 1) ? previous.anchorAt : 0;
  const nextAnchor = integer(incoming.anchorAt, 1) ? incoming.anchorAt : 0;
  if (prevTerminal > 0 && nextAnchor >= prevTerminal + WAYBILL_REUSE_MIN_GAP_MS) {
    return { ...incoming };
  }
  if (nextTerminal > 0 && prevAnchor >= nextTerminal + WAYBILL_REUSE_MIN_GAP_MS) {
    return { ...previous };
  }
  const merged: Record<string, unknown> = {
    ...previous,
    ...incoming,
    anchorAt: prevAnchor > 0 && nextAnchor > 0 ? Math.min(prevAnchor, nextAnchor) : (prevAnchor || nextAnchor),
    terminalAt: Math.max(prevTerminal, nextTerminal),
  };
  if (previous.jdOrderConflict === true || incoming.jdOrderConflict === true ||
      (previous.jdOrderId && incoming.jdOrderId && previous.jdOrderId !== incoming.jdOrderId)) {
    delete merged.jdOrderId;
    merged.jdOrderConflict = true;
  }
  if (typeof previous.productImageUrl === "string") {
    try {
      const host = new URL(previous.productImageUrl).hostname.toLowerCase();
      if (/^img(?:-[1-4])?\.pddpic\.com$/.test(host)) {
        merged.productImageUrl = previous.productImageUrl;
      }
    } catch {
      // Ignore malformed URLs.
    }
  }
  const prevTitle = typeof previous.productName === "string" ? previous.productName : "";
  const nextTitle = typeof incoming.productName === "string" ? incoming.productName : "";
  const prevTitleAt = integer(previous.productNameObservedAt, 1) ? previous.productNameObservedAt : 0;
  const nextTitleAt = integer(incoming.productNameObservedAt, 1) ? incoming.productNameObservedAt : 0;
  if (prevTitle && !nextTitle) {
    merged.productName = prevTitle;
    if (prevTitleAt > 0) merged.productNameObservedAt = prevTitleAt;
    else delete merged.productNameObservedAt;
  } else if (prevTitle && nextTitle) {
    if (prevTitle === nextTitle) {
      merged.productName = prevTitle;
      const chosenAt = prevTitleAt && nextTitleAt ? Math.min(prevTitleAt, nextTitleAt) : (prevTitleAt || nextTitleAt);
      if (chosenAt > 0) merged.productNameObservedAt = chosenAt;
      else delete merged.productNameObservedAt;
    } else if (prevTitleAt > nextTitleAt) {
      merged.productName = prevTitle;
      merged.productNameObservedAt = prevTitleAt;
    } else {
      merged.productName = nextTitle;
      if (nextTitleAt > 0) merged.productNameObservedAt = nextTitleAt;
      else delete merged.productNameObservedAt;
    }
  }
  const before = integer(previous.deliveryEstimateObservedAt, 1) ? previous.deliveryEstimateObservedAt : 0;
  const after = integer(incoming.deliveryEstimateObservedAt, 1) ? incoming.deliveryEstimateObservedAt : 0;
  const same = previous.deliveryEstimate === incoming.deliveryEstimate;
  if (before && (!after || (same ? before <= after : before >= after))) {
    merged.deliveryEstimate = previous.deliveryEstimate;
    merged.deliveryEstimateObservedAt = before;
  }
  return merged;
}

/** Matches Worker `mergeExpressPddLink` (`cloud_records.js:397-409`). */
export function mergeParcelCloudPddLink(
  previous: Record<string, unknown> | undefined,
  incoming: Record<string, unknown>,
): Record<string, unknown> {
  if (!previous) return { ...incoming };
  if (previous.waybill !== incoming.waybill) {
    throw new Error("invalid_cloud_record_payload");
  }
  const prevTerminal = integer(previous.terminalAt, 1) ? previous.terminalAt : 0;
  const nextTerminal = integer(incoming.terminalAt, 1) ? incoming.terminalAt : 0;
  const prevAnchor = integer(previous.anchorAt, 1) ? previous.anchorAt : 0;
  const nextAnchor = integer(incoming.anchorAt, 1) ? incoming.anchorAt : 0;
  if (prevTerminal > 0 && nextAnchor >= prevTerminal + WAYBILL_REUSE_MIN_GAP_MS) {
    return { ...incoming };
  }
  if (nextTerminal > 0 && prevAnchor >= nextTerminal + WAYBILL_REUSE_MIN_GAP_MS) {
    return { ...previous };
  }
  const prevObserved = integer(previous.observedAt, 1) ? previous.observedAt : 0;
  const nextObserved = integer(incoming.observedAt, 1) ? incoming.observedAt : 0;
  const latest = nextObserved > prevObserved ? incoming : previous;
  const shippingId = prevObserved === nextObserved && previous.shippingId !== incoming.shippingId ? "" : latest.shippingId;
  const privacyExtension = previous.shippingId === incoming.shippingId
    ? previous.privacyExtension || incoming.privacyExtension : latest.privacyExtension;
  return {
    waybill: latest.waybill,
    anchorAt: prevAnchor > 0 && nextAnchor > 0 ? Math.min(prevAnchor, nextAnchor) : (prevAnchor || nextAnchor),
    terminalAt: Math.max(prevTerminal, nextTerminal),
    observedAt: Math.max(prevObserved, nextObserved),
    shippingId,
    ...(shippingId && privacyExtension ? { privacyExtension } : {}),
  };
}

export function cloudTime(value: unknown, now: number): number {
  return cloudRecordTime(value, now) ?? 0;
}

export function shipmentTerminalAtMs(shipment: Shipment, anchorAt: number, now: number): number {
  if (shipment.forcedCompletedAtMs && shipment.forcedCompletedAtMs >= anchorAt) {
    return Math.min(now, shipment.forcedCompletedAtMs);
  }
  const semantic = shipmentPresentationStatus(shipment).semantic;
  if (semantic !== "COMPLETED" && semantic !== "CANCELLED") return 0;
  const candidate = Math.max(
    shipment.settledAtMs ?? 0,
    timelineLatestEventAt(shipment.timeline) ?? 0,
    shipment.timeline.statusEventAtMs ?? 0,
  );
  return candidate >= anchorAt ? Math.min(now, candidate) : 0;
}

export function shipmentAnchorAtMs(shipment: Shipment, now: number): number {
  const anchor = shipmentReuseAnchorAtMs(shipment, now) || shipment.identity.createdAtMs || shipment.updatedAtMs;
  return anchor > 0 ? Math.min(now, Math.trunc(anchor)) : 0;
}

export function matchesCloudShipmentLifecycle(
  shipment: Shipment,
  anchorAt: number,
  terminalAt: number,
  now: number,
): boolean {
  if (shipmentReuseAnchorAtMs(shipment, now) > 0) {
    return matchesParcelMetadataLifecycle(shipment, anchorAt, terminalAt, now);
  }
  const localAnchor = shipmentAnchorAtMs(shipment, now);
  const localTerminal = shipmentTerminalAtMs(shipment, localAnchor, now);
  const remoteAnchor = cloudTime(anchorAt, now);
  const remoteTerminal = cloudTime(terminalAt, now);
  if (localAnchor <= 0 || remoteAnchor <= 0) return false;
  if (remoteTerminal > 0 && localAnchor - remoteTerminal >= WAYBILL_REUSE_MIN_GAP_MS) return false;
  if (localTerminal > 0 && remoteAnchor - localTerminal >= WAYBILL_REUSE_MIN_GAP_MS) return false;
  return true;
}

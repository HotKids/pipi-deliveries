import type { Shipment, StatusSemantic } from "../models";
import type { ParcelCloudEnvelope } from "./parcel-cloud-sync";
import type { CloudPddParcel } from "./platform-parcel-merge";
import { cloudTime, matchesCloudShipmentLifecycle } from "./parcel-cloud-metadata";
import { shipmentDetailPhoneTail, timelineLatestEventAt } from "./status";
import { pddDispatchEvent, shipmentStageRank } from "./shipment-policy";
import { cleanString } from "./value-guards";

function dispatchPair(payload: Record<string, unknown>, now: number) {
  const pddDispatchAt = cloudTime(payload.pddDispatchAt, now);
  const pddDispatchText = cleanString(payload.pddDispatchText);
  return pddDispatchAt && Number.isSafeInteger(pddDispatchAt) && pddDispatchText && pddDispatchText.length <= 512
    ? { pddDispatchAt, pddDispatchText } : undefined;
}

export function cloudPddDispatch(payload: Record<string, unknown>, now: number): CloudPddParcel["dispatch"] {
  const pair = dispatchPair(payload, now);
  if (pair) return { shippedAtMs: pair.pddDispatchAt, text: pair.pddDispatchText };
  const shippedAtMs = payload.status === "SHIPPED" ? cloudTime(payload.eventAt, now) : 0;
  return shippedAtMs ? { shippedAtMs } : undefined;
}

// The independent shipping clock identifies the one shareable event, even after carrier pickup.
function localDispatchPair(shipment: Shipment, waybill: string, shippedAtMs: number, now: number) {
  const event = pddDispatchEvent(shipment, waybill, shippedAtMs);
  return event && dispatchPair({ pddDispatchAt: shippedAtMs, pddDispatchText: event.detail }, now);
}

export function pddExpressRecord(
  shipment: Shipment, waybill: string, status: StatusSemantic, anchorAt: number, terminalAt: number, now: number,
  includeDispatch = false, envelope?: ParcelCloudEnvelope,
) {
  const remote = !envelope?.deleted ? envelope?.payload : undefined;
  const completed = status === "COMPLETED" || status === "CANCELLED" || Boolean(shipment.forcedCompletedAtMs);
  const historyAt = completed ? terminalAt || anchorAt : 0;
  const lifecycle = historyAt ? "history" as const : "active" as const;
  const shippedAtMs = cloudTime(shipment.pddImport?.shippedAtMs, now);
  const rawLatestEventAt = timelineLatestEventAt(shipment.timeline) || shipment.timeline.statusEventAtMs || 0;
  const eventAt = shippedAtMs && status === "SHIPPED" ? shippedAtMs : Math.min(now, Math.max(anchorAt, rawLatestEventAt));
  const createdAt = Math.min(now, shipment.identity.createdAtMs > 0 ? shipment.identity.createdAtMs : anchorAt);
  const editedAt = Math.min(now, Math.max(createdAt, shipment.updatedAtMs || eventAt));
  const sameParcel = includeDispatch && remote?.importOrigin === "pdd" && matchesCloudShipmentLifecycle(shipment,
    cloudTime(remote.createdAt, now) || cloudTime(remote.eventAt, now), cloudTime(remote.completedAt, now), now);
  const previous = sameParcel ? dispatchPair(remote, now) : undefined;
  const pair = previous || (includeDispatch ? localDispatchPair(shipment, waybill, shippedAtMs, now) : undefined);
  const priorStage = shipmentStageRank(cleanString(remote?.status) as StatusSemantic);
  const shipped = shipmentStageRank("SHIPPED");
  const restoreStatus = sameParcel && !!shippedAtMs && status === "SHIPPED" &&
    envelope?.lifecycle === "active" && !remote.completedAt &&
    (priorStage < shipped || priorStage === shipped && !remote.eventAt);
  const backfill = !!(sameParcel && pair && !previous || restoreStatus);
  // A projection upgrade can fill a missing fact without replacing a newer carrier record.
  if (backfill && envelope && (editedAt <= envelope.editedAt ||
      !completed && (envelope.lifecycle === "history" || cloudTime(remote?.eventAt, now) > eventAt ||
        priorStage > shipmentStageRank(status)))) {
    return { lifecycle: envelope.lifecycle, historyAt: envelope.historyAt, editedAt: envelope.editedAt,
      payload: { ...remote, ...pair, ...(restoreStatus ? { status, eventAt } : {}) }, backfill };
  }
  const carrierCode = (shipment.identity.courierCode || cleanString(remote?.carrierCode)).slice(0, 32);
  const tail = shipmentDetailPhoneTail(shipment) || shipment.identity.phone || "";
  const remoteTail = cleanString(remote?.phone4);
  const phone4 = /^\d{4}$/.test(tail) ? tail : (/^\d{4}$/.test(remoteTail) ? remoteTail : "");
  const pickup = shipment.pickup;
  const remoteCode = cleanString(remote?.pickupCode);
  const remoteAt = cloudTime(remote?.pickupCapturedAt, now);
  const remoteLocation = cleanString(remote?.pickupLocation);
  const payload = {
    waybill, carrierCode, phone4, importOrigin: "pdd", status, eventAt, createdAt, updatedAt: editedAt,
    ...pair,
    ...(historyAt ? { completedAt: historyAt } : {}),
    ...(pickup?.code.trim() && pickup.capturedAtMs > 0
      ? {
          pickupCode: pickup.code.trim().slice(0, 256),
          ...(pickup.locationName ? { pickupLocation: pickup.locationName.slice(0, 512) } : {}),
          pickupCapturedAt: Math.min(now, pickup.capturedAtMs),
        }
      : remoteCode && remoteAt > 0
        ? {
            pickupCode: remoteCode.slice(0, 256),
            ...(remoteLocation ? { pickupLocation: remoteLocation.slice(0, 512) } : {}),
            pickupCapturedAt: remoteAt,
          }
        : {}),
  };
  return { lifecycle, historyAt, payload, editedAt, backfill };
}

import type { Shipment, StatusSemantic } from "../models";
import type { ParcelCloudEdit, ParcelCloudEnvelope, ParcelCloudSnapshot } from "./parcel-cloud-sync";
import { pddOrderPageId } from "./platform-parcel-data";
import { pddExtension, type CloudPddParcel, type CloudParcelPddLink } from "./platform-parcel-merge";
import { WAYBILL_REUSE_MIN_GAP_MS } from "./waybill-reuse";
import { cloudTime, matchesCloudShipmentLifecycle, parcelDetailRecordId } from "./parcel-cloud-metadata";
import { shipmentDetailPhoneTail, timelineLatestEventAt } from "./status";
import { pddDispatchEvent, shipmentStageRank } from "./shipment-policy";
import { cleanString } from "./value-guards";

export function dispatchPair(payload: Record<string, unknown>, now: number) {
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

const SHIPPING_ID_PATTERN = /^[1-9][0-9]{0,19}$/;

function includesPddOrderId(state: ParcelCloudSnapshot) {
  return state.pddOrderIdSnapshot && state.session?.pddOrderIdSupported;
}

export function cachedPddLink(payload: Record<string, unknown>, waybill: string, anchorAt: number,
  terminalAt: number, state: ParcelCloudSnapshot): CloudParcelPddLink | undefined {
  const shippingId = cleanString(payload.shippingId);
  if (!SHIPPING_ID_PATTERN.test(shippingId)) return;
  const extension = payload.privacyExtension;
  const pddOrderId = includesPddOrderId(state) && pddOrderPageId(payload.pddOrderId);
  return { waybill, anchorAt, terminalAt, shippingId,
    ...(pddOrderId ? { pddOrderId } : {}),
    ...(typeof extension === "string" && /^[0-9]{4}$/.test(extension) ? { privacyExtension: extension } : {}) };
}

export function enqueuePddLink(
  shipment: Shipment, waybill: string, anchorAt: number, terminalAt: number,
  cloudState: ParcelCloudSnapshot, now: number, nextEdits: Record<string, ParcelCloudEdit>,
  enqueueEdit: (recordId: string, type: "express_pdd_link", lifecycle: "active", historyAt: number,
    payload: Record<string, unknown>, editedAt: number) => void,
) {
  const local = shipment.pddImport;
  if (!local) return;
  const shippingId = local.shippingId && SHIPPING_ID_PATTERN.test(local.shippingId) ? local.shippingId : "";
  const orderId = includesPddOrderId(cloudState) && shippingId && local.ownerKey && pddOrderPageId(local.orderId);
  if (!shipment.identity.manuallyAdded || shippingId) {
    const privacyExtension = pddExtension(shipment);
    const linkRecordId = parcelDetailRecordId("parcel-pdd-link:", waybill);
    const existingLink = cloudState.remote[linkRecordId];
    const remoteLinkPayload = existingLink && !existingLink.deleted ? existingLink.payload : undefined;
    const remoteAnchor = remoteLinkPayload ? cloudTime(remoteLinkPayload.anchorAt, now) : 0;
    const remoteTerminal = remoteLinkPayload ? cloudTime(remoteLinkPayload.terminalAt, now) : 0;
    const remoteObserved = remoteLinkPayload ? cloudTime(remoteLinkPayload.observedAt, now) : 0;
    const rawExistingShippingId = cleanString(remoteLinkPayload?.shippingId);
    const existingShippingId = SHIPPING_ID_PATTERN.test(rawExistingShippingId) ? rawExistingShippingId : "";
    const sameLinkLifecycle = remoteLinkPayload
      ? matchesCloudShipmentLifecycle(shipment, remoteAnchor, remoteTerminal, now)
      : false;
    // M-01 (`docs/PDD_MANUAL_FLOW_20261109.md:95-103`): mark-only automatic links without a shipping ID use `observedAt: 1`.
    const localObservedAt = shippingId ? Math.min(now, Math.max(1, anchorAt)) : 1;
    if (remoteLinkPayload && terminalAt > 0 && remoteAnchor >= terminalAt + WAYBILL_REUSE_MIN_GAP_MS) {
      delete nextEdits[linkRecordId];
    } else if (sameLinkLifecycle) {
      const needShippingPush = Boolean(
        shippingId &&
        shippingId !== existingShippingId &&
        ((!existingShippingId && remoteObserved <= 1) || localObservedAt > remoteObserved),
      );
      const needTerminalPush = Boolean(terminalAt > 0 && remoteTerminal < terminalAt);
      const needExtensionPush = privacyExtension && shippingId === existingShippingId &&
        !remoteLinkPayload?.privacyExtension;
      const existingOrder = includesPddOrderId(cloudState) && pddOrderPageId(remoteLinkPayload?.pddOrderId);
      const needOrderPush = orderId && shippingId === existingShippingId && !existingOrder;
      if (!needShippingPush && !needTerminalPush && !needExtensionPush && !needOrderPush) {
        delete nextEdits[linkRecordId];
      } else {
        const mergedAnchorAt = remoteAnchor > 0 ? Math.min(remoteAnchor, anchorAt) : anchorAt;
        const mergedTerminalAt = Math.max(remoteTerminal, terminalAt);
        const mergedShippingId = needShippingPush ? shippingId : existingShippingId;
        const mergedObservedAt = needShippingPush
          ? (remoteObserved <= 1
              ? Math.min(now, Math.max(localObservedAt, remoteObserved + 1))
              : localObservedAt)
          : Math.max(1, remoteObserved);
        const mergedOrder = (mergedShippingId === existingShippingId && existingOrder)
          || (mergedShippingId === shippingId && orderId);
        const mergedExtension = (mergedShippingId === existingShippingId ? cleanString(remoteLinkPayload?.privacyExtension) : "")
          || (mergedShippingId === shippingId ? privacyExtension : "");
        enqueueEdit(linkRecordId, "express_pdd_link", "active", 0, {
          waybill,
          anchorAt: mergedAnchorAt,
          terminalAt: mergedTerminalAt,
          shippingId: mergedShippingId,
          ...(mergedOrder ? { pddOrderId: mergedOrder } : {}),
          ...(mergedExtension ? { privacyExtension: mergedExtension } : {}),
          observedAt: mergedObservedAt,
        }, mergedObservedAt);
      }
    } else {
      enqueueEdit(
        linkRecordId,
        "express_pdd_link",
        "active",
        0,
        {
          waybill,
          anchorAt,
          terminalAt,
          shippingId,
          observedAt: localObservedAt,
          ...(orderId ? { pddOrderId: orderId } : {}),
          ...(privacyExtension ? { privacyExtension } : {}),
        },
        Math.max(anchorAt, localObservedAt),
      );
    }
  }
}

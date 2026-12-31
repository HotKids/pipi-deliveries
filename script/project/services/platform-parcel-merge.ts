import { preferredProductName, retainedProductNames, savedCloudTitle, titleObservation, type ProductName } from "./parcel-product-title";
import type { AppState, DeliveryEstimateOrigin, CloudPddParcelTombstone, ParcelPlatformFields, PddParcelImport, Shipment, TimelinePackage } from "../models";
import { jdOrderNumber } from "./account-app-links";
import { projectedCarrierPresentation } from "./carrier-presentation";
import { resolveCarrierQuery } from "./carrier-query";
import { pendingManualPreviewExpired, pendingManualPreviewShipment } from "./manual-preview";
import { shipmentLifecycleKey } from "./shipment-lifecycle";
import { currentPddCloudOrigin, displayWaybill, hasPddParcelSource, pddDispatchEvent, pddDispatchTime, selectShipmentDetailPresentation, selectShipmentTimeline, unprojectedAccountOrder } from "./shipment-policy";
import { mergeTimelineAuthorities, normalizeWaybill, shipmentDetailPhoneTail, shipmentDetailPresentationStatus, shipmentPresentationStatus } from "./status";
import { matchesParcelMetadataLifecycle } from "./waybill-reuse";
import { cainiaoTitleRank, displayDeliveryEstimate, isCainiaoProbability, pddParcelNativeAppURL, pddShippedAtMs, pddTimelineFromTraces, preferIncomingEstimate, type PlatformParcel } from "./platform-parcel-data";
import { cainiaoProductImageURL, pddProductImageURL } from "./product-image-url";
import { stationDelivery } from "./shipment-policy/status";
import { pickupComparisonKey } from "./parcel-pickup";
import { internationalShipment } from "./international-records";
import { SCRIPT_BINDING_SOURCE } from "./script-source";

export function eligiblePickup(shipment: Shipment): boolean {
  return !shipment.forcedCompletedAtMs && !shipment.identity.sender &&
    shipmentPresentationStatus(shipment).semantic === "WAITING_PICKUP";
}

export function needsStationVisit(row: Shipment): boolean {
  return !row.identity.sender && !row.forcedCompletedAtMs &&
    (eligiblePickup(row) || (shipmentPresentationStatus(row).semantic === "DELIVERY" && stationDelivery(row.timeline)));
}

export function deliveryEstimateApplies(shipment: Shipment): boolean {
  const status = shipmentDetailPresentationStatus(shipment, selectShipmentDetailPresentation(shipment));
  return ["ORDERED", "SHIPPED", "PICKED", "TRANSIT", "DELIVERY"].includes(status.semantic);
}

function orderMatches(shipment: Shipment, parcel: PlatformParcel, owner: string): boolean {
  const ids = parcel.orderIds || [];
  if (parcel.source === "pinduoduo") {
    return shipment.pddImport?.ownerKey === owner && ids.includes(shipment.pddImport.orderId);
  }
  const provider = shipment.identity.sourceProvider?.toLowerCase() || "";
  if (parcel.source === "cainiao" && !["cainiao", "taobao"].includes(provider) ||
      parcel.source === "jingdong" && provider !== "jingdong" ||
      parcel.source === "fengchao") return false;
  return shipment.identity.accountOrder === true &&
    ids.includes(shipment.identity.orderId || shipment.identity.sourceId);
}

export function acceptsCainiaoCarrier(row: Shipment) {
  return (parcel: Pick<PlatformParcel, "carrierCode" | "carrierName">) => {
    if (unprojectedAccountOrder(row) || !(parcel.carrierCode || parcel.carrierName)) return true;
    const carrier = (code = "", name = "") =>
      resolveCarrierQuery(projectedCarrierPresentation(displayWaybill(row), code, name).courierCode)?.standardCode;
    const expected = carrier(row.identity.courierCode, row.identity.companyName);
    const reported = carrier(parcel.carrierCode, parcel.carrierName);
    return !expected || !reported || expected === reported;
  };
}

export function matchPlatformParcel(
  visible: readonly Shipment[], parcel: PlatformParcel, owner: string,
): Shipment | undefined {
  const waybillMatches = parcel.waybill ? visible.filter((shipment) =>
    !internationalShipment(shipment) && !unprojectedAccountOrder(shipment) && displayWaybill(shipment) === parcel.waybill) : [];
  const associated = waybillMatches.length ? waybillMatches : visible.filter((shipment) => orderMatches(shipment, parcel, owner));
  if (associated.length !== 1) return undefined;
  const match = associated[0];
  if (parcel.source === "cainiao" && parcel.waybill && !acceptsCainiaoCarrier(match)(parcel)) return undefined;
  if (parcel.waybill && !unprojectedAccountOrder(match) && parcel.waybill !== displayWaybill(match)) return undefined;
  return match;
}

export function samePlatformTarget(before: Shipment | undefined, after: Shipment): boolean {
  return !!before && shipmentLifecycleKey(before) === shipmentLifecycleKey(after) &&
    displayWaybill(before) === displayWaybill(after);
}

function sameFields(shipment: Shipment, fields: ParcelPlatformFields): boolean {
  const bill = unprojectedAccountOrder(shipment) ? "" : displayWaybill(shipment);
  return fields.waybillGeneration === (shipment.waybillReuseAtMs ?? 0) && fields.waybill === bill;
}

export function cainiaoParcelProductImage(shipment: Shipment, generation: string): string {
  const fields = shipment.platformFields;
  return fields?.cainiaoImage?.generation === generation && sameFields(shipment, fields)
    ? cainiaoProductImageURL(fields.cainiaoImage.url) : "";
}

export function capturedJdOrder(shipment: Shipment, generation: string | undefined): string {
  const fields = shipment.platformFields;
  return generation && fields?.jdOrder?.generation === generation && sameFields(shipment, fields)
    ? fields.jdOrder.id : "";
}

export function hasLocalParcelTitle(shipment: Shipment): boolean {
  const fields = shipment.platformFields;
  return Boolean(fields && sameFields(shipment, fields) && (fields.manualTitle || fields.title?.text));
}

/** JD shopping orders can expose a verified product before a carrier issues a waybill. */
export function jdShoppingOrder(row: Shipment): string {
  const id = row.identity;
  if (id.bindingSource !== SCRIPT_BINDING_SOURCE || id.manuallyAdded || id.sender ||
      id.sourceProvider?.toLowerCase() !== "jingdong" || !unprojectedAccountOrder(row) ||
      (id.orderId && id.sourceId !== id.orderId) || shipmentPresentationStatus(row).semantic === "CANCELLED") return "";
  return jdOrderNumber(id.sourceId, "");
}

export function jdOrderFor(owner: Shipment, attached: readonly Shipment[], generation: string | undefined): string {
  const waybill = unprojectedAccountOrder(owner) ? "" : displayWaybill(owner);
  const orders = new Set<string>();
  for (const { identity } of [owner, ...attached]) {
    if (identity.sourceProvider?.toLowerCase() !== "jingdong") continue;
    const id = jdOrderNumber(identity.orderId || (identity.accountOrder ? identity.sourceId : ""), waybill);
    if (id) orders.add(id);
  }
  const captured = jdOrderNumber(capturedJdOrder(owner, generation), waybill);
  if (captured) orders.add(captured);
  return orders.size === 1 ? [...orders][0] : "";
}

export function mayDiscoverJdOrder(shipment: Shipment, now: number): boolean {
  if (shipment.identity.manuallyAdded || shipment.identity.sender || shipment.forcedCompletedAtMs ||
      shipment.identity.sourceProvider?.toLowerCase() !== "jingdong" || unprojectedAccountOrder(shipment) ||
      !normalizeWaybill(displayWaybill(shipment))) return false;
  return !hasLocalParcelTitle(shipment) ||
    (deliveryEstimateApplies(shipment) && !displayedPlatformFields(shipment, now).estimate);
}

function pddProductAssociation(parcel: Shipment["pddImport"]): string {
  return parcel?.orderId && parcel.shippingId ? JSON.stringify([parcel.ownerKey, parcel.orderId, parcel.shippingId]) : "";
}

export function pddParcelProductImage(shipment: Shipment): string {
  const fields = shipment.platformFields;
  const association = pddProductAssociation(shipment.pddImport);
  return fields && sameFields(shipment, fields) && association && fields.pddImage?.association === association
    ? pddProductImageURL(fields.pddImage.url) : "";
}

export function samePddOrder(a: PddParcelImport, b: PddParcelImport): boolean {
  return a.ownerKey === b.ownerKey && a.orderId === b.orderId &&
    (!a.shippingId || !b.shippingId || a.shippingId === b.shippingId);
}

function mergePddImport(preferred: Shipment["pddImport"], fallback: Shipment["pddImport"]) {
  if (!preferred || !fallback) return preferred || fallback;
  if (!samePddOrder(preferred, fallback)) return preferred;
  if (!preferred.shippedAtMs && fallback.shippedAtMs) preferred = { ...preferred, shippedAtMs: fallback.shippedAtMs };
  if (!preferred.shippingId && fallback.shippingId) return preferred.shippedAtMs
    ? { ...fallback, shippedAtMs: preferred.shippedAtMs } : fallback;
  if (!preferred.privacyExtension && fallback.shippingId && /^[0-9]{4}$/.test(fallback.privacyExtension || "")) {
    return { ...preferred, privacyExtension: fallback.privacyExtension };
  }
  return preferred;
}

export function keepPlatformFields(previous: Shipment | undefined, current: Shipment): Shipment {
  if (!previous || (!previous.platformFields && !previous.pddImport && !previous.pddCloudOrigin && !previous.cloudExpressOrigin) ||
      shipmentLifecycleKey(previous) !== shipmentLifecycleKey(current)) return current;
  const fields = previous.platformFields;
  const retained = fields && (sameFields(current, fields) ||
    !fields.waybill && !!current.identity.projectedWaybill && previous.identity.accountOrder)
    ? { ...fields, waybill: current.identity.projectedWaybill ? displayWaybill(current) : fields.waybill } : undefined;
  // A Watch snapshot can withdraw its estimate. Carry only names across snapshots.
  const names = retainedProductNames(undefined, retained);
  const carried = retained && internationalShipment(current)
    ? names && { waybill: retained.waybill, waybillGeneration: retained.waybillGeneration, ...names }
    : retained;
  const changedOrder = !!current.pddImport && !!previous.pddImport && !samePddOrder(current.pddImport, previous.pddImport);
  const linked = changedOrder ? current.pddImport : mergePddImport(previous.pddImport, current.pddImport);
  // Unlike the immutable routing extension, delivery credentials belong to the latest detail read.
  const pddImport = linked && current.pddImport?.details && displayWaybill(previous) === displayWaybill(current)
    ? { ...linked, details: current.pddImport.details } : linked;
  let platformFields: ParcelPlatformFields | undefined = current.platformFields ?? carried;
  if (platformFields && retained && !internationalShipment(current) && sameFields(current, platformFields)) {
    const { cainiaoImage, pddImage } = retained;
    const incoming = platformFields.cainiaoImage;
    if (cainiaoImage && (!incoming || incoming.generation === cainiaoImage.generation)) {
      // A decoded missing-image tile is the only exception to keeping the original URL.
      const rejected = !incoming?.url && incoming?.rejectedURL === cainiaoImage.url;
      if ((!rejected && cainiaoParcelProductImage(previous, cainiaoImage.generation)) ||
          (cainiaoImage.rejectedURL && (!incoming?.url || incoming.url === cainiaoImage.rejectedURL))) {
        platformFields = { ...platformFields, cainiaoImage };
      }
    }
    if (changedOrder && !current.platformFields) {
      platformFields = { ...platformFields, pddImage: undefined,
        title: retained.title?.source === "pinduoduo" ? undefined : retained.title,
        estimate: retained.estimate?.source === "pinduoduo" ? undefined : retained.estimate };
    } else if (pddImage && pddImage.association === pddProductAssociation(pddImport) && pddParcelProductImage(previous)) {
      platformFields = { ...platformFields, pddImage };
    }
  }
  if (platformFields && retained && sameFields(current, platformFields)) {
    const edits = retainedProductNames(platformFields, retained);
    if (edits) platformFields = { ...platformFields, ...edits };
  }
  const cloudExpressOrigin = currentPddCloudOrigin(current, current.cloudExpressOrigin ?? previous.cloudExpressOrigin);
  return {
    ...current,
    platformFields,
    pddImport,
    pddCloudOrigin: currentPddCloudOrigin(current, current.pddCloudOrigin ?? previous.pddCloudOrigin),
    ...(cloudExpressOrigin ? { cloudExpressOrigin } : {}),
  };
}

export { hasPddParcelSource };

export type CloudPddParcel = Readonly<{
  waybill: string;
  anchorAt: number;
  terminalAt: number;
  carrierCode: string;
  phone4: string;
  dispatch?: Readonly<{ shippedAtMs: number; text?: string }>;
  /** A Pipi automatic row's PDD link: marks an existing same-lifecycle row and never imports one (C-03). */
  markOnly?: boolean;
}>;

type CloudPddParcelIdentity = Pick<CloudParcelMetadata, "waybill" | "anchorAt" | "terminalAt">;

function matchesCloudPddParcel(shipment: Shipment, parcel: CloudPddParcelIdentity, now: number): boolean {
  return !unprojectedAccountOrder(shipment) && parcel.waybill === normalizeWaybill(displayWaybill(shipment)) &&
    matchesParcelMetadataLifecycle(shipment, parcel.anchorAt, parcel.terminalAt ?? 0, now);
}

/**
 * The rows that can show a confirmed PDD source. On 2026-11-20 the owner asked for PDD to have the highest priority
 * (「pdd 图标这条把优先级提到最高」), so the order for one parcel is 「已确认 PDD > 自动来源 > 普通手动来源」. A manual or
 * generic Kuaidi100 row qualifies, as before, and so does an automatic account row of this script. Sender rows never
 * qualify, and neither do JingDong business sources (account orders and JingDong-sourced rows), because a PDD order never
 * produces JingDong evidence.
 */
export function acceptsPddParcelSource(shipment: Shipment): boolean {
  const { identity } = shipment;
  const provider = identity.sourceProvider?.toLowerCase() || "";
  const generic = identity.manuallyAdded || provider === "kuaidi100";
  const automatic = !identity.manuallyAdded && identity.bindingSource === SCRIPT_BINDING_SOURCE && provider !== "jingdong";
  return (generic || automatic) && !identity.sender && !identity.accountOrder;
}

export function adoptCloudPddParcelSource(shipment: Shipment, parcel: CloudPddParcelIdentity, now: number): Shipment {
  if (!acceptsPddParcelSource(shipment) || hasPddParcelSource(shipment) ||
      !matchesCloudPddParcel(shipment, parcel, now)) return shipment;
  return { ...shipment, pddCloudOrigin: { waybill: parcel.waybill, waybillGeneration: shipment.waybillReuseAtMs ?? 0 } };
}

/**
 * Keeps the PDD source when an account row takes over a manual row of the same parcel, under the same 2026-11-20
 * priority. The survivor takes the manual row's confirmed PDD source (its local import and cloud origin)
 * with the PDD product name and image. The detail page then keeps the PDD source, its exact parcel page and the linked
 * product. The automatic source keeps its status, timeline and pickup data.
 *
 * The caller has already decided that the two rows are one parcel and not a reused waybill. The survivor's own values
 * keep priority except for a newer delivery forecast. A sender row or a JingDong business source never takes the source.
 */
function withAbsorbedPddParcelSource(survivor: Shipment, absorbed: Shipment): Shipment {
  if (absorbed.identity.sender || !hasPddParcelSource(absorbed) || !acceptsPddParcelSource(survivor)) return survivor;
  const waybill = normalizeWaybill(displayWaybill(survivor));
  if (!waybill || waybill !== normalizeWaybill(displayWaybill(absorbed))) return survivor;
  const generation = survivor.waybillReuseAtMs ?? 0;
  const pddImport = mergePddImport(survivor.pddImport, absorbed.pddImport);
  const pddCloudOrigin = currentPddCloudOrigin(survivor, survivor.pddCloudOrigin) ||
    (currentPddCloudOrigin(absorbed, absorbed.pddCloudOrigin) ? { waybill, waybillGeneration: generation } : undefined);
  const own = survivor.platformFields && sameFields(survivor, survivor.platformFields) ? survivor.platformFields : undefined;
  const carried = absorbed.platformFields && sameFields(absorbed, absorbed.platformFields)
    ? absorbed.platformFields : undefined;
  const association = pddProductAssociation(pddImport);
  const sameOrder = !survivor.pddImport || !!absorbed.pddImport && samePddOrder(survivor.pddImport, absorbed.pddImport);
  const title = sameOrder && !own?.title && carried?.title?.source === "pinduoduo" ? carried.title : undefined;
  const names = retainedProductNames(own, carried);
  const estimate = sameOrder && carried?.estimate?.source === "pinduoduo" &&
    (!own?.estimate || carried.estimate.capturedAtMs > own.estimate.capturedAtMs) ? carried.estimate : undefined;
  const pddImage = !own?.pddImage && association && carried?.pddImage?.association === association
    ? carried.pddImage : undefined;
  const platformFields = title || names || estimate || pddImage ? {
    ...own,
    waybill: displayWaybill(survivor),
    waybillGeneration: generation,
    ...(title ? { title } : {}),
    ...(estimate ? { estimate } : {}),
    ...names,
    ...(pddImage ? { pddImage } : {}),
  } : undefined;
  return {
    ...survivor,
    ...(pddImport ? { pddImport } : {}),
    ...(pddCloudOrigin ? { pddCloudOrigin } : {}),
    ...(platformFields ? { platformFields } : {}),
  };
}

/**
 * Preserves pickup codes, manual `forcedCompletedAtMs`, user remarks, and non-PDD `platformFields` (`manualTitle`,
 * non-PDD `title`, `estimate`, `cainiaoImage`) when an automatic source takes over a manual row or an order row
 * attaches/projects on the same waybill generation (§8.6 #5). Never overwrites the survivor's own populated fields.
 */
export function withAbsorbedParcelFields(
  survivor: Shipment,
  absorbed: Shipment,
  stored?: Shipment,
  options: { skipPddSource?: boolean; skipNote?: boolean } = {},
): Shipment {
  if (absorbed.identity.sender) return survivor;
  const waybill = normalizeWaybill(displayWaybill(survivor));
  if (!waybill || waybill !== normalizeWaybill(displayWaybill(absorbed))) return survivor;
  let base = survivor;
  if (
    stored &&
    shipmentLifecycleKey(stored) === shipmentLifecycleKey(survivor) &&
    stored.platformFields &&
    sameFields(survivor, stored.platformFields) &&
    survivor.platformFields &&
    sameFields(survivor, survivor.platformFields)
  ) {
    base = {
      ...survivor,
      platformFields: {
        ...stored.platformFields,
        ...survivor.platformFields,
      },
    };
  }
  let target = keepPlatformFields(stored, base);
  if (!options.skipPddSource) {
    target = withAbsorbedPddParcelSource(target, absorbed);
  }
  const generation = target.waybillReuseAtMs ?? 0;
  const absorbedGen = absorbed.waybillReuseAtMs ?? 0;

  let pickup = target.pickup;
  if (
    !pickup &&
    !target.identity.sender &&
    absorbed.pickup &&
    normalizeWaybill(absorbed.pickup.waybill) === waybill &&
    absorbed.pickup.waybillGeneration === absorbedGen
  ) {
    pickup = {
      ...absorbed.pickup,
      waybill: displayWaybill(target),
      waybillGeneration: generation,
    };
  }

  const forcedCompletedAtMs = target.forcedCompletedAtMs ?? absorbed.forcedCompletedAtMs;
  const settledAtMs = target.settledAtMs ??
    (forcedCompletedAtMs ? absorbed.settledAtMs ?? forcedCompletedAtMs : undefined);

  const own = target.platformFields && sameFields(target, target.platformFields) ? target.platformFields : undefined;
  const carried = absorbed.platformFields && sameFields(absorbed, absorbed.platformFields)
    ? absorbed.platformFields
    : undefined;
  let platformFields = own;
  if (carried) {
    const names = retainedProductNames(own, carried);
    const nonPddTitle = !own?.title && carried.title && carried.title.source !== "pinduoduo"
      ? carried.title
      : undefined;
    const allowEstimate = carried.estimate && carried.estimate.source !== "pinduoduo";
    const estimate = !own?.estimate && allowEstimate ? carried.estimate : undefined;
    const cainiaoImage = !own?.cainiaoImage && carried.cainiaoImage ? carried.cainiaoImage : undefined;
    if (names || nonPddTitle || estimate || cainiaoImage) {
      platformFields = {
        ...own,
        waybill: displayWaybill(target),
        waybillGeneration: generation,
        ...names,
        ...(nonPddTitle ? { title: nonPddTitle } : {}),
        ...(estimate ? { estimate } : {}),
        ...(cainiaoImage ? { cainiaoImage } : {}),
      };
    }
  }

  const absorbedNote = options.skipNote ? "" : String(absorbed.note || "").trim();
  const note = String(target.note || "").trim() || absorbedNote;

  let merged: Shipment = {
    ...target,
    ...(pickup ? { pickup } : {}),
    ...(forcedCompletedAtMs !== undefined ? { forcedCompletedAtMs } : {}),
    ...(settledAtMs !== undefined ? { settledAtMs } : {}),
    ...(platformFields ? { platformFields } : {}),
    ...(note ? { note } : {}),
  };
  if (forcedCompletedAtMs !== undefined && !target.forcedCompletedAtMs) {
    merged = { ...merged, timeline: selectShipmentTimeline(merged) };
  }
  return merged;
}

const CLOUD_PDD_TOMBSTONE_REUSE_GAP_MS = 24 * 3_600_000;

export function matchingCloudPddTombstone(
  tombstones: readonly CloudPddParcelTombstone[] | undefined,
  waybill: string,
  anchorAt: number,
  terminalAt = 0,
): CloudPddParcelTombstone | undefined {
  if (!tombstones?.length) return undefined;
  const canonical = normalizeWaybill(waybill);
  if (!canonical) return undefined;
  const matches = tombstones.filter((entry) => {
    if (normalizeWaybill(entry.waybill) !== canonical) return false;
    // A strictly later lifecycle on the reused waybill supersedes an earlier parcel's tombstone.
    if (anchorAt > 0 && entry.anchorAt > 0 && anchorAt >= Math.max(entry.anchorAt, entry.actedAtMs) + CLOUD_PDD_TOMBSTONE_REUSE_GAP_MS) {
      return false;
    }
    if (terminalAt > 0 && entry.anchorAt > 0 && terminalAt + CLOUD_PDD_TOMBSTONE_REUSE_GAP_MS <= entry.anchorAt) {
      return false;
    }
    return true;
  });
  if (!matches.length) return undefined;
  return matches.sort((left, right) => right.actedAtMs - left.actedAtMs)[0];
}

function withCloudPddEvidence(shipment: Shipment, parcel: CloudPddParcel, now: number): Shipment {
  const dispatch = parcel.dispatch;
  if (!hasPddParcelSource(shipment) ||
      !matchesCloudPddParcel(shipment, parcel, now)) return shipment;
  const clock = pddDispatchTime(shipment);
  if (dispatch && clock && Math.floor(clock / 1000) !== Math.floor(dispatch.shippedAtMs / 1000)) return shipment;
  if (!shipment.identity.sender && /^[0-9]{4}$/.test(parcel.phone4) && !shipmentDetailPhoneTail(shipment)) {
    shipment = { ...shipment, identity: { ...shipment.identity, phoneTail: parcel.phone4 } };
  }
  if (!dispatch || !shipment.identity.manuallyAdded) return shipment;
  const { courierCode, companyName, rawCourierCode } = shipment.identity;
  let timeline: TimelinePackage | null = null;
  if (dispatch.text && !pddDispatchEvent(shipment, parcel.waybill, dispatch.shippedAtMs)) {
    const time = new Date(dispatch.shippedAtMs + 8 * 3_600_000).toISOString().slice(0, 19).replace("T", " ");
    timeline = pddTimelineFromTraces(parcel.waybill, courierCode, companyName,
      [{ time, info: dispatch.text }], dispatch.shippedAtMs, rawCourierCode);
  }
  // Reading another device's evidence is not a new local edit.
  return withPddOrderEvidence(shipment, timeline, dispatch.shippedAtMs, shipment.updatedAtMs);
}

export function applyCloudPddParcels(state: AppState, parcels: readonly CloudPddParcel[], now: number): AppState {
  const incoming = new Map<string, CloudPddParcel | null>();
  for (const parcel of parcels) {
    if (!parcel.markOnly) incoming.set(parcel.waybill, incoming.has(parcel.waybill) ? null : parcel);
  }
  // Third external review C-03 (owner 2026-11-23): Pipi exports an automatic row's confirmed PDD source only as its
  // PDD link, so a link marks the waybill's sole same-lifecycle row here, as Pipi and the Bot adopt it. A waybill
  // that also has a PDD express record keeps the record's path; a link never adds a row.
  const marks = new Map<string, CloudPddParcel | null>();
  for (const parcel of parcels) {
    if (parcel.markOnly && !incoming.has(parcel.waybill)) {
      marks.set(parcel.waybill, marks.has(parcel.waybill) ? null : parcel);
    }
  }
  const local = new Map<string, Shipment[]>();
  for (const shipment of state.shipments) {
    if (unprojectedAccountOrder(shipment)) continue;
    const waybill = normalizeWaybill(displayWaybill(shipment));
    if (!incoming.get(waybill) && !marks.get(waybill)) continue;
    const sameNumber = local.get(waybill) || [];
    sameNumber.push(shipment);
    local.set(waybill, sameNumber);
  }
  const pending = new Set(state.pendingQueries.map(query => normalizeWaybill(query.waybill)));
  const changes = new Map<string, Shipment>();
  const tombstones = state.cloudPddTombstones;
  for (const [waybill, parcel] of incoming) {
    if (!parcel) continue;
    const tombstone = matchingCloudPddTombstone(tombstones, waybill, parcel.anchorAt, parcel.terminalAt);
    if (tombstone?.action === "deleted") continue;
    const existing = local.get(waybill) || [];
    if (existing.length > 1) continue;
    const current = existing[0];
    if (current) {
      let adopted = withCloudPddEvidence(adoptCloudPddParcelSource(current, parcel, now), parcel, now);
      if (tombstone?.action === "completed" && adopted.identity.manuallyAdded && !adopted.forcedCompletedAtMs && matchesCloudPddParcel(adopted, parcel, now)) {
        adopted = {
          ...adopted,
          forcedCompletedAtMs: tombstone.actedAtMs,
          settledAtMs: tombstone.actedAtMs,
          timeline: { ...adopted.timeline, semantic: "COMPLETED", structuredStatus: true, statusEventAtMs: tombstone.actedAtMs },
        };
      }
      if (adopted !== current) changes.set(current.identity.id, adopted);
      continue;
    }
    if (pending.has(waybill)) continue;
    const createdAtMs = parcel.anchorAt || now;
    if (pendingManualPreviewExpired(createdAtMs, now)) continue;
    // Skip resurrecting an already expired/completed parcel beyond the 21-day signed retention cutoff.
    if (parcel.terminalAt > 0 && now - parcel.terminalAt >= 21 * 86_400_000) continue;
    if (tombstone?.action === "completed" && now - tombstone.actedAtMs >= 21 * 86_400_000) continue;
    const carrier = projectedCarrierPresentation(waybill, parcel.carrierCode, "");
    const baseShipment = pendingManualPreviewShipment({ id: `${state.activeSource}:${waybill}`, source: state.activeSource,
      waybill, phoneTail: parcel.phone4, ...carrier, rawCourierCode: parcel.carrierCode,
      createdAtMs, lastAttemptAtMs: now, attempts: 0 });
    const shipment = tombstone?.action === "completed"
      ? {
          ...baseShipment,
          forcedCompletedAtMs: tombstone.actedAtMs,
          settledAtMs: tombstone.actedAtMs,
          timeline: { ...baseShipment.timeline, semantic: "COMPLETED" as const, structuredStatus: true, statusEventAtMs: tombstone.actedAtMs },
        }
      : baseShipment;
    changes.set(shipment.identity.id, withCloudPddEvidence({
      ...shipment,
      pddCloudOrigin: { waybill, waybillGeneration: 0 },
      cloudExpressOrigin: { waybill, waybillGeneration: 0 },
    }, parcel, now));
  }
  for (const [waybill, mark] of marks) {
    if (!mark) continue;
    const tombstone = matchingCloudPddTombstone(tombstones, waybill, mark.anchorAt, mark.terminalAt);
    if (tombstone?.action === "deleted") continue;
    const existing = local.get(waybill) || [];
    if (existing.length !== 1) continue;
    const adopted = adoptCloudPddParcelSource(existing[0], mark, now);
    if (adopted !== existing[0]) changes.set(existing[0].identity.id, adopted);
  }
  if (!changes.size) return state;
  const shipments = new Map(state.shipments.map(shipment => [shipment.identity.id, shipment]));
  for (const [id, shipment] of changes) shipments.set(id, shipment);
  return { ...state, shipments: [...shipments.values()] };
}

export type CloudParcelMetadata = Readonly<{
  waybill: string;
  anchorAt: number;
  terminalAt?: number;
  productName?: string;
  productNameObservedAt?: number;
  productNameManual?: true;
  productImageURL?: string;
  deliveryEstimate?: string;
  deliveryEstimateObservedAt?: number;
  deliveryEstimateSource?: DeliveryEstimateOrigin;
}>;

export type CloudJdOrderMetadata = ProductName & Pick<CloudParcelMetadata, "deliveryEstimate" | "deliveryEstimateObservedAt" | "deliveryEstimateSource" | "productImageURL">;

export type CloudParcelPddLink = CloudPddParcelIdentity & Readonly<{
  pddOrderId?: string;
  shippingId: string;
  privacyExtension?: string;
}>;

export function pddExtension(shipment: Shipment, link?: CloudParcelPddLink, now = Date.now()): string {
  if (!hasPddParcelSource(shipment) || internationalShipment(shipment)) return "";
  const local = shipment.pddImport;
  if (local?.shippingId && local.orderId && /^[0-9]{4}$/.test(local.privacyExtension || "")) return local.privacyExtension!;
  if (!link || !link.shippingId || local?.shippingId && local.shippingId !== link.shippingId ||
      !matchesCloudPddParcel(shipment, link, now) || !/^[0-9]{4}$/.test(link.privacyExtension || "")) return "";
  return link.privacyExtension!;
}

export function cloudPddParcelAppURL(shipment: Shipment, link: CloudParcelPddLink | undefined, now = Date.now()): string {
  if (!link || !matchesCloudPddParcel(shipment, link, now)) return "";
  return pddParcelNativeAppURL(link.shippingId, link.waybill, link.pddOrderId);
}

const platformPrefixes = { cainiao: "cn", jingdong: "jd", pinduoduo: "pdd" } as const;

export function displayedPlatformFields(shipment: Shipment, now = Date.now(), cloud?: CloudParcelMetadata,
  jdOrderTitle?: CloudJdOrderMetadata, diagnostics = false): {
  titleSource?: string; etaSource?: string;
  title?: string; estimate?: string; estimateSource?: "moto"; productImageURL?: string;
} {
  const saved = shipment.platformFields && sameFields(shipment, shipment.platformFields) ? shipment.platformFields : undefined;
  const matchingCloud = cloud && !unprojectedAccountOrder(shipment) &&
    cloud.waybill === normalizeWaybill(displayWaybill(shipment)) &&
    matchesParcelMetadataLifecycle(shipment, cloud.anchorAt, cloud.terminalAt ?? 0, now) ? cloud : undefined;
  if (!saved && !matchingCloud && !jdOrderTitle) return {};
  const estimate = saved?.estimate;
  const inTransit = deliveryEstimateApplies(shipment);
  const localEstimate = estimate && inTransit ? displayDeliveryEstimate(estimate.text, estimate.capturedAtMs, now) : "";
  const cloudEstimate = inTransit && matchingCloud?.deliveryEstimate && !matchingCloud.terminalAt
    ? displayDeliveryEstimate(matchingCloud.deliveryEstimate, matchingCloud.deliveryEstimateObservedAt ?? 0, now) : "";
  const moto = cloudEstimate && matchingCloud?.deliveryEstimateSource === "moto";
  const orderEstimate = inTransit && jdOrderTitle?.deliveryEstimate && !matchingCloud?.terminalAt
    ? displayDeliveryEstimate(jdOrderTitle.deliveryEstimate, jdOrderTitle.deliveryEstimateObservedAt ?? 0, now) : "";
  const local = { text: localEstimate, origin: estimate?.origin, cloud: false };
  const remote = { text: cloudEstimate, origin: matchingCloud?.deliveryEstimateSource, cloud: true };
  const order = { text: orderEstimate, origin: jdOrderTitle?.deliveryEstimateSource, cloud: true };
  const candidates = [local, remote, order];
  const selected = moto ? remote : candidates.find(item => item.text && !isCainiaoProbability(item.text)) ||
    candidates.find(item => item.text);
  const cloudTitle = preferredProductName(savedCloudTitle(saved),
    titleObservation(matchingCloud?.productName, matchingCloud?.productNameObservedAt, matchingCloud?.productNameManual));
  const manual = preferredProductName(cloudTitle.productNameManual ? cloudTitle : {},
    jdOrderTitle?.productNameManual ? jdOrderTitle : {});
  // A cleared local edit also has a clock. Do not restore the old manual name as an automatic fallback.
  const remoteEditWins = (manual.productNameObservedAt ?? 0) > (saved?.manualTitleEditedAtMs ?? 0);
  const billTitle = cloudTitle.productNameManual ? undefined : cloudTitle.productName;
  const orderTitle = jdOrderTitle?.productNameManual ? undefined : jdOrderTitle?.productName;
  const remoteTitle = billTitle && cloudTitle.productNameObservedAt ? billTitle : orderTitle || billTitle;
  const image = matchingCloud?.productImageURL || jdOrderTitle?.productImageURL;
  const title = remoteEditWins ? manual.productName : saved?.manualTitle || saved?.title?.text || remoteTitle;
  const origin = selected?.origin === "moto" ? "v4" : selected?.origin;
  const titleSource = remoteEditWins ? "title_cloud" : saved?.manualTitle ? "title" :
    saved?.title?.text ? platformPrefixes[saved.title.source] + "_title" :
    orderTitle && !(billTitle && cloudTitle.productNameObservedAt) ? "jd_title_cloud" : "title_cloud";
  return {
    title: title || undefined,
    ...(moto ? { estimateSource: "moto" as const } : {}),
    ...(diagnostics && title ? { titleSource } : {}),
    ...(diagnostics && selected ? { etaSource: (origin ? origin + "_" : "") + "eta" + (selected.cloud ? "_cloud" : "") } : {}),
    estimate: selected?.text ?? "",
    ...(image && image !== saved?.cainiaoImage?.rejectedURL ? { productImageURL: image } : {}),
  };
}

export function withPddOrderEvidence(
  shipment: Shipment, timeline: TimelinePackage | null, shippedAtMs: number, now: number,
): Shipment {
  const saved = shipment.pddImport;
  const pddImport = saved && shipment.identity.manuallyAdded && !saved.shippedAtMs && shippedAtMs
    ? { ...saved, shippedAtMs } : saved;
  const origin = currentPddCloudOrigin(shipment, shipment.pddCloudOrigin);
  const pddCloudOrigin = !saved && shipment.identity.manuallyAdded && origin && !origin.shippedAtMs && shippedAtMs
    ? { ...origin, shippedAtMs } : shipment.pddCloudOrigin;
  const unchanged = pddImport === saved && pddCloudOrigin === shipment.pddCloudOrigin;
  if (!timeline && unchanged) return shipment;
  const current = shipment.manualTimelines || [];
  const manualTimelines = timeline ? mergeTimelineAuthorities(current, timeline) : current;
  if (unchanged && JSON.stringify(manualTimelines) === JSON.stringify(current)) return shipment;
  const result = { ...shipment, pddImport, pddCloudOrigin, manualTimelines, updatedAtMs: Math.max(shipment.updatedAtMs, now) };
  return { ...result, timeline: selectShipmentTimeline(result) };
}

export function enrichPlatformParcel(shipment: Shipment, parcel: PlatformParcel, now: number,
  cainiaoGeneration?: string, platformOwner?: string, refreshTitle = false): Shipment {
  let next = shipment;
  if (unprojectedAccountOrder(next) && parcel.source === "cainiao" &&
    eligiblePickup(next) && parcel.waybill) {
    const carrier = projectedCarrierPresentation(parcel.waybill, parcel.carrierCode || "", parcel.carrierName || "");
    if (carrier.companyName) {
      const timeline = { ...next.timeline, waybill: parcel.waybill, ...carrier };
      next = {
        ...next,
        identity: { ...next.identity, ...carrier, projectedWaybill: parcel.waybill, hadRealWaybill: true },
        timeline,
        sourceTimeline: next.sourceTimeline ? { ...next.sourceTimeline, waybill: parcel.waybill, ...carrier } : next.sourceTimeline,
        occupiedAtMs: now,
      };
    }
  }
  const waybill = unprojectedAccountOrder(next) ? "" : displayWaybill(next);
  const waybillGeneration = next.waybillReuseAtMs ?? 0;
  // The URL belongs to the parcel even when the thumbnail file has been evicted.
  const cainiaoURL = parcel.source === "cainiao" && waybill && parcel.waybill === waybill && cainiaoGeneration &&
    !cainiaoParcelProductImage(next, cainiaoGeneration) ? cainiaoProductImageURL(parcel.productImageURL) : "";
  const priorImage = next.platformFields && sameFields(next, next.platformFields) ? next.platformFields.cainiaoImage : undefined;
  const cainiaoImage = cainiaoURL && cainiaoGeneration &&
    !(priorImage?.generation === cainiaoGeneration && priorImage.rejectedURL === cainiaoURL)
    ? { url: cainiaoURL, generation: cainiaoGeneration,
      ...(priorImage?.generation === cainiaoGeneration && priorImage.rejectedURL ? { rejectedURL: priorImage.rejectedURL } : {}) }
    : undefined;
  const pddURL = parcel.source === "pinduoduo" ? pddProductImageURL(parcel.productImageURL) : "";
  const association = pddURL ? pddProductAssociation(next.pddImport) : "";
  const saved = next.pddImport;
  const matched = parcel.source !== "pinduoduo" || !!waybill && parcel.waybill === waybill &&
    (!saved || (!platformOwner || saved.ownerKey === platformOwner) &&
      (!parcel.orderIds?.length || !saved.orderId || parcel.orderIds.length === 1 && parcel.orderIds[0] === saved.orderId) &&
      (!parcel.shippingId || !saved.shippingId || parcel.shippingId === saved.shippingId));
  if (!matched) return shipment;
  const pddImage = association && !pddParcelProductImage(next) ? { url: pddURL, association } : undefined;
  const jdOrder = parcel.source === "jingdong" && waybill && parcel.waybill === waybill &&
    !next.identity.manuallyAdded && next.identity.sourceProvider?.toLowerCase() === "jingdong" &&
    /^\d{8,32}$/.test(parcel.jdOrder?.id || "") ? parcel.jdOrder : undefined;
  if (parcel.source !== "fengchao" && (parcel.title || parcel.estimate || cainiaoImage || pddImage || jdOrder)) {
    const fields = next.platformFields && (sameFields(next, next.platformFields) || next !== shipment)
      ? next.platformFields : undefined;
    const previous = fields?.title;
    const rank = cainiaoTitleRank(parcel);
    const priorRank = previous?.cainiaoTitleRank ?? 4;
    const prefer = !previous || (parcel.source === "cainiao"
      ? previous.source !== "cainiao" || rank > priorRank || (refreshTitle && rank === priorRank)
      : previous.source === parcel.source);
    const title = parcel.title && prefer
      ? { text: parcel.title, source: parcel.source,
        ...(parcel.cainiaoTitleRank ? { cainiaoTitleRank: parcel.cainiaoTitleRank } : {}) }
      : previous;
    const estimate = parcel.estimate && fields?.estimate?.text !== parcel.estimate && preferIncomingEstimate(fields?.estimate?.text, fields?.estimate?.capturedAtMs ?? 0,
      parcel.estimate, now, { acceptTie: true })
      ? {
        text: parcel.estimate, source: parcel.source,
        origin: parcel.estimateOrigin ?? platformPrefixes[parcel.source],
        capturedAtMs: now,
      } : fields?.estimate;
    const image = cainiaoImage || fields?.cainiaoImage;
    const platformFields = { ...fields, waybill, waybillGeneration, title, estimate,
      ...(jdOrder ? { jdOrder } : {}),
      ...(image ? { cainiaoImage: image } : {}), ...(pddImage ? { pddImage } : {}) };
    if (JSON.stringify(platformFields) !== JSON.stringify(fields) || waybill !== fields?.waybill) {
      next = { ...next, platformFields };
    }
  }
  if (parcel.source === "pinduoduo" && saved?.ownerKey === platformOwner && saved?.orderId &&
      saved.shippingId && saved.shippingId === parcel.shippingId) {
    if (!saved.privacyExtension && parcel.privacyExtension && /^[0-9]{4}$/.test(parcel.privacyExtension)) {
      next = { ...next, pddImport: { ...saved, privacyExtension: parcel.privacyExtension } };
    }
    if (parcel.pddDetails && parcel.orderIds?.length === 1 && parcel.orderIds[0] === saved.orderId &&
        parcel.pddDetails !== saved.details) {
      next = { ...next, pddImport: { ...saved, ...next.pddImport, details: parcel.pddDetails } };
    }
    if (parcel.orderIds?.length === 1 && parcel.orderIds[0] === saved.orderId && !next.identity.sender &&
        parcel.recipientTail && /^[0-9]{4}$/.test(parcel.recipientTail) && !shipmentDetailPhoneTail(next)) {
      next = { ...next, identity: { ...next.identity, phoneTail: parcel.recipientTail } };
    }
  }
  if (parcel.source === "pinduoduo" && waybill && !next.forcedCompletedAtMs) {
    const pddTimeline = pddTimelineFromTraces(
      waybill, next.identity.courierCode, next.identity.companyName, parcel.traces, now, next.identity.rawCourierCode,
    );
    next = withPddOrderEvidence(next, pddTimeline, pddShippedAtMs(parcel, now), now);
  }
  const linkedStation = parcel.source === "cainiao" && parcel.waybill === waybill;
  if (!waybill || !(linkedStation ? needsStationVisit(next) : eligiblePickup(next))) return next;
  const previous = next.pickup?.waybill === waybill && next.pickup.waybillGeneration === waybillGeneration
    ? next.pickup : undefined;
  if (previous?.completedAtMs) return next;
  // A station can complete a linked pickup from another provider without replacing its credential or cloud identity.
  if (linkedStation && previous?.code &&
    (parcel.stationDispatch || stationDelivery(next.timeline) || previous.platform !== parcel.source)) {
    if (parcel.code && pickupComparisonKey(parcel.code) !== pickupComparisonKey(previous.code)) return next;
    const locationName = previous.locationName || parcel.name || undefined;
    const address = previous.address || parcel.address || undefined;
    const arrival = previous.cainiaoArrival ?? (platformOwner && parcel.code && parcel.name && parcel.stationArrivedAtMs &&
      locationName === parcel.name ? { owner: platformOwner, atMs: parcel.stationArrivedAtMs } : undefined);
    if (locationName === previous.locationName && address === previous.address && arrival === previous.cainiaoArrival) return next;
    return { ...next, pickup: { ...previous, locationName, address, ...(arrival ? { cainiaoArrival: arrival } : {}) } };
  }
  const platform = parcel.source === "jingdong" ? undefined : parcel.source;
  const conflictingCode = previous?.code && parcel.code && previous.code !== parcel.code &&
    (!previous.platform || previous.platform !== platform);
  if (conflictingCode || (!previous?.code && !parcel.code)) return next;
  const sourceMatches = !previous?.platform || previous.platform === platform;
  const code = parcel.code || previous!.code;
  const locationName = sourceMatches ? (parcel.name || previous?.locationName) : previous?.locationName;
  const arrival = sourceMatches && parcel.source === "cainiao" && platformOwner && parcel.code && parcel.name && parcel.stationArrivedAtMs
    ? { owner: platformOwner, atMs: parcel.stationArrivedAtMs }
    : previous?.code === code && previous.locationName === locationName ? previous.cainiaoArrival : undefined;
  const pickup = {
    ...(previous?.code === code ? previous : {}),
    code, waybill, waybillGeneration,
    platform: previous?.platform || (parcel.code ? platform : undefined),
    capturedAtMs: previous?.code === code ? previous.capturedAtMs : now,
    locationName,
    address: sourceMatches ? (parcel.address || previous?.address) : previous?.address,
    cainiaoArrival: arrival,
  };
  return JSON.stringify(pickup) === JSON.stringify(previous) ? next : { ...next, pickup };
}

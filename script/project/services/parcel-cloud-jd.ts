import { titleObservation } from "./parcel-product-title";
import type { AppState, Shipment } from "../models";
import { jdOrderNumber } from "./account-app-links";
import { isJingDongAccountOrder } from "./account-parser";
import { internationalShipment } from "./international-records";
import { writeDiagnostic } from "./logger";
import { platformSession } from "./platform-accounts";
import type { ParcelCloudSnapshot } from "./parcel-cloud-sync";
import { cloudEstimateObservation, cloudTime, jdOrderEstimatesEnabled, jdOrderImagesEnabled, matchesCloudShipmentLifecycle, parcelDetailRecordId } from "./parcel-cloud-metadata";
import { cloudProductImageURL } from "./product-image-url";
import { productTitle } from "./platform-parcel-data";
import { capturedJdOrder, jdShoppingOrder, samePlatformTarget, type CloudJdOrderMetadata } from "./platform-parcel-merge";
import { SCRIPT_BINDING_SOURCE } from "./script-source";
import { displayWaybill, unprojectedAccountOrder } from "./shipment-policy";
import { cloudRecordTime } from "./value-guards";
import { matchesParcelMetadataLifecycle } from "./waybill-reuse";

type BoundShipments = Pick<AppState, "bindings" | "shipments">;

function boundJdOwner(row: Shipment, state: BoundShipments): boolean {
  const { identity, accountRecord } = row;
  return !identity.manuallyAdded && !row.pddImport && !internationalShipment(row) &&
    identity.bindingSource === SCRIPT_BINDING_SOURCE && identity.sourceProvider?.toLowerCase() === "jingdong" &&
    identity.sourceOwner === (identity.accountOrder ? SCRIPT_BINDING_SOURCE + ":order" : SCRIPT_BINDING_SOURCE) &&
    accountRecord?.provider.toLowerCase() === "jingdong" && accountRecord.waybill === identity.sourceId &&
    /^1[3-9][0-9]{9}$/.test(accountRecord.phone) && accountRecord.phone === identity.phone &&
    state.bindings.some(binding => binding.source === SCRIPT_BINDING_SOURCE && binding.phone === identity.phone);
}

function boundJdParcel(row: Shipment, state: BoundShipments, waybill: string): boolean {
  const { identity, accountRecord } = row;
  return !!accountRecord && boundJdOwner(row, state) && !unprojectedAccountOrder(row) && /^[A-Z0-9]{6,64}$/.test(waybill) &&
    (identity.accountOrder ? identity.orderId === identity.sourceId && identity.sourceId !== waybill
      : identity.sourceId === waybill && !identity.orderId &&
        !isJingDongAccountOrder(waybill, accountRecord.provider, "", accountRecord.companyCode, accountRecord.name));
}

// Only signed-in local evidence is eligible. A remote order is never fed into platform queries or rediscovery.
export function localJdOrders(state: BoundShipments): Map<string, string | null> {
  const orders = new Map<string, string | null>();
  const owners = new Map<string, string>();
  let generation: string | undefined;
  for (const row of state.shipments) {
    if (row.identity.sourceProvider?.toLowerCase() !== "jingdong" || unprojectedAccountOrder(row)) continue;
    const waybill = displayWaybill(row);
    const previous = orders.get(waybill);
    if (previous === null) continue;
    if (!boundJdParcel(row, state, waybill) || (owners.has(waybill) && owners.get(waybill) !== row.identity.phone)) {
      orders.set(waybill, null);
      continue;
    }
    owners.set(waybill, row.identity.phone!);
    if (row.platformFields?.jdOrder && generation === undefined) {
      try { generation = platformSession("jingdong")?.generation ?? ""; }
      catch {
        generation = "";
        writeDiagnostic("cloud.sync.skipped", { domain: "parcel_cloud", stage: "jd_sync_session", result: "unavailable" }, "warning");
      }
    }
    const captured = capturedJdOrder(row, generation);
    const direct = row.identity.accountOrder ? row.identity.orderId : "";
    const candidate = jdOrderNumber(direct || captured, waybill);
    if ((!direct && row.platformFields?.jdOrder && !captured) ||
        ((direct || captured) && !candidate) || (direct && captured && captured !== direct) ||
        (previous && candidate && previous !== candidate)) {
      orders.set(waybill, null);
    } else {
      orders.set(waybill, previous || candidate);
    }
  }
  return orders;
}

export function cloudJdOrderForTap(expected: Shipment, state: BoundShipments,
  payload: Record<string, unknown>, now: number): string {
  const waybill = displayWaybill(expected);
  if (expected.identity.accountOrder || payload.waybill !== waybill || payload.jdOrderConflict !== undefined) return "";
  const current = state.shipments.find(row => row.identity.id === expected.identity.id);
  if (!current || !samePlatformTarget(expected, current) || current.identity.phone !== expected.identity.phone ||
      !boundJdParcel(current, state, waybill) || current.identity.accountOrder) return "";
  const order = jdOrderNumber(payload.jdOrderId, waybill);
  const anchor = cloudRecordTime(payload.anchorAt, now);
  const terminal = cloudRecordTime(payload.terminalAt, now);
  if (!order || !Number.isSafeInteger(payload.anchorAt) || !anchor || terminal === null ||
      (payload.terminalAt !== undefined && (!Number.isSafeInteger(payload.terminalAt) || Number(payload.terminalAt) < 0)) ||
      (terminal && terminal < anchor) ||
      (current.waybillReuseAtMs && anchor < current.waybillReuseAtMs) ||
      !matchesParcelMetadataLifecycle(current, anchor, terminal, now)) return "";
  const local = localJdOrders(state).get(waybill);
  return local === "" || local === order ? order : "";
}

// Order metadata must not follow a split shipment or a replaced phone binding.
export function jdTitleSubjects(state: BoundShipments, ownerId: string, orders = localJdOrders(state)): Map<string, string> {
  const unique = new Map<string, Shipment | null>();
  const subjects = new Map<string, string>();
  if (!/^[0-9a-f]{64}$/.test(ownerId)) return subjects;
  for (const row of state.shipments) {
    if (row.identity.sourceProvider?.toLowerCase() !== "jingdong") continue;
    const orderOnly = unprojectedAccountOrder(row);
    const order = orderOnly ? jdShoppingOrder(row) : orders.get(displayWaybill(row));
    const reference = order || jdOrderNumber(row.identity.orderId, "");
    if (!reference) continue;
    const valid = order && !row.identity.sender && boundJdOwner(row, state);
    unique.set(reference, valid && !unique.has(reference) ? row : null);
  }
  for (const [order, row] of unique) {
    if (row) subjects.set(row.identity.id, "jd:" + parcelDetailRecordId("jd-order:", ownerId + ":" + order));
  }
  return subjects;
}

export function cloudJdTitle(expected: Shipment, state: BoundShipments, cloud: ParcelCloudSnapshot, now: number): CloudJdOrderMetadata | undefined {
  if (!cloud.session?.jdOrderTitlesSupported || !cloud.jdOrderTitlesSnapshot) return;
  const row = state.shipments.find(value => value.identity.id === expected.identity.id);
  if (!row || !samePlatformTarget(expected, row) || row.identity.phone !== expected.identity.phone) return;
  const orders = localJdOrders(state);
  const subject = jdTitleSubjects(state, cloud.session.ownerId, orders).get(row.identity.id);
  if (!subject) return;
  let hasWaybillTitle = false;
  if (!unprojectedAccountOrder(row)) {
    const bill = displayWaybill(row);
    const byBill = cloud.remote[parcelDetailRecordId("parcel-metadata:", bill)];
    const payload = !byBill?.deleted ? byBill?.payload : undefined;
    if (payload && matchesCloudShipmentLifecycle(row, cloudTime(payload.anchorAt, now), cloudTime(payload.terminalAt, now), now)) {
      if (payload.jdOrderConflict || payload.jdOrderId && payload.jdOrderId !== orders.get(bill)) return;
      hasWaybillTitle = Boolean(payload.productNameObservedAt);
    }
  }
  const id = parcelDetailRecordId("parcel-metadata:", subject);
  const envelope = cloud.remote[id];
  const payload = envelope?.payload;
  if (envelope?.recordId !== id || envelope.type !== "express_metadata" || envelope.lifecycle !== "active" ||
      envelope.deleted || payload?.orderSubject !== subject ||
      Object.keys(payload).some(key => !["anchorAt", "terminalAt", "orderSubject", "productName", "productNameObservedAt",
        "productNameManual", "deliveryEstimate", "deliveryEstimateObservedAt", "deliveryEstimateSource", "productImageUrl"].includes(key))) return;
  const anchor = cloudRecordTime(payload.anchorAt, now);
  const terminal = cloudRecordTime(payload.terminalAt, now);
  if (!anchor || !Number.isSafeInteger(payload.anchorAt) || terminal === null || (terminal && terminal < anchor) ||
      (payload.terminalAt !== undefined && (!Number.isSafeInteger(payload.terminalAt) || Number(payload.terminalAt) < 0)) ||
      (row.waybillReuseAtMs && anchor < row.waybillReuseAtMs) ||
      !matchesCloudShipmentLifecycle(row, anchor, terminal, now)) return;
  const title = titleObservation(productTitle(payload.productName), cloudTime(payload.productNameObservedAt, now),
    cloud.manualProductNamesSnapshot && cloud.session.manualProductNamesSupported && payload.productNameManual);
  const estimate = !terminal && jdOrderEstimatesEnabled(cloud, cloud.session)
    ? cloudEstimateObservation(payload, now) : undefined;
  const image = jdOrderImagesEnabled(cloud, cloud.session) ? cloudProductImageURL(payload.productImageUrl) : "";
  const selected = title.productName && (!hasWaybillTitle || title.productNameManual) ? { ...title, ...estimate } : estimate;
  return image ? { ...selected, productImageURL: image } : selected;
}

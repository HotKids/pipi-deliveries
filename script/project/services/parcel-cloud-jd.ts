import type { AppState, Shipment } from "../models";
import { jdOrderNumber } from "./account-app-links";
import { isJingDongAccountOrder } from "./account-parser";
import { internationalShipment } from "./international-records";
import { writeDiagnostic } from "./logger";
import { platformSession } from "./platform-accounts";
import { capturedJdOrder, samePlatformTarget } from "./platform-parcel-merge";
import { SCRIPT_BINDING_SOURCE } from "./script-source";
import { displayWaybill, unprojectedAccountOrder } from "./shipment-policy";
import { cloudRecordTime } from "./value-guards";
import { matchesParcelMetadataLifecycle } from "./waybill-reuse";

type BoundShipments = Pick<AppState, "bindings" | "shipments">;

function boundJdParcel(row: Shipment, state: BoundShipments, waybill: string): boolean {
  const { identity, accountRecord } = row;
  return !identity.manuallyAdded && !row.pddImport && !internationalShipment(row) &&
    identity.bindingSource === SCRIPT_BINDING_SOURCE && identity.sourceProvider?.toLowerCase() === "jingdong" &&
    identity.sourceOwner === (identity.accountOrder ? SCRIPT_BINDING_SOURCE + ":order" : SCRIPT_BINDING_SOURCE) &&
    accountRecord?.provider.toLowerCase() === "jingdong" && accountRecord.waybill === identity.sourceId &&
    /^1[3-9][0-9]{9}$/.test(accountRecord.phone) && accountRecord.phone === identity.phone &&
    state.bindings.some(binding => binding.source === SCRIPT_BINDING_SOURCE && binding.phone === identity.phone) &&
    !unprojectedAccountOrder(row) && /^[A-Z0-9]{6,64}$/.test(waybill) &&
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

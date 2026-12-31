import { internationalShipment } from "../international-records";
import type { AppState, PickupCodeRecord, Shipment } from "../../models";
import {
  matchesWaybillLessCainiaoDuplicate,
  normalizedPickupLocations,
  pickupComparisonKey,
} from "../parcel-pickup";
import { attachCloudPickup, savedCloudPickup } from "../parcel-cloud-pickup";
import { isSmsPickup, matchesSmsPickup, rememberSmsLocation, trackedSmsPickup } from "../sms-pickup-identity";
import { needsStationVisit, enrichPlatformParcel } from "../platform-parcel-merge";
import { cainiaoStationWaybillKey } from "../platform-parcel-data";
import { normalizeWaybill } from "../status";
import { displayWaybill, unprojectedAccountOrder } from "../shipment-policy";
import { visibleShipments } from "./retention";
import type { StateSaveOptions } from "./signing";

/**
 * Completes the hidden duplicates of a pickup at `completedAtMs`. A duplicate captured after that time is a later
 * parcel with the same code (for example a Cainiao "taken" event dated before this capture), so it stays active,
 * like the main record, which is only completed when it was captured by then.
 */
export function completePickupDuplicateGroup(
  records: readonly PickupCodeRecord[],
  completedAtMs: number,
  source: Readonly<{
    excludeId?: string;
    waybill?: string;
    waybillGeneration?: number;
    code: string;
    isCainiao: boolean;
    locationName?: string;
    address?: string;
  }>,
): { records: PickupCodeRecord[]; changed: boolean } {
  const normalizedWaybill = normalizeWaybill(source.waybill || "");
  const codeKey = pickupComparisonKey(source.code);
  if (!codeKey) return { records: [...records], changed: false };
  const generation = source.waybillGeneration ?? 0;
  const sourceLocations = source.isCainiao
    ? normalizedPickupLocations(source.locationName, source.address)
    : new Set<string>();
  let changed = false;
  const next = records.map((item) => {
    if (item.id === source.excludeId || item.kind !== "pickup" || item.completedAtMs) return item;
    if (item.capturedAtMs > completedAtMs) return item;
    const itemCodeKey = pickupComparisonKey(item.code);
    if (itemCodeKey !== codeKey) return item;
    const itemWaybill = normalizeWaybill(item.waybill || "");
    const sameWaybillCode = Boolean(
      normalizedWaybill && itemWaybill === normalizedWaybill && item.capturedAtMs >= generation,
    );
    const sameCainiaoWaybillLess = source.isCainiao &&
      matchesWaybillLessCainiaoDuplicate(sourceLocations, true, item);
    if (!sameWaybillCode && !sameCainiaoWaybillLess) return item;
    changed = true;
    return { ...item, completedAtMs };
  });
  return { records: next, changed };
}

export function withoutDuplicateSmsPickups(state: AppState, records: readonly PickupCodeRecord[] | undefined, now: number) {
  const activeSms = records?.filter(isSmsPickup).filter(record => !record.completedAtMs);
  if (!records || !activeSms?.length) return records;
  const owners = visibleShipments(state, now).map(trackedSmsPickup).filter(item => item !== undefined);
  for (const item of records) {
    if (item.kind === "pickup" && (!isSmsPickup(item) || item.completedAtMs)) owners.push(item);
  }
  const absorbed = new Set<string>();
  const kept = new Map<string, PickupCodeRecord & { kind: "pickup" }>();
  for (const sms of activeSms.sort((a, b) => a.capturedAtMs - b.capturedAtMs)) {
    if (owners.some(item => matchesSmsPickup(sms, item))) {
      absorbed.add(sms.id);
      continue;
    }
    const existing = [...kept.values()].find(item => matchesSmsPickup(sms, item));
    if (existing) {
      absorbed.add(sms.id);
      kept.set(existing.id, rememberSmsLocation(existing, sms));
    } else kept.set(sms.id, sms);
  }
  return absorbed.size ? records.filter(item => !absorbed.has(item.id)).map(item => kept.get(item.id) ?? item) : records;
}

export function associateSavedPickups(
  state: AppState, records: readonly PickupCodeRecord[] | undefined, now: number,
  previousShipments: readonly Shipment[], options: StateSaveOptions,
) {
  const active = records?.filter((row) => row.kind === "pickup" && (row.waybill ||
    row.platform === "cainiao" && !row.completedAtMs && row.cainiaoStation?.waybillKey));
  const previousCloudOwners = previousShipments.filter(row => row.pickup?.cloudRecordId);
  if (!active?.length && !previousCloudOwners.length) return { shipments: state.shipments, records };
  const visible = new Map<string, Shipment[]>();
  const stationKeysNeeded = active?.some(row => row.kind === "pickup" && !row.waybill);
  for (const row of active?.length ? visibleShipments(state, now) : []) {
    if (unprojectedAccountOrder(row) || internationalShipment(row)) continue;
    const waybill = normalizeWaybill(displayWaybill(row));
    if (!waybill) continue;
    const keys = [waybill];
    if (stationKeysNeeded && needsStationVisit(row)) keys.push("station:" + cainiaoStationWaybillKey(waybill));
    for (const key of keys) {
      const same = visible.get(key) ?? [];
      same.push(row);
      visible.set(key, same);
    }
  }
  const absorbed = new Set<string>();
  const updated = new Map<string, Shipment>();
  for (const record of active ?? []) {
    if (record.kind !== "pickup") continue;
    const key = record.waybill || "station:" + record.cainiaoStation?.waybillKey;
    const matches = visible.get(key);
    if (matches?.length !== 1) continue;
    const current = updated.get(matches[0].identity.id) ?? matches[0];
    if (record.waybill) {
      const next = attachCloudPickup(current, record, options.pickupSyncBaselines?.get(record.id), now);
      if (next) {
        absorbed.add(record.id);
        updated.set(current.identity.id, next);
      }
      continue;
    }
    if ((current.waybillReuseAtMs ?? 0) > record.capturedAtMs) continue;
    const pickup = current.pickup;
    if (pickup && !pickup.completedAtMs && pickup.platform === "cainiao" && pickup.capturedAtMs >= record.capturedAtMs &&
      (pickup.code !== record.code || pickup.locationName || !record.locationName)) {
      absorbed.add(record.id);
      continue;
    }
    const next = enrichPlatformParcel(current, {
      source: "cainiao", waybill: displayWaybill(current), code: record.code, name: record.locationName, address: record.address,
      stationArrivedAtMs: record.stationArrivedAtMs,
    }, record.capturedAtMs, undefined, record.cainiaoStation?.owner);
    if (next.pickup?.code !== record.code || next.pickup.completedAtMs) continue;
    absorbed.add(record.id);
    if (next !== current) updated.set(current.identity.id, { ...next, updatedAtMs: Math.max(now, current.updatedAtMs + 1) });
  }
  const shipments = updated.size ? state.shipments.map(row => updated.get(row.identity.id) ?? row) : state.shipments;
  const associated = new Set(shipments.map(row => row.pickup?.cloudRecordId).filter(Boolean));
  const retained = (records ?? []).filter(row => row.kind === "pickup" && row.waybill
    ? !associated.has(row.id) : !absorbed.has(row.id));
  const retainedIds = new Set(retained.map(row => row.id));
  // A replacement capture or removed tracking owner releases its saved credential back to the independent list.
  for (const row of previousCloudOwners) {
    const id = row.pickup!.cloudRecordId!;
    if (associated.has(id) || retainedIds.has(id) || options.deletedCloudPickups?.has(id)) continue;
    retained.push(savedCloudPickup(row)!);
    retainedIds.add(id);
  }
  return { shipments, records: records || retained.length ? retained : undefined };
}

import { withSharedFileTransaction } from "../shared-file-transaction";
import type { AppState, PickupCodeRecord, ParcelHandoffRecord, Shipment } from "../../models";
import { nextParcelHandoffDeadline, parcelHandoffDeadline } from "../parcel-handoff-expiry";
import {
  activePickupCards,
  applyRecognizedPickup,
  nextPickupArtwork,
  parcelActivityContent,
  parcelCardKey,
  type ParcelActivityContent,
} from "../parcel-pickup";
import { linkedHandoffIdentity } from "../parcel-cloud-pickup";
import { isSmsPickup, matchesSmsPickup, rememberSmsLocation, trackedSmsPickup } from "../sms-pickup-identity";
import { platformPickupCodeKey } from "../fengchao-account";
import type { ParcelLookup } from "../parcel-code-ocr";
import { normalizeWaybill } from "../status";
import { displayWaybill } from "../shipment-policy";
import { ShipmentLifecycleChangedError, shipmentLifecycleKey } from "../shipment-lifecycle";
import { stableJson } from "./envelope";
import { visibleShipments } from "./retention";
import { loadState, saveState, saveStateAndPrune } from "./transaction";
import { setShipmentNote, forceCompleteShipment } from "./shipments";
import { completePickupDuplicateGroup } from "./pickup-merge";

export function expireDueParcelHandoffs(now = Date.now()): AppState {
  return withSharedFileTransaction(() => {
    const previous = loadState(now);
    const saved = previous.pickupCodeRecords ?? [];
    const deadline = nextParcelHandoffDeadline(saved);
    if (deadline === undefined || deadline > now) return previous;
    const records = saved.map((record) => {
      const expiredAtMs = parcelHandoffDeadline(record);
      return expiredAtMs !== undefined && expiredAtMs <= now ? { ...record, expiredAtMs } : record;
    });
    return saveStateAndPrune(previous, now, {}, previous, records).state;
  });
}

export function saveRecognizedParcelCode(record: PickupCodeRecord, now = Date.now()): AppState {
  return insertRecognizedParcelCode(record, now).state;
}

function reactivateCompletedParcelCode(
  existing: PickupCodeRecord,
  incoming: PickupCodeRecord,
  now: number,
): PickupCodeRecord | undefined {
  const previousTerminalAt = existing.completedAtMs || (existing.kind === "handoff" ? existing.expiredAtMs ?? 0 : 0);
  if (!(previousTerminalAt > 0) || incoming.capturedAtMs <= previousTerminalAt) return undefined;
  if (existing.kind === "handoff") {
    if (incoming.kind !== "handoff") return undefined;
    const deadline = parcelHandoffDeadline(incoming);
    if (deadline !== undefined && deadline <= now) return undefined;
    const { completedAtMs: _c, expiredAtMs: _e, cloudReturnPlatform: _return, providerTitle: _title, ...rest } = existing;
    return {
      ...rest,
      ...incoming,
      id: existing.id,
      platform: incoming.platform ?? existing.platform,
      ...(incoming.carrierCode || existing.carrierCode ? { carrierCode: incoming.carrierCode ?? existing.carrierCode } : {}),
      capturedAtMs: incoming.capturedAtMs,
      editedAtMs: Math.max(now, incoming.capturedAtMs),
    };
  }
  if (incoming.kind !== "pickup") return undefined;
  const { completedAtMs: _c, ...rest } = existing;
  const enriched = isSmsPickup(rest) && isSmsPickup(incoming) ? rememberSmsLocation(rest, incoming) : rest;
  return {
    ...enriched,
    code: incoming.code,
    ...(incoming.waybill ? { waybill: normalizeWaybill(incoming.waybill) || incoming.waybill } : {}),
    platform: incoming.platform ?? enriched.platform,
    ...(incoming.carrierCode || enriched.carrierCode ? { carrierCode: incoming.carrierCode ?? enriched.carrierCode } : {}),
    ...(incoming.locationName || enriched.locationName
      ? { locationName: incoming.locationName || enriched.locationName }
      : {}),
    ...(incoming.address || enriched.address
      ? { address: incoming.address || enriched.address }
      : {}),
    capturedAtMs: incoming.capturedAtMs,
    editedAtMs: Math.max(now, incoming.capturedAtMs),
  };
}

export function insertRecognizedParcelCode(record: PickupCodeRecord, now: number): { state: AppState; added: boolean; record?: PickupCodeRecord } {
  return withSharedFileTransaction(() => {
    const previous = loadState(now);
    const saved = previous.pickupCodeRecords ?? [];
    if (isSmsPickup(record)) {
      const tracked = visibleShipments(previous, now).some(row => {
        const pickup = trackedSmsPickup(row);
        return pickup && matchesSmsPickup(record, pickup);
      });
      if (tracked) return { state: previous, added: false };
      const existing = saved.find(item => item.kind === "pickup" && matchesSmsPickup(record, item));
      if (existing) {
        const enriched = isSmsPickup(existing) ? rememberSmsLocation(existing, record) : existing;
        if (enriched === existing) return { state: previous, added: false, record: existing };
        const records = saved.map(item => item.id === existing.id ? enriched : item);
        return { state: saveStateAndPrune(previous, now, {}, previous, records).state, added: false, record: enriched };
      }
    }
    const existing = saved.find((item) => item.id === record.id);
    if (existing) {
      if (existing.kind !== record.kind) return { state: previous, added: false };
      const reactivated = reactivateCompletedParcelCode(existing, record, now);
      if (reactivated) {
        const records = saved.map((item) => item.id === existing.id ? reactivated : item);
        const { state } = saveStateAndPrune(previous, now, {}, previous, records);
        return { state, added: true, record: state.pickupCodeRecords?.find((item) => item.id === existing.id) };
      }
      if (!existing.completedAtMs && !(existing.kind === "handoff" && existing.expiredAtMs)) {
        const updated = {
          ...existing,
          platform: existing.platform ?? record.platform,
          ...(record.carrierCode || existing.carrierCode ? { carrierCode: record.carrierCode ?? existing.carrierCode } : {}),
        } as PickupCodeRecord;
        if (updated.platform !== existing.platform || updated.carrierCode !== existing.carrierCode) {
          const records = saved.map((item) => item.id === existing.id ? updated : item);
          return { state: saveStateAndPrune(previous, now, {}, previous, records).state, added: false, record: updated };
        }
      }
      return { state: previous, added: false, record: existing };
    }
    if (record.waybill) {
      const normalizedWaybill = normalizeWaybill(record.waybill);
      const key = platformPickupCodeKey(record.code);
      const handoffKey = record.kind === "handoff" ? linkedHandoffIdentity(record) : undefined;
      const prior = record.kind === "handoff"
        ? handoffKey && saved.find(item => item.kind === "handoff" && !item.completedAtMs && !item.expiredAtMs &&
          linkedHandoffIdentity(item) === handoffKey)
        : key && normalizedWaybill
          ? saved.find(item => item.kind === "pickup" && normalizeWaybill(item.waybill ?? "") === normalizedWaybill &&
            platformPickupCodeKey(item.code) === key && !item.completedAtMs)
          : undefined;
      if (prior) {
        const updated = { ...prior, platform: prior.platform ?? record.platform, carrierCode: record.carrierCode ?? prior.carrierCode } as PickupCodeRecord;
        if (updated.platform === prior.platform && updated.carrierCode === prior.carrierCode) return { state: previous, added: false, record: prior };
        const records = saved.map(item => item.id === prior.id ? updated : item);
        return { state: saveStateAndPrune(previous, now, {}, previous, records).state, added: false, record: updated };
      }
      const completedPrior = record.kind === "handoff"
        ? handoffKey && saved.find(item => item.kind === "handoff" && Boolean(item.completedAtMs || item.expiredAtMs) &&
          linkedHandoffIdentity(item) === handoffKey)
        : key && normalizedWaybill
          ? saved.find(item => item.kind === "pickup" && Boolean(item.completedAtMs) &&
            normalizeWaybill(item.waybill ?? "") === normalizedWaybill && platformPickupCodeKey(item.code) === key)
          : undefined;
      if (completedPrior) {
        const reactivated = reactivateCompletedParcelCode(completedPrior, record, now);
        if (reactivated) {
          const records = saved.map(item => item.id === completedPrior.id ? reactivated : item);
          const { state } = saveStateAndPrune(previous, now, {}, previous, records);
          return { state, added: true, record: state.pickupCodeRecords?.find(item => item.id === completedPrior.id) };
        }
        return { state: previous, added: false, record: completedPrior };
      }
      if (record.kind === "pickup" && normalizedWaybill) {
        const owners = visibleShipments(previous, now).filter(row => displayWaybill(row) === normalizedWaybill);
        const owner = owners.length === 1 ? owners[0] : undefined;
        if (owner && !owner.identity.sender && (owner.waybillReuseAtMs ?? 0) <= record.capturedAtMs) {
          const same = Boolean(key && owner.pickup && key === platformPickupCodeKey(owner.pickup.code) && parcelActivityContent(owner));
          const candidate = same ? owner : applyRecognizedPickup(owner, { waybill: normalizedWaybill, capturedAtMs: record.capturedAtMs,
            pickup: { code: record.code, locationName: record.locationName, platform: record.platform, carrierCode: record.carrierCode } });
          if ((same || candidate !== owner) && candidate.pickup && parcelActivityContent(candidate)) {
            const pickup = { ...candidate.pickup, platform: candidate.pickup.platform ?? record.platform,
              carrierCode: record.carrierCode || candidate.pickup.carrierCode,
              locationName: record.locationName || candidate.pickup.locationName,
              cloudRecordId: (same && owner.pickup?.cloudRecordId) || record.id };
            if (same && stableJson(pickup) === stableJson(owner.pickup)) return { state: previous, added: false };
            const shipments = previous.shipments.map(row => row === owner ? { ...candidate, pickup } : row);
            return { state: saveState({ ...previous, shipments }, now, {}, previous), added: !same };
          }
        }
      }
    }
    const deadline = parcelHandoffDeadline(record);
    const stored = deadline !== undefined && deadline <= now ? { ...record, expiredAtMs: deadline } : record;
    const { state } = saveStateAndPrune(previous, now, {}, previous, [...saved, stored]);
    return { state, added: true, record: state.pickupCodeRecords?.find(item => item.id === record.id) };
  });
}

export function deleteIndependentParcelCode(id: string, now = Date.now()): AppState {
  return withSharedFileTransaction(() => {
    const previous = loadState(now);
    const saved = previous.pickupCodeRecords ?? [];
    if (!saved.some((item) => item.id === id)) throw new ShipmentLifecycleChangedError();
    const records = saved.filter((item) => item.id !== id);
    return saveStateAndPrune(previous, now, { forceSidecarPrune: true }, previous, records).state;
  });
}

export function completeIndependentParcelCode(id: string, now = Date.now()): AppState {
  return withSharedFileTransaction(() => {
    const previous = loadState(now);
    const saved = previous.pickupCodeRecords ?? [];
    const target = saved.find((item) => item.id === id);
    if (!target || target.completedAtMs || target.kind === "handoff" && target.expiredAtMs) return previous;
    const deadline = parcelHandoffDeadline(target);
    const expired = deadline !== undefined && deadline <= now;
    const completed = expired
      ? { ...target, expiredAtMs: deadline } : { ...target, completedAtMs: now };
    let records = saved.map((item) => item.id === id ? completed : item);
    if (!expired && target.kind === "pickup") {
      records = completePickupDuplicateGroup(records, now, {
        excludeId: id,
        waybill: target.waybill,
        code: target.code,
        isCainiao: target.platform === "cainiao",
        locationName: target.locationName,
        address: target.address,
      }).records;
    }
    return saveStateAndPrune(previous, now, {}, previous, records).state;
  });
}

export function saveRecognizedShipmentPickup(expected: Shipment, lookup: ParcelLookup, now = Date.now()): AppState {
  return withSharedFileTransaction(() => {
    const state = loadState(now);
    const current = state.shipments.find((item) => item.identity.id === expected.identity.id);
    if (!current || shipmentLifecycleKey(current) !== shipmentLifecycleKey(expected)) {
      throw new ShipmentLifecycleChangedError();
    }
    const updated = applyRecognizedPickup(current, lookup);
    if (updated === current) return state;
    return saveState({
      ...state,
      shipments: state.shipments.map((item) => item === current
        ? { ...updated, updatedAtMs: Math.max(now, current.updatedAtMs + 1) } : item),
    }, now, {}, state);
  });
}

export function toggleParcelArtwork(expected: ParcelActivityContent, now = Date.now()): AppState {
  return withSharedFileTransaction(() => {
    const state = loadState(now);
    const key = parcelCardKey(expected);
    const current = activePickupCards(visibleShipments(state, now), state.pickupCodeRecords, state.pickupArtworkChoices)
      .find(card => parcelCardKey(card) === key && card.code === expected.code &&
        card.capturedAtMs === expected.capturedAtMs && card.artworkChoice === expected.artworkChoice);
    const value = current && nextPickupArtwork(current);
    if (!value || (current?.expiresAtMs !== undefined && current.expiresAtMs <= now)) {
      throw new ShipmentLifecycleChangedError();
    }
    return saveStateAndPrune(state, now, { pickupArtworkChoice: { key, value } }, state).state;
  });
}

export function completeCurrentParcelCard(expected: ParcelActivityContent, now = Date.now()): AppState {
  return withSharedFileTransaction(() => {
    const state = loadState(now);
    const current = activePickupCards(visibleShipments(state), state.pickupCodeRecords).find(
      (card) => parcelCardKey(card) === parcelCardKey(expected) && card.code === expected.code,
    );
    if (!current?.target || "mealId" in current.target) throw new ShipmentLifecycleChangedError();
    return "recordId" in current.target
      ? completeIndependentParcelCode(current.target.recordId, now)
      : forceCompleteShipment(current.target.shipmentId, now);
  });
}

export function setPickupCardNote(
  expected: ParcelActivityContent, previousNote: string, note: string, now = Date.now(),
): AppState {
  return withSharedFileTransaction(() => {
    const state = loadState(now);
    const shipments = visibleShipments(state, now);
    const records = state.pickupCodeRecords ?? [];
    const target = activePickupCards(shipments, records).find((card) =>
      parcelCardKey(card) === parcelCardKey(expected) && card.code === expected.code &&
      card.capturedAtMs === expected.capturedAtMs)?.target;
    if (!target || "mealId" in target) throw new ShipmentLifecycleChangedError();
    if ("shipmentId" in target) {
      const shipment = shipments.find((row) => row.identity.id === target.shipmentId);
      if (!shipment || (shipment.note || "") !== previousNote) throw new ShipmentLifecycleChangedError();
      return setShipmentNote(shipment, note, now);
    }
    const record = records.find((item) => item.id === target.recordId);
    const expiry = record && parcelHandoffDeadline(record);
    if (!record || (record.note || "") !== previousNote || (expiry !== undefined && expiry <= now)) {
      throw new ShipmentLifecycleChangedError();
    }
    const trimmed = note.trim();
    if (trimmed === previousNote) return state;
    const next = records.map((item) => item === record ? { ...record, note: trimmed || undefined, editedAtMs: now } : item);
    return saveStateAndPrune(state, now, {}, state, next).state;
  });
}

export function setParcelHandoffWindow(
  expected: ParcelHandoffRecord, window: readonly [number, number] | undefined, now = Date.now(),
): AppState {
  return withSharedFileTransaction(() => {
    const state = loadState(now);
    const records = state.pickupCodeRecords ?? [];
    const current = records.find((record) => record.id === expected.id);
    const deadline = parcelHandoffDeadline(current);
    if (current?.kind !== "handoff" || current.completedAtMs || current.expiredAtMs ||
        deadline !== undefined && deadline <= now || current.code !== expected.code ||
        current.capturedAtMs !== expected.capturedAtMs || current.windowStartAtMs !== expected.windowStartAtMs ||
        current.windowEndAtMs !== expected.windowEndAtMs || (current.windowText || "") !== (expected.windowText || "")) {
      throw new ShipmentLifecycleChangedError();
    }
    if (window && (!window.every(time => Number.isSafeInteger(time) && time > 0) || window[1] < window[0] ||
        window[1] + 3_600_000 <= now)) throw new RangeError("Invalid active handoff window");
    const candidate = { ...current, windowStartAtMs: window?.[0], windowEndAtMs: window?.[1], windowText: undefined };
    if (JSON.stringify(candidate) === JSON.stringify(current)) return state;
    const next = { ...candidate, editedAtMs: now };
    return saveStateAndPrune(state, now, {}, state, records.map(record => record === current ? next : record)).state;
  });
}

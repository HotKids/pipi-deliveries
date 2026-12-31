import { sameHandoffCapture } from "../parcel-return-platform";
import { withSharedFileTransaction } from "../shared-file-transaction";
import type { AppState, PickupCodeRecord, ParcelHandoffRecord, Shipment } from "../../models";
import { parcelHandoffDeadline } from "../parcel-handoff-expiry";
import { activePickupCards, parcelCardKey } from "../parcel-pickup";
import {
  acceptsPddParcelSource,
  adoptCloudPddParcelSource,
  applyCloudPddParcels,
  cloudPddParcelAppURL,
  deliveryEstimateApplies,
  displayedPlatformFields,
  enrichPlatformParcel,
  hasLocalParcelTitle,
  jdShoppingOrder,
  matchPlatformParcel,
  samePlatformTarget,
  type CloudParcelPddLink,
  type CloudPddParcel,
} from "../platform-parcel-merge";
import {
  cainiaoStationParcelKey,
  cainiaoTitleRank,
  cainiaoStationWaybillKey,
  type CainiaoStationArrival,
  type CainiaoStationSnapshot,
  type PlatformParcel,
} from "../platform-parcel-data";
import type { CabinetParcel } from "../fengchao-account";
import { normalizeWaybill } from "../status";
import { displayWaybill, unprojectedAccountOrder } from "../shipment-policy";
import { ShipmentLifecycleChangedError } from "../shipment-lifecycle";
import { stableJson } from "./envelope";
import { privateHash } from "./account-state";
import { visibleShipments } from "./retention";
import { loadState, saveState, saveStateAndPrune } from "./transaction";
import { completePickupDuplicateGroup } from "./pickup-merge";

export function saveCloudPddParcels(parcels: readonly CloudPddParcel[], observed: AppState,
  isCurrent: () => boolean, now = Date.now()): { state: AppState; changed: boolean } {
  return withSharedFileTransaction(() => {
    const state = loadState(now);
    if (!isCurrent()) return { state, changed: false };
    const currentIds = new Set(state.shipments.map(row => row.identity.id));
    const removed = new Set(observed.shipments.filter(row => !currentIds.has(row.identity.id))
      .map(row => normalizeWaybill(displayWaybill(row))));
    const candidate = applyCloudPddParcels(state, parcels.filter(parcel => !removed.has(parcel.waybill)), now);
    if (candidate === state) return { state, changed: false };
    const saved = saveState(candidate, now, {}, state);
    return { state: saved, changed: saved.revision > state.revision };
  });
}

export function saveCloudPddParcelSource(expected: Shipment, link: CloudParcelPddLink,
  isCurrent: () => boolean, now = Date.now()): AppState | undefined {
  return withSharedFileTransaction(() => {
    if (!isCurrent()) return;
    const state = loadState(now);
    const matches = state.shipments.filter(row => !unprojectedAccountOrder(row) &&
      normalizeWaybill(displayWaybill(row)) === link.waybill);
    if (matches.length !== 1) return;
    const [current] = matches;
    if (!samePlatformTarget(expected, current) || !cloudPddParcelAppURL(current, link, now)) return;
    const adopted = adoptCloudPddParcelSource(current, link, now);
    if (adopted === current) return;
    return saveState({ ...state, shipments: state.shipments.map(row => row === current ? adopted : row) }, now, {}, state);
  });
}

// Pick product data before saving the first immutable image. Keep each arrival and estimate independent.
function cainiaoProductRows(parcels: readonly PlatformParcel[], before: readonly Shipment[],
  visible: readonly Shipment[], owner: string) {
  const groups = new Map<string, PlatformParcel[]>();
  for (const parcel of parcels) {
    if (parcel.source !== "cainiao" || !parcel.waybill) continue;
    const group = groups.get(parcel.waybill);
    if (group) group.push(parcel);
    else groups.set(parcel.waybill, [parcel]);
  }
  const omit = new Set<PlatformParcel>();
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const valid = group.filter(parcel => {
      const target = matchPlatformParcel(visible, parcel, owner);
      return target && samePlatformTarget(matchPlatformParcel(before, parcel, owner), target);
    });
    const active = valid.filter(parcel => !parcel.taken);
    const pool = active.length ? active : valid;
    if (!pool.length) continue;
    const preferred = pool.reduce((best, row) => cainiaoTitleRank(row) > cainiaoTitleRank(best) ? row : best);
    for (const row of valid) {
      if (row !== preferred && (preferred.productImageURL || (active.length && row.taken) ||
        (row.title && row.title !== preferred.title))) omit.add(row);
    }
  }
  return parcels.map(parcel => omit.has(parcel)
    ? { ...parcel, title: undefined, cainiaoTitleRank: undefined, productImageURL: undefined } : parcel);
}

export function savePlatformParcelData(input: {
  observed: AppState;
  owner: string;
  parcels: readonly PlatformParcel[];
  handoffs?: readonly ParcelHandoffRecord[];
  sentHandoffIds?: readonly string[];
  cabinets?: readonly CabinetParcel[];
  cainiaoStations?: CainiaoStationSnapshot;
  detailTarget?: Shipment;
  userPull?: boolean;
  cainiaoGeneration?: string;
  current: () => boolean;
}, now = Date.now()): { state: AppState; changed: boolean; cabinetLinks: { recordKey: string; parcel: CabinetParcel }[] } {
  return withSharedFileTransaction(() => {
    if (!input.current()) throw new ShipmentLifecycleChangedError();
    const state = loadState(now);
    // An order refresh can supply the first real event for a pending PDD shipment.
    const includePendingPdd = input.parcels.some(parcel => parcel.source === "pinduoduo");
    const before = visibleShipments(input.observed, now, includePendingPdd);
    const visible = visibleShipments(state, now, includePendingPdd);
    const updated = new Map<string, Shipment>();
    const records = new Map((state.pickupCodeRecords || []).map((record) => [record.id, record]));
    const cabinetCandidates: { id: string; separate: boolean; parcel: CabinetParcel }[] = [];
    let pickupChanged = false;
    const parcels = [...cainiaoProductRows(input.parcels, before, visible, input.owner), ...(input.cainiaoStations?.parcels ?? [])];
    const visit = (parcel: PlatformParcel) => parcel.source === "cainiao" && parcel.name && parcel.code && parcel.stationArrivedAtMs
      ? cainiaoStationParcelKey({ ...parcel, waybill: "" }) : "";
    const visitRows = new Map<string, PlatformParcel[]>();
    const untimedStationPlaces = new Set<string>();
    for (const parcel of parcels) {
      const key = visit(parcel);
      if (key) visitRows.set(key, [...visitRows.get(key) || [], parcel]);
      else if (parcel.source === "cainiao" && !parcel.taken && !parcel.waybill && parcel.code && !parcel.stationArrivedAtMs) {
        untimedStationPlaces.add(JSON.stringify([parcel.name || parcel.address || "", parcel.code]));
      }
    }
    const sameVisit = (parcel: PlatformParcel, record: PickupCodeRecord) => record.kind === "pickup" && record.platform === "cainiao"
      && record.cainiaoStation?.owner === input.owner && !!visit(parcel) && record.code === parcel.code
      && record.stationArrivedAtMs === parcel.stationArrivedAtMs && record.locationName === parcel.name;
    const carrierMatches = (parcel: PlatformParcel) => visible.map(row => (updated.get(row.identity.id) ?? row).pickup)
      .filter(pickup => pickup?.cainiaoArrival?.owner === input.owner && pickup.cainiaoArrival.atMs === parcel.stationArrivedAtMs
        && pickup.locationName === parcel.name && pickup.code === parcel.code);
    const uniqueVisit = (parcel: PlatformParcel) => {
      const group = visitRows.get(visit(parcel));
      if (!group) return false;
      const stationCount = group.filter(row => "viaPhone" in row).length;
      const bills = new Set(group.map(row => row.waybill).filter(Boolean));
      return stationCount <= 1 && group.length - stationCount <= 1 && bills.size <= 1;
    };
    function stationId(parcel: PlatformParcel): string {
      const station = "viaPhone" in parcel;
      const bill = cainiaoStationWaybillKey(parcel.waybill);
      const numbered = bill ? [...records.values()].filter(record => record.kind === "pickup" && record.code === parcel.code &&
        record.cainiaoStation?.owner === input.owner && record.cainiaoStation.waybillKey === bill) : [];
      if (numbered.length === 1) return numbered[0].id;
      const matches = [...records.values()].filter(record => sameVisit(parcel, record));
      if (uniqueVisit(parcel) && matches.length === 1 && matches[0].kind === "pickup" &&
        (!bill || !matches[0].cainiaoStation?.waybillKey || bill === matches[0].cainiaoStation.waybillKey)) return matches[0].id;
      if (bill) return "cn-multistation:" + privateHash(JSON.stringify([input.owner, parcel.waybill, parcel.code]));
      const place = parcel.name || parcel.address || "";
      const legacy = "cn-station:" + privateHash(JSON.stringify([input.owner, place, parcel.code]));
      const isAdoptablePreUpgradeLegacy = (candidate: PickupCodeRecord | undefined, candidatePlace: string) =>
        candidate?.kind === "pickup" && candidate.platform === "cainiao" &&
        !candidate.cainiaoStation && !candidate.stationArrivedAtMs &&
        !untimedStationPlaces.has(JSON.stringify([candidatePlace, parcel.code])) &&
        (!candidate.completedAtMs || Boolean(parcel.taken) || candidate.completedAtMs >= (parcel.stationArrivedAtMs ?? 0));
      if (!visit(parcel)) {
        const prior = records.get(legacy);
        if (!station && !(prior?.kind === "pickup" && prior.cainiaoStation && !prior.cainiaoStation.recipientOnly)) return legacy;
        if (station && prior?.kind === "pickup" && prior.cainiaoStation?.owner === input.owner &&
          !prior.cainiaoStation.waybillKey && !prior.cainiaoStation.recipientOnly) return legacy;
      }
      if (uniqueVisit(parcel) && !matches.length) {
        if (isAdoptablePreUpgradeLegacy(records.get(legacy), place)) return legacy;
        if (place) {
          const emptyPlaceLegacy = "cn-station:" + privateHash(JSON.stringify([input.owner, "", parcel.code]));
          if (isAdoptablePreUpgradeLegacy(records.get(emptyPlaceLegacy), "") &&
              parcels.filter(item => !item.taken && item.code === parcel.code).length <= 2) {
            return emptyPlaceLegacy;
          }
        }
        return "cn-station:" + privateHash(JSON.stringify([input.owner, place, parcel.code, parcel.stationArrivedAtMs]));
      }
      const peers = visitRows.get(visit(parcel))?.filter(row => ("viaPhone" in row) === station && !row.waybill) ?? [];
      const occurrence = Math.max(0, peers.indexOf(parcel));
      const sameSource = matches.filter(row => row.kind === "pickup" && !!row.cainiaoStation?.recipientOnly !== station &&
        !row.cainiaoStation?.waybillKey);
      if (occurrence === 0 && sameSource.length === 1) return sameSource[0].id;
      return (station ? "cn-multistation:" : "cn-station:") + privateHash(JSON.stringify([
        input.owner, place, parcel.code, parcel.stationArrivedAtMs, occurrence,
      ]));
    }

    function addStandalone(parcel: PlatformParcel, id: string, station?: CainiaoStationArrival) {
      if (!parcel.code || (parcel.source !== "cainiao" && parcel.source !== "fengchao")) return;
      const current = records.get(id);
      if (current && (current.kind !== "pickup" || current.completedAtMs)) return;
      const next: PickupCodeRecord = {
        kind: "pickup", id, platform: parcel.source, code: parcel.code,
        capturedAtMs: current?.capturedAtMs || now,
        locationName: parcel.name || current?.locationName,
        address: parcel.address || current?.address,
        ...(parcel.stationArrivedAtMs || current?.stationArrivedAtMs ? {
          stationArrivedAtMs: parcel.stationArrivedAtMs || current?.stationArrivedAtMs,
        } : {}),
        ...(station ? { cainiaoStation: {
          owner: input.owner,
          waybillKey: cainiaoStationWaybillKey(station.waybill) || current?.cainiaoStation?.waybillKey,
          viaPhone: station.viaPhone || !!current?.cainiaoStation?.viaPhone,
        } } : current?.cainiaoStation ? { cainiaoStation: current.cainiaoStation } : parcel.stationArrivedAtMs ? {
          cainiaoStation: { owner: input.owner, viaPhone: false, recipientOnly: true },
        } : {}),
        ...(current?.note ? { note: current.note } : {}),
        ...(current?.editedAtMs ? { editedAtMs: current.editedAtMs } : {}),
      };
      if (stableJson(next) !== stableJson(current ?? null)) {
        records.set(id, next);
        pickupChanged = true;
      }
    }

    const parsedCabinets = (input.cabinets || []).map((cabinet): [PlatformParcel, CabinetParcel] => ([
      {
        source: "fengchao", waybill: normalizeWaybill(cabinet.expressId), code: cabinet.code,
        name: cabinet.cabinetName, address: cabinet.address,
      }, cabinet,
    ]));
    const candidates: [PlatformParcel, CabinetParcel?][] = [
      ...parcels.map((parcel): [PlatformParcel] => [parcel]), ...parsedCabinets,
    ];
    const takenStations = new Set<string>();
    for (const parcel of parcels) {
      if (parcel.source !== "cainiao" || !parcel.taken || input.detailTarget) continue;
      const completedAtMs = parcel.takenAtMs || now;
      if (parcel.unnumbered && parcel.code) {
        const id = stationId(parcel);
        const record = records.get(id);
        if (record?.kind === "pickup" && record.platform === "cainiao" &&
            record.code === parcel.code && record.capturedAtMs <= completedAtMs) {
          takenStations.add(id);
          if (!record.completedAtMs) {
            records.set(id, { ...record, completedAtMs });
            const dup = completePickupDuplicateGroup([...records.values()], completedAtMs, {
              excludeId: id,
              waybill: record.waybill,
              code: record.code,
              isCainiao: true,
              locationName: record.locationName,
              address: record.address,
            });
            if (dup.changed) for (const item of dup.records) records.set(item.id, item);
            pickupChanged = true;
          }
        }
      } else if (parcel.waybill) {
        const target = matchPlatformParcel(visible, parcel, input.owner);
        const observed = matchPlatformParcel(before, parcel, input.owner);
        const pickup = target?.pickup;
        if (target && pickup && !pickup.completedAtMs && samePlatformTarget(observed, target) &&
            pickup.waybill === parcel.waybill && pickup.waybillGeneration === (target.waybillReuseAtMs ?? 0) &&
            pickup.capturedAtMs <= completedAtMs && (!parcel.code || parcel.code === pickup.code)) {
          updated.set(target.identity.id, {
            ...target, pickup: { ...pickup, completedAtMs }, updatedAtMs: Math.max(now, target.updatedAtMs + 1),
          });
          const dup = completePickupDuplicateGroup([...records.values()], completedAtMs, {
            waybill: pickup.waybill,
            waybillGeneration: target.waybillReuseAtMs ?? 0,
            code: pickup.code,
            isCainiao: true,
            locationName: pickup.locationName,
            address: pickup.address,
          });
          if (dup.changed) {
            for (const item of dup.records) records.set(item.id, item);
            pickupChanged = true;
          }
        }
      }
    }
    const stationDispatches = new Set(input.cainiaoStations?.parcels.filter((item) => item.stationDispatch)
      .map(cainiaoStationParcelKey));
    for (const [observed, cabinet] of candidates) {
      // Signed packages may fill product details, never a pickup code or an obsolete delivery time.
      if (observed.taken && (!observed.waybill || !(observed.title || observed.productImageURL))) continue;
      const parcel: PlatformParcel = observed.taken
        ? { source: observed.source, waybill: observed.waybill, title: observed.title,
          cainiaoTitleRank: observed.cainiaoTitleRank, productImageURL: observed.productImageURL }
        : observed;
      const station = "viaPhone" in parcel ? parcel as CainiaoStationArrival : undefined;
      const target = matchPlatformParcel(visible, observed, input.owner);
      if (station && stationDispatches.has(cainiaoStationParcelKey(station)) &&
        (!station.waybill || !target || displayWaybill(target) !== station.waybill || unprojectedAccountOrder(target))) continue;
      const expected = matchPlatformParcel(before, observed, input.owner);
      if (target) {
        if (!samePlatformTarget(expected, target)) continue;
        const latest = updated.get(target.identity.id) || target;
        // Two provider parcels for one order cannot supply the missing waybill.
        if (parcel.waybill && unprojectedAccountOrder(target) &&
          candidates.some(([other]) => other !== parcel && other.waybill && other.waybill !== parcel.waybill &&
            matchPlatformParcel(visible, other, input.owner)?.identity.id === target.identity.id)) continue;
        const saved = latest.pddImport;
        let next = latest;
        if (input.detailTarget) {
          if (!samePlatformTarget(input.detailTarget, latest) ||
            input.detailTarget.forcedCompletedAtMs !== latest.forcedCompletedAtMs ||
            JSON.stringify(input.detailTarget.pddImport) !== JSON.stringify(latest.pddImport)) continue;
          const missingTitle = parcel.source === "jingdong"
            ? !hasLocalParcelTitle(latest) : !displayedPlatformFields(latest, now).title;
          const refreshTitle = input.userPull && !latest.platformFields?.manualTitle &&
            latest.platformFields?.title?.source === parcel.source &&
            (parcel.waybill === displayWaybill(latest) ||
              parcel.source === "jingdong" && !parcel.waybill && !!jdShoppingOrder(latest));
          next = enrichPlatformParcel(latest, {
            source: parcel.source, waybill: parcel.waybill,
            title: missingTitle || refreshTitle || (parcel.source === "cainiao" &&
              latest.platformFields?.title?.source === "cainiao") ? parcel.title : undefined,
            cainiaoTitleRank: parcel.cainiaoTitleRank,
            estimate: deliveryEstimateApplies(latest) ? parcel.estimate : undefined,
            productImageURL: parcel.productImageURL,
            privacyExtension: parcel.privacyExtension, recipientTail: parcel.recipientTail,
            pddDetails: parcel.pddDetails && stableJson(parcel.pddDetails) !== stableJson(saved?.details ?? null)
              ? parcel.pddDetails : undefined,
            shippingId: parcel.shippingId,
            orderIds: parcel.orderIds,
            traces: parcel.source === "pinduoduo" && latest.identity.manuallyAdded &&
              saved?.ownerKey === input.owner && saved?.shippingId && saved.shippingId === parcel.shippingId &&
              parcel.waybill === displayWaybill(latest) ? parcel.traces : undefined,
          }, now, input.cainiaoGeneration, input.owner, refreshTitle);
        } else {
          // The first verified image and its association must be part of the same save.
          if (parcel.source === "pinduoduo" && input.owner && parcel.waybill === displayWaybill(latest) &&
            parcel.orderIds?.length === 1 && acceptsPddParcelSource(latest)) {
            if (!saved) {
              next = {
                ...next,
                pddImport: {
                  ownerKey: input.owner,
                  orderId: parcel.orderIds[0],
                  ...(parcel.shippingId ? { shippingId: parcel.shippingId } : {}),
                },
              };
            } else if (saved.ownerKey === input.owner && !saved.shippingId && parcel.shippingId &&
              (!saved.orderId || saved.orderId === parcel.orderIds[0])) {
              next = { ...next, pddImport: { ...saved, orderId: parcel.orderIds[0], shippingId: parcel.shippingId } };
            }
          }
          next = enrichPlatformParcel(next, parcel, now, input.cainiaoGeneration, input.owner);
        }
        if (next !== latest) updated.set(target.identity.id, { ...next, updatedAtMs: Math.max(now, latest.updatedAtMs + 1) });
        if (parcel.source === "cainiao" && parcel.waybill && parcel.code && next.pickup?.code === parcel.code && !next.pickup.completedAtMs) {
          const copies = [...records.values()].filter(row => sameVisit(parcel, row));
          const bill = cainiaoStationWaybillKey(parcel.waybill);
          for (const row of records.values()) {
            if (row.kind !== "pickup" || row.completedAtMs || row.code !== parcel.code || row.cainiaoStation?.owner !== input.owner) continue;
            if (row.cainiaoStation.waybillKey ? row.cainiaoStation.waybillKey !== bill :
              !uniqueVisit(parcel) || carrierMatches(parcel).length !== 1 || copies.length !== 1 || copies[0] !== row || row.note) continue;
            records.delete(row.id);
            pickupChanged = true;
          }
        }
        if (cabinet) cabinetCandidates.push({ id: target.identity.id, separate: false, parcel: cabinet });
        continue;
      }
      if (expected) continue;
      if (!parcel.waybill && uniqueVisit(parcel) && carrierMatches(parcel).length === 1 &&
          [...records.values()].filter(row => sameVisit(parcel, row)).length <= 1) continue;
      if (station) {
        if (station.code && ![...state.shipments, ...input.observed.shipments].some((shipment) =>
          station.waybill && displayWaybill(shipment) === station.waybill)) {
          const id = stationId(station);
          if (!takenStations.has(id)) addStandalone(station, id, station);
        }
      } else if (parcel.source === "cainiao" && parcel.unnumbered) {
        const id = stationId(parcel);
        if (!takenStations.has(id)) addStandalone(parcel, id);
      } else if (cabinet && ![...state.shipments, ...input.observed.shipments].some((shipment) =>
        parcel.waybill && displayWaybill(shipment) === parcel.waybill)) {
        const id = "fc-cabinet:" + privateHash(JSON.stringify([input.owner, cabinet.cabinetCode, cabinet.boxId, cabinet.expressId, cabinet.code]));
        addStandalone(parcel, id);
        cabinetCandidates.push({ id, separate: true, parcel: cabinet });
      }
    }

    if (input.cainiaoStations?.accountComplete || input.cainiaoStations?.phoneComplete) {
      const active = input.cainiaoStations.parcels.filter((item) => !item.taken);
      const waybills = new Set(active.map((item) => cainiaoStationWaybillKey(item.waybill)));
      const ids = new Set(active.map(stationId));
      for (const old of input.observed.pickupCodeRecords ?? []) {
        if (old.kind !== "pickup" || old.completedAtMs || old.cainiaoStation?.owner !== input.owner || old.cainiaoStation.recipientOnly) continue;
        const station = old.cainiaoStation;
        if (!(station.viaPhone ? input.cainiaoStations.phoneComplete : input.cainiaoStations.accountComplete) ||
          ids.has(old.id) || (station.waybillKey && waybills.has(station.waybillKey))) continue;
        if (!station.waybillKey && active.some(item => (!item.stationArrivedAtMs || !old.stationArrivedAtMs)
          && item.code === old.code && (item.name || item.address || "") === (old.locationName || old.address || ""))) continue;
        const saved = records.get(old.id);
        if (saved?.kind === "pickup" && !saved.completedAtMs && saved.capturedAtMs === old.capturedAtMs) {
          records.set(old.id, { ...saved, completedAtMs: now });
          const dup = completePickupDuplicateGroup([...records.values()], now, {
            excludeId: old.id,
            waybill: saved.waybill,
            code: saved.code,
            isCainiao: true,
            locationName: saved.locationName,
            address: saved.address,
          });
          if (dup.changed) for (const item of dup.records) records.set(item.id, item);
          pickupChanged = true;
        }
      }
    }

    const sentHandoffIds = new Set(input.sentHandoffIds);
    for (const id of sentHandoffIds) {
      const saved = records.get(id);
      if (saved?.kind !== "handoff" || saved.platform !== "cainiao" || saved.completedAtMs || saved.expiredAtMs) continue;
      records.set(id, { ...saved, completedAtMs: now });
      pickupChanged = true;
    }
    for (const record of input.handoffs || []) {
      if (sentHandoffIds.has(record.id)) continue;
      const saved = records.get(record.id);
      if (saved && (saved.kind !== "handoff" || saved.completedAtMs || saved.expiredAtMs)) continue;
      const keepsExistingWindow = saved && !record.windowEndAtMs && !record.windowText &&
        (!record.windowStartAtMs || record.windowStartAtMs === saved.windowStartAtMs);
      const preservedWindow = keepsExistingWindow
        ? { windowStartAtMs: saved.windowStartAtMs, windowEndAtMs: saved.windowEndAtMs, windowText: saved.windowText }
        : undefined;
      const sameCapture = saved && sameHandoffCapture(saved, { ...record, capturedAtMs: saved.capturedAtMs });
      const next = {
        ...record, ...preservedWindow, capturedAtMs: saved?.capturedAtMs || record.capturedAtMs,
        ...(saved?.waybill && !record.waybill ? { waybill: saved.waybill } : {}),
        ...(saved?.carrierCode && !record.carrierCode ? { carrierCode: saved.carrierCode } : {}),
        providerTitle: record.providerTitle || (sameCapture ? saved.providerTitle : undefined),
        ...(sameCapture && saved.cloudReturnPlatform ? { cloudReturnPlatform: saved.cloudReturnPlatform } : {}),
        ...(saved?.note ? { note: saved.note } : {}),
        ...(saved?.editedAtMs ? { editedAtMs: saved.editedAtMs } : {}),
      };
      const deadline = parcelHandoffDeadline(next);
      const timed = deadline !== undefined && now >= deadline ? { ...next, expiredAtMs: deadline } : next;
      if (stableJson(timed) !== stableJson(saved ?? null)) {
        records.set(record.id, timed);
        pickupChanged = true;
      }
    }

    const next = updated.size || pickupChanged ? saveStateAndPrune({
      ...state, shipments: state.shipments.map((shipment) => updated.get(shipment.identity.id) || shipment),
    }, now, {}, state, [...records.values()]).state : state;
    const cards = activePickupCards(visibleShipments(next, now), next.pickupCodeRecords);
    const cabinetLinks = cabinetCandidates.flatMap(({ id, separate, parcel }) => {
      const card = cards.find((item) => item.target && item.code === parcel.code &&
        (separate ? "recordId" in item.target && item.target.recordId === id
          : "shipmentId" in item.target && item.target.shipmentId === id));
      return card ? [{ recordKey: parcelCardKey(card), parcel }] : [];
    });
    return { state: next, changed: next.revision > state.revision, cabinetLinks };
  });
}

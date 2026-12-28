import { sharedData, withSharedFileTransaction } from "../shared-file-transaction";
import { activeWatchScope, internationalShipment } from "../international-records";
import type { AppState, PendingManualQuery, Shipment } from "../../models";
import { isCainiaoPickup } from "../parcel-pickup";
import { normalizeWaybill } from "../status";
import {
  applyAccountShipment,
  applyManualShipment,
  displayWaybill,
  unprojectedAccountOrder,
  withDetailSelection,
} from "../shipment-policy";
import { requireScriptSource } from "../script-source";
import { shipmentReuseAnchorAtMs } from "../waybill-reuse";
import { ShipmentLifecycleChangedError, shipmentLifecycleKey } from "../shipment-lifecycle";
import {
  latestWatchTrackAtMs,
  upsertWatchFeedbackEntry,
  upsertCloudPddTombstoneEntry,
  upsertIgnoredCloudManualWaybillEntry,
} from "./retention";
import { loadState, saveState, saveStateAndPrune } from "./transaction";
import { completePickupDuplicateGroup } from "./pickup-merge";

function ownsShipment(state: AppState, shipment: Shipment): boolean {
  return !internationalShipment(shipment) ||
    Boolean(state.watchSource && state.watchSource.scope === activeWatchScope());
}

export function upsertShipment(incoming: Shipment, now = Date.now()): AppState {
  return withSharedFileTransaction(() => {
    if (incoming.identity.bindingSource != null) {
      requireScriptSource(incoming.identity.bindingSource);
    }
    const state = loadState(now);
    const current = state.shipments.find(
      (item) => item.identity.id === incoming.identity.id,
    );
    const shipment: Shipment = current
      ? incoming.identity.manuallyAdded
        ? applyManualShipment(current, incoming, now)
        : applyAccountShipment(current, incoming, now)
      : incoming.identity.manuallyAdded
        ? applyManualShipment(undefined, incoming, now)
        : applyAccountShipment(undefined, incoming, now);
    const canonicalWaybill = normalizeWaybill(displayWaybill(shipment));
    const clearedTombstones = incoming.identity.manuallyAdded && state.cloudPddTombstones?.length
      ? state.cloudPddTombstones.filter(
          entry => !(entry.action === "deleted" && entry.waybill === canonicalWaybill),
        )
      : state.cloudPddTombstones;
    const clearedIgnoredManual = incoming.identity.manuallyAdded &&
      !incoming.cloudExpressOrigin &&
      !incoming.pddCloudOrigin &&
      state.ignoredCloudManualWaybills?.length
      ? state.ignoredCloudManualWaybills.filter(entry => entry.waybill !== canonicalWaybill)
      : state.ignoredCloudManualWaybills;
    return saveState(
      {
        ...state,
        ...(clearedTombstones !== state.cloudPddTombstones ? { cloudPddTombstones: clearedTombstones } : {}),
        ...(clearedIgnoredManual !== state.ignoredCloudManualWaybills
          ? { ignoredCloudManualWaybills: clearedIgnoredManual }
          : {}),
        shipments: [
          ...state.shipments.filter(
            (item) => item.identity.id !== shipment.identity.id,
          ),
          shipment,
        ],
      },
      now,
      {},
      state,
    );
  });
}

/** The parcel lifecycle owns the note. An empty value clears it. */
export function setShipmentNote(expected: Shipment, note: string, now = Date.now()): AppState {
  return withSharedFileTransaction(() => {
    const state = loadState(now);
    const trimmed = String(note || "").trim();
    const current = state.shipments.find((item) => item.identity.id === expected.identity.id);
    if (!current || !ownsShipment(state, current) || shipmentLifecycleKey(current) !== shipmentLifecycleKey(expected)) {
      throw new ShipmentLifecycleChangedError();
    }
    if ((current.note || "") === trimmed) return state;
    // 抬一下 updatedAtMs：详情页与父页面用 preferNewerShipment 挑新的那份，不抬的话父页面回传的
    // 旧对象（同一时间戳）会把刚写的备注盖掉（2026-09-05 晚 iPhone 实测「保存没生效」）。
    const updated: Shipment = { ...current, updatedAtMs: Math.max(now, current.updatedAtMs + 1) };
    if (trimmed) updated.note = trimmed;
    else delete updated.note;
    return saveState(
      {
        ...state,
        shipments: state.shipments.map((item) =>
          item.identity.id === current.identity.id ? updated : item
        ),
      },
      now,
      {},
      state,
    );
  });
}

export function setShipmentProductName(expected: Shipment, name: string, now = Date.now(), displayedName?: string): AppState {
  return withSharedFileTransaction(() => {
    const state = loadState(now);
    const current = state.shipments.find((item) => item.identity.id === expected.identity.id);
    if (!current || !ownsShipment(state, current) || shipmentLifecycleKey(current) !== shipmentLifecycleKey(expected)) {
      throw new ShipmentLifecycleChangedError();
    }
    const waybill = unprojectedAccountOrder(current) ? "" : displayWaybill(current);
    const waybillGeneration = current.waybillReuseAtMs ?? 0;
    const previous = current.platformFields;
    const fields = previous?.waybill === waybill && previous.waybillGeneration === waybillGeneration
      ? previous : undefined;
    const title = name.trim().slice(0, 512);
    // The user can restore an earlier local edit after a peer changed the displayed name.
    const peerIsNewer = fields?.cloudProductNameManual &&
      (fields.cloudProductNameObservedAtMs ?? 0) > (fields.manualTitleEditedAtMs ?? 0);
    if (title === (fields?.manualTitle || "") && !peerIsNewer && (displayedName ?? title) === title) return state;
    const platformFields = {
      ...fields, waybill, waybillGeneration, manualTitle: title || undefined,
      manualTitleEditedAtMs: Math.max(now, (fields?.manualTitleEditedAtMs ?? 0) + 1),
    };
    const updated = { ...current, platformFields, updatedAtMs: Math.max(now, current.updatedAtMs + 1) };
    return saveState({
      ...state,
      shipments: state.shipments.map((item) => item === current ? updated : item),
    }, now, {}, state);
  });
}

const DETAIL_SELECTION_STATE_CACHE_MAX = 256;

const verifiedDetailSelectionStateRefs = new Map<string, string>();

/**
 * Sticky detail selection is recorded when the detail page shows a package (audit D7, adopted
 * 2026-09-25: all three clients record it at display, Lite on every render and Pipi on every detail
 * load). iOS used to record it only when a detail refresh or entry query committed, so a package
 * delivered later by the list or a background round could replace the one the user had been looking
 * at. Only the stored row's own selection changes; returns null when nothing had to be written.
 */
export function recordShipmentDetailSelection(id: string, now = Date.now()): AppState | null {
  const currentRef = sharedData().stateRef;
  if (currentRef && verifiedDetailSelectionStateRefs.get(id) === currentRef) {
    return null;
  }
  return withSharedFileTransaction(() => {
    const innerRef = sharedData().stateRef;
    if (innerRef && verifiedDetailSelectionStateRefs.get(id) === innerRef) {
      return null;
    }
    const state = loadState(now);
    const current = state.shipments.find((item) => item.identity.id === id);
    if (!current) return null;
    const selected = withDetailSelection(current, now);
    const rememberRef = () => {
      const nextRef = sharedData().stateRef;
      if (!nextRef) return;
      if (verifiedDetailSelectionStateRefs.size >= DETAIL_SELECTION_STATE_CACHE_MAX) {
        const oldest = verifiedDetailSelectionStateRefs.keys().next().value;
        if (oldest !== undefined) verifiedDetailSelectionStateRefs.delete(oldest);
      }
      verifiedDetailSelectionStateRefs.set(id, nextRef);
    };
    if (selected === current) {
      rememberRef();
      return null;
    }
    const saved = saveState({
      ...state,
      shipments: state.shipments.map((item) => item.identity.id === id ? selected : item),
    }, now, {}, state);
    rememberRef();
    return saved;
  });
}

export function removeShipment(id: string, now = Date.now()): AppState {
  return removeShipmentWithCleanup(id, now).state;
}

export function removeShipmentWithCleanup(
  id: string,
  now = Date.now(),
): { state: AppState; routesPruned: boolean } {
  return withSharedFileTransaction(() => {
    const state = loadState(now);
    const shipment = state.shipments.find((item) => item.identity.id === id);
    if (shipment && !ownsShipment(state, shipment)) throw new ShipmentLifecycleChangedError();
    const canonical = shipment ? displayWaybill(shipment) : "";
    const watchScope = state.watchSource?.scope || activeWatchScope();
    const watchFeedback = shipment && internationalShipment(shipment) && watchScope && id.startsWith("watch:")
      ? upsertWatchFeedbackEntry(state.watchFeedback, {
          scope: watchScope,
          watchRecordId: id.slice("watch:".length),
          waybill: canonical,
          action: "deleted",
          actedAt: now,
          latestTrackAtMs: latestWatchTrackAtMs(shipment),
        })
      : state.watchFeedback;
    const cloudOriginWaybill = shipment?.pddCloudOrigin?.waybill ||
      (shipment?.identity.manuallyAdded
        ? (shipment.cloudExpressOrigin?.waybill || (shipment.pddImport ? canonical : ""))
        : "");
    const cloudPddTombstones = cloudOriginWaybill
      ? upsertCloudPddTombstoneEntry(state.cloudPddTombstones, {
          waybill: normalizeWaybill(cloudOriginWaybill || canonical),
          anchorAt: Math.max(0, Math.trunc(Number(shipment?.identity.createdAtMs) || 0)),
          action: "deleted",
          actedAtMs: now,
        }, now)
      : state.cloudPddTombstones;
    const ignoredCloudManualWaybills = shipment?.identity.manuallyAdded && !cloudOriginWaybill && canonical
      ? upsertIgnoredCloudManualWaybillEntry(state.ignoredCloudManualWaybills, {
          waybill: normalizeWaybill(canonical),
          anchorAt: Math.max(
            0,
            Math.trunc(shipmentReuseAnchorAtMs(shipment, now) || Number(shipment.identity.createdAtMs) || now),
          ),
          ignoredAtMs: now,
        }, now)
      : state.ignoredCloudManualWaybills;
    return saveStateAndPrune(
      {
        ...state,
        ...(watchFeedback !== state.watchFeedback ? { watchFeedback } : {}),
        ...(cloudPddTombstones !== state.cloudPddTombstones ? { cloudPddTombstones } : {}),
        ...(ignoredCloudManualWaybills !== state.ignoredCloudManualWaybills ? { ignoredCloudManualWaybills } : {}),
        pendingQueries: shipment
          ? state.pendingQueries.filter(
              (pending) =>
                normalizeWaybill(pending.waybill) !== canonical,
            )
          : state.pendingQueries,
        shipments: state.shipments.filter(
          (item) => item.identity.id !== id,
        ),
      },
      now,
      { forceSidecarPrune: true },
      state,
    );
  });
}

export function forceCompleteShipment(
  id: string,
  now = Date.now(),
): AppState {
  return withSharedFileTransaction(() => {
    const state = loadState(now);
    const current = state.shipments.find((item) => item.identity.id === id);
    if (current && !ownsShipment(state, current)) throw new ShipmentLifecycleChangedError();
    if (!current || current.timeline.semantic === "COMPLETED") return state;
    const canonical = displayWaybill(current);
    const watchScope = state.watchSource?.scope || activeWatchScope();
    const watchFeedback = internationalShipment(current) && watchScope && id.startsWith("watch:")
      ? upsertWatchFeedbackEntry(state.watchFeedback, {
          scope: watchScope,
          watchRecordId: id.slice("watch:".length),
          waybill: canonical,
          action: "completed",
          actedAt: now,
          latestTrackAtMs: latestWatchTrackAtMs(current),
        })
      : state.watchFeedback;
    const cloudOriginWaybill = current.pddCloudOrigin?.waybill ||
      (current.identity.manuallyAdded
        ? (current.cloudExpressOrigin?.waybill || (current.pddImport ? canonical : ""))
        : "");
    const cloudPddTombstones = cloudOriginWaybill
      ? upsertCloudPddTombstoneEntry(state.cloudPddTombstones, {
          waybill: normalizeWaybill(cloudOriginWaybill || canonical),
          anchorAt: Math.max(0, Math.trunc(Number(current.identity.createdAtMs) || 0)),
          action: "completed",
          actedAtMs: now,
        }, now)
      : state.cloudPddTombstones;
    const duplicateCompletion = current.pickup && !current.pickup.completedAtMs && state.pickupCodeRecords?.length
      ? completePickupDuplicateGroup(state.pickupCodeRecords, now, {
          waybill: current.pickup.waybill || canonical,
          waybillGeneration: current.waybillReuseAtMs ?? 0,
          code: current.pickup.code,
          isCainiao: isCainiaoPickup(current.pickup),
          locationName: current.pickup.locationName,
          address: current.pickup.address,
        })
      : undefined;
    return saveState(
      {
        ...state,
        ...(watchFeedback !== state.watchFeedback ? { watchFeedback } : {}),
        ...(cloudPddTombstones !== state.cloudPddTombstones ? { cloudPddTombstones } : {}),
        shipments: state.shipments.map((item) =>
          item.identity.id === id
            ? {
                ...item,
                forcedCompletedAtMs: now,
                updatedAtMs: now,
              }
            : item
        ),
      },
      now,
      duplicateCompletion?.changed ? { pickupCodeRecords: duplicateCompletion.records } : {},
      state,
    );
  });
}

export function upsertPendingQuery(
  pending: PendingManualQuery,
  now = Date.now(),
): AppState {
  return withSharedFileTransaction(() => {
    requireScriptSource(pending.source);
    const state = loadState(now);
    const canonicalWaybill = normalizeWaybill(pending.waybill);
    const clearedIgnoredManual = canonicalWaybill && state.ignoredCloudManualWaybills?.length
      ? state.ignoredCloudManualWaybills.filter((entry) => entry.waybill !== canonicalWaybill)
      : state.ignoredCloudManualWaybills;
    return saveState(
      {
        ...state,
        ...(clearedIgnoredManual !== state.ignoredCloudManualWaybills
          ? { ignoredCloudManualWaybills: clearedIgnoredManual }
          : {}),
        pendingQueries: [
          ...state.pendingQueries.filter((item) => item.id !== pending.id),
          pending,
        ],
      },
      now,
      {},
      state,
    );
  });
}

export function removePendingQuery(id: string, now = Date.now()): AppState {
  return withSharedFileTransaction(() => {
    const state = loadState(now);
    return saveState(
      {
        ...state,
        pendingQueries: state.pendingQueries.filter((item) => item.id !== id),
      },
      now,
      {},
      state,
    );
  });
}

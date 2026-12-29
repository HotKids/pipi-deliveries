import { activeWatchScope, internationalShipment } from "../international-records";
import type {
  AppState,
  CloudPddParcelTombstone,
  IgnoredCloudManualWaybill,
  PendingManualQuery,
  PickupCodeRecord,
  Shipment,
  WatchFeedbackRecord,
} from "../../models";
import { parcelHandoffDeadline } from "../parcel-handoff-expiry";
import {
  isConfirmedNoItemOrder,
  isHiddenCompletedOrderPlaceholder,
  normalizedProjectedWaybill,
  normalizeWaybill,
  pruneShipments,
  signedRetentionAtMs,
  timedTracks,
} from "../status";
import { applyAccountShipment, displayWaybill, hasPddParcelSource, pddDispatchTime, unprojectedAccountOrder } from "../shipment-policy";
import { pendingManualPreviewExpired } from "../manual-preview";
import { EXPRESS_POLICY } from "../../contracts/express-policy.generated";
import { attachedShipmentIds } from "../waybill-ownership";
import { SCRIPT_BINDING_SOURCE } from "../script-source";
import { shipmentReuseAnchorAtMs } from "../waybill-reuse";
import { PENDING_TTL_MS } from "./envelope";

export function prunePending(
  values: readonly PendingManualQuery[],
  now: number,
): PendingManualQuery[] {
  return values.filter(
    (value) =>
      Boolean(value?.id && value.waybill) &&
      value.createdAtMs > 0 &&
      value.createdAtMs <= now &&
      now - value.createdAtMs < PENDING_TTL_MS,
  );
}

export function hasTimedShipmentAuthority(shipment: Shipment): boolean {
  return [
    shipment.timeline,
    ...(shipment.sourceTimeline ? [shipment.sourceTimeline] : []),
    ...(shipment.manualTimelines || []),
  ].some((timeline) => timedTracks(timeline.tracks).length > 0);
}

export function pruneExpiredManualPlaceholders(
  shipments: readonly Shipment[],
  now: number,
): Shipment[] {
  return shipments.filter((shipment) => {
    if (shipment.emptyTimelineHiddenAtMs || !shipment.identity.manuallyAdded ||
        pddDispatchTime(shipment) || hasTimedShipmentAuthority(shipment)) {
      return true;
    }
    return !pendingManualPreviewExpired(Number(shipment.identity.createdAtMs), now);
  });
}

const EMPTY_TIMELINE_HIDDEN_MS = 7 * 24 * 60 * 60 * 1000;

export function mergeEmptyTimelineRetirements(
  previous: AppState["emptyTimelineRetirements"],
  incoming: AppState["emptyTimelineRetirements"],
  shipments: readonly Shipment[],
): NonNullable<AppState["emptyTimelineRetirements"]> {
  const entries = new Map<string, NonNullable<AppState["emptyTimelineRetirements"]>[number]>();
  for (const item of [...(Array.isArray(previous) ? previous : []),
    ...(Array.isArray(incoming) ? incoming : []), ...shipments.flatMap((shipment) => {
    const hiddenAtMs = Number(shipment.emptyTimelineHiddenAtMs);
    const source = shipment.identity.bindingSource;
    return hiddenAtMs > 0 && source ? [{ id: shipment.identity.id, source,
      waybill: displayWaybill(shipment), hiddenAtMs }] : [];
  })]) {
    if (!item || typeof item !== "object") continue;
    const waybill = normalizeWaybill(item.waybill);
    if (typeof item.id !== "string" || !item.id || item.source !== SCRIPT_BINDING_SOURCE || !waybill ||
        !Number.isFinite(item.hiddenAtMs) || item.hiddenAtMs <= 0) continue;
    const key = `${item.source}:${item.id}:${waybill}`;
    const previous = entries.get(key);
    entries.set(key, { id: item.id, source: item.source, waybill,
      hiddenAtMs: previous ? Math.min(previous.hiddenAtMs, item.hiddenAtMs) : item.hiddenAtMs });
  }
  return [...entries.values()];
}

export function applyEmptyTimelineRetirements(
  shipments: readonly Shipment[],
  retirements: AppState["emptyTimelineRetirements"],
  now: number,
): Shipment[] {
  return shipments.flatMap((shipment) => {
    // This is the canonical-waybill comparison used by sameCanonicalWaybill;
    // the original owner id also catches a later unprojected order-only replay.
    const matches = (retirements || []).filter((item) =>
      item.source === shipment.identity.bindingSource && (
        item.id === shipment.identity.id || item.waybill === displayWaybill(shipment)
      ));
    if (!matches.length) return [shipment];
    const hiddenAtMs = Math.min(...matches.map((item) => item.hiddenAtMs));
    // A new manual submission is a new owner; old generations and automatic imports stay retired.
    if (shipment.identity.manuallyAdded && shipment.identity.createdAtMs <= now &&
        matches.every((item) => shipment.identity.createdAtMs > item.hiddenAtMs)) return [shipment];
    return now - hiddenAtMs >= EMPTY_TIMELINE_HIDDEN_MS ? []
      : [{ ...shipment, emptyTimelineHiddenAtMs: hiddenAtMs }];
  });
}

const WATCH_FEEDBACK_MAX = 256;

const CLOUD_PDD_TOMBSTONE_MAX = 256;

const CLOUD_PDD_TOMBSTONE_TTL_MS = 90 * 24 * 60 * 60 * 1000;

export const IGNORED_CLOUD_MANUAL_WAYBILL_MAX = 2048;

export const IGNORED_CLOUD_MANUAL_WAYBILL_TTL_MS = 365 * 24 * 60 * 60 * 1000;

const PICKUP_CODE_HISTORY_TTL_MS = 90 * 24 * 60 * 60 * 1000;

const PICKUP_CODE_HISTORY_MAX = 500;

export function prunePickupCodeRecords(
  records: readonly PickupCodeRecord[] | undefined,
  now: number,
): PickupCodeRecord[] | undefined {
  if (!Array.isArray(records)) return undefined;
  if (!records.length) return [];
  const historyEntries: Array<{ item: PickupCodeRecord; historyClock: number }> = [];
  for (const item of records) {
    const deadline = parcelHandoffDeadline(item);
    const expiredClock = item.kind === "handoff"
      ? (item.expiredAtMs || (deadline !== undefined && deadline <= now ? deadline : 0))
      : 0;
    const historyClock = (item.completedAtMs && item.completedAtMs > 0 ? item.completedAtMs : 0) || expiredClock;
    if (historyClock > 0) {
      if (now - historyClock <= PICKUP_CODE_HISTORY_TTL_MS) {
        historyEntries.push({ item, historyClock });
      }
    }
  }
  const retainedHistory = new Set(
    historyEntries
      .sort((left, right) => right.historyClock - left.historyClock || right.item.capturedAtMs - left.item.capturedAtMs)
      .slice(0, PICKUP_CODE_HISTORY_MAX)
      .map((entry) => entry.item),
  );
  return records.filter((item) => {
    const deadline = parcelHandoffDeadline(item);
    const expiredClock = item.kind === "handoff"
      ? (item.expiredAtMs || (deadline !== undefined && deadline <= now ? deadline : 0))
      : 0;
    const isHistory = Boolean((item.completedAtMs && item.completedAtMs > 0) || expiredClock > 0);
    return !isHistory || retainedHistory.has(item);
  });
}

export function normalizeWatchFeedback(
  records: readonly WatchFeedbackRecord[] | undefined,
): WatchFeedbackRecord[] {
  if (!Array.isArray(records) || !records.length) return [];
  const byKey = new Map<string, WatchFeedbackRecord>();
  for (const item of records) {
    if (!item || typeof item !== "object") continue;
    const scope = typeof item.scope === "string" ? item.scope.trim() : "";
    const watchRecordId = typeof item.watchRecordId === "string" ? item.watchRecordId.trim() : "";
    const waybill = typeof item.waybill === "string" ? item.waybill.trim() : "";
    const action = item.action === "completed" || item.action === "deleted" ? item.action : null;
    const actedAt = Number(item.actedAt);
    const latestTrackAtMs = Math.max(0, Number(item.latestTrackAtMs) || 0);
    if (!scope || !watchRecordId || !waybill || !action || !Number.isFinite(actedAt) || actedAt <= 0) continue;
    const key = `${scope}\u0000${watchRecordId}`;
    const existing = byKey.get(key);
    if (!existing || actedAt >= existing.actedAt) {
      byKey.set(key, { scope, watchRecordId, waybill, action, actedAt, latestTrackAtMs });
    }
  }
  return [...byKey.values()]
    .sort((left, right) => right.actedAt - left.actedAt)
    .slice(0, WATCH_FEEDBACK_MAX);
}

export function normalizeCloudPddTombstones(
  records: readonly CloudPddParcelTombstone[] | undefined,
  now: number,
): CloudPddParcelTombstone[] {
  if (!Array.isArray(records) || !records.length) return [];
  const byKey = new Map<string, CloudPddParcelTombstone>();
  for (const item of records) {
    if (!item || typeof item !== "object") continue;
    const waybill = normalizeWaybill(String(item.waybill || ""));
    const anchorAt = Math.max(0, Math.trunc(Number(item.anchorAt) || 0));
    const action = item.action === "completed" || item.action === "deleted" ? item.action : null;
    const actedAtMs = Number(item.actedAtMs);
    if (!waybill || !action || !Number.isFinite(actedAtMs) || actedAtMs <= 0) continue;
    if (now - actedAtMs > CLOUD_PDD_TOMBSTONE_TTL_MS) continue;
    const key = `${waybill}\u0000${anchorAt}`;
    const existing = byKey.get(key);
    if (!existing || actedAtMs >= existing.actedAtMs) {
      byKey.set(key, { waybill, anchorAt, action, actedAtMs });
    }
  }
  return [...byKey.values()]
    .sort((left, right) => right.actedAtMs - left.actedAtMs)
    .slice(0, CLOUD_PDD_TOMBSTONE_MAX);
}

export function latestWatchTrackAtMs(shipment: Shipment): number {
  let latest = 0;
  for (const track of shipment.timeline.tracks) {
    if (typeof track.timeMs === "number" && Number.isFinite(track.timeMs) && track.timeMs > latest) {
      latest = track.timeMs;
    }
  }
  if (latest > 0) return latest;
  return Math.max(0, Number(shipment.timeline.statusEventAtMs) || 0, Number(shipment.updatedAtMs) || 0);
}

export function upsertWatchFeedbackEntry(
  records: readonly WatchFeedbackRecord[] | undefined,
  entry: WatchFeedbackRecord,
): WatchFeedbackRecord[] {
  return normalizeWatchFeedback([...(records ?? []), entry]);
}

export function upsertCloudPddTombstoneEntry(
  records: readonly CloudPddParcelTombstone[] | undefined,
  entry: CloudPddParcelTombstone,
  now: number,
): CloudPddParcelTombstone[] {
  return normalizeCloudPddTombstones([...(records ?? []), entry], now);
}

export function normalizeIgnoredCloudManualWaybills(
  records: readonly IgnoredCloudManualWaybill[] | undefined,
  now: number,
): IgnoredCloudManualWaybill[] {
  if (!Array.isArray(records) || !records.length) return [];
  const byKey = new Map<string, IgnoredCloudManualWaybill>();
  for (const item of records) {
    if (!item || typeof item !== "object") continue;
    const waybill = normalizeWaybill(String(item.waybill || ""));
    const anchorAt = Math.max(0, Math.trunc(Number(item.anchorAt) || 0));
    const rawIgnoredAtMs = Number(item.ignoredAtMs);
    const ignoredAtMs = Number.isFinite(rawIgnoredAtMs) && rawIgnoredAtMs > 0
      ? Math.trunc(rawIgnoredAtMs)
      : (anchorAt > 0 ? anchorAt : now);
    if (!waybill || ignoredAtMs <= 0) continue;
    if (now - ignoredAtMs > IGNORED_CLOUD_MANUAL_WAYBILL_TTL_MS) continue;
    const key = `${waybill}\u0000${anchorAt}`;
    const existing = byKey.get(key);
    if (!existing || ignoredAtMs >= existing.ignoredAtMs) {
      byKey.set(key, { waybill, anchorAt, ignoredAtMs });
    }
  }
  return [...byKey.values()]
    .sort((left, right) => right.ignoredAtMs - left.ignoredAtMs)
    .slice(0, IGNORED_CLOUD_MANUAL_WAYBILL_MAX);
}

export function collectPrunedSignedManualIgnores(
  beforeRetention: readonly Shipment[],
  afterRetention: readonly Shipment[],
  now: number,
): IgnoredCloudManualWaybill[] {
  const retainedIds = new Set(afterRetention.map((shipment) => shipment.identity.id));
  const entries: IgnoredCloudManualWaybill[] = [];
  for (const shipment of beforeRetention) {
    if (retainedIds.has(shipment.identity.id)) continue;
    if (
      !shipment.identity.manuallyAdded ||
      shipment.cloudExpressOrigin ||
      shipment.pddCloudOrigin ||
      shipment.pddImport ||
      internationalShipment(shipment) ||
      shipment.timeline.semantic !== "COMPLETED"
    ) {
      continue;
    }
    const settledAtMs = signedRetentionAtMs(shipment, now);
    if (!settledAtMs || now - settledAtMs < EXPRESS_POLICY.retention.signedDeletionMs) continue;
    const waybill = normalizeWaybill(displayWaybill(shipment));
    if (!waybill) continue;
    entries.push({
      waybill,
      anchorAt: Math.max(
        0,
        Math.trunc(shipmentReuseAnchorAtMs(shipment, now) || Number(shipment.identity.createdAtMs) || settledAtMs),
      ),
      ignoredAtMs: now,
    });
  }
  return entries;
}

export function upsertIgnoredCloudManualWaybillEntry(
  records: readonly IgnoredCloudManualWaybill[] | undefined,
  entry: IgnoredCloudManualWaybill,
  now: number,
): IgnoredCloudManualWaybill[] {
  return normalizeIgnoredCloudManualWaybills([...(records ?? []), entry], now);
}

export function visibleShipments(
  state: AppState,
  now = Date.now(),
  includePendingPdd = false,
): Shipment[] {
  const candidates = storedShipmentsForProcessing(state, now, includePendingPdd).filter(
    (shipment) => !isHiddenCompletedOrderPlaceholder(shipment),
  );
  const occupiedAutomaticBills = new Set<string>();
  for (const shipment of candidates) {
    if (!shipment.identity.manuallyAdded && !unprojectedAccountOrder(shipment) && !internationalShipment(shipment)) {
      const bill = normalizeWaybill(displayWaybill(shipment));
      if (bill) occupiedAutomaticBills.add(bill);
    }
  }
  if (!occupiedAutomaticBills.size) return candidates;
  return candidates.filter(
    (shipment) =>
      !shipment.identity.manuallyAdded ||
      !occupiedAutomaticBills.has(normalizeWaybill(displayWaybill(shipment))),
  );
}

/** Preserve projection and alignment work for display-only hidden order placeholders. */
export function storedShipmentsForProcessing(state: AppState, now = Date.now(), includePendingPdd = false): Shipment[] {
  // 归属方案 T3（用户 2026-09-25）：同一运单号上挂靠在先占号那一行后面的行不进列表、小组件与搜索；行和它的数据都留着。
  const attached = attachedShipmentIds(state.shipments);
  const canReadWatches = Boolean(state.watchSource && state.watchSource.scope === activeWatchScope());
  return pruneShipments(
    state.shipments.filter(
      (shipment) =>
        (!internationalShipment(shipment) || canReadWatches) &&
        (
          shipment.identity.bindingSource == null ||
          shipment.identity.bindingSource === SCRIPT_BINDING_SOURCE
        ) &&
        (!shipment.identity.manuallyAdded || hasTimedShipmentAuthority(shipment) ||
          includePendingPdd && hasPddParcelSource(shipment)) &&
        // 方案 B (user 2026-09-25): a confirmed no-item JD order is hidden like a retention-hidden
        // row. Only the lists skip it; retention below still sees it, so nothing is deleted early.
        !isConfirmedNoItemOrder(shipment) &&
        !attached.has(shipment.identity.id),
    ),
    now,
  );
}

function hasDurableOrderProjectionAuthority(shipment: Shipment): boolean {
  if (
    shipment.identity.bindingSource === SCRIPT_BINDING_SOURCE &&
    shipment.identity.accountOrder &&
    normalizedProjectedWaybill(shipment.identity)
  ) {
    return true;
  }
  return Boolean(
    shipment.automaticOwnership?.observations.some((observation) =>
      observation.bindingValid !== false &&
      observation.source === SCRIPT_BINDING_SOURCE &&
      observation.identity.bindingSource === SCRIPT_BINDING_SOURCE &&
      observation.identity.accountOrder &&
      normalizedProjectedWaybill(observation.identity)
    ),
  );
}

// Non-signed account rows keep their existing hidden cache policy.
const RETIRED_ACCOUNT_MEMORY_MS = 30 * 24 * 60 * 60 * 1000;

function retainsRetiredAccountRow(shipment: Shipment, now: number): boolean {
  if (shipment.identity.manuallyAdded) return false;
  if (shipment.identity.bindingSource !== SCRIPT_BINDING_SOURCE) return false;
  const settledAtMs = Number(shipment.settledAtMs);
  if (!Number.isFinite(settledAtMs) || settledAtMs <= 0 || settledAtMs > now) {
    return false;
  }
  return now - settledAtMs < RETIRED_ACCOUNT_MEMORY_MS;
}

export function retainDurableShipments(
  shipments: readonly Shipment[],
  now: number,
): Shipment[] {
  const visibleIds = new Set(
    pruneShipments(shipments, now).map((shipment) => shipment.identity.id),
  );
  return shipments.filter((shipment) => {
    const hiddenAtMs = Number(shipment.emptyTimelineHiddenAtMs);
    if (hiddenAtMs > 0) return now - hiddenAtMs < EMPTY_TIMELINE_HIDDEN_MS;
    // Signed rows retain their history for seven hidden days. Neither an order
    // projection nor a newly created manual owner can extend the day-21 cutoff.
    if (shipment.timeline.semantic === "COMPLETED") {
      const settledAtMs = signedRetentionAtMs(shipment, now);
      return !settledAtMs || now - settledAtMs < EXPRESS_POLICY.retention.signedDeletionMs;
    }
    return visibleIds.has(shipment.identity.id) ||
    (
      shipment.identity.manuallyAdded &&
      Number.isFinite(shipment.identity.createdAtMs) &&
      shipment.identity.createdAtMs > 0 &&
      shipment.identity.createdAtMs <= now &&
      now - shipment.identity.createdAtMs < PENDING_TTL_MS
    ) ||
    retainsRetiredAccountRow(shipment, now) ||
    hasDurableOrderProjectionAuthority(shipment);
  });
}

export function isStoredShipmentRetained(shipment: Shipment, now = Date.now()): boolean {
  return pruneExpiredManualPlaceholders(retainDurableShipments([shipment], now), now).length > 0;
}

export function stateRetentionExpired(state: AppState, now = Date.now()): boolean {
  return prunePending(state.pendingQueries, now).length !== state.pendingQueries.length ||
    state.shipments.some(shipment => !isStoredShipmentRetained(shipment, now));
}

export function preserveDurableOrderProjections(
  previousShipments: readonly Shipment[],
  candidateShipments: readonly Shipment[],
  now: number,
): Shipment[] {
  const previousById = new Map(
    previousShipments.map((shipment) => [shipment.identity.id, shipment]),
  );
  return candidateShipments.map((candidate) => {
    const previous = previousById.get(candidate.identity.id);
    if (
      !previous?.identity.accountOrder ||
      !candidate.identity.accountOrder ||
      !normalizedProjectedWaybill(previous.identity) ||
      normalizedProjectedWaybill(candidate.identity)
    ) {
      return candidate;
    }
    const restored = applyAccountShipment(candidate, previous, now);
    return {
      ...restored,
      accountRecord: candidate.accountRecord || restored.accountRecord,
      updatedAtMs: Math.max(candidate.updatedAtMs, restored.updatedAtMs),
    };
  });
}

import { withSharedFileTransaction } from "../shared-file-transaction";
import { normalizeTimelineSlot } from "../timeline-slot";
import type { AccountBinding, AppState, BindingSource, PendingManualQuery, Shipment } from "../../models";
import { normalizedProjectedWaybill, normalizeWaybill } from "../status";
import {
  applyAccountShipment,
  applySameSourceTimeline,
  displayWaybill,
  selectShipmentTimeline,
  preserveSettledShipment,
} from "../shipment-policy";
import { requireScriptSource } from "../script-source";
import { stableJson } from "./envelope";
import { phone } from "./account-state";
import { hasTimedShipmentAuthority } from "./retention";
import { loadState, readAppStateSnapshot, saveState, saveStateAndPrune } from "./transaction";
import type { RefreshNotificationContext } from "./signing";

function replaceShipment(
  shipments: readonly Shipment[],
  incoming: Shipment,
): Shipment[] {
  return [
    ...shipments.filter((item) => item.identity.id !== incoming.identity.id),
    incoming,
  ];
}

function pendingVersion(value: PendingManualQuery | undefined): string {
  return value ? stableJson(value) : "";
}

function rebaseNewAccountProjection(
  before: Shipment,
  current: Shipment,
  incoming: Shipment,
): Shipment | null {
  const projected = normalizedProjectedWaybill(incoming.identity);
  if (
    !before.identity.accountOrder ||
    !current.identity.accountOrder ||
    !incoming.identity.accountOrder ||
    normalizedProjectedWaybill(before.identity) ||
    normalizedProjectedWaybill(current.identity) ||
    !projected ||
    current.identity.bindingSource !== incoming.identity.bindingSource ||
    normalizeWaybill(current.identity.sourceId) !==
      normalizeWaybill(incoming.identity.sourceId)
  ) {
    return null;
  }
  const rebased = applyAccountShipment(
    current,
    incoming,
    current.updatedAtMs,
  );
  return {
    ...rebased,
    statusPresentation: rebased.statusPresentation?.scope === "ORDER"
      ? undefined
      : rebased.statusPresentation,
    updatedAtMs: current.updatedAtMs,
  };
}

function coreIdentityWithoutEnrichment(identity: Shipment["identity"]): Record<string, unknown> {
  const {
    courierCode: _courierCode,
    rawCourierCode: _rawCourierCode,
    companyName: _companyName,
    carrierIsBuiltIn: _carrierIsBuiltIn,
    carrierKuaidi100Code: _carrierKuaidi100Code,
    carrierTableVersion: _carrierTableVersion,
    productImageURL: _productImageURL,
    ...core
  } = identity;
  return core;
}

/** Independent provider results may commit together; a newer result in the same slot wins. */
function rebaseIndependentTimelines(before: Shipment, current: Shipment, incoming: Shipment, now: number): Shipment | null {
  const digest = (value: unknown) => stableJson(value ?? null);
  const coreBefore = digest(coreIdentityWithoutEnrichment(before.identity));
  if (
    coreBefore !== digest(coreIdentityWithoutEnrichment(current.identity)) ||
    coreBefore !== digest(coreIdentityWithoutEnrichment(incoming.identity)) ||
    before.forcedCompletedAtMs !== current.forcedCompletedAtMs ||
    before.emptyTimelineHiddenAtMs !== current.emptyTimelineHiddenAtMs
  ) {
    return null;
  }
  const identityChangedOnCurrent = digest(before.identity) !== digest(current.identity);
  const identityChangedOnIncoming = digest(before.identity) !== digest(incoming.identity);
  if (identityChangedOnCurrent && identityChangedOnIncoming && digest(current.identity) !== digest(incoming.identity)) {
    return null;
  }
  if (digest(before.manualRefreshLease) !== digest(incoming.manualRefreshLease) &&
      digest(before.manualRefreshLease) !== digest(current.manualRefreshLease)) return null;
  let merged: Shipment = identityChangedOnIncoming ? { ...current, identity: incoming.identity } : current;
  if (digest(before.sourceTimeline) !== digest(incoming.sourceTimeline)) {
    if (digest(before.sourceTimeline) !== digest(current.sourceTimeline) || !incoming.sourceTimeline) return null;
    merged = applyAccountShipment(current, { ...incoming, manualTimelines: current.manualTimelines,
      detailSelection: current.detailSelection, note: current.note }, now);
  }
  const slots = (shipment: Shipment) => new Map((shipment.manualTimelines || []).map(p => [normalizeTimelineSlot(p.provider), p]));
  const baseSlots = slots(before);
  const currentSlots = slots(current);
  for (const [provider, pack] of slots(incoming)) {
    if (digest(pack) === digest(baseSlots.get(provider))) continue;
    const currentPack = currentSlots.get(provider);
    if (currentPack && refreshValueFingerprint(pack) === refreshValueFingerprint(currentPack)) continue;
    if (digest(baseSlots.get(provider)) !== digest(currentSlots.get(provider))) return null;
    merged = applySameSourceTimeline(merged, pack, now);
  }
  if (digest(before.detailSelection) !== digest(incoming.detailSelection) &&
      digest(before.detailSelection) === digest(current.detailSelection)) {
    merged = { ...merged, detailSelection: incoming.detailSelection };
  }
  for (const field of ["manualRefreshLease", "manualRefreshAttemptAtMs", "cainiaoH5FallbackActivatedAtMs", "pendingKdniaoAttemptAtMs", "route"] as const) {
    if (digest(before[field]) !== digest(incoming[field]) && digest(before[field]) === digest(current[field])) {
      merged = { ...merged, [field]: incoming[field] };
    }
  }
  return { ...merged, timeline: selectShipmentTimeline(merged), updatedAtMs: now };
}

function ownsRefreshBinding(base: AppState, latest: AppState, shipment: Shipment): boolean {
  if (shipment.identity.manuallyAdded || !shipment.identity.phone) return true;
  const matches = (binding: AccountBinding) => binding.source === shipment.identity.bindingSource &&
    binding.phone === phone(shipment.identity.phone || "");
  const original = base.bindings.find(matches);
  const current = latest.bindings.find(matches);
  return Boolean(original && current && original.boundAtMs === current.boundAtMs &&
    original.enhancedMode === current.enhancedMode && original.enhancedAtMs === current.enhancedAtMs &&
    original.enhancedIdentityFingerprint === current.enhancedIdentityFingerprint);
}

/**
 * Rebases one source refresh onto the latest user-owned state. Network work may take tens of
 * seconds, so deletion, unbinding, and manual edits always win over an older refresh snapshot.
 */
export type RefreshCommitFence = Readonly<{
  isCurrent: () => boolean;
  acceptsState?: (state: AppState) => boolean;
}>;

export type RefreshStateCommit = Readonly<{
  state: AppState;
  applied: boolean;
  routesPruned?: boolean;
  acceptedShipmentIds?: ReadonlySet<string>;
}>;

const REFRESH_VOLATILE_FIELDS = new Set([
  "updatedAtMs",
  "successAtMs",
  "observedAtMs",
  // 4039 review (2026-12-08): the stored raw list reading is derived from the row's raw status inputs, so a
  // comparison of row content never sees it.
  "rawListStatus",
]);

function withoutRefreshVolatility(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutRefreshVolatility);
  if (!value || typeof value !== "object") return value;
  const normalized: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (REFRESH_VOLATILE_FIELDS.has(key)) continue;
    normalized[key] = withoutRefreshVolatility(item);
  }
  return normalized;
}

export function refreshValueFingerprint(value: unknown): string {
  return stableJson(withoutRefreshVolatility(value));
}

// Refresh merges inherit the current bindings and metadata. Only these two collections can change.
// Row order and observation clocks do not change content. Conflict checks still compare every field.
function sameRefreshRows<T>(current: readonly T[], next: readonly T[], id: (item: T) => string): boolean {
  if (current === next) return true;
  if (current.length !== next.length) return false;
  const byId = new Map(current.map(row => [id(row), row]));
  return next.every(row => {
    const previous = byId.get(id(row));
    return previous === row || (previous !== undefined &&
      refreshValueFingerprint(previous) === refreshValueFingerprint(row));
  });
}

function sameRefreshContent(latest: AppState, merged: AppState): boolean {
  return sameRefreshRows(latest.shipments, merged.shipments, row => row.identity.id) &&
    sameRefreshRows(latest.pendingQueries, merged.pendingQueries, row => row.id);
}

export function commitRefreshState(
  base: AppState,
  candidate: AppState,
  bindingSource: BindingSource,
  now = Date.now(),
  fence?: RefreshCommitFence,
  notificationContext?: RefreshNotificationContext,
): RefreshStateCommit {
  return withSharedFileTransaction(() => {
    requireScriptSource(bindingSource);
    if (fence && !fence.isCurrent()) {
      return { state: loadState(now), applied: false };
    }
    const latest = readAppStateSnapshot(now).state;
    if (fence?.acceptsState && !fence.acceptsState(latest)) {
      return { state: latest, applied: false };
    }
    const baseShipments = new Map(
      base.shipments
        .filter((item) => item.identity.bindingSource === bindingSource)
        .map((item) => [item.identity.id, item]),
    );
    const candidateShipments = new Map(
      candidate.shipments
        .filter((item) => item.identity.bindingSource === bindingSource)
        .map((item) => [item.identity.id, item]),
    );
    const shipmentsById = new Map(latest.shipments.map((item) => [item.identity.id, item]));
    const acceptedShipmentIds = new Set<string>();

    for (const [id, candidateIncoming] of candidateShipments) {
      const before = baseShipments.get(id);
      const current = shipmentsById.get(id);
      if (before && !current) continue;
      let incoming = candidateIncoming;
      if (before && current && current !== before && stableJson(current) !== stableJson(before)) {
        const rebased = rebaseNewAccountProjection(before, current, incoming) ||
          rebaseIndependentTimelines(before, current, incoming, now);
        if (!rebased) continue;
        incoming = rebased;
      }
      if (!before && incoming.identity.manuallyAdded) {
        const canonical = displayWaybill(incoming);
        const causalPending = base.pendingQueries.find(
          (pending) =>
            pending.source === bindingSource &&
            normalizeWaybill(pending.waybill) === canonical,
        );
        if (causalPending) {
          const currentPending = latest.pendingQueries.find(
            (pending) => pending.id === causalPending.id,
          );
          // A newer submit may reuse the same canonical id. Only the exact
          // pending generation that caused this network round may create its
          // first owner; deletion or replacement invalidates the late result.
          if (
            pendingVersion(currentPending) !== pendingVersion(causalPending)
          ) continue;
        }
      }
      if (!incoming.identity.manuallyAdded) {
        const associatedPhone = phone(incoming.identity.phone || "");
        if (associatedPhone) {
          const baselineBinding = base.bindings.find(
            (binding) =>
              binding.source === bindingSource &&
              binding.phone === associatedPhone,
          );
          const latestBinding = latest.bindings.find(
            (binding) =>
              binding.source === bindingSource &&
              binding.phone === associatedPhone,
          );
          if (
            !baselineBinding ||
            !latestBinding ||
            baselineBinding.boundAtMs !== latestBinding.boundAtMs ||
            baselineBinding.enhancedMode !== latestBinding.enhancedMode ||
            baselineBinding.enhancedAtMs !== latestBinding.enhancedAtMs ||
            baselineBinding.enhancedIdentityFingerprint !== latestBinding.enhancedIdentityFingerprint
          ) {
            continue;
          }
        }
      }
      // 落库前的最后一道闸：签收之后轨迹不许变少。整行被 feed 重建时合并里的那道闸拿不到
      // `current`，根本不会执行（用户 2026-09-08 报：签收件每轮刷新之后「暂无物流动态」）。
      shipmentsById.set(id, preserveSettledShipment(current, incoming));
      acceptedShipmentIds.add(id);
    }

    for (const [id, before] of baseShipments) {
      if (candidateShipments.has(id)) continue;
      const current = shipmentsById.get(id);
      if (current && (current === before || stableJson(current) === stableJson(before))) {
        shipmentsById.delete(id);
      }
    }

    const basePending = new Map(
      base.pendingQueries
        .filter((item) => item.source === bindingSource)
        .map((item) => [item.id, item]),
    );
    const candidatePending = new Map(
      candidate.pendingQueries
        .filter((item) => item.source === bindingSource)
        .map((item) => [item.id, item]),
    );
    const pendingById = new Map(latest.pendingQueries.map((item) => [item.id, item]));
    for (const [id, incoming] of candidatePending) {
      const before = basePending.get(id);
      const current = pendingById.get(id);
      if (before && !current) continue;
      if (before && pendingVersion(current) !== pendingVersion(before)) continue;
      pendingById.delete(id);
      pendingById.set(id, incoming);
    }
    for (const [id, before] of basePending) {
      if (candidatePending.has(id)) continue;
      const current = pendingById.get(id);
      if (pendingVersion(current) === pendingVersion(before)) {
        pendingById.delete(id);
      }
    }

    if (
      fence &&
      (
        !fence.isCurrent() ||
        (fence.acceptsState != null && !fence.acceptsState(latest))
      )
    ) {
      return { state: latest, applied: false };
    }
    const merged = { ...latest, shipments: [...shipmentsById.values()], pendingQueries: [...pendingById.values()] };
    if (sameRefreshContent(latest, merged)) {
      return { state: latest, applied: true, acceptedShipmentIds };
    }
    return {
      ...saveStateAndPrune(merged, now, { notifyChanges: true, context: notificationContext }, latest),
      applied: true,
      acceptedShipmentIds,
    };
  });
}

export type TargetShipmentRefreshCommit = {
  state: AppState;
  applied: boolean;
};

/**
 * Applies one detail refresh only when that shipment still matches the snapshot used by the
 * request. User-owned state is always taken from the latest durable value.
 */
export function commitTargetShipmentRefresh(
  base: AppState,
  incoming: Shipment,
  now = Date.now(),
  fence?: RefreshCommitFence,
): TargetShipmentRefreshCommit {
  return withSharedFileTransaction(() => {
    if (fence && !fence.isCurrent()) {
      return { state: loadState(now), applied: false };
    }
    const latest = loadState(now);
    if (fence?.acceptsState && !fence.acceptsState(latest)) {
      return { state: latest, applied: false };
    }
    const before = base.shipments.find(
      (item) => item.identity.id === incoming.identity.id,
    );
    const current = latest.shipments.find(
      (item) => item.identity.id === incoming.identity.id,
    );
    if (
      (fence && !fence.isCurrent()) ||
      (fence?.acceptsState != null && !fence.acceptsState(latest)) ||
      !before ||
      !current ||
      !ownsRefreshBinding(base, latest, before)
    ) {
      return { state: latest, applied: false };
    }
    if (stableJson(before) !== stableJson(current)) {
      const rebased = refreshValueFingerprint(current) === refreshValueFingerprint(incoming)
        ? current
        : rebaseIndependentTimelines(before, current, incoming, now);
      if (!rebased) return { state: latest, applied: false };
      incoming = rebased;
    }
    const incomingWaybill = displayWaybill(incoming);
    const pendingQueries = hasTimedShipmentAuthority(incoming)
      ? latest.pendingQueries.filter(
          (pending) =>
            pending.source !== incoming.identity.bindingSource ||
            normalizeWaybill(pending.waybill) !== incomingWaybill,
        )
      : latest.pendingQueries;
    const merged = {
      ...latest,
      pendingQueries,
      shipments: replaceShipment(
        latest.shipments, preserveSettledShipment(current, incoming)),
    };
    if (sameRefreshContent(latest, merged)) {
      return { state: latest, applied: true };
    }
    return { state: saveState(merged, now, { notifyChanges: true }, latest), applied: true };
  });
}

export type RoutePointerTarget = {
  owner: "shipment" | "pending";
  targetId: string;
};

/**
 * Publishes route pointers onto the latest state. Every target must still match the state that
 * authorized the Keychain mutation, otherwise the caller rolls the whole route transaction back.
 */
export function commitRoutePointers(
  base: AppState,
  candidate: AppState,
  targets: readonly RoutePointerTarget[],
  now = Date.now(),
): AppState {
  return withSharedFileTransaction(() => {
    const latest = readAppStateSnapshot(now).state;
    const uniqueTargets = new Map(
      targets.map((target) => [`${target.owner}:${target.targetId}`, target]),
    );

    for (const target of uniqueTargets.values()) {
      if (target.owner === "shipment") {
        const before = base.shipments.find(
          (item) => item.identity.id === target.targetId,
        );
        const current = latest.shipments.find(
          (item) => item.identity.id === target.targetId,
        );
        const after = candidate.shipments.find(
          (item) => item.identity.id === target.targetId,
        );
        if (!before || !current || !after || (before !== current && stableJson(before) !== stableJson(current))) {
          throw new Error("快递状态已更新，请稍后重试");
        }
        continue;
      }
      const before = base.pendingQueries.find((item) => item.id === target.targetId);
      const current = latest.pendingQueries.find((item) => item.id === target.targetId);
      const after = candidate.pendingQueries.find((item) => item.id === target.targetId);
      if (!before || !current || !after || (before !== current && stableJson(before) !== stableJson(current))) {
        throw new Error("快递状态已更新，请稍后重试");
      }
    }

    const shipments = latest.shipments.map((current) => {
      const target = uniqueTargets.get(`shipment:${current.identity.id}`);
      if (!target) return current;
      const after = candidate.shipments.find(
        (item) => item.identity.id === current.identity.id,
      );
      return after ? { ...current, route: after.route || null } : current;
  });
  const pendingQueries = latest.pendingQueries.map((current) => {
    const target = uniqueTargets.get(`pending:${current.id}`);
    if (!target) return current;
    const after = candidate.pendingQueries.find((item) => item.id === current.id);
    return after ? { ...current, route: after.route || null } : current;
  });
  const merged = { ...latest, shipments, pendingQueries };
  if (sameRefreshContent(latest, merged)) {
    return latest;
  }
  return saveState(merged, now, {}, latest);
  });
}

import type { AutomaticOwnership, Shipment } from "../../models";
import { mergeTimelineAuthorities, normalizedProjectedWaybill, normalizeWaybill } from "../status";
import { shipmentReusesWaybill as presentedShipmentReusesWaybill } from "../waybill-reuse";
import { manualTimelines } from "./timelines";
import { selectShipmentTimeline, withoutForcedCompletion } from "./selection";
import { sameCanonicalWaybill, isDifferentAccountRecord, mergeAccountShipmentPackage } from "./account-merge";
import {
  normalizedAutomaticSource,
  normalizedAutomaticBindingIdentity,
  automaticBindingIdentityForPhone,
  automaticBindingIdentityOf,
  automaticSourceOf,
  observationFromShipment,
  replaceAutomaticObservation,
  normalizeAutomaticOwnership,
  isQualifiedAutomaticShipment,
  projectAutomaticObservation,
  takeAutomaticOwnership,
} from "./ownership";
import { preserveUserFields } from "./manual";

export const AUTOMATIC_TAKEOVER_COOLDOWN_MS = 2 * 60 * 60 * 1_000;

const AUTOMATIC_OWNER_MISS_LIMIT = 1;

export function applyTargetedAccountShipment(
  current: Shipment,
  incoming: Shipment,
  now: number,
  options: Readonly<{
    existingCainiaoRouteAvailable?: boolean;
  }> = {},
): Shipment {
  const knownProjection = normalizeWaybill(
    normalizedProjectedWaybill(current.identity),
  );
  const matchesKnownProjection = Boolean(
    current.identity.accountOrder &&
    knownProjection &&
    normalizeWaybill(incoming.identity.sourceId) === knownProjection,
  );
  if (
    incoming.identity.id !== current.identity.id &&
    !matchesKnownProjection
  ) {
    throw new Error("返回的物流信息与当前运单不符，请稍后重试");
  }
  let merged = applyAccountShipment(current, incoming, now);
  if (merged.identity.id !== current.identity.id) {
    throw new Error("返回的物流信息与当前运单不符，请稍后重试");
  }
  const currentProvider = String(current.identity.sourceProvider || "")
    .trim()
    .toLowerCase();
  const mergedProvider = String(merged.identity.sourceProvider || "")
    .trim()
    .toLowerCase();
  if (
    options.existingCainiaoRouteAvailable &&
    currentProvider === "cainiao" &&
    mergedProvider === "cainiao" &&
    current.route?.kind === "cainiao" &&
    !merged.route
  ) {
    merged = { ...merged, route: current.route };
  }
  return merged;
}

/**
 * Applies the four-part qualification gate only when ownership is established.
 * The frozen owner may keep updating when a later feed omits a qualifying field.
 */
export function observeQualifiedAutomaticShipment(
  currentInput: Shipment | undefined,
  incoming: Shipment,
  sourceInput = "",
  now = Date.now(),
): Shipment {
  const source = automaticSourceOf(incoming, sourceInput);
  if (!source) throw new Error("automatic source is required");
  // T1: another record of the same source never writes this row or its observation slots.
  if (currentInput && isDifferentAccountRecord(currentInput, incoming)) {
    return normalizeAutomaticOwnership(currentInput, now);
  }
  const currentAutomatic = currentInput && !currentInput.identity.manuallyAdded
    ? normalizeAutomaticOwnership(currentInput, now)
    : null;
  const incomingBindingIdentity = automaticBindingIdentityOf(incoming);
  const updatesEstablishedOwner = Boolean(
    currentAutomatic?.automaticOwnership?.ownerSource === source &&
      currentAutomatic.automaticOwnership.ownerBindingIdentity ===
        incomingBindingIdentity,
  );
  if (
    !updatesEstablishedOwner &&
    !isQualifiedAutomaticShipment(incoming, source)
  ) {
    if (currentInput) return normalizeAutomaticOwnership(currentInput, now);
    const unowned: Shipment = {
      ...incoming,
      automaticOwnership: {
        ownerSource: null,
        ownerBindingIdentity: null,
        claimedAtMs: 0,
        lastTakeoverAtMs: 0,
        ownerMisses: 0,
        takeoverPending: false,
        observations: [],
      },
    };
    return { ...unowned, timeline: selectShipmentTimeline(unowned) };
  }
  const incomingPackage = mergeAccountShipmentPackage(undefined, incoming, now);
  if (!currentInput) {
    return normalizeAutomaticOwnership({
      ...incomingPackage,
      automaticOwnership: {
        ownerSource: source,
        ownerBindingIdentity: automaticBindingIdentityOf(incomingPackage),
        claimedAtMs: now,
        lastTakeoverAtMs: 0,
        ownerMisses: 0,
        takeoverPending: false,
        observations: [observationFromShipment(incomingPackage, source, now)],
      },
    }, now);
  }
  if (currentInput.identity.manuallyAdded) {
    const manuals = manualTimelines(currentInput);
    const claimed = normalizeAutomaticOwnership({
      ...incomingPackage,
      manualTimelines: manuals,
      route: incomingPackage.route || null,
      automaticOwnership: {
        ownerSource: source,
        ownerBindingIdentity: automaticBindingIdentityOf(incomingPackage),
        claimedAtMs: now,
        lastTakeoverAtMs: 0,
        ownerMisses: 0,
        takeoverPending: false,
        observations: [observationFromShipment(incomingPackage, source, now)],
      },
    }, now);
    return { ...claimed, timeline: selectShipmentTimeline(claimed) };
  }

  const current = currentAutomatic || normalizeAutomaticOwnership(currentInput, now);
  let ownership = current.automaticOwnership as AutomaticOwnership;
  const normalizedIncomingBindingIdentity = automaticBindingIdentityOf(incomingPackage);
  if (
    ownership.ownerSource === source &&
    ownership.ownerBindingIdentity === normalizedIncomingBindingIdentity
  ) {
    const merged = mergeAccountShipmentPackage(current, incoming, now);
    ownership = replaceAutomaticObservation(
      ownership,
      observationFromShipment(merged, source, now),
    );
    ownership = {
      ...ownership,
      ownerMisses: 0,
      takeoverPending: false,
    };
    return { ...merged, automaticOwnership: ownership };
  }

  ownership = replaceAutomaticObservation(
    ownership,
    observationFromShipment(incomingPackage, source, now),
  );
  const withCandidate = { ...current, automaticOwnership: ownership };
  const incomingObservation = ownership.observations.find(
    (observation) =>
      observation.source === source &&
      observation.bindingIdentity === normalizedIncomingBindingIdentity,
  );
  if (!incomingObservation) return withCandidate;
  if (!ownership.ownerSource) {
    return takeAutomaticOwnership(withCandidate, ownership, incomingObservation, now);
  }
  const outsideCooldown = !ownership.lastTakeoverAtMs ||
    now - ownership.lastTakeoverAtMs >= AUTOMATIC_TAKEOVER_COOLDOWN_MS;
  return ownership.takeoverPending && outsideCooldown
    ? takeAutomaticOwnership(withCandidate, ownership, incomingObservation, now)
    : withCandidate;
}

/**
 * Coalesces a second row for the same canonical waybill without re-arbitrating
 * the already claimed owner. Per-source observations remain independent and
 * the displayed package is rebuilt only from that frozen owner's observation.
 * A different record of the same source is never absorbed (T1, user 2026-09-25): it keeps its own row.
 */
export function absorbAutomaticShipment(
  ownerInput: Shipment,
  duplicateInput: Shipment,
  now: number,
): Shipment {
  if (ownerInput.identity.manuallyAdded || duplicateInput.identity.manuallyAdded ||
      isDifferentAccountRecord(ownerInput, duplicateInput)) {
    return ownerInput;
  }
  const owner = normalizeAutomaticOwnership(ownerInput, now);
  const duplicate = normalizeAutomaticOwnership(duplicateInput, now);
  let ownership = owner.automaticOwnership as AutomaticOwnership;
  for (const observation of duplicate.automaticOwnership?.observations || []) {
    ownership = replaceAutomaticObservation(ownership, observation);
  }
  let manuals = manualTimelines(owner);
  for (const timeline of manualTimelines(duplicate)) {
    manuals = mergeTimelineAuthorities(manuals, timeline);
  }
  const merged: Shipment = {
    ...owner,
    manualTimelines: manuals,
    automaticOwnership: ownership,
    updatedAtMs: now,
  };
  const ownerObservation = ownership.observations.find(
    (observation) =>
      observation.source === ownership.ownerSource &&
      observation.bindingIdentity === ownership.ownerBindingIdentity,
  );
  return ownerObservation
    ? projectAutomaticObservation(merged, ownerObservation, ownership, now)
    : { ...merged, timeline: selectShipmentTimeline(merged) };
}

/**
 * 运单号重用只看来源自己报的终态（用户 2026-10-02「修，和 Pipi 一致」）：右滑签收（forcedCompletedAtMs）既不是终态，也不是
 * 终态时间。两边都按去掉签收闩锁、由来源自己重新选出的展示去比（withoutForcedCompletion）；来源不是终态的行不论有没有闩锁
 * 都不是重用对象，来源自己终态的行照常按来源的终态时间判。
 */
function shipmentReusesWaybill(current: Shipment, incoming: Shipment, now: number): boolean {
  return presentedShipmentReusesWaybill(withoutForcedCompletion(current), withoutForcedCompletion(incoming), now);
}

/**
 * 承运商复用旧运单号（用户 2026-10-01/02「C 新件优先（含 A）」「至少晚 24 小时」，四端；services/waybill-reuse.ts）：
 * 这条账号记录是这一行号码上的新件——旧件已签收或已取消，新件锚点不早于旧件终态 24 小时，且新件这一轮能建立归属。
 * 京东业务来源两边都排除。
 */
export function accountShipmentReusesWaybill(
  current: Shipment | undefined,
  incoming: Shipment,
  now: number,
  automaticSource = "",
): boolean {
  return Boolean(
    current &&
    !current.identity.manuallyAdded &&
    !incoming.identity.manuallyAdded &&
    sameCanonicalWaybill(current, incoming) &&
    shipmentReusesWaybill(current, incoming, now) &&
    automaticSourceOf(incoming, automaticSource) &&
    isQualifiedAutomaticShipment(incoming, automaticSourceOf(incoming, automaticSource)),
  );
}

/** Detail 4: an old signed (or cancelled) manual row of the number is taken over by the new automatic record. */
export function manualShipmentReusedBy(
  manual: Shipment,
  incoming: Shipment,
  now: number,
  automaticSource = "",
): boolean {
  return Boolean(
    manual.identity.manuallyAdded &&
    !incoming.identity.manuallyAdded &&
    sameCanonicalWaybill(manual, incoming) &&
    shipmentReusesWaybill(manual, incoming, now) &&
    automaticSourceOf(incoming, automaticSource) &&
    isQualifiedAutomaticShipment(incoming, automaticSourceOf(incoming, automaticSource)),
  );
}

/** The old record of a number a newer parcel already took: it never writes the row again (detail 5). */
export function accountShipmentIsSupersededRecord(
  current: Shipment | undefined,
  incoming: Shipment,
  now: number,
): boolean {
  return Boolean(
    current &&
    !incoming.identity.manuallyAdded &&
    sameCanonicalWaybill(current, incoming) &&
    shipmentReusesWaybill(incoming, current, now),
  );
}

/**
 * The new parcel takes the row as a first sighting: nothing of the old record stays — not its packages and manual
 * timelines, settled clock, note, forced completion, detail selection, Cainiao fallback, empty-history hiding or
 * refresh lease. `waybillReuseAtMs` marks the new generation for storage (no settled clock carried, no notification).
 */
export function reusedWaybillShipment(incomingInput: Shipment, now: number, automaticSource = ""): Shipment {
  const {
    manualTimelines: _manualTimelines,
    detailSelection: _detailSelection,
    note: _note,
    forcedCompletedAtMs: _forcedCompletedAtMs,
    settledAtMs: _settledAtMs,
    cainiaoH5FallbackActivatedAtMs: _cainiaoH5FallbackActivatedAtMs,
    pendingKdniaoAttemptAtMs: _pendingKdniaoAttemptAtMs,
    cloudExpressOrigin: _cloudExpressOrigin,
    emptyTimelineHiddenAtMs: _emptyTimelineHiddenAtMs,
    manualRefreshAttemptAtMs: _manualRefreshAttemptAtMs,
    manualRefreshLease: _manualRefreshLease,
    waybillReuseAtMs: _waybillReuseAtMs,
    ...incoming
  } = incomingInput;
  const fresh = observeQualifiedAutomaticShipment(
    undefined,
    { ...incoming, manualTimelines: [] },
    automaticSource,
    now,
  );
  return { ...fresh, waybillReuseAtMs: Math.max(1, now) };
}

export function applyAccountShipment(
  current: Shipment | undefined,
  incoming: Shipment,
  now: number,
  automaticSource = "",
): Shipment {
  return preserveUserFields(current, incoming, observeQualifiedAutomaticShipment(
    current,
    incoming,
    automaticSource,
    now,
  ));
}

/** Explicit unbind/credential revocation only; request failures must not call this. */
export function invalidateAutomaticOwner(
  shipmentInput: Shipment,
  sourceInput: string,
  now = Date.now(),
  bindingIdentityInput = "",
): Shipment {
  const shipment = normalizeAutomaticOwnership(shipmentInput, now);
  const ownership = shipment.automaticOwnership;
  const source = normalizedAutomaticSource(sourceInput);
  const bindingIdentity = normalizedAutomaticBindingIdentity(bindingIdentityInput) ||
    automaticBindingIdentityForPhone(bindingIdentityInput) ||
    ownership?.ownerBindingIdentity || "";
  if (!ownership || !source || !bindingIdentity) return shipment;
  const hasBindingObservation = ownership.observations.some(
    (observation) =>
      observation.source === source &&
      observation.bindingIdentity === bindingIdentity &&
      observation.bindingValid !== false,
  );
  if (!hasBindingObservation) return shipment;
  const retainedObservations = ownership.observations.map(
    (observation) =>
      observation.source === source &&
        observation.bindingIdentity === bindingIdentity
        ? { ...observation, bindingValid: false }
        : observation,
  );
  const invalidatesOwner = ownership.ownerSource === source &&
    ownership.ownerBindingIdentity === bindingIdentity;
  if (!invalidatesOwner) {
    return {
      ...shipment,
      automaticOwnership: { ...ownership, observations: retainedObservations },
    };
  }
  const replacement = [...retainedObservations]
    .filter((observation) => observation.bindingValid !== false)
    .sort((left, right) =>
      right.observedAtMs - left.observedAtMs ||
      left.source.localeCompare(right.source) ||
      left.bindingIdentity.localeCompare(right.bindingIdentity)
    )[0];
  const retainedOwnership = { ...ownership, observations: retainedObservations };
  if (replacement) {
    return takeAutomaticOwnership(shipment, retainedOwnership, replacement, now);
  }
  return {
    ...shipment,
    route: null,
    automaticOwnership: {
      ...ownership,
      ownerSource: null,
      ownerBindingIdentity: null,
      observations: retainedObservations,
      claimedAtMs: 0,
      ownerMisses: 0,
      takeoverPending: false,
    },
  };
}

export type AutomaticRefreshExecution = "not_executed" | "observed" | "missing";

export function recordAutomaticOwnerRefresh(
  shipmentInput: Shipment,
  sourceInput: string,
  execution: AutomaticRefreshExecution,
  now = Date.now(),
): Shipment {
  const shipment = normalizeAutomaticOwnership(shipmentInput, now);
  const ownership = shipment.automaticOwnership;
  const source = normalizedAutomaticSource(sourceInput);
  if (!ownership || ownership.ownerSource !== source || execution === "not_executed") {
    return shipment;
  }
  if (execution === "observed") {
    return {
      ...shipment,
      automaticOwnership: {
        ...ownership,
        ownerMisses: 0,
        takeoverPending: false,
      },
    };
  }
  if (selectShipmentTimeline(shipment).semantic === "COMPLETED") return shipment;
  if (
    ownership.lastTakeoverAtMs &&
    now - ownership.lastTakeoverAtMs < AUTOMATIC_TAKEOVER_COOLDOWN_MS
  ) {
    return shipment;
  }
  const ownerMisses = ownership.ownerMisses + 1;
  const pending: Shipment = {
    ...shipment,
    automaticOwnership: {
      ...ownership,
      ownerMisses,
      takeoverPending: ownerMisses >= AUTOMATIC_OWNER_MISS_LIMIT,
    },
  };
  if (ownerMisses < AUTOMATIC_OWNER_MISS_LIMIT) return pending;
  const replacement = [...ownership.observations]
    .filter((observation) =>
      observation.bindingValid !== false &&
      (
        observation.source !== source ||
        observation.bindingIdentity !== ownership.ownerBindingIdentity
      )
    )
    .sort((left, right) =>
      right.observedAtMs - left.observedAtMs ||
      left.source.localeCompare(right.source) ||
      left.bindingIdentity.localeCompare(right.bindingIdentity)
    )[0];
  return replacement
    ? takeAutomaticOwnership(
        pending,
        pending.automaticOwnership as AutomaticOwnership,
        replacement,
        now,
      )
    : pending;
}

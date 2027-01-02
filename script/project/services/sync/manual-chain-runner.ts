/** Manual & Online/Moto/KDNiao refresh tasks, background headline alignment, and manual preview submission/continuation. */
import type { AbortSignal } from "scripting";
import { withSharedFileTransaction } from "../shared-file-transaction";
import { normalizeTimelineSlot, TIMELINE_SLOT } from "../timeline-slot";
import type { AppState, BindingSource, PendingManualQuery, RefreshSummary, Shipment } from "../../models";
import type { refreshAccountParcel } from "../account-sync";
import { accountDetailDue, cainiaoForcedSupplementDue, runDetailEntryQuery, statusAlignmentEntryQuerySupported } from "./cainiao-v5-supplement";
import { manualProviderSchedule, queryManualForSource, type ManualCarrierDetection, type ManualQueryOutcome, type ManualSourceDependencies } from "../manual-query";
import { committedPendingPromotionShipmentId } from "../pending-promotion";
import { loadShipmentRoute, saveShipmentRoute } from "../routes";
import { applyManualShipment, beginManualRefreshAttempt, currentPddCloudOrigin, displayWaybill, MANUAL_REFRESH_MIN_INTERVAL_MS, forcedCompletedAt, hasPickerTimelineStart, hasTimelineStartBeforeKdniao, isShunFengSourceShipment, isHomeAccountQuerySource, ownsManualRefreshLease, releaseManualRefreshLease, selectShipmentTimeline, shipmentSelectionEvidence, shipmentHeadlineMatchesStatus, shipmentDetailComplete, shouldRefreshShipmentRow, manualRefreshIntervalElapsed, shouldScheduleManualRefresh, manualPullHistoryIncomplete, refreshGateView, signedRefreshFrozen, STATUS_ALIGNMENT_MS, statusAlignmentOutOfStep, statusAlignmentTimes, type StatusAlignmentTimes, unprojectedAccountOrder, withoutStaleStatusClock } from "../shipment-policy";
import { bindingsForSource, commitRefreshState, commitRoutePointers, commitTargetShipmentRefresh, loadState, pruneRoutesForState as safelyPruneRoutes, saveState } from "../storage";
import { normalizeWaybill, parseProviderTime, shipmentPresentationStatus, sortShipments, timedTracks, timelineLatestTrackAt } from "../status";
import { acquireRenewingDurableRefreshLease, beginRuntimeManualRefreshAttempt, ownsRuntimeManualRefreshAttempt, refreshProviderDue, refreshProviderCooldownDetails, releaseRuntimeManualRefreshAttempt } from "../refresh-runtime-state";
import { ShipmentLifecycleChangedError } from "../shipment-lifecycle";
import { requestWidgetReload } from "../widgets";
import { loadAlignmentRecords, parseAlignmentAttempt, rowLedgerKey, type AlignmentAttempt } from "../row-ledger";
import { alignmentAttemptDue, alignmentOwnerCurrent, alignmentTimesKey, countSigningHoldRefresh, reserveAlignmentAttempt, finishAlignmentAttempt, newerAlignmentEvidence, publishAlignmentPresentation } from "../status-alignment-state";
import { assertWithinDeadline, deadlineAfter, deadlineExpired } from "../deadline";
import { accountChildDeadline, oldestBatchIndices } from "../account-sync-policy";
import { pendingManualPreviewShipment, prepareManualPreview } from "../manual-preview";
import { applyRecognizedPickup } from "../parcel-pickup";
import type { ParcelLookup } from "../parcel-code-ocr";
import { beginDiagnosticFlow, createDiagnosticFlowId, diagnosticErrorDetails, openStageCancellationEnd, writeDiagnostic, type DiagnosticDetails } from "../logger";
import { requireScriptSource, SCRIPT_BINDING_SOURCE } from "../script-source";
import { CarrierRecognitionBudget } from "../carrier-recognition";
import { resolveCarrierCpCode, resolveCarrierQuery } from "../carrier-query";
import { needsManualPhoneTail } from "../jt-h5";
import { runManualDetailSourceContest } from "../manual-detail-refresh";
import {
  assertRefreshSignal,
  commitCheckpoint,
  homeAccountQueryEligible,
  MANUAL_QUERY_BUDGET_MS,
  MANUAL_REFRESH_TASK_BUDGET_MS,
  recognizeAwaitingCarrier,
  rejectForeignManualResult,
  replaceById,
  rethrowStageCancellation,
  shipmentDiagnosticDetails,
  stageBudgetMs,
  withRuntimeManualRefreshAttempt,
  type DeferredRouteMutations,
  type ManualRefreshTask,
  type RefreshCheckpoint,
  type ShipmentRefreshResult,
  type SyncRuntimeState,
} from "./shared";
import {
  adoptPendingRoute,
  deferIncomingRoute,
  deferPendingRoute,
  pendingGenerationVersion,
  publishDeferredRoutes,
  safelyRemoveRoutes,
} from "./route-publications";
import { refreshWebTimeline } from "./h5-capture";

// A stale-clock marker alone is foreground-only. Both hosts charge the same plain time group.
export function backgroundHeadlineAlignmentTimes(input: Shipment, now: number): StatusAlignmentTimes | null {
  const shipment = withoutStaleStatusClock(refreshGateView(input, now));
  if (shipment.timeline.provider === "demo" || unprojectedAccountOrder(shipment) ||
      displayWaybill(shipment).length < 6 || forcedCompletedAt(shipment) || signedRefreshFrozen(shipment, now)) return null;
  if (!manualRefreshIntervalElapsed(withRuntimeManualRefreshAttempt(shipment, now), now)) return null;
  const times = statusAlignmentTimes(shipment, now);
  if (!times || !statusAlignmentOutOfStep(times)) return null;
  // A newer scan with an unchanged state is still news. Compare the visible headline so a
  // published same-state fallback does not keep requesting a detail-only repair.
  const shownAt = parseProviderTime(selectShipmentTimeline(shipment).latestTimeText) || 0;
  const behind = shownAt > 0 && times.statusAtMs - shownAt > STATUS_ALIGNMENT_MS;
  const conflict = times.headlineSemantic && times.headlineSemantic !== times.statusSemantic;
  const coarseSigning = times.needsNonCoarse && times.statusSemantic === "COMPLETED";
  if (!behind && (!(conflict || coarseSigning) || shipmentHeadlineMatchesStatus(shipment))) return null;
  const record = parseAlignmentAttempt(loadAlignmentRecords()[rowLedgerKey(shipment.identity.id)]);
  return alignmentAttemptDue(record, times, now, MANUAL_REFRESH_MIN_INTERVAL_MS) ? times : null;
}

function manualRowDue(
  row: Shipment, now: number,
  skipped?: (row: Shipment, reason: "not_due" | "lease_held") => void,
): boolean {
  if (unprojectedAccountOrder(row) || row.timeline.provider === "demo" ||
      !shouldRefreshShipmentRow(row, now) ||
      shipmentPresentationStatus(refreshGateView(row, now)).semantic === "CANCELLED") return false;
  const effective = withRuntimeManualRefreshAttempt(row, now);
  if (shouldScheduleManualRefresh(effective, now)) return true;
  skipped?.(row, Number(effective.manualRefreshLease?.expiresAtMs || 0) > now ? "lease_held" : "not_due");
  return false;
}

export function manualRefreshTasks(
  state: AppState, source: BindingSource, now: number,
  skipRefreshIds: ReadonlySet<string>, forceManualRefresh: boolean,
  accountSourceFollowup = false,
  cainiaoFollowupIds: ReadonlySet<string> = new Set(),
  /** A Home follow-up the signed freeze stopped (its list did update), for the round's skip line. */
  onSignedFrozen?: (shipment: Shipment) => void,
  backgroundStatusAlignment = false,
  cainiaoListUpdatedIds: ReadonlySet<string> = cainiaoFollowupIds,
  onManualAdmissionSkipped?: (shipment: Shipment, skipReason: "not_due" | "lease_held") => void,
): ManualRefreshTask[] {
  const homeFollowup = (current: Shipment): boolean => {
    if (!homeAccountQueryEligible(current, cainiaoFollowupIds.has(current.identity.id))) return false;
    if (!signedRefreshFrozen(current, now)) return true;
    if (cainiaoListUpdatedIds.has(current.identity.id)) onSignedFrozen?.(current);
    return false;
  };
  // Scheduled, background and Home-pull per-row work: a row at the signed freeze is never queued (用户 2026-10-02
  // 「头条 状态 详情页 都推进到了签收状态…就冻结快递 后续不再进行任何刷新」); a right-swipe signed row inside its refresh
  // window is judged by its own status (shouldRefreshShipmentRow / refreshGateView). These rows were already left out
  // by the terminal freeze before, so no skip line is written for them each round.
  const tasks: ManualRefreshTask[] = [];
  const priority = new Set<string>();
  for (const current of state.shipments) {
    const id = current.identity.id;
    if (current.identity.bindingSource !== source || skipRefreshIds.has(id)) continue;
    const accountSource = accountSourceFollowup && isHomeAccountQuerySource(current);
    const accountDetail = accountSource && homeFollowup(current);
    const repair = backgroundStatusAlignment && backgroundHeadlineAlignmentTimes(current, now);
    if (repair) priority.add(id);
    // A planned account update already covers this waybill, except when ordinary refresh
    // has stopped after signing and the first list-triggered supplement was used.
    const backgroundAlignment = Boolean(repair) && (!accountDetail || (!shouldRefreshShipmentRow(current, now) &&
      !cainiaoForcedSupplementDue(withoutStaleStatusClock(current), cainiaoListUpdatedIds.has(id), now).forced));
    if (!accountDetail && !backgroundAlignment) {
      if (accountSource || (accountSourceFollowup && forceManualRefresh && !backgroundStatusAlignment &&
          !current.identity.manuallyAdded) || !manualRowDue(current, now, onManualAdmissionSkipped)) continue;
    }
    const effective = withRuntimeManualRefreshAttempt(current, now);
    tasks.push({
      id,
      lastAttemptAtMs: Number(effective.manualRefreshAttemptAtMs) || 0,
      accountDetail: accountDetail || (backgroundAlignment && statusAlignmentEntryQuerySupported(current)),
      backgroundAlignment,
      ...(backgroundStatusAlignment ? { backgroundHost: true } : {}),
      cainiaoFollowup: cainiaoFollowupIds.has(id),
      cainiaoListUpdated: cainiaoListUpdatedIds.has(id),
    });
  }
  return oldestBatchIndices(tasks.map(task => task.lastAttemptAtMs), tasks.length, state.revision)
    .map(position => tasks[position])
    .sort((a, b) => Number(priority.has(b.id)) - Number(priority.has(a.id)));
}

export async function refreshBackgroundHeadlineAlignment(
  runtimeState: SyncRuntimeState,
  state: AppState, source: BindingSource, flowId: string, checkpoint: RefreshCheckpoint,
  task: ManualRefreshTask, deadlineAtMs: number | undefined, signal: AbortSignal,
  query: typeof queryManualForSource,
  /** C1: called once this task is past its cooldown and lease gates, right before it queries. */
  onQueryStarted: () => void,
  accountQuery: typeof refreshAccountParcel,
): Promise<RefreshSummary> {
  let current = loadState(), attempted = 0, succeeded = 0, failed = 0;
  const summary = (): RefreshSummary => ({ state: current, attempted, succeeded, failed, promotedPendingShipmentIds: [] });
  const original = state.shipments.find(item => item.identity.id === task.id);
  if (!original || !alignmentOwnerCurrent(state, original, current) || signal.aborted || deadlineExpired(deadlineAtMs)) return summary();
  const times = backgroundHeadlineAlignmentTimes(original, Date.now());
  if (!times) return summary();
  if (task.accountDetail !== statusAlignmentEntryQuerySupported(original)) return summary();
  if (task.accountDetail) {
    if (!accountDetailDue(original, Date.now())) return summary();
  } else {
    const schedule = manualProviderSchedule({ source, waybill: displayWaybill(original),
      rawCourierCode: original.identity.rawCourierCode, phoneTail: original.identity.phoneTail,
      sourceProvider: original.identity.sourceProvider });
    if (!refreshProviderDue(schedule.key, "picker", schedule.identityFingerprint)) return summary();
  }
  const lease = acquireRenewingDurableRefreshLease(`detail:${task.id}`, 35_000);
  if (!lease) return summary();
  onQueryStarted();
  let attempt: AlignmentAttempt | undefined, reservationError: unknown;
  const staleReservation = new Error("Alignment owner or group changed");
  const isCurrent = () => !signal.aborted && lease.isCurrent();
  const beforeQuery = () => {
    if (reservationError) throw reservationError;
    if (attempt) return;
    try {
      assertRefreshSignal(signal);
      assertWithinDeadline(deadlineAtMs);
      const latest = loadState(), target = latest.shipments.find(item => item.identity.id === task.id);
      if (!lease.isCurrent() || !alignmentOwnerCurrent(state, original, latest) || !target) throw staleReservation;
      const fresh = backgroundHeadlineAlignmentTimes(target, Date.now());
      if (!fresh || alignmentTimesKey(fresh) !== alignmentTimesKey(times)) throw staleReservation;
      attempt = reserveAlignmentAttempt(task.id, times, Date.now(), MANUAL_REFRESH_MIN_INTERVAL_MS);
    } catch (error) { reservationError = error; throw error; }
  };
  // D108, D183 (D25): each exit writes the alignment's one end line, alignment.completed, with a fixed reason; its start
  // (the compared tuple) is merged into it (D4). The ledger fields follow the foreground alignment.
  const ledger = (): DiagnosticDetails => attempt ? {
    alignmentAttempts: attempt.attempts, attemptCounted: true,
    ...(attempt.attempts < 3 ? { nextAttemptInMs: MANUAL_REFRESH_MIN_INTERVAL_MS } : {}),
  } : { attemptCounted: false };
  const endSkipped = (skipReason: string, shipment: Shipment = original) =>
    writeDiagnostic("alignment.completed", { flowId, source, trigger: "status_alignment",
      ...shipmentDiagnosticDetails(shipment), result: "skipped", skipReason, ...ledger() });
  let started = false, ended = false;
  try {
    beginDiagnosticFlow("alignment.started", { flowId, source, trigger: "status_alignment",
      ...shipmentDiagnosticDetails(original), statusEventAtMs: times.statusAtMs,
      headlineAtMs: times.headlineAtMs, detailAtMs: times.detailAtMs });
    started = true;
    let outcome: ManualQueryOutcome | undefined, queryError: unknown;
    try {
      if (task.accountDetail) {
        const result = await runDetailEntryQuery(current, original, { deadlineAtMs, signal,
          isCurrent: () => isCurrent() && alignmentOwnerCurrent(state, original, loadState()),
        }, accountQuery, flowId, "background", beforeQuery, runtimeState);
        if (attempt) {
          succeeded = result.querySucceeded ? 1 : 0;
          failed = result.querySucceeded ? 0 : 1;
        }
      } else outcome = await query({ source, bindings: bindingsForSource(current, source),
        waybill: displayWaybill(original), phoneTail: original.identity.phoneTail,
        rawCourierCode: original.identity.rawCourierCode, courierCode: original.identity.courierCode,
        companyName: original.identity.companyName, sourceProvider: original.identity.sourceProvider,
        deadlineAtMs: accountChildDeadline(deadlineAtMs, MANUAL_REFRESH_TASK_BUDGET_MS), signal,
        diagnosticFlowId: flowId, diagnosticStage: "status_alignment", currentShipment: original,
        pickerOnly: true, pickerFirst: true, scheduled: true, hostSafe: true,
        includeKdniaoFallback: false, beforeQuery });
    } catch (error) { queryError = error; }
    assertRefreshSignal(signal);
    // A queued row can become obsolete before dispatch without cancelling unrelated rows in this batch.
    if (reservationError === staleReservation) {
      current = loadState();
      ended = true;
      endSkipped("stale_target");
      return summary();
    }
    if (reservationError) throw reservationError;
    if (!isCurrent() || !attempt) {
      ended = true;
      endSkipped(!attempt ? "no_query" : "ownership_lost");
      return summary();
    }
    attempted = 1;
    current = loadState();
    const target = current.shipments.find(item => item.identity.id === task.id);
    if (!target || !alignmentOwnerCurrent(state, original, current)) {
      ended = true;
      endSkipped(!target ? "removed" : "stale_target");
      return summary();
    }
    if (!task.accountDetail) {
      const incoming = rejectForeignManualResult(target, outcome?.shipment ?? null, {
        flowId, source, stage: "status_alignment", timelineProvider: TIMELINE_SLOT.V6_QUERY,
      });
      if (incoming && timedTracks(incoming.timeline.tracks).length) {
        const mutations: DeferredRouteMutations = new Map();
        const merged = deferIncomingRoute(applyManualShipment(target, incoming, Date.now()),
          incoming, outcome?.routeUrl || "", Date.now(), mutations);
        current = await commitCheckpoint(checkpoint, { ...current, shipments: sortShipments(replaceById(current.shipments, merged)) },
          mutations, "status_alignment", current);
        succeeded = 1;
      } else failed = 1;
    } else if (queryError) failed = 1;
    assertRefreshSignal(signal);
    if (!isCurrent()) {
      ended = true;
      endSkipped("ownership_lost");
      return summary();
    }
    const after = current.shipments.find(item => item.identity.id === task.id);
    const complete = newerAlignmentEvidence(original, after);
    if (finishAlignmentAttempt(task.id, attempt, complete,
      complete && after ? statusAlignmentTimes(after) : null)) {
      // 4039 count-after-hold: this dispatched refresh counts for a held signing only if it started after the hold.
      countSigningHoldRefresh(current, task.id, attempt, Date.now());
      const published = publishAlignmentPresentation(state, original, attempt, Date.now(), isCurrent);
      if (published) {
        current = published;
        runtimeState.publishRefreshState(current);
        requestWidgetReload();
      }
    }
    ended = true;
    writeDiagnostic("alignment.completed", { flowId, source, trigger: "status_alignment",
      ...shipmentDiagnosticDetails(current.shipments.find(item => item.identity.id === task.id) || original),
      result: failed ? "failed" : "forced", changed: complete, ...ledger(),
      ...(queryError ? diagnosticErrorDetails(queryError) : {}) },
      failed ? "warning" : "info");
    return summary();
  } catch (error) {
    // D108: a cancellation or a failed reservation also ends the flow the start line opened.
    if (started && !ended) {
      ended = true;
      writeDiagnostic("alignment.completed", { flowId, source, trigger: "status_alignment",
        ...shipmentDiagnosticDetails(original), result: signal.aborted ? "interrupted" : "failed", ...ledger(),
        ...diagnosticErrorDetails(error) }, signal.aborted ? "info" : "warning");
    }
    throw error;
  } finally { lease.release(); }
}

/** The visible cloud dispatch is order evidence until the first carrier scan arrives. */
export function awaitingCarrierTimeline(row: Shipment): boolean {
  if (!row.identity.manuallyAdded) return false;
  if (row.timeline.provider === "pending") return !timedTracks(selectShipmentTimeline(row).tracks).length;
  if (row.timeline.provider !== TIMELINE_SLOT.PDD_H5) return false;
  const dispatched = currentPddCloudOrigin(row, row.pddCloudOrigin)?.shippedAtMs;
  if (!dispatched) return false;
  const selected = selectShipmentTimeline(row);
  return selected.provider === TIMELINE_SLOT.PDD_H5 && selected.semantic === "SHIPPED" &&
    timelineLatestTrackAt(selected) <= dispatched;
}

async function fallbackPendingCloudPddShipment(input: {
  reserved: Shipment;
  currentState: AppState;
  source: BindingSource;
  flowId: string;
  taskDeadline: number | undefined;
  forceManualRefresh: boolean;
  moto: boolean;
  paid: boolean;
  allowKdniao: boolean;
  signal: AbortSignal;
  runQuery: typeof queryManualForSource;
  primaryOutcome: Awaited<ReturnType<typeof queryManualForSource>>;
  reservePendingKdniaoAttempt: (shipment: Shipment) => Shipment | undefined;
}): Promise<{
  outcome: Awaited<ReturnType<typeof queryManualForSource>>;
  reserved: Shipment;
}> {
  let { reserved } = input;
  const {
    currentState,
    source,
    flowId,
    taskDeadline,
    forceManualRefresh,
    moto,
    paid,
    allowKdniao,
    signal,
    runQuery,
    primaryOutcome,
    reservePendingKdniaoAttempt,
  } = input;
  if (!awaitingCarrierTimeline(reserved) || moto || paid ||
      primaryOutcome?.skipReason === "cooldown" ||
      Boolean(primaryOutcome?.shipment && timedTracks(primaryOutcome.shipment.timeline.tracks).length) ||
      deadlineExpired(taskDeadline)) {
    return { outcome: primaryOutcome, reserved };
  }
  const common = {
    source,
    bindings: bindingsForSource(currentState, source),
    waybill: displayWaybill(reserved),
    phoneTail: reserved.identity.phoneTail,
    rawCourierCode: reserved.identity.rawCourierCode,
    courierCode: reserved.identity.courierCode,
    companyName: reserved.identity.companyName,
    sourceProvider: reserved.identity.sourceProvider,
    deadlineAtMs: taskDeadline,
    signal,
    diagnosticFlowId: flowId,
    diagnosticStage: "manual_refresh" as const,
    currentShipment: reserved,
    scheduled: !forceManualRefresh,
    recordSchedule: true,
    hostSafe: true,
  };
  const motoOutcome = await runQuery({ ...common, motoOnly: true, includeKdniaoFallback: false });
  assertRefreshSignal(signal);
  if (motoOutcome?.shipment && timedTracks(motoOutcome.shipment.timeline.tracks).length) {
    return { outcome: motoOutcome, reserved };
  }
  if (!allowKdniao || deadlineExpired(taskDeadline)) return { outcome: primaryOutcome, reserved };
  // AGENTS.md §9 (2026-10-23 "每票后台最多尝试一次，后续手动补查"): unresolved `pending` manual / cloud-imported
  // parcels spend at most one durable paid KDNiao attempt per parcel lifecycle across background / list-pull /
  // post-cloud-sync enrichment, reserved after ordinary KDNiao cooldown check and before paid network I/O.
  const generation = reserved.waybillReuseAtMs ?? 0;
  const previousAttemptAt = Number(reserved.pendingKdniaoAttemptAtMs) || 0;
  if (previousAttemptAt > 0 && previousAttemptAt >= generation) {
    return { outcome: primaryOutcome, reserved };
  }
  const rawCode = String(reserved.identity.rawCourierCode || "").trim();
  const hasKnownCarrier = Boolean(
    (rawCode ? resolveCarrierCpCode(rawCode) : null) ||
    resolveCarrierQuery(String(reserved.identity.courierCode || "")),
  );
  if (!hasKnownCarrier) {
    return { outcome: primaryOutcome, reserved };
  }
  const schedule = manualProviderSchedule({
    source,
    waybill: displayWaybill(reserved),
    rawCourierCode: reserved.identity.rawCourierCode,
    phoneTail: reserved.identity.phoneTail,
    sourceProvider: reserved.identity.sourceProvider,
  });
  if (!refreshProviderDue(schedule.key, "kdniao", schedule.identityFingerprint)) {
    return { outcome: primaryOutcome, reserved };
  }
  assertRefreshSignal(signal);
  const claimed = reservePendingKdniaoAttempt(reserved);
  if (!claimed || deadlineExpired(taskDeadline)) return { outcome: primaryOutcome, reserved };
  assertRefreshSignal(signal);
  reserved = claimed;
  const kdniaoOutcome = await runQuery({
    ...common,
    currentShipment: reserved,
    fallbackOnly: true,
    includeKdniaoFallback: true,
    scheduled: false,
  });
  assertRefreshSignal(signal);
  return {
    outcome: kdniaoOutcome?.shipment && timedTracks(kdniaoOutcome.shipment.timeline.tracks).length
      ? kdniaoOutcome
      : primaryOutcome,
    reserved,
  };
}

/**
 * Manual-row provider selection for background polling and explicit Home list pulls:
 * - Background hosts follow selected `kdniao` or `v4_query`, otherwise `v6_query` (cooldown skips in background).
 * - Explicit Home list pulls (`forceManualRefresh`) reuse `kdniao` ONLY when the selected list timeline/history
 *   comes from `kdniao`; during `kdniao` cooldown on Home pull, fall back to free Online (`v6_query`).
 * - Ordinary automatic foreground syncs retain Online (`v6_query`) / Moto (`v4_query`).
 */
export function manualBackgroundProvider(
  shipment: Shipment,
  backgroundHostSafe: boolean,
  forceManualRefresh = false,
): typeof TIMELINE_SLOT.V4_QUERY | typeof TIMELINE_SLOT.V6_QUERY | typeof TIMELINE_SLOT.KDNIAO {
  if (!shipment.identity.manuallyAdded) return TIMELINE_SLOT.V6_QUERY;
  const listed = normalizeTimelineSlot(shipmentSelectionEvidence(shipment).historyProvider);
  if (backgroundHostSafe && listed === TIMELINE_SLOT.KDNIAO) return TIMELINE_SLOT.KDNIAO;
  if (forceManualRefresh && listed === TIMELINE_SLOT.KDNIAO) {
    const selected = selectShipmentTimeline(shipment);
    if (selected.semantic !== "UNKNOWN" && timedTracks(selected.tracks).length > 0) {
      const schedule = manualProviderSchedule({
        source: shipment.identity.bindingSource ?? SCRIPT_BINDING_SOURCE,
        waybill: displayWaybill(shipment),
        rawCourierCode: shipment.identity.rawCourierCode,
        phoneTail: shipment.identity.phoneTail,
        sourceProvider: shipment.identity.sourceProvider,
      });
      if (refreshProviderDue(schedule.key, "kdniao", schedule.identityFingerprint)) {
        return TIMELINE_SLOT.KDNIAO;
      }
    }
  }
  return listed === TIMELINE_SLOT.V4_QUERY ? TIMELINE_SLOT.V4_QUERY : TIMELINE_SLOT.V6_QUERY;
}

export async function refreshOnlineShipment(
  state: AppState, source: BindingSource, flowId: string, checkpoint: RefreshCheckpoint,
  task: ManualRefreshTask, deadlineAtMs: number | undefined, forceManualRefresh: boolean,
  signal: AbortSignal, query: typeof queryManualForSource,
  recognitionBudget?: CarrierRecognitionBudget,
  backgroundHostSafe = false,
  /** C1: called once this task is past its cooldown and lease gates, right before it queries. */
  onQueryStarted: () => void = () => {},
  allowKdniao = true,
): Promise<RefreshSummary> {
  let currentState = state;
  let attempted = 0, succeeded = 0, failed = 0;
  const summary = () => ({ state: currentState, attempted, succeeded, failed, promotedPendingShipmentIds: [] });
  let current = currentState.shipments.find(item => item.identity.id === task.id);
  if (!current || current.identity.bindingSource !== source || deadlineExpired(deadlineAtMs) ||
      !manualRowDue(current, Date.now())) return summary();
  let schedule = manualProviderSchedule({ source, waybill: displayWaybill(current),
    rawCourierCode: current.identity.rawCourierCode, phoneTail: current.identity.phoneTail,
    sourceProvider: current.identity.sourceProvider });
  const rawProvider = manualBackgroundProvider(current, backgroundHostSafe && !forceManualRefresh, forceManualRefresh);
  const provider = !allowKdniao && rawProvider === TIMELINE_SLOT.KDNIAO ? TIMELINE_SLOT.V6_QUERY : rawProvider;
  const moto = provider === TIMELINE_SLOT.V4_QUERY;
  const paid = provider === TIMELINE_SLOT.KDNIAO;
  const scheduleProvider = moto ? "moto" : paid ? "kdniao" : "picker";
  const explicitPullTrigger = forceManualRefresh && !backgroundHostSafe ? { trigger: "list_pull" } : {};
  // Owner 2026-11-10 (item 1) & I-05: a Home list pull obeys the same per-waybill Picker/Moto/KDNiao cooldown as scheduled work;
  // check manual cooldown before carrier recognition so parcels in active manual cooldown skip network carrier detection.
  if ((paid || !forceManualRefresh || !manualPullHistoryIncomplete(current)) &&
      !refreshProviderDue(schedule.key, scheduleProvider, schedule.identityFingerprint)) {
    writeDiagnostic("refresh.stage.skipped", { flowId, source, stage: "manual_refresh",
      ...explicitPullTrigger,
      ...shipmentDiagnosticDetails(current, provider),
      ...refreshProviderCooldownDetails(schedule.key, scheduleProvider, schedule.identityFingerprint),
      result: "cooldown", skipReason: "cooldown" });
    return summary();
  }
  if (current.identity.manuallyAdded) {
    const recognized = await recognizeAwaitingCarrier(current,
      accountChildDeadline(deadlineAtMs, MANUAL_REFRESH_TASK_BUDGET_MS), signal, recognitionBudget);
    assertRefreshSignal(signal);
    if (recognized !== current) {
      currentState = await commitCheckpoint(checkpoint, { ...currentState,
        shipments: sortShipments(replaceById(currentState.shipments, recognized)) }, new Map(), "manual_carrier");
      current = currentState.shipments.find(item => item.identity.id === task.id);
      if (!current) return summary();
      schedule = manualProviderSchedule({ source, waybill: displayWaybill(current),
        rawCourierCode: current.identity.rawCourierCode, phoneTail: current.identity.phoneTail,
        sourceProvider: current.identity.sourceProvider });
    }
  }
  // A pull's answer is recorded in the provider schedule too (recordSchedule), so the next pull or background round
  // sees it (owner 2026-11-10, item 1).
  const startedAt = Date.now();
  const taskDeadline = accountChildDeadline(deadlineAtMs, MANUAL_REFRESH_TASK_BUDGET_MS, 0, startedAt);
  const attemptId = createDiagnosticFlowId("manual");
  const commit = (shipment: Shipment, mutations: DeferredRouteMutations, stage: string) => {
    assertRefreshSignal(signal);
    currentState = checkpoint({ ...currentState, shipments: sortShipments(replaceById(currentState.shipments, shipment)) },
      mutations, stage);
  };
  const commitAsync = async (shipment: Shipment, mutations: DeferredRouteMutations, stage: string) => {
    assertRefreshSignal(signal);
    currentState = await commitCheckpoint(checkpoint,
      { ...currentState, shipments: sortShipments(replaceById(currentState.shipments, shipment)) },
      mutations, stage);
  };
  let reserved: Shipment | undefined;
  // D242: a row whose refresh another runtime holds, or that this commit no longer owns, ends with a skipped stage.
  const skipLeaseHeld = (shipment: Shipment) => writeDiagnostic("refresh.stage.skipped", { flowId, source,
    stage: "manual_refresh", ...shipmentDiagnosticDetails(shipment, provider), result: "lease_held",
    skipReason: "lease_held" });
  if (checkpoint.transientManualLease) {
    if (!beginRuntimeManualRefreshAttempt(current.identity.id, attemptId, startedAt, taskDeadline) ||
        !ownsRuntimeManualRefreshAttempt(current.identity.id, attemptId, startedAt)) {
      skipLeaseHeld(current);
      return summary();
    }
    reserved = current;
  } else {
    commit(beginManualRefreshAttempt(current, attemptId, startedAt, taskDeadline), new Map(), "manual_refresh_attempt");
    reserved = currentState.shipments.find(item => item.identity.id === task.id);
    if (!reserved || !ownsManualRefreshLease(reserved, attemptId)) {
      skipLeaseHeld(reserved || current);
      return summary();
    }
  }
  onQueryStarted();
  const release = () => {
    if (checkpoint.transientManualLease) {
      releaseRuntimeManualRefreshAttempt(task.id, attemptId);
      return;
    }
    reserved = currentState.shipments.find(item => item.identity.id === task.id);
    if (reserved && ownsManualRefreshLease(reserved, attemptId)) {
      commit(releaseManualRefreshLease(reserved, attemptId), new Map(), "manual_refresh_release");
    }
  };
  beginDiagnosticFlow("refresh.stage.started", { flowId, source, stage: "manual_refresh",
    budgetMs: stageBudgetMs(taskDeadline, startedAt), ...shipmentDiagnosticDetails(reserved, provider) });
  const stageCancelled = openStageCancellationEnd(flowId, signal, () => writeDiagnostic("refresh.stage.failed", {
    flowId, source, stage: "manual_refresh", ...shipmentDiagnosticDetails(reserved || current, provider),
    durationMs: Date.now() - startedAt, errorCategory: "cancelled" }, "warning"));
  let outcome: Awaited<ReturnType<typeof queryManualForSource>>;
  try {
    outcome = await query({ source, bindings: bindingsForSource(currentState, source),
      waybill: displayWaybill(reserved), phoneTail: reserved.identity.phoneTail,
      rawCourierCode: reserved.identity.rawCourierCode, courierCode: reserved.identity.courierCode,
      companyName: reserved.identity.companyName, sourceProvider: reserved.identity.sourceProvider,
      deadlineAtMs: taskDeadline, signal, diagnosticFlowId: flowId, diagnosticStage: "manual_refresh",
      // Selected paid history is being refreshed directly, not competing with cached free history for fallback.
      currentShipment: paid ? undefined : reserved, verificationOwner: reserved,
      ...(moto ? { motoOnly: true } : paid ? { fallbackOnly: true }
        : { pickerFirst: true, pickerOnly: true }),
      includeKdniaoFallback: paid, scheduled: !forceManualRefresh, recordSchedule: true, hostSafe: true });
    assertRefreshSignal(signal);
    const fallbackResult = await fallbackPendingCloudPddShipment({
      reserved,
      currentState,
      source,
      flowId,
      taskDeadline,
      forceManualRefresh,
      moto,
      paid,
      allowKdniao,
      signal,
      runQuery: query,
      primaryOutcome: outcome,
      reservePendingKdniaoAttempt: (target) => withSharedFileTransaction(() => {
        const now = Date.now();
        const latest = loadState(now);
        const row = latest.shipments.find(item => item.identity.id === task.id);
        // A batch can commit while dropping this row. Only the winner may spend its paid attempt.
        if (!row || !alignmentOwnerCurrent(currentState, target, latest) ||
            !awaitingCarrierTimeline(row) || displayWaybill(row) !== displayWaybill(target) ||
            row.identity.phoneTail !== target.identity.phoneTail ||
            row.identity.rawCourierCode !== target.identity.rawCourierCode ||
            row.identity.courierCode !== target.identity.courierCode ||
            row.forcedCompletedAtMs || row.emptyTimelineHiddenAtMs ||
            (row.pendingKdniaoAttemptAtMs ?? 0) >= Math.max(1, row.waybillReuseAtMs ?? 0) ||
            !(checkpoint.transientManualLease ? ownsRuntimeManualRefreshAttempt(task.id, attemptId, now)
              : ownsManualRefreshLease(row, attemptId)) ||
            !refreshProviderDue(schedule.key, "kdniao", schedule.identityFingerprint) ||
            deadlineExpired(taskDeadline)) return;
        assertRefreshSignal(signal);
        const stamp = Math.max(1, now, row.waybillReuseAtMs ?? 0);
        commit({ ...target, pendingKdniaoAttemptAtMs: stamp }, new Map(), "manual_refresh_kdniao_attempt");
        const saved = currentState.shipments.find(item => item.identity.id === task.id);
        return saved?.pendingKdniaoAttemptAtMs === stamp ? saved : undefined;
      }),
    });
    outcome = fallbackResult.outcome;
    reserved = fallbackResult.reserved;
    stageCancelled.close();
  } catch (error) {
    rethrowStageCancellation(signal, stageCancelled.end);
    stageCancelled.close();
    release();
    attempted++; failed++;
    const errDetails = diagnosticErrorDetails(error);
    writeDiagnostic("refresh.stage.failed", { flowId, source, stage: "manual_refresh",
      ...shipmentDiagnosticDetails(reserved || current, provider),
      ...(errDetails.errorCategory === "timeout" ? { result: "timed_out" } : {}),
      durationMs: Date.now() - startedAt, ...errDetails }, "warning");
    return summary();
  }
  if (outcome?.skipReason === "cooldown") {
    release();
    writeDiagnostic("refresh.stage.skipped", { flowId, source, stage: "manual_refresh",
      ...explicitPullTrigger,
      ...shipmentDiagnosticDetails(reserved || current, provider),
      ...refreshProviderCooldownDetails(schedule.key, scheduleProvider, schedule.identityFingerprint),
      result: "cooldown", skipReason: "cooldown" });
    return summary();
  }
  attempted++;
  const mutations: DeferredRouteMutations = new Map();
  if (outcome?.shipment && timedTracks(outcome.shipment.timeline.tracks).length) {
    const beforeSelected = selectShipmentTimeline(reserved);
    const beforePresentation = shipmentPresentationStatus(reserved);
    const merged = deferIncomingRoute(applyManualShipment(reserved, outcome.shipment, Date.now()),
      outcome.shipment, outcome.routeUrl, Date.now(), mutations);
    await commitAsync({ ...releaseManualRefreshLease(merged, attemptId), manualRefreshAttemptAtMs: startedAt },
      mutations, "manual_refresh");
    const persisted = currentState.shipments.find(row => row.identity.id === task.id);
    const accepted = persisted?.manualRefreshAttemptAtMs === startedAt &&
      alignmentOwnerCurrent(state, reserved, currentState);
    const saved = accepted ? persisted : reserved;
    const afterSelected = selectShipmentTimeline(saved);
    const historyChanged = afterSelected.provider !== beforeSelected.provider ||
      afterSelected.tracks.length !== beforeSelected.tracks.length ||
      afterSelected.tracks.some((track, index) => {
        const prior = beforeSelected.tracks[index];
        return track.timeMs !== prior.timeMs || track.detail !== prior.detail;
      });
    const statusChanged = shipmentPresentationStatus(saved).semantic !== beforePresentation.semantic;
    const headlineChanged = afterSelected.latestTimeText !== beforeSelected.latestTimeText ||
      afterSelected.latestDetail !== beforeSelected.latestDetail;
    const changed = historyChanged || statusChanged || headlineChanged;
    release();
    succeeded++;
    writeDiagnostic(accepted ? "refresh.stage.succeeded" : "refresh.stage.skipped", { flowId, source, stage: "manual_refresh",
      ...shipmentDiagnosticDetails(saved, provider, outcome.shipment.timeline),
      ...(accepted ? { ...shipmentSelectionEvidence(saved), historyChanged, statusChanged, headlineChanged } : {}),
      changed, result: !accepted ? "late_ignored" : changed ? "applied" : "unchanged",
      durationMs: Date.now() - startedAt });
  } else {
    if (outcome?.shipment && outcome.routeUrl && isShunFengSourceShipment(reserved)) {
      await commitAsync({
        ...releaseManualRefreshLease(deferIncomingRoute(reserved, outcome.shipment, outcome.routeUrl,
          Date.now(), mutations), attemptId),
        manualRefreshAttemptAtMs: startedAt,
      }, mutations, "manual_refresh_route");
    }
    release(); failed++;
    writeDiagnostic("refresh.stage.failed", { flowId, source, stage: "manual_refresh", ...shipmentDiagnosticDetails(reserved || current, provider), result: outcome?.result || "no_result",
      durationMs: Date.now() - startedAt, routeCaptured: Boolean(outcome?.routeUrl && isShunFengSourceShipment(reserved)) }, "warning");
  }
  return summary();
}

export type ManualShipmentPreview = {
  shipment: Shipment | null;
  pending: PendingManualQuery | null;
  routeUrl: string;
  hasTimedResult: boolean;
  /** True only after every source required for this manual round has settled. */
  roundComplete?: boolean;
  /** Recheck automatic import eligibility against the same state used for the write. */
  canCommit?: (state: AppState, now: number) => boolean;
  /** An imported timed preview can own a row before the remaining providers settle. */
  publishedImport?: (state: AppState) => Shipment | undefined;
  commitBase?: {
    shipment: Shipment | null;
    pending: PendingManualQuery | null;
  };
};

export async function queryManualShipmentPreview(input: {
  waybill: string;
  phoneTail?: string;
  presentation?: ManualCarrierDetection | null;
  deadlineAtMs?: number;
}, dependencies?: ManualSourceDependencies): Promise<ManualShipmentPreview> {
  const deadlineAtMs = Math.min(deadlineAfter(MANUAL_QUERY_BUDGET_MS), input.deadlineAtMs ?? Infinity);
  assertWithinDeadline(deadlineAtMs);
  const state = loadState();
  const canonicalInput = normalizeWaybill(input.waybill);
  const existingPending = state.pendingQueries.find(
    (pending) =>
      pending.source === state.activeSource &&
      normalizeWaybill(pending.waybill) === canonicalInput,
  );
  const current = state.shipments
    .filter(
      (item) =>
        item.identity.bindingSource === state.activeSource ||
        item.identity.bindingSource == null,
    )
    .sort((left, right) =>
      Number(left.identity.bindingSource == null) -
        Number(right.identity.bindingSource == null) ||
      Number(left.identity.manuallyAdded) - Number(right.identity.manuallyAdded)
    )
    .find((item) => displayWaybill(item) === canonicalInput);
  const outcome = await queryManualForSource({
    source: state.activeSource,
    bindings: bindingsForSource(state),
    waybill: input.waybill,
    phoneTail: input.phoneTail,
    rawCourierCode: current?.identity.rawCourierCode,
    courierCode: current?.identity.courierCode,
    companyName: current?.identity.companyName,
    sourceProvider: current?.identity.sourceProvider,
    presentation: input.presentation,
    currentShipment: current,
    deadlineAtMs,
    includeKdniaoFallback: false,
    pickerOnly: true,
    dependencies,
  });
  const prepared = prepareManualPreview(outcome);
  const queried = prepared.shipment;
  const previewAtMs = Math.max(
    Date.now(),
    (existingPending?.createdAtMs || 0) + 1,
  );
  const shipment = prepared.hasTimedResult && queried
    ? applyManualShipment(current, queried, previewAtMs)
    : current || queried || (prepared.pending
      ? pendingManualPreviewShipment(prepared.pending)
      : null);
  const pickerReachedStart = Boolean(shipment && hasPickerTimelineStart(shipment));
  const pending = current || pickerReachedStart
    ? null
    : {
        ...(prepared.pending || {}),
        id: `${state.activeSource}:${canonicalInput}`,
        source: state.activeSource,
        waybill: canonicalInput,
        phoneTail: String(input.phoneTail || "").trim(),
        courierCode:
          shipment?.identity.courierCode ||
          prepared.pending?.courierCode ||
          input.presentation?.courierCode ||
          "",
        rawCourierCode:
          shipment?.identity.rawCourierCode ||
          prepared.pending?.rawCourierCode ||
          "",
        companyName:
          shipment?.identity.companyName ||
          prepared.pending?.companyName ||
          input.presentation?.companyName ||
          "",
        createdAtMs: existingPending?.createdAtMs || previewAtMs,
        lastAttemptAtMs: previewAtMs,
        attempts: (existingPending?.attempts || 0) + 1,
        awaitingRoundCompletion: true,
        route: shipment?.route || prepared.pending?.route || null,
      } satisfies PendingManualQuery;
  return {
    shipment,
    pending,
    routeUrl: prepared.routeUrl,
    hasTimedResult: prepared.hasTimedResult,
    roundComplete: pickerReachedStart,
    commitBase: { shipment: current || null, pending: existingPending || null },
  };
}

export function commitManualShipmentPreview(
  preview: ManualShipmentPreview,
  now = Date.now(),
  lookup?: ParcelLookup,
): AppState {
  // Only the owner reducer is retryable. Route publication and widget reload run once,
  // after its business state and provider packages have been accepted together.
  const committed = withSharedFileTransaction(() => {
    const state = loadState(now);
    if (preview.canCommit && !preview.canCommit(state, now)) return state;
    const canonical = preview.shipment
      ? displayWaybill(preview.shipment)
      : normalizeWaybill(preview.pending?.waybill || "");
    const previewSource = preview.shipment?.identity.bindingSource ||
      preview.pending?.source || null;
    const current = state.shipments
      .filter(
        (item) =>
          item.identity.bindingSource === previewSource,
      )
      .sort((left, right) =>
        Number(left.identity.manuallyAdded) - Number(right.identity.manuallyAdded)
      )
      .find((item) => displayWaybill(item) === canonical);

    const currentPending = state.pendingQueries.find((item) =>
      item.source === previewSource && normalizeWaybill(item.waybill) === canonical
    );
    const base = preview.commitBase;
    // The first Picker wait can overlap pending promotion and deletion just like
    // the continuation round. A returned package is not authority to recreate it.
    if (!base ||
        JSON.stringify(base.shipment) !== JSON.stringify(current || null) ||
        (base.pending ? pendingGenerationVersion(base.pending) : "") !==
          (currentPending ? pendingGenerationVersion(currentPending) : "")) {
      throw new Error("该快递查询已被移除或更新");
    }

    if (!preview.hasTimedResult || (preview.roundComplete === false && !preview.publishedImport)) {
      if (!preview.pending || current) return state;
      const existingPending = state.pendingQueries.find(
        (item) => item.id === preview.pending?.id,
      );
      const existingRoute = existingPending?.route && Boolean(
        loadShipmentRoute(
          existingPending.id,
          existingPending.route.source,
          now,
          existingPending.route.kind,
        ),
      ) ? existingPending.route : null;
      let pending: PendingManualQuery = {
        ...preview.pending,
        route: existingRoute,
      };
      let next = saveState(
        {
          ...state,
          pendingQueries: [
            ...state.pendingQueries.filter((item) => item.id !== pending.id),
            pending,
          ],
        },
        now,
        {},
        state,
      );
      return () => {
        const pointer = preview.pending?.route || null;
        if (pointer && preview.routeUrl) {
          try {
            if (saveShipmentRoute(
              pending.id,
              pointer.source,
              preview.routeUrl,
              now,
              pointer.kind,
            )) {
              pending = { ...pending, route: pointer };
              next = commitRoutePointers(next, {
                ...next, pendingQueries: next.pendingQueries.map(item => item.id === pending.id ? pending : item),
              }, [{ owner: "pending", targetId: pending.id }], now);
            }
          } catch {
            if (!existingRoute) safelyRemoveRoutes([pending.id]);
          }
        }
        safelyPruneRoutes(next);
        return next;
      };
    }

    if (!preview.shipment) return state;
    const requested = preview.shipment;
    const manual = applyManualShipment(current, requested, now);
    const merged = lookup ? applyRecognizedPickup(manual, lookup) : manual;
    const existingRoute = current?.route && Boolean(
      loadShipmentRoute(
        current.identity.id,
        current.route.source,
        now,
        current.route.kind,
      ),
    ) ? current.route : null;
    let shipment: Shipment = { ...merged, route: existingRoute };
    const queued = state.pendingQueries.find(
      (pending) =>
        pending.source === requested.identity.bindingSource &&
        normalizeWaybill(pending.waybill) === canonical,
    );
    let next = saveState(
      {
        ...state,
        pendingQueries: state.pendingQueries.filter(
          (pending) =>
            pending.source !== requested.identity.bindingSource ||
            normalizeWaybill(pending.waybill) !== displayWaybill(shipment),
        ),
        shipments: replaceById(
          state.shipments.filter(
            (item) =>
              item.identity.id === shipment.identity.id ||
              item.identity.bindingSource !==
                requested.identity.bindingSource ||
              displayWaybill(item) !== canonical,
          ),
          shipment,
        ),
      },
      now,
      {},
      state,
    );
    return () => {
      const pointer = preview.shipment?.route || null;
      let routeReady = false;
      if (pointer && preview.routeUrl) {
        try {
          routeReady = saveShipmentRoute(
            shipment.identity.id,
            pointer.source,
            preview.routeUrl,
            now,
            pointer.kind,
          );
        } catch {
          routeReady = false;
        }
      } else if (!existingRoute && queued) {
        shipment = adoptPendingRoute(shipment, queued, now);
        routeReady = Boolean(shipment.route);
      }
      if (routeReady && pointer) shipment = { ...shipment, route: pointer };
      if (
        shipment.route &&
        (!existingRoute || shipment.route.source !== existingRoute.source)
      ) {
        try {
          next = commitRoutePointers(next,
            { ...next, shipments: replaceById(next.shipments, shipment) },
            [{ owner: "shipment", targetId: shipment.identity.id }], now);
        } catch {
          safelyRemoveRoutes([shipment.identity.id]);
          shipment = { ...shipment, route: null };
        }
      }
      if (queued && queued.id !== shipment.identity.id) {
        safelyRemoveRoutes([queued.id]);
      }
      safelyPruneRoutes(next);
      requestWidgetReload();
      return next;
    };
  });
  return typeof committed === "function" ? committed() : committed;
}

export type ManualPreviewContinuationDependencies = Readonly<{
  now?: () => number;
  queryMoto?: (
    seed: Shipment,
    deadlineAtMs: number,
    signal?: AbortSignal,
  ) => Promise<Shipment | null>;
  queryKuaidi100?: (
    seed: Shipment,
    deadlineAtMs: number,
    signal?: AbortSignal,
  ) => Promise<Shipment | null>;
  queryKdniao?: (
    seed: Shipment,
    deadlineAtMs: number,
    signal?: AbortSignal,
  ) => Promise<Shipment | null>;
}>;

function applyManualRoundPackages(
  seed: Shipment,
  packages: readonly (Shipment | null)[],
  now: number,
): Shipment {
  let accumulated = seed;
  for (const shipment of packages) {
    if (!shipment || !timedTracks(shipment.timeline.tracks).length) continue;
    accumulated = applyManualShipment(accumulated, shipment, now);
  }
  return accumulated;
}

/**
 * Finishes the first pure-manual round while the Picker package remains a
 * detail-only preview. An already published import can update its existing
 * row only while the original owner and lifecycle still match.
 */
export async function continueManualShipmentPreview(
  runtimeState: SyncRuntimeState,
  preview: ManualShipmentPreview,
  options: Readonly<{
    signal?: AbortSignal;
    pddTimeline?: Shipment["timeline"] | null;
    backgroundHostSafe?: boolean;
    deadlineAtMs?: number;
    lookup?: ParcelLookup;
    dependencies?: ManualPreviewContinuationDependencies;
    onPreview?: (shipment: Shipment) => void;
  }> = {},
): Promise<ShipmentRefreshResult> {
  const seedPreview = preview.shipment;
  const previewPending = preview.pending;
  if (!seedPreview || !previewPending || preview.roundComplete !== false) {
    throw new Error("手动查询续跑状态无效");
  }
  const source = requireScriptSource(previewPending.source);
  const dependencies = options.dependencies || {};
  const now = dependencies.now || Date.now;
  const startedAtMs = now();
  const deadlineAtMs = Math.min(deadlineAfter(MANUAL_QUERY_BUDGET_MS, startedAtMs), options.deadlineAtMs ?? Infinity);
  assertRefreshSignal(options.signal);
  assertWithinDeadline(deadlineAtMs, startedAtMs);
  const base = loadState(startedAtMs);
  const published = preview.publishedImport?.(base);
  if (preview.publishedImport && !published) throw new ShipmentLifecycleChangedError();
  const pending = published ? previewPending : base.pendingQueries.find(
    (candidate) => candidate.id === previewPending.id,
  );
  if (
    !pending ||
    pendingGenerationVersion(pending) !==
      pendingGenerationVersion(previewPending)
  ) {
    throw new Error("该快递查询已被移除或更新");
  }
  const canonical = normalizeWaybill(pending.waybill);
  if (
    displayWaybill(seedPreview) !== canonical ||
    seedPreview.identity.bindingSource !== source
  ) {
    throw new Error("手动查询续跑状态无效");
  }
  const seed: Shipment = published ?? {
    ...seedPreview,
    identity: {
      ...seedPreview.identity,
      id: `${source}:manual:${canonical}`,
      bindingSource: source,
      sourceId: canonical,
      createdAtMs: pending.createdAtMs,
      // 2026-10-08 用户决定 #6：用户填的尾号要随种子身份走，K100 页（refreshWebTimeline 读 identity.phoneTail）才带得上它。
      phoneTail: pending.phoneTail || seedPreview.identity.phoneTail,
    },
    route: pending.route || null,
  };
  const bindings = bindingsForSource(base, source);
  const manualQueryInput = {
    source,
    bindings,
    waybill: canonical,
    phoneTail: seed.identity.phoneTail,
    rawCourierCode: pending.rawCourierCode,
    courierCode: pending.courierCode,
    companyName: pending.companyName,
    deadlineAtMs,
    signal: options.signal,
    currentShipment: seed,
    includeKdniaoFallback: false,
  } as const;
  const queryMoto = dependencies.queryMoto || (async () => {
    const outcome = await queryManualForSource({
      ...manualQueryInput,
      motoOnly: true,
      diagnosticStage: "moto_query",
    });
    return outcome.shipment;
  });
  const queryKuaidi100 = options.backgroundHostSafe ? async () => null : dependencies.queryKuaidi100 || ((shipment) =>
    refreshWebTimeline(
      shipment,
      deadlineAtMs,
      undefined,
      options.signal,
      undefined,
      bindings.map(binding => binding.phone.slice(-4)),
      undefined,
      runtimeState,
      { pddTimeline: options.pddTimeline },
    ));
  const queryKdniao = dependencies.queryKdniao || (async () => {
    const outcome = await queryManualForSource({
      ...manualQueryInput,
      fallbackOnly: true,
      includeKdniaoFallback: true,
      diagnosticStage: "kdniao_fallback",
    });
    return outcome.shipment;
  });

  let progressivePreview = seed;
  const previewResult = async (task: Promise<Shipment | null>): Promise<Shipment | null> => {
    const result = await task;
    assertRefreshSignal(options.signal);
    if (result && timedTracks(result.timeline.tracks).length) {
      progressivePreview = applyManualRoundPackages(progressivePreview, [result], now());
      options.onPreview?.(progressivePreview);
    }
    return result;
  };
  const contest = await runManualDetailSourceContest({
    canQueryKdniao: preview.publishedImport
      ? () => !options.signal?.aborted && !!preview.publishedImport?.(loadState(now()))
      : undefined,
    queryMoto: () => previewResult(queryMoto(seed, deadlineAtMs, options.signal)),
    queryKuaidi100: () =>
      previewResult(queryKuaidi100(seed, deadlineAtMs, options.signal)),
    queryKdniao: () => previewResult(queryKdniao(seed, deadlineAtMs, options.signal)),
    hasAccumulatedTimelineStart: (primary) =>
      hasTimelineStartBeforeKdniao(
        applyManualRoundPackages(seed, primary, now()),
      ),
  });
  assertRefreshSignal(options.signal);
  const settledAtMs = now();
  const accumulated = applyManualRoundPackages(seed, [
    contest.moto.shipment,
    contest.kuaidi100.shipment,
    contest.kdniao.shipment,
  ], settledAtMs);
  if (published && preview.publishedImport) {
    if (accumulated === seed) return { shipment: seed, state: base, refreshed: false };
    const commit = commitTargetShipmentRefresh(base, accumulated, settledAtMs, {
      isCurrent: () => !options.signal?.aborted,
      acceptsState: state => !!preview.publishedImport?.(state),
    });
    const shipment = commit.applied && preview.publishedImport(commit.state);
    if (!shipment) throw new ShipmentLifecycleChangedError();
    requestWidgetReload();
    return { shipment, state: commit.state, refreshed: true };
  }
  const roundSucceeded = preview.hasTimedResult || [
    contest.moto.shipment, contest.kuaidi100.shipment, contest.kdniao.shipment,
  ].some(shipment => shipment && timedTracks(shipment.timeline.tracks).length > 0);
  const phoneToast = !roundSucceeded && !shipmentDetailComplete(accumulated) &&
    [contest.moto.error, contest.kuaidi100.error, contest.kdniao.error].some(needsManualPhoneTail)
      ? "manualPhoneTailRequired" as const : undefined;
  const acceptsGeneration = (latest: AppState) => {
    const currentPending = latest.pendingQueries.find(
      (candidate) => candidate.id === pending.id,
    );
    return Boolean(
      currentPending &&
      pendingGenerationVersion(currentPending) ===
        pendingGenerationVersion(pending) &&
      !latest.shipments.some(
        (shipment) =>
          shipment.identity.bindingSource === source &&
          displayWaybill(shipment) === canonical,
      ),
    );
  };
  const fence = {
    isCurrent: () => !options.signal?.aborted,
    acceptsState: acceptsGeneration,
  };
  const hasTimedResult = (accumulated.manualTimelines || []).some(
    (timeline) => timedTracks(timeline.tracks).length > 0,
  );
  if (!hasTimedResult) {
    const candidate: AppState = {
      ...base,
      pendingQueries: base.pendingQueries.map((candidate) =>
        candidate.id === pending.id
          ? {
              ...candidate,
              lastAttemptAtMs: settledAtMs,
              attempts: candidate.attempts + 1,
              awaitingRoundCompletion: false,
            }
          : candidate,
      ),
    };
    const commit = commitRefreshState(base, candidate, source, settledAtMs, fence);
    if (!commit.applied) throw new Error("该快递查询已被移除或更新");
    return {
      shipment: accumulated,
      state: commit.state,
      refreshed: false,
      ...(phoneToast ? { expressToast: phoneToast } : {}),
    };
  }

  const routeMutations: DeferredRouteMutations = new Map();
  const withPickup = options.lookup ? applyRecognizedPickup(accumulated, options.lookup) : accumulated;
  let shipment = deferPendingRoute(
    { ...withPickup, updatedAtMs: settledAtMs },
    pending,
    settledAtMs,
    routeMutations,
  );
  const candidate: AppState = {
    ...base,
    pendingQueries: base.pendingQueries.filter(
      (candidate) => candidate.id !== pending.id,
    ),
    shipments: replaceById(base.shipments, shipment),
  };
  const commit = commitRefreshState(base, candidate, source, settledAtMs, fence);
  if (!commit.applied) throw new Error("该快递查询已被移除或更新");
  let committedState = commit.state;
  try {
    committedState = publishDeferredRoutes(
      committedState,
      routeMutations,
      settledAtMs,
      commit,
    );
  } catch {
    /* The atomic owner and provider packages remain usable without the route. */
  }
  const promotedId = committedPendingPromotionShipmentId(
    committedState,
    pending.id,
    shipment.identity.id,
  );
  if (!promotedId) throw new Error("该快递查询已被移除或更新");
  shipment = committedState.shipments.find(
    (candidate) => candidate.identity.id === promotedId,
  )!;
  requestWidgetReload();
  return {
    shipment,
    state: committedState,
    refreshed: true,
    ...(phoneToast ? { expressToast: phoneToast } : {}),
  };
}

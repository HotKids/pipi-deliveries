import type { AppState, BindingSource, Shipment } from "../models";
import { beginDiagnosticFlow, createDiagnosticFlowId, diagnosticErrorDetails, writeDiagnostic, type DiagnosticDetails } from "./logger";
import { projectionViewportHostAvailable } from "./projection-viewport";
import { alignmentGroupRecord, parseAlignmentAttempt, recordSigningUnsentRound, rowLedgerKey } from "./row-ledger";
import {
  alignmentRecordStore as ledgerRecordStore, alignmentTimesKey as timesKey, countSigningHoldRefresh, pendingSigningHold,
  signingEpisode,
  statusAlignmentDue,
  reserveAlignmentAttempt, finishAlignmentAttempt, newerAlignmentEvidence, publishAlignmentPresentation,
  type StatusAlignmentRecordStore,
} from "./status-alignment-state";
import { SCRIPT_BINDING_SOURCE } from "./script-source";
import {
  displayWaybill,
  isShunFengSourceShipment,
  MANUAL_REFRESH_MIN_INTERVAL_MS,
  selectShipmentTimeline,
  statusAlignmentTimes,
  statusPackageHeadlineShown,
  type StatusAlignmentReason,
  type StatusAlignmentTimes,
} from "./shipment-policy";
import { normalizeWaybill, shipmentPresentationStatus } from "./status";
import { peekStateRevision, readAppStateSnapshot, storedShipmentsForProcessing } from "./storage";
import { replayPendingShipmentNotifications } from "./notifications";
import {
  listRefreshInProgress,
  refreshShipmentById,
  statusAlignmentHasSource,
  subscribeFullRefreshOutcome,
  type FullRefreshOutcome,
} from "./sync";

/**
 * The app host repairs visible mismatches through the existing forced-detail chain after list work settles.
 * Each S/H/D group gets at most three attempts, at the row's ordinary minimum interval; only newer node/status
 * evidence completes it. Unavailable hosts/sources reserve nothing, and signed-frozen rows stay untouched unless their
 * signing card is held for a newer node (4039, statusAlignmentDue), which also makes an in-step row due.
 * The shared row ledger retains hidden rows and migrates old start-only records without claiming success.
 * See docs/EXPRESS_HEAD_STATUS_ALIGNMENT_20261002.md, the 2026-10-08 revision.
 */

export type { StatusAlignmentRecordStore } from "./status-alignment-state";

type Times = Readonly<StatusAlignmentTimes>;
const rowKey = (shipment: Shipment) => rowLedgerKey(shipment.identity.id);

export type StatusAlignmentCandidate = Readonly<{
  shipment: Shipment;
  times: Times;
  reason: StatusAlignmentReason;
  /** 4039: the row's signing is held for a newer node (statusAlignmentDue). */
  signingHold: boolean;
}>;

/**
 * Visible rows with an unfinished attempt allowance, in list order; one chain visits each row once.
 * Signed-frozen rows are not checked unless their signing is held (4039) or their status changed at an unchanged clock
 * and that group has attempts left (4039 R1); temporarily hidden rows keep their ledger.
 */
function dueStatusAlignments(
  state: AppState,
  now: number,
  records: Readonly<Record<string, string>>,
  excludeIds: ReadonlySet<string> = new Set(),
  includeWaiting = false,
): StatusAlignmentCandidate[] {
  const due: StatusAlignmentCandidate[] = [];
  for (const shipment of storedShipmentsForProcessing(state, now)) {
    if (excludeIds.has(shipment.identity.id)) continue;
    // 4039 review (2026-12-08): one row whose due check cannot be read is logged and skipped.
    try {
      const candidate = statusAlignmentDue(shipment, now, records, includeWaiting,
        Boolean(pendingSigningHold(state, shipment)));
      if (candidate) due.push({ shipment, ...candidate });
    } catch (error) {
      alignmentRowSkipped(error);
    }
  }
  return due;
}

/** One row the sweep could not read: logged (no flow is opened for it) and skipped. */
function alignmentRowSkipped(error: unknown): void {
  writeDiagnostic("alignment.completed", {
    source: SCRIPT_BINDING_SOURCE, trigger: "status_alignment", result: "skipped", skipReason: "row_unreadable",
    ...diagnosticErrorDetails(error),
  }, "warning");
}

/** Whether the sweep may ask a source for this row; a row whose check throws is logged and not asked. */
function guardedCanAsk(canAsk: StatusAlignmentPassDependencies["canAsk"], shipment: Shipment): boolean {
  try {
    return canAsk(shipment);
  } catch (error) {
    alignmentRowSkipped(error);
    return false;
  }
}

/** The alignment line's details for one row (its own flow). */
function alignmentDiagnosticDetails(candidate: StatusAlignmentCandidate) {
  const waybill = normalizeWaybill(displayWaybill(candidate.shipment));
  return {
    flowId: createDiagnosticFlowId("alignment"),
    source: SCRIPT_BINDING_SOURCE,
    trigger: "status_alignment",
    alignmentReason: candidate.reason,
    statusEventAtMs: candidate.times.statusAtMs,
    headlineAtMs: candidate.times.headlineAtMs,
    detailAtMs: candidate.times.detailAtMs,
    headlineAligned: statusPackageHeadlineShown(candidate.shipment),
    waybillTail: waybill.length > 4 ? waybill.slice(-4) : "",
    automatic: !candidate.shipment.identity.manuallyAdded,
    sourceProvider: String(candidate.shipment.identity.sourceProvider || "").trim().toLowerCase(),
    carrierCode: String(candidate.shipment.identity.courierCode || "").trim().toUpperCase(),
    statusSemantic: shipmentPresentationStatus(candidate.shipment).semantic,
  } satisfies DiagnosticDetails;
}

export type StatusAlignmentPassResult = Readonly<{
  result: "not_app_host" | "inactive" | "busy" | "nothing_due" | "attempted" | "failed";
  shipmentId?: string;
  /** Another row not excluded was due as well. */
  moreDue: boolean;
  /** The state after this pass's refresh (attempted only). */
  state?: AppState;
  retryPending?: boolean;
}>;

export type StatusAlignmentPassDependencies = Readonly<{
  appHost: () => boolean;
  busy: (source: BindingSource) => boolean;
  load: (now: number) => AppState;
  records: StatusAlignmentRecordStore;
  /** `flowId`: the alignment's own flow, carried by the forced refresh's lines (D107). */
  refresh: (shipmentId: string, beforeQuery: () => void, flowId?: string) => Promise<{ state: AppState }>;
  now: () => number;
  canAsk: (shipment: Shipment) => boolean;
}>;

const defaultPassDependencies: StatusAlignmentPassDependencies = {
  appHost: projectionViewportHostAvailable,
  busy: listRefreshInProgress,
  load: (now) => readAppStateSnapshot(now).state,
  records: ledgerRecordStore,
  refresh: (shipmentId, beforeQuery, flowId) => refreshShipmentById(shipmentId, {
    trigger: "status_alignment",
    beforeQuery,
    diagnosticFlowId: flowId,
    // The same options as the detail page's pull; the flow opens the gates the alignment run passes.
    forceAccountOrderProjection: true,
    forceManualRefresh: true,
    includeKdniaoFallback: true,
  }),
  now: Date.now,
  canAsk: statusAlignmentHasSource,
};

/** Keep the existing watch alive during the interval, including retries left by an earlier row in the chain. */
function pendingAlignmentRetry(state: AppState, now: number, records: Record<string, string>,
  canAsk: StatusAlignmentPassDependencies["canAsk"]): boolean {
  return dueStatusAlignments(state, now, records, new Set(), true).some(candidate => {
    const record = alignmentGroupRecord(parseAlignmentAttempt(records[rowKey(candidate.shipment)]),
      timesKey(candidate.times));
    return Boolean(record && record.attempts > 0 && guardedCanAsk(canAsk, candidate.shipment));
  });
}

/** One check of the stored list and, when a row is due, its one forced refresh. */
export async function runStatusAlignmentPass(
  options: Readonly<{ isActive?: () => boolean; excludeIds?: ReadonlySet<string> }> = {},
  overrides: Partial<StatusAlignmentPassDependencies> = {},
): Promise<StatusAlignmentPassResult> {
  const dependencies = { ...defaultPassDependencies, ...overrides };
  if (!dependencies.appHost()) return { result: "not_app_host", moreDue: false };
  if (options.isActive && !options.isActive()) return { result: "inactive", moreDue: false };
  if (dependencies.busy(SCRIPT_BINDING_SOURCE)) return { result: "busy", moreDue: false };
  const now = dependencies.now();
  const records = dependencies.records.load();
  const state = dependencies.load(now);
  const due = dueStatusAlignments(state, now, records, options.excludeIds);
  const target = due.find(candidate => guardedCanAsk(dependencies.canAsk, candidate.shipment));
  if (!target) return { result: "nothing_due", moreDue: false,
    retryPending: pendingAlignmentRetry(state, now, records, dependencies.canAsk) };
  let attempt: NonNullable<ReturnType<typeof parseAlignmentAttempt>> | undefined;
  let reservationError: unknown;
  const staleClaim = new Error("Alignment target changed before dispatch");
  const beforeQuery = () => {
    if (reservationError) throw reservationError;
    if (attempt) return;
    try {
      // 4039 review (2026-12-08): a row write between the sweep and the dispatch makes these times stale. Claimed
      // anyway, they would replace the row's per-set progress (alignmentRecordWith) and give a spent set its attempts
      // back; the claim is refused and no request goes out.
      const latest = dependencies.load(dependencies.now()).shipments
        .find(shipment => shipment.identity.id === target.shipment.identity.id);
      const fresh = latest ? statusAlignmentTimes(latest, now) : null;
      if (!fresh || timesKey(fresh) !== timesKey(target.times)) throw staleClaim;
      attempt = reserveAlignmentAttempt(target.shipment.identity.id, target.times,
        dependencies.now(), MANUAL_REFRESH_MIN_INTERVAL_MS, dependencies.records, target.signingHold);
    } catch (error) {
      reservationError = error;
      throw error;
    }
  };
  const finish = (state?: AppState) => {
    if (!attempt) return;
    const after = state?.shipments.find(shipment => shipment.identity.id === target.shipment.identity.id);
    const complete = newerAlignmentEvidence(target.shipment, after);
    const snapshot = complete && after ? statusAlignmentTimes(after, now) : null;
    if (finishAlignmentAttempt(target.shipment.identity.id, attempt, complete, snapshot, dependencies.records) && state) {
      // 4039 count-after-hold: this dispatched refresh counts for a held signing only if it started after the hold.
      countSigningHoldRefresh(state, target.shipment.identity.id, attempt, dependencies.now());
    }
  };
  /**
   * 4039: a round that had the held signing due and sent no request for it counts (at most one per row interval); its
   * third releases the card with the current headline, like the Bot's three unsent sweeps, so a long cooldown or a
   * refusing ledger cannot hold it indefinitely.
   */
  const countUnsentRound = async (current: AppState): Promise<AppState> => {
    const hold = target.signingHold ? pendingSigningHold(current,
      current.shipments.find(shipment => shipment.identity.id === target.shipment.identity.id) ??
        target.shipment) : null;
    if (!hold || recordSigningUnsentRound(target.shipment.identity.id, signingEpisode(hold), now,
      MANUAL_REFRESH_MIN_INTERVAL_MS) < 3) return current;
    return await replayPendingShipmentNotifications(() => !options.isActive || options.isActive(), {
      alignedShipmentId: target.shipment.identity.id,
    }) ?? current;
  };
  const details = alignmentDiagnosticDetails(target);
  const flowId = details.flowId;
  // D183 (D25): one alignment.completed per alignment flow, Pipi's target event; its start (the compared tuple and
  // the due count) is merged into it (D4). The ledger fields say how many of the tuple's three forced refreshes are
  // used, whether this one counted and when the next may run.
  beginDiagnosticFlow("alignment.started", { ...details, candidateCount: due.length });
  const ledger = (): DiagnosticDetails => attempt ? {
    alignmentAttempts: attempt.attempts, attemptCounted: true,
    ...(attempt.attempts < 3 ? { nextAttemptInMs: MANUAL_REFRESH_MIN_INTERVAL_MS } : {}),
  } : { attemptCounted: false };
  let refreshedState: AppState;
  let refreshFailed = false;
  let refreshError: unknown;
  try {
    refreshedState = (await dependencies.refresh(target.shipment.identity.id, beforeQuery, flowId)).state;
  } catch (error) {
    refreshFailed = true;
    refreshError = error;
    refreshedState = dependencies.load(now);
  }
  if (reservationError === staleClaim) {
    // 4039 review (2026-12-08): the row changed before dispatch; nothing was claimed or asked, the next pass reads it again.
    writeDiagnostic("alignment.completed", { ...details, result: "skipped", skipReason: "stale_target", ...ledger() });
    return { result: "nothing_due", shipmentId: target.shipment.identity.id, moreDue: due.length > 1,
      retryPending: pendingAlignmentRetry(refreshedState, now, dependencies.records.load(), dependencies.canAsk) };
  }
  // Source flows may turn a transport exception into an unchanged result; a failed reservation still fails this pass.
  if (reservationError) {
    // 4039 review (2026-12-08): the ledger refused this due round for a held row, so no request left for it. The round counts as unsent, so a hold can never get stuck on refusals.
    try {
      await countUnsentRound(refreshedState);
    } catch { /* best effort: the refusal below is what this pass reports */ }
    throw reservationError;
  }
  if (!attempt) {
    // D107: the forced refresh asked no source, so the alignment flow ends without using an attempt.
    writeDiagnostic("alignment.completed", {
      ...details, result: "skipped", skipReason: "no_query", ...ledger(),
      ...(refreshFailed ? diagnosticErrorDetails(refreshError) : {}),
    });
    // 4039: a held signing counts this pass (countUnsentRound).
    refreshedState = await countUnsentRound(refreshedState);
    const current = dependencies.records.load();
    const blocked = dueStatusAlignments(refreshedState, now, current, new Set(), true).some(candidate =>
      candidate.shipment.identity.id === target.shipment.identity.id && guardedCanAsk(dependencies.canAsk,
        candidate.shipment));
    return { result: "nothing_due", shipmentId: target.shipment.identity.id, moreDue: due.length > 1,
      retryPending: blocked || pendingAlignmentRetry(refreshedState, now, current, dependencies.canAsk) };
  }
  finish(refreshedState);
  refreshedState = publishAlignmentPresentation(state, target.shipment, attempt, dependencies.now(),
    () => !options.isActive || options.isActive()) ?? refreshedState;
  const signedTarget = refreshedState.shipments.find(shipment => shipment.identity.id === target.shipment.identity.id);
  if (signedTarget && shipmentPresentationStatus(signedTarget).semantic === "COMPLETED" &&
      refreshedState.pendingNotifications?.some(event => event.shipmentId === signedTarget.identity.id &&
        event.semantic === "COMPLETED" && !event.awaitingCarrier &&
        (isShunFengSourceShipment(signedTarget) || Number(event.signingHeadlineAtMs) > 0))) {
    // The existing finished attempt unlocks SF's final coarse fallback even without newer evidence.
    // Keep its queued signing until the unified presentation has a same-state headline.
    // 4039: any source's held signing is checked again, so a newer node or a used-up allowance releases it now.
    refreshedState = await replayPendingShipmentNotifications(() => !options.isActive || options.isActive(), {
      alignedShipmentId: signedTarget.identity.id,
    }) ?? refreshedState;
  }
  if (refreshFailed) {
    // The refresh flow records its own failure; this line closes the alignment flow.
    writeDiagnostic("alignment.completed", {
      flowId,
      source: SCRIPT_BINDING_SOURCE,
      trigger: "status_alignment",
      result: "failed",
      ...ledger(),
      ...diagnosticErrorDetails(refreshError),
    }, "warning");
    return { result: "failed", shipmentId: target.shipment.identity.id, moreDue: due.length > 1,
      state: refreshedState,
      retryPending: pendingAlignmentRetry(refreshedState, now, dependencies.records.load(), dependencies.canAsk) };
  }
  // D107: the forced refresh ran; the flow ends with whether it brought newer evidence.
  const changed = newerAlignmentEvidence(target.shipment,
    refreshedState.shipments.find(shipment => shipment.identity.id === target.shipment.identity.id));
  writeDiagnostic("alignment.completed", {
    ...details, result: "forced", changed, ...ledger(),
    // A forced refresh that brought newer evidence completes the tuple; the next one is not due.
    ...(changed ? { nextAttemptInMs: undefined } : {}),
  });
  return { result: "attempted", shipmentId: target.shipment.identity.id, moreDue: due.length > 1,
    retryPending: pendingAlignmentRetry(refreshedState, now, dependencies.records.load(), dependencies.canAsk),
    state: { ...refreshedState, shipments: refreshedState.shipments.map(shipment =>
      shipment.identity.id === target.shipment.identity.id
        ? { ...shipment, timeline: selectShipmentTimeline(shipment) } : shipment) } };
}

export type ScenePhase = "active" | "inactive" | "background";

/** How often, while on screen, the persisted revision is read (the foreground order projection's interval). */
const STATUS_ALIGNMENT_WATCH_INTERVAL_MS = 3_000;

export type StatusAlignmentControllerDependencies = Readonly<{
  runPass: (options: Readonly<{
    isActive: () => boolean;
    excludeIds: ReadonlySet<string>;
  }>) => Promise<StatusAlignmentPassResult>;
  subscribeRefreshOutcome: (listener: (outcome: FullRefreshOutcome) => void) => () => void;
  peekRevision: () => number;
  applyState: (state: AppState) => void;
  setTimer: (callback: () => void, delayMs: number) => unknown;
  clearTimer: (handle: unknown) => void;
  watchIntervalMs?: number;
}>;

export type StatusAlignmentController = Readonly<{
  scenePhaseChanged: (phase: ScenePhase) => void;
  stop: () => void;
}>;

/**
 * The app root's check: after this runtime's sync round ends, on return to the foreground, and when the persisted
 * revision moves while on screen (another runtime's round, a detail refresh commit). One chain forces at most one row
 * at a time and each row once. Its own commits do not start another chain; unfinished attempts wait for the row
 * interval. A check that found the list still being written retries on the next tick.
 */
export function createStatusAlignment(
  dependencies: StatusAlignmentControllerDependencies,
): StatusAlignmentController {
  const watchIntervalMs = dependencies.watchIntervalMs ?? STATUS_ALIGNMENT_WATCH_INTERVAL_MS;
  let active = true;
  let stopped = false;
  let scheduled = false;
  let running = false;
  let rerun = false;
  let retryWhenSettled = false;
  let watchTimer: unknown = null;
  const onScreen = () => active && !stopped;
  const peek = () => {
    try { return dependencies.peekRevision(); } catch { return 0; }
  };
  let seenRevision = peek();

  function request(): void {
    if (!onScreen() || scheduled) return;
    if (running) {
      rerun = true;
      return;
    }
    scheduled = true;
    // Never inside the caller's stack: a refresh publishing its outcome finishes first.
    dependencies.setTimer(() => {
      scheduled = false;
      running = true;
      void runChain();
    }, 0);
  }

  async function runChain(): Promise<void> {
    const forced = new Set<string>();
    try {
      while (onScreen()) {
        const outcome = await dependencies.runPass({ isActive: onScreen, excludeIds: forced });
        if (outcome.state) dependencies.applyState(outcome.state);
        retryWhenSettled = outcome.result === "busy" || outcome.retryPending === true;
        if (!outcome.shipmentId) break;
        forced.add(outcome.shipmentId);
        if (!outcome.moreDue) break;
        // A macrotask between rows lets a pull that queued behind this run go first.
        await new Promise<void>((resolve) => { dependencies.setTimer(resolve, 0); });
      }
    } catch {
      // Storage recovery must re-read the durable allowance even when no business revision changes.
      retryWhenSettled = true;
    } finally {
      running = false;
      seenRevision = peek();
      if (rerun) {
        rerun = false;
        request();
      }
    }
  }

  function watch(): void {
    watchTimer = null;
    if (!onScreen()) return;
    if (!running && !scheduled) {
      const revision = peek();
      if (revision > seenRevision || retryWhenSettled) {
        seenRevision = Math.max(seenRevision, revision);
        request();
      } else if (revision > 0 && revision < seenRevision) {
        seenRevision = revision;
      }
    }
    watchTimer = dependencies.setTimer(watch, watchIntervalMs);
  }

  function startWatching(): void {
    if (watchTimer == null && onScreen()) {
      watchTimer = dependencies.setTimer(watch, watchIntervalMs);
    }
  }

  function stopWatching(): void {
    if (watchTimer == null) return;
    dependencies.clearTimer(watchTimer);
    watchTimer = null;
  }

  const unsubscribe = dependencies.subscribeRefreshOutcome(() => request());
  startWatching();

  return {
    scenePhaseChanged(phase) {
      if (stopped) return;
      active = phase === "active";
      if (!active) {
        stopWatching();
        return;
      }
      startWatching();
      request();
    },
    stop() {
      stopped = true;
      stopWatching();
      unsubscribe();
    },
  };
}

/** The app root's wiring; widget and App Intent entry points never import this module. */
export function startStatusAlignment(
  host: Readonly<{ applyState: (state: AppState) => void }>,
): StatusAlignmentController {
  return createStatusAlignment({
    runPass: (options) => runStatusAlignmentPass(options),
    subscribeRefreshOutcome: subscribeFullRefreshOutcome,
    peekRevision: peekStateRevision,
    applyState: host.applyState,
    setTimer: (callback, delayMs) => setTimeout(callback, delayMs),
    clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  });
}

import { Notification, Script } from "scripting";
import type { AppState, Shipment, ShipmentNotificationEvent } from "../models";
import { formatCjkSpacing } from "./cjk-spacing";
import { loadNotificationStatuses, notificationEnabled } from "./notification-preferences";
import {
  acknowledgeShipmentNotificationsSnapshot,
  deferShipmentNotificationSnapshot,
  loadStateSnapshot,
  releaseShipmentNotificationSnapshot,
  storedShipmentsForProcessing,
  type LoadedStateSnapshot,
} from "./storage";
import { acquireDurableRefreshLease, durableRefreshLeaseRemainingMs } from "./refresh-runtime-state";
import { beginDiagnosticFlow, diagnosticErrorDetails, writeDiagnostic } from "./logger";
import { deadlineExpired, pauseWhileActive, remainingTimeoutMs, waitForRefresh } from "./deadline";
import { isHiddenCompletedOrderPlaceholder, isConfirmedNoItemOrder, isHiddenSignedShipment, isHiddenCancelledShipment, shipmentPresentationStatus } from "./status";
import { isAttachedShipment } from "./waybill-ownership";
import { shipmentNotificationPresentation, signingNotificationPresentation, signingShownBaseline } from "./notification-events";
import {
  forcedCompletedAt, isShunFengSourceShipment, MANUAL_REFRESH_MIN_INTERVAL_MS, selectShipmentTimeline,
  shipmentHeadlineMatchesStatus,
} from "./shipment-policy";
import {
  alignmentClaimLeaseKey, clearSigningHold, loadAlignmentRecords, parseAlignmentAttempt, recordSigningPosted,
  recordSigningUnsentRound, rowLedgerKey, signingHoldRefreshes, signingUnsentRounds,
} from "./row-ledger";
import { pendingSigningHold, signingBaseline, signingEpisode, statusAlignmentDue } from "./status-alignment-state";
import { reconcileFengchaoReminders } from "./fengchao-reminders";
import { gatewayAccessKeyRejected, gatewayCredentialStatus } from "./credentials";
import { SCRIPT_BINDING_SOURCE } from "./script-source";
import { projectionSceneActive, projectionViewportHostAvailable } from "./projection-viewport";
import { notificationDecisionForEvent, recordNotificationDecisions, type NotificationDecision } from "./row-diagnostics";

export async function scheduleShipmentNotification(
  event: Omit<ShipmentNotificationEvent, "id">, deadlineAtMs: number,
): Promise<boolean> {
  const request = {
    title: formatCjkSpacing(event.title),
    body: formatCjkSpacing(event.body),
    iconImageData: event.iconName
      ? Data.fromFile(`${Script.directory}/assets/couriers/${event.iconName}.png`)
      : null,
    userInfo: { shipment: event.shipmentId },
    actions: [{
      title: "查看详情",
      url: Script.createRunSingleURLScheme(Script.name, {
        shipment: event.shipmentId,
      }),
    }],
  };
  const timeoutMs = remainingTimeoutMs(deadlineAtMs, 10_000);
  const scheduleDeadline = Math.min(deadlineAtMs, Date.now() + timeoutMs);
  return waitForRefresh(Notification.schedule(request), scheduleDeadline);
}

/**
 * Whether the app's alignment can ask a source for this row (sync's statusAlignmentHasSource). The refresh chain
 * registers it, so this module does not import that chain; until then no row counts as askable.
 */
let alignmentSourceAvailable: (shipment: Shipment) => boolean = () => false;

export function registerSigningAlignmentSource(check: (shipment: Shipment) => boolean): void {
  alignmentSourceAvailable = check;
}

/**
 * The row's alignment request is in flight: its reserved attempt is unfinished while its forced refresh holds the
 * detail lease (the foreground alignment and the background SF repair: HEAD's SF check), or, for a held signing, the
 * Home supplement's claim mark is held (4039 review (2026-12-08): every claim path marks the row;
 * alignmentClaimLeaseKey). An SF signing without a hold keeps HEAD's check alone (no hold, no new behaviour).
 */
function alignmentInFlight(shipment: Shipment, held: boolean): boolean {
  const attempt = parseAlignmentAttempt(loadAlignmentRecords()[rowLedgerKey(shipment.identity.id)]);
  return Boolean(attempt && !attempt.finished && durableRefreshLeaseRemainingMs(`detail:${shipment.identity.id}`) > 0) ||
    held && durableRefreshLeaseRemainingMs(alignmentClaimLeaseKey(shipment.identity.id)) > 0;
}

/**
 * 4039 3-refresh fallback (owner 2026-12-08「建议都采纳」, `四端一起改`:
 * `3 次真正发出去的强刷都没拉回新节点，就按当前头条发卡，和现有顺丰来源件的兜底一样`). Whether a held signing goes out now
 * without news (rules c and d): the row cannot be forced again (no source to ask, not in the tracked list: hidden,
 * removed or unbound rows are retired as before; or its group's three attempts used), three forced refreshes that
 * started after the hold was created have finished (count-after-hold, 4039 review (2026-12-08)), or three counted
 * rounds sent no forced request (app alignment passes, as the Bot's unsent sweeps; widget and App Intent drains:
 * owner 2026-12-08, `后台按 3 轮兜底`). A group that newer evidence closed is not a release reason: while the hold is
 * open the row stays due for it, SF holds included, up to its three attempts (statusAlignmentDue with the hold; 4039
 * review (2026-12-08)). Reads the shared ledger strictly; the caller releases the card when it cannot be read.
 */
function signingFallbackDue(hold: ShipmentNotificationEvent, shipment: Shipment, state: AppState, now: number,
  foreground: boolean): boolean {
  if (!alignmentSourceAvailable(shipment) || signingRowUnaskable(shipment, state, foreground) ||
      !storedShipmentsForProcessing(state, now).some(row => row.identity.id === shipment.identity.id)) return true;
  const rowId = shipment.identity.id, episode = signingEpisode(hold);
  if (signingUnsentRounds(rowId, episode) >= 3 || signingHoldRefreshes(rowId, episode) >= 3) return true;
  return !statusAlignmentDue(shipment, now, loadAlignmentRecords(), true, true);
}

/**
 * 4039 rule d (4039 review (2026-12-08)): a row the existing rules still show whose binding cannot
 * be used, so no forced refresh can ask for it: an account row whose phone is no longer bound, or, in the foreground
 * app, no Access Key (none saved, or the gateway rejected it). A Keychain that cannot be read just now is not a missing
 * key. Its held signing goes out at once instead of waiting three rounds. Deleted, stopped and unsubscribed rows keep
 * the existing outbox retire rule.
 * A widget or App Intent host (a background round, or no app page mounted) can read no key from a locked phone's
 * Keychain, so there a missing or rejected key is never a reason to post at once; the three-round fallback releases the
 * card. Nor in the app while its scene is not active (foregroundAppDrain).
 */
function signingRowUnaskable(shipment: Shipment, state: AppState, foreground: boolean): boolean {
  if (foreground && (gatewayCredentialStatus() === "missing" || gatewayAccessKeyRejected())) return true;
  const identity = shipment.identity;
  if (identity.manuallyAdded || identity.bindingSource !== SCRIPT_BINDING_SOURCE) return false;
  const tail = String(identity.phoneTail || "");
  return !state.bindings.some(binding => binding.source === identity.bindingSource &&
    (identity.phone ? binding.phone === identity.phone : Boolean(tail) && binding.phone.endsWith(tail)));
}

/**
 * 4039 background fallback (owner 2026-12-08 22:40「采纳」, `后台按 3 轮兜底`: `不增加任何后台网络请求`): while the app
 * is not open, a widget or App Intent round that drains the queue counts as one round with no forced request for each
 * held signing, SF holds included, on the same counter and 30-second limit as the app's unsent passes; the third
 * releases it with the current headline. A round whose own background repair already reserved this row's attempt sent
 * one, so it is not counted. It asks no source.
 */
function countBackgroundSigningRound(hold: ShipmentNotificationEvent, shipment: Shipment, roundStartedAtMs: number,
  now: number): void {
  const attempt = parseAlignmentAttempt(loadAlignmentRecords()[rowLedgerKey(shipment.identity.id)]);
  if (attempt && attempt.lastAttemptAtMs >= roundStartedAtMs) return;
  recordSigningUnsentRound(shipment.identity.id, signingEpisode(hold), now, MANUAL_REFRESH_MIN_INTERVAL_MS);
}

type SigningWait = "awaiting_status_alignment" | "awaiting_newer_node";

/**
 * 4039 review (2026-12-08): the released card, quote included, in place of the held event (same id and batch, the
 * hold fields gone), stored durably with the event until it is actually posted.
 */
function releasedSigningEvent(event: ShipmentNotificationEvent,
  presentation: Omit<ShipmentNotificationEvent, "id">): ShipmentNotificationEvent {
  const { signingHeadlineAtMs: _at, signingHeadlineText: _text, signingHeldAtMs: _held, signingShownAtMs: _shownAt,
    signingShownText: _shownText, ...rest } = event;
  return { ...rest, ...presentation, id: event.id, signingReleased: true };
}

/**
 * The foreground app on screen: its page is mounted (the same check the app's alignment runs on), its scene is active,
 * and this is not a widget or App Intent round's drain. Widget and App Intent hosts mount no page. 4039 review
 * (2026-12-08): a drain just after the phone locks still has the page mounted but its scene is no longer active, and a
 * locked phone's Keychain reads as no key, so that drain is not the foreground app either.
 */
function foregroundAppDrain(backgroundRoundStartedAtMs: number | undefined): boolean {
  return backgroundRoundStartedAtMs === undefined && projectionViewportHostAvailable() && projectionSceneActive();
}

/**
 * Why a signing on a row that shows 已签收 still waits, or undefined when it goes out now.
 * - 4039 R2 hold (owner 2026-12-08「建议都采纳」, `四端一起改`:
 *   `所有来源的签收卡都先挂起，等轨迹里出现比签收前头条更新的节点再发`): a signing with a baseline waits while
 *   pendingSigningHold holds it (no node newer than the headline shown before it; on an SF row also while the SF
 *   same-state headline is missing), until signingFallbackDue. The held signing itself makes the row due for the app's
 *   forced alignment (statusAlignmentDue), in step or signed-frozen alike.
 * - It never goes out while this row's forced alignment request is in flight.
 * - SF: the existing same-state rule stays (the spec keeps the existing SF same-state and coarse-node rules), so no
 *   fallback sends old text under a signed title; the SF coarse fallback and the five-minute allowance end that wait as
 *   before. SF shares the 4039 fallback for the newer-node wait, and its rounds count while it waits for the same-state
 *   headline, so once that headline is there it waits no longer than another source. An SF signing without a baseline
 *   (queued before 4039, or nothing timed before it), or on a forced-complete row (`baseline` false), keeps the
 *   same-state rule alone.
 * Reads the shared ledger strictly; the caller releases the card when it cannot be read (4039 review (2026-12-08): SF
 * included).
 */
function signingWait(event: ShipmentNotificationEvent, shipment: Shipment, state: AppState, now: number,
  sf: boolean, backgroundRoundStartedAtMs: number | undefined, baseline: boolean): SigningWait | undefined {
  const hold = baseline ? pendingSigningHold({ pendingNotifications: [event] }, shipment) : null;
  if (hold && backgroundRoundStartedAtMs !== undefined) {
    countBackgroundSigningRound(hold, shipment, backgroundRoundStartedAtMs, now);
  }
  const sameStateMissing = sf && !shipmentHeadlineMatchesStatus(shipment);
  const reason: SigningWait = sameStateMissing ? "awaiting_status_alignment" : "awaiting_newer_node";
  if (alignmentInFlight(shipment, baseline)) return sf ? "awaiting_status_alignment" : reason;
  if (sameStateMissing) return reason;
  if (!baseline) return undefined;
  return hold && !signingFallbackDue(hold, shipment, state, now, foregroundAppDrain(backgroundRoundStartedAtMs))
    ? reason : undefined;
}

/** What a drain does with one queued event (replayStep). */
type ReplayStep =
  | Readonly<{ kind: "retire" }>
  | Readonly<{ kind: "wait"; wait: SigningWait }>
  | Readonly<{ kind: "suppress"; decision?: NotificationDecision }>
  | Readonly<{
    kind: "post"; shipment: Shipment; channelOff: boolean; attachedOwner: boolean;
    presentation: Omit<ShipmentNotificationEvent, "id">;
    /** 4039: a held signing released now, stored with its event before it is posted. */
    released?: ShipmentNotificationEvent;
  }>;

/**
 * One queued event's decision, read from the row as stored now; it writes nothing but a background round's count. The
 * drain guards it per event (4039 review (2026-12-08): one bad record is logged and skipped). `holdUnreadable` is told
 * when the shared ledger cannot be read; the signing then goes out with the current headline.
 */
function replayStep(event: ShipmentNotificationEvent, latest: AppState, backgroundRoundStartedAtMs: number | undefined,
  holdUnreadable: (error: unknown) => void): ReplayStep {
  const shipment = latest.shipments.find((shipment) => shipment.identity.id === event.shipmentId);
  // Hidden owners still retire their queued events instead of waiting for a repair they no longer run.
  const attachedOwner = Boolean(shipment && isAttachedShipment(latest.shipments, shipment));
  const channelOff = !notificationEnabled(event.semantic);
  const deliverable = shipment && !isHiddenSignedShipment(shipment) && !isHiddenCancelledShipment(shipment) &&
    !isConfirmedNoItemOrder(shipment) && !isHiddenCompletedOrderPlaceholder(shipment) && !attachedOwner && !channelOff;
  const signedNow = deliverable && event.semantic === "COMPLETED" &&
    shipmentPresentationStatus(shipment).semantic === "COMPLETED";
  // 4039: a released signing goes out as it was decided (releasedSigningEvent), whatever the row shows now.
  const released = event.signingReleased === true;
  const signedSF = Boolean(!released && signedNow && isShunFengSourceShipment(shipment));
  // 4039 review (2026-12-08), after the Pipi round: on iOS a right-swipe forced-complete row follows its existing rule,
  // and its card is not posted at once just because the row cannot be refreshed. On a row signed off by 我已取件
  // (forcedCompletedAtMs) the queued signing goes out as HEAD sends it: its queued text, no hold, no in-flight wait, no
  // quote; SF keeps HEAD's same-state wait and current presentation.
  const forced = Boolean(signedNow && forcedCompletedAt(shipment));
  // 4039: every source's signing waits for a node newer than the headline shown before it; SF's also waits for
  // its same-state headline, and both share the fallback (signingWait).
  const heldSigning = Boolean(!released && signedNow && !forced && Number(event.signingHeadlineAtMs) > 0);
  if (deliverable && !released && event.semantic === "COMPLETED" && Number(event.signingHeadlineAtMs) > 0 &&
      !signedNow) return { kind: "retire" };
  if (shipment && (signedSF || heldSigning)) {
    let wait: SigningWait | undefined;
    try {
      wait = signingWait(event, shipment, latest, Date.now(), signedSF, backgroundRoundStartedAtMs, heldSigning);
    } catch (error) {
      holdUnreadable(error);
    }
    if (wait) return { kind: "wait", wait };
  }
  if (!deliverable) {
    return { kind: "suppress", decision: notificationDecisionForEvent(event, shipment, false, channelOff, attachedOwner) };
  }
  // SF signing waits in the durable outbox while alignment settles. Its original payload may
  // predate that repair, so deliver the same current presentation as the list and widgets.
  // 4039: a held signing of any source sends the current presentation too, quoting the newer node that
  // released it when the list headline does not show it (signingNotificationPresentation).
  if (heldSigning) {
    const releasedEvent = releasedSigningEvent(event,
      signingNotificationPresentation(shipment, signingBaseline(event), signingShownBaseline(event, shipment)));
    return { kind: "post", shipment, channelOff, attachedOwner, presentation: releasedEvent, released: releasedEvent };
  }
  const presentation = signedSF
    ? shipmentNotificationPresentation({ ...shipment, timeline: selectShipmentTimeline(shipment) })
    : event;
  return { kind: "post", shipment, channelOff, attachedOwner, presentation };
}

function deliverableEvents(state: AppState): readonly ShipmentNotificationEvent[] {
  return (state.pendingNotifications || []).filter((event) => !event.awaitingCarrier);
}

export async function replayPendingShipmentNotifications(
  canSchedule: () => boolean = () => true,
  options: {
    deadlineAtMs?: number; flowId?: string; alignedShipmentId?: string;
    /** A widget or App Intent refresh round's drain, with the round's start (4039, owner 2026-12-08: `后台按 3 轮兜底`). */
    backgroundRoundStartedAtMs?: number;
  } = {},
): Promise<AppState | undefined> {
  const startedAt = Date.now();
  const deadlineAtMs = Math.min(options.deadlineAtMs ?? Infinity, startedAt + 15_000);
  const budgetMs = Math.max(0, deadlineAtMs - startedAt);
  // The drain's own lines follow the section 10 routine-noise exception, with its start merged into its end (D4/D207,
  // owner 2026-11-21 「开始并入终态，卡住另记（推荐）」: 「iOS 例行降噪例外按同一规则处理」). Every line names the
  // app_local layer (D191): iOS has local notifications only.
  const details = { flowId: options.flowId, stage: "notifications", pushOrigin: "app_local" as const };
  // D131: what became of each event this drain handled, written once at its end.
  const decisions: NotificationDecision[] = [];
  if (deadlineExpired(deadlineAtMs) || !canSchedule()) {
    writeDiagnostic("notification.replay.skipped", {
      ...details, result: deadlineExpired(deadlineAtMs) ? "budget_exhausted" : "ownership_lost",
    });
    return;
  }
  const lease = acquireDurableRefreshLease("notifications", 15_000);
  if (!lease) {
    writeDiagnostic("notification.replay.skipped", { ...details, result: "active_notification_replay" });
    return;
  }
  let current: AppState | undefined;
  let attempted = 0, succeeded = 0, failed = 0;
  let scheduleDurationMs = 0, writeDurationMs = 0;
  let result = "completed";
  const readStartedAt = Date.now();
  let readDurationMs: number | undefined;
  let snapshot: LoadedStateSnapshot | undefined;
  const pendingSuppressedBatch: Array<{ id: string; decision?: NotificationDecision }> = [];
  const commitAckIds = (eventIds: readonly string[], observed: LoadedStateSnapshot): AppState => {
    const commitStartedAt = Date.now();
    try {
      snapshot = acknowledgeShipmentNotificationsSnapshot(eventIds, commitStartedAt, observed);
      return snapshot.state;
    } finally {
      // Include the owning mutation's reads and cleanup, separately from host scheduling.
      writeDurationMs += Date.now() - commitStartedAt;
    }
  };
  /** Stores the released card with its event; false when the commit found the event gone (4039 review (2026-12-08): it is not posted). */
  const commitReleased = (released: ShipmentNotificationEvent, observed: LoadedStateSnapshot): boolean => {
    const commitStartedAt = Date.now();
    try {
      snapshot = releaseShipmentNotificationSnapshot(released, commitStartedAt, observed);
      current = snapshot.state;
      // 4039 review (2026-12-08): the stored event must still be this row's; a takeover that moved it since keeps it.
      return Boolean(current.pendingNotifications?.some(item => item.id === released.id &&
        item.shipmentId === released.shipmentId && item.signingReleased));
    } finally {
      writeDurationMs += Date.now() - commitStartedAt;
    }
  };
  const commitDeferred = (eventId: string, observed: LoadedStateSnapshot): AppState => {
    const commitStartedAt = Date.now();
    try {
      snapshot = deferShipmentNotificationSnapshot(eventId, commitStartedAt, observed);
      return snapshot.state;
    } finally {
      writeDurationMs += Date.now() - commitStartedAt;
    }
  };
  const flushSuppressedAcks = (): boolean => {
    if (!pendingSuppressedBatch.length || !snapshot) return true;
    if (!canSchedule() || !lease.isCurrent()) {
      pendingSuppressedBatch.length = 0;
      result = deadlineExpired(deadlineAtMs) ? "budget_exhausted" : "ownership_lost";
      return false;
    }
    const batch = pendingSuppressedBatch.splice(0, pendingSuppressedBatch.length);
    current = commitAckIds(batch.map((item) => item.id), snapshot);
    succeeded += batch.length;
    for (const item of batch) {
      if (item.decision) decisions.push(item.decision);
    }
    return true;
  };
  try {
    loadNotificationStatuses(true);
    snapshot = loadStateSnapshot();
    current = snapshot.state;
    // T23 (user 2026-09-26): an event queued while its row's carrier was unmatched waits for the carrier; storage
    // releases it with a rebuilt title, so it is neither scheduled nor acknowledged here.
    const events = deliverableEvents(current).filter(event => !options.alignedShipmentId ||
      (event.shipmentId === options.alignedShipmentId && event.semantic === "COMPLETED"));
    readDurationMs = Date.now() - readStartedAt;
    if (events.length > 0) {
      beginDiagnosticFlow("notification.replay.started", { ...details, budgetMs });
      writeDiagnostic("notification.replay.loaded", {
        ...details, pendingNotifications: events.length, readDurationMs,
      });
    }
    let yieldedAfterCommit = false;
    for (const queued of events) {
      // Finish each durable ACK before letting a queued UI event run.
      if (yieldedAfterCommit) {
        yieldedAfterCommit = false;
        await pauseWhileActive(0);
      }
      if (deadlineExpired(deadlineAtMs)) { flushSuppressedAcks(); result = "budget_exhausted"; return current; }
      if (!canSchedule() || !lease.isCurrent()) { pendingSuppressedBatch.length = 0; result = "ownership_lost"; return current; }
      snapshot = loadStateSnapshot(Date.now(), snapshot);
      const latest = current = snapshot.state;
      // 4039 review (2026-12-08): a replay uses the decision stored with the event, so the event as stored now, e.g. a
      // card another drain released, not the copy read when this drain began.
      const event = latest.pendingNotifications?.find((item) => item.id === queued.id);
      if (!event) continue;
      if (deadlineExpired(deadlineAtMs)) { flushSuppressedAcks(); result = "budget_exhausted"; return current; }
      // 4039 review (2026-12-08): a row this drain cannot read is logged and skipped; its event stays queued and
      // the drain goes on with the others.
      let step: ReplayStep;
      try {
        step = replayStep(event, latest, options.backgroundRoundStartedAtMs, (error) => {
          // An unreadable shared ledger releases the signing (SF included): the card goes out with the current
          // headline, and the drain goes on with the other events.
          writeDiagnostic("notification.replay.failed", {
            ...details, stage: "signing_hold", result: "hold_released", ...diagnosticErrorDetails(error),
          }, "warning");
        });
      } catch (error) {
        writeDiagnostic("notification.replay.failed", {
          ...details, stage: "notification_event", result: "row_unreadable", ...diagnosticErrorDetails(error),
        }, "warning");
        continue;
      }
      if (step.kind === "retire") {
        // 4039 review (2026-12-08): a held signing whose row is no longer signed is retired and logged,
        // never posted with its queued text; a new status change gets its own card under the normal rules.
        attempted++;
        writeDiagnostic("notification.replay.skipped", {
          ...details, stage: "signing_hold", result: "retired_not_signed",
        });
        clearSigningHold(event.shipmentId, signingEpisode(event));
        pendingSuppressedBatch.push({ id: event.id });
        continue;
      }
      if (step.kind === "wait") {
        writeDiagnostic("notification.replay.deferred", { ...details, result: step.wait });
        continue;
      }
      if (step.kind === "suppress") {
        attempted++;
        // 4039 review (2026-12-08): a discarded held signing takes its episode's counters with it.
        if (Number(event.signingHeadlineAtMs) > 0) clearSigningHold(event.shipmentId, signingEpisode(event));
        pendingSuppressedBatch.push({ id: event.id, decision: step.decision });
        continue;
      }
      if (!flushSuppressedAcks()) return current;
      const { shipment, channelOff, attachedOwner } = step;
      let presentation = step.presentation;
      if (step.released) {
        // 4039: the released card is stored with its event before it is posted.
        if (!canSchedule() || !lease.isCurrent()) {
          result = deadlineExpired(deadlineAtMs) ? "budget_exhausted" : "ownership_lost";
          return current;
        }
        const stored = commitReleased(step.released, snapshot);
        // 4039 review (2026-12-08): the episode's fallback counters go with its release.
        clearSigningHold(event.shipmentId, signingEpisode(event));
        if (!stored) {
          // 4039 review (2026-12-08): the event was re-keyed by a concurrent save or acknowledged elsewhere: its card
          // is not posted here.
          writeDiagnostic("notification.replay.skipped", { ...details, stage: "signing_hold", result: "event_gone" });
          continue;
        }
        presentation = step.released;
      }
      attempted++;
      const scheduleStartedAt = Date.now();
      try {
        try {
          await scheduleShipmentNotification(presentation, deadlineAtMs);
        } finally {
          scheduleDurationMs += Date.now() - scheduleStartedAt;
        }
      } catch (error) {
        failed++;
        writeDiagnostic("notification.schedule.failed", {
          ...details, result: "pending_retry", durationMs: Date.now() - scheduleStartedAt,
          ...diagnosticErrorDetails(error),
        }, "warning");
        if (!canSchedule() || !lease.isCurrent()) {
          result = deadlineExpired(deadlineAtMs) ? "budget_exhausted" : "ownership_lost";
          return current;
        }
        // Persist rotation before another host wait: a bounded drain may expire
        // before reaching healthy events, which must lead the next attempt.
        current = commitDeferred(event.id, snapshot);
        if (deadlineExpired(deadlineAtMs)) { result = "budget_exhausted"; return current; }
        yieldedAfterCommit = true;
        continue;
      }
      if (!canSchedule() || !lease.isCurrent()) {
        result = deadlineExpired(deadlineAtMs) ? "budget_exhausted" : "ownership_lost";
        return current;
      }
      // The host has no documented caller-selected request ID. A crash after scheduling
      // and before this durable acknowledgement can repeat the notification.
      current = commitAckIds([event.id], snapshot);
      // 4039 review (2026-12-08): a hold's counters go with its card, here one posted as queued on a forced-complete
      // row (a released card's went with its release commit).
      if (!step.released && Number(event.signingHeadlineAtMs) > 0) {
        clearSigningHold(event.shipmentId, signingEpisode(event));
      }
      // 4039 review (2026-12-08), C1: the row's signing card is out. A signing card another row's takeover moves here
      // while the row still shows this signing is retired, not posted again (storage's withAbsorbedSigningsReleased).
      if (presentation.semantic === "COMPLETED") {
        try {
          recordSigningPosted(shipment.identity.id, Number(shipment.timeline.statusEventAtMs) || 0);
        } catch { /* The row ledger is best-effort here, as for its other records. */ }
      }
      succeeded++;
      yieldedAfterCommit = true;
      const decision = notificationDecisionForEvent(event, shipment, true, channelOff, attachedOwner);
      if (decision) decisions.push(decision);
    }
    if (!flushSuppressedAcks()) return current;
  } catch (error) {
    result = "pending_retry";
    writeDiagnostic("notification.replay.failed", {
      ...details, result, ...diagnosticErrorDetails(error),
      ...(readDurationMs === undefined ? {
        stage: "notification_read", readDurationMs: Date.now() - readStartedAt,
      } : {}),
    }, "warning");
  } finally {
    lease.release();
    try { recordNotificationDecisions(decisions, options.flowId); } catch { /* Diagnostics are optional. */ }
    const pendingNotifications = current ? deliverableEvents(current).length : undefined;
    writeDiagnostic("notification.replay.completed", {
      ...details, result: result === "completed" && pendingNotifications ? "pending_retry" : result,
      durationMs: Date.now() - startedAt, pendingNotifications, attempted, succeeded, failed,
      budgetMs, readDurationMs: readDurationMs ?? Date.now() - readStartedAt,
      // Durable totals already include the separately logged storage subphases.
      scheduleDurationMs, writeDurationMs,
    });
  }
  if (current && !options.alignedShipmentId && canSchedule()) {
    await reconcileFengchaoReminders(current, { deadline: deadlineAtMs });
  }
  return current;
}

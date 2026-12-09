import type { AppState, Shipment, ShipmentNotificationEvent } from "../models";
import {
  forcedCompletedAt, isShunFengSourceShipment, MANUAL_REFRESH_MIN_INTERVAL_MS, shipmentHeadlineMatchesStatus,
  signedRefreshFrozen, signingNewerNodeArrived, statusAlignmentGroupKey, statusAlignmentOutOfStep,
  statusAlignmentReason, statusAlignmentTimes,
  type HeadlineBaseline, type StatusAlignmentReason, type StatusAlignmentTimes,
} from "./shipment-policy";
import {
  alignmentGroupBase, alignmentGroupRecord, alignmentRecordWith, loadAlignmentRecords, parseAlignmentAttempt,
  recordSigningHoldRefresh, rowLedgerKey, saveAlignmentRecords, type AlignmentAttempt, type AlignmentGroupRecord,
} from "./row-ledger";
import { isAccountUpdateSummary, shipmentPresentationStatus, timelineLatestTrackAt } from "./status";
import { shownHeadlineMovedPast, signingShownBaseline } from "./notification-events";
import { loadState, saveState } from "./storage";
import { withSharedFileTransaction } from "./shared-file-transaction";

export type StatusAlignmentRecordStore = Readonly<{
  load: () => Record<string, string>;
  save: (records: Record<string, string>) => void;
}>;

export const alignmentRecordStore: StatusAlignmentRecordStore = {
  load: loadAlignmentRecords, save: saveAlignmentRecords,
};

export function alignmentTimesKey(times: Readonly<StatusAlignmentTimes>): string {
  return statusAlignmentGroupKey(times);
}

/** Enum corrections invalidate completion without restoring the same group's consumed allowance. */
function alignmentCompletionApplies(record: AlignmentGroupRecord | null,
  times: Readonly<StatusAlignmentTimes>): boolean {
  return Boolean(record?.complete && record.completionStatus && record.completionHeadline &&
    (!times.statusSemantic || times.statusSemantic === "UNKNOWN" || times.statusSemantic === record.completionStatus) &&
    (!times.headlineSemantic || times.headlineSemantic === "UNKNOWN" || times.headlineSemantic === record.completionHeadline));
}

/**
 * `ignoreCompletion`: a held signing (4039) keeps forcing a group that newer evidence completed while the headline
 * shown is still not newer than the one before the signing; only its three attempts end it. SF holds included
 * (4039 review (2026-12-08)); an SF card without a hold keeps HEAD's rule.
 */
export function alignmentAttemptDue(record: AlignmentAttempt | null, times: Readonly<StatusAlignmentTimes>,
  now: number, interval: number, includeWaiting = false, ignoreCompletion = false): boolean {
  // 4039: the group's own progress, kept in the record while another group of its S|H|D owns the slot.
  const group = alignmentGroupRecord(record, alignmentTimesKey(times));
  return !group || !((!ignoreCompletion && alignmentCompletionApplies(group, times)) ||
    group.attempts >= 3 || (!includeWaiting && now - group.lastAttemptAtMs < interval));
}

/**
 * The signing episode a held card belongs to (4039 review (2026-12-08)): its baseline and the time its
 * hold was created. Its fallback counters are kept under it, so a re-signing starts from none.
 */
export function signingEpisode(event: ShipmentNotificationEvent): string {
  return `${Number(event.signingHeadlineAtMs) || 0}|${Number(event.signingHeldAtMs) || 0}`;
}

/** The headline a queued signing waits to pass (4039): its time and text as recorded on the event. */
export function signingBaseline(event: ShipmentNotificationEvent): HeadlineBaseline {
  return { atMs: Number(event.signingHeadlineAtMs) || 0,
    ...(event.signingHeadlineText ? { text: event.signingHeadlineText } : {}) };
}

/**
 * 4039 R2 hold (owner 2026-12-08「建议都采纳」, `四端一起改`:
 * `所有来源的签收卡都先挂起，等轨迹里出现比签收前头条更新的节点再发`). The row's queued signing that still waits: the row
 * shows 已签收, the event recorded the headline shown before the signing, and neither the headline shown now nor any
 * stored package of the row holds a node newer than it by rule N (owner 2026-12-08 22:40「采纳」,
 * `同一时间、排在旧头条前面的也算`: a later time, or the same time listed ahead of the old headline's node in a timeline
 * that holds both; 4039 review (2026-12-08): every stored timeline counts, shown or not), and whose list headline shown
 * now is not newer than B0 (rule a′, 4039 review (2026-12-08): B0 is the headline shown and the status time before,
 * without stored nodes; it skips SF rows and holds stored without B0). On an SF row the existing same-state rule also
 * keeps it waiting while the list has no same-state headline. A right-swipe sign-off (我已取件, forcedCompletedAtMs)
 * holds nothing (4039 review (2026-12-08), after the Pipi round: on iOS such a row follows its existing rule, and its
 * card is not posted at once just because the row cannot be refreshed): its queued signing goes out as HEAD sends it
 * (the replay's forced-complete path), not as a release.
 */
export function pendingSigningHold(state: Readonly<Pick<AppState, "pendingNotifications">>,
  shipment: Shipment): ShipmentNotificationEvent | null {
  if (forcedCompletedAt(shipment) || shipmentPresentationStatus(shipment).semantic !== "COMPLETED") return null;
  const events = (state.pendingNotifications || []).filter(event => event.shipmentId === shipment.identity.id &&
    event.semantic === "COMPLETED" && !event.awaitingCarrier && Number(event.signingHeadlineAtMs) > 0);
  if (!events.length) return null;
  if (isShunFengSourceShipment(shipment) && !shipmentHeadlineMatchesStatus(shipment)) return events[0];
  return events.find(event => !shownHeadlineMovedPast(shipment, signingShownBaseline(event, shipment)) &&
    !signingNewerNodeArrived(shipment, signingBaseline(event))) ?? null;
}

/**
 * 4039 count-after-hold (4039 review (2026-12-08), reading the owner's `3 次真正发出去的强刷` as forced refreshes that
 * started after the hold was created): a forced refresh of the row that dispatched a request (its attempt was reserved at the dispatch
 * boundary) and finished counts toward the row's held signing only if it started after the save that queued the
 * signing. The refresh that delivered the signing started before it and does not count. Call it after the attempt is
 * finished, with the state that refresh left. A hold without its creation time counts every such refresh, as before
 * the rule. Best effort: an unreadable record counts nothing; the group's own allowance still ends the hold.
 */
export function countSigningHoldRefresh(state: Readonly<Pick<AppState, "pendingNotifications" | "shipments">>,
  rowId: string, attempt: AlignmentAttempt, now: number): void {
  const shipment = state.shipments.find(row => row.identity.id === rowId);
  const hold = shipment ? pendingSigningHold(state, shipment) : null;
  if (!hold || !(attempt.lastAttemptAtMs > (Number(hold.signingHeldAtMs) || 0))) return;
  try {
    recordSigningHoldRefresh(rowId, signingEpisode(hold), attempt.lastAttemptAtMs, now);
  } catch { /* best effort */ }
}

/**
 * The signed freeze stops the alignment's forced refresh, except for a row whose signing is held (4039), and a row
 * whose status changed at its unchanged clock while that group still has attempts left (4039 review (2026-12-08): R1
 * does not lift the signed freeze; only status_alignment passes it, at most three times). An unreadable ledger keeps the
 * freeze.
 */
export function signedFreezeBlocksAlignment(state: Readonly<Pick<AppState, "pendingNotifications">>,
  shipment: Shipment, now: number): boolean {
  if (!signedRefreshFrozen(shipment, now) || pendingSigningHold(state, shipment)) return false;
  if (!statusAlignmentTimes(shipment, now)?.statusClockUnknown) return true;
  let records: Record<string, string>;
  try { records = loadAlignmentRecords(); } catch { return true; }
  return !statusAlignmentDue(shipment, now, records, true);
}

export type StatusAlignmentDue = Readonly<{
  times: StatusAlignmentTimes;
  reason: StatusAlignmentReason;
  /** A held signing (4039) is pending, so the freeze and a completed group do not stop this row's attempts. */
  signingHold: boolean;
}>;

/**
 * A row the app-host alignment checks and may still force. Ordinarily: not a demo, cancelled or signed-frozen row, out
 * of step, and its group neither completed nor out of attempts. A signed-frozen row whose status changed at its
 * unchanged clock (4039 R1) stays frozen for every other trigger; only this forced alignment passes the freeze, while
 * that group has attempts left (4039 review (2026-12-08): R1 does not lift the signed freeze). With `signingHold`
 * (4039 review (2026-12-08): a held signing card by itself makes the row due for the forced refresh): the row is due even in step and past the signed
 * freeze, under the same group's three attempts and interval, with the reason `signing_awaits_node` when nothing else
 * made it due. `includeWaiting` also keeps a group whose next attempt waits for the row interval. Whether a source can
 * be asked is the caller's check.
 */
export function statusAlignmentDue(shipment: Shipment, now: number,
  records: Readonly<Record<string, string>>, includeWaiting = false, signingHold = false): StatusAlignmentDue | null {
  if (shipment.timeline.provider === "demo" || shipmentPresentationStatus(shipment).semantic === "CANCELLED") return null;
  const hold = signingHold && !forcedCompletedAt(shipment);
  const times = statusAlignmentTimes(shipment, now);
  const frozen = signedRefreshFrozen(shipment, now);
  const clockPassesFreeze = times?.statusClockUnknown === true;
  if (frozen && !hold && !clockPassesFreeze) return null;
  if (!times) return null;
  const record = parseAlignmentAttempt(records[rowLedgerKey(shipment.identity.id)]);
  const interval = MANUAL_REFRESH_MIN_INTERVAL_MS;
  if ((!frozen || clockPassesFreeze) && statusAlignmentOutOfStep(times) &&
      alignmentAttemptDue(record, times, now, interval, includeWaiting)) {
    return { times, reason: statusAlignmentReason(times), signingHold: hold };
  }
  return hold && alignmentAttemptDue(record, times, now, interval, includeWaiting, true)
    ? { times, reason: "signing_awaits_node", signingHold: true } : null;
}

/** Call only at the provider's dispatch boundary, while holding the row's detail lease. */
export function reserveAlignmentAttempt(rowId: string, times: Readonly<StatusAlignmentTimes>, now: number,
  interval: number, records: StatusAlignmentRecordStore = alignmentRecordStore,
  signingHold = false): AlignmentAttempt {
  const current = records.load(), key = rowLedgerKey(rowId), old = parseAlignmentAttempt(current[key]);
  if (!alignmentAttemptDue(old, times, now, interval, false, signingHold)) {
    throw new Error("Alignment attempt is no longer due");
  }
  // 4039 review (2026-12-08): an R1 group's attempt is also counted in the plain group of its times (alignmentRecordWith).
  const reserved = alignmentRecordWith(old, alignmentTimesKey(times), group => ({
    attempts: (group?.attempts ?? 0) + 1, lastAttemptAtMs: now, complete: false, finished: false }));
  current[key] = JSON.stringify(reserved);
  records.save(current);
  return reserved;
}

/** Capture clocks alone are not newer logistics evidence. */
export function newerAlignmentEvidence(before: Shipment, after: Shipment | undefined): boolean {
  if (!after) return false;
  const packages = (shipment: Shipment) => {
    const slots = [shipment.sourceTimeline, ...shipment.manualTimelines || []]
      .filter((timeline): timeline is NonNullable<typeof timeline> => Boolean(timeline));
    return (slots.length ? slots : [shipment.timeline]).map(timeline => ({ ...timeline,
      tracks: timeline.tracks.filter(track => !isAccountUpdateSummary(track.detail)) }));
  };
  const previous = new Map(packages(before).map(timeline => [timeline.provider, timeline]));
  return packages(after).some(timeline => {
    const old = previous.get(timeline.provider);
    return timelineLatestTrackAt(timeline) > (old ? timelineLatestTrackAt(old) : 0) ||
      (timeline.structuredStatus === true && timeline.semantic !== "UNKNOWN" &&
        (timeline.statusEventAtMs || 0) > (old?.structuredStatus ? old.statusEventAtMs || 0 : 0));
  });
}

export function finishAlignmentAttempt(rowId: string, attempt: AlignmentAttempt, complete: boolean,
  snapshot: StatusAlignmentTimes | null, records: StatusAlignmentRecordStore = alignmentRecordStore): boolean {
  const current = records.load(), key = rowLedgerKey(rowId), reserved = parseAlignmentAttempt(current[key]);
  if (reserved?.times !== attempt.times || reserved.lastAttemptAtMs !== attempt.lastAttemptAtMs ||
      reserved.attempts !== attempt.attempts) return false;
  const finished = <T extends AlignmentGroupRecord>(group: T): T => ({ ...group, finished: true, complete,
    ...(snapshot ? { completionStatus: snapshot.statusSemantic || "UNKNOWN",
      completionHeadline: snapshot.headlineSemantic || "UNKNOWN" } : {}) });
  // 4039 review (2026-12-08): the plain group this R1 attempt was also counted in ends with it, as HEAD's one group
  // did. The other groups of its S|H|D stay as they are.
  const base = alignmentGroupBase(attempt.times);
  const counted = (group: AlignmentGroupRecord) => attempt.times !== base && group.times === base &&
    group.lastAttemptAtMs === attempt.lastAttemptAtMs && !group.finished;
  current[key] = JSON.stringify({ ...finished(attempt),
    ...(attempt.groups ? { groups: attempt.groups.map(group => counted(group) ? finished(group) : group) } : {}) });
  records.save(current);
  return true;
}

function owner(shipment: Shipment): string {
  const id = shipment.identity;
  return JSON.stringify([id.id, id.bindingSource, id.sourceOwner, id.sourceId, id.sourceProvider,
    id.createdAtMs, id.phone, id.manuallyAdded, id.projectedWaybill, id.orderId, shipment.waybillReuseAtMs]);
}

export function alignmentOwnerCurrent(before: AppState, target: Shipment, latest: AppState): boolean {
  const row = latest.shipments.find(item => item.identity.id === target.identity.id);
  const binding = (state: AppState) => state.bindings.filter(item =>
    item.source === target.identity.bindingSource && item.phone === target.identity.phone);
  return Boolean(row && owner(row) === owner(target) &&
    JSON.stringify(binding(before)) === JSON.stringify(binding(latest)));
}

/** Ledger-only projection changes need a real revision; never relax the UI's stale-state guard. */
export function publishAlignmentPresentation(before: AppState, target: Shipment, attempt: AlignmentAttempt,
  now: number, isCurrent: () => boolean = () => true): AppState | null {
  return withSharedFileTransaction(() => {
    const latest = loadState(now);
    const saved = parseAlignmentAttempt(loadAlignmentRecords()[rowLedgerKey(target.identity.id)]);
    if (!isCurrent() || !alignmentOwnerCurrent(before, target, latest) ||
        saved?.times !== attempt.times || saved.lastAttemptAtMs !== attempt.lastAttemptAtMs ||
        saved.attempts !== attempt.attempts || !saved.finished) return null;
    return saveState(latest, now);
  });
}

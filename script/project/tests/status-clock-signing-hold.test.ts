import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import type { Shipment, ShipmentNotificationEvent, StatusSemantic, TimelinePackage, TrackNode } from "../models";
import { memory, NOW } from "./state-storage-mock";
import {
  acknowledgeShipmentNotification, emptyState, loadState, releaseShipmentNotificationSnapshot, saveState,
} from "../services/storage";
import { alignmentTimesKey, finishAlignmentAttempt, reserveAlignmentAttempt } from "../services/status-alignment-state";
import { registerSigningAlignmentSource, replayPendingShipmentNotifications } from "../services/notifications";
import { saveNotificationStatuses } from "../services/notification-preferences";
import { runStatusAlignmentPass } from "../services/status-alignment";
// Loading the refresh chain registers its alignment source check with the notification replay.
import { runShipmentRefreshForTesting, statusAlignmentHasSource } from "../services/sync";
import {
  cainiaoSupplementTimes, selectShipmentTimeline, shipmentHeadlineMatchesStatus, signedRefreshFrozen,
  statusAlignmentOutOfStep, statusAlignmentReason, statusAlignmentTimes, withDetailSelection, withoutStaleStatusClock,
} from "../services/shipment-policy";
import { timelineDisplayDetail } from "../services/status";
import { backgroundSfAlignmentTimes, manualRefreshTasks } from "../services/sync/manual-chain-runner";
import { cainiaoForcedSupplementDue, recordCainiaoSupplementAttempt, refreshHomeAccountShipment } from "../services/sync/cainiao-v5-supplement";
import { canPlanUnobservedCainiaoDetail, canQueryHomeAccount, createSyncRuntimeState, homeAccountQueryEligible } from "../services/sync/shared";
import {
  alignmentGroupBase, alignmentGroupRecord, loadAlignmentRecords, parseAlignmentAttempt, rowLedgerKey,
  signingHoldRefreshes, signingPostedFor, signingUnsentRounds,
} from "../services/row-ledger";
import { pendingSigningHold, signedFreezeBlocksAlignment, statusAlignmentDue } from "../services/status-alignment-state";
import { readDiagnostics, setDiagnosticsEnabled } from "../services/logger";
import { createHmac } from "node:crypto";
import { projectStoredAccountOrders, refreshAllShipments } from "../services/sync";
import { saveOrderProjectionReferences } from "../services/routes";
import { backgroundRefreshOptions } from "../services/background-refresh";
import { saveGatewayToken } from "../services/credentials";
import type { AccountParcelDto } from "../services/account-parser";
import { applyEnhancementMetadata, parcelToShipment } from "../services/account-sync";
import { signingShownBaseline } from "../services/notification-events";
import { signingEpisode } from "../services/status-alignment-state";
import {
  beginGatewayCredentialObservation, recordGatewayCredentialOutcome, removeGatewayToken,
} from "../services/credentials";
import { alignmentClaimLeaseKey } from "../services/row-ledger";
import { attachedShipmentIds } from "../services/waybill-ownership";
import { acquireDurableRefreshLease, durableRefreshLeaseRemainingMs, recordRefreshProviderResult } from "../services/refresh-runtime-state";
import { parseAccountSyncResult } from "../services/account-parser";
import {
  applyAccountShipment, applyTargetedAccountShipment, asAccountDetailObservation, displayWaybill, isShunFengSourceShipment,
  headlineBaselineBefore, shownHeadlineBaselineBefore, storedSignedNode,
} from "../services/shipment-policy";
import { latestTimelineTrackSemantic, shipmentPresentationStatus } from "../services/status";
import { registerProjectionViewportHost, setProjectionSceneActive } from "../services/projection-viewport";
import { commitRefreshState, forceCompleteShipment, visibleShipments } from "../services/storage";

/**
 * 4039 (owner 2026-12-08「建议都采纳」, `四端一起改`): a status that changes while its clock stays counts as out of step,
 * and every source's signing waits for a node newer than the headline shown before it, falling back after three
 * dispatched forced refreshes. All parcels, phones and texts here are synthetic.
 */

const PHONE = "13800000001";
const WAYBILL = "ZT900000007311";
const CLOCK = NOW - 2 * 60 * 60_000;
const OLDER = CLOCK - 6 * 60 * 60_000;
const NEWER = CLOCK + 30 * 60_000;
const HEADLINE = "Synthetic courier is on the way";
const PICKUP = "Synthetic parcel picked up";
const SIGNED = "Synthetic parcel signed at the door";
const actualNow = Date.now;
const scheduled: Array<{ title: string; body: string }> = [];
const text = (at: number) => new Date(at + 8 * 3_600_000).toISOString().slice(0, 19).replace("T", " ");

Object.assign(globalThis, {
  Script: { directory: "/synthetic", name: "Synthetic", createRunSingleURLScheme: () => "synthetic:detail" },
  Data: { ...globalThis.Data, fromFile: () => null },
  Widget: { reloadAll() {} },
  Notification: { schedule: async (event: { title: string; body: string }) => { scheduled.push(event); } },
});

beforeEach(() => {
  memory.clear(); episodes.clear(); Date.now = () => NOW; scheduled.length = 0;
  saveNotificationStatuses(["TRANSIT", "DELIVERY", "COMPLETED"], NOW);
  // A usable Access Key: without one no forced refresh can ask, and a held signing goes out at once (4039 review (2026-12-08)).
  saveGatewayToken("AbCdEfGh_123-456");
});
afterEach(() => { Date.now = actualNow; registerProjectionViewportHost(null); setProjectionSceneActive(true); });

/**
 * Runs `drain` as the foreground app does: its root page is mounted (index.tsx registers the projection viewport host;
 * widget and App Intent hosts mount none).
 */
async function inForegroundApp<T>(drain: () => Promise<T>): Promise<T> {
  registerProjectionViewportHost({ mount: async () => false, unmount: () => {} });
  try {
    return await drain();
  } finally {
    registerProjectionViewportHost(null);
  }
}

/** An untyped node (no structured status of its own), or one carrying a structured status. */
function node(at: number, detail: string, semantic: StatusSemantic | null = null): TrackNode {
  return { timeMs: at, timeText: text(at), detail, statusCode: semantic || "", raw: semantic ? {
    normalizedStatus: { version: 1, scope: "SHIPMENT", semantic, code: semantic, text: semantic,
      priority: 0, eventAtMs: at, structured: true },
  } : {} };
}

function feed(semantic: StatusSemantic, statusAt: number, tracks: TrackNode[]): TimelinePackage {
  return { provider: "interface5", waybill: WAYBILL, courierCode: "ZTO", companyName: "Synthetic carrier",
    semantic, structuredStatus: true, statusEventAtMs: statusAt, successAtMs: NOW, complete: false,
    latestTimeText: tracks[0].timeText, latestDetail: tracks[0].detail, tracks };
}

function row(timeline: TimelinePackage, sourceProvider = "ZhongTong"): Shipment {
  return { identity: { id: `interface5:account:${WAYBILL}`, sourceId: WAYBILL,
    bindingSource: "interface5", sourceOwner: "interface5:parcel", sourceProvider,
    courierCode: "ZTO", rawCourierCode: "ZTO", companyName: "Synthetic carrier", phone: PHONE,
    phoneTail: "0001", manuallyAdded: false, createdAtMs: OLDER - 86_400_000 },
    timeline, sourceTimeline: timeline, manualTimelines: [], updatedAtMs: NOW,
    accountRecord: { waybill: WAYBILL, companyCode: "ZTO", provider: sourceProvider, phone: PHONE },
  };
}

/**
 * The held signing's counters are kept per signing episode (4039 review (2026-12-08)) and cleared when it is released or retired.
 * Reads the row's held signing; once it is gone, reads the episode it last had (so a cleared counter reads 0).
 */
const episodes = new Map<string, string>();
function heldEpisode(id: string): string {
  const event = loadState().pendingNotifications?.find(item => item.shipmentId === id && item.signingHeldAtMs);
  if (event) episodes.set(id, signingEpisode(event));
  return episodes.get(id) ?? "";
}
const unsentRounds = (id: string) => signingUnsentRounds(id, heldEpisode(id));
const holdRefreshes = (id: string) => signingHoldRefreshes(id, heldEpisode(id));

const delivering = () => feed("DELIVERY", CLOCK, [node(CLOCK, HEADLINE), node(OLDER, PICKUP, "PICKED")]);
const signedFeed = () => feed("COMPLETED", CLOCK, [node(CLOCK, HEADLINE), node(OLDER, PICKUP, "PICKED")]);
const signedCards = () => scheduled.filter(card => card.title.endsWith("已签收"));

/** The stored row's source goes back to 派送中 at `backAt` and signs again at the same clock at `againAt`. */
function resign(backAt: number, againAt: number): void {
  for (const [timeline, at] of [[delivering(), backAt], [signedFeed(), againAt]] as const) {
    Date.now = () => at;
    saveState({ ...loadState(), shipments: [{ ...loadState().shipments[0], timeline, sourceTimeline: timeline }] }, at,
      { notifyChanges: true });
  }
}

/** The 4039 shape: a non-SF feed reports 已签收 at the delivery clock, with no new node and an untyped headline. */
function seedSigning(update = feed("COMPLETED", CLOCK, [node(CLOCK, HEADLINE), node(OLDER, PICKUP, "PICKED")]),
  sourceProvider = "ZhongTong") {
  const initial = saveState({ ...emptyState(), shipments: [row(delivering(), sourceProvider)], bindings: [
    { source: "interface5", phone: PHONE, boundAtMs: OLDER - 86_400_000 },
  ] }, NOW);
  const next = saveState({ ...initial, shipments: [{ ...initial.shipments[0], timeline: update,
    sourceTimeline: update }] }, NOW, { notifyChanges: true });
  return next.shipments[0];
}

/** One forced refresh that dispatched and finished; `answer` is what the source returned. */
async function forcedRefresh(at: number, answer?: (current: Shipment) => Shipment) {
  return runStatusAlignmentPass({}, { appHost: () => true, busy: () => false, now: () => at,
    refresh: async (id, beforeQuery) => {
      beforeQuery();
      const state = loadState();
      if (!answer) return { state };
      return { state: saveState({ ...state, shipments: state.shipments.map(shipment =>
        shipment.identity.id === id ? answer(shipment) : shipment) }, at, { notifyChanges: true }) };
    },
  });
}

test("4039: a non-SF signing at the unchanged clock is out of step, keeps its display and stays signed-frozen", () => {
  const signed = seedSigning();
  assert.deepEqual(signed.staleStatusClock, { semantic: "COMPLETED", statusAtMs: CLOCK, headlineAtMs: CLOCK,
    headlineText: HEADLINE });
  assert.equal(signed.timeline.semantic, "COMPLETED");
  assert.equal(signed.timeline.latestDetail, HEADLINE, "no status time is made up and the headline stays");
  const times = statusAlignmentTimes(signed, NOW)!;
  assert.equal(times.statusClockUnknown, true);
  assert.equal(times.statusAtMs, CLOCK, "the stored clock is not replaced");
  assert.equal(statusAlignmentOutOfStep(times), true, "S, H and D agree in time, yet the row is out of step");
  assert.equal(statusAlignmentReason(times), "status_clock_unknown", "the log names the unknown clock (the Bot's reason)");
  assert.equal(signedRefreshFrozen(signed, NOW), true, "R1 does not lift the signed freeze");
  assert.equal(statusAlignmentHasSource(signed), true);
  const event = loadState().pendingNotifications?.[0];
  assert.equal(event?.semantic, "COMPLETED");
  assert.equal(event?.signingHeadlineAtMs, CLOCK, "the obligation remembers the headline shown before signing");
  assert.equal(event?.signingHeadlineText, HEADLINE, "and its text (rule N)");
});

test("4039: the held signing falls back to the current headline after three dispatched forced refreshes", async () => {
  const signed = seedSigning();
  await replayPendingShipmentNotifications();
  assert.equal(scheduled.length, 0, "the signing waits while the alignment can still force this row");
  for (const [index, at] of [NOW, NOW + 30_000, NOW + 60_000].entries()) {
    const result = await forcedRefresh(at);
    assert.equal(result.result, "attempted");
    const attempt = parseAlignmentAttempt(loadAlignmentRecords()[rowLedgerKey(signed.identity.id)])!;
    assert.equal(attempt.attempts, index + 1);
    assert.equal(attempt.finished, true);
    assert.equal(attempt.complete, false);
    assert.match(attempt.times, /\|clock:COMPLETED$/, "the unchanged-clock status is its own group, per status");
    assert.equal(scheduled.length, index < 2 ? 0 : 1, "only the third finished attempt releases it");
  }
  assert.match(scheduled[0].title, /已签收$/);
  assert.equal(scheduled[0].body, HEADLINE, "the fallback sends the headline shown now");
  assert.equal(loadState().pendingNotifications?.length, 0);
  const after = await forcedRefresh(NOW + 90_000);
  assert.equal(after.result, "nothing_due", "the group has used its three attempts");
});

test("4039: a forced refresh bringing a newer node clears the marker and sends that node", async () => {
  const signed = seedSigning();
  await forcedRefresh(NOW, current => {
    const fresh = feed("COMPLETED", CLOCK, [node(NEWER, SIGNED, "COMPLETED"), node(CLOCK, HEADLINE),
      node(OLDER, PICKUP, "PICKED")]);
    return { ...current, timeline: fresh, sourceTimeline: fresh };
  });
  const stored = loadState().shipments[0];
  assert.equal(stored.staleStatusClock, undefined, "a node newer than the old headline drops the marker");
  assert.equal(statusAlignmentTimes(stored, NOW)?.statusClockUnknown, undefined);
  assert.equal(parseAlignmentAttempt(loadAlignmentRecords()[rowLedgerKey(signed.identity.id)])?.complete, true);
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].body, SIGNED);
  assert.equal(loadState().pendingNotifications?.length, 0);
});

test("a signing that brings its own newer node is sent at once, quoting it", async () => {
  seedSigning(feed("COMPLETED", NEWER, [node(NEWER, SIGNED, "COMPLETED"), node(CLOCK, HEADLINE),
    node(OLDER, PICKUP, "PICKED")]));
  assert.equal(loadState().shipments[0].staleStatusClock, undefined);
  await replayPendingShipmentNotifications();
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].body, SIGNED);
});

/**
 * 4039 review (2026-12-08): a 派送中 headline two minutes before a signing with a moved clock would otherwise
 * be quoted at once. The row is in step and signed-frozen, yet the held signing itself makes it due.
 */
const movedClock = () => feed("COMPLETED", CLOCK + 2 * 60_000, [node(CLOCK, HEADLINE), node(OLDER, PICKUP, "PICKED")]);

test("a signing at a moved clock with no newer node is held, forces the row and goes out with the newer node", async () => {
  setDiagnosticsEnabled(true);
  const signed = seedSigning(movedClock());
  assert.equal(signed.staleStatusClock, undefined, "only an unchanged clock is unknown");
  const times = statusAlignmentTimes(signed, NOW)!;
  assert.equal(statusAlignmentOutOfStep(times), false, "S, H and D are within five minutes");
  assert.equal(signedRefreshFrozen(signed, NOW), true, "the ordinary signed freeze would stop every refresh");
  const state = loadState();
  assert.equal(pendingSigningHold(state, signed)?.signingHeadlineAtMs, CLOCK);
  assert.equal(signedFreezeBlocksAlignment(state, signed, NOW), false, "the held signing passes the freeze");
  assert.equal(statusAlignmentDue(signed, NOW, loadAlignmentRecords(), false, true)?.reason, "signing_awaits_node");
  assert.equal(statusAlignmentDue(signed, NOW, loadAlignmentRecords()), null, "without the hold nothing is due");
  await replayPendingShipmentNotifications();
  assert.equal(scheduled.length, 0, "the old 派送中-era headline is not quoted");
  const result = await forcedRefresh(NOW, current => {
    const fresh = feed("COMPLETED", CLOCK + 2 * 60_000, [node(NEWER, SIGNED, "COMPLETED"), node(CLOCK, HEADLINE),
      node(OLDER, PICKUP, "PICKED")]);
    return { ...current, timeline: fresh, sourceTimeline: fresh };
  });
  assert.equal(result.result, "attempted");
  const line = readDiagnostics().find(entry => entry.event === "alignment.completed");
  assert.equal(line?.details.alignmentReason, "signing_awaits_node");
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].body, SIGNED, "the card quotes the node the forced refresh brought");
  assert.equal(loadState().pendingNotifications?.length, 0);
});

test("a held signing at a moved clock goes out with the current headline after three finished attempts", async () => {
  const signed = seedSigning(movedClock());
  for (const [index, at] of [NOW, NOW + 30_000, NOW + 60_000].entries()) {
    const result = await forcedRefresh(at);
    assert.equal(result.result, "attempted");
    const attempt = parseAlignmentAttempt(loadAlignmentRecords()[rowLedgerKey(signed.identity.id)])!;
    assert.equal(attempt.attempts, index + 1);
    assert.doesNotMatch(attempt.times, /clock/, "an in-step row uses its ordinary group");
    assert.equal(scheduled.length, index < 2 ? 0 : 1, "only the third finished attempt releases it");
  }
  assert.equal(scheduled[0].body, HEADLINE, "the fallback sends the headline shown now");
  const after = await forcedRefresh(NOW + 90_000);
  assert.equal(after.result, "nothing_due", "released and in step, the frozen row is left alone again");
});

test("alignment passes that dispatch nothing release the held signing on the third counted one", async () => {
  const signed = seedSigning();
  const unsent = (at: number) => runStatusAlignmentPass({}, { appHost: () => true, busy: () => false,
    now: () => at, refresh: async () => ({ state: loadState() }) });
  for (const [at, rounds, sent] of [[NOW, 1, 0], [NOW + 10_000, 1, 0], [NOW + 30_000, 2, 0], [NOW + 60_000, 3, 1]]) {
    const result = await unsent(at);
    assert.equal(result.result, "nothing_due");
    assert.equal(loadAlignmentRecords()[rowLedgerKey(signed.identity.id)], undefined, "no attempt is used");
    assert.equal(unsentRounds(signed.identity.id), sent ? 0 : rounds,
      "at most one pass counts per row interval, so the app's few-second retries cannot use them up; the released " +
      "signing's counters are cleared (4039 review (2026-12-08))");
    assert.equal(scheduled.length, sent);
    if (!sent) assert.equal(result.retryPending, true, "the held row is still due");
  }
  assert.equal(scheduled[0].body, HEADLINE, "after three unsent passes the card goes out with the current headline");
  assert.equal(loadState().pendingNotifications?.length, 0);
});

test("4039 review (2026-12-08), after the Pipi round: a 我已取件 row's queued signing goes out as the existing iOS rule sends it, held by nothing",
  async () => {
    // On iOS a right-swipe forced-complete row follows its existing rule; its card is not posted at once just because
    // the row cannot be refreshed. HEAD posts the queued card on the drain: so does this.
    const signed = seedSigning(movedClock());
    // A signed row cannot be swiped here; another device's 我已取件 reaches it through the cloud tombstone.
    saveState({ ...loadState(), shipments: [{ ...signed, forcedCompletedAtMs: NOW }] }, NOW);
    assert.equal(loadState().shipments[0].forcedCompletedAtMs, NOW);
    assert.equal(pendingSigningHold(loadState(), loadState().shipments[0]), null);
    await replayPendingShipmentNotifications();
    assert.equal(scheduled.length, 1);
    assert.equal(scheduled[0].body, HEADLINE);
  });

test("the forced refresh of a held, signed-frozen row passes the freeze; without the hold it stops", async () => {
  setDiagnosticsEnabled(true);
  const signed = seedSigning(movedClock());
  const calls: string[] = [];
  const runtime = {
    refreshAccountParcel: async () => { calls.push("v5_query"); return null; },
    refreshCainiaoH5: async () => { calls.push("cn_h5"); return null; },
    projectAccountOrderWithCarrier: async (input: unknown) => { calls.push("jd_h5"); return input; },
    queryManualForSource: async (input: { fallbackOnly?: boolean; pickerOnly?: boolean }) => {
      calls.push(input.fallbackOnly ? "kdniao" : input.pickerOnly ? "v6_query" : "manual");
      return { shipment: null, pending: null, routeUrl: "" };
    },
    refreshWebTimeline: async () => { calls.push("k100_h5"); return null; },
  };
  const alignment = { trigger: "status_alignment" as const, forceManualRefresh: true, includeKdniaoFallback: true,
    forceAccountOrderProjection: true, deadlineAtMs: NOW + 30_000 };
  const lease = { isCurrent: () => true, deadlineAtMs: NOW + 30_000 };
  const held = await runShipmentRefreshForTesting(signed.identity.id, lease, alignment, runtime as never);
  assert.notEqual(held.skipReason, "signed_frozen");
  assert.ok(calls.length > 0, "a source was asked for the held signing");
  acknowledgeShipmentNotification(loadState().pendingNotifications![0].id, NOW);
  assert.equal(loadState().pendingNotifications?.length, 0);
  calls.length = 0;
  const unheld = await runShipmentRefreshForTesting(signed.identity.id, lease, alignment, runtime as never);
  assert.equal(unheld.skipReason, "signed_frozen");
  assert.deepEqual(calls, []);
});

test("a row whose source cannot be asked releases its held signing", async () => {
  seedSigning();
  // As for a row whose binding or route no longer lets the alignment ask anything.
  registerSigningAlignmentSource(() => false);
  try {
    await replayPendingShipmentNotifications();
  } finally {
    registerSigningAlignmentSource(statusAlignmentHasSource);
  }
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].body, HEADLINE);
});

test("a non-signing change at an unchanged clock is forced but notifies at once", async () => {
  const initial = saveState({ ...emptyState(), shipments: [row(feed("TRANSIT", CLOCK,
    [node(CLOCK, HEADLINE), node(OLDER, PICKUP, "PICKED")]))], bindings: [
    { source: "interface5", phone: PHONE, boundAtMs: OLDER - 86_400_000 },
  ] }, NOW);
  saveState({ ...initial, shipments: [{ ...initial.shipments[0], timeline: delivering(),
    sourceTimeline: delivering() }] }, NOW, { notifyChanges: true });
  const stored = loadState().shipments[0];
  assert.equal(stored.staleStatusClock?.semantic, "DELIVERY");
  assert.equal(statusAlignmentOutOfStep(statusAlignmentTimes(stored, NOW)!), true);
  assert.equal(loadState().pendingNotifications?.[0].signingHeadlineAtMs, undefined);
  await replayPendingShipmentNotifications();
  assert.equal(scheduled.length, 1);
  assert.match(scheduled[0].title, /派送中$/);
});

/** Parity rule (4039 review (2026-12-08), all four clients): R1 needs the same status clock, > 0 on both sides. */
function seedChange(before: TimelinePackage, after: TimelinePackage): Shipment {
  const initial = saveState({ ...emptyState(), shipments: [row(before)], bindings: [
    { source: "interface5", phone: PHONE, boundAtMs: OLDER - 86_400_000 },
  ] }, NOW);
  return saveState({ ...initial, shipments: [{ ...initial.shipments[0], timeline: after, sourceTimeline: after }] },
    NOW, { notifyChanges: true }).shipments[0];
}

test("a status without a time (0 → 0) or one that lost it (T → 0) is not R1, and its signing is still held", async () => {
  const tracks = () => [node(CLOCK, HEADLINE), node(OLDER, PICKUP, "PICKED")];
  for (const [label, beforeAt] of [["0 → 0", 0], ["T → 0", CLOCK]] as const) {
    memory.clear(); scheduled.length = 0;
    saveNotificationStatuses(["TRANSIT", "DELIVERY", "COMPLETED"], NOW);
    saveGatewayToken("AbCdEfGh_123-456");
    const signed = seedChange(feed("DELIVERY", beforeAt, tracks()), feed("COMPLETED", 0, tracks()));
    assert.equal(signed.staleStatusClock, undefined, `${label}: no unchanged-clock marker`);
    assert.equal(statusAlignmentTimes(signed, NOW)?.statusClockUnknown, undefined, `${label}: the clock is not unknown`);
    assert.equal(loadState().pendingNotifications?.[0]?.signingHeadlineAtMs, CLOCK, `${label}: R2 still records it`);
    await replayPendingShipmentNotifications();
    assert.equal(scheduled.length, 0, `${label}: the signing waits for a newer node`);
    assert.ok(pendingSigningHold(loadState(), loadState().shipments[0]), `${label}: held by R2`);
  }
  memory.clear();
  const transit = seedChange(feed("TRANSIT", 0, tracks()), feed("DELIVERY", 0, tracks()));
  assert.equal(transit.staleStatusClock, undefined, "a non-signing change without a time is not R1 either");
});

test("the marker survives a rebuilt row and goes once the clock moves", () => {
  seedSigning();
  const stored = loadState().shipments[0];
  const { staleStatusClock: _omitted, ...rebuilt } = stored;
  saveState({ ...loadState(), shipments: [rebuilt] }, NOW);
  assert.deepEqual(loadState().shipments[0].staleStatusClock, stored.staleStatusClock,
    "a writer that rebuilds the row from its source keeps the stored marker");
  const moved = feed("COMPLETED", CLOCK + 60_000, [node(CLOCK, HEADLINE), node(OLDER, PICKUP, "PICKED")]);
  saveState({ ...loadState(), shipments: [{ ...loadState().shipments[0], timeline: moved, sourceTimeline: moved }] }, NOW);
  assert.equal(loadState().shipments[0].staleStatusClock, undefined);
  assert.equal(selectShipmentTimeline(loadState().shipments[0]).latestDetail, HEADLINE);
});

/** An SF row whose source package is coarse and whose detailed history comes from a native page. */
function sfSigningAtUnchangedClock(shownText?: string): Shipment {
  const sfWaybill = "SF900000007311";
  const pack = (provider: string, semantic: StatusSemantic, tracks: TrackNode[]): TimelinePackage => ({
    provider, waybill: sfWaybill, courierCode: "SF", companyName: "Synthetic carrier", semantic,
    structuredStatus: true, statusEventAtMs: CLOCK, successAtMs: NOW, complete: false,
    latestTimeText: tracks[0].timeText, latestDetail: shownText ?? tracks[0].detail, tracks });
  const build = (semantic: StatusSemantic): Shipment => {
    const source = pack("interface5", semantic, [node(CLOCK, "Synthetic coarse update")]);
    const manual = pack("k100_h5", semantic, [node(CLOCK, HEADLINE), node(OLDER, PICKUP, "PICKED")]);
    return { identity: { id: `interface5:account:${sfWaybill}`, sourceId: sfWaybill, bindingSource: "interface5",
      sourceOwner: "interface5:parcel", sourceProvider: "ShunFeng", courierCode: "SF", rawCourierCode: "SF",
      companyName: "Synthetic carrier", phone: PHONE, phoneTail: "0001", manuallyAdded: false,
      createdAtMs: OLDER - 86_400_000 },
      timeline: manual, sourceTimeline: source, manualTimelines: [manual], updatedAtMs: NOW,
      accountRecord: { waybill: sfWaybill, companyCode: "SF", provider: "ShunFeng", phone: PHONE } };
  };
  const initial = saveState({ ...emptyState(), shipments: [build("DELIVERY")], bindings: [
    { source: "interface5", phone: PHONE, boundAtMs: OLDER - 86_400_000 },
  ] }, NOW);
  const signedRow = build("COMPLETED");
  saveState({ ...initial, shipments: [{ ...initial.shipments[0], timeline: signedRow.timeline,
    sourceTimeline: signedRow.sourceTimeline, manualTimelines: signedRow.manualTimelines }] }, NOW, { notifyChanges: true });
  return loadState().shipments[0];
}

test("an SF signing at an unchanged clock whose headline already matches gets no background request", () => {
  const stored = sfSigningAtUnchangedClock();
  assert.equal(stored.staleStatusClock?.semantic, "COMPLETED");
  assert.equal(shipmentHeadlineMatchesStatus(stored), true,
    "the old untyped headline still reads as the same state within five minutes");
  const { staleStatusClock: _marker, ...unmarked } = stored;
  assert.equal(backgroundSfAlignmentTimes(unmarked, NOW), null, "without the marker the row was left alone");
  assert.equal(backgroundSfAlignmentTimes(stored, NOW), null,
    "the marker does not widen the Online-only background repair: widget and App Intent rounds ask nothing new");
  const tasks = manualRefreshTasks(loadState(), "interface5", NOW, new Set(), false, false, new Set(), undefined, true);
  assert.equal(tasks.some(task => task.backgroundAlignment), false);
});

test("an SF signing at an unchanged clock that is otherwise in step gets no background request either", () => {
  const stored = sfSigningAtUnchangedClock("Synthetic summary that is no node");
  assert.equal(shipmentHeadlineMatchesStatus(stored), false, "the shown headline is no node of the row");
  assert.equal(signedRefreshFrozen(stored, NOW), false);
  const { staleStatusClock: _marker, ...unmarked } = stored;
  assert.equal(backgroundSfAlignmentTimes(unmarked, NOW), null, "in step without the marker, as before it");
  assert.equal(backgroundSfAlignmentTimes(stored, NOW), null, "the unknown clock alone opens no background request");
  assert.equal(statusAlignmentDue(stored, NOW, loadAlignmentRecords())?.reason, "status_clock_unknown",
    "the app's foreground alignment still forces it");
});

/** The same stubbed sources as the freeze test above; every call is recorded. */
function recordingRuntime(calls: string[]) {
  return {
    refreshAccountParcel: async () => { calls.push("v5_query"); return null; },
    refreshCainiaoH5: async () => { calls.push("cn_h5"); return null; },
    projectAccountOrderWithCarrier: async (input: unknown) => { calls.push("jd_h5"); return input; },
    queryManualForSource: async (input: { fallbackOnly?: boolean; pickerOnly?: boolean }) => {
      calls.push(input.fallbackOnly ? "kdniao" : input.pickerOnly ? "v6_query" : "manual");
      return { shipment: null, pending: null, routeUrl: "" };
    },
    refreshWebTimeline: async () => { calls.push("k100_h5"); return null; },
  } as never;
}

test("the Cainiao supplement and the alignment count one unchanged-clock group, so neither resets the other", () => {
  const signed = seedSigning(undefined, "CaiNiao");
  const times = statusAlignmentTimes(signed, NOW)!;
  const supplement = cainiaoSupplementTimes(signed, NOW)!;
  assert.equal(supplement.timesKey, alignmentTimesKey(times), "both writers use one ledger group");
  assert.match(supplement.timesKey, /\|clock:COMPLETED$/);
  const id = signed.identity.id;
  let at = NOW;
  for (const expected of [1, 2, 3]) {
    const due = statusAlignmentDue(loadState().shipments[0], at, loadAlignmentRecords(), false, true);
    assert.ok(due, `attempt ${expected} is due`);
    assert.equal(reserveAlignmentAttempt(id, due.times, at, 30_000, undefined, due.signingHold).attempts, expected);
    const forced = cainiaoForcedSupplementDue(loadState().shipments[0], false, at);
    assert.equal(forced.forced, false, "the supplement sees the alignment's attempt in the same group");
    if (forced.forced) recordCainiaoSupplementAttempt(id, forced.timesKey, forced.statusSemantic, at + 1, false);
    at += 31_000;
  }
  assert.equal(statusAlignmentDue(loadState().shipments[0], at, loadAlignmentRecords(), false, true), null,
    "the group's three attempts are used and stay used");
});

test("a Cainiao supplement recorded first is the unchanged-clock group's first attempt for the alignment too", () => {
  const signed = seedSigning(undefined, "CaiNiao");
  const forced = cainiaoForcedSupplementDue(signed, false, NOW);
  assert.equal(forced.forced, true);
  recordCainiaoSupplementAttempt(signed.identity.id, forced.timesKey, forced.statusSemantic, NOW, false);
  const due = statusAlignmentDue(loadState().shipments[0], NOW + 31_000, loadAlignmentRecords(), false, true)!;
  assert.equal(reserveAlignmentAttempt(signed.identity.id, due.times, NOW + 31_000, 30_000, undefined, true).attempts, 2);
  assert.equal(cainiaoForcedSupplementDue(loadState().shipments[0], false, NOW + 31_000).forced, false);
});

test("R1 keeps the signed freeze for detail open, Home follow-up and the supplement; only the alignment passes it", async () => {
  const signed = seedSigning(undefined, "CaiNiao");
  acknowledgeShipmentNotification(loadState().pendingNotifications![0].id, NOW);
  const id = signed.identity.id;
  assert.equal(signedRefreshFrozen(signed, NOW), true);
  assert.equal(statusAlignmentTimes(signed, NOW)?.statusClockUnknown, true);
  const calls: string[] = [];
  const lease = { isCurrent: () => true, deadlineAtMs: NOW + 30_000 };
  const opened = await runShipmentRefreshForTesting(id, lease,
    { trigger: "detail_open", deadlineAtMs: NOW + 30_000 }, recordingRuntime(calls));
  assert.equal(opened.skipReason, "signed_frozen", "opening the detail page asks nothing");
  const stored = loadState().shipments[0];
  assert.equal(homeAccountQueryEligible(stored, true), true, "only the freeze stops the Home follow-up");
  assert.equal(canQueryHomeAccount(stored, true, NOW), false);
  assert.equal(canPlanUnobservedCainiaoDetail(stored, NOW), false);
  assert.deepEqual(manualRefreshTasks(loadState(), "interface5", NOW, new Set(), false, true, new Set([id])), []);
  const supplement = await refreshHomeAccountShipment(createSyncRuntimeState(), loadState(), "interface5",
    "synthetic-flow", (() => undefined) as never, { id, lastAttemptAtMs: 0, accountDetail: true,
      backgroundAlignment: false, cainiaoFollowup: true, cainiaoListUpdated: true } as never,
    NOW + 30_000, new AbortController().signal, (async () => { calls.push("v5_query"); return null; }) as never);
  assert.equal(supplement.attempted, 0, "the Cainiao supplement stays frozen");
  assert.deepEqual(calls, []);
  const alignment = { trigger: "status_alignment" as const, forceManualRefresh: true, includeKdniaoFallback: true,
    forceAccountOrderProjection: true, deadlineAtMs: NOW + 30_000 };
  const first = await runShipmentRefreshForTesting(id, lease, alignment, recordingRuntime(calls));
  assert.notEqual(first.skipReason, "signed_frozen", "the forced alignment passes the freeze while attempts are left");
  assert.ok(calls.length > 0);
  for (const [index, at] of [NOW, NOW + 30_000, NOW + 60_000].entries()) {
    assert.equal((await forcedRefresh(at)).result, "attempted");
    assert.equal(parseAlignmentAttempt(loadAlignmentRecords()[rowLedgerKey(id)])?.attempts, index + 1);
  }
  assert.equal((await forcedRefresh(NOW + 90_000)).result, "nothing_due", "at most three forced refreshes");
  calls.length = 0;
  const spent = await runShipmentRefreshForTesting(id, lease, alignment, recordingRuntime(calls));
  assert.equal(spent.skipReason, "signed_frozen", "with the group's attempts used the freeze holds for it too");
  assert.deepEqual(calls, []);
});

/**
 * Rule N (owner 2026-12-08 22:40「采纳」, `同一时间、排在旧头条前面的也算`): what counts as a node newer than the headline
 * shown before signing.
 */
const sameMinute = (tracks: TrackNode[], latest = tracks[0]): TimelinePackage => ({
  ...feed("COMPLETED", CLOCK, tracks), latestTimeText: latest.timeText, latestDetail: latest.detail });

test("rule N: a same-time signing node listed ahead of the old headline releases the hold and is quoted", async () => {
  seedSigning();
  await replayPendingShipmentNotifications();
  assert.equal(scheduled.length, 0);
  await forcedRefresh(NOW, current => {
    const fresh = sameMinute([node(CLOCK, SIGNED, "COMPLETED"), node(CLOCK, HEADLINE), node(OLDER, PICKUP, "PICKED")]);
    return { ...current, timeline: fresh, sourceTimeline: fresh };
  });
  assert.equal(loadState().shipments[0].staleStatusClock, undefined, "the same test lets the marker lapse");
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].body, SIGNED);
  assert.equal(loadState().pendingNotifications?.length, 0);
});

/** A same-time node with no structured status of its own: only rule N can make it news (R2 a needs a signed type). */
const LEFT = "Synthetic parcel left at the door";

test("rule N: a same-time node listed behind the old headline does not release, even shown as the headline", async () => {
  seedSigning();
  await forcedRefresh(NOW, current => {
    const tracks = [node(CLOCK, HEADLINE), node(CLOCK, LEFT), node(OLDER, PICKUP, "PICKED")];
    const fresh = sameMinute(tracks, tracks[1]);
    return { ...current, timeline: fresh, sourceTimeline: fresh };
  });
  const stored = loadState().shipments[0];
  assert.equal(stored.staleStatusClock?.headlineText, HEADLINE, "the marker stays");
  assert.ok(pendingSigningHold(loadState(), stored), "the signing still waits");
  assert.equal(scheduled.length, 0);
});

test("rule N: a reworded same-time node only in another timeline does not release", async () => {
  seedSigning();
  await forcedRefresh(NOW, current => {
    const other: TimelinePackage = { ...sameMinute([node(CLOCK, LEFT), node(OLDER, PICKUP, "PICKED")]),
      provider: "k100_h5" };
    return { ...current, manualTimelines: [other] };
  });
  const stored = loadState().shipments[0];
  assert.ok(pendingSigningHold(loadState(), stored), "no timeline holds both the old headline and the reworded node");
  assert.ok(stored.staleStatusClock, "the marker stays");
  assert.equal(scheduled.length, 0);
});

test("R2 a: a stored node typed 已签收 releases at once and is quoted, even at the old time behind the headline", async () => {
  seedSigning();
  await replayPendingShipmentNotifications();
  assert.equal(scheduled.length, 0);
  await forcedRefresh(NOW, current => {
    const tracks = [node(CLOCK, HEADLINE), node(CLOCK, SIGNED, "COMPLETED"), node(OLDER, PICKUP, "PICKED")];
    const fresh = sameMinute(tracks);
    return { ...current, timeline: fresh, sourceTimeline: fresh };
  });
  assert.equal(scheduled.length, 1, "no newer node is needed: the node proves the signing");
  assert.equal(scheduled[0].body, SIGNED);
  assert.equal(loadState().pendingNotifications?.length, 0);
  assert.equal(selectShipmentTimeline(loadState().shipments[0]).latestDetail, HEADLINE, "the list keeps its headline");
});

/**
 * 4039 review (2026-12-08), reading the owner's `等轨迹里出现比签收前头条更新的节点再发`: every stored timeline counts,
 * shown or not; the card quotes that node and the list keeps its headline.
 */
const detailOnly = (tracks: TrackNode[]): TimelinePackage => ({ ...feed("COMPLETED", CLOCK, tracks), provider: "v6_query" });

test("a signed node stored only in a package the list does not show releases the hold and is quoted", async () => {
  seedSigning();
  const later = "Synthetic courier left a note";
  const result = await forcedRefresh(NOW, current => ({ ...current, manualTimelines: [detailOnly([
    node(NEWER + 5 * 60_000, later), node(NEWER, SIGNED, "COMPLETED"), node(CLOCK, HEADLINE),
    node(OLDER, PICKUP, "PICKED")])] }));
  assert.equal(result.result, "attempted");
  const stored = loadState().shipments[0];
  assert.equal(selectShipmentTimeline(stored).latestDetail, HEADLINE, "the list still shows its headline");
  assert.equal(stored.staleStatusClock, undefined, "the marker reads the same stored nodes");
  assert.equal(scheduled.length, 1);
  assert.match(scheduled[0].title, /已签收$/);
  assert.equal(scheduled[0].body, SIGNED, "the card prefers the node whose own status is signed over a later one");
  assert.equal(loadState().pendingNotifications?.length, 0);
});

test("an untyped newer node stored elsewhere releases the hold and is the node the card quotes", async () => {
  seedSigning();
  const locker = "Synthetic parcel placed in the pickup locker";
  await forcedRefresh(NOW, current => ({ ...current, manualTimelines: [detailOnly([
    node(NEWER, locker), node(CLOCK, HEADLINE), node(OLDER, PICKUP, "PICKED")])] }));
  assert.equal(selectShipmentTimeline(loadState().shipments[0]).latestDetail, HEADLINE);
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].body, locker);
});

test("R2: a released card is stored with its event, so a failed post later sends the same quote", async () => {
  setDiagnosticsEnabled(true);
  seedSigning();
  const locker = "Synthetic parcel placed in the pickup locker";
  const host = globalThis.Notification as unknown as { schedule: (event: unknown) => Promise<void> };
  const schedule = host.schedule;
  host.schedule = async () => { throw new Error("Synthetic notification host failure"); };
  try {
    await forcedRefresh(NOW, current => ({ ...current, manualTimelines: [detailOnly([
      node(NEWER, locker), node(CLOCK, HEADLINE), node(OLDER, PICKUP, "PICKED")])] }));
  } finally {
    host.schedule = schedule;
  }
  assert.equal(scheduled.length, 0, "the post failed");
  const stored = loadState().pendingNotifications?.[0];
  assert.equal(stored?.signingReleased, true, "the release was stored before the post");
  assert.equal(stored?.body, locker);
  assert.equal(stored?.signingHeadlineAtMs, undefined);
  // The package that held the newer node is gone before the next drain (a source replaced its timeline).
  saveState({ ...loadState(), shipments: [{ ...loadState().shipments[0], manualTimelines: [] }] }, NOW);
  assert.equal(selectShipmentTimeline(loadState().shipments[0]).latestDetail, HEADLINE);
  await replayPendingShipmentNotifications();
  assert.equal(scheduled.length, 1, "it is not held again");
  assert.match(scheduled[0].title, /已签收$/);
  assert.equal(scheduled[0].body, locker, "the card decided on, quote included");
  assert.equal(loadState().pendingNotifications?.length, 0);
});

/** Background fallback (owner 2026-12-08 22:40「采纳」, `后台按 3 轮兜底`): background rounds count as unsent rounds. */
test("three background drains 30 s apart release a held signing with the current headline and ask nothing", async () => {
  const signed = seedSigning();
  const requests: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string) => { requests.push(String(url)); throw new Error("no request expected"); }) as never;
  try {
    await replayPendingShipmentNotifications();
    assert.equal(unsentRounds(signed.identity.id), 0, "an app drain is not a background round");
    for (const [at, rounds, sent] of [[NOW, 1, 0], [NOW + 10_000, 1, 0], [NOW + 30_000, 2, 0], [NOW + 60_000, 3, 1]]) {
      Date.now = () => at;
      await replayPendingShipmentNotifications(undefined, { backgroundRoundStartedAtMs: at });
      assert.equal(unsentRounds(signed.identity.id), sent ? 0 : rounds, "one round per 30 seconds; cleared once released");
      assert.equal(scheduled.length, sent);
    }
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(scheduled[0].body, HEADLINE, "the third counted round sends the headline shown now");
  assert.deepEqual(requests, [], "no source or fetch is called");
  assert.equal(loadAlignmentRecords()[rowLedgerKey(signed.identity.id)], undefined, "no forced attempt is used");
});

test("widget and App Intent refresh rounds count for the held signing and ask no source for it", async () => {
  Object.assign(Crypto, {
    hmacSHA256: (value: string, key: string) => ({
      toHexString: () => createHmac("sha256", key).update(value).digest("hex") }),
    generateSymmetricKey: () => ({ toHexString: () => "0123456789abcdef0123456789abcdef" }),
  });
  const signed = seedSigning();
  saveGatewayToken("AbCdEfGh_123-456");
  const requests: string[] = [];
  const realFetch = globalThis.fetch;
  // The round's own list read fails, so nothing but the round's ordinary requests is made.
  globalThis.fetch = (async (url: string) => {
    requests.push(new URL(url).pathname);
    return { ok: false, status: 503, text: async () => "Synthetic unavailable" };
  }) as never;
  try {
    for (const [at, rounds, sent] of [[NOW, 1, 0], [NOW + 30_000, 2, 0], [NOW + 60_000, 3, 1]]) {
      Date.now = () => at;
      await refreshAllShipments(undefined, backgroundRefreshOptions(15_000));
      assert.equal(unsentRounds(signed.identity.id), sent ? 0 : rounds, "cleared once released");
      assert.equal(scheduled.length, sent);
    }
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(scheduled[0].body, HEADLINE);
  assert.deepEqual([...new Set(requests)].sort(), ["/api/cloud-records/pdd-shipments", "/api/express/accounts/sync"],
    "only each round's ordinary list reads; no source is asked for the held row");
});

test("an ordinary background sync that brings a newer node releases the held signing before the third round", async () => {
  const signed = seedSigning();
  await replayPendingShipmentNotifications(undefined, { backgroundRoundStartedAtMs: NOW });
  assert.equal(unsentRounds(signed.identity.id), 1);
  assert.equal(scheduled.length, 0);
  Date.now = () => NOW + 30_000;
  const synced = feed("COMPLETED", CLOCK, [node(NEWER, SIGNED, "COMPLETED"), node(CLOCK, HEADLINE),
    node(OLDER, PICKUP, "PICKED")]);
  saveState({ ...loadState(), shipments: [{ ...loadState().shipments[0], timeline: synced, sourceTimeline: synced }] },
    NOW + 30_000, { notifyChanges: true });
  await replayPendingShipmentNotifications(undefined, { backgroundRoundStartedAtMs: NOW + 30_000 });
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].body, SIGNED, "the card quotes the node the sync brought");
  assert.equal(unsentRounds(signed.identity.id), 0, "a released signing's counters are cleared (4039 review (2026-12-08))");
});

test("an unreadable shared ledger releases a held signing instead of stopping the drain", async () => {
  setDiagnosticsEnabled(true);
  seedSigning();
  memory.set("pipi_deliveries_row_ledger_v1", "{ synthetic corrupt ledger");
  await replayPendingShipmentNotifications();
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].body, HEADLINE, "the card goes out with the current headline");
  assert.equal(loadState().pendingNotifications?.length, 0);
  const line = readDiagnostics().find(entry => entry.event === "notification.replay.failed");
  assert.equal(line?.details.stage, "signing_hold");
  assert.equal(line?.details.result, "hold_released");
});

/**
 * 4039 review (2026-12-08): an SF account row 派送中 at T whose source package is coarse and whose k100_h5
 * detail package holds a node typed 派送中 at T; the ledger holds a finished attempt of the T|T|T group; then the source
 * reports 已签收 at T, so R1 marks the row and its group becomes T|T|T|clock:COMPLETED. Synthetic waybill and texts.
 */
const SF_WAYBILL = "SF900000007312";
const SF_COARSE = "Synthetic network update";

function sfPackage(provider: string, semantic: StatusSemantic, tracks: TrackNode[]): TimelinePackage {
  return { provider, waybill: SF_WAYBILL, courierCode: "SF", companyName: "Synthetic carrier", semantic,
    structuredStatus: true, statusEventAtMs: CLOCK, successAtMs: NOW, complete: false,
    latestTimeText: tracks[0].timeText, latestDetail: tracks[0].detail, tracks };
}

function sfCoarseRow(sourceSemantic: StatusSemantic, coarseAt = CLOCK, statusAt = CLOCK,
  coarseText = SF_COARSE): Shipment {
  const source = { ...sfPackage("interface5", sourceSemantic, [node(coarseAt, coarseText)]), statusEventAtMs: statusAt };
  const detail = sfPackage("k100_h5", "DELIVERY", [node(CLOCK, HEADLINE, "DELIVERY"), node(OLDER, PICKUP, "PICKED")]);
  const base: Shipment = { identity: { id: `interface5:account:${SF_WAYBILL}`, sourceId: SF_WAYBILL,
    bindingSource: "interface5", sourceOwner: "interface5:parcel", sourceProvider: "ShunFeng", courierCode: "SF",
    rawCourierCode: "SF", companyName: "Synthetic carrier", phone: PHONE, phoneTail: "7312", manuallyAdded: false,
    createdAtMs: OLDER - 86_400_000 },
    timeline: source, sourceTimeline: source, manualTimelines: [detail], updatedAtMs: NOW,
    accountRecord: { waybill: SF_WAYBILL, companyCode: "SF", provider: "ShunFeng", phone: PHONE } };
  // As the account writer does: the row's status follows its source, then the shared selection picks the headline.
  return { ...base, timeline: selectShipmentTimeline(base) };
}

function seedSfCoarseSigning(finishedAttempt = true): Shipment {
  const initial = saveState({ ...emptyState(), shipments: [sfCoarseRow("DELIVERY")], bindings: [
    { source: "interface5", phone: PHONE, boundAtMs: OLDER - 86_400_000 },
  ] }, NOW);
  const delivering = initial.shipments[0];
  if (finishedAttempt) {
    const times = statusAlignmentTimes(delivering, NOW)!;
    assert.equal(alignmentTimesKey(times), `${CLOCK}|${CLOCK}|${CLOCK}`);
    const attempt = reserveAlignmentAttempt(delivering.identity.id, times, NOW - 60_000, 30_000);
    assert.equal(finishAlignmentAttempt(delivering.identity.id, attempt, false, null), true);
  }
  const signed = sfCoarseRow("COMPLETED");
  saveState({ ...initial, shipments: [{ ...delivering, timeline: signed.timeline, sourceTimeline: signed.sourceTimeline,
    manualTimelines: signed.manualTimelines }] }, NOW, { notifyChanges: true });
  const stored = loadState().shipments[0];
  assert.equal(stored.staleStatusClock?.semantic, "COMPLETED", "R1 marks the signing at the unchanged clock");
  assert.equal(loadState().pendingNotifications?.[0]?.signingHeadlineAtMs, CLOCK);
  return stored;
}

/** The card a release sends: the row's current presentation (nothing newer arrived to quote). */
const currentBody = () => timelineDisplayDetail(selectShipmentTimeline(loadState().shipments[0])).trim();

test("4039 SF (fix B): the marker leaves an SF row's coarse-fallback headline as it was for the list and widgets", () => {
  const stored = seedSfCoarseSigning();
  const times = statusAlignmentTimes(stored, NOW)!;
  assert.equal(times.statusClockUnknown, true);
  assert.equal(times.needsNonCoarse, true, "only the coarse source package reports 已签收");
  assert.equal(alignmentTimesKey(times), `${CLOCK}|${CLOCK}|${CLOCK}|clock:COMPLETED`,
    "the marked group has no finished attempt of its own");
  const unmarked = withoutStaleStatusClock(stored);
  assert.equal(shipmentHeadlineMatchesStatus(unmarked), true, "without the marker the T|T|T attempt opens the fallback");
  assert.equal(shipmentHeadlineMatchesStatus(stored), true, "with it, a finished attempt of either group counts");
  assert.deepEqual(selectShipmentTimeline(stored), selectShipmentTimeline(unmarked));
  assert.equal(selectShipmentTimeline(stored).latestDetail, SF_COARSE, "the coarse same-state node, as before");
  assert.deepEqual(withDetailSelection(stored, NOW).timeline, withDetailSelection(unmarked, NOW).timeline);
  assert.equal(backgroundSfAlignmentTimes(stored, NOW), null, "and the marker opens no background request");
  assert.ok(pendingSigningHold(loadState(), stored), "no node newer than the old headline: the card is held");
  assert.equal(signingShownBaseline(loadState().pendingNotifications![0], stored), null,
    "a′ does not apply to an SF row: its hold keeps the SF rules");
});

test("4039 SF (fix A): three background drains 30 s apart release the held SF signing, asking nothing", async () => {
  const stored = seedSfCoarseSigning();
  const requests: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string) => { requests.push(String(url)); throw new Error("no request expected"); }) as never;
  try {
    for (const [at, rounds, sent] of [[NOW, 1, 0], [NOW + 10_000, 1, 0], [NOW + 30_000, 2, 0], [NOW + 60_000, 3, 1]]) {
      Date.now = () => at;
      await replayPendingShipmentNotifications(undefined, { backgroundRoundStartedAtMs: at });
      assert.equal(unsentRounds(stored.identity.id), sent ? 0 : rounds,
        "one round per 30 seconds, SF included; cleared once released");
      assert.equal(scheduled.length, sent);
    }
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.match(scheduled[0].title, /已签收$/);
  assert.equal(scheduled[0].body, SF_COARSE, "the third counted round sends the current presentation");
  assert.equal(loadState().pendingNotifications?.length, 0);
  assert.deepEqual(requests, []);
});

test("4039 SF (fix A): an SF signing missing its same-state headline keeps waiting for it; its rounds still count", async () => {
  setDiagnosticsEnabled(true);
  const stored = seedSfCoarseSigning(false);
  assert.equal(shipmentHeadlineMatchesStatus(stored), false, "no finished attempt: the SF same-state rule holds it");
  for (const [at, rounds] of [[NOW, 1], [NOW + 30_000, 2], [NOW + 60_000, 3], [NOW + 90_000, 3]]) {
    Date.now = () => at;
    await replayPendingShipmentNotifications(undefined, { backgroundRoundStartedAtMs: at });
    assert.equal(unsentRounds(stored.identity.id), rounds);
    assert.equal(scheduled.length, 0, "the existing SF rule stays: no old 派送中 text under a signed title");
  }
  const deferred = readDiagnostics().filter(entry => entry.event === "notification.replay.deferred");
  assert.deepEqual([...new Set(deferred.map(entry => entry.details.result))], ["awaiting_status_alignment"]);
  // The SF repair finishes an attempt (here of the marked group), which opens the coarse same-state fallback as before.
  const times = statusAlignmentTimes(loadState().shipments[0], NOW + 90_000)!;
  const attempt = reserveAlignmentAttempt(stored.identity.id, times, NOW + 90_000, 30_000);
  assert.equal(finishAlignmentAttempt(stored.identity.id, attempt, false, null), true);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(shipmentHeadlineMatchesStatus(loadState().shipments[0]), true);
  Date.now = () => NOW + 91_000;
  await replayPendingShipmentNotifications();
  assert.equal(scheduled.length, 1, "the three rounds already counted: it waits no longer than another source");
  assert.equal(scheduled[0].body, SF_COARSE, "with the current presentation");
  assert.equal(loadState().pendingNotifications?.length, 0);
});

test("4039 SF (fix A): widget and App Intent refresh rounds release the held SF signing and ask no source for it", async () => {
  Object.assign(Crypto, {
    hmacSHA256: (value: string, key: string) => ({
      toHexString: () => createHmac("sha256", key).update(value).digest("hex") }),
    generateSymmetricKey: () => ({ toHexString: () => "0123456789abcdef0123456789abcdef" }),
  });
  const stored = seedSfCoarseSigning();
  saveGatewayToken("AbCdEfGh_123-456");
  const requests: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string) => {
    requests.push(new URL(url).pathname);
    return { ok: false, status: 503, text: async () => "Synthetic unavailable" };
  }) as never;
  try {
    for (const [at, rounds, sent] of [[NOW, 1, 0], [NOW + 30_000, 2, 0], [NOW + 60_000, 3, 1]]) {
      Date.now = () => at;
      await refreshAllShipments(undefined, backgroundRefreshOptions(15_000));
      assert.equal(unsentRounds(stored.identity.id), sent ? 0 : rounds, "cleared once released");
      assert.equal(scheduled.length, sent);
    }
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(scheduled[0].body, SF_COARSE);
  assert.deepEqual([...new Set(requests)].sort(), ["/api/cloud-records/pdd-shipments", "/api/express/accounts/sync"],
    "only each round's ordinary list reads");
});

test("4039 SF: an unreadable shared ledger releases an SF signing with the current headline; the drain completes", async () => {
  setDiagnosticsEnabled(true);
  seedSfCoarseSigning();
  memory.set("pipi_deliveries_row_ledger_v1", "{ synthetic corrupt ledger");
  // Let the ledger's same-turn read cache lapse, so every read of the drain sees the corrupt ledger.
  await new Promise(resolve => setTimeout(resolve, 0));
  await replayPendingShipmentNotifications();
  assert.equal(scheduled.length, 1);
  assert.match(scheduled[0].title, /已签收$/);
  assert.equal(scheduled[0].body, currentBody(), "the current presentation");
  assert.equal(loadState().pendingNotifications?.length, 0);
  const failed = readDiagnostics().find(entry => entry.event === "notification.replay.failed");
  assert.equal(failed?.details.stage, "signing_hold");
  assert.equal(failed?.details.result, "hold_released");
  const completed = readDiagnostics().find(entry => entry.event === "notification.replay.completed");
  assert.equal(completed?.details.result, "completed", "the drain is not aborted");
});

/**
 * BASE (4039 review (2026-12-08)): B is the latest of the headline shown, the status time and the newest
 * node of any stored package before the change, with that node's text. A node the row already held is not news.
 */
const AWAY = "Synthetic courier is 500 m away";

function seedSigningWithStoredDetail(detail: TimelinePackage): Shipment {
  const initial = saveState({ ...emptyState(), shipments: [{ ...row(delivering()), manualTimelines: [detail] }],
    bindings: [{ source: "interface5", phone: PHONE, boundAtMs: OLDER - 86_400_000 }] }, NOW);
  assert.equal(selectShipmentTimeline(initial.shipments[0]).latestDetail, HEADLINE, "the list showed its own headline");
  const update = feed("COMPLETED", CLOCK, [node(CLOCK, HEADLINE), node(OLDER, PICKUP, "PICKED")]);
  return saveState({ ...initial, shipments: [{ ...initial.shipments[0], timeline: update, sourceTimeline: update }] },
    NOW, { notifyChanges: true }).shipments[0];
}

test("BASE: a newer untyped 派送中 node the row already held in a v6_query package keeps the card held", async () => {
  const signed = seedSigningWithStoredDetail({ ...feed("DELIVERY", CLOCK, [node(NEWER, AWAY), node(CLOCK, HEADLINE),
    node(OLDER, PICKUP, "PICKED")]), provider: "v6_query" });
  const event = loadState().pendingNotifications![0];
  assert.equal(event.signingHeadlineAtMs, NEWER, "B is the newest node the row held, not the headline shown");
  assert.equal(event.signingHeadlineText, AWAY);
  assert.deepEqual(signed.staleStatusClock, { semantic: "COMPLETED", statusAtMs: CLOCK, headlineAtMs: NEWER,
    headlineText: AWAY }, "the R1 marker uses the same B");
  assert.equal(statusAlignmentTimes(signed, NOW)?.statusClockUnknown, true, "and the same test: the old node is no news");
  await replayPendingShipmentNotifications();
  assert.equal(scheduled.length, 0, "the 派送中 node the row already had is not quoted as news");
  assert.ok(pendingSigningHold(loadState(), loadState().shipments[0]));
});

test("BASE: a node typed 已签收 that the row already held releases the card at once and is quoted", async () => {
  seedSigningWithStoredDetail({ ...feed("DELIVERY", CLOCK, [node(NEWER, SIGNED, "COMPLETED"), node(CLOCK, HEADLINE),
    node(OLDER, PICKUP, "PICKED")]), provider: "v6_query" });
  const event = loadState().pendingNotifications![0];
  assert.equal(event.signingHeadlineAtMs, NEWER);
  assert.equal(event.signingHeadlineText, SIGNED);
  await replayPendingShipmentNotifications();
  assert.equal(scheduled.length, 1, "R2 a: a stored signed node proves the signing, old or new");
  assert.equal(scheduled[0].body, SIGNED);
  assert.equal(selectShipmentTimeline(loadState().shipments[0]).latestDetail, HEADLINE, "the list keeps its headline");
});

/**
 * Count-after-hold (4039 review (2026-12-08)): the owner's `3 次真正发出去的强刷` counts forced refreshes that dispatched,
 * finished and started after the hold was created; the refresh that delivered the signing does not count. Here the forced refresh
 * of a lagging 派送中 row brings the signing a second after it started; later the source moves the status clock without
 * a node, which gives the row a fresh alignment group.
 */
const lagging = () => feed("DELIVERY", CLOCK, [node(OLDER, PICKUP)]);

async function forcedRefreshSavedAt(at: number, savedAt: number, answer?: (current: Shipment) => Shipment) {
  return runStatusAlignmentPass({}, { appHost: () => true, busy: () => false, now: () => at,
    refresh: async (id, beforeQuery) => {
      beforeQuery();
      const state = loadState();
      if (!answer) return { state };
      return { state: saveState({ ...state, shipments: state.shipments.map(shipment =>
        shipment.identity.id === id ? answer(shipment) : shipment) }, savedAt, { notifyChanges: true }) };
    },
  });
}

test("count-after-hold: the forced refresh that delivered the signing does not count; three later ones release it", async () => {
  saveState({ ...emptyState(), shipments: [row(lagging())], bindings: [
    { source: "interface5", phone: PHONE, boundAtMs: OLDER - 86_400_000 },
  ] }, NOW);
  const id = loadState().shipments[0].identity.id;
  assert.equal(statusAlignmentDue(loadState().shipments[0], NOW, loadAlignmentRecords())?.reason, "status_ahead");
  const signing = (clock: number) => (current: Shipment) => {
    const fresh = feed("COMPLETED", clock, [node(OLDER, PICKUP)]);
    return { ...current, timeline: fresh, sourceTimeline: fresh };
  };
  assert.equal((await forcedRefreshSavedAt(NOW, NOW + 1_000, signing(CLOCK))).result, "attempted");
  const event = loadState().pendingNotifications![0];
  assert.equal(event.semantic, "COMPLETED");
  assert.equal(event.signingHeldAtMs, NOW + 1_000, "the hold is created by the save that queued the signing");
  assert.equal(event.signingHeadlineAtMs, CLOCK);
  assert.equal(parseAlignmentAttempt(loadAlignmentRecords()[rowLedgerKey(id)])?.attempts, 1);
  assert.equal(holdRefreshes(id), 0, "the delivering refresh started before the hold");
  assert.equal(scheduled.length, 0);
  // 1st and 2nd counted refreshes; the source then moves the status clock without a node (the marker lapses).
  await forcedRefreshSavedAt(NOW + 31_000, NOW + 32_000);
  assert.equal(holdRefreshes(id), 1);
  await forcedRefreshSavedAt(NOW + 62_000, NOW + 63_000, signing(CLOCK + 60_000));
  assert.equal(holdRefreshes(id), 2);
  const moved = loadState().shipments[0];
  assert.equal(moved.staleStatusClock, undefined, "the clock moved, so the row has a fresh group");
  assert.ok(pendingSigningHold(loadState(), moved), "no node newer than the old headline: still held");
  assert.equal(scheduled.length, 0, "two refreshes since the hold are not three (the delivering one is not counted)");
  assert.equal((await forcedRefreshSavedAt(NOW + 93_000, NOW + 94_000)).result, "attempted");
  assert.equal(parseAlignmentAttempt(loadAlignmentRecords()[rowLedgerKey(id)])?.attempts, 1,
    "the fresh group alone would allow two more");
  assert.equal(scheduled.length, 1, "the third refresh since the hold releases it");
  assert.equal(holdRefreshes(id), 0, "and its counters are cleared with it (4039 review (2026-12-08))");
  assert.equal(scheduled[0].body, PICKUP, "with the current headline");
  assert.equal(loadState().pendingNotifications?.length, 0);
});

/**
 * Rule a′ (4039 review (2026-12-08); it keeps the owner's 2026-09-24 JD rule that the 转为已签收 card's body matches the
 * list headline; the iOS twin of the scenario in jd-completed-stale-headline.test.ts): the list showed 派送中 while a union page already
 * held an untyped 已送达 node later than it; the list turns 已签收 and the JD display rule shows that node. B (with stored
 * nodes) is that node, so b) alone would hold the card; B0 (headline shown and status time only) is the old 派送中, and
 * the headline shown now is newer than it, so the card goes out at once quoting the list headline. Synthetic order,
 * waybill and texts.
 */
const JD_ORDER = "3999999100007313";
const JD_WAYBILL = "JD9990000007313";
const JD_DELIVERING_AT = CLOCK;
const JD_SIGNED_AT = CLOCK + 90 * 60_000 + 23_000;
const JD_COMPLETED_AT = JD_SIGNED_AT + 4_000;
const JD_DELIVERING = "您的订单正在派送中，请您准备签收（合成测试数据）";
const JD_SIGNED = "您的订单已送达至【合成测试地址】。感谢您在京东购物，欢迎再次光临。";
const JD_REVIEW = `您的订单${JD_ORDER}已完成，感谢您对京东的支持，欢迎再次光临。期待您对本次购物进行评价。`;
const JD_H5: readonly [number, string][] = [
  [JD_SIGNED_AT, JD_SIGNED], [JD_DELIVERING_AT, JD_DELIVERING], [OLDER, "您的订单已由京东快递揽收"],
];

function jdRow(feedTracks: readonly [number, string][], semantic: "DELIVERY" | "COMPLETED", statusAt: number): Shipment {
  const tracks: TrackNode[] = JD_H5.map(([at, detail]) => ({ timeText: text(at), timeMs: at, detail, statusCode: "",
    raw: { _pipiStatusSource: "jingdong_h5" } }));
  const stateText = semantic === "COMPLETED" ? "已完成" : "派送中";
  const code = semantic === "COMPLETED" ? "107" : "105";
  const parcel = {
    source: "interface5", ownerId: JD_ORDER, orderId: JD_ORDER, accountOrder: true, waybill: JD_WAYBILL,
    courierCode: "JD", rawCourierCode: "JDKD", companyName: "京东快递", sourceProvider: "JingDong",
    sourceStateCode: code, sourceStateText: stateText, semantic, normalizedStatusScope: "ORDER",
    normalizedStatusSemantic: semantic, normalizedStatusText: stateText,
    normalizedStatus: { version: 1, scope: "ORDER", semantic, code, text: stateText, priority: 0, eventAtMs: statusAt,
      structured: true },
    receiverPhone: PHONE, senderPhone: "", latestTimeText: text(feedTracks[0]![0]), latestDetail: feedTracks[0]![1],
    routeUrl: "", projectionUrl: "",
    tracks: feedTracks.map(([at, detail]) => ({ timeText: text(at), detail, statusCode: "" })),
    projectionTimeline: { provider: "jd_h5", waybill: JD_WAYBILL, courierCode: "JD", companyName: "京东快递",
      semantic: "UNKNOWN", structuredStatus: false, complete: true, tracks,
      latestTimeText: tracks[0]!.timeText, latestDetail: tracks[0]!.detail, successAtMs: JD_COMPLETED_AT + 3_000 },
  } as AccountParcelDto;
  return parcelToShipment(parcel, [PHONE], NOW)!;
}

function seedJdSigning(): void {
  const initial = saveState({ ...emptyState(),
    shipments: [jdRow([[JD_DELIVERING_AT, JD_DELIVERING], [OLDER, "您的订单已由京东快递揽收"]], "DELIVERY",
      JD_DELIVERING_AT)],
    bindings: [{ source: "interface5", phone: PHONE, boundAtMs: OLDER - 86_400_000 }] }, NOW);
  const delivering = initial.shipments[0];
  assert.equal(selectShipmentTimeline(delivering).latestDetail, JD_DELIVERING, "in transit the feed keeps the headline");
  assert.ok(delivering.manualTimelines?.some(timeline => timeline.provider === "jd_h5" &&
    timeline.tracks.some(track => track.detail === JD_SIGNED)), "the union page already holds the untyped 已送达");
  const signed = jdRow([[JD_COMPLETED_AT, JD_REVIEW], [JD_DELIVERING_AT, JD_DELIVERING]], "COMPLETED", JD_COMPLETED_AT);
  saveState({ ...initial, shipments: [{ ...signed, identity: delivering.identity }] }, NOW, { notifyChanges: true });
}

test("a′: the list headline the JD display rule moved past B0 releases the signing at once and is quoted", async () => {
  seedJdSigning();
  const event = loadState().pendingNotifications![0];
  assert.equal(event.semantic, "COMPLETED");
  assert.equal(event.signingHeadlineAtMs, JD_SIGNED_AT, "B includes the union-page node the row already held");
  assert.equal(event.signingHeadlineText, JD_SIGNED);
  assert.equal(event.signingShownAtMs, JD_DELIVERING_AT, "B0 is the headline shown before, without stored nodes");
  assert.equal(event.signingShownText, JD_DELIVERING);
  const shipment = loadState().shipments[0];
  const shown = selectShipmentTimeline(shipment);
  assert.equal(shown.semantic, "COMPLETED");
  assert.equal(shown.latestDetail, JD_SIGNED, "the JD display rule shows the union page's 已送达");
  assert.equal(pendingSigningHold(loadState(), shipment), null, "a′ releases it although b) alone would hold it");
  await replayPendingShipmentNotifications();
  assert.equal(scheduled.length, 1, "at once: no forced refresh and no fallback round");
  assert.match(scheduled[0].title, /已签收$/);
  assert.equal(scheduled[0].body, timelineDisplayDetail(shown).trim(), "the body is the list headline");
  assert.ok(scheduled[0].body.includes("合成测试地址"));
  assert.equal(loadState().pendingNotifications?.length, 0);
});

test("a′: a hold stored without B0 (queued before rule a′) skips a′ and stays held under b)", () => {
  seedJdSigning();
  const state = loadState(), shipment = state.shipments[0];
  const { signingShownAtMs: _at, signingShownText: _text, ...withoutB0 } = state.pendingNotifications![0];
  assert.equal(signingShownBaseline(withoutB0, shipment), null);
  assert.equal(pendingSigningHold({ pendingNotifications: [withoutB0] }, shipment), withoutB0,
    "the node shown is no newer than B, so only b) or the fallback releases it");
  assert.equal(pendingSigningHold(state, shipment), null, "with B0 stored, a′ releases it");
});

/**
 * 4039 review (2026-12-08). Every case below fails without its fix. All parcels, phones and texts are synthetic.
 */
const BINDINGS = [{ source: "interface5" as const, phone: PHONE, boundAtMs: OLDER - 86_400_000 }];

/** A node typed only by its own raw event code (the K100 / KDNiao style), with no Worker projection. */
function codedNode(at: number, detail: string, code: string): TrackNode {
  return { timeMs: at, timeText: text(at), detail, statusCode: code, raw: { statusCode: code } };
}

test("4039 review (2026-12-08): B and B0 come from the row the round's earlier checkpoint stored, not the round's first snapshot",
  async () => {
    const initial = saveState({ ...emptyState(), shipments: [row(delivering())], bindings: BINDINGS }, NOW);
    // One refresh round: its context still holds the rows as they were when the round began.
    const context = { previousById: new Map(initial.shipments.map(shipment => [shipment.identity.id, shipment])),
      batchId: "synthetic-round" };
    // Checkpoint 1: the list brings a newer untyped 派送中-era node; the status does not change.
    const withAway = feed("DELIVERY", NEWER, [node(NEWER, AWAY), node(CLOCK, HEADLINE), node(OLDER, PICKUP, "PICKED")]);
    const first = saveState({ ...initial, shipments: [{ ...initial.shipments[0], timeline: withAway,
      sourceTimeline: withAway }] }, NOW, { notifyChanges: true, context });
    assert.equal(selectShipmentTimeline(first.shipments[0]).latestDetail, AWAY, "the list shows it before the signing");
    // Checkpoint 2 of the same round: 已签收 at the unchanged clock, no new node.
    const signed = feed("COMPLETED", NEWER, [node(NEWER, AWAY), node(CLOCK, HEADLINE), node(OLDER, PICKUP, "PICKED")]);
    const second = saveState({ ...first, shipments: [{ ...first.shipments[0], timeline: signed, sourceTimeline: signed }] },
      NOW, { notifyChanges: true, context });
    const event = second.pendingNotifications!.find(item => item.semantic === "COMPLETED")!;
    assert.equal(event.signingHeadlineAtMs, NEWER, "B is the node the earlier checkpoint stored");
    assert.equal(event.signingHeadlineText, AWAY);
    assert.equal(event.signingShownAtMs, NEWER, "B0 too: the headline that checkpoint showed");
    assert.equal(event.signingShownText, AWAY);
    assert.equal(second.shipments[0].staleStatusClock?.headlineAtMs, NEWER, "R1 and R2 read the same previous row");
    await replayPendingShipmentNotifications();
    assert.equal(scheduled.length, 0, "no 已签收 card quoting the 派送中-era node the row already showed");
    assert.ok(pendingSigningHold(loadState(), loadState().shipments[0]));
  });

test("4039 review (2026-12-08): a round's earlier event for a row the app has since signed keeps the app's hold; one card, sent at once",
  async () => {
    setDiagnosticsEnabled(true);
    const initial = saveState({ ...emptyState(), shipments: [row(feed("TRANSIT", OLDER, [node(OLDER, PICKUP, "PICKED")]))],
      bindings: BINDINGS }, NOW - 120_000);
    const id = initial.shipments[0].identity.id;
    const context = { previousById: new Map(initial.shipments.map(shipment => [shipment.identity.id, shipment])),
      batchId: "synthetic-round" };
    // The round's first checkpoint queues 派送中 (not a signing).
    const first = saveState({ ...initial, shipments: [{ ...initial.shipments[0], timeline: delivering(),
      sourceTimeline: delivering() }] }, NOW - 90_000, { notifyChanges: true, context });
    assert.deepEqual(first.pendingNotifications!.map(event => event.semantic), ["DELIVERY"]);
    // Meanwhile the app stores the signing with its own newer node: its hold's baseline is the 派送中 headline.
    const signed = feed("COMPLETED", NEWER, [node(NEWER, SIGNED), node(CLOCK, HEADLINE), node(OLDER, PICKUP, "PICKED")]);
    const app = loadState();
    saveState({ ...app, shipments: [{ ...app.shipments[0], timeline: signed, sourceTimeline: signed }] }, NOW - 30_000,
      { notifyChanges: true });
    const appHold = loadState().pendingNotifications!.find(event => event.semantic === "COMPLETED")!;
    assert.equal(appHold.signingHeadlineAtMs, CLOCK, "the app's hold waits only for a node newer than 派送中");
    // The round's next checkpoint writes the same signed row.
    const latest = loadState();
    saveState({ ...latest, shipments: [{ ...latest.shipments[0], timeline: signed, sourceTimeline: signed }] }, NOW,
      { notifyChanges: true, context });
    const queued = loadState().pendingNotifications!.filter(event => event.shipmentId === id);
    assert.deepEqual(queued.map(event => [event.id, event.signingHeadlineAtMs]), [[appHold.id, CLOCK]],
      "the app's hold stays the row's one signing card, with its baseline");
    assert.ok(readDiagnostics().some(entry => entry.details?.skipReason === "signing_queued"),
      "the round's event that gave way is logged");
    await replayPendingShipmentNotifications();
    assert.deepEqual(scheduled.map(card => card.body), [SIGNED], "sent at once, quoting the newer node");
    for (let round = 1; round <= 3; round++) {
      Date.now = () => NOW + round * 31_000;
      await replayPendingShipmentNotifications(undefined, { backgroundRoundStartedAtMs: NOW + round * 31_000 });
    }
    assert.equal(scheduled.length, 1, "and never a second time");
    assert.deepEqual(loadState().pendingNotifications, []);
  });

test("4039 review (2026-12-08): each save stores the row's raw list reading; the next save compares against it instead of selecting again",
  () => {
    // A save whose raw inputs differ by an older node's text only: the list status reads the same.
    const signedWith = (pickup: string) => feed("COMPLETED", CLOCK, [node(CLOCK, HEADLINE), node(OLDER, pickup, "PICKED")]);
    const initial = saveState({ ...emptyState(), shipments: [row(signedWith(PICKUP))], bindings: BINDINGS }, NOW);
    const save = (pickup: string, reading?: Shipment["rawListStatus"]) => {
      const current = loadState();
      const shipment = { ...current.shipments[0], timeline: signedWith(pickup), sourceTimeline: signedWith(pickup),
        ...(reading ? { rawListStatus: reading } : {}) };
      return saveState({ ...current, shipments: [shipment] }, NOW).shipments[0];
    };
    // Changed raw inputs: the row is read once and its reading stored with them.
    const refetched = save(`${PICKUP} (1)`);
    assert.equal(initial.shipments[0].staleStatusClock, undefined);
    const reading = refetched.rawListStatus!;
    assert.deepEqual({ semantic: reading.semantic, statusAtMs: reading.statusAtMs }, { semantic: "COMPLETED", statusAtMs: CLOCK });
    assert.equal(typeof reading.inputs, "string");
    assert.equal(save(`${PICKUP} (1)`).rawListStatus?.inputs, reading.inputs, "unchanged inputs keep the reading");
    // A reading that claims other inputs is never used: the stored one stays.
    assert.equal(save(`${PICKUP} (1)`, { ...reading, inputs: "other", semantic: "DELIVERY" }).rawListStatus?.semantic,
      "COMPLETED");
    // The previous side is the reading stored with the row (here one taken from these very inputs that says 派送中):
    // the next change at the same clock compares against it, so it is not selected again.
    assert.equal(save(`${PICKUP} (1)`, { ...reading, semantic: "DELIVERY" }).rawListStatus?.semantic, "DELIVERY");
    const next = save(`${PICKUP} (2)`);
    assert.equal(next.staleStatusClock?.semantic, "COMPLETED", "compared against the stored 派送中, not a fresh reading");
    assert.equal(next.rawListStatus?.semantic, "COMPLETED");
    assert.notEqual(next.rawListStatus?.inputs, reading.inputs);
  });

test("4039 review (2026-12-08): a stored node typed 已签收 only by its raw event code proves the signing (rule a) and is quoted",
  async () => {
    const signedByCode = codedNode(NEWER, SIGNED, "3");
    assert.equal(latestTimelineTrackSemantic([signedByCode]), "COMPLETED", "the client's per-node reader types it");
    assert.equal(signedByCode.raw?.normalizedStatus, undefined, "it has no Worker projection");
    seedSigningWithStoredDetail({ ...feed("DELIVERY", CLOCK, [signedByCode, node(CLOCK, HEADLINE),
      node(OLDER, PICKUP, "PICKED")]), provider: "v6_query" });
    assert.equal(pendingSigningHold(loadState(), loadState().shipments[0]), null, "rule a releases it");
    await replayPendingShipmentNotifications();
    assert.equal(scheduled.length, 1, "at once, with no fallback round");
    assert.equal(scheduled[0].body, SIGNED, "the quote is the node the reader types 已签收");
  });

test("4039 review (2026-12-08): the background SF repair keeps HEAD's plain group budget; neither R1 nor a foreground attempt of the marked group restarts it",
  () => {
    const initial = saveState({ ...emptyState(), shipments: [sfCoarseRow("DELIVERY", CLOCK - 30 * 60_000)],
      bindings: BINDINGS }, NOW);
    const signed = sfCoarseRow("COMPLETED", CLOCK - 30 * 60_000);
    saveState({ ...initial, shipments: [{ ...initial.shipments[0], timeline: signed.timeline,
      sourceTimeline: signed.sourceTimeline, manualTimelines: signed.manualTimelines }] }, NOW, { notifyChanges: true });
    const stored = loadState().shipments[0];
    const id = stored.identity.id;
    assert.equal(stored.staleStatusClock?.semantic, "COMPLETED");
    const plain = statusAlignmentTimes(withoutStaleStatusClock(stored), NOW)!;
    const marked = statusAlignmentTimes(stored, NOW)!;
    assert.notEqual(alignmentTimesKey(marked), alignmentTimesKey(plain));
    // Two attempts of HEAD's plain group were used before; then the foreground alignment used one of the marked group.
    for (const at of [NOW - 150_000, NOW - 120_000]) {
      assert.equal(finishAlignmentAttempt(id, reserveAlignmentAttempt(id, plain, at, 30_000), false, null), true);
    }
    assert.equal(finishAlignmentAttempt(id, reserveAlignmentAttempt(id, marked, NOW - 60_000, 30_000), false, null), true);
    const counted: number[] = [];
    for (const at of [NOW, NOW + 31_000, NOW + 62_000]) {
      const times = backgroundSfAlignmentTimes(loadState().shipments[0], at);
      if (!times) { counted.push(0); continue; }
      assert.equal(alignmentTimesKey(times), alignmentTimesKey(plain), "the background decides with HEAD's plain key");
      const attempt = reserveAlignmentAttempt(id, times, at, 30_000);
      assert.equal(finishAlignmentAttempt(id, attempt, false, null), true);
      counted.push(attempt.attempts);
    }
    // HEAD's foreground used its one group three times (2 + 1), so no background request is left.
    assert.deepEqual(counted, [0, 0, 0], "no background request, exactly as HEAD allows");
  });

/** The R1-marked SF signing of the 4039 review (2026-12-08): its coarse node is older than the clock, no same-state headline. */
function seedMarkedSfSigning(): Shipment {
  const initial = saveState({ ...emptyState(), shipments: [sfCoarseRow("DELIVERY", CLOCK - 30 * 60_000)],
    bindings: BINDINGS }, NOW);
  const signed = sfCoarseRow("COMPLETED", CLOCK - 30 * 60_000);
  saveState({ ...initial, shipments: [{ ...initial.shipments[0], timeline: signed.timeline,
    sourceTimeline: signed.sourceTimeline, manualTimelines: signed.manualTimelines }] }, NOW, { notifyChanges: true });
  const stored = loadState().shipments[0];
  assert.equal(stored.staleStatusClock?.semantic, "COMPLETED");
  assert.equal(signedRefreshFrozen(stored, NOW), false);
  return stored;
}

/** The attempts four widget or App Intent rounds 31 s apart reserve for the SF repair (0: no request). */
function backgroundSfRequests(id: string, from: number): number[] {
  const used: number[] = [];
  for (let round = 0; round < 4; round++) {
    const at = from + round * 31_000;
    const times = backgroundSfAlignmentTimes(loadState().shipments[0], at);
    if (!times) { used.push(0); continue; }
    const attempt = reserveAlignmentAttempt(id, times, at, 30_000);
    assert.equal(finishAlignmentAttempt(id, attempt, false, null), true);
    used.push(attempt.attempts);
  }
  return used;
}

test("4039 review (2026-12-08): three foreground attempts of the R1 group leave the background SF repair no request, as on HEAD",
  () => {
    const stored = seedMarkedSfSigning();
    const id = stored.identity.id;
    const held = Boolean(pendingSigningHold(loadState(), stored));
    const keys: string[] = [];
    for (const at of [NOW - 200_000, NOW - 169_000, NOW - 138_000]) {
      const due = statusAlignmentDue(loadState().shipments[0], at, loadAlignmentRecords(), false, held);
      assert.ok(due, "the app forces the marked row");
      keys.push(alignmentTimesKey(due.times).split(String(CLOCK)).join("C"));
      assert.equal(finishAlignmentAttempt(id, reserveAlignmentAttempt(id, due.times, at, 30_000, undefined, held),
        false, null), true);
    }
    assert.deepEqual(keys, Array(3).fill("C|C|C|clock:COMPLETED"), "the app used the R1 group three times");
    assert.equal(statusAlignmentDue(loadState().shipments[0], NOW, loadAlignmentRecords(), false, held), null,
      "the R1 group's own three attempts are used");
    assert.deepEqual(backgroundSfRequests(id, NOW), [0, 0, 0, 0],
      "HEAD's foreground used the shared group of these times three times, so widgets and App Intents ask nothing");
  });

test("4039 review (2026-12-08): a finished R1 attempt that brought news closes the shared group for the background, as on HEAD",
  () => {
    const stored = seedMarkedSfSigning();
    const id = stored.identity.id;
    const marked = statusAlignmentTimes(stored, NOW)!;
    const attempt = reserveAlignmentAttempt(id, marked, NOW - 60_000, 30_000, undefined, true);
    // The refresh brought newer evidence (complete); the row's times read the same afterwards.
    assert.equal(finishAlignmentAttempt(id, attempt, true, marked), true);
    assert.deepEqual(backgroundSfRequests(id, NOW), [0, 0, 0, 0], "HEAD's completed group asks nothing more");
  });

test("4039 review (2026-12-08): a second R1 group at the same times keeps the shared total; the background gets only what is left",
  () => {
    const stored = seedMarkedSfSigning();
    const id = stored.identity.id;
    const plain = statusAlignmentTimes(withoutStaleStatusClock(stored), NOW)!;
    const marked = statusAlignmentTimes(stored, NOW)!;
    const otherStatus = { ...marked, statusSemantic: "DELIVERY" as const };
    assert.notEqual(alignmentTimesKey(otherStatus), alignmentTimesKey(marked));
    for (const [at, times] of [[NOW - 150_000, plain], [NOW - 110_000, marked], [NOW - 70_000, otherStatus]] as const) {
      assert.equal(finishAlignmentAttempt(id, reserveAlignmentAttempt(id, times, at, 30_000), false, null), true);
    }
    assert.deepEqual(backgroundSfRequests(id, NOW), [0, 0, 0, 0], "one background and two foreground attempts: none left");
  });

test("4039 review (2026-12-08): a Cainiao supplement the app records for the R1 group is HEAD's forced supplement for widget rounds too",
  () => {
    const signed = seedSigning(undefined, "CaiNiao");
    const plainRow = () => withoutStaleStatusClock(loadState().shipments[0]);
    assert.equal(cainiaoForcedSupplementDue(plainRow(), false, NOW).forced, true, "nothing forced yet");
    const forced = cainiaoForcedSupplementDue(signed, false, NOW);
    assert.equal(forced.forced, true);
    assert.match(forced.timesKey, /\|clock:COMPLETED$/);
    recordCainiaoSupplementAttempt(signed.identity.id, forced.timesKey, forced.statusSemantic, NOW, false);
    assert.equal(cainiaoForcedSupplementDue(plainRow(), false, NOW + 31_000).forced, false,
      "a widget round reads HEAD's plain group, which the app's supplement already used");
  });

/** The Cainiao list record a synthetic account sync returns (stateNum 104 运输中, 105 派送中). */
const CN_WAYBILL = "SYNTHSTO0007314";
const CN_GENERIC = "快递状态已更新，点击查看>>";
function cnRecord(stateNum: number, details: { time: string; desc: string }[]) {
  return { mailNo: CN_WAYBILL, provider: "CaiNiao", cpCode: "STO", name: "Synthetic carrier", phone: PHONE, stateNum,
    details };
}

/** A Cainiao row in step at 运输中 (list status, headline and detail at CLOCK), as an earlier supplement left it. */
function seedAlignedCainiao(): Shipment {
  Object.assign(Crypto, {
    hmacSHA256: (value: string, key: string) => ({
      toHexString: () => createHmac("sha256", key).update(value).digest("hex") }),
    generateSymmetricKey: () => ({ toHexString: () => "0123456789abcdef0123456789abcdef" }),
  });
  const seededAt = NOW - 60_000;
  const list = parseAccountSyncResult("interface5", { code: 0, data: { expressList: [
    cnRecord(104, [{ time: text(CLOCK), desc: CN_GENERIC }])] } }).parcels[0];
  let seeded = applyAccountShipment(undefined, parcelToShipment(list, [PHONE], seededAt)!, seededAt);
  const detail = parseAccountSyncResult("interface5", { code: 0, data: { expressList: [cnRecord(104, [
    { time: text(CLOCK), desc: "Synthetic hub dispatch" }, { time: text(OLDER), desc: PICKUP }])] } }).parcels[0];
  seeded = applyTargetedAccountShipment(seeded,
    asAccountDetailObservation(seeded, parcelToShipment(detail, [PHONE], seededAt)!), seededAt);
  saveState({ ...emptyState(), shipments: [seeded], bindings: BINDINGS, feedSlotRebuiltAtMs: OLDER }, seededAt);
  const stored = loadState().shipments[0];
  assert.equal(shipmentPresentationStatus(stored).semantic, "TRANSIT");
  assert.equal(stored.timeline.latestDetail, "Synthetic hub dispatch");
  return stored;
}

test("4039 review (2026-12-08): a widget round whose list succeeds makes exactly HEAD's requests for a Cainiao row the list moved at an unchanged clock",
  async () => {
    const seeded = seedAlignedCainiao();
    const id = seeded.identity.id;
    // HEAD's plain group already had its forced refresh (finished without news) ...
    const plain = statusAlignmentTimes(seeded, NOW)!;
    assert.equal(finishAlignmentAttempt(id, reserveAlignmentAttempt(id, plain, NOW - 50_000, 30_000), false, null), true);
    // ... and the row's account detail is in its ordinary cooldown.
    recordRefreshProviderResult({ key: `interface5:${id}`, provider: "account_detail",
      identityFingerprint: [displayWaybill(seeded), seeded.identity.courierCode, seeded.identity.phoneTail].join(":"),
      result: "success", now: NOW - 50_000 });
    const requests: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string) => {
      const path = new URL(url).pathname;
      requests.push(path);
      if (path === "/api/cloud-records/pdd-shipments") {
        return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, parcels: [], nextAfter: null }) };
      }
      if (path === "/api/express/accounts/sync") {
        // The list now says 派送中 at the same clock: R1.
        return { ok: true, status: 200, text: async () => JSON.stringify({ code: 0, data: { expressList: [
          cnRecord(105, [{ time: text(CLOCK), desc: CN_GENERIC }])] } }) };
      }
      return { ok: false, status: 503, text: async () => "Synthetic unavailable" };
    }) as never;
    try {
      const round = await refreshAllShipments(undefined, backgroundRefreshOptions(15_000));
      assert.equal(round.failed, 0, "the list read succeeded");
    } finally {
      globalThis.fetch = realFetch;
    }
    const stored = loadState().shipments[0];
    assert.equal(stored.sourceTimeline?.semantic, "DELIVERY", "the list's 派送中 was stored");
    assert.equal(stored.staleStatusClock?.semantic, "DELIVERY", "R1 marks the change at the unchanged clock");
    assert.equal(cainiaoForcedSupplementDue(stored, true, NOW).forced, true, "the foreground app would force it");
    assert.equal(cainiaoForcedSupplementDue(withoutStaleStatusClock(stored), true, NOW).forced, false,
      "HEAD's plain group was already forced");
    assert.deepEqual([...new Set(requests)].sort(),
      ["/api/cloud-records/pdd-shipments", "/api/express/accounts/sync", "/api/express/carriers"].filter(path =>
        path !== "/api/express/carriers" || requests.includes(path)),
      "only the round's ordinary list reads: no Cainiao detail request for the marked row");
    assert.equal(requests.includes("/api/express/timeline/source"), false);
  });

test("4039 review (2026-12-08), in-flight: the Home supplement marks the row from its claim to its end; a held signing waits meanwhile",
  async () => {
    // A Cainiao row the list moved to 派送中 at an unchanged clock: the foreground supplement is forced for R1.
    const transit = feed("TRANSIT", CLOCK, [node(CLOCK, HEADLINE), node(OLDER, PICKUP, "PICKED")]);
    const initial = saveState({ ...emptyState(), shipments: [row(transit, "CaiNiao")], bindings: BINDINGS }, NOW);
    saveState({ ...initial, shipments: [{ ...initial.shipments[0], timeline: delivering(), sourceTimeline: delivering() }] },
      NOW, { notifyChanges: true });
    const marked = loadState().shipments[0];
    const id = marked.identity.id;
    assert.equal(marked.staleStatusClock?.semantic, "DELIVERY");
    let markedDuringQuery = 0;
    await refreshHomeAccountShipment(createSyncRuntimeState(), loadState(), "interface5", "synthetic-flow",
      (() => undefined) as never, { id, lastAttemptAtMs: 0, accountDetail: true, backgroundAlignment: false,
        cainiaoFollowup: true, cainiaoListUpdated: true } as never, NOW + 30_000, new AbortController().signal,
      (async (_shipment: unknown, _deadline: unknown, _signal: unknown, _attempted: unknown,
        options: { beforeQuery?: () => void }) => {
        options.beforeQuery?.();
        markedDuringQuery = durableRefreshLeaseRemainingMs(alignmentClaimLeaseKey(id));
        return null;
      }) as never);
    assert.ok(markedDuringQuery > 0, "the claim marks the row while its request is out");
    assert.equal(durableRefreshLeaseRemainingMs(alignmentClaimLeaseKey(id)), 0, "and the mark ends with the task");
  });

test("4039 review (2026-12-08), in-flight: no held signing is released while the row's claim mark is held", async () => {
  seedSigningWithStoredDetail({ ...feed("DELIVERY", CLOCK, [node(NEWER, SIGNED, "COMPLETED"), node(CLOCK, HEADLINE),
    node(OLDER, PICKUP, "PICKED")]), provider: "v6_query" });
  const id = loadState().shipments[0].identity.id;
  const lease = acquireDurableRefreshLease(alignmentClaimLeaseKey(id), 30_000)!;
  assert.ok(lease);
  await replayPendingShipmentNotifications();
  assert.equal(scheduled.length, 0, "rule a would release it, but the row's request may still bring news");
  lease.release();
  await replayPendingShipmentNotifications();
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].body, SIGNED);
});

test("4039 review (2026-12-08): a release whose commit finds its event gone (acknowledged elsewhere) posts nothing", async () => {
  setDiagnosticsEnabled(true);
  seedSigningWithStoredDetail({ ...feed("DELIVERY", CLOCK, [node(NEWER, SIGNED, "COMPLETED"), node(CLOCK, HEADLINE),
    node(OLDER, PICKUP, "PICKED")]), provider: "v6_query" });
  const eventId = loadState().pendingNotifications![0].id;
  let checks = 0;
  // Another process acknowledges the event between this drain's decision and its release commit.
  await replayPendingShipmentNotifications(() => {
    checks++;
    if (checks === 3) acknowledgeShipmentNotification(eventId, NOW);
    return true;
  });
  assert.ok(checks >= 3, "the drain checked ownership right before its release commit");
  assert.equal(scheduled.length, 0, "not posted here");
  assert.equal(loadState().pendingNotifications?.length, 0);
  const skipped = readDiagnostics().find(entry => entry.event === "notification.replay.skipped" &&
    entry.details.result === "event_gone");
  assert.equal(skipped?.details.stage, "signing_hold");
});

test("4039 review (2026-12-08): a held signing whose row is no longer signed is retired and logged, never posted", async () => {
  setDiagnosticsEnabled(true);
  const signed = seedSigning();
  await replayPendingShipmentNotifications(undefined, { backgroundRoundStartedAtMs: NOW });
  assert.equal(unsentRounds(signed.identity.id), 1);
  // The source takes the signing back (a correction, no new status card).
  const back = feed("DELIVERY", CLOCK + 60_000, [node(CLOCK, HEADLINE), node(OLDER, PICKUP, "PICKED")]);
  saveState({ ...loadState(), shipments: [{ ...loadState().shipments[0], timeline: back, sourceTimeline: back }] }, NOW);
  assert.equal(shipmentPresentationStatus(loadState().shipments[0]).semantic, "DELIVERY");
  await replayPendingShipmentNotifications();
  assert.equal(scheduled.length, 0, "the queued 已签收 text is not posted");
  assert.equal(loadState().pendingNotifications?.length, 0, "it is retired");
  assert.equal(unsentRounds(signed.identity.id), 0, "with its episode's counters");
  const retired = readDiagnostics().find(entry => entry.event === "notification.replay.skipped" &&
    entry.details.result === "retired_not_signed");
  assert.equal(retired?.details.stage, "signing_hold");
});

test("4039 review (2026-12-08): a re-signing retires the earlier held signing (logged) and starts its own counters",
  async () => {
    setDiagnosticsEnabled(true);
    const signed = seedSigning();
    const id = signed.identity.id;
    const first = loadState().pendingNotifications![0];
    for (const at of [NOW, NOW + 30_000]) {
      Date.now = () => at;
      await replayPendingShipmentNotifications(undefined, { backgroundRoundStartedAtMs: at });
    }
    assert.equal(signingUnsentRounds(id, signingEpisode(first)), 2);
    // Between two drains the source goes back to 派送中 and signs again at the same clock: B is the same.
    resign(NOW + 40_000, NOW + 50_000);
    const held = loadState().pendingNotifications!.filter(event => event.semantic === "COMPLETED");
    assert.equal(held.length, 1, "exactly one held signing per row");
    const again = held[0];
    assert.notEqual(again.id, first.id, "the earlier one is retired, never posted");
    assert.equal(again.signingHeadlineAtMs, first.signingHeadlineAtMs, "the same baseline B");
    assert.notEqual(signingEpisode(again), signingEpisode(first));
    assert.equal(signingUnsentRounds(id, signingEpisode(again)), 0, "the re-signing inherits no used round");
    const retired = readDiagnostics().filter(entry => entry.event === "notification.decision" &&
      entry.details.skipReason === "signing_superseded");
    assert.equal(retired.length, 1, "the retirement is logged");
    assert.equal(retired[0].details.statusSemantic, "COMPLETED");
    for (const [at, rounds, sent] of [[NOW + 60_000, 1, 0], [NOW + 91_000, 2, 0], [NOW + 122_000, 0, 1]]) {
      Date.now = () => at;
      await replayPendingShipmentNotifications(undefined, { backgroundRoundStartedAtMs: at });
      assert.equal(signingUnsentRounds(id, signingEpisode(again)), rounds, "its own three rounds; cleared once released");
      assert.equal(signedCards().length, sent);
    }
    assert.equal(signedCards()[0].body, HEADLINE);
    assert.equal(loadState().pendingNotifications?.length, 0);
  });

test("4039 review (2026-12-08): a row that signs twice before any drain gets one 已签收 card, on the third widget round, and no second one in the app",
  async () => {
    const initial = saveState({ ...emptyState(), shipments: [row(delivering())], bindings: BINDINGS }, NOW);
    saveState({ ...initial, shipments: [{ ...initial.shipments[0], timeline: signedFeed(), sourceTimeline: signedFeed() }] },
      NOW, { notifyChanges: true });
    // Before any drain the source goes back and signs again (two separate writes, e.g. two detail refreshes).
    resign(NOW + 5_000, NOW + 10_000);
    assert.equal(loadState().pendingNotifications!.filter(event => event.semantic === "COMPLETED").length, 1);
    const sent: number[] = [];
    for (let round = 0; round < 8; round++) {
      const at = NOW + 20_000 + round * 31_000;
      Date.now = () => at;
      await replayPendingShipmentNotifications(undefined, { backgroundRoundStartedAtMs: at });
      sent.push(signedCards().length);
    }
    assert.deepEqual(sent, [0, 0, 1, 1, 1, 1, 1, 1], "the single hold reaches its fallback on the third round");
    Date.now = () => NOW + 300_000;
    await inForegroundApp(() => replayPendingShipmentNotifications());
    assert.equal(signedCards().length, 1, "opening the app posts no second 已签收 card");
    assert.equal(signedCards()[0].body, HEADLINE);
  });

test("4039 review (2026-12-08): a discarded held signing (its channel turned off) takes its counters with it", async () => {
  const signed = seedSigning();
  await replayPendingShipmentNotifications(undefined, { backgroundRoundStartedAtMs: NOW });
  assert.equal(unsentRounds(signed.identity.id), 1);
  saveNotificationStatuses(["TRANSIT", "DELIVERY"], NOW);
  await replayPendingShipmentNotifications();
  assert.equal(scheduled.length, 0);
  assert.equal(loadState().pendingNotifications?.length, 0, "the existing rule discards it");
  assert.equal(unsentRounds(signed.identity.id), 0, "and its episode's counters");
});

test("4039 review (2026-12-08): in the foreground app, a shown row that cannot be force-refreshed (no usable Access Key) releases its held signing at once",
  async () => {
    seedSigning();
    removeGatewayToken();
    await inForegroundApp(() => replayPendingShipmentNotifications());
    assert.equal(scheduled.length, 1, "no forced refresh can ask for it, so it does not wait three rounds");
    assert.equal(scheduled[0].body, HEADLINE);
  });

test("4039 review (2026-12-08): just after the phone locks (page still mounted, scene not active) a key read as missing releases nothing at once",
  async () => {
    seedSigning();
    // A locked phone's Keychain reads as no key.
    removeGatewayToken();
    setProjectionSceneActive(false);
    await inForegroundApp(() => replayPendingShipmentNotifications());
    assert.equal(scheduled.length, 0, "the app is not on screen, so the missing key is no reason to post at once");
    assert.ok(pendingSigningHold(loadState(), loadState().shipments[0]), "the card stays held for the fallback");
    setProjectionSceneActive(true);
    await inForegroundApp(() => replayPendingShipmentNotifications());
    assert.equal(scheduled.length, 1, "back on screen with still no key, it goes out at once");
    assert.equal(scheduled[0].body, HEADLINE);
  });

test("4039 review (2026-12-08): in the foreground app, a rejected Access Key releases the held signing at once", async () => {
  seedSigning();
  recordGatewayCredentialOutcome(beginGatewayCredentialObservation(), 401, "unauthorized");
  try {
    await inForegroundApp(() => replayPendingShipmentNotifications());
  } finally {
    recordGatewayCredentialOutcome(beginGatewayCredentialObservation(), 200, "");
  }
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].body, HEADLINE);
});

test("4039 review (2026-12-08): an account row still shown after its phone was unbound releases its held signing at once",
  async () => {
    seedSigning();
    saveState({ ...loadState(), bindings: [] }, NOW);
    const stored = loadState().shipments[0];
    assert.ok(stored, "the existing rules still keep the row");
    await replayPendingShipmentNotifications();
    assert.equal(scheduled.length, 1);
    assert.equal(scheduled[0].body, HEADLINE);
  });

test("4039 review (2026-12-08), order: a′ goes before a, so the card quotes the list headline that moved past B0, not a signed node elsewhere",
  async () => {
    seedJdSigning();
    // Another stored package of the shown waybill holds a node typed 已签收 (rule a would quote it).
    const TYPED = "Synthetic signed record (typed)";
    const typedAt = JD_SIGNED_AT - 60_000;
    const typed: TimelinePackage = { provider: "v6_query", waybill: JD_WAYBILL, courierCode: "JD", companyName: "京东快递",
      semantic: "COMPLETED", structuredStatus: true, statusEventAtMs: typedAt, successAtMs: NOW, complete: false,
      tracks: [node(typedAt, TYPED, "COMPLETED"), node(JD_DELIVERING_AT, JD_DELIVERING)],
      latestTimeText: text(typedAt), latestDetail: TYPED };
    const state = loadState();
    saveState({ ...state, shipments: [{ ...state.shipments[0],
      manualTimelines: [...(state.shipments[0].manualTimelines || []), typed] }] }, NOW);
    const shipment = loadState().shipments[0];
    assert.equal(storedSignedNode(shipment)?.track.detail, TYPED, "rule a has a node to quote");
    const shown = selectShipmentTimeline(shipment);
    assert.equal(shown.latestDetail, JD_SIGNED, "the JD display rule still shows the union page's 已送达");
    await replayPendingShipmentNotifications();
    assert.equal(scheduled.length, 1);
    assert.equal(scheduled[0].body, timelineDisplayDetail(shown).trim(),
      "card body = list headline (2026-09-24 / 10-08): a′ is checked before rule a");
  });

test("4039 review (2026-12-08), SF coarse nodes: a coarse node newer than B neither releases the held SF signing nor is quoted",
  async () => {
    const initial = saveState({ ...emptyState(), shipments: [sfCoarseRow("DELIVERY", CLOCK - 30 * 60_000)],
      bindings: BINDINGS }, NOW);
    // The coarse feed reports 已签收 at a later clock with its own coarse node; the detailed history has nothing newer.
    const coarseSigned = "Synthetic coarse network update: signed";
    const signed = sfCoarseRow("COMPLETED", NEWER, NEWER, coarseSigned);
    saveState({ ...initial, shipments: [{ ...initial.shipments[0], timeline: signed.timeline,
      sourceTimeline: signed.sourceTimeline, manualTimelines: signed.manualTimelines }] }, NOW, { notifyChanges: true });
    const stored = loadState().shipments[0];
    const event = loadState().pendingNotifications![0];
    assert.equal(event.signingHeadlineAtMs, CLOCK, "B is the detailed headline before");
    // The SF repair finishes an attempt, which opens the coarse same-state fallback as before.
    const times = statusAlignmentTimes(stored, NOW)!;
    assert.equal(finishAlignmentAttempt(stored.identity.id, reserveAlignmentAttempt(stored.identity.id, times,
      NOW - 60_000, 30_000), false, null), true);
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(shipmentHeadlineMatchesStatus(loadState().shipments[0]), true, "the SF same-state gate is passed");
    assert.ok(pendingSigningHold(loadState(), loadState().shipments[0]), "a coarse node is never newer than B");
    await replayPendingShipmentNotifications();
    assert.equal(scheduled.length, 0, "not released (and not quoted) by the coarse node");
    for (const at of [NOW, NOW + 30_000, NOW + 60_000]) {
      Date.now = () => at;
      await replayPendingShipmentNotifications(undefined, { backgroundRoundStartedAtMs: at });
    }
    assert.equal(scheduled.length, 1, "only the existing final fallback sends it");
    assert.equal(scheduled[0].body, currentBody());
  });

test("4039 review (2026-12-08), SF coarse nodes: the R1 lapse check skips an SF row's coarse nodes", () => {
  const initial = saveState({ ...emptyState(), shipments: [sfCoarseRow("DELIVERY", CLOCK - 30 * 60_000)],
    bindings: BINDINGS }, NOW);
  // 已签收 at the unchanged clock; only the coarse package carries a node newer than B.
  const signed = sfCoarseRow("COMPLETED", NEWER);
  saveState({ ...initial, shipments: [{ ...initial.shipments[0], timeline: signed.timeline,
    sourceTimeline: signed.sourceTimeline, manualTimelines: signed.manualTimelines }] }, NOW, { notifyChanges: true });
  const stored = loadState().shipments[0];
  assert.equal(stored.staleStatusClock?.semantic, "COMPLETED", "the coarse node does not lapse the marker");
  assert.equal(statusAlignmentTimes(stored, NOW)?.statusClockUnknown, true);
});

test("4039 review (2026-12-08), R1 raw change: a Cainiao row whose shown status is held back still gets the marker", () => {
  const seeded = seedAlignedCainiao();
  // The list moves to 派送中 at the same clock with its generic headline: the aligned baseline keeps 运输中 shown.
  const moved = parseAccountSyncResult("interface5", { code: 0, data: { expressList: [
    cnRecord(105, [{ time: text(CLOCK), desc: CN_GENERIC }])] } }).parcels[0];
  const incoming = parcelToShipment(moved, [PHONE], NOW)!;
  const next = applyAccountShipment(seeded, incoming, NOW);
  assert.equal(next.sourceTimeline?.semantic, "DELIVERY", "the raw list status changed");
  assert.equal(next.timeline.semantic, seeded.timeline.semantic, "the shown status is held back");
  saveState({ ...loadState(), shipments: [next] }, NOW);
  const stored = loadState().shipments[0];
  assert.equal(shipmentPresentationStatus(stored).semantic, "TRANSIT", "and stays held when stored");
  assert.equal(stored.staleStatusClock?.semantic, "DELIVERY", "R1 compares the raw status, not the shown one");
});

test("4039 review (2026-12-08), display: the marker never changes what the list, widget and card show", () => {
  const signed = seedSigning();
  assert.ok(signed.staleStatusClock);
  const unmarked = withoutStaleStatusClock(signed);
  assert.deepEqual(selectShipmentTimeline(signed), selectShipmentTimeline(unmarked));
  assert.deepEqual(shipmentPresentationStatus(signed), shipmentPresentationStatus(unmarked));
  assert.equal(timelineDisplayDetail(selectShipmentTimeline(signed)), timelineDisplayDetail(selectShipmentTimeline(unmarked)));
});

test("4039 review (2026-12-08), display: an SF row's coarse fallback reads the same for the marked and the unmarked row", async () => {
  const stored = seedSfCoarseSigning(false);
  const id = stored.identity.id;
  const plainShown = () => selectShipmentTimeline(withoutStaleStatusClock(loadState().shipments[0]));
  const shown = () => selectShipmentTimeline(loadState().shipments[0]);
  assert.deepEqual(shown(), plainShown(), "before any attempt");
  // The foreground alignment finishes an attempt of the status-keyed group (the marked row's own group).
  const marked = statusAlignmentTimes(stored, NOW)!;
  assert.equal(marked.statusClockUnknown, true);
  assert.equal(finishAlignmentAttempt(id, reserveAlignmentAttempt(id, marked, NOW - 60_000, 30_000), false, null), true);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(shown(), plainShown(), "the marker does not change what the list and widgets show");
  assert.equal(shipmentHeadlineMatchesStatus(loadState().shipments[0]),
    shipmentHeadlineMatchesStatus(withoutStaleStatusClock(loadState().shipments[0])));
  assert.equal(timelineDisplayDetail(shown()), SF_COARSE, "the finished attempt opened the coarse fallback for both");
});

test("4039 review (2026-12-08), rule N: a timeline stored oldest-first is read newest-first, so a same-time node listed after the old headline is news",
  async () => {
    seedSigning();
    await forcedRefresh(NOW, current => {
      const tracks = [node(OLDER, PICKUP, "PICKED"), node(CLOCK, HEADLINE), node(CLOCK, LEFT)];
      const fresh = sameMinute(tracks, tracks[2]);
      return { ...current, timeline: fresh, sourceTimeline: fresh };
    });
    assert.equal(scheduled.length, 1, "the source's newest node at that minute is newer than the old headline");
    assert.equal(scheduled[0].body, LEFT);
  });

test("4039 review (2026-12-08): a previous status clock in the future is left out of B and B0, not clamped to now", async () => {
  const FUTURE = NOW + 3 * 60 * 60_000;
  const before = row(feed("DELIVERY", FUTURE, [node(CLOCK, HEADLINE), node(OLDER, PICKUP, "PICKED")]));
  assert.deepEqual(headlineBaselineBefore(before, NOW), { atMs: CLOCK, text: HEADLINE });
  assert.deepEqual(shownHeadlineBaselineBefore(before, NOW), { atMs: CLOCK, text: HEADLINE });
  const past = row(feed("DELIVERY", CLOCK + 60_000, [node(CLOCK, HEADLINE), node(OLDER, PICKUP, "PICKED")]));
  assert.deepEqual(headlineBaselineBefore(past, NOW), { atMs: CLOCK + 60_000 }, "an accepted past clock still counts");
  // End to end: the signing brings a node newer than the headline, but older than now.
  const initial = saveState({ ...emptyState(), shipments: [before], bindings: BINDINGS }, NOW);
  const update = feed("COMPLETED", NEWER, [node(NEWER, AWAY), node(CLOCK, HEADLINE), node(OLDER, PICKUP, "PICKED")]);
  saveState({ ...initial, shipments: [{ ...initial.shipments[0], timeline: update, sourceTimeline: update }] }, NOW,
    { notifyChanges: true });
  const event = loadState().pendingNotifications!.find(item => item.semantic === "COMPLETED")!;
  assert.equal(event.signingHeadlineAtMs, CLOCK, "B is not raised to now");
  assert.equal(event.signingShownAtMs, CLOCK);
  await replayPendingShipmentNotifications();
  assert.equal(scheduled.length, 1, "the newer node releases it at once instead of waiting for the fallback");
  assert.equal(scheduled[0].body, AWAY);
});

test("4039 review (2026-12-08), sweep robustness: one row whose due check cannot be read is logged and skipped", async () => {
  setDiagnosticsEnabled(true);
  const other = (waybill: string, timeline: TimelinePackage): Shipment => {
    const base = row({ ...timeline, waybill });
    return { ...base, identity: { ...base.identity, id: `interface5:account:${waybill}`, sourceId: waybill },
      accountRecord: { ...base.accountRecord!, waybill } };
  };
  const BAD = "ZT900000007316", GOOD = "ZT900000007317";
  saveState({ ...emptyState(), shipments: [other(BAD, lagging()), other(GOOD, lagging())], bindings: BINDINGS }, NOW);
  const badKey = rowLedgerKey(`interface5:account:${BAD}`);
  const records = new Proxy({} as Record<string, string>, { get(target, key) {
    if (key === badKey) throw new Error("Synthetic unreadable record");
    return Reflect.get(target, key);
  } });
  const asked: string[] = [];
  const result = await runStatusAlignmentPass({}, { appHost: () => true, busy: () => false, now: () => NOW,
    records: { load: () => records, save: () => {} } as never,
    refresh: async (id) => { asked.push(id); return { state: loadState() }; } });
  assert.notEqual(result.result, "failed");
  assert.deepEqual(asked, [`interface5:account:${GOOD}`], "the other row is still checked and refreshed");
  const skipped = readDiagnostics().find(entry => entry.event === "alignment.completed" &&
    entry.details.skipReason === "row_unreadable");
  assert.ok(skipped, "the unreadable row is logged");
});

test("4039 review (2026-12-08), sweep robustness: one queued event whose row cannot be read is logged and skipped; the drain goes on",
  async () => {
    setDiagnosticsEnabled(true);
    const other = (waybill: string, timeline: TimelinePackage): Shipment => {
      const base = row({ ...timeline, waybill });
      return { ...base, identity: { ...base.identity, id: `interface5:account:${waybill}`, sourceId: waybill },
        accountRecord: { ...base.accountRecord!, waybill } };
    };
    const BAD = "ZT900000007318", GOOD = "ZT900000007319";
    const transit = () => feed("TRANSIT", OLDER, [node(OLDER, PICKUP)]);
    const initial = saveState({ ...emptyState(), shipments: [other(BAD, transit()), other(GOOD, transit())],
      bindings: BINDINGS }, NOW);
    // Each row moves to 派送中 (the bad row's card is queued first).
    for (const waybill of [BAD, GOOD]) {
      const state = loadState();
      saveState({ ...state, shipments: state.shipments.map(shipment => shipment.identity.sourceId === waybill
        ? { ...shipment, timeline: { ...delivering(), waybill }, sourceTimeline: { ...delivering(), waybill } }
        : shipment) }, NOW, { notifyChanges: true });
    }
    void initial;
    const queued = loadState().pendingNotifications!;
    assert.deepEqual(queued.map(event => event.shipmentId),
      [`interface5:account:${BAD}`, `interface5:account:${GOOD}`]);
    // A record this drain cannot read: reading its event's flags throws (only inside the drain's per-event step).
    const badId = `interface5:account:${BAD}`;
    Object.defineProperty(Object.prototype, "signingReleased", { configurable: true, get(this: { shipmentId?: string }) {
      if (this.shipmentId === badId) throw new Error("Synthetic unreadable record");
      return undefined;
    } });
    try {
      await replayPendingShipmentNotifications();
    } finally {
      delete (Object.prototype as { signingReleased?: unknown }).signingReleased;
    }
    assert.equal(scheduled.length, 1, "the other card is posted");
    assert.deepEqual(loadState().pendingNotifications?.map(event => event.shipmentId), [badId], "the bad one stays queued");
    const failed = readDiagnostics().find(entry => entry.event === "notification.replay.failed" &&
      entry.details.result === "row_unreadable");
    assert.equal(failed?.details.stage, "notification_event");
  });

/** 4039 review (2026-12-08), continued. */

test("4039 review (2026-12-08): on a widget or App Intent host a Keychain read that returns no key never releases a held signing at once; the three-round fallback does",
  async () => {
    seedSigning();
    const keychain = (globalThis as unknown as { Keychain: { get: (key: string) => string | null } }).Keychain;
    const realGet = keychain.get;
    // A locked phone: a background host reads no key (it is saved with the default accessibility).
    keychain.get = () => null;
    try {
      // A drain with no app page mounted that is not a refresh round (e.g. a widget's Watch commit) does not either.
      await replayPendingShipmentNotifications();
      assert.equal(scheduled.length, 0);
      for (const [at, sent] of [[NOW, 0], [NOW + 31_000, 0], [NOW + 62_000, 1]]) {
        Date.now = () => at;
        await replayPendingShipmentNotifications(undefined, { backgroundRoundStartedAtMs: at });
        assert.equal(scheduled.length, sent, "only the third counted round releases it");
      }
    } finally {
      keychain.get = realGet;
    }
    assert.equal(scheduled[0].body, HEADLINE, "with the current headline");
  });

test("4039 review (2026-12-08): a key the gateway rejected during a widget round does not release a held signing at once either",
  async () => {
    seedSigning();
    recordGatewayCredentialOutcome(beginGatewayCredentialObservation(), 401, "unauthorized");
    try {
      for (const [at, sent] of [[NOW, 0], [NOW + 31_000, 0], [NOW + 62_000, 1]]) {
        Date.now = () => at;
        await replayPendingShipmentNotifications(undefined, { backgroundRoundStartedAtMs: at });
        assert.equal(scheduled.length, sent);
      }
    } finally {
      recordGatewayCredentialOutcome(beginGatewayCredentialObservation(), 200, "");
    }
  });

const ATTACHED_ORDER = "3999999100007320";
const ATTACHED_WAYBILL = "ZT900000007320";

/**
 * A projected order that occupied ATTACHED_WAYBILL first (shown, its own record in transit) and the waybill's own
 * carrier record attached behind it, whose newer structured status the order's list status follows.
 */
function attachedOrderRows(carrier: TimelinePackage): Shipment[] {
  const own = { ...feed("TRANSIT", OLDER, [node(OLDER, PICKUP, "PICKED")]), waybill: ATTACHED_WAYBILL };
  const order: Shipment = { identity: { id: `interface5:account:${ATTACHED_ORDER}`, bindingSource: "interface5",
    sourceOwner: "interface5:order", sourceId: ATTACHED_ORDER, orderId: ATTACHED_ORDER,
    projectedWaybill: ATTACHED_WAYBILL, accountOrder: true, manuallyAdded: false, sourceProvider: "JingDong",
    courierCode: "ZTO", rawCourierCode: "ZTO", companyName: "Synthetic carrier", phone: PHONE, phoneTail: "0001",
    createdAtMs: OLDER - 2 * 86_400_000 }, timeline: own, sourceTimeline: own, manualTimelines: [],
    occupiedAtMs: OLDER - 2 * 86_400_000, updatedAtMs: NOW, accountRecord: null };
  const base = row({ ...carrier, waybill: ATTACHED_WAYBILL });
  const record: Shipment = { ...base, identity: { ...base.identity, id: `interface5:account:${ATTACHED_WAYBILL}`,
    sourceId: ATTACHED_WAYBILL }, occupiedAtMs: OLDER - 86_400_000,
  accountRecord: { ...base.accountRecord!, waybill: ATTACHED_WAYBILL } };
  return [order, record];
}

test("4039 review (2026-12-08): an order whose list status follows its attached carrier record gets the marker when that status changes at the same clock",
  () => {
    const initial = saveState({ ...emptyState(), shipments: attachedOrderRows(delivering()), bindings: BINDINGS }, NOW);
    const orderId = `interface5:account:${ATTACHED_ORDER}`;
    const order = () => loadState().shipments.find(shipment => shipment.identity.id === orderId)!;
    assert.equal(order().attachedCarrierStatus?.semantic, "DELIVERY");
    assert.equal(selectShipmentTimeline(order()).semantic, "DELIVERY", "the order shows its carrier's status");
    assert.equal(order().staleStatusClock, undefined);
    // Only the carrier record changes: it signs at its unchanged clock. The order's own packages stay as they were.
    const carrierId = `interface5:account:${ATTACHED_WAYBILL}`;
    const signed = { ...signedFeed(), waybill: ATTACHED_WAYBILL };
    saveState({ ...initial, shipments: initial.shipments.map(shipment => shipment.identity.id === carrierId
      ? { ...shipment, timeline: signed, sourceTimeline: signed } : shipment) }, NOW, { notifyChanges: true });
    assert.equal(order().attachedCarrierStatus?.semantic, "COMPLETED");
    assert.equal(order().staleStatusClock?.semantic, "COMPLETED",
      "the raw status the order reads through attachedCarrierStatus changed at the same clock: R1");
    assert.equal(order().staleStatusClock?.statusAtMs, CLOCK);
  });

test("4039 review (2026-12-08): a row whose sticky detail selection picks a package of another status at the same clock gets the marker",
  () => {
    // An account row whose own record carries no structured status: its list status is the selected package's.
    const source = { ...feed("UNKNOWN", CLOCK, [node(CLOCK, HEADLINE), node(OLDER, PICKUP)]), structuredStatus: false,
      statusEventAtMs: null };
    const shown = { ...feed("DELIVERY", CLOCK, [node(CLOCK, HEADLINE), node(OLDER, PICKUP)]), provider: "k100_h5" };
    const other = { ...feed("COMPLETED", CLOCK, [node(CLOCK, HEADLINE), node(CLOCK - 60_000, PICKUP),
      node(OLDER, PICKUP)]), provider: "v6_query" };
    const initial = saveState({ ...emptyState(), shipments: [{ ...row(source), manualTimelines: [shown, other],
      detailSelection: { provider: "k100_h5", selectedAtMs: NOW } }], bindings: BINDINGS }, NOW);
    assert.equal(selectShipmentTimeline(initial.shipments[0]).semantic, "DELIVERY");
    assert.equal(initial.shipments[0].staleStatusClock, undefined);
    // The detail page shows the other package (recordShipmentDetailSelection); no package changes.
    saveState({ ...initial, shipments: [{ ...initial.shipments[0],
      detailSelection: { provider: "v6_query", selectedAtMs: NOW + 1_000 } }] }, NOW + 1_000);
    const stored = loadState().shipments[0];
    assert.equal(selectShipmentTimeline(stored).semantic, "COMPLETED");
    assert.equal(stored.staleStatusClock?.semantic, "COMPLETED", "the selection changed the raw status at the same clock");
  });

const MERGE_ORDER = "3999999100007322";
const MERGE_WAYBILL = "ZT900000007322";

/** A merge round's rows: the automatic waybill row (shown, 派送中 at CLOCK) and the projected order that absorbs it. */
function mergeRoundRows(): Shipment[] {
  const own = { ...feed("TRANSIT", OLDER, [node(OLDER, PICKUP, "PICKED")]), waybill: MERGE_WAYBILL };
  const order: Shipment = { identity: { id: `interface5:account:${MERGE_ORDER}`, bindingSource: "interface5",
    sourceOwner: "interface5:order", sourceId: MERGE_ORDER, orderId: MERGE_ORDER, projectedWaybill: MERGE_WAYBILL,
    accountOrder: true, manuallyAdded: false, sourceProvider: "JingDong", courierCode: "ZTO", rawCourierCode: "ZTO",
    companyName: "Synthetic carrier", phone: PHONE, phoneTail: "0001", createdAtMs: OLDER - 86_400_000 },
    timeline: own, sourceTimeline: own, manualTimelines: [], occupiedAtMs: OLDER - 3_600_000, updatedAtMs: NOW,
    accountRecord: { waybill: MERGE_WAYBILL, companyCode: "ZTO", provider: "JingDong", phone: PHONE } };
  const base = row({ ...delivering(), waybill: MERGE_WAYBILL });
  const waybill: Shipment = { ...base, identity: { ...base.identity, id: `interface5:account:${MERGE_WAYBILL}`,
    sourceId: MERGE_WAYBILL }, occupiedAtMs: OLDER - 86_400_000,
  accountRecord: { ...base.accountRecord!, waybill: MERGE_WAYBILL } };
  return [order, waybill];
}

test("4039 review (2026-12-08): in a merge round B, B0 and R1 come from the absorbed waybill row, not the older order row it joins",
  async () => {
    const initial = saveState({ ...emptyState(), shipments: mergeRoundRows(), bindings: BINDINGS }, NOW);
    const orderId = `interface5:account:${MERGE_ORDER}`, waybillId = `interface5:account:${MERGE_WAYBILL}`;
    const context = { previousById: new Map(initial.shipments.map(shipment => [shipment.identity.id, shipment])),
      batchId: "synthetic-merge-round", orderMerges: new Map([[orderId, [waybillId]]]) };
    // The order survives the merge with the waybill row's record, now signed at its unchanged clock, nothing newer.
    const order = initial.shipments.find(shipment => shipment.identity.id === orderId)!;
    const signed = { ...signedFeed(), waybill: MERGE_WAYBILL };
    saveState({ ...initial, shipments: [{ ...order, timeline: signed, sourceTimeline: signed }] }, NOW,
      { notifyChanges: true, context });
    const stored = loadState().shipments;
    assert.deepEqual(stored.map(shipment => shipment.identity.id), [orderId]);
    const event = loadState().pendingNotifications!.find(item => item.semantic === "COMPLETED")!;
    assert.ok(event, "the merge round's signing is queued (the absorbed row was 派送中)");
    assert.equal(event.signingHeadlineAtMs, CLOCK, "B is the absorbed row's headline, not the order's older node");
    assert.equal(event.signingHeadlineText, HEADLINE);
    assert.equal(stored[0].staleStatusClock?.semantic, "COMPLETED",
      "R1 reads the same previous row: 派送中 → 已签收 at the unchanged clock");
    await replayPendingShipmentNotifications();
    assert.equal(scheduled.length, 0, "no node newer than the absorbed row's headline: the card is held");
  });

test("4039 review (2026-12-08): on a 我已取件 row a queued signing goes out as HEAD sends it: its queued text, with no in-flight wait",
  async () => {
    const signed = seedSigning();
    const id = signed.identity.id;
    assert.ok(pendingSigningHold(loadState(), loadState().shipments[0]), "held");
    // Before any drain the source goes back to 派送中 with a newer node; the user then swipes 我已取件 (the real API).
    const BACK = "Synthetic parcel back with the courier";
    const back = feed("DELIVERY", NEWER, [node(NEWER, BACK), node(CLOCK, HEADLINE), node(OLDER, PICKUP, "PICKED")]);
    Date.now = () => NOW + 1_000;
    saveState({ ...loadState(), shipments: [{ ...loadState().shipments[0], timeline: back, sourceTimeline: back }] },
      NOW + 1_000, { notifyChanges: true });
    Date.now = () => NOW + 2_000;
    forceCompleteShipment(id, NOW + 2_000);
    assert.ok(loadState().shipments[0].forcedCompletedAtMs);
    // The row's alignment claim is still marked while the drain runs.
    const lease = acquireDurableRefreshLease(alignmentClaimLeaseKey(id), 30_000)!;
    assert.ok(lease);
    try {
      await replayPendingShipmentNotifications();
    } finally {
      lease.release();
    }
    assert.deepEqual(signedCards().map(card => card.body), [HEADLINE],
      "posted at once with the text it was queued with, not the current headline");
    assert.equal(loadState().pendingNotifications?.some(event => event.semantic === "COMPLETED"), false);
  });

test("4039 review (2026-12-08): an SF signing on a 我已取件 row keeps HEAD's path: no claim-mark wait, the current presentation",
  async () => {
    const initial = saveState({ ...emptyState(), shipments: [sfCoarseRow("DELIVERY")], bindings: BINDINGS }, NOW);
    // The SF source signs at its unchanged clock; the detailed package holds the same-state signed node.
    const signed = sfCoarseRow("COMPLETED");
    const detail = sfPackage("k100_h5", "COMPLETED", [node(CLOCK, SIGNED, "COMPLETED"), node(CLOCK - 60_000, HEADLINE,
      "DELIVERY"), node(OLDER, PICKUP, "PICKED")]);
    saveState({ ...initial, shipments: [{ ...initial.shipments[0], timeline: signed.timeline,
      sourceTimeline: signed.sourceTimeline, manualTimelines: [detail] }] }, NOW, { notifyChanges: true });
    const id = loadState().shipments[0].identity.id;
    assert.ok(Number(loadState().pendingNotifications?.[0]?.signingHeadlineAtMs) > 0, "queued with a hold");
    // Another device's 我已取件 reaches the row through the cloud tombstone.
    saveState({ ...loadState(), shipments: [{ ...loadState().shipments[0], forcedCompletedAtMs: NOW }] }, NOW);
    assert.equal(loadState().shipments[0].forcedCompletedAtMs, NOW);
    assert.equal(shipmentHeadlineMatchesStatus(loadState().shipments[0]), true, "HEAD's same-state check passes");
    const lease = acquireDurableRefreshLease(alignmentClaimLeaseKey(id), 30_000)!;
    assert.ok(lease);
    try {
      await replayPendingShipmentNotifications();
    } finally {
      lease.release();
    }
    assert.equal(scheduled.length, 1, "HEAD's SF check knows no claim mark");
    assert.match(scheduled[0].title, /已签收$/);
    assert.equal(scheduled[0].body, currentBody(), "the current presentation, as HEAD sends an SF signing");
  });

test("4039 review (2026-12-08): a widget round whose own background repair reserved this row's attempt is not counted as a round without a request",
  async () => {
    const stored = seedSfCoarseSigning();
    const id = stored.identity.id;
    // Round 1 starts at +31 s; its SF background repair reserves (and finishes) this row's attempt before the drain.
    const roundAt = NOW + 31_000;
    const times = statusAlignmentTimes(withoutStaleStatusClock(loadState().shipments[0]), roundAt + 1_000)!;
    const attempt = reserveAlignmentAttempt(id, times, roundAt + 1_000, 30_000);
    assert.equal(finishAlignmentAttempt(id, attempt, false, null), true);
    Date.now = () => roundAt + 2_000;
    await replayPendingShipmentNotifications(undefined, { backgroundRoundStartedAtMs: roundAt });
    assert.equal(unsentRounds(id), 0, "that round sent a request for the row");
    assert.equal(scheduled.length, 0);
    // Round 2 sends nothing for the row: it counts.
    Date.now = () => NOW + 62_000;
    await replayPendingShipmentNotifications(undefined, { backgroundRoundStartedAtMs: NOW + 62_000 });
    assert.equal(unsentRounds(id), 1);
  });

test("4039 review (2026-12-08): a held SF signing whose group the first forced refresh closed with new evidence is still forced; the third finished refresh releases it",
  async () => {
    const stored = seedSfCoarseSigning();
    const id = stored.identity.id;
    const NEWER_COARSE = "Synthetic network update (later)";
    const passes: Array<{ result: string; attempts: number; complete: boolean; sent: number }> = [];
    for (const [round, at] of [NOW + 1_000, NOW + 31_000, NOW + 61_000, NOW + 91_000].entries()) {
      Date.now = () => at;
      // The first refresh brings a newer coarse node: newer evidence that closes the group, but no news for the card.
      const result = await forcedRefresh(at, round === 0 ? (current) => {
        const source = { ...current.sourceTimeline!, latestDetail: NEWER_COARSE, latestTimeText: text(CLOCK + 600_000),
          tracks: [node(CLOCK + 600_000, NEWER_COARSE), ...current.sourceTimeline!.tracks] };
        return { ...current, sourceTimeline: source, timeline: source };
      } : undefined);
      const record = parseAlignmentAttempt(loadAlignmentRecords()[rowLedgerKey(id)])!;
      passes.push({ result: result.result, attempts: record.attempts, complete: record.complete === true,
        sent: scheduled.length });
    }
    assert.deepEqual(passes, [
      { result: "attempted", attempts: 1, complete: true, sent: 0 },
      { result: "attempted", attempts: 2, complete: false, sent: 0 },
      { result: "attempted", attempts: 3, complete: false, sent: 1 },
      { result: "nothing_due", attempts: 3, complete: false, sent: 1 },
    ], "the done group is claimed again while the hold is open; the third finished dispatched refresh releases the card");
    assert.match(scheduled[0].title, /已签收$/);
    assert.equal(scheduled[0].body, currentBody(), "with the current presentation");
  });

test("4039 review (2026-12-08): a due round the ledger refuses for a held row counts as unsent, so refusals cannot keep the hold open",
  async () => {
    const signed = seedSigning();
    const id = signed.identity.id;
    // The ledger takes no claim (every reservation write is refused); no request can leave for the row.
    const refusing = { load: loadAlignmentRecords, save: () => { throw new Error("Synthetic ledger refused the claim"); } };
    const dispatched: string[] = [];
    for (const [at, rounds, sent] of [[NOW + 1_000, 1, 0], [NOW + 31_000, 2, 0], [NOW + 61_000, 0, 1]]) {
      Date.now = () => at;
      await assert.rejects(runStatusAlignmentPass({}, { appHost: () => true, busy: () => false, now: () => at,
        records: refusing, refresh: async (shipmentId, beforeQuery) => {
          beforeQuery();
          dispatched.push(shipmentId);
          return { state: loadState() };
        } }), /Synthetic ledger refused the claim/);
      assert.equal(unsentRounds(id), rounds, "each refused round counts; cleared once released");
      assert.equal(scheduled.length, sent);
    }
    assert.deepEqual(dispatched, [], "no request left");
    assert.equal(scheduled[0].body, HEADLINE, "the third refused round releases the card with the current headline");
  });

/**
 * 4039 review (2026-12-08), continued. Every case below fails without its fix. All parcels, phones, orders and texts
 * are synthetic.
 */

/** A manual row of WAYBILL, tracked through its Kuaidi100 H5 package. */
function manualRow(timeline: TimelinePackage): Shipment {
  const pack = { ...timeline, provider: "k100_h5" };
  return { identity: { id: `manual:${WAYBILL}`, bindingSource: "manual", sourceOwner: "manual", sourceId: WAYBILL,
    orderId: "", projectedWaybill: "", accountOrder: false, manuallyAdded: true, sourceProvider: "", courierCode: "ZTO",
    rawCourierCode: "ZTO", companyName: "Synthetic carrier", phone: "", phoneTail: "", createdAtMs: OLDER - 86_400_000 },
    timeline: pack, sourceTimeline: null, manualTimelines: [pack], route: null, accountRecord: null, updatedAtMs: NOW,
  } as unknown as Shipment;
}

/** The manual row signs at its unchanged clock: its signing is held on the manual row. Returns the held event. */
function seedHeldManualSigning() {
  saveState({ ...emptyState(), shipments: [manualRow(delivering())], bindings: BINDINGS, feedSlotRebuiltAtMs: OLDER },
    NOW - 120_000);
  saveState({ ...loadState(), shipments: [manualRow(signedFeed())] }, NOW - 90_000, { notifyChanges: true });
  const [held] = loadState().pendingNotifications!;
  assert.equal(held.shipmentId, loadState().shipments[0].identity.id);
  assert.equal(held.semantic, "COMPLETED");
  assert.equal(held.signingHeadlineAtMs, CLOCK, "held until a node newer than the 派送中 headline");
  return held;
}

/** One account list round whose list holds `records`; every other request is refused. */
async function accountListRound(records: readonly unknown[], at: number, background = true): Promise<void> {
  Object.assign(Crypto, {
    hmacSHA256: (value: string, key: string) => ({
      toHexString: () => createHmac("sha256", key).update(value).digest("hex") }),
    generateSymmetricKey: () => ({ toHexString: () => "0123456789abcdef0123456789abcdef" }),
  });
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string) => {
    const path = new URL(url).pathname;
    if (path === "/api/express/accounts/sync") {
      return { ok: true, status: 200, text: async () => JSON.stringify({ code: 0, data: { expressList: records } }) };
    }
    if (path === "/api/cloud-records/pdd-shipments") {
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, parcels: [], nextAfter: null }) };
    }
    return { ok: false, status: 503, text: async () => "Synthetic unavailable" };
  }) as never;
  Date.now = () => at;
  try {
    await (background ? refreshAllShipments(undefined, backgroundRefreshOptions(15_000))
      : inForegroundApp(() => refreshAllShipments()));
  } finally {
    globalThis.fetch = realFetch;
  }
}

/** The account list's record of WAYBILL: 已签收 (stateNum 107) at the unchanged clock, no node newer than 派送中. */
const signedListRecord = { mailNo: WAYBILL, provider: "ZhongTong", cpCode: "ZTO", name: "Synthetic carrier", phone: PHONE,
  stateNum: 107, details: [{ time: text(CLOCK), desc: HEADLINE }, { time: text(OLDER), desc: PICKUP }] };

test("4039 review (2026-12-08): the account list takes over a manual row whose signing is held; the signing moves to the account row and keeps waiting there",
  async () => {
    seedHeldManualSigning();
    // The list now has the same parcel, signed at the same clock: it absorbs the manual row under its own new id.
    await accountListRound([signedListRecord], NOW);
    assert.deepEqual(loadState().shipments.map(shipment => shipment.identity.id), [`interface5:account:${WAYBILL}`],
      "the account row took over the manual row");
    await movedCardWaitsThenPostsOnce(`interface5:account:${WAYBILL}`);
  });

test("Owner 2026-12-09 (「按建议」): a held signing card the account list takes over keeps the rounds it has used",
  async () => {
    const held = seedHeldManualSigning();
    const episode = signingEpisode(held);
    for (const at of [NOW - 80_000, NOW - 49_000]) {
      Date.now = () => at;
      await replayPendingShipmentNotifications(undefined, { backgroundRoundStartedAtMs: at });
    }
    assert.equal(signingUnsentRounds(held.shipmentId, episode), 2, "two rounds used on the manual row");
    assert.deepEqual(scheduled, []);
    // The takeover is itself a background round: with the two used rounds carried it is the third in all.
    await accountListRound([signedListRecord], NOW);
    const accountId = `interface5:account:${WAYBILL}`;
    assert.deepEqual(loadState().shipments.map(shipment => shipment.identity.id), [accountId]);
    assert.equal(scheduled.length, 1, "the third round in all posts it; a fresh count would wait two more rounds");
    assert.equal((scheduled[0] as { userInfo?: { shipment?: string } }).userInfo?.shipment, accountId);
    assert.equal(signingUnsentRounds(held.shipmentId, episode), 0, "nothing left on the manual row");
    await backgroundDrains();
    assert.equal(scheduled.length, 1, "exactly one card");
  });

const ORDER = "3622448007487311";
const ORDER_ID = `interface5:account:${ORDER}`;
const ORDER_REFERENCE = "https://u.jd.com/forward?synthetic=round6-takeover";
/** The account list's unprojected JD order (shipped by ZTO; its page projects it to WAYBILL), in transit or signed. */
const orderRecord = (signed: boolean) => ({ mailNo: ORDER, provider: "JingDong", cpCode: "JDKD", name: "京东商品快递",
  phone: PHONE, jumpList: [{ type: "h5", link: ORDER_REFERENCE }], stateNum: signed ? 107 : 104,
  details: signed ? [{ time: text(CLOCK), desc: HEADLINE }, { time: text(OLDER), desc: PICKUP }]
    : [{ time: text(OLDER), desc: "Synthetic order handed to the carrier" }] });

/** Its order page, as the WebView reads it: the order went out as WAYBILL with ZTO. */
async function withOrderPage<T>(run: () => Promise<T>): Promise<T> {
  const realWebView = (globalThis as { WebViewController?: unknown }).WebViewController;
  Object.assign(globalThis, { WebViewController: class {
    async loadURL() { return true; }
    async evaluateJavaScript() { return { extractionSource: "synthetic", waybillCode: WAYBILL, companyName: "中通快递",
      traceList: [] }; }
    dispose() {}
  } });
  try {
    return await run();
  } finally {
    Object.assign(globalThis, { WebViewController: realWebView });
  }
}

/** The manual row's signing is held; the account list's order for the same parcel is stored, not projected yet. */
function seedHeldManualSigningBesideOrder(signedOrder: boolean): string {
  seedHeldManualSigning();
  const order = parseAccountSyncResult("interface5", { code: 0, data: { expressList: [orderRecord(signedOrder)] } })
    .parcels[0];
  const orderRow = applyAccountShipment(undefined, parcelToShipment(order, [PHONE], NOW - 80_000)!, NOW - 80_000);
  saveState({ ...loadState(), shipments: [...loadState().shipments, orderRow] }, NOW - 80_000);
  saveOrderProjectionReferences([{ ownerId: ORDER_ID, source: "interface5", url: ORDER_REFERENCE }], NOW - 80_000);
  return loadState().shipments.find(shipment => shipment.identity.manuallyAdded)!.identity.id;
}

/** The app's on-screen projection pass (index.tsx mounts its page): it projects the order onto WAYBILL. */
async function projectOrderOnScreen(): Promise<void> {
  await withOrderPage(() => inForegroundApp(async () => {
    assert.equal((await projectStoredAccountOrders({ onScreen: () => true })).result, "attempted");
  }));
}

/** Widget rounds 31 seconds apart: enough for a held signing's three-round fallback. */
async function backgroundDrains(rounds = 4): Promise<void> {
  for (let round = 1; round <= rounds; round++) {
    Date.now = () => NOW + round * 31_000;
    await replayPendingShipmentNotifications(undefined, { backgroundRoundStartedAtMs: NOW + round * 31_000 });
  }
}

/**
 * Owner 2026-12-09 (「按建议」): a held signing card that a takeover moves keeps waiting on the row that now shows the
 * parcel, and that row's three-round fallback posts it once.
 */
async function movedCardWaitsThenPostsOnce(rowId: string, from = NOW): Promise<void> {
  assert.deepEqual(scheduled, [], "the moved card keeps waiting, not posted at once");
  assert.ok((loadState().pendingNotifications || []).some(event => event.shipmentId === rowId &&
    event.semantic === "COMPLETED"), "held on the row that shows the parcel");
  for (let round = 1; round <= 4; round++) {
    Date.now = () => from + round * 31_000;
    await replayPendingShipmentNotifications(undefined, { backgroundRoundStartedAtMs: from + round * 31_000 });
  }
  assert.equal(scheduled.length, 1, "exactly one card, by the three-round fallback");
  assert.equal((scheduled[0] as { userInfo?: { shipment?: string } }).userInfo?.shipment, rowId);
}

test("4039 review (2026-12-08): a JD order projection takes over a manual row whose signing is held; the card keeps waiting on the signed order row",
  async () => {
    const manualId = seedHeldManualSigningBesideOrder(true);
    await projectOrderOnScreen();
    const order = loadState().shipments.find(shipment => shipment.identity.id === ORDER_ID)!;
    assert.equal(order.identity.projectedWaybill, WAYBILL);
    assert.equal(shipmentPresentationStatus(order).semantic, "COMPLETED");
    assert.ok(loadState().shipments.some(shipment => shipment.identity.id === manualId),
      "the projection keeps the manual row stored, hidden behind the order row");
    await movedCardWaitsThenPostsOnce(ORDER_ID);
  });

/** Diagnostic lines of the notification decisions that retired a card for `reason`. */
const retiredLines = (reason: string) => readDiagnostics().filter(entry => entry.event === "notification.decision" &&
  entry.details?.skipReason === reason);

test("4039 review (2026-12-08), N2: when the order row that took the manual row over is not signed, the held signing is retired with one log line, and the order row's own signing goes out once it signs",
  async () => {
    setDiagnosticsEnabled(true);
    seedHeldManualSigningBesideOrder(false);
    await projectOrderOnScreen();
    assert.equal(shipmentPresentationStatus(loadState().shipments.find(shipment => shipment.identity.id === ORDER_ID)!)
      .semantic, "TRANSIT", "the row shown for the parcel says 运输中");
    assert.deepEqual(loadState().pendingNotifications, [], "retired explicitly in the pass that took the row over");
    assert.equal(retiredLines("retired_not_signed").length, 1, "one log line");
    assert.deepEqual(scheduled, [], "never posted with its queued text");
    // The order row signs later: its own signing card goes out under the normal rules, once.
    for (let round = 0; round <= 3; round++) await accountListRound([orderRecord(true)], NOW + 200_000 + round * 31_000);
    assert.deepEqual(signedCards().map(card => (card as { userInfo?: { shipment?: string } }).userInfo?.shipment),
      [ORDER_ID], "the order row's own signing card");
    assert.equal(scheduled.length, 1, "exactly one card");
  });

test("4039 review (2026-12-08): when the account row that absorbs the held manual signing queues its own signing in that round, one card goes out, not two",
  async () => {
    setDiagnosticsEnabled(true);
    // The account row of the same parcel is stored at 派送中 beside the manual row from the start (so the manual row is
    // not listed), and the manual row's signing is held. The list signs the account row and absorbs the manual row.
    saveState({ ...emptyState(), shipments: [manualRow(delivering()), row(delivering())], bindings: BINDINGS,
      feedSlotRebuiltAtMs: OLDER }, NOW - 120_000);
    saveState({ ...loadState(), shipments: loadState().shipments.map(shipment => shipment.identity.manuallyAdded
      ? manualRow(signedFeed()) : shipment) }, NOW - 90_000, { notifyChanges: true });
    assert.deepEqual(loadState().pendingNotifications!.map(event => [event.semantic, event.signingHeadlineAtMs]),
      [["COMPLETED", CLOCK]], "the manual row's signing is held");
    await accountListRound([signedListRecord], NOW);
    assert.deepEqual(loadState().shipments.map(shipment => shipment.identity.id), [`interface5:account:${WAYBILL}`]);
    // 4039 review (2026-12-08): the account row holds its own signing, so the moved card merges into that hold.
    assert.deepEqual(signedCards(), [], "nothing at once");
    assert.ok(readDiagnostics().some(entry => entry.details?.skipReason === "signing_superseded"),
      "the moved card gave way to the account row's own hold, logged");
    assert.deepEqual(loadState().pendingNotifications!.map(event => [event.shipmentId, event.semantic,
      Number(event.signingHeadlineAtMs) > 0]), [[`interface5:account:${WAYBILL}`, "COMPLETED", true]]);
    await backgroundDrains();
    assert.deepEqual(signedCards().map(card => card.body), [HEADLINE],
      "one card, posted by the account row's own hold under its fallback (no newer node came)");
    assert.equal(scheduled.length, 1);
  });

/** The same phone's JD order record: 配送中 (105) or 已签收 (107) at the unchanged clock, no node newer than 派送中. */
const heldOrderRecord = (signed: boolean) => ({ ...orderRecord(true), stateNum: signed ? 107 : 105 });

/**
 * The parcel row is first seen already signed, so it sends nothing. The same phone's JD order, not projected yet, goes
 * 配送中 → 已签收 at its unchanged clock: its signing is held on the order row.
 */
function seedHeldOrderBesideSignedParcel(): void {
  saveState({ ...emptyState(), shipments: [row(signedFeed())], bindings: BINDINGS, feedSlotRebuiltAtMs: OLDER },
    NOW - 120_000, { notifyChanges: true });
  for (const [signed, at] of [[false, NOW - 100_000], [true, NOW - 90_000]] as const) {
    const parcel = parseAccountSyncResult("interface5", { code: 0, data: { expressList: [heldOrderRecord(signed)] } })
      .parcels[0];
    const stored = loadState().shipments.find(shipment => shipment.identity.id === ORDER_ID);
    const order = applyAccountShipment(stored, parcelToShipment(parcel, [PHONE], at)!, at);
    saveState({ ...loadState(), shipments: [...loadState().shipments.filter(shipment => shipment.identity.id !== ORDER_ID),
      order] }, at, { notifyChanges: true });
  }
  saveOrderProjectionReferences([{ ownerId: ORDER_ID, source: "interface5", url: ORDER_REFERENCE }], NOW - 80_000);
  const signings = loadState().pendingNotifications!.filter(event => event.semantic === "COMPLETED");
  assert.deepEqual(signings.map(event => [event.shipmentId, event.signingHeadlineAtMs]), [[ORDER_ID, CLOCK]],
    "only the order's signing is queued, held until a node newer than its 派送中 headline");
}

test("4039 review (2026-12-08): a held order signing whose projection lands on the number the signed parcel row already shows moves to that row and keeps waiting",
  async () => {
    seedHeldOrderBesideSignedParcel();
    await projectOrderOnScreen();
    const shipments = loadState().shipments;
    assert.equal(shipments.find(shipment => shipment.identity.id === ORDER_ID)!.identity.projectedWaybill, WAYBILL);
    assert.ok(attachedShipmentIds(shipments).has(ORDER_ID), "the order row is attached behind the parcel row");
    await movedCardWaitsThenPostsOnce(`interface5:account:${WAYBILL}`);
  });

/** Widget rounds release the held manual signing, but its post fails: the decided card stays queued, released. */
async function releaseWithFailedPost(): Promise<ShipmentNotificationEvent> {
  const host = globalThis as unknown as { Notification: { schedule: (event: unknown) => Promise<void> } };
  const schedule = host.Notification.schedule;
  host.Notification.schedule = async () => { throw new Error("Synthetic post failure"); };
  try {
    await backgroundDrains(3);
  } finally {
    host.Notification.schedule = schedule;
  }
  const [released] = loadState().pendingNotifications!;
  assert.equal(released.signingReleased, true, "the release was decided and stored before the post");
  assert.deepEqual(scheduled, []);
  return released;
}

test("4039 review (2026-12-08): a decided release whose post failed moves with the row the account list takes over and goes out once",
  async () => {
    seedHeldManualSigning();
    const released = await releaseWithFailedPost();
    await accountListRound([signedListRecord], NOW + 4 * 31_000);
    assert.deepEqual(loadState().shipments.map(shipment => shipment.identity.id), [`interface5:account:${WAYBILL}`],
      "the account row took over the manual row");
    assert.deepEqual(signedCards().map(card => [card.title, card.body]), [[released.title, released.body]],
      "the decided card, as decided");
    assert.equal((scheduled[0] as { userInfo?: { shipment?: string } }).userInfo?.shipment,
      `interface5:account:${WAYBILL}`, "posted for the row that shows the parcel");
    assert.deepEqual(loadState().pendingNotifications, []);
    for (let round = 5; round <= 7; round++) await accountListRound([signedListRecord], NOW + round * 31_000);
    assert.equal(scheduled.length, 1, "exactly one card");
  });

test("4039 review (2026-12-08), N2: a decided release on a manual row that a JD order projection takes over is retired with one log line when the order row is not signed",
  async () => {
    setDiagnosticsEnabled(true);
    seedHeldManualSigningBesideOrder(false);
    await releaseWithFailedPost();
    await projectOrderOnScreen();
    assert.equal(shipmentPresentationStatus(loadState().shipments.find(shipment => shipment.identity.id === ORDER_ID)!)
      .semantic, "TRANSIT", "the row shown for the parcel says 运输中");
    assert.deepEqual(loadState().pendingNotifications, [], "retired explicitly in the pass that took the row over");
    assert.equal(retiredLines("retired_not_signed").length, 1, "one log line");
    await backgroundDrains();
    assert.deepEqual(scheduled, [], "the decided card is not posted for a row that does not show 已签收");
  });

/**
 * C1: the parcel row's own signing card already went out (released at once: its signing node is newer than 派送中).
 * The same phone's JD order, not projected yet, then goes 配送中 → 已签收 at its unchanged clock: held on the order row.
 */
async function seedHeldOrderBesidePostedParcel(): Promise<void> {
  const LATER = CLOCK + 10 * 60_000;
  saveState({ ...emptyState(), shipments: [row(delivering())], bindings: BINDINGS, feedSlotRebuiltAtMs: OLDER },
    NOW - 150_000, { notifyChanges: true });
  const signed = feed("COMPLETED", LATER, [node(LATER, SIGNED, "COMPLETED"), node(CLOCK, HEADLINE),
    node(OLDER, PICKUP, "PICKED")]);
  saveState({ ...loadState(), shipments: [{ ...loadState().shipments[0], timeline: signed, sourceTimeline: signed }] },
    NOW - 140_000, { notifyChanges: true });
  await inForegroundApp(() => replayPendingShipmentNotifications());
  assert.deepEqual(signedCards().map(card => card.body), [SIGNED], "the parcel row's own signing card went out");
  for (const [orderSigned, at] of [[false, NOW - 100_000], [true, NOW - 90_000]] as const) {
    const parcel = parseAccountSyncResult("interface5", { code: 0, data: { expressList: [heldOrderRecord(orderSigned)] } })
      .parcels[0];
    const stored = loadState().shipments.find(shipment => shipment.identity.id === ORDER_ID);
    const order = applyAccountShipment(stored, parcelToShipment(parcel, [PHONE], at)!, at);
    saveState({ ...loadState(), shipments: [...loadState().shipments.filter(shipment => shipment.identity.id !== ORDER_ID),
      order] }, at, { notifyChanges: true });
  }
  saveOrderProjectionReferences([{ ownerId: ORDER_ID, source: "interface5", url: ORDER_REFERENCE }], NOW - 80_000);
  assert.deepEqual(loadState().pendingNotifications!.map(event => [event.shipmentId, event.signingHeadlineAtMs]),
    [[ORDER_ID, CLOCK]], "only the order's signing is queued, held");
}

test("4039 review (2026-12-08), C1: when the row that now shows the parcel already posted its own signing card, the moved card is retired with one log line, not posted again",
  async () => {
    setDiagnosticsEnabled(true);
    await seedHeldOrderBesidePostedParcel();
    await projectOrderOnScreen();
    assert.ok(attachedShipmentIds(loadState().shipments).has(ORDER_ID), "the order row is attached behind the parcel row");
    assert.deepEqual(loadState().pendingNotifications, [], "retired in the pass that attached the order");
    assert.equal(retiredLines("retired_signing_posted").length, 1, "one log line");
    await backgroundDrains();
    assert.deepEqual(signedCards().map(card => card.body), [SIGNED], "only the parcel row's own card, once");
  });

test("4039 review (2026-12-08), N2: when the row that takes the manual row over is attached behind the row that shows the number, the card goes on to that row, and is retired with one log line while that row is not signed",
  async () => {
    setDiagnosticsEnabled(true);
    // The parcel's account row shows the number from the start, at 派送中; the manual row beside it holds its signing.
    saveState({ ...emptyState(), shipments: [manualRow(delivering()), row(delivering())], bindings: BINDINGS,
      feedSlotRebuiltAtMs: OLDER }, NOW - 120_000);
    saveState({ ...loadState(), shipments: loadState().shipments.map(shipment => shipment.identity.manuallyAdded
      ? manualRow(signedFeed()) : shipment) }, NOW - 90_000, { notifyChanges: true });
    const manualId = loadState().shipments.find(shipment => shipment.identity.manuallyAdded)!.identity.id;
    assert.deepEqual(loadState().pendingNotifications!.map(event => [event.shipmentId, event.signingHeadlineAtMs]),
      [[manualId, CLOCK]], "the manual row's signing is held");
    // The same phone's JD order, not projected yet, learns that number: it absorbs the manual row, but the account row
    // had the number first, so the order row attaches behind it.
    const order = parseAccountSyncResult("interface5", { code: 0, data: { expressList: [orderRecord(true)] } }).parcels[0];
    const orderRow = applyAccountShipment(undefined, parcelToShipment(order, [PHONE], NOW - 80_000)!, NOW - 80_000);
    saveState({ ...loadState(), shipments: [...loadState().shipments, orderRow] }, NOW - 80_000);
    saveOrderProjectionReferences([{ ownerId: ORDER_ID, source: "interface5", url: ORDER_REFERENCE }], NOW - 80_000);
    await projectOrderOnScreen();
    assert.ok(attachedShipmentIds(loadState().shipments).has(ORDER_ID), "the order row is attached behind the account row");
    assert.deepEqual(loadState().pendingNotifications, [], "retired in the pass that took the manual row over");
    // 4039 review (2026-12-08): the checks read the account row shown for the number, which shows 派送中.
    assert.equal(retiredLines("retired_not_signed").length, 1, "one log line");
    assert.equal(retiredLines("retired_not_shown").length, 0);
    await backgroundDrains();
    assert.deepEqual(scheduled, []);
  });

test("4039 review (2026-12-08), N1: when the enhanced detail metadata gives the signed JD order the number of a manual row whose signing is held, the card moves to the order row and keeps waiting there",
  async () => {
    const manualId = seedHeldManualSigningBesideOrder(true);
    const parsed = parseAccountSyncResult("interface5", { code: 0, data: { expressList: [orderRecord(true)] } }).parcels[0];
    const metadata = { ...parsed, enhancedMode: true as const, waybill: WAYBILL, courierCode: "ZTO", companyName: "中通快递" };
    const order = loadState().shipments.find(shipment => shipment.identity.id === ORDER_ID)!;
    const enriched = applyEnhancementMetadata(order, metadata, NOW);
    assert.equal(enriched.identity.projectedWaybill, WAYBILL, "the metadata gives the order its number");
    // The detail refresh commits the enriched row; nothing absorbs the manual row, which the list now hides.
    saveState({ ...loadState(), shipments: loadState().shipments.map(shipment =>
      shipment.identity.id === ORDER_ID ? enriched : shipment) }, NOW);
    assert.ok(loadState().shipments.some(shipment => shipment.identity.id === manualId), "the manual row stays stored");
    assert.ok(!visibleShipments(loadState(), NOW).some(shipment => shipment.identity.id === manualId),
      "hidden behind the order row that shows its number");
    await backgroundDrains(1);
    await movedCardWaitsThenPostsOnce(ORDER_ID);
  });

/**
 * The reverse shape: the parcel's own account row holds the signing (or a decided release), and the same phone's JD
 * order learns that number afterwards. The account row had the number first, so it stays shown and the order attaches
 * behind it: the card stays with the account row.
 */
function seedHeldParcelBesideOrder(): void {
  seedSigning();
  const order = parseAccountSyncResult("interface5", { code: 0, data: { expressList: [heldOrderRecord(true)] } })
    .parcels[0];
  const orderRow = applyAccountShipment(undefined, parcelToShipment(order, [PHONE], NOW - 80_000)!, NOW - 80_000);
  saveState({ ...loadState(), shipments: [...loadState().shipments, orderRow] }, NOW - 80_000);
  saveOrderProjectionReferences([{ ownerId: ORDER_ID, source: "interface5", url: ORDER_REFERENCE }], NOW - 80_000);
}

test("4039 review (2026-12-08): when a JD order learns the number of a parcel row whose signing is held, the parcel row keeps it and it goes out once",
  async () => {
    seedHeldParcelBesideOrder();
    const parcelId = `interface5:account:${WAYBILL}`;
    await projectOrderOnScreen();
    const shipments = loadState().shipments;
    assert.equal(shipments.find(shipment => shipment.identity.id === ORDER_ID)!.identity.projectedWaybill, WAYBILL);
    assert.deepEqual([...attachedShipmentIds(shipments)], [ORDER_ID], "the order attaches; the parcel row stays shown");
    assert.deepEqual(loadState().pendingNotifications!.filter(event => event.semantic === "COMPLETED")
      .map(event => [event.shipmentId, event.signingHeadlineAtMs]), [[parcelId, CLOCK]], "still held on the parcel row");
    await backgroundDrains();
    assert.deepEqual(signedCards().map(card => card.body), [HEADLINE], "the fallback releases it once");
    assert.equal((scheduled[0] as { userInfo?: { shipment?: string } }).userInfo?.shipment, parcelId);
  });

test("4039 review (2026-12-08): when a JD order learns the number of a parcel row whose release is decided but not posted, the card goes out once",
  async () => {
    seedHeldParcelBesideOrder();
    const released = await releaseWithFailedPost();
    await projectOrderOnScreen();
    assert.deepEqual(signedCards().map(card => [card.title, card.body]), [[released.title, released.body]]);
    assert.equal((scheduled[0] as { userInfo?: { shipment?: string } }).userInfo?.shipment,
      `interface5:account:${WAYBILL}`);
    await backgroundDrains();
    assert.equal(scheduled.length, 1, "exactly one card");
  });

/** An SF-channel account record of WAYBILL, 已签收 at the unchanged clock (SF source rows keep the SF rule). */
const sfSignedListRecord = { ...signedListRecord, provider: "ShunFeng" };

test("4039 review (2026-12-08): an SF-channel account row that takes over a manual row with an open hold keeps that signing waiting",
  async () => {
    seedHeldManualSigning();
    await accountListRound([sfSignedListRecord], NOW);
    const [account] = loadState().shipments;
    assert.deepEqual(loadState().shipments.map(shipment => shipment.identity.id), [`interface5:account:${WAYBILL}`],
      "the SF-channel account row took over the manual row");
    assert.ok(isShunFengSourceShipment(account), "an SF source row");
    await movedCardWaitsThenPostsOnce(account.identity.id);
  });

test("4039 review (2026-12-08): when the account row that takes over a held manual signing still waits for its carrier, the signing waits with it and keeps waiting once the carrier is matched",
  async () => {
    seedHeldManualSigning();
    // The list absorbs the manual row but names the carrier only by a raw code the app does not know (T23).
    const rawCode = { ...signedListRecord, provider: "SYNTHETICKD", cpCode: "SYNTHETICKD", name: "SYNTHETICKD" };
    await accountListRound([rawCode], NOW);
    const accountId = `interface5:account:${WAYBILL}`;
    assert.deepEqual(loadState().shipments.map(shipment => shipment.identity.id), [accountId]);
    assert.deepEqual(loadState().pendingNotifications!.map(event => [event.shipmentId, event.awaitingCarrier]),
      [[accountId, true]], "the signing moved to the account row and waits for its carrier there, not deleted");
    for (let round = 1; round <= 3; round++) await accountListRound([rawCode], NOW + round * 31_000);
    assert.equal(scheduled.length, 0, "no card while the carrier is not matched (T23)");
    await accountListRound([signedListRecord], NOW + 200_000);
    await movedCardWaitsThenPostsOnce(accountId, NOW + 200_000);
  });

/**
 * A round queues 派送中 for the row; meanwhile the app stores the signing, and the round's next
 * checkpoint writes the same signed row. `appSigning` makes the app's signing a carrier-held one or a released one.
 */
async function roundMeetsAppSigning(appSigning: "carrier" | "released", roundEventPosted = false): Promise<void> {
  setDiagnosticsEnabled(true);
  const initial = saveState({ ...emptyState(), shipments: [row(feed("TRANSIT", OLDER, [node(OLDER, PICKUP, "PICKED")]))],
    bindings: BINDINGS }, NOW - 120_000);
  const context = { previousById: new Map(initial.shipments.map(shipment => [shipment.identity.id, shipment])),
    batchId: "synthetic-round" };
  saveState({ ...initial, shipments: [{ ...initial.shipments[0], timeline: delivering(), sourceTimeline: delivering() }] },
    NOW - 90_000, { notifyChanges: true, context });
  if (roundEventPosted) {
    // The app's drain already posted the round's 派送中.
    await inForegroundApp(() => replayPendingShipmentNotifications());
    assert.deepEqual(scheduled.map(card => card.title.endsWith("派送中")), [true]);
    scheduled.length = 0;
  }
  const signed = feed("COMPLETED", NEWER, [node(NEWER, SIGNED), node(CLOCK, HEADLINE), node(OLDER, PICKUP, "PICKED")]);
  const app = loadState();
  const appRow = { ...app.shipments[0], timeline: signed, sourceTimeline: signed };
  saveState({ ...app, shipments: [appSigning === "carrier"
    // The app's write has no carrier yet: its signing waits for the carrier (T23).
    ? { ...appRow, identity: { ...appRow.identity, courierCode: "", rawCourierCode: "", companyName: "" } }
    : appRow] }, NOW - 30_000, { notifyChanges: true });
  const appEvent = loadState().pendingNotifications!.find(event => event.semantic === "COMPLETED")!;
  if (appSigning === "carrier") {
    assert.equal(appEvent.awaitingCarrier, true, "the app's signing waits for its carrier");
  } else {
    // A drain released it (the hold fields go) and has not posted it yet.
    const { signingHeadlineAtMs: _at, signingHeadlineText: _text, signingHeldAtMs: _held, signingShownAtMs: _shownAt,
      signingShownText: _shownText, ...rest } = appEvent;
    releaseShipmentNotificationSnapshot({ ...rest, signingReleased: true }, NOW - 20_000);
  }
  const latest = loadState();
  saveState({ ...latest, shipments: [{ ...row(signed), identity: { ...initial.shipments[0].identity } }] }, NOW,
    { notifyChanges: true, context });
  await inForegroundApp(() => replayPendingShipmentNotifications());
}

test("4039 review (2026-12-08): a round's earlier event meets the app's signing that waits for its carrier: exactly one card, at once",
  async () => {
    await roundMeetsAppSigning("carrier");
    // The app's signing is the card: its hold waits for a node newer than 派送中, and the stored signing node is one.
    assert.deepEqual(signedCards().map(card => card.body), [SIGNED], "neither card is dropped; it goes out at once");
    await backgroundDrains();
    assert.equal(scheduled.length, 1, "exactly one card");
    assert.deepEqual(loadState().pendingNotifications, []);
  });

test("4039 review (2026-12-08): a round's earlier event meets the app's released, unposted signing: exactly one card (HEAD sent two)",
  async () => {
    await roundMeetsAppSigning("released");
    await backgroundDrains();
    assert.deepEqual(signedCards().map(card => card.body), [SIGNED], "the released card, once");
    assert.equal(scheduled.length, 1);
    assert.ok(readDiagnostics().some(entry => entry.details?.skipReason === "signing_queued"),
      "the round's event that gave way is logged");
    assert.deepEqual(loadState().pendingNotifications, []);
  });

test("4039 review (2026-12-08): when the round's earlier event was already posted, the app's signing that waits for its carrier is kept",
  async () => {
    await roundMeetsAppSigning("carrier", true);
    await backgroundDrains();
    assert.equal(signedCards().length, 1, "the app's signing goes out once its carrier is known");
    assert.equal(scheduled.length, 1);
    assert.deepEqual(loadState().pendingNotifications, []);
  });

test("4039 review (2026-12-08): a status that flips back at the same clock does not regain attempts: at most three forced refreshes per status",
  () => {
    saveState({ ...emptyState(), shipments: [row(delivering())], bindings: BINDINGS }, NOW - 3_600_000);
    const id = loadState().shipments[0].identity.id;
    const used = new Map<string, number>();
    let at = NOW - 3_600_000;
    // Six flips between 已签收 and 派送中, the clock unchanged; four foreground passes after each.
    for (let flip = 0; flip < 6; flip++) {
      const timeline = flip % 2 ? delivering() : signedFeed();
      at += 1_000;
      saveState({ ...loadState(), shipments: [{ ...loadState().shipments[0], timeline, sourceTimeline: timeline }] }, at);
      const marked = loadState().shipments[0];
      assert.equal(marked.staleStatusClock?.semantic, timeline.semantic, "R1 marks each flip at the unchanged clock");
      for (let pass = 0; pass < 4; pass++) {
        at += 31_000;
        const due = statusAlignmentDue(marked, at, loadAlignmentRecords());
        if (!due) continue;
        assert.equal(finishAlignmentAttempt(id, reserveAlignmentAttempt(id, due.times, at, 30_000), false, null), true);
        used.set(timeline.semantic, (used.get(timeline.semantic) ?? 0) + 1);
      }
    }
    assert.deepEqual(Object.fromEntries(used), { COMPLETED: 3, DELIVERY: 3 }, "three per distinct status, not per flip");
    const record = parseAlignmentAttempt(loadAlignmentRecords()[rowLedgerKey(id)])!;
    assert.deepEqual([record.times, ...(record.groups || []).map(group => group.times)].map(times => times.split("|")
      .slice(3).join("|")).sort(), ["", "clock:COMPLETED", "clock:DELIVERY"],
      "the stored groups: the shared plain total and one per distinct status");
    assert.equal(alignmentGroupRecord(record, alignmentGroupBase(record.times))?.attempts, 6, "the plain total is shared");
  });

test("4039 review (2026-12-08), after the Pipi re-review: at one clock 派送中 that used its three attempts, then 已揽收, then 派送中 again gets none back; nor does the plain group after a marked one",
  () => {
    // The headline lags the status by half an hour, so the plain S|H|D (what widget and App Intent hosts read, without
    // the R1 marker) is out of step too.
    const LAG = CLOCK - 30 * 60_000;
    const at = (semantic: StatusSemantic) => feed(semantic, CLOCK, [node(LAG, HEADLINE), node(OLDER, PICKUP, "PICKED")]);
    saveState({ ...emptyState(), shipments: [row(at("TRANSIT"))], bindings: BINDINGS }, NOW - 3_600_000);
    const id = loadState().shipments[0].identity.id;
    let clock = NOW - 3_600_000;
    const claims = (shipment: Shipment, passes: number) => {
      let used = 0;
      for (let pass = 0; pass < passes; pass++) {
        clock += 31_000;
        const due = statusAlignmentDue(shipment, clock, loadAlignmentRecords());
        if (!due) continue;
        assert.equal(finishAlignmentAttempt(id, reserveAlignmentAttempt(id, due.times, clock, 30_000), false, null), true);
        used++;
      }
      return used;
    };
    const becomes = (semantic: StatusSemantic) => {
      clock += 1_000;
      const timeline = at(semantic);
      saveState({ ...loadState(), shipments: [{ ...loadState().shipments[0], timeline, sourceTimeline: timeline }] },
        clock);
      const marked = loadState().shipments[0];
      assert.equal(marked.staleStatusClock?.semantic, semantic, "R1 marks the change at the unchanged clock");
      return marked;
    };
    const plain = (shipment: Shipment) => withoutStaleStatusClock(shipment);
    assert.equal(claims(plain(loadState().shipments[0]), 5), 3, "the plain group: three attempts");
    const delivery = becomes("DELIVERY");
    assert.equal(claims(delivery, 5), 3, "派送中 at that clock: its own three");
    assert.equal(claims(plain(delivery), 3), 0, "the plain group gets none back after the marked one");
    assert.equal(claims(becomes("PICKED"), 1), 1, "已揽收 at that clock: one of its own");
    const back = becomes("DELIVERY");
    assert.equal(claims(back, 4), 0, "派送中 again: none back");
    assert.equal(claims(plain(back), 3), 0, "nor the plain group");
    const record = parseAlignmentAttempt(loadAlignmentRecords()[rowLedgerKey(id)])!;
    assert.deepEqual([record.times, ...(record.groups || []).map(group => group.times)].map(times => times.split("|")
      .slice(3).join("|")).sort(), ["", "clock:DELIVERY", "clock:PICKED"]);
    assert.equal(alignmentGroupRecord(record, alignmentGroupBase(record.times))?.attempts, 7,
      "the plain total: three plain, three 派送中, one 已揽收");
  });

test("4039 review (2026-12-08): no list reading is stored or reused while a clock on the row is later than now", () => {
  const AHEAD = NOW + 10 * 60_000;
  // The carrier's clock runs ahead: its newest node is ten minutes later than the phone's now.
  const signedWith = (pickup: string) => feed("COMPLETED", CLOCK,
    [node(AHEAD, SIGNED), node(CLOCK, HEADLINE), node(OLDER, pickup, "PICKED")]);
  const save = (pickup: string, at: number, reading?: Shipment["rawListStatus"]) => {
    Date.now = () => at;
    const current = loadState();
    const timeline = signedWith(pickup);
    const shipment = { ...current.shipments[0], timeline, sourceTimeline: timeline,
      ...(reading ? { rawListStatus: reading } : {}) };
    return saveState({ ...current, shipments: [shipment] }, at).shipments[0];
  };
  saveState({ ...emptyState(), shipments: [row(signedWith(PICKUP))], bindings: BINDINGS }, NOW);
  assert.equal(save(`${PICKUP} (1)`, NOW).rawListStatus, undefined, "read, but not stored, while the node is ahead");
  // Once the phone's clock has passed the node, the same kind of save stores its reading.
  const stored = save(`${PICKUP} (2)`, AHEAD + 60_000).rawListStatus!;
  assert.deepEqual({ semantic: stored.semantic, statusAtMs: stored.statusAtMs }, { semantic: "COMPLETED", statusAtMs: CLOCK });
  // The phone's clock goes back behind the node. A reading stored with these very inputs (here one that says 派送中) is
  // not reused: the next refetch at the same clock is not compared against it.
  save(`${PICKUP} (2)`, NOW, { ...stored, semantic: "DELIVERY" });
  const next = save(`${PICKUP} (3)`, NOW);
  assert.equal(next.staleStatusClock, undefined, "compared against a fresh reading, not the stored 派送中");
});

test("4039 review (2026-12-08): while the phone's clock is behind the feed's capture, a stored reading of the same inputs is not reused for a marked row",
  () => {
    const signed = seedSigning();
    assert.equal(signed.staleStatusClock?.semantic, "COMPLETED", "R1 marked the row");
    const reading = loadState().shipments[0].rawListStatus!;
    assert.equal(reading.semantic, "COMPLETED");
    // The phone's clock goes back behind the feed's capture (successAtMs = NOW). A reading of these very inputs that
    // says 派送中 rides on the row, then on the stored row only.
    const behind = NOW - 10 * 60_000;
    Date.now = () => behind;
    const forged = { ...reading, semantic: "DELIVERY" as const };
    const own = saveState({ ...loadState(), shipments: [{ ...loadState().shipments[0], rawListStatus: forged }] }, behind)
      .shipments[0];
    assert.equal(own.staleStatusClock?.semantic, "COMPLETED", "the row's own stored reading is not reused");
    // That save kept the reading the row carried: the stored row now holds the 派送中 one. The next save's row has none.
    assert.equal(loadState().shipments[0].rawListStatus?.semantic, "DELIVERY");
    const { rawListStatus: _carried, ...bare } = loadState().shipments[0];
    const stored = saveState({ ...loadState(), shipments: [bare] }, behind).shipments[0];
    assert.equal(stored.staleStatusClock?.semantic, "COMPLETED", "nor the stored row's, for an unchanged row");
  });

test("4039 review (2026-12-08), saveState cost: a capture clock is hashed only as whether it is at or after the feed's completion", () => {
  // The feed signed at CLOCK; the row's Kuaidi100 package was captured before that, then refetched twice.
  const signed = signedFeed();
  const detail = (successAtMs: number) => ({ ...signed, provider: "k100_h5", structuredStatus: false,
    semantic: "UNKNOWN" as const, successAtMs });
  const save = (successAtMs: number, sourceSuccessAtMs: number) => {
    const current = loadState();
    const source = { ...signed, successAtMs: sourceSuccessAtMs };
    return saveState({ ...current, shipments: [{ ...current.shipments[0], timeline: source, sourceTimeline: source,
      manualTimelines: [detail(successAtMs)] }] }, NOW).shipments[0];
  };
  saveState({ ...emptyState(), shipments: [{ ...row(delivering()), manualTimelines: [detail(CLOCK - 60_000)] }],
    bindings: BINDINGS }, NOW);
  const before = save(CLOCK - 60_000, NOW - 60_000).rawListStatus!;
  assert.ok(before, "the change was read and its reading stored");
  // A list round refetches the row: every capture clock moves, none crosses the completion. Same inputs, same reading.
  assert.equal(save(CLOCK - 30_000, NOW - 30_000).rawListStatus?.inputs, before.inputs, "kept without a new reading");
  // A capture at or after the completion is a different input for the reading (capturedAtOrAfterCompletion).
  assert.notEqual(save(CLOCK + 60_000, NOW).rawListStatus?.inputs, before.inputs);
});

// ---------------------------------------------------------------- 4039 review (2026-12-08), round 7 ----------------
/** Each signing card posted, as [row id, body]. */
const signedCardRows = () => signedCards().map(card =>
  [(card as { userInfo?: { shipment?: string } }).userInfo?.shipment, card.body]);

test("4039 review (2026-12-08), C1: the posted record holds while the row stays signed, though a later signed node moves its status clock; it clears when the row leaves 已签收",
  async () => {
    setDiagnosticsEnabled(true);
    await seedHeldOrderBesidePostedParcel();
    const parcelId = `interface5:account:${WAYBILL}`;
    const LATER = CLOCK + 10 * 60_000, LATER2 = CLOCK + 20 * 60_000;
    // The parcel row, signed and posted, gets a later signed node: its status clock moves on, it stays 已签收.
    const moved = feed("COMPLETED", LATER2, [node(LATER2, "Synthetic parcel moved to the locker", "COMPLETED"),
      node(LATER, SIGNED, "COMPLETED"), node(CLOCK, HEADLINE), node(OLDER, PICKUP, "PICKED")]);
    saveState({ ...loadState(), shipments: loadState().shipments.map(shipment => shipment.identity.id === parcelId
      ? { ...shipment, timeline: moved, sourceTimeline: moved } : shipment) }, NOW - 70_000, { notifyChanges: true });
    assert.equal(loadState().shipments.find(shipment => shipment.identity.id === parcelId)!.timeline.statusEventAtMs,
      LATER2);
    await projectOrderOnScreen();
    await backgroundDrains();
    assert.deepEqual(signedCardRows(), [[parcelId, SIGNED]], "the parcel's own card only");
    assert.equal(retiredLines("retired_signing_posted").length, 1, "the moved card is retired with one line");
    assert.equal(signingPostedFor(parcelId), true);
    // The row leaves 已签收: the record goes with it.
    saveState({ ...loadState(), shipments: loadState().shipments.map(shipment => shipment.identity.id === parcelId
      ? { ...shipment, timeline: delivering(), sourceTimeline: delivering() } : shipment) }, NOW + 60_000);
    assert.notEqual(shipmentPresentationStatus(loadState().shipments.find(shipment =>
      shipment.identity.id === parcelId)!).semantic, "COMPLETED");
    assert.equal(signingPostedFor(parcelId), false, "cleared once the row is not signed");
  });

test("4039 review (2026-12-08): when the order row that absorbs the held manual signing attaches behind the signed parcel row, the card goes on to the parcel row and goes out once",
  async () => {
    setDiagnosticsEnabled(true);
    // The parcel row is first seen signed (no card of its own); the manual row beside it holds its signing.
    saveState({ ...emptyState(), shipments: [manualRow(delivering()), row(signedFeed())], bindings: BINDINGS,
      feedSlotRebuiltAtMs: OLDER }, NOW - 120_000);
    saveState({ ...loadState(), shipments: loadState().shipments.map(shipment => shipment.identity.manuallyAdded
      ? manualRow(signedFeed()) : shipment) }, NOW - 90_000, { notifyChanges: true });
    assert.deepEqual(loadState().pendingNotifications!.map(event => [event.shipmentId, event.signingHeadlineAtMs]),
      [[`interface5:manual:${WAYBILL}`, CLOCK]], "the manual row's signing is held");
    // The same phone's JD order learns the number: the projection absorbs the manual row, and the order row attaches
    // behind the parcel row, which had the number first.
    const order = parseAccountSyncResult("interface5", { code: 0, data: { expressList: [orderRecord(true)] } }).parcels[0];
    const orderRow = applyAccountShipment(undefined, parcelToShipment(order, [PHONE], NOW - 80_000)!, NOW - 80_000);
    saveState({ ...loadState(), shipments: [...loadState().shipments, orderRow] }, NOW - 80_000);
    saveOrderProjectionReferences([{ ownerId: ORDER_ID, source: "interface5", url: ORDER_REFERENCE }], NOW - 80_000);
    await projectOrderOnScreen();
    await backgroundDrains();
    assert.ok(attachedShipmentIds(loadState().shipments).has(ORDER_ID), "the order row is attached");
    assert.deepEqual(signedCardRows(), [[`interface5:account:${WAYBILL}`, HEADLINE]], "one card, on the parcel row");
    assert.equal(readDiagnostics().filter(entry => String(entry.details?.skipReason || "").startsWith("retired")).length,
      0);
  });

test("4039 review (2026-12-08): a release commit decided on the taken-over row's copy keeps the event the takeover moved, and its card goes out once on the row that shows the parcel",
  async () => {
    setDiagnosticsEnabled(true);
    const held = seedHeldManualSigning();
    const { signingHeadlineAtMs: _at, signingHeadlineText: _text, signingHeldAtMs: _heldAt, signingShownAtMs: _shownAt,
      signingShownText: _shown, ...rest } = held;
    // Another process decided the release on the manual row's copy before this one's takeover moved the event.
    const staleRelease = { ...rest, signingReleased: true } as ShipmentNotificationEvent;
    const host = globalThis as unknown as { Notification: { schedule: (event: unknown) => Promise<void> } };
    const schedule = host.Notification.schedule;
    host.Notification.schedule = async () => { throw new Error("Synthetic post failure"); };
    try { await accountListRound([signedListRecord], NOW); } finally { host.Notification.schedule = schedule; }
    const accountId = `interface5:account:${WAYBILL}`;
    const where = () => loadState().pendingNotifications!.map(event => [event.id === held.id, event.shipmentId]);
    assert.deepEqual(where(), [[true, accountId]], "the takeover moved the event");
    releaseShipmentNotificationSnapshot(staleRelease, NOW + 1_000);
    assert.deepEqual(where(), [[true, accountId]], "the stale release commit keeps the moved event");
    await backgroundDrains();
    assert.deepEqual(signedCardRows(), [[accountId, HEADLINE]]);
    assert.deepEqual(loadState().pendingNotifications, []);
  });

test("4039 review (2026-12-08): an SF account row that signs in the round that takes over a held manual signing merges the moved card into its own hold; nothing goes out at once, then one card under the SF rule",
  async () => {
    setDiagnosticsEnabled(true);
    saveState({ ...emptyState(), shipments: [manualRow(delivering()), row(delivering(), "ShunFeng")], bindings: BINDINGS,
      feedSlotRebuiltAtMs: OLDER }, NOW - 120_000);
    saveState({ ...loadState(), shipments: loadState().shipments.map(shipment => shipment.identity.manuallyAdded
      ? manualRow(signedFeed()) : shipment) }, NOW - 90_000, { notifyChanges: true });
    await accountListRound([sfSignedListRecord], NOW);
    const accountId = `interface5:account:${WAYBILL}`;
    assert.deepEqual(signedCards(), [], "no card at once with the 派送中 headline");
    assert.deepEqual(loadState().pendingNotifications!.map(event => [event.shipmentId, Number(event.signingHeadlineAtMs) > 0,
      event.signingReleased ?? false]), [[accountId, true, false]], "the account row's own hold is the one card");
    assert.ok(readDiagnostics().some(entry => entry.details?.skipReason === "signing_superseded"), "the merge is logged");
    for (let round = 1; round <= 4; round++) await accountListRound([sfSignedListRecord], NOW + round * 31_000);
    await backgroundDrains(4);
    assert.equal(signedCardRows().length, 1, "one card, from the account row's own hold and its fallback");
    assert.equal(signedCardRows()[0][0], accountId);
  });

test("4039 review (2026-12-08): a foreground claim whose times are stale (the row changed between the sweep and the dispatch) is refused, so a spent set gets no attempts back",
  async () => {
    setDiagnosticsEnabled(true);
    const LAG = CLOCK - 30 * 60_000;
    const spent = feed("DELIVERY", CLOCK, [node(LAG, HEADLINE), node(OLDER, PICKUP, "PICKED")]);
    const other = feed("DELIVERY", CLOCK + 5 * 60_000, [node(LAG, HEADLINE), node(OLDER, PICKUP, "PICKED")]);
    saveState({ ...emptyState(), shipments: [row(spent)], bindings: BINDINGS }, NOW - 3_600_000);
    const write = (timeline: TimelinePackage, at: number) => saveState({ ...loadState(), shipments: [{
      ...loadState().shipments[0], timeline, sourceTimeline: timeline }] }, at);
    let at = NOW - 3_600_000, claimed = 0;
    const pass = (beforeDispatch?: () => void) => {
      at += 31_000;
      return runStatusAlignmentPass({}, { appHost: () => true, busy: () => false, now: () => at,
        refresh: async (_id, beforeQuery) => {
          beforeDispatch?.();
          beforeQuery();
          claimed++;
          return { state: loadState() };
        } });
    };
    for (let round = 0; round < 4; round++) await pass();
    assert.equal(claimed, 3, "the set's three attempts are spent");
    // The sweep reads the row at another set; a write puts it back on the spent set before the dispatch.
    write(other, at + 1_000);
    const stale = await pass(() => write(spent, at));
    assert.equal(stale.result, "nothing_due");
    assert.equal(claimed, 3, "the stale claim sent nothing");
    assert.ok(readDiagnostics().some(entry => entry.details?.skipReason === "stale_target"));
    for (let round = 0; round < 3; round++) await pass();
    assert.equal(claimed, 3, "the spent set got no attempts back");
  });

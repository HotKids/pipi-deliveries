import assert from "node:assert/strict";
import test from "node:test";
import type { Shipment } from "../models.ts";
import { memory, NOW } from "./state-storage-mock.ts";
import {
  commitRefreshState, commitTargetShipmentRefresh, emptyState, forceCompleteShipment, loadState,
  loadWidgetSnapshot, removeShipment, saveState, visibleShipments,
} from "../services/storage.ts";
import { isHiddenSignedShipment, shouldRefreshShipment } from "../services/status.ts";
import { runStatusAlignmentPass } from "../services/status-alignment.ts";

const DAY = 24 * 60 * 60 * 1000;

function listTime(at: number): string {
  return new Date(at + 8 * 60 * 60 * 1000).toISOString().slice(0, 19).replace("T", " ");
}

function row(kind: "account" | "manual" | "projected", at = NOW): Shipment {
  const waybill = "JD123456789000";
  const timeline = {
    provider: kind === "manual" ? "v6_query" : "interface5",
    waybill, courierCode: "JD", companyName: "京东快递", complete: true,
    structuredStatus: true, semantic: "COMPLETED" as const,
    statusEventAtMs: at, latestTimeText: listTime(at),
    latestDetail: "快件已签收", successAtMs: at,
    tracks: [{ timeText: listTime(at), timeMs: at,
      detail: "快件已签收", statusCode: "3", raw: {} }],
  };
  return {
    identity: {
      id: `interface5:${kind}:${waybill}`, bindingSource: "interface5",
      sourceOwner: kind === "manual" ? "manual" : "account", sourceId: waybill,
      courierCode: "JD", rawCourierCode: "JD", companyName: "京东快递",
      phoneTail: "", manuallyAdded: kind === "manual", createdAtMs: at - DAY,
      ...(kind === "projected" ? {
        accountOrder: true, orderId: "ORDER123456", projectedWaybill: waybill,
      } : {}),
    },
    timeline,
    ...(kind === "manual" ? { manualTimelines: [timeline] } : { sourceTimeline: timeline }),
    updatedAtMs: at,
  };
}

for (const kind of ["account", "manual", "projected"] as const) {
  test(`${kind}: hide at day 14, retain history until day 21, then delete`, () => {
    memory.clear();
    const original = saveState({ ...emptyState(), shipments: [row(kind)] }, NOW);
    assert.equal(original.shipments[0]?.settledAtMs, NOW);
    assert.equal(visibleShipments(loadState(NOW + 14 * DAY - 1), NOW + 14 * DAY - 1).length, 1);
    for (const age of [14 * DAY, 21 * DAY - 1]) {
      const state = loadState(NOW + age);
      assert.equal(state.shipments.length, 1, "hidden rows still own their history");
      assert.equal(state.shipments[0].settledAtMs, NOW);
      assert.equal(state.shipments[0].timeline.tracks.length, 1);
      assert.equal(visibleShipments(state, NOW + age).length, 0);
      assert.equal(loadWidgetSnapshot(NOW + age).rows.length, 0);
    }
    assert.equal(loadState(NOW + 21 * DAY).shipments.length, 0,
      "signed expiry overrides account and projection retention");
    assert.equal(loadState(NOW + 22 * DAY).shipments.length, 0,
      "reloading cannot restore the expired row or its embedded history");
  });
}

test("a rebuilt account row with the same displayed date cannot restart retention", () => {
  memory.clear();
  saveState({ ...emptyState(), shipments: [row("account")] }, NOW);
  const now = NOW + 15 * DAY;
  const base = loadState(now);
  const rebuilt = row("account");
  rebuilt.updatedAtMs = now;
  rebuilt.timeline.statusEventAtMs = now;
  delete rebuilt.settledAtMs;
  const state = commitRefreshState(base, { ...base, shipments: [rebuilt] }, "interface5", now).state;
  assert.equal(state.shipments[0]?.settledAtMs, NOW);
  assert.equal(visibleShipments(state, now).length, 0);
  assert.equal(loadState(NOW + 21 * DAY).shipments.length, 0);
});

test("a signed manual detail refresh with the same displayed date retains its clock and history", () => {
  memory.clear();
  saveState({ ...emptyState(), shipments: [row("manual")] }, NOW);
  const now = NOW + 15 * DAY;
  const state = loadState(now);
  const refreshed = row("manual");
  refreshed.updatedAtMs = now;
  refreshed.timeline.tracks.push({ ...refreshed.timeline.tracks[0],
    timeMs: NOW - DAY, timeText: listTime(NOW - DAY) });
  const commit = commitTargetShipmentRefresh(state, refreshed, now);
  assert.equal(commit.applied, true);
  const saved = commit.state;
  assert.equal(saved.shipments[0]?.settledAtMs, NOW);
  assert.equal(saved.shipments[0]?.timeline.tracks.length, 2);
  assert.equal(visibleShipments(saved, now).length, 0);
  assert.equal(loadState(NOW + 21 * DAY).shipments.length, 0);
});

test("forced completion uses the same fourteen plus seven day lifecycle", () => {
  memory.clear();
  const pending = row("account");
  pending.timeline.semantic = "TRANSIT";
  pending.timeline.latestDetail = "快件运输中";
  pending.timeline.tracks = [{ ...pending.timeline.tracks[0], detail: "快件运输中" }];
  saveState({ ...emptyState(), shipments: [pending] }, NOW);
  const forced = forceCompleteShipment(pending.identity.id, NOW);
  assert.equal(forced.shipments[0]?.forcedCompletedAtMs, NOW);
  assert.equal(forced.shipments[0]?.settledAtMs, NOW);
  assert.equal(loadState(NOW + 14 * DAY).shipments.length, 1);
  assert.equal(visibleShipments(loadState(NOW + 14 * DAY), NOW + 14 * DAY).length, 0);
  assert.equal(loadState(NOW + 21 * DAY).shipments.length, 0);
});

for (const kind of ["account", "manual", "projected"] as const) {
  test(`${kind}: an old displayed date is not extended by a newer local completion clock`, () => {
    memory.clear();
    const shipment = row(kind);
    shipment.settledAtMs = NOW + 15 * DAY;
    shipment.timeline.statusEventAtMs = NOW + 15 * DAY;
    shipment.updatedAtMs = NOW + 15 * DAY;
    const state = saveState({ ...emptyState(), shipments: [shipment] }, NOW + 15 * DAY);
    assert.equal(state.shipments.length, 1, "days 14–21 retain the history");
    assert.equal(state.shipments[0].timeline.latestTimeText, "2026-09-08 14:00:00");
    assert.equal(visibleShipments(state, NOW + 15 * DAY).length, 0,
      "the right-side logistics date controls visibility");
    assert.equal(loadWidgetSnapshot(NOW + 15 * DAY).rows.length, 0);
    assert.equal(loadState(NOW + 21 * DAY).shipments.length, 0,
      "deletion uses the same displayed date as visibility");
  });

  test(`${kind}: an older completion anchor cannot shorten a recent displayed date`, () => {
    memory.clear();
    const shipment = row(kind);
    shipment.settledAtMs = NOW - 22 * DAY;
    const state = saveState({ ...emptyState(), shipments: [shipment] }, NOW);
    assert.equal(state.shipments.length, 1);
    assert.equal(visibleShipments(state, NOW).length, 1);
    assert.equal(visibleShipments(loadState(NOW + 14 * DAY), NOW + 14 * DAY).length, 0);
    assert.equal(loadState(NOW + 21 * DAY).shipments.length, 0);
  });
}

test("manual sign-off does not replace the displayed date or change refresh freezing", () => {
  memory.clear();
  const pending = row("account");
  pending.timeline.semantic = "TRANSIT";
  pending.timeline.latestDetail = "快件运输中";
  pending.timeline.tracks = [{ ...pending.timeline.tracks[0], detail: "快件运输中", statusCode: "0" }];
  saveState({ ...emptyState(), shipments: [pending] }, NOW);
  const now = NOW + 15 * DAY;
  const forced = forceCompleteShipment(pending.identity.id, now);
  const shipment = forced.shipments[0];
  assert.equal(shipment.forcedCompletedAtMs, now);
  assert.equal(shipment.timeline.semantic, "COMPLETED");
  assert.equal(shipment.timeline.latestTimeText, listTime(NOW));
  assert.equal(shouldRefreshShipment(shipment, now), false);
  assert.equal(visibleShipments(forced, now).length, 0);
  assert.equal(loadState(NOW + 21 * DAY).shipments.length, 0);
});

test("retention interprets the list timezone and keeps raw seconds and milliseconds", () => {
  for (const [text, eventAt] of [
    ["2026-09-08 14:00", NOW],
    ["2026-09-08 14:00:19.123", NOW + 19_123],
    ["2026-09-08T06:00:19.123Z", NOW + 19_123],
    ["2026-09-08T14:00:19.123+08:00", NOW + 19_123],
  ] as const) {
    const shipment = row("account");
    shipment.timeline.latestTimeText = text;
    shipment.settledAtMs = NOW + DAY;
    assert.equal(isHiddenSignedShipment(shipment, eventAt + 14 * DAY - 1), false, text);
    assert.equal(isHiddenSignedShipment(shipment, eventAt + 14 * DAY), true, text);
  }
});

test("missing, invalid and future list dates preserve the existing completion fallback", () => {
  for (const text of ["", "invalid", "2026-02-30 14:00:00", listTime(NOW + DAY)]) {
    const shipment = row("account");
    shipment.timeline.latestTimeText = text;
    shipment.settledAtMs = NOW - 15 * DAY;
    assert.equal(isHiddenSignedShipment(shipment, NOW), true, text);
  }
});

test("a new query cannot extend a signed row older than twenty-one days", () => {
  memory.clear();
  for (const kind of ["account", "manual", "projected"] as const) {
    const old = row(kind, NOW - 21 * DAY);
    old.identity.createdAtMs = NOW;
    const state = saveState({ ...emptyState(), shipments: [old] }, NOW);
    assert.equal(state.shipments.length, 0, `${kind} cannot bypass the signed cutoff`);
  }
});

test("cancelled rows keep their four-hour visibility and account cache", () => {
  memory.clear();
  const cancelled = row("account");
  cancelled.timeline.semantic = "CANCELLED";
  cancelled.timeline.latestDetail = "订单已取消";
  cancelled.timeline.latestTimeText = listTime(NOW);
  cancelled.timeline.tracks = [{ ...cancelled.timeline.tracks[0], detail: "订单已取消" }];
  saveState({ ...emptyState(), shipments: [cancelled] }, NOW);
  const hiddenAt = NOW + 4 * 60 * 60 * 1000;
  assert.equal(visibleShipments(loadState(hiddenAt - 1), hiddenAt - 1).length, 1);
  assert.equal(visibleShipments(loadState(hiddenAt), hiddenAt).length, 0);
  assert.equal(loadState(NOW + 21 * DAY).shipments.length, 1);
  assert.equal(loadState(NOW + 30 * DAY).shipments.length, 0);
});

// Audit L14 / user default #4 (2026-09-25): the four hours start at the displayed logistics time (the
// signed-retention clock). This case used to assert that a cancellation displayed 15 days ago still got
// four hours from the local settle stamp; the account cache retention is unchanged.
test("the cancelled window starts at the displayed logistics time", () => {
  memory.clear();
  const cancelled = row("account");
  cancelled.timeline.semantic = "CANCELLED";
  cancelled.timeline.latestDetail = "订单已取消";
  cancelled.timeline.latestTimeText = listTime(NOW - 15 * DAY);
  cancelled.timeline.tracks = [{ ...cancelled.timeline.tracks[0], detail: "订单已取消" }];
  saveState({ ...emptyState(), shipments: [cancelled] }, NOW);
  assert.equal(visibleShipments(loadState(NOW), NOW).length, 0, "displayed 15 days ago: past its four hours");
  assert.equal(loadState(NOW + 21 * DAY).shipments.length, 1, "the account cache is still retained");
  assert.equal(loadState(NOW + 30 * DAY).shipments.length, 0);
});

test("a refresh crossing day 21 cannot recreate its expired owner", () => {
  memory.clear();
  saveState({ ...emptyState(), shipments: [row("projected")] }, NOW);
  const base = loadState(NOW + 21 * DAY - 1);
  const incoming = row("projected", NOW + 21 * DAY);
  const detail = commitTargetShipmentRefresh(base, incoming, NOW + 21 * DAY);
  assert.equal(detail.applied, false);
  assert.equal(detail.state.shipments.length, 0);
  assert.equal(commitRefreshState(base, { ...base, shipments: [incoming] },
    "interface5", NOW + 21 * DAY).state.shipments.length, 0);
});

test("actual deletion lets a newly created owner start its own terminal clock", () => {
  memory.clear();
  const original = row("account");
  saveState({ ...emptyState(), shipments: [original] }, NOW);
  removeShipment(original.identity.id, NOW + DAY);
  const next = saveState({ ...emptyState(), shipments: [row("account", NOW + 2 * DAY)] }, NOW + 2 * DAY);
  assert.equal(next.shipments[0]?.settledAtMs, NOW + 2 * DAY);
});

test("a terminal row without event time keeps one retention clock without freezing", () => {
  memory.clear();
  const untimed = (at: number) => {
    const shipment = row("account", at);
    shipment.timeline.statusEventAtMs = null;
    shipment.timeline.latestTimeText = "";
    shipment.timeline.tracks = [];
    return shipment;
  };
  const initial = saveState({ ...emptyState(), shipments: [untimed(NOW)] }, NOW);
  assert.equal(initial.shipments[0]?.settledAtMs, NOW);
  assert.equal(shouldRefreshShipment(initial.shipments[0], NOW), true);
  for (const age of [DAY, 14 * DAY, 21 * DAY - 1]) {
    const now = NOW + age;
    const base = loadState(now);
    assert.equal(base.shipments[0]?.settledAtMs, NOW);
    const commit = commitRefreshState(base, { ...base, shipments: [untimed(now)] }, "interface5", now);
    assert.equal(commit.applied, true);
    const current = commit.state.shipments[0];
    assert.equal(current?.settledAtMs, NOW, "an untimed feed must not restart retention");
    assert.equal(current.timeline.statusEventAtMs, null);
    assert.equal(shouldRefreshShipment(current, now), true,
      "the local retention timestamp is not provider evidence for freezing");
    assert.equal(visibleShipments(commit.state, now).length, age < 14 * DAY ? 1 : 0);
  }
  assert.equal(loadState(NOW + 21 * DAY).shipments.length, 0);
});

test("hidden signed rows stay in the notification baseline without replaying their old event", () => {
  memory.clear();
  const signed = row("account");
  const active = row("account");
  active.identity.id = "interface5:account:ACTIVE";
  active.identity.sourceId = "JD123456789001";
  active.timeline.waybill = active.identity.sourceId;
  active.timeline.semantic = "TRANSIT";
  saveState({ ...emptyState(), shipments: [signed, active] }, NOW);

  const now = NOW + 15 * DAY;
  const initial = loadState(now);
  assert.equal(initial.shipments.length, 2);
  assert.equal(visibleShipments(initial, now).length, 1);
  const context = {
    previousById: new Map(initial.shipments.map((shipment) => [shipment.identity.id, shipment])),
    batchId: "hidden-signed-refresh",
  };
  assert.ok(context.previousById.has(signed.identity.id));
  const refreshed = initial.shipments.map((shipment) => ({
    ...shipment,
    sourceTimeline: undefined,
    timeline: {
      ...shipment.timeline,
      semantic: "COMPLETED" as const,
      latestDetail: "快件已签收，感谢使用",
      statusEventAtMs: shipment.identity.id === signed.identity.id ? NOW : now,
      latestTimeText: shipment.identity.id === signed.identity.id ? listTime(NOW) : listTime(now),
    },
    updatedAtMs: now,
  }));
  const committed = commitRefreshState(initial, { ...initial, shipments: refreshed },
    "interface5", now, undefined, context).state;
  assert.equal(committed.shipments.find((shipment) => shipment.identity.id === signed.identity.id)?.settledAtMs, NOW);
  assert.deepEqual(committed.pendingNotifications?.map((event) => event.shipmentId), [active.identity.id],
    "the newly signed control notifies; rereading the hidden event does not");
  const next = loadState(now + 1);
  const repeated = commitRefreshState(next, {
    ...next, shipments: next.shipments.map((shipment) => ({ ...shipment, updatedAtMs: now + 1 })),
  }, "interface5", now + 1).state;
  assert.deepEqual(repeated.pendingNotifications?.map((event) => event.shipmentId), [active.identity.id],
    "the next durable refresh does not create another event for the hidden owner");
});

function notificationRow(waybill: string): Shipment {
  const shipment = row("account");
  shipment.identity = {
    ...shipment.identity, id: `interface5:account:${waybill}`, sourceId: waybill,
    sourceProvider: "ShunFeng", courierCode: "SF", rawCourierCode: "SF", companyName: "顺丰速运",
  };
  shipment.timeline = {
    ...shipment.timeline, waybill, courierCode: "SF", companyName: "顺丰速运",
  };
  shipment.sourceTimeline = shipment.timeline;
  return shipment;
}

test("a newer event cannot publish a notification for a hidden signed owner", () => {
  memory.clear();
  const hidden = notificationRow("SF123456789000");
  const active = notificationRow("SF123456789001");
  active.timeline.semantic = "TRANSIT";
  saveState({ ...emptyState(), shipments: [hidden, active] }, NOW);
  const now = NOW + 15 * DAY;
  const initial = loadState(now);
  const incoming = initial.shipments.map((shipment) => ({
    ...shipment, sourceTimeline: undefined, updatedAtMs: now,
    timeline: { ...shipment.timeline, semantic: "COMPLETED" as const,
      latestDetail: "快件已签收，配送服务已完成", statusEventAtMs: now,
      latestTimeText: shipment.identity.id === hidden.identity.id ? listTime(NOW) : listTime(now) },
  }));
  const committed = commitRefreshState(initial, { ...initial, shipments: incoming },
    "interface5", now, undefined, {
      previousById: new Map(initial.shipments.map((shipment) => [shipment.identity.id, shipment])),
      batchId: "hidden-newer-event",
    }).state;
  assert.equal(committed.shipments.find((shipment) => shipment.identity.id === hidden.identity.id)?.settledAtMs, NOW);
  assert.deepEqual(committed.pendingNotifications?.map((event) => event.shipmentId), [active.identity.id]);
});

test("an outbox event that becomes hidden is acknowledged without blocking the next visible event", async () => {
  memory.clear();
  const hidden = notificationRow("SF123456789010");
  hidden.timeline.semantic = "DELIVERY";
  const active = notificationRow("SF123456789011");
  active.timeline.semantic = "TRANSIT";
  const initial = saveState({ ...emptyState(), shipments: [hidden, active] }, NOW);
  const beforeHidden = NOW + 13 * DAY;
  const first = commitRefreshState(initial, {
    ...initial,
    shipments: initial.shipments.map((shipment) => shipment.identity.id === hidden.identity.id ? {
      ...shipment, sourceTimeline: undefined, updatedAtMs: beforeHidden,
      timeline: { ...shipment.timeline, semantic: "COMPLETED" as const,
        latestDetail: "快件已签收，配送服务已完成", statusEventAtMs: beforeHidden,
        latestTimeText: listTime(NOW), tracks: [{
          timeText: listTime(NOW), timeMs: NOW, detail: "快件已签收，配送服务已完成", statusCode: "SIGNED", raw: {},
        }] },
    } : shipment),
  }, "interface5", beforeHidden).state;
  assert.deepEqual(first.pendingNotifications?.map((event) => event.shipmentId), [hidden.identity.id]);
  const queued = commitRefreshState(first, {
    ...first,
    shipments: first.shipments.map((shipment) => shipment.identity.id === active.identity.id ? {
      ...shipment, sourceTimeline: undefined, updatedAtMs: beforeHidden + 1,
      timeline: { ...shipment.timeline, semantic: "COMPLETED" as const,
        latestDetail: "快件已签收", statusEventAtMs: beforeHidden + 1,
        latestTimeText: listTime(beforeHidden + 1), tracks: [{
          timeText: listTime(beforeHidden + 1), timeMs: beforeHidden + 1,
          detail: "快件已签收", statusCode: "SIGNED", raw: {},
        }, ...shipment.timeline.tracks] },
    } : shipment),
  }, "interface5", beforeHidden + 1).state;
  assert.deepEqual(queued.pendingNotifications?.map((event) => event.shipmentId), [hidden.identity.id, active.identity.id]);

  const scheduled: string[] = [];
  const realNow = Date.now;
  Date.now = () => NOW + 15 * DAY;
  Object.assign(globalThis, {
    Script: { directory: "/synthetic", name: "synthetic", createRunSingleURLScheme: () => "synthetic:detail" },
    Notification: { async schedule(event: { userInfo: { shipment: string } }) {
      scheduled.push(event.userInfo.shipment);
    } },
  });
  Object.assign(Data, { fromFile: () => null });
  try {
    await runStatusAlignmentPass({}, { appHost: () => true, busy: () => false,
      now: () => NOW + 15 * DAY,
      refresh: async (_id, beforeQuery) => { beforeQuery(); return { state: loadState() }; },
    });
    const { replayPendingShipmentNotifications } = await import("../services/notifications.ts");
    await replayPendingShipmentNotifications();
    assert.deepEqual(scheduled, [active.identity.id], "only the still-visible owner reaches the host");
    assert.deepEqual(loadState().pendingNotifications, [], "the skipped head and delivered successor are both acknowledged");
  } finally {
    Date.now = realNow;
  }
});

test("I8-2: visible structured COMPLETED row suppresses repeat COMPLETED nodes but notifies real transitions out of COMPLETED", () => {
  for (const [nextSemantic, nextDetail] of [
    ["DANGER", "客户拒收，快件退回中"],
    ["WAITING_PICKUP", "快件退回驿站待取"],
    ["PICKED", "退回快件已重新揽收"],
    ["DELIVERY", "快递员正在重新派送"],
  ] as const) {
    memory.clear();
    const signedStay = notificationRow("SF123456789020");
    const signedTransition = notificationRow("SF123456789021");
    const initial = saveState({ ...emptyState(), shipments: [signedStay, signedTransition] }, NOW);
    const later = NOW + 3_600_000;
    const incoming = initial.shipments.map((shipment) =>
      shipment.identity.id === signedStay.identity.id
        ? {
            ...shipment,
            sourceTimeline: undefined,
            updatedAtMs: later,
            timeline: {
              ...shipment.timeline,
              semantic: "COMPLETED" as const,
              structuredStatus: true,
              statusEventAtMs: later,
              latestTimeText: listTime(later),
              latestDetail: "已签收，补充回执节点",
              tracks: [
                { timeText: listTime(later), timeMs: later, detail: "已签收，补充回执节点", statusCode: "3", raw: {} },
                ...shipment.timeline.tracks,
              ],
            },
          }
        : {
            ...shipment,
            sourceTimeline: undefined,
            updatedAtMs: later,
            timeline: {
              ...shipment.timeline,
              semantic: nextSemantic,
              structuredStatus: true,
              statusEventAtMs: later,
              latestTimeText: listTime(later),
              latestDetail: nextDetail,
              tracks: [
                { timeText: listTime(later), timeMs: later, detail: nextDetail, statusCode: "", raw: {} },
                ...shipment.timeline.tracks,
              ],
            },
          },
    );
    const committed = commitRefreshState(
      initial,
      { ...initial, shipments: incoming },
      "interface5",
      later,
    ).state;
    assert.deepEqual(
      committed.pendingNotifications?.map((event) => [event.shipmentId, event.semantic]),
      [[signedTransition.identity.id, nextSemantic]],
      `COMPLETED -> ${nextSemantic} must queue a notification while COMPLETED -> COMPLETED stays frozen`,
    );
  }
});

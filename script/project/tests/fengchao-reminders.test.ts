import assert from "node:assert/strict";
import { test } from "node:test";
import type { Shipment } from "../models";
import { fengchaoReminder, reconcileFengchaoReminders } from "../services/fengchao-reminders";
import { emptyState, saveState } from "../services/storage";
import { memory } from "./state-storage-mock";

const HOUR = 3_600_000;
const ARRIVED = Date.UTC(2026, 10, 16, 4);
const WAYBILL = "JT000000024597";
const shipment: Shipment = {
  identity: {
    id: "fengchao-parcel", sourceOwner: "manual", sourceId: WAYBILL,
    phoneTail: "", courierCode: "jt", companyName: "极兔速递",
    manuallyAdded: true, createdAtMs: ARRIVED - HOUR,
  },
  timeline: {
    provider: "synthetic", waybill: WAYBILL, courierCode: "jt", companyName: "极兔速递",
    semantic: "WAITING_PICKUP", statusEventAtMs: ARRIVED,
    latestDetail: "快件已投递到丰巢快递柜", latestTimeText: "2026-11-16 12:00:00",
    successAtMs: ARRIVED,
    tracks: [{
      timeText: "2026-11-16 12:00:00", timeMs: ARRIVED, detail: "快件已投递到丰巢快递柜",
      statusCode: "WAITING_PICKUP", raw: {},
    }],
  },
  pickup: {
    waybill: WAYBILL, waybillGeneration: 0, code: "2557", locationName: "测试丰巢柜",
    capturedAtMs: ARRIVED + HOUR, platform: "fengchao",
  },
  updatedAtMs: ARRIVED + HOUR,
};

test("the free period starts at the corroborated deposit event", () => {
  const now = ARRIVED + 2 * HOUR;
  const timer = fengchaoReminder(shipment, now);
  assert.equal(timer?.remindAt, ARRIVED + 17 * HOUR);
  assert.equal(timer?.freeUntil, ARRIVED + 18 * HOUR);
  assert.equal(fengchaoReminder(shipment, ARRIVED + 18 * HOUR), null);
  assert.equal(fengchaoReminder({ ...shipment, timeline: { ...shipment.timeline, tracks: [] } }, now), null);
  assert.equal(fengchaoReminder({ ...shipment, forcedCompletedAtMs: now }, now), null);
});

test("one native trigger is reconciled and removed when the parcel is picked up", async () => {
  memory.clear();
  const now = ARRIVED + 2 * HOUR;
  const realNow = Date.now;
  Date.now = () => now;
  const originalNotify = globalThis.Notification;
  const pending = new Map<string, { identifier: string; content: any }>();
  const triggers: { timeInterval: number }[] = [];
  let notificationReads = 0;
  const originalTrigger = (globalThis as any).TimeIntervalNotificationTrigger;
  Object.assign(globalThis, {
    TimeIntervalNotificationTrigger: class {
      constructor(readonly options: { timeInterval: number }) { triggers.push(options); }
    },
    Notification: {
      async schedule(options: unknown) {
        const id = "test-native-reminder";
        pending.set(id, { identifier: id, content: options });
        return true;
      },
      async getAllPendingsOfCurrentScript() {
        notificationReads++;
        return [...pending.values()];
      },
      async removePendings(ids: string[]) { ids.forEach(id => pending.delete(id)); },
    },
  });
  try {
    const state = saveState({ ...emptyState(), shipments: [shipment] }, now);
    await Promise.all([
      reconcileFengchaoReminders(state, { shipments: state.shipments }),
      reconcileFengchaoReminders(state, { deadline: now + 10_000 }),
    ]);
    assert.equal(notificationReads, 1, "overlapping app and notification requests for one revision share one native pass");
    await reconcileFengchaoReminders(state);
    assert.deepEqual(triggers.map(item => item.timeInterval), [15 * 3600]);
    assert.equal(pending.size, 1);
    const completed = saveState({ ...state, shipments: state.shipments.map(row =>
      ({ ...row, forcedCompletedAtMs: now })) }, now);
    await reconcileFengchaoReminders(completed);
    assert.equal(pending.size, 0);
  } finally {
    Date.now = realNow;
    Object.assign(globalThis, { Notification: originalNotify, TimeIntervalNotificationTrigger: originalTrigger });
  }
});

test("a first cabinet code arriving after background notification replay schedules in the same round", async t => {
  const { randomUUID } = await import("node:crypto");
  const { savePlatformLogin } = await import("../services/platform-accounts");
  const { refreshAllShipments } = await import("../services/sync");
  const now = ARRIVED + 17.5 * HOUR;
  t.mock.method(Date, "now", () => now);
  const saved = { UUID: globalThis.UUID, TimeIntervalNotificationTrigger: globalThis.TimeIntervalNotificationTrigger,
    Notification: globalThis.Notification, fetch: globalThis.fetch };
  let scheduled = 0;
  memory.clear();
  Object.assign(globalThis, {
    UUID: { string: randomUUID }, TimeIntervalNotificationTrigger: class {},
    Notification: {
      schedule: async (n: any) => { if (n.userInfo?.fengchaoKey) scheduled++; return true; },
      getAllPendingsOfCurrentScript: async () => [], removePendings: async () => {},
    },
    fetch: async (url: string) => String(url).includes("queryWaitPick") ? Response.json({ code: "0", data: {
      cabinets: [{ cabinetCode: "TEST", cabinetName: "测试丰巢柜",
        boxes: [{ boxId: "21", packages: [{ expressId: WAYBILL, code: "2557", postId: "123" }] }] }],
    } }) : Response.json({}, { status: 503 }),
  });
  try {
    saveState({ ...emptyState(), shipments: [{ ...shipment, pickup: undefined }] }, now);
    const cabinet = { kind: "cabinet", token: "fixture", flag: "", userAuth: "", mobile: "13000000000", clientIp: "" } as const;
    savePlatformLogin("fengchao", "", cabinet, cabinet.mobile);
    const result = await refreshAllShipments("interface5", { backgroundHostSafe: true, widgetTimeline: true, budgetMs: 7000 });
    assert.equal(result.state.shipments[0]?.pickup?.code, "2557");
    assert.equal(scheduled, 1);
  } finally {
    Object.assign(globalThis, saved);
    memory.clear();
  }
});

test("a deposit correction keeps a working trigger until accepted and recovers after interrupted cleanup", async t => {
  const { saveNotificationStatuses } = await import("../services/notification-preferences");
  memory.clear();
  const now = ARRIVED + 2 * HOUR;
  t.mock.method(Date, "now", () => now);
  const saved = { Notification: globalThis.Notification, TimeIntervalNotificationTrigger: globalThis.TimeIntervalNotificationTrigger };
  t.after(() => { Object.assign(globalThis, saved); memory.clear(); });
  const pending = new Map<string, { userInfo: { remindAt: number } }>();
  const calls: string[] = [];
  let accept = true;
  let interrupt = false;
  Object.assign(globalThis, {
    TimeIntervalNotificationTrigger: class {},
    Notification: {
      async getAllPendingsOfCurrentScript() {
        return [...pending].map(([identifier, content]) => ({ identifier, content }));
      },
      async schedule(content: { userInfo: { remindAt: number } }) {
        calls.push("schedule");
        if (accept) pending.set(String(content.userInfo.remindAt), content);
        return accept;
      },
      async removePendings(ids: string[]) {
        calls.push("remove");
        if (interrupt) throw new Error("cleanup interrupted");
        ids.forEach(id => pending.delete(id));
      },
    },
  });
  const initial = saveState({ ...emptyState(), shipments: [shipment] }, now);
  await reconcileFengchaoReminders(initial);
  const oldId = String(ARRIVED + 17 * HOUR);
  assert.deepEqual([...pending.keys()], [oldId]);
  const changed = saveState({ ...initial, shipments: [{ ...shipment, timeline: {
    ...shipment.timeline, statusEventAtMs: ARRIVED + HOUR,
    tracks: [{ ...shipment.timeline.tracks[0], timeMs: ARRIVED + HOUR, timeText: "2026-11-16 13:00:00" }],
  } }] }, now);
  accept = false;
  await reconcileFengchaoReminders(changed);
  assert.deepEqual([...pending.keys()], [oldId]);
  accept = true;
  interrupt = true;
  await reconcileFengchaoReminders(changed);
  const newId = String(ARRIVED + 18 * HOUR);
  assert.deepEqual([...pending.keys()], [oldId, newId]);
  interrupt = false;
  await reconcileFengchaoReminders(changed);
  assert.deepEqual([...pending.keys()], [newId]);
  assert.deepEqual(calls, ["schedule", "schedule", "schedule", "remove", "remove"]);
  saveNotificationStatuses([]);
  await reconcileFengchaoReminders(changed, { preferencesChanged: true });
  assert.equal(pending.size, 0);
});

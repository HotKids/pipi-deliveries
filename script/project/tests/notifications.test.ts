import { installSharedFileMock } from "./shared-file-mock";
import assert from "node:assert/strict";
import type { Shipment, StatusSemantic } from "../models";

const memory = new Map<string, unknown>();
const files = new Map<string, string>();
const scheduled: Record<string, unknown>[] = [];

Object.assign(globalThis, {
  Path: {
    join(...parts: string[]) {
      return parts.join("/").replace(/\/{2,}/g, "/");
    },
  },
  FileManager: {
    appGroupDocumentsDirectory: "/group",
    createDirectorySync() {},
    existsSync(path: string) {
      return files.has(path);
    },
    isFileSync(path: string) {
      return files.has(path);
    },
    readAsStringSync(path: string) {
      const value = files.get(path);
      if (value == null) throw new Error("missing file");
      return value;
    },
    removeSync(path: string) {
      files.delete(path);
    },
    renameSync(path: string, newPath: string) {
      const value = files.get(path);
      if (value == null || files.has(newPath)) throw new Error("rename rejected");
      files.set(newPath, value);
      files.delete(path);
    },
    writeAsStringSync(path: string, value: string) {
      files.set(path, value);
    },
  },
  Storage: {
    get<T>(key: string, options?: { shared: boolean }): T | null {
      const namespace = options?.shared ? "shared:" : "private:";
      return (memory.get(`${namespace}${key}`) as T | undefined) ?? null;
    },
    set(key: string, value: unknown, options?: { shared: boolean }): boolean {
      const namespace = options?.shared ? "shared:" : "private:";
      memory.set(`${namespace}${key}`, structuredClone(value));
      return true;
    },
  },

});
installSharedFileMock(memory);


const {
  IMPORTANT_NOTIFICATION_STATUSES,
  loadNotificationStatuses,
  NOTIFICATION_STATUS_OPTIONS,
  notificationEnabled,
  REGULAR_NOTIFICATION_STATUSES,
  saveNotificationStatuses,
  setNotificationGroupEnabled,
} = await import("../services/notification-preferences");
const { shipmentNotificationEvent } = await import("../services/notification-events");
function recordShipmentChange(previous: Shipment | null, current: Shipment): void {
  const event = shipmentNotificationEvent(previous, current);
  if (event) scheduled.push(event);
}

function shipment(
  semantic: StatusSemantic,
  detail: string,
): Shipment {
  return {
    identity: {
      id: "shipment-1",
      bindingSource: "interface5",
      sourceOwner: "account",
      sourceId: "SF1234567890",
      phoneTail: "8098",
      courierCode: "SF",
      companyName: "顺丰速运",
      manuallyAdded: false,
      createdAtMs: 1,
    },
    timeline: {
      provider: "interface5",
      waybill: "SF1234567890",
      courierCode: "SF",
      companyName: "顺丰速运",
      semantic,
      statusEventAtMs: 2,
      latestTimeText: "2026-08-27 12:00:00",
      latestDetail: detail,
      tracks: [],
      successAtMs: 2,
    },
    updatedAtMs: 2,
  };
}

assert.deepEqual(loadNotificationStatuses(true), NOTIFICATION_STATUS_OPTIONS);
assert.equal(notificationEnabled("UNKNOWN"), false);

const groupedStatuses = [
  ...IMPORTANT_NOTIFICATION_STATUSES,
  ...REGULAR_NOTIFICATION_STATUSES,
];
assert.equal(new Set(groupedStatuses).size, groupedStatuses.length);
assert.deepEqual(
  new Set(groupedStatuses),
  new Set(NOTIFICATION_STATUS_OPTIONS),
);
assert.equal(new Set<string>(groupedStatuses).has("UNKNOWN"), false);
assert.deepEqual(
  setNotificationGroupEnabled(["ORDERED"], IMPORTANT_NOTIFICATION_STATUSES, true),
  ["ORDERED", "PICKED", "DELIVERY", "WAITING_PICKUP", "DANGER", "CANCELLED"],
);
assert.deepEqual(
  setNotificationGroupEnabled(
    NOTIFICATION_STATUS_OPTIONS,
    IMPORTANT_NOTIFICATION_STATUSES,
    false,
  ),
  REGULAR_NOTIFICATION_STATUSES,
);

saveNotificationStatuses(["DELIVERY"], 100);
assert.deepEqual(loadNotificationStatuses(true), ["DELIVERY"]);
assert.equal(notificationEnabled("DELIVERY"), true);
assert.equal(notificationEnabled("TRANSIT"), false);

memory.delete("shared:pipi_deliveries_notification_preferences_v1");
assert.deepEqual(loadNotificationStatuses(true), ["DELIVERY"]);
saveNotificationStatuses(["DELIVERY"], 100);
files.clear();
assert.deepEqual(loadNotificationStatuses(true), ["DELIVERY"]);

recordShipmentChange(
  shipment("TRANSIT", "快件离开转运中心"),
  shipment("TRANSIT", "快件到达下一站"),
);
assert.equal(scheduled.length, 0);

recordShipmentChange(
  shipment("TRANSIT", "快件离开转运中心"),
  shipment("DELIVERY", "快递员正在派送"),
);
assert.equal(scheduled.length, 1);
assert.equal(scheduled[0]?.title, "顺丰速运 7890 · 派送中");
assert.equal(scheduled[0]?.body, "快递员正在派送");
assert.equal(scheduled[0]?.iconName, "sf");
assert.equal(scheduled[0]?.shipmentId, "shipment-1");

// 与 Pipi 同口径（三端统一，2026-09-05）：状态没变、事件时间也没变的文案改写不是新通知——
// 否则「摘要换成全量轨迹头条」会把早已签收的件再通知一遍（Lite 上八票同一分钟复发）。
recordShipmentChange(
  shipment("DELIVERY", "快递员正在派送"),
  shipment("DELIVERY", ""),
);
assert.equal(scheduled.length, 1);
const laterDelivery = shipment("DELIVERY", "");
recordShipmentChange(
  shipment("DELIVERY", "快递员正在派送"),
  { ...laterDelivery, timeline: { ...laterDelivery.timeline, statusEventAtMs: 3 } },
);
assert.equal(scheduled.length, 2);
assert.equal(scheduled[1]?.body, "物流状态已更新");

recordShipmentChange(
  shipment("TRANSIT", "快件离开转运中心"),
  shipment("DELIVERY", "快递员再次派送"),
);

recordShipmentChange(null, shipment("DELIVERY", "首次发现"));
assert.equal(scheduled.length, 3);

// 四端统一成 Lite 的严格口径（用户 2026-09-25）：上一版没有事件时间时，同状态的带时间改写不是新事件
// （Fold7 2026-09-05 六票已签收件就是这样被重新通知的）；状态变了照常通知。
{
  // Only DELIVERY notifications are enabled here, so both shipments are DELIVERY.
  const untimedDelivery = shipment("DELIVERY", "快递员正在派送");
  const untimedPrevious = {
    ...untimedDelivery, timeline: { ...untimedDelivery.timeline, statusEventAtMs: null, tracks: [] },
  };
  const timedRewrite = shipment("DELIVERY", "快递员正在派送，请保持电话畅通");
  assert.equal(shipmentNotificationEvent(untimedPrevious, timedRewrite), null,
    "a timed rewrite of an untimed version is not a newer event");
  const untimedTransit = shipment("TRANSIT", "运输中");
  assert.notEqual(shipmentNotificationEvent(
    { ...untimedTransit, timeline: { ...untimedTransit.timeline, statusEventAtMs: null, tracks: [] } },
    timedRewrite,
  ), null, "a status change still notifies");
}

saveNotificationStatuses(["COMPLETED"], 101);
const completedJingDong = {
  ...shipment("COMPLETED", "手动权威包已签收"),
  identity: {
    ...shipment("COMPLETED", "手动权威包已签收").identity,
    courierCode: "RAW",
    companyName: "原始厂商标签",
    sourceProvider: "JingDong",
  },
  sourceTimeline: {
    ...shipment("TRANSIT", "源包运输中").timeline,
    latestDetail: "源包运输中",
  },
};
recordShipmentChange(completedJingDong, {
  ...completedJingDong,
  identity: {
    ...completedJingDong.identity,
    courierCode: "SF",
    companyName: "顺丰速运",
  },
});
assert.equal(
  scheduled.length,
  3,
  "carrier normalization after a displayed JD completion is not a status notification",
);
recordShipmentChange(
  {
    ...completedJingDong,
    timeline: shipment("TRANSIT", "运输中").timeline,
  },
  completedJingDong,
);
assert.equal(scheduled.length, 4, "the initial completion notification is retained");

saveNotificationStatuses(["ORDERED"], 102);
const orderedJingDong = {
  ...shipment("ORDERED", "订单已创建"),
  identity: {
    ...shipment("ORDERED", "订单已创建").identity,
    sourceId: "9876543210987654",
    orderId: "9876543210987654",
    projectedWaybill: "",
    accountOrder: true,
    courierCode: "JD",
    companyName: "京东购物",
  },
  timeline: {
    ...shipment("ORDERED", "订单已创建").timeline,
    waybill: "9876543210987654",
  },
};
// 开关按用户看见的状态判（用户定 2026-09-06）：只开了「已下单」时，订单级展示变成「已完成」不通知；
// 开了「已完成」才通知，标题也是「已完成」。
recordShipmentChange(orderedJingDong, {
  ...orderedJingDong,
  statusPresentation: {
    scope: "ORDER",
    semantic: "COMPLETED",
    text: "订单已完成",
  },
});
assert.equal(scheduled.length, 4, "the displayed status decides the switch, not the underlying one");
saveNotificationStatuses(["COMPLETED"], 103);
recordShipmentChange(orderedJingDong, {
  ...orderedJingDong,
  statusPresentation: {
    scope: "ORDER",
    semantic: "COMPLETED",
    text: "订单已完成",
  },
});
assert.equal(scheduled.length, 5);
assert.equal(scheduled[4]?.title, "京东购物 7654 · 已完成");

// Audit L2 (adopted 2026-09-25): the switch and the comparison read the presented status. An order
// without a waybill is shown as 已下单 while the Worker's order-level status reads 已揽件, so that move
// is no status change and the 已揽件 switch does not apply.
saveNotificationStatuses(["ORDERED", "PICKED"], 104);
recordShipmentChange(orderedJingDong, {
  ...orderedJingDong,
  statusPresentation: { scope: "ORDER", semantic: "PICKED", text: "已揽件" },
});
assert.equal(scheduled.length, 5, "the order stays 已下单 on screen: nothing to notify");
saveNotificationStatuses(["PICKED"], 104);
recordShipmentChange({ ...orderedJingDong, timeline: { ...orderedJingDong.timeline, semantic: "UNKNOWN" } }, {
  ...orderedJingDong,
  statusPresentation: { scope: "ORDER", semantic: "PICKED", text: "已揽件" },
});
assert.equal(scheduled.length, 5, "the presented 已下单 follows the 已下单 switch, which is off");

saveNotificationStatuses([], 104);
assert.deepEqual(loadNotificationStatuses(true), []);
recordShipmentChange(
  shipment("TRANSIT", "快件离开转运中心"),
  shipment("DELIVERY", "再次派送"),
);
assert.equal(scheduled.length, 5);

files.clear();
memory.set(
  "shared:pipi_deliveries_notification_preferences_v1",
  JSON.stringify({ schema: 1, updatedAtMs: 105, enabled: ["UNKNOWN"] }),
);
assert.deepEqual(loadNotificationStatuses(true), NOTIFICATION_STATUS_OPTIONS);

saveNotificationStatuses(["DELIVERY"], 106);
const unknownCarrier = {
  ...shipment("DELIVERY", "未知承运商正在派送"),
  identity: {
    ...shipment("DELIVERY", "未知承运商正在派送").identity,
    courierCode: "UNKNOWN",
    companyName: "未知快递",
  },
};
recordShipmentChange(
  { ...unknownCarrier, timeline: shipment("TRANSIT", "运输中").timeline },
  unknownCarrier,
);
assert.equal(scheduled.length, 6);
assert.equal(scheduled[5]?.iconName, null);

// Owner 2026-11-28 (A4 / I8-2, four-client parity): suppress repeat ordinary notifications ONLY when
// BOTH previous and current states are structured COMPLETED (with a real waybill; unprojected JD orders
// stay unfrozen). Text-inferred COMPLETED and real transitions out of COMPLETED (DANGER, WAITING_PICKUP,
// PICKED, DELIVERY) must NEVER be suppressed.
saveNotificationStatuses(NOTIFICATION_STATUS_OPTIONS, 107);
const signedJt = {
  ...shipment("COMPLETED", "快件已签收"),
  identity: {
    ...shipment("COMPLETED", "快件已签收").identity,
    id: "JT0000000001005",
    sourceId: "JT0000000001005",
    courierCode: "JTSD",
    companyName: "极兔速递",
    sourceProvider: "CaiNiao",
  },
  timeline: {
    ...shipment("COMPLETED", "快件已签收").timeline,
    waybill: "JT0000000001005",
    structuredStatus: true,
    statusEventAtMs: 1_795_800_000_000,
    latestDetail: "快件已签收",
    tracks: [{ timeText: "2026-11-28 18:00:00", timeMs: 1_795_800_000_000, detail: "快件已签收", statusCode: "3", raw: {} }],
  },
};
const signedJtLater = {
  ...signedJt,
  timeline: {
    ...signedJt.timeline,
    structuredStatus: true,
    statusEventAtMs: 1_795_803_600_000,
    latestDetail: "已签收，签收人凭取货码签收",
    tracks: [{ timeText: "2026-11-28 19:00:00", timeMs: 1_795_803_600_000, detail: "已签收，签收人凭取货码签收", statusCode: "3", raw: {} }],
  },
};
assert.equal(
  shipmentNotificationEvent(signedJt, signedJtLater),
  null,
  "structured COMPLETED -> structured COMPLETED never re-notifies on newer track timestamp",
);

// Text-inferred COMPLETED (structuredStatus: false) must NOT freeze notifications:
const textInferredSigned = {
  ...signedJt,
  timeline: {
    ...signedJt.timeline,
    structuredStatus: false,
  },
};
assert.notEqual(
  shipmentNotificationEvent(textInferredSigned, signedJtLater),
  null,
  "text-inferred COMPLETED without structuredStatus must not freeze notifications",
);

// I9-1 (§9.6 #5): Once previous is confirmed structured COMPLETED, a new post-signing node in the
// current round whose stored timeline has structuredStatus: false (still displayed as 已签收) MUST stay
// frozen and NEVER push a duplicate 已签收 notification!
const signedJtNewNodeUnstructured = {
  ...signedJt,
  sourceTimeline: signedJt.timeline,
  timeline: {
    ...signedJt.timeline,
    structuredStatus: false,
    statusEventAtMs: 1_795_804_200_000,
    latestDetail: "感谢您使用极兔速递，期待再次为您服务",
    tracks: [{ timeText: "2026-11-28 19:10:00", timeMs: 1_795_804_200_000, detail: "感谢您使用极兔速递，期待再次为您服务", statusCode: "", raw: {} }],
  },
};
assert.equal(
  shipmentNotificationEvent(signedJt, { ...signedJtNewNodeUnstructured, sourceTimeline: null }),
  null,
  "I9-1: structured COMPLETED -> displayed COMPLETED with structuredStatus:false stays frozen",
);
const signedJtThirdNode = {
  ...signedJtNewNodeUnstructured,
  timeline: {
    ...signedJtNewNodeUnstructured.timeline,
    statusEventAtMs: 1_795_805_000_000,
    latestDetail: "派件评价已完成",
    tracks: [{ timeText: "2026-11-28 19:23:20", timeMs: 1_795_805_000_000, detail: "派件评价已完成", statusCode: "", raw: {} }],
  },
};
assert.equal(
  shipmentNotificationEvent(signedJtNewNodeUnstructured, signedJtThirdNode),
  null,
  "I9-1: round stored with structuredStatus:false on timeline + structured sourceTimeline stays frozen on subsequent post-signing nodes",
);

// Real transitions out of structured COMPLETED must NEVER be suppressed:
for (const [nextSemantic, nextDetail, expectedStatusLabel] of [
  ["DANGER", "快件客户拒收，正在退回始发地", "异常件"],
  ["WAITING_PICKUP", "快件已重新投递至驿站，请及时取件", "待取件"],
  ["PICKED", "退回快件已重新揽收", "已揽件"],
  ["DELIVERY", "快递员正在重新派送", "派送中"],
] as const) {
  const transitioned = {
    ...signedJt,
    timeline: {
      ...signedJt.timeline,
      semantic: nextSemantic,
      structuredStatus: true,
      statusEventAtMs: 1_795_807_200_000,
      latestDetail: nextDetail,
      tracks: [{ timeText: "2026-11-28 20:00:00", timeMs: 1_795_807_200_000, detail: nextDetail, statusCode: "", raw: {} }],
    },
  };
  const event = shipmentNotificationEvent(signedJt, transitioned);
  assert.ok(event, `COMPLETED -> ${nextSemantic} transition must notify`);
  assert.equal(event.semantic, nextSemantic);
  assert.ok(event.title.includes(expectedStatusLabel), `expected ${expectedStatusLabel} in ${event.title}`);
  assert.equal(event.body, nextDetail);
}

// Unprojected JD account order stays unfrozen even if order-scoped COMPLETED had structuredStatus:
const unprojectedCompletedOrder = {
  ...orderedJingDong,
  timeline: {
    ...orderedJingDong.timeline,
    semantic: "COMPLETED" as const,
    structuredStatus: true,
    statusEventAtMs: 1_795_800_000_000,
  },
  statusPresentation: {
    scope: "ORDER" as const,
    semantic: "COMPLETED" as const,
    text: "订单已完成",
  },
};
const unprojectedLaterCompletedOrder = {
  ...unprojectedCompletedOrder,
  timeline: {
    ...unprojectedCompletedOrder.timeline,
    statusEventAtMs: 1_795_803_600_000,
    latestDetail: "订单售后服务更新",
  },
};
assert.notEqual(
  shipmentNotificationEvent(unprojectedCompletedOrder, unprojectedLaterCompletedOrder),
  null,
  "unprojected JD orders without a real waybill stay unfrozen",
);

console.log("notification preference and filtering tests passed");

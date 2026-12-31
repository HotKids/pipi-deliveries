import assert from "node:assert/strict";
import type { Shipment, TimelinePackage, TrackNode } from "../models";
import {
  accountOrderSemantic,
  buildWidgetSnapshot,
  containsTimelineStartTrack,
  containsTimelineOriginTrack,
  containsTimelinePickupTrack,
  startSemanticFromText,
  latestTimelineTrackSemantic,
  manualTimelineIsComplete,
  mergeTimelinePackage,
  mergeTracks,
  NOTE_SEPARATOR,
  packageSemantic,
  parseProviderTime,
  pruneShipments,
  selectTimelineAuthority,
  semanticFromAccountState,
  semanticFromText,
  shipmentDetailPresentationStatus,
  shipmentPresentationStatus,
  shouldRefreshShipment,
  terminalEvidenceAtMs,
  sortShipments,
  statusCapsuleAccent,
  statusLabel,
  statusTextAccent,
  widgetStatusLabel,
  withNote,
  withShipmentNote,
} from "../services/status";
import { parseAccountSyncResponse } from "../services/account-parser";
import {
  selectShipmentDetailTimeline,
  selectShipmentTimeline,
} from "../services/shipment-policy";

const NOW = Date.UTC(2026, 7, 26, 4, 0, 0);

function track(
  timeText: string,
  detail: string,
  statusCode: string,
): TrackNode {
  return {
    timeText,
    timeMs: parseProviderTime(timeText),
    detail,
    statusCode,
    raw: { statusCode },
  };
}

function pack(
  semantic: TimelinePackage["semantic"],
  tracks: TrackNode[],
): TimelinePackage {
  const latest = tracks[0];
  return {
    provider: "kuaidi100",
    waybill: "SF2026000147",
    courierCode: "shunfeng",
    companyName: "顺丰速运",
    semantic,
    structuredStatus: true,
    statusEventAtMs: latest?.timeMs || null,
    latestTimeText: latest?.timeText || "",
    latestDetail: latest?.detail || "",
    tracks,
    successAtMs: NOW,
  };
}

function shipment(
  id: string,
  semantic: TimelinePackage["semantic"],
  eventAtMs: number,
): Shipment {
  const node = track(
    new Date(eventAtMs).toISOString(),
    semantic,
    semantic === "COMPLETED" ? "3" : "",
  );
  return {
    identity: {
      id,
      bindingSource: null,
      sourceOwner: "manual",
      sourceId: id,
      phoneTail: "",
      courierCode: "demo",
      companyName: id,
      manuallyAdded: true,
      createdAtMs: eventAtMs,
    },
    timeline: {
      ...pack(semantic, [node]),
      waybill: id,
      companyName: id,
      statusEventAtMs: eventAtMs,
    },
    updatedAtMs: eventAtMs,
  };
}

assert.equal(
  parseProviderTime("2026-08-26 10:00:00"),
  Date.UTC(2026, 7, 26, 2, 0, 0),
);
assert.equal(parseProviderTime("2026-02-30 10:00:00"), null);
assert.equal(parseProviderTime("2026-08-26T24:00:00"), null);
assert.equal(parseProviderTime("2026-08-26T10:00:00Z"), null);
assert.equal(accountOrderSemantic("订单已完成", "ORDERED"), "ORDERED");
assert.equal(accountOrderSemantic("订单已取消", "UNKNOWN"), "UNKNOWN");
assert.equal(accountOrderSemantic("您的订单已由京东快递揽收", "PICKED"), "ORDERED");
assert.equal(accountOrderSemantic("运输中", "TRANSIT"), "TRANSIT");
assert.equal(semanticFromAccountState(106, ""), "WAITING_PICKUP");
assert.equal(semanticFromAccountState("107", ""), "COMPLETED");
assert.equal(widgetStatusLabel("DANGER"), "异常件");
assert.equal(widgetStatusLabel("UNKNOWN"), "暂无状态");
// Owner 2026-11-27/28 (修改 29 & 修改 31, five-family palette).
assert.equal(statusTextAccent("COMPLETED"), 0x455a64);
assert.equal(statusCapsuleAccent("COMPLETED"), 0x455a64);
assert.equal(statusTextAccent("COMPLETED", "已完成", true), 0xa0adb3);
assert.equal(statusTextAccent("DELIVERY"), 0xe65100);
assert.equal(statusTextAccent("DELIVERY", "待上门", true), 0xdba000);
assert.equal(statusTextAccent("ORDERED"), 0x00838f);
assert.equal(statusTextAccent("CANCELLED"), 0x9c3e4c);
assert.equal(statusTextAccent("TRANSIT", "清关中"), 0x00695c);
assert.equal(
  containsTimelineStartTrack([
    track("2026-08-26 11:58:00", "快递已下单", ""),
  ]),
  true,
  "order prose must identify the start of the timeline",
);
assert.equal(
  containsTimelineStartTrack([
    track("2026-08-26 11:58:00", "操作完成", "101"),
  ]),
  true,
  "structured order codes must not depend on provider wording",
);
assert.equal(
  containsTimelineStartTrack([
    track("2026-08-26 11:55:00", "快件已揽收", ""),
  ]),
  true,
  "pickup prose must identify the earliest carrier scan",
);
assert.equal(semanticFromText("顺丰速运 已收取快件"), "PICKED");
// User-approved fallback wording; collection context must not become recipient delivery.
for (const detail of [
  "已签收", "已完成签收", "已确认收货", "已完成配送", "已送货上门",
  "您的快件已派送至本人", "包裹已送达", "快件已送达至【家门口】",
  "已将快件送达", "已将快件送达收件人", "快件已放在家门口",
  "已由本人签收", "快件已由张先生签收", "快件已由 家人 李女士 签收",
]) {
  assert.equal(semanticFromText(detail), "COMPLETED", detail);
  assert.equal(latestTimelineTrackSemantic([track("2026-09-10 12:29:44", detail, "")]), "UNKNOWN",
    "latest-node consistency uses only node enums, independently of display text fallback");
  assert.equal(latestTimelineTrackSemantic([track("2026-09-10 12:29:44", detail, "5")]), "DELIVERY",
    "the latest node's returned status overrides completion wording");
  assert.equal(semanticFromAccountState("105", detail), "DELIVERY",
    "an account's returned status overrides completion wording");
  assert.equal(semanticFromAccountState("", detail), "COMPLETED", "missing account status uses text");
}
for (const detail of [
  "已送达，待领取", "已完成配送，取件码 1234", "已由驿站签收，待取件",
  "快件已放在快递柜", "已将快件送达菜鸟驿站", "快件已送达代收点",
  "已派送至快递柜", "已送货上门，未联系到您，已放在驿站待领取",
]) {
  assert.equal(semanticFromText(detail), "WAITING_PICKUP", detail);
  assert.equal(semanticFromAccountState("107", detail), "COMPLETED",
    "pickup prose does not override a returned signed status");
}
for (const detail of ["已派送", "已放在", "已送达转运中心", "已由快递员揽收，等待签收"]) {
  assert.notEqual(semanticFromText(detail), "COMPLETED", detail);
}
assert.equal(semanticFromText("正在派送"), "DELIVERY");
// 「订单已完成配送」「配送完成」是送完了，不是刚下单（2026-09-08 更正，三端同改）。展示语义改成
// COMPLETED，起点闸门照旧关——这一票已经走完，没有更早的历史值得再抓，真值表一字不差。
assert.equal(
  semanticFromText("订单已完成配送，感谢您选择京东购物，期待再次为您服务"),
  "COMPLETED",
);
assert.equal(semanticFromText("配送完成"), "COMPLETED");
assert.equal(
  semanticFromText("您的订单已完成配送，包裹已放入丰巢快递柜，取件码 8-1-2345"),
  "WAITING_PICKUP",
  "a compound node keeps its pickup branch: the completion wording sits below it",
);
assert.equal(
  containsTimelineStartTrack([
    track("2026-09-07 20:48:38", "订单已完成配送，感谢您选择京东购物", ""),
  ]),
  true,
  "terminal order wording still closes the start gate (no new paid fallback)",
);
assert.equal(
  containsTimelineStartTrack([
    track("2026-09-05 10:00:00", "顺丰速运 已收取快件", ""),
  ]),
  true,
  "ShunFeng's pickup wording 已收取快件 closes the start gate too (2026-09-05)",
);
assert.equal(
  containsTimelineStartTrack([
    track("2026-08-26 11:55:00", "操作完成", "103"),
  ]),
  true,
  "structured pickup codes must not depend on provider wording",
);
const accountShipped = track(
  "2026-08-26 11:54:00",
  "状态更新",
  "102",
);
accountShipped.raw = {
  statusCode: "102",
  _pipiStatusSource: "interface5",
};
assert.equal(
  containsTimelineStartTrack([accountShipped]),
  false,
  "account state 102 means shipped and must not stop the fallback chain",
);
const pickerOrdered = track(
  "2026-08-26 11:53:00",
  "状态更新",
  "102",
);
pickerOrdered.raw = { statusCode: "102", _pipiStatusSource: "meizu" };
assert.equal(
  containsTimelineStartTrack([pickerOrdered]),
  true,
  "Picker event 102 means ordered and may stop the fallback chain",
);
assert.equal(
  containsTimelineStartTrack([
    track("2026-08-26 12:00:00", "运输中", "0"),
    track("2026-08-26 11:00:00", "已到达转运中心", "0"),
  ]),
  false,
  "track count alone must not mark a timeline as complete",
);

// Audit D11 (adopted 2026-09-25): the start gate reads prose with the start words only, like Pipi
// and Lite. A mixed node naming a pickup is a pickup even though the display table reads it as
// delivery; 待揽 / 等待揽 never count.
assert.equal(containsTimelinePickupTrack([track("2026-09-06 09:00:00", "快件已揽收，正在派送中", "")]), true);
assert.equal(containsTimelineStartTrack([track("2026-09-06 09:00:00", "您已下单，商家已发货", "")]), true);
assert.equal(containsTimelineOriginTrack([track("2026-09-06 09:00:00", "等待揽收", "")]), false);
assert.equal(containsTimelinePickupTrack([track("2026-09-06 09:00:00", "待揽件，已揽收前请保持电话畅通", "")]), false);
assert.equal(startSemanticFromText("顺丰速运 已收取快件"), "PICKED");
assert.equal(startSemanticFromText("您的订单由第三方卖家拣货完成，待出库交付极兔速递"), "ORDERED");

// Detecting the start of a timeline and reading a provider's status are independent.
const PICKING_NODE = "您的订单由第三方卖家拣货完成，待出库交付极兔速递";
const AGENT_PICKUP_NODE = "您的快递已放至代取件点，请及时领取";
assert.equal(semanticFromText(PICKING_NODE), "ORDERED");
assert.equal(semanticFromText(AGENT_PICKUP_NODE), "WAITING_PICKUP");
assert.equal(semanticFromText("包裹已送达，待领取"), "WAITING_PICKUP");
assert.equal(
  containsTimelineStartTrack([
    track("2026-09-03 17:22:00", PICKING_NODE, ""),
  ]),
  true,
  "the order feed's own start node must stop the KDNiao fallback chain",
);
const parserSemantics = parseAccountSyncResponse("interface5", {
  code: 0,
  data: {
    expressList: [{
      mailNo: "79025657335746",
      cpCode: "ZTO",
      name: "中通快递",
      details: [{ time: "2026-09-03 17:22:00", desc: PICKING_NODE }],
    }, {
      mailNo: "79025657335747",
      cpCode: "ZTO",
      name: "中通快递",
      details: [{ time: "2026-09-03 17:22:00", desc: AGENT_PICKUP_NODE }],
    }],
  },
}).map((parcel) => parcel.semantic);
assert.deepEqual(
  parserSemantics,
  ["UNKNOWN", "UNKNOWN"],
  "account rows cannot take a state from the event description",
);
for (const [stateNum, detail, expected] of [
  [undefined, "快件已由家人签收", "UNKNOWN"],
  [undefined, "包裹已存放至驿站，请及时领取", "UNKNOWN"],
  [105, "包裹已存放至驿站，请及时领取", "DELIVERY"],
  [104, "等待取件", "TRANSIT"],
  [105, "快件已由家人签收", "DELIVERY"],
  [106, "已完成配送", "WAITING_PICKUP"],
  [107, "已送达，待领取", "COMPLETED"],
] as const) {
  const parsed = parseAccountSyncResponse("interface5", { code: 0, data: { expressList: [{
    mailNo: "SF123456789012", cpCode: "SF", name: "SF", stateNum,
    details: [{ time: "2026-09-10 12:29:44", desc: detail }],
  }] } });
  assert.equal(parsed[0]?.semantic, expected, "only a returned state can supply the account status");
  assert.equal(parsed[0]?.tracks[0]?.detail, detail, "classification never rewrites the source event");
}

const manualDetailOwner = shipment("manual-detail-owner", "UNKNOWN", NOW);
const manualDetailTimeline: TimelinePackage = {
  ...pack("COMPLETED", [
    track("2026-08-26 12:00:00", "已签收", "3"),
    track("2026-08-26 10:00:00", "快件已揽收", "1"),
  ]),
  provider: "kdniao",
  structuredStatus: true,
  complete: true,
};
assert.deepEqual(
  shipmentDetailPresentationStatus(manualDetailOwner, manualDetailTimeline),
  { semantic: "COMPLETED", text: "已签收" },
  "a manual detail header must follow the timeline displayed on that page",
);
const meizuPickerTimeline: TimelinePackage = {
  ...pack("DELIVERY", [
    track("2026-08-26 11:55:00", "快件正在派送", "5"),
  ]),
  provider: "route",
  structuredStatus: true,
};
const manualWithMeizuPicker: Shipment = {
  ...manualDetailOwner,
  timeline: meizuPickerTimeline,
  manualTimelines: [meizuPickerTimeline, manualDetailTimeline],
};
assert.deepEqual(
  shipmentPresentationStatus(manualWithMeizuPicker),
  { semantic: "DELIVERY", text: statusLabel("DELIVERY") },
  "the Home row must follow Picker while Picker remains the selected package",
);
const manualWithSelectedKDNiao: Shipment = {
  ...manualWithMeizuPicker,
  timeline: manualDetailTimeline,
};
assert.deepEqual(
  shipmentPresentationStatus(manualWithSelectedKDNiao),
  { semantic: "COMPLETED", text: statusLabel("COMPLETED") },
  "the selected KDNiao package must own both the delivered headline and Home status",
);
assert.deepEqual(
  shipmentDetailPresentationStatus(
    manualWithMeizuPicker,
    manualDetailTimeline,
  ),
  { semantic: "COMPLETED", text: statusLabel("COMPLETED") },
  "the detail header must follow its selected package despite a stale Picker sidecar",
);
const unknownTrackedDetail = pack("UNKNOWN", [
  track("2026-08-26 12:00:00", "快件经过深圳处理中心", ""),
]);
assert.deepEqual(
  shipmentDetailPresentationStatus(manualDetailOwner, unknownTrackedDetail),
  { semantic: "UNKNOWN", text: statusLabel("UNKNOWN") },
  "a dated event alone cannot establish transit",
);
for (const detail of ["已下单", "已发货", "已揽件", "运输中", "正在派送", "待取件", "已送货上门", "订单关闭", "异常件"]) {
  const row = { ...track("2026-08-26 12:00:00", detail, ""), raw: { _pipiStatusSource: "web" } };
  assert.deepEqual(packageSemantic("", [row]), { semantic: "UNKNOWN", eventAtMs: null }, detail);
  const account = { ...row, raw: { _pipiStatusSource: "interface5", statusCode: "999" } };
  assert.deepEqual(packageSemantic("", [account]), { semantic: "UNKNOWN", eventAtMs: null }, detail);
}
const unstructuredSelectedTimeline: TimelinePackage = {
  ...pack("UNKNOWN", [
    track("2026-08-26 12:00:00", "物流状态已更新", ""),
    track("2026-08-26 11:00:00", "快件经过深圳处理中心", ""),
    track("2026-08-26 10:00:00", "快件已揽收", ""),
  ]),
  provider: "k100_h5",
  complete: true,
  structuredStatus: false,
};
const manualMissingSelectedStatus: Shipment = {
  ...manualDetailOwner,
  timeline: unstructuredSelectedTimeline,
  manualTimelines: [
    unstructuredSelectedTimeline,
    meizuPickerTimeline,
    manualDetailTimeline,
  ],
};
for (const selected of [
  selectShipmentTimeline(manualMissingSelectedStatus),
  selectShipmentDetailTimeline(manualMissingSelectedStatus),
]) {
  assert.equal(selected.provider, "kdniao", "an equally current structured signing outranks unstructured history");
  assert.deepEqual(selected.tracks, manualDetailTimeline.tracks);
  assert.equal(selected.semantic, "COMPLETED");
  assert.deepEqual(
    shipmentPresentationStatus({ ...manualMissingSelectedStatus, timeline: selected }),
    { semantic: "COMPLETED", text: statusLabel("COMPLETED") },
  );
  assert.deepEqual(
    shipmentDetailPresentationStatus(manualMissingSelectedStatus, selected),
    { semantic: "COMPLETED", text: statusLabel("COMPLETED") },
  );
}
const manualSelectedTerminal: Shipment = {
  ...manualMissingSelectedStatus,
  timeline: { ...unstructuredSelectedTimeline, semantic: "COMPLETED" },
  manualTimelines: [
    { ...unstructuredSelectedTimeline, semantic: "COMPLETED" },
    meizuPickerTimeline,
  ],
};
assert.deepEqual(
  shipmentDetailPresentationStatus(
    manualSelectedTerminal,
    selectShipmentDetailTimeline(manualSelectedTerminal),
  ),
  { semantic: "COMPLETED", text: statusLabel("COMPLETED") },
  "structured fallback must not regress the selected package's existing terminal state",
);
// Owner 2026-12-09 (「我们只能从 status 跟 statusdesc 获取状态」, then 「A」, 尾号 5716): a 已签收 kept on a manual row
// yields to the selected structured status at the same time or later, and holds against an older one.
const keptSigning: TimelinePackage = {
  ...pack("COMPLETED", [track("2026-08-26 17:08:00", "快件已签收", "")]),
  provider: "kdniao",
};
const structuredOutForDelivery = (timeText: string): TimelinePackage => ({
  ...pack("DELIVERY", [track(timeText, "快件派送中", "5")]),
  provider: "kdniao",
});
for (const [timeText, expected] of [
  ["2026-08-26 17:08:00", "DELIVERY"],
  ["2026-08-26 17:20:00", "DELIVERY"],
  ["2026-08-26 17:00:00", "COMPLETED"],
] as const) {
  const row: Shipment = { ...manualDetailOwner, timeline: keptSigning,
    manualTimelines: [structuredOutForDelivery(timeText)] };
  const selected = selectShipmentTimeline(row);
  assert.equal(selected.semantic, expected, `a kept 已签收 against a structured 派送中 at ${timeText}`);
  assert.deepEqual(shipmentPresentationStatus({ ...row, timeline: selected }),
    { semantic: expected, text: statusLabel(expected) }, `Home after the commit, 派送中 at ${timeText}`);
  assert.deepEqual(shipmentDetailPresentationStatus(row, selectShipmentDetailTimeline(row)),
    { semantic: expected, text: statusLabel(expected) }, `detail header, 派送中 at ${timeText}`);
}
const automaticDetailOwner: Shipment = {
  ...manualDetailOwner,
  identity: {
    ...manualDetailOwner.identity,
    manuallyAdded: false,
  },
};
assert.equal(
  shipmentDetailPresentationStatus(
    automaticDetailOwner,
    manualDetailTimeline,
  ).semantic,
  "COMPLETED",
  "an automatic shipment with no owner status may use the selected structured status",
);

const pickup = track("2026-08-26 10:00:00", "已存放至驿站", "501");
const completed = packageSemantic("3", [pickup]);
assert.equal(completed.semantic, "COMPLETED");
assert.equal(pickup.statusCode, "501");

const newerHeadlineWithoutStatus = packageSemantic("", [
  {
    ...track("2026-08-26 11:00:00", "快件状态已更新", ""),
    raw: { time: "2026-08-26 11:00:00", context: "快件状态已更新" },
  },
  {
    ...track("2026-08-26 10:00:00", "已存放至驿站", "501"),
    raw: {
      time: "2026-08-26 10:00:00",
      context: "已存放至驿站",
      statusCode: "501",
    },
  },
]);
assert.equal(newerHeadlineWithoutStatus.semantic, "WAITING_PICKUP");

// 用户 2026-09-25 定（审计 D6「换成最新」）：已签收的包状态照旧冻结，签收之后又来的节点照样当头条，
// 与其他合并出口同一条规则（见下面的更新头条）。
const cachedComplete = pack("COMPLETED", [pickup]);
const laterTransit = pack("TRANSIT", [
  track("2026-08-26 11:00:00", "运输中", "0"),
]);
const frozenComplete = mergeTimelinePackage(cachedComplete, laterTransit);
assert.equal(frozenComplete.semantic, "COMPLETED");
assert.equal(frozenComplete.latestDetail, "运输中");
assert.equal(frozenComplete.latestTimeText, "2026-08-26 11:00:00");
assert.equal(frozenComplete.tracks.length, 2);
// 账号包（接口 5 列表与 v5_query）走同一条规则：已签收冻结状态，签收之后查回来的新节点照样当头条。
const signedQuery = { ...pack("COMPLETED", [track("2026-08-26 10:00:00", "已签收", "3")]), provider: "v5_query" };
const laterQuery = { ...pack("TRANSIT", [track("2026-08-26 12:00:00", "快件已被取出", "0")]), provider: "v5_query" };
const frozenQuery = mergeTimelinePackage(signedQuery, laterQuery);
assert.equal(frozenQuery.semantic, "COMPLETED");
assert.equal(frozenQuery.statusEventAtMs, signedQuery.statusEventAtMs);
assert.equal(frozenQuery.latestDetail, "快件已被取出");
assert.equal(frozenQuery.tracks.length, 2);
assert.equal(frozenComplete.tracks[0]?.detail, "运输中");

const olderComplete = track("2026-08-25 09:00:00", "已签收", "3");
const refreshedComplete = pack("COMPLETED", [olderComplete]);
const mergedComplete = mergeTimelinePackage(cachedComplete, refreshedComplete);
assert.equal(mergedComplete.semantic, "COMPLETED");
assert.equal(mergedComplete.latestDetail, cachedComplete.latestDetail);
assert.equal(mergedComplete.tracks.length, 2);

const equalTimeAccount = {
  ...pack("TRANSIT", [track("2026-08-26 12:00:00", "账号轨迹", "0")]),
  provider: "interface6",
  successAtMs: NOW + 1,
};
const equalTimeK100 = {
  ...pack("TRANSIT", [track("2026-08-26 12:00:00", "兜底轨迹", "0")]),
  provider: "kuaidi100",
  successAtMs: NOW + 1,
};
assert.equal(
  selectTimelineAuthority(null, [equalTimeK100, equalTimeAccount])?.provider,
  "kuaidi100",
);

const retainedAccount = {
  ...pack("TRANSIT", [track("2026-08-26 12:00:00", "账号最新正文", "0")]),
  provider: "interface6",
  successAtMs: NOW + 1_000,
};
const staleAccountRefresh = {
  ...pack("UNKNOWN", [track("2026-08-26 11:00:00", "较旧账号节点", "")]),
  provider: "interface6",
  successAtMs: NOW + 3_000,
};
const refreshedAccount = mergeTimelinePackage(retainedAccount, staleAccountRefresh);
assert.equal(refreshedAccount.latestDetail, "账号最新正文");
assert.equal(refreshedAccount.successAtMs, NOW + 3_000);
const middleK100 = {
  ...pack("TRANSIT", [track("2026-08-26 12:30:00", "K100 正文", "0")]),
  provider: "kuaidi100",
  successAtMs: NOW + 2_000,
};
assert.equal(
  selectTimelineAuthority(null, [middleK100, refreshedAccount])?.provider,
  "kuaidi100",
);

const newerPartialMoto = {
  ...pack("TRANSIT", [track("2026-08-26 13:00:00", "部分轨迹", "0")]),
  provider: "moto",
  complete: false,
  successAtMs: NOW + 10_000,
};
const olderCompleteKdniao = {
  ...pack("TRANSIT", [track("2026-08-26 11:00:00", "完整轨迹", "0")]),
  provider: "kdniao",
  complete: true,
  successAtMs: NOW,
};
const oneTrackTerminalKdniao = {
  ...olderCompleteKdniao,
  semantic: "COMPLETED" as const,
  latestDetail: "快件已签收",
};
assert.equal(manualTimelineIsComplete(oneTrackTerminalKdniao), false);
assert.equal(manualTimelineIsComplete({
  ...oneTrackTerminalKdniao,
  tracks: [
    ...oneTrackTerminalKdniao.tracks,
    track("2026-08-25 08:00:00", "快件已揽收", "1"),
  ],
}), true);
const accumulatedTerminalKdniao = mergeTimelinePackage(
  oneTrackTerminalKdniao,
  {
    ...oneTrackTerminalKdniao,
    tracks: [track("2026-08-25 08:00:00", "快件已揽收", "1")],
    successAtMs: NOW + 1_000,
  },
);
assert.equal(accumulatedTerminalKdniao.complete, true);
assert.equal(manualTimelineIsComplete(accumulatedTerminalKdniao), true);
assert.equal(
  selectTimelineAuthority(null, [newerPartialMoto, olderCompleteKdniao])
    ?.provider,
  "kdniao",
  "a complete whole package must outrank a newer partial package",
);

// The package the KDNiao adapter actually writes carries provider "fallback" (manual-query.ts), so
// the terminal minimum has to be keyed by that id as well — keyed by "kdniao" alone the guard never
// ran outside these tests, and a one-node 已签收 answer froze the row as a complete package.
const oneTrackTerminalFallback = {
  ...oneTrackTerminalKdniao,
  provider: "fallback",
};
assert.equal(
  manualTimelineIsComplete(oneTrackTerminalFallback),
  false,
  "a signed fallback package with a single node is not a complete timeline",
);
assert.equal(manualTimelineIsComplete({
  ...oneTrackTerminalFallback,
  tracks: [
    ...oneTrackTerminalFallback.tracks,
    track("2026-08-25 08:00:00", "快件已揽收", "1"),
  ],
}), true);
const accumulatedTerminalFallback = mergeTimelinePackage(
  oneTrackTerminalFallback,
  {
    ...oneTrackTerminalFallback,
    tracks: [track("2026-08-25 08:00:00", "快件已揽收", "1")],
    successAtMs: NOW + 1_000,
  },
);
assert.equal(accumulatedTerminalFallback.complete, true);
assert.equal(manualTimelineIsComplete(accumulatedTerminalFallback), true);

const fresherCompleteK100 = {
  ...pack("TRANSIT", [track("2026-08-26 14:00:00", "更新完整轨迹", "0")]),
  provider: "kuaidi100",
  complete: true,
  successAtMs: NOW - 10_000,
};
assert.equal(
  selectTimelineAuthority(null, [olderCompleteKdniao, fresherCompleteK100])
    ?.provider,
  "kuaidi100",
);

const accumulatedComplete = mergeTimelinePackage(
  { ...olderCompleteKdniao, complete: true },
  {
    ...olderCompleteKdniao,
    complete: false,
    tracks: [track("2026-08-26 12:00:00", "增量节点", "0")],
    successAtMs: NOW + 20_000,
  },
);
assert.equal(accumulatedComplete.complete, true);

const structuredKdniao = {
  ...olderCompleteKdniao,
  structuredStatus: true,
};
const laterUnstructuredKdniao = {
  ...olderCompleteKdniao,
  structuredStatus: false,
  tracks: [track("2026-08-26 12:00:00", "基础 State 新状态", "")],
  statusEventAtMs: parseProviderTime("2026-08-26 12:00:00"),
  latestTimeText: "2026-08-26 12:00:00",
  latestDetail: "基础 State 新状态",
};
const mergedUnstructuredKdniao = mergeTimelinePackage(
  structuredKdniao,
  laterUnstructuredKdniao,
);
assert.equal(mergedUnstructuredKdniao.latestDetail, "基础 State 新状态");
assert.equal(mergedUnstructuredKdniao.structuredStatus, false);

const cachedRawMoto = {
  ...newerPartialMoto,
  rawCourierCode: "JDVD",
};
const newerMotoWithoutRaw = {
  ...newerPartialMoto,
  latestTimeText: "2026-08-26 14:00:00",
  latestDetail: "较新但无原码的旧格式响应",
  tracks: [track("2026-08-26 14:00:00", "较新但无原码的旧格式响应", "0")],
  successAtMs: NOW + 20_000,
};
assert.equal(
  mergeTimelinePackage(cachedRawMoto, newerMotoWithoutRaw).rawCourierCode,
  "JDVD",
  "a same-provider refresh in the legacy shape must not erase a persisted raw code",
);

const conflicting = mergeTracks(
  [track("2026-08-26 10:00:00", "同一节点", "501")],
  [track("2026-08-26 10:00:00", "同一节点", "3")],
);
assert.equal(conflicting.length, 2);

// 同包内同文案、5 分钟内的节点合并（用户定 2026-09-06，三端同 Pipi）：保留较新的一条，老的补空字段；
// 相隔更久的同文案仍是两条事件；结构化状态冲突的不合并。
{
  const nearDuplicates = mergeTracks(
    [track("2026-09-06 00:19:43", "预计9月6日发货，9月8日(周二)送达", "")],
    [track("2026-09-06 00:19:45", "预计9月6日发货，9月8日(周二)送达", "101")],
  );
  assert.equal(nearDuplicates.length, 1);
  assert.equal(nearDuplicates[0].timeText, "2026-09-06 00:19:45");
  assert.equal(nearDuplicates[0].statusCode, "101");
  const farApart = mergeTracks(
    [track("2026-09-05 13:48:17", "温馨提示：您的订单预计9月6日09:00-15:00送达", "")],
    [track("2026-09-05 14:28:08", "温馨提示：您的订单预计9月6日09:00-15:00送达", "")],
  );
  assert.equal(farApart.length, 2);
  const conflictingNear = mergeTracks(
    [track("2026-09-06 00:19:43", "您的快件已揽收完成", "501")],
    [track("2026-09-06 00:19:45", "您的快件已揽收完成。", "3")],
  );
  assert.equal(conflictingNear.length, 2, "conflicting structured codes are never collapsed");
  const punctuationOnly = mergeTracks(
    [track("2026-09-05 15:47:18", "您的快件已揽收完成。", "")],
    [track("2026-09-05 15:47:28", "您的快件已揽收完成", "")],
  );
  assert.equal(punctuationOnly.length, 1);
  // Audit D11 (adopted 2026-09-25; 2026-09-09 parity correction): an origin tag on a node without a
  // status code is provenance. Two tags on uncoded nodes still collapse; coded nodes of different
  // origins keep both.
  const tagged = (time: string, code: string, source: string): TrackNode => ({
    ...track(time, "快件已到达【上海转运中心】", code),
    raw: { ...(code ? { statusCode: code } : {}), _pipiStatusSource: source },
  });
  assert.equal(mergeTracks([tagged("2026-09-06 08:00:00", "", "interface5")],
    [tagged("2026-09-06 08:02:00", "", "jingdong_h5")]).length, 1,
    "an origin tag without a status code does not block the near-time merge");
  assert.equal(mergeTracks([tagged("2026-09-06 08:00:00", "104", "interface5")],
    [tagged("2026-09-06 08:02:00", "", "jingdong_h5")]).length, 1);
  assert.equal(mergeTracks([tagged("2026-09-06 08:00:00", "104", "interface5")],
    [tagged("2026-09-06 08:02:00", "104", "kdniao")]).length, 2,
    "coded nodes of different origins are different structured states");
}

const cachedWithoutStatus = track(
  "2026-08-26 10:00:00",
  "  快件 已到达；  ",
  "",
);
const refreshedWithStatus = track(
  "2026-08-26 10:00:00",
  "快件 已到达",
  "501",
);
const supplemented = mergeTracks(
  [cachedWithoutStatus],
  [refreshedWithStatus],
);
assert.equal(supplemented.length, 1);
assert.equal(supplemented[0].statusCode, "501");
assert.equal(supplemented[0].detail, "快件 已到达");

const refreshedWithoutStatus = track(
  "2026-08-26 10:00:00",
  "快件 已到达！",
  "",
);
const retainedMetadata = mergeTracks(
  [refreshedWithStatus],
  [refreshedWithoutStatus],
);
assert.equal(retainedMetadata.length, 1);
assert.equal(retainedMetadata[0].statusCode, "501");
assert.equal(retainedMetadata[0].detail, "快件 已到达！");

const retainedStatusOnly = mergeTracks(
  [],
  [{
    timeText: "2026-08-26 12:00:00",
    timeMs: parseProviderTime("2026-08-26 12:00:00"),
    detail: "",
    statusCode: "501",
    raw: { time: "2026-08-26 12:00:00", statusCode: "501" },
  }],
);
assert.equal(retainedStatusOnly.length, 1);
assert.equal(retainedStatusOnly[0].statusCode, "501");

const equalTime = "2026-08-26 12:30:00";
const currentProgress = pack("TRANSIT", [track(equalTime, "运输中", "0")]);
const staleEqualTime = pack("ORDERED", [track(equalTime, "已下单", "101")]);
const equalTimeMerged = mergeTimelinePackage(currentProgress, staleEqualTime);
assert.equal(equalTimeMerged.semantic, "TRANSIT");
assert.equal(
  equalTimeMerged.latestDetail,
  "运输中",
  "an equal-time lower-stage response must not regress the current status",
);

// 更新头条: a same-provider refresh may carry strictly newer nodes and no recognizable state at all
// (「已发出」 matches no pattern), and the row must not keep showing 13:53 while tracks[0] is 14:57.
const retainedTransit = pack("TRANSIT", [
  track("2026-08-26 13:53:00", "快件已到达深圳中转场", "0"),
]);
const newerUnknownRefresh = pack("UNKNOWN", [
  track("2026-08-26 14:57:00", "您的快件已发出", ""),
  track("2026-08-26 14:52:00", "您的快件已打包", ""),
]);
const refreshedHeadline = mergeTimelinePackage(
  retainedTransit,
  newerUnknownRefresh,
);
assert.equal(
  refreshedHeadline.semantic,
  "TRANSIT",
  "an unrecognized refresh proves no new status",
);
assert.equal(refreshedHeadline.tracks[0]?.detail, "您的快件已发出");
assert.equal(
  refreshedHeadline.latestDetail,
  "您的快件已发出",
  "the headline must be the newest node of the merged set, not the retained summary",
);
assert.equal(refreshedHeadline.latestTimeText, "2026-08-26 14:57:00");

const compactableTracks = Array.from({ length: 170 }, (_, index) => ({
  ...track("2026-08-26 12:00:00", `运输节点 ${index}`, "0"),
  timeMs: NOW - index * 60_000,
}));
const oldestOrdered = compactableTracks[compactableTracks.length - 1];
oldestOrdered.detail = "快递已下单";
oldestOrdered.statusCode = "101";
oldestOrdered.raw = { statusCode: "101", _pipiStatusSource: "meizu" };
const compactedTracks = mergeTracks([], compactableTracks);
assert.equal(compactedTracks.length, compactableTracks.length,
  "same-source history must remain intact until the parcel retention deadline");
assert.equal(
  containsTimelineStartTrack(compactedTracks),
  true,
  "long histories must retain the oldest order or pickup boundary",
);

// 备注（用户定 2026-09-05 晚）：状态词 · 备注，列表页、详情页、桌面卡片同一格式；没有备注就是状态词。
{
  const plain = shipment("noted", "TRANSIT", NOW - 60_000);
  assert.equal(withShipmentNote("运输中", plain), "运输中");
  assert.equal(withShipmentNote("运输中", { ...plain, note: "  " }), "运输中");
  assert.equal(
    withShipmentNote("运输中", { ...plain, note: "给妈妈的" }),
    `运输中${NOTE_SEPARATOR}给妈妈的`,
  );
  // 桌面卡片：行里状态词与备注分开带；4×2 用 withNote 拼，2×2 放不下只显示状态词（用户定 2026-09-06）。
  const notedWidget = buildWidgetSnapshot([{ ...plain, note: " 给妈妈的 " }], NOW);
  assert.equal(notedWidget.rows[0]?.statusLabel, "运输中");
  assert.equal(notedWidget.rows[0]?.note, "给妈妈的");
  assert.equal(withNote("运输中", notedWidget.rows[0]?.note), `运输中${NOTE_SEPARATOR}给妈妈的`);
  assert.equal(withNote("运输中", undefined), "运输中");
  // Owner 2026-11-20: widget rows carry the outgoing flag so both sizes show the gray 寄 tag.
  const outgoing = { ...plain, identity: { ...plain.identity, sender: true } };
  assert.equal(buildWidgetSnapshot([outgoing], NOW).rows[0]?.sender, true);
  assert.equal(notedWidget.rows[0]?.sender, false);
}

const widget = buildWidgetSnapshot([
  shipment("complete", "COMPLETED", NOW - 60_000),
  shipment("transit", "TRANSIT", NOW - 120_000),
  shipment("waiting", "WAITING_PICKUP", NOW - 180_000),
], NOW);
assert.equal(widget.headline?.semantic, "WAITING_PICKUP");
assert.equal(widget.activeCount, 2);
assert.deepEqual(widget.rows.map((row) => row.shipmentId), [
  "waiting",
  "transit",
  "complete",
]);

assert.deepEqual(
  sortShipments([
    shipment("complete", "COMPLETED", NOW),
    shipment("cancelled", "CANCELLED", NOW),
    shipment("unknown", "UNKNOWN", NOW),
    shipment("danger", "DANGER", NOW),
    shipment("ordered", "ORDERED", NOW),
    shipment("shipped", "SHIPPED", NOW),
    shipment("picked", "PICKED", NOW),
    shipment("transit", "TRANSIT", NOW),
    shipment("delivery", "DELIVERY", NOW),
    shipment("waiting", "WAITING_PICKUP", NOW),
  ]).map((item) => item.identity.id),
  [
    "waiting",
    "delivery",
    "transit",
    "picked",
    "shipped",
    "ordered",
    "danger",
    "unknown",
    "cancelled",
    "complete",
  ],
);

{
  const rows = [
    ["august-31", "2026-08-31 14:20:00"],
    ["september-1", "2026-09-01 08:49:00"],
    ["august-30", "2026-08-30 16:06:00"],
  ].map(([id, timeText], index) => {
    const row = shipment(id, "COMPLETED", NOW - index * 1000);
    row.timeline.latestTimeText = timeText;
    row.timeline.statusEventAtMs = null;
    return row;
  });
  const expected = ["september-1", "august-31", "august-30"];
  assert.deepEqual(sortShipments(rows).map((row) => row.identity.id), expected,
    "same-status rows follow the displayed event time, not sync completion order");
  for (const row of rows) row.timeline.statusEventAtMs = row.updatedAtMs;
  assert.deepEqual(sortShipments(rows).map((row) => row.identity.id), expected,
    "an older structured status time cannot override the displayed headline time");
  assert.equal(rows[0].identity.id, "august-31", "sorting does not mutate stored input");
}

{
  const domesticAt = Date.parse("2026-11-19T10:40:36Z");
  const watchAt = Date.parse("2026-11-19T12:34:00Z");
  const domestic = shipment("sto-9916", "TRANSIT", domesticAt);
  const international = shipment("fedex-6132", "TRANSIT", watchAt);
  domestic.timeline.latestTimeText = "2026-11-19 18:40:36";
  international.identity.sourceProvider = "lastscanned";
  international.timeline.latestTimeText = "2026-11-19 07:34:00";
  const missingHeadlineClock = shipment("missing-clock", "TRANSIT", watchAt + 60_000);
  missingHeadlineClock.timeline.latestTimeText = "";
  missingHeadlineClock.timeline.tracks = [];

  assert.deepEqual(sortShipments([domestic, missingHeadlineClock, international])
    .map((row) => row.identity.id), ["fedex-6132", "sto-9916", "missing-clock"],
    "rank by the Watch scan epoch and the visible domestic headline, with untimed rows last");
}

assert.equal(pruneShipments([
  shipment("fourteen-day-boundary", "COMPLETED", NOW - 14 * 86400000 + 1),
], NOW).length, 1);

assert.equal(
  pruneShipments(
    [shipment("old-complete", "COMPLETED", NOW - 14 * 24 * 60 * 60 * 1000)],
    NOW,
  ).length,
  0,
);
assert.equal(
  pruneShipments(
    [shipment("old-cancelled", "CANCELLED", NOW - 4 * 60 * 60 * 1000)],
    NOW,
  ).length,
  0,
);

// 没有可信节点时间的终态行，倒计时以 settledAtMs 为准，不再被 updatedAtMs 的每次写入重置
// （用户 2026-09-07 报：签收七天之后又被带回列表）。
{
  const settled = shipment("settled-blank", "COMPLETED", NOW);
  const blank: Shipment = {
    ...settled,
    timeline: { ...settled.timeline, latestTimeText: "", statusEventAtMs: null, tracks: [] },
    updatedAtMs: NOW,
  };
  assert.equal(
    pruneShipments([{ ...blank, settledAtMs: NOW - 15 * 24 * 60 * 60 * 1000 }], NOW).length,
    0,
    "settled fifteen days ago expires even though it was just written",
  );
  assert.equal(
    pruneShipments([{ ...blank, settledAtMs: NOW - 60_000 }], NOW).length,
    1,
    "settled a minute ago stays for its retention window",
  );
  // The displayed logistics date supersedes a newer local fallback (user decision, 2026-09-16).
  const withHistory: Shipment = {
    ...blank,
    settledAtMs: NOW - 60_000,
    timeline: {
      ...blank.timeline,
      statusEventAtMs: NOW - 15 * 24 * 60 * 60 * 1000,
      latestTimeText: new Date(NOW - 15 * 24 * 60 * 60 * 1000).toISOString(),
      tracks: [{
        timeMs: NOW - 15 * 24 * 60 * 60 * 1000,
        timeText: "",
        detail: "您的快件已签收，感谢使用",
      }],
    },
  };
  assert.equal(
    pruneShipments([withHistory], NOW).length,
    0,
    "a fresh settled stamp cannot extend the older displayed date",
  );
  assert.equal(
    pruneShipments([{ ...withHistory, settledAtMs: undefined }], NOW).length,
    0,
    "removing the fallback does not change the displayed-date cutoff",
  );
}

// AGENTS §9: a trusted signature freezes background refresh even when history is missing.
{
  const settled = shipment("thaw-empty", "COMPLETED", NOW - 3 * 24 * 60 * 60 * 1000);
  const withHistory: Shipment = {
    ...settled,
    timeline: {
      ...settled.timeline,
      tracks: [{
        timeMs: NOW - 3 * 24 * 60 * 60 * 1000,
        timeText: "",
        detail: "您的快件已签收",
      }],
    },
  };
  assert.equal(
    shouldRefreshShipment(withHistory, NOW),
    false,
    "a settled row that still has its history stays frozen",
  );
  const emptied: Shipment = {
    ...withHistory,
    timeline: { ...withHistory.timeline, tracks: [] },
    sourceTimeline: null,
    manualTimelines: [],
  };
  assert.equal(
    shouldRefreshShipment(emptied, NOW),
    false,
    "missing history does not override a trusted signature for background refresh",
  );
}

// The displayed date owns retention; trusted terminal evidence still owns refresh freezing.
{
  assert.equal(shouldRefreshShipment(shipment("just-signed", "COMPLETED", NOW), NOW), false);
  assert.equal(shouldRefreshShipment(shipment("clock-skew", "COMPLETED", NOW + 1), NOW), true);
  assert.equal(shouldRefreshShipment(shipment("invalid-future", "COMPLETED", NOW + 6 * 60000), NOW), true);
  const old = shipment("terminal-clock", "COMPLETED", NOW - 16 * 24 * 60 * 60 * 1000);
  const reminder = track("2026-08-25 12:00:00", "售后提醒", "");
  old.timeline = { ...old.timeline, latestTimeText: reminder.timeText, tracks: [reminder] };
  assert.equal(terminalEvidenceAtMs(old, NOW), old.timeline.statusEventAtMs);
  assert.equal(pruneShipments([old], NOW).length, 1);
  const unknown = { ...old, timeline: { ...old.timeline, statusEventAtMs: null } };
  assert.equal(terminalEvidenceAtMs(unknown, NOW), 0, "ordinary prose is not terminal time evidence");
  assert.equal(shouldRefreshShipment(unknown, NOW), true);
  const signature = track("2026-08-24 12:00:00", "快件已签收", "");
  assert.equal(terminalEvidenceAtMs({ ...unknown, timeline: {
    ...unknown.timeline, tracks: [reminder, signature],
  } }, NOW), 0, "delivery prose cannot supply a missing structured terminal clock");
  const cancelled = { ...old, settledAtMs: NOW - 60_000,
    timeline: { ...old.timeline, semantic: "CANCELLED" as const } };
  // Audit L14 / user default #4 (2026-09-25): the four cancelled hours start at the displayed logistics
  // time, like signed retention; this row displays 2026-08-25, so a fresh terminal stamp cannot keep it.
  assert.equal(pruneShipments([cancelled], NOW).length, 0, "the displayed date owns the cancelled window");
  const undated = { ...cancelled, timeline: { ...cancelled.timeline, latestTimeText: "" } };
  assert.equal(pruneShipments([undated], NOW).length, 1,
    "without a displayed date the first terminal stamp is stable for cancellation too");
  const recentlyShown = { ...cancelled, settledAtMs: NOW - 5 * 60 * 60 * 1000, timeline: {
    ...cancelled.timeline, latestTimeText: new Date(NOW - 3 * 60 * 60 * 1000 + 8 * 3_600_000)
      .toISOString().slice(0, 19).replace("T", " ") } };
  assert.equal(pruneShipments([recentlyShown], NOW).length, 1,
    "a cancellation displayed three hours ago stays, whatever the older local stamp");
}

// At the same time, a station dispatch outranks an ordinary delivery regardless of coverage.
for (const historyStatus of ["UNKNOWN", "DELIVERY"] as const) {
  const value = shipment("8238522608021", "TRANSIT", NOW - 120_000);
  const stationTrack = (at: number, detail: string, code = "") => track(
    new Date(at + 8 * 3_600_000).toISOString().slice(0, 19).replace("T", " "), detail, code);
  const stationAt = historyStatus === "UNKNOWN" ? NOW - 60_000 : NOW;
  const moto: TimelinePackage = { ...value.timeline, provider: "v4_query", semantic: "DELIVERY",
    structuredStatus: true, statusEventAtMs: stationAt, complete: false,
    normalizedStatus: { version: 1, scope: "SHIPMENT", semantic: "DELIVERY", code: "STA_DELIVERING",
      text: "驿站派送中", priority: 1, eventAtMs: stationAt, structured: true },
    tracks: [stationTrack(stationAt, "Carrier event", "STA_DELIVERING"),
      stationTrack(stationAt - 60_000, "已揽收")],
  };
  moto.tracks[0].raw = { logisticsStatus: "STA_DELIVERING", _pipiStatusSource: "moto" };
  const h5: TimelinePackage = { ...moto, provider: "k100_h5", complete: true, normalizedStatus: undefined,
    semantic: historyStatus, structuredStatus: historyStatus !== "UNKNOWN",
    statusEventAtMs: historyStatus === "UNKNOWN" ? null : NOW,
    latestTimeText: new Date(NOW).toISOString(), latestDetail: "H5 latest event",
    tracks: Array.from({ length: 14 }, (_, index) =>
      stationTrack(NOW - index * 60_000, index === 13 ? "已揽收" : "H5 event")),
  };
  value.manualTimelines = [h5, moto];
  value.detailSelection = { provider: "k100_h5", selectedAtMs: NOW };
  const detail = selectShipmentDetailTimeline(value);
  const selected = selectShipmentTimeline(value);
  assert.equal(detail.provider, "k100_h5");
  assert.deepEqual(detail.tracks, h5.tracks);
  assert.equal(selected.latestDetail, h5.latestDetail);
  assert.equal(selected.provider, detail.provider);
  assert.equal(detail.semantic, "DELIVERY");
  assert.equal(detail.statusEventAtMs, stationAt);
  assert.deepEqual(shipmentDetailPresentationStatus(value, detail),
    { semantic: "DELIVERY", text: "待上门" });
  const displayed = { ...value, timeline: selected };
  assert.deepEqual(shipmentPresentationStatus(displayed),
    { semantic: "DELIVERY", text: "待上门" });
  assert.equal(buildWidgetSnapshot([displayed], NOW).rows[0].statusLabel, "待上门");
  assert.equal(shipmentPresentationStatus({ ...displayed, timeline: {
    ...selected, statusEventAtMs: NOW + 1,
  } }).text, "派送中", "a different status event cannot inherit the former subtype");
  assert.equal(shipmentPresentationStatus({ ...displayed, timeline: {
    ...selected, semantic: "COMPLETED",
  } }).text, "已签收");
}

console.log("status policy tests passed");

import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { memory } from "./state-storage-mock";
import { seedRecognizedCarriers } from "./carrier-recognition-seed";
import type { AccountBinding, NormalizedStatus, Shipment, StatusSemantic, TimelinePackage } from "../models";
import type { AccountParcelDto } from "../services/account-parser";
import { parseAccountSyncResponse } from "../services/account-parser";
import { applyEnhancementMetadata, cachedEnhancementParcels, fetchAccountParcels, parcelToShipment } from "../services/account-sync";
import {
  cainiaoEnhancementPhone,
  ENHANCEMENT_MIN_BUDGET_MS,
  ENHANCEMENT_ROUTE,
  enhanceAccountParcels,
  enhancementIdentityFingerprint,
  loadEnhancementIdentity,
} from "../services/enhanced-account";
import {
  applySameSourceTimeline,
  applyTargetedAccountShipment,
  asAccountDetailObservation,
  cainiaoAutomaticNeedsH5Supplement,
  cainiaoHasTrajectoryGap,
  cainiaoSamsungPackage,
  cainiaoSupplementTimes,
  hasRealShipmentHeadline,
  rankShipmentDetailCandidates,
  resolveCainiaoStatusAuthority,
  reusedWaybillShipment,
  selectShipmentDetailPresentation,
  selectShipmentDetailTimeline,
  selectShipmentTimeline,
  shipmentDetailCandidateEvidence,
  shipmentDetailIncompleteReason,
  shipmentSelectionEvidence,
  signedRefreshFrozen,
  statusAlignmentOutOfStep,
  statusAlignmentTimes,
} from "../services/shipment-policy";
import { timelineCapability } from "../services/status";
import { TIMELINE_SLOT } from "../services/timeline-slot";
import { clearDiagnostics, diagnosticText, readDiagnostics, setDiagnosticsEnabled } from "../services/logger";
import { saveGatewayToken } from "../services/credentials";
import { emptyState, enableBindingEnhancement, loadState, removeBinding, saveState } from "../services/storage";
import {
  planCainiaoFollowupIds,
  runShipmentEnrichmentForTesting,
  runTargetedShipmentRefreshForTesting,
  synchronizeAccountListForTesting,
} from "../services/sync";

const BASE_NOW = Date.parse("2026-12-10T10:00:00Z"); // 2026-12-10 18:00:00 +08:00
let currentNow = BASE_NOW;
const realNow = Date.now;
Date.now = () => currentNow;
process.on("exit", () => { Date.now = realNow; });

Object.assign(Crypto, {
  hmacSHA256: (value: string, key: string) => ({
    toHexString: () => createHmac("sha256", key).update(value).digest("hex"),
  }),
  generateSymmetricKey: () => ({ toHexString: () => "0123456789abcdef0123456789abcdef" }),
});
Object.assign(globalThis, {
  UUID: { string: () => "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee" },
  Widget: { reloadAll() {} },
  Script: { directory: "/synthetic", name: "Synthetic" },
});

const PHONE = "13800000001";
const OTHER_PHONE = "13900000002";
const WAYBILL = "YT0000000001234";
const WAYBILL_2 = "JT0000000002345";
const ORDER = "3650000000000009";

function status(semantic: StatusSemantic, eventAtMs: number, structured = semantic !== "UNKNOWN"): NormalizedStatus {
  const labels: Record<StatusSemantic, string> = {
    CANCELLED: "已取消",
    DANGER: "异常",
    ORDERED: "已下单",
    SHIPPED: "已发货",
    PICKED: "已揽收",
    TRANSIT: "运输中",
    DELIVERY: "派送中",
    WAITING_PICKUP: "待取件",
    COMPLETED: "已签收",
    UNKNOWN: "",
  };
  return {
    version: 1,
    scope: "SHIPMENT",
    semantic,
    code: structured ? semantic : "",
    text: labels[semantic],
    priority: semantic === "COMPLETED" ? 90 : semantic === "WAITING_PICKUP" ? 70 : semantic === "DELIVERY" ? 60 : 40,
    eventAtMs: structured ? eventAtMs : 0,
    structured,
  };
}

function shanghaiTime(atMs: number): string {
  return new Date(atMs + 8 * 3_600_000).toISOString().slice(0, 19).replace("T", " ");
}

function cainiaoDto(overrides: Partial<AccountParcelDto> = {}): AccountParcelDto {
  const atMs = BASE_NOW - 30 * 60_000; // 17:30
  return {
    source: "interface5",
    ownerId: WAYBILL,
    waybill: WAYBILL,
    orderId: "",
    accountOrder: false,
    courierCode: "YTO",
    rawCourierCode: "YTO",
    rawCompanyName: "圆通速递",
    companyName: "圆通速递",
    carrierNormalization: { standardCode: "YTO", displayName: "圆通速递", kuaidi100Code: "yuantong", isBuiltIn: true, tableVersion: "v1" },
    sourceProvider: "CaiNiao",
    sourceStateCode: "104",
    sourceStateText: "运输中",
    semantic: "TRANSIT",
    normalizedStatus: status("TRANSIT", atMs),
    normalizedStatusScope: "SHIPMENT",
    normalizedStatusSemantic: "TRANSIT",
    normalizedStatusText: "运输中",
    receiverPhone: PHONE,
    senderPhone: "",
    latestTimeText: shanghaiTime(atMs),
    latestDetail: "快递状态已更新",
    tracks: [{ timeText: shanghaiTime(atMs), detail: "快递状态已更新", statusCode: "104", normalizedStatus: status("TRANSIT", atMs) }],
    routeUrl: "https://h5.m.cainiao.com/waybill-detail.html?secretKey=synthetic",
    projectionUrl: "",
    ...overrides,
  };
}

function samsungParcelPayload(
  waybill: string,
  wholeSemantic: StatusSemantic,
  wholeAtMs: number,
  events: ReadonlyArray<{ atMs: number; detail: string; semantic: StatusSemantic; structured?: boolean }>,
  phone = PHONE,
) {
  return {
    phone,
    waybill,
    normalizedStatus: status(wholeSemantic, wholeAtMs, wholeSemantic !== "UNKNOWN"),
    events: events.map(ev => ({
      atMs: ev.atMs,
      time: shanghaiTime(ev.atMs),
      detail: ev.detail,
      normalizedStatus: status(ev.semantic, ev.atMs, ev.structured ?? ev.semantic !== "UNKNOWN"),
    })),
  };
}

function v5QueryPackage(
  waybill: string,
  semantic: StatusSemantic,
  eventAtMs: number,
  tracks: ReadonlyArray<{ atMs: number; detail: string; semantic?: StatusSemantic }>,
): TimelinePackage {
  const nodes = tracks.map(item => ({
    timeText: shanghaiTime(item.atMs),
    timeMs: item.atMs,
    detail: item.detail,
    statusCode: item.semantic || "",
    raw: item.semantic ? { normalizedStatus: status(item.semantic, item.atMs), _pipiStatusSource: "v5_query" } : {},
  }));
  return {
    provider: TIMELINE_SLOT.V5_QUERY,
    waybill,
    courierCode: "YTO",
    companyName: "圆通速递",
    semantic,
    structuredStatus: semantic !== "UNKNOWN",
    statusEventAtMs: semantic !== "UNKNOWN" ? eventAtMs : null,
    ...(semantic !== "UNKNOWN" ? { normalizedStatus: status(semantic, eventAtMs) } : {}),
    latestTimeText: nodes[0]?.timeText || "",
    latestDetail: nodes[0]?.detail || "",
    tracks: nodes,
    successAtMs: currentNow,
  };
}

function cnH5Package(
  waybill: string,
  tracks: ReadonlyArray<{ atMs: number; detail: string; semantic?: StatusSemantic }>,
): TimelinePackage {
  const nodes = tracks.map(item => ({
    timeText: shanghaiTime(item.atMs),
    timeMs: item.atMs,
    detail: item.detail,
    statusCode: item.semantic || "",
    raw: item.semantic ? { normalizedStatus: status(item.semantic, item.atMs), _pipiStatusSource: "cn_h5" } : {},
  }));
  return {
    provider: TIMELINE_SLOT.CN_H5,
    complete: true,
    waybill,
    courierCode: "YTO",
    companyName: "圆通速递",
    semantic: "UNKNOWN",
    structuredStatus: false,
    statusEventAtMs: null,
    latestTimeText: nodes[0]?.timeText || "",
    latestDetail: nodes[0]?.detail || "",
    tracks: nodes,
    successAtMs: currentNow,
  };
}

// 1. Slot capability & registration invariants (§2.4)
assert.equal(timelineCapability(TIMELINE_SLOT.V3_LIST), "unknown", "v3_list never enters the five capability buckets");

// 2. Request scope & batching: active Cainiao parcels + stored omitted parcels + JD orders in one request;
//    frozen, cancelled, unbound, manual, and purpose=image excluded (§2.1, §5)
{
  memory.clear();
  setDiagnosticsEnabled(true);
  currentNow = BASE_NOW;
  const identity = loadEnhancementIdentity();
  const binding: AccountBinding = {
    source: "interface5",
    phone: PHONE,
    boundAtMs: BASE_NOW - 86_400_000,
    enhancedMode: true,
    enhancedAtMs: BASE_NOW - 10_000,
    enhancedIdentityFingerprint: enhancementIdentityFingerprint(identity),
  };
  const unboundBinding: AccountBinding = { source: "interface5", phone: OTHER_PHONE, boundAtMs: BASE_NOW - 86_400_000 };

  const activeFresh = cainiaoDto({ ownerId: WAYBILL, waybill: WAYBILL });
  const cancelledFresh = cainiaoDto({
    ownerId: "YT0000000009001", waybill: "YT0000000009001",
    semantic: "CANCELLED", normalizedStatus: status("CANCELLED", BASE_NOW - 60_000),
  });
  const unenhancedFresh = cainiaoDto({
    ownerId: "YT0000000009002", waybill: "YT0000000009002", receiverPhone: OTHER_PHONE,
  });
  const jdOrder: AccountParcelDto = {
    ...cainiaoDto(),
    ownerId: ORDER, orderId: ORDER, waybill: ORDER, accountOrder: true,
    courierCode: "JDKD", companyName: "京东商品快递", sourceProvider: "JingDong",
    sourceStateCode: "104",
  };
  assert.equal(cainiaoEnhancementPhone(activeFresh, [binding, unboundBinding]), PHONE);
  assert.equal(cainiaoEnhancementPhone(unenhancedFresh, [binding, unboundBinding]), "");
  assert.equal(cainiaoEnhancementPhone(jdOrder, [binding]), "");

  // Stored omitted active Cainiao parcel -> included via cachedEnhancementParcels
  const omittedActiveShipment = parcelToShipment({ ...cainiaoDto({ ownerId: WAYBILL_2, waybill: WAYBILL_2, courierCode: "JT", companyName: "极兔速递" }), enhancedMode: true }, [PHONE], BASE_NOW - 3_600_000)!;
  // Stored three-state signed frozen Cainiao parcel -> excluded
  let frozenShipment = parcelToShipment({
    ...cainiaoDto({
      ownerId: "YT0000000009003", waybill: "YT0000000009003",
      semantic: "COMPLETED", sourceStateCode: "107", normalizedStatus: status("COMPLETED", BASE_NOW - 600_000),
    }),
    enhancedMode: true,
  }, [PHONE], BASE_NOW - 600_000)!;
  frozenShipment = applySameSourceTimeline(frozenShipment, cnH5Package("YT0000000009003", [
    { atMs: BASE_NOW - 600_000, detail: "【上海市】已签收", semantic: "COMPLETED" },
    { atMs: BASE_NOW - 86_400_000, detail: "【杭州市】已揽收", semantic: "PICKED" },
  ]), BASE_NOW - 600_000);
  assert.equal(signedRefreshFrozen(frozenShipment, BASE_NOW), true);

  // Manual row -> excluded
  const manualShipment: Shipment = {
    ...omittedActiveShipment,
    identity: { ...omittedActiveShipment.identity, id: "manual:YT0000000009004", sourceId: "YT0000000009004", manuallyAdded: true, bindingSource: null },
  };

  const cachedRefs = cachedEnhancementParcels(
    [omittedActiveShipment, frozenShipment, manualShipment],
    [binding, unboundBinding],
    new Set([WAYBILL, "YT0000000009001", "YT0000000009002", ORDER]),
    BASE_NOW,
  );
  assert.deepEqual(cachedRefs.map(item => item.waybill), [WAYBILL_2]);

  // Frozen row still present in fresh v5_list is also excluded
  const frozenFresh = cainiaoDto({
    ownerId: "YT0000000009003", waybill: "YT0000000009003",
    semantic: "COMPLETED", sourceStateCode: "107", normalizedStatus: status("COMPLETED", BASE_NOW - 600_000),
  });

  let syncCalls = 0;
  clearDiagnostics();
  const enhanced = await enhanceAccountParcels(
    [activeFresh, cancelledFresh, unenhancedFresh, frozenFresh, jdOrder, ...cachedRefs],
    [binding, unboundBinding],
    {
      identity,
      storedShipments: [omittedActiveShipment, frozenShipment, manualShipment],
      now: BASE_NOW,
      request: async payload => {
        syncCalls += 1;
        assert.deepEqual(payload, {
          operation: "sync",
          identity,
          orders: [{ phone: PHONE, orderId: ORDER }],
          parcels: [
            { phone: PHONE, waybill: WAYBILL },
            { phone: PHONE, waybill: WAYBILL_2 },
          ],
        });
        return {
          records: [{ phone: PHONE, orderId: ORDER, realWaybill: "JD0000000001111", imageUrl: "" }],
          ambiguousOrderIds: [],
          parcels: [
            samsungParcelPayload(WAYBILL, "DELIVERY", BASE_NOW, [
              { atMs: BASE_NOW, detail: "【上海市】快件正在派送中", semantic: "DELIVERY" },
              { atMs: BASE_NOW - 7_200_000, detail: "【杭州市】快件已发车", semantic: "TRANSIT" },
            ]),
            samsungParcelPayload(WAYBILL_2, "WAITING_PICKUP", BASE_NOW - 60_000, [
              { atMs: BASE_NOW - 60_000, detail: "【上海市】已存放在菜鸟驿站", semantic: "WAITING_PICKUP" },
            ]),
            // Extra Samsung-only parcel absent locally: must be ignored, never create a row
            samsungParcelPayload("YT0000000009999", "DELIVERY", BASE_NOW, [
              { atMs: BASE_NOW, detail: "三星独有件", semantic: "DELIVERY" },
            ]),
          ],
        };
      },
    },
  );
  assert.equal(syncCalls, 1, "JD orders and Cainiao parcels share a single Samsung sync request");
  assert.equal(enhanced[0].enhancedCainiaoTimeline?.provider, TIMELINE_SLOT.V3_LIST);
  assert.equal(enhanced[0].enhancedCainiaoTimeline?.semantic, "DELIVERY");
  assert.equal(enhanced[0].enhancedCainiaoTimeline?.complete, false);
  assert.equal(enhanced[4].enhancedWaybill, "JD0000000001111");
  assert.equal(enhanced[5].enhancedCainiaoTimeline?.semantic, "WAITING_PICKUP");

  const diag = readDiagnostics().find(entry => entry.event === "account.enhanced.completed")!;
  assert.equal(diag.details.requestedOrderCount, 1);
  assert.equal(diag.details.requestedParcelCount, 2);
  assert.equal(diag.details.matchedParcelCount, 2);
  assert.equal(diag.details.parcelEventCount, 3);
  for (const secret of [PHONE, OTHER_PHONE, WAYBILL, WAYBILL_2, "快件正在派送中", identity.accountId]) {
    assert.equal(diagnosticText().includes(secret), false, `diagnostics must not leak ${secret}`);
  }

  // Detail image requests never include Cainiao parcels
  await enhanceAccountParcels([activeFresh, jdOrder], [binding], {
    identity,
    purpose: "image",
    request: async payload => {
      assert.equal("parcels" in payload, false, "detail image requests do not send parcels");
      return { records: [], ambiguousOrderIds: [] };
    },
  });

  // Budget exhausted records requestedParcelCount and falls back cleanly
  clearDiagnostics();
  await enhanceAccountParcels([activeFresh], [binding], {
    identity,
    deadlineAtMs: BASE_NOW + ENHANCEMENT_MIN_BUDGET_MS - 100,
    request: async () => { assert.fail("insufficient budget must skip Samsung"); },
  });
  const skipped = readDiagnostics().find(entry => entry.event === "account.enhanced.skipped")!;
  assert.equal(skipped.details.requestedParcelCount, 1);
  assert.equal(skipped.details.matchedParcelCount, 0);
  assert.equal(skipped.details.parcelEventCount, 0);
}

// 3. Status & headline handover rules (S3 vs S5, 5-min window, newer detail headline, unstructured Samsung,
//    detail candidate last-place ranking, only-Samsung incomplete/unaligned/unfrozen, unbind & waybill reuse) (§2.3, §2.4, §2.5)
{
  currentNow = BASE_NOW;
  const xiaomiAt = BASE_NOW - 30 * 60_000; // 17:30 TRANSIT
  const [dtoWithSamsung] = await enhanceAccountParcels([cainiaoDto()], [
    { source: "interface5", phone: PHONE, boundAtMs: 1, enhancedMode: true, enhancedAtMs: 2 },
  ], {
    identity: { accountId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", androidId: "0123456789abcdef" },
    request: async () => ({
      records: [],
      ambiguousOrderIds: [],
      parcels: [samsungParcelPayload(WAYBILL, "DELIVERY", BASE_NOW, [
        { atMs: BASE_NOW, detail: "【上海市】三星派送节点", semantic: "DELIVERY" },
        { atMs: BASE_NOW - 7_200_000, detail: "【杭州市】三星在途节点", semantic: "TRANSIT" },
      ])],
    }),
  });

  // Only Samsung exists (Xiaomi v5_list only had placeholder "快递状态已更新"):
  // - List shows Samsung DELIVERY + Samsung headline immediately;
  // - Detail shows v3_list as last-resort candidate (including when cainiaoAutomaticNeedsH5Supplement is true),
  //   but reports incomplete, D=0, trajectory gap=true, out-of-step=true, and NOT three-state frozen!
  const rowOnlySamsung = parcelToShipment(dtoWithSamsung, [PHONE], BASE_NOW)!;
  assert.equal(cainiaoAutomaticNeedsH5Supplement(rowOnlySamsung), true);
  const presentedOnlySamsung = selectShipmentTimeline(rowOnlySamsung);
  assert.equal(presentedOnlySamsung.semantic, "DELIVERY");
  assert.equal(presentedOnlySamsung.latestDetail, "【上海市】三星派送节点");
  assert.equal(hasRealShipmentHeadline(rowOnlySamsung), true);
  assert.equal(rankShipmentDetailCandidates(rowOnlySamsung)?.provider, TIMELINE_SLOT.V3_LIST);
  assert.equal(shipmentDetailIncompleteReason(rowOnlySamsung), "time_mismatch");
  assert.equal(shipmentDetailCandidateEvidence(rowOnlySamsung, cainiaoSamsungPackage(rowOnlySamsung)!).detailComplete, false);
  assert.equal(cainiaoHasTrajectoryGap(rowOnlySamsung, BASE_NOW), true);
  assert.equal(cainiaoSupplementTimes(rowOnlySamsung, BASE_NOW)?.detailAtMs, 0);
  const onlySamsungTimes = statusAlignmentTimes(rowOnlySamsung, BASE_NOW)!;
  assert.equal(onlySamsungTimes.detailAtMs, 0);
  assert.equal(statusAlignmentOutOfStep(onlySamsungTimes), true);

  // Even when Samsung reports COMPLETED with pickup + signing tracks, ONLY Samsung never three-state freezes!
  const [signedSamsungDto] = await enhanceAccountParcels([cainiaoDto({
    semantic: "COMPLETED", sourceStateCode: "107", normalizedStatus: status("COMPLETED", BASE_NOW),
  })], [{ source: "interface5", phone: PHONE, boundAtMs: 1, enhancedMode: true, enhancedAtMs: 2 }], {
    identity: { accountId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", androidId: "0123456789abcdef" },
    request: async () => ({
      records: [],
      ambiguousOrderIds: [],
      parcels: [samsungParcelPayload(WAYBILL, "COMPLETED", BASE_NOW, [
        { atMs: BASE_NOW, detail: "【上海市】三星已签收", semantic: "COMPLETED" },
        { atMs: BASE_NOW - 86_400_000, detail: "【杭州市】三星已揽收", semantic: "PICKED" },
      ])],
    }),
  });
  const signedOnlySamsung = parcelToShipment(signedSamsungDto, [PHONE], BASE_NOW)!;
  assert.equal(signedRefreshFrozen(signedOnlySamsung, BASE_NOW), false, "Samsung v3_list alone never satisfies three-state freeze");

  // Once non-Samsung full detail (v5_query or cn_h5) exists:
  // - Detail ALWAYS prefers v5_query / cn_h5 over v3_list (even if detailSelection was sticky on v3_list!);
  // - While detail (17:30) is >5min behind Samsung (18:00), cainiaoHasTrajectoryGap=true -> schedules forced refresh!
  const laggingQuery = v5QueryPackage(WAYBILL, "TRANSIT", xiaomiAt, [
    { atMs: xiaomiAt, detail: "【嘉兴市】小米单查在途", semantic: "TRANSIT" },
    { atMs: BASE_NOW - 86_400_000, detail: "【杭州市】已揽收", semantic: "PICKED" },
  ]);
  const withLaggingDetail: Shipment = {
    ...applyTargetedAccountShipment(
      { ...rowOnlySamsung, detailSelection: { provider: TIMELINE_SLOT.V3_LIST, selectedAtMs: BASE_NOW - 1_000, waybill: WAYBILL } },
      asAccountDetailObservation(rowOnlySamsung, { ...rowOnlySamsung, timeline: laggingQuery, sourceTimeline: laggingQuery }),
      BASE_NOW,
    ),
  };
  assert.equal(rankShipmentDetailCandidates(withLaggingDetail)?.provider, TIMELINE_SLOT.V5_QUERY,
    "v5_query displaces v3_list on detail even when sticky selection pointed to v3_list");
  const listWithLaggingDetail = selectShipmentTimeline(withLaggingDetail);
  const evidenceLagging = shipmentSelectionEvidence(withLaggingDetail);
  assert.equal(listWithLaggingDetail.semantic, "DELIVERY", "Samsung still owns status when S3 > S5");
  assert.equal(listWithLaggingDetail.latestDetail, "【上海市】三星派送节点", "Samsung still owns list headline");
  assert.equal(evidenceLagging.statusProvider, TIMELINE_SLOT.V3_LIST);
  assert.equal(evidenceLagging.headlineProvider, TIMELINE_SLOT.V3_LIST);
  assert.equal(evidenceLagging.historyProvider, TIMELINE_SLOT.V5_QUERY);
  assert.equal(selectShipmentDetailTimeline(withLaggingDetail).tracks[0].detail, "【嘉兴市】小米单查在途");
  assert.equal(cainiaoHasTrajectoryGap(withLaggingDetail, BASE_NOW), true);

  // When detail catches up within 5 minutes of Samsung (17:58 vs 18:00): no gap, no followup!
  const alignedQuery = v5QueryPackage(WAYBILL, "DELIVERY", BASE_NOW - 2 * 60_000, [
    { atMs: BASE_NOW - 2 * 60_000, detail: "【上海市】小米单查派送", semantic: "DELIVERY" },
    { atMs: BASE_NOW - 86_400_000, detail: "【杭州市】已揽收", semantic: "PICKED" },
  ]);
  const withAlignedDetail = applyTargetedAccountShipment(
    withLaggingDetail,
    asAccountDetailObservation(withLaggingDetail, { ...withLaggingDetail, timeline: alignedQuery, sourceTimeline: alignedQuery }),
    BASE_NOW,
  );
  assert.equal(cainiaoHasTrajectoryGap(withAlignedDetail, BASE_NOW), false);

  {
    memory.clear();
    currentNow = BASE_NOW + 89 * 60_000;
    seedRecognizedCarriers({ [WAYBILL]: "YTO" }, BASE_NOW);
    const history = v5QueryPackage(WAYBILL, "DELIVERY", BASE_NOW, [
      { atMs: BASE_NOW, detail: "Courier dispatch", semantic: "DELIVERY" },
      ...Array.from({ length: 5 }, (_, i) => ({
        atMs: BASE_NOW - (i + 1) * 60_000, detail: "Transit " + i, semantic: "TRANSIT" as const,
      })),
      { atMs: BASE_NOW - 86_400_000, detail: "已揽收", semantic: "PICKED" },
    ]);
    const cached = applyTargetedAccountShipment(rowOnlySamsung, asAccountDetailObservation(
      rowOnlySamsung, { ...rowOnlySamsung, timeline: history, sourceTimeline: history }), currentNow);
    saveState({
      ...emptyState(), shipments: [cached],
      bindings: [{ source: "interface5", phone: PHONE, boundAtMs: 1, enhancedMode: true, enhancedAtMs: 2 }],
    }, currentNow);
    const before = loadState(currentNow).shipments[0]!;
    assert.equal(shipmentDetailIncompleteReason(before), null);
    assert.equal(selectShipmentDetailTimeline(before).tracks.length, 7);
    assert.equal(shipmentSelectionEvidence(before).statusProvider, TIMELINE_SLOT.V3_LIST);
    const station = { ...status("DELIVERY", currentNow), priority: 1, code: "STA_DELIVERING", text: "待上门" };
    const first = { detail: "Station dispatch", timeText: shanghaiTime(currentNow), timeMs: currentNow,
      statusCode: station.code, raw: { normalizedStatus: station, _pipiStatusSource: TIMELINE_SLOT.V4_QUERY } };
    const v4: TimelinePackage = {
      ...history, provider: TIMELINE_SLOT.V4_QUERY, normalizedStatus: station, statusEventAtMs: currentNow,
      latestTimeText: first.timeText, latestDetail: first.detail, tracks: [first, {
        ...history.tracks[6]!, detail: "Carrier pickup", raw: { _pipiStatusSource: TIMELINE_SLOT.V4_QUERY },
      }],
    };
    const calls: string[] = [];
    const pull = () => runTargetedShipmentRefreshForTesting(before.identity.id, {
      trigger: "detail_pull", forceManualRefresh: true, includeKdniaoFallback: true,
    }, {
      refreshAccountParcel: async () => { calls.push("account"); return null; },
      refreshWebTimeline: async () => { calls.push("web"); return null; },
      refreshCainiaoH5: async () => { calls.push("cn_h5"); return null; },
      queryManualForSource: async input => {
        calls.push(input.motoOnly && input.scheduled && !input.includeKdniaoFallback &&
          input.waybill === WAYBILL ? "moto" : "unexpected");
        return { shipment: { ...before, timeline: v4, sourceTimeline: null, manualTimelines: [v4],
          identity: { ...before.identity, manuallyAdded: true } }, pending: null, routeUrl: "" };
      },
    });
    const firstPull = await pull();
    assert.deepEqual(calls, ["moto"], "complete Cainiao delivery permits one scheduled V4 query on pull");
    const secondPull = await pull();
    assert.deepEqual(calls, ["moto"], "station delivery does not request another supplement");
    for (const stored of [firstPull.shipment!, secondPull.shipment!, loadState(currentNow).shipments[0]!]) {
      assert.equal(stored.identity.sourceOwner, before.identity.sourceOwner);
      for (const selected of [selectShipmentTimeline(stored), selectShipmentDetailTimeline(stored)]) {
        assert.equal(selected.provider, history.provider);
        assert.equal(selected.normalizedStatus?.code, station.code);
        assert.equal(selected.latestDetail, first.detail);
        assert.deepEqual(selected.tracks.map(t => t.detail), history.tracks.map(t => t.detail));
      }
      assert.deepEqual(selectShipmentDetailPresentation(stored).tracks.map(t => t.detail),
        [first.detail, ...history.tracks.map(t => t.detail)]);
    }
    memory.clear();
    calls.length = 0;
    seedRecognizedCarriers({ [WAYBILL]: "YTO" }, BASE_NOW);
    const pickup = v5QueryPackage(WAYBILL, "WAITING_PICKUP", currentNow, [
      { atMs: currentNow, detail: "Pickup", semantic: "WAITING_PICKUP" },
      { atMs: BASE_NOW, detail: "Courier dispatch", semantic: "DELIVERY" },
      { atMs: BASE_NOW - 86_400_000, detail: "已揽收", semantic: "PICKED" },
    ]);
    const waiting = applyTargetedAccountShipment(rowOnlySamsung, asAccountDetailObservation(
      rowOnlySamsung, { ...rowOnlySamsung, timeline: pickup, sourceTimeline: pickup }), currentNow);
    saveState({ ...emptyState(), shipments: [waiting],
      bindings: [{ source: "interface5", phone: PHONE, boundAtMs: 1, enhancedMode: true, enhancedAtMs: 2 }],
    }, currentNow);
    assert.equal(shipmentDetailIncompleteReason(waiting), null);
    assert.equal(selectShipmentTimeline(waiting).semantic, "WAITING_PICKUP");
    const promoted = (await pull()).shipment!;
    assert.deepEqual(calls, ["moto"]);
    assert.equal(selectShipmentTimeline(promoted).normalizedStatus?.code, station.code);
    assert.equal(selectShipmentTimeline(promoted).latestDetail, pickup.latestDetail);
    assert.deepEqual(selectShipmentDetailPresentation(promoted).tracks.map(t => t.detail), pickup.tracks.map(t => t.detail));
    await pull();
    assert.deepEqual(calls, ["moto"]);
    currentNow = BASE_NOW;
  }

  const plannedAligned = planCainiaoFollowupIds({
    shipments: [withAlignedDetail],
    bindings: [{ source: "interface5", phone: PHONE, boundAtMs: 1, enhancedMode: true }],
    source: "interface5",
    accountSucceeded: 1,
    accountFailed: 0,
    observedOwnerKeys: new Set([`${withAlignedDetail.identity.id}\u0000phone:${PHONE}`]),
    explicitHomePull: false,
    now: BASE_NOW,
  });
  assert.equal(plannedAligned.size, 0, "aligned detail under Samsung handover schedules no followup");

  // Samsung <5min earlier than Xiaomi (S3 = 18:00, S5 = 18:03):
  // - Same semantic (DELIVERY vs DELIVERY): Samsung still owns status & headline!
  const sameSemantic3MinAhead = applyTargetedAccountShipment(
    withAlignedDetail,
    asAccountDetailObservation(withAlignedDetail, {
      ...withAlignedDetail,
      timeline: v5QueryPackage(WAYBILL, "DELIVERY", BASE_NOW + 3 * 60_000, [
        { atMs: BASE_NOW - 60_000, detail: "【上海市】小米17:59节点", semantic: "DELIVERY" },
        { atMs: BASE_NOW - 86_400_000, detail: "【杭州市】已揽收", semantic: "PICKED" },
      ]),
      sourceTimeline: v5QueryPackage(WAYBILL, "DELIVERY", BASE_NOW + 3 * 60_000, [
        { atMs: BASE_NOW - 60_000, detail: "【上海市】小米17:59节点", semantic: "DELIVERY" },
        { atMs: BASE_NOW - 86_400_000, detail: "【杭州市】已揽收", semantic: "PICKED" },
      ]),
    }),
    BASE_NOW + 3 * 60_000,
  );
  assert.equal(resolveCainiaoStatusAuthority(sameSemantic3MinAhead).owner, "samsung");
  assert.equal(selectShipmentTimeline(sameSemantic3MinAhead).latestDetail, "【上海市】三星派送节点");

  // - Selected detail has a strictly newer real node (18:02 > Samsung 18:00) while Samsung still owns status:
  //   headline uses that newer detail node without regressing!
  const detailNodeAhead = applySameSourceTimeline(sameSemantic3MinAhead, cnH5Package(WAYBILL, [
    { atMs: BASE_NOW + 2 * 60_000, detail: "【上海市】菜鸟H5更晚真实节点" },
    { atMs: BASE_NOW - 60_000, detail: "【上海市】菜鸟H5派送准备" },
    { atMs: BASE_NOW - 30 * 60_000, detail: "【嘉兴市】菜鸟H5到达转运中心" },
    { atMs: BASE_NOW - 7_200_000, detail: "【杭州市】菜鸟H5已发车" },
    { atMs: BASE_NOW - 86_400_000, detail: "【杭州市】已揽收", semantic: "PICKED" },
  ]), BASE_NOW + 3 * 60_000);
  assert.equal(rankShipmentDetailCandidates(detailNodeAhead)?.provider, TIMELINE_SLOT.CN_H5);
  assert.equal(resolveCainiaoStatusAuthority(detailNodeAhead).owner, "samsung");
  assert.equal(selectShipmentTimeline(detailNodeAhead).latestDetail, "【上海市】菜鸟H5更晚真实节点");

  // - Different semantic within 5 minutes (Xiaomi COMPLETED at 18:03 vs Samsung DELIVERY at 18:00):
  //   falls back to Xiaomi (no status rollback)!
  const diffSemantic3MinAhead = applyTargetedAccountShipment(
    withLaggingDetail,
    asAccountDetailObservation(withLaggingDetail, {
      ...withLaggingDetail,
      timeline: v5QueryPackage(WAYBILL, "COMPLETED", BASE_NOW + 3 * 60_000, [
        { atMs: BASE_NOW + 3 * 60_000, detail: "【上海市】小米单查已签收", semantic: "COMPLETED" },
        { atMs: BASE_NOW - 86_400_000, detail: "【杭州市】已揽收", semantic: "PICKED" },
      ]),
      sourceTimeline: v5QueryPackage(WAYBILL, "COMPLETED", BASE_NOW + 3 * 60_000, [
        { atMs: BASE_NOW + 3 * 60_000, detail: "【上海市】小米单查已签收", semantic: "COMPLETED" },
        { atMs: BASE_NOW - 86_400_000, detail: "【杭州市】已揽收", semantic: "PICKED" },
      ]),
    }),
    BASE_NOW + 3 * 60_000,
  );
  assert.equal(resolveCainiaoStatusAuthority(diffSemantic3MinAhead).owner, "xiaomi");
  assert.equal(selectShipmentTimeline(diffSemantic3MinAhead).semantic, "COMPLETED");
  assert.equal(selectShipmentTimeline(diffSemantic3MinAhead).latestDetail, "【上海市】小米单查已签收");

  // - Samsung older than Xiaomi by >5 minutes (S3 = 18:00 DELIVERY, S5 = 18:10 DELIVERY): falls back to Xiaomi!
  const samsungOlder6Min = applyTargetedAccountShipment(
    withLaggingDetail,
    asAccountDetailObservation(withLaggingDetail, {
      ...withLaggingDetail,
      timeline: v5QueryPackage(WAYBILL, "DELIVERY", BASE_NOW + 10 * 60_000, [
        { atMs: BASE_NOW + 10 * 60_000, detail: "【上海市】小米18:10派送", semantic: "DELIVERY" },
        { atMs: BASE_NOW - 86_400_000, detail: "【杭州市】已揽收", semantic: "PICKED" },
      ]),
      sourceTimeline: v5QueryPackage(WAYBILL, "DELIVERY", BASE_NOW + 10 * 60_000, [
        { atMs: BASE_NOW + 10 * 60_000, detail: "【上海市】小米18:10派送", semantic: "DELIVERY" },
        { atMs: BASE_NOW - 86_400_000, detail: "【杭州市】已揽收", semantic: "PICKED" },
      ]),
    }),
    BASE_NOW + 10 * 60_000,
  );
  assert.equal(resolveCainiaoStatusAuthority(samsungOlder6Min).owner, "xiaomi");
  assert.equal(selectShipmentTimeline(samsungOlder6Min).latestDetail, "【上海市】小米18:10派送");

  // Unstructured / UNKNOWN whole-parcel status on Samsung does NOT take over status/headline, only last-place detail
  const [unknownSamsungDto] = await enhanceAccountParcels([cainiaoDto()], [
    { source: "interface5", phone: PHONE, boundAtMs: 1, enhancedMode: true, enhancedAtMs: 2 },
  ], {
    identity: { accountId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", androidId: "0123456789abcdef" },
    request: async () => ({
      records: [],
      ambiguousOrderIds: [],
      parcels: [samsungParcelPayload(WAYBILL, "UNKNOWN", 0, [
        { atMs: BASE_NOW, detail: "【上海市】未知状态节点", semantic: "UNKNOWN", structured: false },
      ])],
    }),
  });
  const unknownSamsungRow = parcelToShipment(unknownSamsungDto, [PHONE], BASE_NOW)!;
  assert.equal(resolveCainiaoStatusAuthority(unknownSamsungRow).owner, "xiaomi");
  assert.equal(selectShipmentTimeline(unknownSamsungRow).semantic, "TRANSIT", "Xiaomi keeps status when Samsung is UNKNOWN");
  assert.equal(hasRealShipmentHeadline(unknownSamsungRow), false, "Xiaomi placeholder headline triggers normal followup");
  assert.equal(rankShipmentDetailCandidates(unknownSamsungRow)?.provider, TIMELINE_SLOT.V3_LIST, "still usable as last detail fallback");

  // Waybill reuse: clears v3_list on takeover, and prunes >=24h pre-reuse nodes inside v3_list (Popup A3)
  const freshTakeoverIncoming = parcelToShipment(cainiaoDto({
    latestTimeText: shanghaiTime(BASE_NOW + 3 * 86_400_000),
    normalizedStatus: status("PICKED", BASE_NOW + 3 * 86_400_000),
    semantic: "PICKED",
    sourceStateCode: "103",
    tracks: [{ timeText: shanghaiTime(BASE_NOW + 3 * 86_400_000), detail: "已揽收", statusCode: "103" }],
  }), [PHONE], BASE_NOW + 3 * 86_400_000)!;
  const takenOver = reusedWaybillShipment({ ...signedOnlySamsung, ...freshTakeoverIncoming, manualTimelines: signedOnlySamsung.manualTimelines }, BASE_NOW + 3 * 86_400_000);
  assert.equal(takenOver.manualTimelines?.some(pkg => pkg.provider === TIMELINE_SLOT.V3_LIST), false, "waybill reuse clears v3_list");

  const [mixedReuseDto] = await enhanceAccountParcels([cainiaoDto({
    semantic: "PICKED", sourceStateCode: "103", normalizedStatus: status("PICKED", BASE_NOW),
    tracks: [{ timeText: shanghaiTime(BASE_NOW - 3_600_000), detail: "【深圳市】已揽收", statusCode: "103" }],
  })], [{ source: "interface5", phone: PHONE, boundAtMs: 1, enhancedMode: true, enhancedAtMs: 2 }], {
    identity: { accountId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", androidId: "0123456789abcdef" },
    request: async () => ({
      records: [],
      ambiguousOrderIds: [],
      parcels: [samsungParcelPayload(WAYBILL, "PICKED", BASE_NOW, [
        { atMs: BASE_NOW, detail: "【深圳市】新票已揽收", semantic: "PICKED" },
        { atMs: BASE_NOW - 5 * 86_400_000, detail: "【上海市】旧票遗留节点", semantic: "COMPLETED" },
      ])],
    }),
  });
  const mixedReuseRow = parcelToShipment(mixedReuseDto, [PHONE], BASE_NOW)!;
  assert.deepEqual(cainiaoSamsungPackage(mixedReuseRow)?.tracks.map(t => t.detail), ["【深圳市】新票已揽收"]);
}

// 4. End-to-end sync integration:
//    - Round 1: Xiaomi v5_list + Samsung v3_list (Samsung COMPLETED ahead of Xiaomi DELIVERY) -> Samsung owns list;
//      first lagging v5_query persists full history to detail while Samsung keeps list status & headline!
//    - Round 2: Samsung omits parcel -> persisted v3_list stays active while newer than Xiaomi!
//    - Round 3: Old Worker returns 400 -> Xiaomi list still succeeds, persisted v3_list stays active!
//    - Round 4: Xiaomi list fails -> Samsung is NOT requested!
//    - Unbind enhancement -> immediately reverts from Samsung COMPLETED back to Xiaomi DELIVERY and restores followup!
{
  memory.clear();
  setDiagnosticsEnabled(true);
  currentNow = BASE_NOW;
  seedRecognizedCarriers({ [WAYBILL]: "YTO" }, BASE_NOW);
  saveGatewayToken("AbCdEfGh_123-456");
  const identity = loadEnhancementIdentity();
  const fingerprint = enhancementIdentityFingerprint(identity);

  saveState({
    ...emptyState(),
    bindings: [{ source: "interface5", phone: PHONE, boundAtMs: BASE_NOW - 86_400_000 }],
  }, BASE_NOW);
  enableBindingEnhancement(PHONE, BASE_NOW - 86_400_000, BASE_NOW - 1_000, fingerprint);

  let xiaomiFail = false;
  let samsungMode: "deliver" | "omit" | "http400" = "deliver";
  let accountSyncCalls = 0;
  let enhancedSyncCalls = 0;

  globalThis.fetch = (async (url: string) => {
    const path = new URL(url).pathname;
    if (path === "/api/express/accounts/sync") {
      accountSyncCalls += 1;
      if (xiaomiFail) {
        return { ok: false, status: 502, text: async () => JSON.stringify({ error: "upstream_unavailable" }) };
      }
      const xiaomiAt = BASE_NOW - 30 * 60_000; // 17:30 DELIVERY
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          code: 0,
          data: {
            expressList: [{
              mailNo: WAYBILL,
              cpCode: "YTO",
              name: "圆通速递",
              provider: "CaiNiao",
              stateNum: 105,
              phone: PHONE,
              normalizedStatus: status("DELIVERY", xiaomiAt),
              details: [{ time: shanghaiTime(xiaomiAt), desc: "快递状态已更新" }],
            }],
          },
        }),
      };
    }
    assert.equal(path, ENHANCEMENT_ROUTE);
    enhancedSyncCalls += 1;
    if (samsungMode === "http400") {
      return { ok: false, status: 400, text: async () => JSON.stringify({ error: "invalid_express_operation" }) };
    }
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        records: [],
        ambiguousOrderIds: [],
        parcels: samsungMode === "omit" ? [] : [
          samsungParcelPayload(WAYBILL, "COMPLETED", BASE_NOW, [
            { atMs: BASE_NOW, detail: "【上海市】三星已签收放家门口", semantic: "COMPLETED" },
          ]),
        ],
      }),
    };
  }) as typeof fetch;

  // Round 1: Samsung returns COMPLETED at 18:00 while Xiaomi v5_list is DELIVERY at 17:30
  const routes1 = new Map();
  const round1 = await synchronizeAccountListForTesting(loadState(BASE_NOW), "interface5", BASE_NOW, routes1, "flow-r1");
  assert.equal(accountSyncCalls, 1);
  assert.equal(enhancedSyncCalls, 1);
  const committed1 = saveState(round1.state, BASE_NOW);
  const row1 = committed1.shipments[0];
  assert.equal(row1.timeline.semantic, "COMPLETED");
  assert.equal(row1.timeline.latestDetail, "【上海市】三星已签收放家门口");

  // Background enrichment runs lagging v5_query (up to 17:30): saves v5_query onto detail while keeping Samsung list!
  const followupIds1 = planCainiaoFollowupIds({
    shipments: committed1.shipments,
    bindings: committed1.bindings,
    source: "interface5",
    accountSucceeded: 1,
    accountFailed: 0,
    observedOwnerKeys: round1.observedOwnerKeys,
    explicitHomePull: false,
    now: BASE_NOW,
  });
  assert.equal(followupIds1.has(row1.identity.id), true, "only-Samsung detail lags -> schedules v5_query");
  let v5QueryCalls = 0;
  const enriched1 = await runShipmentEnrichmentForTesting(
    committed1,
    "interface5",
    "flow-r1",
    (candidate) => saveState(candidate, BASE_NOW),
    BASE_NOW + 30_000,
    new Set(),
    false,
    false,
    undefined,
    {
      refreshAccountParcel: async () => {
        v5QueryCalls += 1;
        const parsed = parseAccountSyncResponse("interface5", {
          code: 0,
          data: {
            expressList: [{
              mailNo: WAYBILL,
              cpCode: "YTO",
              name: "圆通速递",
              provider: "CaiNiao",
              stateNum: 105,
              phone: PHONE,
              normalizedStatus: status("DELIVERY", BASE_NOW - 30 * 60_000),
              details: [
                { time: shanghaiTime(BASE_NOW - 30 * 60_000), desc: "【上海市】小米单查派送中" },
                { time: shanghaiTime(BASE_NOW - 86_400_000), desc: "【杭州市】圆通已揽收" },
              ],
            }],
          },
        })[0];
        return parsed;
      },
      queryManualForSource: async () => ({ shipment: null, pending: null, routeUrl: "" }),
    },
    true,
    followupIds1,
  );
  assert.equal(v5QueryCalls, 1);
  const afterQuery1 = enriched1.state.shipments[0];
  assert.equal(afterQuery1.timeline.semantic, "COMPLETED", "Samsung keeps list status after lagging v5_query");
  assert.equal(afterQuery1.timeline.latestDetail, "【上海市】三星已签收放家门口", "Samsung keeps list headline");
  assert.equal(rankShipmentDetailCandidates(afterQuery1)?.provider, TIMELINE_SLOT.V5_QUERY,
    "first lagging v5_query replaces partial v3_list on detail page");

  // Round 2: Samsung omits this parcel -> persisted v3_list continues owning status & headline!
  samsungMode = "omit";
  currentNow = BASE_NOW + 60_000;
  const round2 = await synchronizeAccountListForTesting(loadState(currentNow), "interface5", currentNow, new Map(), "flow-r2");
  const committed2 = saveState(round2.state, currentNow);
  assert.equal(committed2.shipments[0].timeline.semantic, "COMPLETED");
  assert.equal(committed2.shipments[0].timeline.latestDetail, "【上海市】三星已签收放家门口");

  // Round 3: Old Worker returns HTTP 400 -> enhancement fails gracefully, Xiaomi sync succeeds, stored v3_list still holds
  samsungMode = "http400";
  currentNow = BASE_NOW + 120_000;
  clearDiagnostics();
  const round3 = await synchronizeAccountListForTesting(loadState(currentNow), "interface5", currentNow, new Map(), "flow-r3");
  assert.equal(round3.succeeded, 1);
  assert.equal(readDiagnostics().some(e => e.event === "account.enhanced.failed" && e.details.httpStatus === 400), true);
  const committed3 = saveState(round3.state, currentNow);
  assert.equal(committed3.shipments[0].timeline.semantic, "COMPLETED");

  // Round 4: Xiaomi list fails -> Samsung is NOT requested!
  xiaomiFail = true;
  const callsBeforeFail = enhancedSyncCalls;
  currentNow = BASE_NOW + 180_000;
  const round4 = await synchronizeAccountListForTesting(loadState(currentNow), "interface5", currentNow, new Map(), "flow-r4");
  assert.equal(round4.failed, 1);
  assert.equal(enhancedSyncCalls, callsBeforeFail, "Xiaomi list failure skips Samsung enhancement request");

  // Unbinding enhancement (or phone unbind / enhancedMode disabled) reverts row from Samsung COMPLETED back to Xiaomi DELIVERY!
  const beforeUnbind = loadState(currentNow);
  const disabledEnhancementState = saveState({
    ...beforeUnbind,
    bindings: beforeUnbind.bindings.map(b => ({ source: b.source, phone: b.phone, boundAtMs: b.boundAtMs })),
  }, currentNow + 1_000);
  const revertedRow = disabledEnhancementState.shipments[0];
  assert.equal(revertedRow.identity.enhancedMode, undefined);
  assert.equal(revertedRow.timeline.semantic, "DELIVERY", "unbinding enhancement reverts Samsung-only COMPLETED back to Xiaomi");
  assert.equal(revertedRow.timeline.latestDetail, "【上海市】小米单查派送中");

  // Full phone unbind also leaves no enhancement active
  const removed = removeBinding("interface5", PHONE, currentNow + 2_000);
  assert.equal(removed.shipments[0].identity.enhancedMode, undefined);
}

console.log("Enhanced Samsung Cainiao handover, ranking, reuse pruning, unbind fallback and diagnostic tests passed");

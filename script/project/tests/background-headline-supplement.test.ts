import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { memory } from "./state-storage-mock";
import type { Shipment } from "../models";
import { parseAccountSyncResult } from "../services/account-parser";
import { parcelToShipment } from "../services/account-sync";
import { backgroundRefreshOptions } from "../services/background-refresh";
import { clearRememberedCainiaoH5BrandCodes, rememberCainiaoH5BrandCode, rememberedCainiaoH5BrandCode } from "../services/cainiao-h5";
import { formatCjkSpacing } from "../services/cjk-spacing";
import { saveGatewayToken } from "../services/credentials";
import { setDiagnosticsEnabled } from "../services/logger";
import {
  applyAccountShipment,
  applySameSourceTimeline,
  cainiaoHasTrajectoryGap,
  firstCainiaoHeadlineMatchesStage,
  hasRealShipmentHeadline,
  headlineStageAtLeastStatus,
  resolveFirstHeadlineTrackStage,
  selectShipmentDetailTimeline,
  selectShipmentTimeline,
  shouldRefreshShipmentRow,
  signedRefreshFrozen,
  signedTripleReached,
  automaticBindingIdentityOf,
  withFirstCainiaoDetailPolicy,
} from "../services/shipment-policy";
import {
  FIRST_TIME_LAGGING_HEADLINE_RAW_KEY,
  SUPPRESSED_FIRST_HEADLINE_RAW_KEY,
  isHiddenSignedShipment,
  listHeadline,
  parseProviderTime,
  shouldRefreshShipment,
  shipmentPresentationStatus,
  signedRetentionAtMs,
  withShipmentNote,
} from "../services/status";
import { emptyState, forceCompleteShipment, loadState, removeShipmentWithCleanup, saveState } from "../services/storage";
import { enrichPendingCloudShipments, planCainiaoFollowupIds, refreshAllShipments, refreshAllShipmentsForPull, refreshShipmentById } from "../services/sync";
import { refreshHomeAccountShipment } from "../services/sync/cainiao-v5-supplement";
import { canPlanUnobservedCainiaoDetail, createSyncRuntimeState } from "../services/sync/shared";
import { formatListTime } from "../services/time-presentation";
import { sameForegroundShipmentProjection, sameShipmentRowPresentation } from "../services/ui-state";
import {
  bestEffortWidgetRefresh,
  createWidgetStateHolder,
  shouldRunWidgetNetworkRefresh,
  WIDGET_REFRESH_BUDGET_MS,
  WIDGET_REFRESH_WAIT_MS,
  WIDGET_RELOAD_AFTER_MS,
  widgetPresentationKind,
  widgetReloadPolicy,
} from "../widget/runtime";

const SYNTH_PHONE = "13800000000";
const WAYBILL_FIRST_HEADLINE = "SYNTHSTO0009604";
const WAYBILL_DETAIL_OPEN = "SYNTHYTO0007976";
const WAYBILL_OMITTED = "SYNTHZTO0005333";
const WAYBILL_OTHER_ACTIVE = "SYNTHYD0005519";
const WAYBILL_CLOUD_PENDING = "SYNTHCLOUD0001";
const GENERIC_SUMMARY = "快递状态已更新，点击查看>>";

const realNow = Date.now;
let clock = parseProviderTime("2026-12-02 16:10:00")!;
Date.now = () => clock;
process.on("exit", () => {
  Date.now = realNow;
});

Object.assign(Crypto, {
  hmacSHA256: (value: string, key: string) => ({
    toHexString: () => createHmac("sha256", key).update(value).digest("hex"),
  }),
  generateSymmetricKey: () => ({ toHexString: () => "0123456789abcdef0123456789abcdef" }),
});
Object.assign(Data, { fromFile: () => null });

Object.assign(globalThis, {
  Notification: {
    schedule: async () => {},
  },
  Widget: { reloadAll() {} },
  Script: {
    directory: "/synthetic",
    name: "Synthetic",
    createRunSingleURLScheme: () => "synthetic://shipment",
  },
  WebViewController: class {
    constructor() {
      assert.fail("Background supplement must never construct WebViewController");
    }
  },
});

const jsonResponse = (value: unknown, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  text: async () => JSON.stringify(value),
});

function cainiaoListEntry(
  mailNo: string,
  stateNum: number,
  details: Array<{ time: string; desc: string }>,
  cpCode = "STO",
  name = "申通快递",
) {
  return {
    mailNo,
    provider: "CaiNiao",
    cpCode,
    name,
    phone: SYNTH_PHONE,
    stateNum,
    details,
  };
}

function evaluateShipmentRowHeader(shipment: Shipment): {
  statusLabel: string;
  headline: ReturnType<typeof listHeadline>;
  eventTime: string;
} {
  const source = readFileSync(new URL("../components/ShipmentRow.tsx", import.meta.url), "utf8");
  const fnStart = source.indexOf("export function ShipmentRow(");
  const returnStart = source.indexOf("  return (\n    <HStack", fnStart);
  assert.ok(fnStart > 0 && returnStart > fnStart);
  const strippedHead = stripTypeScriptTypes(
    `${source.slice(fnStart, returnStart).replace(/^export\s+/, "")}\n` +
      `  return { statusLabel: formatCjkSpacing(withShipmentNote(presentationStatus.text, item)), headline, eventTime };\n}`,
  );
  const runRow = new Function(
    "useMemo",
    "shipmentSwipeFeedback",
    "shipmentPresentationStatus",
    "listHeadline",
    "formatListTime",
    "withShipmentNote",
    "formatCjkSpacing",
    `${strippedHead}\nreturn ShipmentRow;`,
  )(
    <T>(compute: () => T) => compute(),
    () => ({}),
    shipmentPresentationStatus,
    listHeadline,
    formatListTime,
    withShipmentNote,
    formatCjkSpacing,
  ) as (props: {
    shipment: Shipment;
    onOpen: () => void;
    onDelete: () => void;
    onComplete: () => void;
  }) => { statusLabel: string; headline: ReturnType<typeof listHeadline>; eventTime: string };

  return runRow({
    shipment,
    onOpen: () => {},
    onDelete: () => {},
    onComplete: () => {},
  });
}

test("3.3 (I19-1 follow-up): first-time headline rejects earlier-stage nodes, accepts same-or-later stage nodes, and never pulls back signed retention clock", async () => {
  clock = parseProviderTime("2026-12-02 16:10:00")!;
  memory.clear();
  setDiagnosticsEnabled(true);
  saveGatewayToken("AbCdEfGh_123-456");

  const statusTime = "2026-12-02 16:05:00";
  const olderTrackTime = "2026-12-02 15:40:00"; // 25 minutes older than structured PICKED statusEventTime!
  const seedAt = parseProviderTime("2026-12-02 16:06:00")!;
  const waybillSameStageList = "SYNTHZTO0008811";
  const waybillCompletedRejected = "SYNTHSF00009922";
  const waybillCompletedAccepted = "SYNTHYD00009933";
  const completedStatusTime = "2026-12-02 16:05:00";
  const olderSignedTrackTime = "2026-11-20 10:00:00"; // 12 days older than COMPLETED statusEventTime!

  // Seed detail-open target with generic placeholder and no real tracks:
  const detailSeedDto = parseAccountSyncResult("interface5", {
    code: 0,
    data: {
      expressList: [
        cainiaoListEntry(WAYBILL_DETAIL_OPEN, 103, [{ time: statusTime, desc: GENERIC_SUMMARY }], "YTO", "圆通速递"),
      ],
    },
  }).parcels[0];
  const detailSeedRow = applyAccountShipment(undefined, parcelToShipment(detailSeedDto, [SYNTH_PHONE], seedAt)!, seedAt);
  assert.equal(hasRealShipmentHeadline(detailSeedRow), false);

  saveState(
    {
      ...emptyState(),
      shipments: [],
      bindings: [{ source: "interface5", phone: SYNTH_PHONE, boundAtMs: seedAt - 86_400_000 }],
      feedSlotRebuiltAtMs: seedAt - 86_400_000,
    },
    seedAt,
  );

  const queriedWaybills: string[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (url.endsWith("/api/express/accounts/sync")) {
      return jsonResponse({
        code: 0,
        data: {
          expressList: [
            // 1a) PICKED @ 16:05 paired with lagging ORDERED query -> MUST stay headless and display status time!
            cainiaoListEntry(WAYBILL_FIRST_HEADLINE, 103, [{ time: statusTime, desc: GENERIC_SUMMARY }]),
            // 1b) PICKED @ 16:05 paired with same-stage PICKED query -> MUST populate first headline!
            cainiaoListEntry(waybillSameStageList, 103, [{ time: statusTime, desc: GENERIC_SUMMARY }], "ZTO", "中通快递"),
            // 1c) COMPLETED @ 16:05 paired with earlier DELIVERY node -> MUST reject!
            cainiaoListEntry(waybillCompletedRejected, 107, [{ time: completedStatusTime, desc: GENERIC_SUMMARY }], "SF", "顺丰速运"),
            // 1d) COMPLETED @ 16:05 paired with same-stage COMPLETED older node -> MUST accept WITHOUT pulling back retention!
            cainiaoListEntry(waybillCompletedAccepted, 107, [{ time: completedStatusTime, desc: GENERIC_SUMMARY }], "YD", "韵达快递"),
          ],
        },
      });
    }
    if (url.endsWith("/api/express/timeline/source")) {
      const requestedWaybill = String(body?.record?.waybill || "");
      queriedWaybills.push(requestedWaybill);
      if (requestedWaybill === WAYBILL_FIRST_HEADLINE) {
        return jsonResponse({
          code: 0,
          data: cainiaoListEntry(WAYBILL_FIRST_HEADLINE, 101, [
            { time: olderTrackTime, desc: "商品已经下单，等待揽收" },
          ]),
        });
      }
      if (requestedWaybill === waybillSameStageList) {
        return jsonResponse({
          code: 0,
          data: cainiaoListEntry(waybillSameStageList, 103, [
            { time: olderTrackTime, desc: "【杭州市】中通营业部已完成揽收" },
          ], "ZTO", "中通快递"),
        });
      }
      if (requestedWaybill === waybillCompletedRejected) {
        return jsonResponse({
          code: 0,
          data: cainiaoListEntry(waybillCompletedRejected, 105, [
            { time: olderTrackTime, desc: "快递员正在为您派送" },
          ], "SF", "顺丰速运"),
        });
      }
      if (requestedWaybill === waybillCompletedAccepted) {
        return jsonResponse({
          code: 0,
          data: cainiaoListEntry(waybillCompletedAccepted, 107, [
            { time: olderSignedTrackTime, desc: "您的快件已签收，感谢使用韵达快递" },
          ], "YD", "韵达快递"),
        });
      }
      if (requestedWaybill === WAYBILL_DETAIL_OPEN) {
        return jsonResponse({
          code: 0,
          data: cainiaoListEntry(WAYBILL_DETAIL_OPEN, 103, [
            { time: olderTrackTime, desc: "【金华市】快件已在义乌营业点完成揽收" },
          ], "YTO", "圆通速递"),
        });
      }
    }
    return jsonResponse({ code: 0, data: {} });
  }) as typeof fetch;

  // 1) Background list sync:
  await refreshAllShipments(undefined, backgroundRefreshOptions(15_000));
  const afterRejectedOrdered = loadState(clock).shipments.find((s) => s.timeline.waybill === WAYBILL_FIRST_HEADLINE)!;
  assert.ok(afterRejectedOrdered, "WAYBILL_FIRST_HEADLINE saved");
  assert.equal(shipmentPresentationStatus(afterRejectedOrdered).semantic, "PICKED");
  assert.equal(afterRejectedOrdered.timeline.latestDetail, "", "earlier ORDERED node must be rejected from list headline for PICKED row");
  assert.equal(afterRejectedOrdered.timeline.headlineDisplay?.provider, "suppressed");
  assert.equal(hasRealShipmentHeadline(afterRejectedOrdered), false);
  assert.deepEqual(
    selectShipmentDetailTimeline(afterRejectedOrdered).tracks.map((t) => t.detail),
    ["商品已经下单，等待揽收"],
    "§3.4: stage-rejected v5_query packet is preserved in detail timeline slots",
  );
  const headlessRendered = evaluateShipmentRowHeader(afterRejectedOrdered);
  assert.equal(headlessRendered.headline, null);
  assert.ok(headlessRendered.eventTime.endsWith("16:05"), `expected status time 16:05, got ${headlessRendered.eventTime}`);

  const afterAcceptedPicked = loadState(clock).shipments.find((s) => s.timeline.waybill === waybillSameStageList)!;
  assert.ok(afterAcceptedPicked, "same-stage PICKED row saved");
  assert.equal(shipmentPresentationStatus(afterAcceptedPicked).semantic, "PICKED");
  assert.equal(afterAcceptedPicked.timeline.latestDetail, "【杭州市】中通营业部已完成揽收");
  assert.equal(afterAcceptedPicked.timeline.latestTimeText, olderTrackTime);
  assert.equal(hasRealShipmentHeadline(afterAcceptedPicked), true);
  assert.equal(cainiaoHasTrajectoryGap(afterAcceptedPicked, clock), true);

  const afterCompletedRejectedDelivery = loadState(clock).shipments.find((s) => s.timeline.waybill === waybillCompletedRejected)!;
  assert.equal(afterCompletedRejectedDelivery.timeline.latestDetail, "", "COMPLETED row rejects earlier DELIVERY node from list headline");
  assert.equal(afterCompletedRejectedDelivery.timeline.headlineDisplay?.provider, "suppressed");
  assert.equal(hasRealShipmentHeadline(afterCompletedRejectedDelivery), false);
  assert.deepEqual(
    selectShipmentDetailTimeline(afterCompletedRejectedDelivery).tracks.map((t) => t.detail),
    ["快递员正在为您派送"],
    "§3.4: stage-rejected packet on COMPLETED row still preserved in detail timeline",
  );

  const afterCompletedAccepted = loadState(clock).shipments.find((s) => s.timeline.waybill === waybillCompletedAccepted)!;
  assert.equal(afterCompletedAccepted.timeline.latestDetail, "您的快件已签收，感谢使用韵达快递");
  assert.equal(afterCompletedAccepted.timeline.latestTimeText, olderSignedTrackTime);
  assert.equal(
    afterCompletedAccepted.manualTimelines?.[0]?.tracks[0]?.raw?.[FIRST_TIME_LAGGING_HEADLINE_RAW_KEY],
    true,
    "§3.4: persisted retention flag stamped onto first-time lagging headline track",
  );
  const expectedCompletionClock = parseProviderTime(completedStatusTime)!;
  const checkAt3DaysLater = expectedCompletionClock + 3 * 24 * 60 * 60_000; // 15 days after 11-20 (>14d), only 3 days after 12-02 (<14d)!
  assert.equal(
    signedRetentionAtMs(afterCompletedAccepted, checkAt3DaysLater),
    expectedCompletionClock,
    "first-time older-timestamp headline NEVER pulls back signed retention start",
  );
  assert.equal(
    isHiddenSignedShipment(afterCompletedAccepted, checkAt3DaysLater),
    false,
    "row stays visible at +3d after status completion despite 15d-old lagging first headline",
  );

  // §3.4 line 196: even AFTER source feed later delivers real earlier transit nodes, persisted flag keeps retention anchored to statusEventAtMs!
  const feedWithRealTransitDto = parseAccountSyncResult("interface5", {
    code: 0,
    data: {
      expressList: [
        cainiaoListEntry(waybillCompletedAccepted, 107, [
          { time: completedStatusTime, desc: GENERIC_SUMMARY },
          { time: "2026-11-19 08:30:00", desc: "【上海市】快件到达分拨中心" },
        ], "YD", "韵达快递"),
      ],
    },
  }).parcels[0];
  const afterFeedRealNodes = applyAccountShipment(
    afterCompletedAccepted,
    parcelToShipment(feedWithRealTransitDto, [SYNTH_PHONE], clock + 60_000)!,
    clock + 60_000,
  );
  assert.equal(afterFeedRealNodes.timeline.latestTimeText, olderSignedTrackTime);
  assert.equal(
    signedRetentionAtMs(afterFeedRealNodes, checkAt3DaysLater),
    expectedCompletionClock,
    "§3.4: retention clock isolation survives after source feed acquires real nodes",
  );
  assert.equal(isHiddenSignedShipment(afterFeedRealNodes, checkAt3DaysLater), false);

  // 2) Manual detail open (`trigger: "detail_open"`) with same-stage PICKED node:
  saveState(
    {
      ...loadState(clock),
      shipments: [...loadState(clock).shipments, detailSeedRow],
    },
    clock,
  );
  const detailOpenResult = await refreshShipmentById(detailSeedRow.identity.id, { trigger: "detail_open" });
  assert.equal(detailOpenResult.refreshed, true, "detail_open commits same-stage first real headline even when older than statusEventAtMs");
  assert.equal(shipmentPresentationStatus(detailOpenResult.shipment).semantic, "PICKED");
  assert.equal(detailOpenResult.shipment.timeline.latestDetail, "【金华市】快件已在义乌营业点完成揽收");
  assert.equal(detailOpenResult.shipment.timeline.latestTimeText, olderTrackTime);
  assert.ok(queriedWaybills.includes(WAYBILL_FIRST_HEADLINE));
  assert.ok(queriedWaybills.includes(WAYBILL_DETAIL_OPEN));

  // 3) Once a row ALREADY has a real non-placeholder headline, existing alignment guard rejects older lagging tracks on detail_open:
  clock += 6 * 60_000;
  const newerStatusDto = parseAccountSyncResult("interface5", {
    code: 0,
    data: {
      expressList: [
        cainiaoListEntry(WAYBILL_DETAIL_OPEN, 104, [{ time: "2026-12-02 16:15:00", desc: GENERIC_SUMMARY }], "YTO", "圆通速递"),
      ],
    },
  }).parcels[0];
  const currentDetailRow = loadState(clock).shipments.find((s) => s.identity.id === detailSeedRow.identity.id)!;
  const transitAdvanced = applyAccountShipment(currentDetailRow, parcelToShipment(newerStatusDto, [SYNTH_PHONE], clock)!, clock);
  saveState({ ...loadState(clock), shipments: [transitAdvanced] }, clock);
  assert.equal(hasRealShipmentHeadline(transitAdvanced), true, "row already owns 15:40 real headline");

  globalThis.fetch = (async (url: string) => {
    if (url.endsWith("/api/express/timeline/source")) {
      return jsonResponse({
        code: 0,
        data: cainiaoListEntry(WAYBILL_DETAIL_OPEN, 103, [
          { time: "2026-12-02 15:42:00", desc: "【金华市】快件准备发车" },
        ], "YTO", "圆通速递"),
      });
    }
    return jsonResponse({ code: 0, data: {} });
  }) as typeof fetch;

  const rejectedLagging = await refreshShipmentById(detailSeedRow.identity.id, { trigger: "detail_open" });
  assert.equal(rejectedLagging.refreshed, false, "existing real headline preserves alignment rejection on still-lagging tracks");
  assert.equal(rejectedLagging.shipment.timeline.latestDetail, "【金华市】快件已在义乌营业点完成揽收");
});

test("§3.1: omitted Xiaomi Cainiao supplement runs on manual pull for bound non-cancelled unfrozen rows (including untimed COMPLETED)", async () => {
  clock = parseProviderTime("2026-12-02 17:00:00")!;
  memory.clear();
  setDiagnosticsEnabled(true);
  saveGatewayToken("AbCdEfGh_123-456");

  const pickedTime = "2026-12-02 16:50:00";
  const unboundPhone = "13800000009";
  const waybillUnbound = "SYNTHYTO0006611";
  const waybillCompletedTimed = "SYNTHSTO0006622";
  const waybillCompletedUntimed = "SYNTHSTO0006644";
  const waybillManualSigned72h = "SYNTHZTO0006655";
  const waybillManualSignedTransitAligned = "SYNTHZTO0006677";
  const waybillManualSignedTripleSigned = "SYNTHSF00006688";
  const waybillCancelled = "SYNTHYD00006666";
  const waybillFrozenSigned = "SYNTHSF00006633";

  const makeRow = (entry: Record<string, unknown>, phone = SYNTH_PHONE) => {
    const dto = parseAccountSyncResult("interface5", { code: 0, data: { expressList: [entry] } }).parcels[0];
    return applyAccountShipment(undefined, parcelToShipment(dto, [phone], clock - 60_000)!, clock - 60_000);
  };

  const omittedActive = makeRow(
    cainiaoListEntry(WAYBILL_OMITTED, 103, [{ time: pickedTime, desc: GENERIC_SUMMARY }], "ZTO", "中通快递"),
  );
  const omittedUnbound = makeRow(
    { ...cainiaoListEntry(waybillUnbound, 103, [{ time: pickedTime, desc: GENERIC_SUMMARY }], "YTO", "圆通速递"), phone: unboundPhone },
    unboundPhone,
  );
  // COMPLETED WITH trusted completion time -> Sept 4 signed freeze (shouldRefreshShipmentRow === false) -> NOT supplemented!
  const omittedCompletedTimed = makeRow(
    cainiaoListEntry(waybillCompletedTimed, 107, [{ time: pickedTime, desc: GENERIC_SUMMARY }], "STO", "申通快递"),
  );
  assert.equal(shouldRefreshShipmentRow(omittedCompletedTimed, clock), false, "precondition: COMPLETED with trusted completion time is frozen");

  // COMPLETED WITHOUT trusted completion time -> NOT frozen (shouldRefreshShipmentRow === true) -> IS supplemented once on manual pull!
  const omittedCompletedUntimed = makeRow(
    cainiaoListEntry(waybillCompletedUntimed, 107, [], "STO", "申通快递"),
  );
  assert.equal(omittedCompletedUntimed.timeline.semantic, "COMPLETED");
  assert.equal(omittedCompletedUntimed.timeline.statusEventAtMs, null);
  assert.equal(shouldRefreshShipmentRow(omittedCompletedUntimed, clock), true, "precondition: COMPLETED without trusted completion time is unfrozen");

  // Manual sign-off < 72h without source trusted completion -> NOT frozen -> IS supplemented once on manual pull!
  const omittedManualSignedSeed = makeRow(
    cainiaoListEntry(waybillManualSigned72h, 104, [{ time: pickedTime, desc: GENERIC_SUMMARY }], "ZTO", "中通快递"),
  );

  // §6.2 #9 (1a): Manual sign-off < 72h whose source TRANSIT 3-clock state is ALREADY aligned (`statusAt <= headlineAt`, `statusAt <= detailAt`) ->
  //               NOT frozen by signedRefreshFrozen OR Sept 4 freeze, yet blocked independently by Oct 2 3-clock alignment!
  const omittedManualSignedTransitAlignedSeed = makeRow(
    cainiaoListEntry(waybillManualSignedTransitAligned, 104, [{ time: pickedTime, desc: "【杭州市】快件已到达中转部" }], "ZTO", "中通快递"),
  );

  // §6.2 #9 (1b): Manual sign-off < 72h seeded while 104, then source reaches triple-aligned 107 -> frozen by Oct 2 signedTripleReached inside 72h!
  const omittedManualSignedTripleSeed = makeRow(
    cainiaoListEntry(waybillManualSignedTripleSigned, 104, [{ time: "2026-12-02 16:00:00", desc: GENERIC_SUMMARY }], "SF", "顺丰速运"),
  );

  // CANCELLED row -> NOT supplemented!
  const omittedCancelled = makeRow(
    cainiaoListEntry(waybillCancelled, 111, [{ time: pickedTime, desc: GENERIC_SUMMARY }], "YD", "韵达快递"),
  );

  // Triple-frozen COMPLETED row -> Oct 2 signedRefreshFrozen -> NOT supplemented!
  const omittedFrozenSigned = makeRow(
    cainiaoListEntry(waybillFrozenSigned, 107, [{ time: pickedTime, desc: "您的快件已签收" }], "SF", "顺丰速运"),
  );
  assert.equal(signedRefreshFrozen(omittedFrozenSigned, clock), true, "precondition: triple-aligned COMPLETED row is signedRefreshFrozen");

  saveState(
    {
      ...emptyState(),
      shipments: [
        omittedActive,
        omittedUnbound,
        omittedCompletedTimed,
        omittedCompletedUntimed,
        omittedManualSignedSeed,
        omittedManualSignedTransitAlignedSeed,
        omittedManualSignedTripleSeed,
        omittedCancelled,
        omittedFrozenSigned,
      ],
      // Only SYNTH_PHONE is bound (unboundPhone was unbound):
      bindings: [{ source: "interface5", phone: SYNTH_PHONE, boundAtMs: clock - 86_400_000 }],
      feedSlotRebuiltAtMs: clock - 86_400_000,
    },
    clock - 60_000,
  );
  forceCompleteShipment(omittedManualSignedSeed.identity.id, clock - 30_000);
  forceCompleteShipment(omittedManualSignedTransitAlignedSeed.identity.id, clock - 30_000);
  forceCompleteShipment(omittedManualSignedTripleSeed.identity.id, clock - 30_000);

  // Advance omittedManualSignedTripleSeed's source feed to aligned 107 while forcedCompletedAtMs (<72h) remains active:
  const tripleSignedFeedDto = parseAccountSyncResult("interface5", {
    code: 0,
    data: {
      expressList: [
        cainiaoListEntry(waybillManualSignedTripleSigned, 107, [{ time: pickedTime, desc: "您的快件已签收" }], "SF", "顺丰速运"),
      ],
    },
  }).parcels[0];
  const currentAfterForce = loadState(clock);
  const tripleCurrentRow = currentAfterForce.shipments.find((s) => s.identity.id === omittedManualSignedTripleSeed.identity.id)!;
  const tripleAlignedManualRow = applyAccountShipment(
    tripleCurrentRow,
    parcelToShipment(tripleSignedFeedDto, [SYNTH_PHONE], clock - 20_000)!,
    clock - 20_000,
  );
  saveState(
    {
      ...currentAfterForce,
      shipments: currentAfterForce.shipments.map((s) =>
        s.identity.id === tripleAlignedManualRow.identity.id ? tripleAlignedManualRow : s,
      ),
    },
    clock - 20_000,
  );

  const manualSignedRow = loadState(clock).shipments.find((s) => s.identity.id === omittedManualSignedSeed.identity.id)!;
  assert.equal(shouldRefreshShipmentRow(manualSignedRow, clock), true, "precondition: manual sign-off < 72h without source completion remains refreshable");
  const manualTransitAlignedRow = loadState(clock).shipments.find(
    (s) => s.identity.id === omittedManualSignedTransitAlignedSeed.identity.id,
  )!;
  assert.equal(signedRefreshFrozen(manualTransitAlignedRow, clock), false, "precondition: manual sign-off < 72h on aligned TRANSIT is not signedRefreshFrozen");
  assert.equal(shouldRefreshShipmentRow(manualTransitAlignedRow, clock), true, "precondition: manual sign-off < 72h on aligned TRANSIT passes shouldRefreshShipmentRow");
  assert.equal(cainiaoHasTrajectoryGap(manualTransitAlignedRow, clock), false, "precondition: source 3-clock state is already aligned");
  assert.equal(hasRealShipmentHeadline(manualTransitAlignedRow), true);
  const manualTripleSignedRow = loadState(clock).shipments.find(
    (s) => s.identity.id === omittedManualSignedTripleSeed.identity.id,
  )!;
  assert.ok((manualTripleSignedRow.forcedCompletedAtMs ?? 0) > 0, "precondition: row carries <72h manual sign-off latch");
  assert.equal(signedTripleReached(manualTripleSignedRow, clock), true, "precondition: Oct 2 source 3-clock signed state reached");
  assert.equal(signedRefreshFrozen(manualTripleSignedRow, clock), true, "precondition: Oct 2 triple-freeze freezes <72h manual sign-off row");

  // A saved presentation can still be missing its headline while the retained source
  // package has already reached all three signing clocks. Exercise the detail gate
  // directly so the outer pull filter cannot hide a removal of this freeze.
  const gapWithSignedSource: Shipment = {
    ...manualTripleSignedRow,
    sourceTimeline: manualTripleSignedRow.sourceTimeline ?? manualTripleSignedRow.timeline,
    timeline: { ...manualTripleSignedRow.timeline, latestDetail: GENERIC_SUMMARY, tracks: [] },
  };
  assert.equal(hasRealShipmentHeadline(gapWithSignedSource), false);
  assert.equal(signedTripleReached(gapWithSignedSource, clock), true);
  // A saved, stale presentation remains directly refreshable by the legacy display gate.
  // The source's three signing clocks must separately stop both plans.
  const ordinaryGapWithSignedSource: Shipment = {
    ...gapWithSignedSource,
    forcedCompletedAtMs: undefined,
    timeline: { ...gapWithSignedSource.timeline, semantic: "TRANSIT", structuredStatus: false },
  };
  assert.equal(shouldRefreshShipment(ordinaryGapWithSignedSource, clock), true);
  assert.equal(hasRealShipmentHeadline(ordinaryGapWithSignedSource), false);
  assert.equal(signedTripleReached(ordinaryGapWithSignedSource, clock), true);
  assert.equal(shouldRefreshShipmentRow(ordinaryGapWithSignedSource, clock), false,
    "the ordinary per-row plan uses source signing evidence even with a stale presentation");
  assert.equal(canPlanUnobservedCainiaoDetail(ordinaryGapWithSignedSource, clock), false,
    "the omitted-list plan keeps signed rows out before scheduling their detail");
  assert.equal(canPlanUnobservedCainiaoDetail(omittedActive, clock), true);
  // 6.2 #14: Directly test the outer planner (`planCainiaoFollowupIds` in `services/sync.ts`) on both explicitHomePull
  // and listUnavailable branches so inner `cainiao-v5-supplement.ts` freeze checks cannot mask a missing planner check.
  const plannerCandidates = [omittedActive, gapWithSignedSource, ordinaryGapWithSignedSource];
  const plannedOnPull = planCainiaoFollowupIds({
    shipments: plannerCandidates,
    bindings: loadState(clock).bindings,
    source: "interface5",
    accountSucceeded: 1,
    accountFailed: 0,
    observedOwnerKeys: new Set(),
    explicitHomePull: true,
    now: clock,
  });
  assert.deepEqual(
    [...plannedOnPull],
    [omittedActive.identity.id],
    "outer planner excludes triple-signed frozen rows from cainiaoFollowupIds on explicit Home pull",
  );
  const missingHeadlineOmitted: Shipment = {
    ...omittedActive,
    timeline: { ...omittedActive.timeline, latestDetail: GENERIC_SUMMARY, tracks: [] },
  };
  const plannedOnListUnavailable = planCainiaoFollowupIds({
    shipments: [missingHeadlineOmitted, gapWithSignedSource, ordinaryGapWithSignedSource],
    bindings: loadState(clock).bindings,
    source: "interface5",
    accountSucceeded: 0,
    accountFailed: 1,
    observedOwnerKeys: new Set(),
    explicitHomePull: false,
    now: clock,
  });
  for (const success of [true, false]) {
    const ids = planCainiaoFollowupIds({
      shipments: [missingHeadlineOmitted], bindings: loadState(clock).bindings, source: "interface5",
      accountSucceeded: Number(success), accountFailed: Number(!success),
      observedOwnerKeys: new Set(success ? [
        `${missingHeadlineOmitted.identity.id}\u0000${automaticBindingIdentityOf(missingHeadlineOmitted)}`,
      ] : []),
      explicitHomePull: true, now: clock,
    });
    assert.equal(ids.size, 0, "neither observed rows nor a failed list imply an omission");
  }
  assert.deepEqual(
    [...plannedOnListUnavailable],
    [missingHeadlineOmitted.identity.id],
    "outer planner excludes triple-signed frozen rows from cainiaoFollowupIds when account list is unavailable",
  );
  let detailStarted = false;
  const frozenDetail = await refreshHomeAccountShipment(
    createSyncRuntimeState(), { ...loadState(clock), shipments: [gapWithSignedSource] },
    "interface5", "synthetic-frozen-supplement", state => state,
    { id: gapWithSignedSource.identity.id, lastAttemptAtMs: 0, cainiaoFollowup: true, cainiaoListUpdated: true },
    undefined, new AbortController().signal, async () => null, () => { detailStarted = true; },
  );
  assert.equal(detailStarted, false, "source triple-signing stops a per-parcel request even with a stored headline gap");
  assert.equal(frozenDetail.attempted, 0);

  const detailCalls: string[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (url.endsWith("/api/express/accounts/sync")) {
      // Current Xiaomi list returns ONLY WAYBILL_OTHER_ACTIVE, omitting all seeded rows!
      return jsonResponse({
        code: 0,
        data: {
          expressList: [
            cainiaoListEntry(WAYBILL_OTHER_ACTIVE, 104, [{ time: pickedTime, desc: "【杭州市】快件已发往下一站" }], "YD", "韵达快递"),
          ],
        },
      });
    }
    if (url.endsWith("/api/express/timeline/source")) {
      const requested = String(body?.record?.waybill || "");
      detailCalls.push(requested);
      if (requested === WAYBILL_OMITTED) {
        // §6.2 #9 (2): lagging 16:30 PICKED track (>5m behind 16:50 statusEventAtMs) proves lagging first-time headline acceptance on omitted row!
        return jsonResponse({
          code: 0,
          data: cainiaoListEntry(WAYBILL_OMITTED, 103, [
            { time: "2026-12-02 16:30:00", desc: "【上海市】中通营业部已收件" },
          ], "ZTO", "中通快递"),
        });
      }
      if (requested === waybillCompletedUntimed) {
        return jsonResponse({
          code: 0,
          data: cainiaoListEntry(waybillCompletedUntimed, 107, [
            { time: "2026-12-02 16:48:00", desc: "您的快件已签收，感谢使用申通快递" },
          ], "STO", "申通快递"),
        });
      }
      if (requested === waybillManualSigned72h) {
        return jsonResponse({
          code: 0,
          data: cainiaoListEntry(waybillManualSigned72h, 107, [
            { time: "2026-12-02 16:52:00", desc: "您的快件已签收，感谢使用中通快递" },
          ], "ZTO", "中通快递"),
        });
      }
    }
    return jsonResponse({ code: 0, data: {} });
  }) as typeof fetch;

  // 1) Non-manual triggers (startup / foreground automatic `refreshAllShipments()`, background / widget / shortcut `backgroundRefreshOptions`)
  //    MUST NOT query omitted rows!
  await refreshAllShipments();
  assert.deepEqual(detailCalls, [WAYBILL_OTHER_ACTIVE], "app launch / foreground auto refresh queries only observed parcel, never omitted rows");
  detailCalls.length = 0;
  clock += 10_000;
  await refreshAllShipments(undefined, backgroundRefreshOptions(15_000));
  assert.deepEqual(detailCalls, [], "background / widget / shortcut refresh must not query omitted rows");

  // 2) Explicit manual pull (`refreshAllShipmentsForPull`): supplements bound unfrozen omitted rows
  //    (active + untimed COMPLETED + <72h unaligned manual sign-off), while skipping COMPLETED with trusted time,
  //    <72h 3-clock aligned manual sign-off, triple-frozen, unbound-phone, and CANCELLED rows!
  clock += 10_000;
  const pull1 = await refreshAllShipmentsForPull();
  await pull1.completion;
  assert.deepEqual(
    detailCalls.filter((w) => w !== WAYBILL_OTHER_ACTIVE).sort(),
    [WAYBILL_OMITTED, waybillCompletedUntimed, waybillManualSigned72h].sort(),
    "explicit manual pull supplements active + untimed COMPLETED + <72h unaligned manual sign-off, excluding aligned/frozen/unbound/CANCELLED rows",
  );
  const supplementedOmitted = loadState(clock).shipments.find((s) => s.identity.id === omittedActive.identity.id)!;
  assert.equal(supplementedOmitted.timeline.latestDetail, "【上海市】中通营业部已收件", "lagging stage-compatible first headline accepted on omitted row");
  assert.equal(supplementedOmitted.timeline.latestTimeText, "2026-12-02 16:30:00");
  assert.equal(cainiaoHasTrajectoryGap(supplementedOmitted, clock), true, "precondition for cooldown check: WAYBILL_OMITTED still has 20m trajectory gap");
  assert.equal(signedRefreshFrozen(supplementedOmitted, clock), false, "precondition for cooldown check: WAYBILL_OMITTED is NOT frozen");
  assert.equal(shouldRefreshShipmentRow(supplementedOmitted, clock), true, "precondition for cooldown check: WAYBILL_OMITTED remains refresh-eligible");
  const supplementedUntimedCompleted = loadState(clock).shipments.find((s) => s.identity.id === omittedCompletedUntimed.identity.id)!;
  assert.equal(supplementedUntimedCompleted.timeline.latestDetail, "您的快件已签收，感谢使用申通快递");

  // 3) §6.2 #9 (3): Immediate second explicit manual pull (+15s): WAYBILL_OMITTED is STILL unaligned & unfrozen,
  //    so skipping it proves single-parcel cooldown independently of freeze/alignment; after cooldown expires (+11m),
  //    WAYBILL_OMITTED IS re-queried while the now-aligned 107 rows stay frozen!
  detailCalls.length = 0;
  clock += 15_000;
  const pull2 = await refreshAllShipmentsForPull();
  await pull2.completion;
  assert.equal(
    detailCalls.includes(WAYBILL_OMITTED),
    false,
    "unaligned unfrozen WAYBILL_OMITTED is blocked strictly by single-parcel cooldown at +15s",
  );
  assert.deepEqual(
    detailCalls.filter((w) => w !== WAYBILL_OTHER_ACTIVE),
    [],
    "neither cooldown-gated WAYBILL_OMITTED nor now-frozen 107 rows are re-queried at +15s",
  );

  detailCalls.length = 0;
  clock += 11 * 60_000;
  const pull3 = await refreshAllShipmentsForPull();
  await pull3.completion;
  assert.deepEqual(
    detailCalls.filter((w) => w !== WAYBILL_OTHER_ACTIVE),
    [WAYBILL_OMITTED],
    "after single-parcel cooldown expires, unaligned WAYBILL_OMITTED re-queries while aligned 107 rows stay frozen",
  );

  // Also verify I-4 integration on storage: deleting a parcel clears remembered Cainiao H5 cpCode!
  rememberCainiaoH5BrandCode("JT0000000053331", "HTKY");
  const jtDto = parseAccountSyncResult("interface5", {
    code: 0,
    data: {
      expressList: [cainiaoListEntry("JT0000000053331", 104, [{ time: pickedTime, desc: "运输中节点" }], "JT", "极兔速递")],
    },
  }).parcels[0];
  const jtRow = applyAccountShipment(undefined, parcelToShipment(jtDto, [SYNTH_PHONE], clock)!, clock);
  saveState({ ...loadState(clock), shipments: [...loadState(clock).shipments, jtRow] }, clock);
  assert.equal(rememberedCainiaoH5BrandCode("JT0000000053331"), "HTKY");
  removeShipmentWithCleanup(jtRow.identity.id, clock + 1_000);
  assert.equal(rememberedCainiaoH5BrandCode("JT0000000053331"), "", "deleting row clears remembered Cainiao H5 brandCode");
  clearRememberedCainiaoH5BrandCodes();
});

test("3.1 #2 & 3.5: Widget pending-cloud supplement disables BOTH paid AI carrier recognition AND paid Kdniao fallback, while Shortcut allows both", async () => {
  clock = parseProviderTime("2026-12-02 18:00:00")!;
  memory.clear();
  setDiagnosticsEnabled(false);
  saveGatewayToken("AbCdEfGh_123-456");

  const waybillKnownCarrierPending = "SYNTHCLOUD0002";
  const pendingUnknownCarrier: Shipment = {
    identity: {
      id: "interface5:manual:SYNTHCLOUD0001",
      bindingSource: "interface5",
      sourceId: WAYBILL_CLOUD_PENDING,
      sourceOwner: "manual",
      courierCode: "",
      rawCourierCode: "",
      companyName: "",
      manuallyAdded: true,
      createdAtMs: clock - 10_000,
    },
    cloudExpressOrigin: {
      waybill: WAYBILL_CLOUD_PENDING,
      updatedAtMs: clock - 10_000,
    },
    timeline: {
      provider: "pending",
      waybill: WAYBILL_CLOUD_PENDING,
      courierCode: "",
      companyName: "",
      semantic: "UNKNOWN",
      structuredStatus: false,
      statusEventAtMs: null,
      latestTimeText: "",
      latestDetail: "",
      tracks: [],
      successAtMs: 0,
    },
    updatedAtMs: clock - 10_000,
  };
  // Known carrier ("STO") where free v6_query + v4_query return empty so fallbackPendingCloudPddShipment reaches the kdniao gate:
  const pendingKnownCarrier: Shipment = {
    identity: {
      id: "interface5:manual:SYNTHCLOUD0002",
      bindingSource: "interface5",
      sourceId: waybillKnownCarrierPending,
      sourceOwner: "manual",
      courierCode: "STO",
      rawCourierCode: "STO",
      companyName: "申通快递",
      manuallyAdded: true,
      createdAtMs: clock - 10_000,
    },
    cloudExpressOrigin: {
      waybill: waybillKnownCarrierPending,
      updatedAtMs: clock - 10_000,
    },
    timeline: {
      provider: "pending",
      waybill: waybillKnownCarrierPending,
      courierCode: "STO",
      companyName: "申通快递",
      semantic: "UNKNOWN",
      structuredStatus: false,
      statusEventAtMs: null,
      latestTimeText: "",
      latestDetail: "",
      tracks: [],
      successAtMs: 0,
    },
    updatedAtMs: clock - 10_000,
  };
  saveState({ ...emptyState(), shipments: [pendingUnknownCarrier, pendingKnownCarrier] }, clock - 10_000);

  let freeAutoComCalls = 0;
  let paidClassifyCalls = 0;
  let v6OnlineCalls = 0;
  let v4MotoCalls = 0;
  let kdniaoCalls = 0;

  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (url.includes("autonumber/autoComNum")) {
      freeAutoComCalls += 1;
      return jsonResponse({ auto: [] });
    }
    if (url.endsWith("/api/express/classify")) {
      paidClassifyCalls += 1;
      return jsonResponse({
        auto: [{ comCode: "STO", name: "申通快递" }],
      });
    }
    if (url.endsWith("/api/express/timeline/source") && body?.interface === "v6") {
      const waybill = String(body?.waybill || "");
      v6OnlineCalls += 1;
      if (waybill === waybillKnownCarrierPending || paidClassifyCalls === 0) {
        // Return empty tracks from free Online while unresolved so Widget keeps pendingUnknownCarrier pending,
        // and fallbackPendingCloudPddShipment tries Moto -> Kdniao on pendingKnownCarrier!
        return jsonResponse({ code: 0, value: { mailNo: waybill, tracks: [] } });
      }
      return jsonResponse({
        code: 0,
        value: {
          mailNo: WAYBILL_CLOUD_PENDING,
          cpCode: "STO",
          logsiticsStatus: "TRANSPORT",
          time: "2026-12-02 17:55:00",
          context: "【深圳市】快件已发往广州转运中心",
        },
      });
    }
    if (url.endsWith("/api/express/timeline/public")) {
      v4MotoCalls += 1;
      return jsonResponse({ status: "0", data: { cpCode: "STO", fullTraceDetail: [] } });
    }
    if (url.endsWith("/api/express/timeline/fallback")) {
      const waybill = String(body?.waybill || "");
      kdniaoCalls += 1;
      return jsonResponse({
        success: true,
        logisticCode: waybill,
        shipperCode: "STO",
        state: "2",
        traces: [{ acceptTime: "2026-12-02 17:58:00", acceptStation: "【上海市】快递鸟兜底轨迹已发车", action: "2" }],
      });
    }
    return jsonResponse({ code: 0, data: {} });
  }) as typeof fetch;

  // 1) Execute real Widget `run()` wiring -> `enrichPendingCloudShipments` with `allowPaidCarrierRecognition: false, allowKdniao: false`:
  const widgetSource = readFileSync(new URL("../widget.tsx", import.meta.url), "utf8");
  const widgetRun = widgetSource.slice(
    widgetSource.indexOf("async function run()"),
    widgetSource.lastIndexOf("void run();"),
  );
  let capturedWidgetOptions:
    | { budgetMs?: number; backgroundHostSafe?: boolean; allowPaidCarrierRecognition?: boolean; allowKdniao?: boolean }
    | undefined;
  await runInNewContext(`${stripTypeScriptTypes(widgetRun)}\nrun()`, {
    Date: { now: () => clock },
    Widget: { family: "systemMedium", present: () => {} },
    createDiagnosticFlowId: () => "widget-cloud-supplement-test",
    writeRuntimeCapabilities() {},
    writeDiagnostic() {},
    flushDiagnostics() {},
    beginDiagnosticFlow: () => () => {},
    widgetRunGapMs: () => 120_000,
    readWidgetRunAtMs: () => 0,
    recordWidgetRunAtMs() {},
    lastNetworkRefreshSuccessAtMs: () => 0,
    backgroundHostBootstrap() {},
    loadWidgetSnapshot: () => ({ headline: null, rows: [] }),
    safelyLoadWidgetSnapshot: (fn: () => unknown) => ({ ok: true, value: fn() }),
    readAppStateSnapshot: () => ({ state: loadState(clock) }),
    peekStateRevision: () => loadState(clock).revision,
    refreshAllShipments: async () => ({ attempted: 0, succeeded: 0, failed: 0, state: loadState(clock) }),
    refreshDueWatchShipments: async () => undefined,
    ensureMealRules: async () => true,
    synchronizeMeals: async () => {},
    mealCredentialScope: () => "formal-scope",
    synchronizeParcelCloudRecords: async () => {},
    enrichPendingCloudShipments: async (
      publish: ((s: ReturnType<typeof loadState>) => void) | undefined,
      opts?: {
        budgetMs?: number;
        backgroundHostSafe?: boolean;
        allowPaidCarrierRecognition?: boolean;
        allowKdniao?: boolean;
      },
    ) => {
      capturedWidgetOptions = opts;
      return enrichPendingCloudShipments(publish, opts);
    },
    retireCompletedParcelActivities: async () => {},
    lastBackgroundRefreshMetrics: () => undefined,
    widgetContent: (state: unknown) => state,
    widgetPresentationKind,
    createWidgetStateHolder,
    WIDGET_REFRESH_BUDGET_MS,
    WIDGET_REFRESH_WAIT_MS,
    WIDGET_RELOAD_AFTER_MS,
    shouldRunWidgetNetworkRefresh,
    bestEffortWidgetRefresh,
    widgetReloadPolicy,
    backgroundRefreshOptions,
  });

  assert.equal(capturedWidgetOptions?.allowPaidCarrierRecognition, false, "widget passes allowPaidCarrierRecognition: false");
  assert.equal(capturedWidgetOptions?.allowKdniao, false, "widget passes allowKdniao: false");
  assert.equal(freeAutoComCalls, 1, "widget tries free Kuaidi100 autoComNum once for unknown carrier");
  assert.equal(paidClassifyCalls, 0, "widget MUST NEVER invoke paid /api/express/classify");
  assert.equal(v6OnlineCalls, 2, "widget runs free v6_query once per pending cloud parcel");
  assert.equal(v4MotoCalls, 1, "widget runs free Moto fallback for known-carrier pending parcel");
  assert.equal(kdniaoCalls, 0, "widget MUST NEVER invoke paid Kdniao fallback");
  const knownAfterWidget = loadState(clock).shipments.find((s) => s.identity.id === pendingKnownCarrier.identity.id)!;
  assert.equal(knownAfterWidget.pendingKdniaoAttemptAtMs, undefined, "widget MUST NOT burn pendingKdniaoAttemptAtMs lease");

  // 2) Next Shortcut / App open after manual provider cooldown (12m later, past 10m Picker cooldown):
  //    Shortcut keeps default allowPaidCarrierRecognition: true & allowKdniao: true!
  clock += 12 * 60_000;
  await enrichPendingCloudShipments(undefined, {
    budgetMs: 8_000,
    backgroundHostSafe: true,
  });
  assert.equal(paidClassifyCalls, 1, "Shortcut supplement invokes paid carrier recognition when free detection cannot match");
  assert.equal(v6OnlineCalls, 4, "Shortcut runs free Online for both pending parcels");
  assert.equal(kdniaoCalls, 1, "Shortcut invokes paid Kdniao fallback once for unresolved known-carrier cloud parcel");
  const afterShortcutUnknown = loadState(clock).shipments.find((s) => s.identity.id === pendingUnknownCarrier.identity.id)!;
  assert.equal(afterShortcutUnknown.identity.courierCode, "STO", "Shortcut resolves built-in carrier via paid classify");
  const afterShortcutKnown = loadState(clock).shipments.find((s) => s.identity.id === pendingKnownCarrier.identity.id)!;
  assert.ok((afterShortcutKnown.pendingKdniaoAttemptAtMs ?? 0) > 0, "Shortcut records durable 1-shot pendingKdniaoAttemptAtMs");
  assert.equal(afterShortcutKnown.timeline.latestDetail, "【上海市】快递鸟兜底轨迹已发车");
});

test("4.1 #5 (Popup 3 A4): PDD cloud pull runs BEFORE per-item enrichment with restored >=4s gate and 8s budget", async () => {
  clock = parseProviderTime("2026-12-02 19:00:00")!;
  memory.clear();
  setDiagnosticsEnabled(false);
  saveGatewayToken("AbCdEfGh_123-456");

  const baseState = {
    ...emptyState(),
    bindings: [{ source: "interface5" as const, phone: SYNTH_PHONE, boundAtMs: clock - 86_400_000 }],
    feedSlotRebuiltAtMs: clock - 86_400_000,
  };
  saveState(baseState, clock - 60_000);

  const callSequence: string[] = [];
  globalThis.fetch = (async (url: string) => {
    if (url.endsWith("/api/express/accounts/sync")) {
      callSequence.push("account_list");
      return jsonResponse({
        code: 0,
        data: {
          expressList: [
            cainiaoListEntry("SYNTHPDDORDER01", 103, [{ time: "2026-12-02 18:55:00", desc: GENERIC_SUMMARY }]),
          ],
        },
      });
    }
    if (url.endsWith("/api/cloud-records/pdd-shipments")) {
      callSequence.push("cloud_pdd_pull");
      return jsonResponse({ ok: true, parcels: [], nextAfter: null, snapshot: "0".repeat(64) });
    }
    if (url.endsWith("/api/express/timeline/source")) {
      callSequence.push("v5_query_enrichment");
      return jsonResponse({
        code: 0,
        data: cainiaoListEntry("SYNTHPDDORDER01", 103, [
          { time: "2026-12-02 18:55:00", desc: "【苏州市】快件已揽收" },
        ]),
      });
    }
    return jsonResponse({ code: 0, data: {} });
  }) as typeof fetch;

  // 1) With 15s background budget (>= 4_000ms remaining), cloud_pdd_pull runs BEFORE v5_query_enrichment:
  await refreshAllShipments(undefined, backgroundRefreshOptions(15_000));
  const cloudIdx = callSequence.indexOf("cloud_pdd_pull");
  const enrichIdx = callSequence.indexOf("v5_query_enrichment");
  assert.ok(cloudIdx > 0, `expected cloud_pdd_pull in ${callSequence.join(" -> ")}`);
  assert.ok(enrichIdx > cloudIdx, `expected cloud_pdd_pull BEFORE v5_query_enrichment, got ${callSequence.join(" -> ")}`);

  // 2) With tight 3.5s background budget (< 4_000ms remaining after reserve), cloud_pdd_pull is skipped (`>= 4_000` ms gate restored):
  callSequence.length = 0;
  clock += 10 * 60_000;
  await refreshAllShipments(undefined, backgroundRefreshOptions(3_500));
  assert.equal(callSequence.includes("cloud_pdd_pull"), false, "<4s remaining background budget skips cloud PDD pull");

  // 3) With 30s background budget, verify PDD cloud pull gets its restored 8_000ms budget (NOT the reverted 2_500ms cap):
  //    Page 1 takes 3_000ms (> 2_500ms) -> Page 2 STILL runs! Page 2 takes 5_100ms (total 8_100ms > 8_000ms) -> Page 3 is cut off by deadline!
  clock += 10 * 60_000;
  let pddPageRequests = 0;
  globalThis.fetch = (async (url: string) => {
    if (url.endsWith("/api/express/accounts/sync")) {
      return jsonResponse({ code: 0, data: { expressList: [] } });
    }
    if (url.endsWith("/api/cloud-records/pdd-shipments")) {
      pddPageRequests += 1;
      if (pddPageRequests === 1) {
        clock += 3_000; // 3.0s elapsed: past old 2.5s cap, still inside 8.0s budget!
        return jsonResponse({
          ok: true,
          parcels: [],
          nextAfter: "11111111-1111-1111-1111-111111111111",
          snapshot: "0".repeat(64),
        });
      }
      if (pddPageRequests === 2) {
        clock += 5_100; // 8.1s total elapsed: now past 8.0s budget!
        return jsonResponse({
          ok: true,
          parcels: [],
          nextAfter: "22222222-2222-2222-2222-222222222222",
          snapshot: "0".repeat(64),
        });
      }
      return jsonResponse({ ok: true, parcels: [], nextAfter: null, snapshot: "0".repeat(64) });
    }
    return jsonResponse({ code: 0, data: {} });
  }) as typeof fetch;

  await refreshAllShipments(undefined, backgroundRefreshOptions(30_000));
  assert.equal(
    pddPageRequests,
    2,
    "PDD cloud pull continues past 3.0s (proving >2.5s) and stops once 8.0s budget expires before page 3",
  );
});

test("4.1 #4: ShipmentRow displays formatted status timestamp when headline is absent", () => {
  const statusEpoch = parseProviderTime("2026-12-02 16:05:00")!;
  const noHeadlineRow: Shipment = {
    identity: {
      id: "account:interface5:synth9604",
      sourceId: WAYBILL_FIRST_HEADLINE,
      sourceOwner: "account",
      bindingSource: "interface5",
      sourceProvider: "CaiNiao",
      courierCode: "YTO",
      rawCourierCode: "YTO",
      companyName: "圆通速递",
      manuallyAdded: false,
      createdAtMs: statusEpoch,
    },
    timeline: {
      provider: "interface5",
      waybill: WAYBILL_FIRST_HEADLINE,
      courierCode: "YTO",
      companyName: "圆通速递",
      semantic: "PICKED",
      structuredStatus: true,
      statusEventAtMs: statusEpoch,
      latestTimeText: "",
      latestDetail: "",
      tracks: [],
      successAtMs: statusEpoch,
    },
    updatedAtMs: statusEpoch,
  };

  assert.equal(listHeadline(noHeadlineRow.timeline), null, "precondition: row has no headline");
  const rendered = evaluateShipmentRowHeader(noHeadlineRow);
  assert.equal(rendered.statusLabel, "已揽件");
  assert.equal(rendered.headline, null);
  assert.equal(
    rendered.eventTime,
    formatListTime(new Date(statusEpoch).toISOString()),
    "ShipmentRow displays formatted statusEventAtMs when headline is absent",
  );
  assert.ok(rendered.eventTime.endsWith("16:05"), `expected 16:05 time in ${rendered.eventTime}`);

  const updatedEpoch = statusEpoch + 5 * 60_000;
  const updatedNoHeadlineRow: Shipment = {
    ...noHeadlineRow,
    timeline: {
      ...noHeadlineRow.timeline,
      statusEventAtMs: updatedEpoch,
    },
    updatedAtMs: updatedEpoch,
  };
  assert.equal(sameForegroundShipmentProjection(noHeadlineRow, updatedNoHeadlineRow), false);
  assert.equal(sameShipmentRowPresentation(noHeadlineRow, updatedNoHeadlineRow), false);
});

test("§3.4: unified 3-source stage rule, UNKNOWN excluded, COMPLETED within <=5m non-signed rejected, and cn_h5 detail preserved", async () => {
  clock = parseProviderTime("2026-12-02 19:00:00")!;
  memory.clear();
  setDiagnosticsEnabled(false);
  saveGatewayToken("AbCdEfGh_123-456");

  // 1) Extra text heuristics (派件 / 离开…中心 / 发往 / 问题件) are deleted: indeterminate prose resolves to UNKNOWN
  for (const detail of [
    "快递员正在派件，请保持电话畅通",
    "快件离开深圳转运中心，正发往杭州集散中心",
    "包裹遇到问题件异常，正在处理",
    "包裹正在等待揽收",
  ]) {
    assert.equal(
      resolveFirstHeadlineTrackStage({ timeText: "2026-12-02 18:00:00", timeMs: clock - 3_600_000, detail, raw: {} }),
      "UNKNOWN",
      `non-start/non-signed prose "${detail}" must resolve to UNKNOWN`,
    );
  }
  // Canonical start words & accepted signing wording still resolve strictly:
  assert.equal(
    resolveFirstHeadlineTrackStage({ timeText: "2026-12-02 18:00:00", timeMs: clock - 3_600_000, detail: "商品已经下单，等待揽收", raw: {} }),
    "ORDERED",
  );
  assert.equal(
    resolveFirstHeadlineTrackStage({ timeText: "2026-12-02 18:00:00", timeMs: clock - 3_600_000, detail: "【金华市】营业部已揽收", raw: {} }),
    "PICKED",
  );
  // 2026-12-04 §3.3 & §6.2 #1/#2: order-only completion, nonterminal+配送完成, and fullwidth space do NOT confirm signing!
  assert.equal(
    resolveFirstHeadlineTrackStage({ timeText: "2026-12-02 18:00:00", timeMs: clock - 3_600_000, detail: "您的订单已完成", raw: {} }),
    "UNKNOWN",
    "§3.3: order completion prose is NOT parcel signing proof",
  );
  assert.equal(
    resolveFirstHeadlineTrackStage({ timeText: "2026-12-02 18:00:00", timeMs: clock - 3_600_000, detail: "派送中，配送完成", raw: {} }),
    "UNKNOWN",
    "§3.3: 配送完成 preceded by nonterminal prose is NOT signing proof",
  );
  assert.equal(
    resolveFirstHeadlineTrackStage({ timeText: "2026-12-02 18:00:00", timeMs: clock - 3_600_000, detail: "配送完成", raw: {} }),
    "COMPLETED",
    "§3.3: standalone 配送完成 confirms completion",
  );
  assert.equal(
    resolveFirstHeadlineTrackStage({ timeText: "2026-12-02 18:00:00", timeMs: clock - 3_600_000, detail: "订单已完成配送，请查收", raw: {} }),
    "COMPLETED",
    "§3.3: 已完成配送 confirms completion",
  );
  assert.equal(
    resolveFirstHeadlineTrackStage({ timeText: "2026-12-02 18:00:00", timeMs: clock - 3_600_000, detail: "已\u3000签收", raw: {} }),
    "UNKNOWN",
    "§6.2 #1: fullwidth space inside 已　签收 is NOT stripped in completion prose check",
  );
  for (const detail of ["已\u3000揽收", "已\u3000下单"]) {
    assert.equal(resolveFirstHeadlineTrackStage({
      timeText: "2026-12-02 18:00:00", timeMs: clock - 3_600_000, detail, raw: {},
    }), "UNKNOWN", detail);
  }
  assert.equal(
    resolveFirstHeadlineTrackStage({ timeText: "2026-12-02 18:00:00", timeMs: clock - 3_600_000, detail: "已签收，签收人凭取货码签收", raw: {} }),
    "COMPLETED",
  );
  assert.equal(
    resolveFirstHeadlineTrackStage({ timeText: "2026-12-02 18:00:00", timeMs: clock - 3_600_000, detail: "快件已送达菜鸟驿站，请凭取件码领取", raw: {} }),
    "UNKNOWN",
    "station arrival with pickup code is NOT accepted signing wording",
  );

  // 2) UNKNOWN status rows do NOT enter first-time lagging headline path; COMPLETED accepts ONLY COMPLETED; other known rows accept UNKNOWN
  assert.equal(headlineStageAtLeastStatus("PICKED", "UNKNOWN"), false);
  assert.equal(headlineStageAtLeastStatus("UNKNOWN", "UNKNOWN"), false);
  assert.equal(headlineStageAtLeastStatus("UNKNOWN", "COMPLETED"), false);
  assert.equal(headlineStageAtLeastStatus("DELIVERY", "COMPLETED"), false);
  assert.equal(headlineStageAtLeastStatus("COMPLETED", "COMPLETED"), true);
  assert.equal(headlineStageAtLeastStatus("UNKNOWN", "DELIVERY"), true);
  assert.equal(headlineStageAtLeastStatus("UNKNOWN", "DANGER"), true);
  assert.equal(headlineStageAtLeastStatus("PICKED", "TRANSIT"), false);

  // 3) UNKNOWN Cainiao row with status clock rejects lagging v5_query (0ba69e6b behavior),
  //    COMPLETED row rejects BOTH lagging (>5m) AND aligned (<=5m, 18:48 vs 18:50) non-signed node EVEN when packet stateNum is 107 while preserving detail tracks!
  const waybillUnknownRow = "SYNTHUNK0009001";
  const waybillCompletedPacket107Lag = "SYNTHCMP0009002";
  const waybillCompletedWithin5m = "SYNTHCMP0009004";
  const statusTime = "2026-12-02 18:50:00";
  const within5mTime = "2026-12-02 18:48:00";
  const lagTime = "2026-12-02 18:10:00";

  const unknownSeedDto = parseAccountSyncResult("interface5", {
    code: 0,
    data: { expressList: [cainiaoListEntry(waybillUnknownRow, 0, [{ time: statusTime, desc: GENERIC_SUMMARY }], "YTO", "圆通速递")] },
  }).parcels[0];
  const unknownRow = applyAccountShipment(undefined, parcelToShipment(unknownSeedDto, [SYNTH_PHONE], clock - 60_000)!, clock - 60_000);
  assert.equal(unknownRow.timeline.semantic, "UNKNOWN");
  assert.equal(firstCainiaoHeadlineMatchesStage(unknownRow), false);

  saveState(
    {
      ...emptyState(),
      shipments: [unknownRow],
      bindings: [{ source: "interface5", phone: SYNTH_PHONE, boundAtMs: clock - 86_400_000 }],
      feedSlotRebuiltAtMs: clock - 86_400_000,
    },
    clock - 60_000,
  );
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (url.endsWith("/api/express/accounts/sync")) {
      return jsonResponse({
        code: 0,
        data: {
          expressList: [
            cainiaoListEntry(waybillUnknownRow, 0, [{ time: statusTime, desc: GENERIC_SUMMARY }], "YTO", "圆通速递"),
            cainiaoListEntry(waybillCompletedPacket107Lag, 107, [{ time: statusTime, desc: GENERIC_SUMMARY }], "SF", "顺丰速运"),
            cainiaoListEntry(waybillCompletedWithin5m, 107, [{ time: statusTime, desc: GENERIC_SUMMARY }], "SF", "顺丰速运"),
          ],
        },
      });
    }
    if (url.endsWith("/api/express/timeline/source")) {
      const wb = String(body?.record?.waybill || "");
      if (wb === waybillUnknownRow) {
        return jsonResponse({
          code: 0,
          data: cainiaoListEntry(waybillUnknownRow, 103, [{ time: lagTime, desc: "【杭州市】已揽收" }], "YTO", "圆通速递"),
        });
      }
      if (wb === waybillCompletedPacket107Lag) {
        // Packet status is 107 (newest-node-inherits-packet-status deleted!) and prose has 派件 -> MUST NOT promote to headline!
        return jsonResponse({
          code: 0,
          data: cainiaoListEntry(waybillCompletedPacket107Lag, 107, [{ time: lagTime, desc: "快递员正在派件" }], "SF", "顺丰速运"),
        });
      }
      if (wb === waybillCompletedWithin5m) {
        // Within <=5m of statusTime (18:48 vs 18:50) AND packet stateNum 107, but node lacks signed proof -> MUST NOT promote to headline!
        return jsonResponse({
          code: 0,
          data: cainiaoListEntry(waybillCompletedWithin5m, 107, [{ time: within5mTime, desc: "快递员正在派件" }], "SF", "顺丰速运"),
        });
      }
    }
    return jsonResponse({ code: 0, data: {} });
  }) as typeof fetch;

  await refreshAllShipments(undefined, backgroundRefreshOptions(15_000));
  const afterUnknown = loadState(clock).shipments.find((s) => s.timeline.waybill === waybillUnknownRow)!;
  assert.equal(afterUnknown.timeline.semantic, "UNKNOWN", "UNKNOWN row does not enter first-time lagging path");
  assert.equal(afterUnknown.timeline.latestDetail, "");

  const afterCompletedLag = loadState(clock).shipments.find((s) => s.timeline.waybill === waybillCompletedPacket107Lag)!;
  assert.equal(afterCompletedLag.timeline.latestDetail, "", "COMPLETED row rejects lagging non-signed node even with packet 107");
  assert.equal(afterCompletedLag.timeline.headlineDisplay?.provider, "suppressed");
  assert.deepEqual(
    selectShipmentDetailTimeline(afterCompletedLag).tracks.map((t) => t.detail),
    ["快递员正在派件"],
    "detail packet is still preserved on COMPLETED row when headline is rejected",
  );

  const afterCompletedWithin5m = loadState(clock).shipments.find((s) => s.timeline.waybill === waybillCompletedWithin5m)!;
  assert.equal(afterCompletedWithin5m.timeline.latestDetail, "", "COMPLETED row rejects <=5m non-signed node even with packet 107");
  assert.equal(afterCompletedWithin5m.timeline.headlineDisplay?.provider, "suppressed");
  assert.deepEqual(
    selectShipmentDetailTimeline(afterCompletedWithin5m).tracks.map((t) => t.detail),
    ["快递员正在派件"],
    "detail packet is preserved on <=5m non-signed COMPLETED row while list headline stays suppressed",
  );

  // 4) cn_h5 capture on a TRANSIT headless Cainiao row with PICKED track (both <=5m and >5m) preserves cn_h5 in manualTimelines while suppressing list headline:
  const waybillCnH5 = "SYNTHCNH5009003";
  const transitDto = parseAccountSyncResult("interface5", {
    code: 0,
    data: { expressList: [cainiaoListEntry(waybillCnH5, 104, [{ time: statusTime, desc: GENERIC_SUMMARY }], "ZTO", "中通快递")] },
  }).parcels[0];
  const transitHeadless = applyAccountShipment(undefined, parcelToShipment(transitDto, [SYNTH_PHONE], clock)!, clock);
  for (const candidateTime of [within5mTime, lagTime]) {
    const cnH5Packet = {
      provider: "cn_h5",
      waybill: waybillCnH5,
      courierCode: "ZTO",
      companyName: "中通快递",
      semantic: "UNKNOWN" as const,
      structuredStatus: false,
      statusEventAtMs: null,
      latestTimeText: candidateTime,
      latestDetail: "【广州市】中通营业部已揽收",
      tracks: [
        { timeText: candidateTime, timeMs: parseProviderTime(candidateTime)!, detail: "【广州市】中通营业部已揽收", raw: {} },
      ],
      successAtMs: clock,
    };
    const afterCnH5 = withFirstCainiaoDetailPolicy(
      transitHeadless,
      applySameSourceTimeline(transitHeadless, cnH5Packet, clock),
      clock,
    );
    assert.equal(afterCnH5.timeline.latestDetail, "", `PICKED cn_h5 node at ${candidateTime} suppressed from TRANSIT list headline`);
    assert.equal(afterCnH5.timeline.headlineDisplay?.provider, "suppressed");
    assert.deepEqual(
      selectShipmentDetailTimeline(afterCnH5).tracks.map((t) => t.detail),
      ["【广州市】中通营业部已揽收"],
      "cn_h5 tracks preserved in manualTimelines for detail view",
    );
    const cnH5RowHeader = evaluateShipmentRowHeader(afterCnH5);
    assert.equal(cnH5RowHeader.headline, null);
    assert.ok(cnH5RowHeader.eventTime.endsWith("18:50"), `expected TRANSIT status time 18:50, got ${cnH5RowHeader.eventTime}`);
  }

  // 5) 2026-12-04 §3.4 & §6.2 #1 (second bullet):
  //    (a) Manual-completed < 72h Cainiao row whose source structured status is TRANSIT receives an earlier PICKED packet:
  //        headline is suppressed, detail tracks are preserved, SUPPRESSED_FIRST_HEADLINE_RAW_KEY is stamped,
  //        and signed retention clock does NOT start from that packet!
  //    (b) Manual-completed < 72h Cainiao row whose source is TRANSIT receives a same-stage lagging TRANSIT packet (12d older):
  //        headline IS accepted with FIRST_TIME_LAGGING_HEADLINE_RAW_KEY, and signed retention clock still anchors to manual completion!
  //    (c) Headless PICKED row receiving a v5_query packet that ITSELF advances status to TRANSIT while carrying only a lagging PICKED track:
  //        stage compares against merged status TRANSIT and suppresses headline!
  const waybillManualTransitRejected = "SYNTHMAN009101";
  const waybillManualTransitLaggingAccepted = "SYNTHMAN009102";
  const waybillQueryAdvancesStatus = "SYNTHQRY009103";
  const manualSwipeAt = clock - 30_000;
  const oldPacketTime = "2026-11-20 10:00:00"; // 12 days older than manualSwipeAt!

  const makeHeadlessRow = (wb: string, stateNum: number, time: string) => {
    const dto = parseAccountSyncResult("interface5", {
      code: 0,
      data: { expressList: [cainiaoListEntry(wb, stateNum, [{ time, desc: GENERIC_SUMMARY }], "ZTO", "中通快递")] },
    }).parcels[0];
    return applyAccountShipment(undefined, parcelToShipment(dto, [SYNTH_PHONE], clock - 60_000)!, clock - 60_000);
  };

  // The query supplies only display text. Its unlabelled event is not independent signing evidence.
  for (const [code, company, detail, queryState, eventTime, show] of [
    ["SF", "顺丰速运", "经客户同意，快件放在指定位置", 107, statusTime, true],
    ["ZTO", "中通快递", "包裹已由前台收取", 107, statusTime, true],
    ["ZTO", "中通快递", "快递员正在派件", 107, statusTime, false],
    ["ZTO", "中通快递", "包裹待取件，请及时领取", 107, statusTime, false],
    ["ZTO", "中通快递", "您的订单已完成", 107, statusTime, false],
    ["ZTO", "中通快递", "派送中，配送完成", 107, statusTime, false],
    ["ZTO", "中通快递", "广告：领取优惠券", 107, statusTime, false],
    ["ZTO", "中通快递", "包裹已由前台收取", 107, within5mTime, false],
    ["SF", "顺丰速运", "经客户同意，快件放在指定位置", 104, statusTime, false],
  ] as const) {
    const wb = "SYNTH" + code + "00007001";
    const feed = cainiaoListEntry(wb, 107, [{ time: statusTime, desc: GENERIC_SUMMARY }], code, company);
    const binding = { source: "interface5" as const, phone: SYNTH_PHONE, boundAtMs: clock - 86_400_000 };
    saveState({ ...emptyState(), bindings: [binding], feedSlotRebuiltAtMs: binding.boundAtMs }, clock - 60_000);
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (url.endsWith("/api/express/accounts/sync")) {
        return jsonResponse({ code: 0, data: { expressList: [feed] } });
      }
      if (url.endsWith("/api/express/timeline/source")) {
        assert.equal(JSON.parse(String(init?.body)).record.waybill, wb);
        return jsonResponse({ code: 0, data: cainiaoListEntry(wb, queryState, [
          { time: eventTime, desc: detail }, { time: lagTime, desc: "快递员正在派件" },
        ], code, company) });
      }
      return jsonResponse({ code: 0, data: {} });
    }) as typeof fetch;
    await refreshAllShipments(undefined, backgroundRefreshOptions(15_000));
    const state = loadState(clock);
    const row = state.shipments.find(s => s.timeline.waybill === wb)!;
    assert.equal(row.timeline.semantic, "COMPLETED");
    assert.equal(row.timeline.statusEventAtMs, parseProviderTime(statusTime));
    assert.equal(selectShipmentDetailTimeline(row).tracks[0].detail, detail);
    assert.equal(evaluateShipmentRowHeader(row).headline?.detail || "", show ? detail : "", detail);
    if (!show) continue;
    assert.equal(firstCainiaoHeadlineMatchesStage(row), false);
    assert.equal(signedRetentionAtMs(row, clock), parseProviderTime(statusTime));
    assert.equal(row.manualTimelines?.[0].tracks[0].raw?.[SUPPRESSED_FIRST_HEADLINE_RAW_KEY], true);
    const stored = { ...row, timeline: { ...row.timeline, latestDetail: "", latestTimeText: "",
      headlineDisplay: { provider: "suppressed", timeText: "", detail: "" } } };
    saveState({ ...state, shipments: [stored] }, clock);
    assert.equal(evaluateShipmentRowHeader(loadState(clock).shipments[0]).headline?.detail, detail);
    const revoked = { ...row.automaticOwnership!, observations: row.automaticOwnership!.observations.map(
      value => ({ ...value, bindingValid: false }),
    ) };
    assert.equal(selectShipmentTimeline({ ...row, automaticOwnership: revoked }).latestDetail, "");
    const laterOwner = { ...row.automaticOwnership!, lastTakeoverAtMs: clock + 1 };
    assert.equal(selectShipmentTimeline({ ...row, automaticOwnership: laterOwner }).latestDetail, "");
    const foreign = row.manualTimelines!.map(pkg => ({ ...pkg, waybill: "SYNTHOTHER000001" }));
    assert.equal(selectShipmentTimeline({ ...stored, manualTimelines: foreign }).latestDetail, "");
  }

  const manualRejectedSeed = makeHeadlessRow(waybillManualTransitRejected, 104, statusTime);
  const manualAcceptedSeed = makeHeadlessRow(waybillManualTransitLaggingAccepted, 104, statusTime);
  const queryAdvancesSeed = makeHeadlessRow(waybillQueryAdvancesStatus, 103, "2026-12-02 18:10:00");

  saveState(
    {
      ...emptyState(),
      shipments: [manualRejectedSeed, manualAcceptedSeed, queryAdvancesSeed],
      bindings: [{ source: "interface5", phone: SYNTH_PHONE, boundAtMs: clock - 86_400_000 }],
      feedSlotRebuiltAtMs: clock - 86_400_000,
    },
    clock - 60_000,
  );
  forceCompleteShipment(manualRejectedSeed.identity.id, manualSwipeAt);
  forceCompleteShipment(manualAcceptedSeed.identity.id, manualSwipeAt);

  let observedQueries = 0;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (url.endsWith("/api/express/accounts/sync")) {
      return jsonResponse({
        code: 0,
        data: {
          expressList: [
            // Keep queryAdvancesSeed observed so background sync queries it; omit the two manual-signed rows for explicit pull:
            cainiaoListEntry(waybillQueryAdvancesStatus, 103, [{ time: "2026-12-02 18:10:00", desc: GENERIC_SUMMARY }], "ZTO", "中通快递"),
          ],
        },
      });
    }
    if (url.endsWith("/api/express/timeline/source")) {
      const wb = String(body?.record?.waybill || "");
      if (wb === waybillManualTransitRejected) {
        return jsonResponse({
          code: 0,
          data: cainiaoListEntry(waybillManualTransitRejected, 103, [
            { time: oldPacketTime, desc: "【义乌市】营业部已揽收" },
          ], "ZTO", "中通快递"),
        });
      }
      if (wb === waybillManualTransitLaggingAccepted) {
        return jsonResponse({
          code: 0,
          data: cainiaoListEntry(waybillManualTransitLaggingAccepted, 104, [
            { time: oldPacketTime, desc: "【杭州市】快件已发往上海转运中心" },
          ], "ZTO", "中通快递"),
        });
      }
      if (wb === waybillQueryAdvancesStatus) {
        observedQueries++;
        // Packet advances status 103 -> 104 @ 18:50 while its only real track is an 18:10 PICKED node!
        return jsonResponse({
          code: 0,
          data: cainiaoListEntry(waybillQueryAdvancesStatus, 104, [
            { time: statusTime, desc: GENERIC_SUMMARY },
            { time: lagTime, desc: "【义乌市】营业部已揽收" },
          ], "ZTO", "中通快递"),
        });
      }
    }
    return jsonResponse({ code: 0, data: {} });
  }) as typeof fetch;

  const manualPolicyPull = await refreshAllShipmentsForPull();
  await manualPolicyPull.completion;
  assert.equal(observedQueries, 0, "a pull does not re-query a parcel returned by the list");

  const afterManualRejected = loadState(clock).shipments.find((s) => s.identity.id === manualRejectedSeed.identity.id)!;
  assert.equal(shipmentPresentationStatus(afterManualRejected).semantic, "COMPLETED", "manual-completed display stays COMPLETED");
  assert.equal(afterManualRejected.timeline.latestDetail, "", "§3.4: earlier PICKED node suppressed on manual-completed TRANSIT-source row");
  assert.equal(afterManualRejected.timeline.headlineDisplay?.provider, "suppressed");
  assert.equal(
    afterManualRejected.manualTimelines?.[0]?.tracks[0]?.raw?.[SUPPRESSED_FIRST_HEADLINE_RAW_KEY],
    true,
    "§3.4: SUPPRESSED_FIRST_HEADLINE_RAW_KEY stamped onto rejected track of manual-completed row",
  );
  assert.deepEqual(
    selectShipmentDetailTimeline(afterManualRejected).tracks.map((t) => t.detail),
    ["【义乌市】营业部已揽收"],
    "§3.4: detail packet preserved on manual-completed row",
  );
  const checkAt3DaysAfterSwipe = manualSwipeAt + 3 * 24 * 60 * 60_000;
  assert.equal(
    signedRetentionAtMs(afterManualRejected, checkAt3DaysAfterSwipe),
    manualSwipeAt,
    "§3.4: suppressed packet never becomes signed retention start clock",
  );
  assert.equal(isHiddenSignedShipment(afterManualRejected, checkAt3DaysAfterSwipe), false);

  const afterManualAccepted = loadState(clock).shipments.find((s) => s.identity.id === manualAcceptedSeed.identity.id)!;
  assert.equal(afterManualAccepted.timeline.latestDetail, "【杭州市】快件已发往上海转运中心");
  assert.equal(afterManualAccepted.timeline.latestTimeText, oldPacketTime);
  assert.equal(
    afterManualAccepted.manualTimelines?.[0]?.tracks[0]?.raw?.[FIRST_TIME_LAGGING_HEADLINE_RAW_KEY],
    true,
    "§3.4: FIRST_TIME_LAGGING_HEADLINE_RAW_KEY stamped onto accepted lagging headline of manual-completed row",
  );
  assert.equal(
    signedRetentionAtMs(afterManualAccepted, checkAt3DaysAfterSwipe),
    manualSwipeAt,
    "§3.4: accepted lagging headline on manual-completed row does NOT pull back signed retention start clock",
  );
  assert.equal(isHiddenSignedShipment(afterManualAccepted, checkAt3DaysAfterSwipe), false);

  await refreshAllShipments(undefined, backgroundRefreshOptions(15_000));
  assert.equal(observedQueries, 1, "scheduled alignment still checks the missing headline");
  const afterQueryAdvances = loadState(clock).shipments.find((s) => s.identity.id === queryAdvancesSeed.identity.id)!;
  assert.equal(afterQueryAdvances.timeline.semantic, "TRANSIT", "query packet's newer TRANSIT status applied");
  assert.equal(afterQueryAdvances.timeline.latestDetail, "", "§6.2 #1: PICKED node compared against merged TRANSIT status and suppressed");
  assert.equal(afterQueryAdvances.timeline.headlineDisplay?.provider, "suppressed");
  assert.deepEqual(
    selectShipmentDetailTimeline(afterQueryAdvances).tracks.map((t) => t.detail),
    ["【义乌市】营业部已揽收"],
  );
});

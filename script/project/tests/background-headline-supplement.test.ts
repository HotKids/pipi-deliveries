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
  cainiaoHasTrajectoryGap,
  hasRealShipmentHeadline,
} from "../services/shipment-policy";
import { listHeadline, parseProviderTime, shipmentPresentationStatus, withShipmentNote } from "../services/status";
import { emptyState, loadState, removeShipmentWithCleanup, saveState } from "../services/storage";
import { enrichPendingCloudShipments, refreshAllShipments, refreshShipmentById } from "../services/sync";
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
    "shipmentPresentationStatus",
    "listHeadline",
    "formatListTime",
    "withShipmentNote",
    "formatCjkSpacing",
    `${strippedHead}\nreturn ShipmentRow;`,
  )(
    <T>(compute: () => T) => compute(),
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

test("4.1 #2: PICKED Cainiao row without real headline accepts older v5_query real tracks on BOTH list sync and detail_open while keeping PICKED status", async () => {
  clock = parseProviderTime("2026-12-02 16:10:00")!;
  memory.clear();
  setDiagnosticsEnabled(true);
  saveGatewayToken("AbCdEfGh_123-456");

  const statusTime = "2026-12-02 16:05:00";
  const olderTrackTime = "2026-12-02 15:40:00"; // 25 minutes older than structured PICKED statusEventTime!
  const seedAt = parseProviderTime("2026-12-02 16:06:00")!;

  // Seed detail-open target with bare state-title placeholder ("已揽件") and no real tracks:
  const detailSeedDto = parseAccountSyncResult("interface5", {
    code: 0,
    data: { expressList: [cainiaoListEntry(WAYBILL_DETAIL_OPEN, 103, [{ time: statusTime, desc: "已揽件" }], "YTO", "圆通速递")] },
  }).parcels[0];
  const detailSeedRow = applyAccountShipment(undefined, parcelToShipment(detailSeedDto, [SYNTH_PHONE], seedAt)!, seedAt);
  assert.equal(hasRealShipmentHeadline(detailSeedRow), false, "bare state-title placeholder is not a real headline");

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
            // Observed row in list sync with PICKED @ 16:05 and generic update-summary placeholder:
            cainiaoListEntry(WAYBILL_FIRST_HEADLINE, 103, [{ time: statusTime, desc: GENERIC_SUMMARY }]),
          ],
        },
      });
    }
    if (url.endsWith("/api/express/timeline/source")) {
      const requestedWaybill = String(body?.record?.waybill || "");
      queriedWaybills.push(requestedWaybill);
      if (requestedWaybill === WAYBILL_FIRST_HEADLINE) {
        // Older track (15:40 < 16:05) with earlier stage stateNum=101 ("商品已经下单"):
        return jsonResponse({
          code: 0,
          data: cainiaoListEntry(WAYBILL_FIRST_HEADLINE, 101, [
            { time: olderTrackTime, desc: "商品已经下单，等待揽收" },
          ]),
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

  // 1) Background list sync (`backgroundHostSafe: true`):
  await refreshAllShipments(undefined, backgroundRefreshOptions(15_000));
  const afterListSync = loadState(clock).shipments.find((s) => s.timeline.waybill === WAYBILL_FIRST_HEADLINE);
  assert.ok(afterListSync, "WAYBILL_FIRST_HEADLINE saved");
  assert.equal(shipmentPresentationStatus(afterListSync).semantic, "PICKED", "keeps newer structured PICKED status");
  assert.equal(afterListSync.timeline.latestDetail, "商品已经下单，等待揽收", "stores older real track as first headline");
  assert.equal(afterListSync.timeline.latestTimeText, olderTrackTime);
  assert.equal(hasRealShipmentHeadline(afterListSync), true);
  assert.equal(cainiaoHasTrajectoryGap(afterListSync, clock), true, "remains flagged as lagging so 5m retry catches up later");

  // 2) Manual detail open (`trigger: "detail_open"`): seed freshly so detail_open itself performs the first headline recovery
  saveState(
    {
      ...loadState(clock),
      shipments: [...loadState(clock).shipments, detailSeedRow],
    },
    clock,
  );
  const detailOpenResult = await refreshShipmentById(detailSeedRow.identity.id, { trigger: "detail_open" });
  assert.equal(detailOpenResult.refreshed, true, "detail_open commits first real headline even when older than statusEventAtMs");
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

test("4.1 #3: active Xiaomi Cainiao parcel omitted from current Xiaomi list is supplemented once and respects cooldown on immediate re-run", async () => {
  clock = parseProviderTime("2026-12-02 17:00:00")!;
  memory.clear();
  setDiagnosticsEnabled(true);
  saveGatewayToken("AbCdEfGh_123-456");

  const pickedTime = "2026-12-02 16:50:00";
  const seedDto = parseAccountSyncResult("interface5", {
    code: 0,
    data: {
      expressList: [
        cainiaoListEntry(WAYBILL_OMITTED, 103, [{ time: pickedTime, desc: GENERIC_SUMMARY }], "ZTO", "中通快递"),
      ],
    },
  }).parcels[0];
  const omittedSeed = applyAccountShipment(undefined, parcelToShipment(seedDto, [SYNTH_PHONE], clock - 60_000)!, clock - 60_000);
  saveState(
    {
      ...emptyState(),
      shipments: [omittedSeed],
      bindings: [{ source: "interface5", phone: SYNTH_PHONE, boundAtMs: clock - 86_400_000 }],
      feedSlotRebuiltAtMs: clock - 86_400_000,
    },
    clock - 60_000,
  );

  const detailCalls: string[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (url.endsWith("/api/express/accounts/sync")) {
      // Current Xiaomi list returns ONLY WAYBILL_OTHER_ACTIVE, omitting WAYBILL_OMITTED!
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
        // Return still-lagging track (16:30 < 16:50) so row still has a trajectory gap on Round 2, testing cooldown!
        return jsonResponse({
          code: 0,
          data: cainiaoListEntry(WAYBILL_OMITTED, 103, [
            { time: "2026-12-02 16:30:00", desc: "【上海市】中通营业部已收件" },
          ], "ZTO", "中通快递"),
        });
      }
    }
    return jsonResponse({ code: 0, data: {} });
  }) as typeof fetch;

  // Round 1: WAYBILL_OMITTED is omitted from Xiaomi list, supplemented once!
  await refreshAllShipments(undefined, backgroundRefreshOptions(15_000));
  const omittedCallsAfterRound1 = detailCalls.filter((w) => w === WAYBILL_OMITTED).length;
  assert.equal(omittedCallsAfterRound1, 1, "omitted active Xiaomi parcel must be supplemented once");
  const supplementedOmitted = loadState(clock).shipments.find((s) => s.identity.id === omittedSeed.identity.id)!;
  assert.equal(supplementedOmitted.timeline.latestDetail, "【上海市】中通营业部已收件");

  // Immediate Round 2 (+15s, inside 5m cooldown): WAYBILL_OMITTED still omitted -> MUST NOT hammer upstream!
  clock += 15_000;
  await refreshAllShipments(undefined, backgroundRefreshOptions(15_000));
  const omittedCallsAfterRound2 = detailCalls.filter((w) => w === WAYBILL_OMITTED).length;
  assert.equal(omittedCallsAfterRound2, 1, "immediate re-run must respect per-parcel cooldown");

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

test("3.1 Condition #2: Widget pending-cloud supplement disables paid AI carrier recognition while Shortcut allows it", async () => {
  clock = parseProviderTime("2026-12-02 18:00:00")!;
  memory.clear();
  setDiagnosticsEnabled(false);
  saveGatewayToken("AbCdEfGh_123-456");

  const pendingCloudShipment: Shipment = {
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
  saveState({ ...emptyState(), shipments: [pendingCloudShipment] }, clock - 10_000);

  let freeAutoComCalls = 0;
  let paidClassifyCalls = 0;
  let onlineQueryCalls = 0;

  globalThis.fetch = (async (url: string) => {
    if (url.includes("autonumber/autoComNum")) {
      freeAutoComCalls += 1;
      // Free stage returns no built-in carrier match:
      return jsonResponse({ auto: [] });
    }
    if (url.endsWith("/api/express/classify")) {
      paidClassifyCalls += 1;
      return jsonResponse({
        auto: [{ comCode: "STO", name: "申通快递" }],
      });
    }
    if (url.endsWith("/api/express/online/query") || url.includes("/api/express/query")) {
      onlineQueryCalls += 1;
      return jsonResponse({
        code: 0,
        data: {
          mailNo: WAYBILL_CLOUD_PENDING,
          cpCode: "STO",
          logsiticsStatus: "TRANSPORT",
          details: [{ time: "2026-12-02 17:55:00", desc: "【深圳市】快件已发往广州转运中心" }],
        },
      });
    }
    return jsonResponse({ code: 0, data: {} });
  }) as typeof fetch;

  // 1) Execute real Widget `run()` wiring -> `enrichPendingCloudShipments` with `allowPaidCarrierRecognition: false`:
  const widgetSource = readFileSync(new URL("../widget.tsx", import.meta.url), "utf8");
  const widgetRun = widgetSource.slice(
    widgetSource.indexOf("async function run()"),
    widgetSource.lastIndexOf("void run();"),
  );
  let capturedWidgetOptions: { budgetMs?: number; backgroundHostSafe?: boolean; allowPaidCarrierRecognition?: boolean } | undefined;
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
    loadState: () => loadState(clock),
    peekStateRevision: () => loadState(clock).revision,
    refreshAllShipments: async () => ({ attempted: 0, succeeded: 0, failed: 0, state: loadState(clock) }),
    refreshDueWatchShipments: async () => undefined,
    ensureMealRules: async () => true,
    synchronizeMeals: async () => {},
    mealCredentialScope: () => "formal-scope",
    synchronizeParcelCloudRecords: async () => {},
    enrichPendingCloudShipments: async (
      publish: ((s: ReturnType<typeof loadState>) => void) | undefined,
      opts?: { budgetMs?: number; backgroundHostSafe?: boolean; allowPaidCarrierRecognition?: boolean },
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
  assert.ok(freeAutoComCalls >= 1, "widget still tries free Kuaidi100 autoComNum detection");
  assert.equal(paidClassifyCalls, 0, "widget MUST NEVER invoke paid /api/express/classify");

  // 2) Next Shortcut / App open after manual provider cooldown (12m later, past 10m Picker cooldown):
  //    Because widget left no terminal/cooldown scar on carrier recognition, Shortcut invokes paid classify and resolves!
  clock += 12 * 60_000;
  await enrichPendingCloudShipments(undefined, {
    budgetMs: 8_000,
    backgroundHostSafe: true,
  });
  assert.equal(paidClassifyCalls, 1, "Shortcut supplement invokes paid carrier recognition when free detection cannot match");
  assert.ok(onlineQueryCalls >= 0);
  const afterShortcut = loadState(clock).shipments.find((s) => s.identity.id === pendingCloudShipment.identity.id)!;
  assert.equal(afterShortcut.identity.courierCode, "STO", "Shortcut resolves built-in carrier via paid classify");
});

test("4.1 #5 (Popup A4): PDD cloud pull runs BEFORE per-item enrichment with restored >=4s gate and 8s budget", async () => {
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

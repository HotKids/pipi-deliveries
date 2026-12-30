import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { memory, NOW } from "./state-storage-mock";
import type { Shipment, TimelinePackage } from "../models";
import { emptyState, loadState, recordShipmentDetailSelection, saveState } from "../services/storage";
import {
  applySameSourceTimeline, selectShipmentDetailTimeline, selectShipmentDetailPresentation, selectShipmentTimeline, shipmentSelectionEvidence,
} from "../services/shipment-policy";
import { parseProviderTime, shipmentPresentationStatus, shipmentDetailPresentationStatus } from "../services/status";
import { scrapeWebTimeline, webTimelineFromExtraction } from "../services/web-timeline";
import { pddTimelineFromTraces } from "../services/platform-parcel-data";
import { detailCandidateMap } from "../services/row-diagnostics";
import { readDiagnostics, setDiagnosticsEnabled, writeDiagnostic } from "../services/logger";
import { shipmentDiagnosticDetails } from "../services/sync/shared";
import { claimKuaidi100Capture } from "../services/refresh-runtime-state";
import { runShipmentRefreshForTesting } from "../services/sync";

// Audit D7 (adopted 2026-09-25): the sticky detail selection is recorded when the detail page shows a
// package, as on Lite (every render) and Pipi (every detail load). iOS recorded it only when a detail
// refresh committed, so a package arriving later from the list or a background round could take over
// the one the user had been looking at.
const WAYBILL = "YT0000000007707";
const providerTime = (at: number) => new Date(at + 8 * 3600000).toISOString().slice(0, 19).replace("T", " ");

function pack(provider: string, count: number): TimelinePackage {
  const tracks = Array.from({ length: count }, (_, i) => {
    const at = NOW - 3600000 - i * 60_000;
    return { timeText: providerTime(at), timeMs: parseProviderTime(providerTime(at)), detail: `Synthetic ${provider} ${i}`,
      statusCode: "", raw: {} };
  });
  return { provider, waybill: WAYBILL, courierCode: "YTO", companyName: "圆通速递", semantic: "TRANSIT",
    statusEventAtMs: null, latestTimeText: tracks[0].timeText, latestDetail: tracks[0].detail, tracks,
    successAtMs: NOW, complete: false };
}

function manualRow(manualTimelines: TimelinePackage[]): Shipment {
  return {
    identity: { id: `interface5:manual:${WAYBILL}`, bindingSource: "interface5", sourceOwner: "manual",
      sourceId: WAYBILL, phoneTail: "", phone: "", courierCode: "YTO", companyName: "圆通速递",
      manuallyAdded: true, createdAtMs: NOW - 86400000 },
    timeline: manualTimelines[0], sourceTimeline: null, manualTimelines, route: null, accountRecord: null,
    updatedAtMs: NOW - 60_000,
  };
}

memory.clear();
const shown = pack("k100_h5", 3);
saveState({ ...emptyState(), shipments: [manualRow([shown])] }, NOW);
const id = `interface5:manual:${WAYBILL}`;
assert.equal(selectShipmentDetailTimeline(loadState(NOW).shipments[0]).provider, "k100_h5");
assert.ok(recordShipmentDetailSelection(id, NOW), "showing the package records it");
assert.equal(loadState(NOW).shipments[0].detailSelection?.provider, "k100_h5");
assert.equal(recordShipmentDetailSelection(id, NOW + 1), null, "an unchanged selection writes nothing");
assert.equal(recordShipmentDetailSelection("interface5:manual:MISSING", NOW), null);

// A richer but still incomplete package arriving later does not replace the package on screen.
const later = { ...loadState(NOW).shipments[0], manualTimelines: [shown, pack("v6_query", 5)] };
assert.equal(selectShipmentDetailTimeline(later).provider, "k100_h5", "the shown package stays");
const { detailSelection: _ignored, ...unrecorded } = later;
assert.equal(selectShipmentDetailTimeline(unrecorded).provider, "v6_query",
  "without the recorded selection the new package would have taken over");

test("the unselected legacy K100 cache reports missing proof without inferring a number", () => {
  memory.clear();
  const diagnostic = shipmentDiagnosticDetails(unrecorded, "k100_h5");
  setDiagnosticsEnabled(false);
  writeDiagnostic("detail.timeline.selected", diagnostic);
  assert.equal(readDiagnostics().length, 0);
  setDiagnosticsEnabled(true);
  writeDiagnostic("detail.timeline.selected", diagnostic);
  const entry = readDiagnostics().find(item => item.event === "detail.timeline.selected")!;
  assert.equal(entry.details.k100State, "missing");
  assert.equal(entry.details.k100StatusSemantic, "UNKNOWN");
  assert.equal(entry.details.k100Selected, false);
  assert.ok(!JSON.stringify(entry).includes(WAYBILL));
});

// The page records the package it shows, except for a manual query preview.
const page = readFileSync(new URL("../pages/DetailPage.tsx", import.meta.url), "utf8");
assert.match(page,
  /if \(!props\.manualPreview\) \{\s*try \{\s*recordShipmentDetailSelection\(shipment\.identity\.id\);[\s\S]*?\}, \[shipment\.identity\.id, selectionSignature\]\);/,
  "the selection effect records the shown package");

const bill = { waybill: "ZTOSYNTHETIC0007", courierCode: "ZTO", companyName: "Synthetic carrier" };
const pickupAt = NOW - 54 * 60_000;
const data = [
  { time: providerTime(pickupAt + 23 * 60_000), context: "Newer carrier scan" },
  { time: providerTime(pickupAt), context: "快件已揽收" },
];

function cloudParcel() {
  const dispatched = pickupAt - 287 * 60_000;
  const moto: TimelinePackage = {
    ...bill, provider: "v4_query", structuredStatus: true, semantic: "PICKED", statusEventAtMs: pickupAt,
    latestDetail: "Carrier collection", latestTimeText: providerTime(pickupAt), successAtMs: NOW,
    tracks: [{ timeMs: pickupAt, timeText: providerTime(pickupAt), detail: "Carrier collection",
      statusCode: "PICKED", raw: {} }],
  };
  const dispatch = pddTimelineFromTraces(bill.waybill, bill.courierCode, bill.companyName,
    [{ time: providerTime(dispatched), info: "Merchant dispatch" }], NOW)!;
  const row = manualRow([moto, dispatch]);
  Object.assign(row.identity, { sourceId: bill.waybill, id: "interface5:manual:" + bill.waybill,
    courierCode: bill.courierCode, rawCourierCode: bill.courierCode, companyName: bill.companyName });
  row.pddCloudOrigin = { waybill: bill.waybill, waybillGeneration: 0, shippedAtMs: dispatched };
  return { row, moto, dispatch };
}

test("the candidate map distinguishes page coverage from pickup evidence", () => {
  const { row } = cloudParcel();
  const k100 = webTimelineFromExtraction({ tracks: data.map(({ time }, i) => ({
    timeText: time, detail: "Synthetic scan " + i,
  })) }, bill, NOW)!;
  assert.equal(k100.complete, true);
  const map = detailCandidateMap(row, selectShipmentDetailTimeline(row), [k100]);
  assert.match(map, /k100_h5:available:2:part:missing_pickup:/);
});

function assertCarrierPresentation(row: Shipment, k100: TimelinePackage, dispatch: TimelinePackage) {
  const summary = selectShipmentTimeline(row);
  const detail = selectShipmentDetailPresentation(row);
  const evidence = shipmentSelectionEvidence(row);
  assert.equal(evidence.historyProvider, k100.provider);
  assert.equal(evidence.headlineProvider, k100.provider);
  assert.equal(evidence.statusProvider, k100.provider);
  assert.equal(summary.latestDetail, k100.latestDetail);
  assert.equal(summary.latestTimeText, data[0].time);
  assert.equal(summary.statusEventAtMs, parseProviderTime(data[0].time));
  assert.equal(summary.normalizedStatus?.code, "0");
  assert.equal(shipmentPresentationStatus(row).semantic, "TRANSIT");
  assert.equal(shipmentDetailPresentationStatus(row, detail).semantic, "TRANSIT");
  assert.deepEqual(selectShipmentDetailTimeline(row).tracks.map(t => t.detail), data.map(t => t.context));
  assert.deepEqual(detail.tracks.map(t => t.detail), [...data.map(t => t.context), dispatch.latestDetail]);
  assert.match(detailCandidateMap(row, detail, row.manualTimelines!), /pdd_h5:available:1:part:order_stage_only:/);
}

for (const transport of ["XHR", "fetch"]) test(`K100 ${transport} state zero and its two events reach Home, detail and storage together`, async t => {
  memory.clear();
  t.mock.method(Date, "now", () => NOW);
  const { row, dispatch } = cloudParcel();
  const previous = globalThis.WebViewController;
  t.after(() => { globalThis.WebViewController = previous; });
  const packet = { status: "200", com: "zhongtong", nu: bill.waybill, state: 0, data };
  class Request {
    status = 200;
    responseText = JSON.stringify(packet);
    onEnd?: () => void;
    open(_method: string, _url: string) {}
    addEventListener(type: string, handler: () => void) {
      if (type === "loadend") this.onEnd = handler;
    }
    send() { this.onEnd?.(); }
  }
  const window = { XMLHttpRequest: Request, fetch: async (_url: string) => ({ status: 200,
    clone: () => ({ text: async () => JSON.stringify(packet) }) }) };
  const document = { readyState: "complete", querySelector: () => null, querySelectorAll: () => [] };
  Object.assign(globalThis, { WebViewController: class {
    source = "";
    location!: URL;
    async addUserScript(options: { source: string; injectionTime: string; forMainFrameOnly: boolean }) {
      if (options.injectionTime === "documentStart" && options.forMainFrameOnly) this.source = options.source;
      return "test";
    }
    async loadURL(url: string) {
      this.location = new URL(url);
      new Function("window", "location", this.source)(window, this.location);
      const query = "/query?postid=" + bill.waybill;
      if (transport === "XHR") {
        const xhr = new window.XMLHttpRequest();
        xhr.open("GET", query);
        xhr.send();
      } else await window.fetch(query);
      return true;
    }
    async evaluateJavaScript(script: string) {
      return new Function("window", "document", "location", script)(window, document, this.location);
    }
    dispose() {}
  } });
  const k100 = await scrapeWebTimeline(bill);
  assert.equal(k100?.normalizedStatus?.code, "0");
  const updated = applySameSourceTimeline(row, k100!, NOW);
  assertCarrierPresentation(updated, k100!, dispatch);
  saveState({ ...emptyState(), shipments: [updated] }, NOW);
  recordShipmentDetailSelection(updated.identity.id, NOW);
  assertCarrierPresentation(loadState(NOW).shipments[0]!, k100!, dispatch);
});

test("a manual detail pull reports K100 cooldown as a skip and keeps the cached packet", async t => {
  memory.clear();
  const { row, moto, dispatch } = cloudParcel();
  const k100 = webTimelineFromExtraction({
    kuaidi100: { waybill: bill.waybill, com: "zhongtong", state: 0 },
    tracks: data.map(r => ({ timeText: r.time, detail: r.context })),
  }, bill, NOW)!;
  t.mock.method(Date, "now", () => NOW);
  setDiagnosticsEnabled(true);
  const saved = saveState({ ...emptyState(), shipments: [applySameSourceTimeline(row, k100, NOW)] }, NOW).shipments[0]!;
  assert.ok(claimKuaidi100Capture(moto.waybill, undefined, NOW - 60_000, []));
  const previous = globalThis.WebViewController;
  t.after(() => { globalThis.WebViewController = previous; });
  let loads = 0;
  Object.assign(globalThis, { WebViewController: class {
    async loadURL() { loads++; return false; }
    dispose() {}
  } });
  await runShipmentRefreshForTesting(saved.identity.id, { isCurrent: () => true, deadlineAtMs: NOW + 30_000 },
    { trigger: "detail_pull", forceManualRefresh: true, includeKdniaoFallback: true }, {
      queryManualForSource: async input => {
        assert.ok(input.motoOnly);
        return { shipment: { ...row, manualTimelines: [moto] }, pending: null, routeUrl: "" };
      },
    });
  assert.equal(loads, 0);
  const log = readDiagnostics();
  const stage = log.find(line => line.details.exitReason === "cooldown");
  assert.equal(stage?.event, "detail.refresh.stage_skipped");
  assert.equal(stage.details.skipReason, "cooldown");
  assert.equal(stage.details.k100State, "0");
  assert.equal(stage.details.k100StatusSemantic, "TRANSIT");
  assert.equal(stage.details.k100Selected, true);
  assert.equal(stage.level, "info");
  const contest = log.find(line => line.event === "detail.refresh.primary_contest.completed")!;
  assert.equal(contest.details.k100H5Succeeded, undefined);
  assert.equal(contest.details.v4QuerySucceeded, true);
  assertCarrierPresentation(loadState(NOW).shipments[0]!, k100, dispatch);
});

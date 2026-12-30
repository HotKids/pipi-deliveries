import assert from "node:assert/strict";
import { test } from "node:test";
import { memory } from "./state-storage-mock";
import type { Shipment, TimelinePackage } from "../models";
import {
  selectShipmentTimeline, selectShipmentDetailTimeline, shipmentDetailComplete,
  shipmentDetailIncompleteReason, needsDetailEntryQuery, rankShipmentDetailCandidates,
  shipmentDetailCandidateEvidence, unprojectedAccountOrder,
  applyAccountShipment, shipmentSelectionEvidence,
} from "../services/shipment-policy";
import { emptyState, saveState, loadState } from "../services/storage";
import { timelineLatestEventAt, timelineLatestTrackAt } from "../services/status";
import { parseAccountSyncResponse } from "../services/account-parser";
import { runShipmentRefreshForTesting } from "../services/sync";
import { readDiagnostics, setDiagnosticsEnabled } from "../services/logger";

// Reproduce the supplied build 94 event clocks/counts with synthetic identities and nodes.
const EVENT = 1789085861000;
const OLD_H5_EVENT = 1789056101000;
const NOW = EVENT + 12 * 3600000;
const WAYBILL = "JD000000000001";
const PHONE = "13800000000";
const providerTime = (at: number) => new Date(at + 8 * 3600000).toISOString().slice(0, 19).replace("T", " ");
function pack(provider: string, latestAt: number, count: number, pickup = true): TimelinePackage {
  const account = provider === "v5_list" || provider === "v5_query";
  return {
    provider, waybill: WAYBILL, courierCode: "JD", companyName: "Synthetic carrier",
    semantic: account ? "DELIVERY" : "UNKNOWN", structuredStatus: account,
    statusEventAtMs: account ? latestAt || null : null, complete: provider.endsWith("_h5"),
    latestTimeText: latestAt ? String(latestAt) : "", latestDetail: count ? "Synthetic latest event" : "",
    successAtMs: NOW,
    tracks: Array.from({ length: count }, (_, index) => ({
      timeMs: latestAt - index * 60000, timeText: String(latestAt - index * 60000),
      detail: `Synthetic ${provider} event ${index}`, statusCode: pickup && index === count - 1 ? "PICKED" : "",
      raw: {},
    })),
  };
}
function row(source: TimelinePackage, manuals: TimelinePackage[], preferred: string): Shipment {
  return {
    identity: { id: `interface5:account:${WAYBILL}`, sourceId: WAYBILL, bindingSource: "interface5",
      sourceOwner: "interface5", sourceProvider: "JingDong", manuallyAdded: false,
      courierCode: "JD", companyName: "Synthetic carrier", phone: PHONE, phoneTail: "0000", createdAtMs: NOW },
    sourceTimeline: source, timeline: source, manualTimelines: manuals,
    accountRecord: { waybill: WAYBILL, companyCode: "JD", name: "Synthetic carrier", provider: "JingDong",
      stateNumber: 105, updateTime: String(EVENT), phone: PHONE, channel: "" },
    detailSelection: { provider: preferred, selectedAtMs: NOW - 60000 }, updatedAtMs: NOW,
  };
}
function reloaded(value: Shipment): Shipment {
  memory.clear();
  saveState({ ...emptyState(), shipments: [value], bindings: [
    { source: "interface5", phone: PHONE, boundAtMs: NOW - 86400000 },
  ] }, NOW);
  return loadState(NOW).shipments[0];
}
function assertHistory(value: Shipment, expected: TimelinePackage) {
  for (const select of [selectShipmentTimeline, selectShipmentDetailTimeline]) {
    const result = select(value);
    assert.equal(result.provider, expected.provider);
    assert.deepEqual(result.tracks, expected.tracks, "history is one whole source package");
  }
}

test("an unprojected order's query history replaces its equal-time list summary", () => {
  const orderId = "3610000000000001";
  const source = { ...pack("v5_list", EVENT, 1, false), waybill: orderId,
    semantic: "ORDERED" as const, structuredStatus: false, latestDetail: "已下单" };
  const query = { ...pack("v5_query", EVENT, 3, false), waybill: orderId,
    semantic: "ORDERED" as const, structuredStatus: false };
  const value = row(source, [query], "v5_list");
  value.identity = { ...value.identity, sourceId: orderId, accountOrder: true,
    orderId, projectedWaybill: "" };
  for (const current of [value, reloaded(value)]) {
    assert.equal(shipmentDetailCandidateEvidence(current, source).gateReason, "source_summary_only");
    assert.equal(shipmentDetailCandidateEvidence(current, query).candidateEligible, true);
    assertHistory(current, query);
    assert.equal(shipmentSelectionEvidence(current).historyProvider, "v5_query");
    assert.equal(shipmentSelectionEvidence(current).selectionReason, "only_eligible_history");
    assert.equal(selectShipmentTimeline(current).semantic, "ORDERED");
    assert.equal(selectShipmentTimeline(current).statusEventAtMs, EVENT);
    assert.equal(selectShipmentTimeline(current).latestDetail, source.latestDetail);
    assert.equal(unprojectedAccountOrder(current), true, "query history cannot establish a real waybill");
    assert.equal(shipmentDetailIncompleteReason(current), "missing_pickup");
  }
});

test("unprojected order history cannot admit a mismatched query or a carrier package", () => {
  const orderId = "3610000000000001";
  const source = { ...pack("v5_list", EVENT, 1, false), waybill: orderId,
    semantic: "ORDERED" as const, structuredStatus: false, latestDetail: "已下单" };
  const query = pack("v5_query", EVENT, 3, false);
  const carrier = { ...pack("k100_h5", EVENT, 12), waybill: orderId };
  const value = row(source, [query, carrier], "k100_h5");
  value.identity = { ...value.identity, sourceId: orderId, accountOrder: true,
    orderId, projectedWaybill: "" };
  assertHistory(value, source);
  assert.equal(shipmentDetailCandidateEvidence(value, query).gateReason, "waybill_mismatch");
  assert.equal(shipmentDetailCandidateEvidence(value, carrier).candidateEligible, false);
});

test("a JingDong list increment advances the existing account query without losing its history", () => {
  const query = pack("v5_query", OLD_H5_EVENT, 19);
  const h5 = pack("jd_h5", OLD_H5_EVENT, 18, false);
  const previous = row(pack("v5_list", OLD_H5_EVENT, 1, false), [query, h5], "v5_query");
  const incoming = row(pack("v5_list", EVENT, 1, false), [], "");
  previous.sourceTimeline!.provider = incoming.sourceTimeline!.provider = "interface5";
  delete incoming.detailSelection;
  const merged = applyAccountShipment(previous, incoming, NOW);
  for (const current of [merged, reloaded(merged)]) {
    const account = current.manualTimelines!.find(value => value.provider === "v5_query")!;
    assert.equal(account.tracks.length, 20);
    assert.deepEqual(account.tracks.slice(1), query.tracks);
    assert.deepEqual(account.tracks[0], incoming.sourceTimeline!.tracks[0]);
    assert.equal(current.sourceTimeline!.tracks.length, 1, "the raw list snapshot stays separate");
    assert.deepEqual(current.manualTimelines!.find(value => value.provider === "jd_h5"), h5);
    assertHistory(current, account);
    assert.equal(selectShipmentTimeline(current).statusEventAtMs, EVENT);
    assert.equal(shipmentDetailComplete(current), true);
  }
  const repeated = applyAccountShipment(merged, incoming, NOW + 1);
  assert.equal(repeated.manualTimelines!.find(value => value.provider === "v5_query")!.tracks.length, 20);
});

test("a lone list summary cannot replace previously loaded H5 history after reload", () => {
  const h5 = pack("jd_h5", OLD_H5_EVENT, 11);
  const previous = row(pack("v5_list", OLD_H5_EVENT, 1, false), [h5], "jd_h5");
  const incoming = row(pack("v5_list", EVENT, 1, false), [], "");
  previous.sourceTimeline!.provider = incoming.sourceTimeline!.provider = "interface5";
  delete incoming.detailSelection;
  const merged = applyAccountShipment(previous, incoming, NOW);
  for (const current of [merged, reloaded(merged), reloaded({ ...merged, detailSelection: { provider: "v5_list", selectedAtMs: NOW } })]) {
    assertHistory(current, h5);
    assert.equal(selectShipmentTimeline(current).statusEventAtMs, EVENT);
    assert.equal(shipmentDetailIncompleteReason(current), "time_mismatch");
    assert.equal(needsDetailEntryQuery(current), true);
  }
});

test("list increments cannot enter another waybill's query or a Cainiao query", () => {
  for (const provider of ["JingDong", "CaiNiao"]) {
    const query = pack("v5_query", OLD_H5_EVENT, 9);
    if (provider === "JingDong") query.waybill = "JD000000000002";
    const previous = row(pack("v5_list", OLD_H5_EVENT, 1, false), [query], "v5_query");
    const incoming = row(pack("v5_list", EVENT, 1, false), [], "");
    previous.sourceTimeline!.provider = incoming.sourceTimeline!.provider = "interface5";
    previous.identity.sourceProvider = incoming.identity.sourceProvider = provider;
    const merged = applyAccountShipment(previous, incoming, NOW);
    assert.deepEqual(merged.manualTimelines!.find(value => value.provider === "v5_query"), query);
    if (provider === "JingDong") assertHistory(merged, incoming.sourceTimeline!);
  }
});

test("JD query extension uses accepted list evidence, never a rejected stale snapshot", () => {
  const query = pack("v5_query", OLD_H5_EVENT, 9);
  const previous = row({ ...pack("v5_list", EVENT, 1, false), provider: "interface5" }, [query], "v5_query");
  const stale = row({ ...pack("v5_list", EVENT - 60000, 1, false), provider: "interface5" }, [], "");
  const merged = applyAccountShipment(previous, stale, NOW);
  const extended = merged.manualTimelines!.find(value => value.provider === "v5_query")!;
  assert.equal(extended.tracks.length, 10);
  assert.deepEqual(extended.tracks[0], previous.sourceTimeline!.tracks[0]);
  assert.deepEqual(extended.tracks.slice(1), query.tracks);
  assert.equal(extended.tracks.some(track => track.timeMs === EVENT - 60000), false);
});

test("account display fields cannot make older H5 history complete", () => {
  const h5 = pack("jd_h5", OLD_H5_EVENT, 8);
  const value = row(pack("v5_list", EVENT, 6, false), [h5], "jd_h5");
  for (const current of [value, reloaded(value)]) {
    const displayed = selectShipmentDetailTimeline(current);
    assert.equal(displayed.semantic, "DELIVERY");
    assert.equal(displayed.statusEventAtMs, EVENT);
    assert.equal(timelineLatestEventAt(displayed), EVENT, "display clock still belongs to the account");
    assert.equal(shipmentDetailComplete(current), false, "the actual tracks are eight hours older");
    assert.equal(needsDetailEntryQuery(current), true, "old history must not suppress the entry query");
  }
});

for (const pickup of [true, false]) {
  test(`equal-current feed/query cannot leave an older H5 selected (query pickup=${pickup})`, () => {
    const query = pack("v5_query", EVENT, 18, pickup);
    const value = row(pack("v5_list", EVENT, 6, false), [pack("jd_h5", OLD_H5_EVENT, 8), query], "jd_h5");
    for (const current of [value, reloaded(value)]) {
      assertHistory(current, query);
      assert.equal(shipmentDetailComplete(current), pickup, "freshness never invents pickup evidence");
    }
  });
}

test("Cainiao query newer than an empty feed does not preempt equal-time complete v4 history", () => {
  const v4 = { ...pack("v4_query", EVENT, 6), semantic: "DELIVERY" as const, structuredStatus: true,
    statusEventAtMs: EVENT };
  const query = pack("v5_query", EVENT, 3, false);
  const value = row(pack("v5_list", 0, 0), [pack("cn_h5", EVENT, 4, false), v4, query], "v5_query");
  value.identity.sourceProvider = "CaiNiao";
  value.cainiaoH5FallbackActivatedAtMs = NOW;
  for (const current of [value, reloaded(value)]) {
    assertHistory(current, v4);
    assert.equal(shipmentDetailComplete(current), true);
    assert.equal(selectShipmentTimeline(current).statusEventAtMs, EVENT);
  }
});

test("same-time complete packets prefer the larger account query over the previous K100 selection", () => {
  const k100 = pack("k100_h5", EVENT, 7);
  const query = pack("v5_query", EVENT, 15);
  const value = row(pack("v5_list", EVENT, 5, false), [pack("jd_h5", OLD_H5_EVENT, 4, false),
    k100, query], "k100_h5");
  assertHistory(value, query);
  assertHistory(reloaded(value), query);
  assert.equal(shipmentDetailComplete(value), true);
});

test("build 97's complete JD H5 survives the observed two-second feed difference", () => {
  const feedAt = 1789094018000;
  const feed = { ...pack("v5_list", feedAt, 7, false), semantic: "COMPLETED" as const };
  const query = { ...pack("v5_query", feedAt, 24), semantic: "COMPLETED" as const,
    waybill: "3610000000000001" };
  const h5 = pack("jd_h5", feedAt - 2000, 18);
  const value = row(feed, [query, h5], "v5_list");
  value.identity = { ...value.identity, id: `interface5:account:${query.waybill}`,
    sourceId: query.waybill, accountOrder: true, orderId: query.waybill,
    projectedWaybill: WAYBILL };
  for (const current of [value, reloaded(value)]) {
    assert.equal(unprojectedAccountOrder(current), false);
    const evidence = shipmentDetailCandidateEvidence(current, h5);
    assert.equal(evidence.waybillMatches, true);
    assert.equal(evidence.foreignPackage, false);
    assert.equal(evidence.hasPickup, true);
    assert.equal(evidence.detailComplete, true);
    assertHistory(current, h5);
    const selected = selectShipmentDetailTimeline(current);
    assert.equal(shipmentDetailIncompleteReason(current), null);
    assert.equal(selected.semantic, "COMPLETED");
    assert.equal(selected.statusEventAtMs, feedAt, "trusted status remains account-owned");
    assert.equal(timelineLatestEventAt(selected), feedAt, "the account keeps the displayed event clock");
    assert.equal(timelineLatestTrackAt(selected), feedAt - 2000, "H5 keeps its own node clock");
    assert.equal(needsDetailEntryQuery(current), false);
  }
  assertHistory({ ...value, manualTimelines: [query] }, feed);
});

for (const [offset, pickup, h5Wins] of [[-1800000, true, true], [-1800001, true, false], [-2000, false, false]] as const) {
  test(`account freshness preserves only complete competing history (offset=${offset}, pickup=${pickup})`, () => {
    const feed = pack("v5_list", EVENT, 7, false);
    const h5 = pack("jd_h5", EVENT + offset, 18, pickup);
    const value = row(feed, [h5], "v5_list");
    assertHistory(value, h5Wins ? h5 : feed);
    assert.equal(shipmentDetailComplete(value), h5Wins);
  });
}

test("query status time cannot certify its older accumulated tracks", () => {
  const query = { ...pack("v5_query", OLD_H5_EVENT, 18), statusEventAtMs: EVENT, latestTimeText: String(EVENT) };
  const value = row(pack("v5_list", 0, 0), [query], "v5_query");
  assertHistory(value, query);
  assert.equal(shipmentDetailIncompleteReason(value), "time_mismatch");
});

test("a newer partial account history can replace an older complete feed", () => {
  const query = pack("v5_query", EVENT, 3, false);
  const value = row(pack("v5_list", OLD_H5_EVENT, 6), [query], "v5_list");
  assertHistory(value, query);
  assert.equal(shipmentDetailIncompleteReason(value), "missing_pickup");
});

test("ranking and final completeness limit history lag, not newer history", () => {
  // User decision 2026-09-13: thirty minutes bounds only the older side of the account clock.
  for (const [offset, complete] of [[-1800000, true], [-1800001, false], [1800000, true],
    [1800001, true], [7200000, true]] as const) {
    const h5 = pack("jd_h5", EVENT + offset, 8);
    const value = row(pack("v5_list", EVENT, 0), [h5], "jd_h5");
    assert.equal(rankShipmentDetailCandidates(value)?.provider, "jd_h5");
    assert.equal(shipmentDetailComplete(value), complete, `track offset ${offset}`);
    assert.equal(shipmentDetailIncompleteReason(value), complete ? null : "time_mismatch");
    assert.equal(shipmentDetailCandidateEvidence(value, h5).detailComplete, complete);
  }
});

test("newer history still needs pickup and must not contradict the account status", () => {
  for (const [pickup, statusCode, expected] of [
    [false, "", "missing_pickup"], [true, "TRANSIT", "status_mismatch"],
  ] as const) {
    const h5 = pack("jd_h5", EVENT + 7200000, 8, pickup);
    h5.tracks[0].statusCode = statusCode;
    const value = row(pack("v5_list", EVENT, 0), [h5], "jd_h5");
    assert.equal(shipmentDetailIncompleteReason(value), expected);
    assert.equal(shipmentDetailCandidateEvidence(value, h5).detailComplete, false);
    assert.equal(selectShipmentTimeline(value).semantic, "DELIVERY");
    assert.equal(selectShipmentTimeline(value).statusEventAtMs, EVENT);
  }
});

test("the actual detail entry repairs old H5 history with one account query", async () => {
  const realNow = Date.now;
  Date.now = () => NOW;
  try {
    const value = reloaded(row(pack("v5_list", EVENT, 0), [pack("jd_h5", OLD_H5_EVENT, 8)], "jd_h5"));
    let calls = 0;
    setDiagnosticsEnabled(true);
    const result = await runShipmentRefreshForTesting(value.identity.id, { isCurrent: () => true },
      { trigger: "detail_open" }, {
        refreshAccountParcel: async () => {
          calls++;
          return parseAccountSyncResponse("interface5", { code: 0, data: { expressList: [{
            mailNo: WAYBILL, cpCode: "JD", name: "Synthetic carrier", provider: "JingDong", stateNum: 105,
            phone: PHONE, logisticsUpdateTime: providerTime(EVENT), lastLogisticDetail: "Synthetic new history",
            details: pack("v5_query", EVENT, 18).tracks.map((track, index) => ({
              time: providerTime(track.timeMs!), desc: track.detail, statusCode: index === 17 ? 103 : 105,
            })),
          }] } })[0];
        },
        queryManualForSource: async () => { assert.fail("entry does not add v6 or manual fallback"); },
        projectAccountOrderWithCarrier: async () => { assert.fail("the real waybill is already known"); },
        refreshWebTimeline: async () => { assert.fail("entry does not start another H5"); },
      });
    assert.equal(calls, 1);
    assert.equal(selectShipmentDetailTimeline(result.shipment).provider, "v5_query");
    assert.equal(selectShipmentDetailTimeline(result.shipment).tracks.length, 18);
    assert.equal(shipmentDetailComplete(result.shipment), true);
    const cached = loadState(NOW).shipments[0];
    assert.equal(selectShipmentDetailTimeline(cached).provider, "v5_query");
    assert.equal(cached.sourceTimeline!.tracks.length, 0);
    // D4 (owner 2026-11-21 「开始并入终态，卡住另记（推荐）」): the stage writes no start line. Its end line keeps the
    // start's reason for running (the old H5 history's time mismatch) beside its own result, the repaired history.
    assert.equal(readDiagnostics().some(entry => entry.event === "detail.refresh.stage_started"), false);
    const endEntry = readDiagnostics().find(entry => entry.event === "detail.refresh.stage_succeeded" &&
      entry.details.stage === "v5_query")!;
    const end = endEntry.details;
    // D6 (owner 2026-11-21 「改成相对量（推荐）」): the times read as their ages at the line's time.
    const lineAt = Date.parse(endEntry.at);
    assert.equal(end.latestEventAgeMs, lineAt - EVENT);
    assert.equal(end.statusEventAgeMs, lineAt - EVENT);
    assert.equal(end.latestTrackAgeMs, lineAt - EVENT, "the end line reports the repaired history, not the old H5 tracks");
    assert.equal(end.incompleteReason, "time_mismatch", "the start's reason for the query is kept on its end line");
    assert.equal(typeof end.budgetMs, "number");
  } finally { setDiagnosticsEnabled(false); Date.now = realNow; }
});

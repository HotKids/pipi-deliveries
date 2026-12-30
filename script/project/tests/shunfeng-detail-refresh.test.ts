import assert from "node:assert/strict";
import type { Shipment, TimelinePackage } from "../models";
import { memory, NOW } from "./state-storage-mock";
import { emptyState, loadState, saveState, setShipmentNote } from "../services/storage";
import { readDiagnostics, setDiagnosticsEnabled } from "../services/logger";
import { runShipmentRefreshForTesting } from "../services/sync";
import { selectShipmentDetailTimeline, selectShipmentTimeline, shipmentDetailCandidateEvidence, shipmentDetailComplete, shipmentSelectionEvidence,
  shouldScheduleManualRefresh } from "../services/shipment-policy";
import { webTimelineFromExtraction } from "../services/web-timeline";
import { shipmentDiagnosticDetails } from "../services/sync/shared";
import { k100DiagnosticDetails } from "../services/row-diagnostics";

import { shouldRefreshShipment } from "../services/status";

const waybill = "SF123456789012";
const oldAt = NOW - 24 * 60 * 60_000;
function pack(provider: string, count: number, newestAt: number, pickup: boolean): TimelinePackage {
  return { provider, waybill, courierCode: "SF", companyName: "顺丰速运", semantic: "TRANSIT",
    structuredStatus: true, statusEventAtMs: newestAt, complete: provider === "cn_h5",
    latestTimeText: String(newestAt), latestDetail: "Parcel in transit", successAtMs: NOW,
    tracks: Array.from({ length: count }, (_, index) => ({ timeMs: newestAt - index * 60_000,
      timeText: String(newestAt - index * 60_000),
      detail: pickup && index === count - 1 ? "顺丰速运 已收取快件" : `Parcel passed facility ${index}`,
      statusCode: index === 0 ? "TRANSIT" : "", raw: {} })),
  };
}
function seed(sourceProvider = "ShunFeng", completed = false) {
  const source = pack("interface5", 1, oldAt, false);
  const query = pack("v5_query", 5, oldAt, true);
  const h5 = pack("cn_h5", 2, oldAt, true);
  if (completed) for (const value of [source, query, h5]) {
    value.semantic = "COMPLETED";
    value.tracks[0].statusCode = "COMPLETED";
  }
  const row: Shipment = { identity: { id: `interface5:account:${waybill}`, sourceId: waybill,
    bindingSource: "interface5", sourceOwner: "interface5:parcel", sourceProvider,
    courierCode: "SF", rawCourierCode: "SF", companyName: "顺丰速运", phone: "13800001234",
    phoneTail: "1234", manuallyAdded: false, createdAtMs: oldAt - 24 * 60 * 60_000 },
    timeline: source, sourceTimeline: source, manualTimelines: [query, h5], updatedAtMs: NOW,
    detailSelection: { provider: "v5_query", selectedAtMs: oldAt },
    accountRecord: { waybill, companyCode: "SF", provider: sourceProvider, phone: "13800001234", stateNumber: 2 },
  };
  return saveState({ ...emptyState(), shipments: [row], bindings: [
    { source: "interface5", phone: "13800001234", boundAtMs: oldAt },
  ] }, NOW).shipments[0]!;
}
const actualNow = Date.now;
Date.now = () => NOW;
try {
  {
    memory.clear();
    const original = seed();
    const at = NOW - 5 * 60 * 60_000;
    const time = (value: number) => new Date(value + 8 * 3600_000).toISOString().slice(0, 19).replace("T", " ");
    const online = { ...pack("v6_query", 10, at, true), complete: true, latestTimeText: time(at) };
    const k100 = webTimelineFromExtraction({
      kuaidi100: { waybill, com: "shunfeng", state: 5 },
      tracks: pack("k100_h5", 23, at, true).tracks.map((node, i) => ({
        timeText: time(node.timeMs!), detail: i ? node.detail : "Synthetic dispatch",
      })),
    }, online, NOW)!;
    assert.equal(k100.normalizedStatus?.code, "5");
    const base = { ...original, timeline: online, manualTimelines: [online],
      detailSelection: { provider: "v6_query", selectedAtMs: at } };
    const verify = (value: Shipment) => {
      for (const selected of [selectShipmentTimeline(value), selectShipmentDetailTimeline(value)]) {
        assert.equal(selected.provider, "k100_h5");
        assert.equal(selected.semantic, "DELIVERY");
        assert.equal(selected.normalizedStatus?.code, "5");
        assert.equal(selected.statusEventAtMs, at);
        assert.equal(selected.latestDetail, k100.latestDetail);
        assert.equal(selected.latestTimeText, k100.latestTimeText);
        assert.deepEqual(selected.tracks, k100.tracks);
      }
      const evidence = shipmentSelectionEvidence(value);
      assert.equal(evidence.selectionReason, "status_progress");
      assert.equal(evidence.statusProvider, "k100_h5");
      assert.equal(evidence.headlineProvider, "k100_h5");
      assert.equal(evidence.historyProvider, "k100_h5");
    };
    const cached = { ...base, manualTimelines: [online, k100] };
    assert.deepEqual(k100DiagnosticDetails(cached, cached.timeline), {
      k100State: "5", k100StatusSemantic: "DELIVERY", k100Selected: false,
    });
    verify(cached);
    saveState({ ...loadState(NOW), shipments: [base] }, NOW);
    setDiagnosticsEnabled(true);
    const result = await runShipmentRefreshForTesting(original.identity.id,
      { isCurrent: () => true, deadlineAtMs: NOW + 30_000 },
      { trigger: "detail_pull", forceManualRefresh: true, includeKdniaoFallback: true }, {
        refreshWebTimeline: async () => ({ ...base, timeline: k100, sourceTimeline: null, manualTimelines: [k100] }),
        queryManualForSource: async () => { assert.fail("K100 already returned the full carrier packet"); },
      });
    verify(result.shipment);
    const reopened = loadState(NOW).shipments[0]!;
    verify(reopened);
    assert.equal(reopened.timeline.semantic, "DELIVERY");
    assert.equal(reopened.detailSelection?.provider, "k100_h5");
    const details = shipmentDiagnosticDetails(reopened, "k100_h5");
    assert.equal(details.k100State, "5");
    assert.equal(details.k100StatusSemantic, "DELIVERY");
    assert.equal(details.k100Selected, true);
    assert.ok(readDiagnostics().some(line => line.details.selectionScope === "query_response" &&
      line.details.k100State === "5" && line.details.k100Selected === undefined));
  }
  for (const response of ["new-kdniao", "no-result"] as const) {
    memory.clear();
    const original = seed();
    assert.equal(selectShipmentDetailTimeline(original).provider, "v5_query");
    assert.equal(selectShipmentDetailTimeline(original).tracks.length, 5);
    const calls: string[] = [];
    const fresh = pack("kdniao", 18, NOW - 60_000, true);
    const result = await runShipmentRefreshForTesting(original.identity.id,
      { isCurrent: () => true, deadlineAtMs: NOW + 30_000 },
      { trigger: "detail_pull", forceManualRefresh: true, includeKdniaoFallback: true }, {
        refreshAccountParcel: async () => { calls.push("account"); return null; },
        refreshWebTimeline: async () => { calls.push("h5"); return null; },
        queryManualForSource: async (input) => {
          assert.ok(input.fallbackOnly, "SF pull must not call Online");
          calls.push("kdniao");
          return { shipment: response === "new-kdniao" ? { ...original, timeline: fresh,
            sourceTimeline: null, manualTimelines: [fresh] } : null, pending: null, routeUrl: "" };
        },
      });
    assert.deepEqual(calls, ["h5", "kdniao"],
      "only accumulated manual pickup can stop SF supplementation; coarse source history cannot");
    assert.equal(shipmentDetailComplete(original), false);
    if (response === "new-kdniao") {
      assert.equal(result.refreshed, true);
      assert.equal(selectShipmentDetailTimeline(result.shipment).provider, "kdniao",
        "a newer complete KDNiao package must replace history aligned only with the stale SF feed");
      assert.deepEqual(selectShipmentDetailTimeline(loadState(NOW).shipments[0]!).tracks, fresh.tracks,
        "the selected result survives reloading as one provider package, without feed or query nodes");
      assert.equal(loadState(NOW).shipments[0]!.manualTimelines?.find(pack => pack.provider === "kdniao")?.tracks.length, 18,
        "a refreshed KDNiao result must enter its own durable cache");
    } else {
      assert.equal(result.querySucceeded, false);
      assert.deepEqual(selectShipmentDetailTimeline(result.shipment).tracks, selectShipmentDetailTimeline(original).tracks);
    }
  }
  memory.clear();
  const original = seed();
  const withCandidate = (candidate: TimelinePackage, row: Shipment = original): Shipment => ({
    ...row, manualTimelines: [...(row.manualTimelines || []), candidate],
  });
  for (const delta of [30 * 60_000, 30 * 60_000 + 1]) {
    const candidate = pack("v6_query", 6, oldAt + delta, true);
    const preferredManual = { ...withCandidate(pack("k100_h5", 5, oldAt, true)),
      detailSelection: { provider: "k100_h5", selectedAtMs: oldAt } };
    const competing = withCandidate(candidate, preferredManual);
    const previous = competing.manualTimelines!.find(value => value.provider === "k100_h5")!;
    assert.equal(shipmentDetailCandidateEvidence(competing, previous).detailComplete, delta === 30 * 60_000,
      "the thirty-minute completeness tolerance remains inclusive");
    assert.equal(selectShipmentDetailTimeline(competing).provider, "v6_query",
      "a newer structured packet wins even inside the completeness tolerance");
  }
  const failedWithManual = { ...withCandidate(pack("v6_query", 2, NOW - 60_000, false)),
    detailSelection: { provider: "v5_query", selectedAtMs: NOW, reason: "sf_refresh_failed" as const } };
  assert.equal(selectShipmentDetailTimeline(failedWithManual).provider, "v6_query",
    "legacy failure selections cannot replace an eligible partial manual cache");
  const fresh = pack("v6_query", 18, NOW - 60_000, true);
  const lackingPickup = pack("v6_query", 18, NOW - 60_000, false);
  assert.equal(selectShipmentDetailTimeline(withCandidate(lackingPickup)).provider, "v6_query",
    "a usable partial manual package replaces coarse SF fallback without claiming completeness");
  for (const ineligible of [pack("v2_query", 30, NOW + 24 * 60 * 60_000, true),
    { ...pack("v4_query", 0, NOW + 24 * 60 * 60_000, true), complete: true }]) {
    assert.equal(selectShipmentDetailTimeline(withCandidate(ineligible, withCandidate(fresh))).provider, "v6_query",
      "ineligible providers and packages without timed nodes cannot move the SF reference");
  }
  const terminal = seed("ShunFeng", true);
  const terminalWithNewerHistory = withCandidate(fresh, terminal);
  assert.equal(selectShipmentDetailTimeline(terminalWithNewerHistory).semantic, "COMPLETED");
  assert.equal(shouldRefreshShipment(terminalWithNewerHistory, NOW), false);
  assert.equal(shouldScheduleManualRefresh(terminalWithNewerHistory, NOW), false,
    "a newer candidate cannot reopen a trusted completed shipment for scheduled refresh");
  for (const provider of ["JingDong", "CaiNiao"]) {
    const other = seed(provider);
    const candidate = withCandidate(fresh, other);
    const selected = selectShipmentDetailTimeline(candidate);
    if (provider === "CaiNiao") {
      assert.equal(shipmentDetailCandidateEvidence(candidate, fresh).gateReason, "cainiao_h5_required");
      assert.equal(selected.provider, "v5_query", "the unactivated manual fallback remains ineligible");
    } else {
      assert.equal(selected.provider, fresh.provider, "ordinary automatic shipments adopt the newer packet");
      assert.deepEqual(selected.tracks, fresh.tracks);
    }
  }
  for (const [provider, completed] of [["ShunFeng", true], ["JingDong", false], ["CaiNiao", false]] as const) {
    memory.clear();
    const original = seed(provider, completed);
    assert.equal(shipmentDetailComplete(original), true);
    const result = await runShipmentRefreshForTesting(original.identity.id,
      { isCurrent: () => true, deadlineAtMs: NOW + 30_000 },
      { trigger: "detail_pull", forceManualRefresh: true, includeKdniaoFallback: true }, {
        refreshAccountParcel: async () => { assert.fail("unchanged complete-source gate"); },
        queryManualForSource: async () => { assert.fail("unchanged complete-source gate"); },
      });
    assert.equal(result.refreshed, false);
  }
  for (const scheduleFails of [false, true]) {
    memory.clear();
    const original = seed();
    setDiagnosticsEnabled(true);
    let scheduled = 0;
    let revisionBeforeAck = 0;
    Object.assign(globalThis, {
      Script: { directory: "/synthetic", name: "synthetic", createRunSingleURLScheme: () => "synthetic:detail" },
      Widget: { reloadAll() {} },
      Notification: { async schedule() {
        scheduled++;
        // Simulate a user edit while the notification host is completing its work.
        revisionBeforeAck = setShipmentNote(original, "Edited during finalization", NOW).revision;
        if (scheduleFails) throw new Error("synthetic notification failure");
      } },
    });
    Object.assign(Data, { fromFile: () => null });
    const fresh = pack("k100_h5", 21, NOW - 60_000, true);
    fresh.semantic = "DELIVERY";
    fresh.complete = true;
    fresh.latestDetail = "Parcel is out for delivery";
    fresh.tracks[0].statusCode = "DELIVERY";
    const result = await runShipmentRefreshForTesting(original.identity.id,
      { isCurrent: () => true, deadlineAtMs: NOW + 30_000 },
      { trigger: "detail_pull", forceManualRefresh: true, includeKdniaoFallback: true }, {
        refreshAccountParcel: async () => { assert.fail("SF pull must not query the account"); },
        refreshWebTimeline: async () => ({ ...original, timeline: fresh,
          sourceTimeline: null, manualTimelines: [fresh] }),
        queryManualForSource: async () => { assert.fail("complete K100 history stops supplementation"); },
      });
    const durable = loadState(NOW);
    assert.equal(scheduled, 1, "the real notification drain must run after the detail commit");
    assert.ok(durable.revision > revisionBeforeAck, "notification acknowledgement or deferral was persisted");
    assert.equal(durable.pendingNotifications?.length || 0, scheduleFails ? 1 : 0);
    assert.deepEqual(result.state, durable,
      "detail return must include finalization commits and edits accepted during the host wait");
    assert.deepEqual(result.shipment, durable.shipments[0]);
    assert.equal(result.shipment.note, "Edited during finalization");
    assert.equal(result.shipment.timeline.tracks.length, 21);
    const committed = readDiagnostics().find(entry => entry.event === "detail.refresh.committed");
    assert.equal(committed?.details.resultRevision, durable.revision);
    assert.equal(committed?.details.revision, durable.revision);
  }
} finally { Date.now = actualNow; }

console.log("ShunFeng native detail refresh tests passed");

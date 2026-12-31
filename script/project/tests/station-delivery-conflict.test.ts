import assert from "node:assert/strict";
import { test } from "node:test";
import { memory } from "./state-storage-mock";
import { emptyState, loadState, saveState } from "../services/storage";
import type { Shipment, StatusSemantic, TimelinePackage } from "../models";
import {
  applyManualShipment, applySameSourceTimeline, selectShipmentDetailTimeline, selectShipmentTimeline,
  selectShipmentDetailPresentation,
  shipmentSelectionEvidence, signedRefreshFrozen,
} from "../services/shipment-policy";
import { mergeAccountShipmentPackage } from "../services/shipment-policy/account-merge";
import { buildWidgetSnapshot, shipmentPresentationStatus } from "../services/status";

const waybill = "YT0000000000091";
const at = Date.UTC(2026, 7, 10, 1, 10);
const now = at + 120_000;

function packet(provider: string, semantic: StatusSemantic, code: string, clock = at): TimelinePackage {
  const timeText = new Date(clock).toISOString();
  const detail = provider + " event";
  return {
    waybill, courierCode: "YTO", companyName: "YTO", provider, semantic, structuredStatus: true,
    statusEventAtMs: clock, latestTimeText: timeText, latestDetail: detail, successAtMs: now,
    normalizedStatus: { version: 1, scope: "SHIPMENT", semantic, code, text: semantic,
      priority: ["STA_DELIVERING", "CUSTOMS_CLEARANCE"].includes(code) ? 1 : 0, eventAtMs: clock, structured: true },
    tracks: [{ timeMs: clock, timeText, detail, statusCode: "", raw: {} }],
  };
}

function row(primary: TimelinePackage, ...others: TimelinePackage[]): Shipment {
  const manual = primary.provider !== "interface5";
  return {
    identity: { id: waybill, sourceId: waybill, sourceOwner: manual ? "manual" : "interface5:account",
      sourceProvider: manual ? "" : "YTO", manuallyAdded: manual, bindingSource: manual ? null : "interface5",
      courierCode: "YTO", companyName: "YTO", phoneTail: "", createdAtMs: at - 120_000 },
    timeline: primary, sourceTimeline: manual ? null : primary,
    manualTimelines: manual ? [primary, ...others] : others,
    detailSelection: { provider: primary.provider, selectedAtMs: now, waybill }, updatedAtMs: now,
  };
}

const station = packet("v4_query", "DELIVERY", "STA_DELIVERING");
const signed = packet("v6_query", "COMPLETED", "SIGN");
const transit = packet("interface5", "TRANSIT", "TRANSPORT");

test("automatic transit retains its headline and history at the same station clock", () => {
  const shipment = row(transit, station);
  const selected = selectShipmentTimeline(shipment);
  assert.equal(selected.normalizedStatus?.code, "STA_DELIVERING");
  assert.equal(shipmentSelectionEvidence(shipment).statusProvider, station.provider);
  assert.equal(selected.provider, transit.provider);
  assert.equal(selected.latestDetail, transit.latestDetail);
  assert.deepEqual(selected.tracks, transit.tracks);
  assert.equal(selectShipmentDetailTimeline(shipment).normalizedStatus?.code, "STA_DELIVERING");
  const displayed = { ...shipment, timeline: selected };
  assert.equal(shipmentPresentationStatus(displayed).text, "待上门");
  assert.equal(buildWidgetSnapshot([displayed], now).rows[0].statusLabel, "待上门");
});

test("a disputed manual signing yields its status without replacing history and cannot freeze", () => {
  const stored = row(signed, station);
  assert.equal(selectShipmentTimeline(stored).normalizedStatus?.code, "STA_DELIVERING");
  assert.equal(selectShipmentDetailTimeline(stored).provider, signed.provider);
  assert.deepEqual(selectShipmentDetailTimeline(stored).tracks, signed.tracks);
  assert.equal(signedRefreshFrozen(stored, now), false);
  assert.equal(selectShipmentTimeline({ ...stored, forcedCompletedAtMs: now }).semantic, "COMPLETED");
});

test("PDD pickup keeps the carrier scans and an aligned headline when Moto confirms station dispatch", () => {
  for (const lag of [0, 300_000, 300_001]) {
    const top = packet("kdniao", "WAITING_PICKUP", "AGENT_SIGN", at - lag);
    const scans = Array.from({ length: 8 }, (_, index) => ({
      ...packet("kdniao", "TRANSIT", "TRANSPORT", at - lag - (index + 1) * 60_000).tracks[0]!,
      detail: "Transit " + index,
    }));
    const pickup = { ...top, tracks: [...top.tracks, ...scans] };
    const imported = { ...row(pickup, station), pddImport: {
      ownerKey: "synthetic-owner", orderId: "synthetic-order", shippingId: "73000001",
    } };
    const selected = applyManualShipment(undefined, imported, now);
    const stale = lag > 300_000;
    for (const result of [selected.timeline, selectShipmentTimeline(selected), selectShipmentDetailTimeline(selected)]) {
      assert.equal(result.normalizedStatus?.code, station.normalizedStatus?.code);
      assert.equal(result.latestDetail, stale ? station.latestDetail : pickup.latestDetail);
      assert.deepEqual(result.tracks, pickup.tracks);
    }
    assert.deepEqual(selectShipmentDetailPresentation(selected).tracks, stale ? [...station.tracks, ...pickup.tracks] : pickup.tracks);
    const later = packet("kdniao", "WAITING_PICKUP", "AGENT_SIGN", at + 60_000);
    const next = applySameSourceTimeline(selected, later, now);
    assert.equal(selectShipmentTimeline(next).semantic, later.semantic);
    assert.ok(!selectShipmentDetailPresentation(next).tracks.some(node => node.detail === station.latestDetail));
  }
});

test("Cainiao web history is not prepended with the station scan", () => {
  const web = packet("cn_h5", "DELIVERY", "DELIVERING", at - 89 * 60_000);
  const selected = selectShipmentDetailPresentation(row(web, station));
  assert.equal(selected.normalizedStatus?.code, station.normalizedStatus?.code);
  assert.equal(selected.latestDetail, station.latestDetail);
  assert.deepEqual(selected.tracks, web.tracks);
});

for (const primary of ["interface5", "v6_query"]) {
  for (const provider of [primary, "v4_query"]) {
    test(`${primary} keeps the delivery packet over newer earlier stages from ${provider}`, () => {
      const delivery = packet(primary, "DELIVERY", "DELIVERING");
      for (const [stage, code] of [["TRANSIT", "TRANSPORT"], ["PICKED", "ACCEPT"], ["SHIPPED", "SHIPPED"],
        ["ORDERED", "ORDERED"]] as const) {
        memory.clear();
        const later = packet(provider, stage, code, at + 60_000);
        later.tracks.push(...packet(provider, "PICKED", "ACCEPT", at - 60_000).tracks);
        const current = row(delivery);
        const queried = provider === "interface5" ? current : applyManualShipment(current, row(later), now);
        const refreshed = provider === "interface5"
          ? mergeAccountShipmentPackage(current, row(later), now)
          : applySameSourceTimeline(current, later, now);
        saveState({ ...emptyState(), shipments: [refreshed] }, now);
        const reopened = loadState(now).shipments[0]!;
        for (const value of [queried.timeline, refreshed.timeline, reopened.timeline, selectShipmentTimeline(reopened), selectShipmentDetailTimeline(reopened)]) {
          assert.equal(value.semantic, "DELIVERY", stage);
          assert.equal(value.provider, primary);
          assert.equal(value.statusEventAtMs, delivery.statusEventAtMs);
          assert.deepEqual(value.tracks, delivery.tracks);
        }
      }
    });
  }


  test(`${primary} keeps the selected delivery packet on a later source refresh`, () => {
    const delivery = packet(station.provider, "DELIVERY", "DELIVERING");
    const earlier = packet(primary, "TRANSIT", "TRANSPORT", at - 60_000);
    const current = row(earlier, delivery);
    const displayed = { ...current, timeline: selectShipmentTimeline(current) };
    assert.equal(displayed.timeline.provider, delivery.provider);
    const later = packet(primary, "TRANSIT", "TRANSPORT", at + 60_000);
    later.tracks.push(...earlier.tracks);
    const updated = current.identity.manuallyAdded
      ? applyManualShipment(displayed, row(later), now)
      : mergeAccountShipmentPackage(displayed, row(later), now);
    assert.equal(updated.timeline.provider, delivery.provider);
    assert.deepEqual(selectShipmentDetailTimeline(updated).tracks, delivery.tracks);
  });

  test(`${primary} follows the confirmed station scan through a later ordinary delivery and reload`, () => {
    memory.clear();
    const nine = Date.UTC(2026, 7, 10, 1);
    const tenTwentyNine = nine + 89 * 60_000;
    const earlier = packet(primary, "DELIVERY", "DELIVERING", nine);
    const confirmed = packet(station.provider, "DELIVERY", "STA_DELIVERING", tenTwentyNine);
    const ordinary = packet(primary, "DELIVERY", "DELIVERING", tenTwentyNine + 60_000);
    ordinary.tracks.push(...earlier.tracks);
    const verify = (shipment: Shipment, history: TimelinePackage) => {
      const headline = history === earlier ? confirmed : history;
      for (const value of [selectShipmentTimeline(shipment), selectShipmentDetailTimeline(shipment)]) {
        assert.equal(value.provider, history.provider);
        assert.equal(value.normalizedStatus?.code, "STA_DELIVERING");
        assert.equal(value.statusEventAtMs, tenTwentyNine);
        assert.equal(value.latestTimeText, headline.latestTimeText);
        assert.equal(value.latestDetail, headline.latestDetail);
        assert.deepEqual(value.tracks, history.tracks);
      }
      assert.deepEqual(selectShipmentDetailPresentation(shipment).tracks, history === earlier
        ? [...confirmed.tracks, ...history.tracks] : history.tracks);
      const evidence = shipmentSelectionEvidence(shipment);
      assert.equal(evidence.historyProvider, history.provider);
      assert.equal(evidence.headlineProvider, headline.provider);
      assert.equal(evidence.statusProvider, confirmed.provider);
    };
    const current = row(earlier, confirmed);
    verify(current, earlier);
    const displayed = { ...current, timeline: selectShipmentTimeline(current) };
    const refreshedAt = tenTwentyNine + 2 * 60_000;
    const refreshed = current.identity.manuallyAdded
      ? applySameSourceTimeline(displayed, ordinary, refreshedAt)
      : mergeAccountShipmentPackage(displayed, row(ordinary), refreshedAt);
    verify(refreshed, ordinary);
    saveState({ ...emptyState(), shipments: [refreshed] }, refreshedAt);
    const reopened = loadState(refreshedAt).shipments[0]!;
    verify(reopened, ordinary);
    assert.equal(reopened.timeline.normalizedStatus?.code, "STA_DELIVERING");
    const signing = packet(primary, "COMPLETED", "SIGN", refreshedAt + 60_000);
    const final = current.identity.manuallyAdded
      ? applySameSourceTimeline(reopened, signing, refreshedAt + 60_000)
      : mergeAccountShipmentPackage(reopened, row(signing), refreshedAt + 60_000);
    assert.equal(selectShipmentTimeline(final).semantic, "COMPLETED");
    assert.equal(selectShipmentDetailTimeline(final).provider, signing.provider);
  });
}

test("updating a disputed manual signing accepts a later real signing from the same provider", () => {
  const updated = applyManualShipment(row(signed), row(station), now);
  assert.equal(updated.timeline.normalizedStatus?.code, "STA_DELIVERING");
  const later = packet(signed.provider, "COMPLETED", "SIGN", at + 60_000);
  const completed = applySameSourceTimeline(updated, later, now);
  assert.equal(completed.timeline.semantic, "COMPLETED");
  assert.equal(completed.timeline.statusEventAtMs, later.statusEventAtMs);
});

test("a disputed automatic signing can be corrected and later confirmed during account merge", () => {
  const early = packet(transit.provider, "COMPLETED", "SIGN");
  const updated = mergeAccountShipmentPackage(row(early), row(early, station), now);
  assert.equal(updated.timeline.normalizedStatus?.code, "STA_DELIVERING");
  const later = packet(early.provider, "COMPLETED", "SIGN", at + 60_000);
  const completed = mergeAccountShipmentPackage(updated, row(later), now);
  assert.equal(completed.timeline.semantic, "COMPLETED");
  assert.equal(completed.timeline.statusEventAtMs, later.statusEventAtMs);
});

test("require identical event timestamps and distinguish aliases from independent providers", () => {
  const lateScan = packet(station.provider, "DELIVERY", "STA_DELIVERING", at + 999);
  assert.equal(selectShipmentTimeline(row(signed, lateScan)).semantic, "COMPLETED");
  const alias = packet("meizu", "DELIVERY", "STA_DELIVERING");
  assert.equal(selectShipmentTimeline(row(signed, alias)).semantic, "COMPLETED");
  const later = packet("v2_query", "COMPLETED", "SIGN", at + 1);
  assert.equal(selectShipmentTimeline(row(station, signed, later)).statusEventAtMs, later.statusEventAtMs);
});

test("only a valid structured station status from a different source at the same event timestamp qualifies", () => {
  for (const other of [
    { ...station, waybill: "YT0000000000092" },
    { ...station, structuredStatus: false },
    { ...station, normalizedStatus: undefined },
    { ...station, normalizedStatus: { ...station.normalizedStatus!, scope: "ORDER" as const } },
    packet(station.provider, "DELIVERY", "DELIVERING"),
    packet(station.provider, "DELIVERY", "STA_DELIVERING", at - 1),
    packet(station.provider, "DELIVERY", "STA_DELIVERING", at + 1000),
  ]) assert.equal(selectShipmentTimeline(row(signed, other)).semantic, "COMPLETED");
  for (const clock of [0, now + 10 ** 12]) {
    assert.equal(selectShipmentTimeline(row(packet(signed.provider, "COMPLETED", "SIGN", clock),
      packet(station.provider, "DELIVERY", "STA_DELIVERING", clock))).semantic, "COMPLETED");
  }
  const clearance = packet(transit.provider, "TRANSIT", "CUSTOMS_CLEARANCE");
  assert.equal(selectShipmentTimeline(row(clearance, station)).normalizedStatus?.code, station.normalizedStatus?.code,
    "delivery progress precedes subtype priority from a different semantic");
  const pickup = packet(transit.provider, "WAITING_PICKUP", "AGENT_SIGN");
  assert.equal(selectShipmentTimeline(row(pickup, station)).normalizedStatus?.code, station.normalizedStatus?.code);
  for (const original of [
    packet(transit.provider, "CANCELLED", "CANCEL"),
    packet(transit.provider, "DANGER", "FAILED"),
  ]) assert.equal(selectShipmentTimeline(row(original, station)).semantic, original.semantic);
});

test("customs clearance wins ties, but newer transport advances as in Bot customs case 8j", () => {
  const clearance = packet("v6_query", "TRANSIT", "CUSTOMS_CLEARANCE");
  const transport = packet("k100_h5", "TRANSIT", "TRANSPORT");
  const later = packet("k100_h5", "TRANSIT", "TRANSPORT", at + 60_000);
  assert.equal(selectShipmentTimeline(row(transport, clearance)).provider, clearance.provider);
  assert.equal(selectShipmentTimeline(row(clearance, later)).provider, later.provider);
  assert.equal(selectShipmentTimeline(row(later, clearance)).provider, later.provider);
});

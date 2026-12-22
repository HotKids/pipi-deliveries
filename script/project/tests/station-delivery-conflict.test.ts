import assert from "node:assert/strict";
import { test } from "node:test";
import type { Shipment, StatusSemantic, TimelinePackage } from "../models";
import {
  applyManualShipment, applySameSourceTimeline, selectShipmentDetailTimeline, selectShipmentTimeline,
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

test("automatic transit adopts the station status without replacing the feed history", () => {
  const shipment = row(transit, station);
  const selected = selectShipmentTimeline(shipment);
  assert.equal(selected.normalizedStatus?.code, "STA_DELIVERING");
  assert.equal(shipmentSelectionEvidence(shipment).statusProvider, station.provider);
  assert.equal(selected.provider, transit.provider);
  assert.deepEqual(selected.tracks, transit.tracks);
  assert.equal(selectShipmentDetailTimeline(shipment).normalizedStatus?.code, "STA_DELIVERING");
  const displayed = { ...shipment, timeline: selected };
  assert.equal(shipmentPresentationStatus(displayed).text, "待上门");
  assert.equal(buildWidgetSnapshot([displayed], now).rows[0].statusLabel, "待上门");
});

test("the sticky manual signed packet keeps its own tracks but cannot freeze a disputed signing", () => {
  const stored = row(signed, station);
  assert.equal(selectShipmentTimeline(stored).normalizedStatus?.code, "STA_DELIVERING");
  assert.equal(selectShipmentDetailTimeline(stored).provider, signed.provider);
  assert.equal(signedRefreshFrozen(stored, now), false);
  assert.equal(selectShipmentTimeline({ ...stored, forcedCompletedAtMs: now }).semantic, "COMPLETED");
});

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
  for (const original of [
    packet(transit.provider, "TRANSIT", "CUSTOMS_CLEARANCE"),
    packet(transit.provider, "CANCELLED", "CANCEL"),
    packet(transit.provider, "WAITING_PICKUP", "AGENT_SIGN"),
    packet(transit.provider, "DANGER", "FAILED"),
  ]) assert.equal(selectShipmentTimeline(row(original, station)).semantic, original.semantic);
});

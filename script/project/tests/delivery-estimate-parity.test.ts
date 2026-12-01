import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  displayDeliveryEstimate,
  normalizeParcelDeliveryEstimate,
} from "../services/platform-parcel-data";

type EstimateParityCase = Readonly<{
  id: string;
  raw: string;
  observedDate: string;
  nowDate: string;
  expectedDynamic: string;
  expectedStatic: string;
}>;

const fixture = JSON.parse(
  readFileSync(new URL("../../../../tools/delivery_estimate_parity_cases.json", import.meta.url), "utf8"),
) as { schemaVersion: number; cases: readonly EstimateParityCase[] };

function chinaNoonMs(dateText: string): number {
  const parsed = Date.parse(`${dateText}T12:00:00+08:00`);
  assert.ok(Number.isFinite(parsed), `invalid fixture date: ${dateText}`);
  return parsed;
}

test("§6.1 + I10-7 + §6.11: displayDeliveryEstimate matches all 14 shared parity cases", () => {
  assert.equal(fixture.cases.length, 14);
  for (const entry of fixture.cases) {
    const observedAt = chinaNoonMs(entry.observedDate);
    const now = chinaNoonMs(entry.nowDate);
    assert.equal(
      displayDeliveryEstimate(entry.raw, observedAt, now),
      entry.expectedDynamic,
      `parity case ${entry.id} (${entry.raw})`,
    );
  }
});

test("I10-7 + §6.1: pure day-count / hour-count / business-day expressions return empty string and short relative range endpoints recompute cleanly", () => {
  for (const dateText of ["2026-11-28", "2026-12-31", "2027-02-01"]) {
    const t = chinaNoonMs(dateText);
    for (const nonDate of [
      "预计 3 天送达",
      "预计 2 小时内送达",
      "预计 1-2 日送达",
      "预计 2-3 日送达",
      "预计 1-3 个工作日内送达",
      "预计1-3个工作日内送达",
      "预计1-2个自然日送达",
    ]) {
      assert.equal(displayDeliveryEstimate(nonDate, t, t), "", `${nonDate} @ ${dateText}`);
      assert.equal(normalizeParcelDeliveryEstimate(nonDate, t), "", `normalize ${nonDate} @ ${dateText}`);
    }
  }

  const nov28 = chinaNoonMs("2026-11-28");
  const nov29 = chinaNoonMs("2026-11-29");
  assert.equal(
    displayDeliveryEstimate("预计今-明送达", nov28, nov29),
    "预计 11 月 28 日-今天送达",
  );
  // Stored estimate value remains raw while display formats CJK spacing
  assert.equal(
    normalizeParcelDeliveryEstimate("预计11月30日09:00-21:00送达", chinaNoonMs("2026-11-30")),
    "预计11月30日09:00-21:00送达",
  );
});

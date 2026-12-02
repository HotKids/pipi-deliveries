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
  readFileSync(new URL("./fixtures/delivery-estimate-parity.v1.json", import.meta.url), "utf8"),
) as { schemaVersion: number; cases: readonly EstimateParityCase[] };

function chinaNoonMs(dateText: string): number {
  const parsed = Date.parse(`${dateText}T12:00:00+08:00`);
  assert.ok(Number.isFinite(parsed), `invalid fixture date: ${dateText}`);
  return parsed;
}

test("§6.1 + I10-7 + §6.11 + B11-5 + B12-3 + I12-6 + M13-1 + I15-1 + I15-2 + §3 #6 + §3 #7 + N-4 + N-5 + N-20 + 4.9 + E-1 + E-2: displayDeliveryEstimate and normalizeParcelDeliveryEstimate match all 65 shared parity cases", () => {
  assert.equal(fixture.cases.length, 65);
  // I-9 architectural boundary: displayDeliveryEstimate() formats stored canonical 预计...送达[。]? values;
  // raw provider track prose with leading station context, multi-sentence 。/\n separators, or trailing
  // service/caveat suffixes after 送达 must first pass through normalizeParcelDeliveryEstimate(), and
  // returns "" if passed unextracted to displayDeliveryEstimate(). Assert both on every case with zero skips.
  const standaloneForecastRe = /^预计[^\r\n。；;]+送达。?$/u;
  for (const entry of fixture.cases) {
    const observedAt = chinaNoonMs(entry.observedDate);
    const now = chinaNoonMs(entry.nowDate);
    const normalized = normalizeParcelDeliveryEstimate(entry.raw, observedAt);
    assert.equal(
      normalized ? displayDeliveryEstimate(normalized, observedAt, now) : "",
      entry.expectedDynamic,
      `normalize+display parity case ${entry.id} (${entry.raw})`,
    );
    const expectedDirect = standaloneForecastRe.test(entry.raw) ? entry.expectedDynamic : "";
    assert.equal(
      displayDeliveryEstimate(entry.raw, observedAt, now),
      expectedDirect,
      `direct display parity case ${entry.id} (${entry.raw})`,
    );
  }
});

test("M13-1 + [L-2]: conditional post-comma or 未送达/未到达/未抵达 clauses are never extracted or rendered as delivery forecasts", () => {
  const nov30 = chinaNoonMs("2026-11-30");
  for (const conditional of [
    "预计3天送达，如12月1日前未送达请联系客服",
    "预计3天送达，如12月1日前未送达",
    "预计3天送达，若12月1日前未送达可申请赔付",
    "预计3天送达，若12月1日前送达算准时",
    "预计3天送达，超过12月1日送达包退",
    "预计3天送达，超过12月1日送达",
    "预计3天送达，超过预计12月1日送达包退",
    "预计3天送达，12月1日前未送达必赔",
    "预计3天送达，12月1日前未到达必赔",
    "预计3天送达，12月1日前未抵达必赔",
    "预计12月1日前未送达",
    "预计12月1日前未到达",
    "预计12月1日前未抵达",
    "预计明天到达，如12月1日前未送达请联系客服",
  ]) {
    assert.equal(normalizeParcelDeliveryEstimate(conditional, nov30), "", `normalize ${conditional}`);
    assert.equal(displayDeliveryEstimate(conditional, nov30, nov30), "", `display ${conditional}`);
  }
  assert.equal(
    normalizeParcelDeliveryEstimate("预计明天送达，如12月1日前未送达请联系客服", nov30),
    "预计明天送达",
    "a valid primary forecast before a conditional clause still extracts only the primary forecast",
  );
  assert.equal(
    normalizeParcelDeliveryEstimate("预计明天送达，12月1日前未到达必赔", nov30),
    "预计明天送达",
  );
});

test("[L-2]: comma-separated multi-预计 evaluates subsequent 预计...送达 when an earlier match is hidden and never joins two 预计 clauses as a compound", () => {
  const nov30 = chinaNoonMs("2026-11-30");
  assert.equal(
    normalizeParcelDeliveryEstimate("预计3天送达，预计12月1日送达", nov30),
    "预计12月1日送达",
  );
  assert.equal(
    displayDeliveryEstimate("预计3天送达，预计12月1日送达", nov30, nov30),
    "预计明天送达",
  );
  assert.equal(
    normalizeParcelDeliveryEstimate("商品运输中，预计2小时内送达，预计12月2日送达", nov30),
    "预计12月2日送达",
  );
  assert.equal(
    displayDeliveryEstimate("预计2小时内送达,预计12月2日送达", nov30, nov30),
    "预计后天送达",
  );
  // I15-1 (owner adopted): multiple dated 预计 clauses pick the LAST valid dated 预计
  assert.equal(
    normalizeParcelDeliveryEstimate("预计12月1日送达，预计12月2日送达", nov30),
    "预计12月2日送达",
  );
  assert.equal(
    displayDeliveryEstimate("预计12月1日送达，预计12月2日送达", nov30, nov30),
    "预计后天送达",
  );
  assert.equal(
    normalizeParcelDeliveryEstimate("预计 12 月 1 日送达，预计 12 月 2 日送达", nov30),
    "预计 12 月 2 日送达",
  );
  // I15-2 + §3 #7: Cross-comma dated forecast renders relative dates individually
  assert.equal(
    normalizeParcelDeliveryEstimate("预计 12 月 1 日，最晚 12 月 2 日送达", nov30),
    "预计 12 月 1 日，最晚 12 月 2 日送达",
  );
  assert.equal(
    displayDeliveryEstimate("预计 12 月 1 日，最晚 12 月 2 日送达", nov30, nov30),
    "预计明天，最晚后天送达",
  );
  // M14-6 + P14-2 + N-5 (A4) + N-20: 逾期 / 晚于 / 万一 / 力争 / 争取 / 尽量 / 努力 rejected; 如期 / 如今 / 如皋 accepted
  for (const rejected of [
    "预计3天送达，逾期12月2日送达包赔", // cjk-spacing-raw
    "预计3天送达，晚于12月2日送达包赔", // cjk-spacing-raw
    "预计3天送达，万一12月2日前未送达请联系客服", // cjk-spacing-raw
    "预计 48 小时内送达，力争明天送达",
    "预计48小时内送达，力争明天送达", // cjk-spacing-raw
    // 2026-12-02 Popup 2 A4 (owner confirmed, D-4): post-comma 如期 without explicit 最晚/最迟/最快 or 预计 stays hidden
    "预计3-5日送达，如期12月1日送达", // cjk-spacing-raw
    "预计12月1日发货，12月3日送达", // cjk-spacing-raw
    "预计3天内处理，详询客服13800138000或0755-88888888送达", // cjk-spacing-raw
  ]) {
    assert.equal(normalizeParcelDeliveryEstimate(rejected, nov30), "", `normalize ${rejected}`);
    assert.equal(displayDeliveryEstimate(rejected, nov30, nov30), "", `display ${rejected}`);
  }
  assert.equal(
    displayDeliveryEstimate("预计12月1日如期送达", nov30, nov30), // cjk-spacing-raw
    "预计明天如期送达",
  );
  assert.equal(
    displayDeliveryEstimate("预计3-5日送达，预计12月1日如期送达", nov30, nov30), // cjk-spacing-raw
    "预计明天如期送达",
  );
});

test("I10-7 + §6.1 + B11-5: day-count ranges return empty string while slash M/D[日号] and non-range hyphen M-D[日号] parse as calendar dates", () => {
  for (const dateText of ["2026-11-28", "2026-12-31", "2027-02-01"]) {
    const t = chinaNoonMs(dateText);
    for (const nonDate of [
      "预计 3 天送达",
      "预计 2 小时内送达",
      "预计 1-2 日送达",
      "预计 2-3 日送达",
      "预计3-5日送达",
      "预计1-2号送达",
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
  // B11-5: M/D号 and M-D号 also consume [日号] cleanly without leaving stray 日/号 after 0-2d rewrite
  assert.equal(
    displayDeliveryEstimate("预计11-30号送达", nov29, nov29),
    "预计明天送达",
  );
  assert.equal(
    displayDeliveryEstimate("预计11/30日送达", nov29, nov29),
    "预计明天送达",
  );
  assert.equal(
    displayDeliveryEstimate("预计1/2日送达", chinaNoonMs("2026-12-31"), chinaNoonMs("2026-12-31")),
    "预计后天送达",
    "slash M/D日 is always a calendar date even when M and D are <= 7",
  );
  // Stored estimate value remains raw while display formats CJK spacing
  assert.equal(
    normalizeParcelDeliveryEstimate("预计11月30日09:00-21:00送达", chinaNoonMs("2026-11-30")),
    "预计11月30日09:00-21:00送达",
  );
  assert.equal(
    normalizeParcelDeliveryEstimate("预计11-30日送达", nov29),
    "预计11-30日送达",
  );
  assert.equal(
    normalizeParcelDeliveryEstimate("预计12/3日送达", nov29),
    "预计12/3日送达",
  );
  // B12-3: Mixed day-count range + calendar date in one sentence preserves full sentence and rewrites calendar date
  assert.equal(
    normalizeParcelDeliveryEstimate("预计3-5日送达，最晚12-1日送达", nov29),
    "预计3-5日送达，最晚12-1日送达",
  );
  assert.equal(
    displayDeliveryEstimate("预计3-5日送达，最晚12-1日送达", nov29, nov29),
    "预计 3-5 日送达，最晚后天送达",
  );
  assert.equal(
    displayDeliveryEstimate("预计3-5日送达，最晚12-1日送达", chinaNoonMs("2026-11-25"), chinaNoonMs("2026-11-25")),
    "预计 3-5 日送达，最晚 12-1 日送达",
  );
});

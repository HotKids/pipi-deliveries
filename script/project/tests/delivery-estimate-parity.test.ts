import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  ESTIMATE_AFTER_DISQUALIFIER_PATTERN,
  ESTIMATE_BEFORE_DISQUALIFIER_PATTERN,
  ESTIMATE_FORECAST_CAPTURE_PATTERN,
  MAX_ESTIMATE_LENGTH,
  displayDeliveryEstimate,
  jsForecastMatchesFunction,
  normalizeParcelDeliveryEstimate,
} from "../services/platform-parcel-data";

type EstimateParityCase = Readonly<{
  id: string;
  raw: string;
  observedDate: string;
  nowDate: string;
  expectedDynamic: string;
  expectedStatic: string;
  expectedDirectDynamic?: string;
}>;

const fixture = JSON.parse(
  readFileSync(new URL("./fixtures/delivery-estimate-parity.v1.json", import.meta.url), "utf8"),
) as { schemaVersion: number; cases: readonly EstimateParityCase[] };

function chinaNoonMs(dateText: string): number {
  const parsed = Date.parse(`${dateText}T12:00:00+08:00`);
  assert.ok(Number.isFinite(parsed), `invalid fixture date: ${dateText}`);
  return parsed;
}

test("displayDeliveryEstimate and normalizeParcelDeliveryEstimate match all 110 shared parity cases", () => {
  assert.equal(fixture.cases.length, 110);
  // A stored standalone forecast may wrap immediately before its arrival verb (R1).
  // Raw track context and separate clauses still need normalization before display (I-9).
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
    const expectedDirect = entry.expectedDirectDynamic ??
      (standaloneForecastRe.test(entry.raw) ? entry.expectedDynamic : "");
    assert.equal(
      displayDeliveryEstimate(entry.raw, observedAt, now),
      expectedDirect,
      `direct display parity case ${entry.id} (${entry.raw})`,
    );
  }
});

test("an omitted month and an earlier option preserve the applicable end date until superseded", () => {
  const day = 86_400_000;
  for (const [date, raw] of [
    ["2026-12-26", "预计 12 月 26 日，最晚 28 日送达"],
    ["2026-12-26", "预计今天，最晚 27 日—28 日送达"],
    ["2026-12-26", "预计 12 月 28 日，最快 12 月 26 日送达"],
    ["2026-12-30", "预计 12 月 30 日，最迟 1 号送达"],
    ["2026-12-30", "预计 1 月 1 日，最快 30 日送达"],
    ["2028-02-27", "预计 2 月 27 日，最晚 29 日送达"],
  ] as const) {
    const start = chinaNoonMs(date);
    const stored = normalizeParcelDeliveryEstimate(raw, start);
    assert.ok(displayDeliveryEstimate(stored, start, start + 2 * day), raw);
    assert.equal(displayDeliveryEstimate(stored, start, start + 3 * day), "");
  }
  const common = chinaNoonMs("2027-02-27");
  for (const tail of ["29 日", "32 日", "28 日至 30 号", "0 日"]) {
    assert.equal(normalizeParcelDeliveryEstimate("预计 2 月 27 日，最晚 " + tail + "送达", common), "");
  }
  const start = chinaNoonMs("2026-12-26");
  assert.equal(displayDeliveryEstimate("预计今-明夜送达", start, start + day), "");
  assert.equal(displayDeliveryEstimate("预计 12 月 28 日送达，改期后预计今天送达", start, start + day), "");
});

for (const [date, raw, expected] of [
  ["2026-12-30", "预计12月30日，最快29日，最晚31日送达", "预计 12 月 30 日，最快 29 日，最晚 31 日送达"], // cjk-spacing-raw
  ["2027-01-02", "预计1月2日，最快31日，最晚3日送达", "预计 1 月 2 日，最快 31 日，最晚 3 日送达"], // cjk-spacing-raw
] as const) {
  test(`both short delivery bounds use the primary date on ${date}`, () => {
    const observed = chinaNoonMs(date), day = 86_400_000;
    const extract = new Function(`${jsForecastMatchesFunction()}; return pipiForecastMatches;`)() as (text: string) => string[];
    assert.equal(displayDeliveryEstimate(raw, observed, observed), expected);
    assert.deepEqual(extract(raw), [raw]);
    const stored = normalizeParcelDeliveryEstimate(raw, observed);
    assert.equal(stored, raw);
    assert.equal(displayDeliveryEstimate(stored, observed, observed + day), expected);
    assert.equal(displayDeliveryEstimate(stored, observed, observed + 2 * day), "");
  });
}

test("dotted dates exclude amounts and units, including when a clock follows", () => {
  const today = chinaNoonMs("2026-12-31");
  for (const text of ["1.1", "2027.01.01"]) {
    assert.equal(displayDeliveryEstimate(`预计 ${text} 送达`, today, today), "预计明天送达");
  }
  for (const text of [
    "补贴￥1.5", "补贴¥  1.5", "1.5 元", "1.5 个小时", "1.5kg", "补贴￥1.5 18:00 前",
    "0000.12.31", "2027.01.01 元",
  ]) {
    assert.equal(normalizeParcelDeliveryEstimate(`预计 ${text} 送达`, today), "", text);
  }
});

test("relative, slash and paired numeric ranges keep both endpoints through their last day", () => {
  const start = chinaNoonMs("2026-12-26");
  const last = chinaNoonMs("2026-12-28");
  const next = chinaNoonMs("2026-12-29");
  for (const text of [
    "预计 12/27-28 日送达", "预计 12 月 26 日，最晚 12/27-28 日送达",
    "预计 12-27-12-28 送达", "预计 12-27-12-28 日送达", "预计 12-27-12-28 号送达",
    "预计 12-27（周日）-12-28 送达", "预计 12 / 27 -12-28 送达",
    "预计 2026-12-27-28 日送达",
  ]) {
    const stored = normalizeParcelDeliveryEstimate(text, start);
    assert.equal(stored, text);
    assert.equal(displayDeliveryEstimate(stored, start, start), text);
    assert.equal(displayDeliveryEstimate(stored, start, last), text);
    assert.equal(displayDeliveryEstimate(stored, start, next), "");
  }
  const first = "预计 12/27-28 日，最晚 12 月 29 日送达";
  assert.equal(displayDeliveryEstimate(normalizeParcelDeliveryEstimate(first, start), start, next), first);
  const relative = normalizeParcelDeliveryEstimate("预计明天至 28 日送达", start);
  assert.equal(displayDeliveryEstimate(relative, start, last), "预计 12 月 27 日至 28 日送达");
  assert.equal(displayDeliveryEstimate(relative, start, next), "");
  for (const invalid of ["12-27-28", "12-27- 28日", "12-27- 12-28 元", "12-27-12-32", "12-27-12-28元", "12-27-12-28 元", "12-27-12-28:00", "明天至32日", "12月26日，最晚12-27-28日"]) {
    assert.equal(normalizeParcelDeliveryEstimate(`预计${invalid}送达`, start), "", invalid);
  }
});

test("undated clock windows last one day and a shortened date range can cross New Year", () => {
  const today = chinaNoonMs("2026-12-31");
  const tomorrow = chinaNoonMs("2027-01-01");
  for (const raw of ["预计 9:00-12:00 送达", "预计 12:30 送达", "预计 24:00 前送达"]) {
    assert.equal(displayDeliveryEstimate(raw, today, today), raw);
    assert.equal(displayDeliveryEstimate(raw, today, tomorrow), "");
  }
  assert.equal(normalizeParcelDeliveryEstimate("预计 24:59 前送达", today), "");
  const range = "预计 12 月 31 日-1 日送达";
  assert.equal(normalizeParcelDeliveryEstimate(range, today), range);
  assert.equal(displayDeliveryEstimate(range, today, tomorrow), range);
  assert.equal(displayDeliveryEstimate(range, today, chinaNoonMs("2027-01-02")), "");
  assert.equal(normalizeParcelDeliveryEstimate("预计 1 月 31 日-30 日送达", tomorrow), "");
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

test("2026-12-03 §3.7 + §6.7 (I-9 & E-3): same-clause trailing suffix narrowing, 120-char display cap, and generated web forecast helper", () => {
  const nov30 = chinaNoonMs("2026-11-30");

  // 2026-12-03 §3.7: Comma-separated conditional suffix remains accepted, ASCII (如遇...) is accepted,
  // while negative markers inside allowed prefixes or any unapproved same-clause suffix are rejected.
  assert.equal(
    normalizeParcelDeliveryEstimate("预计 12 月 4 日送达，若未送达请联系客服", nov30),
    "预计 12 月 4 日送达",
  );
  assert.equal(
    normalizeParcelDeliveryEstimate("预计 12 月 3 日送达(如遇节假日顺延)", nov30), // cjk-spacing-raw
    "预计 12 月 3 日送达",
  );
  for (const rejected of [
    "预计明天送达因天气原因无法按时送达",
    "预计明天送达的订单现已取消",
    "预计明天送达若未送达请联系客服",
    "预计明天送达 若未送达请联系客服",
    "预计明天送达 如有延误另行通知",
    "预计明天送达 如遇暴雨无法按时送达",
    "预计明天送达 如有疑问若未送达请联系客服",
  ]) {
    assert.equal(normalizeParcelDeliveryEstimate(rejected, nov30), "", `normalize ${rejected}`);
    assert.equal(displayDeliveryEstimate(rejected, nov30, nov30), "", `display ${rejected}`);
  }

  // I-9 (§6.7 line 273): ~95-char valid compound forecast normalized by normalizeParcelDeliveryEstimate
  // is within MAX_ESTIMATE_LENGTH (120) and is never silently hidden by displayDeliveryEstimate.
  assert.equal(MAX_ESTIMATE_LENGTH, 120);
  const longCompoundRaw =
    "预计 2026 年 12 月 05 日（周六）上午 9 点至晚上 9 点前后送达，最晚 2026 年 12 月 06 日（周日）下午 6 点至晚上 9 点半之前为您派件准时送达";
  assert.ok(longCompoundRaw.length > 80 && longCompoundRaw.length <= MAX_ESTIMATE_LENGTH, `len=${longCompoundRaw.length}`);
  const normalizedLong = normalizeParcelDeliveryEstimate(longCompoundRaw, nov30);
  assert.equal(normalizedLong, longCompoundRaw);
  assert.equal(displayDeliveryEstimate(normalizedLong, nov30, nov30), longCompoundRaw);

  // E-3 (§6.7 line 274): platform-web-parcels.ts embeds jsForecastMatchesFunction() generated from shared constants
  // and produces identical normalized results across all shared parity cases.
  const webParcelsSource = readFileSync(
    new URL("../services/platform-web-parcels.ts", import.meta.url),
    "utf8",
  );
  assert.ok(webParcelsSource.includes('jsForecastMatchesFunction("extractForecastMatches")'));
  const helperCode = jsForecastMatchesFunction("extractForecastMatches");
  assert.ok(helperCode.includes(JSON.stringify(ESTIMATE_FORECAST_CAPTURE_PATTERN)));
  assert.ok(helperCode.includes(JSON.stringify(ESTIMATE_BEFORE_DISQUALIFIER_PATTERN)));
  assert.ok(helperCode.includes(JSON.stringify(ESTIMATE_AFTER_DISQUALIFIER_PATTERN)));
  const runExtract = new Function(`${helperCode}; return extractForecastMatches;`)() as (s: string) => string[];
  for (const entry of fixture.cases) {
    const observedAt = chinaNoonMs(entry.observedDate);
    const now = chinaNoonMs(entry.nowDate);
    const candidates = runExtract(entry.raw);
    const projected = normalizeParcelDeliveryEstimate(candidates.join("，"), observedAt);
    assert.equal(
      projected ? displayDeliveryEstimate(projected, observedAt, now) : "",
      entry.expectedDynamic,
      `web JS extract -> normalize+display parity on ${entry.id}`,
    );
  }
});

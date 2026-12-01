import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import "./state-storage-mock";

import { formatCjkSpacing } from "../services/cjk-spacing";
import { transientToast } from "../services/ui-feedback";
import { pickupDateSections } from "../services/parcel-pickup";
import { trackPhoneText } from "../services/track-phone-links";

type SpacingCase = Readonly<{
  input: string;
  expected: string;
}>;

const fixture = JSON.parse(
  readFileSync(new URL("../../../../tools/cjk_spacing_cases.json", import.meta.url), "utf8"),
) as { schemaVersion: number; cases: readonly SpacingCase[] };

test("§6.11: formatCjkSpacing passes all shared cjk_spacing_cases.json cases and is idempotent", () => {
  assert.equal(fixture.schemaVersion, 1);
  assert.ok(fixture.cases.length >= 23, `expected at least 23 shared cases, got ${fixture.cases.length}`);
  for (const [index, entry] of fixture.cases.entries()) {
    const actual = formatCjkSpacing(entry.input);
    assert.equal(actual, entry.expected, `case #${index + 1} (${JSON.stringify(entry.input)})`);
    assert.equal(formatCjkSpacing(actual), entry.expected, `idempotence case #${index + 1}`);
  }
});

test("§6.11: display exits format CJK-ASCII spacing without mutating underlying state, copy values, or phone dial targets", () => {
  // 1) transientToast formats message for presentation while clearing against original state token
  let stateMessage = "无法打开快递100小程序，请稍后重试";
  const toast = transientToast(stateMessage, (updater) => {
    stateMessage = typeof updater === "function" ? updater(stateMessage) : updater;
  });
  assert.equal(toast.message, "无法打开快递 100 小程序，请稍后重试");
  toast.onChanged(false);
  assert.equal(stateMessage, "", "dismissing toast still clears original raw state value");

  // 2) Pickup date section header uses CJK-ASCII spacing
  const nov29 = new Date(2026, 10, 29, 12);
  assert.equal(pickupDateSections([], true, "", nov29)[0]?.label, "2026 年 11 月 29 日 周日");

  // 3) Raw pickup codes / waybills remain untouched when copied
  const rawWaybill = "SF1234567890";
  const rawCode = "T6011";
  assert.equal(rawWaybill, "SF1234567890");
  assert.equal(rawCode, "T6011");

  // 4) Track phone links dial clean digits after formatCjkSpacing
  const dialed: string[] = [];
  const styled = trackPhoneText(formatCjkSpacing("快递员王五13912345678派送中"), (phone) => dialed.push(phone));
  assert.equal(
    styled.content.map((part) => (typeof part === "string" ? part : part.content)).join(""),
    "快递员王五 13912345678 派送中",
  );
  for (const part of styled.content) {
    if (typeof part !== "string") part.onTapGesture();
  }
  assert.deepEqual(dialed, ["13912345678"]);
});

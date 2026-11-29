import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { recognizeMealTemperature, resolvePickupVisualStyle } from "../services/meal/pickup-artwork";

type ParityCase = Readonly<{
  id: number;
  product: string;
  spec: string;
  expected: "" | "hot" | "cold";
}>;

type ParityFixture = Readonly<{
  schemaVersion: number;
  cases: readonly ParityCase[];
}>;

const fixture = JSON.parse(
  readFileSync(new URL("./fixtures/meal-temperature-parity.v1.json", import.meta.url), "utf8"),
) as ParityFixture;
const rawRules = JSON.parse(
  readFileSync(new URL("../../../pickup-rules.json", import.meta.url), "utf8"),
) as { hotColdKeywords: unknown };

test("I8-4: all 25 meal temperature parity cases match byte-for-byte against pickup-rules.json hotColdKeywords", () => {
  assert.equal(fixture.schemaVersion, 1);
  assert.equal(fixture.cases.length, 25);

  for (const item of fixture.cases) {
    const actual = recognizeMealTemperature(rawRules.hotColdKeywords, item.product, item.spec);
    assert.equal(
      actual,
      item.expected,
      `case #${item.id} (${JSON.stringify(item.product)} | ${JSON.stringify(item.spec)}): expected ${JSON.stringify(item.expected)}, got ${JSON.stringify(actual)}`,
    );

    const style = resolvePickupVisualStyle(rawRules, {
      brandId: "chabaidao",
      productName: item.product,
      evidenceText: item.spec,
    });
    assert.equal(
      style.drinkTemperature ?? "",
      item.expected,
      `case #${item.id} resolvePickupVisualStyle drinkTemperature mismatch`,
    );
  }

  // Verify both-cold-and-hot unknown cases omit drinkTemperature and resolve identically to empty-spec unknown
  const bothColdAndHotStyle = resolvePickupVisualStyle(rawRules, {
    brandId: "chabaidao",
    productName: "经典鲜茶",
    evidenceText: "冰 / 热 可选",
  });
  const emptySpecUnknownStyle = resolvePickupVisualStyle(rawRules, {
    brandId: "chabaidao",
    productName: "经典鲜茶",
    evidenceText: "",
  });
  assert.equal(bothColdAndHotStyle.drinkTemperature, undefined);
  assert.deepEqual(bothColdAndHotStyle, emptySpecUnknownStyle);
});

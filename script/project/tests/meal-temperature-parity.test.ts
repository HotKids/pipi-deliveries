import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { recognizeMealTemperature, resolvePickupVisualStyle } from "../services/meal/pickup-artwork";

type ParityCase = Readonly<{
  id: number;
  product: string;
  spec: string;
  expected: "" | "hot" | "cold";
  expectedDefaultCup?: "cold" | "hot";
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

test("I8-4 / P9-2 / I9-6 / §6.6: all 27 meal temperature parity cases match byte-for-byte against pickup-rules.json hotColdKeywords", () => {
  assert.equal(fixture.schemaVersion, 1);
  assert.equal(fixture.cases.length, 27);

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

    if (item.expectedDefaultCup === "cold") {
      // Tea brand without fruit/milk rule & coffee brands (including Starbucks) resolve unknown temperature to cold cup
      assert.equal(style.artworkAsset, "aod_static_tea_common_cold.webp");
      const starbucksStyle = resolvePickupVisualStyle(rawRules, {
        brandId: "xingbake",
        productName: item.product,
        evidenceText: item.spec,
      });
      assert.equal(starbucksStyle.drinkTemperature, undefined);
      assert.equal(starbucksStyle.artworkAsset, "aod_static_coffee_latte.webp");
      const commonCoffeeStyle = resolvePickupVisualStyle(rawRules, {
        brandId: "jpgcoffee",
        productName: "美式",
        evidenceText: item.spec,
      });
      assert.equal(commonCoffeeStyle.drinkTemperature, undefined);
      assert.equal(commonCoffeeStyle.artworkAsset, "aod_static_coffee_common_cold.webp");
    }
  }

  // Verify常温 / 热 (both cold and hot) yields "" (unknown), while常温 alone yields "cold"
  assert.equal(recognizeMealTemperature(rawRules.hotColdKeywords, "伯牙绝弦", "常温 / 热"), "");

  // Verify both-cold-and-hot unknown cases omit drinkTemperature and resolve identically to empty-spec unknown cold cup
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
  assert.equal(bothColdAndHotStyle.artworkAsset, "aod_static_tea_common_cold.webp");
  assert.deepEqual(bothColdAndHotStyle, emptySpecUnknownStyle);
});

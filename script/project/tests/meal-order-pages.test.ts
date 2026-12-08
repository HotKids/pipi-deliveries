import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createPickupRuntime } from "../services/meal/pickup-runtime";
import { recognizeMealText } from "../services/meal/recognize";

type OrderPageRow = readonly [string, number, number, number];

type OrderPageFixture = Readonly<{
  schemaVersion: number;
  pageWidth: number;
  pageHeight: number;
  rowHeight: number;
  cases: ReadonlyArray<{
    id: string;
    pipiOnly?: boolean;
    hostMiniLabel?: string;
    rows: readonly OrderPageRow[];
    expected: {
      brandId: string;
      code: string;
      merchantName: string;
      productName: string;
      itemCount: number;
      totalAmount: string;
      drinkTemperature: string;
      aodAsset: string;
      stickerAsset: string;
      status?: string;
    };
  }>;
}>;

const raw = JSON.parse(readFileSync(new URL("../../../pickup-rules.json", import.meta.url), "utf8"));
const rules = { raw, parsed: createPickupRuntime(raw) };
const fixture = JSON.parse(
  readFileSync(new URL("./fixtures/meal-order-pages.v1.json", import.meta.url), "utf8"),
) as OrderPageFixture;
const capture = Date.UTC(2026, 11, 7, 12);

function toVisionCandidates(
  rows: readonly OrderPageRow[],
  pageWidth: number,
  pageHeight: number,
  rowHeight: number,
) {
  return rows.map(([content, left, top, widthFraction]) => ({
    content,
    boundingBox: {
      x: left / pageWidth,
      y: 1 - (top + rowHeight) / pageHeight,
      width: widthFraction,
      height: rowHeight / pageHeight,
    },
  }));
}

assert.equal(fixture.schemaVersion, 1);
assert.equal(fixture.cases.length, 7);

let executed = 0;
for (const entry of fixture.cases) {
  if (entry.pipiOnly) continue;
  executed += 1;
  test(`order page parity: ${entry.id}`, () => {
    const candidates = toVisionCandidates(
      entry.rows,
      fixture.pageWidth,
      fixture.pageHeight,
      fixture.rowHeight,
    );
    const { meals } = recognizeMealText(
      candidates,
      fixture.pageWidth,
      fixture.pageHeight,
      capture,
      [],
      rules,
    );
    assert.equal(meals.length, 1, `${entry.id}: expected 1 recognized meal`);
    const meal = meals[0]!;
    const { expected } = entry;
    assert.equal(meal.payload.brandId, expected.brandId, `${entry.id}: brandId`);
    assert.equal(meal.payload.code, expected.code, `${entry.id}: code`);
    assert.equal(meal.payload.merchantName ?? "", expected.merchantName, `${entry.id}: merchantName`);
    assert.equal(meal.payload.productName ?? "", expected.productName, `${entry.id}: productName`);
    assert.equal(meal.payload.itemCount ?? 0, expected.itemCount, `${entry.id}: itemCount`);
    assert.equal(meal.payload.totalAmount ?? "", expected.totalAmount, `${entry.id}: totalAmount`);
    assert.equal(meal.payload.drinkTemperature ?? "", expected.drinkTemperature, `${entry.id}: drinkTemperature`);
    assert.equal(meal.artwork.artworkAsset, expected.aodAsset, `${entry.id}: artworkAsset`);
    assert.equal(meal.artwork.stickerAsset, expected.stickerAsset, `${entry.id}: stickerAsset`);
    if (expected.status !== undefined) {
      assert.equal(meal.payload.status ?? "", expected.status, `${entry.id}: status`);
    }
  });
}
assert.equal(executed, 5);

test("split progress steps fall back to the first step word when no other status row exists", () => {
  const rows: readonly OrderPageRow[] = [
    ["订单详情", 390, 160, 0.2],
    ["取餐号", 420, 290, 0.12],
    ["0526", 380, 335, 0.18],
    ["已下单", 175, 530, 0.1],
    ["制作中", 420, 530, 0.1],
    ["待取餐", 668, 530, 0.1],
    ["麒麟大口茶（示例二号店）", 55, 965, 0.6],
    ["团购双杯", 198, 1155, 0.15],
    ["¥36", 812, 1160, 0.06],
  ];
  const candidates = toVisionCandidates(rows, fixture.pageWidth, fixture.pageHeight, fixture.rowHeight);
  const { meals } = recognizeMealText(candidates, fixture.pageWidth, fixture.pageHeight, capture, [], rules);
  assert.equal(meals.length, 1);
  assert.equal(meals[0]?.payload.status, "已下单");
});

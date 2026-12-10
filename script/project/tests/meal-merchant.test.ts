import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createPickupRuntime } from "../services/meal/pickup-runtime";
import { recognizeMealText } from "../services/meal/recognize";
import { currentMeal, mergeLuckinDraft, putMealObservations, readMeals, stageLuckinDraft } from "../services/meal/records";
import { installSharedFileMock } from "./shared-file-mock";

const raw = JSON.parse(readFileSync(new URL("../../../pickup-rules.json", import.meta.url), "utf8"));
const rules = { raw, parsed: createPickupRuntime(raw) };
const width = 1000, height = 1040;
const capture = Date.UTC(2026, 10, 22, 2);
const qr = "a1234567AA0=";
const store = "云帆示例广场11号门店";
const product = "薄荷美式";
const address = "示例路11号2楼";

function row(content: string, y: number, x = 20) {
  return { content, boundingBox: { x: x / width, y: 1 - (y + 30) / height, width: 0.45, height: 30 / height } };
}

function detail(merchant: string) {
  return [
    row("瑞幸咖啡", 40), row("精心制作中", 90), row("取餐码", 90, 870),
    row(merchant, 250), row(address, 310), row(product, 500, 200),
    row("大杯/冰/不另外加糖", 555, 200), row("共1件商品", 760),
  ];
}
const modal = [row("瑞幸咖啡", 40), row("取餐码 842", 180), row("待取餐", 235)];

for (const merchant of [
  store,
  store + " (No.31415)",
  store + " (NO.90001)",
  store + " (No.A123)",
  store + "（No.Z7401）",
  store + " (NO.90001",
  store + "（No.A123",
  store + " (NO.",
  store + " (NO",
  store + " (",
]) {
  test(`completed scan retains the branch on the same page: ${merchant}`, () => {
    const { meals } = recognizeMealText([...detail(merchant), row("取餐码 842", 190)],
      width, height, capture, [qr], rules);
    assert.equal(meals.length, 1);
    assert.equal(meals[0].payload.merchantName, store);
    assert.equal(meals[0].payload.productName, product);
  });
}

test("the second scan keeps the first page's numbered branch, including the original product below its address", () => {
  installSharedFileMock(new Map());
  const scope = "a".repeat(64);
  const first = recognizeMealText(detail(store + "（No.31415）"), width, height, capture, [], rules);
  assert.deepEqual(first.meals, []);
  assert.ok(first.draft);
  stageLuckinDraft(scope, first.draft, true);
  const { meals } = recognizeMealText(modal, width, height, capture + 1000, [qr], rules);
  const [id] = putMealObservations(scope, meals, true);
  const saved = currentMeal(readMeals(scope), id, capture + 1000);
  assert.equal(saved?.merchantName, store);
  assert.equal(saved?.productName, product);
  assert.equal(saved?.qrPayload, qr);
});

test("an address alone cannot fill either the shop or product field", () => {
  const { draft } = recognizeMealText(detail(address), width, height, capture, [], rules);
  assert.ok(draft);
  assert.equal(draft.payload.merchantName, "");
  assert.equal(draft.payload.productName, product);
});

test("a valid first-page draft uses the online merchant when Vision has no branch", () => {
  const model = { brand: "瑞幸咖啡", merchantName: "云帆示例（中庭店" };
  const page = recognizeMealText(detail(address), width, height, capture, [], rules, model);
  assert.deepEqual(page.meals, []);
  assert.ok(page.draft);
  const next = recognizeMealText(modal, width, height, capture + 1000, [qr], rules);
  assert.equal(mergeLuckinDraft(next.meals[0], page.draft).payload.merchantName, "云帆示例（中庭店）");
  const withBranch = recognizeMealText(detail(store), width, height, capture, [], rules, model);
  assert.equal(withBranch.draft?.payload.merchantName, store);
});

test("a complete Luckin order with the code above its label is saved from one screen", () => {
  const page = [
    row("瑞幸咖啡", 40), row("已制作完成，请前往自提点凭取餐码取餐。", 90),
    row("842", 166, 400), row("取餐码", 210, 400),
    row(store, 360), row(product, 520, 200), row("大杯/冰/不另外加糖", 564, 200),
  ];
  const model = { brand: "瑞幸咖啡", productName: product };
  const result = recognizeMealText(page, width, height, capture, [qr], rules, model);
  assert.equal(result.draft, undefined);
  assert.equal(result.meals.length, 1);
  const { payload } = result.meals[0];
  assert.equal(payload.code, "842");
  assert.equal(payload.qrPayload, qr);
  assert.equal(payload.merchantName, store);
  assert.equal(payload.productName, product);
});

test("the branch inside a brand's parentheses is preserved", () => {
  const { draft } = recognizeMealText(detail("瑞幸咖啡（云帆示例店）"), width, height, capture, [], rules);
  assert.equal(draft?.payload.merchantName, "云帆示例店");
  assert.equal(draft?.payload.productName, product);
});

test("a branch captured from part of an OCR line anchors product selection below that line", () => {
  const branch = "瑞幸咖啡（示例（春）风店）";
  const page = [row("可可拿铁 ¥21", 160), ...detail(branch + "提供会议服务")];
  const { draft } = recognizeMealText(page, width, height, capture, [], rules);
  assert.equal(draft?.payload.merchantName, branch);
  assert.equal(draft?.payload.productName, product);
});

// Meal rules revision 16 (owner 2026-12-10): the WeChat Luckin pickup page prints `<store> 提取` on one line.
for (const storeLine of [store + " 提取", store + "提取"]) {
  test(`a store line ending in 提取 keeps the store: ${storeLine}`, () => {
    const { meals } = recognizeMealText([...detail(storeLine), row("取餐码 842", 190)],
      width, height, capture, [qr], rules);
    assert.equal(meals.length, 1);
    assert.equal(meals[0].payload.merchantName, store);
    assert.equal(meals[0].payload.productName, product);
  });
}

test("提取 after a line that is not a store name does not make it one", () => {
  const { draft } = recognizeMealText(detail("示例路11号 提取"), width, height, capture, [], rules);
  assert.ok(draft);
  assert.equal(draft.payload.merchantName, "");
});

test("the WeChat Luckin pickup page keeps the store printed before 提取", () => {
  const W = 919, H = 1999;
  const at = (content: string, y: number, x: number, w: number) =>
    ({ content, boundingBox: { x: x / W, y: 1 - (y + 40) / H, width: w / W, height: 40 / H } });
  const branch = "Lab·云帆示例广场11号门店";
  const page = [
    at("取餐码", 155, 400, 120),
    at("请持取餐码至 luckin coffee", 855, 255, 410),
    at(branch + " 提取", 915, 230, 460),
    at("预计 2026-12-10 16:24 可制作完成", 975, 230, 460),
    at("取餐码：035", 1430, 335, 250),
    at("自提订单：*****************321", 1540, 75, 390), at("2026-12-10 16:14", 1540, 612, 230),
    at("手冲·示例拼配豆", 1640, 75, 350), at("x1", 1655, 652, 30), at("¥22", 1655, 792, 50),
    at("合计：", 1815, 665, 70), at("¥9.9", 1810, 755, 90),
  ];
  const { meals } = recognizeMealText(page, W, H, capture, [qr], rules);
  assert.equal(meals.length, 1);
  assert.equal(meals[0].payload.brandId, "ruixing");
  assert.equal(meals[0].payload.code, "035");
  assert.equal(meals[0].payload.merchantName, branch);
});

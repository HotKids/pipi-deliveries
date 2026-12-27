import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createPickupRuntime } from "../services/meal/pickup-runtime";
import { recognizeMealImage, recognizeMealText } from "../services/meal/recognize";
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

test("compact coffee receipts need an unambiguous item between the store and status", () => {
  const read = (...items: string[]) => recognizeMealText(
    ["M Stand", "云桥示例店", ...items, "待取餐", "取餐码 P1234"].map((line, i) => row(line, 70 * i)),
    width, height, capture, [], rules).meals[0].payload;
  const meal = read("美式咖啡");
  assert.deepEqual([meal.brandId, meal.productName, meal.code], ["mstand", "美式咖啡", "P1234"]);
  for (const items of [["咖啡优惠券"], ["会员提示"], ["美式咖啡", "榛果拿铁"], []]) {
    assert.equal(read(...items).productName, "");
  }
});

test("a right-hand code slightly above its label beats an unrelated number", () => {
  const page = [row("100", 20), row("订单详情", 90), row("喜茶", 180), row("制作中", 250),
    row("4832", 450, 530), row("取餈号", 452), row("联系方式", 500)];
  assert.deepEqual(recognizeMealText(page, width, height, capture, [], rules).meals.map(m => m.payload.code), ["4832"]);
  const mc = ["订单详情", "取餐码 5621", "可取餐", "麦当劳云桥示例飺厅", "鸡翅 1份 ¥14"];
  assert.equal(recognizeMealText(mc.map((s, i) => row(s, 70 * i)), width, height, capture, [], rules)
    .meals[0].payload.merchantName, "麦当劳云桥示例餐厅");
});

test("only a single corroborated result in the same box disambiguates a mixed juice code", async () => {
  const image = { width, height, scale: 1 } as UIImage;
  const page = [row("订单详情", 40), row("混果汁", 90), row("TO42", 150, 300), row("取单号", 200, 300),
    row("制作中", 255), row("云桥示例店", 330), row("苹果汁", 400), row("¥20", 450)];
  const verify = async (second: ReturnType<typeof row>[], source = page) => {
    const result = await recognizeMealImage(image, source, capture, rules, undefined, [], async (input, languages) => {
      assert.equal(input, image);
      assert.deepEqual(languages, ["en"]);
      return second;
    });
    return result.meals[0].payload.code;
  };
  const right = row("T042", 150, 300);
  assert.equal(await verify([right]), "T042");
  for (const second of [[], [right, row("TO42", 150)], [row("T042", 285, 300)], [row("T043", 150, 300)],
      [row("TO42", 150, 300)]]) assert.equal(await verify(second), "TO42");
  assert.equal(await verify([right], page.filter(r => r.content !== "混果汁")), "TO42");
  assert.equal(await verify([right], page.map(r => r.content === "取单号" ? row("取单号", 500) : r)), "TO42");
});

test("the missing Starbucks branch requires the original phrase and a single store", async () => {
  const cropped = { width, height: 200, scale: 1 } as UIImage;
  const image = { width, height, scale: 1, croppedTo: () => cropped } as unknown as UIImage;
  const code = "29.落日微风"; // cjk-spacing-raw
  const page = ["星巴克中国-啡快", "取单口令", code, "合成昵称的啡快订单商品", "榛果拿铁", "x2"]
    .map((text, i) => row(text, 40 + i * 90));
  const branch = "星巴克（云桥示例店）";
  const verify = async (...second: string[]) => (await recognizeMealImage(image, page, capture, rules,
    undefined, [], async (input, languages) => {
      assert.equal(input, cropped);
      assert.deepEqual(languages, ["zh-Hans", "en"]);
      return second.map((text, i) => row(text, 40 * i));
    })).meals[0].payload;
  const result = await verify(code, branch);
  assert.deepEqual([result.merchantName, result.code, result.productName], ["云桥示例店", code, "榛果拿铁"]);
  assert.equal((await verify(code, branch, "星巴克（合成广场店）")).merchantName, "");
  assert.equal((await verify("30.云影听风", branch)).merchantName, ""); // cjk-spacing-raw
  assert.equal((await verify()).merchantName, "");
  const split = [...page.slice(0, 3), row("合成冰拿铁的啡快", 310), row("订单商品", 355), ...page.slice(4)];
  const wrapped = await recognizeMealImage(image, split.reverse(), capture, rules, undefined, [],
    async () => [row(code, 0), row(branch, 40)]);
  assert.equal(wrapped.meals[0].payload.merchantName, "云桥示例店");
  const brokenCrop = { width, height, scale: 1, croppedTo() { throw new Error("crop failed"); } } as unknown as UIImage;
  const original = await recognizeMealImage(brokenCrop, page, capture, rules, undefined, [], async () => assert.fail());
  assert.equal(original.meals[0].payload.code, code);
});

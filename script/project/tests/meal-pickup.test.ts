import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { runInNewContext } from "node:vm";
import { installSharedFileMock } from "./shared-file-mock";
import { uniqueVisionCandidates } from "../services/meal/ocr-geometry";
import { createPickupRuntime } from "../services/meal/pickup-runtime";
import { contentBrand, isUnmaskedHit, normalizePickupText, parsePickupCredentials, onlineBrand, resolveOnlineTextBrand, trimOnlineMealField } from "../services/meal/pickup-parser";
import { chineseParentheses, prepareOnlineMeal, mealFromModel, onlineMealRequiresQR, readLuckinPickupQR, recognizeMealImage, recognizeMealText }
  from "../services/meal/recognize";
import { decodeMealQRs } from "../services/meal/qr";
import { alternateMealArtwork, clampCapsuleBackgroundHex, computeLuminance, MAX_CAPSULE_LUMINANCE, hasTeaArtworkCue, refreshMealCode, resolvePickupVisualStyle } from "../services/meal/pickup-artwork";
import { PARCEL_STATUS_CAPSULE_TONES } from "../services/status-tones.generated";
import { completeMeal, currentLuckinDraft, currentMeal, putMealObservations, readMeals, stageLuckinDraft, updateMeals,
  type MealEnvelope, type MealSession } from "../services/meal/records";
import { applyMealPage, applyMealReceipt, mealPullRequest, prepareMealBatch, recoverMealConflict } from "../services/meal/cloud";
import { mealCompactCode } from "../services/parcel-pickup";

{
  const box = { x: 0.2, y: 0.3, width: 0.2, height: 0.05 };
  const tag = { content: "0058", boundingBox: box };
  const otherRow = { ...tag, boundingBox: { ...box, y: 0.4 } };
  const conflict = { ...tag, content: "0059" };
  const missing = { ...tag, boundingBox: { ...box, width: 0 } };
  const invalid = { ...tag, boundingBox: { ...box, y: NaN } };
  assert.deepEqual(uniqueVisionCandidates([tag, { ...tag }, otherRow, conflict, missing, missing, invalid, invalid]),
    [tag, otherRow, conflict, missing, missing, invalid, invalid]);
}

const raw = JSON.parse(readFileSync(new URL("../../../pickup-rules.json", import.meta.url), "utf8"));
const rules = { raw, parsed: createPickupRuntime(raw) };

{
  let supplementalReads = 0;
  const hit = resolveOnlineTextBrand(rules.parsed, {
    brandName: "JPG Coffee", brandContext: "", merchantName: "示例广场店",
    productName: "冰美式", productSpec: "",
    get candidateLines() { supplementalReads++; return ["瑞幸咖啡"]; },
    codeFallback: () => { throw new Error("Unexpected code fallback"); },
    redemptionFallback: () => { throw new Error("Unexpected redemption fallback"); },
  });
  assert.equal(hit?.id, "jpgcoffee");
  assert.equal(supplementalReads, 0, "A strong explicit brand does not prepare OCR fallback slots");
}
const jpgCoffee = (evidenceText: string) => resolvePickupVisualStyle(raw, {
  brandId: "jpgcoffee", productName: "美式", evidenceText,
});
const defaultCoffee = jpgCoffee("");
assert.equal(defaultCoffee.artworkAsset, "aod_static_coffee_common_cold.webp");
const hotCoffee = alternateMealArtwork(defaultCoffee)!;
assert.equal(hotCoffee, "aod_static_coffee_common_hot.webp");
assert.equal(alternateMealArtwork({ ...defaultCoffee, artworkAsset: hotCoffee }), defaultCoffee.artworkAsset);
assert.equal(jpgCoffee("热").artworkAsset, hotCoffee);
assert.equal(alternateMealArtwork(jpgCoffee("热")), undefined);
assert.equal(alternateMealArtwork(jpgCoffee("去冰")), undefined);
assert.equal(alternateMealArtwork(resolvePickupVisualStyle(raw, {
  brandId: "chayanyuese", productName: "幽兰拿铁", evidenceText: "",
})), undefined, "fixed brand artwork has no temperature switch");
const now = Date.UTC(2026, 10, 19, 0);
const width = 1179, height = 1050;
function candidates(rows: readonly [string, number, number?, number?][]) {
  return rows.map(([content, top, left = 30, right = 540]) => ({
    content, boundingBox: { x: left / width, y: 1 - (top + 30) / height, width: (right - left) / width, height: 30 / height },
  }));
}

{
  for (const [badge, spec, expected] of [
    ["", "", ""], ["(热员)", "冰沙", "cold"], ["（热卖）", "", ""], ["(热销)", "去冰", "cold"],
    ["（热）", "", "hot"], ["（热饮）", "冰沙", ""],
  ]) {
    const lines = ["订单详情", "取餐码 Q4372", "制作中", "云桥示例店", "冰柠・茉莉乳茶", "¥20", badge, spec].filter(Boolean);
    const page = candidates(lines.map((line, i) => [line, 40 + i * 50]));
    const drink = recognizeMealText(page, width, height, now, [], rules).meals[0];
    assert.equal(drink.payload.productName, "冰柠·茉莉乳茶");
    assert.equal(drink.payload.drinkTemperature ?? "", expected);
    assert.equal(!!alternateMealArtwork(drink.artwork), !expected);
  }
}
{
  const checkedBrand = (pickupCode: string, productName: string, label: string, brand: string | null = null,
    onlineCode = pickupCode, other = "") => {
    const lines = ["订单详情", (label === "取单号" ? label : "取餐码") + " " + pickupCode, "制作中",
      label === "取单号" ? "" : label, "云桥示例店", productName, "¥20", other].filter(Boolean);
    const page = candidates(lines.map((line, i) => [line, 40 + i * 50]));
    const fields = { brand, pickupCode: onlineCode, productName, merchantName: "云桥示例店" };
    return recognizeMealText(page, width, height, now, [], rules, fields).meals[0]?.payload.brandId;
  };
  for (const [code, product, label, expected] of [
    ["S4631", "冷萃咖啡", "取餐门店", "bluebottle"],
    ["GC4631", "冷萃咖啡", "", "gridcoffee"],
    ["P4631", "冷萃咖啡", "", "mstand"],
    ["M4631", "冷萃咖啡", "", "manner"],
    ["S4631", "冷萃咖啡", "", "jpgcoffee"],
    ["Q4631", "茉莉轻乳茶", "", "quchashan"],
    ["B4631", "老红糖珍珠", "", "baozhugong"],
    ["T4631", "椰子水", "取单号", "yee3"],
  ]) {
    assert.equal(checkedBrand(code, product, label), expected, code + label);
    const conflict = expected === "manner" ? "M Stand" : "Manner";
    assert.equal(checkedBrand(code, product, label, conflict), expected, code + label);
  }
  for (const label of ["取餐门店", "取饗门店", "取餈门店", "取 餈 门 店"]) {
    const lines = ["订单详情", "取餐号", "S4631", "制作中", label, "◎ 云桥示例店 ＞", "冷萃咖啡", "¥20"];
    const page = candidates(lines.map((line, i) => [line, 40 + i * 50]));
    const local = recognizeMealText(page, width, height, now, [], rules).meals[0].payload;
    assert.deepEqual([local.brandId, local.code, local.merchantName], ["bluebottle", "S4631", "云桥示例店"]);
    assert.equal(checkedBrand("S4631", "冷萃咖啡", label, "Manner"), "bluebottle");
  }
  for (const label of ["取餐门店：", "取餈门店", "取 饗 门 店 ", "取䬸门店: ", "取餈门店拿铁"]) {
    const inline = label.endsWith("拿铁") ? label : label + "◎ 云桥示例店 ＞";
    const lines = ["订单详情", "取餐码 S4631", "制作中", inline, "冷萃咖啡", "¥20"];
    const page = candidates(lines.map((line, i) => [line, 40 + i * 50]));
    const local = recognizeMealText(page, width, height, now, [], rules).meals[0].payload;
    if (inline === label) {
      assert.equal(local.brandId, "jpgcoffee");
      continue;
    }
    assert.deepEqual([local.brandId, local.code, local.merchantName, local.productName],
      ["bluebottle", "S4631", "云桥示例店", "冷萃咖啡"]);
    for (const pickupCode of ["S4631", "S4632"]) {
      const online = { brand: "Manner", pickupCode, productName: "冷萃咖啡", merchantName: "云桥示例店" };
      assert.equal(recognizeMealText(page, width, height, now, [], rules, online).meals[0].payload.brandId,
        pickupCode === local.code ? "bluebottle" : "manner");
    }
  }
  assert.equal(checkedBrand("S4631", "冷萃咖啡", "取饗门店"), "bluebottle");
  assert.equal(checkedBrand("S4631", "冷萃咖啡", "取餐门店", "M Stand"), "bluebottle");
  assert.equal(checkedBrand("S4631", "冷萃咖啡", "取饗门店", "Manner"), "bluebottle");
  assert.equal(checkedBrand("S4631", "冷萃咖啡", "取餐门店", "M Stand", "S4631", "M Stand"), "mstand");
  assert.equal(checkedBrand("S4631", "冷萃咖啡", "取餐门店", "Manner", "S4632"), "manner");
  assert.equal(checkedBrand("S4631", "冷萃咖啡", "取餐门店", "Manner", "S4631", "取餐码 S4632"), "manner");
  assert.equal(checkedBrand("S4631", "示例果汁", "取餐门店", "Manner"), "manner");
  assert.equal(checkedBrand("S4631", "冷萃咖啡", "取餐门店", "茶颜悦色"), "chayanyuese");
  assert.equal(checkedBrand("S4631", "冷萃咖啡", "取餐门店", "云桥小馆"), "pickup");
  assert.equal(checkedBrand("S4631", "冷萃咖啡", "取餐门店", null, "S4632"), "pickup");
  assert.equal(checkedBrand("S4631", "冷萃咖啡", "取餐门店", null, "S4631", "取餐码 S4632"), "pickup");
  for (const code of ["S4631", "P4631", "Q4631", "B4631", "T4631", "E4631"]) {
    assert.equal(checkedBrand(code, "示例果汁", "取餐门店"), "pickup", code);
  }
  assert.equal(checkedBrand("T4631", "椰子水", ""), "pickup");
  assert.equal(checkedBrand("T4631", "示例果汁", "取单号"), "pickup");
}

{
  const fields = { brand: "奈雪", pickupCode: "5631", productName: "茉莉初雪" };
  const page = candidates([["订单详情", 40], ["取餐成功，祝您用餐愉快", 90], ["云桥示例店", 140],
    ["不加糖巴西莓美颜杯", 220], ["¥20", 260], ["茉莉初雪/中杯500ml/少少冰沙 x1", 320],
    ["实付 ¥20", 400], ["取单号 5631", 460]]);
  const meal = recognizeMealText(page, width, height, now, [], rules, fields).meals[0];
  assert.equal(meal?.payload.productName, "不加糖巴西莓美颜杯");
}
{
  const spec = "茉莉初雪/100%甜味来自水果/中杯500ml/少少冰沙";
  const page = candidates([["订单详情", 40], ["取餐成功，祝您用餐愉快", 90], ["云桥示例店", 140],
    ["不加糖巴西莓美颜杯", 210], ["¥20", 250], ["SUPERFOOD", 290], ["超级", 330], [spec + " x1", 370],
    ["牛奶软吐司", 420], ["¥15.8 ¥0", 460], ["实付 ¥20", 520], ["取单号 5631", 580]]);
  const check = (productName: string, rows = page, pickupCode = "5631") => recognizeMealText(
    rows, width, height, now, [], rules, { brand: "奈雪", pickupCode, productName },
  ).meals[0]?.payload.productName;
  for (const product of [spec, spec + " x1", "牛奶软吐司", "茉莉初雪"]) {
    assert.equal(check(product), "不加糖巴西莓美颜杯");
  }
  assert.equal(check(spec, page, "5622"), spec);
  assert.equal(check("牛奶软吐司", page.filter(row => !row.content.startsWith("¥15"))), "牛奶软吐司");
}
{
  const fields = { brand: "麦当劳", pickupCode: "5621", merchantName: "云桥示例餐厅", productName: "鸡翅", totalAmount: "14" };
  const page = candidates([["订单详情", 40], ["取餐码", 90], ["5621", 140], ["可取餐", 220],
    ["麦当劳云桥示例餐厅", 280], ["鸡翅-2块 1份 ¥14", 340]]);
  const check = (rows: typeof page) => recognizeMealText(rows, width, height, now, [], rules, fields).meals[0]?.payload;
  assert.equal(check(page)?.merchantName, "麦当劳云桥示例餐厅");
  assert.equal(check(page)?.productName, "鸡翅-2块");
  assert.equal(check(page)?.totalAmount, "14");
  const combo = [...page.slice(0, 5), ...candidates([["超值双人套餐", 340], ["1 x 鸡翅", 380], ["1份 ¥25", 420]])];
  assert.equal(check(combo)?.productName, "超值双人套餐");
  const other = page.map(line => line.content === "5621" ? { ...line, content: "5622" } : line);
  for (const rows of [[], other, [...page, ...candidates([["取餐码", 550], ["5622", 600]])]]) {
    assert.equal(check(rows)?.merchantName, fields.merchantName);
    assert.equal(check(rows)?.productName, fields.productName);
    assert.equal(check(rows)?.code, fields.pickupCode);
  }
}
{
  const store = { brand: "KFC", pickupCode: "T1234", merchantName: "。 示例。广场店", productName: "示例套餐" };
  assert.equal(mealFromModel(store, now, rules)?.payload.merchantName, "示例。广场店");
  const storePage = candidates([["订单详情", 40], ["取餐号", 90], [store.pickupCode, 140], ["可取餐", 220],
    ["。 示例广场店", 280], [store.productName, 340], ["¥18", 340, 920, 1040]]);
  assert.equal(recognizeMealText(storePage, width, height, now, [], rules).meals[0]?.payload.merchantName, "示例广场店");
  const order = { pickupCode: "S1234", merchantName: "示例广场店", productName: "富士", productSpec: "冷" };
  for (const brandContext of ["会员J股优惠", "会员 J 股优惠"]) {
    const page = candidates([["订单详情", 40], ["取餐号", 90], [order.pickupCode, 140],
      ["可取餐", 220], [order.merchantName, 280], [order.productName, 340], ["¥18", 340, 920, 1040], [brandContext, 420]]);
    assert.equal(recognizeMealText(page, width, height, now, [], rules).meals[0]?.payload.brandId, "jpgcoffee");
    assert.equal(mealFromModel({ ...order, brandContext }, now, rules)?.payload.brandId, "jpgcoffee");
  }
  for (const brandContext of ["", "会员优惠"]) {
    assert.equal(mealFromModel({ ...order, brandContext }, now, rules)?.payload.brandId, "pickup");
  }
  assert.equal(mealFromModel({ ...order, brand: "M Stand", brandContext: "会员J股优惠" }, now, rules)?.payload.brandId, "mstand");
}

for (const label of ["「场」牌权益", "场牌权益"]) {
  const brandContext = "本单已享以下" + label;
  const order = { pickupCode: "P2041", merchantName: "示例广场店", productName: "斑斓椰子Dirty", productSpec: "200ml" }; // cjk-spacing-raw
  const page = candidates([["下单成功", 40], ["已下单", 100], [order.pickupCode, 145],
    ["制作中", 230], ["待取餐", 230, 580, 800], ["已完成", 230, 850, 1050], ["前方 6 杯 制作中", 300],
    [brandContext, 400], [order.merchantName, 550], [order.productName, 650], ["¥36", 650, 920, 1040],
    [order.productSpec, 705], ["共1件商品", 840]]);
  assert.equal(contentBrand(rules.parsed, brandContext)?.id, "mstand");
  for (const meal of [recognizeMealText(page, width, height, now, [], rules).meals[0],
    mealFromModel({ ...order, brandContext }, now, rules)]) {
    assert.equal(meal?.payload.brandId, "mstand");
    assert.equal(meal?.payload.code, order.pickupCode);
    assert.equal(meal?.artwork.artworkAsset, "aod_static_coffee_latte.webp");
  }
}

const firstPage = candidates([
  ["瑞幸咖啡", 40], ["精心制作中", 90, 30, 250], ["取餐码", 90, 900, 1050],
  ["万丰海岸城2楼平台店 (NO.17221)", 260, 30, 620],
  ["耶加雪菲·美式", 430, 250, 560], ["小黑杯/冰/不另外加糖", 490, 250, 650], ["共1件商品", 650, 30, 250],
]);
const order = recognizeMealText(firstPage, width, height, now, [], rules);
assert.deepEqual(order.meals, []);
assert.equal(order.draft?.payload.brandId, "ruixing");
assert.equal(order.draft?.payload.productName, "耶加雪菲·美式");
assert.equal(order.draft?.payload.merchantName, "万丰海岸城2楼平台店");
assert.equal(order.draft?.payload.itemCount, 1);
assert.equal(order.draft?.payload.status, "制作中");
assert.equal(order.draft?.payload.drinkTemperature, "cold");
assert.deepEqual(recognizeMealText([...firstPage, ...candidates([["订单已取消", 170]])], width, height, now, [], rules), { meals: [] });

const detailWithoutBrand = firstPage.slice(1);
const onlineLuckinDetail = { brand: "瑞幸咖啡" };
assert.equal(recognizeMealText(detailWithoutBrand, width, height, now, [], rules).draft, undefined);
const onlineDraft = recognizeMealText(detailWithoutBrand, width, height, now, [], rules, onlineLuckinDetail);
assert.deepEqual(onlineDraft.meals, []);
assert.equal(onlineDraft.draft?.payload.brandId, "ruixing");
assert.equal(onlineDraft.draft?.payload.productName, "耶加雪菲·美式");
assert.equal(recognizeMealText([...detailWithoutBrand, ...candidates([["订单已取消", 170]])],
  width, height, now, [], rules, onlineLuckinDetail).draft, undefined);
assert.equal(recognizeMealText([...detailWithoutBrand, ...candidates([["星巴克", 40]])],
  width, height, now, [], rules, onlineLuckinDetail).draft, undefined);
const codeWithoutBrand = candidates([["取餐码 482", 180], ["待取餐", 250]]);
assert.equal(recognizeMealText(codeWithoutBrand, width, height, now, [], rules).meals[0]?.payload.code, "482");
assert.deepEqual(recognizeMealText(codeWithoutBrand, width, height, now, [], rules, onlineLuckinDetail).meals, []);

const modal = candidates([["瑞幸咖啡", 100], ["取餐码 949", 180], ["待取餐", 250]]);
const second = (at: number, barcodes: string[]) => recognizeMealText(modal, width, height, at, barcodes, rules);
assert.deepEqual(second(now + 1, []).meals, []);
assert.deepEqual(second(now + 1, ["wrong-format"]).meals, []);
const match = second(now + 1, ["a1234567AA0="]).meals[0];
assert.equal(match?.payload.code, "949");
assert.equal(match?.payload.qrPayload, "a1234567AA0=");
assert.equal(match?.payload.brandId, "ruixing");

const luckinCodePage = [["精心制作中", 90], ["取餐码", 375, 460, 620]] as const;
const signedLuckinCodes = (rows: Parameters<typeof candidates>[0]) =>
  recognizeMealText(candidates(rows), width, height, now, ["a1234567AA0="], rules).meals.map(meal => meal.payload.code);
for (const amount of ["0.0", "O.0", "0.O", "O.O"]) {
  const rows = [...luckinCodePage, [amount, 485, 490, 580]] as const;
  assert.deepEqual(signedLuckinCodes(rows), [], amount);
  assert.deepEqual(signedLuckinCodes([...rows, ["482", 270, 463, 615]]), ["482"], amount);
}
assert.deepEqual(signedLuckinCodes([...luckinCodePage, ["O482", 270, 463, 615]]), ["O482"]);

const redemption = candidates([["待扫码核销", 60], ["霸王茶姬小主", 110], ["深圳前海壹方城游园会店", 210],
  ["幽兰拿铁", 400], ["小杯/冰", 450], ["共1件商品", 490], ["实付 00.50", 540]]);
const tea = (qr: string[]) => recognizeMealText(redemption, width, height, now, qr, rules).meals[0];
assert.equal(tea([]), undefined);
assert.equal(tea(["first", "second"]), undefined);
const decoded = tea([" SYNTHETIC QR ", " SYNTHETIC QR "])?.payload;
assert.equal(decoded?.brandId, "chayanyuese");
assert.equal(decoded?.code, "");
assert.equal(decoded?.productName, "幽兰拿铁");
assert.equal(decoded?.merchantName, "深圳前海壹方城游园会店");
assert.equal(decoded?.qrPayload, " SYNTHETIC QR ");
assert.equal(decoded?.totalAmount, "00.50");
assert.equal(decoded?.expiresAt, now + 7200000);
assert.equal(onlineMealRequiresQR({ productName: "幽兰拿铁" }, rules), true);
assert.equal(onlineMealRequiresQR({ brand: "茶颜悦色", pickupCode: "983", productName: "烟火易冷" }, rules), false);
assert.equal(onlineMealRequiresQR({ brand: "茶颜悦色", pickupCode: "   ", productName: "烟火易冷" }, rules), true);
assert.equal(onlineMealRequiresQR({ brand: "星巴克" }, rules), false);
{
  const order = { brand: "星巴克", productName: "示例拿铁", merchantName: "云桥示例店" };
  const phrase = "58.美好如初"; // cjk-spacing-raw
  for (const pickupCode of [null, "", phrase]) {
    const { meal, requiresQr } = prepareOnlineMeal({ ...order, pickupCode }, now, rules);
    assert.equal(requiresQr, false);
    assert.equal(meal?.payload.code, pickupCode || undefined);
    if (pickupCode) assert.equal(meal?.payload.brandId, "xingbake");
  }
}
{
  const fields = { brand: "混果汁", pickupCode: "T057", productName: "清心青提・青柑•鲜果‧青茶∙果汁⋅果冻·1.5L®" };
  const prepared = prepareOnlineMeal(fields, now, rules);
  assert.equal(prepared.meal?.payload.productName, "清心青提·青柑·鲜果·青茶·果汁·果冻·1.5L");
  assert.equal(fields.productName, "清心青提・青柑•鲜果‧青茶∙果汁⋅果冻·1.5L®");
}
assert.equal(mealFromModel({ brand: "星巴克", productName: "馥芮白®", pickupCode: "0123", productSpec: "大杯冰" }, now, rules)?.payload.productName, "馥芮白");
for (const [brand, brandContext, merchantName, expected] of [
  ["Blue Bottle", "取餐门店", "云桥示例店", "bluebottle"],
  ["M Stand", "", "云桥示例店", "mstand"],
  ["", "加入皮粉群", "云桥示例店", "peetscoffee"],
  ["麦当劳", "", "麦当劳云桥示例餐厅", "maidanglao"],
]) {
  const fields = { brand, brandContext, merchantName, pickupCode: "S4567", productName: "冷萃咖啡" };
  const payload = prepareOnlineMeal(fields, now, rules).meal?.payload;
  assert.equal(payload?.brandId, expected);
  assert.equal(payload?.merchantName, merchantName);
}
assert.equal(chineseParentheses("咖啡 (大杯) (L)"), "咖啡 （大杯） (L)");

const chayanOrdinaryScreen = [
  ...candidates([
    ["弦钰小主", 70, 60, 260],
    ["精心制作中", 170, 60, 320],
    ["预计 20:27~20:37 可取餐", 230, 60, 480],
    ["取餐码", 240, 880, 1000],
    ["中电软件园D3店 >", 380, 60, 420],
    ["烟火易冷", 520, 220, 420],
    ["丝滑 白脱版 | 450ml杯型 限时同价,免核销 | 下单立取,热,标准糖", 575, 220, 980],
    ["共1件商品, 实付 ¥16", 720, 600, 1020],
  ]),
  {
    content: "983",
    boundingBox: { x: 860 / width, y: 1 - (170 + 55) / height, width: (1020 - 860) / width, height: 55 / height },
  },
];
const chayanOrdinary = recognizeMealText(chayanOrdinaryScreen, width, height, now, [], rules).meals[0];
assert.equal(chayanOrdinary?.payload.brandId, "chayanyuese");
assert.equal(chayanOrdinary?.payload.brandName, "茶颜悦色");
assert.equal(chayanOrdinary?.payload.code, "983");
assert.equal(chayanOrdinary?.payload.merchantName, "中电软件园D3店");
assert.equal(chayanOrdinary?.payload.productName, "烟火易冷");
assert.equal(chayanOrdinary?.payload.drinkTemperature, "hot", "P2-1: strips productName 烟火易冷 before reading spec 热");
assert.equal(chayanOrdinary?.payload.status, "制作中");
assert.equal(chayanOrdinary?.payload.itemCount, 1);
assert.equal(chayanOrdinary?.payload.totalAmount, "16");
assert.equal(chayanOrdinary?.payload.qrPayload, undefined);

const chayanMisleadingUsername = recognizeMealText([
  ...candidates([
    ["霸王茶姬小主", 70, 60, 300],
    ["精心制作中", 170, 60, 320],
    ["取餐码", 240, 880, 1000],
    ["中电软件园D3店 >", 380, 60, 420],
    ["烟火易冷", 520, 220, 420],
    ["丝滑 白脱版 | 450ml杯型 限时同价,免核销 | 下单立取,热,标准糖", 575, 220, 980],
  ]),
  {
    content: "983",
    boundingBox: { x: 860 / width, y: 1 - (170 + 55) / height, width: (1020 - 860) / width, height: 55 / height },
  },
], width, height, now, [], rules).meals[0];
assert.equal(chayanMisleadingUsername?.payload.brandId, "chayanyuese", "username line is stripped before identifyBrand when no other brand is in remaining text");
assert.equal(chayanMisleadingUsername?.payload.code, "983");
assert.equal(chayanMisleadingUsername?.payload.productName, "烟火易冷");
assert.equal(chayanMisleadingUsername?.payload.drinkTemperature, "hot");

const chageeWithXiaozhuGreeting = recognizeMealText(candidates([
  ["霸王茶姬", 40, 60, 260],
  ["霸王茶姬小主", 90, 60, 300],
  ["取餐码 A018", 180, 60, 340],
  ["伯牙绝弦", 320, 60, 300],
]), width, height, now, [], rules).meals[0];
assert.equal(chageeWithXiaozhuGreeting?.payload.brandId, "bawangchaji", "I2-12: 霸王茶姬 in remaining text wins keyword competition after stripping ...小主");
assert.equal(chageeWithXiaozhuGreeting?.payload.brandName, "霸王茶姬");
assert.equal(chageeWithXiaozhuGreeting?.payload.code, "A018");

const gumingWithXiaozhuGreeting = recognizeMealText([
  ...candidates([
    ["古茗", 50, 60, 220],
    ["亲爱的小主", 110, 60, 280],
    ["取餐码", 240, 880, 1000],
  ]),
  {
    content: "612",
    boundingBox: { x: 860 / width, y: 1 - (170 + 55) / height, width: (1020 - 860) / width, height: 55 / height },
  },
], width, height, now, [], rules).meals[0];
assert.equal(gumingWithXiaozhuGreeting?.payload.brandId, "guming", "I2-12: 古茗 / 亲爱的小主 / 取餐码 resolves to 古茗");
assert.equal(gumingWithXiaozhuGreeting?.payload.brandName, "古茗");
assert.equal(gumingWithXiaozhuGreeting?.payload.code, "612");

const chayanOnlineFields = {
  brand: null,
  pickupCode: "983",
  merchantName: "中电软件园D3店 >",
  productName: "烟火易冷",
  productSpec: "丝滑 白脱版 | 450ml杯型 限时同价,免核销 | 下单立取,热,标准糖",
  waitTime: "预计 20:27~20:37 可取餐",
  itemCount: 1,
  totalAmount: "16",
};
assert.equal(onlineMealRequiresQR(chayanOnlineFields, rules), false);
const chayanFromModelWithOcr = mealFromModel(chayanOnlineFields, now, rules, chayanOrdinaryScreen);
assert.equal(chayanFromModelWithOcr?.payload.brandId, "chayanyuese");
assert.equal(chayanFromModelWithOcr?.payload.brandName, "茶颜悦色");
assert.equal(chayanFromModelWithOcr?.payload.code, "983");
assert.equal(chayanFromModelWithOcr?.payload.merchantName, "中电软件园D3店");
assert.equal(chayanFromModelWithOcr?.payload.productName, "烟火易冷");
assert.equal(chayanFromModelWithOcr?.payload.drinkTemperature, "hot");
assert.equal(chayanFromModelWithOcr?.payload.itemCount, 1);
assert.equal(chayanFromModelWithOcr?.payload.totalAmount, "16");
const chayanFromRecognizeWithModel = recognizeMealText(chayanOrdinaryScreen, width, height, now, [], rules, chayanOnlineFields).meals[0];
assert.equal(chayanFromRecognizeWithModel?.payload.brandId, "chayanyuese");
assert.equal(chayanFromRecognizeWithModel?.payload.code, "983");
assert.equal(chayanFromRecognizeWithModel?.payload.drinkTemperature, "hot");

// I2-5: On a genuine 待扫码核销 (or 扫码核销 / 请出示二维码) page, even if the online model returns
// brand 茶颜悦色 plus an invented text code, QR decoding is still required and the invented code is never saved.
const chayanInventedOnlineOnRedemption = {
  brand: "茶颜悦色",
  pickupCode: "11",
  merchantName: "深圳前海壹方城游园会店",
  productName: "幽兰拿铁",
};
assert.equal(onlineMealRequiresQR(chayanInventedOnlineOnRedemption, rules, redemption), true);
assert.equal(onlineMealRequiresQR({ ...chayanInventedOnlineOnRedemption, status: "请出示二维码" }, rules), true);
assert.deepEqual(
  recognizeMealText(redemption, width, height, now, [], rules, chayanInventedOnlineOnRedemption).meals,
  [],
  "I2-5: without a decoded QR, invented text code 11 on 待扫码核销 page is rejected",
);
const chayanRedemptionWithOnlineInventedCode = recognizeMealText(
  redemption,
  width,
  height,
  now,
  [" SYNTHETIC QR "],
  rules,
  chayanInventedOnlineOnRedemption,
).meals[0];
assert.equal(chayanRedemptionWithOnlineInventedCode?.payload.brandId, "chayanyuese");
assert.equal(chayanRedemptionWithOnlineInventedCode?.payload.code, "");
assert.equal(chayanRedemptionWithOnlineInventedCode?.payload.status, "待核销");
assert.equal(chayanRedemptionWithOnlineInventedCode?.payload.qrPayload, " SYNTHETIC QR ");

{
  const header = "星巴克中国-啡快", label = "取单口令";
  const code = "62.春风入杯", other = "63.星光入梦"; // cjk-spacing-raw
  const order = ["啡快订单商品", "青柠拿铁", "确认取单", "我也点一杯"];
  const readOrder = (lines: string[], offset = false) => recognizeMealText(
    candidates(lines.map((line, i) => [line, 40 + 50 * i, offset && i === 2 ? 600 : 30, offset && i === 2 ? 840 : 540])),
    width, height, now, [], rules,
  ).meals.map(({ payload }) => [payload.brandId, payload.code]);
  for (const lines of [
    [header, label, code, ...order],
    ...["口令", "取单口令", "取餐口令", "啡快口令"].map(title => [header, title, code]),
    [header, label, "晒口令 →", code],
    [header, "取 单　口 令：", code, "制作中", label, code],
    [header, label, code, ...order, label, code],
    [header, label, code, ...order, "晒口令"],
  ]) assert.deepEqual(readOrder(lines), [["xingbake", code]], lines.join(" / "));
  for (const lines of [
    [label, code, ...order], [label, code, "制作中"],
    [header, label, "8866", "制作中"], [header, label, "62", ...order], [header, label, ...order],
    [header, label, "青柠拿铁", code, "制作中"],
    [header, label, code, other, ...order], [header, label, code, ...order, other],
    [header, label, code, ...order, "啡快口令", other],
    [header, label, code, ...order, label, other], [header, label, code, "制作中", "取餐码 7041"],
    [header, label, code, ...order, label + ":" + other], [header, label, code, ...order, "口令：" + other],
    [header, label, code, ...order, "已取消"],
    [header, "口令", code, "啡快口令", other],
    [header, "啡快口令", code, "制作中", "输入口令领取"],
    ...["登录验证", "输入口令领取", "登录口令", "支付口令", "活动口令"].map(word => [header, label, code, "制作中", word]),
  ]) assert.deepEqual(readOrder(lines), [], lines.join(" / "));
  assert.deepEqual(readOrder([header, label, code, ...order], true), [], "the passphrase belongs below its own label");
  const inlineCode = "29.落日微风", alternative = "30.云影听风"; // cjk-spacing-raw
  for (const title of ["取单口令", "取餐口令", "口令", "啡快口令", "啡快™ 口令"]) {
    for (const suffix of ["：" + inlineCode, " " + inlineCode, ":“" + inlineCode.replace(".", "·") + "”"]) {
      assert.deepEqual(readOrder([header, title + suffix, "青柠咖啡", "x1"]), [["xingbake", inlineCode]], title + suffix);
    }
  }
  const inline = "取餐口令 " + inlineCode;
  assert.deepEqual(readOrder([header, inline, "口令", inlineCode]), [["xingbake", inlineCode]]);
  for (const conflict of ["登录验证", "输入口令领取", "活动口令", "已取消", "已退款",
    "取餐码 7056", "取单口令：" + alternative, alternative]) {
    assert.deepEqual(readOrder([header, inline, conflict]), [], conflict);
  }
  assert.deepEqual(readOrder([header, "取餐口令 29"]), []);
  assert.deepEqual(readOrder([header, "取单口令 " + inlineCode, "口令", alternative]), []);
}

// The Android scenario union uses this order summary and its distinct product row.
for (const label of ["口令", "创快口令", "啡快™ 口令"]) {
  const meals = recognizeMealText(candidates([
    [label, 90, 30, 170], ["畔快", 92, 258, 340], ["83.春风有信", 148, 30, 275], // cjk-spacing-raw
    ["制作中,预计取餐时间 11:24", 260, 30, 440], ["榛果拿铁", 352, 140, 300],
    ["使用12★-¥38", 385, 140, 300], ["大杯热/原萃浓缩/全脂牛奶/经典浓缩(深", 418, 140, 540], // cjk-spacing-raw
    ["烘)/浓缩份数/标准搅打稀奶油", 450, 140, 420], ["￥41¥3", 482, 460, 558],
    ["星巴克(云桥示例店)提供会议...", 990, 30, 560],
  ]), width, height, now, [], rules).meals;
  assert.deepEqual(meals.map(({payload}) => [payload.code, payload.merchantName, payload.productName]),
    [["83.春风有信", "云桥示例店", "榛果拿铁"]], label); // cjk-spacing-raw
}
for (const [first, second] of [["¥ 35", "¥ 24"], ["83.春风有信", "84.山水相逢"]]) { // cjk-spacing-raw
  assert.equal(recognizeMealText(candidates([
    ["创快口令", 90, 30, 170], ["畔快", 92, 258, 340], [first, 148, 30, 260], [second, 202, 30, 260],
    ["制作中", 300, 30, 180], ["星巴克(云桥示例店)", 600, 30, 460],
  ]), width, height, now, [], rules).meals.length, 0, "ambiguous or missing code");
}
assert.equal(recognizeMealText(candidates([
  ["星巴克", 20], ["口令", 90], ["83.春风有信", 148], ["登录验证", 200], // cjk-spacing-raw
]), width, height, now, [], rules).meals.length, 0, "login is not a pickup");
for (const label of ["活动口令", "登录口令", "支付口令", "晒口令"]) {
  assert.equal(recognizeMealText(candidates([
    [label, 90, 30, 170], ["83.春风有信", 150, 30, 260], // cjk-spacing-raw
    ["制作中", 250, 30, 180], ["星巴克(云桥示例店)", 600, 30, 460],
  ]), width, height, now, [], rules).meals.length, 0, label);
}

const starbucks = recognizeMealText(candidates([
  ["啡快口令", 90, 30, 180], ["“2./心间有彩虹”", 140, 30, 360], ["制作中,预计取餐时间 11:24", 250, 30, 420],
  ["星巴克(深圳沙井海岸城店)提供会议/茶歇... >", 520, 30, 600],
  ["广东省深圳市宝安区新桥街道万丰中路与丰山三路交界处海岸...", 580, 30, 720],
  ["太妃榛果拿铁", 680, 30, 300], ["女2杯饮品或1饮1食品套餐7折券-¥ 24.6", 750, 30, 600], ["X2", 810, 30, 90],
  ["大怀热/原萃浓缩/全脂牛奶/经典浓缩 (深烘)/经典糖/标", 880, 30, 720],
  ["准搅打稀奶油/少少甜/浓缩份数", 930, 30, 480], ["指定套餐7折析余 O次", 980, 30, 360], ["晒口令", 90, 520, 650],
]), width, height, now, [], rules).meals[0]?.payload;
assert.equal(starbucks?.brandId, "xingbake");
assert.equal(starbucks?.code, "2.心间有彩虹");
assert.equal(starbucks?.merchantName, "深圳沙井海岸城店");
assert.equal(starbucks?.productName, "太妃榛果拿铁");

assert.deepEqual(parsePickupCredentials({ blocks: [], recognizedAtMs: now, screenWidth: width }, rules.parsed), []);

const pixels = (grids: string[][]) => {
  const scale = 5, margin = 16;
  const width = 400, height = 180;
  const rgba = new Uint8ClampedArray(width * height * 4).fill(255);
  for (const [index, grid] of grids.entries()) for (const [y, row] of grid.entries()) {
    for (const [x, bit] of [...row].entries()) {
      if (bit !== "1") continue;
      for (let dy = 0; dy < scale; dy++) for (let dx = 0; dx < scale; dx++) {
        const pixel = ((y * scale + margin + dy) * width + x * scale + margin + index * 180 + dx) * 4;
        rgba.fill(0, pixel, pixel + 3);
      }
    }
  }
  return decodeMealQRs(rgba, width, height);
};
const qr0 = `
00000000000000000000000
01111111010001010000010
01000001000100010000110
01011101010101001101010
01011101000100010000100
01011101011010111101110
01000001001011100111000
01111111000110110110010
00000000010010100110100
01101001011101011000010
01111110001000010111100
01101101011101000100010
01000010010100011001100
01010101000110000100100
00000000001011000000000
01111111010101011111110
01000001001001010000010
01011101011001010111010
01011101000111010111010
01011101000100010111010
01000001010110010000010
01111111001000011111110
00000000000000000000000
`.trim().split("\n");
const qr1 = `
00000000000000000000000
01111111011101001000000
01000001001011110000010
01011101010101010010000
01011101010111111001000
01011101011110001001100
01000001011100000111010
01111111001110001010100
00000000011001001101010
01000111010001010011100
00110000101011101111100
00111001001001010001100
00001100101111001001000
01011111000110011111000
00000000011000000000000
01111111010101011111110
01000001011110010000010
01011101010101010111010
01011101010110010111010
01011101011001010111010
01000001000101010000010
01111111000100011111110
00000000000000000000000
`.trim().split("\n");
assert.deepEqual(pixels([]), []);
assert.deepEqual(pixels([qr0]), ["00-SYNTH-A"]);
assert.deepEqual(pixels([qr0, qr0]), ["00-SYNTH-A"]);
assert.deepEqual(new Set(pixels([qr0, qr1])), new Set(["00-SYNTH-A", " 00-SYNTH-B "]));

const memory = new Map<string, unknown>();
installSharedFileMock(memory);
const localArtworkScope = "c".repeat(64);
const artworkObservation = {
  payload: { brandId: "jpgcoffee", productName: "美式", code: "S123",
    createdAt: now, expiresAt: now + 60_000 },
  artwork: { ...defaultCoffee, brandColor: undefined, codeColor: "#BD6D60" },
};
const [artworkId] = putMealObservations(localArtworkScope, [artworkObservation], true);
const cardsFile = readFileSync(new URL("../services/meal/cards.ts", import.meta.url), "utf8");
const cardsService = stripTypeScriptTypes(cardsFile, {mode: "transform"})
  .replace(/^import[\s\S]*?;\n/gm, "").replace(/^export /gm, "");
const cards = runInNewContext(cardsService + "\n;({ mealCard, mealRedemption, toggleMealCup });", {
  currentMeal, readMeals, updateMeals, alternateMealArtwork, hasTeaArtworkCue, refreshMealCode, resolvePickupVisualStyle, mealCompactCode,
  trimOnlineMealField,
  mealCredentialScope: () => localArtworkScope, cachedMealRules: () => rules,
}) as typeof import("../services/meal/cards");
const firstCup = cards.mealCard(localArtworkScope, artworkId, readMeals(localArtworkScope), now)!;
assert.equal(firstCup.mealStyle?.artworkAsset, defaultCoffee.artworkAsset);
assert.equal(firstCup.mealStyle?.codeColor, defaultCoffee.codeColor);
assert.equal(firstCup.artworkSwitchable, true);
assert.equal(cards.toggleMealCup(firstCup, now), true);
assert.equal(readMeals(localArtworkScope).style[artworkId].artworkAsset, hotCoffee);
assert.equal(readMeals(localArtworkScope).edits[artworkId].payload.drinkTemperature, "hot");
assert.equal(cards.toggleMealCup(firstCup, now), false, "a stale tap cannot overwrite the newly selected cup");
const selectedCup = cards.mealCard(localArtworkScope, artworkId, readMeals(localArtworkScope), now)!;
assert.equal(cards.toggleMealCup(selectedCup, now), true);
assert.equal(readMeals(localArtworkScope).style[artworkId].artworkAsset, defaultCoffee.artworkAsset);
assert.deepEqual(readMeals(localArtworkScope).edits[artworkId].payload, { ...artworkObservation.payload, drinkTemperature: "cold" });
{
  const pickup = (contacts: string[], nickname: string, spec = "", withProduct = true) => {
    const rows: [string, number, number?, number?][] = [
      ["星巴克中国-啡快", 40], ["取单口令", 100], ["29.落日微风", 150], // cjk-spacing-raw
      ["星巴克（合成广场店）提供会议/茶歇咖啡套餐定", 220],
      ...contacts.map((line, i): [string, number] => [line, 270 + 45 * i]),
      ["合成省合成市合成区合成街道", 410], [nickname + (withProduct ? "的啡快订单商品" : " 的 啡 快 订 单 商 品"), 470],
    ];
    if (withProduct) rows.push(["青柠拿铁", 530, 170, 320]);
    rows.push(["x2", 530, 485, 540]);
    if (spec) rows.push([spec, 590]);
    return recognizeMealText(candidates(rows), width, height, now, [], rules).meals[0];
  };
  for (const heading of [["合成冰拿铁的啡快订单", "商品"], ["合成冰拿铁的啡快", "订单商品"],
    ["合成冰拿铁的", "啡快订单商品"], ["合成冰拿铁", "的啡快订单商品"],
    ["合成冰拿铁的啡快订单商品："], ["合成冰拿铁的啡快订单商品 (2)"]]) {
    const rows = ["星巴克中国-啡快", "取单口令", "29.落日微风", "星巴克（合成广场店）", ...heading]; // cjk-spacing-raw
    const read = (...items: string[]) => recognizeMealText(
      candidates([...rows, ...items].map((text, i) => [text, 40 + i * 50])), width, height, now, [], rules).meals[0];
    assert.equal(read("x2").payload.productName, "");
    const neutral = read("青柠拿铁", "x2");
    assert.equal(neutral.payload.productName, "青柠拿铁");
    assert.ok(alternateMealArtwork(neutral.artwork));
    assert.equal(read("青柠拿铁", "x2", "大杯热").payload.drinkTemperature, "hot");
  }
  const contact = ["制-联系电话：0000-00000000"];
  const order = pickup(contact, "合成冰美式");
  assert.equal(order.payload.productName, "青柠拿铁");
  assert.equal(order.payload.merchantName, "合成广场店");
  assert.equal(order.payload.drinkTemperature, undefined);
  const [id] = putMealObservations(localArtworkScope, [order], true);
  const card = () => cards.mealCard(localArtworkScope, id, readMeals(localArtworkScope), now)!;
  assert.equal(card().title, "青柠拿铁");
  assert.equal(card().artworkSwitchable, true);
  for (const temp of ["hot", "cold"]) {
    assert.equal(cards.toggleMealCup(card(), now), true);
    assert.equal(readMeals(localArtworkScope).edits[id].payload.drinkTemperature, temp);
  }
  for (const parts of [contact, ["制-联系", "电话：0000-00000000"], ["联系电话：", "0000-00000000"]]) {
    const missing = pickup(parts, "合成热巧", "", false);
    assert.equal(missing.payload.productName, "");
    assert.equal(missing.payload.drinkTemperature, undefined);
  }
  assert.equal(pickup(["店内公告"], "合成昵称").payload.productName, "青柠拿铁");
  const noItem = ["星巴克中国-啡快", "取单口令", "29.落日微风", "星巴克（合成广场店）", "合成热饮 的 啡 快 订 单 商 品", "x2"]; // cjk-spacing-raw
  const empty = recognizeMealText(candidates(noItem.map((line, i) => [line, 40 + i * 50])),
    width, height, now, [], rules).meals[0];
  assert.equal(empty.payload.productName, "");
  assert.equal(empty.payload.drinkTemperature, undefined);
  assert.equal(pickup(contact, "合成冰美式", "热").payload.drinkTemperature, "hot");
  assert.equal(pickup(contact, "合成热巧", "去冰").payload.drinkTemperature, "cold");
}
// The compact Dynamic Island mirrors Pipi's status-bar capsule; the card keeps the full code.
const starbucksScope = "d".repeat(64);
const [starbucksId] = putMealObservations(starbucksScope, [{
  payload: { brandId: "xingbake", brandName: "Starbucks", productName: "太妃榛果拿铁", code: "96.笑一个吧",
    createdAt: now, expiresAt: now + 60_000 },
  artwork: defaultCoffee,
}], true);
const starbucksCard = cards.mealCard(starbucksScope, starbucksId, readMeals(starbucksScope), now)!;
assert.equal(starbucksCard.code, "96.笑一个吧", "the Lock Screen, expanded island and copy keep the full code");
assert.equal(starbucksCard.mealCompactCode, "96.笑一个吧", "R46: the compact island shows the full Starbucks code");
const scope = "a".repeat(64);
stageLuckinDraft(scope, order.draft!, true);
assert.equal(currentLuckinDraft(scope, now + 1)?.automaticRescan, true);
assert.equal(currentLuckinDraft("b".repeat(64), now + 1), undefined);
assert.deepEqual(readMeals(scope).edits, {}, "a first-page draft is never uploaded");
const [picked] = putMealObservations(scope, [match!], true);
assert.equal(readMeals(scope).luckinDraft, undefined);
assert.equal(currentMeal(readMeals(scope), picked, now)?.productName, "耶加雪菲·美式");
assert.equal(currentMeal(readMeals(scope), picked, now)?.qrPayload, "a1234567AA0=");
const luckinCard = cards.mealCard(scope, picked, readMeals(scope), now);
assert.equal(luckinCard?.code, "949");
assert.equal(luckinCard?.mealCompactCode, "949");
assert.equal(luckinCard?.hasMealQR, true);
assert.equal(cards.mealRedemption(match!.payload)?.title, "取餐码");
assert.equal(cards.mealRedemption(match!.payload)?.prompt, "请扫码取餐");
assert.equal(cards.mealRedemption({ ...match!.payload, code: "0949" })?.label, "0949");
assert.equal(cards.mealRedemption({ ...match!.payload, code: "" })?.label, "待取餐");
const [redeem] = putMealObservations(scope, [tea([" SYNTHETIC QR "])!], true);
const redemptionCard = cards.mealCard(scope, redeem, readMeals(scope), now);
assert.equal(redemptionCard?.code, "待核销");
assert.equal(redemptionCard?.mealCompactCode, "幽兰拿铁", "the island follows Pipi's QR-only Chayan capsule");
assert.equal(redemptionCard?.hasMealQR, true);
assert.equal(cards.mealRedemption(decoded!)?.title, "核销码");
assert.equal(cards.mealRedemption(decoded!)?.payload, " SYNTHETIC QR ");
assert.equal(cards.mealRedemption(decoded!)?.prompt, "请扫码核销");
const chayanOrdinaryScope = "e".repeat(64);
const [chayanOrdinaryId] = putMealObservations(chayanOrdinaryScope, [chayanOrdinary!], true);
const chayanOrdinaryCard = cards.mealCard(chayanOrdinaryScope, chayanOrdinaryId, readMeals(chayanOrdinaryScope), now);
assert.equal(chayanOrdinaryCard?.code, "983", "exempt-verification Chayan displays the copyable numeric code");
assert.equal(chayanOrdinaryCard?.mealCompactCode, "983", "Dynamic Island compact capsule shows 983 for ordinary Chayan");
assert.equal(chayanOrdinaryCard?.hasMealQR, false);
assert.equal(cards.mealRedemption(chayanOrdinary!.payload), undefined);
assert.equal(cards.mealRedemption({ ...chayanOrdinary!.payload, qrPayload: " SYNTHETIC QR " }), undefined,
  "ordinary Chayan with a numeric pickup code never degrades to 待核销");
assert.equal(currentMeal(readMeals("b".repeat(64)), picked, now), undefined);
stageLuckinDraft(scope, order.draft!);
assert.equal(currentLuckinDraft(scope, now + 1)?.automaticRescan, undefined);
assert.equal(currentLuckinDraft(scope, now + 120001), undefined);
const [separate] = putMealObservations(scope, [second(now + 120001, ["a1234567AA0="]).meals[0]], true);
assert.notEqual(currentMeal(readMeals(scope), separate, now)?.productName, "耶加雪菲·美式");
assert.equal(completeMeal(scope, picked, now + 5), true);
assert.equal(currentMeal(readMeals(scope), picked, now + 5), undefined);
assert.ok(currentMeal(readMeals(scope), separate, now + 5));

const id = (n: number) => "4d953a34-7399-5d91-a36b-" + String(n).padStart(12, "0");
const session: MealSession = { ownerId: "a".repeat(64), endpointId: "scripting-meal:" + "b".repeat(64), epoch: id(1),
  generation: 1, nextSequence: 1 };
const response = { ...session, ok: true, schemaVersion: 1, enabled: true };
const first = updateMeals(scope, state => ({ ...state, session }));
const initial = { ...response, mode: "snapshot", reset: true, cursor: 0, hasMore: false, pageToken: null, records: [] };
const empty = applyMealPage(first, first, initial);
assert.equal(mealPullRequest(empty).epoch, session.epoch, "an empty completed snapshot proceeds to delta");
const frozen = prepareMealBatch(empty, now + 6, id(20));
const batch = frozen.batch!;
assert.equal(batch.mutations[0].payload.completedAt, now + 5);
assert.equal(batch.mutations[0].lifecycle, "history");
assert.equal(prepareMealBatch(frozen, now + 100, id(21)).batch, batch);
const receipt = { ...response, nextSequence: 2, sequence: 1, results: [{ recordId: picked,
  mutationId: batch.mutations[0].mutationId, revision: 1, editedAt: now + 5, deleted: false }] };
const committed = applyMealReceipt(frozen, batch, receipt);
assert.equal(committed.cursor, 0);
assert.equal(committed.edits[picked], undefined);
assert.equal(committed.remote[picked].lifecycle, "history");
assert.equal(applyMealReceipt(committed, batch, receipt), committed);
const afterConflict = recoverMealConflict(frozen, batch, { ...response, error: "revision_conflict", requestId: batch.requestId,
  sequence: 1, requestGeneration: session.generation, mutationOutcome: "not_committed",
  conflicts: [{ recordId: picked, current: { recordId: picked, type: "meal_pickup", revision: 2, changedAt: now + 100,
    editedAt: now + 100, deleted: true, lifecycle: "active", historyAt: 0, reason: "user" } satisfies MealEnvelope }] });
assert.equal(afterConflict.edits[picked], undefined);
assert.equal(afterConflict.remote[picked].deleted, true);
assert.equal(afterConflict.batch, undefined);
const away = applyMealPage(committed, committed, { ...response, nextSequence: 2,
  mode: "snapshot", reset: true, cursor: 3, pageToken: "continuation", hasMore: true, records: [] });
assert.equal(away.cursor, 0, "hidden filtered pages cannot commit a partial reset");
assert.ok(away.remote[picked]);
assert.equal(mealPullRequest(away).pageToken, "continuation");

const advertised = applyMealPage(empty, empty, { ...response, mode: "delta", reset: false,
  cursor: 0, hasMore: false, records: [], mealTemperatureSupported: true });
assert.equal(mealPullRequest(advertised).epoch, "");
assert.equal(mealPullRequest(advertised).includeMealTemperature, true);
const knownMeal = mealFromModel({ brand: "JPG COFFEE", pickupCode: "SYN1", productName: "美式", productSpec: "热" }, now, rules)!;
assert.equal(knownMeal.payload.drinkTemperature, "hot");
assert.equal(alternateMealArtwork(knownMeal.artwork), undefined);
const remoteKnown = resolvePickupVisualStyle(raw, { brandId: "jpgcoffee", productName: "美式", evidenceText: "", drinkTemperature: "hot" });
assert.equal(remoteKnown.artworkAsset, hotCoffee);
assert.equal(alternateMealArtwork(remoteKnown), undefined);
const candidate = { ...empty, edits: { [id(70)]: { mutationId: id(71), editedAt: now, payload: knownMeal.payload } } };
assert.equal(prepareMealBatch(candidate, now, id(72)).batch?.mutations[0].payload.drinkTemperature, undefined);
const newBatch = prepareMealBatch({ ...candidate, session: advertised.session }, now, id(72)).batch!;
assert.equal(newBatch.includeMealTemperature, true);
assert.equal(newBatch.mutations[0].payload.drinkTemperature, "hot");

// Owner 2026-11-28 (§三, §四, §六, §七, §八): OKLCH <= 0.4857 clamping, all-white meal capsule ink,
// exact 3-brand meal button targets, and Plan 2 express capsule table compliance.
assert.equal(clampCapsuleBackgroundHex("#FFBC0D"), "#F0AD00"); // 麦当劳
assert.equal(clampCapsuleBackgroundHex("#C1E801"), "#A2C700"); // 混果汁
assert.equal(clampCapsuleBackgroundHex("#E3BA38"), "#DDB430"); // 去茶山
assert.equal(clampCapsuleBackgroundHex("#FFD100"), "#E1B300"); // 美团电影
assert.equal(clampCapsuleBackgroundHex("#FF0000"), "#FF0000"); // 霸王茶姬
assert.equal(clampCapsuleBackgroundHex("#FF6400"), "#FF6400"); // 打车

const runtimeBrands = (raw as { brands: Array<{ id: string; palette?: { buttonBg?: string } | null }> }).brands;
assert.equal(runtimeBrands.length, 40);
for (const brand of runtimeBrands) {
  const style = resolvePickupVisualStyle(raw, { brandId: brand.id, productName: "饮品", evidenceText: "" });
  assert.equal(style.buttonForegroundColor, "#FFFFFF", `expected white button ink for ${brand.id}`);
  const rgb = Number.parseInt(style.buttonColor.slice(1), 16);
  assert.ok(computeLuminance(0xff000000 + rgb) <= MAX_CAPSULE_LUMINANCE, `expected lum <= 0.4857 for ${brand.id}: ${style.buttonColor}`);
  if (brand.id === "maidanglao") assert.equal(style.buttonColor, "#F0AD00");
  else if (brand.id === "hunguozhi") assert.equal(style.buttonColor, "#A2C700");
  else if (brand.id === "quchashan") assert.equal(style.buttonColor, "#DDB430");
  else if (brand.id === "bawangchaji") assert.equal(style.buttonColor, "#FF0000");
}
for (const [label, [light, dark]] of Object.entries(PARCEL_STATUS_CAPSULE_TONES)) {
  assert.ok(computeLuminance(0xff000000 + light) <= MAX_CAPSULE_LUMINANCE, `light capsule ${label}`);
  assert.ok(computeLuminance(0xff000000 + dark) <= MAX_CAPSULE_LUMINANCE, `dark capsule ${label}`);
}

// §6.7: Real Peet's T6011 Vision OCR screenshot sample ("加入皮粉群 领饮品买一赠一劵") -> peetscoffee, T6011, 上海百联世纪B1店, 意式红心苹果美式 (¥33 beats ¥0 蜂蜜柠檬气泡美式)
const peetsT6011Candidates = ([
  [0.031, 0.016, 0.081, 0.112, "14:04"],
  [0.029, 0.018, 0.688, 0.082, "33分"],
  [0.029, 0.018, 0.801, 0.123, "：！！！56"],
  [0.078, 0.019, 0.419, 0.158, "订单详情"],
  [0.152, 0.018, 0.325, 0.353, "有任何问题，请联系我们～"],
  [0.183, 0.036, 0.360, 0.274, "T6011"],
  [0.181, 0.013, 0.666, 0.079, "取餐码"],
  [0.304, 0.013, 0.142, 0.085, "已支付"],
  [0.304, 0.013, 0.350, 0.085, "已接单"],
  [0.304, 0.013, 0.562, 0.082, "备餐中"],
  [0.304, 0.013, 0.773, 0.082, "已元成"],
  [0.353, 0.019, 0.246, 0.136, "去评价"],
  [0.353, 0.019, 0.615, 0.117, "开发票"],
  [0.459, 0.019, 0.085, 0.312, "上海百联世纪B1店"],
  [0.492, 0.015, 0.085, 0.710, "上海市上海市浦东新区上海市浦东新区张杨路982号B1"],
  [0.513, 0.015, 0.085, 0.256, "层G59-B01-1-007"],
  [0.471, 0.016, 0.849, 0.035, "C"],
  [0.603, 0.021, 0.101, 0.530, "加入皮粉群 领饮品买一赠一劵"],
  [0.629, 0.015, 0.101, 0.527, "为您提供咖啡知识分享/丰富的活动"],
  [0.654, 0.015, 0.262, 0.356, "扫码添加店长进入本店社群▶"],
  [0.735, 0.021, 0.243, 0.171, "我的等级"],
  [0.776, 0.015, 0.243, 0.233, "成长值：442/1000"],
  [0.737, 0.019, 0.804, 0.101, "227"],
  [0.762, 0.010, 0.871, 0.038, "三食"],
  [0.774, 0.015, 0.798, 0.110, "我的积分"],
  [0.830, 0.016, 0.082, 0.309, "本单加33成长值，加33积分"],
  [0.891, 0.018, 0.246, 0.287, "意式红心苹果美式"],
  [0.918, 0.018, 0.262, 0.498, "［标杯（约350ml），少冰，含气泡，大航海"],
  [0.938, 0.016, 0.265, 0.123, "家，半糖］"],
  [0.976, 0.018, 0.265, 0.268, "蜂蜜柠檬气泡美式"],
  [0.894, 0.016, 0.836, 0.079, "¥33"],
  [0.929, 0.012, 0.877, 0.041, "x1"],
  [0.978, 0.016, 0.858, 0.060, "¥0"],
] as const).map(([topNorm, hNorm, xNorm, wNorm, content]) => ({
  content,
  boundingBox: { x: xNorm, y: Math.max(0, 1 - topNorm - hNorm), width: wNorm, height: hNorm },
}));
const peetsT6011 = recognizeMealText(peetsT6011Candidates, 1179, 2556, now, [], rules);
assert.equal(peetsT6011.meals.length, 1);
assert.equal(peetsT6011.meals[0]?.payload.brandId, "peetscoffee");
assert.equal(peetsT6011.meals[0]?.payload.code, "T6011");
assert.equal(peetsT6011.meals[0]?.payload.merchantName, "上海百联世纪B1店");
assert.equal(peetsT6011.meals[0]?.payload.productName, "意式红心苹果美式");
assert.equal(peetsT6011.meals[0]?.payload.drinkTemperature, "cold");

// §6.7: Oct 9 brandless coffee sample E2040 ("瑰夏COMBO") resolves to unknown-brand coffee shop (NOT peetscoffee)
const oct9GeishaCandidates = candidates([
  ["订单详情", 40, 480, 680],
  ["E2040", 140, 420, 720],
  ["取餐码", 140, 760, 860],
  ["已支付 已接单 备餐中 已完成", 240, 120, 1020],
  ["去评价", 300, 260, 420],
  ["开发票", 300, 720, 880],
  ["深圳怀德万象汇", 410, 80, 420],
  ["瑰夏COMBO · 堂食限定", 540, 180, 620],
  ["¥46", 540, 920, 1040],
  ["[瑰夏(美式、拿铁)、可露丽]", 595, 180, 720],
  ["x1", 595, 960, 1040],
]);
const oct9Geisha = recognizeMealText(oct9GeishaCandidates, width, height, now, [], rules);
assert.equal(oct9Geisha.meals.length, 1);
assert.equal(oct9Geisha.meals[0]?.payload.brandId, "pickup", "brandless E2040 coffee sample resolves to unknown brand");
assert.equal(oct9Geisha.meals[0]?.payload.brandName, "咖啡", "B11-1: brandless coffee sample resolves generic category name 咖啡");
assert.notEqual(oct9Geisha.meals[0]?.payload.brandId, "peetscoffee");
assert.equal(oct9Geisha.meals[0]?.payload.code, "E2040");
assert.match(oct9Geisha.meals[0]?.artwork.artworkAsset ?? "", /^aod_static_coffee_/);

// Shared meal recognition and imported-card artwork contracts.
const brandParityFixture = JSON.parse(
  readFileSync(new URL("./fixtures/meal-brand-parity.v1.json", import.meta.url), "utf8"),
) as {
  schemaVersion: number;
  savedCardCases: readonly {
    id: string;
    brandId: string;
    brandName: string;
    product: string;
    savedAodAsset?: string;
    savedBackgroundAsset?: string;
    expectedCategory: string;
    expectedAodAsset?: string;
  }[];
  cases: readonly {
    id: string;
    localOnly?: boolean;
    skipBotReason?: string;
    modelBrand?: string;
    merchant?: string;
    productSpec?: string;
    hostMiniLabel?: string;
    supplementalText?: string;
    notes?: string;
    code: string;
    product: string;
    context: string;
    expectedBrandId: string;
    expectedBrandName: string;
    expectedCategory: string;
    expectedDrinkTemperature?: string;
    expectedProductName?: string;
    expectedMerchantName?: string;
    checkMerchantRow?: boolean;
    checkLocalPage?: boolean;
  }[];
};
assert.equal(brandParityFixture.schemaVersion, 1);
assert.equal(brandParityFixture.cases.length, 125);
const cottiWithoutCode = candidates([
  ["订单详情", 30], ["取餐码", 130], ["制作完成", 210], ["铂金精品美式", 330], ["摇优惠美式券", 430],
]);
assert.deepEqual(recognizeMealText(cottiWithoutCode, width, height, now, [], rules).meals, []);
assert.ok(!mealFromModel({ brand: "", brandContext: "摇优惠美式券", pickupCode: "", productName: "铂金精品美式" },
  now, rules, cottiWithoutCode));
assert.equal(brandParityFixture.savedCardCases.length, 11);
const savedArtworkCards = brandParityFixture.savedCardCases.map((entry, index) => ({
  recordId: id(100 + index), type: "meal_pickup" as const, revision: 1, changedAt: now,
  editedAt: now, deleted: false as const, lifecycle: "active" as const, historyAt: 0,
  // The cloud codec represents a missing brand as the generic pickup ID.
  payload: { brandId: entry.brandId || "pickup", brandName: entry.brandName, productName: entry.product,
    code: "SYN-A", createdAt: now, expiresAt: now + 60_000 },
}));
for (const [brandName, merchantName, productName] of [
  ["苏米诺·手作酸奶", "苏米诺·手作酸奶（南京示例天地）", "示例糯米酸奶"],
  ["椿田熟成茶行", "椿田熟成茶行南京示例广场店", "示例熟成薯丸"],
]) {
  const rows = ["订单详情", "取餐号", "0761", "已下单", "制作中", "待取餐", merchantName, productName, "¥20"];
  const page = candidates(rows.map((line, i) => [line, 40 + i * 50]));
  const local = recognizeMealText(page, width, height, now, [], rules).meals[0];
  const online = mealFromModel({ brand: "", pickupCode: "0761", merchantName, productName }, now, rules, page)!;
  for (const meal of [local, online]) {
    assert.deepEqual([meal.payload.brandId, meal.payload.brandName, meal.payload.merchantName], ["pickup", brandName, merchantName]);
    assert.match(meal.artwork.artworkAsset, /^aod_static_tea_common_/);
  }
  const sent = { ...savedArtworkCards[0], payload: online.payload };
  const imported = applyMealPage(empty, empty, { ...initial, records: [sent] });
  assert.match(cards.mealCard(scope, sent.recordId, imported, now)?.mealStyle?.artworkAsset ?? "", /^aod_static_tea_common_/);
}
const importedArtwork = applyMealPage(empty, empty, {
  ...response, mode: "delta", reset: false, cursor: 1, hasMore: false, records: savedArtworkCards,
});
for (const [index, entry] of brandParityFixture.savedCardCases.entries()) {
  const record = savedArtworkCards[index];
  // The current wire codec needs a brand ID; also render the blank values left by older local saves.
  const baseState = entry.brandId ? importedArtwork : {
    ...importedArtwork,
    remote: { ...importedArtwork.remote, [record.recordId]: { ...record, payload: { ...record.payload, brandId: "" } } },
  };
  const state = entry.savedAodAsset ? {
    ...baseState,
    style: {
      ...baseState.style,
      [record.recordId]: {
        ...resolvePickupVisualStyle(raw, {
          brandId: record.payload.brandId,
          brandName: record.payload.brandName,
          productName: record.payload.productName ?? "",
          evidenceText: "",
        }),
        artworkAsset: entry.savedAodAsset,
      },
    },
  } : baseState;
  const card = cards.mealCard(scope, record.recordId, state, now)!;
  assert.equal(card.mealStyle?.category, entry.expectedCategory, entry.id);
  if (entry.expectedAodAsset !== undefined) {
    assert.equal(card.mealStyle?.artworkAsset, entry.expectedAodAsset, entry.id);
  }
  if (entry.id === "generic_coffee_selects_coffee_art") {
    assert.match(card.mealStyle!.artworkAsset, /^aod_static_coffee_/);
    const hotRecord = { ...record, payload: { ...record.payload, drinkTemperature: "hot" as const } };
    const updated = applyMealPage(importedArtwork, importedArtwork, {
      ...response, mode: "delta", reset: false, cursor: 2, hasMore: false,
      records: [{ ...hotRecord, revision: 2, editedAt: now + 1, changedAt: now + 1 }],
    });
    const hotCard = cards.mealCard(scope, record.recordId, {
      ...updated, style: { ...updated.style, [record.recordId]: card.mealStyle! },
    }, now + 1)!;
    assert.equal(hotCard.mealStyle?.category, "coffee");
    assert.match(hotCard.mealStyle!.artworkAsset, /^aod_static_coffee_/);
    assert.notEqual(hotCard.mealStyle!.artworkAsset, card.mealStyle!.artworkAsset);
  }
}
assert.deepEqual(
  brandParityFixture.cases.filter((c) => c.localOnly).map((c) => c.id),
  ["known_keyword_photo_jpg"],
);
assert.deepEqual(
  rules.parsed.onlineBrandMatching.structuredFields,
  ["brandName", "brandContext", "merchantName", "productName", "productSpec"],
);
assert.deepEqual(rules.parsed.onlineBrandMatching.platformSupplementalSources.ios, ["candidateLines"]);
assert.deepEqual(rules.parsed.onlineBrandMatching.unlistedNamePreservationFields, ["brandName", "merchantName"]);
assert.equal(rules.parsed.onlineBrandMatching.evaluationSteps.length, 16);
for (const entry of brandParityFixture.cases) {
  const rows: [string, number, number?, number?][] = [];
  let y = 40;
  for (const line of entry.context.split("\n")) {
    rows.push([line, y]);
    if (line === "取餐码" || rules.parsed.postV2.codeFreeformLabel.matches(normalizePickupText(line))) {
      y += 50;
      rows.push([entry.code, y]);
    }
    y += 50;
  }
  rows.push([entry.product, y + 40, 180, 620], ["¥18", y + 40, 920, 1040]);

  if (entry.modelBrand !== undefined) {
    if (entry.hostMiniLabel) {
      // N-21: Deliveries iOS has no foreground hostApp input; mini-program headers appear in screenshot candidateLines.
      rows.unshift([entry.hostMiniLabel, 12]);
    }
    if (entry.supplementalText) {
      let sy = y + 110;
      for (const sLine of entry.supplementalText.split("\n")) {
        rows.push([sLine, sy]);
        sy += 40;
      }
    }
    const meal = mealFromModel(
      {
        brand: entry.modelBrand,
        brandContext: entry.context,
        pickupCode: entry.code,
        merchantName: entry.merchant ?? "",
        productName: entry.product,
        ...(entry.productSpec !== undefined ? { productSpec: entry.productSpec } : {}),
      },
      now,
      rules,
      candidates(rows),
    );
    assert.ok(meal, `parity case ${entry.id}: expected mealFromModel result`);
    if (entry.checkMerchantRow) {
      const page = candidates([
        ["制作中", 80], [entry.code, 90, 900, 1030], ["取单号", 139, 900, 1030],
        ["已下单", 250, 30, 180], ["制作中", 250, 490, 620], ["请取餐", 250, 930, 1100],
        [entry.merchant!, 360, 48, 800], ["距您162m", 418],
        [entry.product, 535, 260, 830], ["¥24", 535, 997, 1110],
      ]);
      const local = recognizeMealText(page, width, height, now, [], rules).meals;
      assert.equal(local.length, 1, entry.id);
      assert.equal(local[0].payload.code, entry.code, entry.id);
      assert.equal(local[0].payload.brandId, entry.expectedBrandId, entry.id);
      assert.equal(local[0].payload.brandName, entry.expectedBrandName, entry.id);
      assert.equal(local[0].payload.merchantName, entry.merchant, entry.id);
    }
    assert.equal(meal.payload.brandId, entry.expectedBrandId, `parity case ${entry.id}: brandId`);
    assert.equal(meal.payload.brandName, entry.expectedBrandName, `parity case ${entry.id}: brandName`);
    if (entry.id.startsWith("merchant_prefix_")) {
      const [id] = putMealObservations(localArtworkScope, [meal], false);
      const state = readMeals(localArtworkScope);
      assert.equal(currentMeal(state, id, now)?.brandName, entry.expectedBrandName, entry.id);
      const card = cards.mealCard(localArtworkScope, id, state, now)!;
      assert.equal(card.location, entry.expectedMerchantName, entry.id);
      assert.equal(card.mealBrandId, entry.expectedBrandId, entry.id);
      assert.equal(card.mealStyle?.category, entry.expectedCategory, entry.id);
    }
    assert.equal(meal.artwork.category, entry.expectedCategory, `parity case ${entry.id}: category`);
    if (entry.expectedDrinkTemperature !== undefined) {
      assert.equal(meal.payload.drinkTemperature, entry.expectedDrinkTemperature, `parity case ${entry.id}: drinkTemperature`);
    }
    if (entry.expectedProductName !== undefined) {
      assert.equal(meal.payload.productName ?? "", entry.expectedProductName, `parity case ${entry.id}: productName`);
    }
    if (entry.expectedMerchantName !== undefined) {
      assert.equal(meal.payload.merchantName ?? "", entry.expectedMerchantName,
        `parity case ${entry.id}: merchantName`);
    }
    if (!entry.checkLocalPage) continue;
  }

  const detectedBrand = contentBrand(rules.parsed, `${entry.context}\n${entry.product}`);
  if (!entry.id.startsWith("code_prefix_")) {
    assert.equal(
      detectedBrand?.id ?? rules.parsed.genericBrandId,
      entry.expectedBrandId,
      `parity case ${entry.id}: contentBrand`,
    );
  } else {
    assert.equal(
      contentBrand(rules.parsed, `${entry.context}\n${entry.product}`, false),
      undefined,
      `parity case ${entry.id}: strong contentBrand misses so brandFromCode wins over weakBrandKeywords`,
    );
  }
  const qrPayloads = detectedBrand?.requireQrCode ? ["a1234567AA0="] : [];
  const recognized = recognizeMealText(candidates(rows), width, height, now, qrPayloads, rules);
  assert.equal(recognized.meals.length, 1, `parity case ${entry.id}: expected 1 meal`);
  const meal = recognized.meals[0]!;
  assert.equal(meal.payload.brandId, entry.expectedBrandId, `parity case ${entry.id}: brandId`);
  assert.equal(meal.payload.brandName, entry.expectedBrandName, `parity case ${entry.id}: brandName`);
  assert.equal(meal.artwork.category, entry.expectedCategory, `parity case ${entry.id}: category`);
}

// §3.5: Online category classification unifies [brandName, brandContext, productName || productSpec]
// after per-line imageFilenameRegex stripping while preserving B13-1 and P11-2 = A.
const b13_1 = mealFromModel(
  {
    brand: "小鹿手作",
    brandContext: "订单详情\n取餐码\n拿铁",
    pickupCode: "A2060",
    productName: "白桃乌龙",
  },
  now,
  rules,
);
assert.ok(b13_1);
assert.equal(b13_1.payload.brandId, "pickup");
assert.equal(b13_1.payload.brandName, "小鹿手作");
assert.equal(b13_1.artwork.category, "coffee");

const p11_2 = mealFromModel(
  {
    brand: "",
    brandContext: "",
    pickupCode: "A2061",
    productName: "香辣鸡腿堡",
    productSpec: "加浓拿铁",
  },
  now,
  rules,
);
assert.ok(p11_2);
assert.equal(p11_2.payload.brandId, "pickup");
assert.equal(p11_2.payload.brandName, "取餐码");
assert.equal(p11_2.artwork.category, "catering");

const filenameInContext = mealFromModel(
  {
    brand: "",
    brandContext: "订单详情\ncoffee.JPG",
    pickupCode: "A2062",
    productName: "香辣鸡腿堡",
  },
  now,
  rules,
);
assert.ok(filenameInContext);
assert.equal(filenameInContext.payload.brandId, "pickup");
assert.equal(filenameInContext.payload.brandName, "取餐码");
assert.equal(filenameInContext.artwork.category, "catering");

// §3.7 & §6.3 #10: Fullwidth filename in brandContext strips per-line, category words never substring-match
// brand.name, multiline brand strips filename lines while keeping unlisted brandName, and resolvePickupVisualStyle
// accepts explicit category directly without string concatenation.
const fullwidthFilenameInContext = mealFromModel(
  {
    brand: "",
    brandContext: "订单详情\nｐｈｏｔｏ．ＪＰＧ",
    pickupCode: "A2063",
    productName: "冰美式",
  },
  now,
  rules,
);
assert.ok(fullwidthFilenameInContext);
assert.equal(fullwidthFilenameInContext.payload.brandId, "pickup");
assert.equal(fullwidthFilenameInContext.payload.brandName, "咖啡");
assert.equal(fullwidthFilenameInContext.artwork.category, "coffee");
assert.equal(onlineBrand(rules.parsed, "咖啡", false), undefined);
assert.equal(onlineBrand(rules.parsed, "咖啡", true), undefined);
assert.equal(onlineBrand(rules.parsed, "手作", true), undefined);
assert.equal(
  resolvePickupVisualStyle(raw, {
    brandId: "pickup",
    productName: "白桃乌龙",
    evidenceText: "",
    category: "coffee",
  }).category,
  "coffee",
);

// I12-1: Whole-phrase guard span-coverage never strips single-character guards ("门", "店") inside "金拱门",
// and respects unmasked second occurrences when a first occurrence is guarded.
assert.equal(isUnmaskedHit(rules.parsed, "金拱门", "金拱门"), true);
assert.equal(contentBrand(rules.parsed, "金拱门")?.id, "maidanglao");
assert.equal(isUnmaskedHit(rules.parsed, "四喜茶", "喜茶"), false);
assert.equal(isUnmaskedHit(rules.parsed, "四喜茶\n喜茶", "喜茶"), true);
assert.equal(contentBrand(rules.parsed, "四喜茶\n喜茶")?.id, "xicha");
assert.equal(contentBrand(rules.parsed, "阿嬷手作\n罗汉果汁糖")?.id, "amoshouzuo");
assert.equal(contentBrand(rules.parsed, "霸王茶姬\nGrid Coffee")?.id, "gridcoffee");

// §7.1 I13-1: Weak brand keywords ("麦香", "UNCLE", "羽衣甘蓝", "JPG") yield to any non-weak brand on the same page
// (including Tier ①–④ cues regardless of length), while still matching as a fallback when no other brand hits.
assert.deepEqual([...rules.parsed.weakBrandKeywords].sort(), ["jpg", "uncle", "羽衣甘蓝", "麦香"]);
assert.equal(contentBrand(rules.parsed, "麦香奶茶")?.id, "maidanglao");
assert.equal(contentBrand(rules.parsed, "UNCLE")?.id, "qiudashu");
assert.equal(contentBrand(rules.parsed, "uncle")?.id, "qiudashu");
assert.equal(contentBrand(rules.parsed, "羽衣甘蓝轻体瓶")?.id, "gaga");
assert.equal(contentBrand(rules.parsed, "photo.JPG")?.id, "jpgcoffee");
assert.equal(contentBrand(rules.parsed, "photo.jpg")?.id, "jpgcoffee");
assert.equal(contentBrand(rules.parsed, "UNCLE\n霸王茶姬")?.id, "bawangchaji");
assert.equal(contentBrand(rules.parsed, "UNCLE\n星巴克")?.id, "xingbake");
assert.equal(contentBrand(rules.parsed, "UNCLE\n喜茶")?.id, "xicha");
assert.equal(contentBrand(rules.parsed, "photo.JPG\n瑞幸")?.id, "ruixing");
assert.equal(contentBrand(rules.parsed, "photo.jpg\n古茗")?.id, "guming");
assert.equal(contentBrand(rules.parsed, "羽衣甘蓝轻体瓶\n喜茶")?.id, "xicha");
assert.equal(contentBrand(rules.parsed, "麦香奶茶\n喜茶")?.id, "xicha");
assert.equal(contentBrand(rules.parsed, "UNCLE\n茉莉初雪")?.id, "naixue", "Tier ④ productCueWords outrank weak keywords");
assert.equal(contentBrand(rules.parsed, "JPG Coffee\n瑞幸")?.id, "jpgcoffee", "JPG Coffee stays strong Tier ③");
assert.equal(contentBrand(rules.parsed, "丘大叔\n喜茶")?.id, "qiudashu", "丘大叔 stays strong Tier ③");
assert.equal(contentBrand(rules.parsed, "麦当劳\n喜茶")?.id, "maidanglao", "麦当劳 stays strong Tier ③");
assert.equal(contentBrand(rules.parsed, "金拱门\n喜茶")?.id, "maidanglao", "金拱门 stays strong Tier ③");
{
  const { weakBrandKeywords: _omitted, ...legacyRulePack } = raw as Record<string, unknown>;
  const legacyParsed = createPickupRuntime(legacyRulePack);
  assert.equal(legacyParsed.weakBrandKeywords.size, 0, "rule packs prior to v6 parse cleanly with an empty weak set");

  // 2026-12-03 §6.7: rev 7 Worker payload with onlineBrandMatching missing rev 8 evaluationSteps /
  // unlistedInvalidBrandRegex falls back per-field cleanly, while unknown evaluationSteps fail at load time.
  const rev7RulePack = {
    ...(raw as Record<string, unknown>),
    onlineBrandMatching: {
      structuredFields: ["brandName", "brandContext", "merchantName", "productName", "productSpec"],
      platformSupplementalSources: { pipi: ["rawText", "hostApp"], ios: ["candidateLines"], bot: ["codePrefix", "productLogoText"] },
      unlistedNamePreservationFields: ["brandName", "merchantName"],
    },
  };
  const rev7Parsed = createPickupRuntime(rev7RulePack);
  assert.equal(rev7Parsed.onlineBrandMatching.evaluationSteps.length, 16);
  assert.equal(rev7Parsed.onlineBrandMatching.unlistedInvalidBrand.matches("photo.JPG"), true);

  const futureUnknownStepPack = {
    ...(raw as Record<string, unknown>),
    onlineBrandMatching: {
      ...(raw as { onlineBrandMatching: Record<string, unknown> }).onlineBrandMatching,
      evaluationSteps: [
        ...(raw as { onlineBrandMatching: { evaluationSteps: string[] } }).onlineBrandMatching.evaluationSteps,
        "future_unknown_step",
      ],
    },
  };
  assert.throws(
    () => createPickupRuntime(futureUnknownStepPack),
    /Unknown pickup runtime onlineBrandMatching evaluationStep: future_unknown_step/,
  );
}

// I11-7: onlineBrand has no hardcoded peetscoffee code fallback when brand name is empty
assert.equal(onlineBrand(rules.parsed, ""), undefined);
assert.equal(onlineBrand(rules.parsed, "   "), undefined);

// [L-1] + B15-1 + B15-2 + I14-1 + P15-8: Online LLM exact weakBrandKeywords matching + unlisted store preservation + host/code precedence
assert.equal(onlineBrand(rules.parsed, "UNCLE", false), undefined);
assert.equal(onlineBrand(rules.parsed, "UNCLE", true)?.id, "qiudashu");
assert.equal(onlineBrand(rules.parsed, "JPG", false), undefined);
assert.equal(onlineBrand(rules.parsed, "JPG", true)?.id, "jpgcoffee");
assert.equal(onlineBrand(rules.parsed, "photo.JPG", false), undefined);
assert.equal(onlineBrand(rules.parsed, "photo.JPG", true), undefined, "B15-2: substring photo.JPG is not an exact weak keyword");
assert.equal(onlineBrand(rules.parsed, "麦香园", true), undefined, "B15-2: substring 麦香园 keeps visible store name");
assert.equal(onlineBrand(rules.parsed, "UNCLE 茶饮", true), undefined, "B15-2: substring UNCLE 茶饮 keeps visible store name");
assert.equal(onlineBrand(rules.parsed, "JPG Coffee", false)?.id, "jpgcoffee");
assert.equal(onlineBrand(rules.parsed, "丘大叔", false)?.id, "qiudashu");
assert.equal(onlineBrand(rules.parsed, "四喜茶", true), undefined);

// B15-1: Visible unlisted store names keep their literal brandName ahead of product cues and weak keywords
assert.equal(
  mealFromModel(
    { brand: "小城咖啡", pickupCode: "A101", productName: "美式咖啡" },
    now,
    rules,
    candidates([["IMG_2031.JPG", 40]]),
  )?.payload.brandName,
  "小城咖啡",
);
assert.equal(
  mealFromModel({ brand: "小城咖啡", pickupCode: "A102", productName: "麦香奶茶" }, now, rules)?.payload.brandName,
  "小城咖啡",
);
assert.equal(
  mealFromModel({ brand: "小城咖啡", pickupCode: "A103", merchantName: "UNCLE 小店", productName: "冰美式" }, now, rules)?.payload.brandName,
  "小城咖啡",
);
assert.equal(
  mealFromModel({ brand: "某某轻食", pickupCode: "A104", productName: "茉莉初雪" }, now, rules)?.payload.brandName,
  "某某轻食",
);

// Online brand: "UNCLE" + page/merchant/product text containing "霸王茶姬" -> bawangchaji
const onlineUncleWithChageeOcr = recognizeMealText(
  candidates([
    ["霸王茶姬", 40],
    ["取餐码 A018", 140],
    ["伯牙绝弦", 260],
  ]),
  width,
  height,
  now,
  [],
  rules,
  { brand: "UNCLE", pickupCode: "A018", productName: "伯牙绝弦" },
).meals[0];
assert.equal(onlineUncleWithChageeOcr?.payload.brandId, "bawangchaji");
assert.equal(onlineUncleWithChageeOcr?.payload.brandName, "霸王茶姬");
assert.equal(
  mealFromModel(
    { brand: "UNCLE", pickupCode: "A018", merchantName: "霸王茶姬海岸城店", productName: "伯牙绝弦" },
    now,
    rules,
  )?.payload.brandId,
  "bawangchaji",
);
assert.equal(
  mealFromModel(
    { brand: "UNCLE", pickupCode: "A019", productName: "茉莉初雪" },
    now,
    rules,
  )?.payload.brandId,
  "naixue",
  "Tier ④ productCueWords in productName outrank weak online brand UNCLE",
);

// Online brand: "UNCLE" with no other brand -> qiudashu
const onlineUncleStandalone = recognizeMealText(
  candidates([
    ["取餐码 A2050", 140],
    ["鸭屎香柠檬茶", 260],
  ]),
  width,
  height,
  now,
  [],
  rules,
  { brand: "UNCLE", pickupCode: "A2050", productName: "鸭屎香柠檬茶" },
).meals[0];
assert.equal(onlineUncleStandalone?.payload.brandId, "qiudashu");
assert.equal(onlineUncleStandalone?.payload.brandName, "丘大叔");
assert.equal(
  mealFromModel({ brand: "UNCLE", pickupCode: "A2050", productName: "鸭屎香柠檬茶" }, now, rules)?.payload.brandId,
  "qiudashu",
);

// B15-2 + 2026-12-03 §3.8: Image filename "photo.JPG" is neither preserved as an unlisted shop name nor matched
// at weak_brand_keywords, resolving to the generic coffee card while still yielding to strong cues (茉莉初雪 -> naixue).
const onlinePhotoJpgFilename = mealFromModel(
  { brand: "photo.JPG", pickupCode: "A2052", productName: "美式咖啡" },
  now,
  rules,
);
assert.equal(onlinePhotoJpgFilename?.payload.brandId, "pickup");
assert.equal(onlinePhotoJpgFilename?.payload.brandName, "咖啡");
assert.equal(
  mealFromModel(
    { brand: "photo.JPG", pickupCode: "A2040", productName: "茉莉初雪" },
    now,
    rules,
  )?.payload.brandId,
  "naixue",
  "B-11: filename photo.JPG in brand yields to structured product cue 茉莉初雪 -> naixue",
);
const onlineExactJpgStandalone = mealFromModel(
  { brand: "JPG", pickupCode: "A2052", productName: "美式咖啡" },
  now,
  rules,
);
assert.equal(onlineExactJpgStandalone?.payload.brandId, "jpgcoffee");
assert.equal(onlineExactJpgStandalone?.payload.brandName, "JPG");
assert.equal(
  onlineMealRequiresQR(
    { brand: "JPG", pickupCode: "949", productName: "生椰拿铁" },
    rules,
    modal,
  ),
  true,
  "exact weak online brand JPG yields to 瑞幸咖啡 on page and enforces Luckin QR check",
);
assert.equal(
  recognizeMealText(
    modal,
    width,
    height,
    now,
    ["a1234567AA0="],
    rules,
    { brand: "JPG", pickupCode: "949", productName: "生椰拿铁" },
  ).meals[0]?.payload.brandId,
  "ruixing",
);
assert.equal(
  mealFromModel(
    { brand: "JPG", pickupCode: "P8204", productName: "冰美式" },
    now,
    rules,
  )?.payload.brandId,
  "mstand",
  "I14-1: brandFromCode P8204 outranks exact weak online brand JPG",
);
assert.equal(
  parsePickupCredentials(
    {
      blocks: candidates([
        ["订单详情", 40],
        ["取餐码", 100],
        ["8205", 160],
        ["多肉葡萄", 240],
        ["IMG_2031.JPG", 300],
      ]).map(c => ({ text: c.content, left: 100, top: c.boundingBox.y * 1000, right: 500, bottom: c.boundingBox.y * 1000 + 30 })),
      screenWidth: width,
      recognizedAtMs: now,
      host: { packageName: "com.tencent.mm", miniProgramLabel: "喜茶GO" },
    },
    rules.parsed,
  )[0]?.brandId,
  "xicha",
  "P15-8: positiveHostBrand outranks weakBrandKeywords on local OCR page",
);
assert.equal(
  mealFromModel(
    { brand: "JPG Coffee", pickupCode: "S101", merchantName: "瑞幸旁门店", productName: "美式" },
    now,
    rules,
  )?.payload.brandId,
  "jpgcoffee",
  "strong explicit online brand JPG Coffee is never overridden",
);

// Stage ①/②/④ weak-word filtering in contentBrand defers any weak word in trademark/loyalty/productCue maps to Stage ⑤
{
  const rawObj = raw as Record<string, Record<string, unknown>>;
  const customPack = {
    ...rawObj,
    weakBrandKeywords: {
      words: ["冰旋", "熊猫币", "茉莉初雪", "UNCLE"],
    },
  };
  const customParsed = createPickupRuntime(customPack);
  assert.equal(contentBrand(customParsed, "冰旋\n喜茶")?.id, "xicha", "weak trademark word yields to strong brand");
  assert.equal(contentBrand(customParsed, "熊猫币\n喜茶")?.id, "xicha", "weak loyalty word yields to strong brand");
  assert.equal(contentBrand(customParsed, "茉莉初雪\n喜茶")?.id, "xicha", "weak productCue word yields to strong brand");
  assert.equal(contentBrand(customParsed, "冰旋")?.id, "quchashan", "weak trademark word still matches in Stage ⑤ when standalone");
  assert.equal(contentBrand(customParsed, "熊猫币")?.id, "chabaidao", "weak loyalty word still matches in Stage ⑤ when standalone");
  assert.equal(contentBrand(customParsed, "茉莉初雪")?.id, "naixue", "weak productCue word still matches in Stage ⑤ when standalone");
}

// B11-1 + P11-2: online mealFromModel resolves genericNameByCategory from productName first (never falling back to spec when productName is non-empty)
const onlineUnbrandedCoffee = mealFromModel({ brand: "", pickupCode: "E2040", productName: "瑰夏COMBO" }, now, rules)!;
assert.equal(onlineUnbrandedCoffee.payload.brandId, "pickup");
assert.equal(onlineUnbrandedCoffee.payload.brandName, "咖啡");
assert.equal(onlineUnbrandedCoffee.artwork.category, "coffee");

const onlineUnbrandedTea = mealFromModel({ brand: null, pickupCode: "A2041", productName: "满杯百香果茶" }, now, rules)!;
assert.equal(onlineUnbrandedTea.payload.brandId, "pickup");
assert.equal(onlineUnbrandedTea.payload.brandName, "奶茶");
assert.equal(onlineUnbrandedTea.artwork.category, "tea");

const onlineCateringNoSpecLeak = mealFromModel(
  { brand: "", pickupCode: "A2043", productName: "香辣鸡腿堡", productSpec: "附赠拿铁风味酱" },
  now,
  rules,
)!;
assert.equal(onlineCateringNoSpecLeak.payload.brandId, "pickup");
assert.equal(onlineCateringNoSpecLeak.payload.brandName, "取餐码");
assert.equal(onlineCateringNoSpecLeak.artwork.category, "catering");

const onlineEmptyProductUsesSpec = mealFromModel(
  { brand: "", pickupCode: "A2050", productName: "", productSpec: "大杯/少冰/拿铁" },
  now,
  rules,
)!;
assert.equal(onlineEmptyProductUsesSpec.payload.brandName, "咖啡");
assert.equal(onlineEmptyProductUsesSpec.artwork.category, "coffee");

// §3 #8 & §10.4: empty brand + unlisted merchantName suppresses weak keywords; Starbucks labelPrefixRegex cleans ™/spaces
const onlineEmptyBrandMerchantJpg = mealFromModel(
  { brand: "", pickupCode: "A2079", merchantName: "小城咖啡", productName: "美式咖啡" },
  now,
  rules,
  candidates([["photo.JPG", 40]]),
)!;
assert.equal(onlineEmptyBrandMerchantJpg.payload.brandId, "pickup");
assert.equal(onlineEmptyBrandMerchantJpg.payload.brandName, "咖啡");
assert.equal(onlineEmptyBrandMerchantJpg.payload.merchantName, "小城咖啡");

for (const inlineLabel of ["啡快口令：28.春日来信", "啡快 口令：28.春日来信", "啡快　口令：28.春日来信", "啡快\t\u00a0口令：28.春日来信", "啡快™ 口令：28.春日来信", "啡快TM\t\u00a0口令：28.春日来信"]) { // cjk-spacing-raw
  assert.equal(
    rules.parsed.local.code.labelPrefix.replaceFirst(normalizePickupText(inlineLabel), ""),
    "28.春日来信", // cjk-spacing-raw
    inlineLabel,
  );
}
for (const labelRow of ["啡快口令", "啡快 口令", "啡快　口令", "啡快\t\u00a0口令", "啡快™ 口令", "啡快TM\t\u00a0口令"]) { // cjk-spacing-raw
  const starbucksPage = recognizeMealText(
    candidates([
      ["订单详情", 40],
      [labelRow, 100],
      ["28. 春日来信", 160],
      ["备餐中", 240],
      ["美式咖啡", 320, 180, 620],
      ["¥33", 320, 920, 1040],
    ]),
    width,
    height,
    now,
    [],
    rules,
  );
  assert.equal(starbucksPage.meals.length, 1, labelRow);
  assert.equal(starbucksPage.meals[0]?.payload.brandId, "xingbake", labelRow);
  assert.equal(starbucksPage.meals[0]?.payload.code, "28.春日来信", labelRow); // cjk-spacing-raw
}

// I-10 / Popup 2 A2: brandContext wired in iOS online recognition without needing local candidateLines
const onlineBrandContextOnly = mealFromModel(
  { brand: "", brandContext: "订单详情\n霸王茶姬", pickupCode: "A2045", productName: "伯牙绝弦" },
  now,
  rules,
)!;
assert.equal(onlineBrandContextOnly.payload.brandId, "bawangchaji");
assert.equal(onlineBrandContextOnly.payload.brandName, "霸王茶姬");

// P-16: Unlisted model brand is preserved over supplemental candidateLines containing another brand, whereas empty brand falls back to supplemental candidateLines
const unlistedOverSupplementalAddress = mealFromModel(
  { brand: "阿强糖水铺", pickupCode: "A2084", productName: "杨枝甘露" },
  now,
  rules,
  candidates([["门店地址：隔壁星巴克对面", 300]]),
)!;
assert.equal(unlistedOverSupplementalAddress.payload.brandId, "pickup");
assert.equal(unlistedOverSupplementalAddress.payload.brandName, "阿强糖水铺");

const emptyBrandFallsBackToSupplemental = mealFromModel(
  { brand: "", pickupCode: "A2084", productName: "美式咖啡" },
  now,
  rules,
  candidates([["门店地址：隔壁星巴克对面", 300]]),
)!;
assert.equal(emptyBrandFallsBackToSupplemental.payload.brandId, "xingbake");

// B-6: Equal-length strong keywords follow onlineBrandMatching.structuredFields order dynamically
{
  const rawObj = raw as Record<string, Record<string, unknown>>;
  const reorderedRules: typeof rules = {
    ...rules,
    parsed: createPickupRuntime({
      ...rawObj,
      onlineBrandMatching: {
        ...(rawObj.onlineBrandMatching as Record<string, unknown>),
        structuredFields: ["brandName", "productName", "brandContext", "merchantName", "productSpec"],
      },
    }),
  };
  const tieFields = { brand: "", brandContext: "霸王茶姬", pickupCode: "A2099", productName: "古茗茶饮" };
  assert.equal(
    mealFromModel(tieFields, now, rules)?.payload.brandId,
    "bawangchaji",
    "default structuredFields puts brandContext ahead of productName for 4-char tie (霸王茶姬 vs 古茗茶饮点单/CHAGEE/GOODME)",
  );
  const equalLenTie = { brand: "", brandContext: "霸王茶姬", pickupCode: "A2099", productName: "茉莉奶白" };
  assert.equal(mealFromModel(equalLenTie, now, rules)?.payload.brandId, "bawangchaji");
  assert.equal(mealFromModel(equalLenTie, now, reorderedRules)?.payload.brandId, "molinaibai");
}

// R30 #5: Existing locally saved card with pre-Rev-13 cold-cup style is NOT recalculated on upgrade.
{
  const legacyMilkTeaScope = "f".repeat(64);
  const rawHotCold = (raw as { hotColdKeywords: Record<string, unknown> }).hotColdKeywords;
  const { unknownByDrinkType: _rev13Only, ...rev12HotCold } = rawHotCold;
  const rev12Raw = { ...(raw as Record<string, unknown>), hotColdKeywords: rev12HotCold };
  const legacyMilkStyle = resolvePickupVisualStyle(rev12Raw, {
    brandId: "guming",
    productName: "招牌奶茶",
    evidenceText: "",
  });
  const legacyCommonColdStyle = resolvePickupVisualStyle(rev12Raw, {
    brandId: "guming",
    productName: "茉莉乳茶",
    evidenceText: "",
  });
  assert.equal(legacyMilkStyle.artworkAsset, "aod_static_tea_milk.webp");
  assert.equal(legacyCommonColdStyle.artworkAsset, "aod_static_tea_common_cold.webp");
  const [legacyMilkId, legacyCommonId] = putMealObservations(legacyMilkTeaScope, [
    {
      payload: {
        brandId: "guming",
        brandName: "古茗",
        productName: "招牌奶茶",
        code: "A520",
        createdAt: now,
        expiresAt: now + 60_000,
      },
      artwork: legacyMilkStyle,
    },
    {
      payload: {
        brandId: "guming",
        brandName: "古茗",
        productName: "茉莉乳茶",
        code: "A521",
        createdAt: now,
        expiresAt: now + 60_000,
      },
      artwork: legacyCommonColdStyle,
    },
  ], true);
  const legacyMilkCard = cards.mealCard(legacyMilkTeaScope, legacyMilkId, readMeals(legacyMilkTeaScope), now)!;
  assert.equal(legacyMilkCard.mealStyle?.artworkAsset, "aod_static_tea_milk.webp", "R30 #5: local saved milk-tea cold cup is preserved");
  assert.equal(legacyMilkCard.artworkSwitchable, true);
  const legacyCommonCard = cards.mealCard(legacyMilkTeaScope, legacyCommonId, readMeals(legacyMilkTeaScope), now)!;
  assert.equal(legacyCommonCard.mealStyle?.artworkAsset, "aod_static_tea_common_cold.webp", "R30 #5: local saved common cold cup is preserved");
  assert.equal(legacyCommonCard.artworkSwitchable, true);
}

// R37: Order metadata recognizes "共 N 份" itemCount and lowest-priority "总价" totalAmount (excluding "商品总价").
{
  const parseMeta = (summaryRows: readonly [string, number][]) =>
    recognizeMealText(
      candidates([
        ["订单详情", 40],
        ["取餐码 0526", 120],
        ["团购双杯", 220, 180, 620],
        ...summaryRows,
      ]),
      width,
      height,
      now,
      [],
      rules,
    ).meals[0]?.payload;

  const noOrderTotal: [string, number][][] = [
    [["冰美式 1 杯", 320]],
    [["冰美式 1 杯", 320], ["拿铁 2 杯", 380]],
    [["实付 ¥13.00", 320]],
  ];
  for (const rows of noOrderTotal) {
    const order = parseMeta(rows);
    assert.ok(order);
    assert.equal(order.itemCount, undefined);
  }
  assert.equal(parseMeta([["冰美式 1 杯", 320], ["共 1 件商品", 380]])?.itemCount, 1);

  const fenAndZongjia = parseMeta([["共 1 份 总价 ¥36", 320]]);
  assert.equal(fenAndZongjia?.itemCount, 1);
  assert.equal(fenAndZongjia?.totalAmount, "36");

  const shangpinZongjiaWithShifu = parseMeta([["商品总价 ¥40", 300], ["实付 ¥36", 350]]);
  assert.equal(shangpinZongjiaWithShifu?.totalAmount, "36", "实付 wins over 商品总价");

  const shangpinZongjiaOnly = parseMeta([["商品总价 ¥40", 320]]);
  assert.equal(shangpinZongjiaOnly?.totalAmount, undefined, "商品总价 alone is never treated as order total");

  // 6.6 #1 (Revision 14 R37 tightening): spaced 商品 总价 / 商品  总价 and 共1份餐具 are ignored.
  assert.equal(parseMeta([["商品 总价 ¥40", 320]])?.totalAmount, undefined, "商品 总价 ¥40 ignored");
  assert.equal(parseMeta([["商品  总价 ¥40", 320]])?.totalAmount, undefined, "商品  总价 ¥40 ignored");
  assert.equal(parseMeta([["共1份餐具", 320]])?.itemCount, undefined, "共1份餐具 ignored");
  assert.equal(parseMeta([["共 2 份", 320]])?.itemCount, 2, "共 2 份 recognized");

  // Revision 15 R37: 份 followed by 合计/实付/总计/总价, an opening bracket or a currency sign still counts.
  for (const [line, count] of [
    ["共3份合计¥36", 3], ["共1份实付¥20", 1], ["共2份总计¥30", 2], ["共2份总价¥30", 2],
    ["共2份¥30", 2], ["共2份￥30", 2], ["共2份（含餐具）", 2], ["共2份(含餐具)", 2],
    ["共2份【含餐具】", 2], ["共2份商品合计¥30", 2], ["共2份，实付¥20", 2], ["共3件餐具", 3],
  ] as const) {
    assert.equal(parseMeta([[line, 320]])?.itemCount, count, `${line} counted`);
  }
  for (const line of ["共1份餐具", "共1份米饭", "共2份商品餐具", "共2份商品券"]) {
    assert.equal(parseMeta([[line, 320]])?.itemCount, undefined, `${line} ignored`);
  }
  assert.equal(parseMeta([["共3份合计¥36", 320]])?.totalAmount, "36", "共3份合计¥36 total");

  const jianAndHeji = parseMeta([["共 2 件 合计 ¥30", 320]]);
  assert.equal(jianAndHeji?.itemCount, 2);
  assert.equal(jianAndHeji?.totalAmount, "30");
}

// R43: Luckin 1-screenshot complete card when online model reads valid pickupCode and screen has a SINGLE valid Luckin QR.
{
  const luckinOrderNoLocalCode = candidates([
    ["瑞幸咖啡", 40],
    ["精心制作中", 90, 30, 250],
    ["取餐码", 90, 900, 1050],
    ["示例海岸城2楼平台店 (NO.90021)", 260, 30, 620],
    ["生椰拿铁", 430, 250, 560],
    ["×1", 490, 250, 320],
    ["共 1 份 总价 ¥18", 650, 30, 360],
  ]);
  const onlineLuckinWithCode = {
    brand: "瑞幸咖啡",
    pickupCode: "482",
    merchantName: "示例海岸城店 (NO.90021)",
    productName: "耶加雪菲·美式",
    productSpec: "小黑杯/热/不另外加糖",
  };

  // (a) 1 valid Luckin QR + online pickupCode + no local OCR code -> complete card
  const singleQrComplete = recognizeMealText(
    luckinOrderNoLocalCode,
    width,
    height,
    now,
    ["a1234567AA0="],
    rules,
    onlineLuckinWithCode,
  );
  assert.equal(singleQrComplete.draft, undefined);
  assert.equal(singleQrComplete.meals.length, 1);
  assert.equal(singleQrComplete.meals[0]?.payload.brandId, "ruixing");
  assert.equal(singleQrComplete.meals[0]?.payload.code, "482");
  assert.equal(singleQrComplete.meals[0]?.payload.merchantName, "示例海岸城店");
  assert.equal(singleQrComplete.meals[0]?.payload.productName, "耶加雪菲·美式");
  assert.equal(singleQrComplete.meals[0]?.payload.qrPayload, "a1234567AA0=");
  assert.equal(singleQrComplete.meals[0]?.payload.drinkTemperature, "hot");
  assert.equal(singleQrComplete.meals[0]?.payload.itemCount, 1);
  assert.equal(singleQrComplete.meals[0]?.payload.totalAmount, "18");

  // (b) 2 distinct valid Luckin QRs -> falls back to draft (both when local code is absent and when local code is present)
  const twoQrsOnlineOnly = recognizeMealText(
    luckinOrderNoLocalCode,
    width,
    height,
    now,
    ["a1234567AA0=", "a7654321AA1="],
    rules,
    onlineLuckinWithCode,
  );
  assert.deepEqual(twoQrsOnlineOnly.meals, []);
  assert.equal(twoQrsOnlineOnly.draft?.payload.brandId, "ruixing");
  assert.equal(twoQrsOnlineOnly.draft?.payload.code, "");

  const twoQrsWithLocalCode = recognizeMealText(
    [...luckinOrderNoLocalCode, ...candidates([["取餐码 482", 180]])],
    width,
    height,
    now,
    ["a1234567AA0=", "a7654321AA1="],
    rules,
    onlineLuckinWithCode,
  );
  assert.deepEqual(twoQrsWithLocalCode.meals, [], "2 distinct valid Luckin QRs must not ambiguously pair even with local code");
  assert.equal(twoQrsWithLocalCode.draft?.payload.brandId, "ruixing");

  // (c) 0 valid Luckin QRs -> falls back to draft
  const zeroQrs = recognizeMealText(
    luckinOrderNoLocalCode,
    width,
    height,
    now,
    [],
    rules,
    onlineLuckinWithCode,
  );
  assert.deepEqual(zeroQrs.meals, []);
  assert.equal(zeroQrs.draft?.payload.brandId, "ruixing");
  assert.equal(zeroQrs.draft?.payload.code, "");
  assert.equal(zeroQrs.pendingCode, onlineLuckinWithCode.pickupCode);
  assert.equal(twoQrsOnlineOnly.pendingCode, undefined);

  // Excluded/invalid online pickupCode or cancelled page never emits a complete Luckin card
  const excludedOnlineCode = recognizeMealText(
    luckinOrderNoLocalCode,
    width,
    height,
    now,
    ["a1234567AA0="],
    rules,
    { ...onlineLuckinWithCode, pickupCode: "0.0" },
  );
  assert.deepEqual(excludedOnlineCode.meals, []);
  assert.equal(excludedOnlineCode.draft?.payload.brandId, "ruixing");

  const cancelledLuckin = recognizeMealText(
    [...luckinOrderNoLocalCode, ...candidates([["订单已取消", 170]])],
    width,
    height,
    now,
    ["a1234567AA0="],
    rules,
    onlineLuckinWithCode,
  );
  assert.deepEqual(cancelledLuckin, { meals: [] });
}

// d05e4007 review N5 (R43): the native reader returns one QR and jsQR the others. A second distinct valid Luckin QR
// that only jsQR decodes still makes the screen ambiguous, so neither the Shortcut check nor the image path pairs the
// online code with the native QR. Synthetic version 1 symbols: QR A "a1234567AA0=" and QR B "a7654321AA1=".
{
  const luckinQrA = `
  00000000000000000000000
  01111111000101011111110
  01000001000001010000010
  01011101010100010111010
  01011101000001010111010
  01011101001011010111010
  01000001001110010000010
  01111111010101011111110
  00000000010100000000000
  01110111110101110001000
  00100010110110000110010
  01000011111110100111010
  01110000100111001110000
  00010101100110011110010
  00000000011010100110110
  01111111011001110100110
  01000001011100000010100
  01011101010110011110100
  01011101001101100110100
  01011101010101110110010
  01000001011010101010100
  01111111010101101110110
  00000000000000000000000
  `.trim().split("\n");
  const luckinQrB = `
  00000000000000000000000
  01111111000101011111110
  01000001000001010000010
  01011101010100010111010
  01011101000001010111010
  01011101001011010111010
  01000001001110010000010
  01111111010101011111110
  00000000010100000000000
  01110111110101110001000
  00100110111110100100010
  00110101001010110110010
  00101100000011001110000
  01101011111110010110010
  00000000010110100100110
  01111111011001110100110
  01000001011000000110100
  01011101010110010110100
  01011101001001100100100
  01011101011101110111010
  01000001011100101010100
  01111111011101101110110
  00000000000000000000000
  `.trim().split("\n");
  const qrImage = (grid: readonly string[] | undefined) => {
    const pixelSize = 200, scale = 5, margin = 16;
    const rgba = new Uint8Array(pixelSize * pixelSize * 4).fill(255);
    for (const [y, row] of (grid ?? []).entries()) {
      for (const [x, bit] of [...row].entries()) {
        if (bit !== "1") continue;
        for (let dy = 0; dy < scale; dy++) {
          for (let dx = 0; dx < scale; dx++) {
            const pixel = ((y * scale + margin + dy) * pixelSize + x * scale + margin + dx) * 4;
            rgba.fill(0, pixel, pixel + 3);
          }
        }
      }
    }
    return {
      width, height, scale: 1,
      toPixels: () => ({ width: pixelSize, height: pixelSize, data: rgba }),
    } as unknown as UIImage;
  };
  const luckinPage = candidates([
    ["瑞幸咖啡", 40],
    ["精心制作中", 90, 30, 250],
    ["取餐码", 90, 900, 1050],
    ["示例海岸城2楼平台店 (NO.90021)", 260, 30, 620],
    ["生椰拿铁", 430, 250, 560],
    ["×1", 490, 250, 320],
    ["共 1 份 总价 ¥18", 650, 30, 360],
  ]);
  const onlineLuckin = { brand: "瑞幸咖啡", pickupCode: "482", merchantName: "示例海岸城店 (NO.90021)", productName: "生椰拿铁" };
  const host = globalThis as Record<string, unknown>;
  const previousQRCode = host.QRCode;
  try {
    host.QRCode = { parseImage: async () => " a1234567AA0= " };
    for (const [label, grid, expected] of [
      ["jsQR decodes nothing", undefined, " a1234567AA0= "],
      ["jsQR decodes the same QR", luckinQrA, " a1234567AA0= "],
      ["jsQR decodes only a second distinct QR", luckinQrB, undefined],
    ] as const) {
      assert.equal(await readLuckinPickupQR(qrImage(grid), rules), expected, `N5 Shortcut QR check: ${label}`);
      const recognized = await recognizeMealImage(qrImage(grid), luckinPage, now, rules, onlineLuckin);
      if (expected) {
        assert.equal(recognized.meals.length, 1, `N5 image path: ${label} makes a card`);
        assert.equal(recognized.meals[0]?.payload.code, "482");
        assert.equal(recognized.meals[0]?.payload.qrPayload, "a1234567AA0=");
      } else {
        assert.deepEqual(recognized.meals, [], `N5 image path: ${label} keeps the draft`);
        assert.equal(recognized.draft?.payload.brandId, "ruixing");
        assert.equal(recognized.draft?.payload.qrPayload, undefined);
      }
    }
  } finally {
    if (previousQRCode === undefined) delete host.QRCode;
    else host.QRCode = previousQRCode;
  }
}

// R43 parity with Pipi `PickupParser.parseLuckinOrderDraft`: a Luckin order page without a usable QR is kept as a
// draft. The screen's own merchant and product come first; the online reading fills in only what the screen lacks.
{
  const onlineLuckin = { brand: "瑞幸咖啡", pickupCode: "", merchantName: "示例线上门店 (NO.90031)", productName: "示例线上拿铁" };
  const header: [string, number, number?, number?][] = [["瑞幸咖啡", 40], ["精心制作中", 90, 30, 250], ["取餐码", 90, 900, 1050]];
  const localMerchant: [string, number, number?, number?] = ["示例海岸城2楼平台店 (NO.90021)", 260, 30, 620];
  const localProduct: [string, number, number?, number?] = ["生椰拿铁", 430, 250, 560];
  const footer: [string, number, number?, number?][] = [["×1", 490, 250, 320], ["共 1 份 总价 ¥18", 650, 30, 360]];
  const draftOf = (rows: [string, number, number?, number?][], model: Record<string, unknown> = onlineLuckin) => {
    const result = recognizeMealText(candidates([...header, ...rows, ...footer]), width, height, now, [], rules, model);
    assert.deepEqual(result.meals, [], "an order page without a QR is never a complete card");
    return result.draft?.payload;
  };
  const both = draftOf([localMerchant, localProduct]);
  assert.deepEqual([both?.brandId, both?.merchantName, both?.productName], ["ruixing", "示例海岸城2楼平台店", "生椰拿铁"],
    "the screen's merchant and product win over the online reading");
  const noMerchant = draftOf([localProduct]);
  assert.deepEqual([noMerchant?.merchantName, noMerchant?.productName], ["示例线上门店", "生椰拿铁"],
    "the online merchant fills a screen without one");
  const noProduct = draftOf([localMerchant]);
  assert.deepEqual([noProduct?.brandId, noProduct?.merchantName, noProduct?.productName],
    ["ruixing", "示例海岸城2楼平台店", "示例线上拿铁"], "the online product fills a screen without one");
  assert.equal(draftOf([localMerchant], { ...onlineLuckin, productName: "" }), undefined,
    "without a product on the screen or online there is no draft");
  assert.equal(recognizeMealText(candidates([...header, localMerchant, ...footer]), width, height, now, [], rules).draft,
    undefined, "local recognition alone still needs a product on the screen");
}

// 6.6 #3 (R30 / Popup 1 A2): empty productName cup selection parity
{
  // (a) Online mealFromModel with empty productName, productSpec "招牌奶茶", and brandContext "柠檬鲜果横幅"
  //     selects hot cup unaffected by brandContext (both listed tea brand and unlisted tea).
  const listedOnlineEmptyProduct = mealFromModel(
    {
      brand: "麒麟大口茶",
      brandContext: "柠檬鲜果横幅",
      pickupCode: "0526",
      productName: "",
      productSpec: "招牌奶茶",
    },
    now,
    rules,
  );
  assert.equal(listedOnlineEmptyProduct?.payload.brandId, "qilindakoucha");
  assert.equal(listedOnlineEmptyProduct?.payload.productName, "");
  assert.equal(listedOnlineEmptyProduct?.payload.drinkTemperature, undefined);
  assert.equal(listedOnlineEmptyProduct?.artwork.artworkAsset, "aod_static_tea_common_hot.webp");

  const unlistedOnlineEmptyProduct = mealFromModel(
    {
      brand: "",
      brandContext: "柠檬鲜果横幅",
      pickupCode: "0527",
      productName: "",
      productSpec: "招牌奶茶",
    },
    now,
    rules,
  );
  assert.equal(unlistedOnlineEmptyProduct?.payload.drinkTemperature, undefined);
  assert.equal(unlistedOnlineEmptyProduct?.artwork.category, "tea");
  assert.equal(unlistedOnlineEmptyProduct?.artwork.artworkAsset, "aod_static_tea_common_hot.webp");

  // (b) Local recognizeMealText with empty productName uses whole-page OCR text (milk-tea cue selects hot cup;
  //     whole-page fruit cue in coldFirst overrides milk-tea cue to its colored cold cup per R30).
  const localEmptyProductMilkOnly = recognizeMealText(
    candidates([
      ["麒麟大口茶", 40],
      ["取餐码 0526", 120],
      ["待取餐", 180],
      ["大杯/标准糖/奶茶", 260],
    ]),
    width,
    height,
    now,
    [],
    rules,
  ).meals[0];
  assert.equal(localEmptyProductMilkOnly?.payload.brandId, "qilindakoucha");
  assert.equal(localEmptyProductMilkOnly?.payload.productName, "");
  assert.equal(localEmptyProductMilkOnly?.payload.drinkTemperature, undefined);
  assert.equal(localEmptyProductMilkOnly?.artwork.artworkAsset, "aod_static_tea_common_hot.webp");

  const localEmptyProductWithFruitBanner = recognizeMealText(
    candidates([
      ["麒麟大口茶", 40],
      ["取餐码 0526", 120],
      ["待取餐", 180],
      ["大杯/标准糖/柠檬", 260],
      ["大杯/标准糖/奶茶", 320],
    ]),
    width,
    height,
    now,
    [],
    rules,
  ).meals[0];
  assert.equal(localEmptyProductWithFruitBanner?.payload.productName, "");
  assert.equal(localEmptyProductWithFruitBanner?.payload.drinkTemperature, undefined);
  assert.equal(localEmptyProductWithFruitBanner?.artwork.artworkAsset, "aod_static_tea_yellow.webp");
  assert.deepEqual(localEmptyProductWithFruitBanner?.artwork.temperaturePair, {
    hot: "aod_static_tea_common_hot.webp",
    cold: "aod_static_tea_yellow.webp",
  });
}

console.log("Meal pickup, QR, local outbox and cloud recovery tests passed");

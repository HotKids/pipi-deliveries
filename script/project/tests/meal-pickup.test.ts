import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { runInNewContext } from "node:vm";
import { installSharedFileMock } from "./shared-file-mock";
import { createPickupRuntime } from "../services/meal/pickup-runtime";
import { parsePickupCredentials } from "../services/meal/pickup-parser";
import { chineseParentheses, mealFromModel, onlineMealRequiresQR, recognizeMealText } from "../services/meal/recognize";
import { decodeMealQRs } from "../services/meal/qr";
import { alternateMealArtwork, clampCapsuleBackgroundHex, computeLuminance, MAX_CAPSULE_LUMINANCE, resolvePickupVisualStyle } from "../services/meal/pickup-artwork";
import { PARCEL_STATUS_CAPSULE_TONES } from "../services/status-tones.generated";
import { completeMeal, currentMeal, putMealObservations, readMeals, stageLuckinDraft, updateMeals,
  type MealEnvelope, type MealSession } from "../services/meal/records";
import { applyMealPage, applyMealReceipt, mealPullRequest, prepareMealBatch, recoverMealConflict } from "../services/meal/cloud";
import { mealCompactCode } from "../services/parcel-pickup";

const raw = JSON.parse(readFileSync(new URL("../../../pickup-rules.json", import.meta.url), "utf8"));
const rules = { raw, parsed: createPickupRuntime(raw) };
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

const modal = candidates([["瑞幸咖啡", 100], ["取餐码 949", 180], ["待取餐", 250]]);
const second = (at: number, barcodes: string[]) => recognizeMealText(modal, width, height, at, barcodes, rules);
assert.deepEqual(second(now + 1, []).meals, []);
assert.deepEqual(second(now + 1, ["wrong-format"]).meals, []);
const match = second(now + 1, ["a1234567AA0="]).meals[0];
assert.equal(match?.payload.code, "949");
assert.equal(match?.payload.qrPayload, "a1234567AA0=");
assert.equal(match?.payload.brandId, "ruixing");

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
assert.equal(mealFromModel({ brand: "星巴克", productName: "馥芮白®", pickupCode: "0123", productSpec: "大杯冰" }, now, rules)?.payload.productName, "馥芮白");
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

// The Android scenario union uses this order summary and its distinct product row.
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
  artwork: defaultCoffee,
};
const [artworkId] = putMealObservations(localArtworkScope, [artworkObservation], true);
const cardsFile = readFileSync(new URL("../services/meal/cards.ts", import.meta.url), "utf8");
const cardsService = stripTypeScriptTypes(cardsFile, {mode: "transform"})
  .replace(/^import[\s\S]*?;\n/gm, "").replace(/^export /gm, "");
const cards = runInNewContext(cardsService + "\n;({ mealCard, mealRedemption, toggleMealCup });", {
  currentMeal, readMeals, updateMeals, alternateMealArtwork, resolvePickupVisualStyle, mealCompactCode,
  mealCredentialScope: () => localArtworkScope, cachedMealRules: () => rules,
}) as typeof import("../services/meal/cards");
const firstCup = cards.mealCard(localArtworkScope, artworkId, readMeals(localArtworkScope), now)!;
assert.equal(firstCup.mealStyle?.artworkAsset, defaultCoffee.artworkAsset);
assert.equal(firstCup.artworkSwitchable, true);
assert.equal(cards.toggleMealCup(firstCup, now), true);
assert.equal(readMeals(localArtworkScope).style[artworkId].artworkAsset, hotCoffee);
assert.equal(readMeals(localArtworkScope).edits[artworkId].payload.drinkTemperature, "hot");
assert.equal(cards.toggleMealCup(firstCup, now), false, "a stale tap cannot overwrite the newly selected cup");
const selectedCup = cards.mealCard(localArtworkScope, artworkId, readMeals(localArtworkScope), now)!;
assert.equal(cards.toggleMealCup(selectedCup, now), true);
assert.equal(readMeals(localArtworkScope).style[artworkId].artworkAsset, defaultCoffee.artworkAsset);
assert.deepEqual(readMeals(localArtworkScope).edits[artworkId].payload, { ...artworkObservation.payload, drinkTemperature: "cold" });
// The compact Dynamic Island mirrors Pipi's status-bar capsule; the card keeps the full code.
const starbucksScope = "d".repeat(64);
const [starbucksId] = putMealObservations(starbucksScope, [{
  payload: { brandId: "xingbake", brandName: "Starbucks", productName: "太妃榛果拿铁", code: "96.笑一个吧",
    createdAt: now, expiresAt: now + 60_000 },
  artwork: defaultCoffee,
}], true);
const starbucksCard = cards.mealCard(starbucksScope, starbucksId, readMeals(starbucksScope), now)!;
assert.equal(starbucksCard.code, "96.笑一个吧", "the Lock Screen, expanded island and copy keep the full code");
assert.equal(starbucksCard.mealCompactCode, "96", "the compact island shows only the Starbucks number");
const scope = "a".repeat(64);
stageLuckinDraft(scope, order.draft!);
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
assert.equal(runtimeBrands.length, 38);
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

console.log("Meal pickup, QR, local outbox and cloud recovery tests passed");

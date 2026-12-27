import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { runInNewContext } from "node:vm";
import type { ParcelHandoffRecord, PickupCodeRecord, Shipment } from "../models";
import { MEAL_ARTWORK_TOKENS, PICKUP_STICKER_ENTRANCE } from "../components/pickup-card-tokens.generated";
import { PICKUP_TAB_TITLE, activePickupCards, cabinetForCard, applyRecognizedPickup, handoffActivityContent, independentPickupContent, mealCompactCode, nextPickupArtwork, PARCEL_ACTIVITY_PREVIEW, parcelActivityCompactText, parcelActivityContent, parcelCardKey, parcelPickupSubtitle, pickupDateSections, withPickupArtwork, type ParcelActivityContent } from "../services/parcel-pickup";
import { PARCEL_LOCK_SCREEN_BOX, parcelCardArtwork, parcelCardPalette, pickupCardAppearance, pickupCardPalette, type ParcelLockScreenStyle } from "../services/parcel-card-appearance";
import { rgbLuminance } from "../services/status";
import {
  clampCapsuleBackgroundHex,
  contrastRatioArgb,
  isCapsuleTooCloseToSurface,
  oklabChroma,
  oklabDistance,
  refreshMealCode,
  resolvePickupVisualStyle,
} from "../services/meal/pickup-artwork";
import { recognizeParcelCodes } from "../services/parcel-code-ocr";
import { parcelTextRows, recognizeParcelWaybill } from "../services/parcel-waybill-ocr";
import { MEAL_ARTWORK_FRAME_ENDS } from "../services/meal/artwork-motion.generated";

assert.equal(PARCEL_ACTIVITY_PREVIEW.title, "派派的猫罐头");
assert.equal(PARCEL_ACTIVITY_PREVIEW.location, "旺旺多多驿站");
assert.equal(parcelCardArtwork(PARCEL_ACTIVITY_PREVIEW).sticker?.path, "parcel-activity/pinduoduo.png");
assert.equal(parcelCardArtwork({ ...PARCEL_ACTIVITY_PREVIEW, carrierIcon: "zto" }).sticker?.path,
  "parcel-activity/zto.png");
assert.equal(parcelCardArtwork({ ...PARCEL_ACTIVITY_PREVIEW, kind: "handoff" }).sticker?.path,
  "platform-accounts/pinduoduo.png");
const brandedMeal = { kind: "meal", title: "冷萃", location: "万丰海岸城店", code: "S5756",
  mealBrandId: "jpgcoffee" } as const satisfies ParcelActivityContent;
assert.deepEqual(parcelPickupSubtitle(brandedMeal), {
  text: "万丰海岸城店", symbol: parcelPickupSubtitle(PARCEL_ACTIVITY_PREVIEW).symbol,
});
assert.deepEqual(parcelCardArtwork(brandedMeal).mark, {
  path: "meal-pickup/brand-jpgcoffee.png", name: "brand-jpgcoffee.png",
});
assert.equal(MEAL_ARTWORK_FRAME_ENDS["aod_static_coffee_common_cold.png"]?.length, 53);
assert.equal(MEAL_ARTWORK_FRAME_ENDS["aod_static_coffee_common_cold.png"]?.at(-1), 1749);
assert.equal(PICKUP_STICKER_ENTRANCE.mealDelay, 367);
assert.equal(PICKUP_STICKER_ENTRANCE.parcelDelay, 1250);
// The compact Dynamic Island text of a meal, the counterpart of Pipi's meal capsule (PickupNotificationRenderer.capsule).
// R46 (owner 2026-12-08, "星巴克补一条 ios 灵动岛完整显示取餐码"): on iOS the Starbucks code is shown in full, replacing
// the leading-number rule of 2026-11-21 for the iOS Dynamic Island only.
assert.equal(mealCompactCode({ brandId: "xingbake", code: "96.笑一个吧" }), "96.笑一个吧", "Starbucks shows the full code");
assert.equal(mealCompactCode({ brandId: "xingbake", code: " 27.心间有彩虹 " }), "27.心间有彩虹", "the full code is trimmed");
assert.equal(mealCompactCode({ brandId: "xingbake", code: " 笑一个吧 " }), "笑一个吧", "a code without a leading number stays whole");
assert.equal(mealCompactCode({ brandId: "xingbake", code: "" }), "待取餐");
assert.equal(mealCompactCode({ brandId: "other", code: "27.心间有彩虹" }), "27.心间有彩虹",
  "other brands keep the whole phrase");
assert.equal(mealCompactCode({ brandId: "jpgcoffee", code: " A-12-34567 " }), "A-12-34567",
  "meal codes are trimmed but not shortened like parcel codes");
assert.equal(mealCompactCode({ brandId: "chayanyuese", code: "", productName: "幽兰拿铁" }), "幽兰拿铁");
for (const productName of ["幽兰拿铁热饮", "桂花乌龙茶", "", "   ", undefined]) {
  assert.equal(mealCompactCode({ brandId: "chayanyuese", code: "", productName }), "茶颜悦色",
    "a QR-only Chayan card with five or more characters or no product shows the brand");
}
assert.equal(mealCompactCode({ brandId: "chayanyuese", productName: "幽兰拿铁" }), "幽兰拿铁");
assert.equal(mealCompactCode({ brandId: "chayanyuese", code: "A123", productName: "幽兰拿铁" }), "A123");
assert.equal(mealCompactCode({ brandId: "ruixing", code: "" }), "待取餐",
  "a QR-only Luckin card shows 待取餐 (owner, 2026-11-21: \"pipi 也显示待取餐\")");
assert.equal(mealCompactCode({ brandId: "ruixing", code: "  " }), "待取餐");
assert.equal(mealCompactCode({ brandId: "ruixing" }), "待取餐");
const starbucksActivity = { kind: "meal", title: "太妃榛果拿铁", location: "示例海岸城店", code: "96.笑一个吧",
  mealBrandId: "xingbake", mealCompactCode: "96.笑一个吧" } as const satisfies ParcelActivityContent;
assert.equal(parcelActivityCompactText(starbucksActivity), "96.笑一个吧");
assert.equal(parcelActivityCompactText({ ...starbucksActivity, mealCompactCode: "96" }), "96.笑一个吧",
  "an activity published before 2026-12-08 saved digits only; its next render shows the full Starbucks code");
assert.equal(parcelActivityCompactText({ ...starbucksActivity, code: " 96.笑一个吧 ", mealCompactCode: " 96 " }), "96.笑一个吧");
const { mealCompactCode: _savedCompactCode, ...earlierStarbucksActivity } = starbucksActivity;
assert.equal(parcelActivityCompactText(earlierStarbucksActivity), "96.笑一个吧",
  "an activity published before the field applies the same rule to its code");
assert.equal(parcelActivityCompactText({ ...brandedMeal, code: "S5756-0001-ABC" }), "S5756-0001-ABC",
  "a long meal code is left to the system instead of becoming 待取餐");
assert.equal(parcelActivityCompactText({ ...starbucksActivity, mealCompactCode: "" }), "96.笑一个吧",
  "an empty saved value applies the rule to the code");
assert.equal(parcelActivityCompactText({ ...brandedMeal, code: "S5756", mealCompactCode: "S57" }), "S57",
  "other brands keep their saved capsule text");
assert.equal(parcelActivityCompactText({ kind: "meal", title: "生椰拿铁", location: "", code: "待取餐",
  mealBrandId: "ruixing" }), "待取餐", "an earlier QR-only Luckin activity keeps 待取餐");
assert.equal(parcelActivityCompactText(PARCEL_ACTIVITY_PREVIEW), "1-2-3456");
assert.equal(parcelActivityCompactText({ ...PARCEL_ACTIVITY_PREVIEW, code: "B-12-34567" }), "B-12-34567");
assert.equal(parcelActivityCompactText({ ...PARCEL_ACTIVITY_PREVIEW, code: "123456789" }), "123456789");
assert.equal(parcelActivityCompactText({ ...PARCEL_ACTIVITY_PREVIEW, kind: "handoff", code: "12-3-4567" }), "12-3-4567");
assert.equal(parcelActivityCompactText({ ...PARCEL_ACTIVITY_PREVIEW, kind: "handoff", code: "" }), "待寄件");
assert.equal(parcelActivityCompactText({ ...PARCEL_ACTIVITY_PREVIEW, code: "" }), "待取件");
const previewAddress = { ...PARCEL_ACTIVITY_PREVIEW, address: "示例路 8 号" };
assert.deepEqual(parcelPickupSubtitle(previewAddress), { text: "旺旺多多驿站", symbol: "house.fill" });
assert.deepEqual(parcelPickupSubtitle(previewAddress, previewAddress.address, true), { text: "示例路 8 号", symbol: "mappin.circle.fill" });
assert.deepEqual(parcelPickupSubtitle({ ...PARCEL_ACTIVITY_PREVIEW, location: "" }), { text: "请及时取件", symbol: "doc.text.fill" });
assert.deepEqual(parcelCardPalette(), {
  gradient: ["#22262d", "#38232d"], code: "#FFFFFF", capsule: "rgba(255,255,255,0.16)",
});
assert.deepEqual(parcelCardPalette("#1e88e5"), {
  gradient: ["#223243", "#352f43"], code: "#1e88e5", capsule: "#1e88e5",
});
assert.notEqual(parcelCardPalette("#3259a8").code, "#3259a8");
assert.equal(parcelCardPalette("#3259a8").capsule, "#3259a8");
assert.notEqual(parcelCardPalette("#ffd100").capsule, "#ffd100");
assert.equal(parcelCardPalette("#ffd100").code, "#f6aa00");

for (const accent of ["#ffd100", "#ffbc0d", "#fed043", "#ffb500"]) {
  const palette = parcelCardPalette(accent);
  assert.equal(palette.capsule, "#f6aa00");
  assert.equal(palette.code, palette.capsule);
}
const cabinetPalette = pickupCardPalette({ platform: "fengchao", title: "测试柜", code: "1234", location: "" });
for (const mode of ["dynamic", "black", "white"] as const) {
  const appearance = pickupCardAppearance(cabinetPalette, mode);
  assert.equal(appearance.capsule, "#f6aa00");
  assert.equal(appearance.capsuleForeground, "#FFFFFF");
}
for (const accent of ["#ff6600", "#fefefe", "#00ff80", "#efb828"]) {
  assert.notEqual(parcelCardPalette(accent).capsule, "#f6aa00");
}

const cardCases = JSON.parse(
  readFileSync(new URL("./fixtures/express/parcel_code_oklch_lift_cases.json", import.meta.url), "utf8"),
) as { schemaVersion: number; cases: { id: string; brand: string; expectedCardCode: string }[] };
assert.equal(cardCases.schemaVersion, 1);
assert.ok(cardCases.cases.length >= 10);
for (const item of cardCases.cases) {
  assert.equal(parcelCardPalette(item.brand).code.toUpperCase(), item.expectedCardCode, item.id);
}
for (const platform of ["cainiao", "pinduoduo", "fengchao"] as const) {
  for (const kind of [undefined, "handoff"] as const) {
    const card = { kind, platform, title: "Test", location: "", code: "P123" };
    const pal = pickupCardPalette(card);
    const ratio = Math.min(...pal.gradient.map(bg =>
      testWcagContrast(parseInt(pal.code.slice(1), 16), parseInt(bg.slice(1), 16))));
    assert.ok(ratio >= 3.2, `${kind} ${platform} ${ratio}`);
    assert.equal(pal.capsuleForeground, "#FFFFFF");
    assert.equal(pickupCardAppearance(pal, "white").code,
      testWcagContrast(parseInt(pal.code.slice(1), 16), 0xffffff) >= 3 ? pal.code : "#111111");
  }
}

function testRgbToOklab(rgb: number): readonly [number, number, number] {
  const lin = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  const lr = lin(((rgb >> 16) & 255) / 255);
  const lg = lin(((rgb >> 8) & 255) / 255);
  const lb = lin((rgb & 255) / 255);
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
  return [
    0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s,
  ];
}
function testWcagContrast(rgbA: number, rgbB: number): number {
  const l1 = rgbLuminance(rgbA) + 0.05;
  const l2 = rgbLuminance(rgbB) + 0.05;
  return Math.max(l1, l2) / Math.min(l1, l2);
}
for (const [carrierIcon, expectedBrandHex] of [
  ["danniao", "#3B2000"],
  ["dbl", "#00519E"],
  ["jd", "#D32B2C"],
  ["kysy", "#762E97"],
  ["uc", "#72388A"],
  ["yto", "#581A7E"],
] as const) {
  const card = { ...PARCEL_ACTIVITY_PREVIEW, carrierIcon } as const;
  const accent = parcelCardArtwork(card).accent;
  assert.equal(accent, expectedBrandHex, `${carrierIcon} carrier accent`);
  const pal = pickupCardPalette(card);
  const brandInt = Number.parseInt(expectedBrandHex.slice(1), 16);
  const liftedInt = Number.parseInt(pal.code.slice(1), 16);
  const rightInt = Number.parseInt(pal.gradient[1].slice(1), 16);
  const [, a0, b0] = testRgbToOklab(brandInt);
  const [, a1, b1] = testRgbToOklab(liftedInt);
  const c0 = Math.hypot(a0, b0);
  const c1 = Math.hypot(a1, b1);
  let hueDeltaDeg = Math.abs(Math.atan2(b1, a1) - Math.atan2(b0, a0)) * (180 / Math.PI);
  if (hueDeltaDeg > 180) hueDeltaDeg = 360 - hueDeltaDeg;
  assert.ok(hueDeltaDeg <= 2, `${carrierIcon} OKLab hue delta ${hueDeltaDeg.toFixed(3)} deg <= 2 deg`);
  assert.ok(c1 >= 0.95 * c0, `${carrierIcon} OKLab chroma ${(c1 / c0 * 100).toFixed(2)}% >= 95%`);
  assert.ok(testWcagContrast(liftedInt, rightInt) >= 3.2, `${carrierIcon} contrast against right surface >= 3.2:1`);
  assert.ok(testWcagContrast(liftedInt, 0x000000) >= 4.3, `${carrierIcon} contrast against black lockscreen >= 4.3:1`);
  assert.ok(testWcagContrast(liftedInt, 0xffffff) >= 3, `${carrierIcon} contrast against white lockscreen >= 3:1`);
  assert.equal(pickupCardAppearance(pal, "black").code, pal.code, `${carrierIcon} black lockscreen keeps lifted code`);
  assert.equal(pickupCardAppearance(pal, "white").code, pal.code, `${carrierIcon} white lockscreen keeps lifted code instead of #111111`);
}
const mealRules = JSON.parse(readFileSync(new URL("../../../pickup-rules.json", import.meta.url), "utf8"));
for (const brand of mealRules.brands) {
  const input = { brandId: brand.id, productName: "Latte", evidenceText: "" };
  const style = resolvePickupVisualStyle(mealRules, input);
  assert.equal(refreshMealCode({ ...style, codeColor: "#00FFFF" }).codeColor, style.codeColor);
  if (!brand.palette || brand.palette.buttonBg === "#000000") {
    assert.equal(style.codeColor, "#FFFFFF", brand.id);
    continue;
  }
  const ratio = Math.min(...[style.gradientStartColor, style.gradientEndColor].map(surface =>
    testWcagContrast(parseInt(style.codeColor.slice(1), 16), parseInt(surface.slice(1), 16))));
  assert.ok(ratio >= 3.2, `${brand.id}: ${ratio}`);
  const appearance = pickupCardPalette({ kind: "meal", title: "Latte", location: "", code: "123", mealStyle: style });
  const fill = parseInt(style.buttonColor.slice(1), 16);
  const readable = (surface: string) => testWcagContrast(fill, parseInt(surface.slice(1), 16)) >= 3.2;
  if (appearance.capsule === style.buttonColor && [style.gradientStartColor, style.gradientEndColor].every(readable)) {
    assert.equal(style.codeColor, style.buttonColor, brand.id);
  } else {
    assert.ok(ratio < 3.3, brand.id);
  }
  assert.equal(pickupCardAppearance(appearance, "white").code,
    testWcagContrast(parseInt(style.codeColor.slice(1), 16), 0xffffff) >= 3 ? style.codeColor : "#111111");
  const palette = { ...brand.palette, codeColor: "#00FFFF" };
  const runtime = { ...mealRules, brands: [{ ...brand, palette }] };
  assert.equal(resolvePickupVisualStyle(runtime, input).codeColor, style.codeColor);
  palette.cardBg = "#1FFFFFFF";
  const changed = resolvePickupVisualStyle(runtime, input);
  if (style.codeColor !== style.buttonColor || ![changed.gradientStartColor, changed.gradientEndColor].every(readable)) {
    assert.notEqual(changed.codeColor, style.codeColor, brand.id);
  } else {
    assert.equal(changed.codeColor, style.buttonColor, brand.id);
  }
}
const coffee = resolvePickupVisualStyle(mealRules, { brandId: "xingbake", productName: "Latte", evidenceText: "" });
assert.deepEqual([coffee.gradientStartColor, coffee.gradientEndColor], ["#1E2E2F", "#312B2F"]);
assert.deepEqual(parcelCardPalette("#00643c").gradient,
  [coffee.gradientStartColor, coffee.gradientEndColor].map(value => value.toLowerCase()));
const jpgStyle = resolvePickupVisualStyle(mealRules, {
  brandId: brandedMeal.mealBrandId, productName: brandedMeal.title, evidenceText: "",
});
const jpgPalette = pickupCardPalette({ ...brandedMeal, mealStyle: jpgStyle });
assert.equal(jpgPalette.code, "#BE5B4C", "JPG uses the same derived ink as Android");
assert.equal("brandCapsule" in jpgPalette ? jpgPalette.brandCapsule : "", clampCapsuleBackgroundHex(jpgStyle.buttonColor));
assert.equal(jpgPalette.capsule, clampCapsuleBackgroundHex(jpgStyle.buttonColor), "§3.3: JPG #6E261D evaluated against #000000 keeps brand capsule");
assert.equal(jpgPalette.capsuleForeground, "#FFFFFF");

// Keep the original buttons while deriving the number from the card.
for (const [brandId, expectedButton, expectedCode] of [
  ["maidanglao", "#F0AD00", "#F0AD00"],
  ["hunguozhi", "#A2C700", "#A2C700"],
  ["kawangka", "#5E3D52", "#986D88"],
  ["qilindakoucha", "#112A8E", "#3D6CF7"],
  ["taikechayuan", "#41200D", "#A1694B"],
  ["jpgcoffee", "#6E261D", "#BE5B4C"],
] as const) {
  const brandStyle = resolvePickupVisualStyle(mealRules, { brandId, productName: "测试饮品", evidenceText: "" });
  assert.equal(brandStyle.buttonColor, expectedButton, `${brandId} Revision 14 buttonColor`);
  assert.equal(brandStyle.codeColor, expectedCode, `${brandId} derived codeColor`);
}
assert.equal(parcelCardPalette("#C1E801").capsule.toLowerCase(), "#a2c700", "§3.3: express capsule clamps luminance <= 0.4857");

// I19-2 & §3.3: Black/dark capsule contrast fallback matrix evaluated against pure black #000000
assert.ok(oklabChroma(0xff000000) < 1e-6);
assert.ok(oklabDistance(0xff000000, 0xff000000) < 1e-6);
assert.equal(contrastRatioArgb(0xffffffff, 0xff000000), 21);
assert.equal(isCapsuleTooCloseToSurface(0xff000000, 0xff38232d), true);
assert.equal(isCapsuleTooCloseToSurface(0xff41200d, 0xff38232d), true);
assert.equal(isCapsuleTooCloseToSurface(0xff6e261d, 0xff38232d), true);
assert.equal(isCapsuleTooCloseToSurface(0xff6e261d, 0xff000000), false);
assert.equal(isCapsuleTooCloseToSurface(0xff000000, 0xffffffff), false);

for (const [brandId, title] of [
  ["guming", "超A芝士葡萄"],
  ["manner", "冰美式"],
  ["molinaibai", "茉莉奶白"],
  ["mstand", "燕麦曲奇拿铁"],
  ["xicha", "多肉葡萄"],
  ["yeyebupaocha", "栀子白桃"],
  ["gaga", "鲜果茶"],
  ["jpgcoffee", "冷萃"],
  ["yee3", "开心果椰乳"],
  ["taikechayuan", "招牌奶茶"],
  ["unknown-brand-synth", "测试饮品"],
] as const) {
  const style = resolvePickupVisualStyle(mealRules, { brandId, productName: title, evidenceText: "" });
  const clamped = clampCapsuleBackgroundHex(style.buttonColor);
  const pal = pickupCardPalette({ kind: "meal", title, location: "测试店", code: "A001", mealBrandId: brandId, mealStyle: style });
  const expectedCapsule = brandId === "jpgcoffee" ? clamped : "rgba(255,255,255,0.16)";
  assert.equal(pal.capsule, expectedCapsule, `§3.3: ${brandId} (${clamped}) resolves to ${expectedCapsule} on default dark card (#000000 check)`);
  assert.equal(pal.capsuleForeground, "#FFFFFF");
  const islandOrBlack = pickupCardAppearance(pal, "black");
  assert.equal(islandOrBlack.capsule, expectedCapsule, `§3.3: ${brandId} (${clamped}) resolves to ${expectedCapsule} on #000000`);
  assert.equal(islandOrBlack.capsuleForeground, "#FFFFFF");
  if (clamped === "#000000") {
    const whiteLock = pickupCardAppearance(pal, "white");
    assert.equal(whiteLock.capsule, "#000000", `I19-2: ${brandId} #000000 stays crisp #000000 on white lockscreen`);
    assert.equal(whiteLock.capsuleForeground, "#FFFFFF");
  }
}

// 3.14 + Popup 4 A2: Express pickup cards share resolveCardCapsule (0.12 distance threshold):
// - danniao (#3B2000) -> neutral rgba(255,255,255,0.16) on both default dark card and "black" Dynamic Island
// - yto (#581A7E) -> preserved #581a7e on both default dark card and "black" Dynamic Island
const danniaoCard = { ...PARCEL_ACTIVITY_PREVIEW, carrierIcon: "danniao" } as const;
const danniaoPal = pickupCardPalette(danniaoCard);
assert.equal(parcelCardPalette("#3B2000").capsule, "rgba(255,255,255,0.16)");
assert.equal(danniaoPal.capsule, "rgba(255,255,255,0.16)");
assert.equal(pickupCardAppearance(danniaoPal, "black").capsule, "rgba(255,255,255,0.16)");
assert.equal(pickupCardAppearance(danniaoPal, "white").capsule, "#3b2000");

const ytoCard = { ...PARCEL_ACTIVITY_PREVIEW, carrierIcon: "yto" } as const;
const ytoPal = pickupCardPalette(ytoCard);
assert.equal(parcelCardPalette("#581A7E").capsule, "#581a7e");
assert.equal(ytoPal.capsule, "#581a7e");
assert.equal(pickupCardAppearance(ytoPal, "black").capsule, "#581a7e");

for (const [brandId, title, expectedClamped] of [
  ["ruixing", "生椰拿铁", "#0022AA"],
  ["xingbake", "太妃榛果拿铁", "#00643C"],
  ["kudi", "生椰拿铁", "#A32439"],
  ["maidanglao", "巨无霸套餐", "#F0AD00"],
] as const) {
  const style = resolvePickupVisualStyle(mealRules, { brandId, productName: title, evidenceText: "" });
  const pal = pickupCardPalette({ kind: "meal", title, location: "测试店", code: "A002", mealBrandId: brandId, mealStyle: style });
  assert.equal(pal.capsule.toUpperCase(), expectedClamped, `I19-2: ${brandId} keeps clamped brand color ${expectedClamped} on dark card`);
  assert.equal(pal.capsuleForeground, "#FFFFFF");
  const islandOrBlack = pickupCardAppearance(pal, "black");
  assert.equal(islandOrBlack.capsule.toUpperCase(), expectedClamped, `I19-2: ${brandId} keeps clamped brand color ${expectedClamped} on #000000`);
  assert.equal(islandOrBlack.capsuleForeground, "#FFFFFF");
}
const previewPalette = pickupCardPalette(PARCEL_ACTIVITY_PREVIEW);
const dynamicAppearance = pickupCardAppearance(previewPalette);
assert.equal(dynamicAppearance.background, undefined);
assert.equal(pickupCardAppearance(jpgPalette).code, jpgPalette.code, "dynamic preserves the Pipi meal palette");
const blackAppearance = pickupCardAppearance(previewPalette, "black");
const whiteAppearance = pickupCardAppearance(previewPalette, "white");
assert.equal(blackAppearance.background, "#000000");
assert.equal(blackAppearance.titleColor, dynamicAppearance.titleColor);
assert.equal(whiteAppearance.background, "#ffffff");
assert.equal(whiteAppearance.titleColor, "#111111");
assert.equal(whiteAppearance.locationColor, "#57575b");
assert.equal(whiteAppearance.dotColor, "rgba(17,17,17,0.18)");
assert.equal(blackAppearance.code, previewPalette.code);
assert.equal(whiteAppearance.code, previewPalette.code);
assert.equal(whiteAppearance.capsule, previewPalette.capsule);
assert.equal(pickupCardAppearance(jpgPalette, "black").code, jpgPalette.code, "§3.8: black lockscreen preserves raw meal brand codeColor");
const smsPickup = independentPickupContent({
  id: "sms-neutral", kind: "pickup", code: "T012",
  smsStationName: "欢猫驿站", capturedAtMs: 1,
});
assert.ok(smsPickup?.target);
const neutralParcel = pickupCardPalette(smsPickup);
assert.equal(parcelCardArtwork({ ...smsPickup, code: "" }).sticker, undefined);
const neutralMeal = pickupCardPalette({
  kind: "meal", code: "T012", title: "Test", location: "",
  mealStyle: resolvePickupVisualStyle(mealRules, { brandId: "pickup", productName: "", evidenceText: "" }),
});
for (const surface of [undefined, "black", "white"] as const) {
  const parcel = pickupCardAppearance(neutralParcel, surface);
  const meal = pickupCardAppearance(neutralMeal, surface);
  assert.equal(parcel.capsule, meal.capsule, `neutral pickup capsule on ${surface ?? "home"}`);
  assert.equal(parcel.code, meal.code);
  assert.equal(parcel.capsuleForeground, meal.capsuleForeground);
}

const exampleDay = new Date(2026, 10, 18, 14);
const datedHandoff = handoffActivityContent({
  id: "synthetic-dated", kind: "handoff", platform: "pinduoduo", code: "S1111",
  capturedAtMs: Date.parse("2026-11-16T00:00:00Z"),
  windowStartAtMs: Date.parse("2026-11-18T16:30:00Z"),
});
assert.equal(datedHandoff?.businessDateKey, "2026-11-19");
assert.equal(parcelPickupSubtitle(datedHandoff!).symbol, "calendar.circle.fill");
assert.deepEqual(pickupDateSections([PARCEL_ACTIVITY_PREVIEW, datedHandoff!], true, "", exampleDay)
  .map(({ label, preview, items }) => [label, preview, items.length]),
[
  ["2026 年 11 月 18 日 周三", true, 1],
  ["2026 年 11 月 19 日 周四", false, 1],
]);
assert.equal(pickupDateSections([PARCEL_ACTIVITY_PREVIEW, datedHandoff!], false, "synthetic-dated", exampleDay)[0].key,
  "2026-11-19", "an explicitly requested record stays at the top");
assert.deepEqual(pickupDateSections([], false, "", exampleDay), []);
assert.equal(pickupDateSections([], true, "", exampleDay)[0].label, "2026 年 11 月 18 日 周三");

const number = "TEST81234567";
assert.equal(recognizeParcelWaybill("订单编号：TEST91234567 复制\n运单号：" + number), number);
assert.equal(recognizeParcelWaybill("顺丰速运 " + number + " | 物流电话"), number);
assert.equal(recognizeParcelWaybill(number + "\n复制"), number);
assert.equal(recognizeParcelWaybill(number), "");
assert.equal(recognizeParcelWaybill("快递单号：1" + "3" + "0".repeat(9)), "");
assert.equal(recognizeParcelWaybill("订单编号：" + number + "\n复制"), "");

const capture = Date.UTC(2026, 10, 16, 16, 30);
const parse = (value: string) => recognizeParcelCodes(parcelTextRows(value), capture);
const both = parse("测试驿站 测试店\n运单号：" + number + " 取件码 a1-0002");
assert.equal(both.lookup?.waybill, number);
assert.deepEqual(both.lookup?.pickup, { code: "A1-0002", locationName: "测试驿站 测试店" });
for (const [brand, platform] of [["菜鸟驿站", "cainiao"], ["多多驿站", "pinduoduo"], ["丰巢", "fengchao"]]) {
  const parsed = parse(brand + "\n取件码：\nABC123");
  assert.equal(parsed.lookup, undefined);
  assert.equal(parsed.independent?.kind, "pickup");
  assert.equal(parsed.independent?.platform, platform);
  assert.equal(parsed.independent?.code, "ABC123");
}
assert.deepEqual(parse("菜鸟驿站\n丰巢\n取件码 6821"), {});
assert.deepEqual(parse("菜鸟驿站\n运单号 TEST81234567\n运单号 TEST91234567\n取件码 6821"), {});
assert.deepEqual(parse("菜鸟驿站 运单号 TEST81234567 运单号 TEST91234567 取件码 6821"), {});
assert.equal(parse("运单号：" + number + "\n取件码 6821\n取件码 9326").lookup?.pickup, undefined);

const handoffParsed = parse("菜鸟\n待上门取件\n明天09:00–10:00上门取件\n寄件码\n9326");
assert.deepEqual(handoffParsed.independent, {
  kind: "handoff", platform: "cainiao", code: "9326", capturedAtMs: capture,
  windowText: "09:00–10:00", windowStartAtMs: Date.UTC(2026, 10, 18, 1), windowEndAtMs: Date.UTC(2026, 10, 18, 2),
});
const doorstepReturn = "退货详情\n闪电退货\n上门取件码 4836\n请将取件码报给上门快递员\n" +
  "今天 19:00-21:00（11月17日）顺丰速运 上门取件\n寄件人：测试用户\n顺丰速运快递员 测试";
for (const page of [doorstepReturn, doorstepReturn.replace("码 4836", "码\n4836")
  .replace("今天 ", "今天\n").replace("）顺丰速运 ", ")\n顺丰速运\n")]) {
  const result = parse(page);
  const item = result.independent;
  assert.ok(item && item.kind === "handoff");
  assert.equal(item.code, "4836");
  assert.equal(item.carrierCode, "SF");
  assert.equal(item.windowStartAtMs, Date.UTC(2026, 10, 17, 11));
  assert.equal(item.windowEndAtMs, Date.UTC(2026, 10, 17, 13));
  assert.equal(item.waybill, undefined);
  assert.equal(result.lookup, undefined);
}
assert.equal(parse(doorstepReturn + "\n上门取件码 9721").independent, undefined);
assert.equal(parse(doorstepReturn + "\n明天 10:00-11:00 顺丰速运上门取件").independent, undefined);
const pdd = "退货详情\n待快递员取件\n取件码 6821\n请在快递员上门后出示";
const handoffAndWaybill = parse(pdd + "\n09:00–10:00上门取件\n运单号：" + number);
assert.equal(handoffAndWaybill.lookup, undefined);
assert.deepEqual(handoffAndWaybill.independent, {
  kind: "handoff", platform: "pinduoduo", waybill: number, code: "6821", capturedAtMs: capture, windowText: "09:00–10:00",
});
assert.equal(parse(pdd + "\n取件码 9621").independent, undefined);
assert.equal(parse("待上门取件\n寄件码 9326").independent, undefined);
const sending = "寄件详情\n待上门取件\n预约 17:00–19:00 上门取件\n顺丰速运承运";
const syntheticSf = "SF" + "0".repeat(11) + "391";
const decoratedAttribution = "［顺丰速运承运（示例服务）］服务说明";
const carrierPage = ["寄件详情", "待上门取件", "取件码 6213", decoratedAttribution];
const decoratedHandoff = parse([...carrierPage, syntheticSf + " 示"].join("\n")).independent!;
assert.deepEqual([decoratedHandoff.carrierCode, decoratedHandoff.waybill], ["SF", syntheticSf]);
for (const invalidLine of ["订单号：" + syntheticSf, syntheticSf + " TEST91234567", "仅供示例 " + syntheticSf]) {
  assert.equal(parse([...carrierPage, invalidLine].join("\n")).independent?.waybill, undefined);
}
for (const kind of ["pickup", "handoff"] as const) {
  const data = { id: "synthetic-sf-record", kind, capturedAtMs: capture, waybill: syntheticSf, code: "6213" };
  assert.equal(parcelCardArtwork(independentPickupContent(data)!).sticker?.name, "sf.png");
  assert.equal(parcelCardArtwork(independentPickupContent({ ...data, carrierCode: "ZTO" })!).sticker?.name, "zto.png");
  assert.notEqual(parcelCardArtwork(independentPickupContent({ ...data, waybill: "SFTEST12345678" })!).sticker?.name, "sf.png");
}
for (const attribution of ["[顺丰速运承运(示例服务)]", "顺丰速运 承运（示例服务）"]) {
  const recognized = parse(["寄件详情", "待上门取件", "取件码 6213", attribution, syntheticSf].join("\n"));
  assert.equal(recognized.lookup, undefined);
  assert.deepEqual(recognized.independent, {
    kind: "handoff", code: "6213", capturedAtMs: capture, waybill: syntheticSf, carrierCode: "SF",
  });
}
const recipientWithCarrier = parse("菜鸟驿站\n顺丰速运\n取件码 6213").independent!;
assert.equal(recipientWithCarrier.carrierCode, "SF");
assert.equal(parcelCardArtwork(independentPickupContent({ ...recipientWithCarrier, id: "synthetic-receipt" })!).sticker?.name, "sf.png");
assert.equal(parse("菜鸟驿站\n顺丰速运\n中通快递\n取件码 6213").independent?.carrierCode, undefined);
for (const label of ["取件码", "寄件码"]) {
  const generic = parse(sending + "\n" + label + "\n6213\n运单号：" + number);
  assert.equal(generic.lookup, undefined);
  assert.deepEqual(generic.independent, {
    kind: "handoff", waybill: number, carrierCode: "SF", code: "6213", capturedAtMs: capture, windowText: "17:00–19:00",
  });
  const card = independentPickupContent({ ...generic.independent!, id: "synthetic-shipping" });
  assert.equal(card?.title, "寄件码");
  assert.equal(card?.code, "6213");
  assert.equal(card?.platform, undefined);
  assert.equal(parcelCardArtwork(card!).sticker?.path, "parcel-activity/sf.png");
  assert.equal(parcelCardArtwork(card!).mark?.path, "parcel-activity/island-carrier-sf.png");
}
const brandedSender = parse(pdd + "\n顺丰速运承运\n运单号：" + number).independent!;
assert.equal(parcelCardArtwork(independentPickupContent({ ...brandedSender, id: "branded-shipping" })!).sticker?.path,
  "platform-accounts/pinduoduo.png");
const confirmedSender = parse("菜鸟\n待上门取件\n寄件码 K019\n顺丰速运承运\n运单号：" + number).independent!;
for (const [record, sticker, mark] of [
  [brandedSender, "platform-accounts/pinduoduo.png", "parcel-activity/island-platform-pinduoduo.png"],
  [confirmedSender, "platform-accounts/cainiao.png", "parcel-activity/island-platform-cainiao.png"],
  [decoratedHandoff, "parcel-activity/sf.png", "parcel-activity/island-carrier-sf.png"],
] as const) {
  const saved = { ...record, id: "synthetic-shipping-art" };
  const [home] = activePickupCards([], [saved], { "record:synthetic-shipping-art": "douyin" });
  assert.equal(nextPickupArtwork(home), undefined, "provider evidence or a resolved carrier disables the artwork action");
  assert.equal(home.artworkChoice, undefined, "a previous local selection does not override the latest parcel evidence");
  for (const content of [home, { ...home, artworkSwitchable: true, artworkChoice: "douyin" } as const]) {
    const art = parcelCardArtwork(content);
    assert.equal(art.sticker?.path, sticker, "Home and old Lock Screen payloads use the same preferred artwork");
    assert.equal(art.mark?.path, mark, "the Dynamic Island uses the corresponding mark");
  }
}
const neutralSender = parse("寄件详情\n待上门取件\n取件码 K019").independent!;
const [unattributed] = activePickupCards([], [{ ...neutralSender, id: "neutral-art" }], { "record:neutral-art": "douyin" });
assert.equal(nextPickupArtwork(unattributed), undefined, "the neutral sender template has no channel picker");
assert.equal(unattributed.artworkChoice, undefined);
assert.equal(parcelCardArtwork({ platform: "pinduoduo", carrierIcon: "sf", code: "6291" }).sticker?.name, "sf.png");
assert.equal(parcelCardArtwork({ artworkChoice: "fengchao", platform: "pinduoduo", carrierIcon: "sf", code: "6291" }).sticker?.name, "fengchao.png");
assert.equal(parse(sending.replace("顺丰速运承运", "顺丰速运承运\n中通快递承运") + "\n取件码 6213").independent?.carrierCode, undefined);
assert.equal(parse(sending + "\n取件码 6213\n寄件码 7421").independent, undefined);
const disputed = recognizeParcelCodes(parcelTextRows(sending + "\n取件码 6213\n寄件码 7421\n运单号：" + number), capture,
  { waybill: number, capturedAtMs: capture, pickup: { code: "6213" } });
assert.deepEqual(disputed, { lookup: { waybill: number, capturedAtMs: capture } },
  "a model returning one code cannot reinterpret ambiguous sender credentials as a recipient pickup");
assert.equal(parse("寄件详情\n取件码 6213").independent, undefined);
assert.equal(parse(sending + "\n取件码 6213\n运单号 TEST81234567\n运单号 TEST91234567").independent?.waybill,
  undefined, "two waybills cannot be associated with one handoff");
const plainWaybill = "5280000000007";
const plainSendingRows = parcelTextRows(sending + "\n" + plainWaybill + " 复制\n取件码 6213");
assert.equal(recognizeParcelCodes(plainSendingRows, capture).independent?.waybill, plainWaybill);
assert.equal(recognizeParcelCodes(plainSendingRows, capture, { waybill: "TEST91234567", capturedAtMs: capture })
  .independent?.waybill, undefined, "different credible screenshot and online numbers leave the sender card unlinked");

function row(text: string, left: number, top: number) {
  return { text, bounds: { left, top, right: left + 280, bottom: top + 28 } };
}
const stationRow = row("上海示例广场店", 150, 20);
const codeRow = row("5-2-1234", 160, 70);
const waybillRow = row("韵达快递 " + number, 165, 110);
const cards = recognizeParcelCodes([stationRow, codeRow, {
  text: "6666", bounds: { left: 10, top: 95, right: 80, bottom: 106 },
}, waybillRow], capture);
assert.deepEqual(cards.lookup?.pickup, { code: "5-2-1234", locationName: "上海示例广场店", carrierCode: "YD" });
assert.equal(recognizeParcelCodes([stationRow, row("10-02", 160, 70), waybillRow], capture).lookup?.pickup, undefined);
assert.equal(recognizeParcelCodes([stationRow, codeRow, row("快递单号 " + number, 165, 110)], capture).lookup?.pickup, undefined);

const parcel: Shipment = {
  identity: {
    id: "synthetic-parcel",
    bindingSource: null,
    sourceOwner: "synthetic",
    sourceId: number,
    phoneTail: "",
    courierCode: "sf",
    companyName: "顺丰速运",
    manuallyAdded: false,
    createdAtMs: 1,
  },
  timeline: {
    provider: "synthetic",
    waybill: number,
    courierCode: "sf",
    companyName: "顺丰速运",
    semantic: "WAITING_PICKUP",
    statusEventAtMs: 2,
    latestTimeText: "",
    latestDetail: "",
    tracks: [],
    successAtMs: 2,
  },
  updatedAtMs: 2,
};
const pickup = {
  platform: "cainiao" as const,
  waybill: number,
  waybillGeneration: 0,
  capturedAtMs: 2,
  code: "1-2-3456",
  locationName: "测试驿站",
};
const attached = applyRecognizedPickup(parcel, both.lookup!);
assert.equal(attached.pickup?.code, "A1-0002");
assert.equal(parcelActivityContent(attached)?.code, "A1-0002");
const newGeneration = { ...parcel, waybillReuseAtMs: capture + 1 };
assert.equal(applyRecognizedPickup(newGeneration, both.lookup!), newGeneration);
const mismatched = { ...both.lookup!, waybill: "TEST91234567" };
assert.equal(applyRecognizedPickup(parcel, mismatched), parcel);
assert.equal(parcelActivityContent(parcel), null);
assert.equal(parcelActivityContent({ ...parcel, pickup })?.code, pickup.code);
assert.equal(parcelActivityContent({ ...parcel, pickup })?.location, pickup.locationName);
assert.equal(parcelActivityContent({ ...parcel, pickup, waybillReuseAtMs: 3 }), null);
assert.equal(parcelActivityContent({ ...parcel, pickup: { ...pickup, waybill: "TEST91234567" } }), null);
assert.equal(parcelActivityContent({ ...parcel, pickup: { ...pickup, capturedAtMs: 0 } }), null);
assert.equal(parcelActivityContent({ ...parcel, pickup, forcedCompletedAtMs: 3 }), null);
assert.equal(parcelActivityContent({ ...parcel, pickup, timeline: { ...parcel.timeline, semantic: "COMPLETED" } }), null);

const unrecognized = { ...parcel, pickup: { ...pickup, platform: undefined },
  identity: { ...parcel.identity, courierCode: "", companyName: "" } };
const station = parcelActivityContent(unrecognized)!;
assert.equal(nextPickupArtwork(station), "cainiao");
const stationKey = parcelCardKey(station);
assert.equal(nextPickupArtwork(withPickupArtwork(station, { [stationKey]: "cainiao" })), "pinduoduo");
assert.equal(nextPickupArtwork(withPickupArtwork(station, { [stationKey]: "pinduoduo" })), "fengchao");
const cabinetArt = activePickupCards([unrecognized], [], { [stationKey]: "fengchao" })[0];
assert.equal(nextPickupArtwork(cabinetArt), "cainiao");
assert.equal(parcelCardArtwork(cabinetArt).sticker?.path, "parcel-activity/fengchao.png");
assert.equal(cabinetArt.platform, undefined, "station artwork does not claim a cabinet session");
const recognized = activePickupCards([{ ...parcel, pickup }], [], { [stationKey]: "fengchao" })[0];
assert.equal(nextPickupArtwork(recognized), undefined, "a resolved carrier supersedes the local fallback");
assert.equal(parcelCardArtwork(recognized).sticker?.path, "parcel-activity/sf.png");
assert.equal(nextPickupArtwork(parcelActivityContent({
  ...parcel, pickup, identity: { ...parcel.identity, companyName: "" },
})!), undefined, "a known carrier code suffices even while its name is missing");

const appointmentStart = Date.UTC(2026, 10, 16, 7);
const appointmentEnd = appointmentStart + 2 * 60 * 60 * 1000;
const handoff: ParcelHandoffRecord = {
  id: "synthetic-handoff", kind: "handoff", platform: "cainiao", code: "9543",
  capturedAtMs: appointmentStart - 1, windowStartAtMs: appointmentStart, windowEndAtMs: appointmentEnd,
};
assert.equal(handoffActivityContent(handoff)?.location, "11-16 15:00–17:00 上门");
const overnightStart = Date.UTC(2026, 10, 16, 15);
const overnightEnd = overnightStart + 2 * 60 * 60 * 1000;
assert.equal(handoffActivityContent({ ...handoff, windowStartAtMs: overnightStart, windowEndAtMs: overnightEnd })
  ?.location, "11-16 23:00–11-17 01:00 上门");
const deadline = appointmentEnd + 3_600_000;
assert.equal(handoffActivityContent(handoff)?.expiresAtMs, deadline);
assert.equal(handoffActivityContent({ ...handoff, expiredAtMs: deadline }), null);
assert.equal(nextPickupArtwork(handoffActivityContent(handoff)!), undefined, "explicit Cainiao source locks the artwork");
const timeOnly = handoffActivityContent({ ...handoff, platform: "pinduoduo", windowEndAtMs: undefined, windowText: "15:00–17:00" });
assert.equal(nextPickupArtwork(timeOnly!), "cainiao");
const handoffKey = parcelCardKey(timeOnly!);
assert.equal(nextPickupArtwork(withPickupArtwork(timeOnly!, { [handoffKey]: "cainiao" })), "jingdong");
assert.equal(nextPickupArtwork(withPickupArtwork(timeOnly!, { [handoffKey]: "jingdong" })), "douyin");
const douyin = withPickupArtwork(timeOnly!, { [handoffKey]: "douyin" });
assert.equal(nextPickupArtwork(douyin), "pinduoduo");
assert.equal(nextPickupArtwork(withPickupArtwork(timeOnly!, { [handoffKey]: "pinduoduo" })), "cainiao");
assert.equal(douyin.platform, "pinduoduo", "handoff artwork retains the recognized source");
assert.equal(parcelCardArtwork(douyin).mark?.path, "parcel-activity/island-platform-douyin.png");
assert.equal(parcelCardArtwork(douyin).sticker?.path, "platform-accounts/douyin.png");
assert.equal(timeOnly?.location, "15:00–17:00 上门");
assert.equal(timeOnly?.expiresAtMs, undefined);
assert.deepEqual(activePickupCards([parcel]), []);
assert.equal(activePickupCards([parcel], [handoff]).length, 1);
assert.equal(activePickupCards([parcel], [{ ...handoff, completedAtMs: appointmentStart }]).length, 0);
assert.equal(activePickupCards([parcel], [{
  kind: "pickup", id: "synthetic-station", platform: "cainiao", capturedAtMs: 2, code: "1-2-3456",
}])[0]?.title, "菜鸟驿站");

const service = ["parcel-activity-action", "parcel-live-activity"].map((name) =>
  stripTypeScriptTypes(readFileSync(new URL(`../services/${name}.ts`, import.meta.url), "utf8"), { mode: "transform" })
    .replace(/^import[\s\S]*?;\n/gm, "").replace(/^export /gm, ""),
).join("\n");
const events: string[] = [];
let lockScreenBoxCopied = false;
let mealBrandCopied = false;
const pendingArtwork = new Map<string, string>();
let current: Shipment = { ...parcel, pickup };
let records: PickupCodeRecord[] = [];
let parcelRevision = 0;
const snapshot = () => ({ revision: parcelRevision, shipments: [current], pickupCodeRecords: records });
let stateReads = 0;
let loadFailed = false;
let session: unknown = null;
let activityId = "";
let linkId = "";
let nextId = 0;
let nextLink = 0;
let now = appointmentStart;
let staleDate: number | undefined;
let failEnd = false;
let capacity = Infinity;
let activitiesEnabled = true;
let owner: symbol | undefined;
let onStart: (() => Promise<void>) | undefined;
let meals: ParcelActivityContent[] = [];
let pickupGeneration = 0;
let sharedMeta: {
  stateRef?: string; mealStateRef?: string;
  nativePickupTabClose?: { activityId: string; stateRef?: string; mealStateRef?: string };
} = {};
const refused = new Set<string>();
const completions: string[] = [];
const shortcutAlerts: { code: string; title: string; body: string }[] = [];
const native = new Map<string, ReturnType<typeof makeActivity>>();
const removed = new Set<string>();
const omitted = new Set<string>();
const activityUpdateListeners = new Set<(detail: { id: string; state: string }) => void>();
let batchStatusReads = 0;
const activeCodes = () => [...native.values()]
  .filter((item) => item.state === "active")
  .sort((left, right) => right.rank - left.rank)
  .map((item) => item.code);
function makeActivity() {
  const activity = {
    activityId: "synthetic-activity-" + ++nextId,
    state: "dismissed",
    rank: 0,
    code: "",
    previewLinkId: undefined as string | undefined,
    cabinetActionId: undefined as string | undefined,
    lockScreenStyle: undefined as ParcelLockScreenStyle | undefined,
    start: async ({ code, mealBrandId, lockScreenStyle, previewLinkId, cabinetActionId }: ParcelActivityContent & {
      lockScreenStyle?: ParcelLockScreenStyle; previewLinkId?: string; cabinetActionId?: string;
    },
      options?: { staleDate?: number; relevanceScore?: number }) => {
      if (onStart) await onStart();
      assert.equal(lockScreenBoxCopied, true, "the shared artwork must exist before the host snapshots the card");
      if (mealBrandId === "jpgcoffee") assert.ok(mealBrandCopied, "the branded badge must exist before the snapshot");
      if (activeCodes().length >= capacity || refused.has(code)) return false;
      events.push("start " + code);
      staleDate = options?.staleDate;
      activity.state = "active";
      activity.code = code;
      activity.previewLinkId = previewLinkId;
      activity.cabinetActionId = cabinetActionId;
      activity.lockScreenStyle = lockScreenStyle;
      activity.rank = options?.relevanceScore ?? 0;
      activityId = activity.activityId;
      native.set(activityId, activity);
      return true;
    },
    update: async ({ code, lockScreenStyle, previewLinkId, cabinetActionId }: {
      code: string; lockScreenStyle?: ParcelLockScreenStyle; previewLinkId?: string; cabinetActionId?: string;
    },
      options?: { relevanceScore?: number; alert?: { title: string; body: string } }) => {
      if (options?.alert) {
        assert.ok(receipts().some(receipt => receipt.id === activity.activityId));
        shortcutAlerts.push({ code, ...options.alert });
      }
      events.push("update " + code);
      activity.code = code;
      activity.previewLinkId = previewLinkId;
      activity.cabinetActionId = cabinetActionId;
      activity.lockScreenStyle = lockScreenStyle;
      activity.rank = options?.relevanceScore ?? 0;
      return true;
    },
    end: async (_content: unknown, options: { dismissTimeInterval?: number }) => {
      assert.equal(options.dismissTimeInterval, 0);
      if (failEnd) return false;
      events.push("end");
      activity.state = "ended";
      for (const listener of activityUpdateListeners) listener({ id: activity.activityId, state: "ended" });
      return true;
    },
  };
  return activity;
}
let cabinetSession: {
  generation: string;
  credentials: { kind: "cabinet"; cabinetLinks: { recordKey: string; parcel: Record<string, string> }[] };
} | null = null;
const activityGlobals = {
  cabinetForCard,
  platformSession: () => cabinetSession,
  sha256Hex: (value: string) => createHash("sha256").update(value).digest("hex"),
  Path: { join: (...parts: string[]) => parts.join("/") },
  Script: { directory: "/synthetic" },
  UUID: { string: () => { linkId = "synthetic-link-" + ++nextLink; return linkId; } },
  Date: { now: () => now },
  FileManager: {
    appGroupDocumentsDirectory: "/synthetic-shared",
    createDirectorySync: () => {},
    existsSync: (path: string) => path.endsWith(PARCEL_LOCK_SCREEN_BOX) ? lockScreenBoxCopied
      : path.endsWith("/brand-jpgcoffee.png") ? mealBrandCopied : true,
    isFileSync: () => true,
    // Staged files already match the bundle; a missing one is copied to a temporary name and renamed into place.
    statSync: () => ({ size: 1 }),
    readAsDataSync: () => ({ toBase64String: () => "synthetic" }),
    removeSync: () => {},
    copyFileSync: (source: string, pending: string) => { pendingArtwork.set(pending, source); },
    renameSync: (pending: string, destination: string) => {
      const source = pendingArtwork.get(pending);
      pendingArtwork.delete(pending);
      if (destination === "/synthetic-shared/art/brand-jpgcoffee.png") {
        assert.equal(source, "/synthetic/assets/meal-pickup/brand-jpgcoffee.png");
        mealBrandCopied = true;
        return;
      }
      assert.equal(source, `/synthetic/assets/parcel-activity/${PARCEL_LOCK_SCREEN_BOX}`);
      assert.equal(destination, `/synthetic-shared/art/${PARCEL_LOCK_SCREEN_BOX}`);
      lockScreenBoxCopied = true;
    },
  },
  Storage: {
    get: () => session,
    set: (_key: string, value: unknown) => { session = value; return true; },
    remove: () => { session = null; },
  },
  LiveActivity: {
    areActivitiesEnabled: async () => activitiesEnabled,
    addActivityUpdateListener: (listener: (detail: { id: string; state: string }) => void) => {
      activityUpdateListeners.add(listener);
    },
    removeActivityUpdateListener: (listener: (detail: { id: string; state: string }) => void) => {
      activityUpdateListeners.delete(listener);
    },
    getAllActivities: async () => {
      batchStatusReads++;
      return [...native.values()].filter(item => !omitted.has(item.activityId))
        .map(({ activityId, state }) => ({ id: activityId, state }));
    },
    getActivityState: async (id: string) => native.get(id)?.state ?? null,
    waitForDismissal: async (id: string, { timeoutMs }: { timeoutMs: number }) => {
      assert.ok(timeoutMs > 0 && timeoutMs < 1500, "the host wait is bounded within the shared lease acquisition window");
      return removed.has(id) ? "dismissed" : native.has(id) ? "timedOut" : "unknown";
    },
    from: async (id: string) => native.get(id) ?? null,
  },
  PipiParcelActivity: makeActivity,
  PARCEL_ACTIVITY_ART: "art",
  PARCEL_LOCK_SCREEN_BOX,
  PARCEL_ACTIVITY_PREVIEW,
  parcelCardArtwork,
  parcelActivityContent,
  independentPickupContent,
  withPickupArtwork,
  activePickupCards,
  activeMealCards: () => meals.filter(card => (card.expiresAtMs ?? Infinity) > now),
  mealCredentialScope: () => "synthetic-scope",
  readMeals: () => null,
  mealCard: (scope: string, id: string) => meals.find(card => card.target && "mealId" in card.target &&
    card.target.mealId === id && card.target.mealScope === scope && (card.expiresAtMs ?? Infinity) > now) ?? null,
  parcelCardKey,
  loadState: () => { stateReads++; return snapshot(); },
  peekStateRevision: () => parcelRevision,
  stateLoadFailure: () => loadFailed,
  visibleShipments: (state: { shipments: Shipment[] }) => state.shipments,
  withSharedFileTransaction: (run: () => unknown) => run(),
  sharedData: () => sharedMeta,
  publishSharedData: (patch: typeof sharedMeta) => { sharedMeta = { ...sharedMeta, ...patch }; },
  completeCurrentParcelCard: ({ target }: ParcelActivityContent) => {
    assert.ok(target);
    if ("recordId" in target) {
      completions.push(target.recordId);
      records = records.map((item) => item.id === target.recordId ? { ...item, completedAtMs: now } : item);
    } else if ("shipmentId" in target) {
      assert.equal(target.waybill, current.pickup?.waybill);
      assert.equal(target.waybillGeneration, current.waybillReuseAtMs ?? 0);
      completions.push(target.shipmentId);
      current = { ...current, forcedCompletedAtMs: now };
    }
    sharedMeta = { ...sharedMeta, stateRef: "synthetic-state-" + ++pickupGeneration };
    return snapshot();
  },
  completeMeal: (scope: string, id: string) => {
    const previous = meals;
    meals = previous.filter(card => !(card.target && "mealId" in card.target &&
      card.target.mealId === id && card.target.mealScope === scope));
    if (meals.length === previous.length) return false;
    completions.push(id);
    sharedMeta = { ...sharedMeta, mealStateRef: "synthetic-meal-" + ++pickupGeneration };
    return true;
  },
  synchronizeMeals: async () => {},
  acquireDurableRefreshLease: (key: string) => {
    assert.equal(key, "parcel-activities");
    if (owner) return null;
    const token = Symbol(key);
    owner = token;
    return { isCurrent: () => owner === token, release: () => { if (owner === token) owner = undefined; } };
  },
  pauseWhileActive: (ms: number) => new Promise(resolve => setTimeout(resolve, ms)),
  writeDiagnostic: () => {},
  beginDiagnosticOperation: () => () => {},
};
const createHost = (overrides: Record<string, unknown> = {}) => runInNewContext(service + "\n({ startParcelActivity, startAllParcelActivities, stopParcelActivity, startParcelActivityPreview, stopParcelActivityPreview, onParcelActivityChanged, nativePickupTabCloseId, reconcileParcelActivity, reopenParcelActivities, retireCompletedParcelActivities, retireExpiredMealActivities, parcelActivitySceneChanged, parcelActivityStatus, parcelActivityTarget, resolveCabinetActivity, completeParcelActivity, showShortcutPickupActivities, setParcelLockScreenStyle });", { ...activityGlobals, ...overrides });
const host = createHost();
const hasActivity = async () => (await host.parcelActivityStatus()).count > 0;
const target = parcelActivityContent(current)!.target;
await host.startParcelActivity(target);
session = (session as { receipts: unknown[] }).receipts[0];
assert.equal((await host.parcelActivityStatus()).lockScreenStyle, "dynamic", "legacy receipts default to dynamic");
assert.equal(host.parcelActivityTarget(snapshot(), linkId)?.shipmentId, parcel.identity.id);
host.reconcileParcelActivity(snapshot());
await hasActivity();
assert.deepEqual(events, ["start " + pickup.code], "an unrelated revision leaves the same activity in place");
current = { ...current, pickup: { ...pickup, code: "2-3-4567" } };
host.reconcileParcelActivity(snapshot());
assert.equal(await hasActivity(), true);
assert.deepEqual(events, ["start " + pickup.code, "update 2-3-4567"]);
assert.equal(stateReads, 1, "committed screen revisions do not re-read the saved state");
loadFailed = true;
host.reconcileParcelActivity(snapshot());
assert.equal(await hasActivity(), true, "an unreadable snapshot is not completion");
loadFailed = false;
current = { ...current, forcedCompletedAtMs: 3 };
host.reconcileParcelActivity(snapshot());
assert.equal(await hasActivity(), false);
assert.equal(events.at(-1), "end");
assert.equal(host.parcelActivityTarget(snapshot(), linkId), undefined);

current = { ...parcel, pickup };
await host.startParcelActivity(target);
native.get(activityId)!.state = "dismissed";
host.reconcileParcelActivity(snapshot());
assert.equal(await hasActivity(), false);
assert.equal(events.filter((event) => event.startsWith("start")).length, 2);

records = [handoff];
await host.startParcelActivity({ recordId: handoff.id });
assert.equal(host.parcelActivityTarget(snapshot(), linkId)?.recordId, handoff.id);
records = [{ ...handoff, completedAtMs: appointmentStart }];
host.reconcileParcelActivity(snapshot());
assert.equal(await hasActivity(), false);
assert.equal(events.at(-1), "end");
assert.equal(activePickupCards([current], records)[0]?.code, pickup.code);

records = [handoff];
await host.startParcelActivity({ recordId: handoff.id });
assert.equal(staleDate, deadline);
now = deadline;
host.reconcileParcelActivity(snapshot());
assert.equal(await hasActivity(), true, "the clock is not a committed terminal state");
records = [{ ...handoff, expiredAtMs: deadline }];
host.reconcileParcelActivity(snapshot());
assert.equal(await hasActivity(), false);
assert.equal(events.at(-1), "end");

now = appointmentStart;
const otherHandoff = { ...handoff, id: "synthetic-other-handoff" };
records = [handoff, otherHandoff];
await host.startParcelActivity({ recordId: handoff.id });
await host.completeParcelActivity({ linkId: "stale-link", kind: "handoff" });
assert.equal(completions.length, 0);
failEnd = true;
await assert.rejects(host.completeParcelActivity({ linkId: linkId, kind: "handoff" }), /实时活动结束失败/);
assert.equal(records[0].completedAtMs, now, "the handoff is saved before ending the activity");
assert.equal(records[1].completedAtMs, undefined, "a different handoff is unaffected");
failEnd = false;
await host.completeParcelActivity({ linkId: linkId, kind: "handoff" });
assert.deepEqual(completions, [handoff.id], "an end retry never writes the handoff twice");
assert.equal(await hasActivity(), false);
records = [{ kind: "pickup", id: "synthetic-receiver", platform: "cainiao", capturedAtMs: now, code: "4-5-6789" }];
await host.startParcelActivity({ recordId: "synthetic-receiver" });
await host.completeParcelActivity({ linkId: linkId, kind: "handoff" });
assert.equal(records[0].completedAtMs, undefined, "a receiver code cannot be completed by the handoff intent");
assert.equal(await hasActivity(), true);

await host.completeParcelActivity({ linkId: linkId, kind: "pickup" });
assert.equal(records[0].completedAtMs, now);
assert.equal(current.forcedCompletedAtMs, undefined);
assert.equal(await hasActivity(), false);

await host.startParcelActivity(target);
await host.completeParcelActivity({ linkId: linkId, kind: "pickup" });
assert.equal(current.forcedCompletedAtMs, now);
assert.equal(await hasActivity(), false);
assert.deepEqual(completions, [handoff.id, "synthetic-receiver", parcel.identity.id]);

current = { ...parcel, pickup };
await host.startParcelActivity(target);
current = { ...parcel, pickup: { ...pickup, waybillGeneration: now }, waybillReuseAtMs: now };
await host.completeParcelActivity({ linkId: linkId, kind: "pickup" });
assert.equal(current.forcedCompletedAtMs, undefined, "a reused waybill cannot be completed by its old activity");
assert.equal(await hasActivity(), false);
assert.equal(completions.length, 3);

current = { ...parcel, pickup: undefined };
const firstPickup: PickupCodeRecord = {
  kind: "pickup", id: "synthetic-first", platform: "cainiao", capturedAtMs: now - 3, code: "A-1234",
};
const thirdPickup: PickupCodeRecord = {
  ...firstPickup, id: "synthetic-third", capturedAtMs: now + 1, code: "C-7890",
};
records = [firstPickup, thirdPickup, { ...handoff, capturedAtMs: now }];
capacity = 2;
await assert.rejects(host.startAllParcelActivities(), /部分实时活动暂时无法显示/);
assert.deepEqual(activeCodes(), [thirdPickup.code, handoff.code], "start the newest records across both kinds first");
assert.equal((await host.parcelActivityStatus()).showAll, true);

const fourthPickup = { ...firstPickup, id: "synthetic-fourth", capturedAtMs: now + 2, code: "D-1234" };
records = [...records, fourthPickup];
host.reconcileParcelActivity(snapshot());
await host.parcelActivityStatus();
assert.deepEqual(activeCodes(), [fourthPickup.code, thirdPickup.code], "a full host swaps only the oldest activity");
assert.equal(records.find((item) => item.id === handoff.id)?.completedAtMs, undefined);

const fifthPickup = { ...firstPickup, id: "synthetic-fifth", capturedAtMs: now + 3, code: "E-5678" };
refused.add(fifthPickup.code);
records = [...records, fifthPickup];
host.reconcileParcelActivity(snapshot());
await host.parcelActivityStatus();
assert.deepEqual(activeCodes(), [fourthPickup.code, thirdPickup.code], "another refusal restores the displaced record");

const fourthReceipt = (session as { receipts: { id: string; linkId: string; target: { recordId: string } }[] })
  .receipts.find((receipt) => receipt.target.recordId === fourthPickup.id)!;
await host.completeParcelActivity({ linkId: fourthReceipt.linkId, kind: "pickup" });
assert.deepEqual(activeCodes(), [thirdPickup.code], "completion ends the matching id while its sibling is still active");
records = records.filter((item) => item.id !== fifthPickup.id);
host.reconcileParcelActivity(snapshot());
await host.parcelActivityStatus();
assert.deepEqual(activeCodes(), [thirdPickup.code, handoff.code], "a freed place is filled at the next synchronization");

const dismissedReceipt = (session as { receipts: { id: string; target: { recordId: string } }[] })
  .receipts.find((receipt) => receipt.target.recordId === thirdPickup.id)!;
native.get(dismissedReceipt.id)!.state = "dismissed";
host.reconcileParcelActivity(snapshot());
await host.parcelActivityStatus();
assert.deepEqual(activeCodes(), [handoff.code, firstPickup.code], "a dismissed card stays dismissed");
await host.stopParcelActivity();
assert.equal((await host.parcelActivityStatus()).showAll, false);
assert.deepEqual(activeCodes(), []);

records = [firstPickup];
let previewTransitions = 0;
const nativeTabClosures: string[] = [];
const siblingEndedIds: string[] = [];
const unsubscribePreview = host.onParcelActivityChanged((change: { kind: "preview" } | { kind: "pickup-tab-empty"; activityId: string } | { kind: "activity-ended"; activityId: string }) => {
  if (change.kind === "preview") previewTransitions++;
  else if (change.kind === "pickup-tab-empty") nativeTabClosures.push(change.activityId);
  else siblingEndedIds.push(change.activityId);
});
await host.startAllParcelActivities();
Reflect.deleteProperty(session as object, "lockScreenStyle");
assert.equal((await host.parcelActivityStatus()).lockScreenStyle, "dynamic", "old registries retain their dynamic style");
await host.startParcelActivityPreview();
await host.startParcelActivityPreview();
assert.deepEqual(activeCodes(), [firstPickup.code, PARCEL_ACTIVITY_PREVIEW.code]);
assert.equal((await host.parcelActivityStatus()).count, 1);
assert.equal((await host.parcelActivityStatus()).previewing, true);
assert.equal(previewTransitions, 1, "the pickup tab is notified only after the saved preview starts");
const sameActivities = () => [...native.values()].filter(item => item.state === "active")
  .map(({ activityId, code, rank }) => ({ activityId, code, rank }));
const previousActivities = sameActivities();
const styleEventIndex = events.length;
const batchReadsBeforeStyle = batchStatusReads;
await host.setParcelLockScreenStyle("white");
assert.equal(batchStatusReads, batchReadsBeforeStyle + 1, "all running cards share one native status read");
assert.deepEqual(sameActivities(), previousActivities, "changing appearance preserves activity identity and relevance");
assert.deepEqual(events.slice(styleEventIndex), ["update " + firstPickup.code, "update " + PARCEL_ACTIVITY_PREVIEW.code]);
assert.equal(previewTransitions, 1, "recoloring is not a new preview");
assert.ok([...native.values()].filter(item => item.state === "active").every(item => item.lockScreenStyle === "white"));
const savedStyleHost = createHost();
assert.equal((await savedStyleHost.parcelActivityStatus()).lockScreenStyle, "white", "a new runtime reads the saved style");
const receipts = () => (session as { receipts: { id: string; linkId?: string; target?: unknown }[] }).receipts;
const originalPreview = receipts().find(receipt => !receipt.target)!;
const realReceipt = receipts().find(receipt => receipt.target)!;
assert.ok(originalPreview.linkId, "the example capsule addresses a specific preview instance");
assert.equal(native.get(originalPreview.id)?.previewLinkId, originalPreview.linkId);
delete originalPreview.linkId;
native.get(originalPreview.id)!.previewLinkId = undefined;
host.reconcileParcelActivity(snapshot());
await host.parcelActivityStatus();
const previewReceipt = receipts().find(receipt => !receipt.target)!;
assert.equal(previewReceipt.id, originalPreview.id, "an existing preview keeps its native instance");
assert.ok(previewReceipt.linkId);
assert.equal(native.get(previewReceipt.id)?.previewLinkId, previewReceipt.linkId, "an existing preview becomes interactive");
const beforePreviewClose = completions.length;
await savedStyleHost.completeParcelActivity({ kind: "preview", linkId: realReceipt.linkId });
await savedStyleHost.completeParcelActivity({ kind: "pickup", linkId: previewReceipt.linkId });
failEnd = true;
await assert.rejects(savedStyleHost.completeParcelActivity({ kind: "preview", linkId: previewReceipt.linkId }), /实时活动结束失败/);
failEnd = false;
assert.deepEqual(activeCodes(), [firstPickup.code, PARCEL_ACTIVITY_PREVIEW.code]);
await savedStyleHost.completeParcelActivity({ kind: "preview", linkId: previewReceipt.linkId });
assert.equal((await host.parcelActivityStatus()).previewing, false);
assert.equal(previewTransitions, 2, "the native end also clears the app's preview");
assert.deepEqual(activeCodes(), [firstPickup.code], "closing the example keeps the real card active");
assert.deepEqual(nativeTabClosures, [], "ending a preview with a remaining card cannot hide the tab");
assert.equal(completions.length, beforePreviewClose, "closing the example cannot complete a real record");
assert.equal((await host.parcelActivityStatus()).showAll, true);
await host.startParcelActivityPreview();
await savedStyleHost.completeParcelActivity({ kind: "preview", linkId: previewReceipt.linkId });
assert.equal((await host.parcelActivityStatus()).previewing, true, "an obsolete capsule cannot end a replacement preview");
await host.stopParcelActivityPreview();
assert.deepEqual(activeCodes(), [firstPickup.code], "ending the preview in-app still keeps real cards active");
await host.startParcelActivityPreview();
records = [firstPickup, fourthPickup];
const activeBeforeRecolor = activeCodes();
await host.setParcelLockScreenStyle("black");
assert.deepEqual(activeCodes(), activeBeforeRecolor, "appearance changes cannot start a pending card or evict the preview");
assert.equal((await host.parcelActivityStatus()).lockScreenStyle, "black");
host.reconcileParcelActivity(snapshot());
assert.equal((await host.parcelActivityStatus()).previewing, false);
assert.equal(previewTransitions, 6, "replacement by a real card also hides the preview from the tab");
assert.deepEqual(activeCodes(), [fourthPickup.code, firstPickup.code], "real cards take priority over the example at capacity");
await assert.rejects(host.startParcelActivityPreview(), /锁屏预览暂时无法启动/);
assert.deepEqual(activeCodes(), [fourthPickup.code, firstPickup.code]);
const realReceipts = receipts();
const firstRealReceipt = realReceipts.find(receipt => native.get(receipt.id)?.code === firstPickup.code)!;
await savedStyleHost.completeParcelActivity({ kind: "pickup", linkId: firstRealReceipt.linkId });
await host.parcelActivityStatus();
assert.deepEqual(nativeTabClosures, [], "completing one of two real cards leaves the tab displayed");
assert.deepEqual(siblingEndedIds, [firstRealReceipt.id], "completing one of two real cards notifies PickupPage to reload");
await host.startParcelActivityPreview();
const abandonedPreview = receipts().find(receipt => !receipt.target)!;
native.get(abandonedPreview.id)!.state = "ended";
const lastReal = realReceipts.find(receipt => native.get(receipt.id)?.code === fourthPickup.code)!;
await savedStyleHost.completeParcelActivity({ kind: "pickup", linkId: lastReal.linkId });
await host.parcelActivityStatus();
assert.deepEqual(nativeTabClosures, [lastReal.id]);
assert.equal(host.nativePickupTabCloseId(), lastReal.id, "the foreground reads the same cross-runtime close hint");
await host.startParcelActivityPreview();
const lastPreview = receipts().find(receipt => !receipt.target)!;
failEnd = true;
await assert.rejects(savedStyleHost.completeParcelActivity({ kind: "preview", linkId: lastPreview.linkId }), /实时活动结束失败/);
failEnd = false;
assert.notEqual(host.nativePickupTabCloseId(), lastPreview.id, "a refused preview dismissal cannot be reported as finished");
await savedStyleHost.completeParcelActivity({ kind: "preview", linkId: lastPreview.linkId });
assert.equal((await host.parcelActivityStatus()).previewing, false);
assert.deepEqual(nativeTabClosures, [lastReal.id, lastPreview.id]);
sharedMeta = { ...sharedMeta, mealStateRef: "different-meal-generation" };
assert.equal(host.nativePickupTabCloseId(), undefined, "a later card generation invalidates an old close hint");
meals = [{ ...brandedMeal, target: { mealId: "last-meal", mealScope: "synthetic-scope" } }];
assert.equal(await host.showShortcutPickupActivities([meals[0].target]), true);
const lastMeal = receipts().find(receipt => native.get(receipt.id)?.code === brandedMeal.code)!;
await savedStyleHost.completeParcelActivity({ kind: "meal", linkId: lastMeal.linkId });
await host.parcelActivityStatus();
assert.equal(completions.at(-1), "last-meal", "the meal App Intent uses the normal record completion");
assert.deepEqual(nativeTabClosures, [lastReal.id, lastPreview.id, lastMeal.id]);
unsubscribePreview();
assert.equal(activityUpdateListeners.size, 0, "native observation ends with the last subscriber");
await host.stopParcelActivity();

records = [];
await host.startAllParcelActivities();
const shortcut = createHost();
shortcut.parcelActivitySceneChanged("background");
const mealTarget = { mealScope: "synthetic-scope", mealId: "synthetic-meal" };
const firstTarget = { recordId: firstPickup.id };
records = [firstPickup, fourthPickup];
const mealDeadline = now + 60_000;
meals = [{ ...brandedMeal, target: mealTarget, code: "M1234", hasMealQR: true, capturedAtMs: now + 3, expiresAtMs: mealDeadline }];
activitiesEnabled = false;
assert.equal(await shortcut.showShortcutPickupActivities([firstTarget]), false);
assert.deepEqual(activeCodes(), []);
activitiesEnabled = true;

const started = Promise.withResolvers<void>();
const releaseStart = Promise.withResolvers<void>();
shortcutAlerts.length = 0;
onStart = () => { started.resolve(); return releaseStart.promise; };
const initial = shortcut.showShortcutPickupActivities([mealTarget, firstTarget]);
await started.promise;
const repeated = host.showShortcutPickupActivities([mealTarget, firstTarget]);
releaseStart.resolve();
assert.deepEqual(await Promise.all([initial, repeated]), [true, true]);
onStart = undefined;
assert.deepEqual(activeCodes(), ["M1234", firstPickup.code], "the background Shortcut only starts its committed records");
assert.ok([...native.values()].filter(item => item.state === "active").every(item => item.lockScreenStyle === "black"),
  "new meal and parcel activities from a background Shortcut use the saved style");
assert.equal(events.filter(event => event === "start M1234").length, 1, "two runtimes share one activity per record");
assert.deepEqual(shortcutAlerts, [], "the Shortcut sends one ordinary notification and starts the ongoing activities quietly");
const mealLink = receipts().find(receipt => receipt.target && "mealId" in receipt.target)!.linkId;
const parcelLink = receipts().find(receipt => receipt.target && "recordId" in receipt.target)!.linkId;
const qrTarget = host.parcelActivityTarget(snapshot(), mealLink)?.mealQRCode;
assert.equal(qrTarget?.id, mealTarget.mealId, "the Activity link opens the current matching meal QR directly");
assert.equal(qrTarget?.scope, mealTarget.mealScope);
assert.equal(host.parcelActivityTarget(snapshot(), parcelLink)?.mealQRCode, undefined);
assert.equal(await shortcut.showShortcutPickupActivities([{ recordId: fourthPickup.id }]), false);
assert.deepEqual(activeCodes(), ["M1234", firstPickup.code], "a declined background start leaves existing cards visible");
host.parcelActivitySceneChanged("background");
host.reconcileParcelActivity(snapshot(), [independentPickupContent(firstPickup)!]);
await host.parcelActivityStatus();
assert.ok(activeCodes().includes("M1234"), "an older page snapshot cannot remove the new committed meal");
const mealActivity = [...native.values()].find(activity => activity.state === "active" && activity.code === "M1234")!;
capacity = 3;
await host.startParcelActivityPreview();
now = mealDeadline;
mealActivity.state = "stale";
failEnd = true;
assert.equal(await shortcut.showShortcutPickupActivities([firstTarget]), true,
  "a failed expiry cleanup preserves the requested Shortcut result");
assert.equal(mealActivity.state, "stale", "a failed end leaves the receipt available for retry");
failEnd = false;
assert.equal(await shortcut.showShortcutPickupActivities([firstTarget]), true);
assert.equal(mealActivity.state, "ended", "the background Shortcut retires the due meal at its next run");
assert.deepEqual(activeCodes(), [firstPickup.code, PARCEL_ACTIVITY_PREVIEW.code],
  "expiry leaves the valid parcel and the example visible");
await host.stopParcelActivity();
assert.equal(await shortcut.showShortcutPickupActivities([firstTarget]), false, "respect the saved Live Activity switch");

host.parcelActivitySceneChanged("active");
records = [firstPickup];
now = mealDeadline - 500;
const dueMeal = { ...brandedMeal, target: mealTarget, code: "M1234", expiresAtMs: mealDeadline };
const completedMeal = { ...dueMeal, target: { ...mealTarget, mealId: "synthetic-completed-meal" },
  code: "M1235", expiresAtMs: mealDeadline + 60_000 };
const activeMeal = { ...completedMeal, target: { ...mealTarget, mealId: "synthetic-active-meal" }, code: "M1236" };
meals = [dueMeal, completedMeal, activeMeal];
capacity = 4;
await host.startAllParcelActivities();
const oldParcelSnapshot = snapshot();
assert.equal(activityGlobals.completeMeal(completedMeal.target.mealScope, completedMeal.target.mealId), true);
now = mealDeadline;
parcelRevision++;
host.reconcileParcelActivity(oldParcelSnapshot, [independentPickupContent(firstPickup)!, activeMeal]);
await host.parcelActivityStatus();
assert.deepEqual(activeCodes().sort(), [activeMeal.code, firstPickup.code].sort(),
  "a stale parcel snapshot cannot prevent immediately ending a completed or expired meal");
assert.equal(activityGlobals.completeMeal(activeMeal.target.mealScope, activeMeal.target.mealId), true);
host.reconcileParcelActivity(undefined);
await host.parcelActivityStatus();
assert.deepEqual(activeCodes(), [firstPickup.code], "meal cleanup also works before the parcel state has loaded");
await host.stopParcelActivity();

now = mealDeadline - 500;
meals = [dueMeal, activeMeal];
await host.startAllParcelActivities();
const observedMealId = receipts().find(receipt => native.get(receipt.id)?.code === dueMeal.code)!.id;
const unsubscribeStale = host.onParcelActivityChanged(() => {});
const reportStale = () => {
  native.get(observedMealId)!.state = "stale";
  for (const listen of activityUpdateListeners) listen({ id: observedMealId, state: "stale" });
};
reportStale();
await host.parcelActivityStatus();
assert.equal(native.get(observedMealId)!.state, "stale", "the committed meal is still in its pickup window");
now = mealDeadline;
reportStale();
await host.parcelActivityStatus();
assert.equal(native.get(observedMealId)!.state, "ended",
  "a host receiving ActivityKit's stale event must end the meal when its saved deadline has passed");
unsubscribeStale();
await host.startParcelActivityPreview();
now = activeMeal.expiresAtMs;
loadFailed = true;
const parcelReadsBeforeWake = stateReads;
await host.retireExpiredMealActivities();
assert.equal(stateReads, parcelReadsBeforeWake, "widget expiry is independent of the parcel feed and its network refresh");
assert.deepEqual(activeCodes().sort(), [firstPickup.code, PARCEL_ACTIVITY_PREVIEW.code].sort(),
  "the widget retires the expired meal while preserving the real parcel and preview");
loadFailed = false;
await host.stopParcelActivity();

{
  const visit = createHost();
  meals = [];
  records = [firstPickup];
  const refresh = async (app: typeof visit, state = snapshot()) => {
    app.reconcileParcelActivity(state);
    await app.parcelActivityStatus();
  };
  await visit.startAllParcelActivities();
  const original = receipts()[0];
  native.get(original.id)!.state = "dismissed";
  visit.parcelActivitySceneChanged("inactive");
  visit.parcelActivitySceneChanged("active");
  await refresh(visit);
  assert.deepEqual(activeCodes(), [], "closing Notification Center is not a new visit");
  visit.parcelActivitySceneChanged("background");
  await refresh(visit);
  assert.deepEqual(activeCodes(), [], "a background refresh cannot restore a dismissal");
  const shortcut = createHost();
  assert.equal(await shortcut.showShortcutPickupActivities([{ recordId: firstPickup.id }]), false,
    "a separate Shortcuts runtime is not the app reopening");
  visit.parcelActivitySceneChanged("active");
  await refresh(visit);
  assert.deepEqual(activeCodes(), [firstPickup.code], "returning to the app restores a swiped pending pickup");
  const restored = receipts()[0];
  assert.notEqual(restored.id, original.id);
  assert.notEqual(restored.linkId, original.linkId);
  await refresh(createHost());
  assert.equal(receipts()[0].id, restored.id, "a cold launch reuses a running activity");
  native.get(restored.id)!.state = "ended";
  const cold = createHost();
  await refresh(cold);
  assert.deepEqual(activeCodes(), [], "a system-ended card can still occupy the Lock Screen");
  assert.equal(receipts()[0].id, restored.id, "keep the ID until removal is confirmed");
  removed.add(restored.id);
  await refresh(createHost());
  assert.deepEqual(activeCodes(), [firstPickup.code], "confirmed removal allows a new card on reopen");
  assert.notEqual(receipts()[0].id, restored.id);
  removed.add(receipts()[0].id);
  native.delete(receipts()[0].id);
  await refresh(cold);
  assert.deepEqual(activeCodes(), [], "a missing native activity stays hidden within the visit");
  await refresh(createHost());
  assert.deepEqual(activeCodes(), [firstPickup.code], "a cold launch also restores a previously recorded dismissal");
  const minimized = createHost();
  await refresh(minimized);
  native.get(receipts()[0].id)!.state = "dismissed";
  await refresh(minimized);
  assert.deepEqual(activeCodes(), []);
  minimized.reopenParcelActivities(snapshot());
  await minimized.parcelActivityStatus();
  assert.deepEqual(activeCodes(), [firstPickup.code], "restoring the minimized window needs no revision change");
  const outdated = snapshot();
  native.get(receipts()[0].id)!.state = "dismissed";
  records = [{ ...firstPickup, completedAtMs: now }];
  parcelRevision++;
  const afterCompletion = createHost();
  await refresh(afterCompletion, outdated);
  await refresh(afterCompletion);
  assert.deepEqual(activeCodes(), [], "a stale launch snapshot cannot recreate a completed pickup");
  await afterCompletion.stopParcelActivity();
  records = [firstPickup];
  await refresh(createHost());
  assert.deepEqual(activeCodes(), [], "opening the app honors the disabled switch");
}

// G5: Background refresh passing a stale snapshot cannot retire a Live Activity just committed on disk by a Shortcut.
{
  meals = [];
  records = [firstPickup];
  parcelRevision++;
  await host.startAllParcelActivities();
  assert.deepEqual(activeCodes(), [firstPickup.code]);
  const staleBeforeShortcut = snapshot();
  const concurrentShortcutPickup: PickupCodeRecord = {
    id: "synthetic-shortcut-pickup",
    kind: "pickup",
    platform: "cainiao",
    code: "8-12-9090",
    locationName: "示例菜鸟驿站",
    capturedAtMs: now + 1,
  };
  records = [firstPickup, concurrentShortcutPickup];
  parcelRevision++;
  assert.equal(await host.showShortcutPickupActivities([{ recordId: concurrentShortcutPickup.id }]), true);
  assert.deepEqual(activeCodes().sort(), [firstPickup.code, concurrentShortcutPickup.code].sort());
  await host.retireCompletedParcelActivities(staleBeforeShortcut);
  assert.deepEqual(
    activeCodes().sort(),
    [firstPickup.code, concurrentShortcutPickup.code].sort(),
    "G5: stale pre-sync snapshot must not retire an active pickup card already committed on disk",
  );
  // Once actually completed on disk, retireCompletedParcelActivities retires it cleanly.
  records = [firstPickup, { ...concurrentShortcutPickup, completedAtMs: now + 2 }];
  parcelRevision++;
  await host.retireCompletedParcelActivities(snapshot());
  assert.deepEqual(activeCodes(), [firstPickup.code]);
  await host.stopParcelActivity();
}

{
  const record: PickupCodeRecord = { ...firstPickup, id: "test-cabinet", platform: "fengchao", code: "000321" };
  const target = { recordId: record.id };
  const parcel = { code: record.code, cabinetCode: "locker-a", boxId: "box-a", postId: "post-a", expressId: "parcel-a" };
  const link = { recordKey: parcelCardKey({ target }), parcel };
  cabinetSession = { generation: "login-a", credentials: { kind: "cabinet", cabinetLinks: [link] } };
  records = [record];
  parcelRevision++;
  await host.startParcelActivity(target);
  const handle = native.get(activityId)!;
  const actionId = handle.cabinetActionId;
  assert.match(actionId ?? "", /^[a-f0-9]{64}$/, "a linked cabinet must use an opaque app route");
  const request = { linkId, actionId };
  const committedCount = completions.length;
  assert.equal((await host.resolveCabinetActivity(request))?.code, record.code);
  assert.equal(await host.resolveCabinetActivity({ ...request, linkId: "other" }), null);
  await host.completeParcelActivity({ kind: "pickup", linkId });
  assert.equal(completions.length, committedCount, "a stale sign-off intent must not complete a linked locker item");
  handle.state = "dismissed";
  assert.equal(await host.resolveCabinetActivity(request), null);
  handle.state = "active";
  for (const changed of [{ code: "000322" }, { boxId: "box-b" }, { postId: "post-b" }, { cabinetCode: "" }]) {
    cabinetSession.credentials.cabinetLinks = [{ ...link, parcel: { ...parcel, ...changed } }];
    assert.equal(await host.resolveCabinetActivity(request), null);
  }
  cabinetSession.credentials.cabinetLinks = [link, link];
  assert.equal(await host.resolveCabinetActivity(request), null);
  cabinetSession.credentials.cabinetLinks = [link];
  cabinetSession.generation = "login-b";
  assert.equal(await host.resolveCabinetActivity(request), null);
  cabinetSession = null;
  host.reconcileParcelActivity(snapshot());
  await hasActivity();
  assert.equal(handle.cabinetActionId, undefined);
  assert.equal(await host.resolveCabinetActivity(request), null);
  await host.completeParcelActivity({ kind: "pickup", linkId });
  assert.equal(completions.length, committedCount + 1, "unlinked cabinet cards still support explicit completion");
  await host.stopParcelActivity();
}

const activityCardSource = readFileSync(new URL("../components/ParcelLiveActivityCard.tsx", import.meta.url), "utf8");
const fullBox = readFileSync(new URL("../assets/parcel-activity/box.png", import.meta.url));
const watchBox = readFileSync(new URL(`../assets/parcel-activity/${PARCEL_LOCK_SCREEN_BOX}`, import.meta.url));
assert.deepEqual([fullBox.readUInt32BE(16), fullBox.readUInt32BE(20)], [300, 351]);
assert.deepEqual([watchBox.readUInt32BE(16), watchBox.readUInt32BE(20)], [100, 117]);
assert.match(activityCardSource, /const lockScreenBoxPath = [^\n]+FileManager\.isFileSync\(boxPath\)\s*\? boxPath/,
  "the lock screen prefers the full-resolution box");
assert.match(activityCardSource, /const artworkFile = [\s\S]*?\? mealImagePath : lockScreenBoxPath;/);
assert.match(activityCardSource, /<Image \{\.\.\.artworkImage\} resizable scaleToFit frame=\{artworkFrame\}/,
  "both artwork sources are drawn directly into the parcel canvas");
assert.match(activityCardSource, /<Image \{\.\.\.stickerImage\} resizable scaleToFit frame=\{\{ maxWidth: logoSize, maxHeight: logoSize \}\}/);
assert.match(activityCardSource, /const watchBoxFile = hasWatchBox \? watchBoxPath : lockScreenBoxPath;/,
  "the watch keeps the compact App Group asset when available");
assert.match(activityCardSource, /handoff \? "我已寄件" : "我已取件"/, "the pickup and handoff activities each show their completion capsule");
assert.match(activityCardSource, /background=\{expanded \? undefined : appearance\.background \?\? cardBackground\}/,
  "the Lock Screen defaults to the pickup gradient and the island uses system black");
assert.match(activityCardSource, /background=\{cardBackground\} allowsHitTesting=\{false\}/,
  "the Smart Stack presents the same gradient");
assert.doesNotMatch(activityCardSource, /glassEffect|UIGlass/, "both activity surfaces use the plain gradient");
assert.match(activityCardSource, /activityBackgroundTint="clear" widgetURL=\{url\}/);
assert.match(activityCardSource, /const expandedScanUrl = expanded && data\.hasMealQR \? url : undefined;[\s\S]*?<Link url=\{expandedScanUrl\}>\{content\}<\/Link>/,
  "the expanded island uses a native link for the current scan code");
assert.doesNotMatch(activityCardSource, /<(?:EnvironmentValuesReader|GeometryReader|Canvas)\b/,
  "the lock screen snapshots a complete view tree");
assert.match(activityCardSource, /frame=\{\{ \.\.\.slot\(bottom - top\), minWidth: 0, maxWidth: "infinity"/);
assert.match(activityCardSource, /systemName=\{isMeal \? "fork\.knife" : "shippingbox\.fill"\} font=\{\(isMeal \? card\.mealCapsuleIcon : card\.capsuleIcon\) \* scale\}\s+foregroundStyle=\{appearance\.capsuleForeground\} frame=\{\{ width: card\.capsuleIcon \* scale, height: card\.capsuleIcon \* scale \}\}/,
  "the smaller utensil glyph remains centered in the shared capsule icon slot");
assert.match(activityCardSource, /isMeal \? "我已取餐"/);
const activityEntrySource = readFileSync(new URL("../live_activity.tsx", import.meta.url), "utf8");
{
  const source = activityEntrySource.slice(activityEntrySource.indexOf("const cabinetUrl ="),
    activityEntrySource.indexOf("const compactCodeColor ="));
  const action = (data: object) => runInNewContext(source + "\ncardProps;", {
    data, url: "normal-card", imageRoot: "", logoPath: "",
    Script: { name: "fixture", createRunSingleURLScheme: (_: string, query: object) => JSON.stringify(query) },
    CompleteParcelActivityIntent: (params: object) => params,
  });
  const identity = { linkId: "activity", cabinetActionId: "opaque" };
  const props = action({ ...identity, platform: "fengchao", code: "000321" });
  assert.equal(props.actionLabel, "一键开柜");
  assert.equal(props.completion, undefined);
  assert.equal(props.url, "normal-card");
  assert.deepEqual(JSON.parse(props.cabinetUrl), { parcelActivity: "activity", parcelCabinet: "opaque" });
  assert.equal(action({ linkId: "activity", platform: "fengchao" }).completion.kind, "pickup");
  assert.equal(action({ ...identity, platform: "cainiao" }).completion.kind, "pickup");
  assert.equal(action({ ...identity, platform: "fengchao", kind: "handoff" }).completion.kind, "handoff");
  assert.equal(action({ previewLinkId: "preview", platform: "fengchao" }).completion.kind, "preview");
}
assert.match(activityCardSource, /if \(cabinetUrl\) return <Link url=\{cabinetUrl\}>\{hitTarget\}<\/Link>/);
assert.match(activityEntrySource, /const compactCode = parcelActivityCompactText\(data\);/);
assert.match(activityEntrySource, /const badgeSize = 27;/,
  "the compact and minimal Dynamic Island badges use the 27pt concentric diameter");
assert.match(activityEntrySource, /compactLeading=\{<HStack widgetURL=\{url\}>\{glyph\}<\/HStack>\}/,
  "compactLeading opens the deep link without placing widgetURL on the outer LiveActivityUI");
assert.match(activityEntrySource, /compactTrailing=\{\(\s*<Text font=\{15\} fontWeight="semibold" foregroundStyle=\{compactCodeColor\}\s+lineLimit=\{1\} allowsTightening=\{!meal \|\| fullCodeMeal\} minScaleFactor=\{meal && !fullCodeMeal \? 0\.75 : 0\.4\}\s+widgetURL=\{url\}>\s*\{compactCode\}\s*<\/Text>/,
  "the compact island shows the shared capsule text at standard-width 15pt semibold and carries widgetURL");
assert.match(activityEntrySource, /const fullCodeMeal = meal && data\.mealBrandId === "xingbake";/,
  "R46: the full Starbucks code tightens and scales to 0.4 like a parcel code; other meal brands keep 0.75");
assert.match(activityEntrySource, /minimal=\{<HStack widgetURL=\{url\}>\{glyph\}<\/HStack>\}/,
  "minimal opens the deep link directly");
assert.doesNotMatch(activityEntrySource, /<LiveActivityUI[^>]*\bwidgetURL=/,
  "outer LiveActivityUI must never set widgetURL, which intercepts Dynamic Island expanded Button(intent:) taps");
assert.doesNotMatch(activityEntrySource, /compactTrailing=[\s\S]*?fontWidth="condensed"/,
  "compactTrailing must not condense the Dynamic Island text");
assert.match(activityCardSource, /const hitTarget = lockScreen \|\| expanded \? label : <ZStack frame=\{\{ minHeight: 44 \}\} contentShape="rect">\{label\}<\/ZStack>;/,
  "only in-app cards wrap the 35pt completion capsule in a 44pt ZStack; Lock Screen and Dynamic Island expanded keep the unclipped 35pt capsule hit target");
assert.match(activityCardSource, /overlay=\{lockScreenAction \? \{ alignment: "bottomTrailing", content: lockScreenAction \} : undefined\}\s+widgetURL=\{sharesSmartStack \? undefined : url\}/,
  "Lock Screen preserves separate deep-link widgetURL and trailing Button(intent:) hit targets");
{
  const actionRowSlot = new Function("card", "expanded", "lockScreen", "verticalScale", `
    const flexibleHeight = lockScreen || expanded;
    const slot = (size, minimum = 0) => ({
      minHeight: (flexibleHeight ? minimum : size) * verticalScale,
      idealHeight: size * verticalScale,
      maxHeight: size * verticalScale,
    });
    const actionRowHeight = slot(card.capsuleHeight, expanded ? card.capsuleHeight : card.capsuleIcon + 2 * card.iconGap);
    const uses44ptWrapper = !(lockScreen || expanded);
    return { actionRowHeight, uses44ptWrapper };
  `);
  const cardSpec = { capsuleHeight: 35, capsuleIcon: 19, iconGap: 4 };
  for (const kind of ["meal", "pickup", "handoff"] as const) {
    const label = kind === "meal" ? "我已取餐" : kind === "handoff" ? "我已寄件" : "我已取件";
    assert.ok(activityCardSource.includes(label), `completion label ${label} is wired`);
    const expandedSpec = actionRowSlot(cardSpec, true, false, 1);
    assert.equal(expandedSpec.uses44ptWrapper, false, `${label}: Dynamic Island expanded button does not overflow 35pt bottomRow`);
    assert.deepEqual(expandedSpec.actionRowHeight, { minHeight: 35, idealHeight: 35, maxHeight: 35 });
    const lockSpec = actionRowSlot(cardSpec, false, true, 1);
    assert.equal(lockSpec.uses44ptWrapper, false, `${label}: Lock Screen button keeps 35pt capsule hit target`);
    const appSpec = actionRowSlot(cardSpec, false, false, 1);
    assert.equal(appSpec.uses44ptWrapper, true, `${label}: in-app card retains 44pt touch target`);
  }
}
assert.match(activityCardSource, /const pickupCode = data\.code;/,
  "the Lock Screen, expanded island and Smart Stack keep the full code");
assert.match(activityEntrySource, /content=\{<ParcelLiveActivityCard \{\.\.\.cardProps\} width=\{width\} lockScreen lockScreenStyle=\{data\.lockScreenStyle\} \/>\}/);
assert.match(activityEntrySource, /<LiveActivityUIExpandedCenter>\s*<ParcelLiveActivityCard \{\.\.\.cardProps\} width=\{width\} expanded \/>/,
  "the registered island uses the common Pipi card");
const islandAppearanceSource = activityEntrySource.match(/const expandedActionInset = [\s\S]*?^\};/m)?.[0];
assert.ok(islandAppearanceSource);
const islandAppearance = new Function("PIPI_CARD", islandAppearanceSource + "\nreturn expandedIslandAppearance;")({
  edge: 12, capsuleHeight: 35,
});
assert.deepEqual(islandAppearance.dynamicIslandContentMargins.compactLeading, { top: 4, bottom: 4, leading: 4 },
  "compactLeading reserves concentric 4pt margins for the 27pt badge");
assert.deepEqual(islandAppearance.dynamicIslandContentMargins.minimal, { all: 4 },
  "minimal reserves concentric 4pt margins for the 27pt badge");
assert.deepEqual(islandAppearance.dynamicIslandContentMargins.expanded, { top: 6, leading: 12, trailing: 18, bottom: 18 },
  "the expanded island reserves a 6pt top clearance under the sensor capsule");
const activityScaleSource = activityCardSource.match(/  const widthScale = [\s\S]*?  const verticalScale = [\s\S]*?;/)?.[0];
assert.ok(activityScaleSource);
const activityScale = new Function("width", "card", "expanded", "lockScreen", "MAX_ACTIVITY_HEIGHT",
  activityScaleSource + "\nreturn { scale, verticalScale };");
const referenceCard = { width: 328, height: 132 };
for (const width of [320, 365, 380, 402]) {
  const islandScale = activityScale(width, referenceCard, true, false, 160);
  const lockScreenScale = activityScale(width, referenceCard, false, true, 160);
  assert.equal(islandScale.scale, lockScreenScale.scale, "both surfaces use the same horizontal scale");
  assert.equal(islandScale.verticalScale, Math.min(lockScreenScale.scale, 1),
    "the expanded row heights respect the constrained space below the camera");
  assert.equal(lockScreenScale.verticalScale, lockScreenScale.scale);
}
assert.match(activityEntrySource, /<LiveActivityUI\s*\{\.\.\.expandedIslandAppearance\}/);
assert.match(activityCardSource, /const artColumnWidth = expanded \? artWidth - card\.edge \* scale : artWidth;/,
  "the expanded host supplies the card's outside inset while the artwork keeps its regular size");
assert.match(activityCardSource, /minWidth: expanded \? artColumnWidth : Math\.min\(artWidth, MIN_COMPACT_ART_WIDTH\)/,
  "the expanded native host cannot squeeze the box into the Watch column");
const artworkLayoutSource = activityCardSource.match(/  const widthScale = [\s\S]*?  const artworkFrame = [\s\S]*?;/)?.[0];
assert.ok(artworkLayoutSource);
assert.match(activityCardSource, /background=\{\{ alignment: artworkAlignment, content: boxArtwork \}\}/);
assert.match(activityCardSource, /<ZStack frame=\{\{ width: artWidth, \.\.\.slot\(bottom - top\), alignment: artworkAlignment \}\}>\{appArtwork\}/);
assert.match(activityCardSource, /offset=\{\{ x: expanded \? -card\.edge \* scale : 0, y: artOffset \}\}/);
const artworkLayout = new Function("width", "card", "expanded", "lockScreen", "top", "MAX_ACTIVITY_HEIGHT",
  "isMeal", "MEAL_ARTWORK_TOKENS", artworkLayoutSource + "\nreturn { artworkFrame, scale, artOffset, artworkAlignment };");
const cardArtTop = Number(activityCardSource.match(/\bartTop: ([\d.]+),/)?.[1]);
assert.equal(cardArtTop, 1.5);
assert.equal(MEAL_ARTWORK_TOKENS.artTop, 9);
assert.equal(MEAL_ARTWORK_TOKENS.artTop + MEAL_ARTWORK_TOKENS.logoY, 72);
assert.match(activityCardSource, /const card = PIPI_CARD;/, "both kinds share the tuned parcel geometry and typography");
for (const width of [320, 328, 365, 374, 402]) {
  const box = { ...referenceCard, artWidth: 100, artHeight: 117, artTop: cardArtTop, edge: 12 };
  const titleTop = 16.3;
  const lock = artworkLayout(width, box, false, true, 0, 160, false, MEAL_ARTWORK_TOKENS);
  const island = artworkLayout(width, box, true, false, titleTop, 160, false, MEAL_ARTWORK_TOKENS);
  const scale = lock.scale;
  assert.equal(island.scale, scale, "the expanded island retains the lock screen artwork size");
  assert.equal(lock.artOffset, box.artTop * scale);
  assert.equal(lock.artworkAlignment, "topLeading", "keep the tuned parcel box placement");
  assert.equal(island.artOffset, (box.artTop - titleTop) * scale);
  assert.equal(island.artworkAlignment, "topLeading");
  assert.deepEqual(lock.artworkFrame, { maxWidth: box.artWidth * scale, maxHeight: box.artHeight * scale });
  assert.deepEqual(island.artworkFrame, { width: box.artWidth * scale, height: box.artHeight * scale });
  assert.deepEqual(artworkLayout(width, box, false, true, 0, 160, true, MEAL_ARTWORK_TOKENS),
    { ...lock, artOffset: 0, artworkAlignment: "leading" }, "only Lock Screen meal art moves to the vertical center");
  assert.deepEqual(artworkLayout(width, box, true, false, titleTop, 160, true, MEAL_ARTWORK_TOKENS), island);
  const home = artworkLayout(width, box, false, false, 0, 160, true, MEAL_ARTWORK_TOKENS);
  assert.equal(home.artOffset, MEAL_ARTWORK_TOKENS.artTop * (width / box.width));
  assert.equal(home.artworkAlignment, "topLeading");
}
assert.match(activityCardSource, /<VStack spacing=\{dividerToCapsule \* verticalScale\} fixedSize=\{\{ horizontal: false, vertical: true \}\} layoutPriority=\{1\}>\s*\{divider\}\s*\{bottomRow\}\s*<\/VStack>/,
  "the expanded divider and action share a fixed spacing container");
assert.match(activityCardSource, /slot\(dividerTop - titleTop, expandedHeaderMinimum\)[^\n]*>\s*\{expandedLine\(title, card\.titleHeight, card\.titleLineHeight\)\}\s*<Rectangle fill="clear" frame=\{slot\(gap, gap\)\} \/>\s*\{expandedLine\(location, card\.locationHeight, card\.locationLineHeight\)\}\s*<Rectangle fill="clear" frame=\{slot\(locationToDivider, locationToDivider\)\} \/>/,
  "the expanded text line frames release their spare height before the Pipi gaps shrink");
assert.match(activityCardSource, /fixedSize=\{\{ horizontal: false, vertical: true \}\}\s+frame=\{\{ minHeight: lineHeight \* verticalScale, alignment: "topLeading" \}\}/,
  "the expanded Pipi line heights distribute leading without shrinking text");
assert.match(activityCardSource, /const MIN_COMPACT_ART_WIDTH = PIPI_CARD\.artWidth \/ 2;/);
assert.match(activityCardSource, /titleFont: 16,[\s\S]*?locationFont: 12,[\s\S]*?codeFont: 26\.5,/);
assert.match(activityCardSource, /font=\{card\.titleFont \* scale\} fontWeight="semibold"/);
assert.match(activityCardSource, /font=\{card\.locationFont \* scale\} fontWeight="medium"/);
assert.match(activityCardSource, /font=\{card\.codeFont \* scale\} fontWeight="semibold" fontWidth="standard"[\s\S]*?kerning=\{0\}/,
  "the Pickup tab, Lock Screen and island all use the shared standard-width digits");
assert.doesNotMatch(activityCardSource, /balancedType|lockScreenPreview/);
assert.match(activityCardSource, /const SMART_STACK_ART_COLUMN_WIDTH = 58;/);
assert.match(activityCardSource, /const SMART_STACK_ART_WIDTH = 68;/);
assert.match(activityCardSource, /const SMART_STACK_ART_GAP = 4\.6;/);
assert.match(activityCardSource, /export function computeSmartStackVerticalBands\(/);
assert.match(activityCardSource, /const SMART_STACK_TRAILING_INSET = 10;/);
assert.match(activityCardSource, /const SMART_STACK_CODE_FONT = 29;/);
assert.match(activityCardSource, /const SMART_STACK_CODE_HEIGHT = 32;/);
const watchCardSource = activityCardSource.slice(activityCardSource.indexOf("const smartStack = ("));
assert.match(watchCardSource, /padding=\{\{ trailing: SMART_STACK_TRAILING_INSET \}\}/);
assert.match(watchCardSource, /<Rectangle fill="clear" frame=\{\{ width: SMART_STACK_ART_COLUMN_WIDTH, height: watchArtFrame\.height \}\}[\s\S]*?<ZStack frame=\{watchArtFrame\}>/,
  "the Smart Stack centers the native-sized artwork in its layout column without post-raster scaleEffect blur");
assert.ok(/\{formatCjkSpacing\(data\.title\)\}<\/Text>\s*<HStack spacing=\{0\} frame=\{\{ minHeight: watchRowGap, maxHeight: watchRowGap, maxWidth: "infinity" \}\}[\s\S]*?\{dividerDots\(watchContentWidth, 1\)\}[\s\S]*?<Text font=\{SMART_STACK_CODE_FONT\}/.test(watchCardSource),
  "the Smart Stack connects its title and code to the computed divider row");
assert.match(watchCardSource, /offset=\{\{ x: 0, y: watchDividerInkOffset \}\}/,
  "the Smart Stack positions the divider between visible letters and digits");
assert.match(watchCardSource, /frame=\{\{ height: watchVerticalBands\.titleLineHeight, alignment: "leading" \}\}/,
  "title scaling stays inside a fixed Watch row");
assert.match(watchCardSource, /frame=\{\{ height: watchVerticalBands\.codeLineHeight, alignment: "leading" \}\}/,
  "the Watch code uses the line height reserved by the divider layout");
assert.match(activityCardSource, /const flexibleHeight = lockScreen \|\| expanded;/,
  "the system presentations can yield empty space at their native height limits");
const activitySettingsSource = readFileSync(new URL("../pages/PickupSettingsPages.tsx", import.meta.url), "utf8");
assert.equal((activitySettingsSource.match(/<ParcelActivityPreviewCard\b/g) ?? []).length, 1,
  "the setting contains one example card");
assert.match(activitySettingsSource, /<Picker title="锁屏样式" value=\{activity\.lockScreenStyle\} pickerStyle="menu"[^]*?<Text tag="dynamic">动态<\/Text>[^]*?<Text tag="black">纯黑<\/Text>[^]*?<Text tag="white">纯白<\/Text>/);
assert.match(activitySettingsSource, /const closePreview = \(\) => void change\(stopParcelActivityPreview\);/);
assert.match(activitySettingsSource, /<ParcelActivityPreviewCard lockScreenStyle=\{activity\.lockScreenStyle\}\s+onComplete=\{activity\.previewing \? closePreview : undefined\} actionPending=\{busy\} \/>/);
assert.doesNotMatch(watchCardSource, /\bappearance\b/, "the Watch Smart Stack keeps its existing palette");
const tabCardSource = readFileSync(new URL("../components/PickupTabCard.tsx", import.meta.url), "utf8");
assert.match(tabCardSource, /listRowInsets=\{0\}[\s\S]*?<ParcelLiveActivityCard\b/);
assert.match(tabCardSource, /background=\{containerWidth === undefined \? \(\s*<GeometryReader\b[\s\S]*?<ParcelLiveActivityCard \{\.\.\.cardProps\} width=\{containerWidth \?\? width\}/,
  "only rows without a measured parent width read their own layout geometry");
assert.match(tabCardSource, /artwork=\{art \? <PickupTabArtwork\b/,
  "meals, parcels and previews share the same app artwork loader");
assert.match(activitySettingsSource, /<Text>锁屏预览<\/Text>[\s\S]*?"stop\.circle" : "play\.circle"[\s\S]*?disabled=\{busy\}/);
assert.match(activitySettingsSource, /截屏识别[\s\S]*没有运单号也能识别驿站、丰巢取件码和退换货寄件码。寄件卡可记录上门时间和承运商。[\s\S]*短信识别/);
assert.match(activitySettingsSource, /<Text>截屏识别<\/Text>[\s\S]*?<Link url=\{SCREEN_SHORTCUT_INSTALL_URL\}>\s*<Text>添加 Pipi 快捷指令<\/Text>/);
assert.match(activitySettingsSource, /<Text>短信识别<\/Text>[\s\S]*?<Link url=\{SMS_SHORTCUT_INSTALL_URL\}>\s*<Text>添加 Pipi SMS 快捷指令<\/Text>/);
assert.match(activitySettingsSource, /「运行快捷指令」[\s\S]*?Pipi SMS[\s\S]*?「内容」/);
assert.doesNotMatch(activitySettingsSource, /「在 App 中运行意图」/);
assert.doesNotMatch(activitySettingsSource, /欢猫驿站|菜鸟驿站/, "the shortcut guide describes pickup messages without naming sample senders");
assert.match(activitySettingsSource, /<Text>短信识别<\/Text>[\s\S]*?「\$\{PICKUP_TAB_TITLE\}」/);
assert.match(activitySettingsSource, /<Toggle title="实时活动"/);
assert.doesNotMatch(activitySettingsSource, /待取码|快递码|已显示|\bstartParcelActivity\b/,
  "the settings cannot start real cards individually");

const settingsSource = readFileSync(new URL("../pages/SettingsPage.tsx", import.meta.url), "utf8");
assert.doesNotMatch(settingsSource, /\breadDiagnostics\b/,
  "entering settings and returning from its pages never reads the log journal");
assert.match(settingsSource, /destination === "diagnostics" \? \(\s*<DiagnosticLogPage onCountChange=\{setDiagnosticCount\}/);
const logPageSource = readFileSync(new URL("../pages/DiagnosticLogPage.tsx", import.meta.url), "utf8");
assert.doesNotMatch(logPageSource, /useState\(\(\) => readDiagnostics\(\)\)/,
  "constructing the diagnostics destination never reads the log before it is shown");
assert.match(logPageSource, /onAppear=\{\(\) => \{\s*reloadDiagnosticsOnAppear\(\);/);
assert.match(logPageSource, /onDisappear=\{cancelSnapshotLoad\}/);
assert.match(logPageSource, /useMemo\(\(\) => groupDiagnostics\(items\), \[items\]\)/);
assert.match(logPageSource, /onCountChange\(next\.length\)/);
assert.match(logPageSource, /clearDiagnostics\(\);\s*showItems\(\[\]\)/,
  "clearing the log updates the cached badge");

const appSource = readFileSync(new URL("../index.tsx", import.meta.url), "utf8");
const pickupProjection = appSource.match(/const pickupCards = useMemo\(\(\) => (\[[^\n]+\]),/);
assert.ok(pickupProjection);
const sameDayCards: ParcelActivityContent[] = runInNewContext(pickupProjection[1], {
  mealCards: [brandedMeal],
  shipments: [],
  state: undefined,
  activePickupCards: () => [PARCEL_ACTIVITY_PREVIEW],
});
assert.deepEqual(pickupDateSections(sameDayCards, false, "", exampleDay)[0].items.map(card => card.code),
  [brandedMeal.code, PARCEL_ACTIVITY_PREVIEW.code], "Pipi Home orders meals before parcels within a day");
const runSource = appSource.slice(appSource.indexOf("async function run()"), appSource.lastIndexOf("void run();"));
assert.match(runSource, /const initialStartup = await readStartupState\(\);[\s\S]*?initialPickupPreview = hasRegisteredParcelPreview\(\);[\s\S]*?await Navigation\.present/);
assert.doesNotMatch(runSource, /readPickupPreview\(/, "a slow native status read cannot delay presentation");
assert.match(appSource, /onParcelActivityChanged\(change => \{[\s\S]*?\}\);\s*if \(initialPickupPreview\) reload\(\);/,
  "a former preview is confirmed after mount");
assert.match(appSource, /\[pickupPreview, setPickupPreview\] = useState\(initialPickupPreview\)/,
  "a previously active preview shows its pickup tab on the first render");
assert.match(appSource, /useObservable<string>\(\s*navigationRequest\.cabinetRequest \|\| navigationRequest\.pickupRecordId \? "pickup" : "deliveries"/);
assert.match(appSource, /const \{ visible: hasPickupTab, emptyArtwork \} = usePickupTabState\(pickupCards, pickupPreview, activityEndId\);/);
assert.match(appSource, /<PickupPage[^>]*emptyArtwork=\{emptyArtwork\}/);
assert.match(appSource, /if \(!hasPickupTab && selection\.value === "pickup"\) selection\.setValue\("deliveries"\)/);

const tabStateSource = stripTypeScriptTypes(appSource.slice(appSource.indexOf("function usePickupTabState("), appSource.indexOf("function App(")));
let tabRetained: boolean | undefined;
let previousDeps: unknown[] = [];
let refIndex = 0;
const visibilityRefs: { current: unknown }[] = [];
let nativeCloseId = "older-system-completion";
let scheduledEffect: (() => (() => void) | undefined) | undefined;
let cleanupVisibility: (() => void) | undefined;
let pendingHide: (() => void) | undefined;
const usePickupTabState = runInNewContext(tabStateSource + "\nusePickupTabState", {
  useState: (initial: boolean) => [tabRetained ??= initial, (visible: boolean) => { tabRetained = visible; }],
  useRef: (initial: unknown) => visibilityRefs[refIndex++] ?? (visibilityRefs[refIndex - 1] = { current: initial }),
  useEffect: (effect: typeof scheduledEffect, deps: unknown[]) => {
    if (deps.every((item, index) => item === previousDeps[index])) return;
    previousDeps = deps;
    scheduledEffect = effect;
  },
  setTimeout: (hide: () => void, delay: number) => {
    assert.equal(delay, 60_000);
    assert.equal(pendingHide, undefined, "only one timer can be pending");
    pendingHide = hide;
    return hide;
  },
  clearTimeout: (hide: () => void) => { if (pendingHide === hide) pendingHide = undefined; },
  nativePickupTabCloseId: () => nativeCloseId,
  writeDiagnostic: () => {},
});
function renderPickupTab(cards: readonly ParcelActivityContent[], previewing = false, activityEndId?: string) {
  refIndex = 0;
  const tab: { visible: boolean; emptyArtwork: "meal" | "parcel" } = usePickupTabState(cards, previewing, activityEndId);
  if (scheduledEffect) {
    cleanupVisibility?.();
    cleanupVisibility = scheduledEffect();
    scheduledEffect = undefined;
  }
  return tab;
}
const parcelCards = [PARCEL_ACTIVITY_PREVIEW];
function renderPickupVisibility(hasCards: boolean, activityEndId?: string): boolean {
  return renderPickupTab(hasCards ? parcelCards : [], false, activityEndId).visible;
}
assert.equal(renderPickupVisibility(false), false, "loading with no cards has no grace period");
assert.equal(renderPickupVisibility(true), true);
assert.equal(renderPickupVisibility(false), true, "removing the last card keeps the tab visible");
const firstHide = pendingHide;
assert.ok(firstHide);
assert.equal(renderPickupVisibility(false), true);
assert.equal(pendingHide, firstHide, "unrelated renders do not restart the minute");
assert.equal(renderPickupVisibility(true), true);
assert.equal(pendingHide, undefined, "a returning card cancels the timer");
assert.equal(renderPickupVisibility(false), true);
assert.notEqual(pendingHide, firstHide);
assert.ok(pendingHide);
pendingHide();
assert.equal(renderPickupVisibility(false), false, "a full minute with no cards hides the tab");
assert.equal(renderPickupVisibility(true), true);
nativeCloseId = "new-system-completion";
assert.equal(renderPickupVisibility(true, nativeCloseId), true, "a native signal cannot hide a card that's still on screen");
renderPickupVisibility(false, nativeCloseId);
assert.equal(renderPickupVisibility(false, nativeCloseId), false, "clearing the last card in the system hides the tab immediately");
assert.equal(pendingHide, undefined);
assert.equal(renderPickupVisibility(true, nativeCloseId), true);
assert.equal(renderPickupVisibility(false, nativeCloseId), true, "a later in-app completion gets a fresh minute");
assert.ok(pendingHide);

renderPickupTab([brandedMeal, ...parcelCards]);
renderPickupTab([brandedMeal]);
assert.equal(renderPickupTab([]).emptyArtwork, "meal", "a final meal chooses its artwork on the first empty frame");
renderPickupTab([brandedMeal, ...parcelCards]);
renderPickupTab(parcelCards);
assert.equal(renderPickupTab([]).emptyArtwork, "parcel", "a final parcel chooses its artwork on the first empty frame");
renderPickupTab([], true);
assert.equal(renderPickupTab([]).emptyArtwork, "meal", "the first preview-only round uses the drink");
assert.equal(renderPickupTab([]).emptyArtwork, "meal", "empty renders do not advance the preview round");
renderPickupTab(parcelCards, true);
renderPickupTab(parcelCards);
assert.equal(renderPickupTab([]).emptyArtwork, "parcel", "closing a preview while real cards remain keeps their artwork");
renderPickupTab([], true);
assert.equal(renderPickupTab([]).emptyArtwork, "parcel", "the next preview-only round uses the box");
renderPickupTab([], true);
assert.equal(renderPickupTab([]).emptyArtwork, "meal", "the preview alternates back to the drink");

assert.equal(PICKUP_TAB_TITLE, "待取");
assert.match(appSource, /\{hasPickupTab \? \(\s*<Tab key="pickup" title=\{PICKUP_TAB_TITLE\} systemImage="archivebox\.fill" value="pickup"[\s\S]*?<Tab key="deliveries" title="快递" systemImage="shippingbox\.fill" value="deliveries"/);
const pickupSource = readFileSync(new URL("../pages/PickupPage.tsx", import.meta.url), "utf8");
assert.match(pickupSource, /cardRow\(card, visible && animationReady && sectionIndex === 0 && index === 0,\s*index < items.length - 1 \|\| preview\)/,
  "only the first visible row receives playback when the pickup tab and scene are active and spacing appears between cards in the same section");
assert.match(pickupSource, /await stopParcelActivityPreview\(\)/);
assert.match(pickupSource, /preview \? <ParcelActivityPreviewCard animate=\{visible && animationReady && sectionIndex === 0 && items.length === 0\}\s+onComplete=\{\(\) => void closePreview\(\)\} actionPending=\{closingPreview\} \/>/,
  "a standalone preview plays when the pickup tab and scene are active and a trailing preview uses the final frame");
{
  // I-3 (owner decision A4): 撤回 1 秒延迟，切到「待取」页且场景活跃时立即播放（保留退后台暂停）
  const { createPickupAnimationGate } = await import("../services/parcel-pickup");
  const states: boolean[] = [];
  const gate = createPickupAnimationGate((next) => states.push(next));
  assert.equal(gate.isAnimating(), false, "starts inactive until pickup tab becomes visible");
  gate.setVisible(true);
  assert.equal(gate.isAnimating(), true, "plays immediately when pickup tab is visible and scene is active");
  assert.equal(states.at(-1), true);
  // Exiting tab immediately pauses animation
  gate.setVisible(false);
  assert.equal(gate.isAnimating(), false);
  assert.equal(states.at(-1), false);
  // Re-entering immediately resumes animation
  gate.setVisible(true);
  assert.equal(gate.isAnimating(), true);
  assert.equal(states.at(-1), true);
  // App backgrounding immediately pauses animation
  gate.setSceneActive(false);
  assert.equal(gate.isAnimating(), false);
  assert.equal(states.at(-1), false);
  // Returning to foreground immediately resumes animation while tab is visible
  gate.setSceneActive(true);
  assert.equal(gate.isAnimating(), true);
  assert.equal(states.at(-1), true);
  gate.dispose();
  assert.equal(gate.isAnimating(), false);
}
const homeSource = readFileSync(new URL("../pages/HomePage.tsx", import.meta.url), "utf8");
for (const source of [homeSource, pickupSource, settingsSource]) {
  assert.match(source, /<NavigationStack\b[^>]*toolbarBackgroundVisibility=\{\{ visibility: "hidden", bars: \["navigationBar"\] \}\}[^>]*>\s*<VStack [^]*?<RootTabList\b/,
    "each tab delegates its native NavigationStack list and scroll layout to the same root with hidden navigationBar background");
  assert.doesNotMatch(source, /navigationBarVisibility="hidden"|<List\b|<RootPageTitle\b|<RootPageCloseButton\b|listStyle=/);
}
assert.match(homeSource, /<RootTabList\b[^>]*\btitle="快递"/);
assert.match(pickupSource, /<RootTabList title=\{PICKUP_TAB_TITLE\} onClose=\{\(\) => dismiss\(\)\} bottomInset=\{TAB_FAB_SCROLL_INSET\}\s+titleAction=\{hasEnabledStationIdentity\(stationIdentitySettings\)\s*\?\s*<IdentityCodeButton onOpen=\{openIdentity\} settings=\{stationIdentitySettings\} \/>\s*:\s*undefined\}\s+refresh=\{onRefresh\}\s+emptyState=\{!sections\.length \? <EmptyTabState pickup=\{emptyArtwork\} \/> : undefined\}>/);
assert.match(settingsSource, /<RootTabList title="设置" onClose=\{\(\) => dismiss\(\)\}>/);
assert.doesNotMatch(pickupSource + settingsSource, /safeAreaInset=\{\{ top:|rootPageScroll|headerCollapsed/);
assert.doesNotMatch(pickupSource + settingsSource, /navigationTitle="(设置|待取|取件)"|navigationTitle=\{PICKUP_TAB_TITLE\}/);
const rootHeader = readFileSync(new URL("../components/RootPageHeader.tsx", import.meta.url), "utf8");
assert.match(rootHeader, /<VStack\s+spacing=\{0\}\s+frame=\{\{ maxWidth: "infinity", maxHeight: "infinity" \}\}>[\s\S]*?<BigTitle title=\{title\} onClose=\{onClose\}[\s\S]*?\{subtitle \?[\s\S]*?\{topAccessory\}[\s\S]*?<\/VStack>\s*<List[\s\S]*?>\s*\{children\}\s*<\/List>/,
  "BigTitle, close button, subtitle and topAccessory stay fixed in the header VStack above the scrolling List");
assert.match(rootHeader, /background=\{ROOT_PAGE_BG\} ignoresSafeArea/,
  "full-bleed ignoresSafeArea background prevents any white status-bar band");
assert.match(rootHeader, /<List\s+listStyle="insetGroup"\s+navigationTitle=""\s+navigationBarTitleDisplayMode="inline"\s+toolbarVisibility=\{\{ visibility: "hidden", bars: \["navigationBar"\] \}\}/,
  "RootTabList hides navigationBar toolbar cleanly without seam");
assert.match(rootHeader, /<HStack\s+alignment="center"\s+spacing=\{12\}\s+frame=\{\{ maxWidth: "infinity", minHeight: 42, alignment: "leading" \}\}[\s\S]*?<RoundButton icon="xmark"/,
  "BigTitle and top-right close button share a single 42pt center-aligned HStack");
assert.doesNotMatch(rootHeader, /<Divider\b/,
  "fixed header transitions cleanly into the scrolling list without a divider line");
assert.match(rootHeader, /\{titleAction \? \(\s*<VStack\s+frame=\{\{ maxWidth: "infinity", maxHeight: "infinity", alignment: "bottomTrailing" \}\}\s+padding=\{TAB_FAB_PADDING\}\s*>\s*\{titleAction\}\s*<\/VStack>\s*\) : null\}/,
  "Liquid Glass FAB stays steady inside safe area at bottomTrailing without scroll-hiding");
assert.doesNotMatch(rootHeader, /opacity=\{|alignFabWithTabBar|closeVisible/,
  "RootTabList avoids scroll-hiding and fractional opacity on Liquid Glass controls");
assert.doesNotMatch(rootHeader, /navigationBarTitleDisplayMode="large"|navigationTitle=\{title\}/,
  "root pages do not use a collapsing large navigationTitle");
assert.doesNotMatch(rootHeader, /\bchildren=\{|import\s*\{[^}]*\bAnimation\b/,
  "Scripting's JSX factory receives the list rows as positional children and uses host Animation global");
assert.match(pickupSource, /onBindingUnavailable=\{\(\) => void openIdentity\(identity\.platform\)\}/,
  "an identity page whose binding expires uses the same app handoff as the picker");
assert.match(pickupSource, /<FloatingActions[\s\S]*?symbol:\s*"person\.text\.rectangle"[\s\S]*?label:\s*"身份码"[\s\S]*?anchorPad:\s*44[\s\S]*?popover:\s*\{\s*isPresented:\s*showPicker,\s*onChanged:\s*setShowPicker,\s*arrowEdge:\s*"bottom",\s*presentationCompactAdaptation:\s*"popover",[\s\S]*?fixedSize=\{\{\s*horizontal:\s*true,\s*vertical:\s*true\s*\}\}[\s\S]*?<Divider\b/,
  "identity code choices use FloatingActions with label 身份码, anchorPad 44, and a tight popover with Divider");
const floatingButtonSource = readFileSync(new URL("../components/TabFloatingActionButton.tsx", import.meta.url), "utf8");
assert.match(floatingButtonSource, /export const TAB_FAB_DIAMETER = 58;/,
  "FAB uses the 58pt Liquid Glass RoundButton spec");
assert.match(floatingButtonSource, /UIGlass\.clear\(\)\.interactive\(true\)/,
  "RoundButton and FAB use clear interactive Liquid Glass on iOS 26+");
assert.match(pickupSource, /onLocationTap=\{canSwitch \? \(\) => animateSmooth\(0\.22, \(\) => setShowAddress\(!showAddress\)\)/);
const stationIdentitySource = readFileSync(new URL("../pages/StationIdentityPage.tsx", import.meta.url), "utf8");
assert.match(stationIdentitySource,
  /<Button buttonStyle="plain" listRowInsets=\{DETAIL_ROW_INSETS\} action=\{\(\) => void openRecovery\("app"\)\}>\s*<Text font=\{16\} foregroundStyle="accentColor"\s*frame=\{\{ maxWidth: "infinity", minHeight: DETAIL_ROW_HEIGHT \}\} contentShape="rect">\s*在\{providerName\}内打开/,
  "the provider app action centers its label across the form row");
assert.doesNotMatch(stationIdentitySource, /在网页打开|在拼多多 App 中打开/);
assert.match(stationIdentitySource, /后自动刷新` : "正在自动刷新…"/);
assert.match(stationIdentitySource, />点击条形码或二维码可放大刷新<\/Text>/);
const expandedScanSource = readFileSync(new URL("../components/ExpandedScanCode.tsx", import.meta.url), "utf8");
assert.match(expandedScanSource, /text = "点击可缩小"/);
assert.match(stationIdentitySource, /rotationEffect=\{portrait \? 90 : 0\}[\s\S]*?<Barcode[\s\S]*?<ScanCodeNumber value=\{value\} \/><ScanCodeShrinkHint \/>\{time\}/,
  "the countdown stays with the rotated barcode and its labels");
assert.match(stationIdentitySource, /<ExpandedQRCode data=\{value\} number=\{value\} footer=\{time\} \/>/,
  "the enlarged QR has the same live countdown");
assert.match(expandedScanSource, /<ScanCodeCaption number=\{number\} footer=\{footer\} hint=\{hint\} \/>/);
assert.match(expandedScanSource, /preferredColorScheme=\{followsSystemAppearance \? undefined : "light"\}\s+contentShape="rect" onTapGesture=\{onClose\}/);
assert.match(expandedScanSource, /width > 0 \? header\?\.\(width\)[\s\S]*?<GeometryReader>\{\(\{ size \}\) => content\(size\.width - 2 \* horizontalInset\)\}/,
  "the sheet provides the card with the available width inside its horizontal insets");
// Owner 2026-12-10 「还有 ios 这个二维码应该居中或者偏上吧 查一下」 / 「二维码这个你一起改 待会我合并进去就行」:
// the Luckin 取餐码 and Chayan 核销码 sheets centre the QR and its caption in the gray panel with no extra top inset.
assert.doesNotMatch(expandedScanSource, /<GeometryReader padding=/, "no inset pushes the QR below the panel centre");
assert.match(expandedScanSource,
  /accessibilityActions=\{close \?[^\n]*\n[^\n]*\n\s*<GeometryReader>\n\s*\{\(\{ size \}\) => \{[\s\S]*?<VStack spacing=\{12\} frame=\{\{ maxWidth: "infinity", maxHeight: "infinity" \}\}>/,
  "the QR and caption block fills the whole panel and is centred in it");
const mealQrSheet = pickupSource.match(/<ScanCodeSurface followsSystemAppearance>[\s\S]*?<\/ScanCodeSurface>/)?.[0] ?? "";
assert.match(mealQrSheet, /title=\{shownQr\?\.brandName\?\.trim\(\) \|\| redemption\.title\}\s+titleLogo=\{parcelCardArtwork\(mealQrCard\)\.mark\?\.path\}/);
assert.match(mealQrSheet, /hint=\{redemption\.prompt\} header=\{width => cardRow\(mealQrCard, true, false, width\)\}\s+close=\{\{ label: `关闭\$\{redemption\.title\}`, action: closeMealCode/);
assert.doesNotMatch(mealQrSheet, /\bnumber=|点击关闭/, "the card alone shows the number");
assert.doesNotMatch(stationIdentitySource, /title="关闭" systemImage="xmark"/);
assert.match(stationIdentitySource, /header=\{detailTitle\("取件人"\)\}[\s\S]*?listRowInsets=\{DETAIL_ROW_INSETS\}[\s\S]*?key="identity-number"[\s\S]*?listRowInsets=\{DETAIL_ROW_INSETS\}/);
assert.match(stationIdentitySource,
  /const showNumber = valid \|\| \(platform === "cainiao" && !busy && failure !== null\);[^]*?\{showNumber \? \([^]*?action=\{onSwitchCainiao\}[^]*?\{valid \? value\.replace\([^\n]*? : "暂无编号"\}[^]*?\{valid \? <Button[^]*?action=\{\(\) => void copyIdentity\(\)\}/,
  "the number row and variant switch require a valid code or a completed Cainiao failure");
assert.match(stationIdentitySource,
  /async function copyIdentity\(\) \{\s*if \(!value \|\| !currentSession\(\) \|\| expiresAtMs <= Date\.now\(\)\) return;\s*const result = await copyText\(value\);/,
  "copying rechecks the identity and expiration before touching the pasteboard");
assert.match(stationIdentitySource,
  /foregroundStyle=\{valid \? "label" : "secondaryLabel"\}[^]*?frame=\{\{ maxWidth: "infinity", alignment: valid \? "leading" : "trailing" \}\}[^]*? : "暂无编号"\}/,
  "the unavailable number uses the form's trailing secondary value alignment");
assert.match(stationIdentitySource,
  /const switchTarget = IDENTITY_CODE_TITLES\[cainiaoOutbound \? "cainiao" : "cainiao-outbound"\];/,
  "the switch target is the other identity variant");
assert.match(stationIdentitySource,
  /<Section key="identity-number" transition=\{revealResult\}\s+header=\{detailTitle\(platform === "cainiao" \? `身份码编号（点击图标切换至\$\{switchTarget\}）` : "身份码编号"\)\}>/,
  "the Cainiao number heading specifies the switch target");
assert.match(stationIdentitySource, /<StationIdentityContent key=\{`\$\{generation\}:\$\{variant\}`\}/,
  "switching providers or bindings discards the previous scan immediately");
assert.match(stationIdentitySource, /const revealResult = Transition\.asymmetric\(\s*Transition\.scale\(0\.96\)\.combined\(Transition\.opacity\(\)\),\s*Transition\.identity\(\),\s*\)/);
assert.match(stationIdentitySource, /<Form navigationTitle=\{IDENTITY_CODE_TITLES\[variant\]\}[^]*?animation=\{\{ animation: Animation\.spring\(\{ duration: 0\.30, bounce: 0\.10 \}\), value: `\$\{valid\}:\$\{showNumber\}:\$\{showRecovery\}` \}\}/,
  "only result visibility drives the form transition, so countdown ticks cannot restart it");
assert.match(stationIdentitySource, /listRowInsets=\{valid \? SCAN_ROW_INSETS : DETAIL_ROW_INSETS\}/);
assert.match(stationIdentitySource, /<Text font=\{16\} foregroundStyle="secondaryLabel" multilineTextAlignment="center"\s*frame=\{\{ maxWidth: "infinity", minHeight: DETAIL_ROW_HEIGHT \}\}>\s*\{status\}/,
  "an unavailable scan uses the shared detail-row height and insets");
assert.match(stationIdentitySource, /title="复制"\s+buttonStyle="bordered"\s+buttonBorderShape="capsule"/);
assert.doesNotMatch(stationIdentitySource, /tabCapsuleSurface|presentPlatformLogin|授权拼多多|登录淘宝/,
  "the identity page uses standard bordered capsule button and does not present an account setup form");
assert.match(stationIdentitySource, /<VStack padding=\{12\} frame=\{\{ width: 200, height: 200 \}\}\s*background=\{\{ style: "white", shape: QR_SHAPE \}\} contentShape="rect">\s*<QRImage data=\{value\} size=\{176\} \/>/,
  "the card pairs a 176pt QR code inside a 12pt white quiet zone with the barcode for every valid identity");
assert.match(expandedScanSource, /<QRImage data=\{data\} size=\{qrSize\} \/>/,
  "the shared full-screen QR encodes the payload passed by the identity or meal page");

// The app and a Shortcut see the same saved IDs but can receive different ActivityKit snapshots.
{
  const { memory } = await import("./state-storage-mock");
  const log = await import("../services/logger");
  const fresh = (api = activityGlobals.LiveActivity) => createHost({
    LiveActivity: api, beginDiagnosticOperation: log.beginDiagnosticOperation,
    writeDiagnostic: log.writeDiagnostic, diagnosticErrorDetails: log.diagnosticErrorDetails,
  });
  const refresh = async (app = fresh()) => {
    app.reconcileParcelActivity(snapshot());
    await app.parcelActivityStatus(false);
  };
  const operations = () => log.readDiagnostics().filter(entry => entry.event === "activity.parcel.operation.completed")
    .map(entry => entry.details);
  const api = activityGlobals.LiveActivity;
  const hour = 3_600_000;
  capacity = Infinity;
  now = appointmentStart;
  native.clear();
  memory.clear();
  session = null;
  current = { ...parcel, pickup };
  records = [];
  meals = [];
  log.setDiagnosticsEnabled(false);
  const app = fresh();
  await app.startAllParcelActivities();
  const initial = receipts()[0];
  Reflect.deleteProperty(initial, "startedAtMs"); // A receipt saved by an older installation.
  omitted.add(initial.id);
  await refresh();
  assert.equal(receipts()[0].id, initial.id, "a missing batch entry is rechecked by ID before a new start");
  assert.deepEqual(activeCodes(), [pickup.code]);
  assert.deepEqual(operations(), [], "recovery emits nothing when recording is off");
  log.setDiagnosticsEnabled(true);
  log.clearDiagnostics();
  await refresh();
  assert.ok(operations().some(row => row.stage === "reconcile" && row.result === "active"));
  const unsub = app.onParcelActivityChanged(() => {});
  app.parcelActivitySceneChanged("background");
  now += 8 * hour;
  native.get(initial.id)!.state = "ended";
  for (const listen of activityUpdateListeners) listen({ id: initial.id, state: "ended" });
  await app.parcelActivityStatus(false);
  unsub();
  native.delete(initial.id);
  now += hour;
  meals = [{ ...brandedMeal, target: mealTarget, capturedAtMs: now, expiresAtMs: now + hour }];
  assert.equal(await fresh().showShortcutPickupActivities([mealTarget]), true);
  app.parcelActivitySceneChanged("active");
  await refresh(app);
  assert.deepEqual(activeCodes(), [brandedMeal.code], "a meal shortcut and resume do not duplicate a retained parcel");
  assert.equal(receipts().length, 2);
  assert.equal(activePickupCards(snapshot().shipments).length, 1);
  now += 3 * hour - 1;
  meals = [];
  await refresh();
  assert.equal(receipts()[0].id, initial.id, "an unknown result cannot move the original retention boundary");
  assert.deepEqual(activeCodes(), []);
  now++;
  await refresh();
  assert.deepEqual(activeCodes(), [pickup.code], "four hours after the end a still-pending parcel can return");
  assert.ok(operations().some(row => row.stage === "reconcile" && row.result === "retained"));
  assert.ok(operations().some(row => row.stage === "reconcile" && row.result === "retention_elapsed"));

  const live = receipts()[0];
  const legacy = { ...api };
  Reflect.deleteProperty(legacy, "waitForDismissal");
  omitted.add(live.id);
  app.reconcileParcelActivity(snapshot(), []);
  await app.parcelActivityStatus(false);
  assert.equal(receipts()[0]?.id, live.id, "a stale page and an incomplete batch cannot discard a committed activity");
  const lookupError = { ...legacy, getActivityState: async () => { throw Error("PRIVATE_HOST_ERROR"); } };
  await refresh(fresh(lookupError));
  assert.equal(receipts()[0].id, live.id, "a failed lookup cannot authorize a replacement");
  const absent = { ...legacy, getActivityState: async () => null };
  await refresh(fresh(absent));
  assert.equal(receipts()[0].id, live.id, "a missing ID alone does not prove dismissal on an older host");
  await refresh(fresh(legacy));
  assert.deepEqual(activeCodes(), [pickup.code], "a transient omission preserves the original interactive activity");
  native.get(live.id)!.state = "ended";
  await refresh(fresh(legacy));
  await app.stopParcelActivity();
  await app.startAllParcelActivities();
  assert.equal(receipts()[0]?.id, live.id, "toggling the switch cannot duplicate an already-ended snapshot");
  const watcher = fresh(legacy);
  const stop = watcher.onParcelActivityChanged(() => {});
  for (const listen of activityUpdateListeners) listen({ id: live.id, state: "dismissed" });
  await watcher.parcelActivityStatus(false);
  stop();
  native.delete(live.id);
  await refresh(fresh(legacy));
  assert.deepEqual(activeCodes(), [pickup.code], "a dismissal event releases the hold for the next visit");

  const first = receipts()[0];
  const duplicate = makeActivity();
  await duplicate.start(parcelActivityContent(current)!);
  const extra = { ...first, id: duplicate.activityId, linkId: "synthetic-duplicate-link" };
  receipts().push(extra, { ...extra });
  const unrelated = makeActivity();
  await unrelated.start(parcelActivityContent(current)!);
  records = [{ ...firstPickup, waybill: "TEST91234567", code: pickup.code }];
  assert.equal(activePickupCards([current], records).length, 2);
  failEnd = true;
  await refresh();
  assert.equal(receipts().filter(item => item.id === first.id || item.id === extra.id).length, 2,
    "failed duplicate cleanup is retryable");
  assert.ok(receipts().some(item => item.id !== first.id && item.id !== extra.id),
    "failed cleanup does not block a distinct record with the same code");
  failEnd = false;
  await refresh(fresh({ ...api, from: async id => id === first.id ? null : api.from(id),
    getActivityState: async id => id === first.id ? null : api.getActivityState(id) }));
  assert.ok(receipts().some(item => item.id === first.id), "an inconclusive end cannot orphan the old copy");
  await refresh(fresh({ ...api, getActivityState: async id => id === extra.id ? null : api.getActivityState(id) }));
  assert.equal(native.get(first.id)!.state, "active", "verify the chosen survivor before closing its sibling");
  await refresh();
  await refresh();
  assert.equal(native.get(first.id)!.state, "ended", "the older of two running copies is retired");
  assert.equal(duplicate.state, "active", "the current action and activity stay together");
  assert.equal(unrelated.state, "active", "an unregistered activity is never removed");
  assert.equal(receipts().length, 2, "one receipt per distinct target");
  const before = completions.length;
  const stale = makeActivity();
  await stale.start(parcelActivityContent(current)!);
  stale.state = "stale";
  receipts().push({ ...extra, id: stale.activityId, linkId: "synthetic-stale" });
  await refresh();
  assert.equal(stale.state, "ended", "a newer stale copy must not replace an active one");
  assert.equal(duplicate.state, "active");
  await fresh().completeParcelActivity({ kind: "pickup", linkId: first.linkId });
  assert.equal(completions.length, before, "an obsolete action cannot complete the surviving card");
  await fresh().completeParcelActivity({ kind: "pickup", linkId: extra.linkId });
  assert.equal(completions.length, before + 1);
  assert.equal(records[0].completedAtMs, undefined);
  assert.ok(operations().some(row => row.trigger === "duplicate" && row.result === "succeeded"));
  assert.ok(operations().some(row => row.trigger === "duplicate" && row.result === "failed"));
  const output = JSON.stringify(log.readDiagnostics());
  for (const secret of [pickup.code, pickup.locationName, number, initial.id, extra.linkId, brandedMeal.title, "PRIVATE_HOST_ERROR"]) {
    assert.ok(!output.includes(secret), "lifecycle diagnostics contain decisions only");
  }
  log.setDiagnosticsEnabled(false);
  await app.stopParcelActivity();

  current = { ...parcel, pickup };
  records = [];
  await app.startAllParcelActivities();
  const aged = receipts()[0];
  now += 11 * hour;
  native.get(aged.id)!.state = "ended";
  await refresh();
  now += hour;
  native.delete(aged.id);
  await refresh();
  assert.notEqual(receipts()[0].id, aged.id, "late discovery must not extend the twelve-hour lifetime");
  const pending = receipts()[0];
  native.get(pending.id)!.state = "ended";
  const changed = fresh({ ...api, waitForDismissal: async () => {
    current = { ...current, forcedCompletedAtMs: now };
    parcelRevision++;
    return "dismissed";
  } });
  const beforeStart = events.filter(event => event.startsWith("start ")).length;
  await refresh(changed);
  await refresh();
  assert.equal(events.filter(event => event.startsWith("start ")).length, beforeStart,
    "a completion committed while dismissal is checked vetoes the pending restart");
  await app.stopParcelActivity();
}

console.log("parcel OCR, tab entry, and Activity lifecycle tests passed");

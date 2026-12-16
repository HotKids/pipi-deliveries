import type { ColorStringHex } from "scripting";
import { carrierArtworkAccent } from "./carrier-presentation";
import { clampCapsuleBackgroundHex, isCapsuleTooCloseToSurface, pickupCardGradient } from "./meal/pickup-artwork";
import { canChooseHandoffArtwork, type ParcelActivityContent } from "./parcel-pickup";
import { blendStatusColor, rgbLuminance } from "./status";

export const PARCEL_LOCK_SCREEN_BOX = "box-lock-screen.png";
export const PARCEL_ACTIVITY_ART = "pipi-deliveries/parcel-activity-art-v1";
export const PICKUP_CARD_SPACING = 16;
export const PICKUP_DATE_GROUP_SPACING = 32;

export type ParcelLockScreenStyle = "dynamic" | "black" | "white";

export const PICKUP_CARD_FOREGROUND = {
  titleColor: "rgba(255,255,255,0.9)",
  locationColor: "rgba(255,255,255,0.85)",
  dotColor: "rgba(255,255,255,0.18)",
} as const;

const STATION_ACCENT = { cainiao: "#0167FE", pinduoduo: "#EA0D15", fengchao: "#FED043" } as const;
const HANDOFF_ACCENT = { cainiao: "#016DFE", pinduoduo: "#F22308", jingdong: "#FA0352", douyin: "#FE2C55" } as const;
const COURIER_STICKERS = new Set([
  "danniao", "dbl", "ems", "jd", "jtsd", "kysy", "sf", "sto", "uc", "yd", "yto", "yzpy", "zjs", "zto",
]);

function mealAsset(asset?: string) {
  if (!asset || !/^[\w.-]+\.(?:png|webp)$/iu.test(asset)) return undefined;
  const filename = asset.replace(/\.webp$/iu, ".png");
  return { path: `meal-pickup/${filename}`, name: filename };
}

function mealWatchAsset(asset?: string) {
  if (!asset || !/^[\w.-]+\.(?:png|webp)$/iu.test(asset)) return undefined;
  const filename = asset.replace(/(?:-watch)?\.(?:png|webp)$/iu, "-watch.png");
  return { path: `meal-pickup/${filename}`, name: filename };
}

export function parcelCardArtwork(card: Pick<ParcelActivityContent,
  "kind" | "mealStyle" | "mealBrandId" | "artworkChoice" | "platform" | "carrierIcon"> & { code?: string }) {
  if (card.kind === "meal") return {
    meal: mealAsset(card.mealStyle?.artworkAsset),
    mealWatch: mealWatchAsset(card.mealStyle?.artworkAsset),
    mealSticker: mealAsset(card.mealStyle?.stickerAsset),
    mealStickerWatch: mealWatchAsset(card.mealStyle?.stickerAsset),
    mark: mealAsset(card.mealBrandId ? `brand-${card.mealBrandId}.png` : undefined),
  };
  const handoff = card.kind === "handoff";
  const choice = !handoff || canChooseHandoffArtwork(card.platform, card.carrierIcon) ? card.artworkChoice : undefined;
  const platform = choice ?? card.platform;
  const icon = card.carrierIcon === "jdshopping" ? "jd" : card.carrierIcon;
  if (icon && !choice && (!handoff || !platform) && COURIER_STICKERS.has(icon)) {
    const markIcon = card.carrierIcon ?? icon;
    return {
      sticker: { path: `parcel-activity/${icon}.png`, name: `${icon}.png` },
      mark: { path: `parcel-activity/island-carrier-${markIcon}.png`, name: `island-carrier-${markIcon}.png` },
      accent: carrierArtworkAccent(markIcon),
    };
  }
  if (!platform) {
    if (!card.code || card.kind === "handoff") return {};
    return { sticker: { path: "parcel-activity/pipi.png", name: "pipi.png" } };
  }
  const mark = { path: `parcel-activity/island-platform-${platform}.png`, name: `island-platform-${platform}.png` };
  if (card.kind === "handoff" && platform !== "fengchao") {
    return {
      mark,
      sticker: { path: `platform-accounts/${platform}.png`, name: `sticker-${platform}.png` },
      accent: HANDOFF_ACCENT[platform],
    };
  }
  if (platform === "jingdong" || platform === "douyin") return { mark };
  return {
    mark,
    sticker: { path: `parcel-activity/${platform}.png`, name: `${platform}.png` },
    accent: STATION_ACCENT[platform],
  };
}

const WHITE = 0xffffff;
const CARD_OVERLAY = 0x1f000000;
const NEUTRAL_CAPSULE = "rgba(255,255,255,0.16)";

function asColor(value: number): ColorStringHex {
  return `#${value.toString(16).padStart(6, "0")}`;
}

function contrast(first: number, second: number): number {
  const a = rgbLuminance(first) + 0.05;
  const b = rgbLuminance(second) + 0.05;
  return Math.max(a, b) / Math.min(a, b);
}

function parseRgb(hex: string, fallback: number): number {
  const parsed = Number.parseInt(hex.replace(/^#/, ""), 16);
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= WHITE ? parsed : fallback;
}

export function resolveCardCapsule(brandCapsule: ColorStringHex, opaqueSurfaceArgb: number): ColorStringHex | typeof NEUTRAL_CAPSULE {
  const clampedArgb = 0xff000000 + parseRgb(brandCapsule, 0);
  return isCapsuleTooCloseToSurface(clampedArgb, opaqueSurfaceArgb) ? NEUTRAL_CAPSULE : brandCapsule;
}

function expressBrandCapsule(brand: number): ColorStringHex {
  let capsule = brand;
  const red = brand >> 16, green = brand >> 8 & 255, blue = brand & 255;
  const brightness = Math.max(red, green, blue);
  if (Math.round(brightness / 255 * 100) > 95) {
    // Match Pipi's bright 40–60° yellows before the white-ink contrast adjustment.
    if (brightness === red && blue * 2 <= red && 3 * (green - blue) >= 2 * (red - blue)) {
      capsule = 0xf6aa00;
    } else {
      for (let step = 1; step <= 100 && contrast(WHITE, capsule) < 3; step++) {
        capsule = blendStatusColor(brand, 0, step * 0.01);
      }
    }
  }
  return clampCapsuleBackgroundHex(asColor(capsule)).toLowerCase() as ColorStringHex;
}

// Pipi's ExpressPickupCardPresentation.Palette uses the logo on the button and
// code, with a 0x1F overlay and separate contrast adjustments against each surface.
export function pickupCardPalette(card: ParcelActivityContent) {
  const meal = card.kind === "meal" ? card.mealStyle : undefined;
  if (meal) {
    const brandCapsule = clampCapsuleBackgroundHex(meal.buttonColor) as ColorStringHex;
    return {
      gradient: [meal.gradientStartColor as ColorStringHex, meal.gradientEndColor as ColorStringHex] as const,
      code: meal.codeColor as ColorStringHex,
      brandCapsule,
      capsule: resolveCardCapsule(brandCapsule, 0xff000000),
      capsuleForeground: "#FFFFFF" as ColorStringHex,
    };
  }
  const accent = parcelCardArtwork(card).accent;
  const base = parcelCardPalette(accent);
  const brandCapsule: ColorStringHex = accent ? expressBrandCapsule(Number.parseInt(accent.slice(1), 16)) : "#000000";
  return {
    ...base,
    brandCapsule,
    capsuleForeground: "#FFFFFF" as ColorStringHex,
  };
}

export function pickupCardAppearance(palette: ReturnType<typeof pickupCardPalette>, style?: ParcelLockScreenStyle) {
  if (style !== "black" && style !== "white") {
    return { ...palette, ...PICKUP_CARD_FOREGROUND, background: undefined };
  }
  const light = style === "white";
  const background = light ? WHITE : 0;
  const ink = light ? "#111111" : "#ffffff";
  const brandCode = Number.parseInt(palette.code.slice(1), 16);
  const surfaceCapsule = resolveCardCapsule(palette.brandCapsule, 0xff000000 + background);
  const lightNeutral = light && surfaceCapsule === NEUTRAL_CAPSULE;
  return {
    ...palette,
    ...(light ? { titleColor: ink, locationColor: "#57575b", dotColor: "rgba(17,17,17,0.18)" } as const
      : PICKUP_CARD_FOREGROUND),
    background: asColor(background),
    code: light ? (contrast(brandCode, background) >= 3 ? palette.code : ink) : palette.code,
    capsule: lightNeutral ? "rgba(0,0,0,0.10)" as const : surfaceCapsule,
    capsuleForeground: lightNeutral ? ink : palette.capsuleForeground,
  };
}

function srgbChannelToLinear(channel: number): number {
  return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
}

function rgbIntToOklab(rgb: number): readonly [number, number, number] {
  const lr = srgbChannelToLinear(((rgb >> 16) & 255) / 255);
  const lg = srgbChannelToLinear(((rgb >> 8) & 255) / 255);
  const lb = srgbChannelToLinear((rgb & 255) / 255);
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
  return [
    0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s,
  ];
}

function inOklchSrgbGamut(L: number, c: number, cosH: number, sinH: number): boolean {
  const a = c * cosH;
  const b = c * sinH;
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.2914855480 * b;
  if (l_ < 0 || m_ < 0 || s_ < 0) return false;
  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;
  const lr = +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  const lg = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  const lb = -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s;
  return lr >= 0 && lr <= 1 && lg >= 0 && lg <= 1 && lb >= 0 && lb <= 1;
}

function linearSrgbToByte(linearChannel: number): number {
  const clamped = Math.max(0, Math.min(1, linearChannel));
  const encoded = clamped <= 0.0031308
    ? 12.92 * clamped
    : 1.055 * (clamped ** (1 / 2.4)) - 0.055;
  return Math.min(255, Math.max(0, Math.round(encoded * 255)));
}

function oklchToRgbInt(L: number, C: number, cosH: number, sinH: number): number {
  let cUse = C;
  if (!inOklchSrgbGamut(L, C, cosH, sinH)) {
    let lo = 0;
    let hi = C;
    for (let step = 0; step < 24; step++) {
      const mid = 0.5 * (lo + hi);
      if (inOklchSrgbGamut(L, mid, cosH, sinH)) lo = mid;
      else hi = mid;
    }
    cUse = lo;
  }
  const a = cUse * cosH;
  const b = cUse * sinH;
  const l_ = Math.max(0, L + 0.3963377774 * a + 0.2158037573 * b);
  const m_ = Math.max(0, L - 0.1055613458 * a - 0.0638541728 * b);
  const s_ = Math.max(0, L - 0.0894841775 * a - 1.2914855480 * b);
  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;
  const lr = +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  const lg = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  const lb = -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s;
  return (linearSrgbToByte(lr) << 16) | (linearSrgbToByte(lg) << 8) | linearSrgbToByte(lb);
}

export function liftCodeColorForContrast(brand: number, surface: number, minContrast = 3): number {
  if (contrast(brand, surface) >= minContrast) return brand;
  const [L0, a0, b0] = rgbIntToOklab(brand);
  const C0 = Math.hypot(a0, b0);
  const cosH = C0 < 1e-7 ? 1 : a0 / C0;
  const sinH = C0 < 1e-7 ? 0 : b0 / C0;
  let lo = L0;
  let hi = 1.0;
  for (let step = 0; step < 32; step++) {
    const mid = 0.5 * (lo + hi);
    if (contrast(oklchToRgbInt(mid, C0, cosH, sinH), surface) >= minContrast) hi = mid;
    else lo = mid;
  }
  return oklchToRgbInt(hi, C0, cosH, sinH);
}

export function parcelCardPalette(accent?: string) {
  const brand = accent ? Number.parseInt(accent.slice(1), 16) : 0;
  const [left, right] = pickupCardGradient(accent ? CARD_OVERLAY | brand : 0);
  const gradient = [asColor(left), asColor(right)] as const;
  if (!accent) return { gradient, code: "#FFFFFF",
    capsule: NEUTRAL_CAPSULE } as const;
  const code = liftCodeColorForContrast(brand, right);
  const brandCapsule = expressBrandCapsule(brand);
  return { gradient, code: asColor(code), capsule: resolveCardCapsule(brandCapsule, 0xff000000) };
}

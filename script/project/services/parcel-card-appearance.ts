import type { ColorStringHex } from "scripting";
import { carrierArtworkAccent } from "./carrier-presentation";
import { clampCapsuleBackgroundHex, isCapsuleTooCloseToSurface } from "./meal/pickup-artwork";
import type { ParcelActivityContent } from "./parcel-pickup";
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
  "kind" | "mealStyle" | "mealBrandId" | "artworkChoice" | "platform" | "carrierIcon">) {
  if (card.kind === "meal") return {
    meal: mealAsset(card.mealStyle?.artworkAsset),
    mealWatch: mealWatchAsset(card.mealStyle?.artworkAsset),
    mealSticker: mealAsset(card.mealStyle?.stickerAsset),
    mealStickerWatch: mealWatchAsset(card.mealStyle?.stickerAsset),
    mark: mealAsset(card.mealBrandId ? `brand-${card.mealBrandId}.png` : undefined),
  };
  const platform = card.artworkChoice ?? card.platform;
  const icon = card.carrierIcon === "jdshopping" ? "jd" : card.carrierIcon;
  if (icon && card.kind !== "handoff" && COURIER_STICKERS.has(icon)) {
    const markIcon = card.carrierIcon ?? icon;
    return {
      sticker: { path: `parcel-activity/${icon}.png`, name: `${icon}.png` },
      mark: { path: `parcel-activity/island-carrier-${markIcon}.png`, name: `island-carrier-${markIcon}.png` },
      accent: carrierArtworkAccent(markIcon),
    };
  }
  if (!platform) return {};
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
const LEFT = 0x22262d;
const RIGHT = 0x38232d;
const OVERLAY = 0x1f / 0xff;
const NEUTRAL_CAPSULE = "rgba(255,255,255,0.16)";

function asColor(value: number): ColorStringHex {
  return `#${value.toString(16).padStart(6, "0")}`;
}

function contrast(first: number, second: number): number {
  const a = rgbLuminance(first) + 0.05;
  const b = rgbLuminance(second) + 0.05;
  return Math.max(a, b) / Math.min(a, b);
}

/**
 * Lifts dark brand pickup/tea codes in 5% steps toward white until they meet WCAG AA (4.5:1)
 * against a dark surface such as the Dynamic Island (#000000), preserving brand hue.
 */
export function legibleCodeOnDark(hex: string, bgRgb = 0x000000, minContrast = 4.5): ColorStringHex {
  if (hex === "white" || /^#f{6}$/i.test(hex)) return "#ffffff";
  const brand = Number.parseInt(hex.replace(/^#/, ""), 16);
  if (!Number.isFinite(brand) || brand < 0 || brand > WHITE) return "#ffffff";
  if (contrast(brand, bgRgb) >= minContrast) return hex as ColorStringHex;
  let candidate = brand;
  for (let step = 1; step <= 20; step++) {
    candidate = blendStatusColor(brand, WHITE, step * 0.05);
    if (contrast(candidate, bgRgb) >= minContrast) return asColor(candidate);
  }
  return "#ffffff";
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
  const brightness = Math.max(brand >> 16, brand >> 8 & 255, brand & 255);
  if (Math.round(brightness / 255 * 100) > 95) {
    for (let step = 1; step <= 100 && contrast(WHITE, capsule) < 3; step++) {
      capsule = blendStatusColor(brand, 0, step * 0.01);
    }
  }
  return asColor(capsule);
}

// Pipi's ExpressPickupCardPresentation.Palette uses the logo on the button and
// code, with a 0x1F overlay and separate contrast adjustments against each surface.
export function pickupCardPalette(card: ParcelActivityContent) {
  const meal = card.kind === "meal" ? card.mealStyle : undefined;
  if (meal) {
    const brandCapsule = clampCapsuleBackgroundHex(meal.buttonColor) as ColorStringHex;
    const surfaceArgb = 0xff000000 + parseRgb(meal.gradientEndColor, RIGHT);
    return {
      gradient: [meal.gradientStartColor as ColorStringHex, meal.gradientEndColor as ColorStringHex] as const,
      code: meal.codeColor as ColorStringHex,
      brandCapsule,
      capsule: resolveCardCapsule(brandCapsule, surfaceArgb),
      capsuleForeground: "#FFFFFF" as ColorStringHex,
    };
  }
  const accent = parcelCardArtwork(card).accent;
  const base = parcelCardPalette(accent);
  const brandCapsule = accent ? expressBrandCapsule(Number.parseInt(accent.slice(1), 16)) : undefined;
  return {
    ...base,
    ...(brandCapsule ? { brandCapsule } : {}),
    capsuleForeground: "white" as const,
  };
}

export function pickupCardAppearance(palette: ReturnType<typeof pickupCardPalette>, style?: ParcelLockScreenStyle) {
  if (style !== "black" && style !== "white") {
    return { ...palette, ...PICKUP_CARD_FOREGROUND, background: undefined };
  }
  const light = style === "white";
  const background = light ? WHITE : 0;
  const ink = light ? "#111111" : "#ffffff";
  const brandCode = palette.code === "white" ? WHITE : Number.parseInt(palette.code.slice(1), 16);
  const brandCapsule = "brandCapsule" in palette ? palette.brandCapsule : undefined;
  const surfaceCapsule = brandCapsule ? resolveCardCapsule(brandCapsule, 0xff000000 + background) : undefined;
  return {
    ...palette,
    ...(light ? { titleColor: ink, locationColor: "#57575b", dotColor: "rgba(17,17,17,0.18)" } as const
      : PICKUP_CARD_FOREGROUND),
    background: asColor(background),
    code: contrast(brandCode, background) >= 3 ? palette.code : ink,
    ...(surfaceCapsule !== undefined
      ? (light && surfaceCapsule === NEUTRAL_CAPSULE
        ? { capsule: "rgba(0,0,0,0.10)", capsuleForeground: ink } as const
        : { capsule: surfaceCapsule, capsuleForeground: palette.capsuleForeground })
      : light && palette.capsule === NEUTRAL_CAPSULE
        ? { capsule: "rgba(0,0,0,0.10)", capsuleForeground: ink } as const
        : {}),
  };
}

export function parcelCardPalette(accent?: string) {
  if (!accent) return { gradient: [asColor(LEFT), asColor(RIGHT)], code: "white",
    capsule: NEUTRAL_CAPSULE } as const;
  const brand = Number.parseInt(accent.slice(1), 16);
  const right = blendStatusColor(RIGHT, brand, OVERLAY);
  let code = brand;
  for (let step = 1; step <= 20 && contrast(code, right) < 3; step++) {
    code = blendStatusColor(brand, WHITE, step * 0.05);
  }
  const brandCapsule = expressBrandCapsule(brand);
  return { gradient: [asColor(blendStatusColor(LEFT, brand, OVERLAY)), asColor(right)],
    code: asColor(code), capsule: resolveCardCapsule(brandCapsule, 0xff000000 + right) };
}

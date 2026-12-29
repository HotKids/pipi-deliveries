import { classifyMealCategory, type MealCategory } from "./pickup-parser"
import { TEA_ARTWORK_PATTERN } from "./merchant-brand.generated.ts"

const teaArtwork = new RegExp(TEA_ARTWORK_PATTERN)

type JsonObject = Record<string, unknown>
export type MealTemperature = "hot" | "cold"

export type PickupVisualStyle = {
  readonly artworkAsset: string
  readonly stickerAsset: string
  readonly stickerScale: number
  readonly brandColor?: string
  readonly buttonColor: string
  readonly buttonForegroundColor: string
  readonly codeColor: string
  readonly gradientStartColor: string
  readonly gradientEndColor: string
  readonly category: string
  readonly drinkTemperature?: MealTemperature
  readonly temperaturePair?: { hot: string; cold: string }
}

export type PickupVisualInput = {
  readonly brandId: string
  readonly brandName?: string
  readonly merchantName?: string
  readonly productName: string
  readonly evidenceText: string
  readonly category?: MealCategory
  readonly drinkTemperature?: MealTemperature
}

export function hasTeaArtworkCue(fields: Partial<Pick<PickupVisualInput, "brandName" | "merchantName" | "productName">>) {
  return [fields.brandName, fields.merchantName, fields.productName].some(text => teaArtwork.test(text ?? ""))
}

type ResolvedArtwork = {
  readonly backgroundAsset: string
  readonly aodAsset: string
}

const CARD_GRADIENT_START = 0xff22262d
const CARD_GRADIENT_END = 0xff38232d

export function pickupCardGradient(overlay: number): readonly [number, number] {
  return [
    alphaBlend(overlay, CARD_GRADIENT_START) & 0xffffff,
    alphaBlend(overlay, CARD_GRADIENT_END) & 0xffffff,
  ]
}

const EMBEDDED_BRAND_IDS = new Set(["kendeji", "maidanglao", "tustin"])
const LEGACY_EMBEDDED_BRAND_ART = [
  "_takeout_kendeji",
  "_takeout_maidanglao",
  "_takeout_tustin",
] as const

export function resolvePickupVisualStyle(
  rawRuntime: unknown,
  input: PickupVisualInput,
): PickupVisualStyle {
  const runtime = objectAt(rawRuntime, "pickup runtime")
  const unknown = objectField(runtime, "unknownBrandDefaults")
  const brands = arrayAt(runtime, "brands").map((value, index) =>
    objectAt(value, `brands[${index}]`))
  const brandId = clean(input.brandId)
  const brand = brands.find((candidate) => clean(candidate.id) === brandId)

  const styleText = clean(input.productName) || clean(input.evidenceText)
  const baseCategory = brand ? clean(brand.category) : input.category ?? classifyMealCategory(runtime, styleText)
  const category = !brand && baseCategory === "catering" && hasTeaArtworkCue(input) ? "tea" : baseCategory
  const temperature = input.drinkTemperature ?? resolveTemperature(runtime, input.productName, input.evidenceText)
  const fallbackTemperature = unknownCupTemperature(runtime, category, styleText)
  const artwork = resolveArtwork(runtime, unknown, brand, category, styleText, temperature)
  const temperaturePair = temperature === "unknown"
    ? validatedTemperaturePair(artwork,
      resolveArtwork(runtime, unknown, brand, category, styleText, "hot"),
      resolveArtwork(runtime, unknown, brand, category, styleText, "cold"))
    : undefined

  const unknownColors = optionalObject(unknown.colors)
  const unknownButton = androidColor(unknownColors.buttonBg, 0xff000000)
  const unknownCard = androidColor(unknownColors.cardBg, 0x00000000)
  const brandPalette = brand ? optionalObjectOrNull(brand.palette) : null
  const button = brandPalette
    ? androidColor(brandPalette.buttonBg, 0xff000000)
    : unknownButton
  const card = brandPalette
    ? androidColor(brandPalette.cardBg, 0x00000000)
    : unknownCard
  const [start, end] = pickupCardGradient(card)
  const fill = clampCapsuleBackground(button)

  const assets = brand ? optionalObject(brand.assets) : {}
  const rawSticker = Object.prototype.hasOwnProperty.call(assets, "artworkSticker")
    ? clean(assets.artworkSticker)
    : clean(assets.sticker)
  const artworkAsset = (temperaturePair ? temperaturePair[fallbackTemperature] : undefined) ?? assetBasename(artwork.aodAsset)
  const stickerAsset = shouldOverlayPickupBrand(brandId, artworkAsset)
    ? assetBasename(rawSticker)
    : ""

  return {
    artworkAsset,
    stickerAsset,
    stickerScale: stickerScale(assets.stickerScale),
    brandColor: rgbHex(button),
    buttonColor: rgbHex(fill),
    buttonForegroundColor: "#FFFFFF",
    codeColor: cardAccentTextColor(button, start, end, fill),
    gradientStartColor: rgbHex(start),
    gradientEndColor: rgbHex(end),
    category,
    ...(temperature !== "unknown" ? { drinkTemperature: temperature } : {}),
    ...(temperaturePair ? { temperaturePair } : {}),
  }
}

function validatedTemperaturePair(current: ResolvedArtwork, hot: ResolvedArtwork, cold: ResolvedArtwork) {
  const shapes = [hot, cold].map(({ backgroundAsset, aodAsset }) => ({
    background: assetBasename(backgroundAsset), still: assetBasename(aodAsset),
  }))
  const [warm, iced] = shapes
  if (!warm.background || !iced.background || !warm.still || !iced.still ||
      warm.background === iced.background || warm.still === iced.still) return undefined
  if (!shapes.some(variant => variant.background === assetBasename(current.backgroundAsset) &&
      variant.still === assetBasename(current.aodAsset))) return undefined
  return { hot: warm.still, cold: iced.still }
}

export function alternateMealArtwork(style: PickupVisualStyle | undefined): string | undefined {
  const pair = style?.temperaturePair
  if (!pair?.hot || !pair.cold || pair.hot === pair.cold) return undefined
  if (style?.artworkAsset === pair.hot) return pair.cold
  return style?.artworkAsset === pair.cold ? pair.hot : undefined
}

function shouldOverlayPickupBrand(brandId: string, artAsset: string): boolean {
  const brand = clean(brandId).toLowerCase()
  const asset = clean(artAsset).toLowerCase()
  if (EMBEDDED_BRAND_IDS.has(brand)) return false
  return !LEGACY_EMBEDDED_BRAND_ART.some((marker) => asset.includes(marker))
}

function resolveArtwork(
  runtime: JsonObject,
  unknown: JsonObject,
  brand: JsonObject | undefined,
  category: string,
  styleText: string,
  temperature: ReturnType<typeof resolveTemperature>,
): ResolvedArtwork {
  const assets = brand ? optionalObject(brand.assets) : {}
  const fixedBackground = clean(assets.baseBg)
  if (fixedBackground) {
    return {
      backgroundAsset: fixedBackground,
      aodAsset: clean(assets.aod),
    }
  }

  const styleConfig = optionalObject(runtime.styleConfig)
  const categoryStyle = optionalObjectOrNull(styleConfig[category])
  if (categoryStyle) {
    const rules = optionalArray(categoryStyle.styles).map((value, index) =>
      objectAt(value, `styleConfig.${category}.styles[${index}]`))

    for (const rule of rules) {
      const ruleBrand = clean(rule.brand)
      if (!ruleBrand || !brand || !matchesRuleBrand(brand, ruleBrand)) continue
      const keywords = strings(rule.keywords)
      if (keywords.length > 0) {
        if (containsAny(styleText, keywords)) return ruleArtwork(rule)
      } else if (clean(rule.drinkTemperature) === temperature) {
        return ruleArtwork(rule)
      }
    }

    const commonHot = clean(categoryStyle.commonStyleHot)
    const commonCold = clean(categoryStyle.commonStyleCold)
    let bestRule: JsonObject | undefined
    let bestLength = 0
    for (const rule of rules) {
      if (clean(rule.brand)) continue
      if (
        temperature === "hot"
        && clean(rule.drinkTemperature) !== "hot"
        && rule.special !== true
      ) continue
      const background = clean(rule.image)
      if (
        temperature === "unknown"
        && (background === commonCold || background === commonHot)
      ) continue
      for (const keyword of strings(rule.keywords)) {
        if (containsIgnoreCase(styleText, keyword) && keyword.length > bestLength) {
          bestRule = rule
          bestLength = keyword.length
        }
      }
    }
    if (bestRule) return ruleArtwork(bestRule)
    const resolvedTemp = temperature === "unknown"
      ? unknownCupTemperature(runtime, category, styleText)
      : temperature
    return resolvedTemp === "cold"
      ? {
          backgroundAsset: commonCold,
          aodAsset: clean(categoryStyle.aodStaticCommonCold),
        }
      : {
          backgroundAsset: commonHot,
          aodAsset: clean(categoryStyle.aodStaticCommonHot),
        }
  }

  const cups = optionalObject(unknown.cupByCategory)
  const aods = optionalObject(unknown.aodByCategory)
  const cupDefault = optionalObject(cups[category])
  const aodDefault = optionalObject(aods[category])
  const temperatureKey = (temperature === "unknown"
    ? unknownCupTemperature(runtime, category, styleText)
    : temperature) === "cold"
    ? "cold"
    : "hot"
  return {
    backgroundAsset: clean(cupDefault[temperatureKey]),
    aodAsset: clean(aodDefault[temperatureKey]),
  }
}

function stripIngredients(hotCold: JsonObject, source: string): string {
  let value = source
  for (const ingredient of strings(hotCold.ingredient_strip)) {
    value = value.split(ingredient).join("")
  }
  return value.toLowerCase()
}

function stripRecognizedProducts(productEvidence: string, artworkEvidence: string): string {
  let rest = artworkEvidence
  const candidates = new Set<string>()
  const addForms = (value: string) => {
    candidates.add(value)
    candidates.add(value.replace(/（/gu, "(").replace(/）/gu, ")"))
    candidates.add(value.replace(/\(/gu, "（").replace(/\)/gu, "）"))
  }
  const pushVariants = (name: string) => {
    const trimmed = clean(name)
    if (!trimmed) return
    const withoutMarks = /[®™]/u.test(trimmed)
      ? trimmed.replace(/(?<= )[®™] /gu, "").replace(/[®™]/gu, "").trim()
      : trimmed
    for (const base of withoutMarks && withoutMarks !== trimmed ? [trimmed, withoutMarks] : [trimmed]) {
      addForms(base)
      const stem = base.replace(/(?:\s*[（(][^）)]*[）)])+\s*$/u, "").trim()
      if (stem.length >= 2 && stem !== base) {
        addForms(stem)
      }
    }
  }
  pushVariants(productEvidence)
  for (const segment of productEvidence.split(/\s*(?:\+|＋|\/|、|，|,|\|)\s*/u)) {
    pushVariants(segment)
  }
  for (const token of [...candidates].sort((left, right) => right.length - left.length)) {
    rest = rest.split(token).join("\n")
  }
  return rest
}

export function recognizeMealTemperature(
  hotColdRules: unknown,
  productEvidence: string,
  artworkEvidence: string,
): "cold" | "hot" | "" {
  const hotCold = optionalObject(hotColdRules)
  const coldKeywords = strings(hotCold.cold)
  const hotKeywords = strings(hotCold.hot)
  const prod = clean(productEvidence)
  const extra = clean(artworkEvidence)
  if (!extra) return ""
  const rest = prod ? stripRecognizedProducts(prod, extra) : extra
  let cleaned = stripIngredients(hotCold, rest)
  if (!clean(cleaned)) return ""
  const entries: Array<{ kind: "cold" | "hot"; token: string }> = []
  const seen = new Set<string>()
  for (const keyword of coldKeywords) {
    const token = keyword.toLowerCase()
    if (token && !seen.has(`cold:${token}`)) {
      seen.add(`cold:${token}`)
      entries.push({ kind: "cold", token })
    }
  }
  for (const keyword of hotKeywords) {
    const token = keyword.toLowerCase()
    if (token && !seen.has(`hot:${token}`)) {
      seen.add(`hot:${token}`)
      entries.push({ kind: "hot", token })
    }
  }
  entries.sort((left, right) => right.token.length - left.token.length)
  let restCold = false
  let restHot = false
  for (const { kind, token } of entries) {
    if (cleaned.includes(token)) {
      if (kind === "cold") restCold = true
      else restHot = true
      cleaned = cleaned.split(token).join("\n")
    }
  }
  if (restCold !== restHot) return restCold ? "cold" : "hot"
  return ""
}

function defaultTemperature(runtime: JsonObject): MealTemperature {
  const raw = clean(optionalObject(runtime.hotColdKeywords).defaultTemperature).toLowerCase()
  return raw === "hot" ? "hot" : "cold"
}

function unknownCupTemperature(
  rawRuntime: unknown,
  category: string,
  styleText: string,
): MealTemperature {
  const runtime = objectAt(rawRuntime, "pickup runtime")
  const hotCold = optionalObject(runtime.hotColdKeywords)
  const unknownRule = optionalObject(hotCold.unknownByDrinkType)
  const categories = strings(unknownRule.categories)
  if (!categories.includes(clean(category))) return defaultTemperature(runtime)
  const text = clean(styleText)
  if (text) {
    if (containsAny(text, strings(unknownRule.coldFirst))) return "cold"
    if (containsAny(text, strings(unknownRule.hot))) return "hot"
  }
  return defaultTemperature(runtime)
}

function resolveTemperature(
  runtime: JsonObject,
  productEvidence: string,
  artworkEvidence: string,
): "cold" | "hot" | "unknown" {
  return recognizeMealTemperature(runtime.hotColdKeywords, productEvidence, artworkEvidence) || "unknown"
}

function matchesRuleBrand(brand: JsonObject, ruleBrand: string): boolean {
  if (containsIgnoreCase(clean(brand.name), ruleBrand)) return true
  if (clean(brand.id).toLowerCase() === ruleBrand.toLowerCase()) return true
  if (strings(brand.keywords).some((value) => value.toLowerCase() === ruleBrand.toLowerCase())) {
    return true
  }
  return strings(brand.miniLabels)
    .some((value) => value.toLowerCase() === ruleBrand.toLowerCase())
}

function ruleArtwork(rule: JsonObject): ResolvedArtwork {
  return {
    backgroundAsset: clean(rule.image),
    aodAsset: clean(rule.aodStaticImage),
  }
}

function containsAny(value: string, keywords: readonly string[]): boolean {
  return keywords.some((keyword) => containsIgnoreCase(value, keyword))
}

function containsIgnoreCase(value: string, token: string): boolean {
  return clean(value).toLowerCase().includes(clean(token).toLowerCase())
}

function stickerScale(source: unknown): number {
  const value = typeof source === "number" ? source : 1
  if (!Number.isFinite(value)) return 1
  return Math.max(0.25, Math.min(2, value))
}

function assetBasename(source: string): string {
  const parts = clean(source).split(/[\\/]/)
  return parts.at(-1) ?? ""
}

function androidColor(source: unknown, fallback: number): number {
  let value = clean(source)
  if (value.startsWith("#")) value = value.slice(1)
  if (!/^[0-9a-f]+$/i.test(value)) return fallback
  if (value.length === 6) return 0xff000000 + Number.parseInt(value, 16)
  if (value.length === 8) return Number.parseInt(value, 16)
  return fallback
}

function alphaBlend(foreground: number, background: number): number {
  const alpha = channel(foreground, 24)
  if (alpha === 0) return background
  const inverse = 255 - alpha
  const red = Math.round((alpha * channel(foreground, 16)
    + inverse * channel(background, 16)) / 255)
  const green = Math.round((alpha * channel(foreground, 8)
    + inverse * channel(background, 8)) / 255)
  const blue = Math.round((alpha * channel(foreground, 0)
    + inverse * channel(background, 0)) / 255)
  return 0xff000000 + red * 0x10000 + green * 0x100 + blue
}

export const MAX_CAPSULE_LUMINANCE = 0.4857

function srgbToOklab(color: number): readonly [number, number, number] {
  const lr = linearize(channel(color, 16) / 255)
  const lg = linearize(channel(color, 8) / 255)
  const lb = linearize(channel(color, 0) / 255)
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb)
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb)
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb)
  return [
    0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s,
  ]
}

function inOklchSrgbGamut(L: number, c: number, cosH: number, sinH: number): boolean {
  const a = c * cosH
  const b = c * sinH
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b
  const s_ = L - 0.0894841775 * a - 1.2914855480 * b
  if (l_ < 0 || m_ < 0 || s_ < 0) return false
  const l = l_ * l_ * l_
  const m = m_ * m_ * m_
  const s = s_ * s_ * s_
  const lr = +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s
  const lg = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s
  const lb = -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s
  return lr >= 0 && lr <= 1 && lg >= 0 && lg <= 1 && lb >= 0 && lb <= 1
}

function oklchToRgbInt(L: number, C: number, cosH: number, sinH: number): number {
  let cUse = C
  if (!inOklchSrgbGamut(L, C, cosH, sinH)) {
    let lo = 0
    let hi = C
    for (let step = 0; step < 24; step++) {
      const mid = 0.5 * (lo + hi)
      if (inOklchSrgbGamut(L, mid, cosH, sinH)) lo = mid
      else hi = mid
    }
    cUse = lo
  }
  return oklabToOpaqueArgb(L, cUse * cosH, cUse * sinH) & 0xffffff
}

// Use the same solid fill as the button. Neutral buttons retain the original accent for the lift.
export function cardAccentTextColor(brand: number, start: number, end: number, fill = clampCapsuleBackground(brand)): string {
  if ((brand & 0xffff) === ((brand >>> 8) & 0xffff)) return "#FFFFFF"
  const ink = isCapsuleTooCloseToSurface(fill, 0xff000000) ? brand : fill
  const surface = Math.max(computeLuminance(start), computeLuminance(end))
  const target = 3.2 * (surface + 0.05) - 0.05
  if (computeLuminance(ink) >= target) return rgbHex(ink)

  const [L, a, b] = srgbToOklab(ink)
  const chroma = Math.hypot(a, b)
  if (chroma === 0) return "#FFFFFF"
  let lo = L
  let hi = 1
  let result = 0xffffff
  for (let step = 0; step < 24; step++) {
    const mid = (lo + hi) * 0.5
    const c = chroma * Math.sqrt(mid / L)
    const candidate = oklchToRgbInt(mid, c, a / chroma, b / chroma)
    const luminance = computeLuminance(candidate)
    if (luminance >= target) {
      hi = mid
      result = candidate
    } else {
      lo = mid
    }
  }
  return rgbHex(result)
}

export function refreshMealCode(style: PickupVisualStyle): PickupVisualStyle {
  const codeColor = cardAccentTextColor(androidColor(style.brandColor ?? style.buttonColor, 0xff000000),
    androidColor(style.gradientStartColor, CARD_GRADIENT_START),
    androidColor(style.gradientEndColor, CARD_GRADIENT_END), clampCapsuleBackground(androidColor(style.buttonColor, 0xff000000)))
  return codeColor === style.codeColor ? style : { ...style, codeColor }
}

export function oklabChroma(color: number): number {
  const [, okA, okB] = srgbToOklab(color)
  return Math.hypot(okA, okB)
}

export function oklabDistance(first: number, second: number): number {
  const [okL1, okA1, okB1] = srgbToOklab(first)
  const [okL2, okA2, okB2] = srgbToOklab(second)
  return Math.hypot(okL1 - okL2, okA1 - okA2, okB1 - okB2)
}

export function contrastRatioArgb(first: number, second: number): number {
  const l1 = computeLuminance(first)
  const l2 = computeLuminance(second)
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
}

export function isCapsuleTooCloseToSurface(
  clampedCapsuleArgb: number,
  opaqueSurfaceArgb: number,
): boolean {
  return (
    (contrastRatioArgb(clampedCapsuleArgb, opaqueSurfaceArgb) < 1.55
      && oklabChroma(clampedCapsuleArgb) < 0.12)
    || oklabDistance(clampedCapsuleArgb, opaqueSurfaceArgb) < 0.12
  )
}

function clampCapsuleBackground(color: number): number {
  const opaque = 0xff000000 + (channel(color, 16) * 0x10000) + (channel(color, 8) * 0x100) + channel(color, 0)
  if (computeLuminance(opaque) <= MAX_CAPSULE_LUMINANCE) return opaque
  const [okL, okA, okB] = srgbToOklab(opaque)
  let lo = 0
  let hi = okL
  for (let step = 0; step < 32; step++) {
    const mid = (lo + hi) * 0.5
    if (computeLuminance(oklabToOpaqueArgb(mid, okA, okB)) <= MAX_CAPSULE_LUMINANCE) {
      lo = mid
    } else {
      hi = mid
    }
  }
  return oklabToOpaqueArgb(lo, okA, okB)
}

export function clampCapsuleBackgroundHex(hex: string): string {
  const parsed = androidColor(hex, 0xff000000)
  return rgbHex(clampCapsuleBackground(parsed))
}

function oklabToOpaqueArgb(okL: number, okA: number, okB: number): number {
  const lRoot = Math.max(0, okL + 0.3963377774 * okA + 0.2158037573 * okB)
  const mRoot = Math.max(0, okL - 0.1055613458 * okA - 0.0638541728 * okB)
  const sRoot = Math.max(0, okL - 0.0894841775 * okA - 1.2914855480 * okB)
  const l = lRoot * lRoot * lRoot
  const m = mRoot * mRoot * mRoot
  const s = sRoot * sRoot * sRoot
  const lr = +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s
  const lg = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s
  const lb = -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s
  return 0xff000000 + linearToSrgbByte(lr) * 0x10000 + linearToSrgbByte(lg) * 0x100 + linearToSrgbByte(lb)
}

function linearToSrgbByte(linearChannel: number): number {
  const clamped = Math.max(0, Math.min(1, linearChannel))
  const srgb = clamped <= 0.0031308
    ? 12.92 * clamped
    : 1.055 * (clamped ** (1 / 2.4)) - 0.055
  return Math.min(255, Math.max(0, Math.round(srgb * 255)))
}

export function computeLuminance(color: number): number {
  const red = linearize(channel(color, 16) / 255)
  const green = linearize(channel(color, 8) / 255)
  const blue = linearize(channel(color, 0) / 255)
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue
}

function linearize(component: number): number {
  return component <= 0.04045
    ? component / 12.92
    : ((component + 0.055) / 1.055) ** 2.4
}

function rgbHex(color: number): string {
  return (`#${channel(color, 16).toString(16).padStart(2, "0")}`
    + channel(color, 8).toString(16).padStart(2, "0")
    + channel(color, 0).toString(16).padStart(2, "0"))
    .toUpperCase()
}

function channel(color: number, shift: number): number {
  return Math.floor(color / (2 ** shift)) & 0xff
}

function strings(source: unknown): string[] {
  if (!Array.isArray(source)) return []
  const result: string[] = []
  for (const entry of source) {
    const value = clean(entry)
    if (value && !result.includes(value)) result.push(value)
  }
  return result
}

function clean(source: unknown): string {
  return typeof source === "string" ? source.trim() : ""
}

function optionalObject(source: unknown): JsonObject {
  return optionalObjectOrNull(source) ?? {}
}

function optionalObjectOrNull(source: unknown): JsonObject | null {
  return source !== null && typeof source === "object" && !Array.isArray(source)
    ? source as JsonObject
    : null
}

function objectAt(source: unknown, label: string): JsonObject {
  const result = optionalObjectOrNull(source)
  if (!result) throw new Error(`Expected object at ${label}`)
  return result
}

function objectField(source: JsonObject, name: string): JsonObject {
  return objectAt(source[name], name)
}

function arrayAt(source: JsonObject, name: string): unknown[] {
  if (!Array.isArray(source[name])) throw new Error(`Expected array at ${name}`)
  return source[name]
}

function optionalArray(source: unknown): unknown[] {
  return Array.isArray(source) ? source : []
}

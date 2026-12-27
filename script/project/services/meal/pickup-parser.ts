import { clusterPickupRows } from "./ocr-geometry.ts"
import type {
  PickupCredential,
  PickupOcrBlock,
  PickupParseInput,
  PickupRecognitionHost,
} from "./pickup-types.ts"
import type {
  PickupBrandRule,
  PickupCodeBrandRule,
  PickupFieldRule,
  PickupPattern,
  PickupRuntime,
} from "./pickup-runtime.ts"
import { MERCHANT_BRAND_PATTERN } from "./merchant-brand.generated.ts"

const merchantBrand = new RegExp(MERCHANT_BRAND_PATTERN)

interface CodeCandidate {
  code: string
  valueIndex: number
  scoreIndex: number
  directCredentialLabel: boolean
  explicitRule: boolean
  blacklistExempt: string
  sequence: number
  score: number
}

interface MerchantChoice {
  value: string
  index: number
  score: number
}

interface FoundProduct {
  order: number
  left: number
  name: string
  strong: boolean
}

const CONDITIONAL_INLINE_VALUE = /^[：:\s]*([A-Za-z0-9\-]{2,12})/iu
const CONDITIONAL_LABEL_OFFSETS = [1, 2, -1] as const
const ASCII_CREDENTIAL = /^[A-Za-z0-9._-]+$/u
const CANONICAL_NUMERIC_CODE = /^[A-Za-z]{0,2}\d{2,6}$/iu
const CANONICAL_SEGMENTED_CODE = /^\d{1,3}(?:-\d{1,4}){1,3}$/u

// These structural expressions are the M v4.3 geometry contract, not recognition vocabulary.
const PURE_PRICE = /^[¥￥0-9\s.,xX×份杯件个套盒-]+$/iu
const SUB_ITEM_ROW = /^\d+\s*[xX×]/iu
const LABELED_PRICE = /^[¥￥]\d+(?:\.\d{1,2})?(?:券后价|原价|现价|到手价|起)$/iu
const NEGATIVE_PRICE = /^[-−－]/u
const SECTION_BOUNDARY = /^(?:支付方式|商品小计|商品总价|商品总额|用餐信息|用餐方式|就餐方式|就餐信息|实付|优惠明细|优惠合计|优惠卡券|总优惠|(?:产品)?小计)/u
const SPEC_SEPARATORS = ["/", "、", "，", ",", " + "] as const

// Correct OCR labels before both brand inference and field selection, never inside a name or passphrase.
export function normalizePickupLine(source: string): string {
  const text = normalizePickupText(source)
  const label = text.startsWith("取") && /^取[餐餈饗䬸](门店|号|码)[：:]?$/u.exec(text.replaceAll(" ", ""))
  return label ? "取餐" + label[1] : text.replace(/＞$/u, ">").replace(/飺厅$/u, "餐厅")
}

function orderedBlocks(input: PickupParseInput, runtime: PickupRuntime) {
  return input.blocks.flatMap(block => {
    const text = normalizePickupLine(block.text)
    const store = /^取 *[餐餈饗䬸] *门 *店 *[：:]? *(.+)$/u.exec(text)?.[1]
    return store && runtime.local.merchant.storeSuffix.finds(cleanMerchant(store, runtime))
      ? [{ ...block, text: "取餐门店" }, { ...block, text: store }] : [{ ...block, text }]
  }).sort((a, b) => a.top - b.top || a.left - b.left)
}

export function parsePickupCredentials(
  input: PickupParseInput,
  runtime: PickupRuntime,
): PickupCredential[] {
  return parsePickupPage(input, runtime).credentials
}

export function parsePickupPage(input: PickupParseInput, runtime: PickupRuntime) {
  validateInput(input)
  const blocks = orderedBlocks(input, runtime)
  return { blocks, credentials: parseOrderedPickup(input, runtime, blocks) }
}

function parseOrderedPickup(input: PickupParseInput, runtime: PickupRuntime, blocks: PickupOcrBlock[]): PickupCredential[] {
  if (blocks.length === 0) return []

  const rawText = blocks.map((block) => block.text).join("\n")
  const decoded = (input.rawBarcodes ?? []).filter(value => Boolean(value.trim()))
  const barcodes = decoded.map(value => value.trim())
  const identity = redemptionIdentity(runtime, rawText)
  const redemption = redemptionPage(runtime, rawText)
  if (identity) {
    blocks = blocks.filter(row => !identity.redemption?.username?.matches(row.text))
    if (blocks.length === 0) return []
  }
  const text = blocks.map((block) => block.text).join("\n")
  const hostBrand = positiveHostBrand(runtime, input.host)
  let brand = redemption ?? identifyBrand(runtime, input.host, text, barcodes)
  if (redemption) {
    if (blocks.some(row => !isStepRow(runtime, row.text) && runtime.cancellationStatus.finds(row.text))) return []
    if (new Set(decoded).size !== 1) return []
  } else if (!acceptPage(runtime, text, brand ?? identity, hostBrand, barcodes)) return []
  if (!brand && mayUseBrandHint(hostBrand, barcodes)) brand = hostBrand
  if (!brand && identity) brand = identity

  const phrase = brand?.id === "xingbake" ? normalizePassphraseHeader(blocks, runtime, text) : undefined
  if (phrase === "") return []
  if (brand?.id === "xingbake") joinFeikuaiHeadings(blocks, runtime)
  const selected = redemption ? [] : selectCodes(rankCodes(blocks, input.screenWidth, runtime))
  if (!redemption && selected.length === 0) return []
  if (phrase && (selected.length !== 1 || selected[0].code !== phrase)) return []

  const merchantChoice = bestMerchant(blocks, runtime)
  const merchantName = merchantChoice?.value ?? ""
  const claimed = claimedRows(selected, merchantChoice?.index ?? -1)
  if (brand?.id === "xingbake") {
    // A temperature word in the nickname would otherwise anchor a product on the preceding row.
    blocks.forEach((block, index) => {
      if (isFeikuaiOrderHeading(block.text)) claimed.add(index)
    })
  }
  const baselineProduct = baselineProductName(blocks, runtime)
  let productName = chooseProduct(
    baselineProduct,
    blocks,
    selected,
    claimed,
    merchantChoice?.index ?? -1,
    runtime,
  )
  if (!productName && selected.length === 1 && brand?.id === "mstand" && merchantChoice) {
    // The compact receipt omits price, quantity and options between the store and status.
    const item = merchantChoice.index + 1
    if (item + 1 < blocks.length && !claimed.has(item) && isStatusText(blocks[item + 1].text, runtime)) {
      const name = normalizedProduct(blocks[item].text, runtime)
      if (classifyMealCategory(runtime, name) === "coffee" && !isStatusText(name, runtime)
          && !/优惠|兑换|领取|满减|折扣|推荐|广告|券/u.test(name)) productName = name
    }
  }
  const expiresAtMs = input.recognizedAtMs + runtime.ttlSeconds * 1_000

  const waitTime = firstExtract(blocks, runtime.base.waitTime) || firstExtract(blocks, runtime.postV2.waitTime)
  if (redemption) return [{
    brandId: redemption.id, brandName: redemption.name, code: "", productName, merchantName,
    recognizedAtMs: input.recognizedAtMs, expiresAtMs, waitTime, status: "待核销", qrPayload: decoded[0],
  }]
  const status = activeStatus(blocks, runtime)

  return selected.map((candidate) => {
    const code = repairSelectedCode(candidate.code)
    let candidateBrand = brand
    const strongOverride = inferBrandFromCode(
      code,
      productName,
      text,
      runtime,
      true,
    )
    if (strongOverride) candidateBrand = strongOverride
    else if (!candidateBrand) {
      candidateBrand = inferBrandFromCode(code, productName, text, runtime, false)
    }
    if (!candidateBrand) {
      candidateBrand = weakContentBrand(runtime, text)
    }
    let store = merchantName
    if (!candidateBrand && merchantChoice && store) {
      // Keep the full selected row when the scorer extracted only a parenthesized branch.
      const row = blocks[merchantChoice.index]?.text ?? ""
      if (embeddedStore(row, runtime) === store) {
        const fullName = cleanMerchant(row, runtime)
        if (unlistedMealBrand(runtime, fullName)) store = fullName
      }
    }
    return {
      brandId: candidateBrand?.id ?? runtime.genericBrandId,
      brandName: candidateBrand?.name ?? (unlistedMealBrand(runtime, store)
        || genericBrandNameForText(runtime, productName, text)),
      code,
      productName,
      merchantName: store,
      recognizedAtMs: input.recognizedAtMs,
      expiresAtMs, waitTime, status,
      qrPayload: uniqueMatchingBarcode(candidateBrand, barcodes) ?? "",
    }
  })
}

export function uniqueMatchingBarcode(
  brand: PickupBrandRule | undefined,
  rawBarcodes: readonly string[],
): string | undefined {
  const qrPattern = brand?.qrPattern
  if (!qrPattern) return undefined
  let uniqueTrimmed: string | undefined
  for (const raw of rawBarcodes) {
    const trimmed = raw.trim()
    if (!trimmed || !qrPattern.matches(trimmed)) continue
    if (uniqueTrimmed === undefined) {
      uniqueTrimmed = trimmed
    } else if (uniqueTrimmed !== trimmed) {
      return undefined
    }
  }
  return uniqueTrimmed
}

export function hasCancellationStatus(
  blocks: readonly PickupOcrBlock[],
  runtime: PickupRuntime,
): boolean {
  return blocks.some((row) => !isStepRow(runtime, row.text) && runtime.cancellationStatus.finds(row.text))
}

export function extractLocalOrderFields(
  input: PickupParseInput,
  runtime: PickupRuntime,
): { merchantName: string; productName: string; status: string; waitTime: string } {
  const blocks = orderedBlocks(input, runtime)
  if (blocks.length === 0) {
    return { merchantName: "", productName: "", status: "", waitTime: "" }
  }
  const merchant = bestMerchant(blocks, runtime)
  const merchantRow = merchant?.index ?? -1
  const productName = chooseProduct(
    baselineProductName(blocks, runtime),
    blocks,
    [],
    claimedRows([], merchantRow),
    merchantRow,
    runtime,
  )
  const status = activeStatus(blocks, runtime)
  const waitTime = firstExtract(blocks, runtime.base.waitTime) || firstExtract(blocks, runtime.postV2.waitTime)
  return {
    merchantName: merchant?.value ?? "",
    productName,
    status,
    waitTime,
  }
}

export function redemptionIdentity(runtime: PickupRuntime, text: string): PickupBrandRule | undefined {
  const lines = text.split(/\r?\n/u)
  return runtime.brands.find(brand => brand.redemption &&
    (brand.keywords.some(keyword => text.includes(keyword)) ||
      lines.some(line => brand.redemption?.username?.matches(line.trim()))))
}

export function redemptionPage(runtime: PickupRuntime, text: string): PickupBrandRule | undefined {
  const brand = redemptionIdentity(runtime, text)
  return brand?.redemption && text.includes(brand.redemption.pageStatus) ? brand : undefined
}

function overlapsVerticallyMoreThanHalf(left: PickupOcrBlock, right: PickupOcrBlock): boolean {
  const minHeight = Math.min(left.bottom - left.top, right.bottom - right.top)
  if (minHeight <= 0) return left.top === right.top && left.bottom === right.bottom
  const overlap = Math.min(left.bottom, right.bottom) - Math.max(left.top, right.top)
  return overlap * 2 > minHeight
}

export const phraseLabel = /^(?:取[单餐]|[一-龥]?快(?:™|TM)?)?口令[：:]?/iu

export function numberedPhrase(text: string, runtime: PickupRuntime): string {
  const code = cleanCode(text, runtime)
  return /^\d{1,2}[.·][一-龥]+$/u.test(code) && isValidCodeShape(code, runtime) ? code : ""
}

// A missing label leaves other credentials alone. An invalid label must not
// fall through to a number elsewhere on the same Starbucks page.
function normalizePassphraseHeader(
  blocks: PickupOcrBlock[], runtime: PickupRuntime, text: string,
): string | undefined {
  let phrase: string | undefined
  for (let index = 0; index < blocks.length; index++) {
    const label = blocks[index]
    const title = label.text.replace(/\s+/gu, "")
    const prefix = title.match(phraseLabel)?.[0]
    if (!prefix) continue
    let value = title.slice(prefix.length)
    const inline = value.length > 0
    if (inline && !/[0-9]/u.test(value)) continue
    if (phrase === undefined && /登录验证|输入口令领取|(?:活动|登录|支付)口令/u.test(text.replace(/\s+/gu, ""))) return ""
    if (!inline) {
      let next = blocks[index + 1]
      // Vision sometimes detaches the app mark to the right of the label.
      if (next && next.left >= label.right && overlapsVerticallyMoreThanHalf(label, next) && /^[一-龥]?快$/u.test(next.text)) {
        blocks.splice(index + 1, 1)
        next = blocks[index + 1]
      }
      if (next && runtime.postV2.codeLabelSkipNext.finds(next.text)) next = blocks[index + 2]
      if (!next || next.top < label.bottom || next.left >= label.right || next.right <= label.left) return ""
      value = next.text
    }
    const code = numberedPhrase(value, runtime)
    if (!code || (phrase && phrase !== code)) return ""
    phrase = code
    // Keep the OCR bounds but expose separate label and value slots before numeric matching.
    if (inline) blocks.splice(index + 1, 0, { ...label, text: code })
    blocks[index] = { ...label, text: "口令" }
  }
  if (phrase && blocks.some(block => {
    const other = numberedPhrase(block.text.replace(/\s+/gu, "").replace(phraseLabel, ""), runtime)
    return other && other !== phrase
  })) return ""
  return phrase
}

function mergeStatusRows(blocks: readonly PickupOcrBlock[]): string[] {
  const sorted = [...blocks].sort((a, b) => a.top - b.top || a.left - b.left)
  const rows: PickupOcrBlock[][] = []
  for (const block of sorted) {
    if (!block.text.trim()) continue
    const matched = rows.find(row => row.some(existing => overlapsVerticallyMoreThanHalf(existing, block)))
    if (matched) matched.push(block)
    else rows.push([block])
  }
  return rows.map(row => [...row]
    .sort((a, b) => a.left - b.left || a.top - b.top)
    .map(item => item.text.trim())
    .filter(Boolean)
    .join(" "))
    .filter(Boolean)
}

function activeStatus(blocks: readonly PickupOcrBlock[], runtime: PickupRuntime): string {
  const words = [...runtime.progressStatusWords, ...runtime.postV2.stepWords].filter(word =>
    word && !runtime.completionStatus.finds(word) && !runtime.terminalStatusWords.some(terminal => word.includes(terminal)))
  const pick = (lines: readonly string[]) => lines.filter(line => !isStepRow(runtime, line))
    .map(line => words.find(word => line.includes(word))).find(Boolean) ?? ""
  return pick(mergeStatusRows(blocks)) || pick(blocks.map(row => row.text.trim()).filter(Boolean))
}

/**
 * A Luckin order page without a code, kept as a draft for the code page. Like Pipi's
 * `PickupParser.parseLuckinOrderDraft`, the screen's own merchant and product come first and an online Luckin
 * reading fills in whichever of them the screen lacks; without any product there is no draft.
 */
export function parseLuckinDraft(
  input: PickupParseInput,
  runtime: PickupRuntime,
  brandHint?: PickupBrandRule,
  onlineMerchant = "",
  onlineProduct = "",
): PickupCredential | undefined {
  const blocks = orderedBlocks(input, runtime)
  if (blocks.some(row => !isStepRow(runtime, row.text) && runtime.cancellationStatus.finds(row.text))) return undefined
  const text = blocks.map(row => row.text).join("\n")
  const brand = identifyBrand(runtime, input.host, text, []) ?? brandHint
  const status = activeStatus(blocks, runtime)
  if (brand?.id !== "ruixing" || !hasPageEvidence(runtime, text, brand) || !status) return undefined
  const merchant = bestMerchant(blocks, runtime)
  const merchantRow = merchant?.index ?? -1
  const onlineMerchantField = stripOnlineMealGreeting(runtime, onlineMerchant)
  const merchantName = merchant?.value || (onlineMerchantField ? cleanMerchant(onlineMerchantField, runtime) : "")
  const productName = chooseProduct(baselineProductName(blocks, runtime), blocks, [],
    claimedRows([], merchantRow), merchantRow, runtime) || stripOnlineMealGreeting(runtime, onlineProduct)
  if (!productName) return undefined
  return {
    brandId: brand.id, brandName: brand.name, code: "", merchantName, productName, status,
    waitTime: firstExtract(blocks, runtime.base.waitTime) || firstExtract(blocks, runtime.postV2.waitTime),
    recognizedAtMs: input.recognizedAtMs, expiresAtMs: input.recognizedAtMs + runtime.ttlSeconds * 1000, qrPayload: "",
  }
}

const HORIZONTAL_SPACES_RE = /[ \t\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]+/gu

function collapseHorizontalSpaces(value: string): string {
  return value.replace(HORIZONTAL_SPACES_RE, " ").trim()
}

function foldFullwidthAscii(value: string): string {
  let out = ""
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0
    if (code >= 0xff01 && code <= 0xff5e) out += String.fromCodePoint(code - 0xfee0)
    else if (code === 0x3000) out += " "
    else out += ch
  }
  return out
}

export function unlistedMealBrand(runtime: PickupRuntime, merchant: string): string {
  const prefix = merchantBrand.exec(merchant)?.[1]
  return prefix && isValidUnlistedBrandName(runtime, prefix) ? prefix : ""
}

export function isValidUnlistedBrandName(runtime: PickupRuntime, rawName: string): boolean {
  const candidate = collapseHorizontalSpaces(normalizePickupText(rawName))
  if (!candidate) return false
  const lower = candidate.toLowerCase()
  return !(
    runtime.weakBrandKeywords.has(lower) ||
    runtime.productCueWordsLower.has(lower) ||
    runtime.onlineBrandMatching.unlistedInvalidBrand.matches(
      collapseHorizontalSpaces(foldFullwidthAscii(candidate)),
    )
  )
}

export function onlineBrand(
  runtime: PickupRuntime,
  name: string,
  includeWeak = true,
): PickupBrandRule | undefined {
  const expected = collapseHorizontalSpaces(name)
  if (!expected) return undefined
  const lower = expected.toLowerCase()
  const guards = collectGuardSpans(lower, runtime.falsePositiveGuards)
  if (guards.some(([gStart, gEnd]) => gStart === 0 && gEnd >= lower.length)) return undefined
  const isWeak = (value: string) => runtime.weakBrandKeywords.has(collapseHorizontalSpaces(value).toLowerCase())
  const expectedIsWeak = isWeak(expected)
  if (!includeWeak && expectedIsWeak) return undefined
  const matched = runtime.brands.find(brand => {
    const candidates = [
      brand.name,
      brand.id,
      ...brand.miniLabels,
      ...brand.keywords.filter(keyword => !runtime.productCueWords.has(keyword)),
    ]
    return candidates.some(rawValue => {
      const value = collapseHorizontalSpaces(rawValue)
      return Boolean(value) && (!isWeak(value) || (includeWeak && expectedIsWeak)) && value.toLowerCase() === lower
    })
  })
  if (matched) return matched
  for (const [rawLabel, brandId] of runtime.miniLabelToBrand) {
    const label = collapseHorizontalSpaces(rawLabel)
    if (label && (!isWeak(label) || (includeWeak && expectedIsWeak)) && label.toLowerCase() === lower) {
      const mapped = runtime.brandsById.get(brandId)
      if (mapped) return mapped
    }
  }
  return undefined
}

export function normalizePickupDots(value: string): string {
  return value.replace(/[•・‧∙⋅]/gu, "·")
}

export function normalizePickupText(value: string): string {
  let normalized = ""
  for (const original of value) {
    const code = original.codePointAt(0) ?? 0
    let character = original
    if (code >= 0xff21 && code <= 0xff3a) character = String.fromCodePoint(0x41 + code - 0xff21)
    else if (code >= 0xff41 && code <= 0xff5a) character = String.fromCodePoint(0x61 + code - 0xff41)
    else if (code >= 0xff10 && code <= 0xff19) character = String.fromCodePoint(0x30 + code - 0xff10)
    else if (code === 0x3000) character = " "
    const current = character.codePointAt(0) ?? 0
    if ((current >= 0x200b && current <= 0x200f) || current === 0xfeff) continue
    normalized += character
  }
  return collapseHorizontalSpaces(normalizePickupDots(normalized))
}

function validateInput(input: PickupParseInput): void {
  if (!Number.isFinite(input.screenWidth) || input.screenWidth <= 0) {
    throw new TypeError("Pickup parser requires a positive screenWidth")
  }
  if (!Number.isSafeInteger(input.recognizedAtMs) || input.recognizedAtMs < 0) {
    throw new TypeError("Pickup parser requires a non-negative recognizedAtMs")
  }
  input.blocks.forEach((block, index) => {
    if (typeof block.text !== "string") throw new TypeError(`Pickup block ${index} has no text`)
    for (const coordinate of [block.left, block.top, block.right, block.bottom]) {
      if (!Number.isFinite(coordinate)) {
        throw new TypeError(`Pickup block ${index} has a non-finite bounding box`)
      }
    }
    if (block.right < block.left || block.bottom < block.top) {
      throw new TypeError(`Pickup block ${index} has an inverted bounding box`)
    }
  })
}

function identifyBrand(
  runtime: PickupRuntime,
  host: PickupRecognitionHost | undefined,
  text: string,
  barcodes: readonly string[],
): PickupBrandRule | undefined {
  for (const barcode of barcodes) {
    const match = runtime.brands.find((brand) => brand.qrPattern?.matches(barcode))
    if (match) return match
  }
  const visible = contentBrand(runtime, text, false)
  if (visible) return visible
  return positiveHostBrand(runtime, host)
}

export function positiveHostBrand(
  runtime: PickupRuntime,
  host: PickupRecognitionHost | undefined,
): PickupBrandRule | undefined {
  if (!host) return undefined
  const packageName = host.packageName?.trim() ?? ""
  const labels = `${host.miniProgramLabel ?? ""}\n${host.pageLabel ?? ""}`.trim()
  if (runtime.miniProgramPackages.includes(packageName)) {
    for (const [label, brandId] of runtime.miniLabelToBrand) {
      if (containsIgnoreCase(labels, label)) return runtime.brandsById.get(brandId)
    }
    for (const brand of runtime.brands) {
      if (brand.miniLabels.some((label) => containsIgnoreCase(labels, label))) return brand
    }
    return undefined
  }
  if (!packageName) return undefined
  for (const brand of runtime.brands) {
    if (!brand.hostPackages.includes(packageName)) continue
    if (brand.classPatterns.length === 0) return brand
    const className = host.className?.trim() ?? ""
    if (className && brand.classPatterns.some((candidate) => candidate.matches(className))) {
      return brand
    }
  }
  return undefined
}

type GuardSpan = readonly [start: number, end: number, length: number]

function collectGuardSpans(lowerText: string, guards: readonly string[]): GuardSpan[] {
  const spans: GuardSpan[] = []
  for (const guard of guards) {
    const lowerGuard = collapseHorizontalSpaces(guard).toLowerCase()
    if (!lowerGuard || lowerGuard.length > lowerText.length) continue
    let from = 0
    while (from <= lowerText.length - lowerGuard.length) {
      const idx = lowerText.indexOf(lowerGuard, from)
      if (idx < 0) break
      spans.push([idx, idx + lowerGuard.length, lowerGuard.length])
      from = idx + 1
    }
  }
  return spans
}

function hasUnmaskedHit(
  lowerText: string,
  guardSpans: readonly GuardSpan[],
  candidate: string,
): boolean {
  const lowerCandidate = collapseHorizontalSpaces(candidate).toLowerCase()
  if (!lowerCandidate || lowerCandidate.length > lowerText.length) return false
  let from = 0
  while (from <= lowerText.length - lowerCandidate.length) {
    const idx = lowerText.indexOf(lowerCandidate, from)
    if (idx < 0) break
    const end = idx + lowerCandidate.length
    const guarded = guardSpans.some(
      ([gStart, gEnd, gLength]) =>
        gLength >= lowerCandidate.length && gStart <= idx && gEnd >= end,
    )
    if (!guarded) return true
    from = idx + 1
  }
  return false
}

export function isUnmaskedHit(runtime: PickupRuntime, text: string, candidate: string): boolean {
  const trimmed = collapseHorizontalSpaces(candidate)
  if (!trimmed) return false
  const lowerText = collapseHorizontalSpaces(text).toLowerCase()
  return hasUnmaskedHit(lowerText, collectGuardSpans(lowerText, runtime.falsePositiveGuards), trimmed)
}

export function contentBrand(
  runtime: PickupRuntime,
  text: string,
  includeWeak = true,
): PickupBrandRule | undefined {
  const lowerText = collapseHorizontalSpaces(text).toLowerCase()
  const guardSpans = collectGuardSpans(lowerText, runtime.falsePositiveGuards)
  const isWeak = (candidate: string) => runtime.weakBrandKeywords.has(collapseHorizontalSpaces(candidate).toLowerCase())

  let match = brandFromWords(runtime, lowerText, guardSpans, runtime.trademarkWords, isWeak, false)
  if (match) return match
  match = brandFromWords(runtime, lowerText, guardSpans, runtime.loyaltyWords, isWeak, false)
  if (match) return match

  const matchStrongTierCandidates = (): PickupBrandRule | undefined => {
    let bestBrand: PickupBrandRule | undefined
    let bestLength = 0
    const consider = (rawCandidate: string, candidateBrand: PickupBrandRule | undefined) => {
      const candidate = rawCandidate.trim()
      if (!candidate || !candidateBrand || isWeak(candidate) || candidate.length <= bestLength) return
      if (hasUnmaskedHit(lowerText, guardSpans, candidate)) {
        bestBrand = candidateBrand
        bestLength = candidate.length
      }
    }

    for (const brand of runtime.brands) {
      consider(brand.name, brand)
      for (const label of brand.miniLabels) consider(label, brand)
      for (const keyword of brand.keywords) {
        if (!runtime.productCueWords.has(keyword)) consider(keyword, brand)
      }
    }
    for (const [label, brandId] of runtime.miniLabelToBrand) {
      consider(label, runtime.brandsById.get(brandId))
    }
    for (const [name, brandId] of runtime.brandNameToBrand) {
      consider(name, runtime.brandsById.get(brandId))
    }
    return bestBrand
  }

  match = matchStrongTierCandidates()
  if (match) return match

  match = brandFromWords(runtime, lowerText, guardSpans, runtime.productCueWords, isWeak, false)
  if (match) return match

  return includeWeak ? weakContentBrandFromLower(runtime, lowerText, guardSpans, isWeak) : undefined
}

function weakContentBrand(
  runtime: PickupRuntime,
  text: string,
): PickupBrandRule | undefined {
  const lowerText = collapseHorizontalSpaces(text).toLowerCase()
  const guardSpans = collectGuardSpans(lowerText, runtime.falsePositiveGuards)
  const isWeak = (candidate: string) => runtime.weakBrandKeywords.has(collapseHorizontalSpaces(candidate).toLowerCase())
  return weakContentBrandFromLower(runtime, lowerText, guardSpans, isWeak)
}

export interface OnlineBrandResolutionInput {
  readonly brandName: string
  readonly brandContext: string
  readonly merchantName: string
  readonly productName: string
  readonly productSpec: string
  readonly candidateLines: readonly string[]
  readonly redemptionFallback?: () => PickupBrandRule | undefined
  readonly codeFallback?: (contextText: string) => PickupBrandRule | undefined
}

interface OnlineTextSlot {
  readonly field: string
  readonly text: string
  readonly lowerText: string
  readonly guards: readonly GuardSpan[]
  readonly isMerchant: boolean
}

export const ONLINE_MEAL_LINE_BREAK = /\r\n|[\n\v\f\r\u0085\u2028\u2029]/u
const ONLINE_MEAL_LINE_SEPARATOR = new RegExp("(" + ONLINE_MEAL_LINE_BREAK.source + ")", "u")
const ONLINE_MEAL_EDGE = /^[\u0000-\u0020\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+|[\u0000-\u0020\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+(?![\s\S])/gu

export function trimOnlineMealField(value: string): string {
  return value.replace(ONLINE_MEAL_EDGE, "")
}

export function stripOnlineMealGreeting(runtime: PickupRuntime, value: string): string {
  const username = runtime.brandsById.get("chayanyuese")?.redemption?.username
  if (!username || !value) return trimOnlineMealField(value)
  const parts = value.split(ONLINE_MEAL_LINE_SEPARATOR)
  const kept: string[] = []
  for (let index = 0; index < parts.length; index += 2) {
    const line = parts[index]!
    if (!username.matches(trimOnlineMealField(line))) kept.push(line, parts[index + 1] ?? "")
  }
  return trimOnlineMealField(kept.join(""))
}

export function stripOnlineImageFilenameLines(runtime: PickupRuntime, rawValue: string): string {
  return rawValue
    .split(ONLINE_MEAL_LINE_BREAK)
    .map((line) => normalizePickupText(line).trim())
    .filter((line) => Boolean(line) && !runtime.onlineBrandMatching.imageFilename.matches(
      foldFullwidthAscii(line),
    ))
    .join("\n")
}

export function onlineCategoryEvidence(
  runtime: PickupRuntime,
  brandName: string,
  brandContext: string,
  productName: string,
  productSpec: string,
): string {
  const strippedBrand = stripOnlineImageFilenameLines(runtime, brandName)
  const strippedContext = stripOnlineImageFilenameLines(runtime, brandContext)
  const strippedProduct = stripOnlineImageFilenameLines(runtime, productName)
  const strippedSpec = stripOnlineImageFilenameLines(runtime, productSpec)
  const productOrSpec = strippedProduct || strippedSpec
  return [strippedBrand, strippedContext, productOrSpec].filter(Boolean).join("\n")
}

export function resolveOnlineTextBrand(
  runtime: PickupRuntime,
  input: OnlineBrandResolutionInput,
): PickupBrandRule | undefined {
  const spec = runtime.onlineBrandMatching
  const supplemental = spec.platformSupplementalSources.ios ?? []
  const rawInputByField: Readonly<Record<string, string>> = {
    brandName: input.brandName,
    brandContext: input.brandContext,
    merchantName: input.merchantName,
    productName: input.productName,
    productSpec: input.productSpec,
  }
  const matchText = (source: string) =>
    stripOnlineImageFilenameLines(runtime, stripOnlineMealGreeting(runtime, source))

  const cleanBrand = matchText(input.brandName)
  const isWeak = (candidate: string) => runtime.weakBrandKeywords.has(collapseHorizontalSpaces(candidate).toLowerCase())

  const explicit = onlineBrand(runtime, cleanBrand, true)
  const strongExplicit = isWeak(cleanBrand) ? undefined : explicit
  if (spec.evaluationSteps[0] === "explicit_brand_name" && strongExplicit) return strongExplicit

  const makeSlot = (field: string, text: string, isMerchant: boolean): OnlineTextSlot => {
    const lowerText = text.toLowerCase()
    return {
      field,
      text,
      lowerText,
      guards: lowerText ? collectGuardSpans(lowerText, runtime.falsePositiveGuards) : [],
      isMerchant,
    }
  }

  const structuredSlots: OnlineTextSlot[] = []
  let merchantText = ""
  for (const field of spec.structuredFields) {
    const rawValue = rawInputByField[field] ?? ""
    const isMerchant = field === "merchantName"
    const cleaned = matchText(rawValue)
    if (isMerchant) merchantText = cleaned
    structuredSlots.push(makeSlot(field, cleaned, isMerchant))
  }

  const supplementalText = supplemental.includes("candidateLines")
    ? input.candidateLines.map(matchText).filter(Boolean).join("\n")
    : ""
  const supplementalSlots: OnlineTextSlot[] = supplementalText
    ? [makeSlot("candidateLines", supplementalText, false)]
    : []
  const allSlots: OnlineTextSlot[] = [...structuredSlots, ...supplementalSlots]

  const matchWordTierInSlots = (
    slots: readonly OnlineTextSlot[],
    words: ReadonlyMap<string, string>,
    weakOnly: boolean,
  ): PickupBrandRule | undefined => {
    if (!slots.length) return undefined
    let bestBrand: PickupBrandRule | undefined
    let bestLength = 0
    let bestSlotIdx = Number.POSITIVE_INFINITY
    for (const [rawWord, brandId] of words) {
      const candidate = collapseHorizontalSpaces(rawWord)
      const brand = runtime.brandsById.get(brandId)
      if (!candidate || !brand || isWeak(candidate) !== weakOnly || candidate.length < bestLength) continue
      for (let slotIdx = 0; slotIdx < slots.length; slotIdx += 1) {
        const slot = slots[slotIdx]!
        if (slot.isMerchant || !slot.lowerText) continue
        if (hasUnmaskedHit(slot.lowerText, slot.guards, candidate)) {
          if (candidate.length > bestLength || (candidate.length === bestLength && slotIdx < bestSlotIdx)) {
            bestBrand = brand
            bestLength = candidate.length
            bestSlotIdx = slotIdx
          }
          break
        }
      }
    }
    return bestBrand
  }

  const matchCandidatesInSlots = (
    slots: readonly OnlineTextSlot[],
    weakOnly: boolean,
  ): PickupBrandRule | undefined => {
    if (!slots.length) return undefined
    let bestBrand: PickupBrandRule | undefined
    let bestLength = 0
    let bestSlotIdx = Number.POSITIVE_INFINITY
    const consider = (rawCandidate: string, candidateBrand: PickupBrandRule | undefined, allowMerchant: boolean) => {
      const candidate = collapseHorizontalSpaces(rawCandidate)
      if (!candidate || !candidateBrand || isWeak(candidate) !== weakOnly || candidate.length < bestLength) return
      const lowerCand = candidate.toLowerCase()
      for (let slotIdx = 0; slotIdx < slots.length; slotIdx += 1) {
        const slot = slots[slotIdx]!
        if (!slot.lowerText) continue
        if (slot.isMerchant && (!allowMerchant || runtime.nonMerchantCueWordsLower.has(lowerCand))) continue
        if (hasUnmaskedHit(slot.lowerText, slot.guards, candidate)) {
          if (candidate.length > bestLength || (candidate.length === bestLength && slotIdx < bestSlotIdx)) {
            bestBrand = candidateBrand
            bestLength = candidate.length
            bestSlotIdx = slotIdx
          }
          break
        }
      }
    }
    for (const brand of runtime.brands) {
      consider(brand.name, brand, true)
      for (const label of brand.miniLabels) consider(label, brand, true)
      for (const keyword of brand.keywords) {
        if (!runtime.productCueWords.has(keyword)) consider(keyword, brand, true)
      }
    }
    for (const [label, brandId] of runtime.miniLabelToBrand) {
      consider(label, runtime.brandsById.get(brandId), true)
    }
    for (const [name, brandId] of runtime.brandNameToBrand) {
      consider(name, runtime.brandsById.get(brandId), true)
    }
    if (weakOnly) {
      for (const wordMap of [runtime.trademarkWords, runtime.loyaltyWords, runtime.productCueWords]) {
        for (const [rawWord, brandId] of wordMap) {
          consider(rawWord, runtime.brandsById.get(brandId), false)
        }
      }
    }
    return bestBrand
  }

  for (const step of spec.evaluationSteps) {
    switch (step) {
      case "explicit_brand_name": {
        if (strongExplicit) return strongExplicit
        break
      }
      case "structured_trademark_words": {
        const hit = matchWordTierInSlots(structuredSlots, runtime.trademarkWords, false)
        if (hit) return hit
        break
      }
      case "structured_loyalty_cue_words": {
        const hit = matchWordTierInSlots(structuredSlots, runtime.loyaltyWords, false)
        if (hit) return hit
        break
      }
      case "structured_strong_keywords": {
        const hit = matchCandidatesInSlots(structuredSlots, false)
        if (hit) return hit
        break
      }
      case "preserve_unlisted_brand_name": {
        if (
          spec.unlistedNamePreservationFields.includes("brandName") &&
          isValidUnlistedBrandName(runtime, cleanBrand)
        ) {
          return undefined
        }
        break
      }
      case "structured_product_cue_words": {
        const hit = matchWordTierInSlots(structuredSlots, runtime.productCueWords, false)
        if (hit) return hit
        break
      }
      case "supplemental_trademark_words": {
        const hit = matchWordTierInSlots(supplementalSlots, runtime.trademarkWords, false)
        if (hit) return hit
        break
      }
      case "supplemental_loyalty_cue_words": {
        const hit = matchWordTierInSlots(supplementalSlots, runtime.loyaltyWords, false)
        if (hit) return hit
        break
      }
      case "supplemental_strong_keywords": {
        const hit = matchCandidatesInSlots(supplementalSlots, false)
        if (hit) return hit
        break
      }
      case "supplemental_product_cue_words": {
        const hit = matchWordTierInSlots(supplementalSlots, runtime.productCueWords, false)
        if (hit) return hit
        break
      }
      case "platform_redemption_or_host": {
        const redemptionMatched = input.redemptionFallback?.()
        if (redemptionMatched) return redemptionMatched
        break
      }
      case "code_prefix_fallback": {
        if (explicit && input.codeFallback) {
          const fullContext = allSlots.map((slot) => slot.text).filter(Boolean).join("\n")
          const codeMatched = input.codeFallback(fullContext)
          if (codeMatched) return codeMatched
        }
        break
      }
      case "product_logo_fallback":
        // Registered only for pipi-bot under platformSupplementalSources (Popup 2 A3).
        break
      case "preserve_unlisted_merchant_name": {
        const cleanedMerchant = cleanMerchant(merchantText, runtime)
        if (
          spec.unlistedNamePreservationFields.includes("merchantName") &&
          !cleanBrand &&
          cleanedMerchant &&
          !isWeak(cleanedMerchant) &&
          !spec.unlistedInvalidBrand.matches(collapseHorizontalSpaces(foldFullwidthAscii(cleanedMerchant)))
        ) {
          return undefined
        }
        break
      }
      case "explicit_weak_brand_name": {
        if (explicit) return explicit
        break
      }
      case "weak_brand_keywords": {
        const hit = matchCandidatesInSlots(allSlots, true)
        if (hit) return hit
        break
      }
      default:
        throw new Error(`Unknown onlineBrandMatching step: ${step}`)
    }
  }
  return undefined
}

function weakContentBrandFromLower(
  runtime: PickupRuntime,
  lowerText: string,
  guardSpans: readonly GuardSpan[],
  isWeak: (candidate: string) => boolean,
): PickupBrandRule | undefined {
  let bestBrand: PickupBrandRule | undefined
  let bestLength = 0
  const consider = (rawCandidate: string, candidateBrand: PickupBrandRule | undefined) => {
    const candidate = rawCandidate.trim()
    if (!candidate || !candidateBrand || !isWeak(candidate) || candidate.length <= bestLength) return
    if (hasUnmaskedHit(lowerText, guardSpans, candidate)) {
      bestBrand = candidateBrand
      bestLength = candidate.length
    }
  }
  for (const brand of runtime.brands) {
    consider(brand.name, brand)
    for (const label of brand.miniLabels) consider(label, brand)
    for (const keyword of brand.keywords) {
      if (!runtime.productCueWords.has(keyword)) consider(keyword, brand)
    }
  }
  for (const [label, brandId] of runtime.miniLabelToBrand) {
    consider(label, runtime.brandsById.get(brandId))
  }
  for (const [name, brandId] of runtime.brandNameToBrand) {
    consider(name, runtime.brandsById.get(brandId))
  }
  for (const wordMap of [runtime.trademarkWords, runtime.loyaltyWords, runtime.productCueWords]) {
    for (const [rawWord, brandId] of wordMap) {
      consider(rawWord, runtime.brandsById.get(brandId))
    }
  }
  return bestBrand
}

function brandFromWords(
  runtime: PickupRuntime,
  lowerText: string,
  guardSpans: readonly GuardSpan[],
  words: ReadonlyMap<string, string>,
  isWeak: (candidate: string) => boolean,
  weak: boolean,
): PickupBrandRule | undefined {
  let bestBrand: PickupBrandRule | undefined
  let bestLength = 0
  for (const [rawWord, brandId] of words) {
    const candidate = rawWord.trim()
    if (!candidate || isWeak(candidate) !== weak || candidate.length <= bestLength) continue
    if (!hasUnmaskedHit(lowerText, guardSpans, candidate)) continue
    const brand = runtime.brandsById.get(brandId)
    if (brand) {
      bestBrand = brand
      bestLength = candidate.length
    }
  }
  return bestBrand
}

function acceptPage(
  runtime: PickupRuntime,
  text: string,
  brand: PickupBrandRule | undefined,
  hostBrand: PickupBrandRule | undefined,
  barcodes: readonly string[],
): boolean {
  if (brand?.requireQrCode && !barcodeMatches(brand, barcodes)) return false
  for (const line of text.split(/\r?\n/u)) {
    if (!line || isStepRow(runtime, line)) continue
    if (runtime.cancellationStatus.finds(line)) return false
  }
  if (hasPageEvidence(runtime, text, brand)) return true
  return mayUseBrandHint(hostBrand, barcodes) && hasPageEvidence(runtime, text, hostBrand)
}

function hasPageEvidence(
  runtime: PickupRuntime,
  text: string,
  visibleBrand: PickupBrandRule | undefined,
): boolean {
  if (runtime.appRules.some((app) => app.pagePatterns.some((candidate) => candidate.finds(text)))) {
    return true
  }
  if (runtime.scoring.labelPrefix.finds(text) || runtime.postV2.codeLabelOnly.matches(text)) {
    return true
  }
  return hasConfiguredCodeBrandEvidence(runtime, text, visibleBrand)
}

function hasConfiguredCodeBrandEvidence(
  runtime: PickupRuntime,
  text: string,
  visibleBrand: PickupBrandRule | undefined,
): boolean {
  const category = visibleBrand?.category ?? classifyMealCategory(runtime, text)
  for (const token of text.split(/\s+/u)) {
    for (const field of runtime.base.pickupCode) {
      for (const extracted of field.regex.extractAll(token, field.groupIndex)) {
        const code = cleanCode(extracted, runtime).toUpperCase()
        if (runtime.codeBrandRules.some((rule) => codeBrandRuleMatches(rule, code, "", text, category))) {
          return true
        }
      }
    }
  }
  return false
}

function mayUseBrandHint(
  brand: PickupBrandRule | undefined,
  barcodes: readonly string[],
): brand is PickupBrandRule {
  return Boolean(brand && (!brand.requireQrCode || barcodeMatches(brand, barcodes)))
}

function barcodeMatches(brand: PickupBrandRule, barcodes: readonly string[]): boolean {
  return Boolean(uniqueMatchingBarcode(brand, barcodes))
}

function rankCodes(
  blocks: readonly PickupOcrBlock[],
  screenWidth: number,
  runtime: PickupRuntime,
): CodeCandidate[] {
  const candidates: CodeCandidate[] = []
  const tallest = tallestIndex(blocks)
  for (let index = 0; index < blocks.length; index += 1) {
    const line = blocks[index].text
    const direct = runtime.scoring.labelPrefix.finds(line)
    addConfiguredCodes(candidates, line, index, index, direct, true, "", blocks, screenWidth, tallest, runtime)
    for (const column of line.split(/\s{1,}/u)) {
      if (column !== line) {
        addConfiguredCodes(candidates, column, index, index, direct, true, "", blocks, screenWidth, tallest, runtime)
      }
    }
    addConditionalLabelCodes(candidates, line, index, blocks, screenWidth, tallest, runtime)

    if (!runtime.postV2.codeLabelOnly.matches(line)) continue
    const freeform = runtime.postV2.codeFreeformLabel.matches(line)
    // An aligned value on the right may sort just above the label.
    const previous = blocks[index - 1]
    if (direct && !freeform && previous && previous.left >= blocks[index].right
        && overlapsVerticallyMoreThanHalf(blocks[index], previous) && ASCII_CREDENTIAL.test(previous.text)
        && isValidCodeShape(previous.text, runtime)) {
      const before = candidates.length
      addCandidate(candidates, previous.text, index - 1, index, true, false, "", blocks, screenWidth, tallest, runtime)
      if (candidates.length > before) continue
    }
    const beforeForward = candidates.length
    for (let offset = 1; offset <= runtime.postV2.codeLabelLookahead; offset += 1) {
      const valueIndex = index + offset
      if (valueIndex >= blocks.length) break
      const raw = blocks[valueIndex].text
      if (runtime.postV2.codeLabelSkipNext.finds(raw)
          || runtime.postV2.codeLabelOnly.matches(raw)) continue
      const code = cleanCode(raw, runtime)
      if (isValidCodeShape(code, runtime) && (freeform || ASCII_CREDENTIAL.test(code))) {
        addCandidate(
          candidates,
          code,
          valueIndex,
          index,
          direct,
          false,
          "",
          blocks,
          screenWidth,
          tallest,
          runtime,
        )
      }
      for (const column of raw.split(/\s+/u)) {
        if (column !== raw) {
          addConfiguredCodes(
            candidates,
            column,
            valueIndex,
            index,
            direct,
            false,
            "",
            blocks,
            screenWidth,
            tallest,
            runtime,
          )
        }
      }
      break
    }
    if (direct && candidates.length === beforeForward) {
      const labelBlock = blocks[index]
      const labelHeight = Math.max(1, labelBlock.bottom - labelBlock.top)
      let aboveIndex = -1
      let bestAboveGap = Number.POSITIVE_INFINITY
      for (let prev = index - 1; prev >= 0; prev -= 1) {
        const valueBlock = blocks[prev]
        if (Math.min(valueBlock.right, labelBlock.right) <= Math.max(valueBlock.left, labelBlock.left)) continue
        const gap = labelBlock.top - valueBlock.bottom
        if (gap < 0) continue
        if (gap < bestAboveGap) {
          bestAboveGap = gap
          aboveIndex = prev
        }
      }
      if (aboveIndex >= 0) {
        const valueBlock = blocks[aboveIndex]
        const valueHeight = Math.max(1, valueBlock.bottom - valueBlock.top)
        if (bestAboveGap <= 2 * Math.max(valueHeight, labelHeight)) {
          const rawAbove = valueBlock.text
          if (!runtime.postV2.codeLabelSkipNext.finds(rawAbove)
              && !runtime.postV2.codeLabelOnly.matches(rawAbove)) {
            const aboveCode = cleanCode(rawAbove, runtime)
            if (isValidCodeShape(aboveCode, runtime) && (freeform || ASCII_CREDENTIAL.test(aboveCode))) {
              addCandidate(
                candidates,
                aboveCode,
                aboveIndex,
                freeform ? index : aboveIndex,
                true,
                false,
                "",
                blocks,
                screenWidth,
                tallest,
                runtime,
              )
            }
          }
        }
      }
    }
  }

  const suppressed = new Set<string>()
  for (const shorter of candidates) {
    if (shorter.directCredentialLabel) continue
    const shortCode = shorter.code.toUpperCase()
    if (candidates.some((longer) => longer !== shorter
        && longer.valueIndex === shorter.valueIndex
        && longer.code.length > shorter.code.length
        && longer.code.toUpperCase().endsWith(shortCode))) {
      suppressed.add(`${shortCode}@${shorter.valueIndex}`)
    }
  }

  const unique = new Map<string, CodeCandidate>()
  for (const candidate of candidates) {
    const key = candidate.code.toUpperCase()
    if (suppressed.has(`${key}@${candidate.valueIndex}`)) continue
    const previous = unique.get(key)
    if (!previous || candidate.score > previous.score
        || (candidate.score === previous.score && candidate.sequence < previous.sequence)) {
      unique.set(key, candidate)
    }
  }
  return [...unique.values()].sort((left, right) =>
    right.score - left.score || right.code.localeCompare(left.code))
}

function addConfiguredCodes(
  output: CodeCandidate[],
  source: string,
  valueIndex: number,
  scoreIndex: number,
  direct: boolean,
  explicit: boolean,
  blacklistExempt: string,
  blocks: readonly PickupOcrBlock[],
  screenWidth: number,
  tallest: number,
  runtime: PickupRuntime,
): void {
  for (const field of runtime.postV2.pickupCode) {
    for (const extracted of field.regex.extractAll(source, field.groupIndex)) {
      addCandidate(
        output,
        extracted,
        valueIndex,
        scoreIndex,
        direct,
        explicit,
        blacklistExempt,
        blocks,
        screenWidth,
        tallest,
        runtime,
      )
    }
  }
}

function addConditionalLabelCodes(
  output: CodeCandidate[],
  line: string,
  labelIndex: number,
  blocks: readonly PickupOcrBlock[],
  screenWidth: number,
  tallest: number,
  runtime: PickupRuntime,
): void {
  for (const word of runtime.postV2.conditionalLabelWords) {
    const wordIndex = line.indexOf(word)
    if (wordIndex < 0) continue
    const suffix = line.slice(wordIndex + word.length)
    const inline = CONDITIONAL_INLINE_VALUE.exec(suffix)
    if (inline && runtime.postV2.conditionalLabelShape.matches(cleanCode(inline[1], runtime))) {
      addCandidate(
        output,
        inline[1],
        labelIndex,
        labelIndex,
        true,
        false,
        word,
        blocks,
        screenWidth,
        tallest,
        runtime,
      )
      continue
    }
    if (line !== word) continue
    for (const offset of CONDITIONAL_LABEL_OFFSETS) {
      const valueIndex = labelIndex + offset
      if (valueIndex < 0 || valueIndex >= blocks.length) continue
      const value = blocks[valueIndex].text
      if (!runtime.postV2.conditionalLabelShape.matches(cleanCode(value, runtime))) continue
      addCandidate(
        output,
        value,
        valueIndex,
        labelIndex,
        true,
        false,
        word,
        blocks,
        screenWidth,
        tallest,
        runtime,
      )
      break
    }
  }
}

function addCandidate(
  output: CodeCandidate[],
  source: string,
  valueIndex: number,
  scoreIndex: number,
  directCredentialLabel: boolean,
  explicitRule: boolean,
  blacklistExempt: string,
  blocks: readonly PickupOcrBlock[],
  screenWidth: number,
  tallest: number,
  runtime: PickupRuntime,
): void {
  const code = cleanCode(source, runtime)
  if (!isValidCodeShape(code, runtime)
      || isExcludedCode(code, runtime)
      || runtime.local.code.noise.matches(code)
      || looksLikePrice(code, runtime)
      || isStatusText(code, runtime)) return
  if (!ASCII_CREDENTIAL.test(code)
      && !runtime.postV2.codeFreeformLabel.matches(blocks[scoreIndex]?.text ?? "")) return
  const candidate: CodeCandidate = {
    code,
    valueIndex,
    scoreIndex,
    directCredentialLabel,
    explicitRule,
    blacklistExempt,
    sequence: output.length,
    score: 0,
  }
  candidate.score = scoreCode(candidate, blocks, screenWidth, tallest, runtime)
  output.push(candidate)
}

function scoreCode(
  candidate: CodeCandidate,
  blocks: readonly PickupOcrBlock[],
  screenWidth: number,
  tallest: number,
  runtime: PickupRuntime,
): number {
  let score = 0
  const line = blocks[candidate.scoreIndex]?.text ?? ""
  if (candidate.directCredentialLabel || runtime.scoring.labelPrefix.finds(line)) {
    score += weight(runtime, "label_prefix_hit")
  }
  if (candidate.scoreIndex === tallest) score += weight(runtime, "bbox_big_header")
  const block = blocks[candidate.scoreIndex]
  if (block) {
    const center = (block.left + block.right) / 2
    if (Math.abs(center - screenWidth / 2) <= screenWidth / 6) {
      score += weight(runtime, "horizontally_centered")
    }
  }
  const length = [...candidate.code].length
  if (length >= 3 && length <= 6) score += weight(runtime, "len_3_to_6")
  if (/[A-Za-z]/u.test(candidate.code) && /\d/u.test(candidate.code)) {
    score += weight(runtime, "has_letter_and_digit")
  }
  if (runtime.scoring.codeValueShape.matches(candidate.code)) {
    score += weight(runtime, "code_shape_match")
  }
  if (length > 10) score += weight(runtime, "len_gt_10")
  const near = blocks
    .slice(Math.max(0, candidate.scoreIndex - 1), Math.min(blocks.length, candidate.scoreIndex + 2))
    .map((candidateBlock) => candidateBlock.text)
    .join(" ")
  if (runtime.postV2.blacklistNear.some((token) =>
    token !== candidate.blacklistExempt && near.includes(token))) {
    score += weight(runtime, "near_blacklist_word")
  }
  for (const reject of runtime.scoring.rejects) {
    if (reject.regex.matches(candidate.code)) score += weight(runtime, reject.weightKey)
  }
  return score
}

function selectCodes(ranked: readonly CodeCandidate[]): CodeCandidate[] {
  const selected: CodeCandidate[] = []
  const seen = new Set<string>()
  for (const candidate of ranked) {
    const key = candidate.code.toUpperCase()
    if (seen.has(key)) continue
    seen.add(key)
    if (selected.length === 0 || (candidate.directCredentialLabel && candidate.score >= 0)) {
      selected.push(candidate)
    }
  }
  return selected.sort((left, right) => left.valueIndex - right.valueIndex || left.sequence - right.sequence)
}

function cleanCode(source: string, runtime: PickupRuntime): string {
  let value = runtime.local.code.labelPrefix.replaceFirst(normalizePickupText(source), "")
  value = runtime.local.code.edgePunctuation.replaceAll(value, "").replace(/\s+/gu, "")
  return runtime.local.code.mergedChineseSlash.replaceFirst(value, "$1.")
}

function replaceLetterOWithZero(source: string): string {
  return source.replace(/[Oo]/gu, "0")
}

function isExcludedCode(code: string, runtime: PickupRuntime): boolean {
  const digitVariant = replaceLetterOWithZero(code)
  return runtime.scoring.rejects.some(({ regex }) => regex.matches(code) || regex.matches(digitVariant))
}

export function cleanValidatedOnlineCode(source: string, runtime: PickupRuntime): string {
  const code = cleanCode(source, runtime)
  if (!isValidCodeShape(code, runtime)
      || isExcludedCode(code, runtime)
      || runtime.local.code.noise.matches(code)
      || looksLikePrice(code, runtime)
      || isStatusText(code, runtime)
      || !ASCII_CREDENTIAL.test(code)) return ""
  return repairSelectedCode(code)
}

export function repairSelectedCode(source: string): string {
  if (!/[Oo]/u.test(source)
      || CANONICAL_NUMERIC_CODE.test(source)
      || CANONICAL_SEGMENTED_CODE.test(source)) return source
  const repaired = replaceLetterOWithZero(source)
  return CANONICAL_NUMERIC_CODE.test(repaired) || CANONICAL_SEGMENTED_CODE.test(repaired)
    ? repaired
    : source
}

function isValidCodeShape(source: string, runtime: PickupRuntime): boolean {
  const value = cleanCode(source, runtime)
  const length = [...value].length
  return length >= runtime.local.code.minLength
    && length <= runtime.local.code.maxLength
    && runtime.local.code.allowed.matches(value)
    && !runtime.local.code.noise.matches(value)
    && !runtime.local.code.dateOrTime.matches(value)
}

function bestMerchant(
  blocks: readonly PickupOcrBlock[],
  runtime: PickupRuntime,
): MerchantChoice | undefined {
  const baseline = firstFieldMatch(blocks, runtime.base.merchantName)
  let best = baseline && merchantChoice(baseline.value, baseline.index, 120, runtime)
  for (let index = 0; index < blocks.length; index += 1) {
    const line = blocks[index].text
    const embedded = embeddedStore(line, runtime)
    const candidate = merchantChoice(embedded || line, index, embedded ? 220 : 100, runtime)
    if (candidate && (!best || candidate.score > best.score
        || (candidate.score === best.score && candidate.index < best.index))) best = candidate
  }
  return best
}

function merchantChoice(
  source: string,
  index: number,
  score: number,
  runtime: PickupRuntime,
): MerchantChoice | undefined {
  const embedded = embeddedStore(source, runtime)
  const merchant = embedded || cleanMerchant(source, runtime)
  // Tail closers were discarded by the original cleanup and do not consume its length budget.
  const length = [...merchant.replace(/[)）]+$/u, "")].length
  if (length < runtime.local.merchant.minLength
      || length > runtime.local.merchant.maxLength
      || !runtime.local.merchant.storeSuffix.finds(merchant)
      || runtime.local.merchant.noise.finds(merchant)
      || runtime.local.product.address.matches(merchant)
      || looksLikePrice(merchant, runtime)
      || isStatusText(merchant, runtime)) return undefined
  return { value: merchant, index, score }
}

export function cleanMerchant(source: string, runtime: PickupRuntime): string {
  let value = normalizePickupText(source)
  while (true) {
    const previous = value
    value = runtime.local.merchant.edgePrefix.replaceFirst(value, "")
    value = runtime.local.merchant.edgeSuffix.replaceFirst(value, "")
    if ((value.endsWith(")") || value.endsWith("）"))
        && !missingMerchantParentheses(value.slice(0, -1))) value = value.slice(0, -1).trim()
    if (value === previous) break
  }
  const artifact = firstMatch(runtime.local.merchant.ocrLetterPrefix, value)
  if (artifact) {
    const withoutArtifact = value.slice(artifact.index + artifact[0].length).trim()
    if (runtime.local.merchant.storeSuffix.finds(withoutArtifact)) value = withoutArtifact
  }
  value = value.trim()
  return value + missingMerchantParentheses(value)
}

function missingMerchantParentheses(value: string): string {
  const closers: string[] = []
  for (const character of value) {
    if (character === "(") closers.push(")")
    else if (character === "（") closers.push("）")
    else if (character === ")" || character === "）") closers.pop()
  }
  return closers.reverse().join("")
}

function embeddedStore(source: string, runtime: PickupRuntime): string {
  const match = firstMatch(runtime.local.merchant.embeddedStore, normalizePickupText(source))
  return match?.[1] ? cleanMerchant(match[1], runtime) : ""
}

function claimedRows(selected: readonly CodeCandidate[], merchantRow: number): Set<number> {
  const claimed = new Set<number>()
  for (const candidate of selected) {
    if (candidate.valueIndex >= 0) claimed.add(candidate.valueIndex)
    if (candidate.scoreIndex >= 0) claimed.add(candidate.scoreIndex)
  }
  if (merchantRow >= 0) claimed.add(merchantRow)
  return claimed
}

function baselineProductName(
  blocks: readonly PickupOcrBlock[],
  runtime: PickupRuntime,
): string {
  const extracted = firstExtract(blocks, runtime.base.productName)
  if (extracted) return extracted
  return guessProduct(
    blocks,
    runtime.base.specLine,
    runtime.base.specSkipPrev,
    runtime.base.productTail,
    new Set(),
  )
}

function chooseProduct(
  baseline: string,
  blocks: readonly PickupOcrBlock[],
  selected: readonly CodeCandidate[],
  claimed: ReadonlySet<number>,
  merchantRow: number,
  runtime: PickupRuntime,
): string {
  if (merchantRow >= 0) {
    const scanned = storeScanProducts(blocks, merchantRow, claimed, runtime)
    if (scanned.length > 0) return scanned[0]
  }
  const priced = pricedProducts(blocks, claimed, runtime)
  let product = priced[0] ?? normalizedProduct(
    guessProduct(
      blocks,
      runtime.postV2.specLine,
      runtime.postV2.specSkipPrev,
      runtime.postV2.productTail,
      claimed,
    ),
    runtime,
  )
  if (!product) product = normalizedProduct(baseline, runtime)
  const confirmed = quantityAnchoredProducts(blocks, selected, claimed, runtime)
  if (!product && confirmed.length > 0) product = confirmed[0]
  if (priced.length === 0 && confirmed.length > 0
      && confirmed.includes(product) && product !== confirmed[0]) product = confirmed[0]
  return product
}

function storeScanProducts(
  blocks: readonly PickupOcrBlock[],
  storeRow: number,
  claimedRows: ReadonlySet<number>,
  runtime: PickupRuntime,
): string[] {
  const found: FoundProduct[] = []
  const rows = clusterPickupRows(blocks)
  const storeRowIndex = rows.findIndex((row) => row.includes(storeRow))
  const pageRight = blocks.reduce((maximum, block) => Math.max(maximum, block.right), 1)
  let pending: string | undefined
  let pendingLeft = 0
  let pendingRow = -1
  let specContinuation = false

  for (let rowIndex = storeRowIndex + 1; rowIndex < rows.length; rowIndex += 1) {
    const row = rows[rowIndex]
    let purePrice = -1
    let quantityOnly = false
    let subItem = false
    let specHit = false
    let rowCandidate = ""
    let candidateLeft = Number.MIN_SAFE_INTEGER
    let inlineStrong = ""
    const rowText: string[] = []
    let sectionEnd = false

    for (const blockIndex of row) {
      if (claimedRows.has(blockIndex)) continue
      const block = blocks[blockIndex]
      const text = block.text
      if (!text) continue
      rowText.push(text)
      const trimmed = text.trim()
      if (SECTION_BOUNDARY.test(trimmed)) {
        sectionEnd = true
        break
      }
      const hasPrice = text.includes("¥") || text.includes("￥")
      if (hasPrice && NEGATIVE_PRICE.test(trimmed) && PURE_PRICE.test(trimmed)) continue
      if (hasPrice && (PURE_PRICE.test(trimmed) || LABELED_PRICE.test(trimmed))) {
        if (purePrice < 0 || block.left < blocks[purePrice].left) purePrice = blockIndex
        continue
      }
      if (runtime.local.product.quantityOnly.matches(text)) {
        quantityOnly = true
        continue
      }
      if (SUB_ITEM_ROW.test(trimmed)) {
        subItem = true
        continue
      }
      const candidate = normalizedProduct(text, runtime)
      if (runtime.postV2.specLine.finds(text)
          && hasSpecStructure(text)
          && (!candidate || runtime.postV2.specLine.finds(candidate) || isSpecFragment(candidate))) {
        specHit = true
        continue
      }
      if (!candidate) continue
      if (hasPrice) {
        inlineStrong = candidate
        candidateLeft = block.left
      } else if (block.left > candidateLeft) {
        rowCandidate = candidate
        candidateLeft = block.left
      }
    }
    if (sectionEnd) break
    const joined = rowText.join(" ").trim()
    if (!joined) continue
    if (specContinuation) {
      specContinuation = false
      if (closesRoundBracket(joined)) continue
    }
    if (subItem && !inlineStrong && purePrice < 0 && !quantityOnly) continue
    if (inlineStrong) {
      found.push({ order: rowIndex, left: candidateLeft, name: inlineStrong, strong: true })
      pending = undefined
      continue
    }
    if (purePrice >= 0) {
      let candidate = ""
      let bestLeft = Number.MIN_SAFE_INTEGER
      for (const blockIndex of row) {
        if (blockIndex === purePrice || claimedRows.has(blockIndex)) continue
        const block = blocks[blockIndex]
        if (block.left >= blocks[purePrice].left || block.left <= bestLeft) continue
        const value = normalizedProduct(block.text, runtime)
        if (value) {
          candidate = value
          bestLeft = block.left
        }
      }
      if (candidate) {
        found.push({ order: rowIndex, left: bestLeft, name: candidate, strong: true })
        pending = undefined
      } else if (pending) {
        found.push({ order: pendingRow, left: pendingLeft, name: pending, strong: true })
        pending = undefined
      }
      continue
    }
    if (quantityOnly) {
      if (rowCandidate && !subItem) {
        found.push({ order: rowIndex, left: candidateLeft, name: rowCandidate, strong: true })
      } else if (pending) {
        found.push({ order: pendingRow, left: pendingLeft, name: pending, strong: true })
      }
      pending = undefined
      continue
    }
    if (specHit) {
      if (pending) {
        found.push({ order: pendingRow, left: pendingLeft, name: pending, strong: false })
        pending = undefined
      }
      specContinuation = opensRoundBracket(joined)
      continue
    }
    if (rowCandidate) {
      pending = rowCandidate
      pendingLeft = candidateLeft
      pendingRow = rowIndex
    }
  }

  const anyStrong = found.some((candidate) => candidate.strong)
  const tolerance = Math.max(24, Math.trunc(pageRight * 4 / 100))
  const products: string[] = []
  for (const candidate of [...found].sort((left, right) => left.order - right.order)) {
    if (!candidate.strong && anyStrong
        && !found.some((strong) => strong.strong
          && Math.abs(strong.left - candidate.left) <= tolerance)) continue
    if (!products.includes(candidate.name)) products.push(candidate.name)
  }
  return products
}

function pricedProducts(
  blocks: readonly PickupOcrBlock[],
  claimed: ReadonlySet<number>,
  runtime: PickupRuntime,
): string[] {
  const output: string[] = []
  for (let index = 0; index < blocks.length; index += 1) {
    if (claimed.has(index)) continue
    const line = blocks[index].text
    if (!line.includes("¥") && !line.includes("￥")) continue
    if (NEGATIVE_PRICE.test(line.trim()) && PURE_PRICE.test(line.trim())) continue
    // A star discount sits between the product and its specifications.
    if (index > 0 && index + 1 < blocks.length && !claimed.has(index - 1)
        && /^使用\s*\d+\s*★\s*[-−－]\s*[¥￥]\s*\d+(?:\.\d+)?$/u.test(line)
        && runtime.postV2.specLine.finds(blocks[index + 1].text)) {
      const product = normalizedProduct(blocks[index - 1].text, runtime)
      if (product && !output.includes(product)) output.push(product)
      continue
    }
    let candidate = normalizedProduct(line, runtime)
    if (!candidate && PURE_PRICE.test(line.trim())) {
      let preceding = index - 1
      let steps = 0
      while (preceding >= 0 && steps < 8) {
        if (claimed.has(preceding)) {
          preceding -= 1
          steps += 1
          continue
        }
        const above = blocks[preceding].text
        if (runtime.local.product.quantityOnly.matches(above)
            || PURE_PRICE.test(above.trim())
            || SUB_ITEM_ROW.test(above.trim())) {
          preceding -= 1
          steps += 1
          continue
        }
        candidate = normalizedProduct(above, runtime)
        break
      }
    }
    if (candidate && !output.includes(candidate)) output.push(candidate)
  }
  return output
}

export function isFeikuaiOrderHeading(text: string): boolean {
  return /(?:^|的)啡快订单商品(?:[：:]|[（(]\d+[）)])?$/u.test(text.replace(/\s+/gu, ""))
}

// Only adjacent fragments of the same heading can share a nickname.
export function joinFeikuaiHeadings(blocks: PickupOcrBlock[], runtime: PickupRuntime) {
  for (let i = 1; i < blocks.length; i++) {
    const first = blocks[i - 1], second = blocks[i]
    const tail = second.text.replace(/\s+/gu, "").replace(/(?:[：:]|[（(]\d+[）)])$/u, "")
    if (!tail || !"的啡快订单商品".endsWith(tail) || !isFeikuaiOrderHeading(first.text + second.text)
      || runtime.local.merchant.storeSuffix.finds(cleanMerchant(first.text, runtime))
      || numberedPhrase(first.text, runtime)) continue
    blocks.splice(i - 1, 2, { ...first, text: first.text + second.text,
      right: Math.max(first.right, second.right), bottom: Math.max(first.bottom, second.bottom) })
  }
}

function normalizedProduct(source: string, runtime: PickupRuntime): string {
  if (isFeikuaiOrderHeading(source)
      || /电话|热线|联系方式|联系门店|(?:联系|联络)[：:]?$/u.test(source.replace(/\s+/gu, ""))) return ""
  let product = cleanProduct(source, runtime)
  product = runtime.postV2.productTail.replaceFirst(product, "").trim()
  const length = [...product].length
  return length >= runtime.local.product.minLength
    && length <= runtime.local.product.maxLength
    && /\p{L}/u.test(product)
    && !looksLikePrice(product, runtime)
    && !runtime.local.product.noise.finds(product)
    && !runtime.local.merchant.storeSuffix.finds(cleanMerchant(product, runtime))
    ? product
    : ""
}

function cleanProduct(source: string, runtime: PickupRuntime): string {
  let value = normalizePickupText(source)
  const priceColumn = firstMatch(runtime.local.product.priceColumnStart, value)
  if (priceColumn) value = value.slice(0, priceColumn.index).trim()
  value = runtime.local.product.quantitySuffix.replaceFirst(value, "").trim()
  return runtime.local.product.artPrefix.replaceFirst(value, "").trim()
}

function guessProduct(
  blocks: readonly PickupOcrBlock[],
  spec: PickupPattern,
  skip: PickupPattern,
  tail: PickupPattern,
  claimed: ReadonlySet<number>,
): string {
  for (let index = 0; index < blocks.length; index += 1) {
    if (claimed.has(index) || !spec.finds(blocks[index].text)) continue
    let previous = index - 1
    while (previous >= 0 && (claimed.has(previous) || skip.finds(blocks[previous].text))) {
      previous -= 1
    }
    if (previous < 0) continue
    const candidate = tail.replaceFirst(blocks[previous].text, "").trim()
    const length = [...candidate].length
    if (length >= 2 && length <= 30) return candidate
  }
  return ""
}

function quantityAnchoredProducts(
  blocks: readonly PickupOcrBlock[],
  selected: readonly CodeCandidate[],
  claimed: ReadonlySet<number>,
  runtime: PickupRuntime,
): string[] {
  const products: string[] = []
  for (let index = 0; index < blocks.length; index += 1) {
    if (claimed.has(index) || !runtime.local.product.quantityOnly.matches(blocks[index].text)) continue
    const candidate = adjacentQuantityProduct(blocks, index, -1, selected, claimed, runtime)
      || adjacentQuantityProduct(blocks, index, 1, selected, claimed, runtime)
    if (candidate && !products.includes(candidate)) products.push(candidate)
  }
  return products
}

function adjacentQuantityProduct(
  blocks: readonly PickupOcrBlock[],
  quantityIndex: number,
  direction: -1 | 1,
  selected: readonly CodeCandidate[],
  claimed: ReadonlySet<number>,
  runtime: PickupRuntime,
): string {
  for (let offset = 1; offset <= 3; offset += 1) {
    const index = quantityIndex + direction * offset
    if (index < 0 || index >= blocks.length) break
    if (claimed.has(index)) continue
    let candidate = blocks[index].text
    if (!candidate || runtime.local.product.quantityOnly.matches(candidate)
        || runtime.postV2.specLine.finds(candidate)) continue
    const possibleCode = cleanCode(candidate, runtime)
    if (selected.some((item) => item.code.toUpperCase() === possibleCode.toUpperCase())) continue
    candidate = normalizedProduct(candidate, runtime)
    if (candidate) return candidate
  }
  return ""
}

function firstExtract(
  blocks: readonly PickupOcrBlock[],
  rules: readonly PickupFieldRule[],
): string {
  return firstFieldMatch(blocks, rules)?.value ?? ""
}

function firstFieldMatch(
  blocks: readonly PickupOcrBlock[],
  rules: readonly PickupFieldRule[],
): { value: string; index: number } | undefined {
  for (const [index, block] of blocks.entries()) {
    for (const rule of rules) {
      const value = rule.regex.extractAll(block.text, rule.groupIndex)[0]
      if (value) return { value, index }
    }
  }
}

function hasSpecStructure(text: string): boolean {
  return SPEC_SEPARATORS.some((separator) =>
    text.split(separator).filter((part) => part.trim()).length >= 3)
}

function roundBrackets(text: string): readonly [number, number] {
  let open = 0
  let close = 0
  for (const character of text) {
    if (character === "(" || character === "（") open += 1
    if (character === ")" || character === "）") close += 1
  }
  return [open, close]
}

function closesRoundBracket(text: string): boolean {
  const [open, close] = roundBrackets(text)
  return close > open
}

function opensRoundBracket(text: string): boolean {
  const [open, close] = roundBrackets(text)
  return open > close
}

function isSpecFragment(text: string): boolean {
  return text.length <= 12
    && ["杯", "冰", "糖", "ml", "ML"].some((word) => text.includes(word))
}

function looksLikePrice(source: string, runtime: PickupRuntime): boolean {
  const value = normalizePickupText(source)
  return runtime.local.product.price.matches(value)
    || runtime.local.product.price.matches(value.replace(/\s+/gu, ""))
}

function isStatusText(source: string, runtime: PickupRuntime): boolean {
  const value = normalizePickupText(source)
  return runtime.completionStatus.finds(value)
    || runtime.cancellationStatus.finds(value)
    || [...runtime.progressStatusWords, ...runtime.terminalStatusWords, ...runtime.postV2.stepWords]
      .some((word) => word && value.includes(word))
}

function isStepRow(runtime: PickupRuntime, line: string): boolean {
  let matches = 0
  for (const word of runtime.postV2.stepWords) {
    if (word && line.includes(word) && ++matches >= runtime.postV2.stepMinHits) return true
  }
  return false
}

export type MealCategory = "coffee" | "tea" | "catering"

export function inferBrandFromCode(
  code: string,
  product: string,
  text: string,
  runtime: PickupRuntime,
  strongOverrideOnly: boolean,
): PickupBrandRule | undefined {
  const category = classifyMealCategory(runtime, `${product}\n${text}`)
  for (const rule of runtime.codeBrandRules) {
    if (strongOverrideOnly && (!rule.requiredProduct || !rule.requiredText)) continue
    if (codeBrandRuleMatches(rule, code.toUpperCase(), product, text, category)) {
      return runtime.brandsById.get(rule.brandId)
    }
  }
  return undefined
}

function codeBrandRuleMatches(
  rule: PickupCodeBrandRule,
  code: string,
  product: string,
  text: string,
  category: string,
): boolean {
  return rule.code.matches(code)
    && (!rule.requiredCategory || rule.requiredCategory === category)
    && (!rule.requiredProduct || rule.requiredProduct.finds(product))
    && (!rule.requiredText || rule.requiredText.finds(text))
    && (!rule.forbiddenText || !rule.forbiddenText.finds(text))
}

function genericBrandNameForText(runtime: PickupRuntime, productName: string, extraText = ""): string {
  const category = classifyMealCategory(runtime, productName.trim() || extraText.trim())
  return runtime.genericNameByCategory[category] ?? runtime.genericBrandName
}

export function classifyMealCategory(
  runtime: PickupRuntime | { readonly unknownBrandDefaults?: unknown },
  text: string,
): MealCategory {
  const lower = text.trim().toLocaleLowerCase()
  const keywordsFor = "categoryKeywords" in runtime && runtime.categoryKeywords instanceof Map
    ? (category: "coffee" | "tea") => runtime.categoryKeywords.get(category) ?? []
    : (category: "coffee" | "tea") => {
        const unknown = "unknownBrandDefaults" in runtime
          ? runtime.unknownBrandDefaults
          : undefined
        const rawMap = unknown && typeof unknown === "object" && "categoryKeywords" in unknown
          ? (unknown as Record<string, unknown>).categoryKeywords
          : undefined
        const rawList = rawMap && typeof rawMap === "object"
          ? (rawMap as Record<string, unknown>)[category]
          : undefined
        return Array.isArray(rawList)
          ? rawList.filter((item): item is string => typeof item === "string" && Boolean(item.trim())).map((item) => item.trim())
          : []
      }
  for (const category of ["coffee", "tea"] as const) {
    for (const keyword of keywordsFor(category)) {
      if (lower.includes(keyword.toLocaleLowerCase())) return category
    }
  }
  return "catering"
}

function tallestIndex(blocks: readonly PickupOcrBlock[]): number {
  let result = -1
  let height = 0
  blocks.forEach((block, index) => {
    const current = Math.max(1, block.bottom - block.top)
    if (current > height) {
      result = index
      height = current
    }
  })
  return result
}

function firstMatch(pattern: PickupPattern, value: string): RegExpExecArray | null {
  return pattern.firstMatch(value)
}

function weight(runtime: PickupRuntime, key: string): number {
  return runtime.scoring.weights.get(key) ?? 0
}

function containsIgnoreCase(source: string, token: string): boolean {
  return source.toLocaleLowerCase().includes(token.toLocaleLowerCase())
}

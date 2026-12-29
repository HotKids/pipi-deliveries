import type { MealRules } from "./rules";
import { visionBoundingBoxToOcrBlock, type VisionBoundingBox } from "./ocr-geometry";
import {
  classifyMealCategory,
  cleanMerchant,
  cleanValidatedOnlineCode,
  contentBrand,
  extractLocalOrderFields,
  hasCancellationStatus,
  inferBrandFromCode,
  isFeikuaiOrderHeading,
  isValidUnlistedBrandName,
  unlistedMealBrand,
  normalizePickupDots,
  normalizePickupText,
  joinFeikuaiHeadings,
  parsePickupPage,
  numberedPhrase,
  phraseLabel,
  onlineBrand,
  onlineCategoryEvidence,
  parseLuckinDraft,
  parsePickupCredentials,
  redemptionIdentity,
  redemptionPage,
  repairSelectedCode,
  resolveOnlineTextBrand,
  ONLINE_MEAL_LINE_BREAK,
  stripOnlineImageFilenameLines,
  stripOnlineMealGreeting,
  trimOnlineMealField,
  uniqueMatchingBarcode,
} from "./pickup-parser";
import { recognizeMealTemperature, resolvePickupVisualStyle } from "./pickup-artwork";
import { mealOrderMetadata } from "./order-metadata";
import type { MealObservation, MealPayload } from "./records";

export function chineseParentheses(value: string): string {
  const characters = value.split("");
  const opens: number[] = [];
  for (const [index, character] of characters.entries()) {
    if (character === "(") opens.push(index);
    if (character !== ")" || opens.length === 0) continue;
    const open = opens.pop()!;
    if (/\p{Script=Han}/u.test(value.slice(open + 1, index))) {
      characters[open] = "（";
      characters[index] = "）";
    }
  }
  return characters.join("");
}

function productTitle(source: string): string {
  const value = normalizePickupDots(source);
  return chineseParentheses(/[®™]/u.test(value)
    ? value.replace(/(?<= )[®™] /gu, "").replace(/[®™]/gu, "").trim() : value);
}

function modelText(fields: Record<string, unknown>, key: string, limit = 512) {
  const field = fields[key];
  const value = typeof field === "string" ? trimOnlineMealField(field) : "";
  const allowsMultiline = ["brand", "brandContext", "merchantName", "productName", "productSpec"].includes(key);
  const forbiddenControl = allowsMultiline
    ? /[\u0000-\u0008\u000e-\u001b\u007f]/u
    : /[\u0000-\u001f\u007f]/u;
  return value.length <= limit && !forbiddenControl.test(value) ? value : "";
}

function onlineMetadata(fields: Record<string, unknown>): Pick<MealPayload, "waitTime" | "totalAmount" | "itemCount"> {
  const waitTime = modelText(fields, "waitTime", 128), totalAmount = modelText(fields, "totalAmount", 32);
  return { ...(waitTime ? { waitTime } : {}), ...(totalAmount ? { totalAmount } : {}),
    ...(typeof fields.itemCount === "number" ? { itemCount: fields.itemCount } : {}) };
}

function mealObservation(payload: MealPayload, rawRules: MealRules["raw"], product: string, evidenceText: string): MealObservation {
  const artwork = resolvePickupVisualStyle(rawRules, {
    brandId: payload.brandId, brandName: payload.brandName, merchantName: payload.merchantName,
    productName: product, evidenceText,
  });
  return { payload: artwork.drinkTemperature ? { ...payload, drinkTemperature: artwork.drinkTemperature } : payload, artwork };
}

type Candidate = { content: string; boundingBox: VisionBoundingBox };

function hasExplicitRedemptionCueWord(runtime: MealRules["parsed"], text: string): boolean {
  return runtime.explicitRedemptionCueWords.some(word => word.length > 0 && text.includes(word));
}

function resolveRedemptionBrand(
  runtime: MealRules["parsed"],
  model?: Record<string, unknown>,
  candidates?: readonly Candidate[],
) {
  const cleanField = (value: string) =>
    model ? stripOnlineImageFilenameLines(runtime, value) : normalizePickupText(value);
  const rawBrand = model ? cleanField(modelText(model, "brand", 256)) : "";
  const brandContext = model ? cleanField(modelText(model, "brandContext", 4096)) : "";
  const product = model ? cleanField(modelText(model, "productName")) : "";
  const merchant = model ? cleanField(modelText(model, "merchantName")) : "";
  const brandWithoutGreeting = model ? stripOnlineMealGreeting(runtime, rawBrand) : rawBrand;
  if (model) {
    const explicit = onlineBrand(runtime, brandWithoutGreeting, false);
    if (explicit) return explicit.redemption ? explicit : undefined;
  }
  const candidateLines = (candidates ?? []).map(item => cleanField(item.content)).filter(Boolean);
  const lines = [rawBrand, brandContext, merchant, product, ...candidateLines].filter(Boolean);
  if (!lines.length) return undefined;
  const identity = redemptionIdentity(runtime, lines.join("\n"));
  if (!identity?.redemption) return undefined;
  const stripped = model
    ? lines.map(line => stripOnlineMealGreeting(runtime, line)).filter(Boolean).join("\n")
    : lines.filter(line => !identity.redemption?.username?.matches(line.trim())).join("\n");
  const detected = contentBrand(runtime, stripped, false);
  if (detected) return detected.redemption ? detected : undefined;
  if (isValidUnlistedBrandName(runtime, brandWithoutGreeting)
      && !onlineBrand(runtime, brandWithoutGreeting, true)
      && !identity.keywords.some(keyword => stripped.includes(keyword))) {
    return undefined;
  }
  return identity;
}

function resolveOnlineBrand(
  runtime: MealRules["parsed"],
  fields: Record<string, unknown>,
  candidates?: readonly Candidate[],
) {
  const rawBrand = modelText(fields, "brand", 256);
  const brandContext = modelText(fields, "brandContext", 4096);
  const merchant = modelText(fields, "merchantName");
  const product = modelText(fields, "productName");
  const spec = modelText(fields, "productSpec");
  const code = modelText(fields, "pickupCode", 256);
  const strippedProduct = stripOnlineImageFilenameLines(runtime, stripOnlineMealGreeting(runtime, product));
  return resolveOnlineTextBrand(runtime, {
    brandName: rawBrand,
    brandContext,
    merchantName: merchant,
    productName: product,
    productSpec: spec,
    get candidateLines() {
      return (candidates ?? []).map(item => normalizePickupText(item.content)).filter(Boolean);
    },
    redemptionFallback: () => resolveRedemptionBrand(runtime, fields, candidates),
    codeFallback: code
      ? (contextText) => inferBrandFromCode(
          repairSelectedCode(code),
          strippedProduct,
          contextText,
          runtime,
          false,
        )
      : undefined,
  });
}

function hasRedemptionBrandCues(
  runtime: MealRules["parsed"],
  brand: ReturnType<typeof resolveRedemptionBrand>,
  model?: Record<string, unknown>,
  candidates?: readonly Candidate[],
): boolean {
  if (!brand?.redemption) return false;
  const fieldLines = model
    ? ["brand", "brandContext", "merchantName", "productName", "productSpec", "waitTime", "status"]
        .map(key => modelText(model, key, key === "brandContext" ? 4096 : 512))
        .filter(Boolean)
    : [];
  const candidateLines = (candidates ?? []).map(item => normalizePickupText(item.content)).filter(Boolean);
  const combined = [...fieldLines, ...candidateLines].join("\n");
  if (!combined) return false;
  return combined.includes(brand.redemption.pageStatus) || hasExplicitRedemptionCueWord(runtime, combined);
}

function mealEvidence(rules: MealRules, model?: Record<string, unknown>, candidates?: readonly Candidate[]) {
  const modelRedemptionBrand = resolveRedemptionBrand(rules.parsed, model, candidates);
  const brandCues = hasRedemptionBrandCues(rules.parsed, modelRedemptionBrand, model, candidates);
  const missingCode = Boolean(model && modelRedemptionBrand &&
    (!modelText(model, "pickupCode", 256).trim() || candidates?.length === 0));
  const onlineBrandHint = model ? resolveOnlineBrand(rules.parsed, model, candidates) : undefined;
  const onlineLuckin = onlineBrandHint?.id === "ruixing";
  const explicitRedemptionCues = brandCues || Boolean(candidates &&
    redemptionPage(rules.parsed, candidates.map(item => normalizePickupText(item.content)).join("\n")));
  const explicitRedemption = explicitRedemptionCues || missingCode;
  return { modelRedemptionBrand, onlineBrandHint, onlineLuckin, explicitRedemptionCues, explicitRedemption,
    requiresQr: explicitRedemption || onlineLuckin, onlineRequiresQr: brandCues || missingCode || onlineLuckin };
}

export function onlineMealRequiresQR(
  fields: Record<string, unknown>,
  rules: MealRules,
  candidates?: readonly Candidate[],
): boolean {
  return mealEvidence(rules, fields, candidates).onlineRequiresQr;
}

export function prepareOnlineMeal(fields: Record<string, unknown>, capturedAt: number, rules: MealRules) {
  const evidence = mealEvidence(rules, fields);
  const requiresQr = evidence.onlineRequiresQr;
  return { requiresQr, onlineLuckin: evidence.onlineLuckin, meal: requiresQr ? null : mealFromModel(fields, capturedAt, rules, undefined, evidence) };
}

export function mealFromModel(
  fields: Record<string, unknown>,
  capturedAt: number,
  rules: MealRules,
  candidates?: readonly Candidate[],
  evidence?: ReturnType<typeof mealEvidence>,
): MealObservation | null {
  const code = modelText(fields, "pickupCode", 256);
  if (!code) return null;
  const cleanField = (key: string, limit?: number) =>
    stripOnlineMealGreeting(rules.parsed, modelText(fields, key, limit));
  const name = cleanField("brand", 256);
  const brandContext = cleanField("brandContext", 4096);
  const merchant = cleanField("merchantName");
  const product = cleanField("productName");
  const spec = cleanField("productSpec");
  const brand = evidence ? evidence.onlineBrandHint : resolveOnlineBrand(rules.parsed, fields, candidates);
  const strippedProduct = stripOnlineImageFilenameLines(rules.parsed, product);
  const merchantName = chineseParentheses(cleanMerchant(merchant, rules.parsed));
  const common = {
    code, merchantName,
    productName: productTitle(product), createdAt: capturedAt, expiresAt: capturedAt + rules.parsed.ttlSeconds * 1000,
    ...onlineMetadata(fields),
  };
  const specEvidence = spec ? (strippedProduct ? `${strippedProduct}\n${spec}` : spec) : "";
  if (brand) {
    return mealObservation({ ...common, brandId: brand.id, brandName: brand.name }, rules.raw, strippedProduct, specEvidence);
  }
  const strippedBrand = stripOnlineImageFilenameLines(rules.parsed, name);
  const strippedSpec = stripOnlineImageFilenameLines(rules.parsed, spec);
  const preservedUnlisted = isValidUnlistedBrandName(rules.parsed, strippedBrand)
    ? (ONLINE_MEAL_LINE_BREAK.test(name) ? strippedBrand : name)
    : "";
  const onlineCat = classifyMealCategory(
    rules.parsed,
    onlineCategoryEvidence(rules.parsed, name, brandContext, product, spec),
  );
  const fallbackBrandName = rules.parsed.genericNameByCategory[onlineCat] ?? rules.parsed.genericBrandName;
  const useMerchant = !preservedUnlisted || chineseParentheses(preservedUnlisted) === merchantName;
  const prefix = useMerchant ? unlistedMealBrand(rules.parsed, merchantName) : "";
  const payload: MealPayload = {
    ...common, brandId: rules.parsed.genericBrandId,
    brandName: prefix || preservedUnlisted || fallbackBrandName,
  };
  const rawTemp = recognizeMealTemperature(
    (rules.raw as Record<string, unknown>).hotColdKeywords,
    strippedProduct,
    specEvidence,
  );
  const artwork = resolvePickupVisualStyle(rules.raw, {
    brandId: payload.brandId, brandName: payload.brandName, merchantName: payload.merchantName,
    productName: strippedProduct || strippedSpec,
    evidenceText: "",
    category: onlineCat,
    ...(rawTemp ? { drinkTemperature: rawTemp } : {}),
  });
  return {
    payload: artwork.drinkTemperature ? { ...payload, drinkTemperature: artwork.drinkTemperature } : payload,
    artwork,
  };
}

async function scanMealQRs(image: UIImage): Promise<string[]> {
  const { readMealQRs } = await import("./qr");
  return readMealQRs(image);
}

function readNativeMealQR(image: UIImage): Promise<string | null> {
  return QRCode.parseImage(image).catch(() => null);
}

/**
 * The native reader returns one symbol. R43 (exactly one distinct valid Luckin QR on the screen makes a card)
 * counts it together with every symbol jsQR decodes, so a second QR that only jsQR reads still counts.
 * Values are distinct after trimming; the native value keeps its original text.
 */
async function nativeAndDecodedMealQRs(image: UIImage, native: string): Promise<string[]> {
  const seen = new Set([native.trim()]);
  const others = (await scanMealQRs(image)).filter(value => {
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed)) return false;
    seen.add(trimmed);
    return true;
  });
  return [native, ...others];
}

export async function readLuckinPickupQR(image: UIImage, rules: MealRules): Promise<string | undefined> {
  const raw = await readNativeMealQR(image);
  const luckin = rules.parsed.brandsById.get("ruixing");
  if (!raw || !luckin?.qrPattern?.matches(raw.trim())) return undefined;
  if (!uniqueMatchingBarcode(luckin, await nativeAndDecodedMealQRs(image, raw))) return undefined;
  return raw;
}

export async function readMealBarcodes(image: UIImage, rules: MealRules): Promise<string[]> {
  const value = await readNativeMealQR(image);
  if (!value) return [];
  return rules.parsed.brandsById.get("ruixing")?.qrPattern?.matches(value.trim())
    ? nativeAndDecodedMealQRs(image, value)
    : [value];
}

type ReadMealText = (image: UIImage, languages: string[]) => Promise<readonly Candidate[]>;

async function verifyLocalMeal(image: UIImage, rows: readonly Candidate[], meal: MealPayload,
  rules: MealRules, read: ReadMealText): Promise<{ code: string } | { merchantName: string } | undefined> {
  const { code, brandId } = meal;
  if (!code) return;
  if (brandId === "hunguozhi" && /^TO\d{2}$/u.test(code)) {
    // TO is a valid prefix. Only a second reading of the same box can establish a leading zero.
    const codes = rows.filter(row => row.content.trim() === code);
    if (codes.length !== 1) return;
    const box = codes[0].boundingBox;
    const labels = rows.filter(row => row.content.trim() === "取单号");
    if (labels.length !== 1) return;
    const label = labels[0].boundingBox;
    const gap = box.y - (label.y + label.height);
    if (gap < 0 || gap > box.height || label.x >= box.x + box.width || label.x + label.width <= box.x) return;
    const matches = (await read(image, ["en"])).filter(row => /^T[O0]\d{2}$/u.test(row.content.trim()));
    if (matches.length !== 1) return;
    const { content, boundingBox: other } = matches[0];
    const centered = Math.abs(box.x + box.width / 2 - other.x - other.width / 2) < Math.min(box.width, other.width) / 2
      && Math.abs(box.y + box.height / 2 - other.y - other.height / 2) < Math.min(box.height, other.height) / 2;
    if (centered && content.trim() === "T0" + code.slice(2)) return { code: content.trim() };
  }
  if (brandId !== "xingbake" || meal.merchantName || typeof image.croppedTo !== "function") return;
  const labels = rows.filter(row => phraseLabel.test(row.content.replace(/\s+/gu, "")));
  const ordered = rows.map(row => visionBoundingBoxToOcrBlock(row.content, row.boundingBox, image.width, image.height))
    .sort((a, b) => a.top - b.top || a.left - b.left);
  joinFeikuaiHeadings(ordered, rules.parsed);
  const headings = ordered.filter(row => isFeikuaiOrderHeading(row.text));
  if (labels.length !== 1 || headings.length !== 1) return;
  const top = ({ boundingBox: b }: Candidate) => (1 - b.y - b.height) * image.height;
  const y = Math.max(0, Math.floor(top(labels[0])));
  const height = Math.ceil(headings[0].top) - y;
  if (!(height > 0 && height < image.height)) return;
  let crop: UIImage | null;
  try {
    crop = image.croppedTo({ x: 0, y, width: image.width, height });
  } catch {
    return;
  }
  if (!crop) return;
  const section = await read(crop, ["zh-Hans", "en"]);
  const phrases = section.map(row => numberedPhrase(row.content.replace(/\s+/gu, "").replace(phraseLabel, ""),
    rules.parsed)).filter(Boolean);
  if (phrases.length !== 1 || phrases[0] !== code) return;
  const stores = section.filter(row => /星巴克.*店/u.test(row.content));
  if (stores.length !== 1) return;
  const blocks = stores.map(row => visionBoundingBoxToOcrBlock(row.content, row.boundingBox, crop.width, crop.height));
  const { merchantName } = extractLocalOrderFields({ blocks, screenWidth: crop.width, recognizedAtMs: meal.createdAt },
    rules.parsed);
  if (merchantName) return { merchantName: chineseParentheses(merchantName) };
}

export async function recognizeMealImage(image: UIImage, candidates: readonly Candidate[], capturedAt: number,
  rules: MealRules, model?: Record<string, unknown>, verifiedQR?: string | readonly string[], readAgain?: ReadMealText) {
  const width = image.width * image.scale, height = image.height * image.scale;
  const evidence = mealEvidence(rules, model, candidates);
  const { explicitRedemption, requiresQr } = evidence;
  if (!verifiedQR && model && !requiresQr && modelText(model, "pickupCode", 256)) {
    return recognizeMealText(candidates, width, height, capturedAt, [], rules, model, evidence);
  }
  const qrPayloads = typeof verifiedQR === "string" ? [verifiedQR]
    : verifiedQR ?? (explicitRedemption ? await scanMealQRs(image) : await readMealBarcodes(image, rules));
  const result = recognizeMealText(candidates, width, height, capturedAt, qrPayloads, rules, model, evidence);
  if (readAgain && !model && result.meals.length === 1) {
    const [meal] = result.meals;
    const verified = await verifyLocalMeal(image, candidates, meal.payload, rules, readAgain);
    if (verified) return { ...result, meals: [{ ...meal, payload: { ...meal.payload, ...verified } }] };
  }
  return result;
}

function compareText(text = "") {
  return normalizePickupText(text.normalize("NFKC")).replace(/[\s®™]/gu, "").toLowerCase();
}

function checkMealFields(online: MealObservation, local: ReturnType<typeof parsePickupCredentials>,
  lines: string[], fields: Record<string, unknown>, rules: MealRules): MealObservation {
  const original = online.payload;
  const item = local[0];
  if (local.length !== 1 || !item.code || compareText(item.code) !== compareText(original.code)) return online;
  const runtime = rules.parsed;
  const visible = lines.join("\n");
  const rows = lines.map(compareText);
  const seen = (value: string) => !!value && rows.some(row => row.includes(compareText(value)));
  const strong = contentBrand(runtime, visible, false);
  const named = runtime.brandsById.get(original.brandId);
  const rawBrand = modelText(fields, "brand");
  if (named?.requireQrCode || named?.redemption) return online;
  let brand = named;
  // A model label alone cannot displace matching local evidence. Keep visible and unlisted names.
  if (!seen(rawBrand) && (named || !rawBrand)) {
    if (strong?.id === item.brandId) brand = strong;
    else if (!strong && (!named || rawBrand)) {
      // Reject weak keyword matches unless the order independently passes the complete code rule.
      const inferred = inferBrandFromCode(item.code, item.productName, visible, runtime, false);
      if (inferred?.id === item.brandId) brand = inferred;
    }
  }
  if (brand?.requireQrCode || brand?.redemption) return online;
  let merchant = original.merchantName ?? "";
  const store = item.merchantName;
  if (store && seen(store) && (!seen(merchant) ||
      (brand && compareText(store) === compareText(brand.name + merchant)) ||
      (brand && compareText(merchant) === compareText(brand.name + "(" + store + ")")))) merchant = store;
  let product = original.productName ?? "";
  const longerTitle = !!product && compareText(item.productName).startsWith(compareText(product)) &&
    /^[·(\-]/u.test(compareText(item.productName).slice(compareText(product).length));
  const priced = rows.some(row => row.includes(compareText(item.productName)) && /[¥￥]\d/u.test(row));
  const titleRow = rows.indexOf(compareText(item.productName));
  const key = compareText(product);
  const hasPriceBelow = (index: number) => /^(?:¥\d+(?:\.\d+)?)+$/u.test(rows[index + 1] ?? "");
  // The first priced item owns the title. The model may copy a specification without its quantity.
  const splitTitle = titleRow >= 0 && !!key && hasPriceBelow(titleRow);
  const specification = splitTitle && rows.slice(titleRow + 2, titleRow + 6).some(line => {
    const spec = line.replace(/[x×]\d+$/u, "");
    return spec.includes("/") && (line !== spec || runtime.postV2.specLine.finds(spec)) &&
      (spec === key || line === key || spec.startsWith(key + "/"));
  });
  const otherRow = rows.indexOf(key);
  const laterItem = splitTitle && otherRow > titleRow + 1 && hasPriceBelow(otherRow);
  const component = titleRow >= 0 && item.productName.includes("套") && !!product &&
    rows.slice(titleRow + 1, titleRow + 4).some(row => /^\d+[x×]/u.test(row) && row.includes(compareText(product)));
  if (item.productName && seen(item.productName) &&
      (!seen(product) || longerTitle || component || specification || laterItem ||
        (priced && !rows.some(row => row.includes(compareText(product)) && /[¥￥]\d/u.test(row))))) {
    product = item.productName;
  }
  if (brand === named && merchant === original.merchantName && product === original.productName) return online;
  const { drinkTemperature: _, ...payload } = original;
  return mealObservation({ ...payload, ...(brand ? { brandId: brand.id, brandName: brand.name } : {}),
    merchantName: merchant, productName: productTitle(product) }, rules.raw, product,
    [product, modelText(fields, "productSpec")].filter(Boolean).join("\n"));
}

export function recognizeMealText(
  candidates: readonly Candidate[], width: number, height: number, capturedAt: number,
  qrPayloads: readonly string[], rules: MealRules, model?: Record<string, unknown>,
  evidence = mealEvidence(rules, model, candidates),
): { meals: MealObservation[]; draft?: MealObservation; pendingCode?: string } {
  const { modelRedemptionBrand, onlineBrandHint, onlineLuckin, explicitRedemptionCues, requiresQr } = evidence;
  const online = model && !requiresQr ? mealFromModel(model, capturedAt, rules, candidates, evidence) : null;
  if (online && !candidates.length) return { meals: [online] };
  const source = candidates.map(({ content, boundingBox }) =>
    visionBoundingBoxToOcrBlock(content, boundingBox, width, height));
  const input = { blocks: source, screenWidth: width, recognizedAtMs: capturedAt, rawBarcodes: qrPayloads };
  const { blocks, credentials: parsed } = parsePickupPage(input, rules.parsed);
  if (online && model) return { meals: [checkMealFields(online, parsed, blocks.map(b => b.text), model, rules)] };
  const evidenceText = blocks.map(block => block.text).join("\n");
  const beverageText = evidenceText.replace(/^[（(] *热[员卖销] *[）)]$/gmu, "");
  function observation(result: ReturnType<typeof parsePickupCredentials>[number], metadata: boolean): MealObservation {
    const verifiedOnlineQR = (result.brandId === "chayanyuese" || result.brandId === "ruixing") && result.qrPayload
      ? model : undefined;
    const onlineProduct = verifiedOnlineQR
      ? stripOnlineMealGreeting(rules.parsed, modelText(verifiedOnlineQR, "productName")) : "";
    const merchantFields = verifiedOnlineQR ?? (onlineLuckin && !result.merchantName ? model : undefined);
    const onlineMerchant = merchantFields
      ? stripOnlineMealGreeting(rules.parsed, modelText(merchantFields, "merchantName")) : "";
    const payload: MealPayload = {
      brandId: result.brandId, brandName: result.brandName, code: result.code,
      merchantName: chineseParentheses(onlineMerchant ? cleanMerchant(onlineMerchant, rules.parsed) : result.merchantName),
      productName: productTitle(onlineProduct || result.productName),
      createdAt: result.recognizedAtMs, expiresAt: result.expiresAtMs,
      ...(result.status ? { status: result.status } : {}),
      ...(result.qrPayload ? { qrPayload: result.qrPayload } : {}),
      ...(metadata ? mealOrderMetadata(rules.raw, blocks, result.waitTime)
        : result.waitTime ? { waitTime: result.waitTime } : {}),
      ...(verifiedOnlineQR ? onlineMetadata(verifiedOnlineQR) : {}),
    };
    // A Starbucks nickname can contain a drink preference unrelated to this order.
    const artworkEvidence = result.brandId === "xingbake"
      ? beverageText.split("\n").filter(line => !isFeikuaiOrderHeading(line)).join("\n") : beverageText;
    return mealObservation(payload, rules.raw, payload.productName ?? "", artworkEvidence);
  }
  const usableParsed = parsed.filter(value => {
    if (onlineLuckin) return value.brandId === "ruixing" && Boolean(value.qrPayload);
    return !explicitRedemptionCues || !rules.parsed.brandsById.get(value.brandId)?.redemption || Boolean(value.qrPayload);
  });
  if (usableParsed.length) {
    return { meals: usableParsed.map(value => observation(value, usableParsed.length === 1)) };
  }
  if (
    modelRedemptionBrand?.redemption &&
    evidence.explicitRedemption
  ) {
    const cancelled = blocks.some(row => rules.parsed.cancellationStatus.finds(row.text));
    const decoded = qrPayloads.filter(value => Boolean(value.trim()));
    if (!cancelled && new Set(decoded).size === 1) {
      const onlineProduct = model ? stripOnlineMealGreeting(rules.parsed, modelText(model, "productName")) : "";
      const onlineMerchant = model ? stripOnlineMealGreeting(rules.parsed, modelText(model, "merchantName")) : "";
      const onlineSpec = model ? stripOnlineMealGreeting(rules.parsed, modelText(model, "productSpec")) : "";
      const fallbackParsed = parsed[0];
      const payload: MealPayload = {
        brandId: modelRedemptionBrand.id,
        brandName: modelRedemptionBrand.name,
        code: "",
        merchantName: chineseParentheses(
          onlineMerchant ? cleanMerchant(onlineMerchant, rules.parsed) : (fallbackParsed?.merchantName ?? ""),
        ),
        productName: productTitle(onlineProduct || fallbackParsed?.productName || ""),
        createdAt: capturedAt,
        expiresAt: capturedAt + rules.parsed.ttlSeconds * 1000,
        status: "待核销",
        qrPayload: decoded[0],
        ...mealOrderMetadata(rules.raw, blocks, (model ? modelText(model, "waitTime", 128) : "") || fallbackParsed?.waitTime || ""),
        ...(model ? onlineMetadata(model) : {}),
      };
      return {
        meals: [mealObservation(payload, rules.raw, payload.productName ?? "", [evidenceText, onlineSpec].filter(Boolean).join("\n"))],
      };
    }
  }
  const draft = !model || onlineLuckin
    ? parseLuckinDraft(input, rules.parsed, onlineBrandHint,
      model && onlineLuckin ? modelText(model, "merchantName") : "",
      model && onlineLuckin ? modelText(model, "productName") : "")
    : undefined;
  if (model) {
    const luckinBrand = rules.parsed.brandsById.get("ruixing");
    const uniqueLuckinQr = uniqueMatchingBarcode(luckinBrand, qrPayloads);
    const localVisibleBrand = contentBrand(rules.parsed, evidenceText, false);
    const resolvedLuckin =
      (localVisibleBrand ? localVisibleBrand.id === "ruixing" : onlineLuckin)
        ? luckinBrand
        : (!localVisibleBrand && !onlineBrandHint && uniqueLuckinQr ? luckinBrand : undefined);
    const onlineCode = resolvedLuckin
      ? cleanValidatedOnlineCode(stripOnlineMealGreeting(rules.parsed, modelText(model, "pickupCode", 256)), rules.parsed)
      : "";
    if (resolvedLuckin && onlineCode && !hasCancellationStatus(blocks, rules.parsed)) {
      if (!uniqueLuckinQr) {
        if (!draft) return { meals: [] };
        return { meals: [], draft: observation(draft, true), ...(!qrPayloads.length ? { pendingCode: onlineCode } : {}) };
      }
      const localFields = draft ?? extractLocalOrderFields(input, rules.parsed);
      const onlineProduct = stripOnlineImageFilenameLines(
        rules.parsed,
        stripOnlineMealGreeting(rules.parsed, modelText(model, "productName")),
      );
      const onlineMerchant = stripOnlineImageFilenameLines(
        rules.parsed,
        stripOnlineMealGreeting(rules.parsed, modelText(model, "merchantName")),
      );
      const onlineSpec = stripOnlineImageFilenameLines(
        rules.parsed,
        stripOnlineMealGreeting(rules.parsed, modelText(model, "productSpec")),
      );
      const cleanedOnlineMerchant = onlineMerchant ? cleanMerchant(onlineMerchant, rules.parsed) : "";
      const payload: MealPayload = {
        brandId: resolvedLuckin.id,
        brandName: resolvedLuckin.name,
        code: onlineCode,
        merchantName: chineseParentheses(cleanedOnlineMerchant || localFields.merchantName),
        productName: productTitle(onlineProduct || localFields.productName),
        createdAt: capturedAt,
        expiresAt: capturedAt + rules.parsed.ttlSeconds * 1000,
        ...(localFields.status ? { status: localFields.status } : {}),
        qrPayload: uniqueLuckinQr,
        ...mealOrderMetadata(rules.raw, blocks, modelText(model, "waitTime", 128) || localFields.waitTime),
        ...onlineMetadata(model),
      };
      return {
        meals: [mealObservation(payload, rules.raw, payload.productName ?? "", [evidenceText, onlineSpec].filter(Boolean).join("\n"))],
      };
    }
  }
  return { meals: [], ...(draft ? { draft: observation(draft, true) } : {}) };
}

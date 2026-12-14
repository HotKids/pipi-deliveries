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
  isValidUnlistedBrandName,
  unlistedMealBrand,
  normalizePickupText,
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
import { readMealQRs } from "./qr";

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

function productTitle(value: string): string {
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
  const artwork = resolvePickupVisualStyle(rawRules, { brandId: payload.brandId, productName: product, evidenceText });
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
  const candidateLines = (candidates ?? []).map(item => normalizePickupText(item.content)).filter(Boolean);
  return resolveOnlineTextBrand(runtime, {
    brandName: rawBrand,
    brandContext,
    merchantName: merchant,
    productName: product,
    productSpec: spec,
    candidateLines,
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
  model?: Record<string, unknown>,
  candidates?: readonly Candidate[],
): boolean {
  const brand = resolveRedemptionBrand(runtime, model, candidates);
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

export function onlineMealRequiresQR(
  fields: Record<string, unknown>,
  rules: MealRules,
  candidates?: readonly Candidate[],
): boolean {
  if (hasRedemptionBrandCues(rules.parsed, fields, candidates)) {
    return true;
  }
  const redemptionBrand = resolveRedemptionBrand(rules.parsed, fields, candidates);
  if (
    redemptionBrand &&
    (!modelText(fields, "pickupCode", 256).trim() || (candidates !== undefined && candidates.length === 0))
  ) {
    return true;
  }
  const brand = resolveOnlineBrand(rules.parsed, fields, candidates);
  return brand?.id === "ruixing";
}

export function mealFromModel(
  fields: Record<string, unknown>,
  capturedAt: number,
  rules: MealRules,
  candidates?: readonly Candidate[],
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
  const brand = resolveOnlineBrand(rules.parsed, fields, candidates);
  const strippedBrand = stripOnlineImageFilenameLines(rules.parsed, name);
  const strippedProduct = stripOnlineImageFilenameLines(rules.parsed, product);
  const strippedSpec = stripOnlineImageFilenameLines(rules.parsed, spec);
  const preservedUnlisted = isValidUnlistedBrandName(rules.parsed, strippedBrand)
    ? (ONLINE_MEAL_LINE_BREAK.test(name) ? strippedBrand : name)
    : "";
  const onlineCat = classifyMealCategory(
    rules.parsed,
    onlineCategoryEvidence(rules.parsed, name, brandContext, product, spec),
  );
  const fallbackBrandName = rules.parsed.genericNameByCategory[onlineCat] ?? rules.parsed.genericBrandName;
  const merchantName = chineseParentheses(cleanMerchant(merchant, rules.parsed));
  const useMerchant = !brand && (!preservedUnlisted || chineseParentheses(preservedUnlisted) === merchantName);
  const prefix = useMerchant ? unlistedMealBrand(rules.parsed, merchantName) : "";
  const payload: MealPayload = {
    brandId: brand?.id ?? rules.parsed.genericBrandId,
    brandName: brand?.name ?? (prefix || preservedUnlisted || fallbackBrandName),
    code, merchantName,
    productName: productTitle(product), createdAt: capturedAt, expiresAt: capturedAt + rules.parsed.ttlSeconds * 1000,
    ...onlineMetadata(fields),
  };
  const specEvidence = spec ? (strippedProduct ? `${strippedProduct}\n${spec}` : spec) : "";
  if (brand) {
    return mealObservation(payload, rules.raw, strippedProduct, specEvidence);
  }
  const rawTemp = recognizeMealTemperature(
    (rules.raw as Record<string, unknown>).hotColdKeywords,
    strippedProduct,
    specEvidence,
  );
  const artwork = resolvePickupVisualStyle(rules.raw, {
    brandId: payload.brandId,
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

function readNativeMealQR(image: UIImage): Promise<string | null> {
  return QRCode.parseImage(image).catch(() => null);
}

/**
 * The native reader returns one symbol. R43 (exactly one distinct valid Luckin QR on the screen makes a card)
 * counts it together with every symbol jsQR decodes, so a second QR that only jsQR reads still counts.
 * Values are distinct after trimming; the native value keeps its original text.
 */
function nativeAndDecodedMealQRs(image: UIImage, native: string): string[] {
  const seen = new Set([native.trim()]);
  const others = readMealQRs(image).filter(value => {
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
  if (!uniqueMatchingBarcode(luckin, nativeAndDecodedMealQRs(image, raw))) return undefined;
  return raw;
}

export async function recognizeMealImage(image: UIImage, candidates: readonly Candidate[], capturedAt: number,
  rules: MealRules, model?: Record<string, unknown>, verifiedQR?: string) {
  const width = image.width * image.scale, height = image.height * image.scale;
  const joined = candidates.map(item => normalizePickupText(item.content)).join("\n");
  const tea = redemptionPage(rules.parsed, joined);
  const redemptionBrand = resolveRedemptionBrand(rules.parsed, model, candidates);
  const explicitRedemption = Boolean(
    tea ||
    hasRedemptionBrandCues(rules.parsed, model, candidates) ||
    (model && redemptionBrand && (!modelText(model, "pickupCode", 256).trim() || candidates.length === 0)),
  );
  if (!verifiedQR && model && !explicitRedemption && !onlineMealRequiresQR(model, rules, candidates) && modelText(model, "pickupCode", 256)) {
    return recognizeMealText(candidates, width, height, capturedAt, [], rules, model);
  }
  const qrPayloads = verifiedQR ? [verifiedQR] : explicitRedemption
    ? readMealQRs(image)
    : await readNativeMealQR(image).then(value => {
        if (!value) return [];
        return rules.parsed.brandsById.get("ruixing")?.qrPattern?.matches(value.trim())
          ? nativeAndDecodedMealQRs(image, value)
          : [value];
      });
  return recognizeMealText(candidates, width, height, capturedAt, qrPayloads, rules, model);
}

export function recognizeMealText(
  candidates: readonly Candidate[], width: number, height: number, capturedAt: number,
  qrPayloads: readonly string[], rules: MealRules, model?: Record<string, unknown>,
): { meals: MealObservation[]; draft?: MealObservation } {
  const joined = candidates.map(item => normalizePickupText(item.content)).join("\n");
  const onlineBrandHint = model ? resolveOnlineBrand(rules.parsed, model, candidates) : undefined;
  const onlineLuckin = onlineBrandHint?.id === "ruixing";
  const explicitRedemptionCues = Boolean(
    redemptionPage(rules.parsed, joined) ||
    hasRedemptionBrandCues(rules.parsed, model, candidates),
  );
  const requiresQr = Boolean(
    explicitRedemptionCues ||
    (model && onlineMealRequiresQR(model, rules, candidates)),
  );
  if (model && !requiresQr) {
    const fromModel = mealFromModel(model, capturedAt, rules, candidates);
    if (fromModel) return { meals: [fromModel] };
  }
  const blocks = candidates.map(candidate => visionBoundingBoxToOcrBlock(candidate.content, candidate.boundingBox, width, height));
  const input = { blocks, screenWidth: width, recognizedAtMs: capturedAt, rawBarcodes: qrPayloads };
  const parsed = parsePickupCredentials(input, rules.parsed);
  const evidenceText = blocks.map(block => block.text).join("\n");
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
    return mealObservation(payload, rules.raw, payload.productName ?? "", evidenceText);
  }
  const usableParsed = parsed.filter(value => {
    if (onlineLuckin) return value.brandId === "ruixing" && Boolean(value.qrPayload);
    return !explicitRedemptionCues || !rules.parsed.brandsById.get(value.brandId)?.redemption || Boolean(value.qrPayload);
  });
  if (usableParsed.length) {
    return { meals: usableParsed.map(value => observation(value, usableParsed.length === 1)) };
  }
  const modelRedemptionBrand = resolveRedemptionBrand(rules.parsed, model, candidates);
  if (
    modelRedemptionBrand?.redemption &&
    (explicitRedemptionCues || (model && (!modelText(model, "pickupCode", 256).trim() || candidates.length === 0)))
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
    if (resolvedLuckin && onlineCode && uniqueLuckinQr && !hasCancellationStatus(blocks, rules.parsed)) {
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

import { recordProviderUsage, type RecognitionDetails } from "../diagnostic-recognition";
import { asPlainObject, isPlainObject } from "../value-guards";
import {
  COMPACT_EXAMPLES, IMAGE_EFFORTS, PICKUP_AMOUNT_PATTERN, PICKUP_FORMAT,
  CAPTURE_INSTRUCTION, FIVE_FAMILIES, SEVEN_FAMILIES, IMAGE_INSTRUCTION, MERCHANT_EXAMPLES, MERCHANT_NAME_INSTRUCTION, MERCHANT_RULE,
  PICKUP_BRAND_CONTEXT_INSTRUCTION, SCHEMA_EXAMPLES, SCHEMA_HINT,
} from "../meal/merchant-brand.generated";
import type { RecognitionConfig, Protocol } from "./settings";

const FAMILIES = {
  pickup: ["brand", "brandContext", "pickupCode", "productName", "merchantName", "productSpec", "waitTime", "itemCount", "totalAmount"],
  express: ["waybill", "pickupCode", "pickupLocation", "parcelCodeText"],
  movie: ["showName", "showDate", "showStartTime", "showEndTime", "showAddress", "hallName",
    "seatInfo", "ticketCount", "ticketCode", "reservationNo", "price", "ticketStatus"],
  train: ["dateRaw", "trainNo", "depStation", "arrStation", "seat"],
  flight: ["dateRaw", "flightNo"], takeout: ["pageText"], taxi: ["pageText"],
} as const;
type Family = keyof typeof FAMILIES;
const OPTIONAL = { pickup: ["brandContext", "productSpec", "waitTime", "itemCount", "totalAmount"], express: ["pickupLocation", "parcelCodeText"],
  movie: [], train: [], flight: [], takeout: [], taxi: [] };
const REQUIRED = { pickup: [], express: [], movie: ["showName"],
  train: ["dateRaw", "trainNo", "depStation", "arrStation"], flight: ["dateRaw", "flightNo"], takeout: ["pageText"], taxi: ["pageText"] } as const;
const SCHEMA_NAME = "pipi_credential";

function schemaObject(properties: Record<string, unknown>) {
  return { type: "object", properties, required: Object.keys(properties), additionalProperties: false };
}

// Reflect the client's existing limits in the provider schema without changing other providers' dialects.
const amountPattern = PICKUP_AMOUNT_PATTERN;
const amountFormat = new RegExp(amountPattern);
const maxCount = 2_147_483_647;
function fieldSchema(field: string, mandatory: readonly string[], strictPickup: boolean) {
  if (strictPickup) {
    const present = field === "itemCount"
      ? { type: "integer", minimum: 1, maximum: maxCount }
      : { type: "string", pattern: field === "totalAmount" ? amountPattern : "\\S" };
    return { anyOf: [present, { type: "null" }] };
  }
  if (field === "seatInfo") return { type: "array", items: { type: "string" } };
  if (field === "ticketCount" || field === "itemCount") return { type: ["integer", "null"] };
  return mandatory.includes(field) ? { type: "string" } : { type: ["string", "null"] };
}

function buildSchema(strictPickup: boolean) {
  return schemaObject(Object.fromEntries(Object.entries(FAMILIES).map(([name, values]) => {
    const mandatory = REQUIRED[name as Family];
    const properties = Object.fromEntries(values.map(field => [field,
      fieldSchema(field, mandatory, strictPickup && name === "pickup"),
    ]));
    return [name, { anyOf: [schemaObject(properties), { type: "null" }] }];
  })));
}
export const recognitionSchema = buildSchema(false);
const extractionSchema = buildSchema(true);

export function recognitionRequest(config: RecognitionConfig, prompt: string, image: string, lowThinking = true) {
  const structured = config.outputFormat === "json_schema";
  const compact = prompt.includes(COMPACT_EXAMPLES);
  const examples = compact ? COMPACT_EXAMPLES : SCHEMA_EXAMPLES;
  const rules = (structured ? prompt.replace(examples, SCHEMA_HINT) : prompt)
    .replace(FIVE_FAMILIES, SEVEN_FAMILIES).replace("五项全部为 null", "七项全部为 null")
    .replace("高铁票和航班的指定字段", "高铁票、航班、外卖和打车的指定字段");
  const suffix = compact ? CAPTURE_INSTRUCTION : CAPTURE_INSTRUCTION + "\n" + PICKUP_BRAND_CONTEXT_INSTRUCTION + " " + MERCHANT_NAME_INSTRUCTION
    + (rules.includes(MERCHANT_RULE) ? "\n" + MERCHANT_EXAMPLES : "");
  const effort = config.provider === "openai" && config.protocol === "responses" ? IMAGE_EFFORTS.get(config.model) : undefined;
  const instructions = IMAGE_INSTRUCTION + "\n\n" + rules + "\n\n" + suffix
    + (effort && !structured && !compact ? "\n" + PICKUP_FORMAT : "");
  const dataURL = "data:image/jpeg;base64," + image;
  const headers: Record<string, string> = { "Content-Type": "application/json", "Accept": "application/json" };
  let body: unknown;
  let path: string;
  if (config.protocol === "gemini") {
    path = "/models/" + config.model.replace(/^models\//u, "") + ":generateContent";
    headers["x-goog-api-key"] = config.apiKey;
    body = {
      systemInstruction: { parts: [{ text: instructions }] },
      contents: [{ role: "user", parts: [{ inlineData: { mimeType: "image/jpeg", data: image } }] }],
      generationConfig: { responseMimeType: "application/json",
        ...(structured ? { responseJsonSchema: recognitionSchema } : {}),
        ...(lowThinking ? { thinkingConfig: { thinkingLevel: "low" } } : {}) },
    };
  } else {
    headers["Authorization"] = "Bearer " + config.apiKey;
    const schema = { name: SCHEMA_NAME, strict: true, schema: effort ? extractionSchema : recognitionSchema };
    if (config.protocol === "responses") {
      path = "/responses";
      body = {
        model: config.model, store: false, instructions,
        ...(effort ? { reasoning: { effort } } : {}),
        input: [{ role: "user", content: [{ type: "input_image", image_url: dataURL }] }],
        text: { format: structured ? { type: "json_schema", ...schema } : { type: "json_object" } },
      };
    } else {
      path = "/chat/completions";
      body = {
        model: config.model,
        messages: [{ role: "system", content: instructions },
          { role: "user", content: [{ type: "image_url", image_url: { url: dataURL } }] }],
        response_format: structured ? { type: "json_schema", json_schema: schema } : { type: "json_object" },
      };
    }
  }
  return { url: config.baseUrl + path, headers, body: JSON.stringify(body), promptChars: instructions.length,
    effort: config.protocol === "gemini" && lowThinking ? "low" as const : effort };
}

type Field = (typeof FAMILIES)[Family][number];
type Rejection = "invalid_shape" | "malformed_json" | "duplicate_field" | "unexpected_field" |
  "missing_family" | "multiple_families" | "empty_pickup" |
  `${"missing" | "type" | "blank" | "format" | "masked"}_${Field}`;

export class RecognitionValidationError extends Error {
  readonly code = "invalid_response";
  constructor(readonly reason: Rejection) {
    super("Invalid online recognition outcome");
    this.name = "RecognitionValidationError";
  }
}

function invalid(reason: Rejection = "invalid_shape"): never { throw new RecognitionValidationError(reason); }

// JSON.parse validates syntax first. Tokenize only object keys to catch duplicate keys before using the result.
function strictJSON(text: string): unknown {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { invalid("malformed_json"); }
  const stack: (Set<string> | null)[] = [];
  let key = "";
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}\[\]:]/gsu)) {
    if (token === "{") stack.push(new Set());
    else if (token === "[") stack.push(null);
    else if (token === "}" || token === "]") stack.pop();
    else if (token === ":") {
      const seen = stack.at(-1);
      if (!seen) invalid();
      const name = JSON.parse(key) as string;
      if (seen.has(name)) invalid("duplicate_field");
      seen.add(name);
    } else key = token;
  }
  return parsed;
}

function object(value: unknown): Record<string, unknown> { return isPlainObject(value) ? value : invalid(); }
function list(value: unknown): unknown[] { return Array.isArray(value) ? value : invalid(); }
function string(value: unknown): string { return typeof value === "string" ? value : invalid(); }

export function providerRecognitionText(protocol: Protocol, body: string, metrics?: RecognitionDetails): string {
  const root = object(strictJSON(body));
  if (metrics) recordProviderUsage(metrics, root, protocol);
  if (protocol === "responses") {
    if (root.status !== "completed" || root.error != null) invalid();
    return list(root.output).map(object).filter(item => item.type === "message").flatMap(item => {
      if (item.role !== "assistant" || (item.status !== undefined && item.status !== "completed")) invalid();
      return list(item.content).map(object).map(part => part.type === "output_text" ? string(part.text) : invalid());
    }).join("");
  }
  if (protocol === "chat_completions") {
    const choices = list(root.choices);
    if (choices.length !== 1) invalid();
    const choice = object(choices[0]);
    const message = object(choice.message);
    if (choice.finish_reason !== "stop" || message.refusal != null || message.tool_calls != null) invalid();
    return string(message.content);
  }
  if (asPlainObject(root.promptFeedback)?.blockReason !== undefined) invalid();
  const candidates = list(root.candidates);
  if (candidates.length !== 1) invalid();
  const candidate = object(candidates[0]);
  if (candidate.finishReason !== "STOP") invalid();
  return list(object(candidate.content).parts).map(object).filter(part => part.thought !== true)
    .map(part => string(part.text)).join("");
}

export function parseRecognitionResult(text: string, diagnostics?: Pick<RecognitionDetails, "onlineFamily">): { family: Family; fields: Record<string, unknown> } | null {
  const result = object(strictJSON(text));
  if (!Object.hasOwn(result, "takeout") && !Object.hasOwn(result, "taxi")) {
    result.takeout = null;
    result.taxi = null;
  }
  const families = Object.keys(FAMILIES) as Family[];
  if (Object.keys(result).some(name => !Object.hasOwn(FAMILIES, name))) invalid("unexpected_field");
  if (!families.every(name => Object.hasOwn(result, name))) invalid("missing_family");
  const matching = families.filter(name => result[name] !== null);
  // Record only known keys, even when a field in the selected family fails validation.
  if (diagnostics) diagnostics.onlineFamily = matching.length > 1 ? "multiple" : matching[0] ?? "none";
  if (!matching.length) return null;
  if (matching.length !== 1) invalid("multiple_families");
  const family = matching[0], fields = object(result[family]);
  const known: readonly string[] = FAMILIES[family];
  const optional: readonly string[] = OPTIONAL[family];
  if (Object.keys(fields).some(key => !known.includes(key))) invalid("unexpected_field");
  // Only a schema constant may become a diagnostic field name.
  for (const key of FAMILIES[family]) {
    if (!Object.hasOwn(fields, key)) {
      if (!optional.includes(key)) invalid(`missing_${key}`);
      continue;
    }
    const value = fields[key];
    if (key === "seatInfo") {
      if (!Array.isArray(value) || value.some(item => typeof item !== "string" || !item.trim())) invalid("format_seatInfo");
    } else if (key === "itemCount" || key === "ticketCount") {
      if (value === null) continue;
      if (typeof value !== "number" || !Number.isInteger(value)) invalid(`type_${key}`);
      if (value > maxCount || value < (key === "itemCount" ? 1 : -2_147_483_648)) invalid(`format_${key}`);
    } else if (value !== null) {
      if (typeof value !== "string") invalid(`type_${key}`);
      if (!value.trim()) invalid(`blank_${key}`);
      if (key === "totalAmount" && !amountFormat.test(value)) invalid("format_totalAmount");
      if (["pickupCode", "waybill", "ticketCode", "reservationNo"].includes(key) && /[＊*]{2,}/u.test(value)) invalid(`masked_${key}`);
    }
  }
  for (const field of REQUIRED[family]) if (fields[field] === null) invalid(`missing_${field}`);
  if (family === "takeout" || family === "taxi") {
    const page = string(fields.pageText);
    if (page.length > 2048 || page.split("\n").length > 48) invalid("format_pageText");
  }
  if (family === "pickup" && ["brand", "productName", "merchantName", "pickupCode"].every(key => fields[key] === null)) invalid("empty_pickup");
  if (family === "express") {
    if (fields.waybill !== null && /^1[3-9]\d{9}$/u.test(string(fields.waybill).trim())) invalid("format_waybill");
    if (fields.waybill === null && (!fields.pickupCode || !fields.parcelCodeText)) invalid("missing_waybill");
    if (fields.parcelCodeText) {
      if (string(fields.parcelCodeText).length > 1024) invalid("format_parcelCodeText");
      if (!fields.pickupCode) invalid("missing_pickupCode");
      if (/^1[3-9]\d{9}$/.test(string(fields.pickupCode).replace(/\s+/g, ""))) invalid("format_pickupCode");
    }
  }
  if (family === "movie") {
    const seats = list(fields.seatInfo);
    if (seats.length === 0 && fields.showStartTime === null) invalid("missing_showStartTime");
    if (fields.ticketCount !== null && seats.length > 0 && fields.ticketCount !== seats.length) invalid("format_ticketCount");
  }
  if (family === "train" && !/^(?:[A-Z]\d{1,4}|[1-8]\d{3})$/iu.test(string(fields.trainNo).trim())) invalid("format_trainNo");
  if (family === "flight" && !/^[A-Za-z0-9][A-Za-z]{1,2}\d{3,4}$/u.test(string(fields.flightNo).trim())) invalid("format_flightNo");
  return { family, fields };
}

import type { ParcelHandoffRecord, PickupPlatform, StandaloneParcelPickup } from "../models";
import { resolveCarrierName, resolveParcelCodeCarrier } from "./carrier-query";
import { adjacentCarrierWaybills, parcelWaybillEvidence, type ParcelRow } from "./parcel-waybill-ocr";
import { formatListTime } from "./time-presentation";

export type RecognizedPickup = Readonly<{ code: string; locationName?: string; platform?: PickupPlatform; carrierCode?: string }>;
export type ParcelLookup = Readonly<{
  waybill: string;
  capturedAtMs: number;
  pickup?: RecognizedPickup;
}>;
type IndependentCode = (Omit<StandaloneParcelPickup, "id"> & { platform: PickupPlatform }) | Omit<ParcelHandoffRecord, "id">;

// Pipi's ExpressPackageDyn and ExpressOcrExtractor define the recognized code and place fields.
const CODE_PATTERN = /^(?:[A-Z0-9]{3,20}|[A-Z0-9]{1,12}(?:-[A-Z0-9]{1,12})+)$/;
const PLACE_CHARS = "[^，。,.!！?？:：;；【】\\[\\]「」\"“”]";
const STATION_ROW = new RegExp("^" + PLACE_CHARS + "{1,20}?驿站(?:\\s*" + PLACE_CHARS + "{1,30}店)?$");
const STORE_ROW = new RegExp("^" + PLACE_CHARS + "{2,30}(?:店|驿站|站点|快递柜)$");
const PICKUP_BRANDS: Record<PickupPlatform, string> = { cainiao: "菜鸟驿站", pinduoduo: "多多驿站", fengchao: "丰巢" };

export function pickupPlatformFromText(lines: readonly string[]): PickupPlatform | undefined {
  const brands = (Object.keys(PICKUP_BRANDS) as PickupPlatform[])
    .filter(platform => lines.some(line => line.includes(PICKUP_BRANDS[platform])));
  return brands.length === 1 ? brands[0] : undefined;
}

export function normalizeRecognizedPickupCode(value: string): string {
  const code = value.replace(/\s+/g, "").toUpperCase();
  return CODE_PATTERN.test(code) ? code : "";
}

function labeledCodes(lines: readonly string[], name: "取件码" | "寄件码"): Set<string> {
  const inline = new RegExp(name + "\\s*[：:]?\\s*(.+)$");
  const values = new Set<string>();
  lines.forEach((line, index) => {
    const cleaned = line.trim().replace(/^[：:| ]+|[：:| ]+$/g, "");
    const value = cleaned === name ? lines[index + 1] ?? "" : cleaned.match(inline)?.[1] ?? "";
    const code = normalizeRecognizedPickupCode(value.replace(/\s*复制\s*$/, ""));
    if (code) values.add(code);
  });
  return values;
}

function closestAbove(rows: readonly ParcelRow[], index: number): number {
  const row = rows[index]?.bounds;
  if (!row) return -1;
  let best = -1;
  let closest = -Infinity;
  for (const [i, candidate] of rows.entries()) {
    const box = candidate.bounds;
    if (!box || i === index || (box.top + box.bottom) / 2 >= row.top ||
        Math.min(box.right, row.right) <= Math.max(box.left, row.left) || box.bottom <= closest) continue;
    best = i;
    closest = box.bottom;
  }
  const box = rows[best]?.bounds;
  return box && row.top - box.bottom <= 2 * Math.max(row.bottom - row.top, box.bottom - box.top) ? best : -1;
}

function adjacentPickupCode(text: string, waybill: string): string {
  if (!/^[A-Za-z0-9]+(?:(?:\s*-\s*|\s+)[A-Za-z0-9]+)*$/.test(text)) return "";
  const compact = text.replace(/[\s-]/g, "");
  if (compact.length < 3 || compact.length > 12 || !/\d/.test(compact) ||
      compact.toUpperCase() === waybill.replace(/[^A-Za-z0-9]/g, "").toUpperCase() ||
      /^1[3-9]\d{9}$/.test(compact) ||
      /^(?:\d{4}\s*-\s*\d{1,2}\s*-\s*\d{1,2}|\d{1,2}\s*-\s*\d{1,2})$/.test(text)) return "";
  return normalizeRecognizedPickupCode(text);
}

// Keep doorstep templates and appointment grammar aligned with ParcelHandoffExtractor.
const DATE = "(?:今天|明天|(?:\\d{4}年)?\\d{1,2}月\\d{1,2}日|\\d{4}-\\d{1,2}-\\d{1,2})";
const WINDOW = new RegExp("(" + DATE + ")?\\s*(\\d{1,2})[:：](\\d{2})\\s*[–—~～至-]\\s*(" +
  DATE + ")?\\s*(\\d{1,2})[:：](\\d{2})");
const RETURN_SLOT = new RegExp("(" + WINDOW.source + ")" +
  "\\s*(?:[（(]\\s*\\d{1,2}月\\d{1,2}日\\s*[）)])?\\s*([\\u4e00-\\u9fff]{2,12}?)?\\s*上门取件(?!码)", "g");
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

function nearestCalendarYear(month: number, date: number, observedAtMs: number): number {
  const observed = observedAtMs + 8 * HOUR_MS;
  let year = new Date(observed).getUTCFullYear();
  let candidate = Date.UTC(year, month - 1, date);
  if (candidate < observed - 180 * DAY_MS) candidate = Date.UTC(++year, month - 1, date);
  else if (candidate > observed + 180 * DAY_MS) candidate = Date.UTC(--year, month - 1, date);
  return year;
}

function appointmentDate(value: string | undefined, capturedAtMs: number): string {
  if (!value) return "";
  const captureDay = formatListTime(new Date(capturedAtMs).toISOString()).slice(0, 10);
  if (value === "今天") return captureDay;
  if (value === "明天") return new Date(Date.parse(captureDay) + 24 * HOUR_MS).toISOString().slice(0, 10);
  const date = value.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/) ??
    value.match(/^(?:(\d{4})年)?(\d{1,2})月(\d{1,2})日$/);
  if (!date) return "";
  const year = date[1] ? Number(date[1]) : nearestCalendarYear(Number(date[2]), Number(date[3]), capturedAtMs);
  const day = [String(year), date[2].padStart(2, "0"), date[3].padStart(2, "0")].join("-");
  const ms = Date.parse(day);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === day ? day : "";
}

function recognizeHandoff(lines: readonly string[], capturedAtMs: number, waybill: string,
  carrierCode: string | undefined, returnWindows?: Set<string>):
  Omit<ParcelHandoffRecord, "id"> | null | undefined {
  const text = lines.join("\n");
  const pinduoduo = /换货详情|退货详情/.test(text) && text.includes("待快递员取件") && text.includes("请在快递员上门后出示");
  const cainiao = text.includes("菜鸟") && text.includes("待上门取件") && text.includes("寄件码");
  const neutral = lines.some(line => line.trim() === "寄件详情") && text.includes("待上门取件");
  if (!pinduoduo && !cainiao && !neutral && !returnWindows) return undefined;
  if ((pinduoduo || returnWindows) && cainiao) return null;
  const pickup = labeledCodes(lines, "取件码"), sending = labeledCodes(lines, "寄件码");
  const codes = new Set([...pickup, ...sending]);
  if (codes.size !== 1 || cainiao && !sending.size || (pinduoduo || returnWindows) && !pickup.size) return null;
  const windows = returnWindows ?? new Set(lines.filter((line) => line.includes("上门取件"))
    .map((line) => line.match(WINDOW)?.[0]).filter(Boolean));
  if (windows.size > 1) return null;
  const record: Omit<ParcelHandoffRecord, "id"> = {
    kind: "handoff", ...(cainiao ? { platform: "cainiao" } : pinduoduo ? { platform: "pinduoduo" } : {}),
    ...(waybill ? { waybill } : {}), ...(carrierCode ? { carrierCode } : {}), capturedAtMs, code: [...codes][0],
  };
  const range = [...windows][0]?.match(WINDOW);
  if (!range || Number(range[2]) > 23 || Number(range[3]) > 59 ||
      Number(range[5]) > 23 || Number(range[6]) > 59) return record;
  const from = range[2].padStart(2, "0") + ":" + range[3];
  const to = range[5].padStart(2, "0") + ":" + range[6];
  const first = appointmentDate(range[1], capturedAtMs);
  const last = range[4] ? appointmentDate(range[4], capturedAtMs) : first;
  const windowText = from + "–" + to;
  if (range[1] && !first || range[4] && !last) return record;
  if (!first || !last) return { ...record, windowText };
  const windowStartAtMs = Date.parse(first + "T" + from + ":00+08:00");
  let windowEndAtMs = Date.parse(last + "T" + to + ":00+08:00");
  if (windowEndAtMs < windowStartAtMs && !range[4]) windowEndAtMs += DAY_MS;
  if (windowEndAtMs < windowStartAtMs && range[4] && !/\d{4}/.test(range[4])) {
    const rolledDay = [String(Number(last.slice(0, 4)) + 1), last.slice(5)].join("-");
    const rolledMs = Date.parse(rolledDay + "T" + to + ":00+08:00");
    if (Number.isFinite(rolledMs)) windowEndAtMs = rolledMs;
  }
  return windowEndAtMs < windowStartAtMs ? { ...record, windowText } :
    { ...record, windowText, windowStartAtMs, windowEndAtMs };
}

export function recognizeParcelCodes(rows: readonly ParcelRow[], capturedAtMs: number, online?: ParcelLookup): {
  lookup?: ParcelLookup;
  independent?: IndependentCode;
} {
  const { waybill: localWaybill, candidateCount, carrierRow } = parcelWaybillEvidence(rows);
  const waybill = localWaybill || (!candidateCount && online?.waybill) || "";
  const onlinePickup = online?.waybill === waybill ? online.pickup : undefined;
  const lines = rows.map((row) => row.text);
  const carriers = new Set<string>();
  let returnWindows: Set<string> | undefined;
  const refund = ["退款详情", "商品待寄出", "快递员上门后出示"].every(marker =>
    lines.some(line => line.includes(marker)));
  if (refund || (lines.some(line => line.includes("退货详情")) && lines.some(line => line.includes("上门取件码")))) {
    // Vision may separate the code, time, carrier and action into independent rows.
    returnWindows = new Set();
    for (const slot of lines.join(" ").matchAll(RETURN_SLOT)) {
      returnWindows.add(slot[1].trim());
      const carrier = slot[8] && resolveCarrierName(slot[8]);
      if (carrier) carriers.add(carrier.standardCode);
    }
    for (const [i, line] of lines.entries()) lines[i] = line.replace(/^\s*上门取件码/, "取件码");
  }
  const handoffWaybills = new Set([localWaybill, online?.waybill].filter((value): value is string => !!value).map(value => value.toUpperCase()));
  for (const [i, line] of lines.entries()) {
    // Shipping attribution can wrap the carrier in brackets and append a service name after 承运.
    const operator = line.trim().match(/^(?:\[|［|【)?\s*(.+?)\s*承运/u)?.[1];
    const heading = line.trim().match(/^承运商\s*[：:]\s*(.+?)([A-Za-z0-9-]{6,}.*)?$/u);
    const name = operator ?? heading?.[1] ?? (waybill ? line.replace(waybill, "") : line);
    const carrier = name && resolveCarrierName(name.trim());
    if (!carrier) continue;
    carriers.add(carrier.standardCode);
    if (operator || heading) {
      const references = [rows[i + 1]];
      if (heading?.[2]) references.push({ ...rows[i], text: heading[2] });
      for (const row of references) {
        for (const value of adjacentCarrierWaybills(row)) handoffWaybills.add(value.toUpperCase());
      }
    }
  }
  const recognizedCarrier = (reference: string) => carriers.size > 1 ? undefined :
    resolveParcelCodeCarrier(carriers.values().next().value, reference)?.standardCode;
  const handoffWaybill = candidateCount < 2 && handoffWaybills.size === 1 ? [...handoffWaybills][0] : "";
  // Vision can read the courier instruction between the left label and the right code.
  const evidence = refund ? lines.filter(line => line.trim() !== "快递员上门后出示") : lines;
  const handoff = recognizeHandoff(evidence, capturedAtMs, handoffWaybill, recognizedCarrier(handoffWaybill), returnWindows);
  if (handoff) return { independent: handoff };
  if (handoff === null) return handoffWaybill ? { lookup: { waybill: handoffWaybill, capturedAtMs } } : {};

  const codes = labeledCodes(lines, "取件码");
  const carrierCode = recognizedCarrier(waybill);
  const stations = new Set(lines.map((line) => line.trim().replace(/\s+/g, " ")).filter((line) => STATION_ROW.test(line)));
  let locationName = stations.size === 1 ? [...stations][0] : undefined;
  let code = codes.size === 1 ? [...codes][0] : "";
  const platform = pickupPlatformFromText(lines);
  if (waybill) {
    if (!codes.size && carrierRow >= 0) {
      const codeRow = closestAbove(rows, carrierRow);
      code = adjacentPickupCode(rows[codeRow]?.text ?? "", waybill);
      if (code && !locationName) {
        const store = rows[closestAbove(rows, codeRow)]?.text ?? "";
        if (STORE_ROW.test(store)) locationName = store;
      }
    }
    if (!codes.size && !code && onlinePickup) code = onlinePickup.code;
    if (code && onlinePickup?.code === code) locationName ||= onlinePickup.locationName;
    return { lookup: { waybill, capturedAtMs, ...(code ? { pickup: { code, locationName,
      ...(platform ? { platform } : {}), ...(carrierCode ? { carrierCode } : {}) } } : {}) } };
  }

  if (candidateCount || !code || !platform) return {};
  return { independent: { kind: "pickup", platform, code, locationName, capturedAtMs, ...(carrierCode ? { carrierCode } : {}) } };
}

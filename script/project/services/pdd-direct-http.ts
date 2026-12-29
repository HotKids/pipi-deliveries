// Pure-Cookie direct HTTP fast path for PDD orders and parcel details.
// Refused or untrusted responses back off. Optional fields can arrive on different reads.
import { fetch, type AbortSignal } from "scripting";
import type { PddDetailCapture } from "./pdd-parcel-details";
import { pauseWhileActive, remainingTimeoutMs } from "./deadline";
import { cookieHeader, cookieValue, cookiesForURL, type PlatformSession } from "./platform-accounts";
import { objectList, pddParcelDetailPath, productTitle, uniqueDeliveryForecast,
  type PddTrace, type PlatformParcel } from "./platform-parcel-data";
import { pddProductImageURL } from "./product-image-url";
import { normalizeWaybill } from "./status";
import { cleanScalarText, firstCleanScalarText, isPlainObject, type JsonObject } from "./value-guards";

const PDD_ORIGIN = "https://mobile.yangkeduo.com";
const ORDERS_URL = `${PDD_ORIGIN}/orders.html`;
const ORDER_LIST_API = `${PDD_ORIGIN}/proxy/api/api/aristotle/order_list_v4`;
const MOBILE_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1";
const COOLDOWN_MS = 10 * 60_000;
const MAX_REFUSALS = 256;
const cooldownUntil = new Map<string, number>();

export function clearPddDirectCooldownForTest(): void {
  cooldownUntil.clear();
}

function isCooling(key: string, now: number): boolean {
  for (const [id, until] of cooldownUntil) {
    if (until <= now) cooldownUntil.delete(id);
  }
  return cooldownUntil.has(key);
}

function refuse(key: string, now: number): void {
  cooldownUntil.delete(key);
  if (cooldownUntil.size >= MAX_REFUSALS) cooldownUntil.delete(cooldownUntil.keys().next().value!);
  cooldownUntil.set(key, now + COOLDOWN_MS);
}

function extractBalancedObject(html: string, marker: RegExp): string {
  const match = html.match(marker);
  if (!match || match.index == null) return "";
  const start = match.index + match[0].length;
  const open = html.indexOf("{", start);
  if (open < 0) return "";
  const gap = html.slice(start, open);
  if (/null|;/.test(gap)) return "";
  let depth = 0;
  let inString = false;
  for (let i = open; i < html.length; i++) {
    const ch = html[i];
    if (inString) {
      if (ch === "\\") i++;
      else if (ch === "\"") inString = false;
    } else if (ch === "\"") {
      inString = true;
    } else if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) return html.slice(open, i + 1);
    }
  }
  return "";
}

export function extractWindowRawData(html: string): Record<string, unknown> | null {
  if (!html || html.length > 2 * 1024 * 1024) return null;
  const raw = extractBalancedObject(html, /window\.rawData\s*=/);
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      return isPlainObject(parsed) ? parsed : null;
    } catch { return null; }
  }
  const next = extractBalancedObject(html, /id=["']__NEXT_DATA__["'][^>]*>/);
  if (!next) return null;
  try {
    const parsed = JSON.parse(next) as { props?: { pageProps?: { initialState?: unknown } } };
    const state = parsed?.props?.pageProps?.initialState;
    return isPlainObject(state) ? state : null;
  } catch { return null; }
}

function pddOrderHeaders(session: PlatformSession, referer: string) {
  if (session.credentials.kind !== "web") return null;
  const cookies = cookiesForURL(session.credentials.cookies, PDD_ORIGIN);
  const uid = cookieValue(cookies, "pdd_user_id");
  const token = cookieValue(cookies, "PDDAccessToken");
  if (!uid || !token) return null;
  return {
    uid,
    token,
    headers: {
      "User-Agent": MOBILE_UA,
      Referer: referer,
      Origin: PDD_ORIGIN,
      Cookie: cookieHeader(cookies),
      AccessToken: token,
    },
  };
}

export function sanitizePddTraces(value: unknown): PddTrace[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: PddTrace[] = [];
  for (const item of objectList(value).slice(0, 100)) {
    const time = cleanScalarText(item.time);
    const info = cleanScalarText(item.info);
    const traceStatusTip = firstCleanScalarText(item, "traceStatusTip", "trace_status_tip");
    if (time && info) out.push({ time, info, ...(traceStatusTip ? { traceStatusTip } : {}) });
  }
  return out.length ? out : undefined;
}

export function pddOrdersFromRows(rows: JsonObject[]): PlatformParcel[] {
  const orders = new Map<string, PlatformParcel>();
  const conflicts = new Set<string>();
  for (const item of rows) {
    const waybill = normalizeWaybill(cleanScalarText(item.waybill));
    const id = cleanScalarText(item.orderId);
    const rawShippingId = cleanScalarText(item.shippingId);
    const shippingId = /^[1-9][0-9]{0,19}$/.test(rawShippingId) ? rawShippingId : "";
    if (!waybill || waybill.length < 6 || waybill === normalizeWaybill(id)) continue;
    const previous = orders.get(waybill);
    if (previous?.orderIds?.length && id && !previous.orderIds.includes(id)) conflicts.add(waybill);
    if (previous?.shippingId && shippingId && previous.shippingId !== shippingId) conflicts.add(waybill);
    const traces = sanitizePddTraces(item.traces);
    const bestTraces = traces && (!previous?.traces || traces.length >= previous.traces.length) ? traces : previous?.traces;
    const image = previous?.productImageURL || pddProductImageURL(item.image);
    orders.set(waybill, {
      source: "pinduoduo", waybill, orderIds: id ? [id] : previous?.orderIds,
      shippingId: shippingId || previous?.shippingId,
      title: productTitle(item.title) || previous?.title,
      ...(image ? { productImageURL: image } : {}),
      estimate: uniqueDeliveryForecast(Array.isArray(item.forecast) ? item.forecast : [item.forecast], Date.now()) || previous?.estimate,
      shippedAt: cleanScalarText(item.shippedAt) || previous?.shippedAt,
      ...(bestTraces ? { traces: bestTraces } : {}),
    });
  }
  return [...orders.values()].filter(({ waybill }) => !conflicts.has(waybill));
}

function directOrder(raw: JsonObject): JsonObject {
  const goods = objectList(raw.order_goods ?? raw.orderGoods);
  let title = "";
  let image = "";
  for (let i = goods.length - 1; i >= 0; i--) {
    const item = goods[i]!;
    const thumb = pddProductImageURL(item.thumb_url ?? item.thumbUrl);
    if (!image && thumb) image = thumb;
    if (!title) {
      title = productTitle(item.goods_name ?? item.goodsName) || productTitle(item.goods_title ?? item.goodsTitle);
      if (title && thumb) image = thumb;
    }
    if (title && image) break;
  }
  const forecast = raw.timeForecast ?? raw.time_forecast;
  return {
    waybill: firstCleanScalarText(raw, "tracking_number", "trackingNumber", "mailNo"),
    orderId: firstCleanScalarText(raw, "order_sn", "orderSn", "order_id", "orderId"),
    shippingId: firstCleanScalarText(raw, "shipping_id", "shippingId"),
    shippedAt: firstCleanScalarText(raw, "shipping_time", "shippingTime"),
    offset: cleanScalarText(raw.offset), traces: raw.traces, title, image,
    forecast: isPlainObject(forecast) ? [forecast.timeForecastDesc, forecast.time_forecast_desc] : [forecast],
  };
}

function orderPage(payload: unknown) {
  if (!isPlainObject(payload) || payload.success === false) return;
  const code = cleanScalarText(payload.error_code ?? payload.errorCode);
  if (code && code !== "0" && code !== "1000000") return;
  const holder = Array.isArray(payload.orders) ? payload : payload.store;
  if (!isPlainObject(holder) || !Array.isArray(holder.orders)) return;
  const rows = objectList(holder.orders).flatMap(row => Number(row.type) === 2 && Array.isArray(row.orders)
    ? objectList(row.orders) : [row]).map(directOrder);
  if (holder.orders.length && !rows.some(row => row.orderId || row.waybill)) return;
  const last = rows[rows.length - 1];
  const offset = last && (holder.has_more ?? holder.hasMore) !== false ? firstCleanScalarText(last, "offset", "orderId") : "";
  return { rows, offset };
}

export type PddOrderRead = { orders: PlatformParcel[]; partial: boolean };

export async function fetchPddOrdersDirect(session: PlatformSession, signal?: AbortSignal,
  assertCurrent?: () => void, deadlineAtMs?: number): Promise<PddOrderRead | undefined> {
  const auth = pddOrderHeaders(session, PDD_ORIGIN + "/");
  if (!auth || signal?.aborted) return;
  const pageKey = session.generation + ":orders_html";
  const apiKey = session.generation + ":order_list_v4";
  const timeout = () => remainingTimeoutMs(deadlineAtMs, 4000) / 1000;
  let first: ReturnType<typeof orderPage>;
  assertCurrent?.();
  if (!isCooling(pageKey, Date.now())) {
    try {
      const res = await fetch(ORDERS_URL, { method: "GET", timeout: timeout(), signal, headers: auth.headers, handleRedirect: async () => null });
      if (res.ok) first = orderPage(extractWindowRawData(await res.text()));
    } catch { /* Try the documented list route after a failed HTML read. */ }
    assertCurrent?.();
    if (signal?.aborted) return;
    if (!first) refuse(pageKey, Date.now());
  }
  const rows: JsonObject[] = [];
  const seen = new Set<string>();
  let offset = "";
  let partial = false;
  for (let page = 1; page <= 3; page++) {
    let result = page === 1 && first?.rows.length ? first : undefined;
    if (!result && !isCooling(apiKey, Date.now())) {
      if (page > 1) await pauseWhileActive(500, signal);
      assertCurrent?.();
      if (signal?.aborted) return;
      try {
        const res = await fetch(ORDER_LIST_API + "?pdduid=" + encodeURIComponent(auth.uid), {
          method: "POST", timeout: timeout(), signal,
          headers: { ...auth.headers, Referer: ORDERS_URL, "Content-Type": "application/json;charset=UTF-8" },
          body: JSON.stringify({ type: "all", page, size: 20, origin_host_name: "mobile.yangkeduo.com",
            scene: "order_list_h5", ...(offset ? { offset } : {}) }),
          handleRedirect: async () => null,
        });
        if (res.ok) result = orderPage(JSON.parse(await res.text()));
      } catch { /* Earlier pages are still useful when a later page fails. */ }
      assertCurrent?.();
      if (signal?.aborted) return;
      if (!result) refuse(apiKey, Date.now());
    }
    if (!result) {
      partial = true;
      break;
    }
    const before = seen.size;
    for (const row of result.rows) {
      seen.add(JSON.stringify([row.orderId, row.waybill]));
      // Keep duplicates until the shared parser has checked order and carrier conflicts across pages.
      rows.push(row);
    }
    if (seen.size === before || !result.offset || result.offset === offset) break;
    offset = result.offset;
  }
  const orders = pddOrdersFromRows(rows);
  // The web reader can also see pending receipt and trackbox rows absent from the all-orders response.
  return orders.length ? { orders, partial } : undefined;
}

export async function fetchPddParcelDetailsDirect(session: PlatformSession, shippingId: string,
  waybill: string, needsTitle: boolean, needsEstimate: boolean, needsImage: boolean,
  needsTraces: boolean, signal?: AbortSignal, orderId?: string, capture?: PddDetailCapture): Promise<PlatformParcel | undefined> {
  const detailPath = pddParcelDetailPath(shippingId, waybill);
  const auth = pddOrderHeaders(session, ORDERS_URL);
  if (!detailPath || !auth || signal?.aborted || !(needsTitle || needsEstimate || needsImage || needsTraces || capture)) return undefined;
  const now = Date.now();
  const key = `${session.generation}:detail:${waybill}`;
  if (isCooling(key, now)) return undefined;
  try {
    const res = await fetch(`${PDD_ORIGIN}${detailPath}`, {
      method: "GET",
      timeout: 4,
      signal,
      headers: auth.headers,
      handleRedirect: async () => null,
    });
    if (signal?.aborted) return undefined;
    if (!res.ok) {
      refuse(key, now);
      return undefined;
    }
    const rawData = extractWindowRawData(await res.text());
    if (signal?.aborted) return undefined;
    const store = isPlainObject(rawData?.stores) && isPlainObject(rawData.stores.store)
      ? rawData.stores.store
      : isPlainObject(rawData?.store) ? rawData.store : null;
    const traceData = isPlainObject(store?.traceData) ? store.traceData : null;
    const shipping = isPlainObject(traceData?.shipping) ? traceData.shipping : null;
    if (!shipping) {
      refuse(key, now);
      return undefined;
    }
    const bills = [shipping.tracking_number, shipping.trackingNumber].map(value => cleanScalarText(value)).filter(Boolean);
    const carriers = [shipping.shipping_id, shipping.shippingId].map(value => cleanScalarText(value)).filter(Boolean);
    const order = firstCleanScalarText(shipping, "order_sn", "orderSn", "order_id", "orderId");
    if (!bills.length || bills.some(value => normalizeWaybill(value) !== waybill) || carriers.some(value => value !== shippingId)
        || (orderId && order && orderId !== order)) {
      refuse(key, now);
      return undefined;
    }
    const title = needsTitle ? productTitle(shipping.goods_name ?? shipping.goodsName) : "";
    const image = needsImage && carriers.length ? pddProductImageURL(shipping.thumb_url ?? shipping.thumbUrl) : "";
    const forecastRaw = shipping.time_forecast ?? shipping.timeForecast;
    const estimate = needsEstimate
      ? uniqueDeliveryForecast(
        isPlainObject(forecastRaw)
          ? [forecastRaw.timeForecastDesc, forecastRaw.time_forecast_desc]
          : [forecastRaw],
        now,
      )
      : "";
    const traces = needsTraces && carriers.length ? sanitizePddTraces(shipping.traces) : undefined;
    if (traceData) capture?.acceptShipping(shipping, traceData);
    if (!title && !image && !estimate && !traces?.length && !capture) return undefined;
    return {
      source: "pinduoduo",
      waybill,
      shippingId,
      title,
      estimate,
      ...(image ? { productImageURL: image } : {}),
      ...(traces ? { traces } : {}),
    };
  } catch {
    if (!signal?.aborted) refuse(key, now);
    return undefined;
  }
}

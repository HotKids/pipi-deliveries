// Local-only JD Express enhancement client (official lop-proxy.jd.com endpoints).
// Sign photos are downloaded and cached locally as bytes; signed OSS URLs are never uploaded to cloud sync.
import { fetch, Path, type AbortSignal } from "scripting";
import type { Shipment } from "../models";
import { cookieHeader, cookiesForURL, currentPlatformSession, platformSession } from "./platform-accounts";
import { productTitle } from "./platform-parcel-data";
import { sha256Hex } from "./scripting-data";
import { shipmentLifecycleKey } from "./shipment-lifecycle";
import { displayWaybill, unprojectedAccountOrder } from "./shipment-policy";
import { normalizeWaybill } from "./status";
import { isPlainObject, type JsonObject } from "./value-guards";

const LOP_HOST = "https://lop-proxy.jd.com";
const ORIGIN = "https://logistics-mrd.jd.com";
const APP_PARAMS = JSON.stringify({ appid: 158, ticket_type: "m", biz: "express" });
const CLIENT_INFO = JSON.stringify({ appName: "c2c", client: "m" });
export const JD_MOBILE_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1";
const META_KEY = "pipi.jdExpressEnhancement.v1";
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_IMAGE_PIXELS = 16 * 1024 * 1024;
const THUMB_EDGE = 432;
const LIST_CACHE_MS = 10 * 60_000;
const DETAIL_TTL_MS = 30 * 60_000;
const AUTH_COOLDOWN_MS = 10 * 60_000;
const PLACEHOLDER_CODES = new Set(["null", "none", "true", "false", "0", "-1"]);

export type JdExpressEnhancement = Readonly<{
  courierName: string;
  courierPhone: string;
  signCode: string;
  hasSignPhoto: boolean;
  productName?: string;
}>;

type StoredEntry = JdExpressEnhancement & {
  checkedAt: number;
  completionCheckedAt?: number;
};

type ListEntry = { signCode: string; staffName: string; staffPhone: string; productName?: string };
type ListCache = { key: string; fetchedAt: number; entry?: ListEntry };

const cooldownUntil = new Map<string, number>();
let listCache: ListCache | null = null;
const memoryPhotos = new Map<string, UIImage>();
const photoChecks = new Map<string, {
  current: () => boolean;
  promise: Promise<JdExpressEnhancement | null>;
}>();

export function resetJdExpressCacheForTest(): void {
  cooldownUntil.clear();
  listCache = null;
  memoryPhotos.clear();
  photoChecks.clear();
}

export function isJdExpressParcel(shipment: Shipment | undefined): boolean {
  if (!shipment || unprojectedAccountOrder(shipment)) return false;
  const code = String(shipment.identity.courierCode || "").trim().toLowerCase();
  if (code === "jd" || code === "jingdong") return true;
  const waybill = normalizeWaybill(displayWaybill(shipment));
  return /^JD[A-Z0-9]{8,}$/.test(waybill);
}

function keyOf(generation: string, shipment: Shipment): string {
  return sha256Hex(JSON.stringify([generation, shipmentLifecycleKey(shipment), displayWaybill(shipment)])).toLowerCase();
}

export function jdSignCodeVisible(shipment: Shipment): boolean {
  return !shipment.forcedCompletedAtMs && shipment.timeline.semantic !== "COMPLETED" &&
    shipment.timeline.semantic !== "CANCELLED";
}

function signPhotoPath(key: string): string {
  return Path.join(FileManager.temporaryDirectory, "pipi-sign-images", `${key}.img`);
}

function readStore(): Record<string, StoredEntry> {
  try {
    return (Storage.get<Record<string, StoredEntry>>(META_KEY) || {});
  } catch {
    return {};
  }
}

function writeStore(next: Record<string, StoredEntry>): void {
  try {
    Storage.set(META_KEY, next);
  } catch { /* Best-effort local metadata cache. */ }
}

function clean(value: unknown): string {
  return typeof value === "string" ? value.trim() : typeof value === "number" ? String(value).trim() : "";
}

export function sanitizeJdSignCode(value: unknown): string {
  const raw = clean(value);
  if (!raw || PLACEHOLDER_CODES.has(raw.toLowerCase())) return "";
  return /^[A-Za-z0-9-]{3,12}$/.test(raw) ? raw : "";
}

export function sanitizeJdStaffName(value: unknown): string {
  const raw = clean(value);
  return raw.length <= 32 ? raw : "";
}

export function sanitizeJdStaffPhone(value: unknown): string {
  const raw = clean(value);
  return /^[\d,-]{8,20}$/.test(raw) ? raw : "";
}

export function sanitizeJdSignImageURL(value: unknown): string {
  let raw = clean(value);
  if (!raw || raw.length > 2048 || /[\u0000-\u001f\u007f\\]/.test(raw)) return "";
  raw = raw.replace(/^http:\/\//i, "https://").replace(/^\/\//, "https://").replace(/\.local\//i, ".com/");
  try {
    const url = new URL(raw);
    const host = url.hostname.toLowerCase();
    if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443") ||
      url.hash || url.pathname.length <= 1) return "";
    if (host === "jd.com" || host.endsWith(".jd.com") || host.endsWith(".360buyimg.com") ||
      host.endsWith(".jcloudcs.com") || host.endsWith(".jdcloud.com") || host.endsWith(".jdcloud-oss.com")) {
      return url.href;
    }
    return "";
  } catch {
    return "";
  }
}

function receivingProductName(goods: unknown): string {
  if (!Array.isArray(goods)) return "";
  const flagged = (value: unknown) => value === true || value === 1 || (typeof value === "string" && /^(?:1|true)$/i.test(value));
  let last = "";
  for (let i = goods.length - 1; i >= 0; i--) {
    const item = goods[i];
    const title = productTitle(item?.goodsName);
    if (!title || flagged(item?.isGift) ||
      /^(?:【\s*赠品\s*】|\[\s*赠品\s*\]|\(\s*赠品\s*\)|（\s*赠品\s*）|赠品(?:[：:\s]|$))/.test(title)) continue;
    if (flagged(item.isMain)) return title;
    if (!last) last = title;
  }
  return last;
}

export function parseJdExpressOrderList(response: unknown): Map<string, ListEntry> {
  const map = new Map<string, ListEntry>();
  const conflictingNames = new Set<string>();
  const orders = (response as { packageReceiveData?: { orderInfos?: unknown[] } })?.packageReceiveData?.orderInfos;
  if (!Array.isArray(orders)) return map;
  for (const raw of orders) {
    const order = raw as {
      baseOrderInfo?: { customOrderNo?: unknown };
      goodsInfos?: unknown;
      shipmentInfo?: {
        extendProps?: { signVerifyCode?: unknown };
        endStation?: { staffInfo?: { staffName?: unknown; staffTelephone?: unknown } };
      };
    };
    const waybill = normalizeWaybill(clean(order?.baseOrderInfo?.customOrderNo));
    if (!waybill) continue;
    const staff = order?.shipmentInfo?.endStation?.staffInfo;
    const previous = map.get(waybill)?.productName;
    const productName = receivingProductName(order.goodsInfos) || previous;
    if (previous && previous !== productName) conflictingNames.add(waybill);
    map.set(waybill, {
      ...(productName && !conflictingNames.has(waybill) ? { productName } : {}),
      signCode: sanitizeJdSignCode(order?.shipmentInfo?.extendProps?.signVerifyCode),
      staffName: sanitizeJdStaffName(staff?.staffName),
      staffPhone: sanitizeJdStaffPhone(staff?.staffTelephone),
    });
  }
  return map;
}

export function parseJdStaffInfo(response: unknown): { name: string; phone: string } {
  const data = (response as { data?: { staffName?: unknown; phone?: unknown } })?.data;
  return {
    name: sanitizeJdStaffName(data?.staffName),
    phone: sanitizeJdStaffPhone(data?.phone),
  };
}

function jdCookieForLop(): { generation: string; cookie: string } | null {
  try {
    const session = platformSession("jingdong");
    if (!session || session.credentials.kind !== "web") return null;
    const cookies = cookiesForURL(session.credentials.cookies, "https://lop-proxy.jd.com")
      .concat(cookiesForURL(session.credentials.cookies, "https://m.jd.com"));
    const byName = new Map<string, typeof cookies[number]>();
    for (const c of cookies) {
      if (!byName.has(c.name)) byName.set(c.name, c);
    }
    if (!byName.has("pt_key")) return null;
    return { generation: session.generation, cookie: cookieHeader([...byName.values()]) };
  } catch {
    return null;
  }
}

export function readCachedJdEnhancement(shipment: Shipment): JdExpressEnhancement | null {
  if (!isJdExpressParcel(shipment)) return null;
  const session = platformSession("jingdong");
  const waybill = normalizeWaybill(displayWaybill(shipment));
  if (!session || !waybill) return null;
  const key = keyOf(session.generation, shipment);
  const entry = readStore()[key];
  if (!entry) return null;
  let hasSignPhoto = false;
  try {
    hasSignPhoto = shipment.timeline.semantic === "COMPLETED" && entry.hasSignPhoto && (memoryPhotos.has(key) || FileManager.existsSync(signPhotoPath(key)));
  } catch {
    hasSignPhoto = false;
  }
  return {
    productName: productTitle(entry.productName),
    courierName: clean(entry.courierName),
    courierPhone: clean(entry.courierPhone),
    signCode: jdSignCodeVisible(shipment) ? clean(entry.signCode) : "",
    hasSignPhoto,
  };
}

export function loadCachedJdSignPhoto(shipment: Shipment, fullSize = false): UIImage | null {
  if (!isJdExpressParcel(shipment) || shipment.timeline.semantic !== "COMPLETED") return null;
  try {
    const session = platformSession("jingdong");
    const waybill = normalizeWaybill(displayWaybill(shipment));
    if (!session || !waybill) return null;
    const key = keyOf(session.generation, shipment);
    if (!fullSize && memoryPhotos.has(key)) return memoryPhotos.get(key)!;
    const path = signPhotoPath(key);
    if (!FileManager.existsSync(path)) return null;
    const data = FileManager.readAsDataSync(path);
    if (data.size <= 0 || data.size > MAX_IMAGE_BYTES) return null;
    const raw = UIImage.fromData(data, 1);
    if (!raw || raw.width <= 0 || raw.height <= 0 || raw.width * raw.height > MAX_IMAGE_PIXELS) return null;
    if (fullSize) return raw;
    const thumb = raw.preparingThumbnail({ width: THUMB_EDGE, height: THUMB_EDGE }) || raw;
    memoryPhotos.set(key, thumb);
    return thumb;
  } catch {
    return null;
  }
}

async function postLop(cookie: string, path: string, bodyItem: unknown, generation: string,
  signal?: AbortSignal) {
  const res = await fetch(`${LOP_HOST}${path}`, {
    method: "POST",
    timeout: 8,
    signal,
    headers: {
      "User-Agent": JD_MOBILE_UA,
      Origin: ORIGIN,
      Referer: `${ORIGIN}/`,
      Cookie: cookie,
      "Content-Type": "application/json;charset=UTF-8",
      "LOP-DN": "logistics-mrd.jd.com",
      AppParams: APP_PARAMS,
      ClientInfo: CLIENT_INFO,
    },
    body: JSON.stringify([bodyItem]),
  });
  if (res.status === 401) {
    cooldownUntil.set(generation, Date.now() + AUTH_COOLDOWN_MS);
    throw new Error("jd_express_401");
  }
  if (!res.ok) throw new Error("jd_express_http");
  const payload: unknown = JSON.parse(await res.text());
  if (!isPlainObject(payload) || lopError(payload.error) ||
      ("success" in payload && payload.success !== true && clean(payload.success).toLowerCase() !== "true") ||
      ("code" in payload && !["0", "200"].includes(clean(payload.code)))) {
    throw new Error("jd_express_unavailable");
  }
  return payload;
}

function lopError(value: unknown): boolean {
  if (value == null || value === false || value === 0) return false;
  return typeof value !== "string" || !/^(?:0|false)?$/i.test(value.trim());
}

function emptyLopResult(response: JsonObject): boolean {
  return !Object.keys(response).length || response.data === null ||
    typeof response.data === "string" && !response.data.trim();
}

async function fetchAndSaveSignPhoto(url: string, key: string, current: () => boolean, signal?: AbortSignal): Promise<boolean> {
  const res = await fetch(url, {
    method: "GET",
    timeout: 10,
    signal,
    headers: { "User-Agent": JD_MOBILE_UA, Referer: `${ORIGIN}/` },
  });
  if (!res.ok) return false;
  const contentType = String(res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (!["image/jpeg", "image/png", "image/webp", "image/gif"].includes(contentType)) return false;
  const data = await res.data();
  if (!data || data.size <= 0 || data.size > MAX_IMAGE_BYTES) return false;
  if (typeof ImageIO !== "undefined" && typeof ImageIO.readMetadata === "function") {
    const meta = await ImageIO.readMetadata(data);
    const w = meta.pixelWidth || 0;
    const h = meta.pixelHeight || 0;
    if (w <= 0 || h <= 0 || w * h > MAX_IMAGE_PIXELS) return false;
  }
  const raw = UIImage.fromData(data, 1);
  if (!raw || raw.width <= 0 || raw.height <= 0 || raw.width * raw.height > MAX_IMAGE_PIXELS || !current()) return false;
  const dir = Path.join(FileManager.temporaryDirectory, "pipi-sign-images");
  await FileManager.createDirectory(dir, true).catch(() => undefined);
  if (!current()) return false;
  await FileManager.writeAsData(signPhotoPath(key), data);
  if (!current()) return false;
  memoryPhotos.set(key, raw.preparingThumbnail({ width: THUMB_EDGE, height: THUMB_EDGE }) || raw);
  return true;
}

// A waybill alone cannot bind a list result to a parcel after reuse.
async function fetchListEntry(auth: { cookie: string; generation: string }, key: string, waybill: string,
  current: () => boolean, signal?: AbortSignal): Promise<ListEntry | undefined> {
  const now = Date.now();
  if (listCache?.key === key && now - listCache.fetchedAt < LIST_CACHE_MS) return listCache.entry;
  const seen = new Set<string>();
  for (let pageNum = 1; pageNum <= 3; pageNum++) {
    if (pageNum > 1) await new Promise<void>(resolve => setTimeout(resolve, 500));
    if (!current()) return;
    const response = await postLop(auth.cookie, "/order/searchOrderNew", {
      operator: "",
      channelInfo: { versionRequest: 0, orderMedium: "JD-H5", businessEntry: "800" },
      baseCondition: { searchTypeList: [1] },
      pageInfo: { pageSize: 20, pageNum },
      extendProps: { volumeUnit: "M3", version: 1 },
    }, auth.generation, signal) as { packageReceiveData?: { orderInfos?: unknown[] } } | null;
    const rows = response?.packageReceiveData?.orderInfos;
    if (!current()) return;
    if (!Array.isArray(rows)) throw new Error("jd_express_list_unavailable");
    const entries = parseJdExpressOrderList(response);
    const entry = entries.get(waybill);
    const before = seen.size;
    for (const bill of entries.keys()) seen.add(bill);
    if (entry || rows.length !== 20 || seen.size === before || pageNum === 3) {
      listCache = { key, fetchedAt: now, entry };
      return entry;
    }
  }
}

export async function refreshJdEnhancement(shipment: Shipment, signal?: AbortSignal,
  force = false, eligible: () => boolean = () => true): Promise<JdExpressEnhancement | null> {
  if (!isJdExpressParcel(shipment) || signal?.aborted || !eligible()) return null;
  const waybill = displayWaybill(shipment);
  const auth = jdCookieForLop();
  if (!waybill || !auth) return null;
  const current = () => !signal?.aborted && !!currentPlatformSession("jingdong", auth.generation) && eligible();
  const key = keyOf(auth.generation, shipment);
  const request = () => requestJdEnhancement(shipment, auth, key, waybill, force, current, signal);
  if (shipment.timeline.semantic !== "COMPLETED") return request();

  // Coalesce live readers without consuming the first completed-state check on interruption.
  const pending = photoChecks.get(key);
  if (pending?.current()) {
    const result = await pending.promise;
    return current() ? result : null;
  }
  const check = { current, promise: request() };
  photoChecks.set(key, check);
  try {
    return await check.promise;
  } finally {
    if (photoChecks.get(key) === check) photoChecks.delete(key);
  }
}

async function requestJdEnhancement(shipment: Shipment, auth: { cookie: string; generation: string },
  key: string, waybill: string, force: boolean, current: () => boolean, signal?: AbortSignal): Promise<JdExpressEnhancement | null> {
  const now = Date.now();
  if (now < (cooldownUntil.get(auth.generation) ?? 0)) return readCachedJdEnhancement(shipment);

  const previous = readStore()[key];
  const cached = readCachedJdEnhancement(shipment);
  const wantsPhoto = shipment.timeline.semantic === "COMPLETED" && !cached?.hasSignPhoto;
  const showCode = jdSignCodeVisible(shipment);
  const fresh = previous && previous.checkedAt > 0 && now >= previous.checkedAt && now - previous.checkedAt < DETAIL_TTL_MS;
  const completionOnly = !force && fresh && wantsPhoto && (!previous.completionCheckedAt || previous.hasSignPhoto);
  if (!force && fresh && !completionOnly) return cached;

  let courierName = cached?.courierName || "";
  let productName = cached?.productName || "";
  let courierPhone = cached?.courierPhone || "";
  let signCode = cached?.signCode || "";
  let hasSignPhoto = previous?.hasSignPhoto ?? false;
  let checked = false;
  try {
    if (!completionOnly && (showCode || !courierName || !courierPhone)) {
      const entry = await fetchListEntry(auth, key, waybill, current, signal);
      if (!current()) return null;
      if (entry?.productName) productName = entry.productName;
      if (showCode && entry?.signCode) signCode = entry.signCode;
      if (entry?.staffName) courierName = entry.staffName;
      if (entry?.staffPhone) courierPhone = entry.staffPhone;
    }
    if (!completionOnly && (force || !courierName || !courierPhone)) {
      const response = await postLop(auth.cookie, "/order/queryStaffInfoFromTrace",
        { waybillCode: waybill, pin: "" }, auth.generation, signal);
      if (!current()) return null;
      if (!emptyLopResult(response) && !isPlainObject(response.data)) throw new Error("jd_staff_unavailable");
      const staff = parseJdStaffInfo(response);
      if (staff.name) courierName = staff.name;
      if (staff.phone) courierPhone = staff.phone;
    }
    if (wantsPhoto) {
      const response = await postLop(auth.cookie, "/order/getSignImageOssUrlWithPin", waybill, auth.generation, signal);
      if (!current()) return null;
      if (!emptyLopResult(response)) {
        const url = sanitizeJdSignImageURL(response.data);
        if (!url || !await fetchAndSaveSignPhoto(url, key, current, signal)) throw new Error("jd_photo_unavailable");
        hasSignPhoto = true;
      } else hasSignPhoto = false;
    }
    checked = true;
  } catch {
    if (!current()) return null;
    if (Date.now() < (cooldownUntil.get(auth.generation) ?? 0)) return cached;
    // Keep fields already read without delaying a retry for the unfinished work.
    if (courierName === (cached?.courierName || "") && courierPhone === (cached?.courierPhone || "") &&
        productName === (cached?.productName || "") && signCode === (cached?.signCode || "")) return cached;
  }
  if (!current()) return null;
  // Other detail pages can publish while this one awaits the network.
  const store = readStore();
  if ((store[key]?.checkedAt ?? 0) > now) return readCachedJdEnhancement(shipment);
  store[key] = { courierName, courierPhone, signCode, productName, hasSignPhoto,
    checkedAt: checked ? now : previous?.checkedAt ?? 0,
    completionCheckedAt: !checked ? previous?.completionCheckedAt ?? 0 : shipment.timeline.semantic === "COMPLETED" ? now : 0 };
  writeStore(store);
  return { courierName, courierPhone, signCode, productName, hasSignPhoto: hasSignPhoto && shipment.timeline.semantic === "COMPLETED" };
}

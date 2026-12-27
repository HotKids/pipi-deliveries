// Local-only JD Express enhancement client (official lop-proxy.jd.com endpoints).
// Sign photos are downloaded and cached locally as bytes; signed OSS URLs are never uploaded to cloud sync.
import { fetch, Path, type AbortSignal } from "scripting";
import type { Shipment } from "../models";
import { cookieHeader, cookiesForURL, currentPlatformSession, onPlatformAccountsChanged, platformSession } from "./platform-accounts";
import { writeDiagnostic, type DiagnosticDetails } from "./logger";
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
const MAX_THUMBNAILS = 32;
const MAX_ENTRIES = 256;
const LIST_CACHE_MS = 10 * 60_000;
const DETAIL_TTL_MS = 30 * 60_000;
const AUTH_COOLDOWN_MS = 10 * 60_000;
const PLACEHOLDER_CODES = new Set(["null", "none", "true", "false", "0", "-1"]);
const LOP_PATHS = {
  jd_receiving: "/order/searchOrderNew",
  jd_staff: "/order/queryStaffInfoFromTrace",
  jd_sign_photo: "/order/getSignImageOssUrlWithPin",
} as const;
type JdStage = keyof typeof LOP_PATHS | "jd_sign_download" | "jd_sign_save";
type JdEvidence = Pick<DiagnosticDetails, "httpStatus" | "upstreamCode" | "valueKind" | "rawRecords">;
const JD_FAILURES = {
  jd_network: "network", jd_http: "upstream", jd_empty_body: "protocol", malformed_json: "protocol", jd_invalid_shape: "protocol",
  jd_error_rejected: "upstream", jd_success_rejected: "upstream", jd_code_rejected: "upstream",
  jd_image_rejected: "validation", jd_image_type: "validation", jd_image_size: "validation", jd_image_decode: "validation",
  write_failed: "storage",
} as const;

class JdFailure extends Error {
  constructor(readonly stage: JdStage, readonly result: keyof typeof JD_FAILURES,
    readonly evidence: JdEvidence = {}) {
    super(result);
  }
}

function recordFailure(error: unknown, stage: JdStage): void {
  const failure = error instanceof JdFailure ? error : new JdFailure(stage, "jd_network");
  const { result, evidence } = failure;
  const { httpStatus } = evidence;
  const errorCategory = httpStatus === 401 || httpStatus === 403 ? "authorization"
    : httpStatus === 429 ? "rate_limited" : JD_FAILURES[result];
  writeDiagnostic("platform.parcel_detail.unavailable", {
    sourceProvider: "jingdong", stage: failure.stage, result, errorCategory, ...evidence,
  }, "warning");
}

function recordEmpty(stage: keyof typeof LOP_PATHS, evidence: JdEvidence): void {
  writeDiagnostic("platform.parcel_detail.completed", { sourceProvider: "jingdong", stage, result: "jd_empty", ...evidence });
}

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
  generation?: string;
  rowKey?: string;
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

function writeStore(store: Record<string, StoredEntry>, generation: string, pinned?: string): void {
  try {
    const keys = Object.keys(store);
    const retained = keys.filter(key => {
      const entry = store[key];
      return generation && (!entry?.generation || entry.generation === generation) &&
        (!pinned || key === pinned || entry?.rowKey !== store[pinned].rowKey);
    }).sort((a, b) => Number(b === pinned) - Number(a === pinned) ||
      store[b].checkedAt - store[a].checkedAt).slice(0, MAX_ENTRIES);
    if (!pinned && retained.length === keys.length) return;
    const next = Object.fromEntries(retained.map(key => [key, store[key]]));
    if (!Storage.set(META_KEY, next)) return;
    for (const key of keys) {
      if (key in next || !/^[a-f0-9]{64}$/.test(key)) continue;
      memoryPhotos.delete(key);
      const path = signPhotoPath(key);
      try {
        if (FileManager.isFileSync(path)) FileManager.removeSync(path);
      } catch { /* The system can reclaim temporary files. */ }
    }
  } catch { /* Best-effort local metadata cache. */ }
}

onPlatformAccountsChanged(platform => {
  if (platform !== "jingdong") return;
  const generation = platformSession(platform)?.generation ?? "";
  for (const scope of cooldownUntil.keys()) if (scope !== generation) cooldownUntil.delete(scope);
  writeStore(readStore(), generation);
});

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

function rememberThumbnail(key: string, raw: UIImage): UIImage {
  const thumb = raw.preparingThumbnail({ width: THUMB_EDGE, height: THUMB_EDGE }) || raw;
  memoryPhotos.delete(key);
  if (Math.max(thumb.width, thumb.height) <= THUMB_EDGE) {
    memoryPhotos.set(key, thumb);
    if (memoryPhotos.size > MAX_THUMBNAILS) memoryPhotos.delete(memoryPhotos.keys().next().value!);
  }
  return thumb;
}

function cachedPhoto(key: string, fullSize: boolean): UIImage | null {
  const path = signPhotoPath(key);
  if (!FileManager.existsSync(path)) {
    memoryPhotos.delete(key);
    return null;
  }
  const cached = memoryPhotos.get(key);
  if (!fullSize && cached) {
    memoryPhotos.delete(key);
    memoryPhotos.set(key, cached);
    return cached;
  }
  const data = FileManager.readAsDataSync(path);
  const raw = data.size > 0 && data.size <= MAX_IMAGE_BYTES ? UIImage.fromData(data, 1) : null;
  if (!raw || raw.width <= 0 || raw.height <= 0 || raw.width * raw.height > MAX_IMAGE_PIXELS) {
    memoryPhotos.delete(key);
    return null;
  }
  return fullSize ? raw : rememberThumbnail(key, raw);
}

function displayEntry(shipment: Shipment, key: string, entry: StoredEntry | undefined, verifyOriginal = false): JdExpressEnhancement | null {
  if (!entry) return null;
  let hasSignPhoto = shipment.timeline.semantic === "COMPLETED" && entry.hasSignPhoto;
  if (hasSignPhoto) {
    // Transient read failures leave the stored hint intact. Only confirmed misses warrant a new request.
    try { hasSignPhoto = !!cachedPhoto(key, verifyOriginal); } catch { /* keep the original */ }
  }
  return {
    productName: productTitle(entry.productName),
    courierName: clean(entry.courierName),
    courierPhone: clean(entry.courierPhone),
    signCode: jdSignCodeVisible(shipment) ? clean(entry.signCode) : "",
    hasSignPhoto,
  };
}

function cachedJdEntry(shipment: Shipment) {
  if (!isJdExpressParcel(shipment)) return null;
  const session = platformSession("jingdong");
  if (!session || !normalizeWaybill(displayWaybill(shipment))) return null;
  const key = keyOf(session.generation, shipment);
  return { key, entry: readStore()[key] };
}

export function readCachedJdEnhancement(shipment: Shipment): JdExpressEnhancement | null {
  const cached = cachedJdEntry(shipment);
  return cached ? displayEntry(shipment, cached.key, cached.entry) : null;
}

export function cachedJdReceivingTitle(shipment: Shipment): string {
  try { return productTitle(cachedJdEntry(shipment)?.entry?.productName); }
  catch {
    writeDiagnostic("cloud.sync.skipped", { domain: "parcel_cloud", stage: "jd_sync_session", result: "unavailable" }, "warning");
    return "";
  }
}

export function loadCachedJdSignPhoto(shipment: Shipment, fullSize = false): UIImage | null {
  if (!isJdExpressParcel(shipment) || shipment.timeline.semantic !== "COMPLETED") return null;
  try {
    const session = platformSession("jingdong");
    if (!session || !normalizeWaybill(displayWaybill(shipment))) return null;
    return cachedPhoto(keyOf(session.generation, shipment), fullSize);
  } catch {
    return null;
  }
}

async function postLop(cookie: string, stage: keyof typeof LOP_PATHS, bodyItem: unknown, generation: string,
  signal?: AbortSignal) {
  const res = await fetch(`${LOP_HOST}${LOP_PATHS[stage]}`, {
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
  }
  const evidence: JdEvidence = { httpStatus: res.status };
  if (!res.ok) throw new JdFailure(stage, "jd_http", evidence);
  const body = await res.text();
  if (!body.trim()) throw new JdFailure(stage, "jd_empty_body", evidence);
  let payload: unknown;
  try { payload = JSON.parse(body); } catch { throw new JdFailure(stage, "malformed_json", evidence); }
  if (!isPlainObject(payload)) throw new JdFailure(stage, "jd_invalid_shape", evidence);
  const code = clean(payload.code);
  if (/^\d{1,8}$/.test(code)) evidence.upstreamCode = Number(code);
  // Inspect only the expected field's JSON type, even when JD rejects the operation.
  const value = stage === "jd_receiving"
    ? isPlainObject(payload.packageReceiveData) ? payload.packageReceiveData.orderInfos : undefined
    : payload.data;
  evidence.valueKind = value === undefined ? "missing" : value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
  if (stage === "jd_receiving" && Array.isArray(value)) evidence.rawRecords = value.length;
  const rejected = (reason: keyof typeof JD_FAILURES) => new JdFailure(stage, reason, evidence);
  if (lopError(payload.error)) throw rejected("jd_error_rejected");
  if ("success" in payload && payload.success !== true && clean(payload.success).toLowerCase() !== "true") {
    throw rejected("jd_success_rejected");
  }
  const receivingPage = stage === "jd_receiving" && code === "1" && Array.isArray(value);
  if ("code" in payload && !["0", "200"].includes(code) && !receivingPage) throw rejected("jd_code_rejected");
  return { payload, value, evidence, rejected };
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
  const rejected = (reason: keyof typeof JD_FAILURES) =>
    new JdFailure("jd_sign_download", reason, { httpStatus: res.status });
  if (!res.ok) throw rejected("jd_http");
  const contentType = String(res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (!["image/jpeg", "image/png", "image/webp", "image/gif"].includes(contentType)) throw rejected("jd_image_type");
  const data = await res.data();
  if (!data || data.size <= 0 || data.size > MAX_IMAGE_BYTES) throw rejected("jd_image_size");
  let raw;
  try {
    if (typeof ImageIO !== "undefined" && typeof ImageIO.readMetadata === "function") {
      const meta = await ImageIO.readMetadata(data);
      const w = meta.pixelWidth || 0;
      const h = meta.pixelHeight || 0;
      if (w <= 0 || h <= 0 || w * h > MAX_IMAGE_PIXELS) throw rejected("jd_image_size");
    }
    raw = UIImage.fromData(data, 1);
  } catch (error) {
    throw error instanceof JdFailure ? error : rejected("jd_image_decode");
  }
  if (!raw) throw rejected("jd_image_decode");
  if (raw.width <= 0 || raw.height <= 0 || raw.width * raw.height > MAX_IMAGE_PIXELS) throw rejected("jd_image_size");
  if (!current()) return false;
  try {
    const dir = Path.join(FileManager.temporaryDirectory, "pipi-sign-images");
    await FileManager.createDirectory(dir, true).catch(() => undefined);
    if (!current()) return false;
    await FileManager.writeAsData(signPhotoPath(key), data);
    if (!current()) return false;
    rememberThumbnail(key, raw);
  } catch {
    throw new JdFailure("jd_sign_save", "write_failed");
  }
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
    const { payload, value: rows, evidence, rejected } = await postLop(auth.cookie, "jd_receiving", {
      operator: "",
      channelInfo: { versionRequest: 0, orderMedium: "JD-H5", businessEntry: "800" },
      baseCondition: { searchTypeList: [1] },
      pageInfo: { pageSize: 20, pageNum },
      extendProps: { volumeUnit: "M3", version: 1 },
    }, auth.generation, signal);
    if (!current()) return;
    if (!Array.isArray(rows)) throw rejected("jd_invalid_shape");
    const entries = parseJdExpressOrderList(payload);
    const entry = entries.get(waybill);
    const before = seen.size;
    for (const bill of entries.keys()) seen.add(bill);
    if (entry || rows.length !== 20 || seen.size === before || pageNum === 3) {
      if (!entry) recordEmpty("jd_receiving", evidence);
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
  const cached = displayEntry(shipment, key, previous, force);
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
  let stage: JdStage = "jd_receiving";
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
      stage = "jd_staff";
      const { payload, rejected, evidence } = await postLop(auth.cookie, stage,
        { waybillCode: waybill, pin: "" }, auth.generation, signal);
      if (!current()) return null;
      // Before a courier is assigned JD can omit data altogether on a code-zero staff reply.
      const noAssignment = !("data" in payload) && clean(payload.code) === "0";
      if (!noAssignment && !emptyLopResult(payload) && !isPlainObject(payload.data)) throw rejected("jd_invalid_shape");
      const staff = parseJdStaffInfo(payload);
      if (!staff.name && !staff.phone) recordEmpty(stage, evidence);
      if (staff.name) courierName = staff.name;
      if (staff.phone) courierPhone = staff.phone;
    }
    if (wantsPhoto) {
      stage = "jd_sign_photo";
      const { payload, rejected, evidence } = await postLop(auth.cookie, stage, waybill, auth.generation, signal);
      if (!current()) return null;
      if (!emptyLopResult(payload)) {
        const url = sanitizeJdSignImageURL(payload.data);
        if (!url) throw rejected("jd_image_rejected");
        stage = "jd_sign_download";
        if (!await fetchAndSaveSignPhoto(url, key, current, signal)) return null;
        hasSignPhoto = true;
      } else {
        recordEmpty(stage, evidence);
        hasSignPhoto = false;
      }
    }
    checked = true;
  } catch (error) {
    if (!current()) return null;
    recordFailure(error, stage);
    if (Date.now() < (cooldownUntil.get(auth.generation) ?? 0)) return cached;
    // Keep fields already read without delaying a retry for the unfinished work.
    if (courierName === (cached?.courierName || "") && courierPhone === (cached?.courierPhone || "") &&
        productName === (cached?.productName || "") && signCode === (cached?.signCode || "")) return cached;
  }
  if (!current()) return null;
  // Other detail pages can publish while this one awaits the network.
  const store = { ...readStore() };
  if ((store[key]?.checkedAt ?? 0) > now) return readCachedJdEnhancement(shipment);
  store[key] = { courierName, courierPhone, signCode, productName, hasSignPhoto,
    generation: auth.generation, rowKey: sha256Hex(shipment.identity.id),
    checkedAt: checked ? now : previous?.checkedAt ?? 0,
    completionCheckedAt: !checked ? previous?.completionCheckedAt ?? 0 : shipment.timeline.semantic === "COMPLETED" ? now : 0 };
  writeStore(store, auth.generation, key);
  return { courierName, courierPhone, signCode, productName, hasSignPhoto: hasSignPhoto && shipment.timeline.semantic === "COMPLETED" };
}

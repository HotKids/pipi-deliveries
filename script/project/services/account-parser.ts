import { responseNormalizedStatus } from "./worker-status";
import { asPlainObject as object, cleanScalarText } from "./value-guards";
import type { NormalizedStatus } from "../models";
import { accountAppTargets, type AccountAppTarget, type AccountAppRoute } from "./account-app-links";
import type { DiagnosticDetails } from "./logger";
import { accountOrderTextIdentity, type AccountOrderTextIdentity } from "./account-order-text-identity";
import type { AccountSource } from "./account-identity";
import type { AccountDetailRecord, StatusSemantic, TimelinePackage } from "../models";
import {
  headlineTrack,
  isNonEventDetail,
  meizuFailedDescriptionProjection,
  normalizeWaybill,
  parseProviderTime,
  semanticFromAccountState,
  semanticFromStored,
} from "./status";
import {
  parseCarrierNormalization,
  type CarrierNormalization,
} from "./carrier-normalization";
import { resolveCarrierQuery } from "./carrier-query";
import { parcelSupersedes } from "./waybill-reuse";

/** The account feed speaks the same status vocabulary as every other source. */
export type AccountStatusSemantic = StatusSemantic;

export type AccountTrackDto = Readonly<{
  timeText: string;
  detail: string;
  statusCode: string;
  normalizedStatus?: NormalizedStatus;
}>;

export type AccountParcelDto = Readonly<{
  source: AccountSource;
  ownerId: string;
  waybill: string;
  orderId: string;
  accountOrder: boolean;
  courierCode: string;
  rawCourierCode?: string;
  rawCompanyName?: string;
  companyName: string;
  carrierNormalization: CarrierNormalization | null;
  sourceProvider: string;
  sourceStateCode: string;
  sourceStateText: string;
  semantic: AccountStatusSemantic;
  normalizedStatus?: NormalizedStatus;
  normalizedStatusScope?: "ORDER" | "SHIPMENT";
  normalizedStatusSemantic?: AccountStatusSemantic;
  normalizedStatusText?: string;
  receiverPhone: string;
  senderPhone: string;
  latestTimeText: string;
  latestDetail: string;
  tracks: readonly AccountTrackDto[];
  routeUrl: string;
  projectionUrl: string;
  /** Navigation only; never copied into Shipment or a timeline package. */
  appRoute?: AccountAppRoute;
  appLinksRejected?: true;
  appLinkFailures?: string;
  /** Same-source timeline extracted from this order's JD H5 page. */
  projectionTimeline?: TimelinePackage | null;
  textIdentity?: AccountOrderTextIdentity | null;
  enhancedMode?: true;
  enhancedWaybill?: string;
  /** In-memory only. A foreground page may follow a miss for this exact order and subscription. */
  enhancedWaybillMiss?: Readonly<{
    phone: string; orderId: string; boundAtMs: number; enhancedAtMs?: number; enhancedIdentityFingerprint?: string;
  }>;
  productImageURL?: string;
  enhancedCainiaoTimeline?: TimelinePackage;
  cachedEnhancementReference?: true;
}>;

export type AccountParcelDefaults = Readonly<{
  waybill?: string;
  waybillAliases?: readonly string[];
  courierCode?: string;
  rawCourierCode?: string;
  rawCompanyName?: string;
  companyName?: string;
  carrierNormalization?: CarrierNormalization | null;
  provider?: string;
  phone?: string;
}>;

export type AccountSyncParseResult = Readonly<{
  parcels: readonly AccountParcelDto[];
  rawRecords: number;
  rejectedRecords: number;
}>;

type JsonObject = Record<string, unknown>;

export class AccountParseError extends Error {
  constructor(message = "快递同步响应异常") {
    super(message);
    this.name = "AccountParseError";
  }
}

function text(value: unknown): string {
  return cleanScalarText(value, true);
}

function first(value: JsonObject, ...keys: string[]): string {
  for (const key of keys) {
    const candidate = text(value[key]);
    if (candidate && candidate.toLowerCase() !== "null") return candidate;
  }
  return "";
}

function decode(value: unknown, depth = 0): unknown {
  if (depth > 4 || typeof value !== "string") return value;
  const clean = value.trim();
  if (!(clean.startsWith("{") || clean.startsWith("["))) return value;
  try {
    return decode(JSON.parse(clean), depth + 1);
  } catch {
    return value;
  }
}

function responseCode(value: JsonObject): number | null {
  const raw = value.code ?? value.status;
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  const candidate = text(raw);
  return /^-?\d+$/.test(candidate) ? Number(candidate) : null;
}

function unwrap(source: AccountSource, input: unknown): unknown {
  const decoded = decode(input);
  const root = object(decoded);
  if (!Object.keys(root).length) return decoded;
  const code = responseCode(root);
  if (code != null) {
    const accepted = source === "interface5" ? code === 0 : code === 0 || code === 200;
    if (!accepted) throw new AccountParseError();
  }
  const nested = root.value ?? root.data;
  return nested == null || nested === "" ? decoded : decode(nested);
}

function preferredParcelArray(source: AccountSource, node: unknown): unknown[] {
  if (Array.isArray(node)) return node;
  const root = object(node);
  const keys = source === "interface5"
    ? ["expressList", "serverExpressList", "list"]
    : ["parcelData", "expressList", "serverExpressList", "list"];
  for (const key of keys) {
    const candidate = decode(root[key]);
    if (Array.isArray(candidate)) return candidate;
    const nested = object(candidate);
    for (const nestedKey of keys) {
      const nestedArray = decode(nested[nestedKey]);
      if (Array.isArray(nestedArray)) return nestedArray;
    }
  }
  return [];
}

function recordIdentity(value: JsonObject): string {
  return first(value, "mailNo", "nu", "orderNo", "orderId", "orderCode");
}

function parseTime(value: string): number | null {
  return parseProviderTime(value);
}

function track(value: unknown): AccountTrackDto | null {
  const item = object(value);
  const detail = first(item, "desc", "context", "description", "detail");
  if (!detail.trim() || isNonEventDetail(detail)) return null;
  return {
    timeText: first(item, "time", "date", "ftime"),
    detail,
    statusCode: first(item, "statusCode", "status", "state", "stateNum"),
    normalizedStatus: responseNormalizedStatus(item),
  };
}

function tracks(value: JsonObject): AccountTrackDto[] {
  let source: unknown[] = [];
  for (const key of ["details", "traces", "data"]) {
    if (Array.isArray(value[key])) {
      source = value[key] as unknown[];
      break;
    }
  }
  return source
    .map(track)
    .filter((item): item is AccountTrackDto => item != null)
    .sort((left, right) => {
      const time = (parseTime(right.timeText) || 0) - (parseTime(left.timeText) || 0);
      return time || right.timeText.localeCompare(left.timeText);
    });
}

function normalizedStatusScope(value: unknown): "ORDER" | "SHIPMENT" | undefined {
  const normalized = text(value).toUpperCase();
  return normalized === "ORDER" || normalized === "SHIPMENT"
    ? normalized
    : undefined;
}

function normalizedStatusSemantic(
  value: unknown,
): AccountStatusSemantic | undefined {
  const normalized = text(value).toUpperCase() as AccountStatusSemantic;
  return [
    "CANCELLED",
    "DANGER",
    "ORDERED",
    "SHIPPED",
    "PICKED",
    "TRANSIT",
    "DELIVERY",
    "WAITING_PICKUP",
    "COMPLETED",
    "UNKNOWN",
  ].includes(normalized)
    ? normalized
    : undefined;
}

function safeHttps(value: unknown): string {
  const candidate = text(value);
  if (!candidate || candidate.length > 16_384) return "";
  try {
    const url = new URL(candidate);
    const host = url.hostname.toLowerCase();
    const trusted = ["cainiao.com", "taobao.com", "jd.com"].some(
      (suffix) => host === suffix || host.endsWith(`.${suffix}`),
    );
    return url.protocol === "https:" && trusted ? candidate : "";
  } catch {
    return "";
  }
}

function routeUrl(value: JsonObject): string {
  for (const key of ["detailUrl", "moreInfoUrl", "cainiaoH5", "url"]) {
    const route = safeHttps(value[key]);
    if (route) return route;
  }
  if (!Array.isArray(value.jumpList)) return "";
  for (const entry of value.jumpList) {
    const item = object(entry);
    if (first(item, "type").toLowerCase() !== "h5") continue;
    const route = safeHttps(first(item, "link", "url"));
    if (route) return route;
  }
  return "";
}

function orderProjectionUrl(value: JsonObject): string {
  if (!Array.isArray(value.jumpList)) return "";
  for (const entry of value.jumpList) {
    const item = object(entry);
    if (first(item, "type").toLowerCase() !== "h5") continue;
    const candidate = first(item, "link", "url");
    const route = safeHttps(candidate);
    if (!route) continue;
    try {
      const host = new URL(route).hostname.toLowerCase();
      if (host === "jd.com" || host.endsWith(".jd.com")) return route;
    } catch {
      /* safeHttps already rejected malformed URLs */
    }
  }
  return "";
}

/** 上游京东订单行自带的平台码与名称（provider=JingDong、cpCode=JDKD、name=京东商品快递）。 */
export const JING_DONG_ACCOUNT_CP_CODE = "JDKD";
export const JING_DONG_ACCOUNT_NAME = "京东商品快递";

/**
 * The order-row rule for a JingDong row: 16 digits; or 12 digits with JDKD and 京东商品快递, or 12 digits
 * the Worker scoped ORDER. Timeline prose naming the number is no longer evidence (audit L6, user
 * default #3, 2026-09-25).
 */
export function isJingDongAccountOrder(
  identifier: string,
  provider: string,
  statusScope = "",
  courierCode = "",
  courierName = "",
): boolean {
  if (provider !== "JingDong") return false;
  if (/^[0-9]{16}$/.test(identifier)) return true;
  if (!/^[0-9]{12}$/.test(identifier)) return false;
  // 12 位纯数字的换货单（351100058925）带的是订单行的身份，不是承运商码；只看位数时它被当成包裹，
  // 平台标签「京东商品快递」就成了承运商名（2026-09-24）。用户定 2026-09-24：cpCode=JDKD 且 name
  // 恰好是「京东商品快递」才算订单。12 位纯数字的真实承运商运单号也会带 JDKD（R-20，name 是
  // 「京东快递」之类），它们仍是包裹。
  if (courierCode.trim().toUpperCase() === JING_DONG_ACCOUNT_CP_CODE &&
      courierName.trim() === JING_DONG_ACCOUNT_NAME) return true;
  return statusScope.trim().toUpperCase() === "ORDER";
}

function accountOrder(value: JsonObject): boolean {
  return isJingDongAccountOrder(
    first(value, "mailNo"),
    first(value, "provider", "providerName"),
    responseNormalizedStatus(value)?.scope || first(value, "normalizedStatusScope"),
    first(value, "cpCode", "com"),
    // 与下面存进 rawCompanyName 的是同一个字段，存盘修复拿到的是同一个值。
    first(value, "name", "cpName", "companyName"),
  );
}

function parseParcel(
  source: AccountSource,
  raw: unknown,
  defaults: AccountParcelDefaults = {},
  normalizationResponse?: unknown,
): AccountParcelDto | null {
  const value = object(decode(raw));
  if (!Object.keys(value).length) return null;
  const identity = recordIdentity(value) || text(defaults.waybill);
  if (!identity) return null;
  const isOrder = source === "interface5" && accountOrder(value);
  const parsedTracks = tracks(value);
  const stateCode = source === "interface5"
    ? first(value, "stateNum", "state")
    : first(value, "logsiticsStatus", "logisticsStatus", "status");
  const stateText = first(
    value,
    "state",
    "logisticsStatusDesc",
    "stateName",
    "statusText",
  );
  // Customs clearance (owner 2026-11-20): an unprojected interface-6 row whose coarse FAILED carries a
  // listed structured description receives the projection the Worker gives it.
  const projection = responseNormalizedStatus(value) ?? (source === "interface6"
    ? meizuFailedDescriptionProjection(value, stateCode, parseProviderTime(first(
      value, "time", "ftime", "logisticsGmtModified")))
    : undefined);
  const semantic = projection?.semantic ?? (source === "interface5"
    ? semanticFromAccountState(stateCode, stateText)
    : semanticFromStored(stateCode, stateText));
  const latestTrack = headlineTrack(parsedTracks);
  const headline = first(value, "lastLogisticDetail", "context", "message");
  const latestDetail = latestTrack?.detail
    || (!headline.trim() || isNonEventDetail(headline) ? "" : headline);
  const latestTimeText = latestTrack?.timeText || first(
    value,
    "logisticsGmtModified",
    "logisticsUpdateTime",
    "time",
  );
  const rawCourierCode = first(value, "cpCode", "com") ||
    text(defaults.rawCourierCode);
  const rawCompanyName = first(value, "name", "cpName", "companyName") ||
    text(defaults.rawCompanyName);
  const carrierNormalization = isOrder
    ? null
    : parseCarrierNormalization(value, normalizationResponse) ||
      defaults.carrierNormalization || null;
  const courierCode = carrierNormalization?.isBuiltIn
    ? carrierNormalization.standardCode
    : rawCourierCode || text(defaults.courierCode);
  // The Worker's standard code is used; its name comes from this client's current table (audit C9,
  // adopted 2026-09-25), so a table edit shows without waiting for the Worker's copy.
  const companyName = isOrder
    ? "京东购物"
    : carrierNormalization?.isBuiltIn
    ? resolveCarrierQuery(carrierNormalization.standardCode)?.displayName || carrierNormalization.displayName
    : rawCompanyName || text(defaults.companyName);
  let appLinksRejected = false;
  let appLinkFailures: string | undefined;
  const appTargets = source === "interface5"
    ? parseAccountExternalAppRoutes({ code: 0, data: value }, {
        waybill: identity,
        provider: first(value, "provider", "providerName"),
        companyCode: first(value, "cpCode"),
      }, (details) => {
        appLinksRejected = details.result === "links_rejected";
        appLinkFailures = details.appLinkFailures;
      })
    : [];
  return {
    source,
    ownerId: identity,
    waybill: identity,
    orderId: isOrder ? identity : "",
    accountOrder: isOrder,
    courierCode,
    rawCourierCode,
    rawCompanyName,
    companyName,
    carrierNormalization,
    sourceProvider: first(value, "provider", "providerName") || text(defaults.provider),
    sourceStateCode: stateCode,
    sourceStateText: stateText,
    semantic,
    normalizedStatus: projection,
    normalizedStatusScope: projection?.scope ?? (source === "interface5"
      ? normalizedStatusScope(value.normalizedStatusScope)
      : undefined),
    normalizedStatusSemantic: projection?.semantic ?? (source === "interface5"
      ? normalizedStatusSemantic(value.normalizedStatusSemantic)
      : undefined),
    normalizedStatusText: projection?.text ?? (source === "interface5"
      ? first(value, "normalizedStatusText") || undefined
      : undefined),
    receiverPhone: first(value, "phone", "subPhone", "receiverPhone") || text(defaults.phone),
    senderPhone: first(value, "sendPhone", "senderPhone"),
    latestTimeText,
    latestDetail,
    tracks: parsedTracks,
    routeUrl: isOrder ? "" : routeUrl(value),
    projectionUrl: isOrder ? orderProjectionUrl(value) : "",
    ...(appLinksRejected ? { appLinksRejected: true } : {}),
    ...(appLinkFailures ? { appLinkFailures } : {}),
    ...(appTargets.length ? { appRoute: { targets: appTargets, secretKey: text(value.secretKey) } } : {}),
    textIdentity: isOrder ? accountOrderTextIdentity(parsedTracks) : null,
  };
}

export function mergeAccountParcel(
  summary: AccountParcelDto,
  detail: AccountParcelDto | null,
): AccountParcelDto {
  if (!detail) return summary;
  const projected =
    summary.accountOrder &&
    normalizeWaybill(detail.ownerId) !== normalizeWaybill(summary.ownerId);
  return {
    ...summary,
    ...detail,
    ownerId: summary.ownerId,
    orderId: summary.orderId || detail.orderId,
    waybill: projected ? detail.waybill : summary.waybill,
    accountOrder: summary.accountOrder || detail.accountOrder,
    sourceProvider: summary.sourceProvider || detail.sourceProvider,
    carrierNormalization:
      detail.carrierNormalization || summary.carrierNormalization,
    receiverPhone: summary.receiverPhone || detail.receiverPhone,
    senderPhone: summary.senderPhone || detail.senderPhone,
    semantic: detail.normalizedStatus || detail.semantic !== "UNKNOWN" ? detail.semantic : summary.semantic,
    normalizedStatus: detail.normalizedStatus || (detail.semantic === "UNKNOWN" ? summary.normalizedStatus : undefined),
    normalizedStatusScope:
      detail.normalizedStatusScope || summary.normalizedStatusScope,
    normalizedStatusSemantic:
      detail.normalizedStatusSemantic || summary.normalizedStatusSemantic,
    normalizedStatusText:
      detail.normalizedStatusText || summary.normalizedStatusText,
    latestTimeText: detail.latestTimeText || summary.latestTimeText,
    latestDetail: detail.latestDetail || summary.latestDetail,
    tracks: detail.tracks.length ? detail.tracks : summary.tracks,
    routeUrl: summary.accountOrder ? "" : detail.routeUrl || summary.routeUrl,
    projectionUrl: summary.accountOrder
      ? summary.projectionUrl
      : detail.projectionUrl || summary.projectionUrl,
    textIdentity: summary.textIdentity || detail.textIdentity || null,
  };
}

function collectTimelineRecords(
  node: unknown,
  output: JsonObject[],
  depth = 0,
): void {
  if (depth > 6) return;
  const decoded = decode(node);
  if (Array.isArray(decoded)) {
    for (const child of decoded) {
      collectTimelineRecords(child, output, depth + 1);
    }
    return;
  }
  const value = object(decoded);
  if (!Object.keys(value).length) return;
  if (
    recordIdentity(value) ||
    Array.isArray(value.details) ||
    Array.isArray(value.traces)
  ) {
    output.push(value);
    return;
  }
  for (const child of Object.values(value)) {
    collectTimelineRecords(child, output, depth + 1);
  }
}

function mostDetailedRecord(values: readonly JsonObject[]): JsonObject | null {
  return values.reduce<JsonObject | null>((best, candidate) => {
    if (!best) return candidate;
    return tracks(candidate).length > tracks(best).length ? candidate : best;
  }, null);
}

function findTimelineRecord(
  node: unknown,
  expectedWaybills: readonly string[],
): JsonObject | null {
  const records: JsonObject[] = [];
  collectTimelineRecords(node, records);
  if (!records.length) return null;
  const expected = new Set(
    expectedWaybills.map(normalizeWaybill).filter(Boolean),
  );
  if (!expected.size) {
    return records.length === 1 ? records[0] : mostDetailedRecord(records);
  }
  const exact = records.filter(
    (record) => expected.has(normalizeWaybill(recordIdentity(record))),
  );
  if (exact.length) return mostDetailedRecord(exact);
  if (
    records.length === 1 &&
    !normalizeWaybill(recordIdentity(records[0]))
  ) {
    return records[0];
  }
  return null;
}

export function parseAccountSyncResponse(
  source: AccountSource,
  input: unknown,
): AccountParcelDto[] {
  return [...parseAccountSyncResult(source, input).parcels];
}

function strictInterface5Rows(input: unknown): unknown[] {
  const root = object(decode(input));
  if (responseCode(root) !== 0) throw new AccountParseError();
  const data = object(decode(root.data));
  if (!Object.keys(data).length || !Array.isArray(data.expressList)) {
    throw new AccountParseError();
  }
  return data.expressList;
}

export function parseAccountSyncResult(
  source: AccountSource,
  input: unknown,
): AccountSyncParseResult {
  const rows = source === "interface5"
    ? strictInterface5Rows(input)
    : preferredParcelArray(source, unwrap(source, input));
  const output: AccountParcelDto[] = [];
  const identities = new Map<string, number>();
  const now = Date.now();
  let rejectedRecords = 0;
  for (const row of rows) {
    const parcel = parseParcel(source, row, {}, input);
    if (!parcel) {
      rejectedRecords++;
      continue;
    }
    // A repeated identity keeps its first record, except that the new record of a number a carrier reused replaces
    // the old one whatever their order (user 2026-10-02, detail 5; services/waybill-reuse.ts).
    const kept = identities.get(parcel.ownerId);
    if (kept != null) {
      if (parcelSupersedes(output[kept], parcel, now)) output[kept] = parcel;
      continue;
    }
    identities.set(parcel.ownerId, output.length);
    output.push(parcel);
  }
  if (rejectedRecords > 0) throw new AccountParseError();
  return {
    parcels: output,
    rawRecords: rows.length,
    rejectedRecords,
  };
}

export function parseAccountTimelineResponse(
  source: AccountSource,
  input: unknown,
  defaults: AccountParcelDefaults = {},
): AccountParcelDto | null {
  const payload = unwrap(source, input);
  const record = findTimelineRecord(
    payload,
    [defaults.waybill || "", ...(defaults.waybillAliases || [])],
  );
  return record ? parseParcel(source, { ...record,
    normalizedStatus: record.normalizedStatus ?? responseNormalizedStatus(input) }, defaults) : null;
}

export function parseJdOrderSupplement(input: unknown, order: string) {
  const payload = unwrap("interface5", input);
  const records: JsonObject[] = [];
  collectTimelineRecords(payload, records);
  const record = records[0];
  if (records.length !== 1 || recordIdentity(record) !== order || !accountOrder(record) ||
      first(record, "cpCode", "com").toUpperCase() !== JING_DONG_ACCOUNT_CP_CODE) return;
  for (const part of new Set([object(decode(input)), object(payload), record])) {
    if (Array.isArray(part.packages) && part.packages.length > 1) return;
    if (["mailNo", "orderId", "orderNo", "orderCode"].some(key => text(part[key]) && text(part[key]) !== order)) return;
  }
  const parcel = parseParcel("interface5", { ...record,
    normalizedStatus: record.normalizedStatus ?? responseNormalizedStatus(input) });
  if (parcel) return { parcel, updateTime: first(record, "logisticsUpdateTime", "time"),
    deliveryEstimate: text(record.deliveryEstimate), deliveryEstimateObservedAt: record.deliveryEstimateObservedAt };
}

/** App navigation uses only the matching source packet, never the projected carrier identity. */
export function parseAccountExternalAppRoutes(
  input: unknown,
  expected: Pick<AccountDetailRecord, "provider" | "waybill" | "companyCode">,
  observe?: (details: DiagnosticDetails) => void,
): AccountAppTarget[] {
  const provider = String(expected.provider || "").toLowerCase();
  const record = findTimelineRecord(unwrap("interface5", input), [expected.waybill]);
  const links = record && Array.isArray(record.jumpList) ? record.jumpList : [];
  const failures = new Set<string>();
  let result = "links_missing";
  let targets: AccountAppTarget[] = [];
  if (!["jingdong", "cainiao", "shunfeng"].includes(provider)) result = "provider_unsupported";
  else if (!record) result = "record_missing";
  else if (!expected.waybill || recordIdentity(record) !== expected.waybill) result = "identity_mismatch";
  else if (first(record, "provider", "providerName").toLowerCase() !== provider) result = "provider_mismatch";
  else if ((provider === "cainiao" || provider === "shunfeng") &&
    (!expected.companyCode || first(record, "cpCode") !== expected.companyCode)) {
    result = "carrier_mismatch";
  } else if (links.some(entry => text(object(entry).type).toLowerCase() === "app")) {
    targets = accountAppTargets(links, provider, expected.waybill, expected.companyCode || "", text(record.secretKey), failures);
    result = targets.length ? "ready" : "links_rejected";
  }
  observe?.({
    result, rawRecords: links.length, records: targets.length,
    ...(result === "links_rejected" && failures.size ? { appLinkFailures: [...failures].join(",") } : {}),
  });
  return targets;
}

export function normalizePhoneEvidence(value: unknown): string {
  const digits = text(value).replace(/\D/g, "");
  return digits.length === 13 && digits.startsWith("86") ? digits.slice(2) : digits;
}

export function matchBoundPhone(
  parcel: Pick<AccountParcelDto, "receiverPhone" | "senderPhone">,
  phones: readonly string[],
): string {
  const candidates = [parcel.receiverPhone, parcel.senderPhone]
    .map(normalizePhoneEvidence)
    .filter((value) => value.length >= 4);
  const matches = new Set<string>();
  for (const candidate of candidates) {
    for (const phone of phones) {
      const bound = normalizePhoneEvidence(phone);
      if (bound.length !== 11) continue;
      const same = candidate.length === 11
        ? candidate === bound
        : bound.endsWith(candidate.slice(-4));
      if (same) matches.add(bound);
    }
  }
  return matches.size === 1 ? [...matches][0] : "";
}

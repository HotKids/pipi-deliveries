import type { AbortSignal } from "scripting";
import { accountAppTargets, type AccountAppTarget } from "./account-app-links";
import { normalizedProductImageMetadataURL } from "./product-image-url";
import type { AccountBinding, Shipment, TimelinePackage, TrackNode } from "../models";
import type { AccountParcelDto } from "./account-parser";
import { matchBoundPhone } from "./account-parser";
import { postGateway, transientGatewayFailure } from "./gateway";
import { remainingTimeoutMs } from "./deadline";
import { beginDiagnosticOperation, diagnosticErrorDetails, writeDiagnostic } from "./logger";
import { readDurableTextResult, writeDurableText } from "./durable-files";
import { withSharedFileTransaction } from "./shared-file-transaction";
import { utf8Data } from "./scripting-data";
import { headlineTrack, isHiddenSignedShipment, isNonEventDetail, normalizeWaybill } from "./status";
import { SCRIPT_BINDING_SOURCE } from "./script-source";
import { TIMELINE_SLOT } from "./timeline-slot";
import { nodeNormalizedStatus, responseNormalizedStatus } from "./worker-status";
import { selectShipmentTimeline, signedRefreshFrozen } from "./shipment-policy";

export type EnhancementIdentity = Readonly<{ accountId: string; androidId: string }>;
export const ENHANCEMENT_ROUTE = "/api/express/accounts/enhanced";
const IDENTITY_FILE = "account-enhancement-identity-v1.json";
const IDENTITY_KEY = "pipi_deliveries_account_enhancement_identity_v1";
const IDENTITY_SHARED_KEY = "pipi_deliveries_account_enhancement_identity_shared_v1";

export class EnhancementIdentityMissing extends Error {
  constructor() {
    super("增强模式身份已丢失，请重新验证绑定该手机号");
    this.name = "EnhancementIdentityMissing";
  }
}

function validIdentity(value: unknown): value is EnhancementIdentity {
  const identity = value as Partial<EnhancementIdentity> | null;
  return Boolean(identity && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(identity.accountId || "") &&
    /^[0-9a-f]{16}$/.test(identity.androidId || ""));
}

function encodedIdentity(identity: EnhancementIdentity): string {
  return JSON.stringify({ identity,
    checksum: Crypto.sha256(utf8Data(JSON.stringify(identity))).toHexString().toLowerCase() });
}

function decodedIdentity(raw: unknown): EnhancementIdentity | null {
  if (typeof raw !== "string") return null;
  try {
    const record = JSON.parse(raw);
    return validIdentity(record.identity) && record.checksum === Crypto.sha256(
      utf8Data(JSON.stringify(record.identity)),
    ).toHexString().toLowerCase() ? record.identity : null;
  } catch { return null; }
}

function mirrorIdentity(identity: EnhancementIdentity, restoreDurable: boolean): void {
  const encoded = encodedIdentity(identity);
  if (restoreDurable) {
    try { writeDurableText(IDENTITY_FILE, encoded); }
    catch { /* A verified shared or Keychain copy remains authoritative. */ }
  }
  try { Storage.set(IDENTITY_SHARED_KEY, encoded, { shared: true }); }
  catch { /* The durable or Keychain copy remains usable. */ }
  try { Keychain.set(IDENTITY_KEY, encoded); }
  catch { /* The durable or shared copy remains usable. */ }
}

function readExistingIdentity(): EnhancementIdentity | null {
  const durable = readDurableTextResult(IDENTITY_FILE);
  let unreadable = durable.failed || durable.candidates.length > 0;
  for (const raw of durable.candidates) {
    const identity = decodedIdentity(raw);
    if (identity) {
      mirrorIdentity(identity, false);
      return identity;
    }
  }
  for (const read of [() => Storage.get<string>(IDENTITY_SHARED_KEY, { shared: true }),
    () => Keychain.get(IDENTITY_KEY)]) {
    try {
      const raw = read();
      if (raw == null) continue;
      unreadable = true;
      const identity = decodedIdentity(raw);
      if (identity) {
        mirrorIdentity(identity, true);
        return identity;
      }
    } catch { unreadable = true; }
  }
  if (unreadable) throw new Error("增强模式身份读取失败，请稍后重试");
  return null;
}

export function existingEnhancementIdentity(): EnhancementIdentity | null {
  return withSharedFileTransaction(readExistingIdentity);
}

export function enhancementIdentityFingerprint(identity: EnhancementIdentity): string {
  return Crypto.sha256(utf8Data(JSON.stringify(identity))).toHexString().toLowerCase();
}

/** Only the explicit verification flow may create a new subscription identity. */
export function loadEnhancementIdentity(): EnhancementIdentity {
  return withSharedFileTransaction(() => {
    const existing = readExistingIdentity();
    if (existing) return existing;
    const identity = {
      accountId: UUID.string().toLowerCase(),
      androidId: Crypto.generateSymmetricKey(128).toHexString().toLowerCase().slice(0, 16),
    };
    if (!validIdentity(identity)) throw new Error("增强模式身份生成失败");
    writeDurableText(IDENTITY_FILE, encodedIdentity(identity));
    mirrorIdentity(identity, false);
    return identity;
  });
}

export function requireEnhancementBinding(bindings: readonly AccountBinding[], phone: string): AccountBinding {
  const binding = bindings.find(value => value.source === "interface5" && value.phone === phone);
  if (!binding) throw new Error("请先完成该手机号的基础绑定，再开启增强模式");
  return binding;
}

type EnhancementOperationOptions = { code?: string; deadlineAtMs?: number; expectedIdentityFingerprint?: string };

export function enhancementOperation(operation: "bind", phone: string, options?: EnhancementOperationOptions): Promise<string>;
export function enhancementOperation(operation: "code" | "unbind", phone: string, options?: EnhancementOperationOptions): Promise<void>;
export async function enhancementOperation(operation: "code" | "bind" | "unbind", phone: string,
  options: EnhancementOperationOptions = {}): Promise<string | void> {
  // D118: one end line per Samsung enhancement request (code, bind or unbind), without the phone, code or identity.
  const finish = beginDiagnosticOperation("account.enhanced.operation", { stage: operation });
  if (!/^1[3-9]\d{9}$/.test(phone) || (operation === "bind" && !/^\d{4,8}$/.test(options.code || ""))) {
    finish("invalid_input");
    throw new Error("请输入正确的手机号和验证码");
  }
  try {
    const identity = operation === "unbind" ? existingEnhancementIdentity() : loadEnhancementIdentity();
    if (!identity) throw new EnhancementIdentityMissing();
    const identityFingerprint = enhancementIdentityFingerprint(identity);
    if (operation === "unbind" && options.expectedIdentityFingerprint !== identityFingerprint) {
      finish("identity_unavailable", {}, "warning");
      throw new Error("无法确认增强模式原订阅身份，请重新验证绑定该手机号");
    }
    const result = await postGateway(ENHANCEMENT_ROUTE, { operation, phone,
      identity, ...(options.code ? { code: options.code } : {}) }, {
      timeoutMs: remainingTimeoutMs(options.deadlineAtMs, 25_000), deadlineAtMs: options.deadlineAtMs,
    });
    if (result.ok !== true) throw new Error("增强模式操作失败，请稍后重试");
    finish("succeeded");
    if (operation === "bind") return identityFingerprint;
  } catch (error) {
    finish(error instanceof EnhancementIdentityMissing ? "identity_unavailable" : "failed",
      diagnosticErrorDetails(error), "warning");
    throw error;
  }
}

export function enhancementPhone(parcel: AccountParcelDto, bindings: readonly AccountBinding[]): string {
  if (parcel.source !== "interface5" || !parcel.accountOrder || parcel.sourceProvider.toLowerCase() !== "jingdong") return "";
  const phones = bindings.filter(binding => binding.source === "interface5").map(binding => binding.phone);
  const phone = matchBoundPhone(parcel, phones) ||
    (!parcel.receiverPhone && !parcel.senderPhone && phones.length === 1 ? phones[0] : "");
  return bindings.some(binding => binding.source === "interface5" && binding.phone === phone && binding.enhancedMode)
    ? phone : "";
}

export function cainiaoEnhancementPhone(parcel: AccountParcelDto, bindings: readonly AccountBinding[]): string {
  if (parcel.source !== "interface5" || parcel.accountOrder || parcel.sourceProvider.trim().toLowerCase() !== "cainiao") {
    return "";
  }
  const phones = bindings.filter(binding => binding.source === "interface5").map(binding => binding.phone);
  const phone = matchBoundPhone(parcel, phones) ||
    (!parcel.receiverPhone && !parcel.senderPhone && phones.length === 1 ? phones[0] : "");
  return bindings.some(binding => binding.source === "interface5" && binding.phone === phone && binding.enhancedMode)
    ? phone : "";
}

/** A cached row flag cannot outlive its current same-phone enhancement binding. */
export function withCurrentAccountEnhancement(parcel: AccountParcelDto, bindings: readonly AccountBinding[]): AccountParcelDto {
  const active = Boolean(enhancementPhone(parcel, bindings) || cainiaoEnhancementPhone(parcel, bindings));
  if (active === Boolean(parcel.enhancedMode) && (active || (!parcel.enhancedWaybill && !parcel.enhancedCainiaoTimeline))) {
    return parcel;
  }
  return {
    ...parcel,
    enhancedMode: active ? true : undefined,
    enhancedWaybill: undefined,
    enhancedCainiaoTimeline: undefined,
  };
}

function enhancementWaybill(value: unknown, orderId: string): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9-]{6,64}$/.test(value)) return "";
  const number = normalizeWaybill(value);
  return number.length >= 6 && number !== orderId ? number : "";
}

export async function enhancedJdAppTarget(binding: AccountBinding, orderId: string, waybill: string,
  signal: AbortSignal, current: () => boolean): Promise<AccountAppTarget | undefined> {
  if (signal.aborted || !binding.enhancedMode || !current()) return;
  const identity = existingEnhancementIdentity();
  if (!identity) return;
  const fingerprint = enhancementIdentityFingerprint(identity);
  if (binding.enhancedIdentityFingerprint && binding.enhancedIdentityFingerprint !== fingerprint) return;
  const number = enhancementWaybill(waybill, orderId);
  const response = await postGateway(ENHANCEMENT_ROUTE, {
    operation: "sync", purpose: "jd_app", identity,
    orders: [{ phone: binding.phone, orderId, ...(number ? { waybill: number } : {}) }],
  }, { signal, timeoutMs: 5000, deadlineAtMs: Date.now() + 5000 });
  if (signal.aborted || !current() || response.interface !== "v3") return;
  const latest = existingEnhancementIdentity();
  if (!latest || enhancementIdentityFingerprint(latest) !== fingerprint) return;
  return accountAppTargets([{ type: "app", link: response.jdAppUrl }], "jingdong", orderId, "", "")[0];
}

export function enhancementRequested(parcel: AccountParcelDto, purpose: "waybill" | "image"): boolean {
  if (!parcel.enhancedMode) return false;
  if (purpose === "image") return !parcel.productImageURL;
  // Use the upstream list enum: an unprojected 103 is presented locally as ORDERED.
  return /^(10[2-9]|110)$/.test(parcel.sourceStateCode) && !parcel.enhancedWaybill &&
    normalizeWaybill(parcel.waybill) === normalizeWaybill(parcel.ownerId);
}

function withWaybillMiss(parcel: AccountParcelDto, bindings: readonly AccountBinding[]): AccountParcelDto {
  const phone = enhancementPhone(parcel, bindings);
  const binding = phone && bindings.find(item => item.source === parcel.source && item.phone === phone && item.enhancedMode);
  if (!binding || !enhancementRequested(parcel, "waybill")) return parcel;
  return { ...parcel, enhancedWaybillMiss: { phone, orderId: parcel.orderId || parcel.ownerId,
    boundAtMs: binding.boundAtMs, enhancedAtMs: binding.enhancedAtMs,
    enhancedIdentityFingerprint: binding.enhancedIdentityFingerprint } };
}

function validEnhancedCainiaoWaybill(value: string): string {
  const trimmed = String(value || "").trim();
  return trimmed && trimmed === value && trimmed.length >= 5 && trimmed.length <= 64 &&
      !/[\u0000-\u001f\u007f]/.test(trimmed) && Boolean(normalizeWaybill(trimmed))
    ? trimmed
    : "";
}

function cainiaoEnhancementRequested(
  parcel: AccountParcelDto,
  purpose: "waybill" | "image",
  storedByOwnerId: ReadonlyMap<string, Shipment>,
  now: number,
): boolean {
  if (purpose !== "waybill" || !parcel.enhancedMode || parcel.accountOrder ||
      parcel.sourceProvider.trim().toLowerCase() !== "cainiao") return false;
  if (!validEnhancedCainiaoWaybill(parcel.waybill) || parcel.semantic === "CANCELLED") return false;
  const stored = storedByOwnerId.get(`${parcel.source}\0${normalizeWaybill(parcel.ownerId)}`);
  if (!stored) return true;
  if (stored.timeline.semantic === "CANCELLED" || selectShipmentTimeline(stored).semantic === "CANCELLED") return false;
  if (Number(stored.emptyTimelineHiddenAtMs) > 0 || isHiddenSignedShipment(stored, now)) return false;
  return !signedRefreshFrozen(stored, now);
}

function parseEnhancedCainiaoTimeline(
  parcel: AccountParcelDto,
  record: Record<string, unknown>,
  now: number,
): TimelinePackage | null {
  if (typeof record.waybill !== "string" || normalizeWaybill(record.waybill) !== normalizeWaybill(parcel.waybill)) {
    return null;
  }
  const wholeStatus = responseNormalizedStatus(record);
  if (!wholeStatus || wholeStatus.scope !== "SHIPMENT" || !Array.isArray(record.events)) return null;
  const tracks: TrackNode[] = [];
  for (const item of record.events) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const rawEvent = item as Record<string, unknown>;
    const eventProjection = responseNormalizedStatus(rawEvent);
    if (!eventProjection || eventProjection.scope !== "SHIPMENT") return null;
    const atMs = rawEvent.atMs;
    const time = typeof rawEvent.time === "string" ? rawEvent.time.trim() : "";
    const detail = typeof rawEvent.detail === "string" ? rawEvent.detail.trim() : "";
    if (!Number.isSafeInteger(atMs) || (atMs as number) <= 0 || !time || !detail || isNonEventDetail(detail)) {
      continue;
    }
    const nodeStatus = nodeNormalizedStatus(rawEvent);
    tracks.push({
      timeText: time,
      timeMs: atMs as number,
      detail,
      statusCode: nodeStatus?.code || "",
      raw: {
        ...(nodeStatus?.code ? { statusCode: nodeStatus.code } : {}),
        ...(nodeStatus ? { normalizedStatus: nodeStatus } : {}),
        _pipiStatusSource: TIMELINE_SLOT.V3_LIST,
      },
    });
  }
  tracks.sort((left, right) => right.timeMs! - left.timeMs!);
  if (!tracks.length) return null;
  const structured = wholeStatus.structured && wholeStatus.semantic !== "UNKNOWN" && wholeStatus.eventAtMs > 0;
  const head = headlineTrack(tracks) || tracks[0];
  return {
    provider: TIMELINE_SLOT.V3_LIST,
    complete: false,
    waybill: normalizeWaybill(parcel.waybill),
    courierCode: parcel.courierCode,
    companyName: parcel.companyName || parcel.courierCode,
    semantic: structured ? wholeStatus.semantic : "UNKNOWN",
    structuredStatus: structured,
    statusEventAtMs: structured ? wholeStatus.eventAtMs : null,
    ...(structured ? { normalizedStatus: wholeStatus } : {}),
    latestTimeText: head.timeText,
    latestDetail: head.detail,
    tracks,
    successAtMs: now,
  };
}

export const ENHANCEMENT_MIN_BUDGET_MS = 2_200;

export async function enhanceAccountParcels(parcels: readonly AccountParcelDto[], bindings: readonly AccountBinding[],
  options: { purpose?: "waybill" | "image"; deadlineAtMs?: number; signal?: AbortSignal; widgetTimeline?: boolean;
    flowId?: string; trigger?: string;
    storedShipments?: readonly Shipment[];
    now?: number;
    identity?: EnhancementIdentity;
    request?: (payload: Record<string, unknown>) => Promise<Record<string, unknown>> } = {}): Promise<AccountParcelDto[]> {
  const candidateOrders = parcels.filter(parcel => parcel.source === "interface5" && parcel.accountOrder &&
    parcel.sourceProvider.toLowerCase() === "jingdong");
  const purpose = options.purpose || "waybill";
  const now = options.now ?? Date.now();
  const storedByOwnerId = new Map<string, Shipment>();
  for (const shipment of options.storedShipments || []) {
    if (shipment.identity.manuallyAdded || !shipment.identity.bindingSource) continue;
    storedByOwnerId.set(`${shipment.identity.bindingSource}\0${normalizeWaybill(shipment.identity.sourceId)}`, shipment);
  }
  const marked = parcels.map(parcel => {
    const current = withCurrentAccountEnhancement(parcel, bindings);
    return current.enhancedWaybillMiss ? { ...current, enhancedWaybillMiss: undefined } : current;
  });
  const orders = marked.flatMap(parcel => {
    const phone = enhancementPhone(parcel, bindings);
    if (!phone || !enhancementRequested(parcel, purpose)) return [];
    const orderId = parcel.orderId || parcel.ownerId;
    const waybill = purpose === "image" ? enhancementWaybill(parcel.waybill, orderId) : "";
    return [{ phone, orderId, ...(waybill ? { waybill } : {}) }];
  });
  const seen = new Set<string>();
  const distinctOrders = orders.filter(order => {
    const key = `${order.phone}\0${order.orderId}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const cainiaoRequests = marked.flatMap(parcel => {
    const phone = cainiaoEnhancementPhone(parcel, bindings);
    const waybill = validEnhancedCainiaoWaybill(parcel.waybill);
    return phone && waybill && cainiaoEnhancementRequested(parcel, purpose, storedByOwnerId, now)
      ? [{ phone, waybill }]
      : [];
  });
  const seenParcels = new Set<string>();
  const distinctParcels = cainiaoRequests.filter(parcel => {
    const key = `${parcel.phone}\0${normalizeWaybill(parcel.waybill)}`;
    if (seenParcels.has(key)) return false;
    seenParcels.add(key);
    return true;
  });
  const sourceProvider = candidateOrders.length > 0 || purpose === "image" || !distinctParcels.length
    ? "jingdong" : "cainiao";
  const diagnostic = { interface: "v3", requestProvider: "v3_list", purpose,
    stage: "v3_list", source: SCRIPT_BINDING_SOURCE, sourceProvider,
    flowId: options.flowId, trigger: options.trigger, orders: candidateOrders.length } as const;
  if (!distinctOrders.length && !distinctParcels.length) {
    if (candidateOrders.length && bindings.some(binding => binding.source === "interface5" && binding.enhancedMode)) {
      writeDiagnostic("account.enhanced.skipped", { ...diagnostic, result: "no_eligible_orders",
        requestedOrderCount: 0, matchedOrderCount: 0, realWaybillCount: 0, imageURLCount: 0, productImageCount: 0,
        requestedParcelCount: 0, matchedParcelCount: 0, parcelEventCount: 0 });
    }
    return marked;
  }
  const startedAt = Date.now();
  // A widget already reserved finalization time. Use its remaining account window for missing JD numbers.
  const prioritizeWaybills = options.widgetTimeline && distinctOrders.length > 0;
  const remaining = options.deadlineAtMs == null ? Infinity : options.deadlineAtMs - startedAt;
  if (purpose === "waybill" && (remaining <= 0 || (!prioritizeWaybills && remaining < ENHANCEMENT_MIN_BUDGET_MS))) {
    writeDiagnostic("account.enhanced.skipped", {
      ...diagnostic,
      result: "budget_exhausted",
      skipReason: "budget_exhausted",
      budgetMs: Math.max(0, Math.round(remaining)),
      requestedOrderCount: distinctOrders.length,
      matchedOrderCount: 0,
      realWaybillCount: 0,
      imageURLCount: 0,
      productImageCount: 0,
      requestedParcelCount: distinctParcels.length,
      matchedParcelCount: 0,
      parcelEventCount: 0,
    });
    return marked;
  }
  let requested = false;
  try {
    const request = options.request || (payload => postGateway(ENHANCEMENT_ROUTE, payload, {
      deadlineAtMs: options.deadlineAtMs, signal: options.signal,
      timeoutMs: remainingTimeoutMs(options.deadlineAtMs, 25_000),
    }));
    const identity = options.identity || existingEnhancementIdentity();
    if (!identity) throw new EnhancementIdentityMissing();
    requested = true;
    const response = await request({
      operation: "sync",
      identity,
      orders: distinctOrders,
      ...(purpose === "image" ? { purpose } : {}),
      ...(distinctParcels.length ? { parcels: distinctParcels } : {}),
    });
    if (options.signal?.aborted) throw new Error("增强模式同步已取消");
    const { records: responseRecords, ambiguousOrderIds, parcels: responseParcels } = response;
    if (!Array.isArray(responseRecords) || !Array.isArray(ambiguousOrderIds) ||
        (distinctParcels.length > 0 && !Array.isArray(responseParcels))) {
      throw new Error("增强模式响应异常");
    }
    const validatedParcels = Array.isArray(responseParcels) ? responseParcels : [];
    const ambiguous = new Set(ambiguousOrderIds);
    const matched = new Set<string>(), waybills = new Set<string>(), images = new Set<string>();
    const matchedParcels = new Set<string>();
    let parcelEventCount = 0;
    const responseNow = Date.now();
    const enriched = marked.map(parcel => {
      const cainiaoPhone = cainiaoEnhancementPhone(parcel, bindings);
      if (cainiaoPhone && cainiaoEnhancementRequested(parcel, purpose, storedByOwnerId, now)) {
        const waybillKey = normalizeWaybill(parcel.waybill);
        const uniqueWaybill = distinctParcels.filter(item => normalizeWaybill(item.waybill) === waybillKey).length === 1;
        const candidates = validatedParcels.filter(entry => entry && typeof entry === "object" && !Array.isArray(entry) &&
          typeof (entry as Record<string, unknown>).waybill === "string" &&
          normalizeWaybill((entry as Record<string, unknown>).waybill as string) === waybillKey &&
          ((entry as Record<string, unknown>).phone === cainiaoPhone ||
            (uniqueWaybill && (entry as Record<string, unknown>).phone === ""))) as Record<string, unknown>[];
        if (candidates.length !== 1) return parcel;
        const timeline = parseEnhancedCainiaoTimeline(parcel, candidates[0], responseNow);
        if (!timeline) return parcel;
        const pair = `${cainiaoPhone}\0${waybillKey}`;
        if (!matchedParcels.has(pair)) {
          matchedParcels.add(pair);
          parcelEventCount += timeline.tracks.length;
        }
        return { ...parcel, enhancedCainiaoTimeline: timeline };
      }
      const phone = enhancementPhone(parcel, bindings), orderId = parcel.orderId || parcel.ownerId;
      if (!phone || !enhancementRequested(parcel, purpose) || ambiguous.has(orderId)) return parcel;
      const uniqueOrder = distinctOrders.filter(order => order.orderId === orderId).length === 1;
      const sameOrder = responseRecords.filter(record => record && typeof record === "object" &&
        (record as Record<string, unknown>).orderId === orderId);
      if (purpose === "waybill" && uniqueOrder && !sameOrder.length) return withWaybillMiss(parcel, bindings);
      if (purpose === "image") {
        const number = enhancementWaybill(parcel.waybill, orderId);
        const records = sameOrder.length ? sameOrder : number ? responseRecords.filter(record =>
          record && typeof record === "object" && enhancementWaybill((record as Record<string, unknown>).realWaybill, orderId) === number) : [];
        if (records.length !== 1) return parcel;
        const pair = `${phone}\0${orderId}`;
        matched.add(pair);
        const image = normalizedProductImageMetadataURL((records[0] as Record<string, unknown>).imageUrl);
        if (!image) return parcel;
        images.add(pair);
        return { ...parcel, productImageURL: image };
      }
      const records = sameOrder.filter(record =>
        ((record as Record<string, unknown>).phone === phone ||
          (uniqueOrder && (record as Record<string, unknown>).phone === ""))) as Record<string, unknown>[];
      if (records.length !== 1) return parcel;
      const record = records[0];
      const waybill = typeof record.realWaybill === "string" ? record.realWaybill.trim() : "";
      const pair = `${phone}\0${orderId}`;
      matched.add(pair);
      const enhancedWaybill = waybill && waybill !== orderId &&
        waybill.length >= 6 && waybill.length <= 64 && !/[\u0000-\u0020\u007f]/.test(waybill) ? waybill : "";
      if (enhancedWaybill) waybills.add(pair);
      if (uniqueOrder && sameOrder.length === 1 &&
          (record.realWaybill == null || record.realWaybill === "")) return withWaybillMiss(parcel, bindings);
      return enhancedWaybill ? { ...parcel, enhancedWaybill } : parcel;
    });
    writeDiagnostic("account.enhanced.completed", { ...diagnostic, result: "completed", durationMs: Date.now() - startedAt,
      requestedOrderCount: distinctOrders.length, records: responseRecords.length,
      matchedOrderCount: matched.size, productImageCount: images.size,
      realWaybillCount: waybills.size, imageURLCount: images.size,
      ambiguousOrderCount: distinctOrders.filter(order => ambiguous.has(order.orderId)).length,
      requestedParcelCount: distinctParcels.length,
      matchedParcelCount: matchedParcels.size,
      parcelEventCount });
    return enriched;
  } catch (error) {
    if (options.signal?.aborted) throw error;
    // A failed request accepted no results; these counts do not describe the upstream response.
    writeDiagnostic("account.enhanced.failed", { ...diagnostic, result: "failed", durationMs: Date.now() - startedAt,
      requestedOrderCount: distinctOrders.length, matchedOrderCount: 0, realWaybillCount: 0,
      imageURLCount: 0, productImageCount: 0,
      requestedParcelCount: distinctParcels.length, matchedParcelCount: 0, parcelEventCount: 0,
      ...diagnosticErrorDetails(error) }, "warning");
    // Identity loss suspends Cainiao Samsung takeover until re-verified; JD retains its marked order policy.
    if (error instanceof EnhancementIdentityMissing) {
      return marked.map(parcel => !parcel.accountOrder && parcel.sourceProvider.trim().toLowerCase() === "cainiao"
        ? { ...parcel, enhancedMode: undefined, enhancedCainiaoTimeline: undefined }
        : parcel);
    }
    // Authentication, malformed responses and skipped requests never authorize a page.
    if (requested && purpose === "waybill" && transientGatewayFailure(error)) {
      return marked.map(parcel => distinctOrders.filter(order => order.orderId === (parcel.orderId || parcel.ownerId)).length === 1
        ? withWaybillMiss(parcel, bindings) : parcel);
    }
    return marked;
  }
}

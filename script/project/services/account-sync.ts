import { cloudRecordTime } from "./value-guards";
import type { AbortSignal } from "scripting";
import { statusProjectionFields } from "./worker-status";
import { enhancedJdAppTarget } from "./enhanced-account";
import { checkJdOrderRoute } from "./jd-order-history";
import { localJdOrders } from "./parcel-cloud-jd";
import { platformSession } from "./platform-accounts";
import { ACCOUNT_DETAIL_BUDGET_MS } from "./account-sync-policy";
import { normalizeParcelDeliveryEstimate } from "./platform-parcel-data";
import { displayedPlatformFields, deliveryEstimateApplies, enrichPlatformParcel, jdShoppingOrder, keepPlatformFields, samePlatformTarget } from "./platform-parcel-merge";
import { jdOrderNumber, jdOrderTrackingTarget, type AccountAppTarget } from "./account-app-links";
import { loadAccountAppRoutes, saveAccountAppRoutes } from "./routes";
import { diagnosticErrorDetails, writeDiagnostic, type DiagnosticDetails } from "./logger";
import type {
  AccountBinding,
  AppState,
  AccountDetailRecord,
  BindingSource,
  Shipment,
  ShipmentIdentity,
  ShipmentRoute,
  StatusSemantic,
  TimelinePackage,
  TrackNode,
} from "../models";
import { AccountApi } from "./account-api";
import { loadAccountIdentity } from "./account-identity";
import type { AccountParcelDto } from "./account-parser";
import {
  JING_DONG_ACCOUNT_CP_CODE,
  JING_DONG_ACCOUNT_NAME,
  isJingDongAccountOrder,
  matchBoundPhone,
  normalizePhoneEvidence,
  parseAccountSyncResult,
  parseJdOrderSupplement,
  parseAccountTimelineResponse,
} from "./account-parser";
import { GatewayError, postGateway, transientGatewayFailure } from "./gateway";
import {
  incomingStatusAdvances,
  isJingDongOrderCompletionText,
  mergeTimelineAuthorities,
  mergeTimelinePackage,
  normalizeWaybill,
  normalizedProjectedWaybill,
  parseProviderTime,
  semanticFromAccountState,
  semanticFromStored,
  latestEventEvidence,
  splitJingDongH5Nodes,
  timedTracks,
  withoutJingDongOrderCompletion,
} from "./status";
import {
  assertWithinDeadline,
  OperationTimeoutError,
  remainingTimeoutMs,
} from "./deadline";
import {
  SCRIPT_BINDING_SOURCE,
  requireScriptSource,
} from "./script-source";
import { projectedCarrierPresentation } from "./carrier-presentation";
import { accountOrderTextIdentity } from "./account-order-text-identity";
import {
  applyTargetedAccountShipment,
  asAccountDetailObservation,
  displayWaybill,
  isCainiaoV5AutomaticShipment,
  selectShipmentTimeline,
  shouldRefreshShipmentRow,
  signedRefreshFrozen,
} from "./shipment-policy";
import {
  accountParcelClassifyAnchor,
  directAccountCarrierPresentation,
  normalizeAccountParcelCarrier,
  type AccountCarrierNormalizationOptions,
} from "./account-carrier-normalization";
import {
  cachedCarrierRecognition,
  CarrierRecognitionBudget,
  carrierRecognitionExhausted,
  recognizeNonSyncCarrier,
  truncatedCarrierRecognitionLast,
} from "./carrier-recognition";
import { activeCarrierTableVersion } from "./carrier-query";
import type { CarrierNormalization } from "./carrier-normalization";
import {
  cainiaoEnhancementPhone,
  enhanceAccountParcels,
  enhancementPhone,
  enhancementRequested,
  withCurrentAccountEnhancement,
} from "./enhanced-account";
import { accountParcelWithProjectionReference } from "./account-order-reference";

export type AccountListPhaseTimings = {
  queueMs?: number;
  accountHttpMs?: number;
  retryMs?: number;
};

export type AccountParcelFetchResult = Readonly<{
  parcels: readonly AccountParcelDto[];
  rawRecords: number;
  rejectedRecords: number;
  cachedEnhancements?: readonly AccountParcelDto[];
  listFailure?: unknown;
  queueMs?: number;
  accountHttpMs?: number;
  retryMs?: number;
}>;

function accountApi(deadlineAtMs?: number, signal?: AbortSignal, onQueryAttempted?: (authorized: boolean) => void,
  beforeQuery?: () => void): AccountApi {
  return new AccountApi((route, payload, timeoutMs) =>
    postGateway(route, payload, {
      timeoutMs: remainingTimeoutMs(deadlineAtMs, timeoutMs),
      deadlineAtMs,
      signal,
      onQueryAttempted,
      beforeQuery,
    }),
  );
}

function phones(bindings: readonly AccountBinding[], source: BindingSource): string[] {
  return bindings
    .filter((binding) => binding.source === source)
    .map((binding) => binding.phone);
}

function recognitionInterrupted(error: unknown, signal?: AbortSignal): boolean {
  return Boolean(signal?.aborted || (error instanceof Error && error.name === "AbortError"));
}

/** Keeps display-only carrier recognition from failing account data retrieval. */
export async function normalizeAccountParcelCarrierBestEffort(
  parcel: AccountParcelDto,
  options: AccountCarrierNormalizationOptions = {},
): Promise<AccountParcelDto> {
  if (options.signal?.aborted) throw new OperationTimeoutError();
  try {
    const normalized = await normalizeAccountParcelCarrier(parcel, options);
    if (options.signal?.aborted) throw new OperationTimeoutError();
    return normalized;
  } catch (error) {
    if (recognitionInterrupted(error, options.signal)) throw error;
    if (
      error instanceof GatewayError ||
      error instanceof OperationTimeoutError
    ) return directAccountCarrierPresentation(parcel);
    throw error;
  }
}

/**
 * The carrier waybill an unprojected order's own feed text names (independent identity extraction,
 * 2026-09-10); "" when the parcel is not such an order or its text names none.
 */
export function accountOrderTextWaybill(parcel: AccountParcelDto): string {
  if (parcel.enhancedMode || parcel.source !== "interface5" || !parcel.accountOrder ||
      normalizeWaybill(parcel.waybill) !== normalizeWaybill(parcel.ownerId)) return "";
  return (parcel.textIdentity || accountOrderTextIdentity(parcel.tracks))?.waybill || "";
}

function textWaybillWithCarrier(
  parcel: AccountParcelDto,
  waybill: string,
  carrier: Readonly<{ normalization: CarrierNormalization | null; displayName?: string; exhausted?: boolean }>,
): AccountParcelDto {
  const normalization = carrier.normalization?.isBuiltIn ? carrier.normalization : null;
  const displayName = String(carrier.displayName || "").trim();
  if (!normalization && !displayName) {
    // 跨端对齐裁决 #32、33（用户 2026-09-26）：识别进入终态、快递100 也没给名字——订单不再停在订单阶段，照常投影，承运商位置
    // 填这张订单来源传回的承运商码原样（JDKD 这类，不是平台名），没传回就空着。只作显示，不当承运商码用。
    const rawCode = String(parcel.rawCourierCode || "").trim();
    return carrier.exhausted
      ? { ...parcel, waybill, courierCode: "", companyName: rawCode, carrierNormalization: null }
      : parcel;
  }
  return {
    ...parcel,
    waybill,
    rawCourierCode: "",
    rawCompanyName: "",
    courierCode: normalization ? normalization.standardCode : "",
    companyName: normalization ? normalization.displayName : displayName,
    carrierNormalization: normalization || {
      standardCode: "",
      displayName,
      kuaidi100Code: "",
      isBuiltIn: false,
      tableVersion: activeCarrierTableVersion(),
    },
  };
}

/**
 * Applies the carrier waybill that an unprojected order's own feed text names (independent
 * identity extraction, 2026-09-10). Only the waybill is read (user decision 2026-09-26, 跨端对齐裁决 #7):
 * the order-stage raw tuple (JDKD / 京东商品快递) and the carrier the sentence names are both no
 * evidence for that waybill, so its carrier comes from recognition like any real waybill.
 *
 * 承运商先对上再推送（T23，用户 2026-09-26，跨端对齐裁决 #28）：识别链（内置表 → 快递100 → 付费快递鸟）已经为这张运单
 * 给出承运商（识别缓存里有）才把运单号亮出来；还没对上时订单保持原样（仍是「京东购物」那一行），文案每轮随 feed
 * 回来，之后各轮识别出来再投影。
 */
export function withAccountOrderTextWaybill(parcel: AccountParcelDto): AccountParcelDto {
  const waybill = parcel.enhancedMode ? parcel.enhancedWaybill || "" : accountOrderTextWaybill(parcel);
  if (!waybill) return parcel;
  const cached = cachedCarrierRecognition(waybill);
  if (cached) return textWaybillWithCarrier(parcel, waybill, cached);
  return carrierRecognitionExhausted(waybill)
    ? textWaybillWithCarrier(parcel, waybill, { normalization: null, exhausted: true })
    : parcel;
}

/**
 * T23: runs the recognizer for the carrier waybill an unprojected order's feed text names and applies it only
 * when a carrier matched. Best effort like the rest of carrier recognition; the order is unchanged otherwise.
 */
export async function withRecognizedAccountOrderTextWaybill(
  parcel: AccountParcelDto,
  options: AccountCarrierNormalizationOptions = {},
): Promise<AccountParcelDto> {
  // Samsung metadata enters the same carrier gate; its source never enables prose extraction.
  const waybill = parcel.enhancedMode ? parcel.enhancedWaybill || "" : accountOrderTextWaybill(parcel);
  if (!waybill) return parcel;
  if (options.signal?.aborted) throw new OperationTimeoutError();
  try {
    const recognition = await (options.recognize || recognizeNonSyncCarrier)(
      waybill,
      { deadlineAtMs: options.deadlineAtMs, signal: options.signal, budget: options.budget,
        // 优化 5 (user 2026-10-03): the order row's first anchor goes with the paid stage.
        parcelAnchorAtMs: accountParcelClassifyAnchor(parcel) },
    );
    if (options.signal?.aborted) throw new OperationTimeoutError();
    return textWaybillWithCarrier(parcel, waybill, recognition);
  } catch (error) {
    if (recognitionInterrupted(error, options.signal)) throw error;
    if (error instanceof GatewayError || error instanceof OperationTimeoutError) {
      return withAccountOrderTextWaybill(parcel);
    }
    throw error;
  }
}

/**
 * Carrier identity for an account parcel: the built-in table, then the free Kuaidi100 recognition and
 * the existing paid fallback. Every account parcel with a real waybill takes this path (audit C2,
 * adopted 2026-09-25), so R-20 — a JD platform label on a non-JD waybill is no carrier evidence —
 * applies to every JD business source, not only to orders (user decision 2026-09-26, Pipi 十二条 2).
 * An order's feed-text waybill is recognised first and shown only with its carrier (T23, 2026-09-26).
 */
export async function prepareAccountParcelCarrier(
  parcel: AccountParcelDto,
  options: AccountCarrierNormalizationOptions = {},
): Promise<AccountParcelDto> {
  return normalizeAccountParcelCarrierBestEffort(
    await withRecognizedAccountOrderTextWaybill(parcel, options),
    options,
  );
}

export async function sendAccountCode(
  source: BindingSource,
  phone: string,
  deadlineAtMs?: number,
): Promise<void> {
  requireScriptSource(source);
  await accountApi(deadlineAtMs).sendCode({
    source: SCRIPT_BINDING_SOURCE,
    identity: loadAccountIdentity(SCRIPT_BINDING_SOURCE),
    phone,
  });
}

export async function verifyAccountBinding(
  source: BindingSource,
  phone: string,
  code: string,
  deadlineAtMs?: number,
): Promise<void> {
  requireScriptSource(source);
  await accountApi(deadlineAtMs).bind({
    source: SCRIPT_BINDING_SOURCE,
    identity: loadAccountIdentity(SCRIPT_BINDING_SOURCE),
    phone,
    code,
  });
}

/**
 * 接口 5 京东来源那一行在上游的身份（用户定 2026-09-05，实网口径）。
 *
 * 这三个值加上**订单号**才是 `/cpa/express/v2/query` 认得的那一票；上游那一行的 `mailNo` 本来
 * 就是京东内部的 16 位 `wlOrderId`（原始合同 §8.6），不是承运商运单号。联合页回填出来的真实
 * 承运商（极兔、顺丰……）只属于展示层，拿它去问小米，小米不认这一行。
 */
const JING_DONG_ACCOUNT_PROVIDER = "JingDong";

function detailRecord(
  parcel: AccountParcelDto,
  matchedPhone: string,
): AccountDetailRecord {
  const jingDongOrder = parcel.accountOrder === true;
  return {
    waybill: jingDongOrder ? parcel.orderId || parcel.ownerId : parcel.ownerId,
    companyCode: jingDongOrder
      ? JING_DONG_ACCOUNT_CP_CODE
      : parcel.rawCourierCode || "",
    name: jingDongOrder ? JING_DONG_ACCOUNT_NAME : parcel.rawCompanyName || "",
    provider: jingDongOrder ? JING_DONG_ACCOUNT_PROVIDER : parcel.sourceProvider,
    stateNumber: Number(parcel.sourceStateCode) || 0,
    updateTime: parcel.latestTimeText,
    phone: matchedPhone,
    channel: "1",
  };
}

function cainiaoCachedEnhancementParcel(shipment: Shipment): AccountParcelDto | null {
  if (shipment.identity.bindingSource !== SCRIPT_BINDING_SOURCE || !isCainiaoV5AutomaticShipment(shipment)) {
    return null;
  }
  const waybill = displayWaybill(shipment);
  if (!waybill) return null;
  const timeline = shipment.sourceTimeline || shipment.timeline;
  return {
    source: SCRIPT_BINDING_SOURCE,
    ownerId: shipment.identity.sourceId,
    waybill,
    orderId: "",
    accountOrder: false,
    courierCode: shipment.identity.courierCode,
    rawCourierCode: shipment.identity.rawCourierCode || "",
    rawCompanyName: shipment.identity.rawCompanyName || "",
    companyName: shipment.identity.companyName,
    carrierNormalization: shipment.identity.carrierIsBuiltIn != null
      ? {
          standardCode: shipment.identity.carrierIsBuiltIn ? shipment.identity.courierCode : "",
          displayName: shipment.identity.carrierIsBuiltIn ? shipment.identity.companyName : "",
          kuaidi100Code: shipment.identity.carrierKuaidi100Code || "",
          isBuiltIn: shipment.identity.carrierIsBuiltIn === true,
          tableVersion: shipment.identity.carrierTableVersion ?? "",
        }
      : null,
    sourceProvider: shipment.identity.sourceProvider || "CaiNiao",
    sourceStateCode: String(shipment.accountRecord?.stateNumber || ""),
    sourceStateText: timeline.semantic,
    semantic: timeline.semantic,
    receiverPhone: shipment.identity.phone || shipment.accountRecord?.phone || "",
    senderPhone: "",
    latestTimeText: timeline.latestTimeText,
    latestDetail: timeline.latestDetail,
    tracks: [],
    routeUrl: "",
    projectionUrl: "",
    cachedEnhancementReference: true,
    ...(shipment.identity.enhancedMode ? { enhancedMode: true as const } : {}),
  };
}

export function cachedEnhancementParcels(shipments: readonly Shipment[], bindings: readonly AccountBinding[],
  freshIds: ReadonlySet<string>, now = Date.now()): AccountParcelDto[] {
  const normalizedFreshIds = new Set([...freshIds].map(id => normalizeWaybill(id)));
  return shipments.flatMap(shipment => {
    if (freshIds.has(shipment.identity.sourceId) || normalizedFreshIds.has(normalizeWaybill(shipment.identity.sourceId))) {
      return [];
    }
    const observation = shipment.automaticOwnership?.observations.find(value =>
      value.identity.id === shipment.identity.id && value.source === shipment.identity.bindingSource &&
      value.identity.phone === shipment.identity.phone);
    if (observation?.bindingValid === false) return [];
    const reference = accountParcelWithProjectionReference(shipment, null, "", true);
    if (reference && enhancementPhone(reference, bindings)) return [reference];
    if (shipment.timeline.semantic === "CANCELLED" || selectShipmentTimeline(shipment).semantic === "CANCELLED" ||
        signedRefreshFrozen(shipment, now) || !shouldRefreshShipmentRow(shipment, now)) {
      return [];
    }
    const cainiaoRef = cainiaoCachedEnhancementParcel(shipment);
    return cainiaoRef && cainiaoEnhancementPhone(cainiaoRef, bindings) ? [cainiaoRef] : [];
  });
}

function accountReferences(parcels: readonly AccountParcelDto[], cachedShipments: readonly Shipment[],
  bindings: readonly AccountBinding[]): AccountParcelDto[] {
  return parcels.map(parcel => {
    const current = withCurrentAccountEnhancement(parcel, bindings);
    return current.enhancedMode ? accountParcelWithExistingProjection(current, cachedShipments) : current;
  });
}

export function pendingWidgetWaybills(state: AppState): AccountParcelDto[] {
  const orders = state.shipments.filter(row => row.identity.accountOrder && !normalizedProjectedWaybill(row.identity));
  const candidates = cachedEnhancementParcels(orders, state.bindings, new Set());
  return accountReferences(candidates, state.shipments, state.bindings)
    .filter(parcel => enhancementRequested(parcel, "waybill"));
}

export async function enhanceAccountReferences(references: readonly AccountParcelDto[], bindings: readonly AccountBinding[],
  cachedShipments: readonly Shipment[], requestDeadlineAtMs: number | undefined, signal: AbortSignal | undefined,
  recognitionBudget: CarrierRecognitionBudget, context: { flowId?: string; trigger?: string; widgetTimeline?: boolean }) {
  const parcels = await enhanceAccountParcels(references, bindings,
    { purpose: "waybill", deadlineAtMs: requestDeadlineAtMs, signal, storedShipments: cachedShipments, flowId: context.flowId,
      trigger: context.trigger, widgetTimeline: context.widgetTimeline });
  // 用户 2026-09-27 第二轮清单：截断排后。A waybill cut off in an earlier round is recognised after the others;
  // the list keeps its own order.
  const recognitionOrder = truncatedCarrierRecognitionLast(
    parcels.map((_parcel, index) => index),
    (index) => parcels[index].cachedEnhancementReference
      ? []
      : [parcels[index].enhancedWaybill || accountOrderTextWaybill(parcels[index]), parcels[index].waybill],
  );
  for (const index of recognitionOrder) {
    if (parcels[index].cachedEnhancementReference) continue;
    parcels[index] = await prepareAccountParcelCarrier(parcels[index], {
      deadlineAtMs: requestDeadlineAtMs,
      signal,
      budget: recognitionBudget,
    });
  }
  return parcels;
}

export async function fetchAccountParcels(
  source: BindingSource,
  bindings: readonly AccountBinding[],
  requestDeadlineAtMs?: number,
  signal?: AbortSignal,
  /**
   * The sync round's recognition wait, shared with the round's later passes (用户 2026-09-27 第二轮清单：识别总时长三端
   * 对齐 30 秒). The list request itself spends none of it.
   */
  recognitionBudget: CarrierRecognitionBudget = new CarrierRecognitionBudget(),
  cachedShipments: readonly Shipment[] = [],
  diagnosticContext: {
    widgetTimeline?: boolean;
    flowId?: string;
    trigger?: string;
    queueOffsetMs?: number;
    timings?: AccountListPhaseTimings;
    onAccountHttpTiming?: (accountHttpMs: number) => void;
  } = {},
): Promise<AccountParcelFetchResult> {
  requireScriptSource(source);
  assertWithinDeadline(requestDeadlineAtMs);
  const boundPhones = phones(bindings, source);
  if (!boundPhones.length) {
    return { parcels: [], rawRecords: 0, rejectedRecords: 0 };
  }
  const enteredAtMs = Date.now();
  const baseQueueMs = Math.max(0, Math.round(diagnosticContext.queueOffsetMs || 0));
  let httpStartedAtMs: number | undefined;
  let outcome: { response: Awaited<ReturnType<AccountApi["sync"]>> } | { error: unknown };
  try {
    const response = await accountApi(
      requestDeadlineAtMs,
      signal,
      undefined,
      () => {
        httpStartedAtMs = Date.now();
        if (diagnosticContext.timings) {
          diagnosticContext.timings.queueMs = baseQueueMs + Math.max(0, httpStartedAtMs - enteredAtMs);
        }
      },
    ).sync({
      source: SCRIPT_BINDING_SOURCE,
      identity: loadAccountIdentity(SCRIPT_BINDING_SOURCE),
      phones: boundPhones,
    });
    outcome = { response };
  } catch (error) {
    outcome = { error };
  }
  const httpEndedAtMs = Date.now();
  const queueMs = baseQueueMs + Math.max(0, (httpStartedAtMs ?? httpEndedAtMs) - enteredAtMs);
  const accountHttpMs = Math.max(0, httpEndedAtMs - (httpStartedAtMs ?? enteredAtMs));
  if (diagnosticContext.timings) {
    diagnosticContext.timings.queueMs = queueMs;
    diagnosticContext.timings.accountHttpMs = accountHttpMs;
    diagnosticContext.timings.retryMs = 0;
  }
  diagnosticContext.onAccountHttpTiming?.(accountHttpMs);
  if ("error" in outcome && (signal?.aborted || !transientGatewayFailure(outcome.error))) throw outcome.error;
  const listFailure = "error" in outcome ? outcome.error : undefined;
  const recognitionBeforeMs = recognitionBudget.remainingAt(httpEndedAtMs);
  const parsed = "response" in outcome ? parseAccountSyncResult(SCRIPT_BINDING_SOURCE, outcome.response)
    : { parcels: [], rawRecords: 0, rejectedRecords: 0 };
  const freshIds = new Set(parsed.parcels.map(parcel => parcel.ownerId));
  // A transient list failure authorizes only existing JD orders, with the same carrier checks as an omitted order.
  const cachedOrders = cachedEnhancementParcels(cachedShipments, bindings, freshIds).filter(row =>
    !listFailure || (row.source === source && row.accountOrder && row.sourceProvider.toLowerCase() === "jingdong"));
  if (listFailure && !cachedOrders.length) throw listFailure;
  const references = accountReferences([...parsed.parcels, ...cachedOrders], cachedShipments, bindings);
  const parcels = await enhanceAccountReferences(references, bindings, cachedShipments, requestDeadlineAtMs,
    signal, recognitionBudget, diagnosticContext);
  const retryMs = Math.max(0, recognitionBeforeMs - recognitionBudget.remainingAt(Date.now()));
  if (diagnosticContext.timings) {
    diagnosticContext.timings.retryMs = retryMs;
  }
  return {
    parcels: parcels.slice(0, parsed.parcels.length),
    rawRecords: parsed.rawRecords,
    rejectedRecords: parsed.rejectedRecords,
    cachedEnhancements: parcels.slice(parsed.parcels.length),
    ...(listFailure ? { listFailure } : {}),
    queueMs,
    accountHttpMs,
    retryMs,
  };
}

function identityWithEnhancedMode(identity: ShipmentIdentity, active: boolean): ShipmentIdentity {
  if (active) return identity.enhancedMode ? identity : { ...identity, enhancedMode: true };
  if (!identity.enhancedMode) return identity;
  const { enhancedMode: _removed, ...rest } = identity;
  return rest;
}

/** Metadata cannot manufacture a fresh Xiaomi event or a new automatic-source observation. */
export function applyEnhancementMetadata(shipment: Shipment, parcel: AccountParcelDto, now: number): Shipment {
  if (!shipment.identity.accountOrder && isCainiaoV5AutomaticShipment(shipment) &&
      shipment.identity.bindingSource === parcel.source &&
      normalizeWaybill(shipment.identity.sourceId) === normalizeWaybill(parcel.ownerId) &&
      (!shipment.identity.phone || shipment.identity.phone === fullPhone(parcel, [shipment.identity.phone]))) {
    const active = Boolean(parcel.enhancedMode);
    const identity = identityWithEnhancedMode(shipment.identity, active);
    const cainiaoPacket = active && parcel.enhancedCainiaoTimeline
      ? {
          ...parcel.enhancedCainiaoTimeline,
          waybill: displayWaybill(shipment),
          courierCode: shipment.identity.courierCode,
          companyName: shipment.identity.companyName || shipment.identity.courierCode,
        }
      : null;
    if (!cainiaoPacket && identity === shipment.identity) return shipment;
    const manualTimelines = cainiaoPacket
      ? mergeTimelineAuthorities(shipment.manualTimelines || [], cainiaoPacket)
      : shipment.manualTimelines;
    const candidate: Shipment = {
      ...shipment,
      identity,
      ...(manualTimelines ? { manualTimelines } : {}),
      updatedAtMs: Math.max(now, shipment.updatedAtMs + 1),
      ...(shipment.automaticOwnership ? { automaticOwnership: { ...shipment.automaticOwnership,
        observations: shipment.automaticOwnership.observations.map(observation =>
          observation.identity.id === identity.id && observation.identity.phone === identity.phone && observation.bindingValid !== false
            ? { ...observation, identity } : observation) } } : {}),
    };
    return { ...candidate, timeline: selectShipmentTimeline(candidate) };
  }
  if (!parcel.enhancedMode || !shipment.identity.accountOrder || shipment.identity.bindingSource !== parcel.source ||
      shipment.identity.sourceId !== parcel.ownerId || shipment.identity.phone !== fullPhone(parcel, [shipment.identity.phone || ""])) return shipment;
  const image = shipment.identity.productImageURL || parcel.productImageURL;
  const currentWaybill = normalizedProjectedWaybill(shipment.identity);
  const incomingWaybill = normalizeWaybill(parcel.waybill) !== normalizeWaybill(parcel.ownerId) ? parcel.waybill : "";
  const incoming = incomingWaybill && !currentWaybill ? parcelToShipment(parcel, [shipment.identity.phone!], now) : null;
  if (!incoming && shipment.identity.productImageURL === image && shipment.identity.enhancedMode) return shipment;
  const waybill = incoming ? normalizedProjectedWaybill(incoming.identity) : "";
  const identity: ShipmentIdentity = { ...shipment.identity, enhancedMode: true,
    ...(image ? { productImageURL: image } : {}),
    ...(incoming ? { projectedWaybill: waybill, hadRealWaybill: true,
      courierCode: incoming.identity.courierCode, companyName: incoming.identity.companyName,
      carrierIsBuiltIn: incoming.identity.carrierIsBuiltIn,
      carrierKuaidi100Code: incoming.identity.carrierKuaidi100Code,
      carrierTableVersion: incoming.identity.carrierTableVersion } : {}) };
  return { ...shipment, identity, updatedAtMs: Math.max(now, shipment.updatedAtMs + 1),
    ...(incoming ? { occupiedAtMs: now } : {}),
    ...(shipment.automaticOwnership ? { automaticOwnership: { ...shipment.automaticOwnership,
      observations: shipment.automaticOwnership.observations.map(observation =>
        observation.identity.id === identity.id && observation.identity.phone === identity.phone && observation.bindingValid !== false
          ? { ...observation, identity } : observation) } } : {}) };
}

export async function queryAccountManual(
  source: BindingSource,
  bindings: readonly AccountBinding[],
  waybill: string,
  deadlineAtMs?: number,
  signal?: AbortSignal,
): Promise<AccountParcelDto | null> {
  requireScriptSource(source);
  assertWithinDeadline(deadlineAtMs);
  const api = accountApi(deadlineAtMs, signal);
  const response = await api.timeline({
    source: SCRIPT_BINDING_SOURCE,
    mode: "manual",
    identity: loadAccountIdentity(SCRIPT_BINDING_SOURCE),
    waybill,
    phones: phones(bindings, source),
  });
  const parcel = parseAccountTimelineResponse(
    SCRIPT_BINDING_SOURCE,
    response,
    { waybill },
  );
  return parcel
    ? normalizeAccountParcelCarrierBestEffort(parcel, { deadlineAtMs, signal })
    : null;
}

export async function queryJdOrderSupplement(row: Shipment, signal: AbortSignal) {
  const order = jdShoppingOrder(row);
  const phone = row.identity.phone || row.accountRecord?.phone;
  if (!order || !phone || signal.aborted) return;
  const api = accountApi(Date.now() + ACCOUNT_DETAIL_BUDGET_MS, signal);
  const response = await api.timeline({
    source: SCRIPT_BINDING_SOURCE, mode: "detail", identity: loadAccountIdentity(SCRIPT_BINDING_SOURCE),
    record: { waybill: order, companyCode: JING_DONG_ACCOUNT_CP_CODE, provider: JING_DONG_ACCOUNT_PROVIDER,
      name: JING_DONG_ACCOUNT_NAME, stateNumber: 0, updateTime: "", phone: "", channel: 2 },
  });
  if (signal.aborted) return;
  const result = parseJdOrderSupplement(response, order);
  if (!result) return;
  const { parcel } = result;
  const now = Date.now();
  const details = parcel.tracks.filter(track => !isJingDongOrderCompletionText(track.detail, order));
  // This manual query is tied to the order. A number in its text must not reassign the shipment.
  const incoming = shipmentFromAccountParcel({ ...parcel, tracks: details,
    latestDetail: details[0]?.detail ?? "", latestTimeText: details[0]?.timeText || result.updateTime }, [phone], now);
  if (!incoming || incoming.identity.id !== row.identity.id || incoming.identity.sender) return;
  const tracks = timedTracks(incoming.timeline.tracks);
  const status = accountParcelStructuredSemantic(parcel);
  let shipment = status && status !== "UNKNOWN"
    ? keepPlatformFields(row, applyTargetedAccountShipment(row,
        asAccountDetailObservation(row, { ...incoming, identity: row.identity }), now))
    : row;
  const at = result.deliveryEstimateObservedAt === undefined ? now : cloudRecordTime(result.deliveryEstimateObservedAt, now);
  const estimate = at && normalizeParcelDeliveryEstimate(result.deliveryEstimate, at);
  if (at && estimate && deliveryEstimateApplies(shipment) && (!displayedPlatformFields(shipment, now).estimate ||
      result.deliveryEstimateObservedAt !== undefined && at > (shipment.platformFields?.estimate?.capturedAtMs ?? 0))) {
    shipment = enrichPlatformParcel(shipment, { source: "jingdong", waybill: "", orderIds: [order], estimate }, at);
  }
  return { shipment, tracks };
}

export async function refreshAccountParcel(
  shipment: Shipment,
  deadlineAtMs?: number,
  signal?: AbortSignal,
  onQueryAttempted?: (authorized: boolean) => void,
  options: Readonly<{ recognizeCarrier?: boolean; beforeQuery?: () => void }> = {},
): Promise<AccountParcelDto | null> {
  const source = shipment.identity.bindingSource;
  if (!source || shipment.identity.manuallyAdded) return null;
  requireScriptSource(source);
  if (!shipment.accountRecord) return null;
  assertWithinDeadline(deadlineAtMs);
  const api = accountApi(deadlineAtMs, signal, onQueryAttempted, options.beforeQuery);
  const response = await api.timeline({
    source: SCRIPT_BINDING_SOURCE,
    mode: "detail",
    identity: loadAccountIdentity(SCRIPT_BINDING_SOURCE),
    record: shipment.accountRecord,
  });
  const parcel = parseAccountTimelineResponse(SCRIPT_BINDING_SOURCE, response, {
    waybill: shipment.identity.sourceId,
    waybillAliases: normalizedProjectedWaybill(shipment.identity)
      ? [normalizedProjectedWaybill(shipment.identity)]
      : [],
    courierCode: shipment.identity.courierCode,
    rawCourierCode: shipment.identity.rawCourierCode,
    rawCompanyName: shipment.identity.rawCompanyName,
    companyName: shipment.identity.companyName,
    carrierNormalization: shipment.identity.carrierIsBuiltIn != null
      ? {
          standardCode: shipment.identity.carrierIsBuiltIn
            ? shipment.identity.courierCode
            : "",
          displayName: shipment.identity.carrierIsBuiltIn
            ? shipment.identity.companyName
            : "",
          kuaidi100Code: shipment.identity.carrierKuaidi100Code || "",
          isBuiltIn: shipment.identity.carrierIsBuiltIn === true,
          tableVersion: shipment.identity.carrierTableVersion ?? "",
        }
      : null,
    provider: shipment.identity.sourceProvider,
    phone: shipment.identity.phone,
  });
  // Detail responses may omit their identifier; the parser has already tied
  // that single response to the request's original account owner.
  const sameOrder = parcel && shipment.identity.accountOrder &&
    normalizeWaybill(parcel.ownerId) === normalizeWaybill(shipment.identity.sourceId) &&
    parcel.sourceProvider.toLowerCase() === String(shipment.identity.sourceProvider || "").toLowerCase();
  const orderParcel = sameOrder
    ? { ...parcel, accountOrder: true, orderId: shipment.identity.orderId || parcel.orderId,
        textIdentity: parcel.textIdentity || accountOrderTextIdentity(parcel.tracks),
        ...(shipment.identity.enhancedMode ? { enhancedMode: true as const,
          productImageURL: shipment.identity.productImageURL } : {}) }
    : parcel;
  // Restore identity before the shared parcel conversion sanitizes order completion;
  // ORDER scope alone cannot reject surviving structured carrier confirmation.
  // Query history must never inherit the feed history carried by list restoration.
  const resolved = orderParcel?.accountOrder && !orderParcel.textIdentity
    ? { ...accountParcelWithExistingProjection(orderParcel, [shipment]),
        projectionTimeline: orderParcel.projectionTimeline }
    : orderParcel;
  return resolved
    ? options.recognizeCarrier === false
      ? directAccountCarrierPresentation(withAccountOrderTextWaybill(resolved))
      : prepareAccountParcelCarrier(resolved, { deadlineAtMs, signal })
    : resolved;
}

export function accountExternalAppName(shipment: Shipment): string {
  if (
    shipment.identity.manuallyAdded ||
    shipment.identity.bindingSource !== SCRIPT_BINDING_SOURCE ||
    !shipment.accountRecord ||
    normalizeWaybill(shipment.accountRecord.waybill) !== shipment.identity.sourceId
  ) return "";
  const provider = String(shipment.identity.sourceProvider || "").toLowerCase();
  if (provider !== String(shipment.accountRecord.provider || "").toLowerCase()) return "";
  if (provider === "shunfeng") {
    return loadAccountAppRoutes(shipment.accountRecord).some((target) => target.kind === "sf") ? "顺丰" : "";
  }
  return provider === "jingdong" ? "京东" : provider === "cainiao" ? "菜鸟" : "";
}

function accountLinkMismatch(parcel: AccountParcelDto, record: AccountDetailRecord, boundPhones: readonly string[]) {
  if (parcel.ownerId !== record.waybill) return "record_missing";
  if (parcel.sourceProvider.toLowerCase() !== record.provider.toLowerCase()) return "provider_mismatch";
  if (parcel.rawCourierCode !== record.companyCode) return "carrier_mismatch";
  if (!record.phone || fullPhone(parcel, boundPhones) !== record.phone) return "binding_mismatch";
  return null;
}

export function accountListAppRoutes(parcels: readonly AccountParcelDto[], state: AppState) {
  const boundPhones = phones(state.bindings, SCRIPT_BINDING_SOURCE);
  return parcels.flatMap(parcel => {
    if (!parcel.appRoute) return [];
    const owner = state.shipments.find(item =>
      item.identity.bindingSource === SCRIPT_BINDING_SOURCE && !item.identity.manuallyAdded &&
      item.identity.sourceProvider?.toLowerCase() === parcel.sourceProvider.toLowerCase() &&
      item.accountRecord && !accountLinkMismatch(parcel, item.accountRecord, boundPhones));
    return owner?.accountRecord ? [{ record: owner.accountRecord, route: parcel.appRoute }] : [];
  });
}

/** App links belong to getList entries; /query may return tracks without their jumpList. */
export async function fetchAccountExternalAppRoutes(
  shipment: Shipment,
  signal: AbortSignal,
  binding: AccountBinding | undefined,
  readState: () => Pick<AppState, "bindings" | "shipments">,
  readCloudOrder?: () => string,
  guardJdFallback?: (current: () => boolean) => void,
): Promise<AccountAppTarget[]> {
  if (signal.aborted || !accountExternalAppName(shipment) || !shipment.accountRecord) return [];
  const startedAt = Date.now();
  const record = shipment.accountRecord;
  const context = {
    source: SCRIPT_BINDING_SOURCE,
    sourceProvider: record.provider.toLowerCase(),
    waybillTail: displayWaybill(shipment).slice(-4),
    carrierCode: shipment.identity.courierCode,
  } satisfies DiagnosticDetails;
  function currentPhones() {
    const { bindings, shipments } = readState();
    if (!binding || binding.source !== SCRIPT_BINDING_SOURCE || binding.phone !== record.phone ||
        !bindings.some(b => b.source === binding.source && b.phone === binding.phone && b.boundAtMs === binding.boundAtMs)) return [];
    const current = shipments.find(item => item.identity.id === shipment.identity.id);
    if (!current || !samePlatformTarget(shipment, current) || current.identity.manuallyAdded || current.identity.bindingSource !== SCRIPT_BINDING_SOURCE ||
        current.identity.sourceOwner !== shipment.identity.sourceOwner ||
        current.identity.sourceId !== shipment.identity.sourceId ||
        current.identity.accountOrder !== shipment.identity.accountOrder ||
        current.identity.orderId !== shipment.identity.orderId ||
        current.identity.phone !== shipment.identity.phone ||
        current.identity.sourceProvider?.toLowerCase() !== context.sourceProvider ||
        current.accountRecord?.provider.toLowerCase() !== context.sourceProvider ||
        current.accountRecord.waybill !== record.waybill || current.accountRecord.companyCode !== record.companyCode ||
        current.accountRecord.phone !== record.phone) return [];
    return phones(bindings, SCRIPT_BINDING_SOURCE);
  }
  const boundPhones = currentPhones();
  if (!boundPhones.length || (shipment.identity.phone && shipment.identity.phone !== record.phone) ||
      (shipment.identity.accountOrder && shipment.identity.orderId && shipment.identity.orderId !== record.waybill)) {
    writeDiagnostic("detail.external.routes", { ...context, result: "stale_target", records: 0 });
    return [];
  }
  const cached = loadAccountAppRoutes(record);
  // Only a source-issued link belongs in the route cache. A preflight never replaces it.
  const waybill = displayWaybill(shipment);
  function localOrder() {
    if (context.sourceProvider !== "jingdong" || shipment.identity.phone !== record.phone ||
        !/^1[3-9]\d{9}$/.test(record.phone) || shipment.identity.sourceId !== record.waybill) return "";
    if (!shipment.identity.accountOrder) return localJdOrders(readState()).get(waybill) || "";
    return shipment.identity.orderId === record.waybill &&
      isJingDongAccountOrder(record.waybill, record.provider, "", record.companyCode, record.name) ? record.waybill : "";
  }
  const local = localOrder();
  const cloudOrder = () => context.sourceProvider === "jingdong" && !shipment.identity.accountOrder && readCloudOrder
    ? jdOrderNumber(readCloudOrder(), waybill) : "";
  const order = local || cloudOrder();
  if (order) {
    const tracking = jdOrderTrackingTarget(order);
    const originals = cached.filter(link => link.kind === "jd" && link.url !== tracking.url);
    const recover = !originals.length && local && binding?.enhancedMode ? binding : undefined;
    if (!originals.length && !recover) {
      writeDiagnostic("detail.external.routes", { ...context, result: "jd_order_page", records: 1, durationMs: Date.now() - startedAt });
      return [tracking];
    }
    const generation = platformSession("jingdong")?.generation;
    const current = () => !signal.aborted && currentPhones().length > 0 &&
      generation === platformSession("jingdong")?.generation && (local ? localOrder() : cloudOrder()) === order &&
      JSON.stringify(loadAccountAppRoutes(record)) === JSON.stringify(cached) &&
      (!recover || readState().bindings.some(b => b.source === recover.source && b.phone === recover.phone &&
        b.enhancedMode && b.enhancedAtMs === recover.enhancedAtMs &&
        b.enhancedIdentityFingerprint === recover.enhancedIdentityFingerprint));
    // Remote order hints authorize a tap only. Never use them in platform requests.
    const check = local ? await checkJdOrderRoute(shipment, order, signal, current)
      : { result: "jd_order_page", attempted: 0, selected: true };
    if (!check || !current()) return [];
    guardJdFallback?.(current);
    if (!check.selected && recover) {
      try {
        const target = await enhancedJdAppTarget(recover, order, waybill, signal, current);
        if (!current()) return [];
        if (target && target.url !== tracking.url) {
          originals.push(target);
          saveAccountAppRoutes([{ record, route: { targets: [target], secretKey: "" } }]);
        }
      } catch (error) {
        if (signal.aborted) return [];
        writeDiagnostic(originals.length ? "detail.external.cache_failed" : "detail.external.request_failed",
          { ...context, stage: "v3_list", ...diagnosticErrorDetails(error) }, "warning");
        if (!originals.length && !current()) return [];
      }
    }
    const targets = check.selected || !originals.length ? [tracking, ...originals] : originals;
    writeDiagnostic("detail.external.routes", { ...context, ...check, stage: "jd_order_history",
      records: targets.length, durationMs: Date.now() - startedAt });
    return targets;
  }
  if (cached.length) {
    writeDiagnostic("detail.external.routes", { ...context, result: "cached", records: cached.length, durationMs: Date.now() - startedAt });
    return cached;
  }
  if (!/^1[3-9]\d{9}$/.test(record.phone)) return [];
  const request = { ...context, stage: "account_list", v5Bindings: boundPhones.length };
  try {
    // The provider can return an empty single-phone list while the home list includes the same parcel.
    const response = await accountApi(Date.now() + 15_000, signal).sync({
      source: SCRIPT_BINDING_SOURCE,
      identity: loadAccountIdentity(SCRIPT_BINDING_SOURCE),
      phones: boundPhones,
    });
    if (signal.aborted) return [];
    const parsed = parseAccountSyncResult(SCRIPT_BINDING_SOURCE, response);
    const parcel = parsed.parcels.find(item => item.ownerId === record.waybill);
    const latest = currentPhones();
    const mismatch = latest.length !== boundPhones.length || latest.some(phone => !boundPhones.includes(phone))
      ? "stale_target" : parcel ? accountLinkMismatch(parcel, record, boundPhones) : "record_missing";
    const route = mismatch ? undefined : parcel?.appRoute;
    const targets = route ? [...route.targets] : [];
    writeDiagnostic("detail.external.routes", {
      ...request, result: mismatch ?? (targets.length ? "ready" : parcel?.appLinksRejected ? "links_rejected" : "links_missing"),
      appLinkFailures: mismatch ? undefined : parcel?.appLinkFailures,
      records: targets.length, rawRecords: parsed.rawRecords, durationMs: Date.now() - startedAt,
    });
    if (route) {
      try {
        if (!saveAccountAppRoutes([{ record, route }])) return loadAccountAppRoutes(record);
      } catch (error) {
        writeDiagnostic("detail.external.cache_failed", { ...context, ...diagnosticErrorDetails(error) }, "warning");
      }
    }
    return targets;
  } catch (error) {
    if (!signal.aborted) writeDiagnostic("detail.external.request_failed", {
      ...request, ...diagnosticErrorDetails(error), durationMs: Date.now() - startedAt,
    }, "warning");
    throw error;
  }
}

function trustedRouteKind(
  parcel: AccountParcelDto,
): ShipmentRoute["kind"] | null {
  if (
    String(parcel.sourceProvider || "").trim().toLowerCase() !== "cainiao" ||
    !parcel.routeUrl
  ) return null;
  try {
    const host = new URL(parcel.routeUrl).hostname.toLowerCase();
    if (
      host === "cainiao.com" ||
      host.endsWith(".cainiao.com") ||
      host === "taobao.com" ||
      host.endsWith(".taobao.com")
    ) {
      return "cainiao";
    }
  } catch {
    return null;
  }
  return null;
}

function fullPhone(
  parcel: AccountParcelDto,
  boundPhones: readonly string[],
): string {
  const matched = matchBoundPhone(parcel, boundPhones);
  if (matched) return matched;
  const hasEvidence = [parcel.receiverPhone, parcel.senderPhone]
    .map(normalizePhoneEvidence)
    .some((value) => value.length >= 4);
  return !hasEvidence && boundPhones.length === 1 ? boundPhones[0] : "";
}

/**
 * Reattaches a confirmed order projection from its durable automatic-source
 * observation. The projected order can be presented by another canonical
 * waybill owner, so the top-level shipment id is not sufficient authority.
 */
export function accountParcelWithExistingProjection(
  parcel: AccountParcelDto,
  shipments: readonly Shipment[],
): AccountParcelDto {
  if (!parcel.accountOrder) return parcel;
  const ownerId = normalizeWaybill(parcel.ownerId);
  const expectedId = `${parcel.source}:account:${ownerId}`;
  const authorities = shipments.flatMap((shipment) => [
    ...(shipment.identity.id === expectedId
      ? [{
          identity: shipment.identity,
          sourceTimeline: shipment.sourceTimeline || shipment.timeline,
        }]
      : []),
    ...(shipment.automaticOwnership?.observations || [])
      .filter((observation) =>
        observation.bindingValid !== false &&
        observation.source === parcel.source &&
        observation.identity.id === expectedId
      )
      .map((observation) => ({
        identity: observation.identity,
        sourceTimeline: observation.sourceTimeline,
      })),
  ]);
  const projectedAuthority = authorities.find(({ identity }) =>
    identity.accountOrder &&
    identity.bindingSource === parcel.source &&
    normalizeWaybill(identity.sourceId) === ownerId &&
    Boolean(normalizedProjectedWaybill(identity))
  );
  const projectedIdentity = projectedAuthority?.identity;
  const projectedWaybill = normalizedProjectedWaybill(projectedIdentity);
  const previousImage = authorities.find(({ identity }) => identity.productImageURL)?.identity.productImageURL;
  if (parcel.enhancedMode && previousImage && previousImage !== parcel.productImageURL) parcel = { ...parcel, productImageURL: previousImage };
  // Feed text names only the waybill (跨端对齐裁决 #7, 2026-09-26): it no longer supplies or repairs a carrier.
  // A projection that already names its carrier without a code (a Kuaidi100 off-table name, or the raw code shown after
  // an exhausted recognition; 跨端对齐裁决 #29、32) keeps it: the order's own platform code (JDKD) is no carrier code for it.
  return projectedWaybill
    ? {
        ...parcel,
        waybill: projectedWaybill,
        ...(parcel.enhancedMode ? { enhancedWaybill: undefined } : {}),
        courierCode: projectedIdentity?.courierCode ||
          (String(projectedIdentity?.companyName || "").trim() ? "" : parcel.courierCode),
        companyName: projectedIdentity?.companyName || parcel.companyName,
        projectionTimeline:
          parcel.projectionTimeline || projectedAuthority?.sourceTimeline || null,
      }
    : parcel;
}

/**
 * Status and the list surface belong to the FEED source; the JD H5 package supplies tracks only
 * (user rule, restated 2026-09-04). A complete projection used to replace the account package
 * whole, taking its status with it — and the projection's own semantic is derived from the newest
 * node's text (`semanticFromText`), which AGENTS §9 forbids as status evidence in the first place.
 * Two signed-for rows fell to 暂无状态 that way, their delivery text unchanged.
 */
/**
 * 用户定 2026-09-04（§9 总纲）：feed 提供的每个字段都归 feed——状态、结构化状态时间、**列表头条**。
 * H5 只供轨迹。原先这里只把 semantic/statusEventAtMs 拿回来，头条与事件时间仍是 H5 的，于是出现
 * 「状态跟着 feed 推进、头条却停在抓取那一刻」——极兔那票停在 06:17 且越抓越旧（2026-09-04 观察）。
 */
function withAccountPresentation(
  projected: TimelinePackage,
  account: TimelinePackage | null,
  takesHeadline = true,
): TimelinePackage {
  if (!account) return projected;
  return {
    ...projected,
    semantic: account.semantic,
    statusEventAtMs: account.statusEventAtMs,
    structuredStatus: account.structuredStatus === true,
    ...statusProjectionFields(account, projected),
    latestTimeText: takesHeadline
      ? account.latestTimeText || projected.latestTimeText
      : projected.latestTimeText,
    latestDetail: takesHeadline
      ? account.latestDetail || projected.latestDetail
      : projected.latestDetail,
  };
}

/**
 * 列表这一行的结构化状态，取在 parcelToShipment 把未投影订单的「已揽收」压成「已下单」之前（压完以后行上
 * 只剩 ORDERED，也不再挂 normalizedStatus）。首页投影门问的是承运商揽收了没有，要看压之前的这一个
 * （2026-09-24）。结构化的判据与 parcelToShipment 的 structuredStatus 相同；不是结构化的返回 null。
 */
export function accountParcelStructuredSemantic(parcel: AccountParcelDto): StatusSemantic | null {
  if (parcel.normalizedStatus) {
    return parcel.normalizedStatus.structured ? parcel.normalizedStatus.semantic : null;
  }
  const semantic = parcel.semantic;
  const coded = parcel.source === "interface5"
    ? semanticFromAccountState(parcel.sourceStateCode, "")
    : semanticFromStored(parcel.sourceStateCode, "");
  return semantic !== "UNKNOWN" && semantic === coded ? semantic : null;
}

const STORED_LIST_SEMANTICS = new Set<StatusSemantic>([
  "CANCELLED", "DANGER", "ORDERED", "SHIPPED", "PICKED", "TRANSIT", "DELIVERY", "WAITING_PICKUP", "COMPLETED",
]);

/** Records the list row's pre-clamp structured status on the row it produced (audit L8). */
export function withListStructuredSemantic(shipment: Shipment, parcel: AccountParcelDto): Shipment {
  const semantic = parcel.source === "interface5" ? accountParcelStructuredSemantic(parcel) : null;
  if ((shipment.listStructuredSemantic ?? null) === semantic) return shipment;
  const next = { ...shipment };
  if (semantic) next.listStructuredSemantic = semantic;
  else delete next.listStructuredSemantic;
  return next;
}

/**
 * 存盘行的列表结构化状态（2026-09-24，首页存盘行投影用）。存盘时未投影订单行的「已揽收」已被压成「已下单」、
 * normalizedStatus 也不再挂，从行上重建的 parcel 交给 accountParcelStructuredSemantic 只会得到 null；列表那一行
 * 原始的接口 5 状态码还在 accountRecord.stateNumber 里（101…111，与 Worker 小米映射同一张表：103 揽收、
 * 104 运输、105 派送、106 待取件）。不是接口 5、没有记录或状态码不认识时返回 null。
 */
export function storedAccountListStructuredSemantic(shipment: Shipment): StatusSemantic | null {
  const record = shipment.accountRecord;
  if (!record || shipment.identity.bindingSource !== "interface5") return null;
  // The Worker's own pre-clamp status, stored by the list sync (audit L8): it carries the Worker's rules
  // that the raw state code alone does not.
  const stored = shipment.listStructuredSemantic;
  if (stored && STORED_LIST_SEMANTICS.has(stored)) return stored;
  const code = Number(record.stateNumber);
  if (!Number.isInteger(code) || code <= 0) return null;
  const semantic = semanticFromAccountState(code, "");
  return semantic === "UNKNOWN" ? null : semantic;
}

export function parcelToShipment(
  parcel: AccountParcelDto,
  boundPhones: readonly string[],
  now = Date.now(),
): Shipment | null {
  // Identity extraction is independent of shipment status and history completeness.
  return shipmentFromAccountParcel(withAccountOrderTextWaybill(parcel), boundPhones, now);
}

function shipmentFromAccountParcel(parcel: AccountParcelDto, boundPhones: readonly string[], now: number): Shipment | null {
  const ownerId = normalizeWaybill(parcel.ownerId);
  const displayWaybill = normalizeWaybill(parcel.waybill);
  if (!ownerId || !displayWaybill) return null;
  const associatedPhone = fullPhone(parcel, boundPhones);
  if (!associatedPhone) return null;
  const tracks: TrackNode[] = parcel.tracks
    .map((track) => ({
      timeText: track.timeText,
      timeMs: parseProviderTime(track.timeText),
      detail: track.detail,
      statusCode: track.statusCode,
      raw: { ...(track.statusCode ? { statusCode: track.statusCode } : {}),
        ...(track.normalizedStatus ? { normalizedStatus: track.normalizedStatus } : {}),
        _pipiStatusSource: parcel.source },
    }))
    .filter((track) => Boolean(track.detail));
  const latest = tracks.find((track) => track.timeMs != null) || tracks[0];
  const unprojectedOrder = parcel.accountOrder && displayWaybill === ownerId;
  const node = !parcel.normalizedStatus && parcel.semantic === "UNKNOWN" ? latestEventEvidence(tracks) : null;
  const reported = node?.semantic ?? parcel.semantic;
  const semantic = unprojectedOrder && reported === "PICKED" ? "ORDERED" : reported;
  const routeKind = trustedRouteKind(parcel);
  const projectedPresentation = parcel.accountOrder && !unprojectedOrder
    ? projectedCarrierPresentation(
        displayWaybill,
        parcel.courierCode,
        parcel.companyName,
      )
    : null;
  const courierCode = projectedPresentation?.courierCode ?? parcel.courierCode;
  const companyName = unprojectedOrder
    ? "京东购物"
    : projectedPresentation?.companyName ?? (parcel.companyName || courierCode);
  const accountTimeline = {
    provider: parcel.source,
    waybill: displayWaybill,
    courierCode,
    companyName,
    semantic,
    // Order identity still owns presentation until a carrier waybill is resolved.
    ...(parcel.normalizedStatus?.semantic === semantic ? { normalizedStatus: parcel.normalizedStatus } : {}),
    structuredStatus: parcel.normalizedStatus?.structured ?? (semantic !== "UNKNOWN" && (node != null || semantic === (
      parcel.source === "interface5"
        ? semanticFromAccountState(parcel.sourceStateCode, "")
        : semanticFromStored(parcel.sourceStateCode, "")
    ))),
    statusEventAtMs: semantic === "UNKNOWN" ? null : parcel.normalizedStatus ? parcel.normalizedStatus.eventAtMs || null
      : node?.eventAtMs ?? (latest?.timeMs || parseProviderTime(parcel.latestTimeText)),
    latestTimeText: latest?.timeText || parcel.latestTimeText,
    latestDetail: latest?.detail || parcel.latestDetail,
    tracks,
    successAtMs: now,
  } satisfies Shipment["timeline"];
  const projectionTimeline = parcel.projectionTimeline &&
      normalizeWaybill(parcel.projectionTimeline.waybill) === displayWaybill
    ? {
        ...parcel.projectionTimeline,
        provider: parcel.source,
        waybill: displayWaybill,
        courierCode,
        companyName,
      }
    : null;
  // Keep the list snapshot separate from projected H5 history. An H5-only clock cannot
  // make the current list response look stale when restoring a known waybill.
  const split = projectionTimeline ? splitJingDongH5Nodes(projectionTimeline) : null;
  const carriedFeed = split?.feed || null;
  const orderScopedCompletion = parcel.normalizedStatusScope === "ORDER" &&
    accountTimeline.semantic === "COMPLETED";
  const projectionIdentity = {
    accountOrder: parcel.accountOrder,
    manuallyAdded: false,
    bindingSource: parcel.source,
    sourceProvider: parcel.sourceProvider,
    sourceId: ownerId,
    orderId: parcel.orderId || (parcel.accountOrder ? ownerId : ""),
    projectedWaybill: unprojectedOrder ? "" : displayWaybill,
  };
  const sanitizedAccountTimeline = withoutJingDongOrderCompletion(
    accountTimeline, projectionIdentity, orderScopedCompletion,
  );
  // v5 list scope follows the order-number identity, including real 107 delivery
  // events. Keep inferred order completion and rejected shopping-review evidence
  // from advancing a projected parcel, without rejecting structured delivery confirmation.
  const orderCompletion = orderScopedCompletion && (
    !accountTimeline.structuredStatus || sanitizedAccountTimeline.semantic !== "COMPLETED"
  );
  const summaryParticipates = !carriedFeed || (!orderCompletion && (
    (parcel.source === "interface5" && carriedFeed.semantic === accountTimeline.semantic) ||
    !timedTracks(carriedFeed.tracks).length ||
    parcel.normalizedStatusScope === "SHIPMENT" ||
    incomingStatusAdvances(carriedFeed.semantic, accountTimeline.semantic)
  ));
  const timeline = !carriedFeed
    ? sanitizedAccountTimeline
    : summaryParticipates
      ? withAccountPresentation(
          mergeTimelinePackage(
            split?.jdH5 && !carriedFeed.tracks.length && carriedFeed.structuredStatus !== true
              ? null : withoutJingDongOrderCompletion(carriedFeed, projectionIdentity),
            sanitizedAccountTimeline,
            parcel.source !== "interface5",
          ),
          sanitizedAccountTimeline,
        )
      : withoutJingDongOrderCompletion(carriedFeed, projectionIdentity);
  const projectedJingDongH5 = split?.jdH5 && split.jdH5.complete === true &&
      timedTracks(split.jdH5.tracks).length
    ? split.jdH5
    : null;
  const normalizedStatusScope = parcel.normalizedStatusScope;
  const statusPresentation =
      parcel.normalizedStatusSemantic && parcel.normalizedStatusText &&
      normalizedStatusScope === "ORDER" && unprojectedOrder
    ? {
        scope: normalizedStatusScope,
        semantic: parcel.normalizedStatusSemantic,
        text: parcel.normalizedStatusText,
      } as const
    : undefined;
  return {
    identity: {
      id: `${parcel.source}:account:${ownerId}`,
      bindingSource: parcel.source,
      sourceOwner: parcel.accountOrder ? `${parcel.source}:order` : parcel.source,
      sourceId: ownerId,
      phoneTail: associatedPhone.slice(-4),
      phone: associatedPhone,
      courierCode,
      rawCourierCode: parcel.rawCourierCode,
      rawCompanyName: parcel.rawCompanyName,
      companyName,
      carrierIsBuiltIn: parcel.carrierNormalization?.isBuiltIn,
      carrierKuaidi100Code: parcel.carrierNormalization?.kuaidi100Code,
      carrierTableVersion: parcel.carrierNormalization?.tableVersion,
      sourceProvider: parcel.sourceProvider,
      // Xiaomi ExpressUtils.isSelfSend uses exact bound-phone membership.
      sender: parcel.source === "interface5"
        ? Boolean(parcel.senderPhone && boundPhones.includes(parcel.senderPhone))
        : undefined,
      orderId: parcel.accountOrder ? parcel.orderId || ownerId : "",
      ...(parcel.enhancedMode ? { enhancedMode: true as const } : {}),
      ...(parcel.productImageURL ? { productImageURL: parcel.productImageURL } : {}),
      projectedWaybill: parcel.accountOrder && !unprojectedOrder
        ? displayWaybill
        : "",
      accountOrder: parcel.accountOrder,
      manuallyAdded: false,
      createdAtMs: now,
    },
    timeline,
    sourceTimeline: timeline,
    manualTimelines: projectedJingDongH5
      ? [projectedJingDongH5]
      : parcel.enhancedMode && parcel.enhancedCainiaoTimeline
        ? [{ ...parcel.enhancedCainiaoTimeline, waybill: displayWaybill, courierCode, companyName }]
        : [],
    statusPresentation,
    route: routeKind ? { kind: routeKind, source: parcel.source } : null,
    accountRecord: detailRecord(parcel, associatedPhone),
    updatedAtMs: now,
  };
}

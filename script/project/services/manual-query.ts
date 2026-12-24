/**
 * Pipi Deliveries iOS 按运单手动查询与补查链执行器（AGENTS §9）。
 *
 * - **执行顺序**：先刷 Online（`v6_query`）同源缓存 -> 缺少起始节点时并发执行白名单主轮（Moto / K100 H5）->
 *   仍无起始证据时执行付费快递鸟兜底；各手动源仅合并自身同源缓存，严禁跨源拼接节点。
 * - **预算与冷却**：单级请求受 15 秒截止时间与各自冷却/风控门禁约束，首次查件支持 Picker 详情预览后再单事务正式入库。
 * - **跨端对等文件**：Pipi `ExpressPoller.java`、Lite `ExpressManualChain.java`、Bot `pipi-bot/bot/express.py`。
 */
import type { AbortSignal } from "scripting";
import { parcelPrivacyExtension } from "./parcel-cloud-sync";
import { pddQueryPhoneTails, platformSession } from "./platform-accounts";
import { needsManualPhoneTail } from "./jt-h5";
import { TIMELINE_SLOT } from "./timeline-slot";
import type {
  AccountBinding,
  BindingSource,
  PendingManualQuery,
  Shipment,
} from "../models";
import { requireScriptSource } from "./script-source";
import {
  asPlainObject as jsonObject,
  cleanString as text,
  firstCleanString as firstText,
} from "./value-guards";
import { GatewayError, postGateway } from "./gateway";
import {
  manualTimelineIsComplete,
  normalizeWaybill,
  timedTracks,
  waybillSuffix,
} from "./status";
import {
  assertWithinDeadline,
  OperationTimeoutError,
  remainingTimeoutMs,
} from "./deadline";
import {
  decodeMeizuEnvelope,
  kuaidi100PhoneRejected,
  parseKdniaoTimeline,
  parseKuaidi100Timeline,
  parseMeizuTimeline,
  parseMotoTimeline,
  rejectKuaidi100Response,
  type JsonObject,
  type ParsedManualTimeline,
} from "./manual-query-parser";
import {
  applyManualShipment,
  displayWaybill,
  hasPickerTimelineStart,
  hasTimelineStartBeforeKdniao,
} from "./shipment-policy";
import {
  normalizeCarrierCode,
  resolveCarrierCpCode,
  resolveCarrierKuaidi100Code,
  resolveCarrierQuery,
  queryPhoneTails,
  type CarrierQueryRecord,
} from "./carrier-query";
import { projectedCarrierPresentation } from "./carrier-presentation";
import {
  hasPersistentTracking,
  MANUAL_SOURCE_BUDGET_MS,
  queryManualSourceChain,
} from "./manual-query-order";
import { recognizeNonSyncCarrier } from "./carrier-recognition";
import {
  createDiagnosticFlowId,
  diagnosticErrorDetails,
  openStageCancellationEnd,
  writeDiagnostic,
  type StageCancellationEnd,
} from "./logger";
import {
  recordRefreshProviderResult,
  refreshProviderDue,
  type RefreshProvider,
  type RefreshProviderResult,
} from "./refresh-runtime-state";

class ManualQueryError extends Error {
  constructor(
    message: string,
    readonly needsPhoneTail = false,
    readonly code = "",
    readonly retryable = false,
  ) {
    super(message);
    this.name = "ManualQueryError";
  }
}

function decodedJsonObject(value: unknown): JsonObject {
  if (typeof value === "string") {
    try {
      return jsonObject(JSON.parse(value));
    } catch {
      return {};
    }
  }
  return jsonObject(value);
}

const MEIZU_IDENTITY_MAX_DEPTH = 12;

function collectMeizuWaybillIdentities(
  raw: unknown,
  identities: Set<string>,
  depth = 0,
): void {
  if (raw == null || depth > MEIZU_IDENTITY_MAX_DEPTH) return;
  const decoded = decodeMeizuEnvelope(raw);
  if (Array.isArray(decoded)) {
    for (const value of decoded) {
      collectMeizuWaybillIdentities(value, identities, depth + 1);
    }
    return;
  }
  if (!decoded || typeof decoded !== "object") return;
  const object = decoded as JsonObject;
  for (const field of ["nu", "mailNo"]) {
    const value = object[field];
    if (typeof value !== "string" && typeof value !== "number") continue;
    const identity = normalizeWaybill(String(value));
    if (identity) identities.add(identity);
  }
  for (const value of Object.values(object)) {
    collectMeizuWaybillIdentities(value, identities, depth + 1);
  }
}

function canonicalCarrierIdentity(value: string): string {
  const code = String(value || "").trim();
  if (!code) return "";
  return (
    resolveCarrierQuery(code) ||
    resolveCarrierCpCode(code) ||
    resolveCarrierKuaidi100Code(code)
  )?.standardCode || normalizeCarrierCode(code);
}

type ManualGatewayPost = (
  route: string,
  payload: Record<string, unknown>,
  options?: {
    timeoutMs?: number;
    deadlineAtMs?: number;
    signal?: AbortSignal;
    onQueryAttempted?: (authorized: boolean) => void;
    beforeQuery?: () => void;
  },
) => Promise<JsonObject>;

export type ManualSourceDependencies = Readonly<{
  post?: ManualGatewayPost;
  now?: () => number;
}>;

function sourcePost(dependencies?: ManualSourceDependencies): ManualGatewayPost {
  return dependencies?.post || ((route, payload, options) =>
    postGateway<JsonObject>(route, payload, options));
}

function sourceNow(dependencies?: ManualSourceDependencies): number {
  return (dependencies?.now || Date.now)();
}

function responseCode(root: JsonObject): number | null {
  const value = root.code;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const candidate = text(value);
  return /^-?\d+$/.test(candidate) ? Number(candidate) : null;
}

export type ManualCarrierDetection = {
  courierCode: string;
  companyName: string;
  requiresPhoneTail: boolean;
};

/**
 * The carrier of a waybill the app already holds, without asking anyone.
 *
 * Recognition is a network question about an unknown number; a waybill already sitting in the
 * list is not unknown. Skipping straight to what is stored also survives a recognition cache that
 * has burnt this waybill to a terminal verdict (真机 2026-09-19: 韵达快递 with eight tracks on
 * screen while the search chip stayed empty).
 */
export function storedCarrierDetection(
  waybillInput: string,
  shipments: readonly Shipment[],
): ManualCarrierDetection | null {
  const waybill = normalizeWaybill(waybillInput);
  if (!waybill) return null;
  for (const shipment of shipments) {
    if (normalizeWaybill(displayWaybill(shipment)) !== waybill) continue;
    const carrier = resolveCarrierQuery(shipment.identity.courierCode);
    if (!carrier) continue;
    return {
      courierCode: carrier.standardCode,
      companyName: carrier.displayName,
      requiresPhoneTail: carrier.requiresPhoneTail || false,
    };
  }
  return null;
}

export type ManualCarrierDetector = (
  waybill: string,
  options?: Readonly<{ deadlineAtMs?: number; signal?: AbortSignal }>,
) => Promise<ManualCarrierDetection | null>;

export async function detectManualCarrier(
  waybillInput: string,
  options: Readonly<{ deadlineAtMs?: number; signal?: AbortSignal; allowPaidClassify?: boolean }> = {},
): Promise<ManualCarrierDetection | null> {
  const waybill = normalizeWaybill(waybillInput);
  if (waybill.length < 6) return null;

  const recognition = await recognizeNonSyncCarrier(waybill, {
    deadlineAtMs: options.deadlineAtMs,
    signal: options.signal,
    allowPaidClassify: options.allowPaidClassify,
  });
  const carrier = recognition.normalization
    ? resolveCarrierQuery(recognition.normalization.standardCode)
    : null;
  // 表外承运商（用户 2026-09-26，跨端对齐裁决 #29）：快递100 认得出、内置表里没有，只显示它给的名字，不参与派单。
  const offTableName = String(recognition.displayName || "").trim();
  if (!carrier && offTableName) {
    return { courierCode: "", companyName: offTableName, requiresPhoneTail: false };
  }
  if (!carrier) return null;
  const presentation = projectedCarrierPresentation(
    waybill,
    carrier.standardCode,
    recognition.normalization?.displayName || carrier.displayName,
  );
  if (!presentation.companyName || presentation.companyName === "快递") {
    return null;
  }
  return {
    courierCode: presentation.courierCode || carrier.standardCode,
    companyName: presentation.companyName,
    requiresPhoneTail: carrier?.requiresPhoneTail || false,
  };
}

export class ManualCarrierDetectionCoordinator {
  private readonly inFlight = new Map<
    string,
    { task: Promise<ManualCarrierDetection | null>; signal?: AbortSignal }
  >();
  private lastResolved: Readonly<{
    waybill: string;
    value: ManualCarrierDetection;
  }> | null = null;

  constructor(private readonly detect: ManualCarrierDetector = detectManualCarrier) {}

  resolve(
    waybillInput: string,
    options: Readonly<{ deadlineAtMs?: number; signal?: AbortSignal }> = {},
  ): Promise<ManualCarrierDetection | null> {
    const waybill = normalizeWaybill(waybillInput);
    if (waybill.length < 6 || options.signal?.aborted) return Promise.resolve(null);
    if (this.lastResolved?.waybill === waybill) {
      return Promise.resolve(this.lastResolved.value);
    }
    const existing = this.inFlight.get(waybill);
    if (existing && !existing.signal?.aborted) return existing.task;
    const task = this.detect(waybill, options)
      .then((value) => {
        if (value && !options.signal?.aborted) this.lastResolved = { waybill, value };
        return value;
      })
      .finally(() => {
        if (this.inFlight.get(waybill)?.task === task) this.inFlight.delete(waybill);
      });
    this.inFlight.set(waybill, { task, signal: options.signal });
    return task;
  }
}

export async function refreshPendingCarrierPresentation(
  pending: PendingManualQuery,
  options: Readonly<{
    deadlineAtMs?: number;
    signal?: AbortSignal;
    detect?: ManualCarrierDetector;
  }> = {},
): Promise<PendingManualQuery> {
  try {
    const presentation = await (options.detect || detectManualCarrier)(
      pending.waybill,
      { deadlineAtMs: options.deadlineAtMs, signal: options.signal },
    );
    if (!presentation) return pending;
    const recognizedCarrier = resolveCarrierQuery(presentation.courierCode);
    return {
      ...pending,
      courierCode: presentation.courierCode,
      rawCourierCode:
        pending.rawCourierCode || recognizedCarrier?.standardCode || "",
      companyName: presentation.companyName,
    };
  } catch (error) {
    if (error instanceof OperationTimeoutError || options.signal?.aborted) {
      throw new OperationTimeoutError();
    }
    return pending;
  }
}

function shipmentFromTimeline(input: {
  waybill: string;
  phoneTail: string;
  rawCourierCode: string;
  providerRawCourierCode?: string;
  courierCode: string;
  companyName: string;
  bindingSource: BindingSource | null;
  provider: string;
  complete: boolean;
  parsed: ParsedManualTimeline;
  successAtMs?: number;
}): Shipment {
  const now = input.successAtMs ?? Date.now();
  const timeline = {
    provider: input.provider,
    complete: input.complete,
    structuredStatus: input.parsed.hasStructuredStatus,
    waybill: input.waybill,
    ...(input.providerRawCourierCode
      ? { rawCourierCode: input.providerRawCourierCode }
      : {}),
    courierCode: input.courierCode,
    companyName: input.companyName,
    semantic: input.parsed.semantic,
    statusEventAtMs: input.parsed.statusEventAtMs,
    normalizedStatus: input.parsed.normalizedStatus,
    latestTimeText: input.parsed.latestTimeText,
    latestDetail: input.parsed.latestDetail,
    tracks: input.parsed.tracks,
    successAtMs: now,
  } satisfies Shipment["timeline"];
  return {
    identity: {
      id: `${input.bindingSource || "legacy"}:manual:${input.waybill}`,
      bindingSource: input.bindingSource,
      sourceOwner: "manual",
      sourceId: input.waybill,
      phoneTail: input.phoneTail,
      courierCode: input.courierCode,
      rawCourierCode: input.rawCourierCode,
      companyName: input.companyName,
      manuallyAdded: true,
      createdAtMs: now,
    },
    timeline,
    sourceTimeline: null,
    manualTimelines: [timeline],
    updatedAtMs: now,
  };
}

async function queryCandidate(
  waybill: string,
  phoneTail: string,
  identityPhoneTail: string,
  protocolCode: string,
  rawCourierCode: string,
  companyNameHint: string,
  bindingSource: BindingSource | null,
  deadlineAtMs?: number,
  signal?: AbortSignal,
  dependencies?: ManualSourceDependencies,
): Promise<Shipment> {
  assertWithinDeadline(deadlineAtMs);
  const root = await sourcePost(dependencies)("/api/express/timeline/preferred", {
    waybill,
    companyCode: protocolCode,
    phone: phoneTail,
  }, {
    timeoutMs: remainingTimeoutMs(deadlineAtMs, 30_000),
    deadlineAtMs,
    signal,
  }).catch(error => {
    if (error instanceof GatewayError && error.gatewayCode === "phone_verification_required") {
      throw new ManualQueryError(phoneTail ? "手机尾号不正确，请重新输入" : "请输入手机尾号", true, "phone_tail");
    }
    throw error;
  });
  const phoneRejected = kuaidi100PhoneRejected(root);
  if (rejectKuaidi100Response(root)) {
    if (phoneRejected) {
      throw new ManualQueryError(
        phoneTail ? "手机尾号不正确，请重新输入" : "请输入手机尾号",
        true,
      );
    }
    throw new ManualQueryError(
      "查询失败，请稍后重试",
      false,
      "upstream_rejected",
    );
  }
  const parsed = parseKuaidi100Timeline(root);
  const providerRawCourierCode = firstText(
    root,
    "companyCode",
    "comCode",
    "com",
  );
  const returnedCode = providerRawCourierCode || rawCourierCode;
  const returnedCarrier = resolveCarrierKuaidi100Code(returnedCode);
  const resolvedCode = returnedCarrier?.standardCode || returnedCode;
  // 2026-10-08 用户决定 #9（「显示和写入都先查表」）：表内承运商写表名，上游名只用于表外承运商。
  const companyName = returnedCarrier?.displayName ||
    firstText(root, "companyName", "comName") || companyNameHint || resolvedCode;
  return shipmentFromTimeline({
    waybill,
    // A successful candidate proves query access, not the parcel's phone identity.
    phoneTail: identityPhoneTail,
    rawCourierCode: returnedCode,
    providerRawCourierCode,
    courierCode: resolvedCode,
    companyName,
    bindingSource,
    provider: "kuaidi100",
    complete: true,
    parsed,
    successAtMs: sourceNow(dependencies),
  });
}

async function queryCarrierCandidate(
  waybill: string,
  rawCourierCode: string,
  protocolCode: string,
  companyNameHint: string,
  bindingSource: BindingSource | null,
  explicitTail: string,
  boundTails: readonly string[],
  deadlineAtMs?: number,
  signal?: AbortSignal,
  dependencies?: ManualSourceDependencies,
): Promise<Shipment> {
  const carrier = resolveCarrierCpCode(rawCourierCode);
  const tails = queryPhoneTails(carrier, explicitTail, boundTails);
  if (carrier?.requiresPhoneTail && !tails.length) {
    throw new ManualQueryError("请输入手机尾号", true);
  }

  let lastError: unknown = null;
  const firstTail = carrier?.requiresPhoneTail ? null : tails[0] || "";
  if (firstTail != null) {
    try {
      return await queryCandidate(
        waybill,
        firstTail,
        explicitTail,
        protocolCode,
        rawCourierCode,
        companyNameHint,
        bindingSource,
        deadlineAtMs,
        signal,
        dependencies,
      );
    } catch (error) {
      if (!needsManualPhoneTail(error)) throw error;
      lastError = error;
    }
  }

  const suppliedTails = carrier?.requiresPhoneTail ? tails : tails.slice(1);
  if (!suppliedTails.length) {
    throw lastError instanceof Error
      ? lastError
      : new ManualQueryError("请输入手机尾号", true);
  }
  for (const phoneTail of suppliedTails) {
    assertWithinDeadline(deadlineAtMs);
    try {
      return await queryCandidate(
        waybill,
        phoneTail,
        explicitTail,
        protocolCode,
        rawCourierCode,
        companyNameHint,
        bindingSource,
        deadlineAtMs,
        signal,
        dependencies,
      );
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new ManualQueryError("请输入手机尾号", true);
}

export async function queryKuaidi100Shipment(input: {
  waybill: string;
  phoneTail?: string;
  rawCourierCode?: string;
  courierCode?: string;
  companyName?: string;
  bindingSource?: BindingSource | null;
  phoneTails?: readonly string[];
  deadlineAtMs?: number;
  signal?: AbortSignal;
  dependencies?: ManualSourceDependencies;
}): Promise<Shipment> {
  const waybill = normalizeWaybill(input.waybill);
  if (waybill.length < 6) throw new ManualQueryError("请输入有效的快递单号", false, "invalid_waybill");
  const explicitTail = String(input.phoneTail || "").trim();
  const boundTails: string[] = [];
  for (const candidate of input.phoneTails || []) {
    const tail = String(candidate || "").trim();
    if (!tail) continue;
    if (!/^\d{4}$/.test(tail)) throw new ManualQueryError("请输入 4 位手机尾号", true, "phone_tail");
    if (!boundTails.includes(tail)) boundTails.push(tail);
  }
  if (explicitTail && !/^\d{4}$/.test(explicitTail)) {
    throw new ManualQueryError("请输入 4 位手机尾号", true, "phone_tail");
  }
  // Carrier recognition is display-only. Only a raw carrier supplied by the
  // shipment/source may become an upstream timeline query parameter.
  const rawCourierCode = String(input.rawCourierCode || "").trim();
  const rawCarrier = resolveCarrierCpCode(rawCourierCode);
  if (!rawCarrier) {
    throw new ManualQueryError(
      "K100 查询缺少原始承运商代码",
      false,
      "invalid_company_code",
    );
  }
  const protocolCode = rawCarrier?.kuaidi100Code || "";
  return queryCarrierCandidate(
    waybill,
    rawCourierCode,
    protocolCode,
    String(input.companyName || "").trim(),
    input.bindingSource || null,
    explicitTail,
    boundTails,
    input.deadlineAtMs,
    input.signal,
    input.dependencies,
  );
}

type ManualSourceShipmentInput = Readonly<{
  waybill: string;
  diagnosticFlowId?: string;
  importTailSource?: "pdd_binding" | "pipi_binding";
  verificationOwner?: Shipment;
  phoneTail?: string;
  phoneTails?: readonly string[];
  rawCourierCode?: string;
  courierCode?: string;
  companyName?: string;
  bindingSource?: BindingSource | null;
  deadlineAtMs?: number;
  signal?: AbortSignal;
  dependencies?: ManualSourceDependencies;
  resolvedCarrier?: CarrierQueryRecord | null;
}>;

function manualInputCarrier(
  input: ManualSourceShipmentInput,
): CarrierQueryRecord | null {
  if (input.resolvedCarrier) return input.resolvedCarrier;
  const rawCode = String(input.rawCourierCode || "").trim();
  return rawCode
    ? resolveCarrierCpCode(rawCode)
    : resolveCarrierQuery(String(input.courierCode || ""));
}

function sourceIdentity(
  rawCode: string,
  responseCode: string,
  responseName: string,
  nameHint: string,
  fallbackCarrier: CarrierQueryRecord | null = null,
): {
  rawCourierCode: string;
  providerRawCourierCode: string;
  courierCode: string;
  companyName: string;
} {
  const returned = resolveCarrierCpCode(responseCode);
  const raw = fallbackCarrier || resolveCarrierCpCode(rawCode);
  const carrier = returned || raw;
  const courierCode = carrier?.standardCode || responseCode || rawCode;
  return {
    rawCourierCode: responseCode || rawCode,
    providerRawCourierCode: responseCode,
    courierCode,
    // 2026-10-08 用户决定 #9（「显示和写入都先查表」）：表内承运商写表名，上游名只用于表外承运商。
    companyName: carrier?.displayName || responseName || nameHint || courierCode,
  };
}

export async function queryMotoShipment(
  input: ManualSourceShipmentInput,
): Promise<Shipment> {
  const waybill = normalizeWaybill(input.waybill);
  const rawCourierCode = String(
    input.rawCourierCode || input.courierCode || "",
  ).trim();
  const carrier = resolveCarrierCpCode(rawCourierCode);
  if (!rawCourierCode || !carrier) {
    throw new ManualQueryError(
      "本地轨迹查询缺少原始承运商代码",
      false,
      "invalid_company_code",
    );
  }
  if (carrier.standardCode === "SF") {
    throw new ManualQueryError(
      "公开物流查询暂无轨迹",
      false,
      "unsupported_company_code",
    );
  }
  assertWithinDeadline(input.deadlineAtMs);
  const root = await sourcePost(input.dependencies)(
    "/api/express/timeline/public",
    { waybill, companyCode: rawCourierCode },
    {
      timeoutMs: remainingTimeoutMs(input.deadlineAtMs, MANUAL_SOURCE_BUDGET_MS),
      deadlineAtMs: input.deadlineAtMs,
      signal: input.signal,
    },
  ).catch((error) => {
    if (error instanceof GatewayError && error.gatewayCode === "phone_verification_required") {
      throw new ManualQueryError("请输入手机尾号", true, "phone_tail");
    }
    throw error;
  });
  const data = jsonObject(root.data);
  if (String(root.status ?? "").trim() !== "0" || !Object.keys(data).length) {
    const reason = firstText(root, "reason", "message", "msg", "errorMessage");
    const normalizedError = jsonObject(root.normalizedError);
    if (
      normalizedError.code === "phone_verification_required" ||
      (/手机号|手机尾号|手机后四位|电话号码|电话尾号|尾号|后四位|phone|customername/i.test(reason) &&
        /请输入|请填写|需填写|需要|必填|不能为空|未填|缺少|不匹配|不正确|错误|有误|验证失败|校验失败|校验不通过|required|missing|mismatch|does not match|incorrect|wrong|invalid|empty/i.test(reason))
    ) {
      throw new ManualQueryError("请输入手机尾号", true, "phone_tail");
    }
    throw new ManualQueryError(
      "本地轨迹查询失败",
      false,
      "upstream_rejected",
    );
  }
  const identity = sourceIdentity(
    rawCourierCode,
    firstText(data, "cpCode"),
    firstText(data, "cpName"),
    String(input.companyName || ""),
    carrier,
  );
  return shipmentFromTimeline({
    waybill,
    phoneTail: "",
    ...identity,
    bindingSource: input.bindingSource || null,
    provider: TIMELINE_SLOT.V4_QUERY,
    complete: false,
    parsed: parseMotoTimeline(root),
    successAtMs: sourceNow(input.dependencies),
  });
}

function trustedMeizuDetailUrl(value: unknown): string {
  const candidate = text(value);
  if (!candidate) return "";
  try {
    const url = new URL(candidate);
    const host = url.hostname.toLowerCase();
    return url.protocol === "https:" && (
      host === "kuaidi100.com" || host.endsWith(".kuaidi100.com")
    ) ? candidate : "";
  } catch {
    return "";
  }
}

async function queryMeizuShipmentOnce(
  input: ManualSourceShipmentInput,
  attempt: number,
): Promise<{ shipment: Shipment; routeUrl: string }> {
  const waybill = normalizeWaybill(input.waybill);
  const timelineProvider = "v6_query";
  assertWithinDeadline(input.deadlineAtMs);
  const startedAt = Date.now();
  let root: JsonObject | null = null;
  let requestError: unknown;
  try {
    root = await sourcePost(input.dependencies)(
      "/api/express/timeline/source",
      // The public refresh wire selects Online for add, detail and scheduled queries alike.
      { interface: "v6", mode: "refresh", waybill },
      {
        timeoutMs: remainingTimeoutMs(input.deadlineAtMs, MANUAL_SOURCE_BUDGET_MS),
        deadlineAtMs: input.deadlineAtMs,
        signal: input.signal,
      },
    );
  } catch (error) {
    requestError = error;
    throw error;
  } finally {
    const value = root && ("value" in root ? root.value : root.data);
    writeDiagnostic("manual.meizu.response", {
      flowId: input.diagnosticFlowId,
      waybillTail: waybillSuffix(waybill),
      carrierCode: input.courierCode || input.resolvedCarrier?.standardCode,
      stage: timelineProvider,
      timelineProvider,
      attempt,
      mode: "refresh",
      result: root ? "received" : "request_failed",
      ...(requestError ? diagnosticErrorDetails(requestError) : {}),
      ...(root ? { upstreamCode: responseCode(root) ?? undefined } : {}),
      ...(root ? {
        valueKind: value === undefined ? "missing" : value === null ? "null"
          : Array.isArray(value) ? "array" : typeof value,
        redirectPresent: typeof root.redirect === "string" && Boolean(root.redirect.trim()),
      } : {}),
      durationMs: Date.now() - startedAt,
    });
  }
  const code = responseCode(root);
  if (code != null && code !== 0 && code !== 200) {
    throw new ManualQueryError(
      "路由轨迹查询失败",
      false,
      "upstream_rejected",
      code === 503,
    );
  }
  const value = decodedJsonObject(root.value ?? root.data ?? root);
  if (!Object.keys(value).length) {
    throw new ManualQueryError("路由轨迹暂无数据", false, "no_result");
  }
  const returnedWaybills = new Set<string>();
  collectMeizuWaybillIdentities(root, returnedWaybills);
  if ([...returnedWaybills].some((returned) => returned !== waybill)) {
    throw new ManualQueryError(
      "路由轨迹返回的运单与查询不一致",
      false,
      "invalid_upstream_response",
    );
  }
  const identity = sourceIdentity(
    String(input.rawCourierCode || ""),
    firstText(value, "com", "cpCode"),
    firstText(value, "name", "cpName"),
    String(input.companyName || ""),
    manualInputCarrier(input),
  );
  const shipment = shipmentFromTimeline({
    waybill,
    phoneTail: "",
    ...identity,
    bindingSource: input.bindingSource || null,
    // Keep the existing same-source Meizu cache slot; a latest-event response stays partial.
    provider: TIMELINE_SLOT.V6_QUERY,
    complete: false,
    parsed: parseMeizuTimeline({ ...value, normalizedStatus: root.normalizedStatus ?? value.normalizedStatus }),
    successAtMs: sourceNow(input.dependencies),
  });
  return {
    shipment,
    routeUrl: trustedMeizuDetailUrl(firstText(value, "detailUrl", "url")),
  };
}

export async function queryMeizuShipment(
  input: ManualSourceShipmentInput,
): Promise<{ shipment: Shipment; routeUrl: string }> {
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await queryMeizuShipmentOnce(input, attempt + 1);
    } catch (error) {
      lastError = error;
      const details = diagnosticErrorDetails(error);
      const retriable = error instanceof ManualQueryError
        ? error.retryable || error.code === "no_result"
        : details.errorCategory === "network" || details.errorCategory === "service";
      if (!retriable || attempt > 0) throw error;
      if (input.signal?.aborted) throw error;
      assertWithinDeadline(input.deadlineAtMs);
    }
  }
  throw lastError;
}

export async function queryKdniaoShipment(
  input: ManualSourceShipmentInput,
): Promise<Shipment> {
  const waybill = normalizeWaybill(input.waybill);
  const carrier = manualInputCarrier(input);
  if (!carrier) {
    throw new ManualQueryError(
      "快递鸟缺少原始承运商代码",
      false,
      "invalid_company_code",
    );
  }
  const explicitTail = String(input.phoneTail || "").trim();
  const tails = carrier.requiresPhoneTail
    ? queryPhoneTails(carrier, explicitTail, input.phoneTails || [])
    : [""];
  if (carrier.requiresPhoneTail && !explicitTail) tails.unshift("");
  const owner = input.verificationOwner;
  const extension = carrier.requiresPhoneTail && owner && normalizeWaybill(displayWaybill(owner)) === waybill
    ? parcelPrivacyExtension(owner) : "";
  const accountTails = extension
    ? pddQueryPhoneTails(owner?.pddImport?.ownerKey || "", "", [], platformSession("pinduoduo")) : [];
  if (extension) {
    const ordered = queryPhoneTails(carrier, explicitTail, [extension, ...accountTails, ...input.phoneTails || []]);
    tails.splice(0, tails.length, ...ordered.slice(0, tails.length));
  }
  let lastPhoneError: ManualQueryError | null = null;
  const flowId = input.diagnosticFlowId || createDiagnosticFlowId("manual-query");
  for (const [retryCount, phoneTail] of tails.entries()) {
    assertWithinDeadline(input.deadlineAtMs);
    const startedAt = Date.now();
    let received = false;
    let root: JsonObject;
    try {
      root = await sourcePost(input.dependencies)(
        "/api/express/timeline/fallback",
        {
          waybill,
          shipperCode: carrier.standardCode,
          phone: carrier.requiresPhoneTail ? phoneTail : "",
        },
        {
          timeoutMs: remainingTimeoutMs(input.deadlineAtMs, MANUAL_SOURCE_BUDGET_MS),
          deadlineAtMs: input.deadlineAtMs,
          signal: input.signal,
        },
      );
      received = true;
    } catch (error) {
      // User 2026-10-02 「补：全不对时提示重新输入」: the Worker names a KDNiao phone-tail rejection, so a
      // wrong tail moves on to the next one and only a run of wrong tails asks for the tail again.
      if (carrier.requiresPhoneTail && error instanceof GatewayError
        && error.gatewayCode === "phone_verification_required") {
        received = true;
        lastPhoneError = new ManualQueryError(
          phoneTail ? "手机尾号不正确，请重新输入" : "请输入手机尾号",
          true,
          "phone_tail",
        );
        continue;
      }
      throw error;
    } finally {
      writeDiagnostic("manual.kdniao.request", {
        flowId, stage: TIMELINE_SLOT.KDNIAO, timelineProvider: TIMELINE_SLOT.KDNIAO,
        phoneTailIncluded: Boolean(phoneTail),
        phoneTailSource: !phoneTail ? "none" : phoneTail === explicitTail ? input.importTailSource ?? "parcel"
          : phoneTail === extension ? "pdd_privacy" : accountTails.includes(phoneTail) ? "pdd_binding" : "pipi_binding",
        phoneTailRetryCount: retryCount, durationMs: Date.now() - startedAt,
        result: received ? "received" : "request_failed",
      }, received ? "info" : "warning");
    }
    const reason = firstText(root, "reason", "message", "msg");
    const requiresPhone = carrier.requiresPhoneTail
      && /手机号|手机尾号|手机后四位|电话号码|电话尾号|尾号|后四位|phone|customername/i.test(reason)
      && /请输入|请填写|需填写|需要|必填|不能为空|未填|缺少|不匹配|不正确|错误|有误|验证失败|校验失败|校验不通过|required|missing|mismatch|does not match|incorrect|wrong|invalid|empty/i.test(reason);
    if (root.success !== true || (!Array.isArray(root.traces) || !root.traces.length) && requiresPhone) {
      if (requiresPhone) {
        lastPhoneError = new ManualQueryError(
          phoneTail ? "手机尾号不正确，请重新输入" : "请输入手机尾号",
          true,
        );
        continue;
      }
      throw new ManualQueryError(
        "快递鸟查询失败",
        false,
        "upstream_rejected",
      );
    }
    const returnedWaybill = normalizeWaybill(firstText(root, "logisticCode"));
    const returnedShipperCode = firstText(root, "shipperCode");
    if (
      !returnedWaybill ||
      returnedWaybill !== waybill ||
      !returnedShipperCode ||
      canonicalCarrierIdentity(returnedShipperCode) !==
        canonicalCarrierIdentity(carrier.standardCode)
    ) {
      throw new ManualQueryError(
        "快递鸟返回身份与查询不一致",
        false,
        "invalid_upstream_response",
      );
    }
    const source = sourceIdentity(
      String(input.rawCourierCode || ""),
      firstText(root, "shipperCode"),
      firstText(root, "companyName"),
      String(input.companyName || ""),
      carrier,
    );
    return shipmentFromTimeline({
      waybill,
      // KDNiao can return cached tracking for a trial tail; it cannot establish phone ownership.
      phoneTail: carrier.requiresPhoneTail ? explicitTail : "",
      ...source,
      bindingSource: input.bindingSource || null,
      provider: TIMELINE_SLOT.KDNIAO,
      complete: true,
      parsed: parseKdniaoTimeline(root),
      successAtMs: sourceNow(input.dependencies),
    });
  }
  throw lastPhoneError || new ManualQueryError("请输入手机尾号", true);
}

export type ManualQueryOutcome = {
  result?: "success" | "empty_response" | "query_failed" | "cooldown";
  shipment: Shipment | null;
  pending: PendingManualQuery | null;
  routeUrl: string;
  /**
   * 「没跑」和「跑了没结果」要分开（失败路径裁决：没跑过的一级不是失败）。全链都在冷却里时
   * 是 "cooldown"——上层既不 attempted++ 也不 failed++，整轮不该因此抬成 ERROR。
   */
  skipReason?: "cooldown";
};

export const SCRIPT_MANUAL_SOURCE_ACTIVATION = {
  local: true,
  route: true,
  fallback: true,
} as const;

function diagnosticManualProvider(value: unknown): string {
  const provider = String(value || "").trim().toLowerCase();
  return ({
    local: TIMELINE_SLOT.V4_QUERY,
    route: TIMELINE_SLOT.V6_QUERY,
    fallback: TIMELINE_SLOT.KDNIAO,
  } as Record<string, string>)[provider] || provider || "none";
}

export function allowsRouteCapabilityForSourceProvider(
  sourceProvider: unknown,
): boolean {
  const provider = String(sourceProvider || "").trim().toLowerCase();
  return !provider || provider === "shunfeng";
}

export function allowsLocalCapabilityForSourceProvider(
  sourceProvider: unknown,
): boolean {
  const provider = String(sourceProvider || "").trim().toLowerCase();
  return !provider || provider === "cainiao";
}

export function manualProviderSchedule(input: {
  source: BindingSource; waybill: string; rawCourierCode?: string;
  phoneTail?: string; sourceProvider?: string;
}) {
  return {
    key: `${input.source}:${normalizeWaybill(input.waybill)}`,
    identityFingerprint: [String(input.rawCourierCode || "").trim(),
      String(input.phoneTail || "").trim(), String(input.sourceProvider || "").trim().toLowerCase()].join(":"),
  };
}

export async function queryManualForSource(input: {
  source: BindingSource;
  bindings: readonly AccountBinding[];
  waybill: string;
  phoneTail?: string;
  importTailSource?: ManualSourceShipmentInput["importTailSource"];
  rawCourierCode?: string;
  courierCode?: string;
  companyName?: string;
  sourceProvider?: string;
  presentation?: ManualCarrierDetection | null;
  deadlineAtMs?: number;
  signal?: AbortSignal;
  includeKdniaoFallback?: boolean;
  fallbackOnly?: boolean;
  pickerOnly?: boolean;
  motoOnly?: boolean;
  currentShipment?: Shipment;
  verificationOwner?: Shipment;
  pickerFirst?: boolean;
  scheduled?: boolean;
  /** Record provider results in the refresh schedule even when `scheduled` does not gate them (owner 2026-11-10). */
  recordSchedule?: boolean;
  hostSafe?: boolean;
  dependencies?: ManualSourceDependencies;
  onQueryAttempted?: (authorized: boolean) => void;
  beforeQuery?: () => void;
  diagnosticFlowId?: string;
  diagnosticStage?: string;
}): Promise<ManualQueryOutcome> {
  requireScriptSource(input.source);
  const waybill = normalizeWaybill(input.waybill);
  // D109: a query refused before its source chain still ends with its own line (no waybill or tail is written).
  const rejectInput = (code: "invalid_waybill" | "phone_tail", message: string) => {
    writeDiagnostic("manual.query.completed", {
      flowId: input.diagnosticFlowId, source: input.source, stage: input.diagnosticStage || "manual_query",
      result: "invalid_input", failureCode: "invalid_input",
    });
    return new ManualQueryError(message, code === "phone_tail", code);
  };
  if (waybill.length < 6) throw rejectInput("invalid_waybill", "请输入有效的快递单号");
  const phoneTail = String(input.phoneTail || "").trim();
  if (phoneTail && !/^\d{4}$/.test(phoneTail)) {
    throw rejectInput("phone_tail", "请输入 4 位手机尾号");
  }

  const phoneTails = input.bindings.map((binding) => binding.phone.slice(-4));
  const sourceCarrierCode = String(input.rawCourierCode || "").trim();
  const recognizedCarrier = sourceCarrierCode
    ? null
    : resolveCarrierQuery(String(input.presentation?.courierCode || ""));
  // A first manual query has no source-owned carrier code yet. The detection result is
  // safe for dispatch only after it resolves back to an exact built-in carrier record.
  const rawCarrierCode = sourceCarrierCode || recognizedCarrier?.standardCode || "";
  let resolvedRawCarrier = sourceCarrierCode
    ? resolveCarrierCpCode(sourceCarrierCode)
    : recognizedCarrier;
  // Source routing and raw carrier normalization are separate authorities. A
  // Cainiao parcel carried by JD still uses Moto; only a JingDong-owned parcel
  // bypasses it for the K100 route.
  const isJingDongSource =
    String(input.sourceProvider || "").trim().toLowerCase() === "jingdong";
  if (isJingDongSource && !waybill.startsWith("JD") && resolvedRawCarrier?.standardCode === "JD") {
    const projectedCarrier = resolveCarrierQuery(String(input.presentation?.courierCode || input.courierCode || ""));
    // R-20: the account's JD platform code is not the carrier of its projected waybill.
    // Use the confirmed carrier for manual dispatch without changing the account query tuple.
    if (projectedCarrier && projectedCarrier.standardCode !== "JD") resolvedRawCarrier = projectedCarrier;
  }
  const diagnosticFlowId = input.diagnosticFlowId ||
    createDiagnosticFlowId("manual-query");
  const queryInput: ManualSourceShipmentInput = {
    waybill,
    diagnosticFlowId,
    phoneTail,
    importTailSource: input.importTailSource,
    verificationOwner: input.verificationOwner ?? input.currentShipment,
    phoneTails,
    rawCourierCode: rawCarrierCode,
    courierCode: input.presentation?.courierCode || input.courierCode,
    companyName: input.presentation?.companyName || input.companyName,
    bindingSource: input.source,
    deadlineAtMs: input.deadlineAtMs,
    signal: input.signal,
    dependencies: input.onQueryAttempted || input.beforeQuery
      ? { ...input.dependencies, post: (route, payload, options) =>
          sourcePost(input.dependencies)(route, payload, {
            ...options, onQueryAttempted: input.onQueryAttempted, beforeQuery: input.beforeQuery,
          }) }
      : input.dependencies,
    resolvedCarrier: resolvedRawCarrier,
  };
  const queryStartedAt = Date.now();
  const waybillTail = waybillSuffix(waybill);
  const diagnosticIdentity = {
    waybillTail,
    carrierCode: queryInput.courierCode || resolvedRawCarrier?.standardCode,
    sourceProvider: input.sourceProvider,
  };
  const routeTimelineProvider = "v6_query";
  const { key: scheduleKey, identityFingerprint } = manualProviderSchedule({
    ...input, waybill, rawCourierCode: rawCarrierCode, phoneTail,
  });
  const scheduledProvider = (source: "local" | "route" | "fallback"):
    RefreshProvider => source === "local"
      ? "moto"
      : source === "fallback"
        ? "kdniao"
        : isJingDongSource && !input.pickerOnly ? "kuaidi100" : "picker";
  const recordsSchedule = input.scheduled === true || input.recordSchedule === true;
  const providerEnabled = (source: "local" | "route" | "fallback") =>
    !input.scheduled || refreshProviderDue(
      scheduleKey,
      scheduledProvider(source),
      identityFingerprint,
    );

  const hasTimed = (shipment: Shipment | null): boolean =>
    Boolean(shipment && timedTracks(shipment.timeline.tracks).length);
  // 用户 2026-09-28 (log authorization): each started source's cancelled end, written before its flow's own end line.
  const sourceCancelled = new Map<string, StageCancellationEnd>();
  const selection = await queryManualSourceChain([
    {
      source: "local",
      enabled: SCRIPT_MANUAL_SOURCE_ACTIVATION.local &&
        providerEnabled("local") &&
        !input.fallbackOnly &&
        !input.pickerOnly &&
        !isJingDongSource &&
        (input.motoOnly === true ||
          allowsLocalCapabilityForSourceProvider(input.sourceProvider)),
      query: async (signal, deadlineAtMs) => ({ shipment: await queryMotoShipment({ ...queryInput, signal, deadlineAtMs }) }),
    },
    {
      source: "route",
      enabled: SCRIPT_MANUAL_SOURCE_ACTIVATION.route &&
        providerEnabled("route") &&
        !input.fallbackOnly &&
        !input.motoOnly &&
        !(input.hostSafe && isJingDongSource && !input.pickerOnly) &&
        (input.pickerOnly === true || isJingDongSource ||
          allowsRouteCapabilityForSourceProvider(input.sourceProvider)),
      query: async (signal, deadlineAtMs) => queryMeizuShipment({ ...queryInput, signal, deadlineAtMs }),
    },
    {
      source: "fallback",
      enabled: SCRIPT_MANUAL_SOURCE_ACTIVATION.fallback &&
        providerEnabled("fallback") &&
        input.includeKdniaoFallback === true,
      query: async (signal, deadlineAtMs) => ({ shipment: await queryKdniaoShipment({ ...queryInput, signal, deadlineAtMs }) }),
    },
  ], input.deadlineAtMs, (observation) => {
    const stage = observation.source === "route" ? routeTimelineProvider : observation.source;
    const timelineProvider = observation.source === "route" ? routeTimelineProvider
      : diagnosticManualProvider(observation.result?.shipment?.timeline.provider || observation.source);
    if (observation.phase === "started") {
      // D4 (owner 2026-11-21 「开始并入终态，卡住另记（推荐）」): a source writes no start line; its end line carries the
      // same identity and its duration.
      const startedAt = Date.now();
      sourceCancelled.set(observation.source, openStageCancellationEnd(diagnosticFlowId, input.signal, () =>
        // 用户 2026-09-28：cancelled by the parent refresh, the source still ends — diagnostics only, so it records
        // no provider result and leaves the provider's schedule alone.
        writeDiagnostic("manual.source.failed", {
          flowId: diagnosticFlowId,
          source: input.source,
          stage,
          ...diagnosticIdentity,
          timelineProvider,
          durationMs: Date.now() - startedAt,
          errorCategory: "cancelled",
        }, "warning")));
      return;
    }
    const cancelledEnd = sourceCancelled.get(observation.source);
    sourceCancelled.delete(observation.source);
    if (observation.phase === "cancelled") {
      cancelledEnd?.end();
      return;
    }
    cancelledEnd?.close();
    if (observation.error) {
      if (recordsSchedule) {
        const details = diagnosticErrorDetails(observation.error);
        const failure = String(details.failureCode || details.errorCategory || "");
        const result: RefreshProviderResult = failure === "invalid_query" ||
            failure === "phone_tail" || failure === "phone_verification_required"
          ? "invalid_query"
          : failure === "upstream_rejected" || failure === "upstream_business_error" || failure === "upstream"
            ? "upstream_rejected"
            : failure === "timeout"
              ? "timeout"
              : failure === "network"
                ? "network"
                : "failed";
        recordRefreshProviderResult({
          key: scheduleKey,
          provider: scheduledProvider(observation.source),
          identityFingerprint,
          result,
        });
      }
      writeDiagnostic("manual.source.failed", {
        flowId: diagnosticFlowId,
        source: input.source,
        stage,
        ...diagnosticIdentity,
        timelineProvider,
        durationMs: observation.durationMs,
        ...diagnosticErrorDetails(observation.error),
      }, "warning");
      return;
    }
    const timeline = observation.result?.shipment?.timeline || null;
    const trackCount = timeline ? timedTracks(timeline.tracks).length : 0;
    const statusOnly = !trackCount && timeline?.structuredStatus === true && timeline.semantic !== "UNKNOWN";
    const skipReason = observation.result?.skipReason || "no_timed_tracks";
    if (recordsSchedule) {
      recordRefreshProviderResult({
        key: scheduleKey,
        provider: scheduledProvider(observation.source),
        identityFingerprint,
        result: trackCount ? "success" : "no_result",
      });
    }
    writeDiagnostic(
      trackCount || statusOnly ? "manual.source.succeeded" : "manual.source.skipped",
      {
        flowId: diagnosticFlowId,
        source: input.source,
        stage,
        ...diagnosticIdentity,
        timelineProvider,
        durationMs: observation.durationMs,
        effectiveTrackCount: trackCount,
        statusSemantic: timeline?.semantic || "UNKNOWN",
        structuredStatus: timeline?.structuredStatus === true,
        result: trackCount
          ? manualTimelineIsComplete(timeline!) ? "complete" : "partial"
          : statusOnly ? "status_only" : skipReason,
      },
      trackCount || statusOnly || skipReason === "unsupported_carrier" ? "info" : "warning",
    );
  }, input.signal, (shipments, stage) => {
    let accumulated = input.currentShipment;
    for (const shipment of shipments) {
      accumulated = applyManualShipment(accumulated, shipment, Date.now());
    }
    return Boolean(
      accumulated && (stage === "picker"
        ? hasPickerTimelineStart(accumulated)
        : hasTimelineStartBeforeKdniao(accumulated)),
    );
  }, Boolean(input.pickerFirst)).catch((error: unknown) => {
    // D109: the chain itself failed (its deadline or cancellation); the query ends here before the error escapes.
    writeDiagnostic("manual.query.completed", {
      flowId: diagnosticFlowId, source: input.source, stage: input.diagnosticStage || "manual_query",
      ...diagnosticIdentity, durationMs: Date.now() - queryStartedAt,
      result: input.signal?.aborted ? "cancelled" : "failed", ...diagnosticErrorDetails(error),
    }, input.signal?.aborted ? "info" : "warning");
    throw error;
  });
  const {
    selected: selectedResult,
    selectedRouteUrl,
    successes,
    errors,
  } = selection;
  const selected = selectedResult
    ? {
        ...selectedResult,
        route: selectedRouteUrl
          ? { kind: "web" as const, source: input.source }
          : selectedResult.route,
        manualTimelines: successes.map((shipment) => shipment.timeline),
      }
    : null;
  const selectedTrackCount = selected
    ? timedTracks(selected.timeline.tracks).length
    : 0;
  const selectedStatusOnly = !selectedTrackCount && selected?.timeline.structuredStatus === true &&
    selected.timeline.semantic !== "UNKNOWN";
  const phoneError = !selected
    ? Object.values(errors).find(needsManualPhoneTail)
    : null;
  writeDiagnostic("manual.query.completed", {
    flowId: diagnosticFlowId,
    source: input.source,
    stage: input.diagnosticStage || "manual_query",
    ...diagnosticIdentity,
    timelineProvider: selectedTrackCount || selectedStatusOnly
      ? selected?.timeline.provider === TIMELINE_SLOT.V6_QUERY
        ? routeTimelineProvider : diagnosticManualProvider(selected?.timeline.provider)
      : "none",
    effectiveTrackCount: selectedTrackCount,
    selectionScope: "query_response",
    returnedTrackCount: selectedTrackCount,
    statusSemantic: selected?.timeline.semantic || "UNKNOWN",
    structuredStatus: selected?.timeline.structuredStatus === true,
    records: successes.length,
    // 这一层被允许跑的级数（顺丰在列表层只许跑 picker，京东不跑 moto…）。没有它，一条只跑了
    // 一级、那一级又没轨迹的记录看上去像整条链失败（用户 2026-09-08 看日志时的疑问）。
    attempted: selection.attemptedSources,
    durationMs: Date.now() - queryStartedAt,
    result: selectedTrackCount
      ? manualTimelineIsComplete(selected!.timeline) ? "complete" : "partial"
      : selectedStatusOnly ? "status_only"
      : selection.attemptedSources === 0 ? "cooldown"
      : Object.values(errors).some(Boolean) ? "query_failed" : "empty_response",
    // D109: a query that ends asking for the phone tail says so; the tail itself is never written.
    ...(phoneError instanceof Error ? { failureCode: "phone_tail" } : {}),
  }, selectedTrackCount || selectedStatusOnly ? "info" : "warning");
  if (phoneError instanceof Error) throw phoneError;
  if (selected && hasTimed(selected)) {
    return { shipment: selected, pending: null, routeUrl: selectedRouteUrl, result: "success" };
  }
  const allSkipped = selection.attemptedSources === 0;
  const now = Date.now();
  const pending: PendingManualQuery = {
    id: `${input.source}:${waybill}`,
    source: input.source,
    waybill,
    phoneTail,
    courierCode:
      selected?.identity.courierCode ||
      input.presentation?.courierCode ||
      input.courierCode ||
      "",
    rawCourierCode:
      selected?.identity.rawCourierCode ||
      rawCarrierCode ||
      "",
    companyName:
      selected?.identity.companyName ||
      input.presentation?.companyName ||
      input.companyName ||
      "",
    createdAtMs: now,
    lastAttemptAtMs: now,
    attempts: 1,
    route: selected?.route || (selectedRouteUrl
      ? { kind: "web" as const, source: input.source }
      : null),
  };
  return {
    shipment: selected,
    pending,
    routeUrl: selectedRouteUrl,
    result: allSkipped ? "cooldown" : selectedStatusOnly ? "success"
      : Object.values(errors).some(Boolean) ? "query_failed" : "empty_response",
    ...(allSkipped ? { skipReason: "cooldown" as const } : {}),
  };
}

import type { AbortSignal } from "scripting";
import type { AppState, Shipment } from "../models";
import { currentPlatformSession, platformFieldGeneration, type PlatformSession } from "./platform-accounts";
import { cainiaoAllTraceDetails, cainiaoParcelDetails } from "./platform-parcel-data";
import { cainiaoParcelProductImage, eligiblePickup, matchPlatformParcel, samePlatformTarget } from "./platform-parcel-merge";
import { cainiaoReadPaused, PlatformNetworkError, PlatformWireError, readCainiao } from "./platform-wire";
import { acquireDurableRefreshLease, durableRefreshLeaseRemainingMs } from "./refresh-runtime-state";
import { displayWaybill, unprojectedAccountOrder } from "./shipment-policy";
import { shipmentLifecycleKey } from "./shipment-lifecycle";
import { loadState, privateHash, savePlatformParcelData, visibleShipments } from "./storage";
import { cleanScalarText, asPlainObject } from "./value-guards";
import { pauseWhileActive } from "./deadline";
import { writeDiagnostic } from "./logger";

const DETAIL = "mtop.cainiao.logisticsdetail.packages.pid.orderCode.mailNo.get";
const CARRIER = "mtop.taobao.logisticsDetailTraceQueryService.queryCpByMailNo";
const ALL_TRACE = "mtop.taobao.logisticstracedetailservice.queryalltrace";
const RETRY_MS = 86_400_000;

export function isCainiaoParcel(row: Shipment): boolean {
  return !row.pddImport && /^(?:cainiao|taobao)$/i.test(row.identity.sourceProvider?.trim() || "");
}

function imageMissing(row: Shipment, session: PlatformSession): boolean {
  return !row.identity.productImageURL && !cainiaoParcelProductImage(row, platformFieldGeneration(session));
}

function goodsKey(row: Shipment, session: PlatformSession) {
  return "cainiao-goods:" + privateHash(JSON.stringify([
    platformFieldGeneration(session), shipmentLifecycleKey(row), displayWaybill(row),
  ]));
}

export function goodsDue(row: Shipment, session: PlatformSession) {
  return imageMissing(row, session) && !durableRefreshLeaseRemainingMs(goodsKey(row, session));
}

async function readGoods(row: Shipment, session: PlatformSession, eligible: () => boolean,
  signal?: AbortSignal, recoverNetwork = false) {
  if (!eligible() || cainiaoReadPaused(session.generation)) return;
  const mailNo = displayWaybill(row);
  const missing = imageMissing(row, session);
  if (!missing && !recoverNetwork) return;
  const attempt = missing ? acquireDurableRefreshLease(goodsKey(row, session), RETRY_MS) : undefined;
  if (missing && !attempt && !recoverNetwork) return;
  try {
    const data = recoverNetwork ? await readCainiao(session, CARRIER, { mailNo }, signal) : null;
    if (!eligible()) {
      attempt?.release();
      return;
    }
    const cpCode = cleanScalarText(asPlainObject(Array.isArray(data?.result) ? data.result[0] : data?.result).tpCode);
    const result = await readCainiao(session, ALL_TRACE, {
      mailNo, appName: "GUOGUO", actor: "RECEIVER", isShowItem: !!attempt,
      isStandard: true, isUnique: true, ignoreInvalidNode: true,
      ...(recoverNetwork ? { cpCode, isShowAllDetail: true, isShowConsignDetail: true } : {}),
    }, signal);
    const goods = cainiaoAllTraceDetails(result, mailNo);
    if (!recoverNetwork) return goods;
    const details = cainiaoParcelDetails(result, mailNo, Date.now());
    return details ? { ...details, title: details.title || goods?.title,
      productImageURL: details.productImageURL || goods?.productImageURL } : goods;
  } catch (error) {
    // A transport failure or an interrupted read is not a confirmed missing image.
    attempt?.release();
    throw error;
  }
}

export async function readCainiaoDetail(row: Shipment, session: PlatformSession, eligible: () => boolean,
  signal?: AbortSignal) {
  const mailNo = displayWaybill(row);
  let primary;
  try {
    primary = cainiaoParcelDetails(await readCainiao(session, DETAIL, { mailNo }, signal), mailNo, Date.now());
  } catch (error) {
    if (!(error instanceof PlatformNetworkError) || signal?.aborted) throw error;
    return readGoods(row, session, eligible, signal, true);
  }
  if (!primary || primary.productImageURL || !imageMissing(row, session)) return primary;
  try {
    const fallback = await readGoods(row, session, eligible, signal);
    return fallback ? { ...primary, title: primary.title || fallback.title, productImageURL: fallback.productImageURL } : primary;
  } catch {
    return primary;
  }
}

export function goodsQueue(rows: readonly Shipment[], session: PlatformSession) {
  const rank = (row: Shipment) => eligiblePickup(row) ? 0 :
    row.forcedCompletedAtMs || row.timeline.semantic === "COMPLETED" ? 2 : 1;
  const candidates = rows.filter(row => isCainiaoParcel(row) && !row.identity.sender &&
    row.timeline.semantic !== "CANCELLED" && !unprojectedAccountOrder(row) &&
    /^[A-Z0-9]{6,64}$/.test(displayWaybill(row)) && goodsDue(row, session));
  const seen = new Set<string>();
  return candidates.sort((a, b) => rank(a) - rank(b)).filter(row => {
    const waybill = displayWaybill(row);
    if (seen.has(waybill)) return false;
    seen.add(waybill);
    return true;
  }).slice(0, 12);
}

export async function fillCainiaoGoods(session: PlatformSession, publish: (state: AppState) => void,
  active: () => boolean, signal?: AbortSignal, deadline = Date.now() + 180_000) {
  const current = () => !signal?.aborted && active() && !cainiaoReadPaused(session.generation) &&
    !!currentPlatformSession("cainiao", session.generation);
  if (!current()) return;
  const queue = goodsQueue(visibleShipments(loadState()), session);
  if (!queue.length) return;
  const batch = acquireDurableRefreshLease("cainiao-goods-batch:" + privateHash(session.generation), 180_000);
  if (!batch) return;
  try {
    for (const [i, candidate] of queue.entries()) {
      if (deadline - Date.now() < 12_000) return;
      if (i) await pauseWhileActive(1_200, signal);
      if (!current() || !batch.isCurrent()) return;
      const observed = loadState();
      const match = { source: "cainiao" as const, waybill: displayWaybill(candidate) };
      const row = matchPlatformParcel(visibleShipments(observed), match, session.ownerKey);
      if (!row || !isCainiaoParcel(row) || !samePlatformTarget(candidate, row) || !goodsDue(row, session)) continue;
      try {
        const parcel = await readGoods(row, session, current, signal);
        if (!current() || !batch.isCurrent()) return;
        if (!parcel) continue;
        const saved = savePlatformParcelData({ observed, owner: session.ownerKey, parcels: [parcel],
          cainiaoGeneration: platformFieldGeneration(session), detailTarget: row, current });
        if (saved.changed) publish(saved.state);
      } catch (error) {
        if (!current() || error instanceof PlatformWireError && error.reason !== "unavailable") return;
        writeDiagnostic("platform.parcel_detail.unavailable", { sourceProvider: "cainiao" }, "warning");
      }
    }
  } finally {
    batch.release();
  }
}

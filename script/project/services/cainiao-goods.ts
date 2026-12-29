import type { AbortSignal } from "scripting";
import type { AppState, Shipment } from "../models";
import { cachedPlatformFields } from "./platform-refresh-needs";
import { currentPlatformSession, platformFieldGeneration, type PlatformSession } from "./platform-accounts";
import { cainiaoAllTraceDetails, cainiaoCarrierCode, cainiaoImageConfirmedMissing, cainiaoParcelDetails, cainiaoTitleRank,
  type PlatformParcel } from "./platform-parcel-data";
import { acceptsCainiaoCarrier, cainiaoParcelProductImage, eligiblePickup, matchPlatformParcel, samePlatformTarget } from "./platform-parcel-merge";
import { cainiaoReadPaused, PlatformNetworkError, PlatformWireError, readCainiao } from "./platform-wire";
import { acquireDurableRefreshLease, durableRefreshLeaseRemainingMs } from "./refresh-runtime-state";
import { displayWaybill, unprojectedAccountOrder } from "./shipment-policy";
import { shipmentLifecycleKey } from "./shipment-lifecycle";
import { loadState, privateHash, savePlatformParcelData, visibleShipments } from "./storage";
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
  if (!imageMissing(row, session)) return false;
  const key = goodsKey(row, session);
  return !durableRefreshLeaseRemainingMs(key) && !durableRefreshLeaseRemainingMs(key + ":reading");
}

async function readGoods(row: Shipment, session: PlatformSession, eligible: () => boolean,
  signal: AbortSignal | undefined, commit?: (parcel: PlatformParcel) => void, primary?: PlatformParcel, recoverNetwork = false) {
  const active = () => !signal?.aborted && !cainiaoReadPaused(session.generation) && eligible();
  if (!active()) return;
  const mailNo = displayWaybill(row);
  const key = goodsKey(row, session);
  // A process interruption may hold a reader briefly, never the full day reserved for confirmed misses.
  const attempt = imageMissing(row, session) ? acquireDurableRefreshLease(key + ":reading", 90_000) : null;
  const current = () => active() && (!attempt || attempt.isCurrent());
  try {
    const requestImage = !!attempt && !durableRefreshLeaseRemainingMs(key);
    if (!requestImage && !recoverNetwork) return primary;
    const accepts = acceptsCainiaoCarrier(row);
    let cpCode = "";
    if (recoverNetwork) {
      const data = await readCainiao(session, CARRIER, { mailNo }, signal);
      if (!current()) throw new PlatformWireError("changed");
      cpCode = cainiaoCarrierCode(data, mailNo);
      if (!cpCode || !accepts({ carrierCode: cpCode })) throw new PlatformWireError("unavailable");
    }
    const result = await readCainiao(session, ALL_TRACE, {
      mailNo, appName: "GUOGUO", actor: "RECEIVER", isShowItem: requestImage,
      isStandard: true, isUnique: true, ignoreInvalidNode: true,
      ...(recoverNetwork ? { cpCode, isShowAllDetail: true, isShowConsignDetail: true } : {}),
    }, signal);
    if (!current()) throw new PlatformWireError("changed");
    const goods = cainiaoAllTraceDetails(result, mailNo, accepts);
    const details = recoverNetwork ? cainiaoParcelDetails(result, mailNo, Date.now(), accepts) : primary;
    const product = details && goods && cainiaoTitleRank(goods) > cainiaoTitleRank(details) ? goods : details;
    const parcel = details && product ? {
      ...details,
      carrierCode: details.carrierCode || goods?.carrierCode || cpCode,
      carrierName: details.carrierName || goods?.carrierName,
      title: product.title, cainiaoTitleRank: product.cainiaoTitleRank,
      productImageURL: product.productImageURL || details.productImageURL || goods?.productImageURL,
    } : goods;
    if (parcel && commit) commit(parcel);
    if (requestImage && !parcel?.productImageURL && cainiaoImageConfirmedMissing(result, mailNo, accepts) && current()) {
      acquireDurableRefreshLease(key, RETRY_MS);
    }
    return commit ? undefined : parcel;
  } finally {
    attempt?.release();
  }
}

export async function readCainiaoDetail(row: Shipment, session: PlatformSession, eligible: () => boolean,
  signal?: AbortSignal, commit?: (parcel: PlatformParcel) => void) {
  const mailNo = displayWaybill(row);
  let primary;
  try {
    primary = cainiaoParcelDetails(await readCainiao(session, DETAIL, { mailNo }, signal), mailNo, Date.now(), acceptsCainiaoCarrier(row));
  } catch (error) {
    if (!(error instanceof PlatformNetworkError) || signal?.aborted) throw error;
    return readGoods(row, session, eligible, signal, commit, undefined, true);
  }
  if (!primary || primary.productImageURL || !imageMissing(row, session)) return primary;
  try {
    return await readGoods(row, session, eligible, signal, commit, primary);
  } catch (error) {
    if (!(error instanceof PlatformWireError) || error.reason !== "unavailable") throw error;
    return primary;
  }
}

export function goodsQueue(rows: readonly Shipment[], session: PlatformSession, fieldsFor?: ReturnType<typeof cachedPlatformFields>) {
  const rank = (row: Shipment) => eligiblePickup(row) ? 0 :
    row.forcedCompletedAtMs || row.timeline.semantic === "COMPLETED" ? 2 : 1;
  const candidates = rows.filter(row => isCainiaoParcel(row) && !row.identity.sender &&
    row.timeline.semantic !== "CANCELLED" && !unprojectedAccountOrder(row) &&
    /^[A-Z0-9]{6,64}$/.test(displayWaybill(row)) && !fieldsFor?.(row).productImageURL && goodsDue(row, session));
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
  const snapshot = loadState();
  const visible = visibleShipments(snapshot);
  const queue = goodsQueue(visible, session, cachedPlatformFields(snapshot, visible, Date.now()));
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
      const candidates = visibleShipments(observed);
      const row = matchPlatformParcel(candidates, match, session.ownerKey);
      if (!row || !isCainiaoParcel(row) || !samePlatformTarget(candidate, row) || !goodsDue(row, session) ||
          cachedPlatformFields(observed, candidates, Date.now())(row).productImageURL) continue;
      const eligible = () => {
        if (!current() || !batch.isCurrent() || Date.now() >= deadline) return false;
        const latest = matchPlatformParcel(visibleShipments(loadState()), match, session.ownerKey);
        return !!latest && isCainiaoParcel(latest) && samePlatformTarget(row, latest) &&
          row.forcedCompletedAtMs === latest.forcedCompletedAtMs && imageMissing(latest, session);
      };
      try {
        await readGoods(row, session, eligible, signal, parcel => {
          const saved = savePlatformParcelData({ observed, owner: session.ownerKey, parcels: [parcel],
            cainiaoGeneration: platformFieldGeneration(session), detailTarget: row, current: eligible });
          if (saved.changed) publish(saved.state);
        });
      } catch (error) {
        if (!current() || error instanceof PlatformWireError && error.reason !== "unavailable") return;
        writeDiagnostic("platform.parcel_detail.unavailable", { sourceProvider: "cainiao" }, "warning");
      }
    }
  } finally {
    batch.release();
  }
}

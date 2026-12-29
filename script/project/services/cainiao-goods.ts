import type { AbortSignal } from "scripting";
import type { JsonObject } from "./value-guards";
import type { AppState, Shipment } from "../models";
import { cachedPlatformFields } from "./platform-refresh-needs";
import { currentPlatformSession, platformFieldGeneration, platformSession, type PlatformSession } from "./platform-accounts";
import { cainiaoAllTraceDetails, cainiaoCarrierCode, cainiaoImageConfirmedMissing, cainiaoParcelDetails, cainiaoTitleRank,
  type PlatformParcel } from "./platform-parcel-data";
import { acceptsCainiaoCarrier, cainiaoParcelProductImage, eligiblePickup, matchPlatformParcel, samePlatformTarget } from "./platform-parcel-merge";
import { cainiaoReadPaused, PlatformNetworkError, PlatformWireError, readCainiao } from "./platform-wire";
import { acquireDurableRefreshLease, durableRefreshLeaseRemainingMs } from "./refresh-runtime-state";
import { displayWaybill, unprojectedAccountOrder } from "./shipment-policy";
import { shipmentLifecycleKey } from "./shipment-lifecycle";
import { withSharedFileTransaction } from "./shared-file-transaction";
import { loadState, privateHash, savePlatformParcelData, saveState, visibleShipments } from "./storage";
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

export function rejectedCainiaoImage(row: Shipment, session: PlatformSession) {
  const fields = row.platformFields;
  return fields?.cainiaoImage?.generation === platformFieldGeneration(session) &&
    fields.waybill === displayWaybill(row) && fields.waybillGeneration === (row.waybillReuseAtMs ?? 0)
    ? fields.cainiaoImage.rejectedURL || "" : "";
}

function parcelDetails(data: JsonObject, row: Shipment, session: PlatformSession) {
  return cainiaoParcelDetails(data, displayWaybill(row), Date.now(), acceptsCainiaoCarrier(row),
    row.platformFields?.title?.text, rejectedCainiaoImage(row, session));
}

function goodsKey(row: Shipment, session: PlatformSession) {
  return "cainiao-goods:" + privateHash(JSON.stringify([
    platformFieldGeneration(session), shipmentLifecycleKey(row), displayWaybill(row),
  ]));
}

export function goodsDue(row: Shipment, session: PlatformSession) {
  if (!imageMissing(row, session)) return false;
  const key = goodsKey(row, session);
  return !durableRefreshLeaseRemainingMs(key + ":reading") &&
    (!!rejectedCainiaoImage(row, session) || !durableRefreshLeaseRemainingMs(key));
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
    const rejected = rejectedCainiaoImage(row, session);
    const requestImage = !!attempt && (!!rejected || !durableRefreshLeaseRemainingMs(key));
    if (!requestImage && !recoverNetwork) return primary;
    const accepts = acceptsCainiaoCarrier(row);
    let cpCode = "";
    if (recoverNetwork) {
      const data = await readCainiao(session, CARRIER, { mailNo }, signal);
      if (!current()) throw new PlatformWireError("changed");
      cpCode = cainiaoCarrierCode(data, mailNo);
      if (!cpCode || !accepts({ carrierCode: cpCode })) throw new PlatformWireError("unavailable");
    }
    const repair = !!rejected && !primary && !recoverNetwork;
    const result = await readCainiao(session, ALL_TRACE, {
      mailNo, appName: "GUOGUO", actor: "RECEIVER", isShowItem: requestImage,
      isStandard: true, isUnique: true, ignoreInvalidNode: true,
      ...(recoverNetwork ? { cpCode, isShowAllDetail: true, isShowConsignDetail: true } : {}),
    }, signal).catch(error => {
      if (repair && error instanceof PlatformWireError && error.reason === "unavailable") return {};
      throw error;
    });
    if (!current()) throw new PlatformWireError("changed");
    const goods = cainiaoAllTraceDetails(result, mailNo, accepts, rejected);
    if (repair) {
      const candidate = goods?.productImageURL ? goods :
        parcelDetails(await readCainiao(session, DETAIL, { mailNo }, signal), row, session);
      if (!current() || !candidate?.productImageURL) return;
      const photo: PlatformParcel = { source: "cainiao", waybill: mailNo, carrierCode: candidate.carrierCode,
        carrierName: candidate.carrierName, productImageURL: candidate.productImageURL };
      if (!commit) return photo;
      commit(photo);
      return;
    }
    const details = recoverNetwork ? parcelDetails(result, row, session) : primary;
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

export async function repairCainiaoImage(expected: Shipment, signal: AbortSignal) {
  const session = platformSession("cainiao");
  const original = expected.platformFields?.cainiaoImage;
  if (!original?.url || !session || platformFieldGeneration(session) !== original.generation || signal.aborted) return;
  const match = { source: "cainiao" as const, waybill: displayWaybill(expected) };
  const ownerIn = (state: AppState) => matchPlatformParcel(visibleShipments(state), match, session.ownerKey);
  const active = () => !signal.aborted && !!currentPlatformSession("cainiao", session.generation);
  // Persist the rejection before attempting recovery so a later open cannot restore the list tile.
  const observed = withSharedFileTransaction(() => {
    const state = loadState();
    const row = ownerIn(state);
    if (!row || !active() || !samePlatformTarget(expected, row) ||
        cainiaoParcelProductImage(row, original.generation) !== original.url) return;
    const now = Date.now();
    const cainiaoImage = { generation: original.generation, url: "", rejectedURL: original.url };
    const shipments = state.shipments.map(item => item.identity.id !== row.identity.id ? item : {
      ...item, updatedAtMs: Math.max(now, item.updatedAtMs + 1), platformFields: { ...item.platformFields!, cainiaoImage },
    });
    return saveState({ ...state, shipments }, now, {}, state);
  });
  if (!observed) return;
  const row = ownerIn(observed);
  if (!row || rejectedCainiaoImage(row, session) !== original.url) return;
  const eligible = () => {
    if (!active()) return false;
    const latest = ownerIn(loadState());
    return !!latest && samePlatformTarget(row, latest) && rejectedCainiaoImage(latest, session) === original.url &&
      imageMissing(latest, session);
  };
  try {
    await readGoods(row, session, eligible, signal, photo => {
      savePlatformParcelData({ observed, owner: session.ownerKey, detailTarget: row, current: eligible,
        cainiaoGeneration: original.generation, parcels: [photo] });
    });
  } catch (error) {
    if (active()) writeDiagnostic("platform.parcel_detail.unavailable", { sourceProvider: "cainiao" }, "warning");
  }
  if (!active()) return;
  const state = loadState();
  const shipment = ownerIn(state);
  if (shipment && samePlatformTarget(expected, shipment)) return { state, shipment };
}

export async function readCainiaoDetail(row: Shipment, session: PlatformSession, eligible: () => boolean,
  signal?: AbortSignal, commit?: (parcel: PlatformParcel) => void) {
  const mailNo = displayWaybill(row);
  let primary;
  try {
    primary = parcelDetails(await readCainiao(session, DETAIL, { mailNo }, signal), row, session);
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

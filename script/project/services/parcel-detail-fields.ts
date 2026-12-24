import type { AbortSignal } from "scripting";
import type { Shipment } from "../models";
import { currentPlatformSession, platformFieldGeneration, platformSession, type ExpressPlatform, type PlatformSession } from "./platform-accounts";
import { diagnosticErrorDetails, writeDiagnostic } from "./logger";
import { cainiaoParcelDetails, type PlatformParcel } from "./platform-parcel-data";
import { capturedJdOrder, deliveryEstimateApplies, displayedPlatformFields, pddParcelProductImage, samePlatformTarget } from "./platform-parcel-merge";
import { resolveParcelCodeCarrier } from "./carrier-query";
import { parcelPrivacyExtension } from "./parcel-cloud-sync";
import { fetchJdParcelDetails, fetchPddParcelDetails, fetchPddPrivacyExtension } from "./platform-web-parcels";
import { readCainiao } from "./platform-wire";
import { projectionSceneActive } from "./projection-viewport";
import { acquireDurableRefreshLease } from "./refresh-runtime-state";
import { displayWaybill, unprojectedAccountOrder } from "./shipment-policy";
import { normalizeWaybill } from "./status";
import { loadState, privateHash, savePlatformParcelData, visibleShipments } from "./storage";
import { attachedProjectedOrders } from "./waybill-ownership";

const CAINIAO_PARCEL_DETAIL = "mtop.cainiao.logisticsdetail.packages.pid.orderCode.mailNo.get";
const DETAIL_FIELDS_INTERVAL_MS = 3_600_000;

function isCainiaoParcel(shipment: Shipment): boolean {
  return !shipment.pddImport && /^(?:cainiao|taobao)$/i.test(shipment.identity.sourceProvider?.trim() || "");
}

function hasLocalParcelTitle(shipment: Shipment): boolean {
  const fields = shipment.platformFields;
  if (!fields || fields.waybillGeneration !== (shipment.waybillReuseAtMs ?? 0)) return false;
  const waybill = unprojectedAccountOrder(shipment) ? "" : displayWaybill(shipment);
  if (fields.waybill !== waybill) return false;
  return Boolean(fields.manualTitle || fields.title?.text);
}

export function needsParcelDetailFields(shipment: Shipment, refreshEstimate = false): boolean {
  const fields = displayedPlatformFields(shipment);
  if (!hasLocalParcelTitle(shipment) || ((refreshEstimate || !fields.estimate) && deliveryEstimateApplies(shipment))) return true;
  if (shipment.pddImport?.orderId && shipment.pddImport.shippingId) {
    return !shipment.identity.productImageURL && !pddParcelProductImage(shipment);
  }
  if (!isCainiaoParcel(shipment) || shipment.identity.productImageURL) return false;
  try {
    const account = platformSession("cainiao");
    const active = account && platformFieldGeneration(account);
    return Boolean(active && shipment.platformFields?.cainiaoImage?.generation !== active);
  } catch {
    return false;
  }
}

function jdOrderFor(owner: Shipment, shipments: readonly Shipment[], generation: string | undefined): string {
  const candidates = [owner, ...attachedProjectedOrders(shipments, owner)]
    .filter((row) => row.identity.accountOrder && row.identity.sourceProvider?.toLowerCase() === "jingdong")
    .map(({ identity }) => identity.orderId || identity.sourceId)
    .filter((id) => /^\d{8,32}$/.test(id));
  const orders = [...new Set(candidates)];
  return orders.length === 1 ? orders[0] : orders.length ? "" : capturedJdOrder(owner, generation);
}

export async function refreshParcelDetailFields(expected: Shipment, active: () => boolean,
  readState = loadState, signal?: AbortSignal, userPull = false) {
  const waybill = unprojectedAccountOrder(expected) ? "" : normalizeWaybill(displayWaybill(expected));
  if (!projectionSceneActive() || !active() || !/^[A-Z0-9]{6,64}$/.test(waybill) ||
    (!userPull && !needsParcelDetailFields(expected, true))) return undefined;
  let observed = readState();
  function ownerIn(state: typeof observed) {
    const matches = visibleShipments(state).filter((row) => !unprojectedAccountOrder(row) &&
      normalizeWaybill(displayWaybill(row)) === waybill);
    const row = matches[0];
    return matches.length === 1 && samePlatformTarget(expected, row) &&
      expected.forcedCompletedAtMs === row.forcedCompletedAtMs ? row : undefined;
  }
  const owner = ownerIn(observed);
  if (!owner || !userPull && !needsParcelDetailFields(owner, true)) return undefined;
  const nativeSource = owner.identity.sourceProvider?.trim().toLowerCase();
  const pdd = owner.pddImport;
  const cainiao = !pdd && (nativeSource === "cainiao" || nativeSource === "taobao") ? platformSession("cainiao") : null;
  const pddSession = pdd?.orderId && /^[1-9][0-9]{0,19}$/.test(pdd.shippingId || "") ? platformSession("pinduoduo") : null;
  const jdAccount = platformSession("jingdong");
  const jdOrder = jdOrderFor(owner, observed.shipments, jdAccount?.generation);
  const jd = jdOrder ? jdAccount : null;
  if (!cainiao && !(pddSession && pddSession.ownerKey === pdd?.ownerKey) && !jd) return undefined;
  const sessionKey = [cainiao?.generation, pddSession?.generation, jd?.generation].filter(Boolean).join("|");
  // Cainiao keeps the existing image-selector lease across successful captures; include session generations
  // so re-authenticating an account can retry immediately, and release the lease if every attempt aborts/throws.
  const lease = cainiao ? "parcel-detail-fields:cainiao-goods-v2:" : "parcel-detail-fields:";
  const key = lease + privateHash(`${waybill}\u0000${sessionKey}`);
  // A pull may skip an automatic rest, but never another active read for this parcel and account.
  const reading = acquireDurableRefreshLease(key + ":reading", 90_000);
  if (!reading) return undefined;
  const reservation = acquireDurableRefreshLease(key, DETAIL_FIELDS_INTERVAL_MS);
  if (!reservation && !userPull) {
    reading.release();
    return undefined;
  }
  let changed = false;
  let settledRead = false;
  async function read(platform: ExpressPlatform, session: PlatformSession, fetch: (eligible: () => boolean) => Promise<PlatformParcel | undefined>) {
    const current = () => projectionSceneActive() && !!currentPlatformSession(platform, session.generation);
    const eligible = () => {
      if (!active() || !current() || !reading?.isCurrent() || (reservation && !reservation.isCurrent())) return false;
      const state = readState();
      const row = ownerIn(state);
      if (!row || !userPull && !needsParcelDetailFields(row, true)) return false;
      return platform === "jingdong" ? jdOrderFor(row, state.shipments, session.generation) === jdOrder :
        platform === "pinduoduo" ? JSON.stringify(row.pddImport) === JSON.stringify(pdd) :
          !row.pddImport && row.identity.sourceProvider?.trim().toLowerCase() === nativeSource;
    };
    // D128: each platform read that runs ends with one line (committed, unchanged or empty); a failure keeps its
    // unavailable line with its category. A read that does not start (no longer eligible) writes nothing.
    const startedAt = Date.now();
    const end = (result: "committed" | "unchanged" | "empty") => writeDiagnostic("platform.parcel_detail.completed", {
      sourceProvider: platform, result, durationMs: Date.now() - startedAt,
    });
    try {
      if (!eligible()) return;
      const parcel = await fetch(eligible);
      if (parcel?.waybill !== waybill || !(parcel.title || parcel.estimate || parcel.productImageURL || parcel.traces?.length || parcel.privacyExtension)) {
        if (eligible()) {
          settledRead = true;
          end("empty");
        }
        return;
      }
      if (!eligible()) return;
      const saved = savePlatformParcelData({ observed, owner: session.ownerKey, detailTarget: owner, userPull,
        cainiaoGeneration: platform === "cainiao" ? platformFieldGeneration(session) : undefined, parcels: [parcel], current: eligible }).state;
      settledRead = true;
      if (saved.revision !== observed.revision) changed = true;
      end(saved.revision !== observed.revision ? "committed" : "unchanged");
      observed = saved;
    } catch (error) {
      if (active() && current()) {
        writeDiagnostic("platform.parcel_detail.unavailable", {
          sourceProvider: platform, durationMs: Date.now() - startedAt, ...diagnosticErrorDetails(error),
        }, "warning");
      }
    }
  }
  try {
    if (cainiao) await read("cainiao", cainiao, async () =>
      cainiaoParcelDetails(await readCainiao(cainiao, CAINIAO_PARCEL_DETAIL, { mailNo: waybill }, signal), waybill, Date.now()));
    if (pddSession && pddSession.ownerKey === pdd?.ownerKey && pdd.shippingId) {
      const shippingId = pdd.shippingId;
      const estimate = deliveryEstimateApplies(owner);
      const image = userPull || !owner.identity.productImageURL && !pddParcelProductImage(owner);
      await read("pinduoduo", pddSession, async (eligible) => {
        const parcel = await fetchPddParcelDetails(pddSession, shippingId, waybill, userPull || !hasLocalParcelTitle(owner), estimate, image,
          eligible, signal, !!owner.identity.manuallyAdded, undefined, pdd.orderId);
        if (!pdd.orderId || parcelPrivacyExtension(owner) || !resolveParcelCodeCarrier(owner.identity.courierCode, waybill)?.requiresPhoneTail) return parcel;
        const extension = await fetchPddPrivacyExtension(pddSession, pdd.orderId, waybill, eligible, signal).catch(() => "");
        return extension ? { source: "pinduoduo", waybill, shippingId, ...parcel, privacyExtension: extension } : parcel;
      });
    }
    if (jd) await read("jingdong", jd, (eligible) => fetchJdParcelDetails(jd, jdOrder, waybill, eligible, signal));
  } finally {
    reading.release();
    if (!settledRead && reservation) {
      try { reservation.release(); } catch { /* Best-effort lease rollback on transient error or exit. */ }
    }
  }
  const shipment = changed ? ownerIn(observed) : undefined;
  return shipment ? { state: observed, shipment } : undefined;
}

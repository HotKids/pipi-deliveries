import type { AbortSignal } from "scripting";
import type { Shipment } from "../models";
import { currentPlatformSession, platformFieldGeneration, platformSession, type ExpressPlatform, type PlatformSession } from "./platform-accounts";
import { diagnosticErrorDetails, writeDiagnostic } from "./logger";
import { goodsDue, isCainiaoParcel, readCainiaoDetail, rejectedCainiaoImage } from "./cainiao-goods";
import { PddDetailCapture } from "./pdd-parcel-details";
import { hasSavedPddOrderHistory, pddOrderPageId, type PlatformParcel } from "./platform-parcel-data";
import { deliveryEstimateApplies, displayedPlatformFields, hasLocalParcelTitle, jdOrderFor, jdShoppingOrder, matchPlatformParcel, pddParcelProductImage, samePlatformTarget } from "./platform-parcel-merge";
import { resolveParcelCodeCarrier } from "./carrier-query";
import { parcelPrivacyExtension } from "./parcel-cloud-sync";
import { fetchJdParcelDetails, fetchPddParcelDetails, fetchPddOrderPhones } from "./platform-web-parcels";
import { projectionSceneActive } from "./projection-viewport";
import { acquireDurableRefreshLease } from "./refresh-runtime-state";
import { displayWaybill, hasSinglePddDetailTrack, unprojectedAccountOrder } from "./shipment-policy";
import { shipmentLifecycleKey } from "./shipment-lifecycle";
import { normalizeWaybill, shipmentDetailPhoneTail } from "./status";
import { loadState, privateHash, savePlatformParcelData, visibleShipments } from "./storage";
import { attachedProjectedOrders } from "./waybill-ownership";

const DETAIL_FIELDS_INTERVAL_MS = 3_600_000;

export function needsParcelDetailFields(shipment: Shipment, detailRead = false): boolean {
  const fields = displayedPlatformFields(shipment);
  if (!hasLocalParcelTitle(shipment) || ((detailRead || !fields.estimate) && deliveryEstimateApplies(shipment))) return true;
  if (shipment.pddImport?.orderId && shipment.pddImport.shippingId) {
    if (!shipment.identity.productImageURL && !pddParcelProductImage(shipment)) return true;
    return detailRead && (hasSinglePddDetailTrack(shipment) ||
      (!!pddOrderPageId(shipment.pddImport.orderId) &&
        (!shipment.forcedCompletedAtMs || !shipment.identity.sender && !shipmentDetailPhoneTail(shipment))));
  }
  if (!isCainiaoParcel(shipment) || shipment.identity.productImageURL) return false;
  try {
    const account = platformSession("cainiao");
    return Boolean(account && goodsDue(shipment, account));
  } catch {
    return false;
  }
}

export async function refreshParcelDetailFields(expected: Shipment, active: () => boolean,
  readState = loadState, signal?: AbortSignal, userPull = false,
  pddStep?: "already_read" | { start: () => void; observe: (parcel: PlatformParcel) => void }) {
  const shoppingOrder = jdShoppingOrder(expected);
  const waybill = unprojectedAccountOrder(expected) ? "" : normalizeWaybill(displayWaybill(expected));
  if (!projectionSceneActive() || !active() || (!shoppingOrder && !/^[A-Z0-9]{6,64}$/.test(waybill)) ||
    (!userPull && !needsParcelDetailFields(expected, true))) return undefined;
  let observed = readState();
  function ownerIn(state: typeof observed) {
    const visible = visibleShipments(state);
    let row: Shipment | undefined;
    if (shoppingOrder) {
      row = matchPlatformParcel(visible, { source: "jingdong", orderIds: [shoppingOrder], waybill: "" }, "");
      if (!row || jdShoppingOrder(row) !== shoppingOrder) return;
    } else {
      const matches = visible.filter(item => !unprojectedAccountOrder(item) && normalizeWaybill(displayWaybill(item)) === waybill);
      if (matches.length !== 1) return;
      row = matches[0];
    }
    return samePlatformTarget(expected, row) &&
      expected.forcedCompletedAtMs === row.forcedCompletedAtMs ? row : undefined;
  }
  const owner = ownerIn(observed);
  if (!owner || !userPull && !needsParcelDetailFields(owner, true)) return undefined;
  const nativeSource = owner.identity.sourceProvider?.trim().toLowerCase();
  const pddOnly = typeof pddStep === "object" ? pddStep : undefined;
  if (pddOnly && (owner.pddImport?.ownerKey !== expected.pddImport?.ownerKey ||
      owner.pddImport?.shippingId !== expected.pddImport?.shippingId ||
      owner.pddImport?.orderId !== expected.pddImport?.orderId)) return undefined;
  const pdd = shoppingOrder || pddStep === "already_read" ? undefined : owner.pddImport;
  const cainiao = !pddOnly && !shoppingOrder && isCainiaoParcel(owner) ? platformSession("cainiao") : null;
  const pddSession = pdd?.orderId && /^[1-9][0-9]{0,19}$/.test(pdd.shippingId || "") ? platformSession("pinduoduo") : null;
  const jdAccount = pddOnly ? null : platformSession("jingdong");
  const jdOrder = jdOrderFor(owner, attachedProjectedOrders(observed.shipments, owner), jdAccount?.generation);
  const jd = jdOrder && (!shoppingOrder || shoppingOrder === jdOrder) ? jdAccount : null;
  if (!cainiao && !(pddSession && pddSession.ownerKey === pdd?.ownerKey) && !jd) return undefined;
  const key = "parcel-detail-fields:" + privateHash(JSON.stringify([
    shipmentLifecycleKey(owner), waybill, cainiao?.generation,
    pddSession?.generation, pdd?.orderId, pdd?.shippingId, jd?.generation, jdOrder,
  ]));
  // A pull may skip an automatic rest, but never another active read for this parcel and account.
  const reading = acquireDurableRefreshLease(key + ":reading", 90_000);
  if (!reading) return undefined;
  const reservation = acquireDurableRefreshLease(key, DETAIL_FIELDS_INTERVAL_MS);
  if (!reservation && !userPull && !(cainiao && rejectedCainiaoImage(owner, cainiao))) {
    reading.release();
    return undefined;
  }
  let changed = false;
  let settledRead = false;
  async function read(platform: ExpressPlatform, session: PlatformSession,
    fetch: (eligible: () => boolean, commit: (parcel: PlatformParcel) => void) => Promise<PlatformParcel | undefined>) {
    const current = () => projectionSceneActive() && !!currentPlatformSession(platform, session.generation);
    const eligible = () => {
      if (signal?.aborted || !active() || !current() || !reading?.isCurrent() || (reservation && !reservation.isCurrent())) return false;
      const state = readState();
      const row = ownerIn(state);
      if (!row || !userPull && platform !== "cainiao" && !needsParcelDetailFields(row, true)) return false;
      return platform === "jingdong" ? jdOrderFor(row, attachedProjectedOrders(state.shipments, row), session.generation) === jdOrder :
        platform === "pinduoduo" ? JSON.stringify(row.pddImport) === JSON.stringify(pdd) :
          isCainiaoParcel(row) && row.identity.sourceProvider?.trim().toLowerCase() === nativeSource;
    };
    // D128: each platform read that runs ends with one line (committed, unchanged or empty); a failure keeps its
    // unavailable line with its category. A read that does not start (no longer eligible) writes nothing.
    const startedAt = Date.now();
    const end = (result: "committed" | "unchanged" | "empty") => writeDiagnostic("platform.parcel_detail.completed", {
      sourceProvider: platform, result, durationMs: Date.now() - startedAt,
    });
    let result: "committed" | "unchanged" | undefined;
    const commit = (parcel: PlatformParcel) => {
      if (parcel.waybill !== waybill || !(parcel.title || parcel.estimate || parcel.productImageURL ||
          parcel.traces?.length || parcel.privacyExtension || parcel.recipientTail || parcel.pddDetails) || !eligible()) return;
      if (platform === "pinduoduo" && parcel.traces?.length) pddOnly?.observe(parcel);
      const saved = savePlatformParcelData({ observed, owner: session.ownerKey, detailTarget: owner, userPull,
        cainiaoGeneration: platform === "cainiao" ? platformFieldGeneration(session) : undefined, parcels: [parcel], current: eligible }).state;
      settledRead = true;
      if (saved.revision !== observed.revision) {
        changed = true;
        result = "committed";
      } else result ??= "unchanged";
      observed = saved;
    };
    if (pddOnly && eligible()) pddOnly.start();
    try {
      if (!eligible()) return;
      const parcel = await fetch(eligible, commit);
      if (parcel) commit(parcel);
      if (result || eligible()) {
        settledRead = true;
        end(result ?? "empty");
      }
    } catch (error) {
      if (active() && current()) {
        writeDiagnostic("platform.parcel_detail.unavailable", {
          sourceProvider: platform, durationMs: Date.now() - startedAt, ...diagnosticErrorDetails(error),
        }, "warning");
      }
    }
  }
  try {
    if (cainiao) await read("cainiao", cainiao, (eligible, commit) => readCainiaoDetail(owner, cainiao, eligible, signal, commit));
    if (pddSession && pddSession.ownerKey === pdd?.ownerKey && pdd.shippingId) {
      const shippingId = pdd.shippingId;
      const estimate = deliveryEstimateApplies(owner);
      const image = !owner.identity.productImageURL && !pddParcelProductImage(owner);
      await read("pinduoduo", pddSession, async (eligible, commit) => {
        const capture = new PddDetailCapture(pdd.orderId, waybill, shippingId);
        const dispatch = pdd.shippedAtMs || 0;
        const base = await fetchPddParcelDetails(pddSession, shippingId, waybill, userPull || !hasLocalParcelTitle(owner), estimate, image,
          eligible, signal, !!owner.identity.manuallyAdded, undefined, pdd.orderId, commit, capture,
          hasSavedPddOrderHistory(owner, waybill, dispatch) ? 0 : dispatch);
        const pddDetails = await capture.finish(owner, pddSession, eligible, signal);
        const parcel: PlatformParcel | undefined = pddDetails
          ? { source: "pinduoduo", waybill, shippingId, ...base, orderIds: [pdd.orderId], pddDetails } : base;
        const needsExtension = !parcelPrivacyExtension(owner) &&
          resolveParcelCodeCarrier(owner.identity.courierCode, waybill)?.requiresPhoneTail;
        if (!pdd.orderId || owner.identity.sender || (!needsExtension && shipmentDetailPhoneTail(owner))) return parcel;
        const phones = await fetchPddOrderPhones(pddSession, pdd.orderId, waybill, eligible, signal).catch(() => undefined);
        return phones?.privacyExtension || phones?.recipientTail
          ? { source: "pinduoduo", waybill, shippingId, ...parcel, orderIds: [pdd.orderId], ...phones } : parcel;
      });
    }
    if (jd) await read("jingdong", jd, (eligible) => fetchJdParcelDetails(
      jd, jdOrder, waybill, eligible, signal, userPull || !hasLocalParcelTitle(owner), deliveryEstimateApplies(owner)));
  } finally {
    reading.release();
    if (!settledRead && reservation) {
      try { reservation.release(); } catch { /* Best-effort lease rollback on transient error or exit. */ }
    }
  }
  const shipment = changed ? ownerIn(observed) : undefined;
  return shipment ? { state: observed, shipment } : undefined;
}

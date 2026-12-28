import type { AppState, Shipment } from "../models";
import { SCRIPT_BUILD_TRACK } from "./build-track";
import { gatewayCredentialForLocalCache } from "./credentials";
import { readCachedCloudParcelMetadata } from "./cloud-parcel-metadata";
import { currentJdSnapshot } from "./parcel-cloud-sync";
import { cloudJdTitle } from "./parcel-cloud-jd";
import { cachedJdReceivingTitle } from "./jd-express-enhancement";
import type { ExpressPlatform, PlatformSession } from "./platform-accounts";
import type { PlatformParcel } from "./platform-parcel-data";
import {
  deliveryEstimateApplies, displayedPlatformFields, eligiblePickup, matchPlatformParcel, pddParcelProductImage, samePddOrder,
} from "./platform-parcel-merge";
import { publishSharedData, sharedData, withSharedFileTransaction } from "./shared-file-transaction";
import { shipmentLifecycleKey } from "./shipment-lifecycle";
import { displayWaybill, unprojectedAccountOrder } from "./shipment-policy";
import { stationDelivery } from "./shipment-policy/status";
import { shipmentPresentationStatus } from "./status";
import { privateHash } from "./storage";

const HOUR = 3_600_000;
const LIMIT = 256;

export function needsStationVisit(row: Shipment): boolean {
  return !row.identity.sender && !row.forcedCompletedAtMs &&
    (eligiblePickup(row) || (shipmentPresentationStatus(row).semantic === "DELIVERY" && stationDelivery(row.timeline)));
}

export function needsPlatformPickup(row: Shipment, platform: ExpressPlatform): boolean {
  if (!needsStationVisit(row)) return false;
  const pickup = row.pickup;
  if (!pickup || pickup.waybill !== displayWaybill(row) || pickup.waybillGeneration !== (row.waybillReuseAtMs ?? 0)) return true;
  if (pickup.completedAtMs) return false;
  if (!pickup.code) return true;
  return (platform === "cainiao" || platform === "pinduoduo") &&
    (!pickup.platform || pickup.platform === platform) && (!pickup.locationName || !pickup.address);
}

export function cachedPlatformFields(state: AppState, visible: readonly Shipment[], now: number) {
  const credential = SCRIPT_BUILD_TRACK === "formal" ? gatewayCredentialForLocalCache() : null;
  const scope = credential && !credential.rejected ? credential.scope : "";
  let jd: ReturnType<typeof currentJdSnapshot> | null;
  const seen = new Set<string>(), duplicates = new Set<string>();
  const fields = new Map<Shipment, ReturnType<typeof displayedPlatformFields>>();
  for (const row of visible) {
    if (unprojectedAccountOrder(row)) continue;
    const bill = displayWaybill(row);
    if (seen.has(bill)) duplicates.add(bill);
    seen.add(bill);
  }
  return (row: Shipment) => {
    const prior = fields.get(row);
    if (prior) return prior;
    const bill = displayWaybill(row);
    const cloud = scope && bill && !duplicates.has(bill) && !unprojectedAccountOrder(row)
      ? readCachedCloudParcelMetadata(scope, JSON.stringify([bill, shipmentLifecycleKey(row)])) : undefined;
    if (scope && row.identity.sourceProvider?.toLowerCase() === "jingdong" && jd === undefined) {
      jd = currentJdSnapshot(scope) ?? null;
    }
    const value = displayedPlatformFields(row, now, cloud, jd ? cloudJdTitle(row, state, jd, now) : undefined);
    value.title ||= cachedJdReceivingTitle(row);
    value.productImageURL ||= row.identity.productImageURL || pddParcelProductImage(row);
    fields.set(row, value);
    return value;
  };
}

// A matched detail and its order list constitute one observation. A failed or unmatched
// request says nothing about whether the platform publishes a delivery window.
export class PlatformEstimateRound {
  private readonly keys = new Map<Shipment, string>();
  private readonly matched = new Map<string, boolean>();
  constructor(private readonly platform: ExpressPlatform, private readonly session: PlatformSession) {}

  due(row: Shipment, now: number, order: string, available: boolean): boolean {
    if (!deliveryEstimateApplies(row)) return false;
    const key = privateHash(JSON.stringify([this.platform, this.session.generation, shipmentLifecycleKey(row),
      displayWaybill(row), order, shipmentPresentationStatus(row).semantic]));
    this.keys.set(row, key);
    const prior = sharedData().platformEstimateMisses?.[key];
    if (available) {
      if (prior) this.matched.set(key, true);
      return false;
    }
    if (!prior || prior.count < 2 || now < prior.at) return true;
    return now - prior.at >= (prior.count === 2 ? HOUR : 4 * HOUR);
  }

  observe(row: Shipment, found: boolean) {
    const key = this.keys.get(row);
    if (key && !this.matched.get(key)) this.matched.set(key, found);
  }

  observeBatch(rows: readonly Shipment[], items: readonly PlatformParcel[]) {
    for (const parcel of items) {
      if (parcel.taken) continue;
      const row = matchPlatformParcel(rows, parcel, this.session.ownerKey);
      if (!row) continue;
      if (this.platform === "pinduoduo" && row.pddImport && (parcel.waybill !== displayWaybill(row) ||
        parcel.orderIds?.length !== 1 || !samePddOrder(row.pddImport, {
          ownerKey: this.session.ownerKey, orderId: parcel.orderIds[0], shippingId: parcel.shippingId,
        }))) continue;
      this.observe(row, Boolean(parcel.estimate));
    }
  }

  commit() {
    if (!this.matched.size) return;
    const now = Date.now();
    withSharedFileTransaction(() => {
      const entries = { ...sharedData().platformEstimateMisses };
      let changed = false;
      for (const [key, found] of this.matched) {
        const prior = entries[key];
        if (found) {
          if (!prior) continue;
          delete entries[key];
        } else {
          if (prior && now >= prior.at &&
            (now === prior.at || prior.count >= 2 && now - prior.at < (prior.count === 2 ? HOUR : 4 * HOUR))) continue;
          entries[key] = { count: Math.min(3, (prior?.count ?? 0) + 1), at: now };
        }
        changed = true;
      }
      if (changed) publishSharedData({ platformEstimateMisses: Object.fromEntries(
        Object.entries(entries).sort((a, b) => b[1].at - a[1].at).slice(0, LIMIT)) });
    });
  }
}

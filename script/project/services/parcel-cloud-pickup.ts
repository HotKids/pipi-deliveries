import type { ParcelHandoffRecord, PickupPlatform, Shipment, StandaloneParcelPickup } from "../models";
import { normalizeCarrierCode } from "./carrier-query";
import { platformPickupCodeKey } from "./fengchao-account";
import { displayWaybill, unprojectedAccountOrder } from "./shipment-policy";
import { normalizeWaybill, shipmentPresentationStatus } from "./status";
import { cleanString, cloudRecordTime } from "./value-guards";

function pickupBrandId(platform: PickupPlatform | undefined): string | undefined {
  return platform === "pinduoduo" ? "duoduo" : platform;
}

/** A remote peer can use a newer carrier-table revision, so preserve valid standard codes even before its icon is installed. */
export function parcelCodeCarrier(value: unknown): string | undefined {
  const code = normalizeCarrierCode(cleanString(value));
  return /^[A-Z0-9_-]{1,32}$/u.test(code) ? code : undefined;
}

export function waybillPickupIdentity(waybill: string, code: string, capturedAtMs: number): string {
  return JSON.stringify([normalizeWaybill(waybill), code.trim(), capturedAtMs]);
}

export function linkedHandoffIdentity(
  record: Pick<ParcelHandoffRecord, "waybill" | "code" | "windowStartAtMs" | "windowEndAtMs" | "windowText">,
): string | undefined {
  const waybill = normalizeWaybill(record.waybill ?? "");
  const code = record.code.trim();
  if (!waybill || !code) return undefined;
  const start = record.windowStartAtMs ?? 0, end = record.windowEndAtMs ?? 0;
  // Android and iOS prefix each field with its UTF-16 length; capture time and display labels can differ.
  return [waybill, code, String(start), String(end), !start && !end ? record.windowText ?? "" : ""]
    .map(value => `${value.length}:${value}`).join("");
}

export function linkedPickupIdentity(
  record: Pick<StandaloneParcelPickup, "waybill" | "code">,
): string | undefined {
  const waybill = normalizeWaybill(record.waybill ?? "");
  const codeKey = platformPickupCodeKey(record.code);
  if (!waybill || !codeKey) return undefined;
  return `${waybill.length}:${waybill}${codeKey.length}:${codeKey}`;
}

export function savedCloudPickup(row: Shipment): StandaloneParcelPickup | undefined {
  const pickup = row.pickup;
  if (!pickup?.cloudRecordId) return;
  const completedAtMs = pickup.completedAtMs || row.forcedCompletedAtMs ||
    (shipmentPresentationStatus(row).semantic === "COMPLETED" ? row.settledAtMs : undefined);
  return {
    id: pickup.cloudRecordId, kind: "pickup", waybill: pickup.waybill, platform: pickup.platform,
    ...(pickup.carrierCode ? { carrierCode: pickup.carrierCode } : {}),
    code: pickup.code, capturedAtMs: pickup.capturedAtMs, locationName: pickup.locationName, address: pickup.address,
    editedAtMs: Math.max(row.updatedAtMs, pickup.editedAtMs ?? 0),
    ...(row.note ? { note: row.note } : {}), ...(completedAtMs ? { completedAtMs } : {}),
  };
}

export function pickupCloudPayload(
  record: Pick<StandaloneParcelPickup, "waybill" | "code" | "platform" | "carrierCode" | "locationName" | "address" | "capturedAtMs" | "completedAtMs">,
  note: string | undefined, now: number, remoteBrandId?: unknown,
): Record<string, unknown> {
  const location = [record.locationName, record.address].filter(Boolean).join(" ").trim();
  const brandId = pickupBrandId(record.platform) || (record.waybill && cleanString(remoteBrandId));
  const carrierCode = parcelCodeCarrier(record.carrierCode);
  return {
    ...(record.waybill ? { waybill: normalizeWaybill(record.waybill) } : {}),
    ...(brandId ? { brandId } : {}),
    ...(carrierCode ? { carrierCode } : {}),
    code: record.code.trim().slice(0, 256),
    ...(location ? { location: location.slice(0, 512) } : {}),
    capturedAt: Math.min(now, Math.trunc(record.capturedAtMs)),
    ...(record.completedAtMs ? { completedAt: Math.min(now, Math.trunc(record.completedAtMs)) } : {}),
    ...(note !== undefined ? { note } : {}),
  };
}

export function parcelPickupDigest(lifecycle: string, payload: Record<string, unknown>, now: number): string {
  // Match the cloud whole-record tie breaker's lexicographic field order, including omitted fields.
  const carrierCode = parcelCodeCarrier(payload.carrierCode);
  return JSON.stringify({
    brandId: cleanString(payload.brandId), capturedAt: cloudRecordTime(payload.capturedAt, now) ?? 0,
    ...(carrierCode ? { carrierCode } : {}),
    code: cleanString(payload.code), completedAt: cloudRecordTime(payload.completedAt, now) ?? 0,
    lifecycle, location: cleanString(payload.location), note: cleanString(payload.note),
    waybill: normalizeWaybill(cleanString(payload.waybill)),
  });
}

/** A capture stays independent when its visible owner already has a distinct, newer capture. */
export function attachCloudPickup(
  shipment: Shipment, record: StandaloneParcelPickup, previousDigest: string | undefined, now: number,
): Shipment | undefined {
  const generation = shipment.waybillReuseAtMs ?? 0;
  const waybill = displayWaybill(shipment);
  if (!record.waybill || record.waybill !== waybill || generation > record.capturedAtMs ||
      shipment.identity.sender || unprojectedAccountOrder(shipment)) return;
  const current = shipment.pickup;
  if (!current && !record.completedAtMs && !shipment.forcedCompletedAtMs) {
    const status = shipmentPresentationStatus(shipment).semantic;
    if (status !== "WAITING_PICKUP" && status !== "DELIVERY" && status !== "COMPLETED") return;
  }
  const sameCapture = current?.capturedAtMs === record.capturedAtMs && current.waybill === waybill &&
    current.waybillGeneration === generation && (!current.cloudRecordId || current.cloudRecordId === record.id);
  if (current && !sameCapture && (!current.cloudRecordId || record.completedAtMs ||
      current.capturedAtMs > record.capturedAtMs || current.capturedAtMs === record.capturedAtMs && current.cloudRecordId < record.id)) return;
  const incomingTime = record.editedAtMs ?? record.capturedAtMs;
  const localNote = shipment.note?.trim() || "";
  const localTime = current ? Math.max(current.capturedAtMs, current.completedAtMs || 0, current.editedAtMs || 0, shipment.updatedAtMs) : 0;
  let keepLocal = false;
  if (sameCapture && (!record.completedAtMs || current.completedAtMs)) {
    const localDigest = parcelPickupDigest(current.completedAtMs ? "history" : "active", pickupCloudPayload(current, localNote, now), now);
    const incomingDigest = parcelPickupDigest(record.completedAtMs ? "history" : "active", pickupCloudPayload(record, record.note, now), now);
    keepLocal = localDigest !== previousDigest && (localTime > incomingTime || localTime === incomingTime && localDigest > incomingDigest);
  }
  if (keepLocal && current) return { ...shipment, pickup: { ...current, cloudRecordId: record.id,
    ...(record.carrierCode && !current.carrierCode ? { carrierCode: record.carrierCode } : {}) } };
  const completedAtMs = record.completedAtMs || (sameCapture ? current.completedAtMs : undefined);
  const useLocalLocation = sameCapture && (record.locationName === undefined ||
    record.locationName === [current.locationName, current.address].filter(Boolean).join(" "));
  const locationName = useLocalLocation ? current.locationName : record.locationName;
  const pickup = {
    cloudRecordId: record.id, waybill, waybillGeneration: generation, capturedAtMs: record.capturedAtMs,
    code: record.code, platform: record.platform ?? (sameCapture ? current.platform : undefined),
    carrierCode: record.carrierCode ?? (sameCapture ? current.carrierCode : undefined),
    locationName, address: useLocalLocation ? current.address : record.address, editedAtMs: incomingTime,
    ...(sameCapture && current.code === record.code && current.locationName === locationName && current.cainiaoArrival
      ? { cainiaoArrival: current.cainiaoArrival } : {}),
    ...(completedAtMs ? { completedAtMs } : {}),
  };
  const note = sameCapture && current.cloudRecordId === record.id && previousDigest ? record.note : localNote || record.note;
  return { ...shipment, pickup, note: note || undefined };
}

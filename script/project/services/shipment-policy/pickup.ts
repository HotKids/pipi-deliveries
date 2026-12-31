import type { PickupPlatform, Shipment, StatusSemantic } from "../../models";
import { cleanString } from "../value-guards";

export const PLATFORM_ACCOUNT_NAMES = {
  cainiao: "菜鸟",
  pinduoduo: "拼多多",
  fengchao: "丰巢",
} as const satisfies Record<PickupPlatform, string>;

export const NOTE_SEPARATOR = " · ";

export function shipmentStatusNote(note = "", code = ""): string {
  const text = note.trim();
  if (!code || text.includes(code)) return text;
  return text ? code + NOTE_SEPARATOR + text : code;
}

export function pickupForStatus(
  shipment: Shipment, semantic: StatusSemantic, projected: string, normalizeWaybill: (value: string) => string,
) {
  const pickup = shipment.pickup;
  if (!pickup) return null;
  const code = cleanString(pickup.code);
  if ((pickup.platform && !Object.prototype.hasOwnProperty.call(PLATFORM_ACCOUNT_NAMES, pickup.platform)) ||
    !code || /[\u0000-\u001f\u007f]/.test(code) ||
    !Number.isSafeInteger(pickup.capturedAtMs) || pickup.capturedAtMs <= 0 ||
    (shipment.identity.accountOrder && !projected) || shipment.identity.sender || shipment.forcedCompletedAtMs || pickup.completedAtMs ||
    (semantic !== "WAITING_PICKUP" && semantic !== "DELIVERY")) {
    return null;
  }
  const waybill = normalizeWaybill(cleanString(pickup.waybill));
  const waybillGeneration = shipment.waybillReuseAtMs ?? 0;
  if (!waybill || waybill !== (projected || normalizeWaybill(shipment.timeline.waybill)) || pickup.waybillGeneration !== waybillGeneration) {
    return null;
  }
  return { pickup, code, waybill, waybillGeneration };
}

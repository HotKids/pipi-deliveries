import type { ParcelPickup, PickupCodeRecord, Shipment, StandaloneParcelPickup } from "../models";
import { platformPickupCodeKey } from "./fengchao-account";
import { displayWaybill, unprojectedAccountOrder } from "./shipment-policy";
import { normalizeWaybill, shipmentPresentationStatus } from "./status";
import { formatListTime } from "./time-presentation";

type PickupPlace = Pick<ParcelPickup, "code" | "locationName" | "address" | "completedAtMs"> &
  Pick<StandaloneParcelPickup, "smsLocationDetails">;

export function isSmsPickup(record: PickupCodeRecord): record is StandaloneParcelPickup & { id: `sms:${string}` } {
  return record.kind === "pickup" && typeof record.id === "string" && record.id.startsWith("sms:");
}

export function smsReceiptDay(at: number): string {
  return formatListTime(new Date(at).toISOString()).slice(0, 10);
}

function placeParts(pickup: PickupPlace) {
  const units = new Map<string, Set<string>>();
  const names: string[] = [];
  function addUnit(key: string, value: string) {
    const values = units.get(key) ?? new Set<string>();
    values.add(value);
    units.set(key, values);
  }
  for (const [key, values] of Object.entries(pickup.smsLocationDetails ?? {})) {
    if (Array.isArray(values)) for (const value of values) if (typeof value === "string") addUnit(key, value);
  }
  for (const field of [pickup.locationName, pickup.address]) {
    if (typeof field !== "string" || !field) continue;
    const text = field.normalize("NFKC").toLowerCase().replace(/[\s\p{P}]+/gu, "");
    const cabinet = text.replace(/柜([a-z]+\d+)$/, (_match, unit: string) => "柜" + unit + "柜");
    const site = cabinet.replace(/([a-z]*\d+)(?:号)?(智能快递柜|智能柜|快递柜|柜机|柜|格口|格|分店|门店|店|单元|幢|栋|楼|室|号)/g,
      (_match, number: string, label: string) => {
        const unit = label.includes("柜") ? "柜" : label.includes("店") ? "店" :
          label.startsWith("格") ? "格" : ["幢", "栋", "楼"].includes(label) ? "栋" : label;
        const key = unit + (/^[a-z]/.test(number) ? "-alpha" : "");
        addUnit(key, number.replace(/^(\D*)0+(?=\d)/, "$1"));
        return "";
      });
    const name = site.replace(/(?:菜鸟|欢猫|多多|收发)?(?:快递)?(?:代收点|取件点|服务站|驿站)|(?:智能)?快递柜/g, "");
    if (name) {
      names.push(name);
      // One source can add the street and house number, while another names the complex and its entrance.
      for (const road of name.match(/[^省市区县乡镇村路街巷]+[路街巷]/g) ?? []) addUnit("street", road);
      const local = name.split(/[路街巷]/).at(-1)!;
      if (local && local !== name) names.push(local);
      const branch = local?.split(/(?:小区|园|苑|村|广场)/).at(-1)?.match(/^(.+?)(?:分店|门店|店)$/)?.[1];
      if (branch) addUnit("branch", branch);
    } else if (site) names.push(site);
    else if (text) names.push(text);
  }
  return { names, units };
}

function includesUnit(key: string, values: ReadonlySet<string>, value: string): boolean {
  if (values.has(value)) return true;
  return (key === "street" || key === "branch") &&
    [...values].some(other => other.endsWith(value) || value.endsWith(other));
}

export function rememberSmsLocation(original: StandaloneParcelPickup, incoming: StandaloneParcelPickup): StandaloneParcelPickup {
  const existing = placeParts(original).units;
  const details = { ...original.smsLocationDetails };
  let changed = false;
  for (const [key, values] of placeParts(incoming).units) {
    const known = existing.get(key);
    const extra = [...values].filter(value => !known || !includesUnit(key, known, value));
    if (!extra.length) continue;
    details[key] = [...details[key] ?? [], ...extra];
    changed = true;
  }
  return changed ? { ...original, smsLocationDetails: details } : original;
}

/** The two SMS fields are evidence of one pickup. Unit numbers only conflict when both addresses supply them. */
export function matchesSmsPickup(sms: StandaloneParcelPickup, candidate: PickupPlace): boolean {
  const key = platformPickupCodeKey(sms.code);
  if (!key || key !== platformPickupCodeKey(candidate.code) ||
      candidate.completedAtMs && smsReceiptDay(candidate.completedAtMs) !== smsReceiptDay(sms.capturedAtMs)) return false;
  const left = placeParts(sms);
  const right = placeParts(candidate);
  for (const [key, values] of left.units) {
    const others = right.units.get(key);
    if (others && ![...values].every(value => includesUnit(key, others, value)) &&
        ![...others].every(value => includesUnit(key, values, value))) return false;
  }
  return left.names.some(a => right.names.some(b => a === b || Math.min(a.length, b.length) >= 2 && (a.includes(b) || b.includes(a))));
}

export function trackedSmsPickup(row: Shipment): PickupPlace | undefined {
  const pickup = row.pickup;
  if (!pickup || row.identity.sender || unprojectedAccountOrder(row) || normalizeWaybill(pickup.waybill) !== displayWaybill(row) ||
      pickup.waybillGeneration !== (row.waybillReuseAtMs ?? 0)) return;
  const status = shipmentPresentationStatus(row).semantic;
  const completedAtMs = pickup.completedAtMs || row.forcedCompletedAtMs || (status === "COMPLETED" ? row.settledAtMs : undefined);
  if (completedAtMs) return { ...pickup, completedAtMs };
  if (status === "WAITING_PICKUP" || status === "DELIVERY") return pickup;
}

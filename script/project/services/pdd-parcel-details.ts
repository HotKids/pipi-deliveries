import type { AbortSignal } from "scripting";
import type { PddParcelDetails, PddParcelImport, PddParcelPart, Shipment } from "../models";
import { jdSignCodeVisible, sanitizeJdSignCode, sanitizeJdStaffName, sanitizeJdStaffPhone } from "./jd-express-enhancement";
import { platformSession, type PlatformSession } from "./platform-accounts";
import { PDD_MOBILE, readPddSplitPackages } from "./platform-wire";
import { pddProductImageURL } from "./product-image-url";
import { sha256Hex } from "./scripting-data";
import { shipmentLifecycleKey } from "./shipment-lifecycle";
import { displayWaybill } from "./shipment-policy";
import { normalizeWaybill } from "./status";
import { asPlainObject, cleanScalarText, firstCleanScalarText, isPlainObject, type JsonObject } from "./value-guards";

export type { PddParcelDetails, PddParcelPart } from "../models";

function association(row: Shipment, session: PlatformSession) {
  return sha256Hex(JSON.stringify([session.generation, row.pddImport?.ownerKey, row.pddImport?.orderId,
    row.pddImport?.shippingId, shipmentLifecycleKey(row), normalizeWaybill(displayWaybill(row))]));
}

export function pddParcelDetails(row: Shipment): PddParcelDetails | undefined {
  const saved = row.pddImport?.details;
  if (!saved) return undefined;
  let current: PlatformSession | null;
  try { current = platformSession("pinduoduo"); } catch { return undefined; }
  if (!current || current.ownerKey !== row.pddImport?.ownerKey || saved.association !== association(row, current)) return undefined;
  return jdSignCodeVisible(row) ? saved : { ...saved, signCode: "", signImageUrl: "" };
}

function matches(row: JsonObject, order: string, bill: string, carrier: string) {
  const same = (expected: string, ...keys: string[]) => keys.every(key => row[key] == null ||
    (typeof row[key] === "string" || typeof row[key] === "number") &&
      (!cleanScalarText(row[key]) || cleanScalarText(row[key]) === expected));
  return same(order, "order_sn", "orderSn", "order_id", "orderId") && same(carrier, "shipping_id", "shippingId") &&
    [row.tracking_number, row.trackingNumber].every(x => x == null || normalizeWaybill(cleanScalarText(x)) === bill);
}

function splitFields(jump: string, order: string, bill: string, carrier: string) {
  if (!jump || !/^[0-9]{6}-[0-9]{8,24}$/.test(order)) return;
  try {
    const url = new URL(jump, PDD_MOBILE);
    if (url.protocol !== "https:" || url.port || url.username || url.password ||
      !/(^|\.)(yangkeduo\.com|pinduoduo\.(com|net))$/.test(url.hostname)) return;
    // Only selectors from the hint are needed. The request destination and parcel identity are local.
    const fields: Record<string, string> = {};
    for (const key of ["order_sn", "tracking_number", "shipping_id", "jump_type", "partial_shipment_period"]) {
      const values = url.searchParams.getAll(key);
      if (!values.length) continue;
      if (values.length !== 1 || !/^[A-Za-z0-9_-]+$/.test(values[0]!)) return;
      fields[key] = values[0]!;
    }
    if (matches(fields, order, bill, carrier)) return { ...fields, order_sn: order, tracking_number: bill, shipping_id: carrier };
  } catch { return; }
}

function parseParts(body: JsonObject, order: string, bill: string, carrier: string): PddParcelPart[] | undefined {
  const result = asPlainObject(body.result);
  if (!matches(body, order, bill, carrier) || !matches(result, order, bill, carrier) ||
      !Array.isArray(result.list) || body.success === false) return;
  const parts = new Map<string, PddParcelPart>();
  for (const item of result.list) {
    if (!isPlainObject(item)) continue;
    const field = (snake: string, camel: string) => firstCleanScalarText(item, snake, camel);
    const waybill = normalizeWaybill(field("tracking_number", "trackingNumber"));
    const id = field("shipping_id", "shippingId");
    if (!matches(item, order, waybill, id) || waybill === bill && id && id !== carrier) return;
    if (!/^[A-Z0-9]{5,64}$/.test(waybill)) continue;
    const shippingId = waybill === bill ? carrier : /^[1-9][0-9]{0,19}$/.test(id) ? id : "";
    const previous = parts.get(waybill);
    if (previous && previous.shippingId !== shippingId) return;
    if (!previous) parts.set(waybill, {
      waybill, shippingId, carrierName: field("shipping_name", "shippingName"),
      status: field("status_type_desc", "statusTypeDesc"), estimate: field("time_forecast_desc", "timeForecastDesc"),
      summary: field("track_desc", "trackDesc"), imageUrl: pddProductImageURL(field("pic_url", "picUrl")),
    });
  }
  if (parts.has(bill) && parts.size > 1) return [...parts.values()];
}

export class PddDetailCapture {
  private code = "";
  private image = "";
  private name = "";
  private phone = "";
  private jump = "";

  constructor(private readonly order: string, private readonly bill: string, private readonly carrier: string) {}

  get received() { return !!(this.code || this.image || this.name || this.phone || this.jump); }

  acceptShipping(shipping: JsonObject, container: JsonObject) {
    const valid = (row: JsonObject) => matches(row, this.order, this.bill, this.carrier);
    if (!valid(shipping) || !valid(container)) return;
    const get = (a: string, b: string) => shipping[a] ?? shipping[b] ?? container[a] ?? container[b];
    const sign = asPlainObject(get("signCodeInfo", "sign_code_info"));
    const courier = asPlainObject(get("postmanInfo", "postman_info"));
    this.accept({
      ...(valid(courier) ? { courierName: courier.name, courierPhone: courier.phone } : {}),
      ...(valid(sign) ? { signCode: sign.signCode ?? sign.sign_code, signImageUrl: sign.picUrl ?? sign.pic_url } : {}),
      packageInfoJumpUrl: get("packageInfoJumpUrl", "package_info_jump_url"),
    });
  }

  accept(raw: unknown) {
    if (!isPlainObject(raw)) return;
    const code = sanitizeJdSignCode(raw.signCode);
    if (!this.code || !code || this.code === code) {
      this.code ||= code;
      this.image ||= pddProductImageURL(raw.signImageUrl);
    }
    const name = sanitizeJdStaffName(raw.courierName);
    const phone = sanitizeJdStaffPhone(raw.courierPhone);
    if ((!this.name || !name || this.name === name) && (!this.phone || !phone || this.phone === phone)) {
      this.name ||= name;
      this.phone ||= phone;
    }
    this.jump ||= cleanScalarText(raw.packageInfoJumpUrl);
  }

  async finish(owner: Shipment, session: PlatformSession, eligible: () => boolean,
    signal?: AbortSignal): Promise<PddParcelImport["details"]> {
    if (!this.received || !eligible()) return;
    const previous = pddParcelDetails(owner);
    const fields = splitFields(this.jump, this.order, this.bill, this.carrier);
    let parts: readonly PddParcelPart[] | undefined;
    if (fields) {
      const body = await readPddSplitPackages(session, fields, signal).catch(() => undefined);
      if (!eligible() || signal?.aborted) return;
      const found = body && parseParts(body, this.order, this.bill, this.carrier);
      if (found) parts = found.map(item => {
        const saved = previous?.parts?.find(part => part.waybill === item.waybill &&
          (!part.shippingId || !item.shippingId || part.shippingId === item.shippingId));
        return { ...item, imageUrl: saved?.imageUrl || item.imageUrl, shippingId: saved?.shippingId || item.shippingId };
      });
    }
    if (!parts && !this.code && !this.image && !this.name && !this.phone) return;
    parts ??= previous?.parts;
    // A partial reply for the same code can omit its image.
    const hasSigning = this.code || this.image;
    const codeChanged = hasSigning && this.code !== previous?.signCode;
    const hasCourier = this.name || this.phone;
    return { association: association(owner, session),
      signCode: hasSigning ? this.code : previous?.signCode || "",
      signImageUrl: this.image || (codeChanged ? "" : previous?.signImageUrl || ""),
      courierName: hasCourier ? this.name : previous?.courierName || "",
      courierPhone: hasCourier ? this.phone : previous?.courierPhone || "",
      ...(parts ? { parts } : {}) };
  }
}

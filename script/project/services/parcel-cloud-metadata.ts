import type { AppState, Shipment } from "../models";
import { normalizeWaybill, shipmentPresentationStatus, timelineLatestEventAt } from "./status";
import { cleanString, cloudRecordTime } from "./value-guards";
import type { ParcelSyncedBaseline, ParcelCloudMutation, ParcelCloudEnvelope, ParcelCloudRecordType, ParcelCloudEdit, ParcelCloudSession, ParcelCloudSnapshot } from "./parcel-cloud-sync";
import { cachedJdReceivingTitle } from "./jd-express-enhancement";
import { internationalShipment } from "./international-records";
import { changedCloudTitle, preferredProductName, titleObservation } from "./parcel-product-title";
import { isCainiaoProbability, deliveryEstimateOrigin, preferIncomingEstimate, productTitle } from "./platform-parcel-data";
import { writeDiagnostic } from "./logger";
import { platformFieldGeneration, readPlatformAccount } from "./platform-accounts";
import { cainiaoParcelProductImage, deliveryEstimateApplies, pddParcelProductImage, type CloudParcelMetadata } from "./platform-parcel-merge";
import { cainiaoProductImageURL, cloudProductImageURL } from "./product-image-url";
import { shipmentLifecycleKey } from "./shipment-lifecycle";
import { displayWaybill, unprojectedAccountOrder } from "./shipment-policy";
import { matchesParcelMetadataLifecycle, shipmentReuseAnchorAtMs, WAYBILL_REUSE_MIN_GAP_MS } from "./waybill-reuse";

export const WAYBILL_PATTERN = /^[A-Z0-9]{6,64}$/;

export function integer(value: unknown, minimum = 0): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum;
}

/** Matches the Worker merge in cloud_record_details.js. */
export function mergeParcelCloudMetadata(
  previous: Record<string, unknown> | undefined,
  input: Record<string, unknown>,
): Record<string, unknown> {
  const { replacesProductImageUrl, ...incoming } = input;
  if (!previous) return { ...incoming };
  if (previous.waybill !== incoming.waybill || previous.orderSubject !== incoming.orderSubject) {
    throw new Error("invalid_cloud_record_payload");
  }
  const prevTerminal = integer(previous.terminalAt, 1) ? previous.terminalAt : 0;
  const nextTerminal = integer(incoming.terminalAt, 1) ? incoming.terminalAt : 0;
  const prevAnchor = integer(previous.anchorAt, 1) ? previous.anchorAt : 0;
  const nextAnchor = integer(incoming.anchorAt, 1) ? incoming.anchorAt : 0;
  if (prevTerminal > 0 && nextAnchor >= prevTerminal + WAYBILL_REUSE_MIN_GAP_MS) {
    return { ...incoming };
  }
  if (nextTerminal > 0 && prevAnchor >= nextTerminal + WAYBILL_REUSE_MIN_GAP_MS) {
    return { ...previous };
  }
  const merged: Record<string, unknown> = {
    ...previous,
    ...incoming,
    anchorAt: prevAnchor > 0 && nextAnchor > 0 ? Math.min(prevAnchor, nextAnchor) : (prevAnchor || nextAnchor),
    terminalAt: Math.max(prevTerminal, nextTerminal),
  };
  if (previous.jdOrderConflict === true || incoming.jdOrderConflict === true ||
      (previous.jdOrderId && incoming.jdOrderId && previous.jdOrderId !== incoming.jdOrderId)) {
    delete merged.jdOrderId;
    merged.jdOrderConflict = true;
  }
  const currentImage = cloudProductImageURL(previous.productImageUrl);
  const correctingTile = currentImage && replacesProductImageUrl === currentImage && cainiaoProductImageURL(currentImage) &&
    cainiaoProductImageURL(cloudProductImageURL(incoming.productImageUrl));
  if (currentImage && !correctingTile) merged.productImageUrl = previous.productImageUrl;
  const title = preferredProductName(
    titleObservation(previous.productName, previous.productNameObservedAt, previous.productNameManual),
    titleObservation(incoming.productName, incoming.productNameObservedAt, incoming.productNameManual),
  );
  if (title.productName) {
    merged.productName = title.productName;
    if (title.productNameObservedAt) merged.productNameObservedAt = title.productNameObservedAt;
    else delete merged.productNameObservedAt;
    if (title.productNameManual) merged.productNameManual = true;
    else delete merged.productNameManual;
  }
  const before = integer(previous.deliveryEstimateObservedAt, 1) ? previous.deliveryEstimateObservedAt : 0;
  const after = integer(incoming.deliveryEstimateObservedAt, 1) ? incoming.deliveryEstimateObservedAt : 0;
  const previousSource = deliveryEstimateOrigin(previous), incomingSource = deliveryEstimateOrigin(incoming);
  const same = previous.deliveryEstimate === incoming.deliveryEstimate &&
    (previousSource === "moto") === (incomingSource === "moto");
  const fillsOrigin = before === after && !previousSource && !!incomingSource;
  const keep = before && (!after || (same ? before <= after && !fillsOrigin :
    !preferIncomingEstimate(previous.deliveryEstimate, before, incoming.deliveryEstimate, after, { previousSource, incomingSource })));
  if (keep) {
    merged.deliveryEstimate = previous.deliveryEstimate;
    merged.deliveryEstimateObservedAt = before;
  }
  const selectedSource = keep ? previousSource : incomingSource;
  if (selectedSource) merged.deliveryEstimateSource = selectedSource;
  else delete merged.deliveryEstimateSource;
  return merged;
}

/** Matches Worker `mergeExpressPddLink` (`cloud_records.js:397-409`). */
export function mergeParcelCloudPddLink(
  previous: Record<string, unknown> | undefined,
  incoming: Record<string, unknown>,
): Record<string, unknown> {
  if (!previous) return { ...incoming };
  if (previous.waybill !== incoming.waybill) {
    throw new Error("invalid_cloud_record_payload");
  }
  const prevTerminal = integer(previous.terminalAt, 1) ? previous.terminalAt : 0;
  const nextTerminal = integer(incoming.terminalAt, 1) ? incoming.terminalAt : 0;
  const prevAnchor = integer(previous.anchorAt, 1) ? previous.anchorAt : 0;
  const nextAnchor = integer(incoming.anchorAt, 1) ? incoming.anchorAt : 0;
  if (prevTerminal > 0 && nextAnchor >= prevTerminal + WAYBILL_REUSE_MIN_GAP_MS) {
    return { ...incoming };
  }
  if (nextTerminal > 0 && prevAnchor >= nextTerminal + WAYBILL_REUSE_MIN_GAP_MS) {
    return { ...previous };
  }
  const prevObserved = integer(previous.observedAt, 1) ? previous.observedAt : 0;
  const nextObserved = integer(incoming.observedAt, 1) ? incoming.observedAt : 0;
  const latest = nextObserved > prevObserved ? incoming : previous;
  const shippingId = prevObserved === nextObserved && previous.shippingId !== incoming.shippingId ? "" : latest.shippingId;
  const pddOrderId = previous.shippingId === incoming.shippingId
    ? previous.pddOrderId || incoming.pddOrderId : latest.pddOrderId;
  const privacyExtension = previous.shippingId === incoming.shippingId
    ? previous.privacyExtension || incoming.privacyExtension : latest.privacyExtension;
  return {
    waybill: latest.waybill,
    anchorAt: prevAnchor > 0 && nextAnchor > 0 ? Math.min(prevAnchor, nextAnchor) : (prevAnchor || nextAnchor),
    terminalAt: Math.max(prevTerminal, nextTerminal),
    observedAt: Math.max(prevObserved, nextObserved),
    shippingId,
    ...(shippingId && pddOrderId ? { pddOrderId } : {}),
    ...(shippingId && privacyExtension ? { privacyExtension } : {}),
  };
}

export function cloudTime(value: unknown, now: number): number {
  return cloudRecordTime(value, now) ?? 0;
}

export function shipmentTerminalAtMs(shipment: Shipment, anchorAt: number, now: number): number {
  if (shipment.forcedCompletedAtMs && shipment.forcedCompletedAtMs >= anchorAt) {
    return Math.min(now, shipment.forcedCompletedAtMs);
  }
  const semantic = shipmentPresentationStatus(shipment).semantic;
  if (semantic !== "COMPLETED" && semantic !== "CANCELLED") return 0;
  const candidate = Math.max(
    shipment.settledAtMs ?? 0,
    timelineLatestEventAt(shipment.timeline) ?? 0,
    shipment.timeline.statusEventAtMs ?? 0,
  );
  return candidate >= anchorAt ? Math.min(now, candidate) : 0;
}

export function shipmentAnchorAtMs(shipment: Shipment, now: number): number {
  const anchor = shipmentReuseAnchorAtMs(shipment, now) || shipment.identity.createdAtMs || shipment.updatedAtMs;
  return anchor > 0 ? Math.min(now, Math.trunc(anchor)) : 0;
}

export function matchesCloudShipmentLifecycle(
  shipment: Shipment,
  anchorAt: number,
  terminalAt: number,
  now: number,
): boolean {
  if (shipmentReuseAnchorAtMs(shipment, now) > 0) {
    return matchesParcelMetadataLifecycle(shipment, anchorAt, terminalAt, now);
  }
  const localAnchor = shipmentAnchorAtMs(shipment, now);
  const localTerminal = shipmentTerminalAtMs(shipment, localAnchor, now);
  const remoteAnchor = cloudTime(anchorAt, now);
  const remoteTerminal = cloudTime(terminalAt, now);
  if (localAnchor <= 0 || remoteAnchor <= 0) return false;
  if (remoteTerminal > 0 && localAnchor - remoteTerminal >= WAYBILL_REUSE_MIN_GAP_MS) return false;
  if (localTerminal > 0 && remoteAnchor - localTerminal >= WAYBILL_REUSE_MIN_GAP_MS) return false;
  return true;
}

const PARCEL_DETAIL_NAMESPACE_BYTES = new Uint8Array([
  0x4d, 0x95, 0x3a, 0x34, 0x73, 0x99, 0x5d, 0x91,
  0xa3, 0x6b, 0xb2, 0x3c, 0xcc, 0xf4, 0x2c, 0x49,
]);

function utf8Bytes(input: string): Uint8Array {
  const bytes: number[] = [];
  for (let i = 0; i < input.length; i++) {
    let code = input.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < input.length) {
      const next = input.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = ((code - 0xd800) << 10) + (next - 0xdc00) + 0x10000;
        i++;
      }
    }
    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code < 0x10000) {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      bytes.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    }
  }
  return new Uint8Array(bytes);
}

/** Pure RFC 3174 SHA-1 so deterministic UUIDv5 record IDs work identically in Scripting and Node tests. */
function sha1Bytes(message: Uint8Array): Uint8Array {
  const bitLenHi = Math.floor(message.length / 0x20000000);
  const bitLenLo = (message.length << 3) >>> 0;
  const totalWords = (((message.length + 9 + 63) >> 6) << 4);
  const words = new Uint32Array(totalWords);
  for (let i = 0; i < message.length; i++) {
    words[i >> 2] |= message[i]! << (24 - ((i & 3) << 3));
  }
  words[message.length >> 2] |= 0x80 << (24 - ((message.length & 3) << 3));
  words[totalWords - 2] = bitLenHi >>> 0;
  words[totalWords - 1] = bitLenLo;

  let h0 = 0x67452301;
  let h1 = 0xefcdab89;
  let h2 = 0x98badcfe;
  let h3 = 0x10325476;
  let h4 = 0xc3d2e1f0;
  const w = new Uint32Array(80);
  const rotl = (value: number, shift: number) => ((value << shift) | (value >>> (32 - shift))) >>> 0;

  for (let offset = 0; offset < totalWords; offset += 16) {
    for (let i = 0; i < 16; i++) w[i] = words[offset + i]!;
    for (let i = 16; i < 80; i++) {
      w[i] = rotl(w[i - 3]! ^ w[i - 8]! ^ w[i - 14]! ^ w[i - 16]!, 1);
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    for (let i = 0; i < 80; i++) {
      const f = i < 20
        ? ((b & c) | ((~b) & d)) >>> 0
        : i < 40
          ? (b ^ c ^ d) >>> 0
          : i < 60
            ? ((b & c) | (b & d) | (c & d)) >>> 0
            : (b ^ c ^ d) >>> 0;
      const k = i < 20 ? 0x5a827999 : i < 40 ? 0x6ed9eba1 : i < 60 ? 0x8f1bbcdc : 0xca62c1d6;
      const temp = (rotl(a, 5) + f + e + k + w[i]!) >>> 0;
      e = d;
      d = c;
      c = rotl(b, 30);
      b = a;
      a = temp;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
  }

  const out = new Uint8Array(20);
  const writeWord = (pos: number, word: number) => {
    out[pos] = (word >>> 24) & 0xff;
    out[pos + 1] = (word >>> 16) & 0xff;
    out[pos + 2] = (word >>> 8) & 0xff;
    out[pos + 3] = word & 0xff;
  };
  writeWord(0, h0);
  writeWord(4, h1);
  writeWord(8, h2);
  writeWord(12, h3);
  writeWord(16, h4);
  return out;
}

/** Matches Worker `parcelDetailRecordId(prefix, waybill)` (UUIDv5 over PARCEL_DETAIL_NAMESPACE). */
export function parcelDetailRecordId(prefix: string, waybill: string): string {
  const suffix = utf8Bytes(`${prefix}${waybill}`);
  const combined = new Uint8Array(PARCEL_DETAIL_NAMESPACE_BYTES.length + suffix.length);
  combined.set(PARCEL_DETAIL_NAMESPACE_BYTES, 0);
  combined.set(suffix, PARCEL_DETAIL_NAMESPACE_BYTES.length);
  const digest = sha1Bytes(combined).slice(0, 16);
  digest[6] = (digest[6]! & 0x0f) | 0x50;
  digest[8] = (digest[8]! & 0x3f) | 0x80;
  const hex = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

const ESTIMATE_MAX_CHARS = 120;
const ESTIMATE_WIRE_PATTERN = /^预计[^\r\n。；;]+送达。?$/;

export function normalizedEstimateForWire(text: string | undefined): string {
  const cleaned = cleanString(text);
  if (!cleaned) return "";
  if (isCainiaoProbability(cleaned) || ESTIMATE_WIRE_PATTERN.test(cleaned)) {
    return [...cleaned].length <= ESTIMATE_MAX_CHARS ? cleaned : "";
  }
  const candidate = cleaned.startsWith("预计") ? cleaned : `预计${cleaned}`;
  const suffixed = candidate.endsWith("送达") || candidate.endsWith("送达。") ? candidate : `${candidate}送达`;
  return ESTIMATE_WIRE_PATTERN.test(suffixed) && [...suffixed].length <= ESTIMATE_MAX_CHARS ? suffixed : "";
}

export function estimateOriginsEnabled(state: ParcelCloudSnapshot, session = state.session): boolean {
  return Boolean(state.estimateOriginsSnapshot && session?.estimateOriginsSupported);
}

export function jdOrderEstimatesEnabled(state: ParcelCloudSnapshot, session: ParcelCloudSession): boolean {
  return Boolean(state.jdOrderTitlesSnapshot && session.jdOrderTitlesSupported &&
    state.jdOrderEstimatesSnapshot && session.jdOrderEstimatesSupported);
}

export function jdOrderImagesEnabled(state: ParcelCloudSnapshot, session: ParcelCloudSession): boolean {
  return Boolean(state.jdOrderTitlesSnapshot && session.jdOrderTitlesSupported &&
    state.jdOrderImagesSnapshot && session.jdOrderImagesSupported);
}

// Read the authoritative association once for the entire reconciliation, including retained history.
export function parcelImageGeneration(app: AppState, state: ParcelCloudSnapshot, session: ParcelCloudSession): string {
  if (!jdOrderImagesEnabled(state, session) || !app.shipments.some(row => row.platformFields?.cainiaoImage?.url)) return "";
  try {
    const account = readPlatformAccount("cainiao");
    return account.state === "offline" ? "" : platformFieldGeneration(account);
  } catch {
    writeDiagnostic("cloud.sync.skipped", { domain: "parcel_cloud", sourceProvider: "cainiao", stage: "account_read", result: "unavailable" }, "warning");
    return "";
  }
}

export function enqueueParcelMetadata(shipment: Shipment, waybill: string, anchorAt: number, terminalAt: number,
  jdOrderId: string | null | undefined, cloudState: ParcelCloudSnapshot, session: ParcelCloudSession, now: number,
  nextEdits: Record<string, ParcelCloudEdit>,
  enqueueEdit: (id: string, type: "express_metadata", lifecycle: "active", historyAt: 0,
    payload: Record<string, unknown>, editedAt: number) => void,
  { orderSubject, imageGeneration }: { orderSubject?: string; imageGeneration?: string } = {}): void {
  const fields = shipment.platformFields;
  const fieldsMatch = fields && fields.waybill === (orderSubject ? "" : displayWaybill(shipment)) && fields.waybillGeneration === (shipment.waybillReuseAtMs ?? 0);
  const manualTitle = fieldsMatch ? productTitle(fields.manualTitle) : "";
  const canMarkEdit = cloudState.manualProductNamesSnapshot && session.manualProductNamesSupported &&
    session.expressTitleClockSupported;
  const platformTitle = fieldsMatch && !internationalShipment(shipment) ? productTitle(fields.title?.text) : "";
  // Unclocked receiving labels fill gaps without displacing shopping titles or user edits.
  const chosenTitle = manualTitle || platformTitle || (!orderSubject && !internationalShipment(shipment)
    ? cachedJdReceivingTitle(shipment) : "");
  const chosenTitleObservedAt = manualTitle
    ? Math.min(now, Math.max(1, fields!.manualTitleEditedAtMs || anchorAt))
    : platformTitle
      ? Math.min(now, Math.max(1, shipment.identity.createdAtMs || anchorAt))
      : 0;
  const includeEstimate = isCainiaoProbability(fields?.estimate?.text)
    ? !orderSubject && cloudState.cainiaoEstimatesSnapshot && session.cainiaoEstimatesSupported
    : !orderSubject || jdOrderEstimatesEnabled(cloudState, session);
  const rawEstimate = includeEstimate && fieldsMatch && !internationalShipment(shipment) && deliveryEstimateApplies(shipment)
    ? normalizedEstimateForWire(fields.estimate?.text)
    : "";
  const estimateObservedAt = rawEstimate && fields?.estimate?.capturedAtMs
    ? Math.min(now, Math.max(1, fields.estimate.capturedAtMs))
    : 0;

  const cainiao = imageGeneration ? cainiaoParcelProductImage(shipment, imageGeneration) : "";
  const imageURL = waybill && fieldsMatch && !internationalShipment(shipment) && jdOrderImagesEnabled(cloudState, session)
    ? cloudProductImageURL(cainiao || pddParcelProductImage(shipment)) : "";
  const metaId = parcelDetailRecordId("parcel-metadata:", orderSubject || waybill);
  if (jdOrderId || chosenTitle || imageURL || (rawEstimate && estimateObservedAt > 0)) {
    const existingMeta = cloudState.remote[metaId];
    const remotePayload = !existingMeta?.deleted ? existingMeta?.payload : undefined;
    const remoteAnchor = remotePayload ? cloudTime(remotePayload.anchorAt, now) : 0;
    const remoteTerminal = remotePayload ? cloudTime(remotePayload.terminalAt, now) : 0;
    if (remotePayload && terminalAt > 0 && remoteAnchor >= terminalAt + WAYBILL_REUSE_MIN_GAP_MS) {
      delete nextEdits[metaId];
    } else {
      const remoteLifecycleMatches = remotePayload
        ? matchesCloudShipmentLifecycle(shipment, remoteAnchor, remoteTerminal, now)
        : false;
      const remoteImage = remoteLifecycleMatches ? cloudProductImageURL(remotePayload?.productImageUrl) : "";
      const shouldPushImage = imageURL && imageURL !== remoteImage &&
        (!remoteImage || cloudState.cainiaoEstimatesSnapshot && session.cainiaoEstimatesSupported &&
          cainiao && fields?.cainiaoImage?.rejectedURL === remoteImage);
      const remoteTitle = remoteLifecycleMatches ? productTitle(remotePayload?.productName) : "";
      const remoteTitleAt = remoteLifecycleMatches ? cloudTime(remotePayload?.productNameObservedAt, now) : 0;
      const remoteEstimate = includeEstimate && remoteLifecycleMatches ? normalizedEstimateForWire(cleanString(remotePayload?.deliveryEstimate)) : "";
      const remoteEstimateAt = remoteLifecycleMatches ? cloudTime(remotePayload?.deliveryEstimateObservedAt, now) : 0;
      const previousSource = remoteLifecycleMatches && remotePayload ? deliveryEstimateOrigin(remotePayload) : undefined;

      const incomingSource = estimateOriginsEnabled(cloudState, session)
        ? deliveryEstimateOrigin({ orderSubject, deliveryEstimate: rawEstimate, deliveryEstimateSource: fields?.estimate?.origin })
        : undefined;
      const local = titleObservation(chosenTitle, chosenTitleObservedAt,
        canMarkEdit && Boolean(manualTitle && fields?.manualTitleEditedAtMs));
      const remote = titleObservation(remoteTitle, remoteTitleAt, remotePayload?.productNameManual);
      // At equal clocks the accepted remote value is the incoming correction. Do not echo the losing value.
      const title = preferredProductName(local, remote);
      const shouldPushTitle = Boolean(local.productName && title === local &&
        (!remoteTitle || remoteTitle !== chosenTitle || (session.expressTitleClockSupported &&
          (remoteTitleAt !== chosenTitleObservedAt || remote.productNameManual !== local.productNameManual))));
      // Identical relative text on a later day cannot identify the origin of a legacy observation.
      const fillsOrigin = incomingSource && !previousSource && rawEstimate === remoteEstimate && estimateObservedAt === remoteEstimateAt;
      const shouldPushEstimate = Boolean(rawEstimate && estimateObservedAt > 0 && (fillsOrigin ||
        (rawEstimate !== remoteEstimate || previousSource === "moto") &&
        preferIncomingEstimate(remoteEstimate, remoteEstimateAt, rawEstimate, estimateObservedAt, { previousSource, incomingSource })));
      const shouldPushOrder = jdOrderId && (!remoteLifecycleMatches ||
        (!remotePayload?.jdOrderConflict && jdOrderId !== remotePayload?.jdOrderId));
      if (shouldPushTitle || shouldPushEstimate || shouldPushOrder || shouldPushImage) {
        const mergedAnchorAt = remoteLifecycleMatches && remoteAnchor > 0 ? Math.min(remoteAnchor, anchorAt) : anchorAt;
        const mergedTerminalAt = remoteLifecycleMatches ? Math.max(remoteTerminal, terminalAt) : terminalAt;
        const metaPayload: Record<string, unknown> = {
          ...(orderSubject ? { orderSubject } : { waybill }),
          anchorAt: mergedAnchorAt,
          ...(shouldPushOrder ? { jdOrderId } : {}),
          ...(mergedTerminalAt > 0 ? { terminalAt: mergedTerminalAt } : {}),
          ...(shouldPushImage ? { productImageUrl: imageURL } : {}),
          ...(shouldPushImage && remoteImage ? { replacesProductImageUrl: remoteImage } : {}),
          ...(shouldPushTitle
            ? {
                productName: chosenTitle,
                ...(canMarkEdit && title.productNameManual ? { productNameManual: true } : {}),
                ...(session.expressTitleClockSupported && chosenTitleObservedAt > 0
                  ? { productNameObservedAt: chosenTitleObservedAt }
                  : {}),
              }
            : {}),
          ...(shouldPushEstimate
            ? {
                deliveryEstimate: rawEstimate,
                deliveryEstimateObservedAt: estimateObservedAt,
                ...(incomingSource ? { deliveryEstimateSource: incomingSource } : {}),
              }
            : {}),
        };
        enqueueEdit(
          metaId,
          "express_metadata",
          "active",
          0,
          metaPayload,
          Math.max(shouldPushTitle ? chosenTitleObservedAt : 0, shouldPushEstimate ? estimateObservedAt : 0, anchorAt),
        );
      } else {
        delete nextEdits[metaId];
      }
    }
  } else if ((nextEdits[metaId]?.payload?.productImageUrl ||
      orderSubject && nextEdits[metaId]?.payload?.deliveryEstimate && !deliveryEstimateApplies(shipment)) &&
      cloudState.batch?.mutations[0]?.recordId !== metaId) {
    delete nextEdits[metaId];
  }
}

export function detailPayloadConverged(cloud: ParcelCloudEnvelope, type: ParcelCloudRecordType,
  cp: Record<string, unknown>, payload: Record<string, unknown>, now: number): boolean {
  if (cloud.lifecycle !== "active") return false;
  if (cp.orderSubject !== payload.orderSubject || normalizeWaybill(cleanString(cp.waybill)) !== normalizeWaybill(cleanString(payload.waybill))) {
    return false;
  }
  const remoteAnchor = cloudTime(cp.anchorAt, now);
  const remoteTerminal = cloudTime(cp.terminalAt, now);
  const localAnchor = cloudTime(payload.anchorAt, now);
  const localTerminal = cloudTime(payload.terminalAt, now);
  if (localTerminal > 0 && remoteAnchor >= localTerminal + WAYBILL_REUSE_MIN_GAP_MS) {
    // Remote belongs to a newer parcel lifecycle on a reused waybill; never overwrite it.
    return true;
  }
  if (remoteTerminal > 0 && localAnchor >= remoteTerminal + WAYBILL_REUSE_MIN_GAP_MS) {
    return false;
  }
  if (type === "express_note") return cleanString(cp.note) === cleanString(payload.note);
  if (remoteAnchor <= 0) return false;

  if (type === "express_pdd_link") {
    const localShip = cleanString(payload.shippingId);
    const remoteShip = cleanString(cp.shippingId);
    const localObs = cloudTime(payload.observedAt, now);
    const remoteObs = cloudTime(cp.observedAt, now);
    const shippingConverged =
      !localShip ||
      remoteShip === localShip ||
      (remoteObs >= localObs && (Boolean(remoteShip) || remoteObs > 1));
    const terminalConverged = localTerminal === 0 || remoteTerminal >= localTerminal;
    const extensionConverged = !payload.privacyExtension || localShip !== remoteShip ||
      Boolean(cp.privacyExtension);
    const orderConverged = !payload.pddOrderId || localShip !== remoteShip || Boolean(cp.pddOrderId);
    return shippingConverged && terminalConverged && extensionConverged && orderConverged;
  }

  const localName = productTitle(payload.productName);
  const localNameAt = cloudTime(payload.productNameObservedAt, now);
  const remoteName = productTitle(cp.productName);
  const remoteNameAt = cloudTime(cp.productNameObservedAt, now);
  const pending = titleObservation(localName, localNameAt, payload.productNameManual);
  const committed = titleObservation(remoteName, remoteNameAt, cp.productNameManual);
  const titleConverged = !localName || preferredProductName(pending, committed) === committed;

  const localEst = normalizedEstimateForWire(cleanString(payload.deliveryEstimate));
  const localEstAt = cloudTime(payload.deliveryEstimateObservedAt, now);
  const remoteEst = normalizedEstimateForWire(cleanString(cp.deliveryEstimate));
  const remoteEstAt = cloudTime(cp.deliveryEstimateObservedAt, now);
  const previousSource = deliveryEstimateOrigin(cp), incomingSource = deliveryEstimateOrigin(payload);
  const fillsOrigin = incomingSource && !previousSource && remoteEst === localEst && localEstAt === remoteEstAt;
  const estimateConverged = !localEst || (!fillsOrigin && (
    (remoteEst === localEst && remoteEstAt > 0 && (previousSource === "moto") === (incomingSource === "moto")) ||
    (Boolean(remoteEst) && localEstAt > 0 && !preferIncomingEstimate(remoteEst, remoteEstAt, localEst, localEstAt,
      { previousSource, incomingSource }))));

  const orderConverged = !payload.jdOrderId || cp.jdOrderId === payload.jdOrderId || cp.jdOrderConflict === true;
  const imageConverged = !payload.productImageUrl || payload.productImageUrl === cp.productImageUrl;
  return titleConverged && estimateConverged && orderConverged && imageConverged;
}

export function defaultLocalKeyForMutation(mutation: ParcelCloudMutation): string {
  const payload = mutation.payload ?? {};
  const waybill = typeof payload.waybill === "string" ? payload.waybill : "";
  if (mutation.type === "express") return `express:${waybill}`;
  if (mutation.type === "express_pdd_link") return `pdd_link:${waybill}`;
  if (mutation.type === "express_metadata") return `metadata:${payload.orderSubject || waybill}`;
  if (mutation.type === "express_note") return `note:${waybill}`;
  if (mutation.type === "express_watch_feedback") return `watch_feedback:${waybill}`;
  return mutation.recordId;
}

export function cloudEstimateObservation(payload: Record<string, unknown>, now: number) {
  const deliveryEstimate = cleanString(payload.deliveryEstimate).replace(/。$/, "");
  const deliveryEstimateObservedAt = cloudTime(payload.deliveryEstimateObservedAt, now);
  const deliveryEstimateSource = deliveryEstimateOrigin(payload);
  return deliveryEstimate && deliveryEstimateObservedAt ? {
    deliveryEstimate, deliveryEstimateObservedAt, ...(deliveryEstimateSource ? { deliveryEstimateSource } : {}),
  } : undefined;
}

export function applyInboundParcelMetadata(
  workingState: AppState, cloudState: ParcelCloudSnapshot, now: number,
  nextSynced: Record<string, ParcelSyncedBaseline>,
  pulledTitles: Array<{ parcel: string; requestedAt: number; title: CloudParcelMetadata }>,
): AppState {
  const metadataByWaybill = new Map<string, CloudParcelMetadata>();
  for (const envelope of Object.values(cloudState.remote)) {
    if (envelope.type !== "express_metadata" || envelope.deleted || envelope.payload?.orderSubject) continue;
    const payload = envelope.payload ?? {};
    const waybill = normalizeWaybill(cleanString(payload.waybill));
    const anchorAt = cloudTime(payload.anchorAt, now);
    const terminalAt = cloudTime(payload.terminalAt, now);
    if (!WAYBILL_PATTERN.test(waybill) || anchorAt <= 0 || (terminalAt > 0 && terminalAt < anchorAt)) continue;
    const name = productTitle(payload.productName);
    const nameObservedAt = cloudTime(payload.productNameObservedAt, now);
    const imageURL = cloudProductImageURL(payload.productImageUrl);
    const estimate = cloudEstimateObservation(payload, now);
    if (!name && !imageURL && !estimate) continue;
    const meta: CloudParcelMetadata = {
      waybill,
      anchorAt,
      terminalAt,
      ...titleObservation(name, nameObservedAt, payload.productNameManual),
      ...(imageURL ? { productImageURL: imageURL } : {}),
      ...estimate,
    };
    metadataByWaybill.set(waybill, meta);
    const matchingLocal = workingState.shipments.find(
      (row) => !unprojectedAccountOrder(row) && normalizeWaybill(displayWaybill(row)) === waybill,
    );
    const cacheParcelKey = matchingLocal
      ? JSON.stringify([waybill, shipmentLifecycleKey(matchingLocal)])
      : waybill;
    pulledTitles.push({ parcel: cacheParcelKey, requestedAt: Math.max(envelope.editedAt, now), title: meta });
    nextSynced[envelope.recordId] = {
      revision: envelope.revision,
      type: "express_metadata",
      localKey: `metadata:${waybill}`,
      editedAt: envelope.editedAt,
    };
  }

  if (!cloudState.legacyManualTitleCleaned) {
    let cleanedAny = false;
    const cleanedShipments = workingState.shipments.map((shipment) => {
      if (unprojectedAccountOrder(shipment)) return shipment;
      const fields = shipment.platformFields;
      if (!fields?.manualTitle || fields.cloudProductNameManual) return shipment;
      const generation = shipment.waybillReuseAtMs ?? 0;
      if (fields.waybill !== displayWaybill(shipment) || fields.waybillGeneration !== generation) return shipment;
      const waybill = normalizeWaybill(displayWaybill(shipment));
      const entry = metadataByWaybill.get(waybill);
      if (entry?.productNameManual) return shipment;
      const matchesRemoteLifecycle = entry
        ? matchesCloudShipmentLifecycle(shipment, entry.anchorAt, entry.terminalAt ?? 0, now)
        : false;
      const matchesCloudCopy = Boolean(
        fields.cloudProductName &&
        fields.manualTitle === fields.cloudProductName &&
        (fields.manualTitleEditedAtMs === undefined ||
          fields.manualTitleEditedAtMs === fields.cloudProductNameObservedAtMs),
      );
      const matchesLegacyRemoteCopy = Boolean(
        matchesRemoteLifecycle &&
        entry?.productName &&
        fields.manualTitle === entry.productName &&
        (fields.manualTitleEditedAtMs === undefined ||
          fields.manualTitleEditedAtMs === (entry.productNameObservedAt ?? 0)),
      );
      if (!matchesCloudCopy && !matchesLegacyRemoteCopy) return shipment;
      cleanedAny = true;
      const { manualTitle: _mt, manualTitleEditedAtMs: _mtAt, ...restFields } = fields;
      const preservedCloudName = restFields.cloudProductName || (matchesRemoteLifecycle ? entry?.productName : undefined);
      const preservedCloudAt = restFields.cloudProductNameObservedAtMs ??
        (matchesRemoteLifecycle ? entry?.productNameObservedAt : undefined);
      return {
        ...shipment,
        platformFields: {
          ...restFields,
          ...(preservedCloudName ? { cloudProductName: preservedCloudName } : {}),
          ...(preservedCloudAt && preservedCloudAt > 0 ? { cloudProductNameObservedAtMs: preservedCloudAt } : {}),
        },
      };
    });
    if (cleanedAny) workingState = { ...workingState, shipments: cleanedShipments };
  }

  if (metadataByWaybill.size) {
    let updatedAny = false;
    const updatedShipments = workingState.shipments.map((shipment) => {
      if (unprojectedAccountOrder(shipment)) return shipment;
      const waybill = normalizeWaybill(displayWaybill(shipment));
      const entry = metadataByWaybill.get(waybill);
      if (!entry) return shipment;
      if (!matchesCloudShipmentLifecycle(shipment, entry.anchorAt, entry.terminalAt ?? 0, now)) {
        return shipment;
      }
      if (!entry.productName) return shipment;
      const fields = shipment.platformFields;
      const generation = shipment.waybillReuseAtMs ?? 0;
      const sameTarget = Boolean(
        fields && fields.waybill === displayWaybill(shipment) && fields.waybillGeneration === generation,
      );
      const changed = changedCloudTitle(sameTarget ? fields : undefined, entry);
      if (!changed) return shipment;
      updatedAny = true;
      return {
        ...shipment,
        platformFields: {
          ...(sameTarget ? fields : {}),
          waybill: displayWaybill(shipment),
          waybillGeneration: generation,
          ...changed,
        },
      };
    });
    if (updatedAny) workingState = { ...workingState, shipments: updatedShipments };
  }
  return workingState;
}

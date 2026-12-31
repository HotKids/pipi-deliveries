import type { StatusSemantic } from "../models";
import { WAYBILL_PATTERN, cloudTime, detailPayloadConverged } from "./parcel-cloud-metadata";
import { dispatchPair } from "./parcel-cloud-pdd";
import { parcelCodeCarrier, parcelPickupDigest } from "./parcel-cloud-pickup";
import type { ParcelCloudRecordType, ParcelCloudEnvelope, ParcelCloudEdit, ParcelCloudSnapshot } from "./parcel-cloud-sync";
import { returnPlatform, sameHandoffCapture } from "./parcel-return-platform";
import { shipmentStageRank } from "./shipment-policy";
import { normalizeWaybill } from "./status";
import { cleanString, isPlainObject } from "./value-guards";
import { WAYBILL_REUSE_MIN_GAP_MS } from "./waybill-reuse";

export function isWholeRecordType(type: ParcelCloudRecordType): boolean {
  return (
    type === "express" ||
    type === "express_note" ||
    type === "parcel_pickup" ||
    type === "parcel_handoff"
  );
}

/**
 * Deterministic canonical JSON digest over normalized record fields so devices break strictly equal
 * (`===`) timestamp ties identically without advancing timestamps.
 */
export function canonicalWholeRecordDigest(
  type: ParcelCloudRecordType,
  lifecycle: "active" | "history",
  payload: Record<string, unknown>,
  now: number,
): string {
  if (type === "express") {
    const dispatch = payload.importOrigin === "pdd" ? dispatchPair(payload, now) : undefined;
    return stablePayloadDigest({
      lifecycle,
      waybill: normalizeWaybill(cleanString(payload.waybill)),
      importOrigin: cleanString(payload.importOrigin),
      ...(payload.importOrigin === "pdd" ? {
        pddDispatchAt: dispatch?.pddDispatchAt ?? 0, pddDispatchText: dispatch?.pddDispatchText ?? "",
      } : {}),
      ...(payload.importOrigin === "vivo_douyin" && typeof payload.sender === "boolean" ? { sender: payload.sender } : {}),
      carrierCode: cleanString(payload.carrierCode),
      phone4: cleanString(payload.phone4),
      status: cleanString(payload.status) || "UNKNOWN",
      createdAt: cloudTime(payload.createdAt, now),
      eventAt: cloudTime(payload.eventAt, now),
      updatedAt: cloudTime(payload.updatedAt, now),
      completedAt: cloudTime(payload.completedAt, now),
      pickupCode: cleanString(payload.pickupCode),
      pickupLocation: cleanString(payload.pickupLocation),
      pickupCapturedAt: cloudTime(payload.pickupCapturedAt, now),
    });
  }
  if (type === "express_note") {
    return stablePayloadDigest({
      lifecycle: "active",
      waybill: normalizeWaybill(cleanString(payload.waybill)),
      note: cleanString(payload.note),
    });
  }
  if (type === "parcel_pickup") {
    return parcelPickupDigest(lifecycle, payload, now);
  }
  if (type === "parcel_handoff") {
    const futureBound = now + 366 * 86_400_000;
    return stablePayloadDigest({
      lifecycle,
      platform: cleanString(payload.platform),
      ...handoffLink(payload),
      returnPlatform: returnPlatform(payload.platform, payload.returnPlatform) ?? "",
      code: cleanString(payload.code),
      capturedAt: cloudTime(payload.capturedAt, now),
      windowStartAt: cloudTime(payload.windowStartAt, futureBound),
      windowEndAt: cloudTime(payload.windowEndAt, futureBound),
      windowText: cleanString(payload.windowText),
      expiresAt: cloudTime(payload.expiresAt, futureBound),
      completedAt: cloudTime(payload.completedAt, now),
      note: cleanString(payload.note),
    });
  }
  return `${lifecycle}:${stablePayloadDigest(payload)}`;
}

export function localWinsWholeRecordTie(
  type: ParcelCloudRecordType,
  lifecycle: "active" | "history",
  localPayload: Record<string, unknown>,
  cloud: ParcelCloudEnvelope,
  now: number,
): boolean {
  if (cloud.deleted || cloud.type !== type || !isWholeRecordType(type)) return false;
  const localDigest = canonicalWholeRecordDigest(type, lifecycle, localPayload, now);
  const remoteDigest = canonicalWholeRecordDigest(cloud.type, cloud.lifecycle, cloud.payload ?? {}, now);
  return localDigest > remoteDigest;
}

function missingDispatch(local: Record<string, unknown>, remote: Record<string, unknown>, now: number) {
  return local.importOrigin === "pdd" && remote.importOrigin === "pdd" && local.waybill === remote.waybill &&
    !dispatchPair(remote, now) ? dispatchPair(local, now) : undefined;
}

function carrierProgressAhead(remote: Record<string, unknown>, local: Record<string, unknown>, now: number) {
  const remoteAt = cloudTime(remote.eventAt, now);
  const localAt = cloudTime(local.eventAt, now);
  if (remoteAt !== localAt) return remoteAt > localAt;
  return shipmentStageRank(cleanString(remote.status) as StatusSemantic) >
    shipmentStageRank(cleanString(local.status) as StatusSemantic);
}

export function reconcileQueuedEdits(state: ParcelCloudSnapshot, completeSnapshot = false): ParcelCloudSnapshot {
  const edits: Record<string, ParcelCloudEdit> = {};
  const currentBatchId = state.batch?.mutations[0].mutationId;
  for (const [id, edit] of Object.entries(state.edits)) {
    if (edit.mutationId === currentBatchId) {
      edits[id] = edit;
      continue;
    }
    const cloud = state.remote[id];
    if (!cloud) {
      if (!edit.deleted && !(completeSnapshot && edit.requiresExisting)) edits[id] = edit;
      continue;
    }
    if (cloud.type !== edit.type) continue;
    if (cloud.deleted && (cloud.reason === "retention" || Boolean(edit.deleted))) {
      continue;
    }
    if (cloud.editedAt > edit.editedAt) {
      continue;
    }
    let pending = edit;
    if (cloud.editedAt === edit.editedAt) {
      const tieNow = Math.max(Date.now(), edit.editedAt);
      if (
        cloud.deleted ||
        edit.deleted ||
        !edit.payload ||
        !isWholeRecordType(edit.type) ||
        isCloudRecordSemanticallyConverged(cloud, edit.type, edit.lifecycle, edit.payload, edit.editedAt, tieNow)
      ) continue;
      const remote = cloud.payload ?? {};
      const winsTie = localWinsWholeRecordTie(edit.type, edit.lifecycle, edit.payload, cloud, tieNow);
      const pair = edit.type === "express" && cloud.lifecycle === edit.lifecycle &&
        missingDispatch(edit.payload, remote, tieNow);
      // A dispatch pair can win the digest tie even when the carrier advanced at the same timestamp.
      if (pair && (!winsTie || carrierProgressAhead(remote, edit.payload, tieNow))) {
        pending = { ...edit, historyAt: cloud.historyAt, payload: { ...remote, ...pair } };
      } else if (!winsTie) continue;
    }
    edits[id] = pending.requiresExisting ? { ...pending, requiresExisting: undefined } : pending;
  }
  return { ...state, edits };
}

export function handoffLink(input: { waybill?: unknown; carrierCode?: unknown }): { waybill?: string; carrierCode?: string } {
  const waybill = normalizeWaybill(cleanString(input.waybill));
  const carrierCode = parcelCodeCarrier(input.carrierCode);
  return { ...(WAYBILL_PATTERN.test(waybill) ? { waybill } : {}),
    ...(carrierCode ? { carrierCode } : {}) };
}

export function isCloudRecordSemanticallyConverged(
  cloud: ParcelCloudEnvelope,
  type: ParcelCloudRecordType,
  lifecycle: "active" | "history",
  payload: Record<string, unknown>,
  editedAt: number,
  now: number,
): boolean {
  if (cloud.deleted || cloud.type !== type) return false;
  const cp = cloud.payload ?? {};

  if (type === "express_metadata" || type === "express_pdd_link" || type === "express_note") {
    return detailPayloadConverged(cloud, type, cp, payload, now);
  }

  if (type === "express") {
    if (normalizeWaybill(cleanString(cp.waybill)) !== normalizeWaybill(cleanString(payload.waybill))) {
      return false;
    }
    const remoteAnchor = cloudTime(cp.createdAt, now) || cloudTime(cp.eventAt, now);
    const remoteCompleted = cloudTime(cp.completedAt, now);
    const localAnchor = cloudTime(payload.createdAt, now) || cloudTime(payload.eventAt, now);
    const localCompleted = cloudTime(payload.completedAt, now);
    if (localCompleted > 0 && remoteAnchor >= localCompleted + WAYBILL_REUSE_MIN_GAP_MS) {
      return true;
    }
    if (remoteCompleted > 0 && localAnchor >= remoteCompleted + WAYBILL_REUSE_MIN_GAP_MS) {
      return false;
    }
    const remoteTerminalState =
      cloud.lifecycle === "history" ||
      remoteCompleted > 0 ||
      cp.status === "COMPLETED" ||
      cp.status === "CANCELLED";
    if (remoteTerminalState && lifecycle === "active") {
      return true;
    }
    if (cp.status && cp.status !== "UNKNOWN" && payload.status === "UNKNOWN" && lifecycle === "active") {
      return true;
    }
    if (missingDispatch(payload, cp, now)) return false;
    const remoteEventAt = cloudTime(cp.eventAt, now);
    const localEventAt = cloudTime(payload.eventAt, now);
    if (lifecycle === "active" && remoteEventAt > localEventAt && !cleanString(payload.pickupCode)) {
      return true;
    }
    return (
      cloud.lifecycle === lifecycle &&
      cleanString(cp.importOrigin) === cleanString(payload.importOrigin) &&
      (typeof payload.sender !== "boolean" || payload.sender === cp.sender) &&
      cleanString(cp.status) === cleanString(payload.status) &&
      (!cleanString(payload.carrierCode) || cleanString(cp.carrierCode) === cleanString(payload.carrierCode)) &&
      (!cleanString(payload.phone4) || cleanString(cp.phone4) === cleanString(payload.phone4)) &&
      (!cleanString(payload.pickupCode) ||
        (cleanString(cp.pickupCode) === cleanString(payload.pickupCode) &&
          cleanString(cp.pickupLocation) === cleanString(payload.pickupLocation))) &&
      (remoteCompleted > 0) === (localCompleted > 0)
    );
  }

  if (type === "parcel_pickup") {
    if (normalizeWaybill(cleanString(cp.waybill)) !== normalizeWaybill(cleanString(payload.waybill))) {
      return false;
    }
    const remoteCaptured = cloudTime(cp.capturedAt, now);
    const localCaptured = cloudTime(payload.capturedAt, now);
    const remoteCompleted = cloudTime(cp.completedAt, now);
    const localCompleted = cloudTime(payload.completedAt, now);
    // Remote history and a local active card captured within a day are the same capture whose completion has
    // not reached this device yet, unless the local capture came after the remote completion: then this device
    // re-scanned (reactivated) the completed card and its active state must be uploaded.
    if ((cloud.lifecycle === "history" || remoteCompleted > 0) && lifecycle === "active" &&
        Math.abs(remoteCaptured - localCaptured) < WAYBILL_REUSE_MIN_GAP_MS &&
        !(remoteCompleted > 0 && localCaptured > remoteCompleted)) {
      return true;
    }
    if (remoteCaptured > localCaptured && lifecycle === "active") {
      return true;
    }
    return (
      cloud.lifecycle === lifecycle &&
      (!cleanString(payload.brandId) || cleanString(cp.brandId) === cleanString(payload.brandId)) &&
      (!parcelCodeCarrier(payload.carrierCode) || parcelCodeCarrier(cp.carrierCode) === parcelCodeCarrier(payload.carrierCode)) &&
      cleanString(cp.code) === cleanString(payload.code) &&
      cleanString(cp.location) === cleanString(payload.location) &&
      (remoteCompleted > 0) === (localCompleted > 0) &&
      cleanString(cp.note) === cleanString(payload.note)
    );
  }

  if (type === "parcel_handoff") {
    const remoteCompleted = cloudTime(cp.completedAt, now);
    const localCompleted = cloudTime(payload.completedAt, now);
    // A local active handoff captured after the remote completion is this device's re-scan of that handoff,
    // so its active state is not converged with the remote history and must be uploaded.
    const localCaptured = cloudTime(payload.capturedAt, now);
    if ((cloud.lifecycle === "history" || remoteCompleted > 0) && lifecycle === "active" &&
        !(remoteCompleted > 0 && localCaptured > remoteCompleted)) {
      return true;
    }
    const futureBound = now + 366 * 86_400_000;
    const remoteLink = handoffLink(cp);
    const localLink = handoffLink(payload);
    const platform = returnPlatform(payload.platform, payload.returnPlatform);
    return (
      cloud.lifecycle === lifecycle &&
      cleanString(cp.platform) === cleanString(payload.platform) &&
      (!platform || (sameHandoffCapture(cp, payload) && returnPlatform(cp.platform, cp.returnPlatform) === platform)) &&
      (!localLink.waybill || remoteLink.waybill === localLink.waybill) &&
      (!localLink.carrierCode || remoteLink.carrierCode === localLink.carrierCode) &&
      cleanString(cp.code) === cleanString(payload.code) &&
      cloudTime(cp.windowStartAt, futureBound) === cloudTime(payload.windowStartAt, futureBound) &&
      cloudTime(cp.windowEndAt, futureBound) === cloudTime(payload.windowEndAt, futureBound) &&
      cleanString(cp.windowText) === cleanString(payload.windowText) &&
      (remoteCompleted > 0) === (localCompleted > 0) &&
      cleanString(cp.note) === cleanString(payload.note)
    );
  }

  if (type === "express_watch_feedback") {
    if (cloud.lifecycle !== "active") return false;
    if (cleanString(cp.waybill).toUpperCase() !== cleanString(payload.waybill).toUpperCase()) {
      return false;
    }
    const remoteActedAt = cloudTime(cp.actedAt, now);
    const localActedAt = cloudTime(payload.actedAt, now);
    const remoteAction = cp.action;
    const localAction = payload.action;
    const remoteWatchId = cleanString(cp.watchRecordId);
    const localWatchId = cleanString(payload.watchRecordId);
    if (remoteActedAt > localActedAt) return true;
    if (remoteActedAt < localActedAt) return false;
    if (remoteAction === "deleted" && localAction !== "deleted") return true;
    if (remoteAction !== localAction) return false;
    return !localWatchId || remoteWatchId === localWatchId || Boolean(remoteWatchId);
  }

  return (
    cloud.lifecycle === lifecycle &&
    stablePayloadDigest(cp) === stablePayloadDigest(payload)
  );
}

export function stablePayloadDigest(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stablePayloadDigest).join(",")}]`;
  if (isPlainObject(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stablePayloadDigest((value as Record<string, unknown>)[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

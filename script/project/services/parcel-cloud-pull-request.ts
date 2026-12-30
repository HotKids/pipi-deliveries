import { estimateOriginsEnabled, integer, jdOrderEstimatesEnabled, jdOrderImagesEnabled } from "./parcel-cloud-metadata";
import { deliveryEstimateOrigin, isCainiaoProbability } from "./platform-parcel-data";
import { MEAL_UUID } from "./meal/records";
import { asPlainObject, isPlainObject } from "./value-guards";
import type { ParcelCloudSnapshot, ParcelCloudSession, ParcelCloudEnvelope, ParcelCloudRecordType } from "./parcel-cloud-sync";

export function parcelPullRequest(state: ParcelCloudSnapshot): Record<string, unknown> {
  if (!state.session) throw new Error("Missing parcel cloud sync session");
  const { session, snapshot } = state;
  return {
    schemaVersion: 1,
    generation: session.generation,
    epoch: snapshot?.epoch ?? (state.cursor !== null ? session.epoch : ""),
    cursor: snapshot?.cursor ?? (state.cursor ?? 0),
    ...(snapshot ? { pageToken: snapshot.token } : {}),
    includeEditTime: true,
    includeExpressNotes: true,
    includePddPrivacyExtension: true,
    includeParcelHandoffs: true,
    ...parcelProjection(state, session),
  };
}

export function storedParcelProjection(raw: ParcelCloudSnapshot) {
  return {
    ...(raw.parcelCodeLinksSnapshot === true ? { parcelCodeLinksSnapshot: true as const } : {}),
    ...(raw.recordDetailsSnapshot === true ? { recordDetailsSnapshot: true as const } : {}),
    ...(raw.manualProductNamesSnapshot === true ? { manualProductNamesSnapshot: true as const } : {}),
    ...(raw.jdOrderTitlesSnapshot === true ? { jdOrderTitlesSnapshot: true as const } : {}),
    ...(raw.jdOrderEstimatesSnapshot === true ? { jdOrderEstimatesSnapshot: true as const } : {}),
    ...(raw.pddDispatchSnapshot === true ? { pddDispatchSnapshot: true as const } : {}),
    ...(raw.pddOrderIdSnapshot === true ? { pddOrderIdSnapshot: true as const } : {}),
    ...(raw.cainiaoEstimatesSnapshot === true ? { cainiaoEstimatesSnapshot: true as const } : {}),
    ...(raw.motoEstimatesSnapshot === true ? { motoEstimatesSnapshot: true as const } : {}),
    ...(raw.estimateOriginsSnapshot === true ? { estimateOriginsSnapshot: true as const } : {}),
    ...(raw.jdOrderImagesSnapshot === true ? { jdOrderImagesSnapshot: true as const } : {}),
    ...(raw.recordDetailsV2Snapshot === true ? { recordDetailsV2Snapshot: true as const } : {}),
  };
}

export function parcelProjection(state: ParcelCloudSnapshot, session: ParcelCloudSession) {
  return {
    includeExpressMetadata: true,
    ...(state.manualProductNamesSnapshot && session.manualProductNamesSupported && session.expressTitleClockSupported
      ? { includeManualProductNames: true as const } : {}),
    ...(state.jdOrderTitlesSnapshot && session.jdOrderTitlesSupported ? { includeJdOrderTitles: true as const } : {}),
    ...(jdOrderEstimatesEnabled(state, session) ? { includeJdOrderEstimates: true as const } : {}),
    ...(jdOrderImagesEnabled(state, session) ? { includeExpressProductImage: true as const, includeJdOrderImages: true as const } : {}),
    ...(session.expressTitleClockSupported ? { includeExpressTitleClock: true as const } : {}),
    includeExpressPddLink: true,
    includeParcelCodeNotes: true,
    includeParcelCodeLinks: true,
    includePdd: true,
    ...(state.pddDispatchSnapshot && session.pddDispatchSupported ? { includePddDispatch: true as const } : {}),
    ...(state.pddOrderIdSnapshot && session.pddOrderIdSupported ? { includePddOrderId: true as const } : {}),
    ...(state.cainiaoEstimatesSnapshot && session.cainiaoEstimatesSupported ? { includeCainiaoEstimates: true as const } : {}),
    ...(state.motoEstimatesSnapshot && session.motoEstimatesSupported ? { includeMotoEstimates: true as const } : {}),
    ...(estimateOriginsEnabled(state, session) ? { includeEstimateOrigins: true as const } : {}),
    includeVivoDouyin: true,
    ...(session.expressWatchFeedbackSupported ? { includeExpressWatchFeedback: true as const } : {}),
    ...(state.recordDetailsSnapshot && session.recordDetailsSupported ? { includeRecordDetails: true as const } : {}),
    ...(state.recordDetailsV2Snapshot && session.recordDetailsV2Supported ? { includeRecordDetailsV2: true as const } : {}),
  } as const;
}

export function parcelProjectionAccepts(projection: ReturnType<typeof parcelProjection>, payload: Record<string, unknown>): boolean {
  if (payload.deliveryEstimateSource !== undefined) {
    const origin = deliveryEstimateOrigin(payload);
    if (!origin || !integer(payload.deliveryEstimateObservedAt, 1) ||
        !(origin === "moto" ? projection.includeMotoEstimates : projection.includeEstimateOrigins)) return false;
  }
  if (!projection.includeCainiaoEstimates &&
      (isCainiaoProbability(payload.deliveryEstimate) || payload.replacesProductImageUrl !== undefined)) return false;
  if (payload.pddOrderId !== undefined && !projection.includePddOrderId) return false;
  if ((payload.pddDispatchAt !== undefined || payload.pddDispatchText !== undefined) && !projection.includePddDispatch) return false;
  if (payload.jdOrderConflict !== undefined || (payload.productNameManual && !projection.includeManualProductNames) ||
      (payload.productImageUrl !== undefined && !projection.includeExpressProductImage)) return false;
  if (payload.orderSubject !== undefined && (!projection.includeJdOrderTitles ||
      (payload.deliveryEstimate !== undefined && !projection.includeJdOrderEstimates))) return false;
  return (payload.jdOrderId === undefined && payload.returnPlatform === undefined) || !!projection.includeRecordDetailsV2;
}

export function recoverInvalidPullState(
  current: ParcelCloudSnapshot,
  expectedGeneration: number | undefined,
  errorCode: string,
  hasSnapshot: boolean,
): ParcelCloudSnapshot | null {
  if (current.batch || current.session?.generation !== expectedGeneration) return null;
  if (errorCode === "endpoint_generation_conflict") {
    return { ...current, session: undefined, cursor: null, snapshot: undefined };
  }
  if (errorCode === "invalid_cloud_record_page" && hasSnapshot) {
    return { ...current, snapshot: undefined };
  }
  if (errorCode === "invalid_cloud_record_cursor") {
    return { ...current, cursor: null, snapshot: undefined };
  }
  return null;
}

export function isInvalidPullSnapshotError(errorCode: string, hasSnapshot: boolean): boolean {
  return errorCode === "invalid_cloud_record_cursor" || (errorCode === "invalid_cloud_record_page" && hasSnapshot);
}

/** Matches Worker `mergeExpressWatchFeedback` (`cloud_records.js:383-392`). */
export function mergeParcelCloudWatchFeedback(
  previous: Record<string, unknown> | undefined,
  incoming: Record<string, unknown>,
): Record<string, unknown> {
  if (!previous) return { ...incoming };
  if (previous.waybill !== incoming.waybill) {
    throw new Error("invalid_cloud_record_payload");
  }
  const prevActed = integer(previous.actedAt, 1) ? previous.actedAt : 0;
  const nextActed = integer(incoming.actedAt, 1) ? incoming.actedAt : 0;
  if (nextActed > prevActed) return { ...incoming };
  if (nextActed < prevActed) return { ...previous };
  if (incoming.action !== previous.action) {
    return incoming.action === "deleted" ? { ...incoming } : { ...previous };
  }
  return incoming.watchRecordId ? { ...incoming } : { ...previous };
}

const ALLOWED_TYPES = new Set<ParcelCloudRecordType>([
  "express",
  "express_metadata",
  "express_pdd_link",
  "express_note",
  "parcel_pickup",
  "parcel_handoff",
  "express_watch_feedback",
]);

function uuid(value: unknown): value is string {
  return typeof value === "string" && MEAL_UUID.test(value);
}

export function sessionFromParcelResponse(value: Record<string, unknown>): ParcelCloudSession {
  if (
    value.ok !== true ||
    value.schemaVersion !== 1 ||
    value.enabled !== true ||
    typeof value.ownerId !== "string" ||
    !/^[0-9a-f]{64}$/.test(value.ownerId) ||
    typeof value.endpointId !== "string" ||
    !/^scripting-parcel:[0-9a-f]{64}$/.test(value.endpointId) ||
    !integer(value.generation, 1) ||
    !uuid(value.epoch) ||
    !integer(value.nextSequence, 1)
  ) {
    throw new Error("Invalid parcel cloud sync session");
  }
  return {
    ownerId: value.ownerId,
    endpointId: value.endpointId,
    generation: value.generation,
    epoch: value.epoch,
    nextSequence: value.nextSequence,
    ...(value.pddDispatchSupported === true ? { pddDispatchSupported: true as const } : {}),
    ...(value.pddOrderIdSupported === true ? { pddOrderIdSupported: true as const } : {}),
    ...(value.cainiaoEstimatesSupported === true ? { cainiaoEstimatesSupported: true as const } : {}),
    ...(value.motoEstimatesSupported === true ? { motoEstimatesSupported: true as const } : {}),
    ...(value.estimateOriginsSupported === true ? { estimateOriginsSupported: true as const } : {}),
    ...(value.expressParcelDetailsSupported === true ? { expressParcelDetailsSupported: true as const } : {}),
    ...(value.manualProductNamesSupported === true && value.expressTitleClockSupported === true
      ? { manualProductNamesSupported: true as const } : {}),
    ...(value.jdOrderTitlesSupported === true ? { jdOrderTitlesSupported: true as const } : {}),
    ...(value.jdOrderTitlesSupported === true && value.jdOrderEstimatesSupported === true
      ? { jdOrderEstimatesSupported: true as const } : {}),
    ...(value.jdOrderTitlesSupported === true && value.jdOrderImagesSupported === true
      ? { jdOrderImagesSupported: true as const } : {}),
    ...(value.expressTitleClockSupported === true ? { expressTitleClockSupported: true as const } : {}),
    ...(value.expressWatchFeedbackSupported === true ? { expressWatchFeedbackSupported: true as const } : {}),
    ...(value.recordDetailsSupported === true ? { recordDetailsSupported: true as const } : {}),
    ...(value.recordDetailsV2Supported === true ? { recordDetailsV2Supported: true as const } : {}),
  };
}

export function sameEndpoint(a: ParcelCloudSession, b: ParcelCloudSession): boolean {
  return (
    a.ownerId === b.ownerId &&
    a.endpointId === b.endpointId &&
    a.generation === b.generation
  );
}

export function parseEnvelope(raw: unknown): ParcelCloudEnvelope | null {
  const record = asPlainObject(raw);
  if (
    !record ||
    !uuid(record.recordId) ||
    typeof record.type !== "string" ||
    !ALLOWED_TYPES.has(record.type as ParcelCloudRecordType) ||
    !integer(record.revision, 1) ||
    !integer(record.changedAt) ||
    (record.lifecycle !== "active" && record.lifecycle !== "history") ||
    !integer(record.historyAt) ||
    typeof record.deleted !== "boolean"
  ) {
    return null;
  }
  const editedAt = integer(record.editedAt) ? record.editedAt : record.changedAt;
  if (record.deleted) {
    const reason = record.reason === "user" || record.reason === "retention" ? record.reason : "retention";
    return {
      recordId: record.recordId,
      type: record.type as ParcelCloudRecordType,
      revision: record.revision,
      changedAt: record.changedAt,
      editedAt,
      lifecycle: record.lifecycle,
      historyAt: record.historyAt,
      deleted: true,
      reason,
    };
  }
  if (!isPlainObject(record.payload)) return null;
  return {
    recordId: record.recordId,
    type: record.type as ParcelCloudRecordType,
    revision: record.revision,
    changedAt: record.changedAt,
    editedAt,
    lifecycle: record.lifecycle,
    historyAt: record.historyAt,
    deleted: false,
    payload: record.payload as Record<string, unknown>,
  };
}

// A continuation and a pending batch both pin the old wire projection until completion.
export function needsParcelProjectionUpgrade(state: ParcelCloudSnapshot): boolean {
  const session = state.session;
  return Boolean(session && !state.batch && !state.snapshot && (
    (session.pddDispatchSupported && !state.pddDispatchSnapshot) ||
    (session.pddOrderIdSupported && !state.pddOrderIdSnapshot) ||
    (session.cainiaoEstimatesSupported && !state.cainiaoEstimatesSnapshot) ||
    (session.motoEstimatesSupported && !state.motoEstimatesSnapshot) ||
    (session.estimateOriginsSupported && !state.estimateOriginsSnapshot) ||
    (session.recordDetailsSupported && !state.recordDetailsSnapshot) ||
    (session.recordDetailsV2Supported && !state.recordDetailsV2Snapshot) ||
    (session.manualProductNamesSupported && !state.manualProductNamesSnapshot) ||
    (session.jdOrderTitlesSupported && !state.jdOrderTitlesSnapshot) ||
    (session.jdOrderEstimatesSupported && !state.jdOrderEstimatesSnapshot) ||
    (session.jdOrderImagesSupported && !state.jdOrderImagesSnapshot)));
}

export function upgradeParcelProjection(state: ParcelCloudSnapshot): ParcelCloudSnapshot {
  const session = state.session;
  if (!session || !needsParcelProjectionUpgrade(state)) return state;
  const initial = session.recordDetailsSupported && !state.recordDetailsSnapshot;
  const details = session.recordDetailsV2Supported && !state.recordDetailsV2Snapshot;
  const titles = session.jdOrderTitlesSupported && !state.jdOrderTitlesSnapshot;
  const estimates = session.jdOrderEstimatesSupported && !state.jdOrderEstimatesSnapshot;
  const images = session.jdOrderImagesSupported && !state.jdOrderImagesSnapshot;
  const manual = session.manualProductNamesSupported && !state.manualProductNamesSnapshot;
  return {
    ...state, cursor: null,
    ...(session.pddDispatchSupported ? { pddDispatchSnapshot: true } : {}),
    ...(session.pddOrderIdSupported ? { pddOrderIdSnapshot: true } : {}),
    ...(session.cainiaoEstimatesSupported ? { cainiaoEstimatesSnapshot: true } : {}),
    ...(session.motoEstimatesSupported ? { motoEstimatesSnapshot: true } : {}),
    ...(session.estimateOriginsSupported ? { estimateOriginsSnapshot: true } : {}),
    ...(manual ? { manualProductNamesSnapshot: true } : {}),
    ...(titles ? { jdOrderTitlesSnapshot: true } : {}),
    ...(estimates ? { jdOrderEstimatesSnapshot: true } : {}),
    ...(images ? { jdOrderImagesSnapshot: true } : {}),
    ...(initial ? { recordDetailsSnapshot: true } : {}),
    ...(details ? { recordDetailsV2Snapshot: true,
      synced: Object.fromEntries(Object.entries(state.synced).map(([id, entry]) =>
        [id, entry.type === "parcel_handoff" ? { ...entry, revision: 0 } : entry])),
    } : {}),
  };
}

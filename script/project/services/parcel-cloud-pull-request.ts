import { integer } from "./parcel-cloud-metadata";
import type { ParcelCloudSnapshot } from "./parcel-cloud-sync";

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
    includeExpressMetadata: true,
    ...(session.expressTitleClockSupported ? { includeExpressTitleClock: true } : {}),
    includeExpressPddLink: true,
    includePddPrivacyExtension: true,
    includeParcelHandoffs: true,
    includeParcelCodeNotes: true,
    includeParcelCodeLinks: true,
    includePdd: true,
    includeVivoDouyin: true,
    ...(session.expressWatchFeedbackSupported ? { includeExpressWatchFeedback: true } : {}),
    ...(state.recordDetailsSnapshot && session.recordDetailsSupported ? { includeRecordDetails: true } : {}),
    ...(state.recordDetailsV2Snapshot && session.recordDetailsV2Supported ? { includeRecordDetailsV2: true } : {}),
  };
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

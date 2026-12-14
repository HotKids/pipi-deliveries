import { clearRememberedCainiaoH5BrandCodes, forgetRememberedCainiaoH5BrandCode } from "../cainiao-h5";
import { formatCjkSpacing } from "../cjk-spacing";
import { replayPendingShipmentNotifications } from "../notifications";
import {
  sharedCommitSequence,
  sharedData,
  sharedStateText,
  publishSharedData,
  withSharedFileTransaction,
  SharedCommitConflict,
  prefetchSharedStateFiles,
  type PrefetchedStateFiles,
} from "../shared-file-transaction";
import {
  activeWatchScope,
  internationalShipment,
  legacyWatchSnapshot,
  refreshInternationalShipments,
  retireLegacyWatchSnapshot,
  type WatchSnapshot,
} from "../international-records";
import type { AppState, PickupCodeRecord, Shipment, ShipmentNotificationEvent, WidgetSnapshot } from "../../models";
import { parcelCardKey } from "../parcel-pickup";
import { waybillPickupIdentity } from "../parcel-cloud-pickup";
import { keepPlatformFields } from "../platform-parcel-merge";
import {
  buildWidgetSnapshot,
  isConfirmedNoItemOrder,
  isHiddenCompletedOrderPlaceholder,
  isHiddenSignedShipment,
  isHiddenCancelledShipment,
  normalizeWaybill,
  pruneShipments,
  sortShipments,
  shipmentPresentationStatus,
} from "../status";
import { displayWaybill } from "../shipment-policy";
import {
  changedSinceLastLogged,
  diagnosticErrorDetails,
  diagnosticState,
  diagnosticsEnabled,
  writeDiagnostic,
} from "../logger";
import {
  recordNotificationDecisions,
  recordRowPresentationChanges,
  type NotificationDecision,
} from "../row-diagnostics";
import { attachedShipmentIds, withWaybillOwnership } from "../waybill-ownership";
import { SCRIPT_BINDING_SOURCE } from "../script-source";
import { accountOrderProjectionRouteHash } from "../account-sync-policy";
import { migrateLegacyShipmentRoutes } from "../routes";
import { writeDurableText } from "../durable-files";
import { shipmentNotificationEvent } from "../notification-events";
import { carrierAwaitingRecognition } from "../carrier-gate";
import { newerWaybillReuseGeneration } from "../waybill-reuse";
import { carrySigningHold, clearSigningPostedUnlessSigned, pruneRowLedgerForState } from "../row-ledger";
import { cainiaoImageCacheKey, pruneProductImages } from "../product-image-cache";
import {
  STATE_KEY,
  STATE_BACKUP_KEY,
  STATE_DURABLE_SLOT_A,
  STATE_DURABLE_SLOT_B,
  type LegacyAppState,
  type StoredStateEnvelope,
  type EncodedState,
  emptyState,
  stableJson,
  checksum,
  encodeState,
  isCurrentState,
  type StoredStateRead,
  type DecodedStoredState,
  decodeStoredRaw,
  readStoredState,
  readDurableState,
  recordStateRevision,
  mirrorStoredState,
  matchesEncoded,
  storedStringMatches,
  type StoredEnvelopeHeader,
  type StoredHeaderRead,
  decodeStoredEnvelopeHeader,
  readStoredStateHeader,
  chooseStoredHeader,
  readDurableStateHeader,
  orderedStoredStates,
  durableSlotForRevision,
} from "./envelope";
import {
  uniqueBindings,
  normalizeEnhancementUnsubscribes,
  mirrorBindingBackup,
  restoreInitialBindingBackup,
  restoreLegacyBindingBackup,
  reconcileCainiaoShipmentEnhancement,
} from "./account-state";
import {
  prunePending,
  pruneExpiredManualPlaceholders,
  mergeEmptyTimelineRetirements,
  applyEmptyTimelineRetirements,
  prunePickupCodeRecords,
  normalizeWatchFeedback,
  normalizeCloudPddTombstones,
  latestWatchTrackAtMs,
  normalizeIgnoredCloudManualWaybills,
  collectPrunedSignedManualIgnores,
  visibleShipments,
  retainDurableShipments,
  isStoredShipmentRetained,
  stateRetentionExpired,
  preserveDurableOrderProjections,
} from "./retention";
import {
  pruneOrderProjectionReferencesForState,
  pruneShipmentRoutesForState,
  pruneRoutesForState,
  sidecarOwnersShrank,
  type WidgetSnapshotSidecar,
  widgetLocalDayKey,
  widgetSnapshotSidecarPath,
  writeWidgetSnapshotSidecar,
} from "./sidecars";
import { migrate, legacyRouteMigrations, migratePendingSources, normalizeShipmentAuthorities } from "./migration";
import { migrateShipmentSources } from "./shipment-migration";
import {
  type StateSaveOptions,
  withStaleStatusClocks,
  signingHoldFields,
  withSigningHoldTime,
  heldSigningEvent,
  withOneHeldSigningPerRow,
  signingTakeovers,
  type TakeoverRetireReason,
  withAbsorbedSigningsReleased,
  withCarrierHold,
  settleCarrierHolds,
} from "./signing";
import { withoutDuplicateSmsPickups, associateSavedPickups } from "./pickup-merge";

let pendingCommit: EncodedState | null = null;

let routesPruneDirty = false;

let productImagesPruneDirty = false;

/** The UI retains the last unrecoverable load failure until a successful read. */
let lastStateLoadFailure: "read_failed" | "migration_failed" | null = null;

export function stateLoadFailure(): "read_failed" | "migration_failed" | null {
  return lastStateLoadFailure;
}

// Counts this runtime's state publications; a cached result is reusable only while it is unchanged.
let stateWriteCount = 0;

function writeDurableState(stored: EncodedState): void {
  stateWriteCount += 1;
  publishSharedData({}, stored.serialized);
  // Legacy mirrors are recoverable compatibility copies, never publication authority.
  try { writeDurableText(durableSlotForRevision(stored.state.revision), stored.serialized); }
  catch { /* The immutable shared generation already owns this commit. */ }
}

function readValidWidgetSnapshotSidecar(now: number): WidgetSnapshot | null {
  try {
    if (pendingCommit || lastStateLoadFailure) return null;
    const sidecarPath = widgetSnapshotSidecarPath();
    if (!FileManager.existsSync(sidecarPath) || !FileManager.isFileSync(sidecarPath)) {
      return null;
    }
    const sidecar = JSON.parse(
      FileManager.readAsStringSync(sidecarPath),
    ) as Partial<WidgetSnapshotSidecar>;
    if (
      sidecar.version !== 2 ||
      typeof sidecar.stateRevision !== "number" ||
      typeof sidecar.stateChecksum !== "string" ||
      typeof sidecar.createdAtMs !== "number" ||
      typeof sidecar.localDayKey !== "string" ||
      typeof sidecar.nextVisibilityChangeAtMs !== "number" ||
      (sidecar.watchScope !== null && sidecar.watchScope !== activeWatchScope()) ||
      !sidecar.snapshot ||
      sidecar.localDayKey !== widgetLocalDayKey(now) ||
      !(now >= sidecar.createdAtMs && now < sidecar.nextVisibilityChangeAtMs)
    ) {
      return null;
    }
    const shared = sharedStateText();
    let winning: StoredEnvelopeHeader | null = null;
    const decodedHeaders = new Map<string, StoredHeaderRead>();
    const decodeHeader = (raw: unknown): StoredHeaderRead => {
      if (typeof raw !== "string") return decodeStoredEnvelopeHeader(raw);
      const cached = decodedHeaders.get(raw);
      if (cached) return cached;
      const result = decodeStoredEnvelopeHeader(raw);
      if (result.valid) decodedHeaders.set(raw, result);
      return result;
    };
    if (shared != null) {
      const read = decodeHeader(shared);
      if (read.invalid || read.failed || !read.valid) return null;
      winning = read.valid;
    } else {
      const primary = readStoredStateHeader(STATE_KEY, false, decodeHeader);
      const backup = readStoredStateHeader(STATE_BACKUP_KEY, true, decodeHeader);
      const durableA = readDurableStateHeader(STATE_DURABLE_SLOT_A, decodeHeader);
      const durableB = readDurableStateHeader(STATE_DURABLE_SLOT_B, decodeHeader);
      if (
        primary.invalid || backup.invalid || durableA.invalid || durableB.invalid ||
        primary.failed || backup.failed || durableA.failed || durableB.failed
      ) {
        return null;
      }
      winning = chooseStoredHeader(primary, backup, durableA, durableB);
    }
    if (
      !winning ||
      winning.header.revision !== sidecar.stateRevision ||
      winning.envelopeChecksum !== sidecar.stateChecksum
    ) {
      return null;
    }
    if (sidecar.emptyShellProjectionHashes) {
      for (const [id, expectedHash] of Object.entries(sidecar.emptyShellProjectionHashes)) {
        if (accountOrderProjectionRouteHash(id) !== expectedHash) return null;
      }
    }
    const snap = sidecar.snapshot;
    return {
      ...snap,
      generatedAtMs: now,
      headline: snap.headline ? { ...snap.headline } : null,
      compactIcons: snap.compactIcons.map((item) => ({ ...item })),
      rows: snap.rows.map((item) => ({ ...item })),
    };
  } catch {
    return null;
  }
}

function legacyConsensus(
  primary: StoredStateRead,
  backup: StoredStateRead,
): DecodedStoredState | null {
  const left = primary.recoverableLegacy;
  const right = backup.recoverableLegacy;
  if (!left || !right) return null;
  if (
    left.legacySchema !== right.legacySchema ||
    left.envelopeChecksum !== right.envelopeChecksum ||
    left.header.revision !== right.header.revision ||
    left.header.updatedAtMs !== right.header.updatedAtMs ||
    left.fingerprint !== right.fingerprint ||
    stableJson(left.state) !== stableJson(right.state)
  ) return null;
  return left;
}

function pendingIsOlderThan(
  pending: EncodedState,
  durable: DecodedStoredState,
): boolean {
  return durable.header.revision > pending.state.revision ||
    (
      durable.header.revision === pending.state.revision &&
      durable.header.updatedAtMs > pending.state.updatedAtMs
    );
}

export function loadState(now = Date.now()): AppState {
  return loadStateSnapshot(now).state;
}

let appStateRead: Promise<AppState> | undefined;

let appSnapshot: LoadedStateSnapshot | undefined;

// Foreground consumers share a read-only view. The authoritative bytes and
// retention fences still decide when another runtime's write requires decoding.
export function readAppStateSnapshot(now = Date.now()): LoadedStateSnapshot {
  return appSnapshot = readStateSnapshot(now, appSnapshot);
}

export function loadAppState(): Promise<AppState> {
  return appStateRead ??= prefetchSharedStateFiles().catch(() => undefined)
    .then(files => {
      appSnapshot = readStateSnapshot(Date.now(), appSnapshot, files);
      return importLegacyWatchState(appSnapshot.state);
    })
    .finally(() => { appStateRead = undefined; });
}

/** A verified snapshot can be reused within an operation while the authoritative bytes still match. */
export type LoadedStateSnapshot = Readonly<{ state: AppState; verified?: { serialized: string; readAtMs: number } }>;

export function loadStateSnapshot(now = Date.now(), prior?: LoadedStateSnapshot): LoadedStateSnapshot {
  return readStateSnapshot(now, prior);
}

function readStateSnapshot(now: number, prior?: LoadedStateSnapshot,
  prefetched?: PrefetchedStateFiles): LoadedStateSnapshot {
  try {
  return withSharedFileTransaction(() => {
    const shared = sharedStateText(false, prefetched);
    if (prior?.verified && prior.verified.serialized === shared && now >= prior.verified.readAtMs &&
        !pendingCommit && !lastStateLoadFailure && !routesPruneDirty &&
        !productImagesPruneDirty && !stateRetentionExpired(prior.state, now)) return prior;
    // Read every physical copy, but validate identical bytes only once in this call.
    // Other hosts can advance the authoritative bytes independently of our revision.
    const decoded = new Map<string, StoredStateRead>();
    const decode = (raw: unknown): StoredStateRead => {
      if (typeof raw !== "string") return decodeStoredRaw(raw);
      const existing = decoded.get(raw);
      if (existing) return existing;
      const result = decodeStoredRaw(raw);
      if (result.valid) decoded.set(raw, result);
      return result;
    };
    const primary = readStoredState(STATE_KEY, false, decode);
    const backup = readStoredState(STATE_BACKUP_KEY, true, decode);
    const durableA = readDurableState(STATE_DURABLE_SLOT_A, decode);
    const durableB = readDurableState(STATE_DURABLE_SLOT_B, decode);
    const sharedRead = shared == null ? null : decode(shared);
    let previousSharedDecoded: StoredStateRead | undefined;
    const readPreviousShared = (): StoredStateRead =>
      previousSharedDecoded ??= decode(sharedStateText(true, prefetched));
    const candidates = sharedRead
      ? (sharedRead.valid ? [sharedRead.valid] : orderedStoredStates(sharedRead, readPreviousShared()))
      : orderedStoredStates(primary, backup, durableA, durableB);
    let chosen: DecodedStoredState | null = candidates[0] ?? null;

    if (pendingCommit && chosen && pendingIsOlderThan(pendingCommit, chosen)) {
      pendingCommit = null;
    }

    let recoveredLegacy = false;
    if (!chosen && shared == null) {
      chosen = legacyConsensus(primary, backup);
      recoveredLegacy = chosen != null;
    }

    const durableInvalid = durableA.invalid || durableB.invalid;
    const durableFailed = durableA.failed || durableB.failed;
    let rejectedDiagnosticEmitted = false;
    if (!recoveredLegacy && (primary.invalid || backup.invalid || durableInvalid)) {
      rejectedDiagnosticEmitted = true;
      writeDiagnostic(
        "storage.state.rejected",
        {
          result: durableInvalid
            ? "invalid_durable"
            : primary.invalid
              ? backup.invalid ? "invalid_both" : "invalid_primary"
              : "invalid_backup",
        },
        "warning",
      );
    } else if (!recoveredLegacy && (primary.failed || backup.failed || durableFailed)) {
      rejectedDiagnosticEmitted = true;
      writeDiagnostic(
        "storage.state.rejected",
        {
          result: durableFailed
            ? "read_failed_durable"
            : primary.failed
              ? backup.failed ? "read_failed_both" : "read_failed_primary"
              : "read_failed_backup",
        },
        primary.failed && backup.failed && durableFailed ? "error" : "warning",
      );
    } else if (sharedRead?.invalid) {
      rejectedDiagnosticEmitted = true;
      writeDiagnostic("storage.state.rejected", { result: "invalid_payload" }, "warning");
    }
    if (!chosen) {
      if (shared != null || primary.invalid || backup.invalid || durableInvalid ||
          primary.failed || backup.failed || durableFailed) {
        lastStateLoadFailure = "read_failed";
        throw new Error("本地快递数据读取失败，请稍后重试");
      }
      lastStateLoadFailure = null;
      return { state: restoreInitialBindingBackup(emptyState()) };
    }

    // Try older generations before failing. An unreadable existing store must never
    // become a writable empty state: every writer and cleanup path loads here first.
    let restored: AppState | null = null;
    let chosenState: LegacyAppState | AppState | null = null;
    let legacyBindingRecoveryDurable = true;
    let healthyBindingBackup = false;
    let migrationAttempted = 0;
    const attempts = recoveredLegacy ? [...[chosen]] : [...candidates];
    let sharedFallbackAppended = !sharedRead?.valid;
    for (let attemptIndex = 0; attemptIndex < attempts.length; attemptIndex++) {
      const candidate = attempts[attemptIndex]!;
      const parsedState = candidate.state;
      migrationAttempted++;
      try {
        const migrated = migrate(parsedState, now);
        if (recoveredLegacy) {
          const recovery = restoreLegacyBindingBackup(migrated);
          restored = recovery.state;
          legacyBindingRecoveryDurable = recovery.durable;
        } else {
          restored = migrated;
          healthyBindingBackup = mirrorBindingBackup(restored);
        }
        chosen = candidate;
        chosenState = parsedState;
        break;
      } catch {
        writeDiagnostic(
          "storage.state.rejected",
          { result: "migration_failed", revision: candidate.header.revision },
          "warning",
        );
        if (!recoveredLegacy && !sharedFallbackAppended) {
          sharedFallbackAppended = true;
          const fallback = readPreviousShared().valid;
          if (fallback && fallback.serialized !== candidate.serialized) {
            attempts.push(fallback);
          }
        }
      }
    }
    if (!restored || !chosenState) {
      lastStateLoadFailure = "migration_failed";
      writeDiagnostic(
        "storage.state.rejected",
        { result: "migration_failed", attempted: migrationAttempted },
        "error",
      );
      throw new Error("Local delivery data migration failed; original copies were preserved.");
    }
    lastStateLoadFailure = null;
    if (recoveredLegacy) {
      writeDiagnostic(
        "storage.state.recovered",
        {
          revision: chosen.header.revision,
          result: legacyBindingRecoveryDurable
            ? "legacy_consensus"
            : "legacy_consensus_backup_pending",
        },
      );
    }
    const routeMigrations = legacyRouteMigrations(chosenState);
    try {
      migrateLegacyShipmentRoutes(routeMigrations, now);
    } catch {
      /* route migration is retried on the next load; local timelines remain available */
    }
    const shouldPruneOnLoad =
      routesPruneDirty ||
      productImagesPruneDirty ||
      !isCurrentState(chosenState) ||
      sidecarOwnersShrank(chosenState, restored);
    if (shouldPruneOnLoad) {
      routesPruneDirty = !pruneOrderProjectionReferencesForState(restored, now);
    }
    if (recoveredLegacy && !legacyBindingRecoveryDurable) return { state: restored };
    const encoded = encodeState(restored, chosen);
    const primaryMatches = matchesEncoded(primary, encoded);
    const backupMatches = matchesEncoded(backup, encoded);
    const durableMatches = shared === encoded.serialized;
    if (!durableMatches) {
      try {
        writeDurableState(encoded);
        recordStateRevision(encoded.state.revision);
        writeWidgetSnapshotSidecar(encoded.state, encoded.checksum, now);
      } catch (error) {
        if (error instanceof SharedCommitConflict) throw error;
        writeDiagnostic(
          "storage.state.failed",
          { ...diagnosticState(encoded.state), result: "durable_heal_failed" },
          "error",
        );
        return { state: encoded.state };
      }
    }
    const slot = durableSlotForRevision(encoded.state.revision);
    const readSlot = slot === STATE_DURABLE_SLOT_A ? durableA : durableB;
    const slotMatches = matchesEncoded(readSlot, encoded);
    if (!slotMatches && !matchesEncoded(readDurableState(slot, decode), encoded)) {
      try { writeDurableText(slot, encoded.serialized); }
      catch { /* A failed legacy mirror repair cannot replace the shared authority. */ }
    }
    if (!primaryMatches || !backupMatches) {
      if (!primaryMatches) mirrorStoredState(STATE_KEY, encoded, false);
      if (!backupMatches) mirrorStoredState(STATE_BACKUP_KEY, encoded, true);
      pendingCommit = encoded;
      if (
        storedStringMatches(STATE_KEY, false, encoded.serialized) &&
        storedStringMatches(STATE_BACKUP_KEY, true, encoded.serialized)
      ) {
        pendingCommit = null;
      }
    }
    if (recoveredLegacy) mirrorBindingBackup(encoded.state);
    if (encoded.state.emptyTimelineRetirements?.length) {
      if (!pruneShipmentRoutesForState(encoded.state, now)) {
        routesPruneDirty = true;
      }
    }
    if (
      productImagesPruneDirty ||
      !isCurrentState(chosenState) ||
      sidecarOwnersShrank(chosenState, encoded.state)
    ) {
      productImagesPruneDirty = !pruneProductImages(
        chosenState.shipments,
        encoded.state.shipments,
        now,
      );
    }
    const verified = durableMatches && primaryMatches && backupMatches && slotMatches && healthyBindingBackup &&
      !rejectedDiagnosticEmitted && !pendingCommit && !shouldPruneOnLoad && !routeMigrations.length &&
      !encoded.state.emptyTimelineRetirements?.length;
    return { state: encoded.state, ...(verified ? { verified: { serialized: encoded.serialized, readAtMs: now } } : {}) };
  });
  } catch (error) {
    if (!(error instanceof SharedCommitConflict) && !lastStateLoadFailure) lastStateLoadFailure = "read_failed";
    throw error;
  }
}

export function loadWidgetSnapshot(now = Date.now()): WidgetSnapshot {
  const cached = readValidWidgetSnapshotSidecar(now);
  if (cached) return cached;
  const state = importLegacyWatchState(loadState(now));
  const snapshot = buildWidgetSnapshot(visibleShipments(state, now), now);
  try {
    const shared = sharedStateText();
    if (shared != null) {
      const envelope = JSON.parse(shared) as Partial<StoredStateEnvelope>;
      if (envelope.schema === 3 && typeof envelope.checksum === "string") {
        writeWidgetSnapshotSidecar(
          state,
          envelope.checksum.toLowerCase(),
          now,
          snapshot,
        );
      }
    }
  } catch {
    /* best-effort sidecar refresh */
  }
  return snapshot;
}

export function saveState(
  candidate: AppState,
  now = Date.now(),
  notificationCommit: StateSaveOptions = {},
  previousInTransaction?: AppState,
): AppState {
  if (previousInTransaction) {
    return saveStateAndPrune(candidate, now, notificationCommit, previousInTransaction).state;
  }
  let expectedStateRef: string | undefined;
  try { expectedStateRef = sharedData().stateRef; }
  catch { throw new Error("本地快递数据保存失败"); }
  return withSharedFileTransaction(() => {
    if (sharedData().stateRef !== expectedStateRef) {
      throw new Error("Delivery state changed; reload before saving");
    }
    return saveStateAndPrune(candidate, now, notificationCommit).state;
  });
}

// The last Watch page this runtime committed or confirmed unchanged, with the state it produced.
let lastWatchCommit: { scope: string; snapshot: string; writes: number; state: AppState } | undefined;

// Review item 8 (1): an unchanged Watch page leaves the shared state untouched (no write, no revision),
// so `watchSource.observedAtMs` keeps the last *changed* page. The time of the last unchanged read is
// kept here, per scope and outside AppState, for the background read throttle in `watchRefreshDue`.
const WATCH_READ_MARKER_KEY = "pipi_deliveries_watch_read_v1";

function unchangedWatchReadAtMs(scope: string): number {
  try {
    const raw = Storage.get<string>(WATCH_READ_MARKER_KEY, { shared: true });
    if (typeof raw !== "string") return 0;
    const marker = JSON.parse(raw) as { scope?: unknown; observedAtMs?: unknown };
    const observedAtMs = Number(marker.observedAtMs);
    return marker.scope === scope && Number.isFinite(observedAtMs) && observedAtMs > 0 ? observedAtMs : 0;
  } catch { return 0; }
}

function recordUnchangedWatchRead(scope: string, observedAtMs: number): void {
  // A stale read never moves the marker back.
  if (!scope || !(observedAtMs > 0) || unchangedWatchReadAtMs(scope) >= observedAtMs) return;
  try { Storage.set(WATCH_READ_MARKER_KEY, JSON.stringify({ scope, observedAtMs }), { shared: true }); }
  catch { /* The marker only throttles background reads; a lost write costs one more read. */ }
}

export function commitWatchSnapshot(input: WatchSnapshot): AppState {
  lastWatchCommit = undefined;
  const committed = commitWatchSnapshotLocked(input);
  if (committed.watchSource?.scope === input.scope && committed.watchSource.snapshot === input.snapshot &&
      input.snapshot) {
    lastWatchCommit = { scope: input.scope, snapshot: input.snapshot, writes: stateWriteCount, state: committed };
  }
  return committed;
}

function commitWatchSnapshotLocked({ shipments, ...source }: WatchSnapshot): AppState {
  return withSharedFileTransaction(() => {
    const now = Date.now();
    const state = loadState(now);
    if (stateLoadFailure() || source.scope !== activeWatchScope()) return state;
    const previousSource = state.watchSource?.scope === source.scope ? state.watchSource : undefined;
    if (previousSource && previousSource.observedAtMs > source.observedAtMs) return state;
    const existing = state.shipments.filter(internationalShipment);
    const byId = new Map((previousSource ? existing : []).map(row => [row.identity.id, row]));
    const scopedFeedback = (state.watchFeedback ?? []).filter(entry => entry.scope === source.scope);
    const feedbackByRecordId = new Map(scopedFeedback.map(entry => [entry.watchRecordId, entry]));
    const feedbackByWaybill = new Map(scopedFeedback.map(entry => [normalizeWaybill(entry.waybill), entry]));
    const revivedRecordIds = new Set<string>();
    const unchangedPage = Boolean(previousSource && source.snapshot && previousSource.snapshot === source.snapshot);
    const watches = (unchangedPage ? shipments.filter(row => byId.has(row.identity.id)) : shipments).filter(row => {
      const recordId = row.identity.id.startsWith("watch:") ? row.identity.id.slice("watch:".length) : "";
      const feedback = (recordId ? feedbackByRecordId.get(recordId) : undefined) ??
        feedbackByWaybill.get(normalizeWaybill(displayWaybill(row)));
      if (feedback?.action === "deleted") {
        const retrackedNewWatchRecord = Boolean(
          row.updatedAtMs > feedback.actedAt &&
          recordId &&
          feedback.watchRecordId &&
          recordId !== feedback.watchRecordId,
        );
        // IOS-PARITY-12 & W1: an in-flight/same-ms read or an unchanged scan timestamp on the same Watch record
        // keeps the deleted Watch hidden; resurface when a strictly newer scan arrives after deletion OR when Bot
        // creates a brand-new Watch record (recordId !== feedback.watchRecordId) with updatedAtMs > actedAt.
        if (
          retrackedNewWatchRecord ||
          (source.observedAtMs > feedback.actedAt && latestWatchTrackAtMs(row) > feedback.latestTrackAtMs)
        ) {
          revivedRecordIds.add(feedback.watchRecordId);
          return true;
        }
        return false;
      }
      return true;
    }).map(row => {
      const recordId = row.identity.id.startsWith("watch:") ? row.identity.id.slice("watch:".length) : "";
      const feedback = (recordId ? feedbackByRecordId.get(recordId) : undefined) ??
        feedbackByWaybill.get(normalizeWaybill(displayWaybill(row)));
      const staleOldRecordFeedback = Boolean(
        feedback &&
        (revivedRecordIds.has(feedback.watchRecordId) ||
          (row.updatedAtMs > feedback.actedAt &&
            recordId &&
            feedback.watchRecordId &&
            recordId !== feedback.watchRecordId)),
      );
      if (staleOldRecordFeedback && feedback) {
        revivedRecordIds.add(feedback.watchRecordId);
      }
      const completedAtMs = !staleOldRecordFeedback && feedback?.action === "completed" ? feedback.actedAt : undefined;
      const old = byId.get(row.identity.id);
      if (!old) {
        return completedAtMs && !row.forcedCompletedAtMs ? { ...row, forcedCompletedAtMs: completedAtMs } : row;
      }
      return {
        ...row,
        identity: { ...row.identity, createdAtMs: old.identity.createdAtMs },
        note: old.note,
        forcedCompletedAtMs: old.forcedCompletedAtMs ?? completedAtMs,
        detailSelection: old.detailSelection,
        updatedAtMs: Math.max(row.updatedAtMs, old.updatedAtMs + 1),
      };
    }).filter(row => isStoredShipmentRetained(row, now));
    if (previousSource?.snapshot === source.snapshot && !revivedRecordIds.size &&
        watches.length === existing.length && watches.every(row => byId.has(row.identity.id))) {
      recordUnchangedWatchRead(source.scope, source.observedAtMs);
      return state;
    }
    const nextWatchFeedback = revivedRecordIds.size
      ? scopedFeedback.filter(entry => !revivedRecordIds.has(entry.watchRecordId))
      : scopedFeedback;
    return saveState({ ...state, watchSource: source,
      watchFeedback: nextWatchFeedback,
      shipments: [...state.shipments.filter(row => !internationalShipment(row)), ...watches],
    }, now, { notifyChanges: Boolean(previousSource) }, state);
  });
}

function importLegacyWatchState(state: AppState): AppState {
  if (state.watchSource) return state;
  const legacy = legacyWatchSnapshot();
  if (!legacy) return state;
  const imported = commitWatchSnapshot(legacy);
  // The imported rows now live in the shared state; the old cache must not be read on every load.
  if (imported.watchSource?.scope === legacy.scope) retireLegacyWatchSnapshot();
  return imported;
}

/**
 * Whether a background runtime should read the Watch page: none recorded or the last is two minutes old.
 * The last read is the later of the last changed page and the last unchanged read of the same scope.
 */
export function watchRefreshDue(state: AppState, now = Date.now()): boolean {
  const source = state.watchSource;
  const observed = source ? Math.max(source.observedAtMs, unchangedWatchReadAtMs(source.scope)) : 0;
  return !(observed > 0 && now - observed >= 0 && now - observed < 120_000);
}

export async function refreshStoredWatchShipments(budgetMs?: number): Promise<AppState | undefined> {
  const startedAt = Date.now();
  const snapshot = await refreshInternationalShipments(budgetMs);
  if (!snapshot) return undefined;
  // D105: a Watch read that reached this runtime ends with one line; an unchanged page is written once per change
  // of result, so the two-minute cadence does not repeat it.
  const finish = (result: "committed" | "unchanged" | "denied", state: AppState) => {
    if (result !== "committed" && !changedSinceLastLogged("cloud.international.refresh", result)) return state;
    // D188 (D29, D251): the Watch read is one cloud.sync line of the international domain.
    writeDiagnostic("cloud.sync.completed", {
      domain: "international", stage: "watch_page", result, records: snapshot.shipments.length, durationMs: Date.now() - startedAt,
    });
    return state;
  };
  // An unchanged Watch page needs no shared-state transaction while this runtime has written nothing
  // since its previous commit. Callers keep the newer of this result and any state they already hold.
  const last = lastWatchCommit;
  if (last && snapshot.snapshot && last.scope === snapshot.scope && last.snapshot === snapshot.snapshot &&
      last.writes === stateWriteCount && snapshot.scope === activeWatchScope()) {
    recordUnchangedWatchRead(snapshot.scope, snapshot.observedAtMs);
    return finish("unchanged", last.state);
  }
  const writesBefore = stateWriteCount;
  let committed = commitWatchSnapshot(snapshot);
  const wrote = stateWriteCount > writesBefore;
  if (wrote && committed.pendingNotifications?.some((event) => !event.awaitingCarrier)) {
    try {
      const replayed = await replayPendingShipmentNotifications(undefined, {
        deadlineAtMs: budgetMs !== undefined ? startedAt + budgetMs : undefined,
      });
      if (replayed && replayed.revision > committed.revision) committed = replayed;
    } catch {
      /* Notification replay is best-effort; unacknowledged events remain queued in AppState. */
    }
  }
  return finish(!snapshot.snapshot ? "denied" : wrote ? "committed" : "unchanged", committed);
}

/**
 * A background runtime's Watch page read beside or after its domestic pass: the widget runs both concurrently inside
 * the same budget (§8.4 #6), while the App Intent and Shortcut refresh run after the domestic pass (G-HIGH-10). It
 * runs only when the stored page is due and more than two seconds of the runtime's budget are left. It returns the
 * newer state, or nothing; a failure is logged and never discards the domestic result.
 */
export async function refreshDueWatchShipments(state: AppState, budgetMs?: number): Promise<AppState | undefined> {
  if (!watchRefreshDue(state, Date.now()) || budgetMs !== undefined && budgetMs <= 2_000) return undefined;
  try {
    const watch = await refreshStoredWatchShipments(budgetMs);
    return watch && watch.revision > state.revision ? watch : undefined;
  } catch (error) {
    writeDiagnostic("cloud.sync.failed", { domain: "international", stage: "watch_page",
      ...diagnosticErrorDetails(error) }, "warning");
    return undefined;
  }
}

export function saveStateAndPrune(
  candidate: AppState,
  now: number,
  notificationCommit: StateSaveOptions,
  previousInTransaction?: AppState,
  pickupCodeRecords?: readonly PickupCodeRecord[],
): { state: AppState; routesPruned: boolean; verified?: { serialized: string; readAtMs: number } } {
  const startedAtMs = Date.now();
  // ACK/defer read inside this transaction; its CAS retry re-reads before reusing the snapshot.
  const previous = previousInTransaction ?? loadState(now);
  const readDurationMs = Date.now() - startedAtMs;
  const emptyTimelineRetirements = mergeEmptyTimelineRetirements(
    previous.emptyTimelineRetirements, candidate.emptyTimelineRetirements, candidate.shipments,
  );
  const previousById = new Map(
    previous.shipments.map((shipment) => [shipment.identity.id, shipment]),
  );
  const candidateBindings = uniqueBindings(candidate.bindings || []);
  const normalizedShipments = withWaybillOwnership(
    previous.shipments,
    preserveDurableOrderProjections(
      previous.shipments,
      migrateShipmentSources(candidate.shipments)
        .map((shipment) => {
          // A rebuilt feed/detail row may omit the original terminal timestamp.
          // The persisted owner keeps that clock until the row is actually removed.
          // A new parcel on a reused number is not that owner (user 2026-10-02): the old clock stays behind.
          const persisted = previousById.get(shipment.identity.id);
          if (persisted?.identity.hadRealWaybill && shipment.identity.accountOrder &&
              persisted.identity.sourceId === shipment.identity.sourceId) {
            shipment = { ...shipment, identity: { ...shipment.identity, hadRealWaybill: true } };
          }
          shipment = reconcileCainiaoShipmentEnhancement(shipment, candidateBindings);
          const settledAtMs = newerWaybillReuseGeneration(persisted, shipment)
            ? undefined
            : persisted?.settledAtMs;
          const normalized = normalizeShipmentAuthorities(
            settledAtMs ? { ...shipment, settledAtMs } : shipment,
            now,
          );
          const saved = persisted?.pickup;
          const generation = normalized.waybillReuseAtMs ?? 0;
          const prior = saved && saved.waybill === displayWaybill(normalized) &&
            saved.waybillGeneration === generation && saved.capturedAtMs >= generation ? saved : undefined;
          let pickup = normalized.pickup ?? prior;
          // A provider refresh can rebuild this exact capture while retaining neither its cloud ID nor its completion.
          if (pickup && prior?.cloudRecordId && pickup.code === prior.code && pickup.capturedAtMs === prior.capturedAtMs) {
            pickup = { ...pickup, cloudRecordId: pickup.cloudRecordId ?? prior.cloudRecordId,
              ...(prior.editedAtMs && !pickup.editedAtMs ? { editedAtMs: prior.editedAtMs } : {}),
              ...(prior.completedAtMs && !pickup.completedAtMs ? { completedAtMs: prior.completedAtMs } : {}) };
          }
          if (pickup && notificationCommit.deletedCloudPickups?.size && notificationCommit.deletedCloudPickups.has(
            pickup.cloudRecordId ?? waybillPickupIdentity(pickup.waybill, pickup.code, pickup.capturedAtMs),
          )) pickup = undefined;
          const withPickup = pickup === normalized.pickup ? normalized : { ...normalized, pickup };
          return keepPlatformFields(persisted, withPickup);
        }),
      now,
    ),
    now,
    (shipment) => normalizeShipmentAuthorities(shipment, now),
  );
  // Hidden signed rows retain all source authority until their deletion cutoff.
  const preRetentionShipments = applyEmptyTimelineRetirements(
    normalizedShipments, emptyTimelineRetirements, now,
  );
  const durableShipments = retainDurableShipments(preRetentionShipments, now);
  const prunedManualIgnores = collectPrunedSignedManualIgnores(preRetentionShipments, durableShipments, now);
  const { shipments: retainedShipments, records: mergedPickupCodes } = associateSavedPickups(
    { ...candidate, shipments: pruneExpiredManualPlaceholders(durableShipments, now) },
    pickupCodeRecords ?? notificationCommit.pickupCodeRecords ?? previous.pickupCodeRecords, now, previous.shipments, notificationCommit,
  );
  // D245 (D237): the rows this commit deleted by retention and the rows kept hidden, recorded after the commit.
  const retentionRemoved = normalizedShipments.length - retainedShipments.length;
  // Counted only while recording is on, so a commit without diagnostics does no extra pass over its rows.
  const retentionHidden = diagnosticsEnabled()
    ? retainedShipments.length - pruneShipments(retainedShipments, now).length : 0;
  const reusedNumberRows = new Set(retainedShipments
    .filter((shipment) => newerWaybillReuseGeneration(previousById.get(shipment.identity.id), shipment))
    .map((shipment) => shipment.identity.id));
  const savedShipments = withStaleStatusClocks(retainedShipments, previousById, reusedNumberRows,
    notificationCommit.context?.orderMerges);
  // This outbox has one owner; an older refresh snapshot cannot erase or revive its obligations.
  const unsubscribes = normalizeEnhancementUnsubscribes(previous.pendingEnhancementUnsubscribes).filter(item =>
    item.id !== notificationCommit.acknowledgedEnhancementUnsubscribeId);
  if (notificationCommit.enhancementUnsubscribe) {
    const [pending] = normalizeEnhancementUnsubscribes([notificationCommit.enhancementUnsubscribe]);
    if (!pending) throw new Error("本机解绑记录保存失败");
    if (!unsubscribes.some(item => item.id === pending.id)) unsubscribes.push(pending);
  }
  const savedPickupCodes = prunePickupCodeRecords(
    withoutDuplicateSmsPickups({ ...candidate, shipments: retainedShipments }, mergedPickupCodes, now),
    now,
  );
  const artworkUpdate = notificationCommit.pickupArtworkChoice;
  let pickupArtworkChoices = previous.pickupArtworkChoices;
  if (pickupArtworkChoices || artworkUpdate) {
    const owned = new Set(savedPickupCodes?.map(record => parcelCardKey({ target: { recordId: record.id } })));
    for (const shipment of retainedShipments) {
      if (!shipment.pickup) continue;
      owned.add(parcelCardKey({ target: {
        shipmentId: shipment.identity.id,
        waybill: normalizeWaybill(shipment.pickup.waybill),
        waybillGeneration: shipment.pickup.waybillGeneration,
      } }));
    }
    pickupArtworkChoices = Object.fromEntries(Object.entries({
      ...pickupArtworkChoices, ...(artworkUpdate ? { [artworkUpdate.key]: artworkUpdate.value } : {}),
    }).filter(([key]) => owned.has(key)));
  }
  const savedWatchSource = candidate.watchSource ?? previous.watchSource;
  const savedWatchFeedback = normalizeWatchFeedback(candidate.watchFeedback ?? previous.watchFeedback)
    .filter(entry => !savedWatchSource || entry.scope === savedWatchSource.scope);
  const savedCloudPddTombstones = normalizeCloudPddTombstones(
    candidate.cloudPddTombstones ?? previous.cloudPddTombstones,
    now,
  );
  const nextPendingQueries = prunePending(
    migratePendingSources(candidate.pendingQueries),
    now,
  );
  const manuallyReaddedWaybills = new Set<string>();
  for (const pending of nextPendingQueries) {
    const w = normalizeWaybill(pending.waybill);
    if (w) manuallyReaddedWaybills.add(w);
  }
  for (const shipment of retainedShipments) {
    if (
      !previousById.has(shipment.identity.id) &&
      shipment.identity.manuallyAdded &&
      !shipment.cloudExpressOrigin &&
      !shipment.pddCloudOrigin &&
      !shipment.pddImport
    ) {
      const w = normalizeWaybill(displayWaybill(shipment));
      if (w) manuallyReaddedWaybills.add(w);
    }
  }
  const baseIgnoredManualWaybills = candidate.ignoredCloudManualWaybills ?? previous.ignoredCloudManualWaybills;
  const savedIgnoredCloudManualWaybills = normalizeIgnoredCloudManualWaybills(
    prunedManualIgnores.length
      ? [...(baseIgnoredManualWaybills ?? []), ...prunedManualIgnores]
      : baseIgnoredManualWaybills,
    now,
  ).filter((entry) => !manuallyReaddedWaybills.has(entry.waybill));
  const next: AppState = {
    version: 2,
    revision: Math.max(previous.revision, candidate.revision) + 1,
    updatedAtMs: now,
    activeSource: SCRIPT_BINDING_SOURCE,
    bindings: uniqueBindings(candidate.bindings),
    pendingQueries: nextPendingQueries,
    shipments: sortShipments(savedShipments),
    ...(savedWatchSource ? {
      watchSource: savedWatchSource,
    } : {}),
    ...(savedWatchFeedback.length ? { watchFeedback: savedWatchFeedback } : {}),
    ...(savedCloudPddTombstones.length ? { cloudPddTombstones: savedCloudPddTombstones } : {}),
    ...(savedIgnoredCloudManualWaybills.length ? { ignoredCloudManualWaybills: savedIgnoredCloudManualWaybills } : {}),
    migratedClearManualCloudImported_0948: true,
    ...(savedPickupCodes ? { pickupCodeRecords: savedPickupCodes } : {}),
    ...(pickupArtworkChoices && Object.keys(pickupArtworkChoices).length ? { pickupArtworkChoices } : {}),
    // An unsent event of the old parcel goes with it when a new parcel takes the reused number (user 2026-10-02).
    // 4039 review (2026-12-08): held signings too; a reused waybill is another parcel, not a new generation.
    pendingNotifications: (previous.pendingNotifications || []).filter((event) =>
      event.id !== notificationCommit.acknowledgedId &&
      !notificationCommit.acknowledgedIds?.has(event.id) &&
      !reusedNumberRows.has(event.shipmentId)
    ),
    ...(unsubscribes.length ? { pendingEnhancementUnsubscribes: unsubscribes } : {}),
    // 一次性 feed 槽重建的标记跟着状态走：候选没带就沿用存着的，都没有就从现在起算（只有读盘时
    // 遇到没标记的老状态才会给包打 feedRebuildPending）。
    feedSlotRebuiltAtMs: candidate.feedSlotRebuiltAtMs || previous.feedSlotRebuiltAtMs || now,
    ...(emptyTimelineRetirements.length ? { emptyTimelineRetirements } : {}),
  };
  if (notificationCommit.deferredId) {
    const events = next.pendingNotifications || [];
    next.pendingNotifications = [
      ...events.filter((event) => event.id !== notificationCommit.deferredId),
      ...events.filter((event) => event.id === notificationCommit.deferredId),
    ];
  }
  const releasedEvent = notificationCommit.releasedEvent;
  if (releasedEvent) {
    // 4039 review (2026-12-08): a release decided on another row's copy (a takeover moved the event since) leaves the
    // stored event as it is; the drain reads that as event_gone.
    next.pendingNotifications = (next.pendingNotifications || []).map((event) =>
      event.id === releasedEvent.id && event.shipmentId === releasedEvent.shipmentId ? releasedEvent : event);
  }
  // Rows that received a deliverable event in this save; a held event of theirs is superseded (T23).
  const freshEventShipmentIds = new Set<string>();
  // D131: the notification decisions this commit makes, for the diagnostic log only.
  const decisions: NotificationDecision[] = [];
  const recordDecisions = diagnosticsEnabled();
  if (notificationCommit.notifyChanges) {
    const context = notificationCommit.context;
    const baselineById = context?.previousById || previousById;
    const events: ShipmentNotificationEvent[] = [];
    // 归属方案 T3：挂靠行不通知（它自己的新节点也不单独推送，T7）。
    const attached = attachedShipmentIds(next.shipments);
    for (const shipment of next.shipments) {
      if (isHiddenSignedShipment(shipment, now) || isHiddenCancelledShipment(shipment, now) || isConfirmedNoItemOrder(shipment) ||
          isHiddenCompletedOrderPlaceholder(shipment) ||
          attached.has(shipment.identity.id)) {
        // A hidden or attached row whose change would otherwise have notified is recorded as suppressed.
        const baseline = baselineById.get(shipment.identity.id);
        if (recordDecisions && baseline && baseline !== shipment && shipmentNotificationEvent(baseline, shipment, {})) {
          decisions.push({ shipment, result: "suppressed", skipReason: attached.has(shipment.identity.id) ? "attached"
            : isConfirmedNoItemOrder(shipment) ? "no_item_order" : "retention_hidden" });
        }
        continue;
      }
      const merge = context?.orderMerges?.get(shipment.identity.id);
      const rule = { statusChangeOnly: merge != null };
      // Merge round: the absorbed waybill row's state in this round's snapshot is the baseline.
      const absorbedId = merge?.find((id) => baselineById.has(id));
      // 「当新件初次出现，不通知」（用户 2026-10-02）：新件拿走复用号码的那一行时，旧件不是它的上一次状态。
      const sameGeneration = (baseline: Shipment | null | undefined) =>
        baseline && !newerWaybillReuseGeneration(baseline, shipment) ? baseline : null;
      const notificationBaseline =
        (absorbedId && baselineById.get(absorbedId)) || sameGeneration(baselineById.get(shipment.identity.id));
      // 4039 review (2026-12-08): a held signing's baseline is the row as persisted just before this
      // write (the state an earlier checkpoint of this round stored), the same previous row R1 reads; in a merge round
      // the absorbed waybill row while it is still stored (persistedPreviousRow).
      const persistedAbsorbedId = merge?.find((id) => previousById.has(id));
      const persistedBaseline = (persistedAbsorbedId && previousById.get(persistedAbsorbedId)) ||
        sameGeneration(previousById.get(shipment.identity.id)) || notificationBaseline;
      const event = shipmentNotificationEvent(
        notificationBaseline,
        shipment,
        rule,
        persistedBaseline,
      );
      if (recordDecisions && !notificationBaseline && !previousById.has(shipment.identity.id)) {
        decisions.push({ shipment, result: "suppressed", skipReason: "first_seen" });
      }
      // T23（用户 2026-09-26，跨端对齐裁决 #28）：承运商还没对上的行不带空白承运商排队，事件挂起，承运商对上时再生成标题。
      const hold = event ? carrierAwaitingRecognition(shipment) : false;
      if (recordDecisions && event && hold) decisions.push({ shipment, semantic: event.semantic, result: "held" });
      if (event && context && !shipmentNotificationEvent(
        (absorbedId && previousById.get(absorbedId)) || sameGeneration(previousById.get(shipment.identity.id)),
        shipment,
        rule,
      )) {
        // 4039 review (2026-12-08): the signing card another writer already queued for this row (held,
        // waiting for its carrier, or released and not yet posted). A pending event of this round is not turned into a
        // second, newly held signing beside it: that one is the row's card and keeps its hold (its baselines, taken
        // before the signing, and its episode), so the card is neither lost nor sent twice. A released
        // one counts too (its hold fields are gone); that also ends a duplicate 已签收 card HEAD sends when a round's
        // earlier event meets it. A signing waiting for its carrier still counts: it keeps those baselines, while this
        // round's rewrite would take them from the row the app had already signed. It is kept because this branch
        // marks the row fresh (settleCarrierHolds) only when it keeps an event of its own.
        const queuedSigning = Number(event.signingHeadlineAtMs) > 0 &&
          (next.pendingNotifications || []).some((other) => other.shipmentId === shipment.identity.id &&
            other.batchId !== context.batchId && other.semantic === "COMPLETED" &&
            (Number(other.signingHeadlineAtMs) > 0 || other.signingReleased === true));
        const sameCard = (pending: ShipmentNotificationEvent) =>
          (pending.title === event.title || formatCjkSpacing(pending.title) === formatCjkSpacing(event.title)) &&
          (pending.body === event.body || formatCjkSpacing(pending.body) === formatCjkSpacing(event.body)) &&
          pending.semantic === event.semantic && pending.iconName === event.iconName;
        // Another writer may have published and acknowledged this same transition.
        // Only retain this round's still-pending obligation; never recreate it.
        const retained = (next.pendingNotifications || []).filter((pending) =>
          pending.batchId === context.batchId && pending.shipmentId === shipment.identity.id
        ).filter((pending) => {
          // Only an obligation that would be rewritten into a newly held signing gives way.
          if (!queuedSigning || pending.signingReleased || Number(pending.signingHeadlineAtMs) > 0 ||
              sameCard(pending)) return true;
          if (recordDecisions) {
            decisions.push({ shipment, semantic: event.semantic, result: "suppressed", skipReason: "signing_queued" });
          }
          return false;
        }).map((pending) => pending.signingReleased ? pending : sameCard(pending)
          ? (pending.title === event.title && pending.body === event.body
            ? pending
            : { ...pending, title: event.title, body: event.body })
          : { ...pending, ...event,
            // 4039: the obligation keeps the hold it was queued with (its baselines and episode).
            ...(Number(pending.signingHeadlineAtMs) > 0 ? signingHoldFields(pending) : {}),
            id: checksum({ revision: next.revision, event }) })
          .map((pending) => withCarrierHold(withSigningHoldTime(pending, now), hold));
        events.push(...retained);
        // 4039 review (2026-12-08): only an event this round keeps supersedes the row's carrier-held one (settleCarrierHolds).
        if (!hold && retained.length) freshEventShipmentIds.add(shipment.identity.id);
        continue;
      }
      if (event) {
        // 4039: a later checkpoint of the round that already queued this signing keeps that hold: its baseline (taken
        // before the signing was first written) and the time it was created, so its episode and counters go on.
        const earlier = context && event.semantic === "COMPLETED" && Number(event.signingHeadlineAtMs) > 0
          ? (next.pendingNotifications || []).find((pending) => pending.batchId === context.batchId &&
            pending.shipmentId === shipment.identity.id && pending.semantic === "COMPLETED" &&
            !pending.signingReleased && Number(pending.signingHeadlineAtMs) > 0)
          : undefined;
        const queued = earlier ? { ...event, ...signingHoldFields(earlier) } : event;
        events.push(withCarrierHold(withSigningHoldTime({
          ...queued,
          ...(context ? { batchId: context.batchId } : {}),
          id: checksum({ revision: next.revision, event: queued }),
        }, now), hold));
        if (!hold) freshEventShipmentIds.add(shipment.identity.id);
      }
    }
    // One refresh compares against its initial snapshot and publishes each row's final
    // state. Earlier runs' unacknowledged events remain separate recovery obligations.
    next.pendingNotifications = [
      ...(next.pendingNotifications || []).filter((event) =>
        !context || event.batchId !== context.batchId
      ),
      ...events,
    ];
  }
  const superseded = (event: ShipmentNotificationEvent, reason: TakeoverRetireReason | "signing_superseded" = "signing_superseded",
    row?: Shipment) => {
    const shipment = recordDecisions && (row ?? next.shipments.find((item) => item.identity.id === event.shipmentId));
    if (shipment) decisions.push({ shipment, semantic: event.semantic, result: "suppressed", skipReason: reason });
  };
  const carriedHolds: Array<readonly [string, ShipmentNotificationEvent]> = [];
  next.pendingNotifications = withOneHeldSigningPerRow(settleCarrierHolds(
    withAbsorbedSigningsReleased(next.pendingNotifications || [], next.shipments, previous.shipments, signingTakeovers(
      next.pendingNotifications || [], previous.shipments, next.shipments,
      notificationCommit.notifyChanges ? notificationCommit.context?.absorbedRows : undefined,
    ), now, superseded, (from, event) => carriedHolds.push([from, event])),
    next.shipments, next.revision, now, freshEventShipmentIds,
  ), superseded);
  const stored = encodeState(next);
  try {
    writeDurableState(stored);
    recordStateRevision(stored.state.revision);
    writeWidgetSnapshotSidecar(stored.state, stored.checksum, now);
  } catch (error) {
    if (error instanceof SharedCommitConflict) throw error;
    writeDiagnostic(
      "storage.state.failed",
      { ...diagnosticState(next), result: "durable_write_failed" },
      "error",
    );
    throw new Error("本地快递数据保存失败");
  }
  const writeFinishedAtMs = Date.now();
  // Owner 2026-12-09 (「按建议」): a held card moved by this commit keeps its used rounds and refreshes on its new row,
  // carried before the ledger of a row this commit removed is pruned below.
  // Only a moved card still queued after the one-card-per-row pass below it, so a row's own hold keeps its own counts.
  for (const [from, event] of carriedHolds) {
    if (stored.state.pendingNotifications?.some((queued) => queued.id === event.id &&
        queued.shipmentId === event.shipmentId && heldSigningEvent(queued))) {
      carrySigningHold(from, event.shipmentId, now);
    }
  }
  const backupStored = mirrorStoredState(STATE_BACKUP_KEY, stored, true);
  let primaryStored = true;
  primaryStored = mirrorStoredState(STATE_KEY, stored, false);
  pendingCommit = stored;
  if (
    storedStringMatches(STATE_KEY, false, stored.serialized) &&
    storedStringMatches(STATE_BACKUP_KEY, true, stored.serialized)
  ) {
    pendingCommit = null;
  }
  const verifyFinishedAtMs = Date.now();
  const shouldPruneSidecars =
    Boolean(notificationCommit.forceSidecarPrune) ||
    routesPruneDirty ||
    productImagesPruneDirty ||
    sidecarOwnersShrank(previous, stored.state, reusedNumberRows);
  const replacedCainiaoImage = previous.shipments.some((row) => {
    const image = row.platformFields?.cainiaoImage;
    if (!image) return false;
    const next = stored.state.shipments.find((shipment) => shipment.identity.id === row.identity.id);
    return !next || cainiaoImageCacheKey(row) !== cainiaoImageCacheKey(next);
  });
  if (shouldPruneSidecars || replacedCainiaoImage) {
    productImagesPruneDirty = !pruneProductImages(previous.shipments, stored.state.shipments, now);
  }
  let routesPruned = true;
  if (shouldPruneSidecars) {
    routesPruned = pruneRoutesForState(stored.state, now);
    routesPruneDirty = !routesPruned;
    // 用户 2026-10-03 优化 1、3、5 续：每行台账（签收后放行、状态对齐记录、第一次识别时的锚点）只随行真正删除或运单号被新件
    // 接管而清掉。
    pruneRowLedgerForState(
      previous.shipments.map((shipment) => shipment.identity.id),
      stored.state.shipments.map((shipment) => shipment.identity.id),
      reusedNumberRows,
      now,
    );
  }
  // 4039 review (2026-12-08), C1: a posted signing record holds while its row stays signed; a row that left 已签收
  // drops it on this save.
  const storedById = new Map(stored.state.shipments.map((shipment) => [shipment.identity.id, shipment]));
  clearSigningPostedUnlessSigned(stored.state.shipments.map((shipment) => shipment.identity.id), (rowId) => {
    const shipment = storedById.get(rowId);
    return Boolean(shipment && shipmentPresentationStatus(shipment).semantic === "COMPLETED");
  }, now);
  if (
    previous.shipments.length > 0 &&
    stored.state.shipments.length === 0 &&
    stored.state.pendingQueries.length === 0 &&
    stored.state.bindings.length === 0
  ) {
    clearRememberedCainiaoH5BrandCodes();
  } else {
    const activeWaybills = new Set<string>();
    for (const shipment of stored.state.shipments) {
      const shown = normalizeWaybill(displayWaybill(shipment));
      const rawId = normalizeWaybill(shipment.identity.sourceId);
      if (shown) activeWaybills.add(shown);
      if (rawId) activeWaybills.add(rawId);
    }
    for (const prev of previous.shipments) {
      const stillPresent = stored.state.shipments.some((s) => s.identity.id === prev.identity.id);
      if (!stillPresent) {
        const shown = normalizeWaybill(displayWaybill(prev));
        const rawId = normalizeWaybill(prev.identity.sourceId);
        if (shown && !activeWaybills.has(shown)) forgetRememberedCainiaoH5BrandCode(shown);
        if (rawId && !activeWaybills.has(rawId)) forgetRememberedCainiaoH5BrandCode(rawId);
      }
    }
    for (const reusedId of reusedNumberRows) {
      const nextRow = stored.state.shipments.find((s) => s.identity.id === reusedId);
      const prevRow = previousById.get(reusedId);
      if (nextRow) forgetRememberedCainiaoH5BrandCode(displayWaybill(nextRow));
      if (prevRow) forgetRememberedCainiaoH5BrandCode(displayWaybill(prevRow));
    }
    const previousOwnedWaybills = new Set(
      previous.shipments.map((s) => normalizeWaybill(displayWaybill(s))).filter(Boolean),
    );
    for (const readdedWaybill of manuallyReaddedWaybills) {
      if (!previousOwnedWaybills.has(readdedWaybill)) {
        forgetRememberedCainiaoH5BrandCode(readdedWaybill);
      }
    }
  }
  const mirrorsStored = primaryStored && backupStored;
  // D160 (plan step 5, owner 2026-11-21 「删噪声，低价值类保底降到 10（推荐）」): a healthy commit writes no line; a slow
  // commit and a commit whose mirror copy failed (D243) still do. Failures and recoveries have their own lines.
  const commitDurationMs = Date.now() - startedAtMs;
  if (!mirrorsStored || commitDurationMs >= STORAGE_SLOW_COMMIT_MS) writeDiagnostic(
    "storage.state.saved",
    {
      ...diagnosticState(stored.state),
      commitProtocol: "immutable_link",
      commitSequence: sharedCommitSequence(),
      durationMs: commitDurationMs,
      readDurationMs,
      writeDurationMs: writeFinishedAtMs - startedAtMs - readDurationMs,
      verifyDurationMs: verifyFinishedAtMs - writeFinishedAtMs,
      pruneDurationMs: Date.now() - verifyFinishedAtMs,
      result: mirrorsStored
        ? "durable_and_mirrors"
        : "durable_only",
    },
    // D243: a mirror copy that failed to write is a degraded commit the next one repairs, so it is a WARNING.
    mirrorsStored ? "info" : "warning",
  );
  try {
    const batchId = notificationCommit.context?.batchId;
    // D245: written when rows were deleted, or when a nonzero number of hidden rows changed.
    if (retentionRemoved > 0 ||
        (retentionHidden > 0 && changedSinceLastLogged("storage.retention.hidden", String(retentionHidden), now))) {
      writeDiagnostic("storage.retention.applied", {
        ...(batchId && /^\d+$/.test(batchId) ? { flowId: batchId } : {}),
        removedRecords: Math.max(0, retentionRemoved), hiddenRecords: Math.max(0, retentionHidden),
        result: retentionRemoved > 0 ? "removed" : "hidden",
      });
    }
    recordRowPresentationChanges(previous.shipments, stored.state.shipments, batchId, now);
    recordNotificationDecisions(decisions, batchId);
  } catch { /* Diagnostics never change a commit. */ }
  const verified = mirrorsStored && !pendingCommit && !lastStateLoadFailure &&
    !routesPruneDirty && !productImagesPruneDirty && !stored.state.emptyTimelineRetirements?.length
    ? { serialized: stored.serialized, readAtMs: now }
    : undefined;
  appSnapshot = verified ? { state: stored.state, verified } : undefined;
  return { state: stored.state, routesPruned, ...(verified ? { verified } : {}) };
}

/** A commit at least this long is recorded even when it succeeded (D160). */
export const STORAGE_SLOW_COMMIT_MS = 1_000;

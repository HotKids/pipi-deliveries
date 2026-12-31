import { readDurableTextResult, writeDurableText } from "./durable-files";
import { MEAL_UUID } from "./meal/records";
import { integer } from "./parcel-cloud-metadata";
import { storedParcelProjection } from "./parcel-cloud-pull-request";
import type { ParcelCloudSnapshot, ParcelQuarantinedRecord, ParcelQuarantineHistoryEntry } from "./parcel-cloud-sync";
import { withSharedFileTransaction } from "./shared-file-transaction";
import { isPlainObject } from "./value-guards";

const PARCEL_CLOUD_FILE = "parcel-cloud-sync-v1.json";

type ParcelCloudStoreFile = Readonly<{
  version: 1;
  scopes: Readonly<Record<string, ParcelCloudSnapshot>>;
}>;

function emptyParcelCloudSnapshot(): ParcelCloudSnapshot {
  return {
    schemaVersion: 1,
    parcelCodeLinksSnapshot: true,
    cursor: null,
    remote: {},
    synced: {},
    edits: {},
  };
}

let memoryFallbackStore: ParcelCloudStoreFile = { version: 1, scopes: {} };

export function resetParcelCloudStoreForTests(): void {
  memoryFallbackStore = { version: 1, scopes: {} };
}

function readStoreFile(): ParcelCloudStoreFile {
  const candidates = readDurableTextResult(PARCEL_CLOUD_FILE).candidates;
  for (const rawText of candidates) {
    if (!rawText) continue;
    try {
      const parsed = JSON.parse(rawText) as Partial<ParcelCloudStoreFile>;
      if (parsed && parsed.version === 1 && isPlainObject(parsed.scopes)) {
        memoryFallbackStore = { version: 1, scopes: parsed.scopes as Record<string, ParcelCloudSnapshot> };
        return memoryFallbackStore;
      }
    } catch {
      // Try next durable candidate or fall back to in-memory store.
    }
  }
  return memoryFallbackStore;
}

function writeStoreFile(store: ParcelCloudStoreFile): void {
  memoryFallbackStore = store;
  writeDurableText(PARCEL_CLOUD_FILE, JSON.stringify(store));
}

export function normalizeQuarantinedEntries(
  raw: unknown,
  now = Date.now(),
): Record<string, ParcelQuarantinedRecord> {
  if (!isPlainObject(raw)) return {};
  const result: Record<string, ParcelQuarantinedRecord> = {};
  for (const [id, entry] of Object.entries(raw)) {
    if (typeof entry === "string") {
      if (entry) result[id] = { digest: entry, permanent: true };
      continue;
    }
    if (entry === true || (entry && typeof entry !== "object")) {
      result[id] = { digest: "*", permanent: true };
      continue;
    }
    if (!isPlainObject(entry)) continue;
    const digest = typeof entry.digest === "string" ? entry.digest : "";
    if (!digest) continue;
    if (entry.permanent === true) {
      result[id] = { digest, permanent: true };
      continue;
    }
    const expiresAtMs = typeof entry.expiresAtMs === "number" ? entry.expiresAtMs : 0;
    if (!Number.isFinite(expiresAtMs) || expiresAtMs <= now) continue;
    result[id] = { digest, expiresAtMs: Math.trunc(expiresAtMs) };
  }
  return result;
}

export function normalizeQuarantineHistoryEntries(
  raw: unknown,
): Record<string, ParcelQuarantineHistoryEntry> {
  if (!isPlainObject(raw)) return {};
  const result: Record<string, ParcelQuarantineHistoryEntry> = {};
  for (const [id, entry] of Object.entries(raw)) {
    if (!isPlainObject(entry)) continue;
    const digest = typeof entry.digest === "string" ? entry.digest : "";
    const rejections = typeof entry.rejections === "number" ? Math.trunc(entry.rejections) : 0;
    if (!digest || !Number.isFinite(rejections) || rejections <= 0) continue;
    result[id] = { digest, rejections };
  }
  return result;
}

function normalizeAppliedTombstones(raw: unknown): Record<string, number> {
  const revisions: Record<string, number> = {};
  if (isPlainObject(raw)) {
    for (const [id, revision] of Object.entries(raw)) {
      if (MEAL_UUID.test(id) && integer(revision, 1)) revisions[id] = revision;
    }
  }
  return revisions;
}

export function readParcelCloudState(scope: string, now = Date.now()): ParcelCloudSnapshot {
  if (!scope) return emptyParcelCloudSnapshot();
  const raw = readStoreFile().scopes[scope];
  if (!raw || raw.schemaVersion !== 1) return emptyParcelCloudSnapshot();
  const quarantined = normalizeQuarantinedEntries(raw.quarantined, now);
  const quarantineHistory = normalizeQuarantineHistoryEntries(raw.quarantineHistory);
  const appliedTombstones = normalizeAppliedTombstones(raw.appliedTombstones);
  return {
    schemaVersion: 1,
    ...(raw.session ? { session: raw.session } : {}),
    cursor: integer(raw.cursor) ? raw.cursor : null,
    ...(raw.snapshot ? { snapshot: raw.snapshot } : {}),
    remote: isPlainObject(raw.remote) ? raw.remote : {},
    synced: isPlainObject(raw.synced) ? raw.synced : {},
    edits: isPlainObject(raw.edits) ? raw.edits : {},
    ...(isPlainObject(raw.pddLinks) ? { pddLinks: raw.pddLinks } : {}),
    ...(Object.keys(quarantined).length ? { quarantined } : {}),
    ...(Object.keys(quarantineHistory).length ? { quarantineHistory } : {}),
    ...(Object.keys(appliedTombstones).length ? { appliedTombstones } : {}),
    ...(raw.legacyManualTitleCleaned === true ? { legacyManualTitleCleaned: true as const } : {}),
    ...storedParcelProjection(raw),
    ...(raw.batch ? { batch: raw.batch } : {}),
  };
}

export function updateParcelCloudState(
  scope: string,
  updater: (current: ParcelCloudSnapshot) => ParcelCloudSnapshot,
): ParcelCloudSnapshot {
  return withSharedFileTransaction(() => {
    const store = readStoreFile();
    const current = readParcelCloudState(scope);
    const next = updater(current);
    // Reconciliation rebuilds several maps even when no records changed. Skip unchanged projections
    // without serializing the full remote history on every pass.
    const keys = Object.keys({ ...current, ...next }) as (keyof ParcelCloudSnapshot)[];
    if (keys.some(key => current[key] !== next[key] && JSON.stringify(current[key]) !== JSON.stringify(next[key]))) {
      writeStoreFile({
        version: 1,
        scopes: { ...store.scopes, [scope]: next },
      });
    }
    return next;
  });
}

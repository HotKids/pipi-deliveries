import type { AppState, Shipment } from "../../models";
import { EXPRESS_POLICY } from "../../contracts/express-policy.generated";
import { SCRIPT_BINDING_SOURCE } from "../script-source";
import { readDurableTextResult } from "../durable-files";
import { sha256Hex } from "../scripting-data";

export const STATE_KEY = "pipi_deliveries_state_v1";

/** 只放一个数字：状态最近一次落盘的 revision，供投影等待轮询，不用每次全量 loadState（2026-09-06）。 */
const STATE_REVISION_KEY = "pipi_deliveries_state_revision_v1";

export const STATE_BACKUP_KEY = "pipi_deliveries_state_backup_v1";

export const STATE_DURABLE_SLOT_A = "state-v3-a.json";

export const STATE_DURABLE_SLOT_B = "state-v3-b.json";

export const PENDING_TTL_MS = EXPRESS_POLICY.pendingQueries.ttlMs;

export type LegacyAppState = {
  version: 1;
  revision: number;
  updatedAtMs: number;
  shipments: readonly Shipment[];
};

type LegacyStoredState = {
  schema: 1 | 2;
  checksum: string;
  state: LegacyAppState | AppState;
};

export type StoredStateEnvelope = {
  schema: 3;
  checksum: string;
  payload: string;
};

export type EncodedState = {
  serialized: string;
  checksum: string;
  state: AppState;
};

export function emptyState(): AppState {
  return {
    version: 2,
    revision: 0,
    updatedAtMs: 0,
    activeSource: SCRIPT_BINDING_SOURCE,
    bindings: [],
    pendingQueries: [],
    shipments: [],
  };
}

export function stableJson(value: unknown): string {
  const serialized = JSON.stringify(value, (_key, item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(item as Record<string, unknown>).sort()) {
      sorted[key] = (item as Record<string, unknown>)[key];
    }
    return sorted;
  });
  if (typeof serialized !== "string") throw new Error("状态数据无法序列化");
  return serialized;
}

export function checksum(value: unknown): string {
  return sha256Hex(stableJson(value));
}

function legacyChecksum(value: unknown): string {
  return sha256Hex(JSON.stringify(value));
}

export function encodeState(state: AppState, verified?: DecodedStoredState): EncodedState {
  const payload = stableJson(state);
  if (verified?.payload === payload && verified.serialized) {
    return {
      serialized: verified.serialized,
      checksum: verified.envelopeChecksum,
      // This load already parsed a private clone; reuse it only after normalized byte equality.
      state: verified.state as AppState,
    };
  }
  const checksum = sha256Hex(payload);
  const envelope: StoredStateEnvelope = { schema: 3, checksum, payload };
  return {
    serialized: JSON.stringify(envelope),
    checksum,
    state: JSON.parse(payload) as AppState,
  };
}

function isLegacyState(value: unknown): value is LegacyAppState {
  if (!value || typeof value !== "object") return false;
  const state = value as Partial<LegacyAppState>;
  return (
    state.version === 1 &&
    typeof state.revision === "number" &&
    typeof state.updatedAtMs === "number" &&
    Array.isArray(state.shipments)
  );
}

export function isCurrentState(value: unknown): value is AppState {
  if (!value || typeof value !== "object") return false;
  const state = value as Partial<AppState>;
  return (
    state.version === 2 &&
    typeof state.revision === "number" &&
    typeof state.updatedAtMs === "number" &&
    (state.activeSource === "interface5" || state.activeSource === "interface6") &&
    Array.isArray(state.bindings) &&
    Array.isArray(state.pendingQueries) &&
    Array.isArray(state.shipments)
  );
}

type StatePayloadHeader = {
  version: 1 | 2;
  revision: number;
  updatedAtMs: number;
};

export type StoredStateRead = {
  valid: DecodedStoredState | null;
  recoverableLegacy: DecodedStoredState | null;
  invalid: boolean;
  failed: boolean;
};

export type DecodedStoredState = {
  state: LegacyAppState | AppState;
  header: StatePayloadHeader;
  payload?: string;
  fingerprint?: string;
  serialized: string | null;
  legacySchema: 1 | 2 | null;
  envelopeChecksum: string;
};

function stateShape(value: unknown): value is LegacyAppState | AppState {
  return isLegacyState(value) || isCurrentState(value);
}

export function decodeStoredRaw(raw: unknown): StoredStateRead {
  try {
    if (raw == null) {
      return {
        valid: null,
        recoverableLegacy: null,
        invalid: false,
        failed: false,
      };
    }
    if (raw === "") {
      return {
        valid: null,
        recoverableLegacy: null,
        invalid: true,
        failed: false,
      };
    }
    if (typeof raw === "string") {
      const envelope = JSON.parse(raw) as Partial<StoredStateEnvelope>;
      if (
        envelope.schema !== 3 ||
        typeof envelope.checksum !== "string" ||
        !/^[a-f0-9]{64}$/i.test(envelope.checksum) ||
        typeof envelope.payload !== "string" ||
        sha256Hex(envelope.payload) !== envelope.checksum.toLowerCase()
      ) {
        return {
          valid: null,
          recoverableLegacy: null,
          invalid: true,
          failed: false,
        };
      }
      const state: unknown = JSON.parse(envelope.payload);
      if (
        !stateShape(state) || !Number.isFinite(state.revision) || !Number.isFinite(state.updatedAtMs) ||
        (state.version === 1 && (
          ("activeSource" in state && typeof state.activeSource !== "string") ||
          ("bindings" in state && !Array.isArray(state.bindings)) ||
          ("pendingQueries" in state && !Array.isArray(state.pendingQueries))
        ))
      ) {
        return {
          valid: null,
          recoverableLegacy: null,
          invalid: true,
          failed: false,
        };
      }
      return {
        valid: {
          state,
          header: { version: state.version, revision: state.revision, updatedAtMs: state.updatedAtMs },
          payload: envelope.payload,
          serialized: raw,
          legacySchema: null,
          envelopeChecksum: envelope.checksum.toLowerCase(),
        },
        recoverableLegacy: null,
        invalid: false,
        failed: false,
      };
    }

    if (!raw || typeof raw !== "object") {
      return {
        valid: null,
        recoverableLegacy: null,
        invalid: true,
        failed: false,
      };
    }
    const stored = raw as Partial<LegacyStoredState>;
    if (
      (stored.schema !== 1 && stored.schema !== 2) ||
      typeof stored.checksum !== "string" ||
      !/^[a-f0-9]{64}$/i.test(stored.checksum) ||
      !stateShape(stored.state)
    ) {
      return {
        valid: null,
        recoverableLegacy: null,
        invalid: true,
        failed: false,
      };
    }
    const decoded: DecodedStoredState = {
      state: stored.state,
      header: {
        version: stored.state.version,
        revision: stored.state.revision,
        updatedAtMs: stored.state.updatedAtMs,
      },
      fingerprint: checksum(stored.state),
      serialized: null,
      legacySchema: stored.schema,
      envelopeChecksum: stored.checksum.toLowerCase(),
    };
    const valid = stored.checksum.toLowerCase() === legacyChecksum(stored.state);
    return {
      valid: valid ? decoded : null,
      recoverableLegacy: valid ? null : decoded,
      invalid: !valid,
      failed: false,
    };
  } catch {
    return {
      valid: null,
      recoverableLegacy: null,
      invalid: true,
      failed: false,
    };
  }
}

export function readStoredState(key: string, shared: boolean, decode = decodeStoredRaw): StoredStateRead {
  try {
    return decode(Storage.get<unknown>(
      key,
      shared ? { shared: true } : undefined,
    ));
  } catch {
    return {
      valid: null,
      recoverableLegacy: null,
      invalid: false,
      failed: true,
    };
  }
}

export function readDurableState(name: string, decode = decodeStoredRaw): StoredStateRead {
  try {
    const result = readDurableTextResult(name);
    const reads = result.candidates.map(decode);
    return {
      valid: chooseStoredState(...reads),
      recoverableLegacy: null,
      invalid: reads.some((read) => read.invalid),
      failed: result.failed || reads.some((read) => read.failed),
    };
  } catch {
    return {
      valid: null,
      recoverableLegacy: null,
      invalid: false,
      failed: true,
    };
  }
}

export function recordStateRevision(revision: number): void {
  try {
    Storage.set(STATE_REVISION_KEY, revision, { shared: true });
  } catch {
    /* the marker only shortens a wait; the durable state is authoritative */
  }
}

/** 最近落盘的 revision；读不到就返回 0（调用方退回全量 loadState）。 */
export function peekStateRevision(): number {
  try {
    const value = Storage.get<unknown>(STATE_REVISION_KEY, { shared: true });
    return typeof value === "number" && Number.isFinite(value) ? value : 0;
  } catch {
    return 0;
  }
}

export function mirrorStoredState(
  key: string,
  stored: EncodedState,
  shared: boolean,
): boolean {
  try {
    return Storage.set(
      key,
      stored.serialized,
      shared ? { shared: true } : undefined,
    ) !== false;
  } catch {
    return false;
  }
}

export function matchesEncoded(
  read: StoredStateRead,
  encoded: EncodedState,
): boolean {
  return !read.invalid && !read.failed &&
    read.valid?.serialized === encoded.serialized;
}

export function storedStringMatches(
  key: string,
  shared: boolean,
  expected: string,
): boolean {
  try {
    return Storage.get<unknown>(key, shared ? { shared: true } : undefined) === expected;
  } catch {
    return false;
  }
}

export type StoredEnvelopeHeader = Readonly<{
  header: StatePayloadHeader;
  envelopeChecksum: string;
}>;

export type StoredHeaderRead = Readonly<{
  valid: StoredEnvelopeHeader | null;
  invalid: boolean;
  failed: boolean;
}>;

const STABLE_REVISION_RE = /"revision":(-?\d+(?:\.\d+)?),"shipments":\[/;

const STABLE_TAIL_RE = /,"updatedAtMs":(-?\d+(?:\.\d+)?),"version":(1|2)(?:,"watchFeedback":|,"watchSource":|\}$)/;

const PREFIX_HEADER_RE = /^\{"version":(1|2),"revision":(-?\d+(?:\.\d+)?),"updatedAtMs":(-?\d+(?:\.\d+)?),/;

/**
 * Validates the outer schema-3 envelope and SHA-256 payload checksum and extracts the top-level
 * state header without calling `JSON.parse(envelope.payload)` inside WidgetKit's 30MB limit.
 */
export function decodeStoredEnvelopeHeader(raw: unknown): StoredHeaderRead {
  try {
    if (raw == null) return { valid: null, invalid: false, failed: false };
    if (raw === "") return { valid: null, invalid: true, failed: false };
    if (typeof raw === "string") {
      const envelope = JSON.parse(raw) as Partial<StoredStateEnvelope>;
      if (
        envelope.schema !== 3 ||
        typeof envelope.checksum !== "string" ||
        !/^[a-f0-9]{64}$/i.test(envelope.checksum) ||
        typeof envelope.payload !== "string" ||
        sha256Hex(envelope.payload) !== envelope.checksum.toLowerCase()
      ) {
        return { valid: null, invalid: true, failed: false };
      }
      const payload = envelope.payload;
      const envelopeChecksum = envelope.checksum.toLowerCase();
      const shipmentsOffset = payload.indexOf('"shipments":[');
      if (shipmentsOffset > 0) {
        const revMatch = STABLE_REVISION_RE.exec(payload.slice(0, shipmentsOffset + 13));
        const tailMatch = STABLE_TAIL_RE.exec(payload);
        if (revMatch && tailMatch) {
          const revision = Number(revMatch[1]);
          const updatedAtMs = Number(tailMatch[1]);
          const version = Number(tailMatch[2]) as 1 | 2;
          if (Number.isFinite(revision) && Number.isFinite(updatedAtMs)) {
            return {
              valid: { header: { version, revision, updatedAtMs }, envelopeChecksum },
              invalid: false,
              failed: false,
            };
          }
        }
        const prefixMatch = PREFIX_HEADER_RE.exec(payload);
        if (prefixMatch) {
          const version = Number(prefixMatch[1]) as 1 | 2;
          const revision = Number(prefixMatch[2]);
          const updatedAtMs = Number(prefixMatch[3]);
          if (Number.isFinite(revision) && Number.isFinite(updatedAtMs)) {
            return {
              valid: { header: { version, revision, updatedAtMs }, envelopeChecksum },
              invalid: false,
              failed: false,
            };
          }
        }
      }
    }
    const fallback = decodeStoredRaw(raw);
    return {
      valid: fallback.valid
        ? { header: fallback.valid.header, envelopeChecksum: fallback.valid.envelopeChecksum }
        : null,
      invalid: fallback.invalid,
      failed: fallback.failed,
    };
  } catch {
    return { valid: null, invalid: true, failed: false };
  }
}

export function readStoredStateHeader(
  key: string,
  shared: boolean,
  decode: (raw: unknown) => StoredHeaderRead,
): StoredHeaderRead {
  try {
    return decode(Storage.get<unknown>(key, shared ? { shared: true } : undefined));
  } catch {
    return { valid: null, invalid: false, failed: true };
  }
}

export function chooseStoredHeader(...reads: readonly StoredHeaderRead[]): StoredEnvelopeHeader | null {
  return reads
    .map((read) => read.valid)
    .filter((value): value is StoredEnvelopeHeader => value != null)
    .sort((left, right) =>
      right.header.revision - left.header.revision ||
      right.header.updatedAtMs - left.header.updatedAtMs
    )[0] || null;
}

export function readDurableStateHeader(
  name: string,
  decode: (raw: unknown) => StoredHeaderRead,
): StoredHeaderRead {
  try {
    const result = readDurableTextResult(name);
    const reads = result.candidates.map(decode);
    return {
      valid: chooseStoredHeader(...reads),
      invalid: reads.some((read) => read.invalid),
      failed: result.failed || reads.some((read) => read.failed),
    };
  } catch {
    return { valid: null, invalid: false, failed: true };
  }
}

export function orderedStoredStates(
  ...reads: readonly StoredStateRead[]
): DecodedStoredState[] {
  return reads
    .map((read) => read.valid)
    .filter((value): value is DecodedStoredState => value != null)
    .sort((left, right) =>
      right.header.revision - left.header.revision ||
      right.header.updatedAtMs - left.header.updatedAtMs
    );
}

function chooseStoredState(
  ...reads: readonly StoredStateRead[]
): DecodedStoredState | null {
  return orderedStoredStates(...reads)[0] || null;
}

export function durableSlotForRevision(revision: number): string {
  return revision % 2 === 0 ? STATE_DURABLE_SLOT_A : STATE_DURABLE_SLOT_B;
}

function decodeStateReadback(stored: EncodedState) {
  // The encoder already verified these bytes. Changed bytes still take the full
  // integrity path; this comparison is scoped to one write and never cached.
  return (raw: unknown): StoredStateRead => raw === stored.serialized ? {
    valid: {
      state: stored.state,
      header: {
        version: stored.state.version,
        revision: stored.state.revision,
        updatedAtMs: stored.state.updatedAtMs,
      },
      serialized: stored.serialized,
      legacySchema: null,
      envelopeChecksum: stored.checksum,
    },
    recoverableLegacy: null, invalid: false, failed: false,
  } : decodeStoredRaw(raw);
}

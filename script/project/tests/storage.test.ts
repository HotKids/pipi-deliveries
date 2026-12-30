import { installSharedFileMock } from "./shared-file-mock";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type {
  AppState,
  BindingSource,
  PendingManualQuery,
  Shipment,
  StatusSemantic,
} from "../models";
import type { AccountParcelDto } from "../services/account-parser";

const NOW = Date.UTC(2026, 7, 26, 6, 0, 0);
const STATE_KEY = "pipi_deliveries_state_v1";
const ROUTES_KEY = "keychain:pipi_deliveries_routes_v1";
const PENDING_TTL_MS = 24 * 60 * 60 * 1000;
const memory = new Map<string, unknown>();
let storageSetReturnsVoid = false;

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

Object.assign(globalThis, {
  Path: {
    join(...parts: string[]) {
      return parts.join("/").replace(/\/{2,}/g, "/");
    },
  },
  FileManager: {
    appGroupDocumentsDirectory: "/group",
    createDirectorySync() {},
    existsSync(path: string) {
      return memory.has(`file:${path}`);
    },
    isFileSync(path: string) {
      return memory.has(`file:${path}`);
    },
    readAsStringSync(path: string) {
      const value = memory.get(`file:${path}`);
      if (typeof value !== "string") throw new Error("missing file");
      return value;
    },
    removeSync(path: string) {
      memory.delete(`file:${path}`);
    },
    renameSync(path: string, newPath: string) {
      const key = `file:${path}`;
      const destination = `file:${newPath}`;
      const value = memory.get(key);
      if (typeof value !== "string" || memory.has(destination)) {
        throw new Error("rename rejected");
      }
      memory.set(destination, value);
      memory.delete(key);
    },
    writeAsStringSync(path: string, value: string) {
      memory.set(`file:${path}`, value);
    },
  },
  Data: {
    fromIntArray(value: number[]) {
      return String.fromCharCode(...value);
    },
    fromString(value: string) {
      return value;
    },
    fromRawString(value: string) {
      return value;
    },
  },
  Crypto: {
    sha256(value: string) {
      const hex = sha256(value);
      return { toHexString: () => hex };
    },
  },
  Storage: {
    get<T>(key: string): T | null {
      return (memory.get(key) as T | undefined) ?? null;
    },
    set(key: string, value: unknown): boolean | void {
      memory.set(key, structuredClone(value));
      if (storageSetReturnsVoid) return;
      return true;
    },
  },
  Keychain: {
    get(key: string): string | null {
      return (memory.get(`keychain:${key}`) as string | undefined) ?? null;
    },
    set(key: string, value: string): boolean {
      memory.set(`keychain:${key}`, value);
      return true;
    },
    remove(key: string): void {
      memory.delete(`keychain:${key}`);
    },
  },
});
installSharedFileMock(memory);


const {
  addBinding,
  enableBindingEnhancement,
  commitRefreshState,
  acknowledgeShipmentNotification,
  refreshValueFingerprint,
  commitRoutePointers,
  commitTargetShipmentRefresh,
  emptyState,
  forceCompleteShipment,
  loadState,
  loadWidgetSnapshot,
  removeBinding,
  removePendingQuery,
  removeShipment,
  saveRecognizedParcelCode,
  saveState,
  setShipmentNote,
  toggleParcelArtwork,
  upsertPendingQuery,
  upsertShipment,
  visibleShipments,
} = await import("../services/storage");
const {
  commitShipmentRouteMutations,
  loadShipmentRoute,
  saveShipmentRoute,
} = await import("../services/routes");
const { prepareManualPreview } = await import("../services/manual-preview");
const {
  shipmentPresentationStatus,
  shouldRefreshShipment,
} = await import("../services/status");
const {
  applyAccountShipment,
  applyManualShipment,
  displayWaybill,
  observeQualifiedAutomaticShipment,
  releaseManualRefreshLease,
  selectShipmentDetailTimeline,
  shouldScheduleManualRefresh,
} = await import("../services/shipment-policy");
const { timedTracks } = await import("../services/status");
const {
  applyAccountOrderProjectionToOwner,
  commitManualShipmentPreview,
  continueManualShipmentPreview,
  mergeAccountParcel,
  queryManualShipmentPreview,
} = await import("../services/sync");

function shipment(input: {
  id: string;
  source: BindingSource | null;
  phone?: string;
  manuallyAdded?: boolean;
  semantic?: StatusSemantic;
}): Shipment {
  const semantic = input.semantic || "TRANSIT";
  return {
    identity: {
      id: input.id,
      bindingSource: input.source,
      sourceOwner: input.manuallyAdded ? "manual" : "account",
      sourceId: `owner:${input.id}`,
      phoneTail: input.phone?.slice(-4) || "",
      phone: input.phone,
      courierCode: "TEST",
      rawCourierCode: "TEST",
      companyName: `Carrier ${input.id}`,
      manuallyAdded: Boolean(input.manuallyAdded),
      createdAtMs: NOW - 60_000,
    },
    timeline: {
      provider: "test",
      waybill: `WB${input.id}`,
      courierCode: "TEST",
      companyName: `Carrier ${input.id}`,
      semantic,
      structuredStatus: true,
      statusEventAtMs: NOW - 60_000,
      latestTimeText: "2026-08-26 13:59:00",
      latestDetail: semantic,
      tracks: [{
        timeText: "2026-08-26 13:59:00",
        timeMs: NOW - 60_000,
        detail: semantic,
        statusCode: "",
        raw: {},
      }],
      successAtMs: NOW,
    },
    updatedAtMs: NOW,
  };
}

function pending(input: {
  id: string;
  source?: BindingSource;
  waybill?: string;
  phoneTail?: string;
  createdAtMs?: number;
  attempts?: number;
}): PendingManualQuery {
  return {
    id: input.id,
    source: input.source || "interface5",
    waybill: input.waybill || `WB${input.id}`,
    phoneTail: input.phoneTail || "",
    courierCode: "TEST",
    rawCourierCode: "TEST_RAW",
    companyName: "Carrier",
    createdAtMs: input.createdAtMs ?? NOW - 1,
    lastAttemptAtMs: 0,
    attempts: input.attempts ?? 0,
  };
}

function storedState(state: unknown, schema: 1 | 2): unknown {
  return {
    schema,
    checksum: sha256(JSON.stringify(state)),
    state,
  };
}

// A status-only account row owns its source before tracks arrive. Its route sidecar
// and state pointer still enter the same deferred publication transaction.
memory.clear();
const unclaimedRouteMutations = new Map();
const unclaimedRouteParcel = {
  source: "interface5",
  ownerId: "ROUTEFIRST123456",
  waybill: "ROUTEFIRST123456",
  orderId: "",
  accountOrder: false,
  courierCode: "ZTO",
  rawCourierCode: "ZTO",
  rawCompanyName: "中通快递",
  companyName: "中通快递",
  sourceProvider: "CaiNiao",
  sourceStateCode: "104",
  sourceStateText: "运输中",
  semantic: "TRANSIT",
  receiverPhone: "13800138000",
  senderPhone: "",
  latestTimeText: "",
  latestDetail: "",
  tracks: [],
  routeUrl: "https://page.cainiao.com/detail?opaque=route-first",
  projectionUrl: "",
} satisfies AccountParcelDto;
const unclaimedRouteShipments = mergeAccountParcel(
  emptyState(),
  [],
  unclaimedRouteParcel,
  ["13800138000"],
  "interface5",
  NOW,
  unclaimedRouteMutations,
);
assert.equal(
  unclaimedRouteShipments[0]?.automaticOwnership?.ownerSource,
  "interface5",
);
assert.equal(
  unclaimedRouteMutations.size,
  1,
  "an unclaimed row must still queue its own trusted route sidecar",
);
assert.equal(
  unclaimedRouteShipments[0]?.route,
  null,
  "the route pointer must remain unpublished until its sidecar commits",
);
assert.deepEqual(
  [...unclaimedRouteMutations.values()].map((mutation) => ({
    kind: mutation.kind,
    targetId: mutation.targetId,
    source: mutation.source,
  })),
  [{
    kind: "save",
    targetId: "interface5:account:ROUTEFIRST123456",
    source: "interface5",
  }],
);

const unclaimedWithoutRouteMutations = new Map();
const unclaimedWithoutRoute = mergeAccountParcel(
  emptyState(),
  [],
  { ...unclaimedRouteParcel, routeUrl: "" },
  ["13800138000"],
  "interface5",
  NOW,
  unclaimedWithoutRouteMutations,
);
assert.equal(unclaimedWithoutRouteMutations.size, 0);
assert.equal(unclaimedWithoutRoute[0]?.route, null);

const establishedParcel = {
  ...unclaimedRouteParcel,
  routeUrl: "",
  latestTimeText: "2026-08-26 14:00:00",
  latestDetail: "owner timeline",
  tracks: [{
    timeText: "2026-08-26 14:00:00",
    detail: "owner timeline",
    statusCode: "104",
  }],
};
const establishedOwner = mergeAccountParcel(
  emptyState(),
  [],
  establishedParcel,
  ["13800138000"],
  "interface5",
  NOW,
  new Map(),
)[0]!;
assert.equal(
  establishedOwner.automaticOwnership?.ownerBindingIdentity,
  "phone:13800138000",
);
const candidateRouteMutations = new Map();
const afterDifferentBindingCandidate = mergeAccountParcel(
  emptyState(),
  [establishedOwner],
  {
    ...establishedParcel,
    receiverPhone: "13900139000",
    routeUrl: "https://page.cainiao.com/detail?opaque=other-binding",
  },
  ["13800138000", "13900139000"],
  "interface5",
  NOW + 1,
  candidateRouteMutations,
);
assert.equal(candidateRouteMutations.size, 0);
assert.equal(
  afterDifferentBindingCandidate[0]?.automaticOwnership?.ownerBindingIdentity,
  "phone:13800138000",
  "a different binding candidate must not publish over the established owner",
);

// A v1 manual-only state must migrate in memory without losing shipments.
const legacyShipment = shipment({ id: "legacy", source: null, manuallyAdded: true });
delete (legacyShipment.identity as { bindingSource?: BindingSource | null })
  .bindingSource;
const legacyState = {
  version: 1,
  revision: 7,
  updatedAtMs: NOW - 5_000,
  shipments: [legacyShipment],
};
memory.set(STATE_KEY, storedState(legacyState, 1));
const migrated = loadState(NOW);
assert.equal(migrated.version, 2);
assert.equal(migrated.revision, 7);
assert.equal(migrated.activeSource, "interface5");
assert.deepEqual(migrated.bindings, []);
assert.deepEqual(migrated.pendingQueries, []);
assert.equal(migrated.shipments[0]?.identity.id, "interface5:manual:WBLEGACY");
assert.equal(visibleShipments(migrated).length, 1);

// Ownership migration first drops the retired vivo JingDong-source row, then
// freezes surviving automatic rows without assigning an owner to pure manual rows.
memory.clear();
const retiredVivoJingDong = shipment({ id: "vivo-jd", source: null });
retiredVivoJingDong.identity.sourceOwner = "vivo:parcel";
retiredVivoJingDong.identity.sourceProvider = "JingDong";
retiredVivoJingDong.timeline.provider = "vivo";
retiredVivoJingDong.sourceTimeline = retiredVivoJingDong.timeline;
const legacyAutomatic = shipment({ id: "legacy-auto", source: "interface5" });
legacyAutomatic.timeline.provider = "interface5";
legacyAutomatic.sourceTimeline = legacyAutomatic.timeline;
const migrationManual = shipment({
  id: "migration-manual",
  source: "interface5",
  manuallyAdded: true,
});
const ownershipMigrated = saveState({
  ...emptyState(),
  shipments: [retiredVivoJingDong, legacyAutomatic, migrationManual],
}, NOW);
assert.equal(
  ownershipMigrated.shipments.some(
    (item) => item.identity.sourceOwner === "vivo:parcel",
  ),
  false,
);
assert.equal(
  ownershipMigrated.shipments.find(
    (item) => item.identity.id === "legacy-auto",
  )?.automaticOwnership?.ownerSource,
  "interface5",
);
assert.equal(
  ownershipMigrated.shipments.find((item) => item.identity.manuallyAdded)
    ?.automaticOwnership,
  undefined,
);

// Per-source qualified observations survive durable save/load unchanged.
const persistedA = shipment({ id: "owner-persist-a", source: null });
persistedA.identity.sender = true;
persistedA.identity.sourceOwner = "synthetic-a:parcel";
persistedA.identity.rawCourierCode = "TEST";
persistedA.timeline.provider = "synthetic-a";
persistedA.sourceTimeline = persistedA.timeline;
const persistedB = shipment({ id: "owner-persist-b", source: null });
persistedB.identity.sourceOwner = "synthetic-b:parcel";
persistedB.identity.rawCourierCode = "TEST";
persistedB.timeline = {
  ...persistedB.timeline,
  provider: "synthetic-b",
  waybill: persistedA.timeline.waybill,
};
persistedB.sourceTimeline = persistedB.timeline;
const persistedOwner = observeQualifiedAutomaticShipment(
  undefined,
  persistedA,
  "synthetic-a",
  NOW + 1,
);
const persistedCandidate = observeQualifiedAutomaticShipment(
  persistedOwner,
  persistedB,
  "synthetic-b",
  NOW + 2,
);
saveState({ ...emptyState(), shipments: [persistedCandidate] }, NOW + 2);
memory.delete(STATE_KEY);
const restoredSenderOwner = loadState(NOW + 3).shipments[0]!;
assert.equal(restoredSenderOwner.identity.sender, true);
const restoredOwnership = restoredSenderOwner.automaticOwnership;
assert.equal(restoredOwnership?.ownerSource, "synthetic-a");
assert.deepEqual(
  new Set(restoredOwnership?.observations.map((item) => item.source)),
  new Set(["synthetic-a", "synthetic-b"]),
);
assert.equal(restoredOwnership?.observations.find(item => item.source === "synthetic-a")?.identity.sender, true);

// Script upgrades reuse the same durable state. Each local provider keeps its
// own authority, and a later response merges into that provider without
// discarding cached observations from the other local sources.
memory.clear();
const cachedLocal = shipment({
  id: "local-cache-upgrade",
  source: "interface5",
  manuallyAdded: true,
});
cachedLocal.identity.sourceId = "LOCALCACHE123456";
cachedLocal.timeline = {
  ...cachedLocal.timeline,
  provider: "moto",
  waybill: "LOCALCACHE123456",
  latestDetail: "moto older",
  tracks: [{
    ...cachedLocal.timeline.tracks[0]!,
    detail: "moto older",
  }],
};
cachedLocal.sourceTimeline = null;
cachedLocal.manualTimelines = [
  cachedLocal.timeline,
  {
    ...cachedLocal.timeline,
    provider: "meizu",
    latestDetail: "meizu cached",
    tracks: [{
      ...cachedLocal.timeline.tracks[0]!,
      detail: "meizu cached",
    }],
  },
  {
    ...cachedLocal.timeline,
    provider: "oppo",
    latestDetail: "oppo cached",
    tracks: [{
      ...cachedLocal.timeline.tracks[0]!,
      detail: "oppo cached",
    }],
  },
];
const incomingMotoTimeline: Shipment["timeline"] = {
  ...cachedLocal.timeline,
  latestTimeText: "2026-08-26 14:00:00",
  latestDetail: "moto newer",
  tracks: [{
    timeText: "2026-08-26 14:00:00",
    timeMs: NOW,
    detail: "moto newer",
    statusCode: "",
    raw: {},
  }],
  successAtMs: NOW + 1,
};
const mergedLocal = applyManualShipment(cachedLocal, {
  ...cachedLocal,
  timeline: incomingMotoTimeline,
  manualTimelines: [incomingMotoTimeline],
}, NOW + 1);
saveState({ ...emptyState(), shipments: [mergedLocal] }, NOW + 1);
memory.delete(STATE_KEY);
const restoredLocal = loadState(NOW + 2).shipments[0]!;
assert.deepEqual(
  new Set(restoredLocal.manualTimelines?.map((item) => item.provider)),
  new Set(["v4_query", "v6_query", "v2_query"]),
);
const restoredMoto = restoredLocal.manualTimelines?.find(
  (item) => item.provider === "v4_query",
);
assert.deepEqual(
  new Set(restoredMoto?.tracks.map((track) => track.detail)),
  new Set(["moto older", "moto newer"]),
);

// Every manual provider owns its raw carrier/protocol code independently. The
// selected package must not erase losing providers, and none may rewrite the
// automatic owner's source cpCode across a durable reload.
memory.clear();
const automaticRawOwner = shipment({
  id: "automatic-owner-raw-sidecars",
  source: "interface5",
});
automaticRawOwner.identity.rawCourierCode = "OWNER_SOURCE_CP";
automaticRawOwner.sourceTimeline = automaticRawOwner.timeline;
const rawSidecarIdentities = [
  {
    provider: "v6_query",
    rawCourierCode: "KYE",
    courierCode: "KYSY",
    companyName: "跨越速运",
  },
  {
    provider: "v4_query",
    rawCourierCode: "JDVD",
    courierCode: "JD",
    companyName: "京东快递",
  },
  {
    provider: "k100_h5",
    rawCourierCode: "debangwuliu",
    courierCode: "DBL",
    companyName: "德邦快递",
  },
  {
    provider: "kdniao",
    rawCourierCode: "ZMKM",
    courierCode: "DANNIAO",
    companyName: "丹鸟速递",
  },
] as const;
const rawSidecarCodes = new Map(
  rawSidecarIdentities.map(({ provider, rawCourierCode }) => [provider, rawCourierCode]),
);
const rawSidecars = rawSidecarIdentities.map((identity, index) => ({
  ...automaticRawOwner.timeline,
  ...identity,
  complete: identity.provider === "k100_h5" || identity.provider === "kdniao",
  latestTimeText: `2026-08-26 ${String(10 + index).padStart(2, "0")}:00:00`,
  latestDetail: `${identity.provider} raw sidecar`,
  tracks: [{
    timeText: `2026-08-26 ${String(10 + index).padStart(2, "0")}:00:00`,
    timeMs: NOW + index,
    detail: `${identity.provider} raw sidecar`,
    statusCode: "",
    raw: identity.provider === "k100_h5"
      ? { _pipiKuaidi100Com: identity.rawCourierCode }
      : {},
  }],
  successAtMs: NOW + index,
}));
const ownerWithRawSidecars = applyManualShipment(automaticRawOwner, {
  ...automaticRawOwner,
  identity: {
    ...automaticRawOwner.identity,
    rawCourierCode: "WINNING_PROVIDER_MUST_NOT_REPLACE_OWNER",
  },
  timeline: rawSidecars[2]!,
  manualTimelines: rawSidecars,
}, NOW + 10);
saveState({ ...emptyState(), shipments: [ownerWithRawSidecars] }, NOW + 10);
memory.delete(STATE_KEY);
const restoredRawSidecars = loadState(NOW + 11).shipments[0]!;
assert.equal(restoredRawSidecars.identity.rawCourierCode, "OWNER_SOURCE_CP");
assert.deepEqual(
  new Map(restoredRawSidecars.manualTimelines?.map((timeline) => [
    timeline.provider,
    timeline.rawCourierCode,
  ])),
  rawSidecarCodes,
);

// A JingDong order may project after another automatic source already owns the
// real waybill. Since the ownership plan (T1, user 2026-09-25) each record keeps
// its own row: the projection lands on the order's row and the other row stays as it was.
const projectedWaybill = "JDPROJECTEDREAL001";
const projectedPhone = "13800138000";
const existingRealOwner = shipment({
  id: "interface6:account:JDPROJECTEDREAL001",
  source: "interface6",
  phone: projectedPhone,
});
existingRealOwner.identity.rawCourierCode = "JD";
existingRealOwner.identity.courierCode = "JD";
existingRealOwner.identity.companyName = "京东快递";
existingRealOwner.timeline = {
  ...existingRealOwner.timeline,
  provider: "interface6",
  waybill: projectedWaybill,
  courierCode: "JD",
  companyName: "京东快递",
};
existingRealOwner.sourceTimeline = existingRealOwner.timeline;
const orderOwnerId = "ORDERPROJECT001";
const existingOrderOwner = shipment({
  id: `interface5:account:${orderOwnerId}`,
  source: "interface5",
  phone: projectedPhone,
});
existingOrderOwner.identity.sourceOwner = "interface5:order";
existingOrderOwner.identity.sourceId = orderOwnerId;
existingOrderOwner.identity.orderId = orderOwnerId;
existingOrderOwner.identity.accountOrder = true;
existingOrderOwner.identity.sourceProvider = "JingDong";
existingOrderOwner.identity.rawCourierCode = "JD";
existingOrderOwner.identity.courierCode = "JD";
existingOrderOwner.identity.companyName = "京东购物";
existingOrderOwner.timeline = {
  ...existingOrderOwner.timeline,
  provider: "interface5",
  waybill: orderOwnerId,
  courierCode: "JD",
  companyName: "京东购物",
  semantic: "ORDERED",
};
existingOrderOwner.sourceTimeline = existingOrderOwner.timeline;
const projectionParcel = {
  source: "interface5",
  ownerId: orderOwnerId,
  waybill: projectedWaybill,
  orderId: orderOwnerId,
  accountOrder: true,
  courierCode: "JD",
  rawCourierCode: "JD",
  companyName: "京东快递",
  sourceProvider: "JingDong",
  sourceStateCode: "104",
  sourceStateText: "运输中",
  semantic: "TRANSIT",
  receiverPhone: projectedPhone,
  senderPhone: "",
  latestTimeText: "2026-08-30 16:00:00",
  latestDetail: "projection package",
  tracks: [{
    timeText: "2026-08-30 16:00:00",
    detail: "projection package",
    statusCode: "104",
  }],
  routeUrl: "",
  projectionUrl: "",
} satisfies AccountParcelDto;
const completedOrderBesideCanonicalPeer = structuredClone(existingOrderOwner);
completedOrderBesideCanonicalPeer.statusPresentation = {
  scope: "ORDER",
  semantic: "COMPLETED",
  text: "已完成",
};
const targetedProjection = applyAccountOrderProjectionToOwner(
  [structuredClone(existingRealOwner), structuredClone(existingOrderOwner)],
  projectionParcel,
  [projectedPhone],
  NOW + 2,
  new Map(),
);
assert.equal(
  targetedProjection.length,
  2,
  "the projection commit must keep the exact order owner until its mapping is durable",
);
assert.equal(
  targetedProjection.find((item) => item.identity.id === existingOrderOwner.identity.id)
    ?.identity.projectedWaybill,
  projectedWaybill,
  "the captured waybill must be written onto the order owner instead of only an absorbable peer",
);
const memoryBeforeProjectionPersistence = new Map(memory);
memory.clear();
const persistedTargetedProjection = saveState({
  ...emptyState(),
  bindings: [{
    source: "interface5",
    phone: projectedPhone,
    boundAtMs: NOW,
  }],
  shipments: targetedProjection,
}, NOW + 2);
assert.equal(
  persistedTargetedProjection.shipments.find(
    (item) => item.identity.id === existingOrderOwner.identity.id,
  )?.identity.projectedWaybill,
  projectedWaybill,
  "the captured waybill must survive the durable state normalization boundary",
);
memory.clear();
const projectionReservationSeed = structuredClone(existingOrderOwner);
projectionReservationSeed.identity.orderProjectionRetry = {
  routeHash: "a".repeat(64),
  attemptId: "projection-test-attempt",
  attemptExpiresAtMs: NOW + 60_000,
};
const projectionReservationState = saveState({
  ...emptyState(),
  bindings: [{
    source: "interface5",
    phone: projectedPhone,
    boundAtMs: NOW,
  }],
  shipments: [projectionReservationSeed],
}, NOW + 3);
const projectionCommitCandidate = {
  ...projectionReservationState,
  shipments: applyAccountOrderProjectionToOwner(
    projectionReservationState.shipments,
    projectionParcel,
    [projectedPhone],
    NOW + 4,
    new Map(),
  ),
};
const committedTargetedProjection = commitRefreshState(
  projectionReservationState,
  projectionCommitCandidate,
  "interface5",
  NOW + 4,
  { isCurrent: () => true, acceptsState: () => true },
);
assert.equal(committedTargetedProjection.applied, true);
assert.equal(
  committedTargetedProjection.state.shipments.find(
    (item) => item.identity.id === existingOrderOwner.identity.id,
  )?.identity.projectedWaybill,
  projectedWaybill,
  "the projection-specific refresh commit must durably advance the reserved order owner",
);

// Hidden signed rows keep their order mapping during the final seven days so
// a later account summary cannot recreate the order number or its WebView work.
memory.clear();
const oldSignedAt = NOW - 15 * 24 * 60 * 60 * 1_000;
const oldSignedProjection = structuredClone(existingOrderOwner);
oldSignedProjection.identity.projectedWaybill = projectedWaybill;
oldSignedProjection.identity.courierCode = "JD";
oldSignedProjection.identity.companyName = "京东快递";
oldSignedProjection.timeline = {
  ...oldSignedProjection.timeline,
  provider: "interface5",
  complete: true,
  structuredStatus: true,
  waybill: projectedWaybill,
  courierCode: "JD",
  companyName: "京东快递",
  semantic: "COMPLETED",
  statusEventAtMs: oldSignedAt,
  latestTimeText: "2026-08-11 14:00:00",
  latestDetail: "真实运单已签收",
  tracks: [{
    timeText: "2026-08-11 14:00:00",
    timeMs: oldSignedAt,
    detail: "真实运单已签收",
    statusCode: "107",
    raw: {},
  }],
  successAtMs: oldSignedAt,
};
oldSignedProjection.sourceTimeline = oldSignedProjection.timeline;
oldSignedProjection.updatedAtMs = oldSignedAt;
const archivedProjectionState = saveState({
  ...emptyState(),
  bindings: [{
    source: "interface5",
    phone: projectedPhone,
    boundAtMs: NOW - 30 * 24 * 60 * 60 * 1_000,
  }],
  shipments: [oldSignedProjection],
}, NOW);
assert.equal(
  archivedProjectionState.shipments[0]?.identity.projectedWaybill,
  projectedWaybill,
  "an old signed row must retain its durable order-to-waybill authority",
);
assert.equal(
  visibleShipments(archivedProjectionState, NOW).length,
  0,
  "an old signed projection must remain outside the visible delivery list",
);
assert.equal(
  loadWidgetSnapshot(NOW).totalCount,
  0,
  "an archived projection authority must not count as a current delivery",
);
const completedOrderSummary = {
  ...projectionParcel,
  waybill: orderOwnerId,
  semantic: "ORDERED",
  sourceStateCode: "101",
  sourceStateText: "订单已完成",
  normalizedStatusScope: "ORDER",
  normalizedStatusSemantic: "COMPLETED",
  normalizedStatusText: "已完成",
  latestTimeText: "2026-08-26 14:00:00",
  latestDetail: "订单已完成",
  tracks: [{
    timeText: "2026-08-26 14:00:00",
    detail: "订单已完成",
    statusCode: "101",
  }],
} satisfies AccountParcelDto;
const afterArchivedOrderSummary = saveState({
  ...archivedProjectionState,
  shipments: mergeAccountParcel(
    archivedProjectionState,
    archivedProjectionState.shipments,
    completedOrderSummary,
    [projectedPhone],
    "interface5",
    NOW + 1,
    new Map(),
  ),
}, NOW + 1);
assert.equal(
  afterArchivedOrderSummary.shipments[0]?.identity.projectedWaybill,
  projectedWaybill,
  "a later completed-order summary must never roll a durable projection back to its order id",
);
assert.equal(afterArchivedOrderSummary.shipments[0]?.statusPresentation, undefined);
assert.equal(afterArchivedOrderSummary.shipments[0]?.timeline.semantic, "COMPLETED");
assert.equal(visibleShipments(afterArchivedOrderSummary, NOW + 1).length, 0);
const rawCompletedRollback = structuredClone(existingOrderOwner);
rawCompletedRollback.statusPresentation = {
  scope: "ORDER",
  semantic: "COMPLETED",
  text: "已完成",
};
rawCompletedRollback.updatedAtMs = NOW + 2;
const screenedRawRollback = saveState({
  ...afterArchivedOrderSummary,
  shipments: [rawCompletedRollback],
}, NOW + 2);
assert.equal(
  screenedRawRollback.shipments[0]?.identity.projectedWaybill,
  projectedWaybill,
  "the durable write boundary must reject a direct projected-waybill rollback",
);
assert.equal(screenedRawRollback.shipments[0]?.statusPresentation, undefined);
assert.equal(screenedRawRollback.shipments[0]?.timeline.semantic, "COMPLETED");
memory.clear();
for (const [key, value] of memoryBeforeProjectionPersistence) {
  memory.set(key, value);
}
// 归属方案 T1（用户 2026-09-25 采纳）：订单只写它自己的行。以前这一段断言投影后两行收成一行、并在已有归属方的行下面；
// 现在另一个来源已占的运单行原样不动，订单在自己的行上挂上真实运单号，两行各有自己的观测槽。
const screenedCanonicalPeerProjection = mergeAccountParcel(
  emptyState(),
  [existingRealOwner, completedOrderBesideCanonicalPeer],
  projectionParcel,
  [projectedPhone],
  "interface5",
  NOW + 3,
  new Map(),
);
const orderRowOf = (rows: readonly Shipment[]) =>
  rows.find((item) => item.identity.id === existingOrderOwner.identity.id);
assert.equal(screenedCanonicalPeerProjection.length, 2, "each record keeps its own row");
assert.equal(
  orderRowOf(screenedCanonicalPeerProjection)?.automaticOwnership?.observations.find(
    (observation) => observation.source === "interface5",
  )?.identity.projectedWaybill,
  projectedWaybill,
  "a completed order fallback must still converge on its real waybill, on its own row",
);
assert.deepEqual(
  screenedCanonicalPeerProjection.find((item) => item.identity.id === existingRealOwner.identity.id),
  existingRealOwner,
  "the established owner of the real waybill is not rewritten",
);
const projectionWithoutRawCarrier = {
  ...projectionParcel,
  rawCourierCode: "",
  rawCompanyName: "",
} satisfies AccountParcelDto;
const retainedProjectionWithoutRawCarrier = mergeAccountParcel(
  emptyState(),
  [structuredClone(existingRealOwner), structuredClone(existingOrderOwner)],
  projectionWithoutRawCarrier,
  [projectedPhone],
  "interface5",
  NOW + 3,
  new Map(),
);
assert.equal(
  orderRowOf(retainedProjectionWithoutRawCarrier)?.automaticOwnership?.observations.find(
    (observation) => observation.source === "interface5",
  )?.identity.projectedWaybill,
  projectedWaybill,
  "a captured JD projection must survive when the account snapshot omits raw carrier fields",
);
const convergedProjection = mergeAccountParcel(
  emptyState(),
  [existingRealOwner, existingOrderOwner],
  projectionParcel,
  [projectedPhone],
  "interface5",
  NOW + 4,
  new Map(),
);
assert.equal(convergedProjection.length, 2);
const realOwnerAfterProjection = convergedProjection.find(
  (item) => item.identity.id === existingRealOwner.identity.id,
);
assert.deepEqual(realOwnerAfterProjection, existingRealOwner,
  "the order's observation is not written into another record's row");
assert.equal(realOwnerAfterProjection?.timeline.provider, "interface6");
assert.equal(orderRowOf(convergedProjection)?.automaticOwnership?.ownerSource, "interface5");
assert.deepEqual(
  new Set(orderRowOf(convergedProjection)?.automaticOwnership?.observations.map(
    (observation) => observation.source,
  )),
  new Set(["interface5"]),
);
assert.equal(
  orderRowOf(convergedProjection)?.automaticOwnership?.observations.find(
    (observation) => observation.source === "interface5",
  )?.identity.projectedWaybill,
  projectedWaybill,
);

// The next account-list summary resolves the order's durable projection on its own row instead of adding
// the 16-digit order placeholder again.
const orderSummaryAfterProjection = {
  ...projectionParcel,
  waybill: orderOwnerId,
  courierCode: "JD",
  companyName: "京东购物",
  sourceStateCode: "101",
  sourceStateText: "订单已完成",
  semantic: "ORDERED",
  latestDetail: "订单已完成",
} satisfies AccountParcelDto;
const afterProjectedOrderSummary = mergeAccountParcel(
  emptyState(),
  convergedProjection,
  orderSummaryAfterProjection,
  [projectedPhone],
  "interface5",
  NOW + 5,
  new Map(),
);
assert.equal(
  afterProjectedOrderSummary.length,
  2,
  "the next account sync must not recreate the order-number row",
);
assert.equal(
  orderRowOf(afterProjectedOrderSummary)?.automaticOwnership?.observations.find(
    (observation) => observation.source === "interface5",
  )?.identity.projectedWaybill,
  projectedWaybill,
  "the confirmed projection must remain the interface5 identity",
);
assert.equal(
  orderRowOf(afterProjectedOrderSummary)?.automaticOwnership?.observations.find(
    (observation) => observation.source === "interface5",
  )?.sourceTimeline.semantic,
  "TRANSIT",
  "an order summary must not overwrite the projected source observation",
);
assert.equal(
  orderRowOf(afterProjectedOrderSummary)?.automaticOwnership?.observations.find(
    (observation) => observation.source === "interface5",
  )?.sourceTimeline.latestDetail,
  "projection package",
);
assert.deepEqual(
  afterProjectedOrderSummary.find((item) => item.identity.id === existingRealOwner.identity.id),
  realOwnerAfterProjection,
  "the order summary does not touch the other record's row",
);

for (const semantic of ["DELIVERY", "COMPLETED"] as const) {
  const shipmentTimeline = {
    ...existingOrderOwner.timeline,
    waybill: projectedWaybill,
    courierCode: "JD",
    companyName: "京东快递",
    semantic,
    statusEventAtMs: NOW + 5_000,
    latestTimeText: "2026-08-30 16:05:00",
    latestDetail: semantic,
    tracks: [{
      timeText: "2026-08-30 16:05:00",
      timeMs: NOW + 5_000,
      detail: semantic,
      statusCode: semantic === "COMPLETED" ? "111" : "107",
      raw: {},
    }],
    successAtMs: NOW + 5_000,
  } satisfies Shipment["timeline"];
  const projectedJingDongOwner: Shipment = {
    ...existingOrderOwner,
    identity: {
      ...existingOrderOwner.identity,
      projectedWaybill,
      courierCode: "JD",
      companyName: "京东快递",
      sourceProvider: "JingDong",
    },
    timeline: shipmentTimeline,
    sourceTimeline: shipmentTimeline,
    updatedAtMs: NOW + 5_000,
  };
  const newerOrderSummary = {
    ...orderSummaryAfterProjection,
    latestTimeText: "2026-08-30 16:10:00",
    tracks: [{
      timeText: "2026-08-30 16:10:00",
      detail: "订单已完成",
      statusCode: "101",
    }],
  } satisfies AccountParcelDto;
  const afterNewerOrderSummary = mergeAccountParcel(
    emptyState(),
    [projectedJingDongOwner],
    newerOrderSummary,
    [projectedPhone],
    "interface5",
    NOW + 10_000,
    new Map(),
  );
  assert.equal(afterNewerOrderSummary.length, 1);
  assert.equal(afterNewerOrderSummary[0]?.identity.projectedWaybill, projectedWaybill);
  assert.equal(
    afterNewerOrderSummary[0]?.timeline.semantic,
    semantic,
    `a newer ORDER summary must not overwrite projected ${semantic} logistics`,
  );
}

// A damaged primary envelope must never be exposed; the independently checked shared copy wins.
memory.clear();
memory.set(STATE_KEY, storedState(legacyState, 1));
loadState(NOW);
memory.set(STATE_KEY, { ...storedState(legacyState, 1), checksum: "bad" });
const recoveredLegacy = loadState(NOW);
assert.equal(recoveredLegacy.revision, 7);
assert.equal(
  recoveredLegacy.shipments[0]?.identity.id,
  "interface5:manual:WBLEGACY",
);

// Legacy mixed-source state converges once into the script's account namespace. Matching account
// rows absorb retired-source history, unmatched rows remain local history, and user-created rows,
// pending queries, provider authority, and valid route pointers remain intact.
memory.clear();
const source6 = shipment({ id: "source6", source: "interface6" });
const source5 = shipment({ id: "source5", source: "interface5" });
const source6Only = shipment({ id: "source6-only", source: "interface6" });
const manual6 = shipment({ id: "manual6", source: "interface6", manuallyAdded: true });
const manual5 = shipment({ id: "manual5", source: "interface5", manuallyAdded: true });
for (const value of [source6, source5, source6Only, manual6, manual5]) {
  value.identity.sourceProvider = "CaiNiao";
}
source6.timeline.provider = "interface6";
source6.timeline.waybill = "SHAREDACCOUNT123";
source6.sourceTimeline = source6.timeline;
source6.manualTimelines = [{
  ...source6.timeline,
  provider: "kuaidi100",
  latestDetail: "Cached fallback detail",
}];
source5.timeline.provider = "interface5";
source5.timeline.waybill = "SHAREDACCOUNT123";
source6Only.timeline.provider = "interface6";
source6Only.route = { kind: "cainiao", source: "interface6" };
manual6.timeline.provider = "interface6";
manual5.timeline.provider = "kuaidi100";
source6.route = { kind: "cainiao", source: "interface6" };
manual6.timeline.waybill = "SAMEWAYBILL123";
manual6.identity.sourceId = "SAMEWAYBILL123";
manual6.route = { kind: "cainiao", source: "interface6" };
manual5.timeline.waybill = "SAMEWAYBILL123";
manual5.identity.sourceId = "SAMEWAYBILL123";
const mixedState: AppState = {
  ...emptyState(),
  activeSource: "interface6",
  bindings: [
    { source: "interface5", phone: "13800138000", boundAtMs: NOW - 3 },
    { source: "interface6", phone: "13900139000", boundAtMs: NOW - 2 },
  ],
  pendingQueries: [
    {
      ...pending({
        id: "interface6:SAMEPENDING123",
        source: "interface6",
        waybill: "SAMEPENDING123",
        attempts: 2,
      }),
      createdAtMs: NOW - 20,
      lastAttemptAtMs: NOW - 5,
      route: { kind: "cainiao", source: "interface6" },
    },
    {
      ...pending({
        id: "interface5:SAMEPENDING123",
        source: "interface5",
        waybill: "SAMEPENDING123",
        attempts: 4,
      }),
      createdAtMs: NOW - 10,
      lastAttemptAtMs: NOW - 2,
    },
  ],
  shipments: [source5, source6, source6Only, manual5, manual6],
};
memory.set(STATE_KEY, storedState(mixedState, 2));
memory.set(ROUTES_KEY, JSON.stringify({
  source6: {
    url: "https://page.cainiao.com/source6",
    source: "interface6",
    updatedAtMs: NOW - 1,
  },
  "source6-only": {
    url: "https://page.cainiao.com/source6-only",
    source: "interface6",
    updatedAtMs: NOW - 1,
  },
  manual6: {
    url: "https://page.cainiao.com/manual6",
    source: "interface6",
    updatedAtMs: NOW - 1,
  },
  "interface6:SAMEPENDING123": {
    url: "https://page.cainiao.com/pending6",
    source: "interface6",
    updatedAtMs: NOW - 1,
  },
}));
const isolated = loadState(NOW);
assert.equal(isolated.activeSource, "interface5");
assert.deepEqual(isolated.bindings, [
  { source: "interface5", phone: "13800138000", boundAtMs: NOW - 3 },
]);
assert.deepEqual(
  new Set(visibleShipments(isolated).map((item) => item.identity.id)),
  new Set(["source5", "source6-only", "interface5:manual:SAMEWAYBILL123"]),
);
assert.deepEqual(
  new Set(loadWidgetSnapshot(NOW).rows.map((row) => row.shipmentId)),
  new Set(["source5", "source6-only", "interface5:manual:SAMEWAYBILL123"]),
);
assert.equal(
  isolated.shipments.find((item) => item.identity.id === "source6-only")
    ?.identity.bindingSource,
  null,
);
const migratedAccount = isolated.shipments.find(
  (item) => item.identity.id === "source5",
);
assert.equal(migratedAccount?.sourceTimeline?.provider, "interface5");
assert.deepEqual(
  new Set(migratedAccount?.manualTimelines?.map((timeline) => timeline.provider)),
  new Set(["interface6", "kuaidi100"]),
);
assert.deepEqual(migratedAccount?.route, {
  kind: "cainiao",
  source: "interface5",
});
assert.deepEqual(
  isolated.shipments.find((item) => item.identity.id === "source6-only")?.route,
  { kind: "cainiao", source: "interface5" },
);
assert.deepEqual(
  isolated.shipments.find((item) => item.identity.manuallyAdded)?.route,
  { kind: "cainiao", source: "interface5" },
);
assert.deepEqual(
  new Set(
    isolated.shipments
      .find((item) => item.identity.manuallyAdded)
      ?.manualTimelines
      ?.map((timeline) => timeline.provider),
  ),
  new Set(["interface6", "kuaidi100"]),
);
assert.deepEqual(isolated.pendingQueries.map((item) => item.id), [
  "interface5:SAMEPENDING123",
]);
assert.equal(isolated.pendingQueries[0]?.createdAtMs, NOW - 20);
assert.equal(isolated.pendingQueries[0]?.lastAttemptAtMs, NOW - 2);
assert.equal(isolated.pendingQueries[0]?.attempts, 4);
assert.deepEqual(isolated.pendingQueries[0]?.route, {
  kind: "cainiao",
  source: "interface5",
});
const migratedRoutes = JSON.parse(String(memory.get(ROUTES_KEY))) as Record<
  string,
  { url: string; source: BindingSource; updatedAtMs: number }
>;
assert.equal(migratedRoutes.source5?.source, "interface5");
assert.equal(migratedRoutes["source6-only"]?.source, "interface5");
assert.equal(
  migratedRoutes["interface5:manual:SAMEWAYBILL123"]?.source,
  "interface5",
);
assert.equal(
  migratedRoutes["interface5:SAMEPENDING123"]?.source,
  "interface5",
);
assert.equal("manual6" in migratedRoutes, false);
assert.equal("source6" in migratedRoutes, false);
assert.equal("interface6:SAMEPENDING123" in migratedRoutes, false);
assert.deepEqual(loadState(NOW), isolated);
const reboundMigratedBinding = addBinding(
  "interface5",
  "13800138000",
  NOW + 1,
);
assert.equal(reboundMigratedBinding.bindings.length, 1);

// Scripting Storage.set may be a void API; a successful immediate readback is authoritative.
memory.clear();
storageSetReturnsVoid = true;
const voidWrite = addBinding("interface5", "13700137000", NOW + 2);
storageSetReturnsVoid = false;
assert.equal(voidWrite.activeSource, "interface5");
assert.equal(loadState(NOW + 2).bindings.length, 1);

memory.clear();
const bindingLimitPhones = [
  "13800138000",
  "13900139000",
  "13700137000",
  "13600136000",
  "13500135000",
];
bindingLimitPhones.forEach((value, index) => {
  addBinding("interface5", value, NOW + index + 1);
});
assert.equal(loadState(NOW + 6).bindings.length, 5);
assert.throws(
  () => addBinding("interface5", "13400134000", NOW + 7),
  /最多可绑定 5 个手机号/,
);

// Re-importing a script may replace ordinary Storage. The shared state backup and stable Keychain
// binding backup restore the complete local model without reviving retired account-source rows.
memory.clear();
const importedPhone = "13800138000";
addBinding("interface5", importedPhone, NOW + 1);
const importedShipment = shipment({
  id: "imported-cache",
  source: null,
  manuallyAdded: true,
});
upsertShipment(importedShipment, NOW + 2);
upsertPendingQuery(
  pending({ id: "imported-pending", source: "interface5" }),
  NOW + 3,
);
const importedBeforeReload = loadState(NOW + 3);
saveState(importedBeforeReload, NOW + 3);
memory.delete(STATE_KEY);
const restoredAfterImport = loadState(NOW + 4);
assert.equal(restoredAfterImport.activeSource, "interface5");
assert.deepEqual(restoredAfterImport.bindings, [
  { source: "interface5", phone: importedPhone, boundAtMs: NOW + 1 },
]);
assert.equal(
  restoredAfterImport.shipments[0]?.identity.id,
  "interface5:manual:WBIMPORTEDCACHE",
);
assert.equal(
  restoredAfterImport.pendingQueries[0]?.id,
  "interface5:WBIMPORTEDPENDING",
);
assert.equal(restoredAfterImport.shipments[0]?.timeline.tracks.length, 1);

// Unbinding invalidates only the matching automatic owner. The row and its
// last package stay visible, manual rows remain independent, and an unrelated
// automatic owner is unaffected.
memory.clear();
const phoneA = "13800138000";
const phoneB = "13900139000";
const ownerA = shipment({ id: "owner-a", source: "interface5", phone: phoneA });
const ownerB = shipment({ id: "owner-b", source: "interface5", phone: phoneB });
const manualA = shipment({
  id: "manual-a",
  source: "interface5",
  phone: phoneA,
  manuallyAdded: true,
});
saveState({
  ...emptyState(),
  bindings: [
    { source: "interface5", phone: phoneA, boundAtMs: NOW },
    { source: "interface5", phone: phoneB, boundAtMs: NOW },
  ],
  shipments: [ownerA, ownerB, manualA],
  pendingQueries: [
    pending({ id: "pending-no-tail", source: "interface5" }),
    pending({ id: "pending-tail", source: "interface5", phoneTail: "8000" }),
  ],
}, NOW);
const unbound = removeBinding("interface5", phoneA, NOW + 1);
assert.deepEqual(
  new Set(unbound.shipments.map((item) => item.identity.id)),
  new Set(["owner-a", "owner-b", "interface5:manual:WBMANUALA"]),
);
assert.equal(
  unbound.shipments.find((item) => item.identity.id === "owner-a")
    ?.automaticOwnership?.ownerSource,
  null,
);
assert.equal(
  unbound.shipments.find((item) => item.identity.id === "owner-b")
    ?.automaticOwnership?.ownerSource,
  "interface5",
);
assert.equal(
  unbound.bindings.some(
    (binding) => binding.source === "interface5" && binding.phone === phoneA,
  ),
  false,
);
assert.deepEqual(
  new Set(unbound.pendingQueries.map((item) => item.waybill)),
  new Set(["WBPENDINGNOTAIL"]),
);

// Removing the only binding leaves an automatic row unowned when there is no
// other qualified source observation to take over.
memory.clear();
const noPhone = shipment({ id: "no-phone", source: "interface5" });
saveState({
  ...emptyState(),
  bindings: [{ source: "interface5", phone: phoneA, boundAtMs: NOW }],
  shipments: [noPhone],
}, NOW);
const noPhoneUnbound = removeBinding("interface5", phoneA, NOW + 1);
assert.equal(noPhoneUnbound.shipments.length, 1);
assert.equal(noPhoneUnbound.shipments[0]?.automaticOwnership?.ownerSource, null);

// Legacy rows may only retain a four-digit tail. Unbinding the unique matching
// phone invalidates the observation's actual tail identity, not a synthesized
// full-phone identity that the legacy observation never had.
memory.clear();
const tailOnlyOwner = shipment({ id: "tail-only", source: "interface5" });
tailOnlyOwner.identity.phoneTail = "8000";
const tailOnlyState = saveState({
  ...emptyState(),
  bindings: [{ source: "interface5", phone: phoneA, boundAtMs: NOW }],
  shipments: [tailOnlyOwner],
}, NOW);
assert.equal(
  tailOnlyState.shipments[0]?.automaticOwnership?.ownerBindingIdentity,
  "tail:8000",
);
const tailOnlyUnbound = removeBinding("interface5", phoneA, NOW + 1);
assert.equal(tailOnlyUnbound.shipments[0]?.automaticOwnership?.ownerSource, null);
assert.equal(
  tailOnlyUnbound.shipments[0]?.automaticOwnership?.observations.find(
    (observation) => observation.bindingIdentity === "tail:8000",
  )?.bindingValid,
  false,
);

// Two bindings on the same automatic source retain separate observations.
// Unbinding one account invalidates only that binding and immediately selects
// the other account's newer qualified package for the same waybill.
memory.clear();
const multiBindingA = shipment({
  id: "multi-binding-a",
  source: "interface5",
  phone: phoneA,
});
multiBindingA.timeline.provider = "interface5";
multiBindingA.sourceTimeline = multiBindingA.timeline;
const multiBindingB = shipment({
  id: "multi-binding-b",
  source: "interface5",
  phone: phoneB,
});
// One record seen through two bound phones has one record number (the row id is source + record, never the phone);
// since the ownership plan (T1, user 2026-09-25) a different record never writes another record's row.
multiBindingB.identity = {
  ...multiBindingB.identity,
  id: multiBindingA.identity.id,
  sourceId: multiBindingA.identity.sourceId,
};
multiBindingB.timeline = {
  ...multiBindingB.timeline,
  provider: "interface5",
  waybill: multiBindingA.timeline.waybill,
  latestDetail: "second binding package",
  successAtMs: NOW + 1,
};
multiBindingB.sourceTimeline = multiBindingB.timeline;
const multiBindingOwner = observeQualifiedAutomaticShipment(
  undefined,
  multiBindingA,
  "interface5",
  NOW,
);
const multiBindingCandidate = observeQualifiedAutomaticShipment(
  multiBindingOwner,
  multiBindingB,
  "interface5",
  NOW + 1,
);
saveState({
  ...emptyState(),
  bindings: [
    { source: "interface5", phone: phoneA, boundAtMs: NOW },
    { source: "interface5", phone: phoneB, boundAtMs: NOW },
  ],
  shipments: [multiBindingCandidate],
}, NOW + 1);
const afterFirstAccountUnbound = removeBinding("interface5", phoneA, NOW + 2);
assert.equal(afterFirstAccountUnbound.shipments.length, 1);
assert.equal(afterFirstAccountUnbound.shipments[0]?.identity.phone, phoneB);
assert.equal(
  afterFirstAccountUnbound.shipments[0]?.automaticOwnership?.ownerBindingIdentity,
  `phone:${phoneB}`,
);
assert.equal(
  afterFirstAccountUnbound.shipments[0]?.automaticOwnership?.observations.find(
    (observation) => observation.bindingIdentity === `phone:${phoneA}`,
  )?.bindingValid,
  false,
);

// A refresh begun under an older binding generation cannot publish after the
// same phone is explicitly unbound and then rebound.
memory.clear();
const generationBase = saveState({
  ...emptyState(),
  bindings: [{ source: "interface5", phone: phoneA, boundAtMs: NOW }],
}, NOW);
const generationIncoming = shipment({
  id: "old-generation-row",
  source: "interface5",
  phone: phoneA,
});
generationIncoming.timeline.provider = "interface5";
generationIncoming.sourceTimeline = generationIncoming.timeline;
const generationCandidate = {
  ...generationBase,
  shipments: [generationIncoming],
};
removeBinding("interface5", phoneA, NOW + 1);
addBinding("interface5", phoneA, NOW + 2);
const generationCommit = commitRefreshState(
  generationBase,
  generationCandidate,
  "interface5",
  NOW + 3,
);
assert.equal(generationCommit.state.shipments.length, 0);

// 用户 2026-09-08 报（尾号 0238）：详情页把 11 条节点刷进来、提交成功之后，紧接着的一轮全量刷新
// 把 cn_h5 / v4_query / kdniao 三个包整个从候选里抹掉，列表和详情都回到「暂无物流动态」。落库前
// 那道「签收之后轨迹不许变少」的闸只在合并路径上跑，整行被 feed 重建时拿不到 current，形同不存在。
memory.clear();
const settledSeedTracks = Array.from({ length: 11 }, (_, index) => ({
  timeText: "2026-09-01 10:00:00",
  timeMs: NOW - (11 - index) * 60 * 60 * 1000,
  detail: index === 10 ? "您的快件已签收" : `节点 ${index}`,
}));
const settledSeed: Shipment = (() => {
  const base = shipment({ id: "settled-detail", source: "interface5", phone: phoneA });
  const detailPackage = {
    ...base.timeline,
    provider: "cn_h5",
    semantic: "COMPLETED" as StatusSemantic,
    tracks: settledSeedTracks,
  };
  const feedPackage = {
    ...base.timeline,
    provider: "interface5",
    semantic: "COMPLETED" as StatusSemantic,
    tracks: [],
  };
  return {
    ...base,
    timeline: detailPackage,
    sourceTimeline: feedPackage,
    manualTimelines: [detailPackage],
  };
})();
const settledBase = saveState({
  ...emptyState(),
  bindings: [{ source: "interface5", phone: phoneA, boundAtMs: NOW }],
  shipments: [settledSeed],
}, NOW);
assert.equal(
  timedTracks(selectShipmentDetailTimeline(settledBase.shipments[0]).tracks).length,
  11,
  "the seeded settled row starts with its detail history",
);
const feedOnlyCandidate: Shipment = {
  ...settledSeed,
  timeline: { ...settledSeed.sourceTimeline!, tracks: [] },
  sourceTimeline: { ...settledSeed.sourceTimeline!, tracks: [] },
  manualTimelines: [],
};
const settledCommit = commitRefreshState(
  settledBase,
  { ...settledBase, shipments: [feedOnlyCandidate] },
  "interface5",
  NOW + 1,
);
const settledAfter = settledCommit.state.shipments[0];
assert.ok(settledAfter, "the settled row must survive a feed-only refresh");
assert.equal(
  timedTracks(selectShipmentDetailTimeline(settledAfter).tracks).length,
  11,
  "a feed-only refresh must not blank a settled row's detail history",
);

// A refresh that began before an unbind or deletion cannot undo the user action.
memory.clear();
const raceOwnerSeed = shipment({ id: "race-owner", source: "interface5", phone: phoneA });
const raceManualSeed = shipment({
  id: "race-manual",
  source: "interface5",
  manuallyAdded: true,
});
const raceBase = saveState({
  ...emptyState(),
  bindings: [{ source: "interface5", phone: phoneA, boundAtMs: NOW }],
  shipments: [raceOwnerSeed, raceManualSeed],
}, NOW);
const raceOwner = raceBase.shipments.find((item) => !item.identity.manuallyAdded)!;
const raceManual = raceBase.shipments.find((item) => item.identity.manuallyAdded)!;
const refreshedOwner = {
  ...raceOwner,
  timeline: { ...raceOwner.timeline, semantic: "DELIVERY" as const },
  updatedAtMs: NOW + 10,
};
const refreshedManual = {
  ...raceManual,
  timeline: { ...raceManual.timeline, semantic: "DELIVERY" as const },
  updatedAtMs: NOW + 10,
};
const staleManualCandidate = {
  ...raceBase,
  shipments: [refreshedOwner, refreshedManual],
};
removeBinding("interface5", phoneA, NOW + 2);
removeShipment(raceManual.identity.id, NOW + 3);
const rebased = commitRefreshState(
  raceBase,
  staleManualCandidate,
  "interface5",
  NOW + 5,
).state;
assert.equal(rebased.activeSource, "interface5");
assert.equal(rebased.bindings.length, 0);
assert.equal(rebased.shipments.some((item) => item.identity.id === "race-owner"), true);
assert.equal(
  rebased.shipments.find((item) => item.identity.id === "race-owner")
    ?.automaticOwnership?.ownerSource,
  null,
);
assert.equal(
  rebased.shipments.find((item) => item.identity.id === "race-owner")
    ?.timeline.semantic,
  "TRANSIT",
);
assert.equal(rebased.shipments.some((item) => item.identity.id === "race-manual"), false);

// An expired refresh lease cannot publish a candidate even when the row itself is unchanged.
memory.clear();
const fencedSeed = shipment({ id: "fenced-refresh", source: "interface5" });
const fencedBase = saveState({
  ...emptyState(),
  shipments: [fencedSeed],
}, NOW);
const fencedCandidate = structuredClone(fencedBase);
fencedCandidate.shipments[0].timeline.semantic = "DELIVERY";
const fencedRevision = loadState(NOW + 1).revision;
const fencedCommit = commitRefreshState(
  fencedBase,
  fencedCandidate,
  "interface5",
  NOW + 2,
  { isCurrent: () => false },
);
assert.equal(fencedCommit.applied, false);
assert.equal(fencedCommit.state.revision, fencedRevision);
assert.equal(fencedCommit.state.shipments[0].timeline.semantic, "TRANSIT");

// A projection result may commit only while the exact durable reservation still owns the row.
const ownershipGuardCommit = commitRefreshState(
  fencedBase,
  fencedCandidate,
  "interface5",
  NOW + 3,
  {
    isCurrent: () => true,
    acceptsState: () => false,
  },
);
assert.equal(ownershipGuardCommit.applied, false);
assert.equal(ownershipGuardCommit.state.revision, fencedRevision);
assert.equal(ownershipGuardCommit.state.shipments[0].timeline.semantic, "TRANSIT");

// A concurrent detail refresh may update the same order while the hidden WebView discovers its
// carrier waybill. The current row remains authoritative while its empty projection advances once.
memory.clear();
const projectionSeed = shipment({ id: "projection-race", source: "interface5" });
projectionSeed.identity.sourceId = "ORDER20260826002";
projectionSeed.identity.orderId = "ORDER20260826002";
projectionSeed.identity.accountOrder = true;
projectionSeed.identity.companyName = "京东购物";
projectionSeed.identity.sourceProvider = "JingDong";
projectionSeed.timeline.provider = "interface5";
projectionSeed.timeline.waybill = "ORDER20260826002";
projectionSeed.sourceTimeline = projectionSeed.timeline;
projectionSeed.identity.projectedWaybill = "ORDER20260826002";
const projectionBase = saveState({
  ...emptyState(),
  shipments: [projectionSeed],
}, NOW);
assert.equal(projectionBase.shipments[0].identity.projectedWaybill, "");
const projectedCandidate = structuredClone(projectionBase);
projectedCandidate.shipments[0].identity.projectedWaybill = "SF9876543210123";
projectedCandidate.shipments[0].identity.courierCode = "SF";
projectedCandidate.shipments[0].identity.companyName = "顺丰速运";
projectedCandidate.shipments[0].updatedAtMs = NOW + 10;
const concurrentDetail = structuredClone(projectionBase.shipments[0]);
concurrentDetail.timeline.provider = "interface5";
concurrentDetail.sourceTimeline = concurrentDetail.timeline;
concurrentDetail.updatedAtMs = NOW + 5;
upsertShipment(concurrentDetail, NOW + 5);
const projectionRebased = commitRefreshState(
  projectionBase,
  projectedCandidate,
  "interface5",
  NOW + 11,
).state;
const projectionResult = projectionRebased.shipments[0];
assert.equal(projectionResult.identity.projectedWaybill, "SF9876543210123");
assert.equal(projectionResult.identity.courierCode, "SF");
assert.equal(projectionResult.updatedAtMs, NOW + 5);

// Order completion is presentation-only, so a concurrent WebView result may still
// advance the durable order identity to its real carrier waybill.
memory.clear();
const completedProjectionBase = saveState({
  ...emptyState(),
  shipments: [projectionSeed],
}, NOW + 20);
const staleCompletedProjection = structuredClone(completedProjectionBase);
staleCompletedProjection.shipments[0].identity.projectedWaybill =
  "SF9876543210123";
staleCompletedProjection.shipments[0].identity.courierCode = "SF";
staleCompletedProjection.shipments[0].identity.companyName = "顺丰速运";
const projectedSignedTimeline = {
  ...staleCompletedProjection.shipments[0].timeline,
  provider: "interface5",
  complete: true,
  structuredStatus: true,
  waybill: "SF9876543210123",
  courierCode: "SF",
  companyName: "顺丰速运",
  semantic: "COMPLETED" as const,
  statusEventAtMs: NOW + 24,
  latestTimeText: "2026-08-26 14:00:24",
  latestDetail: "真实运单已签收",
  tracks: [{
    timeText: "2026-08-26 14:00:24",
    timeMs: NOW + 24,
    detail: "真实运单已签收",
    statusCode: "3",
    raw: {},
  }],
  successAtMs: NOW + 24,
};
const projectedManualTimeline = {
  ...projectedSignedTimeline,
  provider: "kdniao",
  complete: true,
  latestDetail: "手动源完整签收轨迹",
  tracks: [
    {
      ...projectedSignedTimeline.tracks[0],
      detail: "手动源完整签收轨迹",
    },
    {
      timeText: "2026-08-26 13:00:00",
      timeMs: NOW - 60 * 60 * 1_000,
      detail: "手动源揽收轨迹",
      statusCode: "1",
      raw: {},
    },
  ],
};
staleCompletedProjection.shipments[0].timeline = projectedSignedTimeline;
staleCompletedProjection.shipments[0].sourceTimeline = projectedSignedTimeline;
staleCompletedProjection.shipments[0].manualTimelines = [projectedManualTimeline];
const completedDuringProjection = structuredClone(
  completedProjectionBase.shipments[0],
);
const concurrentOrderSummary = {
  ...completedDuringProjection.timeline,
  semantic: "ORDERED" as const,
  latestDetail: "订单已完成",
  tracks: [{
    ...completedDuringProjection.timeline.tracks[0],
    detail: "订单已完成",
  }],
};
completedDuringProjection.timeline = concurrentOrderSummary;
completedDuringProjection.sourceTimeline = concurrentOrderSummary;
completedDuringProjection.statusPresentation = {
  scope: "ORDER",
  semantic: "COMPLETED",
  text: "已完成",
};
completedDuringProjection.updatedAtMs = NOW + 25;
upsertShipment(completedDuringProjection, NOW + 25);
const screenedProjection = commitRefreshState(
  completedProjectionBase,
  staleCompletedProjection,
  "interface5",
  NOW + 30,
).state.shipments[0];
assert.equal(screenedProjection.identity.projectedWaybill, "SF9876543210123");
assert.equal(screenedProjection.statusPresentation, undefined);
assert.equal(screenedProjection.timeline.semantic, "COMPLETED");
// The complete signing packet wins without rewriting the account observation.
assert.equal(screenedProjection.timeline.latestDetail, "手动源完整签收轨迹");
assert.equal(screenedProjection.sourceTimeline?.latestDetail, "真实运单已签收");
assert.equal(
  screenedProjection.manualTimelines?.some(
    (timeline) => timeline.latestDetail === "手动源完整签收轨迹",
  ),
  true,
);
assert.equal(
  screenedProjection.automaticOwnership?.observations.find(
    (observation) => observation.source === "interface5",
  )?.sourceTimeline.latestDetail,
  "真实运单已签收",
);

// A JD H5 response is one atomic package, including after the automatic
// observation has passed through durable state.
memory.clear();
const atomicJdH5Seed = shipment({
  id: "jd-h5-atomic",
  source: "interface5",
  phone: "13800001515",
});
atomicJdH5Seed.identity = {
  ...atomicJdH5Seed.identity,
  sourceOwner: "interface5:parcel",
  sourceId: "ORDER20260826004",
  rawCourierCode: "JD",
  courierCode: "JD",
  companyName: "京东快递",
  sourceProvider: "JingDong",
  projectedWaybill: "JD9988776655",
  accountOrder: true,
};
const partialAtomicJdH5Timeline: Shipment["timeline"] = {
  ...atomicJdH5Seed.timeline,
  provider: "interface5",
  waybill: "JD9988776655",
  courierCode: "JD",
  companyName: "京东快递",
  semantic: "PICKED",
  complete: false,
  latestDetail: "点击前响应",
  tracks: [{
    ...atomicJdH5Seed.timeline.tracks[0],
    detail: "点击前响应",
    raw: { _pipiStatusSource: "jingdong_h5" },
  }],
  successAtMs: NOW + 40,
};
atomicJdH5Seed.timeline = partialAtomicJdH5Timeline;
atomicJdH5Seed.sourceTimeline = partialAtomicJdH5Timeline;
const completeAtomicJdH5Timeline: Shipment["timeline"] = {
  ...partialAtomicJdH5Timeline,
  semantic: "DELIVERY",
  complete: true,
  latestDetail: "完整物流进度响应",
  tracks: [{
    ...partialAtomicJdH5Timeline.tracks[0],
    detail: "完整物流进度响应",
  }],
  successAtMs: NOW + 41,
};
const atomicJdH5Merged = applyAccountShipment(
  atomicJdH5Seed,
  {
    ...atomicJdH5Seed,
    timeline: completeAtomicJdH5Timeline,
    sourceTimeline: completeAtomicJdH5Timeline,
    updatedAtMs: NOW + 41,
  },
  NOW + 41,
);
saveState({
  ...emptyState(),
  shipments: [atomicJdH5Merged],
}, NOW + 41);
const restoredAtomicJdH5 = loadState(NOW + 42).shipments[0];
// 用户定 2026-09-05 晚：feed 增量与 query 独立。H5 节点不留在 source；完整的那一包住 jd_h5 槽，
// 且仍是一个原子包（不把两次响应拼在一起）。
assert.deepEqual(
  restoredAtomicJdH5.sourceTimeline?.tracks.filter(
    (track) => track.raw?._pipiStatusSource === "jingdong_h5",
  ),
  [],
  "durable JD source state carries no H5 node",
);
assert.deepEqual(
  restoredAtomicJdH5.manualTimelines?.find((timeline) => timeline.provider === "jd_h5")
    ?.tracks.map((track) => track.detail),
  ["完整物流进度响应"],
  "the complete JD H5 response is one atomic package in the jd_h5 slot",
);

// Older script builds persisted the order-stage label after a waybill had been projected.
// Loading or saving that state must discard the non-authoritative order-stage presentation;
// the exact carrier alias from a later source response may populate it again.
memory.clear();
const legacyProjectedJd = shipment({ id: "legacy-projected-jd", source: "interface5" });
legacyProjectedJd.identity.sourceId = "ORDER20260826003";
legacyProjectedJd.identity.orderId = "ORDER20260826003";
legacyProjectedJd.identity.accountOrder = true;
legacyProjectedJd.identity.projectedWaybill = "JD0256747737308";
legacyProjectedJd.identity.courierCode = "JD";
legacyProjectedJd.identity.companyName = "京东购物";
legacyProjectedJd.timeline.waybill = "ORDER20260826003";
const healedProjectedJd = saveState({
  ...emptyState(),
  shipments: [legacyProjectedJd],
}, NOW).shipments[0];
assert.equal(healedProjectedJd.identity.projectedWaybill, "JD0256747737308");
assert.equal(healedProjectedJd.identity.courierCode, "");
assert.equal(healedProjectedJd.identity.companyName, "");

// A short numeric JD order was previously stored as a carrier parcel because
// older builds only recognized 16-digit order identities.
memory.clear();
const legacyShortJdOrder = shipment({
  id: "interface5:account:350365030147",
  source: "interface5",
});
legacyShortJdOrder.identity.sourceId = "350365030147";
legacyShortJdOrder.identity.sourceOwner = "interface5";
legacyShortJdOrder.identity.sourceProvider = "JingDong";
legacyShortJdOrder.identity.courierCode = "JD";
legacyShortJdOrder.identity.companyName = "京东快递";
legacyShortJdOrder.identity.orderId = "";
legacyShortJdOrder.identity.accountOrder = false;
legacyShortJdOrder.timeline.waybill = "350365030147";
legacyShortJdOrder.timeline.semantic = "COMPLETED";
legacyShortJdOrder.timeline.latestDetail = "您的订单350365030147已完成";
legacyShortJdOrder.timeline.tracks[0] = {
  ...legacyShortJdOrder.timeline.tracks[0],
  detail: "您的订单350365030147已完成",
};
legacyShortJdOrder.sourceTimeline = legacyShortJdOrder.timeline;
legacyShortJdOrder.manualTimelines = [{
  ...legacyShortJdOrder.timeline,
  provider: "kdniao",
}];
// Audit L6 / user default #3 (2026-09-25): prose naming the number is no longer order evidence, so a row
// stored with only that prose stays as it was stored. The repair still runs from the stored Worker ORDER
// scope, which is the case asserted below.
const proseOnly = saveState({
  ...emptyState(),
  shipments: [legacyShortJdOrder],
}, NOW).shipments[0];
assert.equal(proseOnly.identity.accountOrder, false, "timeline prose alone no longer repairs the row");
assert.equal(proseOnly.identity.companyName, "京东快递");
memory.clear();
legacyShortJdOrder.statusPresentation = { scope: "ORDER", semantic: "COMPLETED", text: "已完成" };
const healedShortJdOrder = saveState({
  ...emptyState(),
  shipments: [legacyShortJdOrder],
}, NOW).shipments[0];
assert.equal(healedShortJdOrder.identity.accountOrder, true);
assert.equal(healedShortJdOrder.identity.orderId, "350365030147");
assert.equal(healedShortJdOrder.identity.sourceOwner, "interface5:order");
assert.equal(healedShortJdOrder.identity.companyName, "京东购物");
assert.equal(healedShortJdOrder.timeline.semantic, "COMPLETED");
assert.deepEqual(healedShortJdOrder.manualTimelines, []);
assert.deepEqual(healedShortJdOrder.statusPresentation, {
  scope: "ORDER",
  semantic: "COMPLETED",
  text: "已完成",
});

// R-30: 京东的「评价赢京豆」广告写的是「您的订单[商品名]已完成」，点的是商品不是单号。它不得把
// 一张 12 位承运商运单号改写成订单号——那会连带把承运商换成「京东购物」、清掉手动轨迹，并且关掉
// withoutJingDongOrderCompletion 里本该拦下这条广告的那道门。
memory.clear();
const advertOnCarrierWaybill = shipment({
  id: "interface5:account:751234567890",
  source: "interface5",
});
advertOnCarrierWaybill.identity.sourceId = "751234567890";
advertOnCarrierWaybill.identity.sourceOwner = "interface5";
advertOnCarrierWaybill.identity.sourceProvider = "JingDong";
advertOnCarrierWaybill.identity.courierCode = "ZTO";
advertOnCarrierWaybill.identity.companyName = "中通快递";
advertOnCarrierWaybill.identity.orderId = "";
advertOnCarrierWaybill.identity.accountOrder = false;
advertOnCarrierWaybill.timeline.waybill = "751234567890";
advertOnCarrierWaybill.timeline.semantic = "COMPLETED";
advertOnCarrierWaybill.timeline.latestDetail =
  "您的订单[农夫山泉婴幼儿...]已完成，20京豆等您拿，完成评价即有机会获得，不要错过呦！";
advertOnCarrierWaybill.timeline.tracks[0] = {
  ...advertOnCarrierWaybill.timeline.tracks[0],
  detail: advertOnCarrierWaybill.timeline.latestDetail,
};
advertOnCarrierWaybill.sourceTimeline = advertOnCarrierWaybill.timeline;
advertOnCarrierWaybill.manualTimelines = [{
  ...advertOnCarrierWaybill.timeline,
  provider: "kdniao",
}];
const advertKeptItsWaybill = saveState({
  ...emptyState(),
  shipments: [advertOnCarrierWaybill],
}, NOW).shipments[0];
assert.equal(advertKeptItsWaybill.identity.accountOrder, false);
assert.equal(advertKeptItsWaybill.identity.orderId, "");
assert.equal(advertKeptItsWaybill.identity.companyName, "中通快递");
assert.equal(advertKeptItsWaybill.identity.sourceOwner, "interface5");
assert.deepEqual(advertKeptItsWaybill.statusPresentation, undefined);

// 已经按包裹存下的 12 位换货单：存盘修复按上游订单身份（JDKD + name「京东商品快递」，name 存在
// rawCompanyName 里）把它改回订单，不靠文案。
memory.clear();
const storedExchangeOrder = shipment({
  id: "interface5:account:351100058925",
  source: "interface5",
});
storedExchangeOrder.identity.sourceId = "351100058925";
storedExchangeOrder.identity.sourceOwner = "interface5";
storedExchangeOrder.identity.sourceProvider = "JingDong";
storedExchangeOrder.identity.courierCode = "JDKD";
storedExchangeOrder.identity.rawCourierCode = "JDKD";
storedExchangeOrder.identity.rawCompanyName = "京东商品快递";
storedExchangeOrder.identity.companyName = "京东商品快递";
storedExchangeOrder.identity.orderId = "";
storedExchangeOrder.identity.accountOrder = false;
storedExchangeOrder.timeline.waybill = "351100058925";
storedExchangeOrder.timeline.semantic = "PICKED";
storedExchangeOrder.timeline.latestDetail = "预计9月24日发货，9月26日(周六)送达";
storedExchangeOrder.timeline.tracks[0] = {
  ...storedExchangeOrder.timeline.tracks[0],
  detail: storedExchangeOrder.timeline.latestDetail,
};
storedExchangeOrder.sourceTimeline = storedExchangeOrder.timeline;
const healedExchangeOrder = saveState({
  ...emptyState(),
  shipments: [storedExchangeOrder],
}, NOW).shipments[0];
assert.equal(healedExchangeOrder.identity.accountOrder, true);
assert.equal(healedExchangeOrder.identity.orderId, "351100058925");
assert.equal(healedExchangeOrder.identity.companyName, "京东购物");

// 用户定 2026-09-24：12 位纯数字的真实承运商运单号也会带 JDKD，但上游 name 是「京东快递」。它不是
// 订单：存盘修复不得把它改成订单，也不得清掉它的手动轨迹。
memory.clear();
const storedJdkdWaybill = shipment({
  id: "interface5:account:751234567891",
  source: "interface5",
});
storedJdkdWaybill.identity.sourceId = "751234567891";
storedJdkdWaybill.identity.sourceOwner = "interface5";
storedJdkdWaybill.identity.sourceProvider = "JingDong";
storedJdkdWaybill.identity.courierCode = "JDKD";
storedJdkdWaybill.identity.rawCourierCode = "JDKD";
storedJdkdWaybill.identity.rawCompanyName = "京东快递";
storedJdkdWaybill.identity.companyName = "京东快递";
storedJdkdWaybill.identity.orderId = "";
storedJdkdWaybill.identity.accountOrder = false;
storedJdkdWaybill.timeline.waybill = "751234567891";
storedJdkdWaybill.sourceTimeline = storedJdkdWaybill.timeline;
storedJdkdWaybill.manualTimelines = [{
  ...storedJdkdWaybill.timeline,
  provider: "v6_query",
}];
const keptJdkdWaybill = saveState({
  ...emptyState(),
  shipments: [storedJdkdWaybill],
}, NOW).shipments[0];
assert.equal(keptJdkdWaybill.identity.accountOrder, false);
assert.equal(keptJdkdWaybill.identity.orderId, "");
assert.equal(keptJdkdWaybill.identity.sourceOwner, "interface5");
assert.equal(keptJdkdWaybill.identity.companyName, "京东快递");
assert.deepEqual(keptJdkdWaybill.manualTimelines?.map((timeline) => timeline.provider), ["v6_query"]);

// Projection retry metadata is durable only for an unprojected order and only when its route
// fingerprint and failure timestamp are valid.
memory.clear();
const retryHash = "d".repeat(64);
const retrySeed = shipment({ id: "projection-retry", source: "interface5" });
retrySeed.identity.sourceId = "ORDER20260826004";
retrySeed.identity.orderId = "ORDER20260826004";
retrySeed.identity.accountOrder = true;
retrySeed.identity.companyName = "京东购物";
retrySeed.timeline.waybill = "ORDER20260826004";
retrySeed.identity.orderProjectionRetry = {
  routeHash: retryHash.toUpperCase(),
  failedAtMs: NOW - 1,
};
saveState({ ...emptyState(), shipments: [retrySeed] }, NOW);
assert.deepEqual(loadState(NOW).shipments[0]?.identity.orderProjectionRetry, {
  routeHash: retryHash,
  failedAtMs: NOW - 1,
});

memory.clear();
const reservationSeed = structuredClone(retrySeed);
reservationSeed.identity.orderProjectionRetry = {
  routeHash: retryHash,
  attemptId: "projection-reservation-1",
  attemptExpiresAtMs: NOW + 12_000,
};
assert.deepEqual(
  saveState({ ...emptyState(), shipments: [reservationSeed] }, NOW)
    .shipments[0]?.identity.orderProjectionRetry,
  {
    routeHash: retryHash,
    attemptId: "projection-reservation-1",
    attemptExpiresAtMs: NOW + 12_000,
  },
);

memory.clear();
const invalidRetry = structuredClone(retrySeed);
invalidRetry.identity.orderProjectionRetry = {
  routeHash: "not-a-route-hash",
  failedAtMs: NOW - 1,
};
assert.equal(
  saveState({ ...emptyState(), shipments: [invalidRetry] }, NOW)
    .shipments[0]?.identity.orderProjectionRetry,
  undefined,
);

memory.clear();
const projectedWithRetry = structuredClone(retrySeed);
projectedWithRetry.identity.projectedWaybill = "JD0256747737308";
assert.equal(
  saveState({ ...emptyState(), shipments: [projectedWithRetry] }, NOW)
    .shipments[0]?.identity.orderProjectionRetry,
  undefined,
);

// Removing a visible shipment also removes its matching invisible pending retry.
memory.clear();
const deletedWithPending = shipment({
  id: "deleted-with-pending",
  source: "interface5",
  manuallyAdded: true,
});
const deletionBase = saveState({
  ...emptyState(),
  shipments: [deletedWithPending],
  pendingQueries: [
    pending({
      id: "matching-pending",
      source: "interface5",
      waybill: deletedWithPending.timeline.waybill,
    }),
    pending({
      id: "duplicate-pending",
      source: "interface5",
      waybill: deletedWithPending.timeline.waybill,
    }),
    pending({ id: "other-waybill", source: "interface5" }),
  ],
}, NOW);
const deletionTarget = deletionBase.shipments[0]!;
const afterDelete = removeShipment(deletionTarget.identity.id, NOW + 1);
assert.deepEqual(
  new Set(afterDelete.pendingQueries.map((item) => item.waybill)),
  new Set(["WBOTHERWAYBILL"]),
);
const staleCandidate = {
  ...deletionBase,
  shipments: [{ ...deletionTarget, updatedAtMs: NOW + 2 }],
};
const staleCommit = commitRefreshState(
  deletionBase,
  staleCandidate,
  "interface5",
  NOW + 2,
);
assert.equal(staleCommit.applied, true);
assert.equal(staleCommit.state.shipments.length, 0);

memory.clear();
const automaticDeleteTarget = shipment({
  id: "automatic-delete",
  source: "interface5",
  manuallyAdded: false,
});
saveState({
  ...emptyState(),
  bindings: [{ source: "interface5", phone: phoneA, boundAtMs: NOW }],
  shipments: [automaticDeleteTarget],
}, NOW);
removeShipment(automaticDeleteTarget.identity.id, NOW + 1);
assert.equal(loadState(NOW + 1).shipments.length, 0);
upsertShipment({ ...automaticDeleteTarget, updatedAtMs: NOW + 2 }, NOW + 2);
assert.equal(
  loadState(NOW + 2).shipments.some(
    (item) => item.identity.id === automaticDeleteTarget.identity.id,
  ),
  true,
);

// Deleting a projected account order does not block its extracted carrier waybill.
memory.clear();
const projectedOrder = shipment({ id: "projected-order", source: "interface5" });
projectedOrder.identity.sourceId = "ORDER20260826001";
projectedOrder.identity.orderId = "ORDER20260826001";
projectedOrder.identity.projectedWaybill = "SF1234567890123";
projectedOrder.identity.accountOrder = true;
projectedOrder.timeline.waybill = "ORDER20260826001";
saveState({ ...emptyState(), shipments: [projectedOrder] }, NOW);
const deletedOrder = removeShipment(projectedOrder.identity.id, NOW + 1);
assert.equal(deletedOrder.shipments.length, 0);
const independentProjectedWaybill = shipment({
  id: "independent-projected-waybill",
  source: null,
  manuallyAdded: true,
});
independentProjectedWaybill.identity.sourceId = "SF1234567890123";
independentProjectedWaybill.timeline.waybill = "SF1234567890123";
upsertShipment(independentProjectedWaybill, NOW + 2);
assert.equal(
  loadState(NOW + 2).shipments.some(
    (item) => item.timeline.waybill === "SF1234567890123",
  ),
  true,
);

// 留存期到了只是不再展示：账号件这一行还留在本地，轨迹也留着。删了它，下一轮列表同步会把账号
// 仍在返回的这一票当新件重新导入，新行只有 feed 槽，详情页抓回来的整包轨迹全丢，界面成了
// 「已签收 · 暂无物流动态」，而空壳没有签收证据又永远不再过期（用户 2026-09-08 报：一个个点进去
// 把轨迹刷新出来，关掉重新打开又回来了）。
memory.clear();
const expiredSigned = shipment({
  id: "expired-signed",
  source: "interface5",
  semantic: "COMPLETED",
});
const signedAt = NOW - 15 * 24 * 60 * 60 * 1000;
expiredSigned.timeline.statusEventAtMs = signedAt;
expiredSigned.timeline.latestTimeText = "2026-08-11 14:00:00";
expiredSigned.timeline.tracks = [{
  ...expiredSigned.timeline.tracks[0],
  timeText: "2026-08-11 14:00:00",
  timeMs: signedAt,
}];
const expiredState = saveState(
  { ...emptyState(), shipments: [expiredSigned] },
  NOW,
);
assert.equal(
  expiredState.shipments.length,
  1,
  "an expired account row stays in local storage so the feed cannot re-import it",
);
assert.equal(
  timedTracks(expiredState.shipments[0]!.timeline.tracks).length,
  1,
  "and it keeps the timeline it already had",
);
assert.equal(
  visibleShipments(expiredState, NOW).length,
  0,
  "retention still hides it from the list",
);
// Retention follows the actual displayed date even when the stored completion time is older.
{
  const reminder = {
    ...expiredSigned,
    settledAtMs: expiredState.shipments[0]!.settledAtMs,
    identity: { ...expiredSigned.identity, id: "expired-with-reminder" },
    timeline: {
      ...expiredSigned.timeline,
      latestTimeText: "2026-08-25 14:00:00",
      latestDetail: "售后提醒",
      tracks: [{ timeText: "2026-08-25 14:00:00", timeMs: NOW - 86400000,
        detail: "售后提醒", statusCode: "", raw: { normalizedStatus: {
          version: 1, scope: "SHIPMENT", semantic: "COMPLETED", code: "SIGNED", text: "Signed",
          priority: 0, eventAtMs: NOW - 86400000, structured: true,
        } } }, ...expiredSigned.timeline.tracks],
    },
  };
  const saved = saveState({ ...emptyState(), shipments: [reminder] }, NOW);
  assert.equal(saved.shipments[0]!.settledAtMs, signedAt);
  assert.equal(visibleShipments(saved, NOW).length, 1);
  assert.equal(loadState(NOW).shipments[0]!.settledAtMs, signedAt);
  const untypedReminder = { ...reminder, timeline: { ...reminder.timeline,
    tracks: [{ ...reminder.timeline.tracks[0]!, raw: {} }, ...expiredSigned.timeline.tracks] } };
  const aligned = saveState({ ...emptyState(), shipments: [untypedReminder] }, NOW);
  assert.equal(aligned.shipments[0]!.timeline.latestTimeText, expiredSigned.timeline.latestTimeText,
    "the 10-08 rule rolls an unknown newer headline back to the signing donor");
  assert.equal(visibleShipments(aligned, NOW).length, 0,
    "retention still reads the aligned displayed date");
  assert.equal(aligned.shipments[0]!.settledAtMs, signedAt);
}
// Manual rows keep the same seven hidden days of signed history as account rows.
const expiredManual = shipment({
  id: "expired-manual",
  source: "interface5",
  semantic: "COMPLETED",
  manuallyAdded: true,
});
expiredManual.identity.createdAtMs = signedAt;
expiredManual.timeline.statusEventAtMs = signedAt;
expiredManual.timeline.latestTimeText = "2026-08-11 14:00:00";
expiredManual.timeline.tracks = [{
  ...expiredManual.timeline.tracks[0],
  timeText: "2026-08-11 14:00:00",
  timeMs: signedAt,
}];
assert.equal(
  saveState({ ...emptyState(), shipments: [expiredManual] }, NOW).shipments.length,
  1,
);

// 用户 2026-09-08 报：「一个个点进去把轨迹刷新出来，关掉重新打开又回来了」。整条链走一遍——列表
// 同步导入（feed 一条带时间的节点都没有）→ 详情页抓回 cn_h5 → 落库 → 重新读盘 → 下一轮列表同步。
// 详情抓回来的那一包必须一路留住。
memory.clear();
{
  const providerTime = (atMs: number) =>
    new Date(atMs + 8 * 60 * 60 * 1000).toISOString().replace("T", " ").slice(0, 19);
  const signedMs = NOW - 16 * 24 * 60 * 60 * 1000;
  const waybill = "SF1234567898077";
  const churnParcel = {
    source: "interface5",
    ownerId: waybill,
    waybill,
    orderId: "",
    accountOrder: false,
    courierCode: "SF",
    rawCourierCode: "SF",
    rawCompanyName: "顺丰速运",
    companyName: "顺丰速运",
    sourceProvider: "CaiNiao",
    sourceStateCode: "3",
    sourceStateText: "已签收",
    semantic: "COMPLETED",
    receiverPhone: "13800138000",
    senderPhone: "",
    // 签收之后账号 feed 只回结构化状态，一条带时间的节点都没有（设备日志 effectiveTrackCount=0）。
    latestTimeText: "",
    latestDetail: "",
    tracks: [],
    routeUrl: "https://page.cainiao.com/detail?opaque=churn",
    projectionUrl: "",
  } as unknown as AccountParcelDto;
  addBinding("interface5", "13800138000", NOW - 3 * 24 * 60 * 60 * 1000);
  let state = loadState(NOW);
  state = saveState({
    ...state,
    shipments: mergeAccountParcel(
      state, state.shipments, churnParcel, ["13800138000"], "interface5", NOW, new Map(),
    ),
  }, NOW);
  const imported = state.shipments.find((item) => item.identity.sourceId === waybill)!;
  assert.ok(imported, "the account row must import even with a track-less feed");

  const cainiaoTracks = [0, 2, 20, 40].map((hoursBack, index) => ({
    timeText: providerTime(signedMs - hoursBack * 60 * 60 * 1000),
    timeMs: signedMs - hoursBack * 60 * 60 * 1000,
    detail: index === 0 ? "您的快件已签收，感谢使用顺丰速运" : `节点 ${index}`,
    statusCode: "",
    raw: {},
  }));
  const cainiaoPackage = {
    provider: "cn_h5",
    waybill,
    courierCode: "SF",
    companyName: "顺丰速运",
    semantic: "COMPLETED" as StatusSemantic,
    statusEventAtMs: signedMs,
    latestTimeText: cainiaoTracks[0].timeText,
    latestDetail: cainiaoTracks[0].detail,
    tracks: cainiaoTracks,
    successAtMs: NOW,
    complete: true,
  };
  state = saveState({
    ...state,
    shipments: [{
      ...imported,
      manualTimelines: [...(imported.manualTimelines || []), cainiaoPackage],
      updatedAtMs: NOW,
    }],
  }, NOW);

  const reopened = loadState(NOW);
  const reopenedRow = reopened.shipments.find((item) => item.identity.sourceId === waybill);
  assert.equal(
    timedTracks(reopenedRow?.manualTimelines?.[0]?.tracks || []).length,
    4,
    "the detail package survives the restart that follows the refresh",
  );
  const synced = saveState({
    ...reopened,
    shipments: mergeAccountParcel(
      reopened, reopened.shipments, churnParcel, ["13800138000"], "interface5", NOW, new Map(),
    ),
  }, NOW);
  const syncedRow = synced.shipments.find((item) => item.identity.sourceId === waybill);
  assert.equal(
    timedTracks(syncedRow?.manualTimelines?.[0]?.tracks || []).length,
    4,
    "and the next account sync must not replace it with an empty shell",
  );
  assert.equal(
    timedTracks(syncedRow!.timeline.tracks).length,
    4,
    "so the list row keeps its headline instead of 暂无物流动态",
  );
  assert.equal(visibleShipments(synced, NOW).length, 0,
    "the sixteen-day-old displayed date is hidden while the recovered history remains cached");
}

// A pending promotion cannot commit after the user removed its causal queue row.
memory.clear();
const queued = pending({
  id: "pending-promotion",
  source: "interface5",
  waybill: "WBQUEUED123",
});
const promotionBase = saveState(
  { ...emptyState(), pendingQueries: [queued] },
  NOW,
);
const promoted = shipment({
  id: "promoted-manual",
  source: "interface5",
  manuallyAdded: true,
});
promoted.timeline.waybill = queued.waybill;
promoted.identity.sourceId = queued.waybill;
const promotionCandidate = {
  ...promotionBase,
  pendingQueries: [],
  shipments: [promoted],
};
removePendingQuery(promotionBase.pendingQueries[0]!.id, NOW + 1);
const promotionRace = commitRefreshState(
  promotionBase,
  promotionCandidate,
  "interface5",
  NOW + 2,
).state;
assert.equal(promotionRace.shipments.length, 0);

// An untimed preview must durably enqueue its retry before the caller opens another screen.
memory.clear();
const previewShipment = shipment({
  id: "interface5:manual:WBUNTIMED123",
  source: "interface5",
  manuallyAdded: true,
});
previewShipment.timeline.tracks = [{
  timeText: "",
  timeMs: null,
  detail: "订单已创建",
  statusCode: "",
  raw: {},
}];
previewShipment.timeline.statusEventAtMs = null;
const previewPending = pending({
  id: "interface5:WBUNTIMED123",
  source: "interface5",
  waybill: "WBUNTIMED123",
  createdAtMs: Date.now() - 1,
});
previewShipment.identity.createdAtMs = previewPending.createdAtMs;
previewShipment.timeline.waybill = previewPending.waybill;
previewShipment.identity.sourceId = previewPending.waybill;
const preview = {
  ...prepareManualPreview({
    shipment: previewShipment,
    pending: previewPending,
    routeUrl: "",
  }),
  commitBase: { shipment: null, pending: null },
};
assert.equal(preview.hasTimedResult, false);
assert.equal(
  loadState().pendingQueries.some((item) => item.id === previewPending.id),
  false,
  "preparing a preview must not mutate durable pending state",
);
const manualPreviewNow = Date.now();
const committedUntimedPreview = commitManualShipmentPreview(
  preview,
  manualPreviewNow,
);
assert.equal(
  committedUntimedPreview.shipments.some(
    (item) => item.identity.id === previewShipment.identity.id,
  ),
  false,
  "an untimed manual preview must remain outside the shipment collection",
);
assert.equal(
  committedUntimedPreview.pendingQueries.some(
    (item) => item.id === previewPending.id,
  ),
  true,
  "the committed pending query owns polling until a timed timeline is available",
);
assert.equal(
  visibleShipments(committedUntimedPreview, manualPreviewNow).some(
    (item) => item.identity.id === previewShipment.identity.id,
  ),
  false,
  "an untimed manual preview must not enter the delivery list",
);

// A timed Picker fragment is useful as a detail-only preview, but the first
// manual owner cannot exist until the remaining primary/fallback round settles.
memory.clear();
const partialPickerTimeline = {
  ...previewShipment.timeline,
  provider: "route",
  complete: false,
  semantic: "TRANSIT" as const,
  statusEventAtMs: manualPreviewNow,
  latestTimeText: "2026-09-01 13:00:00",
  latestDetail: "快件运输中",
  tracks: [{
    timeText: "2026-09-01 13:00:00",
    timeMs: manualPreviewNow,
    detail: "快件运输中",
    statusCode: "TRANSIT",
    raw: { status: "TRANSIT" },
  }],
  successAtMs: manualPreviewNow,
};
const partialPickerShipment: Shipment = {
  ...previewShipment,
  timeline: partialPickerTimeline,
  manualTimelines: [partialPickerTimeline],
  updatedAtMs: manualPreviewNow,
};
const partialPickerPending = {
  ...previewPending,
  id: "interface5:WBPICKERPARTIAL123",
  waybill: "WBPICKERPARTIAL123",
  createdAtMs: manualPreviewNow,
  lastAttemptAtMs: manualPreviewNow,
};
partialPickerShipment.identity.id = "interface5:manual:WBPICKERPARTIAL123";
partialPickerShipment.identity.sourceId = partialPickerPending.waybill;
partialPickerShipment.identity.createdAtMs = manualPreviewNow;
partialPickerShipment.timeline.waybill = partialPickerPending.waybill;
const committedPartialPicker = commitManualShipmentPreview({
  commitBase: { shipment: null, pending: null },
  shipment: partialPickerShipment,
  pending: partialPickerPending,
  routeUrl: "",
  hasTimedResult: true,
  roundComplete: false,
}, manualPreviewNow);
assert.equal(
  committedPartialPicker.shipments.length,
  0,
  "a partial Picker preview must not create the first manual owner",
);
assert.equal(
  committedPartialPicker.pendingQueries[0]?.id,
  partialPickerPending.id,
  "the exact pending generation must own continuation of the unfinished round",
);
assert.equal(visibleShipments(committedPartialPicker, manualPreviewNow).length, 0);
assert.equal(loadWidgetSnapshot(manualPreviewNow)?.rows.length, 0);
assert.equal(
  JSON.stringify(committedPartialPicker).includes("快件运输中"),
  false,
  "the Picker payload must remain only in the current detail preview, not pending/business state",
);

function manualProviderShipment(
  provider: string,
  complete: boolean,
  eventAtMs: number,
  detail: string,
): Shipment {
  const timeline = {
    ...partialPickerTimeline,
    provider,
    courierCode: provider === "kuaidi100_h5" ? "ZTO" : "TEST",
    companyName: provider === "kuaidi100_h5" ? "中通快递" : "Carrier",
    complete,
    statusEventAtMs: eventAtMs,
    latestTimeText: "2026-09-01 14:30:00",
    latestDetail: detail,
    tracks: [{
      timeText: "2026-09-01 14:30:00",
      timeMs: eventAtMs,
      detail,
      statusCode: "TRANSIT",
      raw: provider === "kuaidi100_h5"
        ? { _pipiKuaidi100Com: "zhongtong" }
        : {},
    }],
    successAtMs: eventAtMs,
  };
  return {
    ...partialPickerShipment,
    timeline,
    manualTimelines: [timeline],
    updatedAtMs: eventAtMs,
  };
}

let motoStarted = false;
let kuaidi100StartedAfterMoto = false;
let kdniaoCalls = 0;
const revisionBeforeContinuation = committedPartialPicker.revision;
const continuedPartialPicker = await continueManualShipmentPreview({
  shipment: partialPickerShipment,
  pending: partialPickerPending,
  routeUrl: "",
  hasTimedResult: true,
  roundComplete: false,
}, {
  dependencies: {
    now: () => manualPreviewNow + 10,
    queryMoto: async () => {
      motoStarted = true;
      return manualProviderShipment(
        "local",
        false,
        manualPreviewNow + 1,
        "Moto 运输中",
      );
    },
    queryKuaidi100: async () => {
      kuaidi100StartedAfterMoto = motoStarted;
      return manualProviderShipment(
        "kuaidi100_h5",
        true,
        manualPreviewNow + 3,
        "K100 运输中",
      );
    },
    queryKdniao: async () => {
      kdniaoCalls++;
      return manualProviderShipment(
        "fallback",
        true,
        manualPreviewNow + 2,
        "快递鸟运输中",
      );
    },
  },
});
assert.equal(kuaidi100StartedAfterMoto, true);
assert.equal(kdniaoCalls, 1, "KDNiao runs when accumulated primary packages lack start evidence");
assert.equal(continuedPartialPicker.state.pendingQueries.length, 0);
assert.equal(continuedPartialPicker.state.shipments.length, 1);
assert.equal(
  continuedPartialPicker.state.revision,
  revisionBeforeContinuation + 1,
  "the owner and every provider sidecar must enter state in one transaction",
);
assert.deepEqual(
  continuedPartialPicker.shipment.manualTimelines?.map(
    (timeline) => timeline.provider,
  ).sort(),
  ["k100_h5", "kdniao", "v4_query", "v6_query"],
);
// 四个包都是「一条、无揽收」的摘要：完整判据与有效节点数并列，才轮到自报 complete 当
// tiebreak；免费的 K100 又排在付费的快递鸟之前。
assert.equal(
  selectShipmentDetailTimeline(continuedPartialPicker.shipment).provider,
  "k100_h5",
);

// A newer submit reuses the canonical pending id but owns a distinct
// generation. The older network round must not recreate or replace its row.
memory.clear();
commitManualShipmentPreview({
  commitBase: { shipment: null, pending: null },
  shipment: partialPickerShipment,
  pending: partialPickerPending,
  routeUrl: "",
  hasTimedResult: true,
  roundComplete: false,
}, manualPreviewNow);
const replacementPending = {
  ...partialPickerPending,
  createdAtMs: partialPickerPending.createdAtMs + 1,
  lastAttemptAtMs: partialPickerPending.lastAttemptAtMs + 1,
  attempts: partialPickerPending.attempts + 1,
};
commitManualShipmentPreview({
  commitBase: { shipment: null, pending: loadState(manualPreviewNow).pendingQueries[0] },
  shipment: {
    ...partialPickerShipment,
    identity: {
      ...partialPickerShipment.identity,
      createdAtMs: replacementPending.createdAtMs,
    },
  },
  pending: replacementPending,
  routeUrl: "",
  hasTimedResult: true,
  roundComplete: false,
}, manualPreviewNow + 1);
await assert.rejects(
  continueManualShipmentPreview({
    shipment: partialPickerShipment,
    pending: partialPickerPending,
    routeUrl: "",
    hasTimedResult: true,
    roundComplete: false,
  }, {
    dependencies: {
      now: () => manualPreviewNow + 2,
      queryMoto: async () => manualProviderShipment(
        "local",
        false,
        manualPreviewNow + 2,
        "过期 Moto",
      ),
      queryKuaidi100: async () => null,
      queryKdniao: async () => null,
    },
  }),
  /已被移除或更新/,
);
const afterStaleContinuation = loadState(manualPreviewNow + 2);
assert.equal(afterStaleContinuation.shipments.length, 0);
assert.equal(
  afterStaleContinuation.pendingQueries[0]?.createdAtMs,
  replacementPending.createdAtMs,
);

memory.clear();
commitManualShipmentPreview(preview, manualPreviewNow);
const fallbackTimeline = {
  ...previewShipment.timeline,
  provider: "fallback",
  complete: true,
  semantic: "TRANSIT" as const,
  statusEventAtMs: manualPreviewNow,
  latestTimeText: "2026-09-01 14:00:00",
  latestDetail: "快件运输中",
  tracks: [{
    timeText: "2026-09-01 14:00:00",
    timeMs: manualPreviewNow,
    detail: "快件运输中",
    statusCode: "2",
    raw: {},
  }],
  successAtMs: manualPreviewNow,
};
const fallbackShipment: Shipment = {
  ...previewShipment,
  timeline: fallbackTimeline,
  manualTimelines: [fallbackTimeline],
  updatedAtMs: manualPreviewNow,
};
const promotedManualPreviewState = commitManualShipmentPreview({
  commitBase: { shipment: null, pending: loadState(manualPreviewNow).pendingQueries[0] },
  shipment: applyManualShipment(
    previewShipment,
    fallbackShipment,
    manualPreviewNow,
  ),
  pending: previewPending,
  routeUrl: "",
  hasTimedResult: true,
}, manualPreviewNow);
assert.equal(promotedManualPreviewState.pendingQueries.length, 0);
assert.equal(
  visibleShipments(promotedManualPreviewState, manualPreviewNow).length,
  1,
);
assert.equal(
  visibleShipments(
    promotedManualPreviewState,
    manualPreviewNow,
  )[0]?.timeline.tracks.length,
  1,
);
assert.equal(
  shipmentPresentationStatus(
    visibleShipments(promotedManualPreviewState, manualPreviewNow)[0]!,
  ).semantic,
  "TRANSIT",
  "a promoted manual timeline must retain its track-derived status",
);
assert.throws(
  () => commitManualShipmentPreview(preview, manualPreviewNow + 1),
  /已被移除或更新/,
  "a stale empty preview must not replace the newer owner",
);
const retainedAfterEmptyPreview = loadState(manualPreviewNow + 1);
assert.equal(retainedAfterEmptyPreview.pendingQueries.length, 0);
assert.equal(
  visibleShipments(retainedAfterEmptyPreview, manualPreviewNow + 1)[0]
    ?.timeline.tracks.length,
  1,
  "a later empty Picker result must not replace a promoted manual timeline",
);

memory.clear();
const expiredHiddenPreview = saveState({
  ...emptyState(),
  pendingQueries: [previewPending],
  shipments: [previewShipment],
}, manualPreviewNow + PENDING_TTL_MS);
assert.equal(expiredHiddenPreview.pendingQueries.length, 0);
assert.equal(expiredHiddenPreview.shipments.length, 0);

// A freshly queried, already-old signed shipment stays available to its detail
// refresh without reappearing in Home, until day 21 of its terminal lifecycle.
memory.clear();
const oldSignedPreview = shipment({
  id: "interface5:manual:WBOLDSIGNED123",
  source: "interface5",
  manuallyAdded: true,
  semantic: "COMPLETED",
});
const oldSignedEventAtMs = Math.floor(manualPreviewNow / 1000) * 1000 - 15 * 24 * 60 * 60 * 1000;
const oldSignedTimeText = new Date(oldSignedEventAtMs + 8 * 60 * 60 * 1000)
  .toISOString().slice(0, 19).replace("T", " ");
oldSignedPreview.identity.createdAtMs = manualPreviewNow;
oldSignedPreview.timeline.statusEventAtMs = oldSignedEventAtMs;
oldSignedPreview.timeline.latestTimeText = oldSignedTimeText;
oldSignedPreview.timeline.latestDetail = "快件已签收";
oldSignedPreview.timeline.tracks = [{
  timeText: oldSignedTimeText,
  timeMs: oldSignedEventAtMs,
  detail: "快件已签收",
  statusCode: "3",
  raw: {},
}];
oldSignedPreview.manualTimelines = [oldSignedPreview.timeline];
const retainedOldSignedPreview = saveState({
  ...emptyState(),
  shipments: [oldSignedPreview],
}, manualPreviewNow);
assert.equal(retainedOldSignedPreview.shipments.length, 1);
assert.equal(visibleShipments(retainedOldSignedPreview, manualPreviewNow).length, 0);
const expiredOldSignedPreview = saveState(
  retainedOldSignedPreview,
  manualPreviewNow + PENDING_TTL_MS,
);
assert.equal(expiredOldSignedPreview.shipments.length, 1);
assert.equal(loadState(oldSignedEventAtMs + 21 * 24 * 60 * 60 * 1000).shipments.length, 0);

// A brand-new Home query may have no source-owned carrier code. An exact built-in
// recognition result dispatches the Picker preview adapter and remains available
// to the durable retry if that provider is temporarily unavailable.
memory.clear();
const unavailableRoutes: string[] = [];
const pendingOnlyPreview = await queryManualShipmentPreview({
  waybill: "PENDINGONLY123456",
  presentation: {
    courierCode: "YTO",
    companyName: "圆通速递",
    requiresPhoneTail: false,
  },
}, {
  post: async (route, payload) => {
    unavailableRoutes.push(route);
    assert.equal(typeof payload, "object");
    throw new Error("route unavailable");
  },
});
assert.equal(pendingOnlyPreview.shipment?.identity.manuallyAdded, true);
assert.equal(pendingOnlyPreview.shipment?.timeline.provider, "pending");
assert.equal(pendingOnlyPreview.shipment?.timeline.tracks.length, 0);
assert.equal(pendingOnlyPreview.pending?.courierCode, "YTO");
assert.equal(pendingOnlyPreview.pending?.companyName, "圆通速递");
assert.equal(pendingOnlyPreview.pending?.rawCourierCode, "YTO");
assert.equal(pendingOnlyPreview.roundComplete, false);
assert.equal(pendingOnlyPreview.pending?.awaitingRoundCompletion, true);
assert.deepEqual(new Set(unavailableRoutes), new Set([
  "/api/express/timeline/source",
]));
const pendingOnlyState = commitManualShipmentPreview(pendingOnlyPreview);
assert.equal(pendingOnlyState.shipments.length, 0);
assert.equal(visibleShipments(pendingOnlyState).length, 0);
assert.equal(pendingOnlyState.pendingQueries.length, 1);
assert.equal(pendingOnlyState.pendingQueries[0]?.rawCourierCode, "YTO");
assert.equal(
  pendingOnlyState.pendingQueries[0]?.awaitingRoundCompletion,
  true,
  "a foreground restart must resume an unfinished first round without waiting for retry cooldown",
);

memory.clear();
const recognitionFailurePreview = await queryManualShipmentPreview({
  waybill: "RECOGNITIONFAILED123",
  presentation: null,
}, {
  post: async () => {
    throw new Error("route unavailable");
  },
});
assert.equal(recognitionFailurePreview.shipment?.timeline.provider, "pending");
assert.equal(recognitionFailurePreview.pending?.courierCode, "");
assert.equal(recognitionFailurePreview.pending?.companyName, "");
assert.equal(
  commitManualShipmentPreview(recognitionFailurePreview).pendingQueries.length,
  1,
  "display recognition failure must still create a durable pending retry",
);
// Pending entries expire after 24 hours or when timestamped ahead.
memory.clear();
const pendingState: AppState = {
  ...emptyState(),
  pendingQueries: [
    pending({ id: "fresh" }),
    pending({ id: "attempt47", attempts: 47 }),
    pending({ id: "attempt48", attempts: 48 }),
    pending({ id: "expired", createdAtMs: NOW - PENDING_TTL_MS }),
    pending({ id: "future", createdAtMs: NOW + 1 }),
  ],
};
const pruned = saveState(pendingState, NOW);
assert.deepEqual(
  new Set(pruned.pendingQueries.map((item) => item.id)),
  new Set([
    "interface5:WBFRESH",
    "interface5:WBATTEMPT47",
    "interface5:WBATTEMPT48",
  ]),
);

// A widget execution must re-evaluate lifecycle retention instead of trusting an old snapshot.
memory.clear();
saveState({
  ...emptyState(),
  shipments: [shipment({
    id: "signed-widget",
    source: "interface5",
    semantic: "COMPLETED",
  })],
}, NOW);
assert.equal(loadWidgetSnapshot(NOW).rows.length, 1);
assert.equal(
  loadWidgetSnapshot(NOW + 14 * 24 * 60 * 60 * 1000).rows.length,
  0,
);

// A stale detail response may update only its target shipment. Source selection and a binding
// completed while the request was in flight must remain authoritative.
memory.clear();
const detailSeed = shipment({
  id: "detail-race",
  source: null,
  manuallyAdded: true,
});
const detailBase = saveState({
  ...emptyState(),
  shipments: [detailSeed],
}, NOW);
const detailOriginal = detailBase.shipments[0]!;
addBinding("interface5", phoneA, NOW + 2);
const detailIncomingTimeline: Shipment["timeline"] = {
  ...detailOriginal.timeline,
  semantic: "DELIVERY" as const,
  latestDetail: "DELIVERY",
  successAtMs: NOW + 3,
};
const detailIncoming: Shipment = {
  ...detailOriginal,
  timeline: detailIncomingTimeline,
  manualTimelines: [detailIncomingTimeline],
  updatedAtMs: NOW + 3,
};
const detailCommit = commitTargetShipmentRefresh(
  detailBase,
  detailIncoming,
  NOW + 3,
);
assert.equal(detailCommit.applied, true);
assert.equal(detailCommit.state.activeSource, "interface5");
assert.equal(
  detailCommit.state.bindings.some(
    (binding) => binding.source === "interface5" && binding.phone === phoneA,
  ),
  true,
);
assert.equal(
  detailCommit.state.shipments[0]?.timeline.semantic,
  "DELIVERY",
);

// A manual refresh attempt is durable before its network result exists, so a failed request is
// still throttled across subsequent script runtimes.
memory.clear();
const attemptBase = saveState({
  ...emptyState(),
  shipments: [detailOriginal],
}, NOW);
const attemptCommit = commitTargetShipmentRefresh(
  attemptBase,
  {
    ...attemptBase.shipments[0]!,
    cainiaoH5FallbackActivatedAtMs: NOW + 1,
    manualRefreshAttemptAtMs: NOW + 1,
    manualRefreshLease: {
      attemptId: "manual-failed-attempt",
      startedAtMs: NOW + 1,
      expiresAtMs: NOW + 10_001,
    },
  },
  NOW + 1,
);
assert.equal(attemptCommit.applied, true);
assert.equal(
  loadState(NOW + 2).shipments[0]?.cainiaoH5FallbackActivatedAtMs,
  NOW + 1,
);
assert.equal(
  loadState(NOW + 2).shipments[0]?.manualRefreshAttemptAtMs,
  NOW + 1,
);
assert.equal(
  loadState(NOW + 2).shipments[0]?.manualRefreshLease?.attemptId,
  "manual-failed-attempt",
);
const competingAttempt = commitTargetShipmentRefresh(
  attemptBase,
  {
    ...attemptBase.shipments[0]!,
    manualRefreshAttemptAtMs: NOW + 2,
    manualRefreshLease: {
      attemptId: "manual-competing-attempt",
      startedAtMs: NOW + 2,
      expiresAtMs: NOW + 10_002,
    },
  },
  NOW + 2,
);
assert.equal(competingAttempt.applied, false);
assert.equal(
  competingAttempt.state.shipments[0]?.manualRefreshLease?.attemptId,
  "manual-failed-attempt",
);
const failedAttempt = loadState(NOW + 2).shipments[0]!;
const releaseCommit = commitTargetShipmentRefresh(
  attemptCommit.state,
  releaseManualRefreshLease(failedAttempt, "manual-failed-attempt"),
  NOW + 3,
);
assert.equal(releaseCommit.applied, true);
const releasedFailedAttempt = loadState(NOW + 4).shipments[0]!;
assert.equal(releasedFailedAttempt.manualRefreshLease, undefined);
assert.equal(releasedFailedAttempt.manualRefreshAttemptAtMs, NOW + 1);
assert.equal(
  shouldScheduleManualRefresh(releasedFailedAttempt, NOW + 30_000),
  false,
);
assert.equal(
  shouldScheduleManualRefresh(releasedFailedAttempt, NOW + 30_001),
  true,
);

// A stale detail response cannot revive a removed shipment or overwrite a newer same-row update,
// even if the newer row accidentally reuses the same millisecond timestamp.
memory.clear();
const deletedBase = saveState({
  ...emptyState(),
  shipments: [detailOriginal],
}, NOW);
removeShipment(detailOriginal.identity.id, NOW + 1);
const deletedCommit = commitTargetShipmentRefresh(
  deletedBase,
  detailIncoming,
  NOW + 2,
);
assert.equal(deletedCommit.applied, false);
assert.equal(deletedCommit.state.shipments.length, 0);

memory.clear();
const changedBase = saveState({
  ...emptyState(),
  shipments: [detailOriginal],
}, NOW);
const concurrent = {
  ...detailOriginal,
  timeline: { ...detailOriginal.timeline, latestDetail: "NEWER" },
  updatedAtMs: detailOriginal.updatedAtMs,
};
upsertShipment(concurrent, NOW + 1);
const changedCommit = commitTargetShipmentRefresh(
  changedBase,
  detailIncoming,
  NOW + 2,
);
assert.equal(changedCommit.applied, false);
assert.equal(changedCommit.state.shipments[0]?.timeline.latestDetail, "NEWER");

// A user-forced completion is durable, stops refreshes, survives later source updates, and does
// not fabricate or rewrite provider timeline nodes.
memory.clear();
const forcedSeed = shipment({
  id: "force-complete",
  source: "interface5",
  semantic: "TRANSIT",
});
const forcedTracks = structuredClone(forcedSeed.timeline.tracks);
const forceBase = saveState({
  ...emptyState(),
  shipments: [forcedSeed],
}, NOW);
const forced = forceCompleteShipment(forcedSeed.identity.id, NOW + 1);
assert.equal(forced.shipments[0]?.forcedCompletedAtMs, NOW + 1);
assert.equal(forced.shipments[0]?.timeline.semantic, "COMPLETED");
assert.equal(forced.shipments[0]?.timeline.statusEventAtMs, NOW + 1);
assert.deepEqual(forced.shipments[0]?.timeline.tracks, forcedTracks);
assert.equal(shouldRefreshShipment(forced.shipments[0]!, NOW + 2), false);
const repeatedForce = forceCompleteShipment(forcedSeed.identity.id, NOW + 2);
assert.equal(repeatedForce.revision, forced.revision);

const sourceUpdate = {
  ...forceBase.shipments[0]!,
  timeline: {
    ...forceBase.shipments[0]!.timeline,
    provider: "interface5",
    semantic: "DELIVERY" as const,
    latestDetail: "正在派送",
    successAtMs: NOW + 3,
  },
  sourceTimeline: {
    ...forceBase.shipments[0]!.timeline,
    provider: "interface5",
    semantic: "DELIVERY" as const,
    latestDetail: "正在派送",
    successAtMs: NOW + 3,
  },
  updatedAtMs: NOW + 3,
};
const afterSourceUpdate = upsertShipment(sourceUpdate, NOW + 3);
assert.equal(afterSourceUpdate.shipments[0]?.forcedCompletedAtMs, NOW + 1);
assert.equal(afterSourceUpdate.shipments[0]?.timeline.semantic, "COMPLETED");
assert.equal(afterSourceUpdate.shipments[0]?.timeline.latestDetail, "正在派送");

// Publishing a route pointer rebases onto the latest user state instead of restoring the stale
// source and binding snapshot captured before the Keychain transaction.
memory.clear();
const routeBase = saveState({
  ...emptyState(),
  shipments: [{
    ...detailOriginal,
    identity: { ...detailOriginal.identity, sourceProvider: "CaiNiao" },
  }],
}, NOW);
addBinding("interface5", phoneA, NOW + 2);
const routeCandidate = {
  ...routeBase,
  shipments: routeBase.shipments.map((item) => ({
    ...item,
    route: { kind: "cainiao" as const, source: "interface5" as const },
  })),
};
const routeCommit = commitRoutePointers(
  routeBase,
  routeCandidate,
  [{ owner: "shipment", targetId: detailOriginal.identity.id }],
  NOW + 3,
);
assert.equal(routeCommit.activeSource, "interface5");
assert.equal(routeCommit.bindings.length, 1);
assert.deepEqual(routeCommit.shipments[0]?.route, {
  kind: "cainiao",
  source: "interface5",
});

// The route sidecar must survive the old-state reads required to publish its pointer.
memory.clear();
const routeTransactionBase = saveState({
  ...emptyState(),
  shipments: [{
    ...detailOriginal,
    identity: { ...detailOriginal.identity, sourceProvider: "CaiNiao" },
  }],
}, NOW);
const routeTransactionCandidate = {
  ...routeTransactionBase,
  shipments: routeTransactionBase.shipments.map((item) => ({
    ...item,
    route: { kind: "cainiao" as const, source: "interface5" as const },
  })),
};
const routeTransactionCommit = commitShipmentRouteMutations(
  [{
    key: `shipment:${detailOriginal.identity.id}`,
    kind: "save",
    targetId: detailOriginal.identity.id,
    source: "interface5",
    url: "https://page.cainiao.com/detail?mailNo=TRANSACTION",
  }],
  (publications) => commitRoutePointers(
    routeTransactionBase,
    routeTransactionCandidate,
    publications.map((publication) => ({
      owner: "shipment" as const,
      targetId: publication.targetId,
    })),
    NOW + 1,
  ),
  NOW + 1,
);
assert.deepEqual(routeTransactionCommit?.shipments[0]?.route, {
  kind: "cainiao",
  source: "interface5",
});
assert.equal(
  loadShipmentRoute(detailOriginal.identity.id, "interface5", NOW + 1),
  "https://page.cainiao.com/detail?mailNo=TRANSACTION",
);

// Refreshing an existing route changes its sidecar without rewriting an unchanged state pointer.
assert.ok(routeTransactionCommit);
const repeatedRouteCommit = commitShipmentRouteMutations(
  [{
    key: `shipment:${detailOriginal.identity.id}`,
    kind: "save",
    targetId: detailOriginal.identity.id,
    source: "interface5",
    url: "https://page.cainiao.com/detail?mailNo=TRANSACTION-REFRESHED",
  }],
  (publications) => commitRoutePointers(
    routeTransactionCommit,
    routeTransactionCommit,
    publications.map((publication) => ({
      owner: "shipment" as const,
      targetId: publication.targetId,
    })),
    NOW + 2,
  ),
  NOW + 2,
);
assert.equal(repeatedRouteCommit?.revision, routeTransactionCommit.revision,
  "an unchanged route pointer must not create a durable state revision");
assert.equal(loadState(NOW + 2).revision, routeTransactionCommit.revision);
assert.equal(
  loadShipmentRoute(detailOriginal.identity.id, "interface5", NOW + 2),
  "https://page.cainiao.com/detail?mailNo=TRANSACTION-REFRESHED",
);

upsertShipment(
  {
    ...routeCommit.shipments[0]!,
    timeline: { ...routeCommit.shipments[0]!.timeline, latestDetail: "CHANGED" },
  },
  NOW + 4,
);
assert.throws(
  () => commitRoutePointers(
    routeTransactionCommit,
    routeTransactionCommit,
    [{ owner: "shipment", targetId: detailOriginal.identity.id }],
    NOW + 5,
  ),
  /快递状态已更新/,
  "an unchanged pointer must still reject a stale target version",
);
assert.throws(
  () => commitRoutePointers(
    routeCommit,
    {
      ...routeCommit,
      shipments: routeCommit.shipments.map((item) => ({
        ...item,
        route: null,
      })),
    },
    [{ owner: "shipment", targetId: detailOriginal.identity.id }],
    NOW + 5,
  ),
  /快递状态已更新/,
);

// A provider transition first removes the durable pointer, then prunes its encrypted route.
memory.clear();
const providerRouteSeed = shipment({ id: "provider-route", source: "interface5" });
providerRouteSeed.identity.sourceProvider = "CaiNiao";
providerRouteSeed.route = { kind: "cainiao", source: "interface5" };
assert.equal(
  saveShipmentRoute(
    providerRouteSeed.identity.id,
    "interface5",
    "https://page.cainiao.com/detail?mailNo=TEST",
    NOW,
  ),
  true,
);
saveState({ ...emptyState(), shipments: [providerRouteSeed] }, NOW);
assert.notEqual(
  loadShipmentRoute(providerRouteSeed.identity.id, "interface5", NOW),
  "",
);
const afterProviderTransition = upsertShipment({
  ...providerRouteSeed,
  identity: { ...providerRouteSeed.identity, sourceProvider: "ShunFeng" },
  timeline: { ...providerRouteSeed.timeline, provider: "interface5" },
  sourceTimeline: { ...providerRouteSeed.timeline, provider: "interface5" },
  updatedAtMs: NOW + 1,
}, NOW + 1);
assert.equal(afterProviderTransition.shipments[0]?.route, null);
assert.equal(
  loadShipmentRoute(providerRouteSeed.identity.id, "interface5", NOW + 1),
  "",
);

// Automatic K100 caches created before response-carrier validation must not
// survive state normalization or replace the Xiaomi account timeline.
memory.clear();
const legacyK100Seed = shipment({ id: "legacy-k100", source: "interface5" });
legacyK100Seed.identity.sourceProvider = "JingDong";
legacyK100Seed.identity.accountOrder = true;
legacyK100Seed.identity.projectedWaybill = "JDLEGACY123456";
legacyK100Seed.sourceTimeline = {
  ...legacyK100Seed.timeline,
  provider: "interface5",
  waybill: "JDLEGACY123456",
  courierCode: "JD",
  companyName: "京东快递",
};
const legacyK100Timeline = {
  ...legacyK100Seed.timeline,
  provider: "kuaidi100_h5",
  waybill: "JDLEGACY123456",
  courierCode: "JD",
  companyName: "京东快递",
};
legacyK100Seed.timeline = legacyK100Timeline;
legacyK100Seed.manualTimelines = [legacyK100Timeline];
saveState({ ...emptyState(), shipments: [legacyK100Seed] }, NOW);
const normalizedLegacyK100 = loadState(NOW).shipments[0]!;
assert.equal(normalizedLegacyK100.timeline.provider, "interface5");
assert.equal(normalizedLegacyK100.manualTimelines?.length, 0);

// Historical Meizu provider errors are removed during every state load while
// legitimate sibling events remain available in the same provider package.
memory.clear();
const legacyMeizuSeed = shipment({ id: "legacy-meizu-error", source: "interface5" });
const legacyMeizuTimeline = {
  ...legacyMeizuSeed.timeline,
  provider: "route",
  complete: true,
  structuredStatus: true,
  semantic: "COMPLETED" as const,
  statusEventAtMs: NOW - 1_000,
  tracks: [
    {
      timeText: "2026-09-02 10:45:00",
      timeMs: NOW - 2_000,
      detail: "验证码错误，请重试",
      statusCode: "SIGN",
      raw: { _pipiStatusSource: "meizu" },
    },
    {
      timeText: "2026-09-02 10:46:00",
      timeMs: NOW - 1_000,
      detail: "快件运输中",
      statusCode: "TRANSIT",
      raw: { _pipiStatusSource: "meizu" },
    },
  ],
  latestTimeText: "2026-09-02 10:46:00",
  latestDetail: "快件运输中",
};
legacyMeizuSeed.manualTimelines = [legacyMeizuTimeline];
memory.set(STATE_KEY, storedState({
  ...emptyState(),
  revision: 7,
  updatedAtMs: NOW - 1,
  shipments: [legacyMeizuSeed],
}, 2));
const healedMeizu = loadState(NOW).shipments[0]!;
const healedMeizuTimeline = healedMeizu.manualTimelines?.find(
  (timeline) => timeline.provider === "v6_query",
)!;
assert.deepEqual(
  healedMeizuTimeline.tracks.map((track) => track.detail),
  ["快件运输中"],
);
assert.equal(healedMeizuTimeline.complete, false);
assert.equal(healedMeizuTimeline.structuredStatus, false);
assert.equal(healedMeizuTimeline.semantic, "UNKNOWN");
assert.equal(healedMeizuTimeline.statusEventAtMs, null);
const healedMeizuAgain = loadState(NOW).shipments[0]!.manualTimelines?.find(
  (timeline) => timeline.provider === "v6_query",
)!;
assert.deepEqual(
  healedMeizuAgain.tracks.map((track) => track.detail),
  ["快件运输中"],
);
assert.equal(healedMeizuAgain.semantic, "UNKNOWN");
assert.equal(healedMeizuAgain.statusEventAtMs, null);

// Refresh metadata alone must not create a new durable revision. A real
// timeline change still commits normally.
memory.clear();
const deltaSeedShipment = shipment({ id: "delta-aware", source: "interface5" });
const deltaBase = saveState({
  ...emptyState(),
  shipments: [deltaSeedShipment],
}, NOW);
const volatileOnly = structuredClone(deltaBase.shipments[0]);
volatileOnly.updatedAtMs = NOW + 10;
volatileOnly.timeline.successAtMs = NOW + 10;
if (volatileOnly.sourceTimeline) {
  volatileOnly.sourceTimeline.successAtMs = NOW + 10;
}
const volatileTargetCommit = commitTargetShipmentRefresh(
  deltaBase,
  volatileOnly,
  NOW + 10,
);
assert.equal(volatileTargetCommit.applied, true);
assert.equal(volatileTargetCommit.state.revision, deltaBase.revision);

const volatileRefreshCandidate = structuredClone(deltaBase);
volatileRefreshCandidate.shipments[0] = volatileOnly;
const volatileFullCommit = commitRefreshState(
  deltaBase,
  volatileRefreshCandidate,
  "interface5",
  NOW + 11,
);
assert.equal(volatileFullCommit.applied, true);
assert.equal(volatileFullCommit.state.revision, deltaBase.revision);

const changedTimeline = structuredClone(deltaBase.shipments[0]);
changedTimeline.timeline.latestDetail = "运输状态发生变化";
changedTimeline.timeline.tracks[0].detail = "运输状态发生变化";
if (changedTimeline.sourceTimeline) {
  changedTimeline.sourceTimeline.latestDetail = "运输状态发生变化";
  changedTimeline.sourceTimeline.tracks[0].detail = "运输状态发生变化";
}
const changedTargetCommit = commitTargetShipmentRefresh(
  deltaBase,
  changedTimeline,
  NOW + 12,
);
assert.equal(changedTargetCommit.applied, true);
assert.equal(changedTargetCommit.state.revision, deltaBase.revision + 1);

// Two consumers can commit one shared observation. An idempotent second commit still clears
// its pending query and retains the first commit's clocks instead of restoring older metadata.
{
  memory.clear();
  const seed = shipment({ id: "shared-observation", source: "interface5" });
  const base = saveState({ ...emptyState(), shipments: [seed] }, NOW);
  const incoming = structuredClone(base.shipments[0]);
  incoming.timeline.latestDetail = "Shared account event";
  incoming.timeline.tracks[0].detail = "Shared account event";
  if (incoming.sourceTimeline) {
    incoming.sourceTimeline.latestDetail = "Shared account event";
    incoming.sourceTimeline.tracks[0].detail = "Shared account event";
  }
  const first = commitTargetShipmentRefresh(base, incoming, NOW + 1);
  assert.equal(first.applied, true);
  const current = structuredClone(first.state.shipments[0]);
  current.updatedAtMs = NOW + 20;
  current.timeline.successAtMs = NOW + 20;
  if (current.sourceTimeline) current.sourceTimeline.successAtMs = NOW + 20;
  const latest = saveState({ ...first.state, shipments: [current], pendingQueries: [
    pending({ id: "shared-pending", source: "interface5", waybill: displayWaybill(current) }),
  ] }, NOW + 20);
  assert.equal(latest.pendingQueries.length, 1);
  const second = commitTargetShipmentRefresh(base, first.state.shipments[0], NOW + 21);
  assert.equal(second.applied, true);
  assert.equal(second.state.pendingQueries.length, 0);
  assert.equal(second.state.shipments[0].timeline.successAtMs, NOW + 20);
}


// 备注（用户定 2026-09-05 晚）：只在详情页写，落在 shipment.note 上；账号同步与手动刷新的合并都不改它。
{
  memory.clear();
  const noted = shipment({ id: "interface5:account:note-1", source: "interface5" });
  saveState({ ...emptyState(), shipments: [noted] }, NOW);
  const withNote = setShipmentNote(noted, " 给妈妈的 ", NOW + 1);
  assert.equal(withNote.shipments[0]?.note, "给妈妈的");
  assert.equal(loadState(NOW + 2).shipments[0]?.note, "给妈妈的", "the note is persisted");
  const refreshed = upsertShipment({
    ...noted,
    timeline: { ...noted.timeline, latestDetail: "新的轨迹", successAtMs: NOW + 3 },
    updatedAtMs: NOW + 3,
  }, NOW + 3);
  assert.equal(refreshed.shipments[0]?.note, "给妈妈的", "an account refresh keeps the note");
  const cleared = setShipmentNote(noted, "", NOW + 4);
  assert.equal(cleared.shipments[0]?.note, undefined, "an empty note clears it");
  const manual = shipment({ id: "interface5:manual:note-2", source: "interface5", manuallyAdded: true });
  // 手动件的 id 落盘时按运单号规范化，所以按存下来的那一行取 id。
  const storedManual = saveState({ ...emptyState(), shipments: [manual] }, NOW + 5).shipments[0]!;
  setShipmentNote(storedManual, "公司", NOW + 6);
  const manualRefreshed = upsertShipment({
    ...storedManual,
    timeline: { ...storedManual.timeline, latestDetail: "新的轨迹", successAtMs: NOW + 7 },
    updatedAtMs: NOW + 7,
  }, NOW + 7);
  assert.equal(manualRefreshed.shipments[0]?.note, "公司", "a manual refresh keeps the note");
}

console.log("storage migration and isolation tests passed");

// 一次性修复（2026-09-06）：老状态里接口 5 自动件的 feed 包混着按件详情，读盘时打上 feedRebuildPending，
// 指向 feed 的粘性选包记录清掉，并在状态上记 feedSlotRebuiltAtMs；已记过的状态不再打标记。
{
  memory.clear();
  const mixedFeedRow: Shipment = {
    ...shipment({ id: "interface5:account:MIXEDFEED123", source: "interface5", phone: "13800138000" }),
    detailSelection: { provider: "interface5", selectedAtMs: NOW - 10 },
  };
  mixedFeedRow.timeline = { ...mixedFeedRow.timeline, provider: "interface5" };
  mixedFeedRow.sourceTimeline = mixedFeedRow.timeline;
  const manualRow = shipment({ id: "interface5:manual:MANUAL999", source: "interface5", manuallyAdded: true });
  const beforeRebuild = {
    version: 2,
    revision: 7,
    updatedAtMs: NOW - 5,
    activeSource: "interface5",
    bindings: [{ source: "interface5", phone: "13800138000", boundAtMs: NOW - 3 }],
    pendingQueries: [],
    shipments: [mixedFeedRow, manualRow],
  };
  memory.set(STATE_KEY, storedState(beforeRebuild, 2));
  const rebuilt = loadState(NOW);
  assert.equal(typeof rebuilt.feedSlotRebuiltAtMs, "number", "the state records the one-time rebuild");
  const marked = rebuilt.shipments.find((item) => item.identity.id === "interface5:account:MIXEDFEED123");
  assert.equal(marked?.sourceTimeline?.feedRebuildPending, true, "the automatic feed slot is marked for rebuild");
  assert.equal(marked?.detailSelection, undefined, "a sticky selection that pointed at the feed is cleared");
  const manualAfter = rebuilt.shipments.find((item) => item.identity.id === "interface5:manual:MANUAL999");
  assert.equal(manualAfter?.sourceTimeline?.feedRebuildPending, undefined, "manual rows are untouched");

  const alreadyRebuilt = { ...beforeRebuild, feedSlotRebuiltAtMs: NOW - 100, shipments: [
    { ...mixedFeedRow, detailSelection: { provider: "interface5", selectedAtMs: NOW - 10 } },
  ] };
  memory.clear();
  memory.set(STATE_KEY, storedState(alreadyRebuilt, 2));
  const untouched = loadState(NOW);
  assert.equal(untouched.feedSlotRebuiltAtMs, NOW - 100);
  const kept = untouched.shipments.find((item) => item.identity.id === "interface5:account:MIXEDFEED123");
  assert.equal(kept?.sourceTimeline?.feedRebuildPending, undefined, "a state that already rebuilt is not marked again");
  assert.equal(kept?.detailSelection?.provider, "interface5");
}

// 迁移按副本从新到旧依次试（2026-09-06 静态审查②）：最新副本坏了就用旧副本；全坏才是读取失败，
// 首页据 stateLoadFailure() 提示，不当成空库。
import { stateLoadFailure } from "../services/storage";
{
  memory.clear();
  const goodState = {
    version: 2,
    revision: 5,
    updatedAtMs: NOW - 10,
    activeSource: "interface5",
    bindings: [],
    pendingQueries: [],
    shipments: [shipment({ id: "interface5:account:GOOD1", source: "interface5" })],
  };
  const brokenState = { ...goodState, revision: 9, updatedAtMs: NOW - 1, shipments: [{ broken: true }] };
  memory.set(STATE_KEY, storedState(brokenState, 2));
  memory.set("pipi_deliveries_state_backup_v1", storedState(goodState, 2));
  const recovered = loadState(NOW);
  assert.equal(stateLoadFailure(), null);
  assert.deepEqual(
    recovered.shipments.map((item) => item.identity.id),
    ["interface5:account:GOOD1"],
    "an older healthy copy is used when the newest copy cannot be migrated",
  );

  memory.clear();
  memory.set(STATE_KEY, storedState(brokenState, 2));
  memory.set("pipi_deliveries_state_backup_v1", storedState({ ...brokenState, revision: 8 }, 2));
  const payload = JSON.stringify(brokenState);
  const encoded = JSON.stringify({ schema: 3, checksum: sha256(payload), payload });
  const stateKeys = [STATE_KEY, "pipi_deliveries_state_backup_v1",
    ...["a", "b"].flatMap((slot) => ["", ".backup"].map((suffix) =>
      `file:/group/pipi-deliveries/state-v3-${slot}.json${suffix}`)),
  ];
  for (const key of stateKeys) memory.set(key, encoded);
  const snapshots = stateKeys.map((key) => memory.get(key));
  const candidate = { ...emptyState(), shipments: goodState.shipments };
  assert.throws(() => loadState(NOW), /Local delivery data migration failed/);
  assert.throws(() => saveState(candidate, NOW + 1), /Local delivery data migration failed/);
  assert.throws(() => saveState(candidate, NOW + 2), /Local delivery data migration failed/);
  assert.throws(() => commitRefreshState(emptyState(), candidate, "interface5", NOW + 3), /Local delivery data migration failed/);
  assert.deepEqual(stateKeys.map((key) => memory.get(key)), snapshots,
    "failed reads and ordinary commits must preserve all six original copies byte for byte");
  assert.equal(stateLoadFailure(), "migration_failed", "every copy failing is a load failure, not an empty store");

  memory.clear();
  memory.set(STATE_KEY, storedState(goodState, 2));
  loadState(NOW);
  assert.equal(stateLoadFailure(), null, "a later successful load clears the failure");
  assert.ok(saveState(candidate, NOW + 4).shipments.length > 0);
  memory.clear();
  assert.equal(loadState(NOW).shipments.length, 0, "a genuinely empty store remains writable");
  assert.ok(saveState(candidate, NOW + 5).shipments.length > 0);
}


// A committed refresh retains its notification obligation across runtime loss.
{
  memory.clear();
  const before = saveState({ ...emptyState(), shipments: [shipment({
    id: "interface5:account:NOTIFY1", source: "interface5", semantic: "TRANSIT",
  })] }, NOW);
  const incoming = { ...before.shipments[0], timeline: {
    ...before.shipments[0].timeline, semantic: "DELIVERY" as const,
    latestDetail: "Synthetic delivery event", statusEventAtMs: NOW + 1,
  }, sourceTimeline: undefined, updatedAtMs: NOW + 1 };
  const committed = commitRefreshState(before, { ...before, shipments: [incoming] }, "interface5", NOW + 1);
  assert.equal(committed.state.pendingNotifications?.length, 1,
    "the notification must be in the same committed state as the changed shipment");
  const restored = loadState(NOW + 2);
  assert.deepEqual(restored.pendingNotifications, committed.state.pendingNotifications);
}

{
  const realNow = Date.now;
  let clock = NOW + 10;
  Date.now = () => clock;
  let failedSchedule = true;
  let scheduledCount = 0;
  let scheduleGate: Promise<void> | null = null;
  const scheduledRequests: Record<string, unknown>[] = [];
  Object.assign(globalThis, {
    Script: { directory: "/script", name: "Synthetic", createRunSingleURLScheme: () => "pipi-test://shipment" },
    Notification: { async schedule(request: Record<string, unknown>) {
      scheduledCount++;
      scheduledRequests.push(request);
      if (scheduleGate) await scheduleGate;
      if (failedSchedule) throw new Error("synthetic scheduling failure");
    } },
  });
  Object.assign(Data, { fromFile: () => null });
  const { RefreshCoordinator } = await import("../services/refresh-coordination");
  const coordinator = new RefreshCoordinator();
  try {
    const queued = loadState(clock);
    const event = queued.pendingNotifications![0];
    await assert.rejects(coordinator.runFull("interface5", async (_skipped, lease) => {
      clock += 1_001;
      lease.assertCurrent();
      return queued;
    }, undefined, { operationDeadlineAtMs: clock + 1_000 }), /请求超时/);
    const restarted = await import("../services/notifications.ts?restarted-notification-runtime");
    await restarted.replayPendingShipmentNotifications(() => false);
    assert.equal(scheduledCount, 0, "expired refresh work cannot schedule");
    await restarted.replayPendingShipmentNotifications();
    assert.equal(scheduledCount, 1);
    assert.equal(loadState(clock).pendingNotifications?.[0]?.id, event.id,
      "a scheduling rejection keeps the committed event for the next runtime");
    failedSchedule = false;
    const nextRuntime = await import("../services/notifications.ts?next-notification-runtime");
    let releaseSchedule!: () => void;
    scheduleGate = new Promise((resolve) => { releaseSchedule = resolve; });
    const replay = nextRuntime.replayPendingShipmentNotifications();
    await Promise.resolve();
    assert.equal(loadState(clock).pendingNotifications?.length, 1,
      "scheduling must finish before the durable acknowledgement");
    releaseSchedule();
    await replay;
    scheduleGate = null;
    assert.equal(scheduledCount, 2);
    assert.deepEqual(scheduledRequests[1].userInfo, { shipment: event.shipmentId });
    assert.deepEqual(scheduledRequests[1].actions, [{ title: "查看详情", url: "pipi-test://shipment" }]);
    assert.deepEqual(loadState(clock).pendingNotifications, []);
    saveState(queued, ++clock);
    await nextRuntime.replayPendingShipmentNotifications();
    assert.equal(scheduledCount, 2, "a stale UI snapshot cannot resurrect an acknowledged event");
    const same = loadState(clock);
    commitRefreshState(same, same, "interface5", ++clock);
    assert.deepEqual(loadState(clock).pendingNotifications, [], "an unchanged response does not recreate the event");
    const changed = { ...same.shipments[0], timeline: {
      ...same.shipments[0].timeline, semantic: "WAITING_PICKUP" as const,
      statusEventAtMs: ++clock, latestDetail: "Synthetic pickup event",
    }, sourceTimeline: undefined, updatedAtMs: clock };
    const beforeFailure = new Map(memory);
    const originalWrite = FileManager.writeAsStringSync;
    FileManager.writeAsStringSync = () => { throw new Error("synthetic durable write failure"); };
    try {
      assert.throws(() => commitRefreshState(same, { ...same, shipments: [changed] }, "interface5", clock), /本地快递数据保存失败/);
      assert.deepEqual(loadState(clock).pendingNotifications, [], "failed business commits cannot create notification events");
      for (const [key, value] of beforeFailure) {
        if (key.includes("state-v3-") || key === STATE_KEY) assert.equal(memory.get(key), value);
      }
    } finally { FileManager.writeAsStringSync = originalWrite; }
    const committed = commitRefreshState(same, { ...same, shipments: [changed] }, "interface5", clock).state;
    assert.equal(committed.pendingNotifications?.length, 1);
    FileManager.writeAsStringSync = (path, value) => {
      if (path.endsWith("/state.json")) throw new Error("synthetic acknowledgement failure");
      originalWrite(path, value);
    };
    try { await nextRuntime.replayPendingShipmentNotifications(); }
    finally { FileManager.writeAsStringSync = originalWrite; }
    assert.equal(scheduledCount, 3);
    assert.deepEqual(loadState(clock).pendingNotifications, committed.pendingNotifications,
      "a failed durable acknowledgement retains an already scheduled event");
    await nextRuntime.replayPendingShipmentNotifications();
    assert.equal(scheduledCount, 4, "without a documented host request ID, the schedule/ack crash window may duplicate");
    assert.deepEqual(loadState(clock).pendingNotifications, []);

  } finally {
    Date.now = realNow;
  }
}
console.log("durable notification commit and restart tests passed");

{
  memory.clear();
  const original = shipment({ id: "interface5:account:ORIGINAL", source: "interface5", semantic: "ORDERED" });
  const firstSeen = shipment({ id: "interface5:account:FIRSTSEEN", source: "interface5", semantic: "TRANSIT" });
  const initial = saveState({ ...emptyState(), shipments: [original] }, NOW);
  const context = { previousById: new Map(initial.shipments.map((row) => [row.identity.id, row])), batchId: "synthetic-full-round" };
  const update = (row: Shipment, semantic: StatusSemantic, time: number): Shipment => {
    const timeText = new Date(time + 8 * 3600000).toISOString().slice(0, 19).replace("T", " ");
    const detail = `Synthetic ${semantic}`;
    return { ...row, sourceTimeline: undefined,
      timeline: { ...row.timeline, semantic, latestDetail: detail, latestTimeText: timeText,
        statusEventAtMs: time, tracks: [{ timeMs: time, timeText, detail, statusCode: "", raw: {} }] },
      updatedAtMs: time };
  };
  const first = commitRefreshState(initial, { ...initial, shipments: [
    update(original, "TRANSIT", NOW + 1), firstSeen,
  ] }, "interface5", NOW + 1, undefined, context).state;
  assert.equal(first.pendingNotifications?.length, 1);
  const second = commitRefreshState(first, { ...first, shipments: first.shipments.map((row) =>
    update(row, "DELIVERY", NOW + 2)
  ) }, "interface5", NOW + 2, undefined, context).state;
  assert.equal(second.pendingNotifications?.length, 1,
    "later checkpoints neither notify a first-seen row nor retain an intermediate notification");
  assert.equal(second.pendingNotifications?.[0]?.shipmentId, original.identity.id);
  assert.equal(second.pendingNotifications?.[0]?.body, "Synthetic DELIVERY");
}
console.log("notification checkpoint baseline and aggregation tests passed");

assert.equal(refreshValueFingerprint({ semantic: "TRANSIT", updatedAtMs: 1, timeline: { observedAtMs: 2, detail: "same" } }),
  refreshValueFingerprint({ timeline: { detail: "same", observedAtMs: 3 }, updatedAtMs: 4, semantic: "TRANSIT" }),
  "key ordering and refresh-only clocks must not create a business change");
assert.notEqual(refreshValueFingerprint({ semantic: "TRANSIT" }), refreshValueFingerprint({ semantic: "DELIVERY" }));

{
  memory.clear();
  const original = shipment({ id: "interface5:account:CONCURRENT", source: "interface5", semantic: "ORDERED" });
  const initial = saveState({ ...emptyState(), shipments: [original] }, NOW);
  const context = { previousById: new Map(initial.shipments.map((row) => [row.identity.id, row])), batchId: "synthetic-overlapping-full" };
  const changed = { ...initial.shipments[0], sourceTimeline: undefined,
    timeline: { ...initial.shipments[0].timeline, semantic: "DELIVERY" as const,
      latestDetail: "Synthetic shared event", statusEventAtMs: NOW + 1 }, updatedAtMs: NOW + 1 };
  const detail = commitRefreshState(initial, { ...initial, shipments: [changed] }, "interface5", NOW + 1).state;
  assert.equal(detail.pendingNotifications?.length, 1);
  const full = saveState(detail, NOW + 2, { notifyChanges: true, context });
  assert.equal(full.pendingNotifications?.length, 1, "a full checkpoint must reuse an event already committed by detail");
  assert.equal(full.pendingNotifications?.[0]?.id, detail.pendingNotifications?.[0]?.id);
  acknowledgeShipmentNotification(full.pendingNotifications![0].id, NOW + 3);
  const afterAck = saveState(loadState(NOW + 3), NOW + 4, { notifyChanges: true, context });
  assert.equal(afterAck.pendingNotifications?.length, 0, "an initial full snapshot must not resurrect a detail event already acknowledged");
}
console.log("overlapping full/detail notification deduplication tests passed");

// Legacy feed/query packages hide shopping-review prose on load while retaining
// their structured status clocks, including the durable owner observations.
{
  memory.clear();
  const orderId = "3597448007738003";
  const completion = `您的订单${orderId}已完成，感谢您对京东的支持，欢迎再次光临。期待您对本次购物进行评价。`;
  const reward = "您的订单[lululemon 商品标题]已完成，40京豆等您拿，完成评价即有机会获得，不要错过呦！";
  const signedAt = NOW - 3 * 86400000;
  const row = shipment({ id: `interface5:account:${orderId}`, source: "interface5",
    phone: "13800138000", semantic: "COMPLETED" });
  row.identity = { ...row.identity, sourceId: orderId, orderId,
    projectedWaybill: "YT3763138154994", courierCode: "YTO", sourceProvider: "JingDong",
    accountOrder: true };
  row.timeline = { ...row.timeline, provider: "interface5", waybill: "YT3763138154994",
    statusEventAtMs: NOW, latestDetail: completion, latestTimeText: "2026-08-26 14:00:00",
    tracks: [
      { timeText: "2026-08-26 14:00:00", timeMs: NOW, detail: completion,
        statusCode: "107", raw: { statusCode: "107", _pipiStatusSource: "interface5" } },
      { timeText: "2026-08-23 14:00:00", timeMs: signedAt, detail: "您的快件已送达至【家门口】",
        statusCode: "107", raw: { statusCode: "107", _pipiStatusSource: "interface5" } },
      { timeText: "2026-08-23 10:00:00", timeMs: signedAt - 4 * 3600000,
        detail: "温馨提示：您的订单预计今天送达", statusCode: "", raw: {} },
    ] };
  row.sourceTimeline = row.timeline;
  row.manualTimelines = [{ ...row.timeline, provider: "v5_query", latestDetail: reward,
    tracks: [{ ...row.timeline.tracks[0]!, detail: reward }, ...row.timeline.tracks.slice(1)] }];
  row.automaticOwnership = {
    ownerSource: "interface5", ownerBindingIdentity: "phone:13800138000", claimedAtMs: NOW,
    lastTakeoverAtMs: 0, ownerMisses: 0, takeoverPending: false,
    observations: [{ source: "interface5", bindingIdentity: "phone:13800138000",
      bindingValid: true, observedAtMs: NOW, identity: row.identity, sourceTimeline: row.timeline }],
  };
  row.settledAtMs = NOW;
  memory.set(STATE_KEY, storedState({ ...emptyState(), shipments: [row], feedSlotRebuiltAtMs: NOW }, 2));
  const restored = loadState(NOW + 1).shipments[0]!;
  for (const timeline of [restored.timeline, restored.sourceTimeline!,
    ...restored.manualTimelines!, ...restored.automaticOwnership!.observations.map((item) => item.sourceTimeline)]) {
    assert.equal(timeline.tracks.length, 2);
    assert.equal(timeline.latestDetail, "您的快件已送达至【家门口】");
    assert.equal(timeline.latestTimeText, "2026-08-23 14:00:00");
    assert.equal(timeline.statusEventAtMs, NOW,
      "hiding shopping prose cannot rewrite the stored structured status clock");
    assert.equal(timeline.semantic, "COMPLETED");
    assert.equal(timeline.tracks[1]!.detail, "温馨提示：您的订单预计今天送达");
  }
  assert.equal(selectShipmentDetailTimeline(restored).latestDetail, "您的快件已送达至【家门口】");
  assert.equal(restored.settledAtMs, NOW, "the accepted signature retains its stored lifecycle anchor");
  saveState({ ...emptyState(), shipments: [restored], feedSlotRebuiltAtMs: NOW }, NOW + 2);
  const reloaded = loadState(NOW + 3).shipments[0]!;
  assert.deepEqual(reloaded.timeline, restored.timeline, "repeated normalization is idempotent");
  assert.deepEqual(reloaded.manualTimelines, restored.manualTimelines);
}
console.log("JD order completion cache repair tests passed");

// V5 automatic list refresh leaves empty histories to explicit detail repair; existing retirements remain durable.
{
  const { runShipmentEnrichmentForTesting, runShipmentRefreshForTesting } =
    await import("../services/sync");
  const { visibleShipments } = await import("../services/storage");
  const { isHiddenSignedShipment } = await import("../services/status");
  const actualNow = Date.now;
  let clock = NOW;
  Date.now = () => clock;
  const day = 86400000;
  try {
    for (const semantic of ["COMPLETED", "TRANSIT"] as const) {
      memory.clear();
      const row = shipment({ id: `interface5:account:JDHOME${semantic}`, source: "interface5",
        phone: "13800138000", semantic });
      row.identity = { ...row.identity, sourceId: `JDHOME${semantic}`, courierCode: "JD",
        rawCourierCode: "JD", companyName: "京东快递", sourceProvider: "JingDong" };
      row.timeline = { ...row.timeline, provider: "interface5", waybill: row.identity.sourceId,
        tracks: [], latestDetail: "", latestTimeText: "", statusEventAtMs: NOW - 60000 };
      row.sourceTimeline = row.timeline;
      row.accountRecord = { waybill: row.identity.sourceId, companyCode: "JD", name: "京东快递",
        provider: "JingDong", stateNumber: semantic === "COMPLETED" ? 107 : 104,
        updateTime: "2026-08-26 13:59:00", phone: "13800138000", channel: "account" };
      const before = saveState({ ...emptyState(), shipments: [row],
        bindings: [{ source: "interface5", phone: "13800138000", boundAtMs: NOW - day }] }, clock);
      assert.equal(visibleShipments(before, clock).length, 1);
      let sourceRequests = 0;
      const refresh = (id: string, options: Parameters<typeof runShipmentRefreshForTesting>[2]) =>
        runShipmentRefreshForTesting(id, { isCurrent: () => true, deadlineAtMs: clock + 30000 }, options, {
          refreshAccountParcel: async (_row, _deadline, _signal, started) => {
            started?.(true); sourceRequests++; return null;
          },
          queryManualForSource: async () => ({ shipment: null, pending: null, routeUrl: "", skipReason: "cooldown" }),
        });
      const round = await runShipmentEnrichmentForTesting(before, "interface5", "list-retirement",
        candidate => saveState(candidate, clock), clock + 60000, new Set(), true, false, undefined, {
          refreshAccountParcel: async () => { sourceRequests++; return null; },
          queryManualForSource: async () => ({ shipment: null, pending: null, routeUrl: "", skipReason: "cooldown" }),
        });
      assert.equal(sourceRequests, 0, "v5 automatic list refresh must not enter the full detail chain");
      assert.equal(round.attempted, 0);
      const refreshed = round.state.shipments[0]!;
      if (semantic === "TRANSIT") {
        assert.equal(refreshed.emptyTimelineHiddenAtMs, undefined);
        assert.equal(visibleShipments(round.state, clock).length, 1,
          "an empty nonterminal shipment remains visible for later retry");
        continue;
      }
      assert.equal(refreshed.emptyTimelineHiddenAtMs, undefined);
      assert.equal(visibleShipments(round.state, clock).length, 1,
        "a frozen v5 automatic row is not immediately retired by the list");
      // Existing retirement records still survive replay and expire after seven days.
      saveState({ ...round.state, shipments: [{ ...refreshed, emptyTimelineHiddenAtMs: NOW }] }, clock);
      const hidden = loadState(clock + 1);
      assert.equal(hidden.shipments[0]?.emptyTimelineHiddenAtMs, NOW);

      const richer = { ...row, identity: { ...row.identity, id: "replacement-owner" },
        timeline: { ...row.timeline, tracks: [{ timeText: "2026-08-26 14:01:00",
          timeMs: NOW + 60000, detail: "真实签收轨迹", statusCode: "107", raw: {} }],
          latestDetail: "真实签收轨迹" } };
      richer.sourceTimeline = richer.timeline;
      clock = NOW + day;
      const staleWriter = saveState({ ...before, shipments: [richer] }, clock);
      assert.equal(staleWriter.emptyTimelineRetirements?.length, 1,
        "a stale writer cannot erase durable retirement");
      assert.equal(isHiddenSignedShipment(staleWriter.shipments[0]!, clock), true,
        "a new owner id and richer feed cannot restore the retired canonical waybill");
      assert.equal(staleWriter.shipments[0]?.emptyTimelineHiddenAtMs, NOW);
      assert.equal(loadState(NOW + 7 * day - 1).shipments.length, 1);
      assert.equal(loadState(NOW + 7 * day).shipments.length, 0,
        "retired cache expires at exactly seven days after hiding");
      clock = NOW + 8 * day;
      const replayed = saveState({ ...before, shipments: [row] }, clock);
      assert.equal(replayed.shipments.length, 0,
        "the same old feed cannot recreate a deleted retired shipment");
      assert.deepEqual(new Set(replayed.emptyTimelineRetirements?.map((entry) => entry.id)),
        new Set([row.identity.id, richer.identity.id]),
        "a later owner id is retained as an alias for unprojected replay too");
      const orderOnlyReplay = { ...row, identity: { ...row.identity, id: richer.identity.id,
        sourceId: "3610448002878202", accountOrder: true },
        timeline: { ...row.timeline, waybill: "3610448002878202" } };
      orderOnlyReplay.sourceTimeline = orderOnlyReplay.timeline;
      assert.equal(saveState({ ...before, shipments: [orderOnlyReplay] }, clock).shipments.length, 0,
        "a retired replacement owner cannot come back as an unprojected order");
      clock = NOW;
    }
  } finally {
    Date.now = actualNow;
  }
}
console.log("Home missing history refresh and retirement tests passed");

// Previously persisted retirements retain their lifetime and route cleanup after list scheduling changes.
{
  const { GatewayError } = await import("../services/gateway");
  const { OperationTimeoutError } = await import("../services/deadline");
  const day = 86400000;
  const originalNow = Date.now;
  Date.now = () => NOW;
  const emptyRow = (id: string, semantic: StatusSemantic = "COMPLETED", manual = false) => {
    const row = shipment({ id, source: "interface5", phone: "13800138000", manuallyAdded: manual, semantic });
    row.identity = { ...row.identity, sourceId: `JD${id}`, courierCode: "JD", rawCourierCode: "JD",
      companyName: "京东快递", ...(manual ? {} : { sourceProvider: "JingDong" }) };
    row.timeline = { ...row.timeline, provider: manual ? "v6_query" : "interface5",
      waybill: row.identity.sourceId, tracks: [], latestDetail: "", latestTimeText: "" };
    if (!manual) {
      row.sourceTimeline = row.timeline;
      row.accountRecord = { waybill: row.identity.sourceId, companyCode: "JD", name: "京东快递",
        provider: "JingDong", stateNumber: 107, updateTime: "2026-08-26 13:59:00",
        phone: "13800138000", channel: "account" };
    }
    return row;
  };
  const seed = (row: Shipment) => saveState({ ...emptyState(), shipments: [row],
    bindings: [{ source: "interface5", phone: "13800138000", boundAtMs: NOW - day }] }, NOW);
  try {
    memory.clear();
    const lateHidden = emptyRow("late-hidden");
    lateHidden.settledAtMs = NOW - 20 * day;
    lateHidden.emptyTimelineHiddenAtMs = NOW;
    lateHidden.identity.sourceProvider = "CaiNiao";
    lateHidden.route = { kind: "cainiao", source: "interface5" };
    seed(lateHidden);
    saveShipmentRoute(lateHidden.identity.id, "interface5",
      "https://page.cainiao.com/detail?mailNo=SYNTHETIC-LATE-HIDDEN", NOW);
    assert.equal(loadState(NOW + 7 * day - 1).shipments.length, 1,
      "a new hidden period has priority over the old ordinary signed clock");
    assert.notEqual(loadShipmentRoute(lateHidden.identity.id, "interface5", NOW + 7 * day - 1), "");
    assert.equal(loadState(NOW + 7 * day).shipments.length, 0);
    assert.equal(loadShipmentRoute(lateHidden.identity.id, "interface5", NOW + 7 * day), "",
      "read-time expiry cleans the stored route after the retired state is durable");

    for (const corrupt of [{}, [null]]) {
      memory.clear();
      const state = { ...emptyState(), shipments: [emptyRow("optional-list")],
        emptyTimelineRetirements: corrupt, feedSlotRebuiltAtMs: NOW };
      memory.set(STATE_KEY, storedState(state, 2));
      assert.equal(loadState(NOW).shipments.length, 1,
        "invalid optional retirement data cannot discard otherwise valid shipments");
    }
  } finally {
    Date.now = originalNow;
  }
}
console.log("Home repair request, freeze and cancellation partition tests passed");

// The status donor survives durable save/load independently of the selected history packet.
{
  memory.clear();
  const row = shipment({ id: "normalized-status", source: null, manuallyAdded: true, semantic: "DELIVERY" });
  const projected = { version: 1 as const, scope: "SHIPMENT" as const, semantic: "DELIVERY" as const,
    code: "STA_DELIVERING", text: "驿站派送中", priority: 1,
    eventAtMs: NOW - 60_000, structured: true };
  row.timeline = { ...row.timeline, provider: "v4_query", normalizedStatus: projected };
  row.manualTimelines = [row.timeline];
  saveState({ ...emptyState(), shipments: [row] }, NOW);
  const restored = loadState(NOW + 1).shipments[0];
  assert.deepEqual(restored.timeline.normalizedStatus, projected);
  assert.deepEqual(restored.manualTimelines?.[0].normalizedStatus, projected);
  // The widget word comes from the label table by the subtype code (2026-12-04 §C: STA_DELIVERING -> 待上门),
  // not from the persisted Worker text.
  assert.equal(loadWidgetSnapshot(NOW + 1).rows[0].statusLabel, "待上门");
}
console.log("Worker projection persistence tests passed");

// Enhancement changes fence older list work without consuming another base binding slot.
{
  memory.clear();
  const phone = "13800138000";
  const base = addBinding("interface5", phone, NOW);
  const identityFingerprint = "a".repeat(64);
  const enabled = enableBindingEnhancement(phone, NOW, NOW + 1, identityFingerprint);
  assert.equal(enabled.bindings.length, 1);
  assert.equal(loadState(NOW + 2).bindings[0].enhancedMode, true);
  assert.equal(loadState(NOW + 2).bindings[0].enhancedAtMs, NOW + 1);
  assert.equal(loadState(NOW + 2).bindings[0].enhancedIdentityFingerprint, identityFingerprint,
    "the verified subscription identity survives durable binding normalization");
  const { loadBindingBackup } = await import("../services/binding-backup");
  assert.equal(loadBindingBackup()?.bindings[0].enhancedMode, true);
  assert.equal(loadBindingBackup()?.bindings[0].enhancedIdentityFingerprint, identityFingerprint,
    "restoring the binding backup retains its original subscription identity evidence");
  const row = shipment({ id: "late-before-enhancement", source: "interface5", phone });
  const late = commitRefreshState(base, { ...base, shipments: [row] }, "interface5", NOW + 2);
  assert.equal(late.state.shipments.some(value => value.identity.id === row.identity.id), false,
    "a list response captured before enhancement cannot create a legacy-extracted row");
  assert.equal(addBinding("interface5", phone, NOW + 3).bindings[0].enhancedMode, true,
    "base phone revalidation cannot silently turn enhancement off");
  assert.throws(() => removeBinding("interface5", phone, NOW + 4, base.bindings[0]), /绑定已变更/);
  assert.equal(loadState(NOW + 4).bindings.length, 1);
  removeBinding("interface5", phone, NOW + 5, loadState(NOW + 4).bindings[0]);
  assert.equal(loadState(NOW + 6).bindings.length, 0);
  assert.equal(loadBindingBackup()?.bindings.length, 0);
  assert.throws(() => enableBindingEnhancement(phone, NOW, NOW + 7), /绑定已变更/);
}
console.log("Enhanced binding persistence and stale-result fences passed");

{
  memory.clear();
  const phone = "13800138000";
  addBinding("interface5", phone, NOW);
  const original = enableBindingEnhancement(phone, NOW, NOW + 1, "a".repeat(64));
  const captured = original.bindings[0];
  saveState({ ...original, bindings: [{ ...captured, enhancedIdentityFingerprint: "b".repeat(64) }] }, NOW + 2);
  assert.throws(() => removeBinding("interface5", phone, NOW + 3, captured), /绑定已变更/,
    "an identity-only binding replacement invalidates a captured local-removal generation");
  const row = shipment({ id: "stale-subscription-identity", source: "interface5", phone });
  const stale = commitRefreshState(original, { ...original, shipments: [row] }, "interface5", NOW + 4);
  assert.equal(stale.state.shipments.some(value => value.identity.id === row.identity.id), false,
    "a list response from another subscription identity cannot create a row despite equal binding timestamps");
  assert.equal(stale.state.bindings[0].enhancedIdentityFingerprint, "b".repeat(64));
}

// Card artwork uses the same durable generation as the record, without altering its source.
{
  memory.clear();
  const { activePickupCards, parcelCardKey } = await import("../services/parcel-pickup");
  const locked = saveRecognizedParcelCode({
    id: "locked-handoff", kind: "handoff", platform: "cainiao", code: "F831",
    capturedAtMs: NOW, windowText: "15:00–17:00",
  }, NOW);
  const cainiao = activePickupCards([], locked.pickupCodeRecords)[0];
  assert.throws(() => toggleParcelArtwork(cainiao, NOW + 1),
    "a direct artwork update cannot change the confirmed Cainiao source");
  assert.deepEqual(loadState(NOW + 1).pickupCodeRecords, locked.pickupCodeRecords);
  assert.deepEqual(loadState(NOW + 1).pickupArtworkChoices, locked.pickupArtworkChoices);

  memory.clear();
  const template = {
    id: "artwork-handoff", kind: "handoff" as const, platform: "pinduoduo" as const, code: "F832",
    waybill: "7" + "0".repeat(12),
    capturedAtMs: NOW, windowText: "15:00–17:00",
  };
  const initial = saveRecognizedParcelCode(template, NOW);
  const original = activePickupCards([], initial.pickupCodeRecords)[0];
  const changed = toggleParcelArtwork(original, NOW + 1);
  assert.equal(changed.pickupArtworkChoices?.[parcelCardKey(original)], "cainiao");
  assert.deepEqual(changed.pickupCodeRecords, initial.pickupCodeRecords);
  assert.throws(() => toggleParcelArtwork(original, NOW + 2));
  saveState({ ...initial, updatedAtMs: NOW + 3 }, NOW + 3);
  const restored = loadState(NOW + 4);
  const visible = activePickupCards([], restored.pickupCodeRecords, restored.pickupArtworkChoices)[0];
  assert.equal(visible.artworkChoice, "cainiao");
  assert.equal(visible.platform, "pinduoduo");
  assert.equal(toggleParcelArtwork(visible, NOW + 5).pickupArtworkChoices?.[parcelCardKey(visible)], "jingdong");

  const beforeLink = loadState(NOW + 6);
  const [oldCard] = activePickupCards([], beforeLink.pickupCodeRecords, beforeLink.pickupArtworkChoices);
  saveRecognizedParcelCode({ ...template, id: "carrier-evidence-rescan", carrierCode: "SF" }, NOW + 7);
  const linked = loadState(NOW + 8);
  const [linkedCard] = activePickupCards([], linked.pickupCodeRecords, linked.pickupArtworkChoices);
  assert.equal(linked.pickupCodeRecords?.length, 1);
  assert.equal(linkedCard.carrierIcon, "sf");
  assert.equal(linkedCard.artworkChoice, undefined, "the restored ledger cannot mask a newly identified carrier");
  assert.throws(() => toggleParcelArtwork(oldCard, NOW + 9), "a stale row cannot write after the carrier is identified");
  assert.throws(() => toggleParcelArtwork(linkedCard, NOW + 9), "a direct caller cannot change verified artwork");
  assert.deepEqual(loadState(NOW + 10), linked);
}

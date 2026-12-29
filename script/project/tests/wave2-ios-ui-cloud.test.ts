import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { test } from "node:test";
import { memory } from "./state-storage-mock.ts";

const NOW = Date.UTC(2026, 10, 26, 2, 0, 0);
let clock = NOW;
const realNow = Date.now;
Date.now = () => clock;
process.on("exit", () => {
  Date.now = realNow;
});

Object.assign(Crypto, {
  hmacSHA256: (value: string, key: string) => ({
    toHexString: () => createHmac("sha256", key).update(value, "utf8").digest("hex"),
  }),
  generateSymmetricKey: () => ({ toHexString: () => "0123456789abcdef0123456789abcdef" }),
});
Object.assign(Data, { fromFile: () => null });
Object.assign(globalThis, {
  UUID: { string: () => randomUUID() },
  Notification: { schedule: async () => undefined },
  Widget: { reloadAll() {} },
  Device: { systemVersion: "26.0", isiPhone: true, screen: { width: 393, height: 852, scale: 3 } },
  Script: { directory: "/synthetic", name: "Pipi Deliveries", createRunSingleURLScheme: () => "scripting://pipi" },
});

const { SCRIPT_BUILD_TRACK, SCRIPT_VERSION } = await import("../services/build-track.ts");
const { saveGatewayToken, gatewayCredentialForLocalCache } = await import("../services/credentials.ts");
const { mealCredentialScope } = await import("../services/meal/rules.ts");
const { synchronizeMeals } = await import("../services/meal/cloud.ts");
const {
  applyParcelPage,
  applyParcelReceipt,
  parcelDetailRecordId,
  parcelPullRequest,
  prepareParcelBatch,
  readCachedParcelCloudPddLink,
  readParcelCloudState,
  recoverParcelConflict,
  resetParcelCloudDeniedBackoffForTests,
  synchronizeParcelCloudRecords,
} = await import("../services/parcel-cloud-sync.ts");
const { readCachedCloudParcelMetadata } = await import("../services/cloud-parcel-metadata.ts");
const appearanceModule = await import("../services/parcel-card-appearance.ts");
const {
  PARCEL_LOCK_SCREEN_BOX,
  PICKUP_CARD_FOREGROUND,
  parcelCardArtwork,
  parcelCardPalette,
  pickupCardAppearance,
  pickupCardPalette,
} = appearanceModule;
const { MEAL_ARTWORK_TOKENS } = await import("../components/pickup-card-tokens.generated.ts");
const { resolvePickupVisualStyle } = await import("../services/meal/pickup-artwork.ts");
const { formatCjkSpacing } = await import("../services/cjk-spacing.ts");
const { smallWidgetLayout } = await import("../widget/layout.ts");
const { EMPTY_WIDGET_TEXT_COLOR } = await import("../widget/palette.ts");
const { rgbLuminance } = await import("../services/status.ts");
const {
  PARCEL_ACTIVITY_PREVIEW,
  parcelActivityCompactText,
  parcelPickupSubtitle,
} = await import("../services/parcel-pickup.ts");
const { readMealQRs } = await import("../services/meal/qr.ts");
const {
  MEAL_RULES_RETRY_BACKOFF_MS,
  ensureMealRules,
  loadCarrierAuthorityCache,
  refreshCarrierAuthorityIfNeeded,
  resetCarrierAuthorityRuntimeForTesting,
} = await import("../services/carrier-authority.ts");
const { activeCarrierQueryRecords } = await import("../services/carrier-query.ts");
const { acquireRenewingDurableRefreshLease } = await import("../services/refresh-runtime-state.ts");
const {
  commitRefreshState,
  commitWatchSnapshot,
  completeIndependentParcelCode,
  deleteIndependentParcelCode,
  emptyState,
  forceCompleteShipment,
  loadState,
  prunePickupCodeRecords,
  removeShipmentWithCleanup,
  saveRecognizedParcelCode,
  saveState,
  setShipmentNote,
  setShipmentProductName,
} = await import("../services/storage.ts");
const { internationalShipmentSnapshot } = await import("../services/international-records.ts");
const { deferIncomingRoute, publishDeferredRoutes } = await import("../services/sync/route-publications.ts");
const { loadShipmentRoute } = await import("../services/routes.ts");

function workerUuidV5(prefix: string, waybill: string): string {
  const ns = Buffer.from("4d953a3473995d91a36bb23cccf42c49", "hex");
  const digest = createHash("sha1")
    .update(Buffer.concat([ns, Buffer.from(`${prefix}${waybill}`, "utf8")]))
    .digest()
    .subarray(0, 16);
  const id = Buffer.from(digest);
  id[6] = (id[6]! & 0x0f) | 0x50;
  id[8] = (id[8]! & 0x3f) | 0x80;
  const hex = id.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function wcagContrast(hexA: string, rgbB: number): number {
  const rgbA = Number.parseInt(hexA.replace(/^#/, ""), 16);
  const l1 = rgbLuminance(rgbA) + 0.05;
  const l2 = rgbLuminance(rgbB) + 0.05;
  return Math.max(l1, l2) / Math.min(l1, l2);
}

test("L-01: script.json and SCRIPT_VERSION stay aligned on formal track", () => {
  const pkg = JSON.parse(readFileSync(new URL("../script.json", import.meta.url), "utf8")) as { version: string };
  assert.equal(SCRIPT_BUILD_TRACK, "formal");
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
  assert.equal(SCRIPT_VERSION, pkg.version);
});

test("Task A: parcelDetailRecordId matches Worker UUIDv5 byte-for-byte", () => {
  for (const waybill of ["SF1234567890123", "YT889900112233", "JDVA0011223344", "1Z999AA10123456784", "DHL_TEST-99"]) {
    for (const prefix of ["parcel-metadata:", "parcel-pdd-link:", "parcel-watch-feedback:"]) {
      assert.equal(
        parcelDetailRecordId(prefix, waybill),
        workerUuidV5(prefix, waybill),
        `${prefix}${waybill}`,
      );
    }
  }
});

test("Task A: parcel-cloud-sync bidirectional sync, pagination, tombstones, 409 recovery, 403 backoff & cross-process lease", async () => {
  clock = NOW;
  memory.clear();
  resetParcelCloudDeniedBackoffForTests();

  const ownerId = "a".repeat(64);
  const endpointId = `scripting-parcel:${"b".repeat(64)}`;
  const epoch = "11111111-2222-4333-8444-555555555555";

  // 1. Without an Access Key, synchronizeParcelCloudRecords is a no-op and makes zero network requests.
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls++;
    throw new Error("unexpected network call");
  }) as typeof fetch;
  await synchronizeParcelCloudRecords();
  assert.equal(fetchCalls, 0);

  // Configure valid formal Access Key
  saveGatewayToken("AbCdEfGh_123-456");
  const scope = mealCredentialScope();
  assert.ok(scope, "formal track + valid key yields non-empty scope");

  // 2. Cross-process App Group lease prevents concurrent /mutate across processes for both parcel & meal sync
  const heldParcelLease = acquireRenewingDurableRefreshLease(`cloud:parcel:${scope}`, 30_000, clock);
  assert.ok(heldParcelLease);
  await synchronizeParcelCloudRecords();
  assert.equal(fetchCalls, 0, "parcel sync yields immediately when another runtime holds cloud:parcel lease");
  heldParcelLease.release();

  const heldMealLease = acquireRenewingDurableRefreshLease(`cloud:meal:${scope}`, 30_000, clock);
  assert.ok(heldMealLease);
  await synchronizeMeals();
  assert.equal(fetchCalls, 0, "meal sync yields immediately when another runtime holds cloud:meal lease");
  heldMealLease.release();

  // 3. 403 cloud_sync_disabled backs off cleanly for 5 minutes without throwing
  let sessionCalls = 0;
  globalThis.fetch = (async (url: string) => {
    const path = new URL(url).pathname;
    if (path.endsWith("/scripting-parcels/session")) {
      sessionCalls++;
      return {
        ok: false,
        status: 403,
        text: async () => JSON.stringify({ ok: false, error: "cloud_sync_disabled" }),
      };
    }
    throw new Error(`unexpected route: ${path}`);
  }) as typeof fetch;
  await synchronizeParcelCloudRecords();
  await synchronizeParcelCloudRecords();
  assert.equal(sessionCalls, 1, "second call within 5-minute 403 backoff does not hit network");
  resetParcelCloudDeniedBackoffForTests();

  // 4. Seed local state + mock full Worker cloud-record DO (`session`, 2-page `snapshot` + `delta`, `mutate`)
  const localPddWaybill = "YT202611260001";
  const remotePddWaybill = "STO202611260002";
  const deletedPddWaybill = "ZTO202611260003";
  const watchWaybill = "DHL2026112609";
  const watchUuid = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

  const seededPickupRecords = [
    {
      id: "local-duoduo-1",
      kind: "pickup" as const,
      platform: "pinduoduo" as const,
      code: "DD-88-102",
      capturedAtMs: clock - 1_200_000,
      locationName: "多多买菜站点",
      note: "易碎品",
    },
    {
      id: "local-handoff-1",
      kind: "handoff" as const,
      platform: "cainiao" as const,
      code: "4821",
      capturedAtMs: clock - 1_000_000,
      windowStartAtMs: clock + 3_600_000,
      windowEndAtMs: clock + 7_200_000,
    },
  ];
  saveState({
    ...emptyState(),
    shipments: [
      {
        identity: {
          id: `interface5:manual:${localPddWaybill}`,
          bindingSource: "interface5",
          sourceOwner: "manual",
          sourceId: localPddWaybill,
          phoneTail: "8899",
          courierCode: "YTO",
          companyName: "圆通速递",
          productImageURL: "https://example.com/local-only-should-never-upload.jpg",
          manuallyAdded: true,
          createdAtMs: clock - 3_600_000,
        },
        timeline: {
          provider: "v6_query",
          waybill: localPddWaybill,
          courierCode: "YTO",
          companyName: "圆通速递",
          semantic: "TRANSIT",
          structuredStatus: true,
          statusEventAtMs: clock - 1_800_000,
          latestTimeText: "2026-11-26 09:30:00",
          latestDetail: "快件运输中",
          successAtMs: clock - 1_800_000,
          tracks: [{ timeText: "2026-11-26 09:30:00", timeMs: clock - 1_800_000, detail: "快件运输中", statusCode: "TRANSIT", raw: {} }],
        },
        pddImport: { ownerKey: "pdd-u1", orderId: "261126-0001", shippingId: "987654321", privacyExtension: "0042" },
        platformFields: {
          waybill: localPddWaybill,
          waybillGeneration: 0,
          pddImage: { url: "https://img.pddpic.com/synthetic/keyboard.jpg",
            association: JSON.stringify(["pdd-u1", "261126-0001", "987654321"]) },
          manualTitle: "人体工学键盘",
          manualTitleEditedAtMs: clock - 600_000,
          estimate: { text: "预计11月28日送达", source: "pinduoduo", capturedAtMs: clock - 900_000 },
        },
        note: "放丰巢柜",
        updatedAtMs: clock - 600_000,
      },
    ],
    cloudPddTombstones: [
      { waybill: deletedPddWaybill, anchorAt: clock - 5_000_000, action: "deleted", actedAtMs: clock - 100_000 },
    ],
  }, clock, { pickupCodeRecords: seededPickupRecords });

  commitWatchSnapshot({
    scope: gatewayCredentialForLocalCache()!.scope,
    snapshot: "s1",
    observedAtMs: clock - 1_000,
    shipments: [
      internationalShipmentSnapshot(
        {
          id: watchUuid,
          waybill: watchWaybill,
          carrierName: "DHL",
          icon: "dhl",
          status: "TRANSIT",
          statusText: "运输中",
          updatedAt: clock - 3_600_000,
          tracks: [{ at: clock - 3_600_000, detail: "Processed at hub" }],
        },
        clock,
      ),
    ],
  });

  // Trigger local Watch completion feedback via storage API
  forceCompleteShipment(`watch:${watchUuid}`, clock - 50_000);
  assert.equal(loadState(clock).watchFeedback?.length, 1);

  const remoteStore = new Map<string, Record<string, unknown>>();
  let serverCursor = 3;
  let serverSequence = 0;

  // Populate initial remote records across 2 snapshot pages
  const remotePddExpressId = "22222222-3333-4444-8555-666666666661";
  const deletedPddExpressId = "22222222-3333-4444-8555-666666666662";
  const remoteMetaId = parcelDetailRecordId("parcel-metadata:", remotePddWaybill);
  const remoteLinkId = parcelDetailRecordId("parcel-pdd-link:", remotePddWaybill);
  const remotePickupId = "22222222-3333-4444-8555-666666666663";

  remoteStore.set(remotePddExpressId, {
    recordId: remotePddExpressId,
    type: "express",
    revision: 1,
    changedAt: clock - 2_000_000,
    editedAt: clock - 2_000_000,
    lifecycle: "active",
    historyAt: 0,
    deleted: false,
    payload: {
      waybill: remotePddWaybill,
      carrierCode: "STO",
      phone4: "1234",
      importOrigin: "pdd",
      status: "TRANSIT",
      eventAt: clock - 2_000_000,
      createdAt: clock - 2_000_000,
      updatedAt: clock - 2_000_000,
    },
  });
  remoteStore.set(deletedPddExpressId, {
    recordId: deletedPddExpressId,
    type: "express",
    revision: 2,
    changedAt: clock - 5_000_000,
    editedAt: clock - 5_000_000,
    lifecycle: "active",
    historyAt: 0,
    deleted: false,
    payload: {
      waybill: deletedPddWaybill,
      carrierCode: "ZTO",
      phone4: "0000",
      importOrigin: "pdd",
      status: "TRANSIT",
      eventAt: clock - 5_000_000,
      createdAt: clock - 5_000_000,
      updatedAt: clock - 5_000_000,
    },
  });
  remoteStore.set(remoteMetaId, {
    recordId: remoteMetaId,
    type: "express_metadata",
    revision: 3,
    changedAt: clock - 1_500_000,
    editedAt: clock - 1_500_000,
    lifecycle: "active",
    historyAt: 0,
    deleted: false,
    payload: {
      waybill: remotePddWaybill,
      anchorAt: clock - 2_000_000,
      productName: "云端同步保温杯",
      productNameObservedAt: clock - 1_500_000,
      productImageUrl: "https://img.pddpic.com/mms-material-img/test-cup.webp",
    },
  });
  remoteStore.set(remoteLinkId, {
    recordId: remoteLinkId,
    type: "express_pdd_link",
    revision: 3,
    changedAt: clock - 1_500_000,
    editedAt: clock - 1_500_000,
    lifecycle: "active",
    historyAt: 0,
    deleted: false,
    payload: {
      waybill: remotePddWaybill,
      anchorAt: clock - 2_000_000,
      terminalAt: 0,
      shippingId: "123456789",
      privacyExtension: "0073",
      observedAt: clock - 1_500_000,
    },
  });
  remoteStore.set(remotePickupId, {
    recordId: remotePickupId,
    type: "parcel_pickup",
    revision: 3,
    changedAt: clock - 800_000,
    editedAt: clock - 800_000,
    lifecycle: "active",
    historyAt: 0,
    deleted: false,
    payload: {
      brandId: "duoduo",
      code: "7-7-707",
      location: "南门多多驿站",
      capturedAt: clock - 800_000,
      note: "帮拿快递",
    },
  });

  const receivedMutations: Array<Record<string, unknown>> = [];
  const pullBodies: Array<Record<string, unknown>> = [];
  const mutateTopKeys: string[][] = [];

  const sessionMeta = () => ({
    ok: true,
    schemaVersion: 1,
    ownerId,
    endpointId,
    generation: 1,
    enabled: true,
    epoch,
    cursor: serverCursor,
    nextSequence: serverSequence + 1,
    expressParcelDetailsSupported: true,
    expressTitleClockSupported: true,
    expressWatchFeedbackSupported: true,
  });

  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    if (path.endsWith("/scripting-parcels/session")) {
      return { ok: true, status: 200, text: async () => JSON.stringify(sessionMeta()) };
    }
    if (path.endsWith("/scripting-parcels/pull")) {
      pullBodies.push(body);
      const allRecords = [...remoteStore.values()];
      if (body.epoch === "") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              ...sessionMeta(),
              mode: "snapshot",
              reset: true,
              hasMore: true,
              pageToken: "page-2",
              records: allRecords.slice(0, 2),
            }),
        };
      }
      if (body.pageToken === "page-2") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              ...sessionMeta(),
              mode: "snapshot",
              reset: true,
              hasMore: false,
              pageToken: null,
              records: allRecords.slice(2),
            }),
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            ...sessionMeta(),
            mode: "delta",
            reset: false,
            hasMore: false,
            pageToken: null,
            records: [],
          }),
      };
    }
    if (path.endsWith("/scripting-parcels/mutate")) {
      mutateTopKeys.push(Object.keys(body).sort());
      // Enforce Worker validateCloudMutations forbidden top-level keys!
      for (const forbidden of ["includeEditTime", "includeExpressNotes", "includeParcelHandoffs", "includeExpressProductImage", "includeJdOrderImages"]) {
        assert.equal(Object.hasOwn(body, forbidden), false, `mutate must not send ${forbidden}`);
      }
      const [mutation] = body.mutations as Array<Record<string, unknown>>;
      assert.ok(mutation);
      if (mutation.type === "express_metadata") {
        assert.equal(
          Object.hasOwn((mutation.payload as Record<string, unknown>) || {}, "productImageUrl"),
          false,
          "A legacy Worker cannot accept image uploads from Scripting",
        );
      }
      receivedMutations.push(mutation);
      serverSequence = Number(body.sequence);
      serverCursor += 1;
      const rev = serverCursor;
      const recordId = String(mutation.recordId);
      const isDelete = mutation.operation === "delete";
      if (isDelete) {
        const prev = remoteStore.get(recordId) || { lifecycle: "active", historyAt: 0, type: mutation.type };
        remoteStore.set(recordId, {
          ...prev,
          recordId,
          revision: rev,
          changedAt: clock,
          editedAt: mutation.editedAt,
          deleted: true,
          reason: "user",
        });
      } else {
        remoteStore.set(recordId, {
          recordId,
          type: mutation.type,
          revision: rev,
          changedAt: clock,
          editedAt: mutation.editedAt,
          lifecycle: mutation.lifecycle,
          historyAt: mutation.historyAt,
          deleted: false,
          payload: mutation.payload,
        });
      }
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            ...sessionMeta(),
            sequence: serverSequence,
            nextSequence: serverSequence + 1,
            results: [
              {
                mutationId: mutation.mutationId,
                recordId,
                revision: rev,
                deleted: isDelete,
                cursor: rev,
                editedAt: mutation.editedAt,
              },
            ],
          }),
      };
    }
    throw new Error(`Unhandled route: ${path}`);
  }) as typeof fetch;

  await synchronizeParcelCloudRecords();

  // Verify pull capability flags
  assert.ok(pullBodies.length >= 3, "session ran 2 snapshot pages + delta pull");
  for (const flag of [
    "includeEditTime",
    "includeExpressNotes",
    "includeExpressMetadata",
    "includeExpressTitleClock",
    "includeExpressPddLink",
    "includeParcelHandoffs",
    "includeParcelCodeNotes",
    "includePdd",
    "includeVivoDouyin",
    "includeExpressWatchFeedback",
  ]) {
    assert.equal(pullBodies[0]![flag], true, `pull includes ${flag}`);
  }

  // Verify inbound records merged into AppState & shared cache while respecting tombstones
  const syncedApp = loadState(clock);
  assert.ok(
    syncedApp.shipments.some((row) => row.pddCloudOrigin?.waybill === remotePddWaybill),
    "remote PDD express parcel was imported locally",
  );
  assert.equal(
    syncedApp.shipments.some((row) => row.identity.sourceId === deletedPddWaybill),
    false,
    "tombstoned PDD parcel was NOT resurrected",
  );
  assert.ok(
    syncedApp.pickupCodeRecords?.some(
      (item) => item.kind === "pickup" && item.platform === "pinduoduo" && item.code === "7-7-707" && item.note === "帮拿快递",
    ),
    "remote duoduo standalone pickup mapped to local pinduoduo PickupCodeRecord",
  );

  const localCred = gatewayCredentialForLocalCache();
  assert.ok(localCred);
  const cachedMeta = readCachedCloudParcelMetadata(localCred.scope, remotePddWaybill);
  assert.equal(cachedMeta?.productName, "云端同步保温杯");
  assert.equal(cachedMeta?.productImageURL, "https://img.pddpic.com/mms-material-img/test-cup.webp");
  assert.equal(pullBodies[0]!.includePddPrivacyExtension, true);
  assert.equal(readCachedParcelCloudPddLink(localCred.scope, remotePddWaybill)?.privacyExtension, "0073");
  assert.equal(readCachedParcelCloudPddLink(localCred.scope, remotePddWaybill)?.shippingId, "123456789");

  // Verify outbound mutations covered all local changes with deterministic IDs & valid payloads
  const byType = new Map<string, Array<Record<string, unknown>>>();
  for (const m of receivedMutations) {
    const list = byType.get(String(m.type)) || [];
    list.push(m);
    byType.set(String(m.type), list);
  }

  // Outbound PDD express + tombstone deletion
  const expressMutations = byType.get("express") || [];
  assert.ok(
    expressMutations.some(
      (m) => m.operation === "put" && (m.payload as Record<string, unknown>)?.waybill === localPddWaybill &&
        (m.payload as Record<string, unknown>)?.importOrigin === "pdd",
    ),
    "local PDD parcel exported as express(importOrigin=pdd)",
  );
  assert.ok(
    expressMutations.some((m) => m.operation === "delete" && m.recordId === deletedPddExpressId),
    "local cloudPddTombstone deleted remote PDD express record",
  );

  // Outbound express_pdd_link
  const pddLinkMutation = (byType.get("express_pdd_link") || [])[0];
  assert.ok(pddLinkMutation);
  assert.equal(pddLinkMutation.recordId, workerUuidV5("parcel-pdd-link:", localPddWaybill));
  assert.equal((pddLinkMutation.payload as Record<string, unknown>).privacyExtension, "0042");
  assert.equal((pddLinkMutation.payload as Record<string, unknown>).shippingId, "987654321");

  // Legacy sessions still accept the name and estimate without the image.
  const metaMutation = (byType.get("express_metadata") || [])[0];
  assert.ok(metaMutation);
  assert.equal(metaMutation.recordId, workerUuidV5("parcel-metadata:", localPddWaybill));
  assert.equal((metaMutation.payload as Record<string, unknown>).productName, "人体工学键盘");
  assert.equal((metaMutation.payload as Record<string, unknown>).productNameObservedAt, clock - 600_000);
  assert.equal((metaMutation.payload as Record<string, unknown>).deliveryEstimate, "预计11月28日送达");

  // Outbound express_note
  const noteMutation = (byType.get("express_note") || [])[0];
  assert.ok(noteMutation);
  assert.equal((noteMutation.payload as Record<string, unknown>).subject, `waybill:${localPddWaybill}`);
  assert.equal((noteMutation.payload as Record<string, unknown>).note, "放丰巢柜");

  // Outbound parcel_pickup (pinduoduo -> duoduo) & parcel_handoff (expiresAt = windowEndAt + 3_600_000)
  const pickupMutation = (byType.get("parcel_pickup") || []).find(
    (m) => (m.payload as Record<string, unknown>)?.code === "DD-88-102",
  );
  assert.ok(pickupMutation);
  assert.equal((pickupMutation.payload as Record<string, unknown>).brandId, "duoduo");
  const handoffMutation = (byType.get("parcel_handoff") || [])[0];
  assert.ok(handoffMutation);
  assert.equal(
    (handoffMutation.payload as Record<string, unknown>).expiresAt,
    clock + 7_200_000 + 3_600_000,
  );

  // Outbound express_watch_feedback
  const watchFeedbackMutation = (byType.get("express_watch_feedback") || [])[0];
  assert.ok(watchFeedbackMutation);
  assert.equal(watchFeedbackMutation.recordId, workerUuidV5("parcel-watch-feedback:", watchWaybill));
  assert.equal(watchFeedbackMutation.lifecycle, "active");
  assert.equal(watchFeedbackMutation.historyAt, 0);
  assert.equal((watchFeedbackMutation.payload as Record<string, unknown>).action, "completed");
  assert.equal((watchFeedbackMutation.payload as Record<string, unknown>).watchRecordId, watchUuid);

  // 5. Local delete of synced standalone pickup emits operation="delete", and inbound watch deletion removes watch row
  receivedMutations.length = 0;
  clock += 10_000;
  deleteIndependentParcelCode(remotePickupId, clock);
  const watchDeleteId = workerUuidV5("parcel-watch-feedback:", watchWaybill);
  serverCursor += 1;
  remoteStore.set(watchDeleteId, {
    recordId: watchDeleteId,
    type: "express_watch_feedback",
    revision: serverCursor,
    changedAt: clock,
    editedAt: clock,
    lifecycle: "active",
    historyAt: 0,
    deleted: false,
    payload: {
      waybill: watchWaybill,
      watchRecordId: watchUuid,
      action: "deleted",
      actedAt: clock,
    },
  });
  // Override delta pull to deliver the new remote watch_feedback deletion
  const baseFetch = globalThis.fetch;
  let deliveredDelta = false;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    if (path.endsWith("/scripting-parcels/pull") && !deliveredDelta) {
      deliveredDelta = true;
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            ...sessionMeta(),
            mode: "delta",
            reset: false,
            hasMore: false,
            pageToken: null,
            records: [remoteStore.get(watchDeleteId)],
          }),
      };
    }
    return baseFetch(url, init);
  }) as typeof fetch;

  await synchronizeParcelCloudRecords();
  assert.ok(
    receivedMutations.some((m) => m.recordId === remotePickupId && m.operation === "delete"),
    "deleting synced standalone pickup pushes delete tombstone to cloud",
  );
  const afterRemoteWatchDelete = loadState(clock);
  assert.equal(
    afterRemoteWatchDelete.shipments.some((row) => row.identity.id === `watch:${watchUuid}`),
    false,
    "remote express_watch_feedback(deleted) removes local watch: row",
  );
  assert.equal(
    afterRemoteWatchDelete.watchFeedback?.find((f) => f.waybill === watchWaybill)?.action,
    "deleted",
  );

  // 6. Verify 409 endpoint_generation_conflict preserves baseRevision === 0 local unsynced edits!
  const snapshotBeforeConflict = readParcelCloudState(scope);
  const newEditId = workerUuidV5("parcel-metadata:", "SF999999999999");
  const withNewEdit = prepareParcelBatch(
    {
      ...snapshotBeforeConflict,
      edits: {
        [newEditId]: {
          mutationId: "33333333-4444-4555-8666-777777777777",
          recordId: newEditId,
          type: "express_metadata",
          editedAt: clock + 1,
          lifecycle: "active",
          historyAt: 0,
          payload: { waybill: "SF999999999999", anchorAt: clock - 10_000, productName: "未上云新件", productNameObservedAt: clock },
        },
      },
    },
    "44444444-5555-4666-8777-888888888888",
  );
  assert.ok(withNewEdit.batch);
  assert.equal(withNewEdit.batch.mutations[0].baseRevision, 0);
  const recovered = recoverParcelConflict(withNewEdit, withNewEdit.batch, {
    ok: false,
    error: "endpoint_generation_conflict",
    requestId: withNewEdit.batch.requestId,
    sequence: withNewEdit.batch.sequence,
    requestGeneration: withNewEdit.batch.generation,
    ownerId,
    endpointId,
  });
  assert.equal(recovered.session, undefined);
  assert.equal(recovered.edits[newEditId]?.requiresExisting, undefined, "baseRevision=0 edit must NOT be marked requiresExisting");
});

test("§3.8: raw brand meal pickup codes across all dark/default/island surfaces & adaptive express codes", () => {
  assert.equal("legibleCodeOnDark" in appearanceModule, false, "legibleCodeOnDark must be completely removed");
  const cardSource = readFileSync(new URL("../components/ParcelLiveActivityCard.tsx", import.meta.url), "utf8");
  const liveActivitySource = readFileSync(new URL("../live_activity.tsx", import.meta.url), "utf8");
  assert.equal(cardSource.includes("legibleCodeOnDark"), false);
  assert.equal(liveActivitySource.includes("legibleCodeOnDark"), false);
  assert.match(liveActivitySource, /const compactCodeColor = palette\.code;/);

  type VNode = { type: string; props: Record<string, unknown>; children: unknown[] };
  const findMatchingBrace = (source: string, openBraceIndex: number): number => {
    let depth = 0;
    let i = openBraceIndex;
    while (i < source.length) {
      const ch = source[i];
      if (ch === "'" || ch === '"' || ch === "`") {
        const quote = ch;
        i += 1;
        while (i < source.length) {
          if (source[i] === "\\") {
            i += 2;
            continue;
          }
          if (quote === "`" && source[i] === "$" && source[i + 1] === "{") {
            i = findMatchingBrace(source, i + 1) + 1;
            continue;
          }
          if (source[i] === quote) {
            i += 1;
            break;
          }
          i += 1;
        }
        continue;
      }
      if (ch === "/" && source[i + 1] === "/") {
        const nl = source.indexOf("\n", i + 2);
        i = nl === -1 ? source.length : nl + 1;
        continue;
      }
      if (ch === "/" && source[i + 1] === "*") {
        const end = source.indexOf("*/", i + 2);
        i = end === -1 ? source.length : end + 2;
        continue;
      }
      if (ch === "{") depth += 1;
      else if (ch === "}") {
        depth -= 1;
        if (depth === 0) return i;
      }
      i += 1;
    }
    throw new Error(`Unclosed brace at ${openBraceIndex}`);
  };
  const lowerTsxJsx = (source: string): string => {
    const parseElement = (start: number): { code: string; end: number } | null => {
      if (source.startsWith("<>", start)) {
        const children = parseChildren(start + 2, "");
        return { code: `__h("Fragment", {}, ${children.items.join(", ")})`, end: children.end };
      }
      const tagMatch = /^<([A-Z][A-Za-z0-9]*)\b/.exec(source.slice(start));
      if (!tagMatch) return null;
      const tagName = tagMatch[1]!;
      let i = start + tagMatch[0].length;
      const propParts: string[] = [];
      let currentObjEntries: string[] = [];
      const flushObj = () => {
        if (currentObjEntries.length > 0) {
          propParts.push(`{ ${currentObjEntries.join(", ")} }`);
          currentObjEntries = [];
        }
      };
      while (i < source.length) {
        while (i < source.length && /\s/.test(source[i]!)) i += 1;
        if (source.startsWith("/>", i)) {
          flushObj();
          const propsExpr = propParts.length === 0 ? "{}" : propParts.length === 1 ? propParts[0]! : `Object.assign({}, ${propParts.join(", ")})`;
          return { code: `__h(${tagName}, ${propsExpr})`, end: i + 2 };
        }
        if (source[i] === ">") {
          flushObj();
          const propsExpr = propParts.length === 0 ? "{}" : propParts.length === 1 ? propParts[0]! : `Object.assign({}, ${propParts.join(", ")})`;
          const children = parseChildren(i + 1, tagName);
          const childSuffix = children.items.length > 0 ? `, ${children.items.join(", ")}` : "";
          return { code: `__h(${tagName}, ${propsExpr}${childSuffix})`, end: children.end };
        }
        if (source.startsWith("{...", i)) {
          flushObj();
          const close = findMatchingBrace(source, i);
          propParts.push(lowerTsxJsx(source.slice(i + 4, close)));
          i = close + 1;
          continue;
        }
        const attrMatch = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(source.slice(i));
        if (!attrMatch) throw new Error(`Unexpected JSX attribute near: ${source.slice(i, i + 40)}`);
        const attrName = attrMatch[1]!;
        i += attrName.length;
        if (source[i] === "=") {
          i += 1;
          if (source[i] === "{") {
            const close = findMatchingBrace(source, i);
            currentObjEntries.push(`${attrName}: (${lowerTsxJsx(source.slice(i + 1, close))})`);
            i = close + 1;
          } else if (source[i] === '"' || source[i] === "'") {
            const q = source[i]!;
            let endQ = i + 1;
            while (endQ < source.length && source[endQ] !== q) {
              if (source[endQ] === "\\") endQ += 2;
              else endQ += 1;
            }
            currentObjEntries.push(`${attrName}: ${source.slice(i, endQ + 1)}`);
            i = endQ + 1;
          } else {
            throw new Error(`Unsupported JSX attribute value near: ${source.slice(i, i + 30)}`);
          }
        } else {
          currentObjEntries.push(`${attrName}: true`);
        }
      }
      throw new Error(`Unclosed JSX opening tag <${tagName}`);
    };
    const parseChildren = (start: number, expectedTag: string): { items: string[]; end: number } => {
      const closeToken = expectedTag ? `</${expectedTag}>` : "</>";
      const items: string[] = [];
      let i = start;
      let textStart = start;
      const flushText = (endIdx: number) => {
        const raw = source.slice(textStart, endIdx);
        const trimmed = raw.replace(/^\s*\n\s*/g, "").replace(/\s*\n\s*$/g, "");
        if (trimmed) items.push(JSON.stringify(trimmed));
      };
      while (i < source.length) {
        if (source.startsWith(closeToken, i)) {
          flushText(i);
          return { items, end: i + closeToken.length };
        }
        if (source[i] === "{") {
          flushText(i);
          const close = findMatchingBrace(source, i);
          const inner = source.slice(i + 1, close).trim();
          if (inner && !/^\/\*[\s\S]*\*\/$/.test(inner)) {
            items.push(`(${lowerTsxJsx(inner)})`);
          }
          i = close + 1;
          textStart = i;
          continue;
        }
        if (source[i] === "<" && (source.startsWith("<>", i) || /^<[A-Z]/.test(source.slice(i)))) {
          flushText(i);
          const childEl = parseElement(i);
          if (!childEl) throw new Error(`Failed to parse child JSX at ${source.slice(i, i + 30)}`);
          items.push(childEl.code);
          i = childEl.end;
          textStart = i;
          continue;
        }
        i += 1;
      }
      throw new Error(`Missing closing tag ${closeToken}`);
    };
    let out = "";
    let i = 0;
    while (i < source.length) {
      const ch = source[i]!;
      if (ch === "'" || ch === '"' || ch === "`") {
        const q = ch;
        let j = i + 1;
        while (j < source.length) {
          if (source[j] === "\\") {
            j += 2;
            continue;
          }
          if (q === "`" && source[j] === "$" && source[j + 1] === "{") {
            const close = findMatchingBrace(source, j + 1);
            out += source.slice(i, j + 2) + lowerTsxJsx(source.slice(j + 2, close)) + "}";
            i = close + 1;
            j = i;
            continue;
          }
          if (source[j] === q) {
            j += 1;
            break;
          }
          j += 1;
        }
        out += source.slice(i, j);
        i = j;
        continue;
      }
      if (ch === "/" && source[i + 1] === "/") {
        const nl = source.indexOf("\n", i + 2);
        const end = nl === -1 ? source.length : nl + 1;
        out += source.slice(i, end);
        i = end;
        continue;
      }
      if (ch === "/" && source[i + 1] === "*") {
        const endComment = source.indexOf("*/", i + 2);
        const end = endComment === -1 ? source.length : endComment + 2;
        out += source.slice(i, end);
        i = end;
        continue;
      }
      const prev = i > 0 ? source[i - 1]! : "";
      if (ch === "<" && !/[A-Za-z0-9_$]/.test(prev) && (source.startsWith("<>", i) || /^<[A-Z][A-Za-z0-9]*\b/.test(source.slice(i)))) {
        const el = parseElement(i);
        if (el) {
          out += el.code;
          i = el.end;
          continue;
        }
      }
      out += ch;
      i += 1;
    }
    return out;
  };
  const bodySlice = cardSource.slice(cardSource.indexOf("export const PIPI_CARD = {")).replace(/^export /gm, "");
  const compiledJs = stripTypeScriptTypes(lowerTsxJsx(bodySlice));
  const h = (type: string, props: Record<string, unknown>, ...children: unknown[]): VNode => ({
    type,
    props: props ?? {},
    children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false),
  });
  const renderCard = Function(
    "__h",
    "Button",
    "Circle",
    "HStack",
    "Image",
    "Link",
    "Rectangle",
    "Spacer",
    "Text",
    "VStack",
    "ZStack",
    "MEAL_ARTWORK_TOKENS",
    "PARCEL_LOCK_SCREEN_BOX",
    "PICKUP_CARD_FOREGROUND",
    "parcelCardArtwork",
    "pickupCardAppearance",
    "pickupCardPalette",
    "formatCjkSpacing",
    "parcelPickupSubtitle",
    "Script",
    "FileManager",
    "UIImage",
    "gradient",
    `${compiledJs}\nreturn ParcelLiveActivityCard;`,
  )(
    h,
    "Button",
    "Circle",
    "HStack",
    "Image",
    "Link",
    "Rectangle",
    "Spacer",
    "Text",
    "VStack",
    "ZStack",
    MEAL_ARTWORK_TOKENS,
    PARCEL_LOCK_SCREEN_BOX,
    PICKUP_CARD_FOREGROUND,
    parcelCardArtwork,
    pickupCardAppearance,
    pickupCardPalette,
    formatCjkSpacing,
    parcelPickupSubtitle,
    { directory: "/bundle" },
    { isFileSync: () => false },
    { fromFile: () => null },
    (_kind: string, spec: unknown) => spec,
  ) as (props: {
    data: Record<string, unknown>;
    imageRoot: string;
    width?: number;
    lockScreen?: boolean;
    lockScreenStyle?: string;
    expanded?: boolean;
  }) => VNode;

  const findCodeTextColor = (node: unknown, targetText: string): string | undefined => {
    if (!node || typeof node !== "object") return undefined;
    const vnode = node as VNode;
    if (vnode.type === "Text" && vnode.children.includes(targetText)) {
      return String(vnode.props.foregroundStyle ?? "");
    }
    for (const child of vnode.children ?? []) {
      const found = findCodeTextColor(child, targetText);
      if (found) return found;
    }
    for (const val of Object.values(vnode.props ?? {})) {
      if (val && typeof val === "object" && "content" in (val as Record<string, unknown>)) {
        const found = findCodeTextColor((val as { content: unknown }).content, targetText);
        if (found) return found;
      }
    }
    return undefined;
  };

  const mealRules = JSON.parse(readFileSync(new URL("../../../pickup-rules.json", import.meta.url), "utf8"));
  for (const [brandId, title] of [
    ["jpgcoffee", "冷萃"],
    ["taikechayuan", "招牌奶茶"],
    ["chayanyuese", "幽兰拿铁"],
    ["baozhugong", "老红糖珍珠奶茶"],
    ["kudi", "生椰拿铁"],
    ["gridcoffee", "黑咖啡"],
    ["ruixing", "生椰拿铁"],
    ["xingbake", "拿铁"],
    ["guming", "芝士葡萄"],
  ] as const) {
    const mealStyle = resolvePickupVisualStyle(mealRules, { brandId, productName: title, evidenceText: "" });
    const rawCodeColor = mealStyle.codeColor;
    const data = { kind: "meal" as const, title, location: "测试店", code: "A806", mealBrandId: brandId, mealStyle };
    const palette = pickupCardPalette(data);

    // Compact Dynamic Island trailing code, lockscreen default, Smart Stack, expanded Island, and black lockscreen all use raw meal.codeColor
    assert.equal(palette.code, rawCodeColor, `${brandId} palette.code (compact Island & Smart Stack) equals raw codeColor`);
    assert.equal(pickupCardAppearance(palette, undefined).code, rawCodeColor, `${brandId} default lockscreen code equals raw codeColor`);
    assert.equal(pickupCardAppearance(palette, "dynamic").code, rawCodeColor, `${brandId} dynamic lockscreen code equals raw codeColor`);
    assert.equal(pickupCardAppearance(palette, "black").code, rawCodeColor, `${brandId} black lockscreen / expanded Island code equals raw codeColor`);

    const lockDefaultTree = renderCard({ data, imageRoot: "/art", width: 365, lockScreen: true });
    const smartStackSubtree = (lockDefaultTree.props.background as { content: VNode }).content;
    const mainCardSubtree = lockDefaultTree.children[0];
    assert.equal(findCodeTextColor(mainCardSubtree, "A806"), rawCodeColor, `${brandId} rendered lockscreen default code`);
    assert.equal(findCodeTextColor(smartStackSubtree, "A806"), rawCodeColor, `${brandId} rendered Smart Stack code`);

    const expandedTree = renderCard({ data, imageRoot: "/art", width: 365, expanded: true });
    assert.equal(findCodeTextColor(expandedTree, "A806"), rawCodeColor, `${brandId} rendered expanded Dynamic Island code`);

    const blackLockTree = renderCard({ data, imageRoot: "/art", width: 365, lockScreen: true, lockScreenStyle: "black" });
    assert.equal(findCodeTextColor(blackLockTree.children[0], "A806"), rawCodeColor, `${brandId} rendered black lockscreen code`);

    // White lockscreen style stays unchanged: >= 3:1 against white keeps brand codeColor, < 3:1 uses #111111
    const expectedWhiteCode = wcagContrast(rawCodeColor, 0xffffff) >= 3 ? rawCodeColor : "#111111";
    assert.equal(pickupCardAppearance(palette, "white").code, expectedWhiteCode, `${brandId} white lockscreen style unchanged`);
  }

  // Express codes equal the gradient-adjusted parcelCardPalette code without extra 4.5:1 brightening
  for (const carrierIcon of ["sf", "jd", "yto", "danniao", "ems", "sto", "yd"] as const) {
    const expressCard = { ...PARCEL_ACTIVITY_PREVIEW, code: "12-3-4567", carrierIcon };
    const accent = parcelCardArtwork(expressCard).accent!;
    assert.ok(accent, `expected accent for ${carrierIcon}`);
    const expectedExpressCode = parcelCardPalette(accent).code;
    if (carrierIcon === "sf") {
      assert.equal(expectedExpressCode.toLowerCase(), "#ea3b42", "SF uses the shared card contrast range");
    }
    if (carrierIcon === "jd") {
      assert.equal(expectedExpressCode.toLowerCase(), "#e93937", "JD uses the shared card contrast range");
    }
    const pal = pickupCardPalette(expressCard);
    assert.equal(pal.code, expectedExpressCode, `${carrierIcon} compact Island & Smart Stack code equals parcelCardPalette.code`);
    assert.equal(pickupCardAppearance(pal, undefined).code, expectedExpressCode);
    assert.equal(pickupCardAppearance(pal, "black").code, expectedExpressCode);

    const inApp = renderCard({ data: expressCard, imageRoot: "/art", width: 365 });
    assert.equal(findCodeTextColor(inApp, expressCard.code), expectedExpressCode, `${carrierIcon} rendered in-app card`);
    const lockTree = renderCard({ data: expressCard, imageRoot: "/art", width: 365, lockScreen: true });
    const smartStackNode = (lockTree.props.background as { content: VNode }).content;
    assert.equal(findCodeTextColor(lockTree.children[0], expressCard.code), expectedExpressCode, `${carrierIcon} rendered lockscreen default`);
    assert.equal(findCodeTextColor(smartStackNode, expressCard.code), expectedExpressCode, `${carrierIcon} rendered Smart Stack`);
    const expandedExpress = renderCard({ data: expressCard, imageRoot: "/art", width: 365, expanded: true });
    assert.equal(findCodeTextColor(expandedExpress, expressCard.code), expectedExpressCode, `${carrierIcon} rendered expanded Dynamic Island`);

    const whiteCode = pickupCardAppearance(pal, "white").code;
    const readableOnWhite = wcagContrast(expectedExpressCode, 0xffffff) >= 3;
    assert.equal(whiteCode, readableOnWhite ? expectedExpressCode : "#111111", `${carrierIcon} white lockscreen`);
    assert.equal(pickupCardAppearance({ ...pal, code: "#FFFF99" }, "white").code, "#111111");
  }
});

test("Popup 5 A1 (§6.3): cloud sync express_metadata deliveryEstimate accepts 81..120 code points and omits 121", async () => {
  const buildEstimateOfLength = (targetCodePoints: number): string => {
    const prefix = "预计 12 月 05 日送达（如遇天气原因顺延";
    const suffix = "）送达";
    const padLen = targetCodePoints - [...prefix].length - [...suffix].length;
    assert.ok(padLen > 0);
    const built = `${prefix}${"甲".repeat(padLen)}${suffix}`;
    assert.equal([...built].length, targetCodePoints);
    return built;
  };
  const estimate81 = buildEstimateOfLength(81);
  const estimate120 = buildEstimateOfLength(120);
  const estimate121 = buildEstimateOfLength(121);

  const waybill81 = "SYNTHEST00000081";
  const waybill120 = "SYNTHEST00000120";
  const waybill121 = "SYNTHEST00000121";
  const inbound81 = "SYNTHINB00000081";
  const inbound120 = "SYNTHINB00000120";
  const inbound121 = "SYNTHINB00000121";

  memory.clear();
  resetParcelCloudDeniedBackoffForTests();
  saveGatewayToken("AbCdEfGh_123-456");
  const scope = mealCredentialScope()!;
  const ownerId = "a".repeat(64);
  const endpointId = `scripting-parcel:${"b".repeat(64)}`;
  const epoch = "11111111-2222-4333-8444-555555555555";
  let serverSequence = 0;
  let serverCursor = 10;
  const sessionMeta = () => ({
    ok: true,
    schemaVersion: 1,
    enabled: true,
    ownerId,
    endpointId,
    epoch,
    generation: 1,
    nextSequence: serverSequence + 1,
    expressParcelDetailsSupported: true,
    expressTitleClockSupported: true,
    cursor: serverCursor,
  });

  const makeLocalShipment = (waybill: string, estimateText?: string, manualTitle?: string) => ({
    identity: {
      id: `interface5:manual:${waybill}`,
      bindingSource: "interface5" as const,
      sourceOwner: "manual",
      sourceId: waybill,
      courierCode: "YTO",
      companyName: "圆通速递",
      manuallyAdded: true,
      createdAtMs: clock - 3_600_000,
    },
    timeline: {
      provider: "v6_query",
      waybill,
      courierCode: "YTO",
      companyName: "圆通速递",
      semantic: "TRANSIT" as const,
      structuredStatus: true,
      statusEventAtMs: clock - 1_800_000,
      latestTimeText: "2026-11-26 09:30:00",
      latestDetail: "快件运输中",
      successAtMs: clock - 1_800_000,
      tracks: [{ timeText: "2026-11-26 09:30:00", timeMs: clock - 1_800_000, detail: "快件运输中", statusCode: "TRANSIT", raw: {} }],
    },
    ...(estimateText || manualTitle
      ? {
          platformFields: {
            waybill,
            waybillGeneration: 0,
            ...(manualTitle ? { manualTitle, manualTitleEditedAtMs: clock - 600_000 } : {}),
            ...(estimateText ? { estimate: { text: estimateText, source: "pinduoduo" as const, capturedAtMs: clock - 600_000 } } : {}),
          },
        }
      : {}),
    updatedAtMs: clock - 600_000,
  });

  saveState({
    ...emptyState(),
    shipments: [
      makeLocalShipment(waybill81, estimate81),
      makeLocalShipment(waybill120, estimate120),
      makeLocalShipment(waybill121, estimate121, "保留商品名"),
      makeLocalShipment(inbound81, estimate81),
      makeLocalShipment(inbound120, estimate120),
    ],
  }, clock);

  const inboundRecords = [
    [inbound81, estimate81, 1],
    [inbound120, estimate120, 2],
  ].map(([waybill, estimate, rev]) => ({
    recordId: parcelDetailRecordId("parcel-metadata:", String(waybill)),
    type: "express_metadata",
    revision: Number(rev),
    changedAt: clock - 10_000,
    editedAt: clock - 10_000,
    lifecycle: "active",
    historyAt: 0,
    deleted: false,
    payload: {
      waybill,
      anchorAt: clock - 3_600_000,
      deliveryEstimate: estimate,
      deliveryEstimateObservedAt: clock - 10_000,
    },
  }));

  const queuedPayloads = new Map<string, Record<string, unknown>>();
  let snapshotServed = false;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (path.endsWith("/scripting-parcels/session")) {
      return { ok: true, status: 200, text: async () => JSON.stringify(sessionMeta()) };
    }
    if (path.endsWith("/scripting-parcels/pull")) {
      if (!snapshotServed) {
        snapshotServed = true;
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              ...sessionMeta(),
              mode: "snapshot",
              reset: true,
              hasMore: false,
              pageToken: null,
              records: inboundRecords,
            }),
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            ...sessionMeta(),
            mode: "delta",
            reset: false,
            hasMore: false,
            pageToken: null,
            records: [],
          }),
      };
    }
    if (path.endsWith("/scripting-parcels/mutate")) {
      const [mutation] = body.mutations as Array<Record<string, unknown>>;
      if (mutation.type === "express_metadata" && mutation.payload) {
        const payload = mutation.payload as Record<string, unknown>;
        queuedPayloads.set(String(payload.waybill), payload);
      }
      serverSequence = Number(body.sequence);
      serverCursor += 1;
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            ...sessionMeta(),
            sequence: serverSequence,
            nextSequence: serverSequence + 1,
            results: [{
              mutationId: mutation.mutationId,
              recordId: mutation.recordId,
              revision: serverCursor,
              deleted: false,
              cursor: serverCursor,
              editedAt: mutation.editedAt,
            }],
          }),
      };
    }
    throw new Error(`Unhandled route: ${path}`);
  }) as typeof fetch;

  await synchronizeParcelCloudRecords();

  const localCred = gatewayCredentialForLocalCache()!;
  assert.equal(readCachedCloudParcelMetadata(localCred.scope, inbound81)?.deliveryEstimate, estimate81);
  assert.equal(readCachedCloudParcelMetadata(localCred.scope, inbound120)?.deliveryEstimate, estimate120);
  assert.equal(queuedPayloads.has(inbound81), false, "81-char remote estimate recognized as converged without redundant re-upload");
  assert.equal(queuedPayloads.has(inbound120), false, "120-char remote estimate recognized as converged without redundant re-upload");

  assert.equal(queuedPayloads.get(waybill81)?.deliveryEstimate, estimate81, "81-char outbound deliveryEstimate synced");
  assert.equal(queuedPayloads.get(waybill120)?.deliveryEstimate, estimate120, "120-char outbound deliveryEstimate synced");
  assert.equal(queuedPayloads.get(waybill121)?.productName, "保留商品名", "other metadata fields still sync when estimate > 120");
  assert.equal(Object.hasOwn(queuedPayloads.get(waybill121) ?? {}, "deliveryEstimate"), false, "121-char outbound deliveryEstimate omitted");
});

test("Task B #4, #5, #11, #15 & §9.5 #7 ②: HIG layout & Live Activity invariants", () => {
  const fabSource = readFileSync(new URL("../components/TabFloatingActionButton.tsx", import.meta.url), "utf8");
  const cardSource = readFileSync(new URL("../components/ParcelLiveActivityCard.tsx", import.meta.url), "utf8");
  assert.match(fabSource, /export const TAB_FAB_SCROLL_INSET = 104;/);
  assert.match(fabSource, /UIGlass\.clear\(\)\.interactive\(true\)/);
  assert.equal(EMPTY_WIDGET_TEXT_COLOR, "secondaryLabel");

  const compactSmall = smallWidgetLayout(148, 148);
  const regularSmall = smallWidgetLayout(170, 170);
  assert.equal(compactSmall.outerPadding, 10);
  assert.equal(compactSmall.pillHeight, 30);
  assert.equal(regularSmall.outerPadding, 12);
  assert.equal(regularSmall.pillHeight, 32);

  // AGENTS.md §15: visual card & capsule height contract remains untouched
  assert.match(cardSource, /\bheight:\s*132,/);
  assert.match(cardSource, /\bcapsuleHeight:\s*35,/);
  assert.match(cardSource, /minHeight:\s*44/);

  // §9.5 #7 ②: whitespace-only meal code trims cleanly before fallback
  assert.equal(
    parcelActivityCompactText({ kind: "meal", code: "   ", title: "幽兰拿铁", mealBrandId: "chayanyuese" }),
    "幽兰拿铁",
  );
  assert.equal(
    parcelActivityCompactText({ kind: "meal", code: "   ", title: "美式咖啡", mealBrandId: "ruixing" }),
    "待取餐",
  );
});

test("Residual fixes: §9.2 #8 rebase + deferred route, §9.2 #11 QR downscale, §9.5 #1 90d/500 pruning, M-08 backoff", async () => {
  // 1. §9.5 #1: prunePickupCodeRecords keeps active items, drops >90d history, caps history at 500
  const baseNow = NOW;
  const activeItem = { id: "active-1", kind: "pickup" as const, platform: "cainiao" as const, code: "1-1-1", capturedAtMs: baseNow - 200 * 86_400_000 };
  const expired91d = { id: "old-91d", kind: "pickup" as const, platform: "cainiao" as const, code: "2-2-2", capturedAtMs: baseNow - 95 * 86_400_000, completedAtMs: baseNow - 91 * 86_400_000 };
  const history505 = Array.from({ length: 505 }, (_, i) => ({
    id: `hist-${i}`,
    kind: "pickup" as const,
    platform: "fengchao" as const,
    code: `C-${i}`,
    capturedAtMs: baseNow - (i + 1) * 1_000,
    completedAtMs: baseNow - (i + 1) * 1_000,
  }));
  const pruned = prunePickupCodeRecords([activeItem, expired91d, ...history505], baseNow)!;
  assert.equal(pruned.length, 1 + 500);
  assert.equal(pruned[0]?.id, "active-1", "active pickup code never expires by 90d history TTL");
  assert.equal(pruned.some((item) => item.id === "old-91d"), false, ">90d completed item pruned");
  assert.equal(pruned.some((item) => item.id === "hist-504"), false, "oldest beyond 500 cap pruned");

  // 2. §9.2 #8: rebaseIndependentTimelines + publishDeferredRoutes preserves carrier recognition & route when user edits note concurrently
  const shipmentId = "interface5:manual:YT777788889999";
  const initialShipment = {
    identity: {
      id: shipmentId,
      bindingSource: "interface5" as const,
      sourceOwner: "manual",
      sourceId: "YT777788889999",
      courierCode: "",
      companyName: "",
      manuallyAdded: true,
      createdAtMs: baseNow - 10_000,
    },
    timeline: {
      provider: "v6_query",
      waybill: "YT777788889999",
      courierCode: "",
      companyName: "",
      semantic: "UNKNOWN" as const,
      structuredStatus: false,
      statusEventAtMs: null,
      latestTimeText: "",
      latestDetail: "",
      successAtMs: baseNow - 10_000,
      tracks: [],
    },
    route: null,
    updatedAtMs: baseNow - 10_000,
  };
  const baseState = saveState({ ...emptyState(), shipments: [initialShipment] }, baseNow - 10_000);
  // User edits note + product name while full refresh is in flight
  setShipmentNote(baseState.shipments[0]!, "放门口地垫", baseNow - 5_000);
  setShipmentProductName(loadState(baseNow - 5_000).shipments[0]!, "咖啡豆", baseNow - 4_000);

  // Full refresh recognizes YTO carrier + stages a deferred Web route
  const routeMutations = new Map();
  const refreshedIncoming = deferIncomingRoute(
    {
      ...baseState.shipments[0]!,
      identity: {
        ...baseState.shipments[0]!.identity,
        courierCode: "YTO",
        companyName: "圆通速递",
        carrierIsBuiltIn: true,
        carrierKuaidi100Code: "yuantong",
      },
      manualTimelines: [{
        provider: "v6_query",
        waybill: "YT777788889999",
        courierCode: "YTO",
        companyName: "圆通速递",
        semantic: "TRANSIT",
        structuredStatus: true,
        statusEventAtMs: baseNow - 2_000,
        latestTimeText: "2026-11-26 09:50:00",
        latestDetail: "圆通揽收",
        successAtMs: baseNow - 2_000,
        tracks: [{ timeText: "2026-11-26 09:50:00", timeMs: baseNow - 2_000, detail: "圆通揽收", statusCode: "TRANSIT", raw: {} }],
      }],
      route: { kind: "web", source: "interface5" },
      updatedAtMs: baseNow - 1_000,
    },
    {
      ...baseState.shipments[0]!,
      route: { kind: "web", source: "interface5" },
    },
    "https://m.kuaidi100.com/result.jsp?nu=YT777788889999",
    baseNow,
    routeMutations,
  );
  const committed = commitRefreshState(
    baseState,
    { ...baseState, shipments: [refreshedIncoming] },
    "interface5",
    baseNow,
  );
  assert.equal(committed.applied, true);
  const published = publishDeferredRoutes(committed.state, routeMutations, baseNow, committed);
  const mergedRow = published.shipments.find((s) => s.identity.id === shipmentId)!;
  assert.equal(mergedRow.identity.courierCode, "YTO", "carrier recognition preserved across concurrent user note edit");
  assert.equal(mergedRow.note, "放门口地垫", "user note preserved");
  assert.equal(mergedRow.platformFields?.manualTitle, "咖啡豆", "user manualTitle preserved");
  assert.deepEqual(mergedRow.route, { kind: "web", source: "interface5" }, "deferred route pointer published despite rebase updatedAtMs bump");
  assert.equal(
    loadShipmentRoute(shipmentId, "interface5", baseNow, "web"),
    "https://m.kuaidi100.com/result.jsp?nu=YT777788889999",
  );

  // 3. §9.2 #11: readMealQRs downscales oversized 3.6MP image via preparingThumbnail before pixel decode
  let thumbnailRequested: { width: number; height: number } | undefined;
  const fakeLargeImage = {
    width: 1320,
    height: 2868,
    scale: 1,
    preparingThumbnail(size: { width: number; height: number }) {
      thumbnailRequested = size;
      return {
        width: size.width,
        height: size.height,
        scale: 1,
        toPixels: () => ({ width: size.width, height: size.height, data: new Uint8Array(size.width * size.height * 4) }),
      } as unknown as UIImage;
    },
    toPixels: () => assert.fail("full 3.6MP pixel buffer should not be decoded when preparingThumbnail succeeds"),
  } as unknown as UIImage;
  assert.deepEqual(readMealQRs(fakeLargeImage), []);
  assert.ok(thumbnailRequested && Math.max(thumbnailRequested.width, thumbnailRequested.height) <= 1440);

  // 4. M-08: cross-process mealRulesRetryNotBeforeMs survives process reset within 30s window & skips unchanged table write
  memory.clear();
  resetCarrierAuthorityRuntimeForTesting();
  saveGatewayToken("AbCdEfGh_123-456");
  const tablePayload = {
    schemaVersion: 2,
    version: "carrier-m08-test",
    source: "m08-test",
    entries: activeCarrierQueryRecords().map((r) => ({
      standardCode: r.standardCode,
      displayName: r.displayName,
      kuaidi100Code: r.kuaidi100Code,
      kuaidi100CodeAliases: r.kuaidi100CodeAliases,
      hotline: r.hotline,
      iconKey: r.iconKey,
      requiresPhoneTail: r.requiresPhoneTail,
      codeAliases: r.aliases,
      codePrefixAliases: r.codePrefixAliases,
      nameAliases: r.nameAliases,
    })),
  };
  let rulePosts = 0;
  const rulesLessPost = {
    post: async () => {
      rulePosts++;
      return tablePayload;
    },
  };
  assert.equal(await refreshCarrierAuthorityIfNeeded(clock, rulesLessPost), true);
  assert.equal(rulePosts, 1);
  // Simulate second process (Widget / Shortcut) 5 seconds later (< 30s backoff)
  clock += 5_000;
  resetCarrierAuthorityRuntimeForTesting();
  assert.equal(loadCarrierAuthorityCache(clock), true);
  assert.equal(await ensureMealRules(undefined, rulesLessPost), null);
  assert.equal(rulePosts, 1, "second process within 30s respects persisted mealRulesRetryNotBeforeMs");
  // After remaining 25s elapses, retry proceeds
  clock += MEAL_RULES_RETRY_BACKOFF_MS;
  assert.equal(await ensureMealRules(undefined, rulesLessPost), null);
  assert.equal(rulePosts, 2);
});

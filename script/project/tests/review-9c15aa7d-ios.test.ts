import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { memory } from "./state-storage-mock.ts";
import type { PickupCodeRecord, Shipment } from "../models.ts";

const NOW = Date.UTC(2026, 11, 8, 5, 0, 0);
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

const { saveGatewayToken } = await import("../services/credentials.ts");
const { platformPickupCodeKey } = await import("../services/fengchao-account.ts");
const { internationalShipmentSnapshot } = await import("../services/international-records.ts");
const { applyMealPage, applyMealReceipt, prepareMealBatch } = await import("../services/meal/cloud.ts");
const { currentMeal, deleteMeal, putMealObservations, readMeals, updateMeals } = await import("../services/meal/records.ts");
const { mealCredentialScope } = await import("../services/meal/rules.ts");
const { linkedHandoffIdentity, linkedPickupIdentity } = await import("../services/parcel-cloud-pickup.ts");
const {
  applyParcelPage,
  applyParcelReceipt,
  parcelDetailRecordId,
  prepareParcelBatch,
  readParcelCloudState,
  reconcileParcelCloudRecordsWithLocal,
  resetParcelCloudDeniedBackoffForTests,
} = await import("../services/parcel-cloud-sync.ts");
const { activePickupCards } = await import("../services/parcel-pickup.ts");
const { submitScreenShortcut } = await import("../services/parcel-shortcut.ts");
const { clearPlatformLogin, platformSession, savePlatformLogin } = await import("../services/platform-accounts.ts");
const { fetchJdParcels, resetJdEstimateCooldownsForTests } = await import("../services/platform-web-parcels.ts");
const { registerProjectionViewportHost } = await import("../services/projection-viewport.ts");
const { normalizeWaybill } = await import("../services/status.ts");
const {
  completeCurrentParcelCard,
  completeIndependentParcelCode,
  deleteIndependentParcelCode,
  emptyState,
  forceCompleteShipment,
  insertRecognizedParcelCode,
  loadState,
  saveState,
  visibleShipments,
} = await import("../services/storage.ts");
const widgetRuntime = await import("../widget/runtime.ts");
const { widgetRunGapMs } = await import("../widget/telemetry.ts");

const OWNER_ID = "a".repeat(64);
const ENDPOINT_ID = `scripting-parcel:${"b".repeat(64)}`;
const EPOCH = "11111111-2222-4333-8444-555555555555";

function resetEnv(at = NOW): string {
  clock = at;
  memory.clear();
  resetParcelCloudDeniedBackoffForTests();
  resetJdEstimateCooldownsForTests();
  saveGatewayToken("AbCdEfGh_123-456");
  saveState(emptyState(), clock);
  const scope = mealCredentialScope();
  assert.ok(scope);
  return scope!;
}

function enrollParcelSession(scope: string): void {
  const base = readParcelCloudState(scope);
  const withSession = {
    ...base,
    session: {
      ownerId: OWNER_ID,
      endpointId: ENDPOINT_ID,
      generation: 1,
      epoch: EPOCH,
      nextSequence: 1,
      expressParcelDetailsSupported: true as const,
      expressTitleClockSupported: true as const,
      expressWatchFeedbackSupported: true as const,
    },
    parcelCodeLinksSnapshot: true as const,
  };
  const seeded = applyParcelPage(withSession, withSession, {
    ok: true,
    schemaVersion: 1,
    ownerId: OWNER_ID,
    endpointId: ENDPOINT_ID,
    generation: 1,
    epoch: EPOCH,
    nextSequence: 1,
    enabled: true,
    mode: "snapshot",
    reset: true,
    cursor: 0,
    hasMore: false,
    pageToken: null,
    records: [],
  });
  memory.set("file:/group/pipi-deliveries/parcel-cloud-sync-v1.json", JSON.stringify({ version: 1, scopes: { [scope]: seeded } }));
}

function persistParcelCloud(scope: string, next: ReturnType<typeof readParcelCloudState>): void {
  memory.set("file:/group/pipi-deliveries/parcel-cloud-sync-v1.json", JSON.stringify({ version: 1, scopes: { [scope]: next } }));
}

function makeWaitingShipment(id: string, waybill: string, pickup?: Shipment["pickup"]): Shipment {
  return {
    identity: {
      id,
      bindingSource: "interface5",
      sourceOwner: "manual",
      sourceId: waybill,
      phoneTail: "1234",
      courierCode: "sto",
      rawCourierCode: "sto",
      companyName: "申通快递",
      manuallyAdded: true,
      createdAtMs: clock,
    },
    timeline: {
      provider: "v6",
      complete: false,
      waybill,
      courierCode: "sto",
      companyName: "申通快递",
      semantic: "WAITING_PICKUP",
      structuredStatus: true,
      statusEventAtMs: clock,
      latestTimeText: "2026-12-08 12:00:00",
      latestDetail: "已到达示例菜鸟驿站",
      tracks: [{ timeText: "2026-12-08 12:00:00", timeMs: clock, detail: "已到达示例菜鸟驿站", statusCode: "WAITING_PICKUP", raw: {} }],
      successAtMs: clock,
    },
    sourceTimeline: null,
    manualTimelines: [],
    ...(pickup ? { pickup } : {}),
    updatedAtMs: clock,
  };
}

test("6.2 #6: shared linked-pickup-id-vectors.v1.json matches linkedPickupIdentity + parcelDetailRecordId", () => {
  const fixture = JSON.parse(
    readFileSync(new URL("./fixtures/express/linked-pickup-id-vectors.v1.json", import.meta.url), "utf8"),
  ) as {
    schemaVersion: number;
    vectors: ReadonlyArray<{
      label: string;
      waybill: string;
      code: string;
      normalizedWaybill: string;
      codeKey: string;
      expectedRecordId: string;
    }>;
  };
  assert.equal(fixture.schemaVersion, 1);
  assert.ok(fixture.vectors.length >= 4);
  for (const vector of fixture.vectors) {
    assert.equal(normalizeWaybill(vector.waybill), vector.normalizedWaybill, `${vector.label}: normalizedWaybill`);
    assert.equal(platformPickupCodeKey(vector.code), vector.codeKey, `${vector.label}: codeKey`);
    const linked = linkedPickupIdentity({ waybill: vector.waybill, code: vector.code });
    const actualRecordId = linked ? parcelDetailRecordId("parcel-pickup-link:", linked) : "";
    assert.equal(actualRecordId, vector.expectedRecordId, `${vector.label}: expectedRecordId`);
  }
});

test("6.2 #2 & #3 (Popup 3 A2): re-scanning a deleted or completed waybill+code restores deterministic linked ID and reactivates on Home", async () => {
  const scope = resetEnv();
  enrollParcelSession(scope);
  const waybill = "TESTLINK0001";
  const code = "12-3-4567";
  const expectedWireId = parcelDetailRecordId(
    "parcel-pickup-link:",
    linkedPickupIdentity({ waybill, code })!,
  );
  assert.equal(expectedWireId, "2938db05-e162-5bc2-93e9-5ef03f20fdbf");

  // (a) Scan -> sync to cloud -> delete card -> sync deletion tombstone -> re-scan same waybill+code -> reconcile & outbound restore
  const presentedTargets: unknown[] = [];
  await submitScreenShortcut(
    { waybill, capturedAtMs: clock, pickup: { platform: "cainiao", code, locationName: "示例驿站" } },
    async (targets) => {
      presentedTargets.push(...targets);
      return true;
    },
  );
  assert.equal(activePickupCards([], loadState(clock).pickupCodeRecords).length, 1);
  assert.equal(loadState(clock).pickupCodeRecords?.[0]?.id, expectedWireId);

  reconcileParcelCloudRecordsWithLocal(scope, ++clock);
  const putPrepared = prepareParcelBatch(readParcelCloudState(scope), randomUUID());
  assert.equal(putPrepared.batch?.mutations[0]?.operation, "put");
  assert.equal(putPrepared.batch?.mutations[0]?.recordId, expectedWireId);
  assert.equal(putPrepared.batch?.mutations[0]?.baseRevision, 0);
  const afterPut = applyParcelReceipt(
    putPrepared,
    putPrepared.batch!,
    {
      ok: true,
      schemaVersion: 1,
      enabled: true,
      ownerId: OWNER_ID,
      endpointId: ENDPOINT_ID,
      generation: 1,
      epoch: EPOCH,
      sequence: 1,
      nextSequence: 2,
      results: [{
        recordId: expectedWireId,
        mutationId: putPrepared.batch!.mutations[0].mutationId,
        revision: 1,
        editedAt: clock,
        deleted: false,
      }],
    },
    clock,
  );
  persistParcelCloud(scope, afterPut);

  deleteIndependentParcelCode(expectedWireId, ++clock);
  assert.equal(activePickupCards([], loadState(clock).pickupCodeRecords).length, 0);

  reconcileParcelCloudRecordsWithLocal(scope, ++clock);
  const delPrepared = prepareParcelBatch(readParcelCloudState(scope), randomUUID());
  assert.equal(delPrepared.batch?.mutations[0]?.operation, "delete");
  assert.equal(delPrepared.batch?.mutations[0]?.recordId, expectedWireId);
  assert.equal(delPrepared.batch?.mutations[0]?.baseRevision, 1);
  const tombstoneRevision = 2;
  const afterDelete = applyParcelReceipt(
    delPrepared,
    delPrepared.batch!,
    {
      ok: true,
      schemaVersion: 1,
      enabled: true,
      ownerId: OWNER_ID,
      endpointId: ENDPOINT_ID,
      generation: 1,
      epoch: EPOCH,
      sequence: 2,
      nextSequence: 3,
      results: [{
        recordId: expectedWireId,
        mutationId: delPrepared.batch!.mutations[0].mutationId,
        revision: tombstoneRevision,
        editedAt: clock,
        deleted: true,
      }],
    },
    clock,
  );
  assert.equal(afterDelete.remote[expectedWireId]?.deleted, true);
  assert.equal(afterDelete.remote[expectedWireId]?.revision, tombstoneRevision);
  persistParcelCloud(scope, afterDelete);

  // Re-scan the same waybill + code
  clock += 5_000;
  presentedTargets.length = 0;
  const rescanToast = await submitScreenShortcut(
    { waybill, capturedAtMs: clock, pickup: { platform: "cainiao", code, locationName: "示例驿站" } },
    async (targets) => {
      presentedTargets.push(...targets);
      return true;
    },
  );
  assert.notEqual(rescanToast, "取件码已记录。", "re-scan must save and present active card");
  assert.equal(presentedTargets.length, 1);
  assert.equal(activePickupCards([], loadState(clock).pickupCodeRecords).length, 1);

  // Reconcile must keep the active card on Home AND emit operation: "restore" on the SAME deterministic recordId!
  reconcileParcelCloudRecordsWithLocal(scope, ++clock);
  assert.equal(
    activePickupCards([], loadState(clock).pickupCodeRecords).length,
    1,
    "inbound tombstone from prior deletion must not delete newly re-scanned local card",
  );
  const restorePrepared = prepareParcelBatch(readParcelCloudState(scope), randomUUID());
  assert.ok(restorePrepared.batch, "outbound batch queued for re-scanned card");
  assert.equal(restorePrepared.batch!.mutations[0].recordId, expectedWireId, "reuses deterministic parcel-pickup-link ID");
  assert.equal(restorePrepared.batch!.mutations[0].operation, "restore", "emits operation: restore against tombstone");
  assert.equal(restorePrepared.batch!.mutations[0].baseRevision, tombstoneRevision, "carries tombstone baseRevision");
  assert.equal(restorePrepared.batch!.mutations[0].lifecycle, "active");

  const afterRestore = applyParcelReceipt(
    restorePrepared,
    restorePrepared.batch!,
    {
      ok: true,
      schemaVersion: 1,
      enabled: true,
      ownerId: OWNER_ID,
      endpointId: ENDPOINT_ID,
      generation: 1,
      epoch: EPOCH,
      sequence: 3,
      nextSequence: 4,
      results: [{
        recordId: expectedWireId,
        mutationId: restorePrepared.batch!.mutations[0].mutationId,
        revision: 3,
        editedAt: clock,
        deleted: false,
      }],
    },
    clock,
  );
  persistParcelCloud(scope, afterRestore);

  // Verify a brand-new tombstone arriving from another device at revision 4 still deletes the restored card
  const withRemoteTombstone = applyParcelPage(readParcelCloudState(scope), readParcelCloudState(scope), {
    ok: true,
    schemaVersion: 1,
    ownerId: OWNER_ID,
    endpointId: ENDPOINT_ID,
    generation: 1,
    epoch: EPOCH,
    nextSequence: 4,
    enabled: true,
    mode: "delta",
    reset: false,
    cursor: 4,
    hasMore: false,
    pageToken: null,
    records: [{
      recordId: expectedWireId,
      type: "parcel_pickup",
      revision: 4,
      changedAt: ++clock,
      editedAt: clock,
      lifecycle: "active",
      historyAt: 0,
      deleted: true,
      reason: "user",
    }],
  });
  persistParcelCloud(scope, withRemoteTombstone);
  reconcileParcelCloudRecordsWithLocal(scope, ++clock);
  assert.equal(activePickupCards([], loadState(clock).pickupCodeRecords).length, 0, "newer peer tombstone still deletes card");

  // Sibling check: parcel_handoff with waybill + code also restores its deterministic parcel-handoff-link ID
  const handoffWaybill = "SF000000009001";
  const handoffCode = "8412";
  const handoffWireId = parcelDetailRecordId(
    "parcel-handoff-link:",
    linkedHandoffIdentity({ waybill: handoffWaybill, code: handoffCode })!,
  );
  const seededHandoffTombstone = applyParcelPage(readParcelCloudState(scope), readParcelCloudState(scope), {
    ok: true,
    schemaVersion: 1,
    ownerId: OWNER_ID,
    endpointId: ENDPOINT_ID,
    generation: 1,
    epoch: EPOCH,
    nextSequence: 4,
    enabled: true,
    mode: "delta",
    reset: false,
    cursor: 5,
    hasMore: false,
    pageToken: null,
    records: [{
      recordId: handoffWireId,
      type: "parcel_handoff",
      revision: 5,
      changedAt: ++clock,
      editedAt: clock,
      lifecycle: "active",
      historyAt: 0,
      deleted: true,
      reason: "user",
    }],
  });
  persistParcelCloud(scope, seededHandoffTombstone);
  reconcileParcelCloudRecordsWithLocal(scope, ++clock);
  clock += 2_000;
  insertRecognizedParcelCode({
    id: randomUUID(),
    kind: "handoff",
    platform: "cainiao",
    waybill: handoffWaybill,
    code: handoffCode,
    capturedAtMs: clock,
  }, clock);
  reconcileParcelCloudRecordsWithLocal(scope, ++clock);
  const handoffRestoreBatch = prepareParcelBatch(readParcelCloudState(scope), randomUUID()).batch;
  assert.equal(handoffRestoreBatch?.mutations[0]?.recordId, handoffWireId);
  assert.equal(handoffRestoreBatch?.mutations[0]?.operation, "restore");
  assert.equal(handoffRestoreBatch?.mutations[0]?.baseRevision, 5);

  // (b) Scan waybill + code -> mark completed -> re-scan same waybill + code -> active card reactivates on Home!
  resetEnv(clock + 10_000);
  await submitScreenShortcut(
    { waybill, capturedAtMs: clock, pickup: { platform: "cainiao", code, locationName: "示例驿站" } },
    async () => true,
  );
  const initialCards = activePickupCards([], loadState(clock).pickupCodeRecords);
  assert.equal(initialCards.length, 1);
  completeCurrentParcelCard(initialCards[0]!, ++clock);
  assert.equal(activePickupCards([], loadState(clock).pickupCodeRecords).length, 0);
  assert.ok(loadState(clock).pickupCodeRecords?.[0]?.completedAtMs);

  clock += 5_000;
  const afterCompleteRescan = await submitScreenShortcut(
    { waybill: "  test-link 0001 ", capturedAtMs: clock, pickup: { platform: "cainiao", code: "12 - 3 - 4567", locationName: "示例驿站" } },
    async () => true,
  );
  assert.notEqual(afterCompleteRescan, "取件码已记录。");
  const reactivatedCards = activePickupCards([], loadState(clock).pickupCodeRecords);
  assert.equal(reactivatedCards.length, 1, "completed waybill + code reactivates on Home after re-scan");
  assert.equal(loadState(clock).pickupCodeRecords?.length, 1, "reactivates deterministic record in place without duplicate");
  assert.equal(loadState(clock).pickupCodeRecords?.[0]?.id, expectedWireId);
  assert.equal(loadState(clock).pickupCodeRecords?.[0]?.completedAtMs, undefined);
});

test("6.2 #4 (Popup 1 A5): completing visible pickup card completes all hidden duplicates in the same mutation", () => {
  // Case A: Cainiao Shipment.pickup + hidden local sms: Cainiao duplicate + hidden cloud waybill-less Cainiao duplicate
  //         + hidden waybill+code independent duplicate + unrelated different-station Cainiao record
  resetEnv();
  const waybill = "STO00000009101";
  const code = "5-2-1088";
  const shipmentWithPickup = makeWaitingShipment("interface5:sto:1", waybill, {
    waybill,
    waybillGeneration: 0,
    capturedAtMs: clock,
    code,
    platform: "cainiao",
    locationName: "菜鸟驿站(示例花园店)",
    address: "1栋102",
  });
  const smsCainiaoDup: PickupCodeRecord = {
    id: "sms:synthetic-cainiao-1",
    kind: "pickup",
    platform: "cainiao",
    code: "5-2-1088",
    capturedAtMs: clock + 1,
  };
  const cloudCainiaoDup: PickupCodeRecord = {
    id: randomUUID(),
    kind: "pickup",
    platform: "cainiao",
    code: "521088",
    locationName: "菜鸟驿站(示例花园店) 1栋102",
    capturedAtMs: clock + 2,
  };
  const sameWaybillDup: PickupCodeRecord = {
    id: randomUUID(),
    kind: "pickup",
    waybill: "sto-00000009101",
    code: "5-2-1088",
    capturedAtMs: clock + 3,
  };
  const otherStationKeep: PickupCodeRecord = {
    id: "sms:other-station",
    kind: "pickup",
    platform: "cainiao",
    code: "5-2-1088",
    locationName: "菜鸟驿站(另一小区店)",
    capturedAtMs: clock + 4,
  };
  saveState(
    {
      ...emptyState(),
      shipments: [shipmentWithPickup],
    },
    clock,
    { pickupCodeRecords: [smsCainiaoDup, cloudCainiaoDup, sameWaybillDup, otherStationKeep] },
  );
  const beforeShipmentComplete = loadState(clock);
  const visibleBefore = activePickupCards(visibleShipments(beforeShipmentComplete, clock), beforeShipmentComplete.pickupCodeRecords);
  assert.equal(visibleBefore.length, 2, "only the primary Cainiao shipment card and unrelated other-station card are visible");

  const primaryCard = visibleBefore.find((c) => c.target && "shipmentId" in c.target)!;
  const afterShipmentComplete = completeCurrentParcelCard(primaryCard, clock + 100);
  const visibleAfter = activePickupCards(
    visibleShipments(afterShipmentComplete, clock + 100),
    afterShipmentComplete.pickupCodeRecords,
  );
  assert.equal(visibleAfter.length, 1, "no hidden duplicate resurfaces after completing the Shipment pickup card");
  assert.equal(visibleAfter[0]?.location, "菜鸟驿站(另一小区店)");
  for (const dupId of [smsCainiaoDup.id, cloudCainiaoDup.id, sameWaybillDup.id]) {
    assert.equal(
      afterShipmentComplete.pickupCodeRecords?.find((r) => r.id === dupId)?.completedAtMs,
      clock + 100,
      `duplicate ${dupId} completed in same storage mutation`,
    );
  }
  assert.equal(
    afterShipmentComplete.pickupCodeRecords?.find((r) => r.id === otherStationKeep.id)?.completedAtMs,
    undefined,
  );

  // Case B: Independent cn-station: Cainiao card + hidden sms: & cloud waybill-less duplicates, plus two same-waybill independent cards
  resetEnv(clock + 1_000);
  const cnStation: PickupCodeRecord = {
    id: "cn-station:synthetic-1",
    kind: "pickup",
    platform: "cainiao",
    code: "7-1-2046",
    locationName: "菜鸟驿站(海湾店)",
    capturedAtMs: clock,
  };
  const hiddenSms: PickupCodeRecord = {
    id: "sms:synthetic-2",
    kind: "pickup",
    platform: "cainiao",
    code: "7-1-2046",
    capturedAtMs: clock + 1,
  };
  const hiddenCloudEmptyLoc: PickupCodeRecord = {
    id: randomUUID(),
    kind: "pickup",
    platform: "cainiao",
    code: "7-1-2046",
    capturedAtMs: clock + 2,
  };
  const wbDup1: PickupCodeRecord = {
    id: "wb-dup-1",
    kind: "pickup",
    waybill: "YT000000008811",
    code: "3-3-9988",
    capturedAtMs: clock + 3,
  };
  const wbDup2: PickupCodeRecord = {
    id: "wb-dup-2",
    kind: "pickup",
    waybill: "yt-000000008811",
    code: "339988",
    capturedAtMs: clock + 4,
  };
  saveState(
    emptyState(),
    clock,
    { pickupCodeRecords: [cnStation, hiddenSms, hiddenCloudEmptyLoc, wbDup1, wbDup2] },
  );
  assert.equal(activePickupCards([], loadState(clock).pickupCodeRecords).length, 2);

  const afterCnComplete = completeIndependentParcelCode(cnStation.id, clock + 50);
  assert.equal(activePickupCards([], afterCnComplete.pickupCodeRecords).length, 1);
  assert.equal(afterCnComplete.pickupCodeRecords?.find((r) => r.id === hiddenSms.id)?.completedAtMs, clock + 50);
  assert.equal(afterCnComplete.pickupCodeRecords?.find((r) => r.id === hiddenCloudEmptyLoc.id)?.completedAtMs, clock + 50);

  const afterWbComplete = completeIndependentParcelCode(wbDup1.id, clock + 60);
  assert.equal(activePickupCards([], afterWbComplete.pickupCodeRecords).length, 0);
  assert.equal(afterWbComplete.pickupCodeRecords?.find((r) => r.id === wbDup2.id)?.completedAtMs, clock + 60);

  // Also check forceCompleteShipment directly completes duplicates
  resetEnv(clock + 2_000);
  const directShipment = makeWaitingShipment("interface5:sto:2", waybill, {
    waybill,
    waybillGeneration: 0,
    capturedAtMs: clock,
    code,
    platform: "cainiao",
    locationName: "菜鸟驿站(示例花园店)",
  });
  const savedDirect = saveState({ ...emptyState(), shipments: [directShipment] }, clock, { pickupCodeRecords: [{ ...smsCainiaoDup }] });
  const afterForce = forceCompleteShipment(savedDirect.shipments[0]!.identity.id, clock + 10);
  assert.equal(afterForce.pickupCodeRecords?.[0]?.completedAtMs, clock + 10);
});

test("6.2 #5: confirmed-mismatched JD associated orders expire after 60 minutes (+30m skipped, +61m re-read) and accept legacy persisted formats", async () => {
  resetEnv();
  const jdCookie = {
    name: "pt_key",
    value: "synthetic-jd-mismatch-expiry-key",
    domain: ".jd.com",
    path: "/",
    isSecure: true,
    isHTTPOnly: true,
    isSessionOnly: false,
  };
  savePlatformLogin("jingdong", "", { kind: "web", cookies: [jdCookie] }, "synthetic-jd-user", "示例京东用户");
  const session = platformSession("jingdong")!;

  const orderId = "990000000505";
  const expectedWaybill = "JD0000000099505";
  const splitShipment: Shipment = {
    ...makeWaitingShipment("jd-split-505", expectedWaybill),
    identity: {
      ...makeWaitingShipment("jd-split-505", expectedWaybill).identity,
      id: "jd-split-505",
      sourceProvider: "jingdong",
      sourceOwner: "jd",
      sourceId: expectedWaybill,
      orderId,
    },
    timeline: {
      ...makeWaitingShipment("jd-split-505", expectedWaybill).timeline,
      courierCode: "JD",
      companyName: "京东快递",
      semantic: "WAITING_PICKUP",
    },
  };

  let detailWaybill = "JD0000000099506";
  let detailCode = "";
  const detailReads: string[] = [];

  const originalWebView = globalThis.WebViewController;
  Object.assign(globalThis, {
    WebViewController: class {
      currentUrl = "";
      async setCookie() { return true; }
      async getAllCookies() { return [jdCookie]; }
      async addUserScript() { return "ok"; }
      async loadURL(url: string) {
        this.currentUrl = url;
        if (url.includes("deal_wuliu")) detailReads.push(new URL(url).searchParams.get("dealId") ?? "");
        return true;
      }
      async evaluateJavaScript(script: string) {
        if (script.includes("__pipiDeliveriesPreviousJDPage = true")) return true;
        if (this.currentUrl.includes("orderlist_jdm")) {
          return { state: "complete", orders: [{ orderId, title: "", state: "待取件" }] };
        }
        if (this.currentUrl.includes("deal_wuliu")) {
          return { state: "ok", waybill: detailWaybill, title: "拆分包裹子商品", code: detailCode, forecast: "" };
        }
        return {};
      }
      dispose() {}
    },
  });
  registerProjectionViewportHost({ mount: async () => true, unmount: () => {} });

  try {
    // T = 0: detail reports sibling sub-order waybill -> recorded as mismatched
    await fetchJdParcels(session, [splitShipment], () => {}, { bypassEstimateCooldown: true });
    assert.deepEqual(detailReads, [orderId]);

    // T = +30 min: still within 60-minute mismatch window -> skipped!
    detailReads.length = 0;
    clock += 30 * 60_000;
    await fetchJdParcels(session, [splitShipment], () => {}, { bypassEstimateCooldown: true });
    assert.deepEqual(detailReads, [], "mismatched JD associated order is skipped at +30 min");

    // T = +61 min (total 61 min from T=0): mismatch entry expired -> re-read and captures updated waybill/title/code!
    detailReads.length = 0;
    clock += 31 * 60_000;
    detailWaybill = expectedWaybill;
    detailCode = "6-1-8899";
    const reread = await fetchJdParcels(session, [splitShipment], () => {}, { bypassEstimateCooldown: true });
    assert.deepEqual(detailReads, [orderId], "mismatched JD associated order is re-read at +61 min");
    assert.equal(reread.parcels.length, 1);
    assert.equal(reread.parcels[0]?.waybill, expectedWaybill);
    assert.equal(reread.parcels[0]?.title, "拆分包裹子商品");
    assert.equal(reread.parcels[0]?.code, "6-1-8899");

    // Legacy persisted checkedOrders string-map / timeless entry expires safely without throwing or losing waybillCooldowns
    detailReads.length = 0;
    memory.set(
      "pipi.deliveries.jd.discovery.v1",
      JSON.stringify({
        generation: session.generation,
        waybillCooldowns: { JD0000000099777: clock },
        checkedOrders: { [orderId]: "JD0000000099506" },
        mismatchedOrders: [orderId],
      }),
    );
    await fetchJdParcels(session, [splitShipment], () => {}, { bypassEstimateCooldown: true });
    assert.deepEqual(detailReads, [orderId], "legacy timeless mismatched entry expires cleanly and re-reads");
  } finally {
    resetJdEstimateCooldownsForTests();
    clearPlatformLogin("jingdong", session.generation);
    globalThis.WebViewController = originalWebView;
    registerProjectionViewportHost(null);
  }
});

test("G1: deleting a meal while its initial upload batch is in-flight queues cloud delete and never resurrects on receipt", () => {
  resetEnv();
  const mealScope = "f".repeat(64);
  const id = (n: number) => "4d953a34-7399-5d91-a36b-" + String(n).padStart(12, "0");
  const mealSession = {
    ownerId: OWNER_ID,
    endpointId: "scripting-meal:" + "c".repeat(64),
    epoch: id(1),
    generation: 1,
    nextSequence: 1,
  };
  const initialized = updateMeals(mealScope, (state) => ({ ...state, session: mealSession }));
  const ready = applyMealPage(initialized, initialized, {
    ...mealSession,
    ok: true,
    schemaVersion: 1,
    enabled: true,
    mode: "snapshot",
    reset: true,
    cursor: 0,
    hasMore: false,
    pageToken: null,
    records: [],
  });
  updateMeals(mealScope, () => ready);

  const [mealId] = putMealObservations(mealScope, [{
    payload: {
      brandId: "kudi",
      brandName: "库迪咖啡",
      productName: "生椰拿铁",
      code: "815",
      createdAt: clock,
      expiresAt: clock + 3_600_000,
    },
    artwork: {
      artworkAsset: "aod_static_coffee_common_cold.webp",
      stickerAsset: "kudi.png",
      stickerScale: 1,
      buttonColor: "#A32439",
      buttonForegroundColor: "#FFFFFF",
      codeColor: "#A32439",
      gradientStartColor: "#22262D",
      gradientEndColor: "#38232D",
      category: "coffee",
    },
  }], true);

  // Start upload batch (in-flight!)
  const withInFlight = updateMeals(mealScope, (state) => prepareMealBatch(state, clock, id(10)));
  const uploadBatch = withInFlight.batch!;
  assert.ok(uploadBatch);
  assert.equal(uploadBatch.mutations[0].operation, "put");
  assert.equal(uploadBatch.mutations[0].recordId, mealId);

  // User deletes the meal while upload batch is still in-flight (even in the same millisecond!)
  assert.equal(deleteMeal(mealScope, mealId, clock), true);
  assert.equal(currentMeal(readMeals(mealScope), mealId, clock), undefined, "meal hidden immediately after deleteMeal");
  assert.equal(readMeals(mealScope).edits[mealId]?.deleted, true, "pending deletion edit queued behind in-flight upload");

  // Upload receipt arrives
  const afterUploadReceipt = updateMeals(mealScope, (state) =>
    applyMealReceipt(state, uploadBatch, {
      ...mealSession,
      ok: true,
      schemaVersion: 1,
      enabled: true,
      sequence: 1,
      nextSequence: 2,
      results: [{
        recordId: mealId,
        mutationId: uploadBatch.mutations[0].mutationId,
        revision: 1,
        editedAt: clock,
        deleted: false,
      }],
    }),
  );
  assert.equal(currentMeal(afterUploadReceipt, mealId, clock), undefined, "G1: upload receipt must not resurrect deleted meal");

  // Even if a delta pull runs before the next outbound batch, the deletion edit survives and prepares operation: "delete"
  const afterDelta = updateMeals(mealScope, (state) =>
    applyMealPage(state, state, {
      ...state.session!,
      ok: true,
      schemaVersion: 1,
      enabled: true,
      mode: "delta",
      reset: false,
      cursor: 1,
      hasMore: false,
      records: [afterUploadReceipt.remote[mealId]],
    }),
  );
  assert.equal(currentMeal(afterDelta, mealId, clock), undefined);
  const deletePrepared = prepareMealBatch(afterDelta, clock + 1, id(11));
  assert.ok(deletePrepared.batch, "G1: next outbound batch sends cloud delete");
  assert.equal(deletePrepared.batch!.mutations[0].operation, "delete");
  assert.equal(deletePrepared.batch!.mutations[0].recordId, mealId);
  assert.equal(deletePrepared.batch!.mutations[0].baseRevision, 1);
});

test("G4: internationalShipmentSnapshot accepts updatedAt up to 5 minutes ahead (+1s, +30s) and rejects > 5 minutes ahead", () => {
  const baseRow = {
    id: "11111111-2222-4333-8444-555555555555",
    waybill: "DHL0000009001",
    carrierName: "DHL",
    icon: "dhl",
    status: "TRANSIT",
    statusText: "运输中",
    tracks: [{ at: NOW - 60_000, time: "2026-12-08 12:59", detail: "Shipment in transit" }],
  };
  const plus1s = internationalShipmentSnapshot({ ...baseRow, updatedAt: NOW + 1_000 }, NOW);
  assert.equal(plus1s.updatedAtMs, NOW);
  const plus30s = internationalShipmentSnapshot({ ...baseRow, updatedAt: NOW + 30_000 }, NOW);
  assert.equal(plus30s.updatedAtMs, NOW);
  const plus5m = internationalShipmentSnapshot({ ...baseRow, updatedAt: NOW + 5 * 60_000 }, NOW);
  assert.equal(plus5m.updatedAtMs, NOW);
  assert.throws(
    () => internationalShipmentSnapshot({ ...baseRow, updatedAt: NOW + 5 * 60_000 + 1 }, NOW),
    /Invalid international shipment/,
  );
});

test("G6: widget.tsx re-reads post-cloud-sync AppState across all branches and renders the higher revision", async () => {
  const widgetSource = readFileSync(new URL("../widget.tsx", import.meta.url), "utf8");
  const runFn = widgetSource.slice(
    widgetSource.indexOf("async function run()"),
    widgetSource.lastIndexOf("void run();"),
  );

  let diskState = { revision: 10, shipments: [], pickupCodeRecords: [{ id: "before-cloud" }] };
  let renderedState: unknown = null;

  await runInNewContext(`${stripTypeScriptTypes(runFn)}\nrun();`, {
    ...widgetRuntime,
    widgetRunGapMs,
    Widget: {
      family: "systemMedium",
      displaySize: { width: 329, height: 155 },
      present: (content: unknown) => {
        renderedState = content;
      },
    },
    Script: {
      name: "Pipi",
      createRunSingleURLScheme: () => "scripting://pipi",
    },
    createDiagnosticFlowId: () => "widget-g6",
    writeRuntimeCapabilities() {},
    backgroundHostBootstrap() {},
    recordWidgetRunAtMs() {},
    recordWidgetNetworkFailure() {},
    beginDiagnosticFlow() {},
    writeDiagnostic() {},
    flushDiagnostics() {},
    readWidgetRunAtMs: () => 0,
    lastNetworkRefreshSuccessAtMs: () => 0,
    lastWidgetNetworkFailure: () => ({ failedAtMs: 0, stateRevision: 0 }),
    backgroundRefreshOptions: (budgetMs: number) => ({ budgetMs }),
    loadState: () => diskState,
    peekStateRevision: () => diskState.revision,
    visibleShipments: () => [],
    buildWidgetSnapshot: () => ({ headline: "1 件待取", activeCount: 1, rows: [] }),
    loadWidgetSnapshot: () => null,
    refreshAllShipments: async () => ({ attempted: 1, succeeded: 1, failed: 0, state: diskState }),
    refreshDueWatchShipments: async () => undefined,
    ensureMealRules: async () => true,
    synchronizeMeals: async () => {},
    mealCredentialScope: () => "formal-scope",
    synchronizeParcelCloudRecords: async () => {
      // Cloud sync commits revision 11 (e.g. completing a pickup card) with no pending shipments to enrich!
      diskState = { revision: 11, shipments: [], pickupCodeRecords: [] };
    },
    enrichPendingCloudShipments: async () => undefined,
    retireCompletedParcelActivities: async (stateArg: { revision: number }) => {
      assert.equal(stateArg.revision, 11, "G6: retireCompletedParcelActivities also receives post-sync state");
    },
    lastBackgroundRefreshMetrics: () => undefined,
    widgetContent: (refreshedState: unknown) => refreshedState,
  });

  assert.deepEqual(renderedState, { revision: 11, shipments: [], pickupCodeRecords: [] });
});

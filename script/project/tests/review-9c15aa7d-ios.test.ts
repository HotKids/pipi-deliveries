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

type PreparedParcelBatch = ReturnType<typeof prepareParcelBatch>;

/** The gateway's receipt for the first mutation of `prepared`, echoing its editedAt at `revision`. */
function acknowledgeParcelBatch(prepared: PreparedParcelBatch, sequence: number, revision: number) {
  const mutation = prepared.batch!.mutations[0]!;
  return applyParcelReceipt(prepared, prepared.batch!, {
    ok: true,
    schemaVersion: 1,
    enabled: true,
    ownerId: OWNER_ID,
    endpointId: ENDPOINT_ID,
    generation: 1,
    epoch: EPOCH,
    sequence,
    nextSequence: sequence + 1,
    results: [{
      recordId: mutation.recordId,
      mutationId: mutation.mutationId,
      revision,
      editedAt: mutation.editedAt,
      deleted: mutation.operation === "delete",
    }],
  }, clock);
}

/** Uploads the next queued parcel mutation and stores the acknowledged state. */
function uploadNextParcelMutation(scope: string, sequence: number, revision: number) {
  const prepared = prepareParcelBatch(readParcelCloudState(scope), randomUUID());
  assert.ok(prepared.batch, "a parcel mutation is queued");
  const mutation = prepared.batch.mutations[0]!;
  persistParcelCloud(scope, acknowledgeParcelBatch(prepared, sequence, revision));
  return mutation;
}

/** Pulls one delta page carrying `records` from the gateway. */
function pullParcelRecords(scope: string, cursor: number, records: Record<string, unknown>[]): void {
  const state = readParcelCloudState(scope);
  persistParcelCloud(scope, applyParcelPage(state, state, {
    ok: true,
    schemaVersion: 1,
    ownerId: OWNER_ID,
    endpointId: ENDPOINT_ID,
    generation: 1,
    epoch: EPOCH,
    nextSequence: cursor,
    enabled: true,
    mode: "delta",
    reset: false,
    cursor,
    hasMore: false,
    pageToken: null,
    records,
  }));
}

/** A copy of everything this simulated device has stored, so a second device can start from the same sync. */
function snapshotDevice(): Map<string, unknown> {
  return new Map([...memory].map(([key, value]) => [key, structuredClone(value)]));
}

function restoreDevice(saved: ReadonlyMap<string, unknown>): void {
  memory.clear();
  for (const [key, value] of saved) memory.set(key, structuredClone(value));
}

function nextParcelMutation(scope: string) {
  return prepareParcelBatch(readParcelCloudState(scope), randomUUID()).batch?.mutations[0];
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

  // (b) Scan waybill + code -> sync -> mark completed -> sync history -> re-scan same waybill + code within a day
  //     -> active card reactivates on Home and the reactivation is uploaded (d05e4007 review N2).
  const reactivationScope = resetEnv(clock + 10_000);
  enrollParcelSession(reactivationScope);
  await submitScreenShortcut(
    { waybill, capturedAtMs: clock, pickup: { platform: "cainiao", code, locationName: "示例驿站" } },
    async () => true,
  );
  const initialCards = activePickupCards([], loadState(clock).pickupCodeRecords);
  assert.equal(initialCards.length, 1);
  reconcileParcelCloudRecordsWithLocal(reactivationScope, ++clock);
  assert.equal(uploadNextParcelMutation(reactivationScope, 1, 1).lifecycle, "active");
  completeCurrentParcelCard(initialCards[0]!, ++clock);
  assert.equal(activePickupCards([], loadState(clock).pickupCodeRecords).length, 0);
  assert.ok(loadState(clock).pickupCodeRecords?.[0]?.completedAtMs);
  reconcileParcelCloudRecordsWithLocal(reactivationScope, ++clock);
  const completionUpload = uploadNextParcelMutation(reactivationScope, 2, 2);
  assert.equal(completionUpload.lifecycle, "history");
  assert.ok(Number(completionUpload.payload?.completedAt) > 0);
  reconcileParcelCloudRecordsWithLocal(reactivationScope, ++clock);
  assert.equal(nextParcelMutation(reactivationScope), undefined, "the synced completion needs no further upload");

  clock += 5_000;
  const rescanAt = clock;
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

  // The cloud still holds the completed history at revision 2, captured less than a day before the re-scan.
  // The re-scan is later than that completion, so it is not the same capture and must be uploaded as active.
  reconcileParcelCloudRecordsWithLocal(reactivationScope, ++clock);
  assert.equal(activePickupCards([], loadState(clock).pickupCodeRecords).length, 1);
  const reactivationUpload = nextParcelMutation(reactivationScope);
  assert.ok(reactivationUpload, "the reactivation is queued for upload");
  assert.equal(reactivationUpload.recordId, expectedWireId);
  assert.equal(reactivationUpload.operation, "put");
  assert.equal(reactivationUpload.lifecycle, "active");
  assert.equal(reactivationUpload.baseRevision, 2);
  assert.equal(reactivationUpload.payload?.completedAt, undefined);
  assert.equal(reactivationUpload.payload?.capturedAt, rescanAt);
});

/** Scans a linked pickup, uploads it, completes it and uploads the completion (revisions 1 and 2). */
async function syncCompletedLinkedPickup(scope: string, waybill: string, code: string) {
  await submitScreenShortcut(
    { waybill, capturedAtMs: clock, pickup: { platform: "cainiao", code, locationName: "示例驿站" } },
    async () => true,
  );
  reconcileParcelCloudRecordsWithLocal(scope, ++clock);
  assert.equal(uploadNextParcelMutation(scope, 1, 1).lifecycle, "active");
  completeCurrentParcelCard(activePickupCards([], loadState(clock).pickupCodeRecords)[0]!, ++clock);
  reconcileParcelCloudRecordsWithLocal(scope, ++clock);
  const history = uploadNextParcelMutation(scope, 2, 2);
  assert.equal(history.lifecycle, "history");
  reconcileParcelCloudRecordsWithLocal(scope, ++clock);
  assert.equal(nextParcelMutation(scope), undefined);
  return history;
}

test("N1 & N2 (d05e4007 review): a peer re-scan of a completed linked pickup reactivates this iPhone without being completed again", async () => {
  const scope = resetEnv(NOW + 3 * 86_400_000);
  enrollParcelSession(scope);
  const waybill = "TESTLINK0011";
  const code = "12-3-4571";
  const wireId = parcelDetailRecordId("parcel-pickup-link:", linkedPickupIdentity({ waybill, code })!);
  const history = await syncCompletedLinkedPickup(scope, waybill, code);
  const completedAt = Number(history.payload?.completedAt);
  assert.ok(completedAt > 0);
  const deviceA = snapshotDevice();

  // Device B, a second iPhone with the same synced history, re-scans the card a minute later and uploads it (N2).
  clock += 60_000;
  const rescanAt = clock;
  await submitScreenShortcut(
    { waybill, capturedAtMs: rescanAt, pickup: { platform: "cainiao", code, locationName: "示例驿站" } },
    async () => true,
  );
  reconcileParcelCloudRecordsWithLocal(scope, ++clock);
  const iphoneReactivation = uploadNextParcelMutation(scope, 3, 3);
  assert.equal(iphoneReactivation.recordId, wireId);
  assert.equal(iphoneReactivation.lifecycle, "active");
  assert.equal(iphoneReactivation.payload?.capturedAt, rescanAt);
  // Pipi's re-scan (SavedParcelPickupRepository.storeRecognizedAtKey) uploads the synced payload without
  // completedAt and with capturedAt moved to the re-scan.
  const { completedAt: _completedAt, ...activePayload } = history.payload!;
  const peers = [
    ["iPhone", iphoneReactivation.editedAt, iphoneReactivation.payload!],
    ["Pipi", rescanAt + 2_000, { ...activePayload, capturedAt: rescanAt }],
  ] as const;
  for (const [peer, editedAt, payload] of peers) {
    restoreDevice(deviceA);
    clock = rescanAt + 10_000;
    pullParcelRecords(scope, 4, [{
      recordId: wireId, type: "parcel_pickup", revision: 3, changedAt: editedAt, editedAt,
      lifecycle: "active", historyAt: 0, deleted: false, payload,
    }]);
    reconcileParcelCloudRecordsWithLocal(scope, ++clock);
    const records = loadState(clock).pickupCodeRecords ?? [];
    assert.equal(activePickupCards([], records).length, 1, `${peer} re-scan reactivates device A`);
    assert.equal(records.length, 1);
    assert.equal(records[0]?.completedAtMs, undefined);
    assert.equal(records[0]?.capturedAtMs, rescanAt);
    assert.equal(nextParcelMutation(scope), undefined, `device A does not push its completion over the ${peer} re-scan`);
  }

  // A newer active edit of the original capture, such as a note from a device that had not seen the completion,
  // is not a re-scan: the completion stays and is uploaded again.
  restoreDevice(deviceA);
  clock = rescanAt + 20_000;
  pullParcelRecords(scope, 4, [{
    recordId: wireId, type: "parcel_pickup", revision: 3, changedAt: clock, editedAt: clock,
    lifecycle: "active", historyAt: 0, deleted: false, payload: { ...activePayload, note: "示例备注" },
  }]);
  reconcileParcelCloudRecordsWithLocal(scope, ++clock);
  assert.equal(activePickupCards([], loadState(clock).pickupCodeRecords).length, 0);
  assert.equal(loadState(clock).pickupCodeRecords?.[0]?.completedAtMs, completedAt);
  assert.equal(loadState(clock).pickupCodeRecords?.[0]?.note, "示例备注");
  assert.equal(nextParcelMutation(scope)?.lifecycle, "history");
});

test("N1 & N2 (d05e4007 review): a linked handoff re-scanned on another iPhone after completion is uploaded and reactivates the first", () => {
  const scope = resetEnv(NOW + 4 * 86_400_000);
  enrollParcelSession(scope);
  const waybill = "SF000000009011";
  const code = "8413";
  const wireId = parcelDetailRecordId("parcel-handoff-link:", linkedHandoffIdentity({ waybill, code })!);
  const localId = randomUUID();
  insertRecognizedParcelCode({ id: localId, kind: "handoff", platform: "cainiao", waybill, code, capturedAtMs: clock }, clock);
  reconcileParcelCloudRecordsWithLocal(scope, ++clock);
  assert.equal(uploadNextParcelMutation(scope, 1, 1).recordId, wireId);
  completeIndependentParcelCode(localId, ++clock);
  reconcileParcelCloudRecordsWithLocal(scope, ++clock);
  const history = uploadNextParcelMutation(scope, 2, 2);
  assert.equal(history.lifecycle, "history");
  reconcileParcelCloudRecordsWithLocal(scope, ++clock);
  assert.equal(nextParcelMutation(scope), undefined);
  const deviceA = snapshotDevice();

  clock += 60_000;
  const rescanAt = clock;
  const rescanned = insertRecognizedParcelCode(
    { id: randomUUID(), kind: "handoff", platform: "cainiao", waybill, code, capturedAtMs: rescanAt },
    rescanAt,
  );
  assert.equal(rescanned.added, true);
  assert.equal(rescanned.record?.completedAtMs, undefined);
  reconcileParcelCloudRecordsWithLocal(scope, ++clock);
  const reactivation = uploadNextParcelMutation(scope, 3, 3);
  assert.equal(reactivation.recordId, wireId);
  assert.equal(reactivation.operation, "put");
  assert.equal(reactivation.lifecycle, "active", "device B uploads its handoff reactivation");
  assert.equal(reactivation.payload?.completedAt, undefined);

  restoreDevice(deviceA);
  clock = rescanAt + 10_000;
  pullParcelRecords(scope, 4, [{
    recordId: wireId, type: "parcel_handoff", revision: 3, changedAt: reactivation.editedAt,
    editedAt: reactivation.editedAt, lifecycle: "active", historyAt: 0, deleted: false, payload: reactivation.payload,
  }]);
  reconcileParcelCloudRecordsWithLocal(scope, ++clock);
  const records = loadState(clock).pickupCodeRecords ?? [];
  assert.equal(records.length, 1);
  assert.equal(records[0]?.completedAtMs, undefined, "device A takes the handoff reactivation");
  assert.equal(records[0]?.capturedAtMs, rescanAt);
  assert.equal(activePickupCards([], records).length, 1);
  assert.equal(nextParcelMutation(scope), undefined);
});

test("N3 (d05e4007 review): a re-scan after a peer deleted the synced card survives the older tombstone and is restored", async () => {
  const waybill = "TESTLINK0012";
  const code = "12-3-4572";
  const wireId = parcelDetailRecordId("parcel-pickup-link:", linkedPickupIdentity({ waybill, code })!);
  for (const order of ["re-scan after the deletion", "re-scan before the deletion", "no re-scan"] as const) {
    const scope = resetEnv(NOW + 5 * 86_400_000);
    enrollParcelSession(scope);
    await syncCompletedLinkedPickup(scope, waybill, code);
    clock += 60_000;
    const firstAt = clock;
    clock += 60_000;
    const secondAt = clock;
    const deletedAt = order === "re-scan before the deletion" ? secondAt : firstAt;
    const rescanAt = order === "re-scan before the deletion" ? firstAt : secondAt;
    if (order !== "no re-scan") {
      await submitScreenShortcut(
        { waybill, capturedAtMs: rescanAt, pickup: { platform: "cainiao", code, locationName: "示例驿站" } },
        async () => true,
      );
      assert.equal(activePickupCards([], loadState(clock).pickupCodeRecords).length, 1, `${order}: 已添加`);
    }
    pullParcelRecords(scope, 4, [{
      recordId: wireId, type: "parcel_pickup", revision: 3, changedAt: deletedAt, editedAt: deletedAt,
      lifecycle: "history", historyAt: deletedAt, deleted: true, reason: "user",
    }]);
    reconcileParcelCloudRecordsWithLocal(scope, ++clock);
    const records = loadState(clock).pickupCodeRecords ?? [];
    if (order === "re-scan after the deletion") {
      assert.equal(records.length, 1, "the newer re-scan keeps its card over the older tombstone");
      assert.equal(activePickupCards([], records).length, 1);
      const restore = nextParcelMutation(scope);
      assert.equal(restore?.recordId, wireId);
      assert.equal(restore?.operation, "restore", "the kept re-scan is restored on the tombstone");
      assert.equal(restore?.baseRevision, 3);
      assert.equal(restore?.lifecycle, "active");
      assert.equal(restore?.payload?.capturedAt, rescanAt);
    } else {
      assert.equal(records.length, 0, `${order}: the newer deletion removes the synced card`);
      assert.equal(nextParcelMutation(scope), undefined);
    }
  }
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

test("6.2 #5: confirmed-mismatched JD associated orders expire after 60 minutes (+30m skipped, +61m re-read)", async () => {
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
  // d05e4007 review N4: an assertion inside the refresh callback is swallowed by bestEffortWidgetRefresh (it turns
  // a throw into "failed") and the checkpoint reload still renders revision 11, so record and assert after run().
  const retiredRevisions: number[] = [];
  const runResults: unknown[] = [];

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
    writeDiagnostic(event: string, details: { result?: unknown }) {
      if (event === "widget.run.completed") runResults.push(details.result);
    },
    flushDiagnostics() {},
    readWidgetRunAtMs: () => 0,
    lastNetworkRefreshSuccessAtMs: () => 0,
    lastWidgetNetworkFailure: () => ({ failedAtMs: 0, stateRevision: 0 }),
    backgroundRefreshOptions: (budgetMs: number) => ({ budgetMs }),
    readAppStateSnapshot: () => ({ state: diskState }),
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
      retiredRevisions.push(stateArg.revision);
    },
    lastBackgroundRefreshMetrics: () => undefined,
    widgetContent: (refreshedState: unknown) => refreshedState,
  });

  assert.deepEqual(runResults, ["completed"], "the refresh callback completed instead of failing inside it");
  assert.deepEqual(retiredRevisions, [11], "G6: retireCompletedParcelActivities also receives post-sync state");
  assert.deepEqual(renderedState, { revision: 11, shipments: [], pickupCodeRecords: [] });
});

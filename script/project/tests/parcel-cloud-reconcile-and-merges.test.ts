import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { test } from "node:test";
import { memory, sha256 } from "./state-storage-mock.ts";
import type { Shipment } from "../models.ts";

const NOW = Date.UTC(2026, 10, 26, 4, 0, 0);
const DAY = 24 * 60 * 60 * 1_000;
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
const { GatewayError } = await import("../services/gateway.ts");
const { mealCredentialScope } = await import("../services/meal/rules.ts");
const {
  applyParcelPage,
  applyParcelReceipt,
  canonicalWholeRecordDigest,
  dropRejectedParcelBatch,
  isDeterministicParcelMutationRejection,
  mergeParcelCloudCodeNote,
  mergeParcelCloudMetadata,
  mergeParcelCloudPddLink,
  mergeParcelCloudWatchFeedback,
  parcelDetailRecordId,
  prepareParcelBatch,
  parcelPullRequest,
  readParcelCloudState,
  reconcileParcelCloudRecordsWithLocal,
  resetParcelCloudDeniedBackoffForTests,
  synchronizeParcelCloudRecords,
} = await import("../services/parcel-cloud-sync.ts");
const { displayedPlatformFields } = await import("../services/platform-parcel-merge.ts");
const { activePickupCards } = await import("../services/parcel-pickup.ts");
const { cainiaoStationWaybillKey } = await import("../services/platform-parcel-data.ts");
const { needsParcelDetailFields } = await import("../services/parcel-detail-fields.ts");
const { refreshOnlineShipment } = await import("../services/sync/manual-chain-runner.ts");
const { saveNotificationStatuses } = await import("../services/notification-preferences.ts");
const { replayPendingShipmentNotifications } = await import("../services/notifications.ts");
const { setDiagnosticsEnabled, readDiagnostics } = await import("../services/logger.ts");
const { loadRowLedger } = await import("../services/row-ledger.ts");
const {
  completeCurrentParcelCard,
  deleteIndependentParcelCode,
  emptyState,
  insertRecognizedParcelCode,
  completeIndependentParcelCode,
  forceCompleteShipment,
  loadState,
  removeShipmentWithCleanup,
  savePlatformParcelData,
  saveState,
  setShipmentNote,
} = await import("../services/storage.ts");

const OWNER_ID = "a".repeat(64);
const ENDPOINT_ID = `scripting-parcel:${"b".repeat(64)}`;
const EPOCH = "11111111-2222-4333-8444-555555555555";

function resetEnv(at = NOW): string {
  clock = at;
  memory.clear();
  resetParcelCloudDeniedBackoffForTests();
  setDiagnosticsEnabled(true);
  saveGatewayToken("AbCdEfGh_123-456");
  saveState(emptyState(), clock);
  const scope = mealCredentialScope();
  assert.ok(scope);
  return scope!;
}

function makeManualShipment(waybill: string, overrides: Partial<Shipment> = {}): Shipment {
  const base: Shipment = {
    identity: {
      id: `interface5:manual:${waybill}`,
      bindingSource: "interface5",
      sourceOwner: "manual",
      sourceId: waybill,
      phoneTail: "1234",
      courierCode: "zto",
      rawCourierCode: "zto",
      companyName: "中通快递",
      manuallyAdded: true,
      createdAtMs: clock - 20_000,
    },
    timeline: {
      provider: "v6",
      complete: false,
      structuredStatus: true,
      waybill,
      courierCode: "zto",
      companyName: "中通快递",
      semantic: "TRANSIT",
      statusEventAtMs: clock - 10_000,
      latestTimeText: "2026-11-26 11:50:00",
      latestDetail: "快件运输中",
      tracks: [
        {
          timeMs: clock - 10_000,
          timeText: "2026-11-26 11:50:00",
          detail: "快件运输中",
          statusCode: "TRANSIT",
          raw: {},
        },
        {
          timeMs: clock - 20_000,
          timeText: "2026-11-26 11:40:00",
          detail: "已揽收",
          statusCode: "PICKED",
          raw: {},
        },
      ],
      successAtMs: clock - 5_000,
    },
    sourceTimeline: null,
    manualTimelines: [],
    updatedAtMs: clock - 5_000,
  };
  return {
    ...base,
    ...overrides,
    identity: { ...base.identity, ...(overrides.identity ?? {}) },
    timeline: { ...base.timeline, ...(overrides.timeline ?? {}) },
  };
}

function makeAutomaticShipment(waybill: string, overrides: Partial<Shipment> = {}): Shipment {
  const base = makeManualShipment(waybill, overrides);
  return {
    ...base,
    ...overrides,
    identity: {
      ...base.identity,
      id: `interface5:cainiao:${waybill}`,
      sourceOwner: "account:13800001234",
      sourceProvider: "cainiao",
      phone: "13800001234",
      manuallyAdded: false,
      ...(overrides.identity ?? {}),
    },
  };
}

function waitingPickup(waybill: string, overrides: Partial<Shipment> = {}): Shipment {
  const row = makeManualShipment(waybill);
  return { ...row, timeline: { ...row.timeline, semantic: "WAITING_PICKUP" }, ...overrides };
}

function cloudPickup(recordId: string, waybill: string, capturedAt: number) {
  return {
    recordId, type: "parcel_pickup" as const, revision: 1, changedAt: capturedAt, editedAt: capturedAt,
    lifecycle: "active" as const, historyAt: 0, deleted: false,
    payload: { waybill, code: "T-210", location: "Example station", capturedAt },
  };
}

function pickupCards() {
  const state = loadState(clock);
  return activePickupCards(state.shipments, state.pickupCodeRecords);
}

function writeCloudFixture(scope: string, snapshot: ReturnType<typeof readParcelCloudState>) {
  memory.set("file:/group/pipi-deliveries/parcel-cloud-sync-v1.json",
    JSON.stringify({ version: 1, scopes: { [scope]: snapshot } }));
}

test("New linked handoffs use the Android wire IDs for the same code and appointment", async () => {
  const scope = resetEnv(1000);
  await seedCloudSessionAndRemote([]);
  const waybill = "SF" + "0".repeat(12) + "2";
  const base = { kind: "handoff" as const, waybill, code: "A123", capturedAtMs: clock };
  // Shared with Android's linked-handoff cloud identity vectors.
  const vectors = [
    [{}, "06226742-95ae-582c-96f1-64be11e544ec"],
    [{ windowStartAtMs: 2000, windowEndAtMs: 4000, windowText: "ignored label" }, "afeb885d-c37f-5806-bd98-50bb30bfe95c"],
    [{ windowText: "预约/次日" }, "8b47eaf6-e5f4-5c24-b52e-87137ce8f1ee"],
  ] as const;
  for (const [window] of vectors) {
    assert.equal(insertRecognizedParcelCode({ ...base, ...window, id: randomUUID() }, clock).added, true);
  }
  assert.equal(insertRecognizedParcelCode({ ...base, code: "B123", id: randomUUID() }, clock).added, true);
  reconcileParcelCloudRecordsWithLocal(scope, ++clock);
  const state = readParcelCloudState(scope);
  assert.equal(Object.keys(state.edits).length, 4);
  for (const [, wireId] of vectors) {
    assert.ok(state.edits[wireId], wireId);
    const pending = { ...state, edits: { [wireId]: state.edits[wireId] } };
    assert.equal(prepareParcelBatch(pending, randomUUID()).batch?.mutations[0].recordId, wireId);
  }
});

test("A peer sync before first upload and an existing legacy mapping both preserve the local handoff", async () => {
  const waybill = "SF" + "0".repeat(12) + "2";
  for (const wireId of ["06226742-95ae-582c-96f1-64be11e544ec", randomUUID()]) {
    const scope = resetEnv();
    const localId = randomUUID(), capturedAt = clock;
    insertRecognizedParcelCode({ id: localId, kind: "handoff", waybill, code: "A123", capturedAtMs: capturedAt }, clock);
    const remote = { recordId: wireId, type: "parcel_handoff", revision: 1, changedAt: ++clock, editedAt: clock,
      lifecycle: "active", historyAt: 0, deleted: false, payload: { platform: "unknown", waybill, code: "A123", capturedAt: capturedAt - 6500 } };
    await seedCloudSessionAndRemote([remote]);
    assert.deepEqual(loadState(clock).pickupCodeRecords?.map(item => item.id), [localId]);
    assert.equal(readParcelCloudState(scope).synced[wireId].localKey, "code:" + localId);
    const prior = readParcelCloudState(scope);
    writeCloudFixture(scope, { ...prior, remote: {} });
    completeIndependentParcelCode(localId, ++clock);
    reconcileParcelCloudRecordsWithLocal(scope, ++clock);
    assert.deepEqual(Object.keys(readParcelCloudState(scope).edits), [wireId]);
  }
});

test("A captured handoff links a real waybill without creating a shipment and survives a second device and older replay", async () => {
  let scope = resetEnv();
  await seedCloudSessionAndRemote([]);
  const id = randomUUID(), waybill = "TEST81234567", capturedAt = clock;
  const handoff = { id, kind: "handoff" as const, waybill, carrierCode: "SF", code: "5063", capturedAtMs: capturedAt };
  insertRecognizedParcelCode(handoff, clock);
  assert.equal(insertRecognizedParcelCode({ ...handoff, id: randomUUID(), capturedAtMs: ++clock }, clock).record?.id, id);
  assert.equal(pickupCards().length, 1);
  assert.equal(loadState().shipments.length, 0);
  reconcileParcelCloudRecordsWithLocal(scope, ++clock);
  const local = readParcelCloudState(scope);
  assert.equal(parcelPullRequest(local).includeParcelCodeLinks, true);
  const batch = prepareParcelBatch(local, randomUUID()).batch!;
  assert.equal(batch.includeParcelCodeLinks, true);
  const payload = batch.mutations[0].payload!;
  assert.equal(payload.platform, "unknown");
  assert.equal(payload.waybill, waybill);
  assert.equal(payload.carrierCode, "SF");

  scope = resetEnv(clock);
  const remote = { recordId: id, type: "parcel_handoff" as const, revision: 1, changedAt: clock, editedAt: clock,
    lifecycle: "active" as const, historyAt: 0, deleted: false, payload };
  await seedCloudSessionAndRemote([remote]);
  let record = loadState().pickupCodeRecords![0];
  assert.equal(record.platform, undefined);
  assert.equal(record.waybill, waybill);
  assert.equal(record.carrierCode, "SF");
  assert.equal(pickupCards()[0].carrierIcon, "sf");
  assert.equal(loadState().shipments.length, 0);
  const oldPayload = { platform: "unknown", code: handoff.code, capturedAt, note: "Example note" };
  writeCloudFixture(scope, { ...readParcelCloudState(scope), remote: { [id]: {
    ...remote, revision: 2, editedAt: ++clock, payload: oldPayload,
  } } });
  assert.equal(readParcelCloudState(scope).remote[id].payload?.note, "Example note");
  assert.equal(readParcelCloudState(scope).synced[id].revision, 1);
  reconcileParcelCloudRecordsWithLocal(scope, ++clock);
  assert.equal(readParcelCloudState(scope).synced[id].revision, 2);
  record = loadState().pickupCodeRecords![0];
  assert.deepEqual([record.waybill, record.carrierCode, record.note], [waybill, "SF", "Example note"]);
  completeIndependentParcelCode(id, ++clock);
  reconcileParcelCloudRecordsWithLocal(scope, ++clock);
  const completion = readParcelCloudState(scope).edits[id];
  assert.deepEqual([completion.lifecycle, completion.payload?.waybill, completion.payload?.carrierCode], ["history", waybill, "SF"]);
  assert.equal(loadState().shipments.length, 0);
  assert.equal(pickupCards().length, 0);
});

test("Upgrading the projection replays known handoffs at the same revision and imports formerly hidden ones", async () => {
  const { parcelCodeCarrier } = await import("../services/parcel-cloud-pickup");
  assert.equal(parcelCodeCarrier("v1-hold_new"), "V1-HOLD_NEW");
  assert.equal(parcelCodeCarrier("z".repeat(32)), "Z".repeat(32));
  assert.equal(parcelCodeCarrier("z".repeat(33)), undefined);
  const scope = resetEnv();
  const capturedAt = clock - 2_000;
  const known = { recordId: randomUUID(), type: "parcel_handoff" as const, revision: 1, changedAt: capturedAt, editedAt: capturedAt,
    lifecycle: "active" as const, historyAt: 0, deleted: false, payload: { platform: "cainiao", code: "3049", capturedAt } };
  await seedCloudSessionAndRemote([known]);
  const snapshot = readParcelCloudState(scope);
  writeCloudFixture(scope, { ...snapshot, parcelCodeLinksSnapshot: undefined });
  const waybill = "TEST81234568";
  const unknown = { ...known, recordId: randomUUID(), revision: 2,
    payload: { ...known.payload, platform: "unknown", code: "8432", waybill, carrierCode: "SF" } };
  await seedCloudSessionAndRemote([{ ...known, payload: { ...known.payload, waybill, carrierCode: "SF" } }, unknown]);
  assert.equal(readParcelCloudState(scope).parcelCodeLinksSnapshot, true);
  const records = loadState().pickupCodeRecords ?? [];
  assert.deepEqual(records.map(row => [row.platform, row.waybill, row.carrierCode]), [
    ["cainiao", waybill, "SF"], [undefined, waybill, "SF"],
  ]);
  assert.equal(pickupCards().length, 2);
});

test("An existing pickup owner and a first-seen pickup both retain their card without a tracking query", () => {
  for (const tracked of [false, true]) {
    resetEnv();
    const waybill = "TEST91234568", id = randomUUID();
    if (tracked) saveState({ ...loadState(), shipments: [waitingPickup(waybill)] }, ++clock);
    const pickup = { id, kind: "pickup" as const, waybill, carrierCode: "SF", code: "6-24-03", capturedAtMs: ++clock };
    insertRecognizedParcelCode(pickup, clock);
    insertRecognizedParcelCode({ ...pickup, id: randomUUID(), capturedAtMs: ++clock }, clock);
    const state = loadState();
    assert.equal(pickupCards().length, 1);
    assert.equal(state.shipments.length, tracked ? 1 : 0);
    assert.equal(state.pickupCodeRecords?.length || 0, tracked ? 0 : 1);
    const target = pickupCards()[0].target!;
    assert.equal(tracked ? "shipmentId" in target : "recordId" in target && target.recordId === id, true);
    if (tracked) assert.equal(state.shipments[0].pickup?.cloudRecordId, id);
  }
});

test("A first-seen pickup keeps its station and carrier sticker after reload, another device and a legacy replay", async () => {
  const { recognizeParcelCodes } = await import("../services/parcel-code-ocr");
  const { parcelTextRows } = await import("../services/parcel-waybill-ocr");
  const { parcelCardArtwork } = await import("../services/parcel-card-appearance");
  const { linkedPickupIdentity } = await import("../services/parcel-cloud-pickup");
  let scope = resetEnv();
  await seedCloudSessionAndRemote([]);
  const waybill = "5280000000007", id = randomUUID();
  const { lookup } = recognizeParcelCodes(parcelTextRows("菜鸟驿站\n顺丰速运承运\n运单号 " + waybill + "\n取件码 6-24-03"), clock);
  assert.deepEqual([lookup?.pickup?.platform, lookup?.pickup?.carrierCode], ["cainiao", "SF"]);
  insertRecognizedParcelCode({ ...lookup!.pickup!, id, kind: "pickup", capturedAtMs: clock, waybill }, clock);
  const wireId = parcelDetailRecordId("parcel-pickup-link:", linkedPickupIdentity({ waybill, code: "6-24-03" })!);
  const verify = () => {
    assert.equal(loadState().shipments.length, 0);
    const [record] = loadState().pickupCodeRecords!;
    assert.deepEqual([record.platform, record.carrierCode, record.waybill], ["cainiao", "SF", waybill]);
    assert.equal(parcelCardArtwork(pickupCards()[0]).sticker?.name, "sf.png");
  };
  verify();
  reconcileParcelCloudRecordsWithLocal(scope, ++clock);
  const payload = readParcelCloudState(scope).edits[wireId].payload!;
  assert.deepEqual([payload.brandId, payload.carrierCode], ["cainiao", "SF"]);
  scope = resetEnv(clock);
  const remote = { recordId: wireId, type: "parcel_pickup" as const, revision: 1, changedAt: clock, editedAt: clock,
    lifecycle: "active" as const, historyAt: 0, deleted: false, payload };
  await seedCloudSessionAndRemote([remote]);
  verify();
  const { carrierCode, ...old } = payload;
  writeCloudFixture(scope, { ...readParcelCloudState(scope), remote: { [wireId]: {
    ...remote, revision: 2, editedAt: ++clock, payload: { ...old, note: "Updated elsewhere" },
  } } });
  reconcileParcelCloudRecordsWithLocal(scope, ++clock);
  verify();
  assert.equal(loadState().pickupCodeRecords![0].note, "Updated elsewhere");
});

test("An SMS pickup is synced only when the station is supported by the parcel service", async () => {
  const scope = resetEnv();
  await seedCloudSessionAndRemote([]);
  const { saveSmsPickupFromIntent } = await import("../services/parcel-shortcut.ts");
  for (const [station, pickupCode] of [["欢猫驿站", "5-2-0210"], ["菜鸟驿站", "5-2-0211"]]) {
    saveSmsPickupFromIntent({
      kind: "pipi.sms.pickup", station, pickupCode, pickupLocation: "Sample station",
    }, ++clock);
  }
  reconcileParcelCloudRecordsWithLocal(scope, ++clock);
  const outgoing = Object.values(readParcelCloudState(scope).edits).filter(edit => edit.type === "parcel_pickup");
  assert.deepEqual(outgoing.map(edit => edit.payload?.brandId), ["cainiao"]);
  assert.equal(pickupCards().length, 2);
});

test("An SMS and an indexed platform pickup retain the tracked card in either arrival order", async () => {
  const { savePlatformParcelData } = await import("../services/storage.ts");
  const { saveSmsPickupFromIntent } = await import("../services/parcel-shortcut");
  const waybill = "TESTSMSPICKUP210";
  const sms = { kind: "pipi.sms.pickup", station: "欢猫驿站", pickupCode: "5-2-0210", pickupLocation: "样例星舟园 3号柜" };
  for (const smsFirst of [false, true]) {
    resetEnv();
    const tracked = waitingPickup(waybill);
    const observed = saveState({ ...loadState(), shipments: [tracked] }, ++clock);
    if (smsFirst) assert.equal(saveSmsPickupFromIntent(sms, ++clock)?.added, true);
    const sync = savePlatformParcelData({ observed, owner: "synthetic-station", current: () => true, parcels: [
      { source: "cainiao", waybill, code: sms.pickupCode, name: "菜鸟驿站（样例星舟园）" },
    ] }, ++clock);
    assert.equal(sync.state.shipments[0].pickup?.waybill, waybill);
    assert.equal(saveSmsPickupFromIntent(sms, ++clock)?.added, false);
    assert.equal(pickupCards().length, 1);
    assert.equal(loadState().pickupCodeRecords?.length || 0, 0);
    const [card] = pickupCards();
    assert.ok(card.target && "shipmentId" in card.target && card.target.shipmentId === tracked.identity.id);
    assert.equal(card.location, "菜鸟驿站（样例星舟园）");
    completeCurrentParcelCard(card, ++clock);
    assert.equal(saveSmsPickupFromIntent(sms, ++clock)?.added, false);
    assert.equal(pickupCards().length, 0, "replaying the SMS cannot reopen today's tracked completion");
  }
});

test("A later SMS cabinet qualifier stays local across a cloud update", async () => {
  const scope = resetEnv();
  await seedCloudSessionAndRemote([]);
  const { saveSmsPickupFromIntent } = await import("../services/parcel-shortcut");
  const sms = { kind: "pipi.sms.pickup", station: "菜鸟驿站", pickupCode: "5-2-0212", pickupLocation: "样例云杉园" };
  const first = saveSmsPickupFromIntent(sms, ++clock)!;
  saveSmsPickupFromIntent({ ...sms, pickupLocation: "样例云杉园2号柜" }, ++clock);
  reconcileParcelCloudRecordsWithLocal(scope, ++clock);
  const snapshot = readParcelCloudState(scope);
  const [edit] = Object.values(snapshot.edits).filter(item => item.type === "parcel_pickup");
  assert.equal(edit.payload?.location, sms.pickupLocation);
  assert.ok(!Object.hasOwn(edit.payload!, "smsLocationDetails"));
  const remote = { recordId: edit.recordId, type: edit.type, revision: 1, changedAt: ++clock, editedAt: clock,
    lifecycle: "active" as const, historyAt: 0, deleted: false, payload: { ...edit.payload, note: "Updated" } };
  writeCloudFixture(scope, { ...snapshot, edits: {}, remote: { [edit.recordId]: remote } });
  reconcileParcelCloudRecordsWithLocal(scope, clock);
  assert.equal(loadState().pickupCodeRecords?.find(item => item.id === first.record.id)?.note, "Updated");
  assert.equal(saveSmsPickupFromIntent({ ...sms, pickupLocation: "样例云杉园3号柜" }, ++clock)?.added, true);
  assert.equal(pickupCards().length, 2);
});

test("A waybill pickup is visible before its parcel and attaches once in either arrival order", async () => {
  for (const ownerFirst of [false, true]) {
    const scope = resetEnv();
    const waybill = "TESTPICKUP210";
    const record = cloudPickup(randomUUID(), waybill, clock - 2_000);
    if (ownerFirst) saveState({ ...loadState(), shipments: [waitingPickup(waybill)] }, clock);
    await seedCloudSessionAndRemote([record]);
    if (!ownerFirst) {
      assert.equal(loadState().shipments.length, 0);
      assert.equal(pickupCards().length, 1);
      assert.deepEqual(pickupCards()[0]?.target, { recordId: record.recordId });
      assert.ok(pickupCards()[0]?.title.includes(waybill));
      assert.equal(pickupCards()[0]?.platform, undefined);
      saveState({ ...loadState(), shipments: [waitingPickup(waybill)] }, ++clock);
    }
    assert.equal(loadState().shipments[0]?.pickup?.code, record.payload.code);
    assert.equal(pickupCards().length, 1);
    assert.ok(pickupCards()[0]?.target && "shipmentId" in pickupCards()[0]!.target!);
    for (let replay = 0; replay < 2; replay++) reconcileParcelCloudRecordsWithLocal(scope, ++clock);
    assert.equal(pickupCards().length, 1);
    assert.equal(Object.values(readParcelCloudState(scope).edits).filter(edit => edit.type === "parcel_pickup").length, 0);
  }
});

test("A saved cloud code stays actionable while its newly indexed parcel is still in transit", async () => {
  resetEnv();
  const waybill = "TESTPICKUP220";
  const record = cloudPickup(randomUUID(), waybill, clock - 2_000);
  await seedCloudSessionAndRemote([record]);
  saveState({ ...loadState(), shipments: [makeManualShipment(waybill)] }, ++clock);
  assert.deepEqual(pickupCards().map(card => card.target), [{ recordId: record.recordId }]);
  saveState({ ...loadState(), shipments: [waitingPickup(waybill)] }, ++clock);
  const [card] = pickupCards();
  assert.ok(card?.target && "shipmentId" in card.target);
  assert.equal(card.code, record.payload.code);
});

test("A bound pickup accepts and clears a remote note while preserving locally known station fields", async () => {
  const scope = resetEnv();
  const waybill = "TESTPICKUP221";
  const base = cloudPickup(randomUUID(), waybill, clock - 2_000);
  const station = { owner: "synthetic-owner", atMs: base.payload.capturedAt };
  const shipment = waitingPickup(waybill, { note: "First", pickup: {
    platform: "cainiao", waybill, waybillGeneration: 0, code: base.payload.code, capturedAtMs: base.payload.capturedAt,
    locationName: "Example station", address: "Synthetic address", cainiaoArrival: station,
  } });
  saveState({ ...loadState(), shipments: [shipment] }, clock);
  const record = { ...base, payload: { ...base.payload, location: "Example station Synthetic address", brandId: "cainiao", note: "First" } };
  await seedCloudSessionAndRemote([record]);
  for (const [index, note] of ["Updated", ""].entries()) {
    const snapshot = readParcelCloudState(scope);
    writeCloudFixture(scope, { ...snapshot, remote: { ...snapshot.remote, [base.recordId]: {
      ...record, revision: index + 2, editedAt: ++clock, payload: { ...record.payload, note },
    } } });
    reconcileParcelCloudRecordsWithLocal(scope, clock);
    const [row] = loadState().shipments;
    assert.equal(row?.note || "", note);
    assert.equal(row?.pickup?.locationName, "Example station");
    assert.equal(row?.pickup?.address, "Synthetic address");
    assert.deepEqual(row?.pickup?.cainiaoArrival, station);
    assert.equal(readParcelCloudState(scope).edits[base.recordId], undefined);
  }
});

test("A parcel refresh keeps the pickup cloud identity; its remote completion or deletion affects only that capture", async () => {
  const scope = resetEnv();
  const waybill = "TESTPICKUP215";
  const record = cloudPickup(randomUUID(), waybill, clock - 2_000);
  const owner = waitingPickup(waybill);
  saveState({ ...loadState(), shipments: [owner] }, clock);
  await seedCloudSessionAndRemote([record]);
  const refreshed = savePlatformParcelData({ observed: loadState(), owner: "synthetic-owner", current: () => true,
    parcels: [{ source: "cainiao", waybill, code: record.payload.code, address: "Synthetic address" }] }, ++clock).state;
  assert.equal(refreshed.shipments[0]?.pickup?.address, "Synthetic address");
  reconcileParcelCloudRecordsWithLocal(scope, clock);
  const projected = Object.values(readParcelCloudState(scope).edits).filter(item => item.type === "parcel_pickup");
  assert.deepEqual(projected.map(item => item.recordId), [record.recordId]);
  const completedAt = ++clock;
  let snapshot = readParcelCloudState(scope);
  writeCloudFixture(scope, { ...snapshot, edits: {}, remote: { [record.recordId]: {
    ...record, revision: 2, lifecycle: "history", historyAt: record.payload.capturedAt, editedAt: completedAt,
    payload: { ...record.payload, completedAt },
  } } });
  reconcileParcelCloudRecordsWithLocal(scope, ++clock);
  assert.equal(loadState().shipments[0]?.pickup?.completedAtMs, completedAt);
  assert.equal(loadState().shipments[0]?.forcedCompletedAtMs, undefined);
  assert.deepEqual(pickupCards(), []);
  snapshot = readParcelCloudState(scope);
  writeCloudFixture(scope, { ...snapshot, remote: { [record.recordId]: {
    ...record, revision: 3, deleted: true, reason: "user", payload: undefined, editedAt: ++clock,
  } } });
  for (let replay = 0; replay < 2; replay++) reconcileParcelCloudRecordsWithLocal(scope, ++clock);
  assert.equal(loadState().shipments[0]?.pickup, undefined);
  assert.equal(loadState().shipments.length, 1);
  assert.deepEqual(readParcelCloudState(scope).edits, {});
});

test("Equal-time pickup conflicts use the same digest in both arrival orders", async () => {
  for (const ownerFirst of [false, true]) {
    const scope = resetEnv();
    const waybill = "TESTPICKUP216";
    const capturedAt = clock - 2_000;
    const record = cloudPickup(randomUUID(), waybill, capturedAt);
    const owner = waitingPickup(waybill, { updatedAtMs: capturedAt,
      pickup: { waybill, waybillGeneration: 0, code: "Z-216", capturedAtMs: capturedAt } });
    if (ownerFirst) saveState({ ...loadState(), shipments: [owner] }, clock);
    await seedCloudSessionAndRemote([record]);
    if (!ownerFirst) saveState({ ...loadState(), shipments: [owner] }, ++clock);
    reconcileParcelCloudRecordsWithLocal(scope, clock);
    assert.deepEqual(pickupCards().map(({ code }) => code), ["Z-216"]);
    const edits = Object.values(readParcelCloudState(scope).edits).filter(edit => edit.type === "parcel_pickup");
    assert.deepEqual(edits.map(edit => [edit.recordId, edit.payload?.code]), [[record.recordId, "Z-216"]]);
  }
});

test("A previously misattached pickup is removed from the reused parcel when its legacy baseline replays", async () => {
  const scope = resetEnv();
  const record = cloudPickup(randomUUID(), "TESTPICKUP217", clock - 20_000);
  const waybill = record.payload.waybill;
  const generation = clock - 10_000;
  await seedCloudSessionAndRemote([]);
  const owner = waitingPickup(waybill, { waybillReuseAtMs: generation,
    pickup: { code: record.payload.code, waybill, waybillGeneration: generation, capturedAtMs: record.payload.capturedAt } });
  saveState({ ...loadState(), shipments: [owner] }, clock);
  const snapshot = readParcelCloudState(scope);
  writeCloudFixture(scope, { ...snapshot, remote: { [record.recordId]: record }, synced: {
    [record.recordId]: { type: "parcel_pickup", revision: 1, editedAt: record.editedAt, localKey: "waybill_pickup:" + waybill },
  } });
  reconcileParcelCloudRecordsWithLocal(scope, ++clock);
  assert.equal(loadState().shipments[0]?.pickup, undefined);
  assert.deepEqual(pickupCards().map(card => card.target), [{ recordId: record.recordId }]);
  assert.deepEqual(readParcelCloudState(scope).edits, {});
});

test("Distinct cloud captures on the same waybill keep their own IDs, completion and deletion", async () => {
  for (const together of [false, true]) {
    const scope = resetEnv();
    const waybill = "TESTPICKUP218";
    const older = cloudPickup(randomUUID(), waybill, clock - 2_000);
    const newer = cloudPickup(randomUUID(), waybill, clock - 1_000);
    newer.payload.code = "T-218";
    saveState({ ...loadState(), shipments: [waitingPickup(waybill)] }, clock);
    await seedCloudSessionAndRemote(together ? [newer, older] : [older]);
    if (!together) {
      const snapshot = readParcelCloudState(scope);
      writeCloudFixture(scope, { ...snapshot, remote: { ...snapshot.remote, [newer.recordId]: newer } });
    }
    for (let replay = 0; replay < 2; replay++) reconcileParcelCloudRecordsWithLocal(scope, ++clock);
    assert.equal(loadState().shipments[0]?.pickup?.code, newer.payload.code);
    assert.deepEqual(pickupCards().map(card => card.code).sort(), [older.payload.code, newer.payload.code].sort());
    assert.deepEqual(readParcelCloudState(scope).edits, {});
    deleteIndependentParcelCode(older.recordId, ++clock);
    reconcileParcelCloudRecordsWithLocal(scope, clock);
    assert.equal(readParcelCloudState(scope).edits[older.recordId]?.deleted, true);
    assert.deepEqual(pickupCards().map(card => card.code), [newer.payload.code]);
  }
});

test("An active shipment card covers another saved copy of its code only in the same generation", async () => {
  resetEnv();
  const waybill = "TESTPICKUP222";
  const generation = clock - 5_000;
  const originals = [clock - 6_000, clock - 3_000, clock - 2_000].map(time => cloudPickup(randomUUID(), waybill, time));
  saveState({ ...loadState(), shipments: [waitingPickup(waybill, { waybillReuseAtMs: generation })] }, clock);
  await seedCloudSessionAndRemote(originals);
  assert.equal(loadState().pickupCodeRecords?.length, 2);
  assert.deepEqual(pickupCards().map(card => card.capturedAtMs).sort(), [originals[0]!.payload.capturedAt, originals[2]!.payload.capturedAt]);
});

test("A legacy waybill-only sync baseline recovers a missing pickup at the same cloud revision", async () => {
  const scope = resetEnv();
  const record = cloudPickup(randomUUID(), "TESTPICKUP211", clock - 2_000);
  await seedCloudSessionAndRemote([]);
  const snapshot = readParcelCloudState(scope);
  writeCloudFixture(scope, { ...snapshot, remote: { [record.recordId]: record }, synced: {
    [record.recordId]: { type: "parcel_pickup", revision: 1, editedAt: record.editedAt, localKey: "waybill_pickup:" + record.payload.waybill },
  } });
  reconcileParcelCloudRecordsWithLocal(scope, ++clock);
  assert.deepEqual(pickupCards().map(card => card.code), [record.payload.code]);
  reconcileParcelCloudRecordsWithLocal(scope, ++clock);
  assert.equal(pickupCards().length, 1);
  assert.deepEqual(readParcelCloudState(scope).edits, {});
});

test("A tombstone received during upgrade removes only the original legacy waybill capture", async () => {
  for (const same of [false, true]) {
    const scope = resetEnv();
    const waybill = "TESTPICKUP219";
    const record = cloudPickup(randomUUID(), waybill, clock - 2_000);
    await seedCloudSessionAndRemote([]);
    const capturedAtMs = same ? record.payload.capturedAt : clock;
    saveState({ ...loadState(), shipments: [waitingPickup(waybill, { pickup: {
      waybill, waybillGeneration: 0, capturedAtMs, code: record.payload.code,
    } })] }, clock);
    const snapshot = readParcelCloudState(scope);
    writeCloudFixture(scope, { ...snapshot, remote: { [record.recordId]: {
      ...record, payload: undefined, revision: 2, reason: "user", deleted: true,
    } }, synced: { [record.recordId]: {
      type: "parcel_pickup", revision: 1, editedAt: record.editedAt, localKey: "waybill_pickup:" + waybill,
      localDigest: canonicalWholeRecordDigest("parcel_pickup", "active", record.payload, clock),
    } } });
    for (let replay = 0; replay < 2; replay++) reconcileParcelCloudRecordsWithLocal(scope, ++clock);
    assert.equal(loadState().shipments[0]?.pickup?.capturedAtMs, same ? undefined : capturedAtMs);
    const edits = Object.values(readParcelCloudState(scope).edits).filter(edit => edit.type === "parcel_pickup");
    assert.deepEqual(edits.map(edit => edit.recordId), same ? [] :
      [parcelDetailRecordId("parcel-waybill-pickup:", waybill + ":" + capturedAtMs)]);
  }
});

test("An earlier generation cannot supply or receive a new parcel's pickup", async () => {
  const scope = resetEnv();
  const waybill = "TESTPICKUP212";
  const record = cloudPickup(randomUUID(), waybill, clock - 20_000);
  const generation = clock - 10_000;
  const owner = waitingPickup(waybill, { waybillReuseAtMs: generation });
  saveState({ ...loadState(), shipments: [owner] }, clock);
  await seedCloudSessionAndRemote([record]);
  assert.equal(loadState().shipments[0]?.pickup, undefined);
  const capturedAtMs = ++clock;
  saveState({ ...loadState(), shipments: [{ ...owner, pickup: {
    waybill, waybillGeneration: generation, capturedAtMs, code: "T-212",
  } }] }, clock);
  reconcileParcelCloudRecordsWithLocal(scope, clock);
  const edits = readParcelCloudState(scope).edits;
  assert.equal(edits[record.recordId], undefined);
  assert.equal(edits[parcelDetailRecordId("parcel-waybill-pickup:", waybill + ":" + capturedAtMs)]?.payload?.code, "T-212");
});

test("Completing or deleting a detached pickup before parcel admission cannot revive or duplicate it", async () => {
  for (const action of ["complete", "delete"]) {
    const scope = resetEnv();
    const record = cloudPickup(randomUUID(), "TESTPICKUP213", clock - 2_000);
    await seedCloudSessionAndRemote([record]);
    const [card] = pickupCards();
    assert.ok(card);
    if (action === "complete") completeCurrentParcelCard(card, ++clock);
    else deleteIndependentParcelCode(record.recordId, ++clock);
    const owner = waitingPickup(record.payload.waybill);
    saveState({ ...loadState(), shipments: [owner] }, ++clock);
    for (let replay = 0; replay < 2; replay++) reconcileParcelCloudRecordsWithLocal(scope, ++clock);
    assert.deepEqual(pickupCards(), []);
    assert.equal(loadState().shipments[0]?.forcedCompletedAtMs, undefined);
    const edits = Object.values(readParcelCloudState(scope).edits).filter(edit => edit.type === "parcel_pickup");
    assert.equal(edits.length, 1);
    assert.equal(edits[0]?.recordId, record.recordId);
    if (action === "complete") {
      assert.equal(edits[0]?.lifecycle, "history");
      assert.equal(edits[0]?.payload?.waybill, record.payload.waybill);
    } else assert.equal(edits[0]?.deleted, true);
  }
});

test("Cloud note replay preserves the owner, phone scope and waybill used by station snapshots", async () => {
  resetEnv();
  const owner = "synthetic-owner";
  const waybill = "TESTSTATION214";
  const parcel = { source: "cainiao" as const, viaPhone: true, waybill, code: "T-214", name: "Example station",
    address: "Synthetic address", stationArrivedAtMs: clock - 1_000 };
  const saveStation = (account: string, parcels: typeof parcel[], accountComplete: boolean, phoneComplete: boolean) =>
    savePlatformParcelData({ observed: loadState(), owner: account, parcels: [], current: () => true,
      cainiaoStations: { parcels, accountComplete, phoneComplete } }, clock).state;
  const [local] = saveStation(owner, [parcel], false, true).pickupCodeRecords!;
  const record = cloudPickup(parcelDetailRecordId("parcel-pickup:", local!.id), waybill, clock);
  await seedCloudSessionAndRemote([{ ...record, editedAt: ++clock,
    payload: { code: parcel.code, brandId: "cainiao", location: parcel.name + " " + parcel.address,
      capturedAt: local!.capturedAtMs, note: "Collect later" } }]);
  const [updated] = loadState().pickupCodeRecords!;
  assert.equal(updated?.note, "Collect later");
  assert.deepEqual(updated?.kind === "pickup" && updated.cainiaoStation,
    { owner, viaPhone: true, waybillKey: cainiaoStationWaybillKey(waybill) });
  assert.equal(updated?.kind === "pickup" && updated.stationArrivedAtMs, parcel.stationArrivedAtMs);
  assert.equal(updated?.kind === "pickup" && updated.locationName, parcel.name);
  assert.equal(updated?.kind === "pickup" && updated.address, parcel.address);
  assert.equal(saveStation(owner, [], true, false).pickupCodeRecords![0]?.completedAtMs, undefined);
  assert.equal(saveStation("another-owner", [], false, true).pickupCodeRecords![0]?.completedAtMs, undefined);
  assert.equal(saveStation(owner, [], false, true).pickupCodeRecords![0]?.completedAtMs, clock);
});

async function seedCloudSessionAndRemote(
  records: readonly Record<string, unknown>[],
  cursor = 10,
  recordDetailsSupported = false,
  recordDetailsV2Supported = false,
): Promise<string> {
  const scope = mealCredentialScope()!;
  let snapshotPulled = false;
  let deltaPulled = false;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    if (url.endsWith("/session")) {
      return new Response(
        JSON.stringify({
          ok: true,
          schemaVersion: 1,
          enabled: true,
          ownerId: OWNER_ID,
          endpointId: ENDPOINT_ID,
          generation: 1,
          epoch: EPOCH,
          nextSequence: 1,
          expressParcelDetailsSupported: true,
          expressTitleClockSupported: true,
          expressWatchFeedbackSupported: true, recordDetailsSupported, recordDetailsV2Supported,
        }),
        { status: 200 },
      );
    }
    if (url.endsWith("/pull")) {
      assert.equal(body.includeRecordDetails, recordDetailsSupported || undefined);
      if (body.epoch !== EPOCH || snapshotPulled) assert.equal(body.includeRecordDetailsV2, recordDetailsV2Supported || undefined);
      if (!snapshotPulled || body.epoch !== EPOCH) {
        snapshotPulled = true;
        return new Response(
          JSON.stringify({
            ok: true,
            schemaVersion: 1,
            enabled: true,
            ownerId: OWNER_ID,
            endpointId: ENDPOINT_ID,
            generation: 1,
            epoch: EPOCH,
            nextSequence: 1,
            expressParcelDetailsSupported: true,
            expressTitleClockSupported: true,
            expressWatchFeedbackSupported: true, recordDetailsSupported, recordDetailsV2Supported,
            mode: "snapshot",
            reset: true,
            cursor,
            hasMore: false,
            records,
          }),
          { status: 200 },
        );
      }
      deltaPulled = true;
      return new Response(
        JSON.stringify({
          ok: true,
          schemaVersion: 1,
          enabled: true,
          ownerId: OWNER_ID,
          endpointId: ENDPOINT_ID,
          generation: 1,
          epoch: EPOCH,
          nextSequence: 1,
          expressParcelDetailsSupported: true,
          expressTitleClockSupported: true,
          expressWatchFeedbackSupported: true, recordDetailsSupported, recordDetailsV2Supported,
          mode: "delta",
          reset: false,
          cursor,
          hasMore: false,
          records: [],
        }),
        { status: 200 },
      );
    }
    if (url.endsWith("/mutate")) {
      // Stop right after seeding + reconciling so callers can inspect queued edits directly.
      return new Response(JSON.stringify({ ok: false, error: "cloud_sync_disabled" }), { status: 403 });
    }
    throw new Error(`Unexpected URL: ${url}`);
  }) as typeof fetch;

  await synchronizeParcelCloudRecords();
  assert.equal(snapshotPulled && deltaPulled, true);
  resetParcelCloudDeniedBackoffForTests();
  const snap = readParcelCloudState(scope);
  assert.equal(snap.cursor, cursor);
  return scope;
}

test("A negotiated Vivo Douyin sender survives missing direction and same-revision backfill", async () => {
  const scope = resetEnv();
  const waybill = "SYNTHETIC8121";
  const record = {
    recordId: randomUUID(), type: "express" as const, revision: 1, changedAt: clock - 1_000,
    editedAt: clock - 1_000, lifecycle: "active" as const, historyAt: 0, deleted: false,
    payload: { waybill, carrierCode: "zto", status: "TRANSIT", importOrigin: "vivo_douyin", createdAt: clock - 5_000 },
  };
  await seedCloudSessionAndRemote([record]);
  const shipment = () => loadState(clock).shipments.find(item => item.timeline.waybill === waybill)!;
  assert.equal(shipment().identity.sender, undefined);
  const legacy = readParcelCloudState(scope);
  writeCloudFixture(scope, { ...legacy, session: undefined, cursor: null });
  await seedCloudSessionAndRemote([{ ...record, payload: { ...record.payload, sender: true } }], 11, true);
  assert.equal(shipment().identity.manuallyAdded, true);
  assert.equal(shipment().identity.sender, true);
  assert.equal(parcelPullRequest(readParcelCloudState(scope)).includeRecordDetails, true);
  for (const [role, expected] of [[undefined, true], [false, false]] as const) {
    const current = readParcelCloudState(scope);
    const next = { ...record, revision: role === undefined ? 2 : 3, payload: { ...record.payload, sender: role } };
    writeCloudFixture(scope, { ...current, remote: { [record.recordId]: next } });
    reconcileParcelCloudRecordsWithLocal(scope, ++clock);
    assert.equal(shipment().identity.sender, expected);
  }
});

test("Cloud sender marks require a supported source and actual boolean evidence", async () => {
  resetEnv();
  const records = [true, "true", true].map((sender, index) => ({
    recordId: randomUUID(), type: "express", revision: index + 1,
    changedAt: clock - 1_000, editedAt: clock - 1_000, lifecycle: "active", historyAt: 0, deleted: false,
    payload: { waybill: "SYNTHETIC931" + index, carrierCode: "zto", status: "TRANSIT", sender,
      ...(index ? { importOrigin: "vivo_douyin" } : {}), createdAt: clock - 5_000 },
  }));
  await seedCloudSessionAndRemote(records, 10, true);
  const rows = loadState(clock).shipments;
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.filter(item => item.identity.sender).map(item => item.timeline.waybill), ["SYNTHETIC9312"]);
});

test("I-F: Worker merge rules (express_metadata, express_pdd_link, express_watch_feedback, parcel_pickup note)", () => {
  // 1. mergeParcelCloudMetadata: preserves pddpic image, merges anchorAt=min/terminalAt=max, title & estimate clocks
  const mergedMeta = mergeParcelCloudMetadata(
    {
      waybill: "YT7700000000101",
      anchorAt: 1_000,
      terminalAt: 0,
      productImageUrl: "https://img.pddpic.com/mms-material-img/goods.jpeg",
      productName: "保温杯",
      productNameObservedAt: 1_500,
      deliveryEstimate: "预计11月28日送达",
      deliveryEstimateObservedAt: 2_000,
    },
    {
      waybill: "YT7700000000101",
      anchorAt: 1_200,
      terminalAt: 5_000,
      productName: "保温杯",
      productNameObservedAt: 1_800,
      deliveryEstimate: "预计11月27日送达",
      deliveryEstimateObservedAt: 2_000, // tie on different estimate -> previous wins!
    },
  );
  assert.deepEqual(mergedMeta, {
    waybill: "YT7700000000101",
    anchorAt: 1_000,
    terminalAt: 5_000,
    productImageUrl: "https://img.pddpic.com/mms-material-img/goods.jpeg",
    productName: "保温杯",
    productNameObservedAt: 1_500,
    deliveryEstimate: "预计11月28日送达",
    deliveryEstimateObservedAt: 2_000,
  });

  // Strict newer observation replaces title & estimate while keeping pddpic image
  const newerMeta = mergeParcelCloudMetadata(mergedMeta, {
    waybill: "YT7700000000101",
    anchorAt: 1_100,
    productName: "不锈钢保温杯",
    productNameObservedAt: 3_000,
    deliveryEstimate: "预计今日送达",
    deliveryEstimateObservedAt: 3_500,
  });
  assert.equal(newerMeta.productImageUrl, "https://img.pddpic.com/mms-material-img/goods.jpeg");
  assert.equal(newerMeta.productName, "不锈钢保温杯");
  assert.equal(newerMeta.productNameObservedAt, 3_000);
  assert.equal(newerMeta.deliveryEstimate, "预计今日送达");
  assert.equal(newerMeta.deliveryEstimateObservedAt, 3_500);

  // Waybill reuse >= 24h replaces old terminal metadata
  const reusedMeta = mergeParcelCloudMetadata(
    { waybill: "YT7700000000101", anchorAt: 1_000, terminalAt: 2_000, productName: "旧包裹", productNameObservedAt: 1_500 },
    { waybill: "YT7700000000101", anchorAt: 2_000 + DAY, terminalAt: 0, productName: "新包裹", productNameObservedAt: 2_000 + DAY },
  );
  assert.equal(reusedMeta.productName, "新包裹");
  assert.equal(reusedMeta.anchorAt, 2_000 + DAY);

  // 2. mergeParcelCloudPddLink: mark-only observedAt=1 upgraded by real shippingId; tie with different ID clears to ""
  const upgradedLink = mergeParcelCloudPddLink(
    { waybill: "YT7700000000102", anchorAt: 900, terminalAt: 0, shippingId: "", observedAt: 1 },
    { waybill: "YT7700000000102", anchorAt: 1_000, terminalAt: 4_000, shippingId: "987654321", observedAt: 1_200 },
  );
  assert.deepEqual(upgradedLink, {
    waybill: "YT7700000000102",
    anchorAt: 900,
    terminalAt: 4_000,
    shippingId: "987654321",
    observedAt: 1_200,
  });
  const tiedConflictLink = mergeParcelCloudPddLink(
    upgradedLink,
    { waybill: "YT7700000000102", anchorAt: 950, terminalAt: 0, shippingId: "111222333", observedAt: 1_200 },
  );
  assert.equal(tiedConflictLink.shippingId, "");
  assert.equal(tiedConflictLink.anchorAt, 900);
  assert.equal(tiedConflictLink.terminalAt, 4_000);

  // 3. mergeParcelCloudWatchFeedback: higher actedAt wins; tie "deleted" beats "completed"; tie prefers watchRecordId
  const watchId = "12345678-1234-4234-8234-123456789abc";
  assert.equal(
    mergeParcelCloudWatchFeedback(
      { waybill: "DHL100", action: "completed", actedAt: 2_000 },
      { waybill: "DHL100", action: "deleted", actedAt: 2_000 },
    ).action,
    "deleted",
  );
  assert.equal(
    mergeParcelCloudWatchFeedback(
      { waybill: "DHL100", action: "completed", actedAt: 2_000 },
      { waybill: "DHL100", action: "completed", actedAt: 2_000, watchRecordId: watchId },
    ).watchRecordId,
    watchId,
  );

  // 4. mergeParcelCloudCodeNote: omission preserves note, explicit "" clears note
  assert.equal(
    mergeParcelCloudCodeNote({ code: "1-2-3", note: "放门口" }, { code: "1-2-3" }).note,
    "放门口",
  );
  assert.equal(
    mergeParcelCloudCodeNote({ code: "1-2-3", note: "放门口" }, { code: "1-2-3", note: "" }).note,
    "",
  );
});

test("I-A & I-G: upload convergence on Worker-merged records & cloud productName stored in cloudProductName without overriding platform title", async () => {
  const scope = resetEnv();
  const waybill = "YT7700000000201";
  const metaId = parcelDetailRecordId("parcel-metadata:", waybill);
  const linkId = parcelDetailRecordId("parcel-pdd-link:", waybill);

  // Local automatic Cainiao row confirmed as PDD, with its own platform-fetched title and older estimate
  const autoRow = makeAutomaticShipment(waybill, {
    pddImport: { ownerKey: "pdd-owner", orderId: "order-1", shippingId: "5566778899" },
    platformFields: {
      waybill,
      waybillGeneration: 0,
      title: { text: "淘宝原装数据线", source: "cainiao" },
      estimate: { text: "预计11月28日送达", source: "cainiao", capturedAtMs: clock - 15_000 },
    },
  });
  // Second parcel without local platform title: should display cloudProductName fallback
  const fallbackWaybill = "YT7700000000202";
  const fallbackMetaId = parcelDetailRecordId("parcel-metadata:", fallbackWaybill);
  const manualNoTitle = makeManualShipment(fallbackWaybill);
  saveState({ ...emptyState(), shipments: [autoRow, manualNoTitle] }, clock);

  await seedCloudSessionAndRemote([
    {
      recordId: metaId,
      type: "express_metadata",
      revision: 3,
      changedAt: clock - 1_000,
      editedAt: clock - 1_000,
      lifecycle: "active",
      historyAt: 0,
      deleted: false,
      payload: {
        waybill,
        // Worker-merged earlier anchorAt + unowned pddpic image + newer remote title & estimate!
        anchorAt: clock - 25_000,
        terminalAt: 0,
        productImageUrl: "https://img.pddpic.com/mms-material-img/cable.jpeg",
        productName: "拼多多快充线",
        productNameObservedAt: clock - 2_000,
        deliveryEstimate: "预计11月27日送达",
        deliveryEstimateObservedAt: clock - 1_000,
      },
    },
    {
      recordId: linkId,
      type: "express_pdd_link",
      revision: 4,
      changedAt: clock - 1_000,
      editedAt: clock - 1_000,
      lifecycle: "active",
      historyAt: 0,
      deleted: false,
      payload: {
        waybill,
        anchorAt: clock - 25_000,
        terminalAt: 0,
        shippingId: "5566778899",
        observedAt: clock - 500,
      },
    },
    {
      recordId: fallbackMetaId,
      type: "express_metadata",
      revision: 2,
      changedAt: clock - 1_000,
      editedAt: clock - 1_000,
      lifecycle: "active",
      historyAt: 0,
      deleted: false,
      payload: {
        waybill: fallbackWaybill,
        anchorAt: clock - 20_000,
        terminalAt: 0,
        productName: "云端兜底商品名",
        productNameObservedAt: clock - 3_000,
      },
    },
  ]);

  // Advance local updatedAtMs (simulating a routine tracking poll) and run reconcile again
  clock += 10_000;
  const current = loadState(clock);
  saveState(
    {
      ...current,
      shipments: current.shipments.map((s) => ({ ...s, updatedAtMs: clock })),
    },
    clock,
  );
  reconcileParcelCloudRecordsWithLocal(scope, clock);

  const afterState = loadState(clock);
  const updatedAuto = afterState.shipments.find((s) => s.identity.sourceId === waybill)!;
  const updatedFallback = afterState.shipments.find((s) => s.identity.sourceId === fallbackWaybill)!;

  // I-G: incoming cloud productName must NOT be written into manualTitle!
  assert.equal(updatedAuto.platformFields?.manualTitle, undefined);
  assert.equal(updatedAuto.platformFields?.cloudProductName, "拼多多快充线");
  assert.equal(
    displayedPlatformFields(updatedAuto, clock).title,
    "淘宝原装数据线",
    "local platform-fetched title takes precedence over cloudProductName",
  );
  assert.equal(updatedFallback.platformFields?.manualTitle, undefined);
  assert.equal(updatedFallback.platformFields?.cloudProductName, "云端兜底商品名");
  assert.equal(
    displayedPlatformFields(updatedFallback, clock).title,
    "云端兜底商品名",
    "cloudProductName serves as fallback when neither manualTitle nor platform title exists",
  );
  assert.equal(
    needsParcelDetailFields(updatedFallback),
    true,
    "cloudProductName fallback does not suppress fetching local platform parcel details",
  );

  // I-A: ZERO outbound edits queued because remote timestamps >= local observations and Worker-merged anchorAt/observedAt + unowned productImageUrl are converged!
  const cloudSnap = readParcelCloudState(scope);
  assert.deepEqual(Object.keys(cloudSnap.edits), []);
});

test("I-B: clearing waybill-backed pickup code note sends explicit note: \"\" and converges after receipt", async () => {
  const scope = resetEnv();
  const waybill = "ZTO7700000000301";
  const capturedAt = clock - 15_000;
  const pickupId = parcelDetailRecordId("parcel-waybill-pickup:", `${waybill}:${capturedAt}`);
  const noteId = parcelDetailRecordId("parcel-note:", waybill);

  const shipment = makeManualShipment(waybill, {
    note: "放丰巢3号柜",
    pickup: {
      platform: "fengchao",
      waybill,
      waybillGeneration: 0,
      capturedAtMs: capturedAt,
      code: "88-2-109",
      locationName: "丰巢快递柜",
    },
  });
  saveState({ ...emptyState(), shipments: [shipment] }, clock);

  await seedCloudSessionAndRemote([
    {
      recordId: pickupId,
      type: "parcel_pickup",
      revision: 2,
      changedAt: clock - 2_000,
      editedAt: clock - 2_000,
      lifecycle: "active",
      historyAt: 0,
      deleted: false,
      payload: {
        waybill,
        brandId: "fengchao",
        code: "88-2-109",
        location: "丰巢快递柜",
        capturedAt,
        note: "放丰巢3号柜",
      },
    },
    {
      recordId: noteId,
      type: "express_note",
      revision: 2,
      changedAt: clock - 2_000,
      editedAt: clock - 2_000,
      lifecycle: "active",
      historyAt: 0,
      deleted: false,
      payload: {
        subject: `waybill:${waybill}`,
        waybill,
        note: "放丰巢3号柜",
        anchorAt: clock - 20_000,
        status: "TRANSIT",
      },
    },
  ]);

  // Initially converged
  assert.deepEqual(Object.keys(readParcelCloudState(scope).edits), []);

  // User clears shipment note locally
  clock += 5_000;
  setShipmentNote(loadState(clock).shipments[0]!, "", clock);
  reconcileParcelCloudRecordsWithLocal(scope, clock);

  const editsAfterClear = readParcelCloudState(scope).edits;
  assert.equal(editsAfterClear[noteId]?.deleted, true, "express_note queued for deletion");
  assert.ok(editsAfterClear[pickupId], "waybill parcel_pickup queued to clear note");
  assert.equal(
    editsAfterClear[pickupId]!.payload?.note,
    "",
    "I-B: cleared waybill pickup note must send explicit empty string note: \"\"",
  );

  // Simulate Worker applying both mutations and verify convergence on next reconcile
  const mutatedBodies: Record<string, unknown>[] = [];
  let seq = 1;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    if (url.endsWith("/pull")) {
      return new Response(
        JSON.stringify({
          ok: true,
          schemaVersion: 1,
          enabled: true,
          ownerId: OWNER_ID,
          endpointId: ENDPOINT_ID,
          generation: 1,
          epoch: EPOCH,
          nextSequence: seq,
          expressParcelDetailsSupported: true,
          expressTitleClockSupported: true,
          expressWatchFeedbackSupported: true,
          mode: "delta",
          reset: false,
          cursor: 10,
          hasMore: false,
          records: [],
        }),
        { status: 200 },
      );
    }
    if (url.endsWith("/mutate")) {
      mutatedBodies.push(body);
      const mut = (body.mutations as Array<Record<string, unknown>>)[0]!;
      const currentSeq = seq++;
      return new Response(
        JSON.stringify({
          ok: true,
          schemaVersion: 1,
          enabled: true,
          ownerId: OWNER_ID,
          endpointId: ENDPOINT_ID,
          generation: 1,
          epoch: EPOCH,
          sequence: currentSeq,
          nextSequence: currentSeq + 1,
          expressParcelDetailsSupported: true,
          expressTitleClockSupported: true,
          expressWatchFeedbackSupported: true,
          results: [
            {
              recordId: mut.recordId,
              mutationId: mut.mutationId,
              revision: 3,
              deleted: mut.operation === "delete",
              editedAt: mut.editedAt,
            },
          ],
        }),
        { status: 200 },
      );
    }
    throw new Error(`Unexpected URL: ${url}`);
  }) as typeof fetch;

  await synchronizeParcelCloudRecords();
  assert.equal(mutatedBodies.length, 2);
  reconcileParcelCloudRecordsWithLocal(scope, clock + 1_000);
  assert.deepEqual(Object.keys(readParcelCloudState(scope).edits), [], "converged after clearing note");
});

test("I-C: deterministic 4xx mutation rejection drops & quarantines invalid batch without blocking pulls or valid uploads", async () => {
  const scope = resetEnv();
  const badWaybill = "ZTO7700000000401";
  const goodWaybill = "ZTO7700000000402";
  const pulledWaybill = "ZTO7700000000403";
  const badNoteId = parcelDetailRecordId("parcel-note:", badWaybill);
  const goodNoteId = parcelDetailRecordId("parcel-note:", goodWaybill);

  assert.equal(isDeterministicParcelMutationRejection(new GatewayError("bad", 400, "invalid_cloud_record_payload")), true);
  assert.equal(isDeterministicParcelMutationRejection(new GatewayError("big", 413, "cloud_record_payload_too_large")), true);
  assert.equal(isDeterministicParcelMutationRejection(new GatewayError("id", 403, "invalid_cloud_record_identity")), true);
  assert.equal(isDeterministicParcelMutationRejection(new GatewayError("off", 403, "cloud_sync_disabled")), false);
  assert.equal(isDeterministicParcelMutationRejection(new GatewayError("conflict", 409, "revision_conflict")), false);
  assert.equal(isDeterministicParcelMutationRejection(new GatewayError("slow", 429, "rate_limited")), false);
  assert.equal(isDeterministicParcelMutationRejection(new GatewayError("down", 503, "unavailable")), false);

  await seedCloudSessionAndRemote([]);

  saveState(
    {
      ...emptyState(),
      shipments: [
        makeManualShipment(badWaybill, { note: "INVALID_SERVER_REJECTED_NOTE", updatedAtMs: clock - 2_000 }),
        makeManualShipment(goodWaybill, { note: "正常备注", updatedAtMs: clock - 1_000 }),
      ],
    },
    clock,
  );

  let mutateCalls = 0;
  let seq = 1;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    if (url.endsWith("/pull")) {
      return new Response(
        JSON.stringify({
          ok: true,
          schemaVersion: 1,
          enabled: true,
          ownerId: OWNER_ID,
          endpointId: ENDPOINT_ID,
          generation: 1,
          epoch: EPOCH,
          nextSequence: seq,
          expressParcelDetailsSupported: true,
          expressTitleClockSupported: true,
          expressWatchFeedbackSupported: true,
          mode: "delta",
          reset: false,
          cursor: 11,
          hasMore: false,
          records: [
            {
              recordId: "22222222-3333-4444-8555-666666666666",
              type: "express",
              revision: 11,
              changedAt: clock,
              editedAt: clock,
              lifecycle: "active",
              historyAt: 0,
              deleted: false,
              payload: {
                waybill: pulledWaybill,
                carrierCode: "zto",
                phone4: "5678",
                status: "TRANSIT",
                createdAt: clock - 5_000,
                eventAt: clock - 5_000,
                updatedAt: clock - 5_000,
              },
            },
          ],
        }),
        { status: 200 },
      );
    }
    if (url.endsWith("/mutate")) {
      mutateCalls++;
      const mut = (body.mutations as Array<Record<string, unknown>>)[0]!;
      if (mut.recordId === badNoteId) {
        return new Response(
          JSON.stringify({ ok: false, error: "invalid_cloud_record_payload" }),
          { status: 400, headers: { "content-type": "application/json" } },
        );
      }
      const currentSeq = seq++;
      return new Response(
        JSON.stringify({
          ok: true,
          schemaVersion: 1,
          enabled: true,
          ownerId: OWNER_ID,
          endpointId: ENDPOINT_ID,
          generation: 1,
          epoch: EPOCH,
          sequence: currentSeq,
          nextSequence: currentSeq + 1,
          expressParcelDetailsSupported: true,
          expressTitleClockSupported: true,
          expressWatchFeedbackSupported: true,
          results: [
            {
              recordId: mut.recordId,
              mutationId: mut.mutationId,
              revision: 12,
              deleted: false,
              editedAt: mut.editedAt,
            },
          ],
        }),
        { status: 200 },
      );
    }
    throw new Error(`Unexpected URL: ${url}`);
  }) as typeof fetch;

  await synchronizeParcelCloudRecords();

  // Bad batch was rejected once, quarantined, and goodNoteId + pulledWaybill both succeeded!
  assert.equal(mutateCalls, 2);
  const cloudAfter = readParcelCloudState(scope);
  assert.equal(cloudAfter.batch, undefined);
  assert.ok(cloudAfter.quarantined?.[badNoteId], "rejected record digest is quarantined");
  assert.ok(cloudAfter.synced[goodNoteId], "subsequent valid mutation succeeded");
  assert.ok(
    loadState(clock).shipments.some((s) => s.identity.sourceId === pulledWaybill),
    "inbound pull was not blocked",
  );
  const rejectDiag = readDiagnostics().find((entry) => entry.event === "cloud.sync.failed");
  assert.ok(rejectDiag, "logged warning diagnostic");
  assert.equal(rejectDiag!.details.stage, "cloud_record_sync");
  assert.equal(rejectDiag!.details.rejectedRecords, 1);

  // Running another sync pass must NOT re-send the quarantined invalid mutation
  mutateCalls = 0;
  await synchronizeParcelCloudRecords();
  assert.equal(mutateCalls, 0, "quarantined invalid payload is not re-enqueued on subsequent sync");

  // Verify dropRejectedParcelBatch unit behavior directly
  const sampleSnap = prepareParcelBatch(
    {
      ...cloudAfter,
      edits: {
        [goodNoteId]: {
          mutationId: "33333333-4444-4555-8666-777777777777",
          recordId: goodNoteId,
          type: "express_note",
          editedAt: clock,
          lifecycle: "active",
          historyAt: 0,
          payload: { waybill: goodWaybill, subject: `waybill:${goodWaybill}`, note: "bad2", anchorAt: clock - 1_000, status: "TRANSIT" },
        },
      },
    },
    "44444444-5555-4666-8777-888888888888",
  );
  assert.ok(sampleSnap.batch);
  const dropped = dropRejectedParcelBatch(sampleSnap, sampleSnap.batch!);
  assert.equal(dropped.batch, undefined);
  assert.equal(dropped.edits[goodNoteId], undefined);
});

test("I-E(1) & I-E(2): cloud COMPLETED express never force-completes automatic or reused-lifecycle rows; non-PDD cloud imports record tombstones", async () => {
  const scope = resetEnv();
  const autoWaybill = "ZTO7700000000501";
  const reusedWaybill = "ZTO7700000000502";
  const nonPddImportWaybill = "ZTO7700000000503";
  const nonPddCompleteWaybill = "ZTO7700000000504";

  const autoRow = makeAutomaticShipment(autoWaybill);
  const newLifecycleManualRow = makeManualShipment(reusedWaybill, {
    identity: {
      ...makeManualShipment(reusedWaybill).identity,
      createdAtMs: clock - 3_600_000,
    },
    timeline: {
      ...makeManualShipment(reusedWaybill).timeline,
      statusEventAtMs: clock - 1_800_000,
      tracks: [
        {
          timeMs: clock - 3_600_000,
          timeText: "2026-11-26 11:00:00",
          detail: "新包裹揽收",
          statusCode: "PICKED",
          raw: {},
        },
      ],
    },
  });
  saveState({ ...emptyState(), shipments: [autoRow, newLifecycleManualRow] }, clock);

  const importRecordId = "55555555-6666-4777-8888-999999999901";
  const completeRecordId = "55555555-6666-4777-8888-999999999902";

  await seedCloudSessionAndRemote([
    // Cloud COMPLETED express for the same waybill as local automatic row -> MUST NOT forceComplete automatic row!
    {
      recordId: "55555555-6666-4777-8888-999999999903",
      type: "express",
      revision: 2,
      changedAt: clock - 1_000,
      editedAt: clock - 1_000,
      lifecycle: "history",
      historyAt: clock - 1_000,
      deleted: false,
      payload: {
        waybill: autoWaybill,
        carrierCode: "zto",
        status: "COMPLETED",
        createdAt: clock - 20_000,
        eventAt: clock - 1_000,
        updatedAt: clock - 1_000,
        completedAt: clock - 1_000,
      },
    },
    // Cloud COMPLETED express from an older parcel lifecycle (>= 24h earlier) -> MUST NOT forceComplete new lifecycle row!
    {
      recordId: "55555555-6666-4777-8888-999999999904",
      type: "express",
      revision: 2,
      changedAt: clock - 2 * DAY,
      editedAt: clock - 2 * DAY,
      lifecycle: "history",
      historyAt: clock - 2 * DAY,
      deleted: false,
      payload: {
        waybill: reusedWaybill,
        carrierCode: "zto",
        status: "COMPLETED",
        createdAt: clock - 3 * DAY,
        eventAt: clock - 2 * DAY,
        updatedAt: clock - 2 * DAY,
        completedAt: clock - 2 * DAY,
      },
    },
    // Non-PDD cloud-imported manual parcels (vivo_douyin & plain manual)
    {
      recordId: importRecordId,
      type: "express",
      revision: 1,
      changedAt: clock - 5_000,
      editedAt: clock - 5_000,
      lifecycle: "active",
      historyAt: 0,
      deleted: false,
      payload: {
        waybill: nonPddImportWaybill,
        carrierCode: "zto",
        importOrigin: "vivo_douyin",
        status: "TRANSIT",
        createdAt: clock - 15_000,
        eventAt: clock - 5_000,
        updatedAt: clock - 5_000,
      },
    },
    {
      recordId: completeRecordId,
      type: "express",
      revision: 1,
      changedAt: clock - 5_000,
      editedAt: clock - 5_000,
      lifecycle: "active",
      historyAt: 0,
      deleted: false,
      payload: {
        waybill: nonPddCompleteWaybill,
        carrierCode: "zto",
        status: "TRANSIT",
        createdAt: clock - 15_000,
        eventAt: clock - 5_000,
        updatedAt: clock - 5_000,
      },
    },
  ]);

  const afterImport = loadState(clock);
  assert.equal(
    afterImport.shipments.find((s) => s.identity.id === autoRow.identity.id)?.forcedCompletedAtMs,
    undefined,
    "I-E(1): automatic shipment is never force-completed by cloud express record",
  );
  assert.equal(
    afterImport.shipments.find((s) => s.identity.id === newLifecycleManualRow.identity.id)?.forcedCompletedAtMs,
    undefined,
    "I-E(1): newer-lifecycle manual shipment is never force-completed by old-lifecycle cloud express record",
  );

  const importedDouyin = afterImport.shipments.find((s) => s.identity.sourceId === nonPddImportWaybill);
  const importedPlain = afterImport.shipments.find((s) => s.identity.sourceId === nonPddCompleteWaybill);
  assert.ok(importedDouyin?.cloudExpressOrigin, "I-E(2): non-PDD cloud import carries cloudExpressOrigin");
  assert.ok(importedPlain?.cloudExpressOrigin, "I-E(2): plain cloud import carries cloudExpressOrigin");

  // Delete nonPddImportWaybill and force-complete nonPddCompleteWaybill on iOS
  clock += 2_000;
  removeShipmentWithCleanup(importedDouyin!.identity.id, clock);
  forceCompleteShipment(importedPlain!.identity.id, clock);

  const stateWithTombstones = loadState(clock);
  assert.ok(
    stateWithTombstones.cloudPddTombstones?.some((t) => t.waybill === nonPddImportWaybill && t.action === "deleted"),
    "I-E(2): deleting non-PDD cloud import records deleted tombstone",
  );
  assert.ok(
    stateWithTombstones.cloudPddTombstones?.some((t) => t.waybill === nonPddCompleteWaybill && t.action === "completed"),
    "I-E(2): completing non-PDD cloud import records completed tombstone",
  );

  reconcileParcelCloudRecordsWithLocal(scope, clock);
  const edits = readParcelCloudState(scope).edits;
  assert.equal(edits[importRecordId]?.deleted, true, "I-E(2): queues delete for non-PDD cloud express record");
  assert.equal(edits[completeRecordId]?.lifecycle, "history", "I-E(2): queues COMPLETED history for non-PDD cloud express record");

  // Simulate origin device updating status on nonPddImportWaybill (revision 1 -> 2, WAITING_PICKUP) BEFORE our delete is pushed:
  // Tombstone must prevent resurrection!
  await seedCloudSessionAndRemote(
    [
      {
        recordId: importRecordId,
        type: "express",
        revision: 2,
        changedAt: clock + 500,
        editedAt: clock + 500,
        lifecycle: "active",
        historyAt: 0,
        deleted: false,
        payload: {
          waybill: nonPddImportWaybill,
          carrierCode: "zto",
          importOrigin: "vivo_douyin",
          status: "WAITING_PICKUP",
          createdAt: clock - 15_000,
          eventAt: clock + 500,
          updatedAt: clock + 500,
        },
      },
    ],
    20,
  );
  assert.equal(
    loadState(clock + 1_000).shipments.some((s) => s.identity.sourceId === nonPddImportWaybill),
    false,
    "I-E(2): deleted non-PDD cloud parcel never resurrects when origin device updates status",
  );
});

test("I-D: unresolved pending manual / cloud-imported parcel spends at most ONE durable paid KDNiao attempt per lifecycle while free sources keep polling", async () => {
  resetEnv();
  const waybill = "ZTO7700000000601";
  const pendingRow: Shipment = {
    ...makeManualShipment(waybill),
    timeline: {
      provider: "pending",
      complete: false,
      structuredStatus: false,
      waybill,
      courierCode: "zto",
      companyName: "中通快递",
      semantic: "UNKNOWN",
      statusEventAtMs: null,
      latestTimeText: "",
      latestDetail: "",
      tracks: [],
      successAtMs: clock - 60_000,
    },
  };
  let working = saveState({ ...emptyState(), shipments: [pendingRow] }, clock);

  const calls: Array<{ pickerOnly?: boolean; motoOnly?: boolean; fallbackOnly?: boolean; includeKdniaoFallback?: boolean }> = [];
  const fakeQuery = (async (opts: Record<string, unknown>) => {
    calls.push({
      pickerOnly: Boolean(opts.pickerOnly),
      motoOnly: Boolean(opts.motoOnly),
      fallbackOnly: Boolean(opts.fallbackOnly),
      includeKdniaoFallback: Boolean(opts.includeKdniaoFallback),
    });
    return { shipment: null, pending: null, routeUrl: "", result: "empty" };
  }) as unknown as Parameters<typeof refreshOnlineShipment>[8];

  const checkpoint = Object.assign(
    (candidate: ReturnType<typeof emptyState>) => {
      working = saveState(candidate, clock);
      return working;
    },
    { transientManualLease: true as const },
  );
  const controller = new AbortController();

  // Pass 1: runs Picker (free) -> Moto (free) -> KDNiao (paid, 1st & only background attempt!)
  await refreshOnlineShipment(
    working,
    "interface5",
    "flow-1",
    checkpoint,
    { id: pendingRow.identity.id },
    clock + 20_000,
    false,
    controller.signal,
    fakeQuery,
    undefined,
    true,
  );

  assert.equal(calls.filter((c) => c.pickerOnly).length, 1);
  assert.equal(calls.filter((c) => c.motoOnly).length, 1);
  assert.equal(calls.filter((c) => c.includeKdniaoFallback).length, 1, "spent 1 paid KDNiao attempt on Pass 1");

  const reloaded = loadState(clock);
  const persisted = reloaded.shipments.find((s) => s.identity.id === pendingRow.identity.id)!;
  assert.ok(
    (persisted.pendingKdniaoAttemptAtMs ?? 0) > 0,
    "pendingKdniaoAttemptAtMs persisted durably in AppState",
  );

  // Simulate process restart + cooldown expiry (30 minutes later): free Picker & Moto STILL poll, paid KDNiao is NOT called again!
  clock += 35 * 60_000;
  calls.length = 0;
  working = loadState(clock);

  await refreshOnlineShipment(
    working,
    "interface5",
    "flow-2",
    checkpoint,
    { id: pendingRow.identity.id },
    clock + 20_000,
    false,
    controller.signal,
    fakeQuery,
    undefined,
    true,
  );

  assert.equal(calls.filter((c) => c.pickerOnly).length, 1, "free Picker continues polling");
  assert.equal(calls.filter((c) => c.motoOnly).length, 1, "free Moto continues polling");
  assert.equal(calls.filter((c) => c.includeKdniaoFallback).length, 0, "paid KDNiao is capped at 1 background attempt per lifecycle");
});

test("I-4: suppressed notification diagnostic counters are recorded only after batch ACK/commit succeeds", async () => {
  resetEnv();
  const waybill = "ZTO7700000000701";
  const shipment = makeManualShipment(waybill);
  memory.clear();
  setDiagnosticsEnabled(true);
  saveNotificationStatuses(["WAITING_PICKUP"], clock);
  const seededState = {
    ...emptyState(),
    revision: 1,
    updatedAtMs: clock,
    shipments: [shipment],
    pendingNotifications: [
      {
        id: "notif-suppressed-1",
        shipmentId: shipment.identity.id,
        semantic: "TRANSIT" as const,
        title: "中通快递",
        body: "快件运输中",
        iconName: null,
      },
    ],
  };
  const statePayload = JSON.stringify(seededState);
  memory.set("pipi_deliveries_state_v1", JSON.stringify({ schema: 3, checksum: sha256(statePayload), payload: statePayload }));

  // Pass 1: lose schedule ownership right after reading state so flushSuppressedAcks() aborts BEFORE commitAckIds!
  let checks = 0;
  await replayPendingShipmentNotifications(
    () => {
      checks++;
      // 1st check (entry) = true, 2nd check (loop) = true, 3rd check (inside flushSuppressedAcks) = false!
      return checks <= 2;
    },
    { deadlineAtMs: clock + 10_000, flowId: "notif-abort-before-ack" },
  );

  assert.equal(
    loadState(clock).pendingNotifications?.length,
    1,
    "uncommitted suppressed notification remains in pendingNotifications",
  );
  const abortDiag = readDiagnostics().find(
    (entry) => entry.event === "notification.replay.completed" && entry.details.flowId === "notif-abort-before-ack",
  );
  assert.ok(abortDiag);
  assert.equal(
    abortDiag!.details.succeeded,
    0,
    "I-4: succeeded counter stays 0 when suppressed ACK batch did not commit",
  );
  assert.equal(
    Object.keys(loadRowLedger()).length,
    0,
    "I-4: suppressed decision ledger is not recorded before ACK commit",
  );
  assert.equal(
    readDiagnostics().filter((entry) => entry.event === "express.row.notification").length,
    0,
    "I-4: express.row.notification diagnostic is not emitted before ACK commit",
  );

  // Pass 2: allow commitAckIds to succeed -> succeeded=1 and pendingNotifications drained!
  await replayPendingShipmentNotifications(() => true, {
    deadlineAtMs: clock + 10_000,
    flowId: "notif-commit-ok",
  });
  assert.equal(loadState(clock).pendingNotifications?.length ?? 0, 0);
  const commitDiag = readDiagnostics().find(
    (entry) => entry.event === "notification.replay.completed" && entry.details.flowId === "notif-commit-ok",
  );
  assert.ok(commitDiag);
  assert.equal(
    commitDiag!.details.succeeded,
    1,
    "succeeded counter increments to 1 after suppressed ACK batch commits",
  );
});

test("6.1 #5 & R21 (Q4) & R18 c: deterministic parcel-pickup-link IDs, waybill-less Cainiao cloud dedup, and shortcut code-only vs attach rules", async () => {
  const { linkedPickupIdentity } = await import("../services/parcel-cloud-pickup");
  const { submitScreenShortcut } = await import("../services/parcel-shortcut");

  // 1) 6.1 #5: Two devices recognizing the same waybill + pickup code converge on the exact same parcel-pickup-link UUIDv5
  const scope = resetEnv();
  const waybill = "YT9900000000777";
  const keyA = linkedPickupIdentity({ waybill: " yt9900000000777 ", code: "12 - 3456" })!;
  const keyB = linkedPickupIdentity({ waybill: "YT9900000000777", code: "１２－３４５６" })!;
  assert.equal(keyA, "15:YT99000000007776:123456");
  assert.equal(keyA, keyB);
  const expectedWireId = parcelDetailRecordId("parcel-pickup-link:", keyA);
  insertRecognizedParcelCode({ id: randomUUID(), kind: "pickup", waybill, code: "12-3456", capturedAtMs: clock }, clock);
  const peerRemote = {
    recordId: expectedWireId,
    type: "parcel_pickup" as const,
    revision: 1,
    changedAt: ++clock,
    editedAt: clock,
    lifecycle: "active" as const,
    historyAt: 0,
    deleted: false,
    payload: { waybill, code: "12 - 3456", capturedAt: clock - 3_000, location: "示例驿站" },
  };
  await seedCloudSessionAndRemote([peerRemote]);
  assert.equal(loadState(clock).pickupCodeRecords?.length, 1, "peer upload merges with local recognized pickup instead of duplicating");
  assert.equal(pickupCards().length, 1);

  // 2) R21 (Owner Q4): Waybill-less Cainiao cloud pickup card is deduplicated against active local same-code + same-station card
  resetEnv(++clock);
  const stationOwner = waitingPickup("ZT8800000000555", {
    pickup: {
      platform: "cainiao",
      waybill: "ZT8800000000555",
      waybillGeneration: 0,
      capturedAtMs: clock - 1_000,
      code: "8-2-0901",
      locationName: "阳光菜鸟驿站",
      address: "示例街 88 号",
    },
  });
  const orphanCloudCainiao = {
    id: randomUUID(),
    kind: "pickup" as const,
    platform: "cainiao" as const,
    code: "8-2-0901",
    capturedAtMs: clock,
    locationName: "阳光菜鸟驿站 示例街 88 号",
  };
  const differentStationCloudCainiao = {
    ...orphanCloudCainiao,
    id: randomUUID(),
    locationName: "另一家菜鸟驿站",
  };
  const cardsWithOwner = activePickupCards([stationOwner], [orphanCloudCainiao, differentStationCloudCainiao]);
  assert.equal(cardsWithOwner.length, 2, "same-code + same-station cloud orphan is suppressed while a different station stays visible");
  const localStationCard = {
    id: "cn-station:synthetic",
    kind: "pickup" as const,
    platform: "cainiao" as const,
    code: "8-2-0901",
    capturedAtMs: clock,
    locationName: "阳光菜鸟驿站",
  };
  const cardsWithLocalStation = activePickupCards([], [localStationCard, orphanCloudCainiao]);
  assert.equal(cardsWithLocalStation.length, 1, "same-code + same-station cloud orphan is suppressed against local cn-station card");

  // 3) R18 c: submitScreenShortcut with unlisted waybill + code stores only a code card (no shipment row, no network query);
  //    when waybill IS already in shipments, attaches pickup code to that row without creating a standalone record.
  resetEnv(++clock);
  let networkQueries = 0;
  const originalFetch = globalThis.fetch;
  const originalNotification = (globalThis as { Notification?: unknown }).Notification;
  (globalThis as { Notification?: unknown }).Notification = {
    schedule: async () => true,
  };
  globalThis.fetch = (async () => {
    networkQueries++;
    throw new Error("R18 c must not trigger a tracking network query when saving a pickup code");
  }) as typeof fetch;
  try {
    const unlistedWaybill = "SF0000000099123";
    await submitScreenShortcut(
      {
        waybill: unlistedWaybill,
        capturedAtMs: ++clock,
        pickup: { code: "3-08-2211", locationName: "示例驿站", platform: "cainiao", carrierCode: "SF" },
      },
      async () => true,
    );
    assert.equal(networkQueries, 0);
    assert.equal(loadState(clock).shipments.length, 0, "unlisted waybill + code does not create a tracking row");
    assert.equal(loadState(clock).pickupCodeRecords?.length, 1, "unlisted waybill + code stores one standalone code card");
    assert.equal(
      loadState(clock).pickupCodeRecords?.[0]?.id,
      parcelDetailRecordId("parcel-pickup-link:", linkedPickupIdentity({ waybill: unlistedWaybill, code: "3-08-2211" })!),
    );

    resetEnv(++clock);
    const listedWaybill = "SF0000000099124";
    saveState({ ...emptyState(), shipments: [waitingPickup(listedWaybill)] }, clock);
    await submitScreenShortcut(
      {
        waybill: listedWaybill,
        capturedAtMs: ++clock,
        pickup: { code: "5-09-3312", locationName: "示例二号驿站", platform: "cainiao", carrierCode: "SF" },
      },
      async () => true,
    );
    assert.equal(networkQueries, 0);
    assert.equal(loadState(clock).shipments.length, 1);
    assert.equal(loadState(clock).shipments[0]?.pickup?.code, "5-09-3312", "listed waybill attaches pickup code to existing row");
    assert.equal(loadState(clock).pickupCodeRecords?.length ?? 0, 0, "listed waybill does not create an extra standalone code card");
  } finally {
    globalThis.fetch = originalFetch;
    (globalThis as { Notification?: unknown }).Notification = originalNotification;
  }
});

test("pickup completion uses the same nonstandard code key as the visible card list", () => {
  resetEnv(++clock);
  const local = {
    id: "cn-station:synthetic", kind: "pickup" as const, platform: "cainiao" as const,
    code: "A·01", locationName: "示例驿站", capturedAtMs: clock,
  };
  const cloud = { ...local, id: randomUUID(), code: " A·01 " };
  const other = { ...cloud, id: randomUUID(), locationName: "其他驿站" };
  const handoff = { ...local, id: randomUUID(), kind: "handoff" as const };
  for (const record of [local, cloud, other, handoff]) insertRecognizedParcelCode(record, clock);
  const active = () => activePickupCards([], loadState(clock).pickupCodeRecords);
  assert.equal(active().length, 3);
  completeIndependentParcelCode(local.id, ++clock);
  const completed = loadState(clock).pickupCodeRecords?.filter(record => record.completedAtMs);
  assert.deepEqual(completed?.map(record => record.id).sort(), [local.id, cloud.id].sort());
  assert.equal(active().length, 2);
});

test("parcel reactivation preserves the kind and cannot transfer a locker platform to a handoff", () => {
  resetEnv(++clock);
  const handoff = {
    id: randomUUID(), kind: "handoff" as const, platform: "cainiao" as const,
    code: "1234", capturedAtMs: clock, windowEndAtMs: clock + 60_000,
  };
  insertRecognizedParcelCode(handoff, clock);
  completeIndependentParcelCode(handoff.id, ++clock);
  const completedAtMs = clock;
  const collision = insertRecognizedParcelCode({
    id: handoff.id, kind: "pickup", platform: "fengchao", code: "5678", capturedAtMs: ++clock,
  }, clock);
  assert.equal(collision.added, false);
  const [saved] = loadState(clock).pickupCodeRecords ?? [];
  assert.equal(saved?.kind, "handoff");
  assert.equal(saved?.platform, "cainiao");
  assert.equal(saved?.completedAtMs, completedAtMs);
  const rescan = insertRecognizedParcelCode({
    ...handoff, platform: "pinduoduo", capturedAtMs: ++clock,
  }, clock);
  assert.equal(rescan.added, true);
  assert.equal(rescan.record?.platform, "pinduoduo");
  assert.equal(rescan.record?.completedAtMs, undefined);
});

test("pending paid fallback requires the winning durable reservation after Moto", async () => {
  const { fullRefreshCheckpoints } = await import("../services/sync/route-publications.ts");
  const { createSyncRuntimeState } = await import("../services/sync/shared.ts");
  const { refreshShipmentEnrichment } = await import("../services/sync/enrichment-scheduler.ts");
  for (const event of ["unchanged", "delete", "reserve", "enrich", "replace", "deadline"]) {
    resetEnv(clock + 120_000);
    const row = makeManualShipment("ZTO7700000000671");
    const pending = { ...row, timeline: { ...row.timeline, provider: "pending" as const, tracks: [],
      latestTimeText: "", latestDetail: "", statusEventAtMs: null, semantic: "UNKNOWN" as const, structuredStatus: false } };
    const initial = saveState({ ...emptyState(), shipments: [pending] }, clock);
    const runtime = createSyncRuntimeState();
    const controller = new AbortController();
    const { checkpoint } = fullRefreshCheckpoints(runtime, "interface5", event, {
      generation: 1, signal: controller.signal, isCurrent: () => true, assertCurrent() {},
    }, initial, { previousById: new Map([[pending.identity.id, pending]]), batchId: event, orderMerges: new Map() });
    const calls: string[] = [];
    await refreshShipmentEnrichment(runtime, initial, "interface5", event, checkpoint, clock + 15_000,
      new Set(), false, false, controller.signal, {
        queryManualForSource: async (opts) => {
          calls.push(opts.pickerOnly ? "online" : opts.motoOnly ? "moto" : "paid");
          if (opts.motoOnly) {
            const current = loadState(clock);
            if (event === "delete") removeShipmentWithCleanup(row.identity.id, clock);
            if (event === "reserve") saveState({ ...current, shipments: [{ ...pending, pendingKdniaoAttemptAtMs: clock - 1 }] }, clock);
            if (event === "enrich") saveState({ ...current, shipments: [row] }, clock);
            if (event === "replace") saveState({ ...current, shipments: [{ ...pending, waybillReuseAtMs: clock - 1 }] }, clock);
            if (event === "deadline") clock += 20_000;
          }
          return { shipment: null, pending: null, routeUrl: "", result: "empty" };
        },
      }, false, new Set(), undefined, true);
    assert.deepEqual(calls, event === "unchanged" ? ["online", "moto", "paid"] : ["online", "moto"], event);
    const saved = loadState(clock).shipments[0];
    if (event === "delete") assert.equal(saved, undefined);
    else assert.equal(saved.pendingKdniaoAttemptAtMs, event === "reserve" ? clock - 1 :
      event === "unchanged" ? clock : undefined, event);
  }
});

test("an unrelated platform cannot hide a same-code Cainiao pickup at the same location", () => {
  for (const platform of [undefined, "fengchao", "cainiao"] as const) {
    resetEnv(clock + 1_000);
    const waybill = "ZT8800000000876";
    const row = waitingPickup(waybill, { pickup: {
      platform, waybill, waybillGeneration: 0, capturedAtMs: clock - 1_000,
      code: "5-2-1088", locationName: "Example Station",
    } });
    saveState({ ...emptyState(), shipments: [row] }, clock, { pickupCodeRecords: [{
      kind: "pickup", id: randomUUID(), platform: "cainiao", code: "521088",
      locationName: "Example Station", capturedAtMs: clock - 1,
    }] });
    const before = pickupCards();
    const same = platform === "cainiao";
    assert.equal(before.length, same ? 1 : 2);
    completeCurrentParcelCard(before.find(c => c.target && "shipmentId" in c.target)!, ++clock);
    assert.equal(pickupCards().length, same ? 0 : 1);
  }
});

function jdParcel(waybill: string, orderId = ""): Shipment {
  const row = makeAutomaticShipment(waybill);
  const sourceId = orderId || waybill;
  return {
    ...row,
    identity: { ...row.identity, id: "interface5:account:" + sourceId,
      sourceOwner: orderId ? "interface5:order" : "interface5", sourceId, sourceProvider: "JingDong",
      accountOrder: Boolean(orderId), orderId, projectedWaybill: orderId ? waybill : "" },
    accountRecord: { companyCode: "JDKD", waybill: sourceId, provider: "JingDong", name: "JD",
      stateNumber: 104, updateTime: "synthetic", channel: "", phone: row.identity.phone! },
  };
}

test("V2 exports a bound JD projection without a title, scopes conflicts to a waybill lifecycle and drops stale edits", async () => {
  const waybill = "TESTJDWAYBILL";
  const first = "9".repeat(16), second = "8".repeat(16);
  const row = jdParcel(waybill, first);
  const binding = { source: "interface5" as const, phone: row.identity.phone!, boundAtMs: clock - DAY };
  const id = parcelDetailRecordId("parcel-metadata:", waybill);
  for (const enabled of [false, true]) {
    const scope = resetEnv();
    await seedCloudSessionAndRemote([], 10, true, enabled);
    saveState({ ...loadState(), bindings: [binding], shipments: [row] }, ++clock);
    reconcileParcelCloudRecordsWithLocal(scope, ++clock);
    const state = readParcelCloudState(scope);
    const payload = state.edits[id]?.payload;
    if (!enabled) {
      assert.equal(payload, undefined);
      continue;
    }
    assert.deepEqual(Object.keys(payload!).sort(), ["anchorAt", "jdOrderId", "waybill"]);
    assert.equal(payload!.jdOrderId, first);
    const batch = prepareParcelBatch(state, randomUUID()).batch!;
    assert.equal(batch.includeRecordDetailsV2, true);
    assert.equal(batch.mutations[0].payload?.jdOrderId, first);
    const conflict = mergeParcelCloudMetadata(payload, { ...payload, jdOrderId: second });
    assert.equal(conflict.jdOrderId, undefined);
    assert.equal(conflict.jdOrderConflict, true);
    assert.equal(mergeParcelCloudMetadata(conflict, payload!).jdOrderId, undefined);
    const next = mergeParcelCloudMetadata({ ...conflict, terminalAt: NOW - 120 * DAY }, payload!);
    assert.equal(next.jdOrderId, first);
    assert.equal(next.jdOrderConflict, undefined);
    saveState({ ...loadState(), bindings: [] }, ++clock);
    reconcileParcelCloudRecordsWithLocal(scope, ++clock);
    assert.equal(readParcelCloudState(scope).edits[id], undefined);
    const { localJdOrders } = await import("../services/parcel-cloud-jd.ts");
    for (const rows of [
      [row, jdParcel(waybill, second)],
      [{ ...row, identity: { ...row.identity, projectedWaybill: "" } }],
      [{ ...row, identity: { ...row.identity, sourceProvider: "cainiao" } }],
      [{ ...row, identity: { ...row.identity, orderId: second } }],
      [jdParcel(waybill, "９".repeat(16))],
    ]) {
      resetEnv();
      await seedCloudSessionAndRemote([], 10, true, true);
      assert.ok(!localJdOrders({ bindings: [binding], shipments: rows }).get(waybill));
      saveState({ ...loadState(), bindings: [binding], shipments: rows }, ++clock);
      reconcileParcelCloudRecordsWithLocal(scope, ++clock);
      assert.equal(readParcelCloudState(scope).edits[id], undefined);
    }
  }
});

test("Only a current bound JD parcel can use the cloud number for a tap, never for discovery or route caching", async () => {
  const { fetchAccountExternalAppRoutes } = await import("../services/account-sync.ts");
  const { gatewayCredentialForLocalCache } = await import("../services/credentials.ts");
  const { readCachedParcelCloudJdOrder } = await import("../services/parcel-cloud-sync.ts");
  const { jdOrderTrackingTarget } = await import("../services/account-app-links.ts");
  const scope = resetEnv(), waybill = "TESTJDACTIVE", jdOrderId = "7".repeat(16);
  const row = jdParcel(waybill), id = parcelDetailRecordId("parcel-metadata:", waybill);
  const binding = { source: "interface5" as const, phone: row.identity.phone!, boundAtMs: clock - DAY };
  const local = { bindings: [binding], shipments: [row] };
  saveState({ ...loadState(), ...local }, ++clock);
  const payload = { waybill, anchorAt: clock - 20_000, jdOrderId };
  const envelope = { recordId: id, type: "express_metadata" as const, revision: 1, changedAt: clock, editedAt: clock,
    lifecycle: "active" as const, historyAt: 0, deleted: false, payload };
  await seedCloudSessionAndRemote([envelope], 10, true, true);
  const state = readParcelCloudState(scope);
  assert.equal(state.edits[id], undefined);
  assert.equal(loadState().shipments[0].platformFields?.jdOrder, undefined);
  const credential = gatewayCredentialForLocalCache()!.scope;
  const readCloud = () => readCachedParcelCloudJdOrder(credential, row, local);
  assert.equal(readCloud(), jdOrderId);
  assert.deepEqual(await fetchAccountExternalAppRoutes(row, new AbortController().signal, binding, () => local, readCloud),
    [jdOrderTrackingTarget(jdOrderId)]);
  assert.equal(readCachedParcelCloudJdOrder("other", row, local), "");
  assert.equal(readCachedParcelCloudJdOrder(credential, row, { ...local, bindings: [] }), "");
  assert.equal(readCachedParcelCloudJdOrder(credential, row, { ...local, shipments: [{ ...row, waybillReuseAtMs: clock }] }), "");
  assert.equal(readCachedParcelCloudJdOrder(credential, row, { ...local, shipments: [row, jdParcel(waybill, "1".repeat(16))] }), "");
  for (const invalid of [{ jdOrderConflict: true }, { jdOrderId: "7".repeat(33) }, { jdOrderId: "7".repeat(7) },
    { jdOrderId: "７".repeat(16) }, { waybill: "TESTOTHER" }, { anchorAt: 0 },
    { anchorAt: NOW - 200 * DAY, terminalAt: NOW - 150 * DAY }]) {
    writeCloudFixture(scope, { ...state, remote: { [id]: { ...envelope, payload: { ...payload, ...invalid } } } });
    assert.equal(readCloud(), "");
  }
  writeCloudFixture(scope, { ...state, recordDetailsV2Snapshot: undefined });
  assert.equal(readCloud(), "");
});

test("V2 handoff return labels backfill at the same revision and cannot overwrite private local presentation", async () => {
  const scope = resetEnv(), id = randomUUID();
  const bare = { platform: "cainiao", code: "A712", capturedAt: clock - 3_000 };
  const record = { recordId: id, type: "parcel_handoff" as const, revision: 1, changedAt: clock, editedAt: clock,
    lifecycle: "active" as const, historyAt: 0, deleted: false, payload: bare };
  await seedCloudSessionAndRemote([record], 10, true);
  assert.equal(pickupCards()[0].title, "寄件码");
  await seedCloudSessionAndRemote([{ ...record, payload: { ...bare, returnPlatform: "tmall" } }], 10, true, true);
  assert.equal(pickupCards()[0].title, "天猫退货");
  assert.equal(readParcelCloudState(scope).edits[id], undefined);
  const { handoffActivityContent } = await import("../services/parcel-pickup.ts");
  const item = loadState().pickupCodeRecords![0];
  assert.ok(item.kind === "handoff" && !item.providerTitle);
  assert.equal(handoffActivityContent({ ...item, providerTitle: "本机信息" })?.title, "本机信息");
  assert.equal(handoffActivityContent({ ...item, providerTitle: "本机信息", note: "用户备注" })?.title, "用户备注");
  for (const [providerTitle, expected] of [["淘宝退货", "taobao"], ["天猫退货", "tmall"], ["京东退货", "jd"],
    ["拼多多退货", "pinduoduo"], ["寄给测试的包裹", undefined], ["淘宝退货 商家", undefined]] as const) {
    resetEnv();
    await seedCloudSessionAndRemote([], 10, true, true);
    insertRecognizedParcelCode({ kind: "handoff", id, platform: "cainiao", code: bare.code,
      capturedAtMs: bare.capturedAt, providerTitle }, ++clock);
    reconcileParcelCloudRecordsWithLocal(scope, ++clock);
    const payload = readParcelCloudState(scope).edits[id].payload!;
    assert.equal(payload.returnPlatform, expected);
    assert.equal(JSON.stringify(payload).includes(providerTitle), false);
  }
});

test("JD reference conflicts survive receipts and conflict recovery without retrying a known disagreement", async () => {
  const { recoverParcelConflict } = await import("../services/parcel-cloud-sync.ts");
  const scope = resetEnv(), waybill = "TESTJDCONFLICT";
  const id = parcelDetailRecordId("parcel-metadata:", waybill);
  const current = { recordId: id, type: "express_metadata" as const, revision: 1, changedAt: clock, editedAt: clock,
    lifecycle: "active" as const, historyAt: 0, deleted: false,
    payload: { waybill, anchorAt: clock - 21_000, jdOrderId: "3".repeat(16) } };
  await seedCloudSessionAndRemote([current], 10, true, true);
  const shipment = jdParcel(waybill, "5".repeat(16));
  const binding = { source: "interface5" as const, phone: shipment.identity.phone!, boundAtMs: clock - DAY };
  saveState({ ...loadState(), bindings: [binding], shipments: [shipment] }, ++clock);
  reconcileParcelCloudRecordsWithLocal(scope, ++clock);
  const pending = readParcelCloudState(scope);
  assert.equal(prepareParcelBatch({ ...pending, recordDetailsV2Snapshot: undefined }, randomUUID()).batch, undefined);
  const sending = prepareParcelBatch(pending, randomUUID());
  const batch = sending.batch!;
  assert.equal(batch.mutations[0].payload?.jdOrderId, shipment.identity.orderId);
  assert.equal(batch.mutations[0].payload?.jdOrderConflict, undefined);
  const received = applyParcelReceipt(sending, batch, {
    ...sending.session, ok: true, schemaVersion: 1, enabled: true, sequence: batch.sequence, nextSequence: batch.sequence + 1,
    results: [{ recordId: id, mutationId: batch.mutations[0].mutationId, revision: 2, deleted: false }],
  }, ++clock);
  assert.equal(received.remote[id].payload?.jdOrderId, undefined);
  assert.equal(received.remote[id].payload?.jdOrderConflict, true);
  const recovered = recoverParcelConflict(sending, batch, {
    requestId: batch.requestId, requestGeneration: batch.generation, sequence: batch.sequence,
    ownerId: OWNER_ID, endpointId: ENDPOINT_ID, error: "revision_conflict", mutationOutcome: "not_committed",
    conflicts: [{ recordId: id, current: received.remote[id] }],
  });
  for (const snapshot of [received, recovered]) {
    writeCloudFixture(scope, snapshot);
    reconcileParcelCloudRecordsWithLocal(scope, ++clock);
    const settled = readParcelCloudState(scope);
    assert.equal(settled.edits[id], undefined);
    assert.equal(settled.remote[id].payload?.jdOrderConflict, true);
  }
});

test("A JD order captured by the signed-in platform only binds its exact waybill generation", async () => {
  const { localJdOrders } = await import("../services/parcel-cloud-jd.ts");
  const { accountStatus, savePlatformLogin } = await import("../services/platform-accounts.ts");
  const { jdOrderNumber } = await import("../services/account-app-links.ts");
  resetEnv();
  const waybill = "TESTJDCAPTURE";
  const row = jdParcel(waybill);
  const binding = { source: "interface5" as const, phone: row.identity.phone!, boundAtMs: clock - DAY };
  const credentials = { kind: "web", cookies: [{ name: "fixture", value: "sample", domain: "example.invalid", path: "/" }] } as const;
  savePlatformLogin("jingdong", "", credentials, "synthetic-platform");
  const generation = accountStatus("jingdong").generation;
  function inspect(id: string, bound = waybill, waybillGeneration = 0) {
    const shipment = { ...row, platformFields: { waybill: bound, waybillGeneration, jdOrder: { id, generation } } };
    return localJdOrders({ bindings: [binding], shipments: [shipment] }).get(waybill);
  }
  assert.equal(jdOrderNumber("6".repeat(12), "6".repeat(12)), "");
  for (const length of [8, 32]) {
    const order = "6".repeat(length);
    assert.equal(inspect(order), order);
    assert.ok(!inspect(order, "TESTJDOTHER"));
    assert.ok(!inspect(order, waybill, clock));
  }
  savePlatformLogin("jingdong", generation, credentials, "synthetic-replacement");
  assert.ok(!inspect("6".repeat(16)));
});

test("A return label cannot cross captures, conflicting waybills or unsupported sources", async () => {
  const { sameHandoffCapture, returnPlatform } = await import("../services/parcel-return-platform.ts");
  const scope = resetEnv(), id = randomUUID();
  const base = { platform: "pinduoduo", code: "A998", capturedAt: clock - 2_000, waybill: "TESTSENDER" };
  assert.equal(sameHandoffCapture(base, { ...base, waybill: "" }), true);
  for (const other of [{ code: "B998" }, { capturedAt: base.capturedAt + 1 }, { waybill: "TESTOTHER" }, { platform: "cainiao" }]) {
    assert.equal(sameHandoffCapture(base, { ...base, ...other }), false);
  }
  for (const value of ["constructor", "__proto__", " Taobao", "foo", {}, 1]) assert.equal(returnPlatform("cainiao", value), undefined);
  assert.equal(returnPlatform("unknown", "jd"), undefined);
  await seedCloudSessionAndRemote([{ recordId: id, type: "parcel_handoff", revision: 1, changedAt: clock, editedAt: clock,
    lifecycle: "active", historyAt: 0, deleted: false, payload: { ...base, returnPlatform: "pinduoduo" } }], 10, true, true);
  assert.equal(pickupCards()[0].title, "拼多多退货");
  completeIndependentParcelCode(id, ++clock);
  insertRecognizedParcelCode({ id, kind: "handoff", platform: "pinduoduo", code: base.code, capturedAtMs: ++clock }, clock);
  assert.equal(pickupCards()[0].title, "寄件码");
  reconcileParcelCloudRecordsWithLocal(scope, ++clock);
  assert.equal(readParcelCloudState(scope).edits[id]?.payload?.returnPlatform, undefined);
});

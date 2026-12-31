import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { memory } from "./state-storage-mock";
import type { ParcelCloudSnapshot, ParcelCloudEdit } from "../services/parcel-cloud-sync";

Object.assign(globalThis, { UUID: { string: () => randomUUID() }, Widget: { reloadAll() {} } });
const cloud = await import("../services/parcel-cloud-sync");
const { sessionFromParcelResponse } = await import("../services/parcel-cloud-pull-request");
const { emptyState, loadState, saveState, insertRecognizedParcelCode } = await import("../services/storage");
const page = { ok: true, schemaVersion: 1, enabled: true, ownerId: "a".repeat(64),
  endpointId: "scripting-parcel:" + "b".repeat(64), generation: 1, epoch: randomUUID(), nextSequence: 1,
  recordDetailsV2Supported: true, pddDispatchSupported: true, mode: "delta", reset: false, cursor: 12, hasMore: false };
const base: ParcelCloudSnapshot = { schemaVersion: 1, session: sessionFromParcelResponse(page),
  cursor: 11, remote: {}, synced: {}, edits: {}, recordDetailsV2Snapshot: true, pddDispatchSnapshot: true };
const scope = "synthetic-scope";
const file = "file:/group/pipi-deliveries/parcel-cloud-sync-v1.json";

function persist(state: ParcelCloudSnapshot) {
  memory.set(file, JSON.stringify({ version: 1, scopes: { [scope]: state } }));
  cloud.resetParcelCloudDeniedBackoffForTests();
}

for (const kind of ["pickup", "handoff"] as const) {
  test(`a ${kind} deletion applies once across restarts and a higher revision still applies`, () => {
    memory.clear();
    const now = Date.now();
    const id = randomUUID();
    const record = { id, kind, platform: "cainiao" as const, code: "A123", capturedAtMs: now - 10_000 };
    const tombstone = { recordId: id, type: `parcel_${kind}` as const, lifecycle: "active" as const,
      historyAt: 0, deleted: true, changedAt: now, editedAt: now, revision: 11, reason: "user" as const };
    saveState(emptyState(), now);
    const capture = () => assert.equal(insertRecognizedParcelCode(record, now).added, true);
    const present = () => loadState(now).pickupCodeRecords?.some(row => row.id === id) ?? false;
    capture();
    assert.equal(present(), true);
    persist({ ...base, remote: { [id]: tombstone } });
    cloud.reconcileParcelCloudRecordsWithLocal(scope, now);
    assert.equal(present(), false);
    cloud.resetParcelCloudDeniedBackoffForTests();
    capture();
    cloud.reconcileParcelCloudRecordsWithLocal(scope, now);
    assert.equal(present(), true);
    const state = cloud.readParcelCloudState(scope);
    assert.equal(state.appliedTombstones?.[id], 11);
    persist(cloud.applyParcelPage(state, state, { ...page, records: [{ ...tombstone, revision: 12 }] }));
    cloud.reconcileParcelCloudRecordsWithLocal(scope, now);
    assert.equal(present(), false);
    assert.equal(cloud.readParcelCloudState(scope).appliedTombstones?.[id], 12);
  });
}

test("reconciling a deleted code without changes avoids another durable write", t => {
  memory.clear();
  const now = Date.now(), id = randomUUID();
  saveState(emptyState(), now);
  persist({ ...base, remote: { [id]: { type: "parcel_pickup", recordId: id, lifecycle: "active",
    historyAt: 0, deleted: true, revision: 2, editedAt: now, changedAt: now } } });
  cloud.reconcileParcelCloudRecordsWithLocal(scope, now);
  const writes = t.mock.method(FileManager, "writeAsStringSync");
  cloud.reconcileParcelCloudRecordsWithLocal(scope, now);
  assert.equal(writes.mock.calls.some(call => String(call.arguments[0]).includes("parcel-cloud-sync-v1.json")), false);
});

test("invalid persisted deletion revisions cannot suppress a real delete", () => {
  const id = randomUUID();
  const appliedTombstones = Object.fromEntries([0, -2, 1.2, Number.MAX_SAFE_INTEGER + 1, "9", null]
    .map(value => [randomUUID(), value]));
  persist({ ...base, appliedTombstones: { ...appliedTombstones, [id]: 3 } });
  assert.deepEqual(cloud.readParcelCloudState(scope).appliedTombstones, { [id]: 3 });
});

function replay(type: "express" | "parcel_handoff", local: Record<string, unknown>, remote: Record<string, unknown>) {
  const recordId = randomUUID();
  const edit: ParcelCloudEdit = { recordId, type, mutationId: randomUUID(), editedAt: Date.now(),
    lifecycle: "active", historyAt: 0, payload: local };
  const state = { ...base, edits: { [recordId]: edit } };
  const envelope = { ...edit, revision: 12, changedAt: edit.editedAt, deleted: false, payload: remote };
  return cloud.applyParcelPage(state, state, { ...page, records: [envelope] }).edits[recordId]?.payload;
}

test("an equal-clock handoff keeps a valid return platform and resolves ties consistently", () => {
  const payload = { platform: "cainiao", code: "T555", capturedAt: Date.now(), waybill: "TESTRETURN31" };
  const local = { ...payload, returnPlatform: "tmall" };
  const peer = { ...payload, returnPlatform: "jd" };
  assert.deepEqual(replay("parcel_handoff", local, payload), local);
  assert.deepEqual(replay("parcel_handoff", local, peer), local);
  assert.equal(replay("parcel_handoff", peer, local), undefined);
  assert.equal(replay("parcel_handoff", { ...payload, returnPlatform: "invalid" }, payload), undefined);
});

test("a newer carrier scan at the same edit time keeps its progress when filling a missing PDD dispatch", () => {
  const now = Date.now();
  const pair = { pddDispatchAt: now - 3000, pddDispatchText: "Dispatched" };
  const payload = { waybill: "TESTREPLAY46", importOrigin: "pdd", status: "SHIPPED",
    createdAt: now - 5000, eventAt: pair.pddDispatchAt };
  const remote = { ...payload, status: "TRANSIT", eventAt: now - 1000 };
  const local = { ...payload, ...pair };
  const digest = (input: Record<string, unknown>) => cloud.canonicalWholeRecordDigest("express", "active", input, now);
  assert.notEqual(digest(local), digest(payload));
  assert.notEqual(digest(local), digest({ ...local, pddDispatchAt: now - 2500 }));
  assert.notEqual(digest(local), digest({ ...local, pddDispatchText: "Other event" }));
  assert.deepEqual(replay("express", local, remote), { ...remote, ...pair });
  assert.equal(replay("express", local, { ...remote, ...pair }), undefined);
  assert.equal(replay("express", local, { ...remote, ...pair, pddDispatchText: "Original" }), undefined);
  assert.equal(replay("express", local, { ...remote, status: "COMPLETED", completedAt: now }), undefined);
  assert.equal(replay("express", { ...payload, pddDispatchText: "Incomplete" }, remote), undefined);
});

for (const status of ["PICKED", "TRANSIT", "DELIVERY"]) {
  test(`a PDD backfill keeps an equally timed ${status} scan in the outbound batch after a restart`, () => {
    memory.clear();
    const now = Date.now(), recordId = randomUUID();
    const shared = { waybill: "TESTREPLAY46", importOrigin: "pdd", createdAt: now - 5000,
      eventAt: now - 3000, updatedAt: now - 100 };
    const pair = { pddDispatchAt: shared.eventAt, pddDispatchText: "Dispatched" };
    const edit: ParcelCloudEdit = { recordId, type: "express", mutationId: randomUUID(), editedAt: now,
      lifecycle: "active", historyAt: 0, payload: { ...shared, status: "SHIPPED", ...pair } };
    const queued = { ...base, edits: { [recordId]: edit } };
    const remote = { ...shared, status };
    const envelope = { ...edit, revision: 12, changedAt: now, deleted: false, payload: remote };
    saveState(emptyState(), now);
    persist(cloud.applyParcelPage(queued, queued, { ...page, records: [envelope] }));
    cloud.reconcileParcelCloudRecordsWithLocal(scope, now);
    const outbound = cloud.prepareParcelBatch(cloud.readParcelCloudState(scope), randomUUID()).batch?.mutations[0];
    assert.equal(outbound?.baseRevision, envelope.revision);
    assert.deepEqual(outbound?.payload, { ...remote, ...pair });
  });
}

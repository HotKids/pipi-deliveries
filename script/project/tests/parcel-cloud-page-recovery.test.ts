import assert from "node:assert/strict";
import test from "node:test";
import { isInvalidPullSnapshotError, recoverInvalidPullState } from "../services/parcel-cloud-pull-request";
import type { ParcelCloudSnapshot } from "../services/parcel-cloud-sync";

function baseSnapshot(overrides: Partial<ParcelCloudSnapshot> = {}): ParcelCloudSnapshot {
  return {
    version: 1,
    session: { generation: 2, epoch: "epoch-1" } as unknown as ParcelCloudSnapshot["session"],
    cursor: 12,
    snapshot: { epoch: "epoch-1", cursor: 12, token: "legacy-token", records: {} },
    remote: {},
    synced: {},
    edits: {},
    ...overrides,
  } as ParcelCloudSnapshot;
}

test("isInvalidPullSnapshotError matches invalid_cloud_record_page with snapshot and invalid_cloud_record_cursor", () => {
  assert.equal(isInvalidPullSnapshotError("invalid_cloud_record_page", true), true);
  assert.equal(isInvalidPullSnapshotError("invalid_cloud_record_page", false), false);
  assert.equal(isInvalidPullSnapshotError("invalid_cloud_record_cursor", false), true);
  assert.equal(isInvalidPullSnapshotError("invalid_cloud_record_cursor", true), true);
  assert.equal(isInvalidPullSnapshotError("other_error", true), false);
});

test("recoverInvalidPullState clears stale snapshot/cursor without touching pending edits", () => {
  const current = baseSnapshot({ edits: { "r1": {} as never } });
  const mismatch = recoverInvalidPullState(current, 99, "invalid_cloud_record_page", true);
  assert.equal(mismatch, null);

  const resetPage = recoverInvalidPullState(current, 2, "invalid_cloud_record_page", true)!;
  assert.equal(resetPage.snapshot, undefined);
  assert.equal(resetPage.cursor, 12);
  assert.deepEqual(resetPage.edits, current.edits);

  const resetCursor = recoverInvalidPullState(current, 2, "invalid_cloud_record_cursor", false)!;
  assert.equal(resetCursor.snapshot, undefined);
  assert.equal(resetCursor.cursor, null);
  assert.deepEqual(resetCursor.edits, current.edits);
});

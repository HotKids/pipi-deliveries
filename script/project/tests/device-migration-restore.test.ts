import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { installNativeSharedFiles } from "./shared-file-native";

// Owner 2026-12-09 (option `重新拼路径，再显示原因`, on 「ios 换个设备就这样 可以独立使用吗」): a new iPhone set up by
// migration or backup restore carries the App Group files to a container with a different absolute path. The
// symbolic links of the shared journal and of the diagnostic log still name the old path; both stores must read
// them under the new container instead of refusing the data, and the failure page must name the kind of failure.

const here = fileURLToPath(import.meta.url);
const [, , role, roleRoot] = process.argv;

/** Moves an App Group container the way a restore does: the same files and link targets under a new path. */
function migrate(from: string, to: string): void {
  fs.cpSync(from, to, { recursive: true, verbatimSymlinks: true });
  fs.rmSync(from, { recursive: true });
}

function child(mode: string, root: string): string {
  const run = spawnSync(process.execPath, [...process.execArgv, here, mode, root], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout.trim().split("\n").pop()!;
}

if (role === "write-state" || role === "read-state" || role === "save-state") {
  // One process per device, so no module cache survives the move.
  installNativeSharedFiles(roleRoot!);
  const storage = await import("../services/storage.ts");
  if (role === "write-state") {
    storage.saveState(storage.emptyState());
  } else if (role === "save-state") {
    storage.saveState(storage.loadState());
  }
  try {
    const loaded = storage.loadState();
    process.stdout.write(`${JSON.stringify({ ok: true, revision: loaded.revision, shipments: loaded.shipments.length })}\n`);
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ ok: false, message: (error as Error).message, failure: storage.stateLoadFailure() })}\n`);
  }
  process.exit(0);
}

const { appGroupLinkLeaf } = await import("../services/durable-files.ts");
const { startupFailureReason } = await import("../services/startup-failure.ts");
const RELATIVE = "pipi-deliveries/transactions-v1";
const ROOT = `/new/container/${RELATIVE}`;

// The leaf is accepted only at the same app-group-relative place.
assert.equal(appGroupLinkLeaf(`${ROOT}/g3-abc`, ROOT, RELATIVE), "g3-abc");
assert.equal(appGroupLinkLeaf(`/old/container/${RELATIVE}/g3-abc`, ROOT, RELATIVE), "g3-abc");
assert.equal(appGroupLinkLeaf(`/old/container/pipi-deliveries/other/g3-abc`, ROOT, RELATIVE), null);
assert.equal(appGroupLinkLeaf(`/old/container/${RELATIVE}/g3-abc/next`, ROOT, RELATIVE), null);
assert.equal(appGroupLinkLeaf(`${RELATIVE}/g3-abc`, ROOT, RELATIVE), null, "a relative target is not a moved container");
assert.equal(appGroupLinkLeaf(`/old/container/${RELATIVE}/`, ROOT, RELATIVE), null);
assert.equal(appGroupLinkLeaf(`/old/container/${RELATIVE}/..`, ROOT, RELATIVE), null);

const work = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-device-migration-"));
try {
  // Business state: written on the old device, read and written again on the new one.
  const oldDevice = path.join(work, "old-device");
  const newDevice = path.join(work, "new-device");
  fs.mkdirSync(oldDevice);
  const written = JSON.parse(child("write-state", oldDevice));
  assert.equal(written.ok, true);
  const journal = path.join(oldDevice, RELATIVE);
  assert.ok(fs.readdirSync(journal).some(name => /^head-\d+$/.test(name) &&
    fs.readlinkSync(path.join(journal, name)).startsWith(oldDevice)), "the old device's links name its own path");
  migrate(oldDevice, newDevice);
  assert.deepEqual(JSON.parse(child("read-state", newDevice)), written, "the migrated state is read, not refused");
  const saved = JSON.parse(child("save-state", newDevice));
  assert.equal(saved.ok, true, "the new device keeps writing on top of the migrated journal");
  assert.ok(saved.revision > written.revision);
  const moved = path.join(newDevice, RELATIVE);
  const newest = fs.readdirSync(moved).filter(name => /^head-\d+$/.test(name))
    .sort((a, b) => Number(b.slice(5)) - Number(a.slice(5)))[0]!;
  assert.ok(fs.readlinkSync(path.join(moved, newest)).startsWith(newDevice), "new links name the new container");

  // A link that leads outside the journal stays an invalid pointer.
  const elsewhere = path.join(work, "elsewhere");
  fs.mkdirSync(elsewhere);
  child("write-state", elsewhere);
  const hint = fs.readdirSync(path.join(elsewhere, RELATIVE)).filter(name => /^head-\d+$/.test(name))
    .sort((x, y) => Number(y.slice(5)) - Number(x.slice(5)))[0]!;
  const target = fs.readlinkSync(path.join(elsewhere, RELATIVE, hint));
  fs.rmSync(path.join(elsewhere, RELATIVE, hint));
  fs.symlinkSync(target.replace(`/${RELATIVE}/`, "/pipi-deliveries/other/"), path.join(elsewhere, RELATIVE, hint));
  const refused = JSON.parse(child("read-state", elsewhere));
  assert.equal(refused.ok, false);
  assert.equal(refused.message, "Invalid shared pointer");
  assert.equal(refused.failure, "read_failed");

  // Diagnostic log: batches published on the old device stay readable and prunable on the new one.
  const oldLog = path.join(work, "old-log");
  const newLog = path.join(work, "new-log");
  fs.mkdirSync(oldLog);
  installNativeSharedFiles(oldLog);
  Object.assign(globalThis, { UUID: { string: randomUUID } });
  const diagnostics = await import("../services/diagnostic-store.ts");
  const epoch = diagnostics.diagnosticEpoch();
  const batch = `b${Date.now().toString(36)}-${randomUUID()}-00000001`;
  diagnostics.publishDiagnosticBatch(batch, epoch, [{ event: "synthetic.migrated", at: 1 }]);
  assert.equal(diagnostics.diagnosticFiles(epoch).length, 1);
  migrate(oldLog, newLog);
  installNativeSharedFiles(newLog);
  Object.assign(globalThis, { UUID: { string: randomUUID } });
  assert.deepEqual(diagnostics.diagnosticFiles(epoch).map(row => row.value), [{ event: "synthetic.migrated", at: 1 }],
    "the old device's log lines are still listed");
  diagnostics.publishDiagnosticBatch(batch, epoch, [{ event: "synthetic.replayed", at: 2 }]);
  assert.equal(diagnostics.diagnosticFiles(epoch).length, 1, "a migrated batch counts as published, never replayed");
  diagnostics.pruneDiagnosticBatchesByMetadata(epoch, Date.now(), 0);
  assert.equal(diagnostics.diagnosticFiles(epoch).length, 0, "a migrated batch is pruned like any other");
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}

// The failure page names the kind of failure, one fixed line each, never the error text.
const conflict = Object.assign(new Error("Shared state changed during commit"), { name: "SharedCommitConflict" });
assert.equal(startupFailureReason(conflict, null), "原因：小组件或快捷指令正在同时写入本地数据。");
assert.equal(startupFailureReason(new Error("Invalid shared pointer"), "read_failed"), "原因：本地数据的索引对不上。");
assert.equal(startupFailureReason(new Error("Shared journal traversal limit"), "read_failed"), "原因：本地数据的索引对不上。");
assert.equal(startupFailureReason(new Error("x"), "migration_failed"), "原因：本地数据升级没有完成。");
assert.equal(startupFailureReason(new Error("本地快递数据读取失败，请稍后重试"), "read_failed"),
  "原因：本地快递数据读不出，或校验没有通过。");
assert.equal(startupFailureReason("not an error", null), "原因：读取本地文件时出错。");
console.log("device migration restore ok");

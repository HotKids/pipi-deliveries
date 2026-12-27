import assert from "node:assert/strict";
import { test } from "node:test";
import { memory } from "./state-storage-mock";
import * as runtimeA from "../services/logger";
import { LEGACY_OPEN_FLOWS_KEY, OPEN_FLOWS_DIRECTORY, openFlows, setOpenFlows } from "./open-flow-markers";

// R5-NEW-11 ⑥ (fifth review, 2026-11-25): the markers of running operations (D4) are one file per flow, so runtimes
// that share the device (app, widget, App Intent, Shortcut) never rewrite each other's markers. The interleavings below
// are the ones a shared read-modify-write map loses: another runtime acting between this runtime's read and write.
const runtimeB = await import("../services/logger.ts?runtime=b") as typeof runtimeA;

function reset() {
  memory.clear();
  runtimeA.setDiagnosticsEnabled(true);
  runtimeA.clearDiagnostics();
}

/** Runs `concurrent` once, right after the next read of the marker state returns its value. */
function onNextMarkerRead(concurrent: () => void) {
  const storage = globalThis.Storage as { get: (key: string, options?: unknown) => unknown };
  const files = FileManager as unknown as { readDirectorySync: (path: string, recursive?: boolean) => string[] };
  const realGet = storage.get, realList = files.readDirectorySync;
  let armed = true;
  const fire = () => {
    if (!armed) return;
    armed = false;
    storage.get = realGet;
    files.readDirectorySync = realList;
    concurrent();
  };
  storage.get = (key, options) => {
    const value = realGet.call(storage, key, options);
    if (key === LEGACY_OPEN_FLOWS_KEY) fire();
    return value;
  };
  files.readDirectorySync = (path, recursive) => {
    const names = realList.call(files, path, recursive);
    if (path === OPEN_FLOWS_DIRECTORY) fire();
    return names;
  };
  return () => { storage.get = realGet; files.readDirectorySync = realList; };
}

test("a marker another runtime closes while this runtime opens a flow stays closed", () => {
  reset();
  const other = runtimeB.beginDiagnosticOperation("shortcut.query", {});
  assert.ok(Object.keys(openFlows()).some(key => key.startsWith(`${other.flowId}:`)));
  const restore = onNextMarkerRead(() => other("succeeded"));
  let mine: ReturnType<typeof runtimeA.beginDiagnosticOperation>;
  try { mine = runtimeA.beginDiagnosticOperation("pickup.action", {}); } finally { restore(); }
  const keys = Object.keys(openFlows());
  assert.equal(keys.some(key => key.startsWith(`${other.flowId}:`)), false, "the closed marker does not come back");
  assert.ok(keys.some(key => key.startsWith(`${mine!.flowId}:`)), "this runtime's marker is kept");
  mine!("succeeded");
  assert.deepEqual(openFlows(), {});
});

test("a marker this runtime closes while another runtime opens a flow stays closed", () => {
  reset();
  const mine = runtimeA.beginDiagnosticOperation("pickup.action", {});
  const restore = onNextMarkerRead(() => mine("succeeded"));
  let other: ReturnType<typeof runtimeB.beginDiagnosticOperation>;
  try { other = runtimeB.beginDiagnosticOperation("shortcut.query", {}); } finally { restore(); }
  assert.deepEqual(Object.values(openFlows()).map(flow => flow.event), ["shortcut.query"]);
  other!("succeeded");
});

test("runtimes that start together report an earlier runtime's unfinished flow once", () => {
  reset();
  const flowId = String(Date.now() * 1024 + 7);
  setOpenFlows({ [`${flowId}:platform.parcel_sync`]: {
    event: "platform.parcel_sync", startedAtMs: Date.now() - 3_600_000, runtime: "earlier-runtime",
  } });
  const restore = onNextMarkerRead(() => {
    runtimeB.reportUnfinishedDiagnosticFlows();
    runtimeB.flushDiagnostics();
  });
  try { runtimeA.reportUnfinishedDiagnosticFlows(); } finally { restore(); }
  runtimeA.flushDiagnostics();
  const unfinished = runtimeA.readDiagnostics().filter(entry => entry.event === "diagnostic.flow.unfinished");
  assert.equal(unfinished.length, 1, "one report for one unfinished flow");
  assert.equal(unfinished[0]!.details.flowId, flowId);
  assert.deepEqual(openFlows(), {});
});

test("markers an earlier build left in the shared map are moved into files and still reported", () => {
  reset();
  const now = Date.now();
  const stuck = String(now * 1024 + 11), running = String(now * 1024 + 12);
  memory.set(LEGACY_OPEN_FLOWS_KEY, JSON.stringify({
    [`${stuck}:cloud.sync`]: { event: "cloud.sync", startedAtMs: now - 3_600_000, runtime: "earlier-build" },
    [running]: { event: "refresh", startedAtMs: now - 60_000, runtime: "earlier-build" },
  }));
  runtimeA.reportUnfinishedDiagnosticFlows(now);
  assert.equal(memory.has(LEGACY_OPEN_FLOWS_KEY), false, "the shared map is retired");
  const unfinished = runtimeA.readDiagnostics().filter(entry => entry.event === "diagnostic.flow.unfinished");
  assert.deepEqual(unfinished.map(entry => [entry.details.flowId, entry.details.unfinishedEvent]), [[stuck, "cloud.sync"]]);
  assert.deepEqual(Object.keys(openFlows()), [`${running}:refresh`], "a recent marker waits in its own file");
  runtimeA.reportUnfinishedDiagnosticFlows(now + 20 * 60_000);
  assert.equal(runtimeA.readDiagnostics().filter(entry => entry.event === "diagnostic.flow.unfinished").length, 2);
  assert.deepEqual(openFlows(), {});
});

test("turning recording off or clearing the log drops every marker", () => {
  reset();
  runtimeA.beginDiagnosticOperation("pickup.action", {});
  runtimeB.beginDiagnosticOperation("shortcut.query", {});
  assert.equal(Object.keys(openFlows()).length, 2);
  runtimeA.clearDiagnostics();
  assert.deepEqual(openFlows(), {});
  runtimeA.beginDiagnosticOperation("pickup.action", {});
  runtimeA.setDiagnosticsEnabled(false);
  assert.deepEqual(openFlows(), {});
  runtimeA.setDiagnosticsEnabled(true);
});

for (const startEnabled of [false, true]) {
  test(`an identity handoff cannot finish in a different recording, initially enabled: ${startEnabled}`, async () => {
    const { stationIdentityDestination } = await import("../services/platform-wire");
    reset();
    if (!startEnabled) runtimeA.setDiagnosticsEnabled(false);
    let open!: (result: boolean) => void;
    const route = stationIdentityDestination("pinduoduo", () => new Promise<boolean>(resolve => { open = resolve; }));
    if (startEnabled) runtimeA.setDiagnosticsEnabled(false);
    runtimeA.setDiagnosticsEnabled(true);
    open(true);
    assert.equal(await route, "app");
    assert.equal(await stationIdentityDestination("pinduoduo", async () => false), "login");
    assert.deepEqual(runtimeA.readDiagnostics().map(entry => [entry.event, entry.details.result]),
      [["platform.identity.completed", "login"]]);
  });
}

test("a recording restarted by another host drops earlier completions and cancelled stages", async () => {
  reset();
  const flowId = runtimeA.createDiagnosticFlowId();
  const checkpoint = runtimeA.beginDiagnosticFlow("widget.run.started", {
    flowId, widgetSize: "small", sincePreviousMs: 117000,
  });
  const operation = runtimeA.beginDiagnosticOperation("cloud.sync");
  const cut = new AbortController();
  const deferred = runtimeA.openStageCancellationEnd("1001", cut.signal, () =>
    runtimeA.writeDiagnostic("refresh.stage.failed", { flowId: "1001", errorCategory: "cancelled" }));
  runtimeB.setDiagnosticsEnabled(false);
  runtimeB.setDiagnosticsEnabled(true);
  await Promise.resolve();
  cut.abort();
  deferred.end();
  operation("failed");
  assert.equal(checkpoint?.("present"), undefined);
  runtimeA.writeDiagnostic("widget.run.completed", { flowId, result: "succeeded" });
  runtimeA.writeDiagnostic("widget.run.completed", { flowId: "1002", result: "succeeded" });
  assert.deepEqual(runtimeA.readDiagnostics().map(entry => entry.details.flowId), ["1002"]);
  assert.deepEqual(openFlows(), {});
});

test("after recording expires, earlier triggers and stage data stay out of the next run", () => {
  reset();
  const now = Date.now;
  try {
    runtimeA.beginDiagnosticFlow("refresh.started", { flowId: "1003", trigger: "list_pull", baseRevision: 7 });
    const finish = runtimeA.beginDiagnosticOperation("cloud.sync");
    const deadline = runtimeA.diagnosticsRecordingDeadlineAtMs()!;
    Date.now = () => deadline;
    assert.equal(runtimeA.diagnosticsEnabled(), false);
    runtimeA.setDiagnosticsEnabled(true);
    finish("succeeded");
    runtimeA.writeDiagnostic("account.sync.completed", { flowId: "1003", stage: "account_list" });
    runtimeA.writeDiagnostic("refresh.succeeded", { flowId: "1003" });
    runtimeA.writeDiagnostic("refresh.succeeded", { flowId: "1004" });
    const rows = runtimeA.readDiagnostics();
    assert.deepEqual(rows.map(entry => entry.details.flowId), ["1004"]);
    assert.equal(rows[0]!.details.trigger, undefined);
    assert.equal(rows[0]!.details.durationMs, undefined);
  } finally {
    Date.now = now;
  }
});

test("a disabled widget and the previous recording's triggers do not affect independent records", () => {
  reset();
  runtimeA.writeDiagnostic("refresh.skipped", { flowId: "1005", trigger: "list_pull" });
  runtimeA.flushDiagnostics();
  runtimeA.setDiagnosticsEnabled(false);
  runtimeA.beginDiagnosticFlow("widget.run.started", { flowId: "1006" });
  runtimeA.setDiagnosticsEnabled(true);
  runtimeA.writeDiagnostic("widget.run.completed", { flowId: "1006" });
  runtimeA.writeDiagnostic("account.sync.completed", { flowId: "1005" });
  const rows = runtimeA.readDiagnostics();
  assert.deepEqual(rows.map(entry => entry.event), ["account.sync.completed", "refresh.skipped"]);
  assert.equal(rows[0]!.details.trigger, undefined);
  assert.equal(rows[1]!.details.trigger, "list_pull");
});

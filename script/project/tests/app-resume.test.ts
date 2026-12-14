import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import type { AppState } from "../models";
import {
  reloadAndRefreshOnResume,
  resumeShipmentId,
} from "../services/app-resume";

function state(revision: number): AppState {
  return {
    version: 2,
    revision,
    updatedAtMs: revision,
    activeSource: "interface5",
    bindings: [],
    pendingQueries: [],
    shipments: [],
  };
}

assert.equal(
  resumeShipmentId({
    queryParameters: { shipment: " query-shipment " },
    notificationInfo: {
      request: { content: { userInfo: { shipment: "notification-shipment" } } },
    },
  }),
  "query-shipment",
  "query parameters must take precedence over notification metadata",
);
assert.equal(
  resumeShipmentId({
    notificationInfo: {
      request: { content: { userInfo: { shipment: "notification-shipment" } } },
    },
  }),
  "notification-shipment",
);
assert.equal(
  resumeShipmentId({
    queryParameters: { shipment: 123 },
    notificationInfo: {
      request: { content: { userInfo: { shipment: { unsafe: true } } } },
    },
  }),
  "",
  "non-string external values must not become navigation targets",
);

const persisted = state(2);
const refreshed = state(3);
const events: string[] = [];
await reloadAndRefreshOnResume(
  {
    notificationInfo: {
      request: { content: { userInfo: { shipment: "shipment-1" } } },
    },
  },
  {
    onLoadFailed: () => assert.fail("unexpected load failure"),
    load: () => {
      events.push("load");
      return persisted;
    },
    applyPersisted: (value, shipmentId) => {
      events.push(`apply:${value.revision}:${shipmentId}`);
    },
    refresh: async () => {
      events.push("refresh");
      return {
        attempted: 1,
        succeeded: 1,
        failed: 0,
        state: refreshed,
        promotedPendingShipmentIds: [],
      };
    },
    applyRefreshed: (value) => {
      events.push(`network:${value.revision}`);
    },
  },
);
assert.deepEqual(events, [
  "load",
  "apply:2:shipment-1",
  "refresh",
  "network:3",
]);

const failureEvents: string[] = [];
await reloadAndRefreshOnResume({}, {
  onLoadFailed: () => assert.fail("unexpected load failure"),
  load: () => persisted,
  applyPersisted: () => failureEvents.push("persisted"),
  refresh: async () => {
    failureEvents.push("refresh");
    throw new Error("offline");
  },
  applyRefreshed: () => failureEvents.push("unexpected"),
});
assert.deepEqual(failureEvents, ["persisted", "refresh"]);

const loadFailure = new Error("unreadable persisted state");
const loadFailureEvents: string[] = [];
await reloadAndRefreshOnResume({}, {
  load: () => { throw loadFailure; },
  onLoadFailed: (error) => {
    assert.equal(error, loadFailure);
    loadFailureEvents.push("failed");
  },
  applyPersisted: () => assert.fail("unreadable state must not be applied"),
  refresh: async () => {
    loadFailureEvents.push("unexpected refresh");
    throw new Error("must not refresh after load failure");
  },
  applyRefreshed: () => assert.fail("must not apply refresh after load failure"),
});
assert.deepEqual(loadFailureEvents, ["failed"]);

const asynchronousEvents: string[] = [];
let returnPersisted!: (state: AppState) => void;
const asyncResume = reloadAndRefreshOnResume({ queryParameters: { shipment: "shipment-2" } }, {
  load: () => new Promise(resolve => { returnPersisted = resolve; }),
  onLoadFailed: () => assert.fail("expected the async read to succeed"),
  applyPersisted: (value, shipmentId) => asynchronousEvents.push(`apply:${value.revision}:${shipmentId}`),
  refresh: async () => { asynchronousEvents.push("refresh"); return { attempted: 0, succeeded: 0, failed: 0, state: refreshed }; },
  applyRefreshed: value => asynchronousEvents.push(`refreshed:${value.revision}`),
});
assert.deepEqual(asynchronousEvents, [], "resume waits for the verified state before navigating or refreshing");
returnPersisted(persisted);
await asyncResume;
assert.deepEqual(asynchronousEvents, ["apply:2:shipment-2", "refresh", "refreshed:3"]);

const projectDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const indexSource = await readFile(resolve(projectDir, "index.tsx"), "utf8");
const homeSource = await readFile(resolve(projectDir, "pages/HomePage.tsx"), "utf8");
const routeSource = indexSource.slice(indexSource.indexOf("function pickupNavigation("),
  indexSource.indexOf("async function readStartupState("));
const pickupNavigation = runInNewContext(`${stripTypeScriptTypes(routeSource)}\npickupNavigation;`, {
  MEAL_SHORTCUT_RECORD_PARAMETER: "mealPickupRecord",
  parcelActivityTarget: (_state: AppState, linkId: string) => linkId === "active-meal"
    ? { mealId: "qr", mealScope: "signed-in", mealQRCode: { id: "qr", scope: "signed-in" } }
    : linkId === "active-shipment" ? { shipmentId: "shipment-1" } : undefined,
  shortcutPickupRecordId: () => "",
});
const meals = [
  { target: { mealId: "qr", mealScope: "signed-in" }, hasMealQR: true },
  { target: { mealId: "number", mealScope: "signed-in" } },
];
for (const parameters of [{ parcelActivity: "active-meal" }, { mealPickupRecord: "qr" }]) {
  const route = pickupNavigation(persisted, parameters, meals);
  assert.equal(route.pickupRecordId, "qr");
  assert.equal(route.activityMealQRCode?.id, "qr");
  assert.equal(route.activityMealQRCode?.scope, "signed-in");
}
assert.equal(pickupNavigation(persisted, { mealPickupRecord: "number" }, meals).activityMealQRCode, undefined);
assert.equal(pickupNavigation(persisted, { mealPickupRecord: "expired" }, meals).pickupRecordId, "");
assert.equal(pickupNavigation(persisted, { parcelActivity: "active-shipment" }, meals).activityShipmentId, "shipment-1");
assert.match(indexSource, /Script\.onResume\([\s\S]*?reloadAndRefreshOnResume/);
assert.match(
  indexSource,
  /notificationInfo:\s*Notification\.current/,
  "a notification body tap must restore its shipment on a cold start",
);
assert.match(
  indexSource,
  /applyPersisted:[\s\S]*?setStartup\(current =>[\s\S]*?\{ state: resumed \}\)[\s\S]*?setNavigationRequest/,
);
assert.match(
  indexSource,
  /onLoadFailed:[\s\S]*?"app.resume.failed"[\s\S]*?setStartup\(\{ state: null, failureReason: startupFailureReason\(error, stateLoadFailure\(\)\) \}\)/,
  "a load failure on resume shows the same reason line as one at launch",
);
assert.match(indexSource, /refresh: \(\) => refreshAllShipments\(\)/);
assert.match(
  homeSource,
  /navigationRequestGeneration[\s\S]*?setShipmentNavigationTarget\([\s\S]*?persistedShipmentNavigationTarget\(props\.initialShipmentId\)/,
);

console.log("app resume reload and navigation tests passed");

const startApply = indexSource.indexOf("applyPersisted: (persisted, shipmentId)");
const applySource = indexSource.slice(startApply, indexSource.indexOf("refresh: () => refreshAllShipments()", startApply));
for (const [details, tab, target, search] of [
  [{ queryParameters: { shipment: "shipment-1" } }, "deliveries", "shipment-1", false],
  [{ notificationInfo: { request: { content: { userInfo: { shipment: "shipment-2" } } } } }, "deliveries", "shipment-2", false],
  [{ queryParameters: { focus: "search" } }, "deliveries", "", true],
  [{ queryParameters: { parcelActivity: "active-meal" } }, "pickup", "", false],
  [{}, "settings", "", false],
] as const) {
  let selected = "settings";
  let navigation = { generation: 0, shipmentId: "", focusSearch: false };
  const apply = runInNewContext(stripTypeScriptTypes(`({${applySource}}).applyPersisted`), {
    details, request: 1, resumeGeneration: { current: 1 }, writeDiagnostic() {}, diagnosticState() {},
    reloadMeals: () => meals, latestPickupView: { current: {} }, takeScreenShortcutLookup() {}, pickupNavigation,
    nextShortcutLookup() {}, setStartup() {}, preferShortcutLookup() {},
    setNavigationRequest: (next: Function) => { navigation = next(navigation); },
    selection: { setValue: (value: string) => { selected = value; } },
  });
  apply(persisted, resumeShipmentId(details));
  assert.deepEqual([selected, navigation.shipmentId, navigation.focusSearch], [tab, target, search]);
}

const refreshSource = indexSource.slice(indexSource.indexOf("function refreshPlatformList("),
  indexSource.indexOf("// The app's one Watch page owner"));
for (const changed of [false, true]) {
  let syncs = 0;
  const refresh = runInNewContext(stripTypeScriptTypes(refreshSource) + "\nrefreshPlatformList", {
    refreshPlatformParcels: async () => ({ added: 0, succeeded: 2, changed }),
    applyState() {}, refreshParcelCloud() { syncs++; }, writeDiagnostic() {},
  });
  await refresh("observe");
  assert.equal(syncs, changed ? 1 : 0, "a platform check requests follow-up cloud sync only after a mutation");
}

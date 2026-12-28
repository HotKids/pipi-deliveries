import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { runInNewContext } from "node:vm";
import * as storage from "../services/storage";
import * as accountSync from "../services/account-sync";
import * as refreshState from "../services/refresh-runtime-state";
import * as backgroundHost from "../services/background-refresh";
import * as log from "../services/logger";
import * as runtime from "../widget/runtime";
import * as telemetry from "../widget/telemetry";
import { buildWidgetSnapshot } from "../services/status";
import { createHmac } from "node:crypto";
import { memory, NOW } from "./state-storage-mock";
import { seedRecognizedCarriers } from "./carrier-recognition-seed";
import { parseAccountSyncResponse } from "../services/account-parser";
import { parcelToShipment } from "../services/account-sync";
import { saveGatewayToken } from "../services/credentials";
import { ENHANCEMENT_ROUTE, loadEnhancementIdentity } from "../services/enhanced-account";
import { registerProjectionViewportHost, setProjectionSceneActive } from "../services/projection-viewport";
import { saveOrderProjectionReferences } from "../services/routes";
import { emptyState, loadState, saveState } from "../services/storage";
import { refreshAllShipments, runShipmentRefreshForTesting } from "../services/sync";
import { readDiagnostics, setDiagnosticsEnabled } from "../services/logger";

const PHONE = "13800000004", ORDER = "3650000000001044";
const SAMSUNG = "JD0000000001088", PAGE = "JD0000000001045";
const URL_JD = "https://u.jd.com/forward?synthetic=enhanced";
const originalNow = Date.now;
let clock = NOW;
Date.now = () => clock;
process.on("exit", () => { Date.now = originalNow; });
Object.assign(Crypto, {
  hmacSHA256: (value: string, key: string) => ({
    toHexString: () => createHmac("sha256", key).update(value).digest("hex"),
  }),
  generateSymmetricKey: () => ({ toHexString: () => "0123456789abcdef0123456789abcdef" }),
});
Object.assign(Data, { fromFile: () => null });
const calls: string[] = [];
const time = (age: number) => new Date(NOW + 8 * 3600000 - age).toISOString().slice(0, 19).replace("T", " ");
Object.assign(globalThis, {
  UUID: { string: () => "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee" },
  Notification: { schedule: async () => undefined },
  Widget: { reloadAll() {} },
  Script: { directory: "/synthetic", name: "Synthetic", createRunSingleURLScheme: () => "synthetic://shipment" },
  WebViewController: class {
    async loadURL(url: string) { calls.push(url === URL_JD ? "H5" : "wrong page"); return true; }
    async evaluateJavaScript() {
      return { extractionSource: "probe", waybillCode: PAGE, companyName: "京东快递", traceList: [
        { time: time(3600000), desc: "快件运输中" }, { time: time(86400000), desc: "快件已揽收" },
      ] };
    }
    dispose() {}
  },
});
let beforeMount: (() => void) | undefined;
registerProjectionViewportHost({ mount: async () => { beforeMount?.(); return true; }, unmount() {} });
let stateNum = 104, omitted = false, listTime = 0;
let listStatus = 200;
let listCalls = 0;
let beforeSamsungReply: (() => void) | undefined;
let reply: "empty" | "number" | "ambiguous" | "mismatch" | "offline" | "network" | "denied" | "malformed" = "empty";
const record = () => ({
  mailNo: ORDER, provider: "JingDong", cpCode: "JDKD", name: "京东商品快递", phone: PHONE, stateNum,
  details: [{ time: time(3600000), desc: "您的订单由第三方卖家拣货完成，待出库交付中通快递，运单号为 75600000001044" }],
  jumpList: [{ type: "h5", link: URL_JD }],
});
const list = () => ({ code: 0, data: { expressList: omitted ? [] : [record()] } });
globalThis.fetch = (async (url: string, options: { body: string }) => {
  const path = new URL(url).pathname;
  const ok = (payload: unknown) => ({ ok: true, status: 200, text: async () => JSON.stringify(payload) });
  if (path === "/api/express/accounts/sync") {
    listCalls++;
    clock += listTime;
    if (listStatus !== 200) return { ok: false, status: listStatus, text: async () => JSON.stringify({ error: "upstream_unavailable" }) };
    return ok(list());
  }
  if (path === ENHANCEMENT_ROUTE) {
    beforeSamsungReply?.();
    const orders = JSON.parse(options.body).orders;
    calls.push(orders.length === 1 && orders[0].phone === PHONE && orders[0].orderId === ORDER ? "Samsung" : "wrong order");
    if (reply === "network") throw new TypeError("synthetic network error");
    if (reply === "denied") return { ok: false, status: 403, text: async () => "{}" };
    if (reply === "malformed") return ok({ records: null });
    if (reply !== "offline") return ok({
      records: reply === "empty" ? [] : [{ phone: reply === "mismatch" ? "13800000005" : PHONE,
        orderId: ORDER, realWaybill: SAMSUNG }],
      ambiguousOrderIds: reply === "ambiguous" ? [ORDER] : [],
    });
  }
  return { ok: false, status: 503, text: async () => JSON.stringify({ error: "upstream_unavailable" }) };
}) as typeof fetch;

function seed(code = 104) {
  memory.clear();
  clock = NOW;
  calls.length = 0;
  stateNum = code;
  listStatus = 200;
  listCalls = 0;
  beforeSamsungReply = undefined;
  omitted = false;
  listTime = 0;
  beforeMount = undefined;
  reply = "empty";
  setProjectionSceneActive(true);
  setDiagnosticsEnabled(true);
  loadEnhancementIdentity();
  seedRecognizedCarriers({ [SAMSUNG]: "JD", [PAGE]: "JD" }, NOW);
  const order = parseAccountSyncResponse("interface5", list())[0];
  const row = parcelToShipment({ ...order, enhancedMode: true }, [PHONE], NOW)!;
  saveState({ ...emptyState(), shipments: [row], bindings: [{ source: "interface5", phone: PHONE,
    boundAtMs: NOW - 86400000, enhancedMode: true, enhancedAtMs: NOW - 1000 }], feedSlotRebuiltAtMs: NOW - 86400000 }, NOW);
  saveOrderProjectionReferences([{ ownerId: row.identity.id, source: "interface5", url: URL_JD }], NOW);
  saveGatewayToken("Synthetic-Test01");
  return row.identity.id;
}
const owner = () => loadState().shipments.find(row => row.identity.sourceId === ORDER)!;
const detail = (id: string, trigger: "detail_open" | "detail_pull" | "identity_projection") =>
  runShipmentRefreshForTesting(id, { isCurrent: () => true, deadlineAtMs: clock + 30000 },
    { trigger, forceManualRefresh: trigger === "detail_pull" }, {
      refreshWebTimeline: async () => null, refreshCainiaoH5: async () => null,
      refreshAccountParcel: async () => null, queryManualForSource: async () => ({ shipment: null, pending: null, routeUrl: "" }),
    });
const background = () => refreshAllShipments("interface5", { backgroundHostSafe: true, widgetTimeline: true, budgetMs: 7000 });
seed();
await background();
assert.deepEqual(calls, ["Samsung"], "background never opens the page");
await refreshAllShipments();
assert.deepEqual(calls, ["Samsung", "Samsung", "H5"], "one foreground batch precedes the union page");
assert.equal(owner().identity.projectedWaybill, PAGE);
await refreshAllShipments();
assert.deepEqual(calls, ["Samsung", "Samsung", "H5"], "a retained number skips both acquisition paths");

for (const trigger of ["detail_open", "detail_pull", "identity_projection"] as const) {
  const id = seed();
  reply = "number";
  await detail(id, trigger);
  assert.deepEqual(calls, ["Samsung"], trigger);
  assert.equal(owner().identity.projectedWaybill, SAMSUNG, trigger);
  const second = seed();
  await detail(second, trigger);
  assert.deepEqual(calls, ["Samsung", "H5"], trigger);
  assert.equal(owner().identity.projectedWaybill, PAGE, trigger);
}

for (const code of [101, 111, 0]) {
  await detail(seed(code), "detail_open");
  assert.deepEqual(calls, [], "ineligible raw states cannot use either provider");
}
for (const status of ["mismatch", "ambiguous", "denied", "malformed"] as const) {
  const id = seed();
  reply = status;
  await detail(id, "detail_pull");
  assert.deepEqual(calls, ["Samsung"], status);
  assert.ok(!owner().identity.projectedWaybill);
}
for (const status of ["offline", "network"] as const) {
  const id = seed();
  reply = status;
  await detail(id, "detail_pull");
  assert.deepEqual(calls, ["Samsung", "H5"], status);
  assert.equal(owner().identity.projectedWaybill, PAGE);
}
const id = seed();
beforeMount = () => {
  const state = loadState();
  saveState({ ...state, bindings: [{ ...state.bindings[0], enhancedAtMs: NOW }] }, NOW);
};
await detail(id, "detail_open");
assert.deepEqual(calls, ["Samsung"], "a new subscription cannot inherit permission to open a page");
assert.ok(!owner().identity.orderProjectionRetry);

seed();
listTime = 3000;
reply = "number";
await background();
assert.deepEqual(calls, ["Samsung"], "an eligible JD order uses the remaining widget time");
assert.equal(owner().identity.projectedWaybill, SAMSUNG);
seed();
listTime = 4500;
await background();
assert.deepEqual(calls, [], "insufficient widget budget cannot open H5");
assert.ok(readDiagnostics().some(e => e.event === "account.enhanced.skipped" && e.details.result === "budget_exhausted"));
listTime = 0;
reply = "number";
await refreshAllShipments();
assert.deepEqual(calls, ["Samsung"]);
assert.equal(owner().identity.projectedWaybill, SAMSUNG);

seed();
omitted = true;
await refreshAllShipments();
assert.deepEqual(calls, ["Samsung", "H5"], "a retained order uses its saved reference without a new list observation");
assert.equal(owner().identity.projectedWaybill, PAGE);
for (const status of [503, 408]) {
  seed();
  listStatus = status;
  reply = "number";
  const summary = await background();
  assert.deepEqual(calls, ["Samsung"]);
  assert.equal(owner().identity.projectedWaybill, SAMSUNG);
  assert.ok(!summary.accountListUpdated, "an independent enhancement must not mark Xiaomi successful");
  calls.length = 0;
  await background();
  assert.deepEqual(calls, [], "a known number is never reacquired on failure");
}
seed();
listStatus = 503;
await refreshAllShipments();
assert.deepEqual(calls, ["Samsung", "H5"]);
assert.equal(owner().identity.projectedWaybill, PAGE);
for (const status of [401, 403, 400]) {
  seed();
  listStatus = status;
  await background().catch(error => { assert.equal(error.status, status); });
  assert.deepEqual(calls, []);
}
const widget = readFileSync(new URL("../widget.tsx", import.meta.url), "utf8");
const run = stripTypeScriptTypes(widget.slice(widget.indexOf("async function run()"), widget.lastIndexOf("void run();")));
async function timeline(family: string, refresh = refreshAllShipments) {
  let displayed: string | undefined;
  const unrelated: string[] = [];
  await runInNewContext(run + "\nrun();", {
    ...backgroundHost, ...storage, ...accountSync, ...runtime, ...telemetry, ...refreshState, ...log,
    Date, refreshAllShipments: refresh, buildWidgetSnapshot, writeRuntimeCapabilities() {},
    refreshDueWatchShipments: async () => { unrelated.push("watch"); },
    synchronizeMeals: async () => { unrelated.push("meals"); },
    synchronizeParcelCloudRecords: async () => { unrelated.push("cloud"); },
    widgetContent(state: ReturnType<typeof loadState> | undefined, prepared?: ReturnType<typeof buildWidgetSnapshot>) {
      displayed = (state ? buildWidgetSnapshot(state.shipments, clock) : prepared)?.rows[0]?.waybillSuffix;
    },
    Widget: { family, present() {} },
  });
  return { displayed, unrelated };
}

for (const miss of ["empty", "offline", "ambiguous", "mismatch", "malformed", "expired-budget"] as const) {
  seed();
  setProjectionSceneActive(false);
  setDiagnosticsEnabled(false);
  if (miss === "expired-budget") {
    listTime = 3000;
    reply = "number";
    beforeSamsungReply = () => { clock += 1500; };
  }
  else reply = miss;
  const first = await timeline("systemMedium");
  assert.equal(first.displayed, ORDER.slice(-4));
  assert.equal(listCalls, 1);
  assert.deepEqual(calls, ["Samsung"]);
  beforeSamsungReply = undefined;
  const lastFull = refreshState.lastNetworkRefreshSuccessAtMs();
  assert.ok(lastFull);
  clock += 2000;
  if (miss === "empty") {
    const unresolved = await timeline("systemSmall");
    assert.deepEqual(calls, ["Samsung", "Samsung"]);
    assert.equal(unresolved.displayed, ORDER.slice(-4));
    assert.equal(refreshState.lastNetworkRefreshSuccessAtMs(), lastFull);
    clock += 2000;
  }
  calls.length = 0;
  reply = "number";
  const retry = await timeline("systemSmall");
  assert.deepEqual(calls, ["Samsung"], miss + " must not suppress the next widget lookup");
  assert.equal(retry.displayed, SAMSUNG.slice(-4));
  assert.equal(owner().identity.projectedWaybill, SAMSUNG);
  assert.equal(listCalls, 1);
  assert.deepEqual(retry.unrelated, []);
  assert.equal(refreshState.lastNetworkRefreshSuccessAtMs(), lastFull);
  clock += 2000;
  await timeline("systemMedium");
  assert.deepEqual(calls, ["Samsung"], "resolved orders use the recent snapshot");
  assert.equal(listCalls, 1);
}

seed();
listTime = 4500;
await timeline("systemMedium");
assert.equal(refreshState.lastNetworkRefreshSuccessAtMs(), 0);
clock += 46000;
listTime = 1000;
reply = "number";
await timeline("systemSmall");
assert.equal(listCalls, 2, "a timed-out Xiaomi list retries through its existing failure policy");
assert.deepEqual(calls, ["Samsung"]);
assert.equal(owner().identity.projectedWaybill, SAMSUNG);

seed();
await timeline("systemMedium");
clock += 59000;
let interrupted = false;
await timeline("systemSmall", async () => { interrupted = true; throw new Error("interrupted retry"); });
assert.ok(interrupted);
assert.equal(refreshState.lastWidgetNetworkFailure().failedAtMs, 0, "a retry failure must not back off the next list");
clock += 2000;
reply = "number";
await timeline("systemMedium");
assert.equal(listCalls, 2);
assert.equal(owner().identity.projectedWaybill, SAMSUNG);

for (const scenario of ["disabled", "deleted", "rebound"] as const) {
  const remove = scenario === "deleted";
  seed();
  await timeline("systemSmall");
  clock += 2000;
  reply = "number";
  const invalidate = () => {
    const state = loadState();
    const bindings = scenario === "rebound" ? state.bindings.map(b => ({ ...b, boundAtMs: clock })) : [];
    saveState(remove ? { ...state, shipments: [] } : { ...state, bindings }, clock);
  };
  if (scenario !== "disabled") beforeSamsungReply = invalidate;
  else invalidate();
  await timeline("systemMedium");
  assert.equal(listCalls, 1);
  assert.deepEqual(calls, scenario === "disabled" ? ["Samsung"] : ["Samsung", "Samsung"]);
  assert.ok(remove ? !owner() : !owner().identity.projectedWaybill);
}
console.log("Enhanced JD waybill foreground and background tests passed");

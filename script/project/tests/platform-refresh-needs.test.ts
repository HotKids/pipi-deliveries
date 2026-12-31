import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { platformShipment } from "./platform-refresh-fixture";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import type { Shipment } from "../models";
import { memory, NOW } from "./state-storage-mock";
import { notePlatformSync, platformSession, savePlatformLogin } from "../services/platform-accounts";
import { refreshPlatformParcels } from "../services/platform-parcel-sync";
import { registerProjectionViewportHost } from "../services/projection-viewport";
import { emptyState, loadState, saveState } from "../services/storage";

const bill = "YT000000000813";
const order = "98800000000813";
const cookie = { name: "cookie2", domain: ".taobao.com", path: "/", value: "synthetic",
  isSecure: true, isHTTPOnly: true, isSessionOnly: false };
const cookies = ["pt_key", "pt_pin"].map(name => ({ ...cookie, name, domain: ".jd.com" }));

function fixture(t: test.TestContext, provider = "jingdong") {
  memory.clear();
  let now = NOW;
  t.mock.method(UUID, "string", randomUUID);
  t.mock.method(Date, "now", () => now);
  const original = { WebViewController: globalThis.WebViewController, Crypto: globalThis.Crypto };
  const rows: Shipment[] = [{
    ...platformShipment(NOW, provider),
    platformFields: { waybill: bill, waybillGeneration: 0, cloudProductName: "Remote title",
      estimate: { source: "jingdong", capturedAtMs: NOW, text: "预计明天送达" } },
    updatedAtMs: NOW,
  }];
  const save = () => saveState({ ...emptyState(), shipments: rows }, now);
  const data = { lists: 0, details: [] as string[], fail: false, promised: "", list: [{ orderId: order }] };
  Object.assign(globalThis, { Crypto: { ...original.Crypto,
    md5: (s: string) => ({ toHexString: () => createHash("md5").update(s).digest("hex") }) },
    WebViewController: class {
      detail = false;
      async setCookie() {}
      async getAllCookies() { return cookies; }
      async addUserScript() { return "fixture"; }
      async loadURL(address: string) {
        this.detail = address.includes("deal_wuliu");
        if (this.detail) data.details.push(new URL(address).searchParams.get("dealId")!);
        else data.lists++;
        return true;
      }
      async evaluateJavaScript(script: string) {
        if (script.startsWith("window.__pipiDeliveriesPreviousJDPage = true")) return true;
        if (!this.detail) return { orders: data.list };
        now += 1300;
        return data.fail ? { state: "unavailable" } :
          { state: "ok", waybill: bill, title: "Local title", forecast: data.promised };
      }
      dispose() {}
    },
  });
  registerProjectionViewportHost({ mount: async () => true, unmount() {} });
  t.after(() => { registerProjectionViewportHost(null); Object.assign(globalThis, original); memory.clear(); });
  return { rows, save, data, advance: (ms: number) => { now += ms; } };
}

function login() {
  savePlatformLogin("jingdong", "", { kind: "web", cookies }, "fixture", "Example");
}
const jd = (mode: "observe" | "pull" | "manual" = "pull") => refreshPlatformParcels(() => {}, mode, "jingdong");

test("a complete list or an empty one never starts JD on observation, pull or scheduled refresh", async t => {
  const { data, rows, save, advance } = fixture(t);
  login();
  save();
  await jd("observe");
  await jd();
  advance(4 * 3_600_000);
  await refreshPlatformParcels(() => {}, "observe", "jingdong", undefined,
    { signal: new AbortController().signal, isCurrent: () => true, deadlineAtMs: Date.now() + 30_000 });
  rows.length = 0;
  save();
  await jd();
  assert.equal(data.lists, 0);
  await jd("manual");
  assert.equal(data.lists, 1);
});

test("JD retries failures, counts verified empty rounds once, rests one then four hours and accepts manual updates", async t => {
  const { data, rows, save, advance } = fixture(t);
  login();
  rows[0].platformFields = { waybill: bill, waybillGeneration: 0, title: { source: "jingdong", text: "Local" } };
  save();
  data.fail = true;
  await jd();
  data.fail = false;
  advance(5_000);
  await jd();
  assert.equal(data.details.length, 2, "a transient failure must not spend a successful attempt");
  advance(5_000);
  await jd();
  assert.equal(data.details.length, 3);
  advance(3_599_999);
  await jd();
  assert.equal(data.lists, 3);
  advance(1);
  await jd();
  assert.equal(data.details.length, 4);
  advance(3_600_000);
  await jd();
  assert.equal(data.lists, 4);
  data.promised = "预计明天送达";
  await jd("manual");
  assert.equal(data.details.length, 5);
  assert.match(loadState().shipments[0].platformFields?.estimate?.text ?? "", /明天/);
});

test("an ETA rest does not hide a missing product, a valid result or a change of status", async t => {
  const { data, rows, save, advance } = fixture(t);
  login();
  rows[0].platformFields = { waybill: bill, waybillGeneration: 0, title: { source: "jingdong", text: "Local" } };
  save();
  await jd();
  advance(5_000);
  await jd();
  rows[0].timeline = { ...rows[0].timeline, semantic: "DELIVERY" };
  save();
  advance(5_000);
  await jd();
  advance(5_000);
  await jd();
  assert.equal(data.details.length, 4);
  rows[0].platformFields = { waybill: bill, waybillGeneration: 0 };
  save();
  data.promised = "预计今天17:22前送达";
  await jd();
  const updated = loadState().shipments[0].platformFields!;
  assert.equal(updated.title?.text, "Local title");
  assert.match(updated.estimate?.text ?? "", /17:22/);
});

test("a missing JD promise cannot start unrelated details", async t => {
  const { data, rows, save } = fixture(t);
  login();
  rows[0].platformFields = { ...rows[0].platformFields!, estimate: undefined };
  save();
  data.list.push({ orderId: "98800000000814", ...{ state: "待收货" } });
  await jd();
  assert.deepEqual(data.details, [order]);
});

test("only a missing Cainiao image uses the asynchronous goods route without a recipient or station request", async t => {
  const { rows, save } = fixture(t, "taobao");
  savePlatformLogin("cainiao", "", { kind: "web", cookies: [cookie] }, "fixture-cn", "Example");
  const session = platformSession("cainiao")!;
  notePlatformSync("cainiao", session.generation, NOW);
  rows[0].timeline = { ...rows[0].timeline, semantic: "COMPLETED" };
  save();
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string) => {
    calls.push(new URL(input).searchParams.get("api")!.split(".").at(-1)!);
    return Response.json({ ret: ["SUCCESS"], data: { result: [
      { mailNo: bill, packageItems: [{ itemPic: "https://img.alicdn.com/fixture.jpg" }] },
    ] } });
  });
  const pull = () => refreshPlatformParcels(() => {}, "pull", "cainiao");
  await pull();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ["queryalltrace"]);
  assert.ok(loadState().shipments[0].platformFields?.cainiaoImage);
  await pull();
  assert.deepEqual(calls, ["queryalltrace"]);
});

function cainiaoList(t: test.TestContext, item: Record<string, unknown>) {
  const state = fixture(t, "taobao");
  savePlatformLogin("cainiao", "", { kind: "web", cookies: [cookie] }, "fixture-cn", "Example");
  notePlatformSync("cainiao", platformSession("cainiao")!.generation, NOW);
  const row = state.rows[0];
  row.identity = { ...row.identity, productImageURL: "https://img.alicdn.com/fixture.jpg" };
  row.platformFields = undefined;
  let count = 0;
  t.mock.method(globalThis, "fetch", async () => {
    count++;
    return Response.json({ ret: ["SUCCESS"], data: { packages: [{ mailNo: bill, ...item }] } });
  });
  return { ...state, row, count: () => count, pull: () => refreshPlatformParcels(() => {}, "pull", "cainiao") };
}

test("signed Cainiao parcels still receive the product name without the old code or promise", async t => {
  const { row, save, pull, count } = cainiaoList(t, {
    status: "SIGNED", packageItem: [{ itemTitle: "Synthetic product" }],
    packageStation: { showPickupCode: "A1234" }, packageDyn: { arriveTime: "预计明天送达" },
  });
  row.timeline = { ...row.timeline, semantic: "COMPLETED" };
  save();
  await pull();
  const saved = loadState().shipments[0];
  assert.equal(saved.platformFields?.title?.text, "Synthetic product");
  assert.equal(saved.platformFields?.estimate, undefined);
  assert.equal(saved.pickup, undefined);
  await pull();
  assert.equal(count(), 1);
});

test("Cainiao reads independent estimates and never infers them from a tracking event", async t => {
  const item: Record<string, unknown> = { status: "TRANSIT", packageItem: [{ itemTitle: "Synthetic product" }],
    packageDyn: JSON.stringify({ latestTrace: "预计明天送达" }), lastTrack: "预计明天送达" };
  const { save, pull, count, advance } = cainiaoList(t, item);
  save();
  await pull();
  assert.equal(loadState().shipments[0].platformFields?.estimate, undefined);
  advance(1000);
  await pull();
  advance(1000);
  await pull();
  assert.equal(count(), 2);
  advance(3_600_000);
  item.packageDyn = JSON.stringify({ latestTrace: "预计明天送达", arrive_time: "预计后天送达" });
  await pull();
  assert.match(loadState().shipments[0].platformFields?.estimate?.text ?? "", /后天/);
  await pull();
  assert.equal(count(), 3);
});

test("a PDD station lookup requires pickup or explicit station dispatch, never routine transit or delivery", async t => {
  const { rows, save } = fixture(t, "other");
  savePlatformLogin("pinduoduo", "", { kind: "web", cookies: [{ ...cookie,
    name: "PDDAccessToken", domain: ".pinduoduo.com" }] }, "fixture-pdd", "Example");
  notePlatformSync("pinduoduo", platformSession("pinduoduo")!.generation, NOW, { discovery: true });
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string) => {
    calls.push(new URL(input).pathname);
    return Response.json({ result: { combine_list: [{ company_name: "Test station",
      combine_track_list: [{ tracking_number: bill, pick_code: "A1234" }] }] } });
  });
  const pull = () => refreshPlatformParcels(() => {}, "pull", "pinduoduo");
  save();
  await pull();
  rows[0].timeline = { ...rows[0].timeline, semantic: "DELIVERY" };
  save();
  await pull();
  assert.deepEqual(calls, []);
  rows[0].timeline = { ...rows[0].timeline, structuredStatus: true, normalizedStatus: {
    version: 1, scope: "SHIPMENT", semantic: "DELIVERY", code: "STA_DELIVERING", text: "待上门",
    structured: true, eventAtMs: NOW - 10_000, priority: 1,
  } };
  save();
  await pull();
  assert.deepEqual(calls, ["/api/express_trackbox/station/package"]);
});

test("JD order-card fields persist before a detail read even on a waybill row with a verified order", async t => {
  const { rows, data, save } = fixture(t);
  login();
  rows[0].platformFields = undefined;
  save();
  Object.assign(data.list[0], { title: "Verified card", forecast: "预计明天送达" });
  await jd();
  assert.deepEqual(data.details, []);
  const fields = loadState().shipments[0].platformFields;
  assert.equal(fields?.title?.text, "Verified card");
  assert.equal(fields.estimate?.text, "预计明天送达");
  await jd();
  assert.equal(data.lists, 1);
});

test("JD shared-order cards do not copy one package's information onto a split sibling", async t => {
  const { rows, data, save } = fixture(t);
  login();
  rows[0].platformFields = undefined;
  rows.push(platformShipment(NOW, "jingdong", "YT000000000814"));
  save();
  Object.assign(data.list[0], { title: "Unverified card", forecast: "预计明天送达" });
  await jd();
  for (const row of loadState().shipments) {
    assert.notEqual(row.platformFields?.title?.text, "Unverified card");
    if (row.timeline.waybill !== bill) assert.equal(row.platformFields?.title, undefined);
    assert.equal(row.platformFields?.estimate, undefined);
  }
});

test("a recipient-only observation marks a newly seen Cainiao shipment once even if the provider lacks a field", async t => {
  const { row, count, save, advance } = cainiaoList(t, { status: "TRANSIT" });
  row.identity = { ...row.identity, createdAtMs: NOW + 1 };
  advance(1000);
  const observe = () => refreshPlatformParcels(() => {}, "observe", "cainiao");
  save();
  await observe();
  assert.equal(count(), 1);
  await observe();
  assert.equal(count(), 1);
});

test("the verified JD receiving name counts for list pulls while manual sync can still improve it", async t => {
  const { cachedJdReceivingTitle, refreshJdEnhancement } = await import("../services/jd-express-enhancement");
  const { rows, data, save } = fixture(t);
  login();
  rows[0].identity = { ...rows[0].identity, courierCode: "JD" };
  rows[0].timeline = { ...rows[0].timeline, courierCode: "JD" };
  rows[0].platformFields = { ...rows[0].platformFields!, cloudProductName: undefined };
  save();
  t.mock.method(globalThis, "fetch", async (url: string) => url.endsWith("/searchOrderNew")
    ? Response.json({ packageReceiveData: { orderInfos: [
      { baseOrderInfo: { customOrderNo: bill }, goodsInfos: [{ goodsName: "Receiving name" }] },
    ] } }) : Response.json({ data: {} }));
  await refreshJdEnhancement(rows[0], undefined, true);
  assert.equal(cachedJdReceivingTitle(rows[0]), "Receiving name");
  await jd();
  assert.equal(data.lists, 0);
  await jd("manual");
  assert.equal(loadState().shipments[0].platformFields?.title?.text, "Local title");
});

test("PDD mismatched shipment references cannot spend an estimate attempt", async t => {
  const { rows, data, save, advance } = fixture(t, "pinduoduo");
  savePlatformLogin("pinduoduo", "", { kind: "web", cookies: [{ ...cookie,
    name: "PDDAccessToken", domain: ".pinduoduo.com" }] }, "fixture-pdd", "Example");
  const session = platformSession("pinduoduo")!;
  notePlatformSync("pinduoduo", session.generation, NOW, { discovery: true });
  const row = rows[0];
  row.pddImport = { ownerKey: session.ownerKey, orderId: order, shippingId: "23456" };
  row.identity = { ...row.identity, productImageURL: "https://img.pddpic.com/fixture.jpg" };
  row.platformFields = { ...row.platformFields!, estimate: undefined };
  Object.assign(data.list[0], { shippingId: "23459", waybill: bill, shippedAt: String(NOW - 10_000) });
  t.mock.method(globalThis, "fetch", async () => Response.json({}, { status: 503 }));
  save();
  const pull = () => refreshPlatformParcels(() => {}, "pull", "pinduoduo");
  for (let i = 0; i < 2; i++) {
    assert.equal((await pull()).succeeded, 1);
    advance(5_000);
  }
  Object.assign(data.list[0], { shippingId: "23456", forecast: "预计明天送达" });
  await pull();
  assert.equal(data.lists, 3);
  assert.equal(loadState().shipments[0].platformFields?.estimate?.text, "预计明天送达");
});

test("Cainiao recipient pull saves the first image before scheduling goods and fills missing fields", async t => {
  const first = "https://img.alicdn.com/recipient.jpg";
  const item = { packageItem: [{ itemPic: first }], feature: { recommendPackageTitle: "Synthetic product" },
    packageDyn: { packageDynInfo: { expectTimeDesc: "预计明天送达" } } };
  const { row, save, pull, count } = cainiaoList(t, item);
  row.identity = { ...row.identity, productImageURL: undefined };
  save();
  await pull();
  await new Promise(resolve => setImmediate(resolve));
  const fields = loadState().shipments[0].platformFields;
  assert.equal(fields?.cainiaoImage?.url, first);
  assert.equal(fields?.title?.text, "Synthetic product");
  assert.match(fields?.estimate?.text ?? "", /明天/);
  await pull();
  assert.equal(count(), 1);
  item.packageItem[0].itemPic = "https://img.alicdn.com/later.jpg";
  await refreshPlatformParcels(() => {}, "manual", "cainiao");
  assert.equal(loadState().shipments[0].platformFields?.cainiaoImage?.url, first);
});

test("Cainiao recipient pull accepts a signed image alone without reviving pickup or delivery promises", async t => {
  const url = "https://img.alicdn.com/signed.jpg";
  const { row, save, pull } = cainiaoList(t, {
    status: "SIGNED", feature: { recommendPackagePic: url }, expectTimeDesc: "预计明天送达",
    packageStation: { showPickupCode: "A1234" },
  });
  row.identity = { ...row.identity, productImageURL: undefined };
  row.timeline = { ...row.timeline, semantic: "COMPLETED" };
  save();
  await pull();
  const current = loadState().shipments[0];
  assert.equal(current.platformFields?.cainiaoImage?.url, url);
  assert.equal(current.platformFields?.estimate, undefined);
  assert.equal(current.pickup, undefined);
});

test("Cainiao carrier conflicts do not count as successful reads missing an estimate", async t => {
  const item: Record<string, unknown> = { cpCode: "SF" };
  const { row, save, pull, advance, count } = cainiaoList(t, item);
  row.platformFields = { waybill: bill, waybillGeneration: 0, title: { text: "Item", source: "cainiao" } };
  save();
  await pull();
  advance(10_000);
  await pull();
  advance(10_000);
  Object.assign(item, { cpCode: "YTO", expectTimeDesc: "预计明天送达" });
  await pull();
  assert.equal(count(), 3);
  assert.equal(loadState().shipments[0].platformFields?.estimate?.text, item.expectTimeDesc);
});

test("Cainiao pulls promote an item name and preserve it when a later estimate has only a waybill label", async t => {
  const item: Record<string, unknown> = { feature: { recommendPackageTitle: "Suggestion" } };
  const { save, pull, advance } = cainiaoList(t, item);
  save();
  await pull();
  const fields = () => loadState().shipments[0].platformFields;
  assert.equal(fields()?.title?.text, "Suggestion");
  advance(10_000);
  item.packageItem = [{ itemTitle: "Item" }];
  await pull();
  assert.equal(fields()?.title?.text, "Item");
  advance(3_600_000);
  delete item.packageItem;
  Object.assign(item, { feature: { waybillItemName: "Waybill" }, expectTimeDesc: "预计明天送达" });
  await pull();
  assert.equal(fields()?.estimate?.text, item.expectTimeDesc);
  assert.equal(fields()?.title?.text, "Item");
});

for (const feed of ["recipient", "station"] as const) for (const semantic of ["DELIVERY", "WAITING_PICKUP"] as const) {
  test(`Cainiao ${feed} for ${semantic} fills the PDD pickup location and the other parcel's code without changing progress`, async t => {
    const { needsPlatformPickup } = await import("../services/platform-refresh-needs");
    const { activePickupCards, parcelPickupSubtitle, shipmentForPickupTarget, visibleShipmentPickup } = await import("../services/parcel-pickup");
    const { stationDelivery } = await import("../services/shipment-policy/status");
    const { shipmentPresentationStatus } = await import("../services/status");
    const page = readFileSync(new URL("../pages/PickupPage.tsx", import.meta.url), "utf8");
    const display = /const handleComplete = [^;]+;([\s\S]*?)return \(\s*<PickupTabCard\s+data=\{([^\n]+)\}/.exec(page);
    assert.ok(display);
    const cardData = new Function("card", "shipment", "stationDelivery", "visibleShipmentPickup",
      "shipmentPresentationStatus", display[1] + "return " + display[2]);
    const { readParcelCloudState, reconcileParcelCloudRecordsWithLocal } = await import("../services/parcel-cloud-sync");
    const { sessionFromParcelResponse } = await import("../services/parcel-cloud-pull-request");
    const { rows, save } = fixture(t, "pinduoduo");
    savePlatformLogin("cainiao", "", { kind: "web", cookies: [cookie] }, "fixture-cn", "Example");
    notePlatformSync("cainiao", platformSession("cainiao")!.generation, NOW);
    const existing = rows[0];
    const otherBill = "YT000000000814";
    const other = platformShipment(NOW, "other", otherBill);
    rows.push(other);
    const station = "示例驿站";
    const firstCode = "4-5-6000", secondCode = "4-5-6001";
    const recordId = randomUUID();
    existing.identity = { ...existing.identity, manuallyAdded: true };
    existing.pddImport = { ownerKey: "fixture-pdd", orderId: order, shippingId: "23456" };
    existing.note = "Desk";
    existing.pickup = { code: firstCode, capturedAtMs: NOW - 9_000, waybill: bill,
      waybillGeneration: 0, platform: "pinduoduo", cloudRecordId: recordId };
    for (const row of rows) {
      row.timeline = { ...row.timeline, semantic, structuredStatus: true, normalizedStatus: {
        version: 1, scope: "SHIPMENT", semantic, code: semantic === "DELIVERY" ? "STA_DELIVERING" : "WAIT_PICKUP",
        text: semantic === "DELIVERY" ? "待上门" : "待取件", structured: true, eventAtMs: NOW - 10_000, priority: semantic === "DELIVERY" ? 1 : 0,
      } };
    }
    save();
    const before = loadState();
    const calls: string[] = [];
    t.mock.method(globalThis, "fetch", async (input: string) => {
      const api = new URL(input).searchParams.get("api") || "";
      const response = (data: unknown) => Response.json({ ret: ["SUCCESS"], data });
      if (api.endsWith("queryPdsPackageDataList")) {
        calls.push("recipient");
        return response({ packages: feed === "recipient" ? [
          { mailNo: bill, status: "STA_DELIVERING", packageStation: { pointName: station } },
          { mailNo: otherBill, statusDesc: "待上门派送", packageStation: { pointName: station, showPickupCode: secondCode } },
        ] : [] });
      }
      if (api.endsWith("queryMultiStationPackages")) {
        calls.push("station");
        return response({ allPkgSize: feed === "station" ? 2 : 0, stationPackageAssembleList: feed === "station" ? [{
          stationMessage: { stationName: station }, packageList: [
            { waybillNo: otherBill, pickupCode: secondCode, statusDesc: "待上门派送" },
            { waybillNo: bill, pickupCode: firstCode, status: "STA_DELIVERING" },
          ],
        }] : [] });
      }
      return response({ mobile: "" });
    });
    await refreshPlatformParcels(() => {}, "pull", "cainiao");
    assert.deepEqual(calls, ["recipient", "station"]);
    assert.ok(needsPlatformPickup(existing, "cainiao"));
    assert.ok(needsPlatformPickup(other, "cainiao"));
    const state = loadState();
    assert.equal(state.shipments.length, 2);
    assert.equal(state.pickupCodeRecords?.length ?? 0, 0);
    for (const row of state.shipments) {
      const original = before.shipments.find(item => item.identity.id === row.identity.id)!;
      assert.deepEqual(row.timeline, original.timeline);
      assert.equal(row.note, original.note);
      assert.equal(row.pickup?.code, row.timeline.waybill === bill ? firstCode : secondCode);
      assert.equal(row.pickup?.locationName, station);
      const card = activePickupCards([row])[0]!;
      const owner = shipmentForPickupTarget(state.shipments, card.target);
      const projected = cardData(card, owner, stationDelivery, visibleShipmentPickup, shipmentPresentationStatus);
      assert.equal(projected.title, card.title);
      assert.deepEqual(parcelPickupSubtitle(projected), semantic === "DELIVERY"
        ? { text: "待上门 · " + station, symbol: "motorcycle.fill" }
        : { text: station, symbol: "house.fill" });
      if (row.timeline.waybill === bill) {
        assert.equal(row.pickup?.cloudRecordId, recordId);
        assert.equal(row.pickup?.platform, "pinduoduo");
        assert.equal(row.pickup?.capturedAtMs, existing.pickup.capturedAtMs);
      }
    }
    const session = sessionFromParcelResponse({ ok: true, schemaVersion: 1, enabled: true, ownerId: "a".repeat(64),
      endpointId: "scripting-parcel:" + "b".repeat(64), generation: 1, epoch: randomUUID(), nextSequence: 1,
      recordDetailsV2Supported: true, mode: "delta", reset: false, cursor: 12, hasMore: false });
    const remote = { [recordId]: { recordId, type: "parcel_pickup", lifecycle: "active", historyAt: 0,
      revision: 1, editedAt: NOW - 8_000, changedAt: NOW - 8_000, deleted: false,
      payload: { waybill: bill, code: firstCode, capturedAt: NOW - 9_000, note: existing.note, brandId: "duoduo" } } };
    memory.set("file:/group/pipi-deliveries/parcel-cloud-sync-v1.json", JSON.stringify({ version: 1, scopes: {
      fixture: { schemaVersion: 1, session, cursor: 12, remote, synced: {}, edits: {}, recordDetailsV2Snapshot: true },
    } }));
    reconcileParcelCloudRecordsWithLocal("fixture", NOW);
    const edits = Object.values(readParcelCloudState("fixture").edits).filter(edit => edit.type === "parcel_pickup");
    assert.equal(edits.length, 2);
    assert.equal(edits.find(edit => edit.recordId === recordId)?.payload?.code, firstCode);
    assert.equal(edits.find(edit => edit.payload?.waybill === otherBill)?.payload?.code, secondCode);
    assert.ok(edits.every(edit => edit.payload?.location === station));
  });
}

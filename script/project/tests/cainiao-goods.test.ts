import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { memory } from "./state-storage-mock";
import type { Shipment } from "../models";
import { notePlatformSync, platformSession, savePlatformLogin } from "../services/platform-accounts";
import { cainiaoAllTraceDetails, cainiaoParcelDetails, cainiaoRecipientParcels, cainiaoStationArrivals } from "../services/platform-parcel-data";
import { displayedPlatformFields, enrichPlatformParcel } from "../services/platform-parcel-merge";
import { refreshParcelDetailFields } from "../services/parcel-detail-fields";
import { emptyState, loadState, saveState, savePlatformParcelData, visibleShipments } from "../services/storage";
import { fillCainiaoGoods, goodsQueue } from "../services/cainiao-goods";
import { presentCainiaoVerification } from "../services/platform-wire";
import { cainiaoVerificationUrl, refreshPlatformParcels } from "../services/platform-parcel-sync";
import { enqueueParcelMetadata } from "../services/parcel-cloud-metadata";

const bill = "YT000000008123";
const first = "https://img.alicdn.com/first.jpg";
const later = "https://img.alicdn.com/later.jpg";
function parcel(waybill = bill, semantic: Shipment["timeline"]["semantic"] = "WAITING_PICKUP"): Shipment {
  const now = Date.now();
  return {
    identity: { id: "fixture-" + waybill, bindingSource: null, sourceOwner: "manual", sourceId: waybill,
      phoneTail: "", courierCode: "YTO", companyName: "YTO", manuallyAdded: true, sourceProvider: "cainiao",
      createdAtMs: now - 20000 },
    timeline: { provider: "picker", waybill, courierCode: "YTO", companyName: "YTO", semantic,
      statusEventAtMs: now - 10000, latestTimeText: "2026-12-26 10:00", latestDetail: "Synthetic",
      tracks: [{ timeMs: now - 10000, timeText: "2026-12-26 10:00", detail: "Synthetic", statusCode: "", raw: {} }],
      successAtMs: now - 10000 },
    updatedAtMs: now - 10000,
  };
}
const cookie = { name: "cookie2", domain: ".taobao.com", path: "/", isHTTPOnly: true, isSecure: true,
  isSessionOnly: false, value: "synthetic" };
function setup(t: test.TestContext, existing = false) {
  memory.clear();
  t.mock.method(UUID, "string", randomUUID);
  const previousCrypto = globalThis.Crypto;
  Object.assign(globalThis, { Crypto: { ...previousCrypto,
    md5: (s: string) => ({ toHexString: () => createHash("md5").update(s).digest("hex") }) } });
  t.after(() => { Object.assign(globalThis, { Crypto: previousCrypto }); memory.clear(); });
  savePlatformLogin("cainiao", "", { kind: "web", cookies: [cookie, { ...cookie, name: "unb", value: "fixture" }] }, "fixture", "Example");
  const session = platformSession("cainiao")!;
  const row = parcel();
  saveState({ ...emptyState(), shipments: [existing ? { ...row, platformFields: { waybill: bill, waybillGeneration: 0,
    cainiaoImage: { generation: session.generation, url: first } } } : row] }, Date.now());
  return session;
}
const response = (result: unknown) => new Response(JSON.stringify({ ret: ["SUCCESS"], data: { result } }));
const open = () => refreshParcelDetailFields(visibleShipments(loadState())[0], () => true, loadState, undefined, true);

test("an evicted thumbnail never invalidates the first verified Cainiao URL", async t => {
  setup(t, true);
  const fetch = t.mock.method(globalThis, "fetch", async () => response([{ mailNo: bill, packageItems: [{ itemPic: later }] }]));
  await open();
  assert.equal(loadState().shipments[0].platformFields?.cainiaoImage?.url, first);
  assert.equal(fetch.mock.callCount(), 1);
  fetch.mock.mockImplementation(async () => response([{ mailNo: bill, goodsList: [{ itemPic: later }] }]));
  await open();
  assert.equal(loadState().shipments[0].platformFields?.cainiaoImage?.url, first);
});

test("all-trace uses the last non-empty title and its image for this waybill", () => {
  const result = cainiaoAllTraceDetails({ result: [{ mailNo: bill, packageItems: [
    { goodsName: "A", itemPic: first }, { goodsName: "B", itemPic: later }, { goodsName: " " },
  ] }, { mailNo: "OTHER000000", packageItems: [{ goodsName: "Other" }] }] }, bill);
  assert.equal(result?.title, "B");
  assert.equal(result?.productImageURL, later);
});

test("transport failure alone can take the carrier lookup and all-trace route", async t => {
  setup(t);
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string) => {
    const url = new URL(input);
    const api = url.searchParams.get("api")!;
    calls.push(api);
    if (api.endsWith("mailNo.get")) throw Error("offline");
    if (api.endsWith("queryCpByMailNo")) return response([{ tpCode: "YTO" }]);
    const body = JSON.parse(url.searchParams.get("data")!);
    return response([{ mailNo: body.mailNo, packageItems: [{ itemPic: body.cpCode === "YTO" ? first : later }] }]);
  });
  await open();
  assert.equal(loadState().shipments[0].platformFields?.cainiaoImage?.url, first);
  assert.equal(calls.length, 3);
});

test("detail challenges stay with the originating session and stop auxiliary requests", async t => {
  const session = setup(t);
  const url = "https://sec.taobao.com/synthetic";
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({
    ret: ["RGV587_ERROR"], data: { url },
  })));
  await open();
  assert.equal(cainiaoVerificationUrl(session.generation), url);
  assert.equal(cainiaoVerificationUrl("another"), "");
  assert.equal(fetch.mock.callCount(), 1);
});

test("a missing image is checked once a day, and each reuse has its own clock", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const session = setup(t);
  const fetch = t.mock.method(globalThis, "fetch", async () => response([{ mailNo: bill, packageItems: [] }]));
  await fillCainiaoGoods(session, () => {}, () => true);
  assert.equal(fetch.mock.callCount(), 1);
  const row = visibleShipments(loadState())[0];
  assert.deepEqual(goodsQueue([row], session), []);
  assert.equal(goodsQueue([{ ...row, waybillReuseAtMs: now }], session).length, 1);
  now += 86_400_000;
  fetch.mock.mockImplementation(async () => response([{ mailNo: bill, packageItems: [{ itemPic: first }] }]));
  await fillCainiaoGoods(session, () => {}, () => true);
  assert.equal(fetch.mock.callCount(), 2);
  assert.equal(loadState().shipments[0].platformFields?.cainiaoImage?.url, first);
  now += 86_400_000;
  await fillCainiaoGoods(session, () => {}, () => true);
  assert.equal(fetch.mock.callCount(), 2);
});

test("pickup images go first and a batch covers at most twelve recipients", t => {
  const session = setup(t);
  const rows = Array.from({ length: 14 }, (_, i) => parcel("YT000000102" + i, "TRANSIT"));
  assert.deepEqual(goodsQueue([parcel(bill, "CANCELLED")], session), []);
  const queue = goodsQueue([...rows, parcel(), parcel()], session);
  assert.equal(new Set(queue.map(row => row.timeline.waybill)).size, 12);
  assert.equal(queue.length, 12);
  assert.equal(queue[0].timeline.waybill, bill);
});

test("verification reads back only the challenged account, then resumes its detail", async t => {
  const session = setup(t);
  const address = "https://sec.taobao.com/synthetic";
  let user = "switched", calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    if (!calls++) return new Response(JSON.stringify({ ret: ["USER_VALIDATE"], data: { url: address } }));
    return response([{ mailNo: bill, goodsList: [{ itemPic: first }] }]);
  });
  const prior = globalThis.WebViewController;
  Object.assign(globalThis, { WebViewController: class {
    async setCookie() { return true; }
    async present() {}
    async loadURL(url: string) { assert.equal(url, address); return true; }
    async getAllCookies() { return [cookie, { ...cookie, name: "unb", value: user }]; }
    dismiss() {}
    dispose() {}
  } });
  t.after(() => { globalThis.WebViewController = prior; });
  await open();
  assert.equal(await presentCainiaoVerification(session.generation), false);
  assert.equal(calls, 1);
  user = "fixture";
  assert.equal(await presentCainiaoVerification(session.generation), true);
  assert.equal(cainiaoVerificationUrl(session.generation), "");
  await open();
  assert.equal(loadState().shipments[0].platformFields?.cainiaoImage?.url, first);
});

for (const interruption of ["preparation", "validation"]) {
  test(`leaving identity during Cainiao ${interruption} preserves the challenge for account management`, async t => {
    const { generation } = setup(t);
    const address = "https://sec.taobao.com/synthetic";
    const events: string[] = [];
    let current = true;
    const fetch = t.mock.method(globalThis, "fetch", async () => {
      if (interruption === "validation") current = false;
      return response([]);
    });
    fetch.mock.mockImplementationOnce(async () => Response.json({ ret: ["USER_VALIDATE"], data: { url: address } }));
    await open();
    assert.equal(cainiaoVerificationUrl(generation), address);
    const before = platformSession("cainiao")!.credentials;
    const prior = globalThis.WebViewController;
    Object.assign(globalThis, { WebViewController: class {
      async setCookie() {
        if (interruption === "preparation") current = false;
        return true;
      }
      async present() { events.push("present"); }
      async loadURL(url: string) { events.push("load"); assert.equal(url, address); return true; }
      async getAllCookies() {
        return [{ ...cookie, value: "synthetic-updated" }, { ...cookie, name: "unb", value: "fixture" }];
      }
      dismiss() {}
      dispose() { events.push("dispose"); }
    } });
    t.after(() => { globalThis.WebViewController = prior; });
    const verified = await presentCainiaoVerification(generation, () => current);
    assert.deepEqual(events, interruption === "preparation" ? ["dispose"] : ["present", "load", "dispose"]);
    assert.equal(fetch.mock.callCount(), interruption === "preparation" ? 1 : 2);
    assert.equal(verified, false);
    assert.deepEqual(platformSession("cainiao")!.credentials, before);
    assert.equal(cainiaoVerificationUrl(generation), address);
    assert.equal(await presentCainiaoVerification(generation), true);
    assert.equal(cainiaoVerificationUrl(generation), "");
    assert.notDeepEqual(platformSession("cainiao")!.credentials, before);
  });
}

test("a provider rate limit never triggers a carrier lookup or an all-trace request", async t => {
  setup(t);
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({
    ret: ["FAIL_SYS_TRAFFIC_LIMIT"], data: {},
  })));
  await open();
  await open();
  assert.equal(fetch.mock.callCount(), 1);
});

test("a missing image does not throttle the separate transport fallback for parcel details", async t => {
  const session = setup(t);
  let itemsRequested: boolean | undefined;
  t.mock.method(globalThis, "fetch", async (input: string) => {
    const url = new URL(input);
    const api = url.searchParams.get("api")!;
    if (api.endsWith("mailNo.get")) throw Error("offline");
    if (api.endsWith("queryCpByMailNo")) return response([{ tpCode: "YTO" }]);
    itemsRequested = JSON.parse(url.searchParams.get("data")!).isShowItem;
    return response([{ mailNo: bill, packageItems: [] }]);
  });
  await fillCainiaoGoods(session, () => {}, () => true);
  assert.equal(itemsRequested, true);
  await open();
  assert.equal(itemsRequested, false);
});

test("a partial update cannot drop a verified image or move it to a replacement generation", t => {
  const session = setup(t, true);
  const state = loadState();
  const row = state.shipments[0]!;
  const base = { waybill: bill, waybillGeneration: 0, manualTitle: "Synthetic" };
  const write = (platformFields: Shipment["platformFields"]) => {
    const now = Date.now();
    saveState({ ...loadState(), shipments: [{ ...row, updatedAtMs: now, platformFields }] }, now);
    return loadState().shipments[0]?.platformFields?.cainiaoImage;
  };
  assert.equal(write(base)?.url, first);
  assert.equal(write({ ...base, cainiaoImage: { generation: session.generation, url: later } })?.url, first);
  assert.equal(write({ ...base, cainiaoImage: { generation: "replacement", url: later } })?.url, later);
});

test("an automatic detail read rests only for the current waybill lifecycle", async t => {
  setup(t);
  const calls = t.mock.method(globalThis, "fetch", async () => response([{ mailNo: bill, packageItems: [{ itemPic: first }] }]));
  const read = () => refreshParcelDetailFields(visibleShipments(loadState())[0]!, () => true);
  await read();
  const count = calls.mock.callCount();
  assert.ok(count > 0);
  await read();
  assert.equal(calls.mock.callCount(), count);
  const state = loadState();
  const row = state.shipments[0]!;
  const now = Date.now();
  const replacement = { ...row, waybillReuseAtMs: now, updatedAtMs: now + 1, platformFields: undefined };
  saveState({ ...state, shipments: [replacement] }, now + 1);
  assert.equal(visibleShipments(loadState())[0]?.waybillReuseAtMs, now);
  await read();
  assert.ok(calls.mock.callCount() > count);
});

test("Cainiao keeps the explicit courier phone separate from saved recipient and pickup fields", () => {
  memory.clear();
  const now = Date.now();
  const phone = "13800000000";
  const rows = cainiaoRecipientParcels({ packages: [
    { mailNo: bill, postmanMobile: phone, packageItem: [{ itemTitle: "Synthetic" }] },
    { mailNo: "YT000000008124", mobile: phone },
    { mailNo: "YT000000008125", postmanMobile: "138****0000" },
    { mailNo: "YT000000008126", postmanMobile: phone, status: "STA_DELIVERING" },
  ] }, now);
  assert.deepEqual(rows.map(row => row.courierPhone), [phone, undefined, undefined, phone]);
  const observed = saveState({ ...emptyState(), shipments: [parcel()] }, now);
  const { state } = savePlatformParcelData({ observed, current: () => true, owner: "synthetic", parcels: rows }, now);
  assert.equal(state.shipments[0]!.identity.phoneTail, "");
  assert.ok(!JSON.stringify(state).includes(phone));
});

test("Cainiao recipient images prefer the first valid item then package and waybill images", () => {
  const fields = { recommendPackagePic: later, waybillItemPic: first };
  const rows = cainiaoRecipientParcels({ packages: [
    { mailNo: bill, packageItem: [{ itemPic: "//img.alicdn.com/first.jpg" }, { itemPic: later }], feature: fields },
    { mailNo: bill, status: "STA_DELIVERING", packageItem: [{ item_pic: first }] },
    { mailNo: bill, packageItem: [{ itemPic: "https://example.invalid/x" }], feature: fields },
    { mailNo: bill, feature: { recommend_package_pic: later } },
    { mailNo: bill, feature: { waybillItemPic: first } },
    { mailNo: bill, feature: { waybill_item_pic: first } },
    { mailNo: bill, partnerLogoUrl: first, feature: { recommendPackagePic: [later] } },
  ] }, Date.now());
  assert.deepEqual(rows.map(row => row.productImageURL), [first, first, later, later, first, first, undefined]);
});

test("Cainiao recipient titles keep the last item ahead of composite and recommended names", () => {
  const feature = { recommendPackageTitle: "Recommended", waybillItemName: "Waybill" };
  const rows = cainiaoRecipientParcels({ packages: [
    { mailNo: bill, packageItem: [{ itemTitle: "Original" }, { item_title: "Last" }, { composeImageTitle: "Bundle" }], feature },
    { mailNo: bill, packageItem: [{ itemTitle: " ", composeImageTitle: "Bundle" }], feature },
    { mailNo: bill, feature },
    { mailNo: bill, feature: { recommend_package_title: "Alternate" } },
    { mailNo: bill, feature: { recommendPackageTitle: {}, waybillItemName: "Waybill" } },
    { mailNo: bill, feature: { waybill_item_name: "Alternate" } },
    { mailNo: bill, userRemark: "Personal note", lastLogisticDetail: "Scan" },
  ] }, Date.now());
  assert.deepEqual(rows.map(row => row.title), ["Last", "Bundle", "Recommended", "Alternate", "Waybill", "Alternate", ""]);
});

test("Cainiao recipient promises ignore scans, invalid fields and conflicting independent dates", () => {
  const promised = "预计明天送达";
  const detail = { expectTimeDesc: promised, latestTrace: "预计后天送达" };
  const rows = cainiaoRecipientParcels({ packages: [
    { mailNo: bill, expectTimeDesc: promised },
    { mailNo: bill, expect_time_desc: promised },
    { mailNo: bill, packageDyn: { packageDynInfo: detail } },
    { mailNo: bill, packageDyn: JSON.stringify({ packageDynInfo: detail }) },
    { mailNo: bill, expectTimeDesc: "预计后天送达", packageDyn: { packageDynInfo: detail } },
    { mailNo: bill, expectTimeDesc: [promised], packageDyn: "invalid", lastLogisticDetail: promised },
    { mailNo: bill, packageDyn: { packageDynInfo: { latestTrace: promised } } },
    { mailNo: bill, status: "SIGNED", expectTimeDesc: promised },
  ] }, Date.now());
  assert.deepEqual(rows.map(row => Boolean(row.estimate)), [true, true, true, true, false, false, false, false]);
});

test("Cainiao shows independent pickup-point forecasts verbatim and prefers the Taobao promise", t => {
  const session = setup(t);
  const now = Date.now();
  const pickup = "90%概率明天到代收点";
  const station = "70%概率明天到菜鸟驿站";
  const promised = "预计明天送达";
  const [yt, jt, sto] = cainiaoRecipientParcels({ packages: [
    { mailNo: bill, expectTimeDesc: pickup },
    { mailNo: "JT000000008124", packageDyn: { packageDynInfo: { expectTimeDesc: station } } },
    { mailNo: "ST000000008125", lastLogisticDetail: "【上海市】预计12月31日到达" },
  ] }, now);
  assert.deepEqual([yt.estimate, jt.estimate, sto.estimate], [pickup, station, ""]);
  saveState({ ...loadState(), shipments: [parcel(bill, "TRANSIT")] }, now);
  savePlatformParcelData({ observed: loadState(), owner: session.ownerKey, cainiaoGeneration: session.generation,
    current: () => true, parcels: [yt] }, now);
  const local = loadState().shipments[0];
  assert.equal(displayedPlatformFields(local, now).estimate, pickup);
  const fromCloud = { waybill: bill, anchorAt: now - 20_000, deliveryEstimate: promised, deliveryEstimateObservedAt: now };
  assert.equal(displayedPlatformFields(local, now, fromCloud).estimate, promised);
  const precise = enrichPlatformParcel(local, { ...yt, estimate: promised }, now);
  assert.equal(displayedPlatformFields(enrichPlatformParcel(precise, yt, now), now).estimate, promised);
  assert.equal(displayedPlatformFields(enrichPlatformParcel(parcel(jt.waybill, "TRANSIT"), jt, now), now).estimate, station);
});

function assertOrderPageQuery(url: URL, expected: boolean) {
  const query = { ttid: "201200@taobao_h5_9.18.0", isSec: "0", ecode: "1", AntiFlood: "true",
    AntiCreep: "true", H5Request: "true", needLogin: "true", LoginRequest: "true" };
  for (const [key, value] of Object.entries(query)) {
    assert.deepEqual(url.searchParams.getAll(key), expected ? [value] : [], key);
  }
}

test("Cainiao recipient sync reads the matching Taobao delivery promise once per batch", async t => {
  setup(t);
  const jt = "JT000000008124";
  const sto = "ST000000008125";
  const now = Date.now();
  saveState({ ...loadState(), shipments: [bill, jt, sto].map(id => parcel(id, "TRANSIT")) }, now);
  const wrap = (data: object) => new Response(JSON.stringify({ ret: ["SUCCESS"], data }));
  const requests: { url: URL; referer?: string }[] = [];
  const otherRequests: URL[] = [];
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(String(input));
    const api = url.searchParams.get("api");
    if (api !== "mtop.order.queryBoughtList") otherRequests.push(url);
    if (api?.endsWith("queryPdsPackageDataList")) return wrap({ packages: [
      { mailNo: bill, pkgSource: "TMALL", tradeId: "930000000001", expectTimeDesc: "90%概率明天到代收点" },
      { mailNo: jt, pkgSource: "TMALL", tradeId: "930000000002", expectTimeDesc: "70%概率明天到菜鸟驿站" },
      { mailNo: sto, pkgSource: "TMALL", tradeId: "930000000003", lastLogisticDetail: "【上海市】预计12月31日到达" },
    ] });
    if (api === "mtop.order.queryBoughtList") {
      requests.push({ url, referer: (init?.headers as Record<string, string>)?.Referer });
      return wrap({ data: [
        { order_930000000001: [{ cellData: [{ fields: { text: "预计明天送达" } }] }] },
        { order: [{ cellData: [{ fields: { mainOrderId: "930000000002", text: "预计明天送达" } }] }] },
        { order: [{ cellData: [
          { fields: { mainOrderId: "930000000004", subOrderId: "930000000003" } },
          { fields: { text: "预计后天送达" } },
        ] }] },
      ] });
    }
    return wrap({ orderBriefList: [], allPkgSize: 0, stationPackageAssembleList: [] });
  });
  await refreshPlatformParcels(() => {}, "manual", "cainiao");
  assert.equal(requests.length, 1);
  assert.equal(requests[0].referer, "https://main.m.taobao.com/");
  assert.equal(requests[0].url.searchParams.get("v"), "4.0");
  assertOrderPageQuery(requests[0].url, true);
  assert.ok(otherRequests.some(url => url.searchParams.get("api")?.endsWith("queryPdsPackageDataList")));
  for (const url of otherRequests) assertOrderPageQuery(url, false);
  assert.deepEqual(JSON.parse(requests[0].url.searchParams.get("data")!),
    { page: 1, tabCode: "all", appVersion: "1.0", appName: "tborder" });
  const saved = loadState().shipments;
  assert.deepEqual([bill, jt, sto].map(id =>
    displayedPlatformFields(saved.find(item => item.identity.sourceId === id)!, Date.now(), undefined, undefined, true).etaSource),
    ["tb_eta", "tb_eta", "tb_eta"]);
  assert.deepEqual([bill, jt, sto].map(id => displayedPlatformFields(saved.find(item => item.identity.sourceId === id)!).estimate),
    ["预计明天送达", "预计明天送达", "预计后天送达"]);
});

test("list pull replaces the Cainiao station probability with the same Taobao parcel's map promise", async t => {
  const session = setup(t);
  const now = Date.now();
  notePlatformSync("cainiao", session.generation, now);
  const mailNo = "JT000000008124";
  const tradeId = "930000000002";
  const row = parcel(mailNo, "TRANSIT");
  row.identity = { ...row.identity, courierCode: "JT", companyName: "极兔速递", productImageURL: first };
  row.timeline = { ...row.timeline, courierCode: "JT", companyName: "极兔速递" };
  const estimate = "70%概率明天到菜鸟驿站";
  const saved = enrichPlatformParcel(row, { source: "cainiao", waybill: mailNo, title: "Synthetic", estimate }, now);
  saveState({ ...loadState(), shipments: [saved] }, now);
  const requests: { url: URL; referer?: string }[] = [];
  const wrap = (data: object) => Response.json({ ret: ["SUCCESS"], data });
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(String(input));
    const api = url.searchParams.get("api");
    if (api?.endsWith("queryPdsPackageDataList")) return wrap({ packages: [
      { mailNo, pkgSource: "TMALL", tradeId, expectTimeDesc: estimate },
    ] });
    if (api === "mtop.taobao.order.query.detailv2") {
      requests.push({ url, referer: (init?.headers as Record<string, string>)?.Referer });
      return wrap({ data: {
        company: { fields: { mailNo } },
        map: { fields: { packageResult: { extPackageAttr: {
          TRACE_SERVICE: { markerInfo: { titleText: "预计明天送达", subTitleText: "当前离开佛山市" } },
        } } } },
      } });
    }
    return wrap({});
  });
  let published: string | undefined;
  await refreshPlatformParcels(state => { published = state.shipments[0].platformFields?.estimate?.text; }, "pull");
  const updated = loadState().shipments[0];
  assert.equal(published, "预计明天送达");
  assert.equal(displayedPlatformFields(updated, Date.now(), undefined, undefined, true).etaSource, "tb_eta");
  assert.equal(displayedPlatformFields(updated).estimate, published);
  const edits: Record<string, unknown>[] = [];
  enqueueParcelMetadata(updated, mailNo, updated.identity.createdAtMs, 0, undefined,
    { schemaVersion: 1, cursor: 0, remote: {}, synced: {}, edits: {} },
    { ownerId: "fixture", endpointId: "fixture-client", generation: 1, epoch: "test", nextSequence: 1 }, Date.now(), {},
    (_id, _type, _lifecycle, _history, payload) => edits.push(payload));
  assert.equal(edits[0].deliveryEstimate, published);
  assert.equal(edits[0].deliveryEstimateObservedAt, updated.platformFields?.estimate?.capturedAtMs);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].referer, "https://pages-g.m.taobao.com/");
  assert.equal(requests[0].url.searchParams.get("v"), "1.0");
  assertOrderPageQuery(requests[0].url, true);
  const params = JSON.parse(requests[0].url.searchParams.get("data")!);
  assert.equal(params.bizOrderId, tradeId);
  assert.deepEqual(JSON.parse(params.extParams).logistic, { mailNo });
});

test("a list pull checks Taobao for ordinary cloud promises and keeps them when the map has no answer", async t => {
  const session = setup(t);
  const { saveGatewayToken, gatewayCredentialForLocalCache } = await import("../services/credentials");
  const { recordCloudParcelMetadata } = await import("../services/cloud-parcel-metadata");
  const { cachedPlatformFields } = await import("../services/platform-refresh-needs");
  saveGatewayToken("SyntheticKey_001");
  const scope = gatewayCredentialForLocalCache()!.scope;
  const now = Date.now();
  notePlatformSync("cainiao", session.generation, now);
  const rows = [0, 1, 2, 3].map(i => {
    const waybill = "YT00000000813" + i;
    const row = parcel(waybill, "TRANSIT");
    row.identity = { ...row.identity, productImageURL: first };
    if (i !== 2) recordCloudParcelMetadata(scope, waybill, now, {
      waybill, anchorAt: row.identity.createdAtMs, deliveryEstimate: "预计今天送达",
      deliveryEstimateObservedAt: now - 5000, ...(i === 3 ? { deliveryEstimateSource: "moto" as const } : {}),
    }, () => true);
    return enrichPlatformParcel(row, { waybill, source: "cainiao", title: "Synthetic",
      estimate: i === 2 ? "预计后天送达" : undefined }, now);
  });
  saveState({ ...loadState(), shipments: rows }, now);
  const promises = () => {
    const state = loadState();
    const fields = cachedPlatformFields(state, state.shipments, Date.now());
    assert.deepEqual(state.shipments.map(r => r.timeline.waybill).sort(), rows.map(r => r.timeline.waybill));
    return rows.map(r => fields(state.shipments.find(x => x.timeline.waybill === r.timeline.waybill)!).estimate);
  };
  assert.deepEqual(promises(), ["预计今天送达", "预计今天送达", "预计后天送达", "预计今天送达"]);
  const packages = rows.map((r, i) => ({ mailNo: r.timeline.waybill, tradeId: "93000000011" + i, pkgSource: "TMALL" }));
  const queried: string[] = [];
  const wrap = (data: object) => Response.json({ ret: ["SUCCESS"], data });
  t.mock.method(globalThis, "fetch", async input => {
    const url = new URL(String(input));
    const api = url.searchParams.get("api");
    if (api?.endsWith("queryPdsPackageDataList")) return wrap({ packages });
    if (api !== "mtop.taobao.order.query.detailv2") return wrap({});
    const mailNo = JSON.parse(JSON.parse(url.searchParams.get("data")!).extParams).logistic.mailNo;
    queried.push(mailNo);
    if (mailNo !== packages[0].mailNo) return wrap({});
    return wrap({ data: { map: { fields: { mailNo, packageResult: { extPackageAttr: {
      TRACE_SERVICE: { markerInfo: { titleText: "预计明天送达" } },
    } } } } } });
  });
  await refreshPlatformParcels(() => {}, "pull");
  assert.deepEqual(queried.sort(), [packages[0].mailNo, packages[1].mailNo]);
  assert.deepEqual(promises(), ["预计明天送达", "预计今天送达", "预计后天送达", "预计今天送达"]);
});

test("Cainiao recipient fields stay with the observed waybill, carrier and lifecycle", t => {
  const session = setup(t);
  const observed = loadState();
  const now = Date.now();
  const item = { mailNo: bill, expectTimeDesc: "预计明天送达",
    feature: { recommendPackageTitle: "Synthetic product", recommendPackagePic: first } };
  const save = (data: typeof item & Record<string, string | object | undefined>) => savePlatformParcelData({
    observed, owner: session.ownerKey, cainiaoGeneration: session.generation, current: () => true,
    parcels: cainiaoRecipientParcels({ packages: [data] }, now),
  }, now).state.shipments[0].platformFields;
  assert.equal(save({ ...item, mail_no: "YT000000008124" }), undefined);
  for (const status of ["TRANSIT", "STA_DELIVERING", "SIGNED"]) {
    assert.equal(save({ ...item, status, cpCode: "SF", cpName: "顺丰速运" }), undefined);
  }
  saveState({ ...observed, shipments: [{ ...observed.shipments[0], waybillReuseAtMs: now, updatedAtMs: now }] }, now);
  assert.equal(save(item), undefined);
});

test("Cainiao receipts only close the matching carrier's pickup from either feed", t => {
  const session = setup(t);
  const save = (packages: object[], stations: object[] = []) => {
    const now = Date.now();
    const snapshot = cainiaoStationArrivals({ stationPackageAssembleList: [{ packageList: stations }] }, false, now);
    return savePlatformParcelData({
      observed: loadState(), owner: session.ownerKey, cainiaoGeneration: session.generation, current: () => true,
      parcels: cainiaoRecipientParcels({ packages }, now),
      cainiaoStations: { parcels: snapshot?.parcels ?? [], accountComplete: !!snapshot?.complete, phoneComplete: false },
    }, now).state.shipments[0].pickup;
  };
  assert.equal(save([{ mailNo: bill, packageStation: { authCode: "B1234" } }])?.code, "B1234");
  const receipt = { mailNo: bill, status: "SIGNED", pickupCode: "B1234" };
  assert.ok(!save([{ ...receipt, cpCode: "SF" }])?.completedAtMs);
  assert.ok(!save([], [{ ...receipt, partnerCode: "SF" }])?.completedAtMs);
  assert.ok(!save([], [{ ...receipt, mail_no: "YT000000008124" }])?.completedAtMs);
  assert.ok(save([], [{ ...receipt, cpCode: "YTO" }])?.completedAtMs);
});

test("Cainiao rejects a conflicting detail or lookup before requesting a secondary image", async t => {
  setup(t);
  const calls = t.mock.method(globalThis, "fetch", async () => response([{
    mailNo: bill, cpCode: "SF", packageItem: [{ itemTitle: "Wrong", itemPic: later }],
  }]));
  await open();
  assert.equal(loadState().shipments[0].platformFields, undefined);
  calls.mock.mockImplementation(async (url: string) => {
    if (url.includes("mailNo.get")) throw Error("offline");
    return response([{ mailNo: bill, tpCode: "SF" }]);
  });
  await open();
  assert.equal(calls.mock.callCount(), 3);
});

test("Cainiao mismatches cannot claim the image cooldown or store unrelated goods", async t => {
  const session = setup(t);
  const item = { mailNo: bill, cpCode: "YTO", packageItems: [{ goodsName: "Item", itemPic: later }] };
  const calls = t.mock.method(globalThis, "fetch", async () => response([item]));
  const fill = () => fillCainiaoGoods(session, () => {}, () => true);
  for (const mismatch of [{ cpCode: "SF" }, { mail_no: "YT000000008124" }]) {
    calls.mock.mockImplementationOnce(async () => response([{ ...item, ...mismatch, packageItems: [] }]));
    await fill();
    calls.mock.mockImplementationOnce(async () => response([{ ...item, ...mismatch }]));
    await fill();
    assert.equal(loadState().shipments[0].platformFields, undefined);
  }
  await fill();
  assert.equal(calls.mock.callCount(), 5);
  assert.equal(loadState().shipments[0].platformFields?.cainiaoImage?.url, later);
});

test("Cainiao recipient and detail use the last named item's image before independent fallback images", () => {
  const items = [{ itemTitle: "First", itemPic: first }, { item_title: "Last", item_pic: later }, { itemPic: first }];
  const row = { mailNo: bill, packageItem: items, goodsList: [{ itemPic: first }] };
  const list = cainiaoRecipientParcels({ packages: [row] }, Date.now())[0];
  const detail = cainiaoParcelDetails({ result: [row] }, bill, Date.now());
  for (const product of [list, detail]) assert.deepEqual([product?.title, product?.productImageURL], ["Last", later]);
  assert.equal(cainiaoParcelDetails({ result: [{ ...row, mail_no: "YT000000008124" }] }, bill, Date.now()), undefined);
  const missing = [{ itemPic: first }, { itemPic: later }, { itemTitle: "Last", goodsName: "Last" }];
  assert.equal(cainiaoRecipientParcels({ packages: [{ mailNo: bill, packageItem: missing }] }, Date.now())[0].productImageURL, first);
  assert.equal(cainiaoAllTraceDetails({ result: [{ mailNo: bill, packageItems: missing }] }, bill)?.productImageURL, first);
});

for (const variant of ["previous receipt", "fallback", "same rank"]) {
  test("Cainiao duplicate product records prefer the active item and first matching image over " + variant, t => {
    const session = setup(t);
    const now = Date.now();
    const item = { mailNo: bill, packageItem: [{ itemTitle: "Current", itemPic: first }] };
    const alternate = { mailNo: bill, packageItem: [{ itemTitle: "Other", itemPic: later }] };
    const packages = variant === "same rank" ? [item, alternate] : [
      variant === "fallback" ? { mailNo: bill, feature: { recommendPackageTitle: "Other", recommendPackagePic: later } }
        : { ...alternate, status: "SIGNED", statusTime: now - 86_400_000 }, item,
    ];
    const saved = savePlatformParcelData({
      observed: loadState(), owner: session.ownerKey, cainiaoGeneration: session.generation, current: () => true,
      parcels: cainiaoRecipientParcels({ packages }, now),
    }, now).state.shipments[0].platformFields;
    assert.deepEqual([saved?.title?.text, saved?.cainiaoImage?.url], ["Current", first]);
  });
}

test("Cainiao detail goods match the selected title before using the first valid fallback", () => {
  const row = { mailNo: bill, packageItem: [{ itemTitle: "Selected" }], goodsList: [
    { goodsName: "Other", itemPic: first }, { goodsName: "Selected", itemPic: later },
  ] };
  assert.equal(cainiaoParcelDetails({ result: row }, bill, Date.now())?.productImageURL, later);
  row.goodsList[1].itemPic = "https://example.invalid/image.jpg";
  assert.equal(cainiaoParcelDetails({ result: row }, bill, Date.now())?.productImageURL, first);
});

test("Cainiao transport recovery keeps the stronger product and its image", async t => {
  setup(t);
  t.mock.method(globalThis, "fetch", async (input: string) => {
    if (input.includes("mailNo.get")) throw Error("offline");
    if (input.includes("queryCpByMailNo")) return response([{ mailNo: bill, tpCode: "YTO" }]);
    return response([{ mailNo: bill, cpCode: "YTO", packageItems: [{ goodsName: "Selected", itemPic: later }],
      feature: { recommendPackageTitle: "Fallback", recommendPackagePic: first } }]);
  });
  await open();
  const fields = loadState().shipments[0].platformFields;
  assert.deepEqual([fields?.title?.text, fields?.cainiaoImage?.url], ["Selected", later]);
});

test("Cainiao detail carrier is rechecked when saving after the local carrier changes", t => {
  const session = setup(t);
  const now = Date.now();
  const observed = loadState();
  const row = observed.shipments[0];
  const item = { mailNo: bill, cpCode: "YTO", packageItem: [{ itemTitle: "Original", itemPic: first }] };
  const detail = cainiaoParcelDetails({ result: [item] }, bill, now)!;
  const goods = cainiaoAllTraceDetails({ result: [{ ...item, packageItems: [{ itemPic: first }] }] }, bill)!;
  const identity = { ...row.identity, courierCode: "SF", companyName: "SF" };
  saveState({ ...observed, shipments: [{ ...row, identity, updatedAtMs: now }] }, now);
  for (const parcel of [detail, goods]) {
    const saved = savePlatformParcelData({ observed, detailTarget: row, owner: session.ownerKey, parcels: [parcel],
      cainiaoGeneration: session.generation, current: () => true }, now);
    assert.equal(saved.state.shipments[0].platformFields, undefined);
  }
});

test("two detail rows can repair the rejected list image without changing other fields", async t => {
  const session = setup(t, true);
  const state = loadState();
  const row = state.shipments[0];
  const title = "Synthetic thermometer";
  const before = saveState({ ...state, shipments: [{ ...row, platformFields: {
    ...row.platformFields!, title: { text: title, source: "cainiao" },
    estimate: { text: "预计明天送达", source: "cainiao", capturedAtMs: Date.now() },
  } }] }).shipments[0];
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string) => {
    const api = new URL(input).searchParams.get("api")!;
    calls.push(api);
    const source = { mailNo: bill, cpCode: "YTO" };
    if (api.endsWith("queryalltrace")) return response([{ ...source, packageItems: [{ itemPic: first }] }]);
    return response([
      { ...source, packageItem: [{ itemTitle: title, itemPic: first }] },
      { ...source, packageItem: [{ itemTitle: title }], goodsList: [{ itemPic: later }] },
    ]);
  });
  const { repairCainiaoImage } = await import("../services/cainiao-goods");
  await repairCainiaoImage(before, new AbortController().signal);
  const after = loadState().shipments[0];
  assert.equal(after.platformFields?.cainiaoImage?.url, later);
  assert.deepEqual(after.platformFields?.title, before.platformFields?.title);
  assert.deepEqual(after.platformFields?.estimate, before.platformFields?.estimate);
  assert.equal(after.timeline.semantic, before.timeline.semantic);
  assert.equal(calls.length, 2);
  assert.ok(calls[0].endsWith("queryalltrace") && calls[1].endsWith("mailNo.get"));
  savePlatformParcelData({ observed: loadState(), owner: session.ownerKey, cainiaoGeneration: session.generation,
    current: () => true, parcels: [{ source: "cainiao", waybill: bill, productImageURL: first }] });
  assert.equal(loadState().shipments[0].platformFields?.cainiaoImage?.url, later);
});

for (const ending of ["target", "empty", "repeat", "failed"]) {
  test(`Taobao looks for missing trades and keeps the first page when the next is ${ending}`, async t => {
    setup(t);
    const second = "JT000000008124";
    saveState({ ...emptyState(), shipments: [bill, second].map(id => parcel(id, "TRANSIT")) }, Date.now());
    const pages: number[] = [];
    const wrap = (data: object) => Response.json({ ret: ["SUCCESS"], data });
    t.mock.method(globalThis, "fetch", async (input) => {
      const url = new URL(String(input));
      const api = url.searchParams.get("api");
      if (api?.endsWith("queryPdsPackageDataList")) return wrap({ packages: [
        { mailNo: bill, pkgSource: "TMALL", tradeId: "930000000001" },
        { mailNo: second, pkgSource: "TMALL", tradeId: "930000000002" },
      ] });
      if (api !== "mtop.order.queryBoughtList") return wrap({ orderBriefList: [], stationPackageAssembleList: [] });
      const page = JSON.parse(url.searchParams.get("data")!).page;
      pages.push(page);
      if (page === 1 || ending === "repeat") {
        return wrap({ data: [{ order_930000000001: [{ cellData: [{ fields: { text: "预计明天送达" } }] }] }] });
      }
      if (ending === "failed") return Response.json({}, { status: 503 });
      if (ending === "empty") return wrap({ data: [] });
      return wrap({ data: [{ order: [{ cellData: [
        { fields: { mainOrderId: "930000000003", subOrderId: "930000000002" } },
        { fields: { text: "预计后天送达" } },
      ] }] }] });
    });
    await refreshPlatformParcels(() => {}, "manual", "cainiao");
    assert.deepEqual(pages, [1, 2]);
    const results = loadState().shipments;
    const estimate = (id: string) => displayedPlatformFields(results.find(item => item.identity.sourceId === id)!).estimate;
    assert.equal(estimate(bill), "预计明天送达");
    assert.equal(estimate(second) || "", ending === "target" ? "预计后天送达" : "");
  });
}

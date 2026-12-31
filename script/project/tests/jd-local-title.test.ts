import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { runInNewContext } from "node:vm";
import { randomUUID } from "node:crypto";
import { memory, NOW } from "./state-storage-mock";
import type { Shipment } from "../models";
import { clearPlatformLogin, notePlatformSync, platformSession, savePlatformLogin } from "../services/platform-accounts";
import { displayedPlatformFields, enrichPlatformParcel, keepPlatformFields } from "../services/platform-parcel-merge";
import { registerProjectionViewportHost } from "../services/projection-viewport";
import { refreshParcelDetailFields } from "../services/parcel-detail-fields";
import { resetJdEstimateCooldownsForTests } from "../services/platform-web-parcels";

const { emptyState, loadState, saveState, visibleShipments } = await import("../services/storage");
const { refreshPlatformParcels } = await import("../services/platform-parcel-sync");
const waybill = "YT000000004287";
const order = "98100000004287";
const cookies = ["pt_key", "pt_pin"].map(name => ({
  name, value: "synthetic-jd-title", domain: ".jd.com", path: "/",
  isSecure: true, isHTTPOnly: true, isSessionOnly: true,
}));

function prepare(t: TestContext, knownOrder = true, shopping = false, picked = false) {
  memory.clear();
  resetJdEstimateCooldownsForTests();
  let now = NOW;
  t.mock.method(Date, "now", () => now);
  const previous = { UUID: globalThis.UUID, WebViewController: globalThis.WebViewController };
  Object.assign(globalThis, { UUID: { string: randomUUID } });
  savePlatformLogin("jingdong", "", { kind: "web", cookies }, "synthetic-jd-title", "JD example");
  const session = platformSession("jingdong")!;
  const row: Shipment = {
    identity: { id: "synthetic-jd-row", bindingSource: null, sourceOwner: "manual", sourceId: waybill,
      sourceProvider: "jingdong", ...(knownOrder ? { orderId: order } : {}),
      manuallyAdded: false, phoneTail: "", courierCode: "YTO", companyName: "YTO", createdAtMs: NOW - 20_000 },
    timeline: {
      provider: "picker", waybill, courierCode: "YTO", companyName: "YTO", semantic: "TRANSIT",
      statusEventAtMs: NOW - 10_000, latestTimeText: "2026-09-08 13:59", latestDetail: "运输中",
      tracks: [{ timeMs: NOW - 10_000, timeText: "2026-09-08 13:59", detail: "运输中", statusCode: "", raw: {} }],
      successAtMs: NOW - 10_000,
    },
    platformFields: { waybill, waybillGeneration: 0, cloudProductName: "Cloud product",
      estimate: { source: "jingdong", capturedAtMs: NOW, text: "预计明天送达" } },
    updatedAtMs: NOW,
  };
  if (picked) {
    row.timeline = { ...row.timeline, semantic: "PICKED", structuredStatus: true, latestDetail: "已揽件",
      tracks: row.timeline.tracks.map(track => ({ ...track, statusCode: "PICKED", detail: "已揽件" })) };
    row.platformFields = { waybill, waybillGeneration: 0, title: { text: "Main", source: "jingdong" } };
  }
  if (shopping) {
    row.identity = { ...row.identity, sourceId: order, sourceOwner: "interface5:order", bindingSource: "interface5",
      accountOrder: true, orderId: order, sourceProvider: "JingDong", courierCode: "JDKD" };
    row.timeline = { ...row.timeline, provider: "v5_list", waybill: order, semantic: "ORDERED", courierCode: "JDKD",
      structuredStatus: true, latestDetail: "您提交了订单",
      tracks: row.timeline.tracks.map(track => ({ ...track, statusCode: "ORDERED", detail: "您提交了订单" })) };
    row.platformFields = undefined;
  }
  saveState({ ...emptyState(), shipments: [row] }, NOW);
  const current = () => visibleShipments(loadState())[0];
  const pages = {
    lists: 0, details: [] as string[], polls: 0, title: "Local product", delayed: false,
    evaluate: undefined as ((script: string, detail: boolean) => unknown) | undefined,
    waybill, beforeReply: () => {}, advance: (duration: number) => { now += duration; },
  };
  Object.assign(globalThis, { WebViewController: class {
    detail = false;
    async setCookie() { return true; }
    async getAllCookies() { return cookies; }
    async addUserScript() { return "synthetic-hook"; }
    async loadURL(url: string) {
      this.detail = url.includes("deal_wuliu");
      if (this.detail) pages.details.push(new URL(url).searchParams.get("dealId") ?? "");
      else pages.lists++;
      return true;
    }
    async evaluateJavaScript(script: string) {
      if (script.startsWith("window.__pipiDeliveriesPreviousJDPage = true")) return true;
      if (pages.evaluate) return pages.evaluate(script, this.detail);
      if (!this.detail) return { orders: knownOrder ? [] : [{ orderId: order, title: "Card product", state: "运输中" }] };
      pages.polls++;
      pages.beforeReply();
      return { state: "ok", waybill: pages.waybill, forecast: "预计明天送达",
        title: pages.delayed && pages.polls === 1 ? "" : pages.title };
    }
    dispose() {}
  } });
  registerProjectionViewportHost({ mount: async () => true, unmount: () => {} });
  t.after(() => {
    clearPlatformLogin("jingdong", session.generation);
    Object.assign(globalThis, previous);
    registerProjectionViewportHost(null);
  });
  if (!shopping && !picked) {
    assert.equal(displayedPlatformFields(current()).title, "Cloud product");
    assert.ok(displayedPlatformFields(current()).estimate);
  }
  return { pages, current };
}

test("JD manual sync backfills an unlisted order despite cloud title and ETA and skips a second detail", async t => {
  const { pages, current } = prepare(t);
  pages.delayed = true;
  const sync = () => refreshPlatformParcels(() => {}, "manual", "jingdong");
  assert.deepEqual((await sync()).issues, []);
  assert.deepEqual(current().platformFields?.title, { source: "jingdong", text: "Local product" });
  assert.equal(displayedPlatformFields(current()).title, "Local product");
  assert.equal(current().platformFields?.cloudProductName, "Cloud product");
  assert.deepEqual((await sync()).issues, []);
  assert.deepEqual(pages.details, [order]);
  assert.equal(pages.polls, 2);
});

test("JD detail uses an explicit local order, keeps ETA refresh and skips title list fallback on a hit", async t => {
  const { pages, current } = prepare(t);
  await refreshParcelDetailFields(current(), () => true);
  assert.equal(current().platformFields?.title?.text, "Local product");
  await refreshParcelDetailFields(current(), () => true);
  assert.deepEqual(pages.details, [order]);
  pages.advance(3_601_000);
  pages.title = "";
  await refreshParcelDetailFields(current(), () => true);
  assert.deepEqual(pages.details, [order, order]);
  assert.equal(pages.lists, 0);
  assert.equal(current().platformFields?.title?.text, "Local product");
});

test("JD discovery verifies the waybill before replacing a cloud title even with an ETA", async t => {
  const { pages, current } = prepare(t, false);
  pages.waybill = "YT000000004288";
  await refreshPlatformParcels(() => {}, "manual", "jingdong");
  assert.deepEqual(pages.details, [order]);
  assert.equal(displayedPlatformFields(current()).title, "Cloud product");
  resetJdEstimateCooldownsForTests();
  pages.waybill = waybill;
  await refreshPlatformParcels(() => {}, "manual", "jingdong");
  assert.equal(current().platformFields?.title?.text, "Card product");
  assert.equal(current().platformFields?.jdOrder?.id, order);
});

test("JD detail preserves a manual edit saved after the cloud-only read started", async t => {
  const { pages, current } = prepare(t);
  pages.beforeReply = () => {
    const row = current();
    const platformFields = { ...row.platformFields!, manualTitle: "Edited product", manualTitleEditedAtMs: NOW };
    saveState({ ...loadState(), shipments: [{ ...row, platformFields }] }, NOW);
  };
  await refreshParcelDetailFields(current(), () => true);
  assert.deepEqual(pages.details, [order]);
  assert.equal(displayedPlatformFields(current()).title, "Edited product");
  assert.equal(current().platformFields?.title, undefined);
});

function shoppingOrder(t: TestContext) {
  const { pages, current } = prepare(t, true, true);
  assert.equal(current().identity.sourceId, order);
  assert.equal(current().timeline.semantic, "ORDERED");
  const data = {
    primary: [] as object[], waiting: [] as object[],
    body: "订单编号：" + order + "\n我要催单\nSynthetic product 530g\n1件\n国内承运人：普通快递\n预计明天送达\n取件码 12345",
    summary: "", pageOrder: order, callouts: [] as string[], last: undefined as { orders: {
      skuId: string; shopId: string; state: string; awaitingDelivery: boolean; forecast: string;
    }[] } | undefined,
  };
  pages.evaluate = (script, detail) => {
    const window: { top?: object } = {};
    window.top = window;
    const orderList = { status: 0, params: { functionId: "newUserAllOrderList" },
      listQurTime: { newUserAllOrderList: 1, wait4Delivery: 2 },
      data: { orderList: { newUserAllOrderList: data.primary, wait4Delivery: data.waiting } } };
    const app = { __reactContainer$test: { memoizedProps: { value: { getState: () => ({ orderList }) } } } };
    const summary = { querySelectorAll: (selector: string) => selector.includes("data-copy-cont")
      ? [{ getAttribute: () => order }] : [{ textContent: data.summary }] };
    const result = runInNewContext("(() => {" + script + "})()", {
      window, URLSearchParams, URL, location: new URL(detail
        ? "https://trade.m.jd.com/order/deal_wuliu_jdm.shtml?dealId=" + data.pageOrder : "https://o.m.jd.com/list"),
      document: {
        body: { innerText: detail ? data.body : "" }, getElementById: () => app,
        querySelectorAll: (selector: string) => selector.includes("bubble")
          ? data.callouts.map(innerText => ({ innerText })) : [],
        querySelector: (selector: string) => selector.includes("Summary-module") && data.summary ? summary : null,
      },
    });
    if (detail) pages.beforeReply();
    else data.last = result;
    return result ?? { state: "ok" };
  };
  return { pages, current, data };
}

test("JD list pull collects the delivery tab promise for an order with a cached product", async t => {
  const { current, pages, data } = shoppingOrder(t);
  const product = { orderId: order, shopId: "307", wareInfoList: [{ wname: "Main", wareId: "701" }] };
  data.primary = [{ ...product, trackProgress: { content: "预计昨天送达" } }];
  data.waiting = [{ ...product, promptInfo: { content: "预计%%%%%%送达", variableList: ["明天", "09:00-15:00"] } }];
  saveState({ ...loadState(), shipments: [{ ...current(), platformFields: {
    waybill: "", waybillGeneration: 0, title: { text: "Main", source: "jingdong" },
  } }] }, NOW);
  await refreshPlatformParcels(() => {}, "pull", "jingdong");
  assert.equal(data.last?.orders[0].forecast.replaceAll(" ", ""), "预计明天09:00-15:00送达");
  assert.match(displayedPlatformFields(current()).estimate ?? "", /明天\s*09:00-15:00/);
  assert.deepEqual(pages.details, []);
  assert.equal(current().timeline.semantic, "ORDERED");
});

test("JD order pulls use the account order identity even when the timeline has no waybill", async t => {
  const { current, pages, data } = shoppingOrder(t);
  data.primary = [{ orderId: order, wareInfoList: [{ wname: "Main" }] }];
  data.callouts = ["预计明天09:00-15:00送达"];
  saveState({ ...loadState(), shipments: [{ ...current(), timeline: { ...current().timeline, waybill: "" } }] }, NOW);
  await refreshPlatformParcels(() => {}, "pull", "jingdong");
  assert.deepEqual(pages.details, [order]);
  assert.match(displayedPlatformFields(current()).estimate ?? "", /09:00-15:00/);
  assert.equal(displayedPlatformFields(current()).title, "Main");
  assert.equal(current().platformFields?.waybill, "");
});

test("JD shopping detail keeps the list title and reads a missing promise before a waybill exists", async t => {
  const { current, pages, data } = shoppingOrder(t);
  data.primary = [{ orderId: order, wareInfoList: [{ wname: "List product" }] }];
  data.callouts = ["预计明天09:00-15:00送达"];
  await refreshParcelDetailFields(current(), () => true);
  const fields = displayedPlatformFields(current());
  assert.equal(fields.title, "List product");
  assert.match(fields.estimate ?? "", /09:00-15:00/);
  assert.equal(current().platformFields?.waybill, "");
  assert.equal(pages.lists, 1);
  assert.deepEqual(pages.details, [order]);
});

test("JD detail accepts an order callout independently of title and rejects a different order", async t => {
  const { current, data } = shoppingOrder(t);
  data.body = "订单编号：" + order + "\n预计昨天送达";
  data.callouts = ["预计今天17:22前送达"];
  data.pageOrder += "1";
  await refreshParcelDetailFields(current(), () => true, loadState, undefined, true);
  assert.equal(current().platformFields?.estimate, undefined);
  data.pageOrder = order;
  await refreshParcelDetailFields(current(), () => true, loadState, undefined, true);
  assert.match(displayedPlatformFields(current()).estimate ?? "", /今天\s*17:22\s*前/);
  assert.equal(current().platformFields?.title, undefined);
});

test("JD picked parcel with a product uses its order card when the matching detail has no promise", async t => {
  const { current, pages } = prepare(t, true, false, true);
  assert.equal(current().timeline.semantic, "PICKED");
  pages.evaluate = (_, detail) => detail ? { state: "ok", waybill, title: "Main" }
    : { orders: [{ orderId: order + "1", forecast: "预计后天送达" }, { orderId: order, forecast: "预计明天09:00-15:00送达" }] };
  await refreshParcelDetailFields(current(), () => true);
  assert.match(displayedPlatformFields(current()).estimate ?? "", /明天\s*09:00-15:00/);
  assert.equal(current().timeline.semantic, "PICKED");
  assert.equal(pages.lists, 1);
});

for (const mode of ["unlisted", "listed", "reopened"]) test("JD reaches the next missing window on a later pull: " + mode, async t => {
  const listed = mode !== "unlisted";
  const { current, pages } = prepare(t, true, true);
  const row = current();
  const shipments: Shipment[] = Array.from({ length: 5 }, (_, index) => {
    const id = order + index;
    return { ...row, identity: { ...row.identity, id, orderId: id, sourceId: id },
      timeline: { ...row.timeline, waybill: id }, sourceTimeline: undefined,
      platformFields: { waybill: "", waybillGeneration: 0, title: { source: "jingdong", text: "Main" } } };
  });
  saveState({ ...loadState(), shipments }, NOW);
  const cards = shipments.map(item => ({ orderId: item.identity.orderId, title: "Main", state: "待收货" }));
  let target: string | undefined;
  pages.evaluate = (_, detail) => {
    if (!detail) return { orders: listed ? cards : [] };
    const orderId = pages.details.at(-1);
    pages.advance(1_300);
    return { orderId, waybill: "", title: "Main", ...(orderId === target ? { forecast: "预计明天09:00-15:00送达" } : {}) };
  };
  const pull = () => refreshPlatformParcels(() => {}, "pull", "jingdong");
  await pull();
  assert.equal(new Set(pages.details).size, 4);
  target = shipments.find(item => !pages.details.includes(item.identity.sourceId))!.identity.sourceId;
  pages.details.length = 0;
  if (mode === "reopened") {
    const discovery = memory.get("pipi.deliveries.jd.discovery.v1");
    resetJdEstimateCooldownsForTests();
    memory.set("pipi.deliveries.jd.discovery.v1", discovery);
  }
  pages.advance(listed ? 601_000 : 10_000);
  await pull();
  assert.equal(pages.details[0], target, "never-read orders go first even after earlier attempts expire");
  assert.equal(pages.details.length, 4, "one empty read remains eligible alongside the unvisited order");
  const saved = visibleShipments(loadState()).filter(item => displayedPlatformFields(item).estimate);
  assert.deepEqual(saved.map(item => item.identity.sourceId), [target]);
  assert.match(displayedPlatformFields(saved[0]).estimate ?? "", /09:00-15:00/);
});

test("JD fills a missing order title from the same delivery tab without replacing the first card", async t => {
  const { data, current, pages } = shoppingOrder(t);
  data.primary = [{ orderId: order, orderStatusShow: "First state" }];
  data.waiting = [{ orderId: order, shopId: "307", wareInfoList: [
    { wname: "Extra", isGift: 1 }, { wareName: "Main", wareId: "701", isMain: true },
  ] }];
  data.callouts = ["预计明天09:00-15:00送达"];
  await refreshPlatformParcels(() => {}, "manual", "jingdong");
  assert.equal(displayedPlatformFields(current()).title, "Main");
  assert.match(displayedPlatformFields(current()).estimate ?? "", /09:00-15:00/);
  assert.deepEqual(pages.details, [order]);
  assert.equal(data.last?.orders.length, 1);
  const first = data.last.orders[0];
  assert.deepEqual([first.skuId, first.shopId, first.state, first.awaitingDelivery], ["701", "307", "First state", true]);
});

test("JD shopping detail saves only the verified header title and skips the next open", async t => {
  const { current, pages, data } = shoppingOrder(t);
  await refreshParcelDetailFields(current(), () => true);
  assert.deepEqual(current().platformFields?.title, { source: "jingdong", text: "Synthetic product 530g" });
  assert.equal(current().platformFields?.waybill, "");
  assert.equal(current().platformFields?.estimate, undefined);
  assert.equal(current().identity.projectedWaybill, "");
  assert.equal(current().timeline.semantic, "ORDERED");
  const reads = pages.lists;
  await refreshParcelDetailFields(current(), () => true);
  assert.equal(pages.lists, reads);
  assert.deepEqual(pages.details, [order]);
  data.body = data.body.replace("Synthetic product 530g", "Updated product");
  await refreshParcelDetailFields(current(), () => true, loadState, undefined, true);
  assert.deepEqual(pages.details, [order, order]);
  assert.equal(current().platformFields?.title?.text, "Updated product");
});

test("JD order sync rejects foreign pages and accepts a matching unlisted summary without a waybill", async t => {
  const { data, current, pages } = shoppingOrder(t);
  const sync = () => refreshPlatformParcels(() => {}, "manual", "jingdong");
  const header = data.body;
  for (const invalid of [header.replace(order, order + "1"), header.replace(order, order + "X"), header.replace("Synthetic", "【赠品】Synthetic"),
    header.replace("我要催单", "为你推荐"), header.replace("Synthetic product 530g", "预计明天送达"),
    header + "\n运单号：JD0000000083101\n快递单号：SF0000000083102"]) {
    data.body = invalid;
    await sync();
    assert.equal(current().platformFields?.title, undefined);
  }
  data.body = "订单编号：" + order;
  data.summary = "Summary product";
  data.pageOrder = order + "1";
  await sync();
  assert.equal(current().platformFields?.title, undefined);
  data.pageOrder = order;
  await sync();
  assert.equal(current().platformFields?.title?.text, "Summary product");
  assert.equal(current().identity.projectedWaybill, "");
  assert.equal(pages.details.length, 8);
});

test("JD shopping detail cannot write a title after the caller exits", async t => {
  const { current, pages } = shoppingOrder(t);
  let active = true;
  pages.beforeReply = () => { active = false; };
  await refreshParcelDetailFields(current(), () => active);
  assert.deepEqual(pages.details, [order]);
  assert.equal(current().platformFields?.title, undefined);
  await refreshParcelDetailFields(current(), () => true);
  assert.equal(current().platformFields?.title?.text, "Synthetic product 530g");
});

function boundShoppingOrder(t: TestContext) {
  const { current, data } = shoppingOrder(t);
  const phone = "13900000001";
  const row = current();
  const bound = { ...row,
    identity: { ...row.identity, phone, phoneTail: phone.slice(-4), id: "interface5:account:" + order },
    accountRecord: { companyCode: "JDKD", waybill: order, provider: "JingDong", name: "JD",
      stateNumber: 103, updateTime: "synthetic", channel: "", phone } };
  const binding = { source: "interface5" as const, phone, boundAtMs: NOW - 100_000 };
  saveState({ ...loadState(), bindings: [binding], shipments: [bound] }, NOW);
  return { current, data, bound, binding };
}

test("JD title synchronization upgrades one snapshot and binds order-only records without exposing the order", async t => {
  const { current, data, bound, binding } = boundShoppingOrder(t);
  data.callouts = ["预计明天09:00-15:00送达"];
  const { cloud, scope, subject, session, ownerId, seed, read } = await titleSyncFixture();
  const requests: Record<string, unknown>[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    const response = { ok: true, schemaVersion: 1, enabled: true, ...session, jdOrderTitlesSupported: true };
    if (url.endsWith("/session")) return Response.json(response);
    if (!url.endsWith("/pull")) throw new Error("Unexpected write");
    requests.push(body);
    return Response.json({ ...response, mode: body.epoch ? "delta" : "snapshot",
      reset: !body.epoch, cursor: 10, hasMore: false, records: [] });
  });
  await refreshParcelDetailFields(current(), () => true);
  assert.equal(current().platformFields?.title?.text, "Synthetic product 530g");
  assert.match(current().platformFields?.estimate?.text ?? "", /09:00-15:00/);
  const reconcile = () => cloud.reconcileParcelCloudRecordsWithLocal(scope, NOW);
  reconcile();
  assert.deepEqual(read().edits, {}, "an older gateway must not receive order records");
  const titled = current();
  saveState({ ...loadState(), shipments: [] }, NOW + 1);
  await cloud.synchronizeParcelCloudRecords();
  assert.ok(requests.length, "must exercise the HTTP pull path");
  assert.equal(requests.filter(r => !r.epoch && r.includeJdOrderTitles === true).length, 1);
  assert.equal(read().cursor, 10);
  saveState({ ...loadState(), shipments: [titled] }, NOW + 2);
  reconcile();
  const recordId = cloud.parcelDetailRecordId("parcel-metadata:", subject(order));
  const queued = read();
  const batch = cloud.prepareParcelBatch(queued, randomUUID()).batch!;
  assert.equal(batch.includeJdOrderTitles, true);
  assert.equal(batch.includeJdOrderEstimates, undefined);
  const metadata = batch.mutations[0]!;
  assert.equal(metadata.recordId, recordId);
  assert.equal(metadata.payload?.orderSubject, subject(order));
  assert.equal(metadata.payload?.productName, titled.platformFields?.title?.text);
  assert.deepEqual(Object.keys(metadata.payload!).sort(), ["anchorAt", "orderSubject", "productName", "productNameObservedAt"]);
  assert.ok(!JSON.stringify(batch).includes(order));
  assert.equal(cloud.prepareParcelBatch({ ...queued, session }, randomUUID()).batch, undefined);
  const { upgradeParcelProjection } = await import("../services/parcel-cloud-pull-request");
  const pending = { ...queued, batch, session: { ...queued.session!, jdOrderEstimatesSupported: true as const } };
  assert.equal(upgradeParcelProjection(pending), pending, "pending requests keep their wire format");
  saveState({ ...loadState(), bindings: [] }, NOW + 3);
  reconcile();
  assert.equal(read().edits[recordId], undefined, "a queued edit cannot outlive a binding");
  const remote = { [recordId]: { ...metadata, revision: 10, lifecycle: "active" } };
  seed({ ...queued, edits: {}, remote });
  const projected = (bill: string) => ({ ...bound, identity: { ...bound.identity,
    id: bound.identity.id + bill, projectedWaybill: bill }, timeline: { ...bound.timeline, waybill: bill } });
  const observed = (target: Shipment, shipments = [target]) =>
    cloud.readCachedParcelCloudJdTitle(target, { bindings: [binding], shipments });
  const title = (target: Shipment, shipments = [target]) => observed(target, shipments)?.productName ?? "";
  assert.equal(title(bound), "Synthetic product 530g");
  const parcel = projected("TESTJDSHIPMENTA");
  assert.equal(title(parcel), "Synthetic product 530g");
  const { shipmentAnchorAtMs } = await import("../services/parcel-cloud-metadata");
  const anchor = shipmentAnchorAtMs(parcel, NOW);
  const bill = parcel.identity.projectedWaybill!;
  const billId = cloud.parcelDetailRecordId("parcel-metadata:", bill);
  for (const [extra, currentTitle] of [
    [{ jdOrderConflict: true }, ""],
    [{ jdOrderId: "99900000009099" }, ""],
    [{ productName: "Dated", productNameObservedAt: NOW }, ""],
    [{ productName: "Label" }, "Synthetic product 530g"],
  ] as const) {
    for (const reused of [true, false]) {
      const payload = { waybill: bill, ...extra, anchorAt: reused ? anchor - 72 * 3600000 : anchor,
        terminalAt: reused ? anchor - 71 * 3600000 : 0 };
      const byBill = { ...remote[recordId], recordId: billId, payload };
      seed({ ...queued, edits: {}, remote: { ...remote, [billId]: byBill } });
      const cached = title(parcel);
      assert.equal(cached, reused ? "Synthetic product 530g" : currentTitle);
      if (reused) assert.equal(displayedPlatformFields(parcel, NOW, payload, observed(parcel)).title, cached);
    }
  }
  seed({ ...queued, manualProductNamesSnapshot: true, session: { ...queued.session, manualProductNamesSupported: true },
    edits: {}, remote: { [recordId]: { ...remote[recordId], payload: { ...metadata.payload, productName: "Other device",
      productNameObservedAt: NOW, productNameManual: true } } } });
  assert.equal(displayedPlatformFields(titled, NOW, undefined, observed(titled)).title, "Other device");
  assert.equal(observed(parcel)?.productNameManual, true);
  assert.equal(observed(parcel, [parcel, projected("TESTJDSHIPMENTB")]), undefined);
  seed({ ...queued, edits: {}, remote });
  assert.equal(title(parcel, [parcel, projected("TESTJDSHIPMENTB")]), "");
  assert.equal(title({ ...bound, identity: { ...bound.identity, sender: true } }), "");
  assert.equal(cloud.readCachedParcelCloudJdTitle(bound, { bindings: [], shipments: [bound] }), undefined);
  seed({ ...queued, session: { ...queued.session, ownerId: "f".repeat(64) }, edits: {}, remote });
  assert.equal(title(bound), "");
});

test("JD order estimates are pulled once when upgrading from titles and keep both fields at the same revision", async t => {
  const { bound, binding } = boundShoppingOrder(t);
  const { cloud, read, seed, session, subject } = await titleSyncFixture();
  const old = { ...session, jdOrderTitlesSupported: true };
  const recordId = cloud.parcelDetailRecordId("parcel-metadata:", subject(order));
  const payload = { orderSubject: subject(order), anchorAt: NOW - 10_000, productName: "Example", productNameObservedAt: NOW };
  const previous = { recordId, type: "express_metadata", revision: 9, changedAt: NOW, editedAt: NOW,
    lifecycle: "active", historyAt: 0, deleted: false, payload };
  seed({ ...read(), session: old, jdOrderTitlesSnapshot: true, remote: { [recordId]: previous } });
  const requests: Record<string, unknown>[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    assert.ok(url.endsWith("/pull"));
    requests.push(body);
    const records = !body.epoch && body.includeJdOrderEstimates ? [{ ...previous, payload: { ...payload,
      deliveryEstimate: "预计明天送达", deliveryEstimateObservedAt: NOW } }] : [];
    return Response.json({ ...old, ok: true, schemaVersion: 1, enabled: true, jdOrderEstimatesSupported: true,
      mode: body.epoch ? "delta" : "snapshot", reset: !body.epoch, cursor: 9, hasMore: false, records });
  });
  await cloud.synchronizeParcelCloudRecords();
  assert.equal(requests[0].includeJdOrderEstimates, undefined);
  assert.equal(requests.filter(body => !body.epoch && body.includeJdOrderEstimates).length, 1);
  const cached = cloud.readCachedParcelCloudJdTitle(bound, { bindings: [binding], shipments: [bound] });
  assert.deepEqual(displayedPlatformFields(bound, NOW, undefined, cached), { title: "Example", estimate: "预计明天送达" });
});

test("JD order images are negotiated on pull and follow the unique account order through projection", async t => {
  const { bound, binding } = boundShoppingOrder(t);
  const { cloud, read, seed, session, subject } = await titleSyncFixture();
  const previous = { ...session, jdOrderTitlesSupported: true, jdOrderEstimatesSupported: true };
  seed({ ...read(), session: previous, jdOrderTitlesSnapshot: true, jdOrderEstimatesSnapshot: true });
  const recordId = cloud.parcelDetailRecordId("parcel-metadata:", subject(order));
  const productImageUrl = "https://img10.360buyimg.com/synthetic/order.jpg";
  const requests: Record<string, unknown>[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.ok(url.endsWith("/pull"));
    const body = JSON.parse(String(init.body));
    requests.push(body);
    const records = !body.epoch && body.includeJdOrderImages ? [{
      recordId, type: "express_metadata", revision: 9, changedAt: NOW, editedAt: NOW,
      lifecycle: "active", historyAt: 0, deleted: false,
      payload: { orderSubject: subject(order), anchorAt: NOW - 10_000, productImageUrl },
    }] : [];
    return Response.json({ ...previous, ok: true, schemaVersion: 1, enabled: true, jdOrderImagesSupported: true,
      mode: body.epoch ? "delta" : "snapshot", reset: !body.epoch, cursor: 9, hasMore: false, records });
  });
  await cloud.synchronizeParcelCloudRecords();
  assert.equal(requests[0].includeJdOrderImages, undefined);
  const upgrades = requests.filter(body => !body.epoch && body.includeJdOrderImages);
  assert.equal(upgrades.length, 1);
  for (const key of ["includeExpressMetadata", "includeExpressProductImage", "includeJdOrderTitles"]) {
    assert.equal(upgrades[0][key], true);
  }
  const image = (row: Shipment, shipments = [row]) => displayedPlatformFields(row, NOW, undefined,
    cloud.readCachedParcelCloudJdTitle(row, { bindings: [binding], shipments })).productImageURL;
  assert.equal(image(bound), productImageUrl);
  const parcel = { ...bound, identity: { ...bound.identity, projectedWaybill: waybill }, timeline: { ...bound.timeline, waybill } };
  assert.equal(image(parcel), productImageUrl);
  assert.equal(image(parcel, [parcel, bound]), undefined);
  assert.deepEqual(read().edits, {});
});

test("JD order estimate support upgrades the title snapshot only after pending work", async t => {
  boundShoppingOrder(t);
  const { cloud, read, session } = await titleSyncFixture();
  const { sessionFromParcelResponse, upgradeParcelProjection, needsParcelProjectionUpgrade } =
    await import("../services/parcel-cloud-pull-request");
  const response = { ...session, ok: true, schemaVersion: 1, enabled: true, jdOrderEstimatesSupported: true };
  assert.equal(sessionFromParcelResponse(response).jdOrderEstimatesSupported, undefined);
  const negotiated = sessionFromParcelResponse({ ...response, jdOrderTitlesSupported: true });
  const state = { ...read(), jdOrderTitlesSnapshot: true as const, session: negotiated };
  const pinned = { ...state, snapshot: { epoch: session.epoch, cursor: 4, token: "page-2", records: {} } };
  assert.equal(needsParcelProjectionUpgrade(pinned), false);
  assert.equal(upgradeParcelProjection(pinned), pinned);
  assert.equal(cloud.parcelPullRequest(pinned).includeJdOrderEstimates, undefined);
  assert.equal(needsParcelProjectionUpgrade(state), true);
  const upgraded = upgradeParcelProjection(state);
  assert.equal(upgraded.cursor, null);
  const pull = cloud.parcelPullRequest(upgraded);
  assert.equal(pull.includeExpressMetadata, true);
  assert.equal(pull.includeJdOrderTitles, true);
  assert.equal(pull.includeJdOrderEstimates, true);
  assert.equal(needsParcelProjectionUpgrade(upgraded), false);
});

test("JD order estimate from a separate callout syncs with no title and follows a verified waybill", async t => {
  const { current, data, bound } = boundShoppingOrder(t);
  const { cloud, read, seed, session, scope, subject } = await titleSyncFixture();
  const capable = { ...session, jdOrderTitlesSupported: true, jdOrderEstimatesSupported: true };
  seed({ ...read(), session: capable, jdOrderTitlesSnapshot: true, jdOrderEstimatesSnapshot: true });
  data.body = "订单编号：" + order + "\n预计明天送达";
  const update = async () => {
    await refreshParcelDetailFields(current(), () => true, loadState, undefined, true);
    cloud.reconcileParcelCloudRecordsWithLocal(scope, NOW);
  };
  await update();
  assert.deepEqual(read().edits, {}, "tracking text cannot be uploaded as an estimate");
  data.callouts = ["预计今天17:22前送达"];
  resetJdEstimateCooldownsForTests();
  await update();
  const raw = current().platformFields?.estimate;
  assert.match(raw?.text ?? "", /17:22/);
  const queued = read();
  const batch = cloud.prepareParcelBatch(queued, randomUUID()).batch;
  assert.ok(batch, "an order estimate alone should produce a mutation");
  assert.equal(batch.includeJdOrderTitles, true);
  assert.equal(batch.includeJdOrderEstimates, true);
  const recordId = cloud.parcelDetailRecordId("parcel-metadata:", subject(order));
  const payload = batch.mutations[0].payload!;
  assert.equal(batch.mutations[0].recordId, recordId);
  assert.deepEqual(payload, { orderSubject: subject(order), anchorAt: NOW - 10_000,
    deliveryEstimate: raw?.text, deliveryEstimateObservedAt: raw?.capturedAtMs });
  assert.ok(!JSON.stringify(batch).includes(order));
  const old = { ...session, jdOrderTitlesSupported: true as const };
  assert.equal(cloud.prepareParcelBatch({ ...queued, session: old }, randomUUID()).batch, undefined);
  const remote = { [recordId]: { ...batch.mutations[0], revision: 3, deleted: false } };
  seed({ ...queued, remote });
  cloud.reconcileParcelCloudRecordsWithLocal(scope, NOW);
  assert.deepEqual(read().edits, {}, "the same remote estimate must not be queued again");
  const projected = keepPlatformFields(current(), { ...bound,
    identity: { ...bound.identity, projectedWaybill: waybill }, timeline: { ...bound.timeline, waybill } });
  saveState({ ...loadState(), shipments: [projected] }, NOW);
  cloud.reconcileParcelCloudRecordsWithLocal(scope, NOW);
  const billId = cloud.parcelDetailRecordId("parcel-metadata:", waybill);
  assert.equal(read().edits[billId]?.payload?.deliveryEstimate, raw?.text);
  assert.equal(read().edits[recordId], undefined);
});

test("JD order estimates queued without a title do not survive manual completion", async t => {
  const { current } = boundShoppingOrder(t);
  const { cloud, read, seed, session, scope } = await titleSyncFixture();
  const { forceCompleteShipment } = await import("../services/storage");
  seed({ ...read(), session: { ...session, jdOrderTitlesSupported: true, jdOrderEstimatesSupported: true },
    jdOrderTitlesSnapshot: true, jdOrderEstimatesSnapshot: true });
  const row = current();
  saveState({ ...loadState(), shipments: [{ ...row, platformFields: { waybill: "", waybillGeneration: 0,
    estimate: { text: "预计明天送达", capturedAtMs: NOW, source: "jingdong" } } }] }, NOW);
  cloud.reconcileParcelCloudRecordsWithLocal(scope, NOW);
  assert.equal(Object.keys(read().edits).length, 1);
  forceCompleteShipment(row.identity.id, NOW);
  cloud.reconcileParcelCloudRecordsWithLocal(scope, NOW);
  assert.deepEqual(read().edits, {});
});

test("JD order estimates only fill active, unambiguous same-account gaps before and after projection", async t => {
  const { bound, binding } = boundShoppingOrder(t);
  const { seed, cloud, subject, session, read } = await titleSyncFixture();
  const base = { ...read(), session: { ...session, jdOrderTitlesSupported: true, jdOrderEstimatesSupported: true },
    jdOrderTitlesSnapshot: true, jdOrderEstimatesSnapshot: true };
  const recordId = cloud.parcelDetailRecordId("parcel-metadata:", subject(order));
  const envelope = { recordId, lifecycle: "active", type: "express_metadata", revision: 4, deleted: false };
  const payload = { orderSubject: subject(order), anchorAt: NOW - 10_000,
    deliveryEstimate: "预计今天17:22前送达", deliveryEstimateObservedAt: NOW };
  const remote = { [recordId]: { ...envelope, payload } };
  seed({ ...base, remote });
  const observed = (row: Shipment, shipments = [row]) => cloud.readCachedParcelCloudJdTitle(row, { bindings: [binding], shipments });
  const estimate = (row: Shipment, shipments = [row]) => displayedPlatformFields(row, NOW, undefined, observed(row, shipments)).estimate || "";
  assert.match(estimate(bound), /17:22/);
  const noScan = { ...bound, sourceTimeline: undefined,
    timeline: { ...bound.timeline, tracks: [], statusEventAtMs: null, latestTimeText: "" } };
  assert.match(estimate(noScan), /17:22/);
  const parcel = { ...bound, identity: { ...bound.identity, projectedWaybill: waybill }, timeline: { ...bound.timeline, waybill } };
  assert.match(estimate(parcel), /17:22/);
  assert.equal(estimate(parcel, [parcel, bound]), "");
  const { forceCompleteShipment } = await import("../services/storage");
  const completed = forceCompleteShipment(bound.identity.id, NOW);
  assert.equal(estimate(visibleShipments(completed)[0]), "");
  assert.equal(estimate({ ...parcel, waybillReuseAtMs: NOW }), "");
  assert.equal(cloud.readCachedParcelCloudJdTitle(bound, { bindings: [], shipments: [bound] }), undefined);
  const billId = cloud.parcelDetailRecordId("parcel-metadata:", waybill);
  const bill = { waybill, anchorAt: NOW - 10_000, productName: "Bill", productNameObservedAt: NOW };
  const withBill = (extra = {}) => seed({ ...base, remote: { ...remote,
    [billId]: { ...envelope, recordId: billId, payload: { ...bill, ...extra } } } });
  withBill();
  assert.match(estimate(parcel), /17:22/);
  assert.equal(displayedPlatformFields(parcel, NOW, { ...bill, deliveryEstimate: "预计明天送达",
    deliveryEstimateObservedAt: NOW }, observed(parcel)).estimate, "预计明天送达");
  withBill({ jdOrderConflict: true });
  assert.equal(estimate(parcel), "");
  for (const extra of [{ terminalAt: NOW }, { deliveryEstimateObservedAt: 0 }, { deliveryEstimateObservedAt: NOW - 86400000 }]) {
    seed({ ...base, remote: { [recordId]: { ...envelope, payload: { ...payload, ...extra } } } });
    assert.equal(estimate(bound), "");
  }
  seed({ ...base, remote, session: { ...base.session, ownerId: "f".repeat(64) } });
  assert.equal(estimate(bound), "");
});

async function titleSyncFixture() {
  const cloud = await import("../services/parcel-cloud-sync");
  const { saveGatewayToken } = await import("../services/credentials");
  const { mealCredentialScope } = await import("../services/meal/rules");
  saveGatewayToken("AbCdEfGh_123-456");
  const scope = mealCredentialScope()!;
  const { createHash, createHmac } = await import("node:crypto");
  Object.assign(Crypto, {
    hmacSHA256: (value: string, key: string) => ({
      toHexString: () => createHmac("sha256", key).update(value).digest("hex"),
    }),
    generateSymmetricKey: () => ({ toHexString: () => "0123456789abcdef0123456789abcdef" }),
  });
  const ownerId = createHash("sha256").update("cloud-record-owner-v1\n12345").digest("hex");
  const subject = (id: string) => "jd:" + cloud.parcelDetailRecordId("jd-order:", ownerId + ":" + id);
  assert.equal(subject("9100000000000001"), "jd:a45b08e7-2cae-5000-b11b-d70104482d4c");
  const session = { ownerId, endpointId: "scripting-parcel:" + "b".repeat(64), generation: 1,
    epoch: "11111111-2222-4333-8444-555555555555", nextSequence: 1, expressTitleClockSupported: true };
  const seed = (snapshot: unknown) => memory.set("file:/group/pipi-deliveries/parcel-cloud-sync-v1.json",
    JSON.stringify({ version: 1, scopes: { [scope]: snapshot } }));
  seed({ schemaVersion: 1, parcelCodeLinksSnapshot: true, session, cursor: 9, remote: {}, synced: {}, edits: {} });
  const read = () => cloud.readParcelCloudState(scope);
  return { cloud, scope, subject, session, ownerId, seed, read };
}

test("PDD image-only history backfills once, alongside independent name and estimate edits", async t => {
  const { current } = prepare(t);
  const { cloud, scope, seed, read, session } = await titleSyncFixture();
  const row = current();
  const pddImport = { ownerKey: "pdd-u1", orderId: "261126-0001", shippingId: "987654321" };
  const productImageURL = "https://img.pddpic.com/synthetic/keyboard.jpg";
  const pdd = enrichPlatformParcel({ ...row, pddImport, platformFields: undefined,
    identity: { ...row.identity, manuallyAdded: true, sourceProvider: undefined, orderId: undefined } },
    { source: "pinduoduo", waybill, productImageURL, shippingId: pddImport.shippingId }, NOW, undefined, pddImport.ownerKey);
  saveState({ ...loadState(), shipments: [pdd] }, NOW);
  const id = cloud.parcelDetailRecordId("parcel-metadata:", waybill);
  const capable = { ...session, jdOrderTitlesSupported: true, jdOrderImagesSupported: true, manualProductNamesSupported: true };
  seed({ ...read(), session: capable, jdOrderTitlesSnapshot: true, jdOrderImagesSnapshot: true, manualProductNamesSnapshot: true });
  const reconcile = () => {
    cloud.reconcileParcelCloudRecordsWithLocal(scope, NOW);
    return read().edits[id];
  };
  const edit = reconcile();
  assert.equal(edit?.payload?.productImageUrl, productImageURL);
  assert.equal(edit.payload.productName, undefined);
  assert.equal(edit.payload.deliveryEstimate, undefined);
  const queue = { ...read(), edits: { [id]: edit } };
  assert.equal(cloud.prepareParcelBatch({ ...queue, session: { ...queue.session!,
    jdOrderImagesSupported: undefined } }, randomUUID()).batch, undefined);
  const batch = cloud.prepareParcelBatch(queue, randomUUID()).batch!;
  assert.equal(batch?.includeExpressProductImage, true);
  assert.equal(batch.includeJdOrderImages, true);
  assert.equal(batch.includeJdOrderTitles, true);
  assert.equal(batch.includeExpressMetadata, true);
  seed(cloud.applyParcelReceipt({ ...read(), batch }, batch, { ...capable, enabled: true, schemaVersion: 1, ok: true,
    sequence: batch.sequence, nextSequence: batch.sequence + 1,
    results: [{ mutationId: edit.mutationId, recordId: id, revision: 10, deleted: false }] }, NOW));
  assert.equal(read().remote[id].payload?.productImageUrl, productImageURL);
  assert.equal(reconcile(), undefined);
  const saved = current();
  saveState({ ...loadState(), shipments: [{ ...saved, platformFields: { ...saved.platformFields!,
    title: { source: "pinduoduo", text: "Original" }, manualTitle: "Edited", manualTitleEditedAtMs: NOW,
    estimate: { source: "pinduoduo", text: "预计明天送达", capturedAtMs: NOW } } }] }, NOW);
  const update = reconcile();
  assert.equal(update?.payload?.productName, "Edited");
  assert.equal(update?.payload?.deliveryEstimate, "预计明天送达");
  assert.equal(update?.payload?.productImageUrl, undefined);
});

test("Cainiao pickup forecasts sync unchanged and yield to a live same-parcel Taobao estimate", async t => {
  const { current } = prepare(t);
  const { cloud, scope, seed, read, session } = await titleSyncFixture();
  const { sessionFromParcelResponse, upgradeParcelProjection } = await import("../services/parcel-cloud-pull-request");
  const text = "90%概率明天到代收点";
  const row = enrichPlatformParcel({ ...current(), platformFields: undefined }, { source: "cainiao", waybill, estimate: text }, NOW);
  saveState({ ...loadState(), shipments: [row] }, NOW);
  const id = cloud.parcelDetailRecordId("parcel-metadata:", waybill);
  const reconcile = () => {
    cloud.reconcileParcelCloudRecordsWithLocal(scope, NOW);
    return read().edits[id]?.payload;
  };
  assert.equal(reconcile()?.deliveryEstimate, undefined);
  const capable = sessionFromParcelResponse({ ...session, ok: true, schemaVersion: 1, enabled: true, cainiaoEstimatesSupported: true });
  const upgrade = upgradeParcelProjection({ ...read(), session: capable });
  assert.equal(cloud.parcelPullRequest(upgrade).includeCainiaoEstimates, true);
  seed(cloud.applyParcelPage(upgrade, upgrade, { ...capable, schemaVersion: 1, enabled: true, ok: true,
    mode: "snapshot", reset: true, cursor: 10, records: [], hasMore: false }));
  const incoming = reconcile()!;
  assert.equal(incoming.deliveryEstimate, text);
  assert.equal(cloud.prepareParcelBatch(read(), randomUUID()).batch?.includeCainiaoEstimates, true);
  const precise = { waybill, anchorAt: NOW - 20_000, deliveryEstimate: "预计明天送达", deliveryEstimateObservedAt: NOW };
  assert.equal(cloud.mergeParcelCloudMetadata(precise, incoming).deliveryEstimate, precise.deliveryEstimate);
  assert.equal(cloud.mergeParcelCloudMetadata(incoming, precise).deliveryEstimate, precise.deliveryEstimate);
});

test("a cloud Moto forecast keeps its clock ahead of Taobao and Cainiao until expiry", async t => {
  const { current } = prepare(t, false);
  const { cloud, scope, seed, read, session } = await titleSyncFixture();
  const { sessionFromParcelResponse, upgradeParcelProjection } = await import("../services/parcel-cloud-pull-request");
  const { parseCloudParcelDetails } = await import("../services/cloud-parcel-metadata");
  const { cachedPlatformFields } = await import("../services/platform-refresh-needs");
  const { detailPayloadConverged } = await import("../services/parcel-cloud-metadata");
  const original = current();
  const row = { ...original, identity: { ...original.identity, sourceProvider: "cainiao" }, platformFields: undefined };
  const promised = "预计明天送达";
  const station = "70%概率明天到菜鸟驿站";
  const local = enrichPlatformParcel(row, { source: "cainiao", waybill, estimate: promised }, NOW);
  saveState(emptyState(), NOW);
  saveState({ ...emptyState(), shipments: [local] }, NOW);
  const id = cloud.parcelDetailRecordId("parcel-metadata:", waybill);
  const payload = { waybill, anchorAt: NOW - 20_000, terminalAt: 0, deliveryEstimate: "预计今天送达",
    deliveryEstimateObservedAt: NOW - 10_000, deliveryEstimateSource: "moto" };
  const time = NOW + 86_400_000;
  const envelope = { recordId: id, type: "express_metadata", lifecycle: "active", revision: 1, deleted: false,
    historyAt: 0, changedAt: NOW, editedAt: NOW, payload } as const;
  const capable = sessionFromParcelResponse({ ...session, ok: true, schemaVersion: 1, enabled: true,
    cainiaoEstimatesSupported: true, motoEstimatesSupported: true });
  const upgrade = upgradeParcelProjection({ ...read(), session: capable });
  assert.equal(cloud.parcelPullRequest(upgrade).includeMotoEstimates, true);
  seed(cloud.applyParcelPage(upgrade, upgrade, { ...capable, schemaVersion: 1, enabled: true, ok: true,
    mode: "snapshot", reset: true, cursor: 10, records: [envelope], hasMore: false }));
  cloud.reconcileParcelCloudRecordsWithLocal(scope, NOW);
  assert.equal(cloud.parcelPullRequest(read()).includeMotoEstimates, true);
  assert.equal(read().edits[id]?.payload?.deliveryEstimate, undefined);
  const fields = cachedPlatformFields(loadState(), [current()], NOW);
  assert.equal(fields(current()).estimate, payload.deliveryEstimate);
  const metadata = parseCloudParcelDetails({ ok: true, metadata: payload }, waybill, NOW)?.metadata;
  assert.equal(metadata?.deliveryEstimateObservedAt, payload.deliveryEstimateObservedAt);
  for (const [source, label] of [["jingdong", "jd"], ["pinduoduo", "pdd"]] as const) {
    await t.test(`cloud Moto outranks a local ${source} promise until expiry`, () => {
      const receiver = enrichPlatformParcel(row, { source, waybill, estimate: "预计后天送达" }, NOW);
      const detail = displayedPlatformFields(receiver, NOW, metadata, undefined, true);
      assert.equal(detail.estimate, payload.deliveryEstimate);
      assert.equal(detail.etaSource, "v4_eta_cloud");
      assert.equal(cachedPlatformFields(loadState(), [receiver], NOW)(receiver).estimateSource, "moto");
      const fallback = displayedPlatformFields(receiver, time, metadata, undefined, true);
      assert.equal(fallback.estimate, promised);
      assert.equal(fallback.etaSource, label + "_eta");
      assert.equal(fallback.estimateSource, undefined);
    });
  }
  for (const estimate of [promised, station]) {
    const receiver = enrichPlatformParcel(row, { source: "cainiao", waybill, estimate }, NOW);
    assert.equal(displayedPlatformFields(receiver, NOW, metadata).estimate, payload.deliveryEstimate);
    assert.equal(displayedPlatformFields(receiver, time, metadata).estimate, estimate.replace("明天", "今天"));
    const plain = { waybill, anchorAt: payload.anchorAt, terminalAt: 0, deliveryEstimate: estimate, deliveryEstimateObservedAt: NOW };
    assert.deepEqual(cloud.mergeParcelCloudMetadata(payload, plain), payload);
    assert.deepEqual(cloud.mergeParcelCloudMetadata(plain, payload), payload);
    assert.equal(detailPayloadConverged(envelope, "express_metadata", payload, plain, NOW), true);
    const next = { ...plain, deliveryEstimateObservedAt: time };
    assert.deepEqual(cloud.mergeParcelCloudMetadata(payload, next), next);
  }
  const { createHash } = await import("node:crypto");
  const previousCrypto = globalThis.Crypto;
  Object.assign(globalThis, { Crypto: { ...previousCrypto,
    md5: (value: string) => ({ toHexString: () => createHash("md5").update(value).digest("hex") }) } });
  t.after(() => { Object.assign(globalThis, { Crypto: previousCrypto }); });
  const cookie = { ...cookies[0], name: "cookie2", domain: ".taobao.com" };
  savePlatformLogin("cainiao", "", { kind: "web", cookies: [cookie] }, "synthetic-cainiao-account", "Example");
  const generation = platformSession("cainiao")!.generation;
  notePlatformSync("cainiao", generation, NOW);
  t.after(() => clearPlatformLogin("cainiao", generation));
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async input => {
    const api = new URL(String(input)).searchParams.get("api")!;
    calls.push(api);
    return Response.json({ ret: ["SUCCESS"], data: { packages: [
      { mailNo: waybill, pkgSource: "TMALL", tradeId: "930000000002", expectTimeDesc: station },
    ] } });
  });
  await refreshPlatformParcels(() => {}, "pull", "cainiao");
  assert.ok(calls.some(api => api.endsWith("queryPdsPackageDataList")));
  assert.ok(!calls.includes("mtop.order.queryBoughtList") && !calls.includes("mtop.taobao.order.query.detailv2"));
});

test("Cainiao history replaces only a rejected cloud tile without reverting a manual name", async t => {
  const { current } = prepare(t);
  const { cloud, scope, seed, read, session } = await titleSyncFixture();
  const cookie = { ...cookies[0], name: "cookie2", domain: ".taobao.com" };
  savePlatformLogin("cainiao", "", { kind: "web", cookies: [cookie] }, "synthetic-cainiao-account");
  const generation = platformSession("cainiao")!.generation;
  t.after(() => clearPlatformLogin("cainiao", generation));
  const rejectedURL = "https://img.alicdn.com/synthetic/tile.jpg";
  const productImageURL = "https://img.alicdn.com/synthetic/goods.jpg";
  const row = current();
  const repaired = enrichPlatformParcel({ ...row, identity: { ...row.identity, sourceProvider: "cainiao" },
    platformFields: { waybill, waybillGeneration: 0, cainiaoImage: { generation, url: "", rejectedURL } } },
    { source: "cainiao", waybill, productImageURL }, NOW, generation);
  saveState({ ...loadState(), shipments: [repaired] }, NOW);
  const id = cloud.parcelDetailRecordId("parcel-metadata:", waybill);
  const capable = { ...session, jdOrderTitlesSupported: true, jdOrderImagesSupported: true, manualProductNamesSupported: true };
  const prior = { waybill, productName: "Edited", productNameObservedAt: NOW, productNameManual: true, anchorAt: NOW - 20_000 };
  const reconcile = (productImageUrl?: string) => {
    seed({ ...read(), session: { ...capable, cainiaoEstimatesSupported: true }, cainiaoEstimatesSnapshot: true, jdOrderTitlesSnapshot: true, jdOrderImagesSnapshot: true, manualProductNamesSnapshot: true,
      remote: { [id]: { recordId: id, type: "express_metadata", lifecycle: "active", revision: 3, deleted: false,
        payload: { ...prior, productImageUrl } } } });
    cloud.reconcileParcelCloudRecordsWithLocal(scope, NOW);
    return read().edits[id]?.payload;
  };
  assert.equal(displayedPlatformFields(current(), NOW, { ...prior, productImageURL: rejectedURL }).productImageURL, undefined);
  assert.equal(reconcile()?.productImageUrl, productImageURL);
  const correction = reconcile(rejectedURL);
  assert.equal(correction?.productImageUrl, productImageURL);
  assert.equal(correction?.replacesProductImageUrl, rejectedURL);
  assert.equal(correction?.productName, undefined);
  const merged = cloud.mergeParcelCloudMetadata({ ...prior, productImageUrl: rejectedURL }, correction!);
  assert.equal(merged.productName, "Edited");
  assert.equal(merged.productImageUrl, productImageURL);
  assert.ok(!("replacesProductImageUrl" in merged));
  const verified = "https://img.alicdn.com/synthetic/already-verified.jpg";
  assert.equal(cloud.mergeParcelCloudMetadata({ ...prior, productImageUrl: verified }, correction!).productImageUrl, verified);
  assert.equal(reconcile(productImageURL), undefined);
  assert.equal(reconcile("https://img.alicdn.com/synthetic/already-verified.jpg"), undefined);
});

for (const [name, priorAt, currentAt, incoming, expectedAt, expected] of [
  ["tie correction", -4000, -4000, "Correction", -4000, "Correction"],
  ["earlier same", -3000, -6000, "Prior", -6000, "Prior"],
  ["later same", -6000, -3000, "Prior", -6000, "Prior"],
  ["later change", -6000, -3000, "Correction", -3000, "Correction"],
  ["earlier change", -3000, -6000, "Correction", -3000, "Prior"],
  ["clock upgrade", 0, -4000, "Correction", -4000, "Correction"],
  ["undated fallback", -4000, 0, "Correction", -4000, "Prior"],
] as const) {
  test("title sync, save and detail agree on " + name, async t => {
    const { current } = prepare(t);
    const { cloud, scope, seed, read } = await titleSyncFixture();
    const prior = { waybill, anchorAt: NOW - 20_000, productName: "Prior",
      ...(priorAt ? { productNameObservedAt: NOW + priorAt } : {}) };
    const payload = { waybill, anchorAt: prior.anchorAt, productName: incoming,
      ...(currentAt ? { productNameObservedAt: NOW + currentAt } : {}) };
    const row = current();
    saveState({ ...loadState(), shipments: [{ ...row,
      platformFields: { waybill, waybillGeneration: 0, cloudProductName: prior.productName,
        cloudProductNameObservedAtMs: prior.productNameObservedAt } }] }, NOW);
    const recordId = cloud.parcelDetailRecordId("parcel-metadata:", waybill);
    seed({ ...read(), remote: { [recordId]: { recordId, type: "express_metadata", revision: 1, changedAt: NOW,
      editedAt: NOW, lifecycle: "active", historyAt: 0, deleted: false, payload } } });
    cloud.reconcileParcelCloudRecordsWithLocal(scope, NOW);
    const merged = cloud.mergeParcelCloudMetadata(prior, payload);
    assert.equal(merged.productName, expected);
    assert.equal(merged.productNameObservedAt, NOW + expectedAt);
    const saved = current();
    assert.equal(saved.platformFields?.cloudProductName, expected);
    assert.equal(saved.platformFields?.cloudProductNameObservedAtMs, NOW + expectedAt);
    assert.equal(displayedPlatformFields(saved, NOW).title, expected);
    assert.equal(displayedPlatformFields(saved, NOW, payload).title, expected);
  });
}

test("manual title synchronization preserves intent and stops once the peer edit wins", async t => {
  const { current } = prepare(t);
  const { cloud, scope, session, seed, read } = await titleSyncFixture();
  const { setShipmentProductName } = await import("../services/storage");
  const { sessionFromParcelResponse, upgradeParcelProjection, needsParcelProjectionUpgrade } =
    await import("../services/parcel-cloud-pull-request");
  const edited = setShipmentProductName(current(), "Device A", NOW - 4000).shipments[0];
  const recordId = cloud.parcelDetailRecordId("parcel-metadata:", waybill);
  const remote = (extra = {}) => ({ [recordId]: { recordId, type: "express_metadata", revision: 1, changedAt: NOW,
    editedAt: NOW, lifecycle: "active", historyAt: 0, deleted: false,
    payload: { waybill, anchorAt: NOW - 20_000, productName: "Automated", productNameObservedAt: NOW - 2000,
      deliveryEstimate: "预计明天送达", deliveryEstimateObservedAt: NOW, ...extra } } });
  const upgraded = { ...read(), session: sessionFromParcelResponse({ ok: true, schemaVersion: 1, enabled: true,
    ...session, manualProductNamesSupported: true }) };
  assert.equal(needsParcelProjectionUpgrade(upgraded), true);
  const snap = upgradeParcelProjection(upgraded);
  assert.equal(needsParcelProjectionUpgrade(snap), false);
  assert.equal(cloud.parcelPullRequest(snap).includeManualProductNames, true);
  seed({ ...snap, cursor: 3, remote: remote() });
  cloud.reconcileParcelCloudRecordsWithLocal(scope, NOW);
  const pending = read();
  const batch = cloud.prepareParcelBatch(pending, randomUUID()).batch!;
  assert.equal(batch.includeManualProductNames, true);
  const change = batch.mutations.find(m => m.recordId === recordId)!;
  assert.equal(change.payload?.productName, "Device A");
  assert.equal(change.payload?.productNameManual, true);
  assert.equal(cloud.prepareParcelBatch({ ...pending, session }, randomUUID()).batch, undefined);
  assert.equal(displayedPlatformFields(edited, NOW).title, "Device A");
  for (const [productName, productNameObservedAt] of [["Device A", NOW - 4000], ["Device B", NOW - 1000]] as const) {
    seed({ ...snap, cursor: 4, remote: remote({ productName, productNameObservedAt, productNameManual: true }) });
    cloud.reconcileParcelCloudRecordsWithLocal(scope, NOW);
    assert.equal(current().platformFields?.manualTitle, "Device A");
    assert.equal(displayedPlatformFields(current(), NOW).title, productName);
    assert.equal(read().edits[recordId], undefined);
  }
  const restored = setShipmentProductName(current(), "Device A", NOW).shipments[0];
  assert.equal(displayedPlatformFields(restored, NOW).title, "Device A");
  const cleared = setShipmentProductName(restored, "", NOW + 1).shipments[0];
  const provider = { ...cleared, platformFields: { ...cleared.platformFields!,
    title: { text: "Current source", source: "jingdong" as const } } };
  assert.equal(displayedPlatformFields(provider, NOW + 1).title, "Current source");
  assert.equal(displayedPlatformFields(cleared, NOW + 1).title, undefined);
});

test("estimate origins are negotiated independently from Moto and round-trip with the selected observation", async t => {
  const { current } = prepare(t);
  const { cloud, scope, seed, read, session } = await titleSyncFixture();
  const { sessionFromParcelResponse, upgradeParcelProjection, parcelProjectionAccepts, parcelProjection } =
    await import("../services/parcel-cloud-pull-request");
  const { parseCloudParcelDetails } = await import("../services/cloud-parcel-metadata");
  const { detailPayloadConverged } = await import("../services/parcel-cloud-metadata");
  const original = { ...current(), platformFields: undefined };
  const forecast = "90%概率明天到代收点";
  const row = enrichPlatformParcel(original, { source: "cainiao", waybill, estimate: forecast }, NOW);
  saveState({ ...loadState(), shipments: [row] }, NOW);
  const id = cloud.parcelDetailRecordId("parcel-metadata:", waybill);
  const capable = sessionFromParcelResponse({ ...session, ok: true, schemaVersion: 1, enabled: true,
    cainiaoEstimatesSupported: true, estimateOriginsSupported: true });
  const unpinned = { ...read(), session: capable };
  assert.equal(cloud.parcelPullRequest(unpinned).includeEstimateOrigins, undefined);
  const upgraded = upgradeParcelProjection(unpinned);
  const request = cloud.parcelPullRequest(upgraded);
  assert.equal(request.includeEstimateOrigins, true);
  assert.equal(request.includeMotoEstimates, undefined);
  const previous = { waybill, anchorAt: NOW - 20_000, deliveryEstimate: forecast, deliveryEstimateObservedAt: NOW };
  const envelope = { recordId: id, type: "express_metadata", lifecycle: "active", revision: 1, deleted: false,
    historyAt: 0, changedAt: NOW, editedAt: NOW, payload: previous } as const;
  seed(cloud.applyParcelPage(upgraded, upgraded, { ...capable, schemaVersion: 1, enabled: true, ok: true,
    mode: "snapshot", reset: true, cursor: 10, records: [envelope], hasMore: false }));
  cloud.reconcileParcelCloudRecordsWithLocal(scope, NOW);
  const batch = cloud.prepareParcelBatch(read(), randomUUID()).batch;
  assert.equal(batch?.includeEstimateOrigins, true);
  const payload = batch!.mutations[0].payload!;
  assert.equal(payload.deliveryEstimateSource, "cn");
  assert.equal(payload.deliveryEstimateObservedAt, NOW);
  assert.equal(detailPayloadConverged(envelope, "express_metadata", previous, payload, NOW), false);
  const merged = cloud.mergeParcelCloudMetadata(previous, payload);
  assert.equal(merged.deliveryEstimateSource, "cn");
  assert.equal(detailPayloadConverged(envelope, "express_metadata", merged, payload, NOW), true);
  const negotiated = parcelProjection(upgraded, capable);
  assert.equal(parcelProjectionAccepts(negotiated, payload), true);
  assert.equal(parcelProjectionAccepts(negotiated, { ...payload, deliveryEstimateSource: "tb" }), false);
  const metadata = parseCloudParcelDetails({ ok: true, metadata: merged }, waybill, NOW)?.metadata;
  assert.equal(displayedPlatformFields(original, NOW, metadata, undefined, true).etaSource, "cn_eta_cloud");
  assert.equal(displayedPlatformFields(current(), NOW, metadata, undefined, true).etaSource, "cn_eta");
});

test("parcel diagnostics use the selected field, not the platform owning the shipment or a guess for old estimates", async t => {
  const { current } = prepare(t);
  const { parseCloudParcelDetails } = await import("../services/cloud-parcel-metadata");
  const original = { ...current(), platformFields: undefined };
  const forecast = "预计明天送达";
  const remote = { waybill, anchorAt: NOW - 20_000, deliveryEstimate: forecast, deliveryEstimateObservedAt: NOW,
    productName: "Example product", productNameObservedAt: NOW };
  const cloud = (deliveryEstimateSource?: string) =>
    parseCloudParcelDetails({ ok: true, metadata: { ...remote, deliveryEstimateSource } }, waybill, NOW)?.metadata;
  const legacy = { ...original, platformFields: { waybill, waybillGeneration: 0,
    estimate: { text: forecast, source: "cainiao" as const, capturedAtMs: NOW } } };
  assert.equal(displayedPlatformFields(legacy, NOW, undefined, undefined, true).etaSource, "eta");
  for (const provider of [undefined, "tb", "cn", "jd", "pdd", "moto"]) {
    const selected = displayedPlatformFields(original, NOW, cloud(provider), undefined, true);
    assert.equal(selected.etaSource, provider === "moto" ? "v4_eta_cloud" : provider ? provider + "_eta_cloud" : "eta_cloud");
    assert.equal(selected.titleSource, "title_cloud");
  }
  for (const [source, label] of [["jingdong", "jd"], ["pinduoduo", "pdd"], ["cainiao", "cn"]] as const) {
    const local = enrichPlatformParcel(original, { source, waybill, title: "Example product", estimate: forecast }, NOW);
    const chosen = displayedPlatformFields(local, NOW, cloud("tb"), undefined, true);
    assert.equal(chosen.etaSource, label + "_eta");
    assert.equal(chosen.titleSource, label + "_title");
  }
  const local = enrichPlatformParcel(original, { source: "cainiao", waybill, estimate: "70%概率明天到菜鸟驿站" }, NOW);
  assert.equal(displayedPlatformFields(local, NOW, cloud("tb"), undefined, true).etaSource, "tb_eta_cloud");
  assert.equal(displayedPlatformFields(local, NOW, cloud("moto"), undefined, true).etaSource, "v4_eta_cloud");
});

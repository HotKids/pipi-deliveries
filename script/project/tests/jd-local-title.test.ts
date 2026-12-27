import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { runInNewContext } from "node:vm";
import { randomUUID } from "node:crypto";
import { memory, NOW } from "./state-storage-mock";
import type { Shipment } from "../models";
import { clearPlatformLogin, platformSession, savePlatformLogin } from "../services/platform-accounts";
import { displayedPlatformFields } from "../services/platform-parcel-merge";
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

function prepare(t: TestContext, knownOrder = true, shopping = false) {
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
  if (!shopping) {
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
    summary: "", pageOrder: order, last: undefined as { orders: {
      skuId: string; shopId: string; state: string; awaitingDelivery: boolean;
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
    data.last = runInNewContext("(() => {" + script + "})()", {
      window, URLSearchParams, URL, location: new URL(detail
        ? "https://trade.m.jd.com/order/deal_wuliu_jdm.shtml?dealId=" + data.pageOrder : "https://o.m.jd.com/list"),
      document: {
        body: { innerText: detail ? data.body : "" }, getElementById: () => app, querySelectorAll: () => [],
        querySelector: (selector: string) => selector.includes("Summary-module") && data.summary ? summary : null,
      },
    });
    if (detail) pages.beforeReply();
    return data.last ?? { state: "ok" };
  };
  return { pages, current, data };
}

test("JD fills a missing order title from the same delivery tab without replacing the first card", async t => {
  const { data, current, pages } = shoppingOrder(t);
  data.primary = [{ orderId: order, orderStatusShow: "First state" }];
  data.waiting = [{ orderId: order, shopId: "307", wareInfoList: [
    { wname: "Extra", isGift: 1 }, { wareName: "Main", wareId: "701", isMain: true },
  ] }];
  await refreshPlatformParcels(() => {}, "manual", "jingdong");
  assert.equal(displayedPlatformFields(current()).title, "Main");
  assert.deepEqual(pages.details, []);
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

import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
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

function prepare(t: TestContext, knownOrder = true) {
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
  saveState({ ...emptyState(), shipments: [row] }, NOW);
  const current = () => visibleShipments(loadState())[0];
  const pages = {
    lists: 0, details: [] as string[], polls: 0, title: "Local product", delayed: false,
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
  assert.equal(displayedPlatformFields(current()).title, "Cloud product");
  assert.ok(displayedPlatformFields(current()).estimate);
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

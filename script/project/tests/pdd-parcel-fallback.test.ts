import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { runInNewContext } from "node:vm";
import { memory, NOW } from "./state-storage-mock";
import { evaluateShipmentRowHeader } from "./platform-refresh-fixture";
import { platformSession, savePlatformLogin } from "../services/platform-accounts";
import { refreshParcelDetailFields } from "../services/parcel-detail-fields";
import { pddParcelDetails, PddDetailCapture } from "../services/pdd-parcel-details";
import { shipmentDetailPhoneTail } from "../services/status";
import { pddParcelProductImage } from "../services/platform-parcel-merge";
import type { PlatformParcel } from "../services/platform-parcel-data";
import { OperationTimeoutError } from "../services/deadline";
import { fetchPddParcelDetails, fetchPddOrderPhones } from "../services/platform-web-parcels";
import { mergeParcelCloudPddLink } from "../services/parcel-cloud-metadata";
import { savePlatformParcelData, saveState, loadState } from "../services/storage";
import { registerProjectionViewportHost } from "../services/projection-viewport";

const order = "260101-0000000123456";
const shippingId = "4242";
const waybill = "YT0000000000095";
const shipping = { tracking_number: waybill, shipping_id: shippingId, order_sn: order,
  time_forecast: { time_forecast_desc: "预计明天送达" }, traces: [{ time: "10:20", info: "Synthetic scan" }] };

const orderHistory = [
  ["14:12:49", "商家已发货，正在通知中通快递取件"], ["14:12:33", "您的订单已打包完成"],
  ["14:12:32", "您的订单已验货完成"], ["07:20:18", "您的订单开始拣货"],
  ["07:20:17", "您的订单已打单完成"], ["00:16:20", "订单确认，已通知商家配货"],
  ["00:14:57", "您已提交订单，请等待系统确认"],
].map(([time, info]) => ({ time: "2026-09-07 " + time, info }));
const dispatched = Date.parse("2026-09-07T14:12:49+08:00");
const inTransit = [
  { time: "2026-09-07 20:00:29", traceStatusTip: "运输中", info: "Synthetic departure" },
  { time: "2026-09-07 19:55:15", info: "Synthetic arrival" },
  { ...orderHistory[0], traceStatusTip: "已发货" }, ...orderHistory.slice(1),
];

function scenario(t: TestContext, options: {
  orderHistory?: "none" | "single" | "direct";
  extra?: Record<string, unknown>; orderExtra?: Record<string, unknown>; split?: () => unknown;
  savedRow?: boolean; direct?: boolean; partial?: (fields: PlatformParcel) => void;
  billMs?: number; orderMs?: number; needsTraces?: boolean; wrongPackage?: Partial<typeof shipping>;
  verification?: boolean; abort?: boolean; imageOnly?: boolean; detail?: Record<string, unknown>;
} = {}) {
  memory.clear();
  let clock = NOW;
  const visits: string[] = [];
  const reads: string[] = [];
  t.mock.method(UUID, "string", randomUUID);
  t.mock.method(Date, "now", () => clock);
  const controller = new AbortController();
  const cookie = { domain: ".yangkeduo.com", path: "/", isSecure: true, isHTTPOnly: true, isSessionOnly: false };
  savePlatformLogin("pinduoduo", "", { kind: "web", cookies: [
    { ...cookie, name: "PDDAccessToken", value: "synthetic" },
    ...(options.direct || options.orderHistory ? [{ ...cookie, name: "pdd_user_id", value: "4242" }] : []),
  ] }, "synthetic");
  if (options.orderHistory) t.mock.method(globalThis, "fetch", async (url: string) => {
    if (new URL(url).pathname === "/orders.html") return new Response("window.rawData=" + JSON.stringify({
      hasMore: false, orders: [{ ...shipping, traces: orderHistory.slice(0, 1), shipping_time: dispatched / 1000,
        order_goods: [{ goods_name: "Synthetic parcel", thumb_url: "https://img.pddpic.com/direct.jpg" }] }],
    }));
    if (options.orderHistory === "direct" && new URL(url).searchParams.get("_t_module_name") === "assistant_waybill") {
      return new Response("window.rawData=" + JSON.stringify({ store: { traceData: {
        shipping: { ...shipping, traces: orderHistory.slice(0, 1) },
      } } }));
    }
    return Response.json({}, { status: 503 });
  });
  if (options.direct || options.split) t.mock.method(globalThis, "fetch", async (url: string) => {
    if (new URL(url).pathname === "/proxy/api/api/express/split/pack") {
      reads.push(url);
      return new Response(JSON.stringify(options.split?.()));
    }
    return new Response("window.rawData=" + JSON.stringify({ store: { traceData: {
      shipping: { ...shipping, time_forecast: options.extra ? shipping.time_forecast : null,
        goods_name: "Synthetic parcel", thumb_url: "https://img.pddpic.com/direct.jpg" }, ...options.extra,
    } } }));
  });
  const original = globalThis.WebViewController;
  registerProjectionViewportHost({ mount: async () => true, unmount: () => {} });
  t.after(() => {
    Object.assign(globalThis, { WebViewController: original });
    memory.clear();
  });
  Object.assign(globalThis, { WebViewController: class {
    cookies: Cookie[] = [];
    capture = "";
    page = new URL("about:blank");
    async setCookie(value: Cookie) { this.cookies.push(value); return true; }
    async getAllCookies() { return this.cookies; }
    async addUserScript({ source }: { source: string }) { this.capture = source; return "ok"; }
    async loadURL(url: string) {
      this.page = new URL(url);
      const module = this.page.searchParams.get("_t_module_name")!;
      visits.push(module);
      clock += (module === "assistant_waybill" ? options.billMs : options.orderMs) || 0;
      if (options.abort) controller.abort();
      return true;
    }
    async evaluateJavaScript(script: string) {
      const byOrder = this.page.searchParams.get("_t_module_name") === "goods_express";
      const data = { ...(byOrder ? options.orderExtra : options.extra), shipping: { ...shipping, ...options.wrongPackage,
        ...(options.orderHistory ? { traces: byOrder ? options.orderHistory === "direct" ? inTransit : orderHistory : options.orderHistory === "none" ? [] : orderHistory.slice(0, 1) } : {}),
        ...(options.imageOnly ? { thumb_url: "https://img.pddpic.com/synthetic.jpg" } : {}) } };
      class Request {
        status = 200;
        listener = () => {};
        constructor(public responseURL: string, public responseType: string) {}
        addEventListener(_name: string, fn: () => void) { this.listener = fn; }
        send() { this.listener(); }
        get response() { reads.push("json"); return data; }
        get responseText() { reads.push("text"); return JSON.stringify(data); }
      }
      const window = {
        top: {} as unknown, XMLHttpRequest: Request, rawData: { data: options.detail },
        fetch: async (url: string) => ({ ok: true, url, clone() {
          reads.push(url);
          return { text: async () => JSON.stringify(data) };
        } }),
      };
      window.top = window;
      const context = { window, location: this.page, URL, URLSearchParams, XMLHttpRequest: Request,
        document: { body: { innerText: options.verification ? "安全验证" : "" }, readyState: "complete",
          querySelectorAll: () => [] } };
      runInNewContext(this.capture, context);
      if (byOrder) {
        for (const url of ["/proxy/api/other", "/proxy/api/order/other/shipping", "https://invalid.example/other"]) {
          await window.fetch(url);
          new Request(url, "json").send();
          new Request(url, "text").send();
        }
        await window.fetch("/proxy/api/order/" + order + "/shipping");
      } else if (options.needsTraces || options.imageOnly) {
        new Request("/proxy/api/api/express/shipping/track?shipping_id=" + shippingId +
          "&tracking_number=" + waybill, "json").send();
      }
      const value = runInNewContext("(() => {" + script + "})()", context);
      if (value?.state === "pending") clock += byOrder ? 5_100 : 3_100;
      return value && JSON.parse(JSON.stringify(value));
    }
    dispose() {}
  } });
  if (options.orderHistory) return { result: Promise.resolve(undefined), visits, reads, phones: Promise.resolve({}) };
  if (options.savedRow) {
    const timeMs = NOW - 1000;
    const timeText = "2026-09-08 13:59:59";
    const ownerKey = platformSession("pinduoduo")!.ownerKey;
    saveState({ ...loadState(), shipments: [{
      identity: { id: "fixture", bindingSource: null, sourceOwner: "manual", sourceId: waybill, phoneTail: options.extra || options.orderExtra ? "4242" : "",
        courierCode: "YTO", companyName: "YTO", manuallyAdded: true, createdAtMs: NOW - 20_000 },
      timeline: { provider: "picker", waybill, courierCode: "YTO", companyName: "YTO", semantic: "TRANSIT",
        statusEventAtMs: timeMs, latestTimeText: timeText, latestDetail: "Synthetic",
        tracks: [{ timeMs, timeText, detail: "Synthetic", statusCode: "", raw: {} }], successAtMs: timeMs },
      updatedAtMs: timeMs, pddImport: { ownerKey, orderId: order, shippingId },
    }] }, NOW);
    const result = refreshParcelDetailFields(loadState().shipments[0]!, () => true, loadState, controller.signal, true)
      .then(() => undefined);
    return { result, visits, reads, phones: Promise.resolve({}) };
  }
  if (options.detail) {
    const phones = fetchPddOrderPhones(platformSession("pinduoduo")!, order, waybill, () => true, controller.signal);
    return { result: Promise.resolve(undefined), phones, visits, reads };
  }
  const result = fetchPddParcelDetails(platformSession("pinduoduo")!, shippingId, waybill, !!options.direct,
    !options.imageOnly, !!options.imageOnly || !!options.direct, () => true, controller.signal, options.needsTraces,
    undefined, order, options.partial);
  return { result, visits, reads, phones: Promise.resolve({}) };
}

for (const [existing, source] of [[false, "none"], [false, "single"], [true, "direct"]] as const) {
  test("PDD order history replaces the list summary on " + (existing ? "an existing parcel" : "discovery") + ": " + source, async t => {
    const { visits } = scenario(t, { orderHistory: source, needsTraces: true });
    const { seedRecognizedCarriers } = await import("./carrier-recognition-seed");
    const { refreshPlatformParcels, waitForPddImportContinuationsForTest } = await import("../services/platform-parcel-sync");
    const { selectShipmentDetailPresentation } = await import("../services/shipment-policy");
    const { pddExpressRecord } = await import("../services/parcel-cloud-pdd");
    const { emptyState, visibleShipments } = await import("../services/storage");
    const { pendingManualPreviewShipment } = await import("../services/manual-preview");
    const { SCRIPT_BINDING_SOURCE } = await import("../services/script-source");
    const { withPddOrderEvidence } = await import("../services/platform-parcel-merge");
    const pending = pendingManualPreviewShipment({ id: SCRIPT_BINDING_SOURCE + ":" + waybill, source: SCRIPT_BINDING_SOURCE,
      waybill, phoneTail: "", courierCode: "YTO", companyName: "YTO", createdAtMs: dispatched, lastAttemptAtMs: dispatched, attempts: 1 });
    const pddImport = { ownerKey: platformSession("pinduoduo")!.ownerKey, orderId: order, shippingId };
    saveState({ ...emptyState(), shipments: existing ? [withPddOrderEvidence({ ...pending, pddImport }, null, dispatched, NOW)] : [] }, NOW);
    seedRecognizedCarriers({ [waybill]: "YTO" }, NOW);
    const read = async () => {
      const result = await refreshPlatformParcels(() => {}, "manual", "pinduoduo");
      await waitForPddImportContinuationsForTest();
      return result.added;
    };
    assert.equal(await read(), 1);
    const rows = visibleShipments(loadState());
    assert.equal(rows.length, 1);
    const row = rows[0]!;
    const history = existing ? inTransit : orderHistory;
    const semantic = existing ? "TRANSIT" : "SHIPPED";
    assert.equal(row.timeline.semantic, semantic);
    assert.equal(row.timeline.structuredStatus, true);
    assert.equal(row.timeline.statusEventAtMs, existing ? Date.parse("2026-09-07T20:00:29+08:00") : dispatched);
    assert.equal(evaluateShipmentRowHeader(row).eventTime, history[0].time.slice(0, 16));
    assert.deepEqual(selectShipmentDetailPresentation(row).tracks.map(node => node.detail), history.map(node => node.info));
    const outgoing = pddExpressRecord(row, waybill, row.timeline.semantic, dispatched, 0, NOW, true);
    assert.equal(outgoing.payload.pddDispatchText, orderHistory[0].info);
    assert.equal(outgoing.payload.pddDispatchAt, dispatched);
    assert.equal(await read(), 0);
    assert.equal(visits.filter(page => page === "goods_express").length, 1);
    const reopened = visibleShipments(loadState())[0]!;
    assert.equal(selectShipmentDetailPresentation(reopened).tracks.length, history.length);
    assert.equal(reopened.timeline.semantic, semantic);
    assert.equal(evaluateShipmentRowHeader(reopened).eventTime, history[0].time.slice(0, 16));
  });
}

test("partial direct fields survive a failed page in persisted parcel details", async t => {
  const { result, visits } = scenario(t, { savedRow: true, direct: true, verification: true });
  await result;
  assert.deepEqual(visits, ["assistant_waybill"]);
  const parcel = loadState().shipments[0]!;
  assert.equal(parcel.platformFields?.title?.text, "Synthetic parcel");
  assert.equal(pddParcelProductImage(parcel), "https://img.pddpic.com/direct.jpg");
});

test("partial direct fields commit before verification interrupts the remaining forecast", async t => {
  const saved: PlatformParcel[] = [];
  const { result, visits } = scenario(t, { direct: true, verification: true, partial: fields => { saved.push(fields); } });
  await assert.rejects(result, { reason: "verification" });
  assert.deepEqual(visits, ["assistant_waybill"]);
  assert.deepEqual(saved.map(row => [row.title, row.productImageURL]), [["Synthetic parcel", "https://img.pddpic.com/direct.jpg"]]);
});

test("partial direct fields only ask the page for the missing forecast", async t => {
  const saved: PlatformParcel[] = [];
  const { result, visits } = scenario(t, { direct: true, needsTraces: true, partial: fields => { saved.push(fields); } });
  const page = await result;
  assert.equal(saved[0]?.traces?.length, 1);
  assert.equal(page?.estimate, "预计明天送达");
  assert.equal(page?.traces, undefined);
  assert.equal(page?.title, undefined);
  assert.equal(page?.productImageURL, undefined);
  assert.deepEqual(visits, ["assistant_waybill"]);
});

test("partial direct discovery keeps the original image and title while adding a forecast", async t => {
  const parcel = await scenario(t, { direct: true, imageOnly: false, needsTraces: true }).result;
  assert.equal(parcel?.estimate, "预计明天送达");
  assert.equal(parcel?.title, "Synthetic parcel");
  assert.equal(parcel?.productImageURL, "https://img.pddpic.com/direct.jpg");
  assert.equal(parcel?.traces?.length, 1);
});

test("a slow waybill navigation falls back to a matching order within the shared deadline", async t => {
  const { result, visits } = scenario(t, { billMs: 3_100 });
  assert.equal((await result)?.estimate, "预计明天送达");
  assert.deepEqual(visits, ["assistant_waybill", "goods_express"]);
});

test("waybill-only traces can arrive later than the estimate-only deadline", async t => {
  const { result, visits } = scenario(t, { billMs: 4_100, needsTraces: true });
  assert.deepEqual((await result)?.traces, shipping.traces);
  assert.deepEqual(visits, ["assistant_waybill"]);
});

test("order capture skips unrelated fetch and XHR bodies before cloning or reading them", async t => {
  const { result, reads } = scenario(t);
  assert.equal((await result)?.estimate, "预计明天送达");
  assert.deepEqual(reads, ["/proxy/api/order/" + order + "/shipping"]);
});

test("a timed-out waybill cannot acquire a new eight-second budget on order navigation", async t => {
  const { result, visits } = scenario(t, { billMs: 3_100, orderMs: 5_000 });
  await assert.rejects(result, OperationTimeoutError);
  assert.equal(visits.length, 2);
});

for (const key of ["tracking_number", "shipping_id", "order_sn"] as const) {
  test("reject an order response with a mismatching " + key, async t => {
    const { result, visits } = scenario(t, { billMs: 3_100, wrongPackage: { [key]: "999999" } });
    await assert.rejects(result, OperationTimeoutError);
    assert.equal(visits.length, 2);
  });
}

test("image-only capture verifies the order without visiting the estimate page", async t => {
  const { result, visits } = scenario(t, { imageOnly: true });
  assert.equal((await result)?.productImageURL, "https://img.pddpic.com/synthetic.jpg");
  assert.deepEqual(visits, ["assistant_waybill"]);
});

test("image-only capture cannot save another order on the same waybill", async t => {
  const { result, visits } = scenario(t, { imageOnly: true, wrongPackage: { order_sn: order + "1" } });
  await assert.rejects(result, OperationTimeoutError);
  assert.deepEqual(visits, ["assistant_waybill"]);
});

test("verification blocks order fallback", async t => {
  const { result, visits } = scenario(t, { verification: true });
  await assert.rejects(result, { reason: "verification" });
  assert.deepEqual(visits, ["assistant_waybill"]);
});

test("aborting a timed-out request blocks order fallback", async t => {
  const { result, visits } = scenario(t, { billMs: 3_100, abort: true });
  await assert.rejects(result);
  assert.deepEqual(visits, ["assistant_waybill"]);
});

const protectedText = "隐私号码 10000000000-0042 联系您";
const detail = (text: string) => ({
  orderSn: order, trackingNumber: waybill, expressInfo: { trackingNumber: waybill },
  addressModule: { mobile: "10000001111", privacyNumberCellBar: {
    typeValue: JSON.stringify({ title: "隐私号码保护中", text }),
  } },
});
for (const [name, data, expected] of [
  ["matching protection dialog", detail(protectedText), "0042"],
  ["different order", { ...detail(protectedText), orderSn: order + "0" }, ""],
  ["conflicting waybill", { ...detail(protectedText), expressInfo: { trackingNumber: waybill + "0" } }, ""],
  ["ambiguous extension", detail(protectedText + protectedText.replace("0042", "0053")), ""],
  ["ordinary recipient phone", detail("10000001111"), ""],
  ["extra digits", detail("隐私号码 10000000000-12345"), ""],
] as const) {
  test("PDD order routing: " + name, async t => {
    const resolved = await scenario(t, { detail: data }).phones;
    assert.equal(("privacyExtension" in resolved && resolved.privacyExtension) || "", expected);
  });
}

for (const [name, fields, expected] of [
  ["both on one order", detail(protectedText), { privacyExtension: "0042", recipientTail: "1111" }],
  ["no relay", { addressModule: { maskedMobile: "138****0032" } }, { recipientTail: "0032" }],
  ["snake case", { masked_mobile: "138****0032" }, { recipientTail: "0032" }],
  ["international prefix", { mobile: "+86 138 **** 0032" }, { recipientTail: "0032" }],
  ["unrelated phone", { postmanInfo: { phone: "138****0032" } }, {}],
  ["conflicting recipient", { ...detail(protectedText), maskedMobile: "138****0032" }, { privacyExtension: "0042" }],
  ["only two digits", { maskedMobile: "138******32" }, {}],
  ["switched order", { ...detail(protectedText), orderSn: order + "0" }, {}],
  ["different parcel", { ...detail(protectedText), trackingNumber: waybill + "0" }, {}],
] as const) {
  test("PDD address fields: " + name, async t => {
    const data = { orderSn: order, trackingNumber: waybill, ...fields };
    assert.deepEqual(await scenario(t, { detail: data }).phones, expected);
  });
}

test("PDD detail displays the receipt address suffix independently of the routing extension", async t => {
  const { result, visits } = scenario(t, { savedRow: true, detail: detail(protectedText), needsTraces: true });
  await result;
  const row = loadState().shipments[0]!;
  assert.equal(shipmentDetailPhoneTail(row), "1111");
  assert.equal(row.pddImport?.privacyExtension, "0042");
  assert.equal(visits.filter(page => !page).length, 1);
  assert.ok(!JSON.stringify(row).includes("10000001111"));
});

test("PDD privacy extension locks first verified value across cloud merge and local detail saves", t => {
  memory.clear();
  t.mock.method(Date, "now", () => NOW);
  const previous = { waybill, anchorAt: NOW - 10_000, observedAt: NOW - 5_000, shippingId, privacyExtension: "0042" };
  const competing = { waybill, anchorAt: NOW - 10_000, observedAt: NOW - 1_000, shippingId, privacyExtension: "9876" };
  assert.equal(mergeParcelCloudPddLink(previous, competing).privacyExtension, "0042");
  const replacedShip = { waybill, anchorAt: NOW - 10_000, observedAt: NOW, shippingId: "991" };
  assert.equal(mergeParcelCloudPddLink(previous, replacedShip).privacyExtension, undefined);

  const shipment = {
    identity: {
      id: `oppo:manual:${waybill}`, bindingSource: "oppo" as const, sourceOwner: "manual", sourceId: waybill,
      phoneTail: "", courierCode: "SF", companyName: "顺丰速运", manuallyAdded: true, createdAtMs: NOW - 10_000,
    },
    timeline: {
      waybill, courierCode: "SF", companyName: "顺丰速运", semantic: "IN_TRANSIT" as const,
      statusText: "运输中", summary: "运输中", structuredStatus: true, statusEventAtMs: NOW - 5_000,
      latestEventAtMs: NOW - 5_000, tracks: [], source: "k100" as const,
    },
    sourceTimeline: null, manualTimelines: [], route: null, updatedAtMs: NOW - 5_000,
    pddImport: { ownerKey: "pdd-owner", orderId: order, shippingId, privacyExtension: "0042" },
  };
  saveState({ ...loadState(), shipments: [shipment] });
  const observed = loadState();
  const after = savePlatformParcelData({
    observed, owner: "pdd-owner", detailTarget: observed.shipments[0], current: () => true,
    parcels: [{ source: "pinduoduo", waybill, shippingId, privacyExtension: "9876" }],
  }).state;
  assert.equal(after.shipments[0]?.pddImport?.privacyExtension, "0042");
});

const codeImage = "https://img.pddpic.com/synthetic.jpg";
const jump = "/split.html?tracking_number=" + waybill + "&shipping_id=4242&jump_type=2&partial_shipment_period=1&ignored=canary";
const extra = {
  sign_code_info: { sign_code: "0021", pic_url: codeImage },
  postmanInfo: { name: "Synthetic courier", phone: "13800000000" },
  packageInfoJumpUrl: jump,
};
const first = { tracking_number: waybill, shipping_id: shippingId, shipping_name: "Synthetic carrier",
  status_type_desc: "Synthetic state", time_forecast_desc: "Synthetic window", track_desc: "Synthetic event", pic_url: codeImage };
const second = { trackingNumber: "SECOND4242", shippingName: "Second", shippingId: "42",
  trackDesc: "Synthetic second event", picUrl: codeImage };
const split = () => ({ result: { list: [first, second, second] } });

test("PDD direct detail associates sign image, courier and unique parcels without importing siblings", async t => {
  const { result, reads, visits } = scenario(t, { savedRow: true, direct: true, extra, split });
  await result;
  const saved = loadState().shipments;
  assert.equal(saved.length, 1);
  const row = saved[0]!;
  const detail = pddParcelDetails(row);
  assert.equal(detail?.signCode, "0021");
  assert.equal(detail?.signImageUrl, codeImage);
  assert.equal(detail?.courierName, "Synthetic courier");
  assert.equal(detail?.courierPhone, "13800000000");
  assert.equal(detail?.parts?.length, 2);
  assert.equal(detail?.parts?.[0]?.estimate, "Synthetic window");
  assert.equal(detail?.parts?.[1]?.summary, "Synthetic second event");
  assert.equal(detail?.parts?.[1]?.shippingId, "42");
  assert.equal(row.timeline.semantic, "TRANSIT");
  assert.equal(row.platformFields?.estimate?.text, "预计明天送达");
  assert.equal(JSON.stringify(row).includes("canary"), false);
  assert.deepEqual(visits, []);
  assert.equal(reads.length, 1);
  const url = new URL(reads[0]!);
  assert.equal(url.origin + url.pathname, "https://mobile.yangkeduo.com/proxy/api/api/express/split/pack");
  assert.deepEqual(Object.fromEntries(url.searchParams), { order_sn: order, tracking_number: waybill, shipping_id: shippingId,
    jump_type: "2", partial_shipment_period: "1", pdduid: "4242" });
  const done = pddParcelDetails({ ...row, forcedCompletedAtMs: NOW });
  assert.ok(!done?.signImageUrl && !done?.signCode);
  assert.equal(done?.parts?.length, 2);
  assert.equal(pddParcelDetails({ ...row, waybillReuseAtMs: NOW }), undefined);
  assert.equal(pddParcelDetails({ ...row, pddImport: { ...row.pddImport!, orderId: "different" } }), undefined);
  const session = platformSession("pinduoduo")!;
  assert.ok(savePlatformLogin("pinduoduo", session.generation, session.credentials, "other"));
  assert.equal(pddParcelDetails(row), undefined);
});

test("PDD by-order page supplies separate signing and courier information when waybill has only a forecast", async t => {
  const { result, visits } = scenario(t, { savedRow: true, needsTraces: true, orderExtra: {
    signCodeInfo: { signCode: "0034", picUrl: codeImage }, postman_info: { name: "Synthetic" },
  } });
  await result;
  const detail = pddParcelDetails(loadState().shipments[0]!);
  assert.equal(detail?.signCode, "0034");
  assert.equal(detail?.signImageUrl, codeImage);
  assert.equal(detail?.courierName, "Synthetic");
  assert.deepEqual(visits, ["assistant_waybill", "goods_express"]);
});

test("PDD WebView ignores mismatched code and contact identities and a conflicting split hint", async t => {
  const { result, reads } = scenario(t, { savedRow: true, needsTraces: true, split, extra: {
    signCodeInfo: { signCode: "0042", trackingNumber: "CONFLICT" },
    postman_info: { name: "Wrong", order_sn: "unrelated" }, packageInfoJumpUrl: jump + "&shipping_id=4242",
  } });
  await result;
  assert.equal(pddParcelDetails(loadState().shipments[0]!), undefined);
  assert.equal(reads.some(url => url.includes("split/pack")), false);
});

for (const [name, reply] of [
  ["transport failure", () => { throw new Error("synthetic"); }],
  ["missing parent", () => ({ result: { list: [second, { trackingNumber: "OTHER000123" }] } })],
  ["different order", () => ({ result: { list: [first, { ...second, orderSn: "other" }] } })],
  ["duplicate carrier conflict", () => ({ result: { list: [first, second, { ...second, shippingId: "9" }] } })],
] as const) {
  test("PDD split failure preserves single-parcel fields: " + name, async t => {
    await scenario(t, { savedRow: true, direct: true, extra, split: reply }).result;
    const detail = pddParcelDetails(loadState().shipments[0]!);
    assert.equal(detail?.parts, undefined);
    assert.equal(detail?.signCode, "0021");
  });
}

test("PDD split re-read keeps a verified child image and carrier and drops a cancelled result", async t => {
  let late = false;
  const { result } = scenario(t, { savedRow: true, direct: true, extra,
    split: () => late ? { result: { list: [first, { ...second, shippingId: "", picUrl: "https://img.pddpic.com/new.jpg" }] } } : split() });
  await result;
  late = true;
  const row = loadState().shipments[0]!;
  const capture = new PddDetailCapture(order, waybill, shippingId);
  capture.accept(extra);
  const session = platformSession("pinduoduo")!;
  const changed = await capture.finish(row, session, () => true);
  assert.equal(changed?.parts?.[1]?.shippingId, "42");
  assert.equal(changed?.parts?.[1]?.imageUrl, codeImage);
  let active = true;
  const pending = capture.finish(row, session, () => active);
  active = false;
  assert.equal(await pending, undefined);
});

test("PDD sparse updates retain the other local fields and a changed code drops the old image", async t => {
  await scenario(t, { savedRow: true, direct: true, extra, split }).result;
  const row = loadState().shipments[0]!;
  const session = platformSession("pinduoduo")!;
  const refresh = (value: unknown) => {
    const capture = new PddDetailCapture(order, waybill, shippingId);
    capture.accept(value);
    return capture.finish(row, session, () => true);
  };
  const courier = await refresh({ courierName: "Replacement" });
  assert.equal(courier?.signCode, "0021");
  assert.equal(courier?.signImageUrl, codeImage);
  assert.equal(courier?.courierPhone, "");
  const repeated = await refresh({ signCode: "0021" });
  assert.equal(repeated?.signImageUrl, codeImage);
  const changed = await refresh({ signCode: "0022" });
  assert.equal(changed?.courierPhone, "13800000000");
  assert.equal(changed?.signImageUrl, "");
  assert.equal(changed?.parts?.length, 2);
});

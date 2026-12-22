import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { runInNewContext } from "node:vm";
import { memory, NOW } from "./state-storage-mock";
import { platformSession, savePlatformLogin } from "../services/platform-accounts";
import { OperationTimeoutError } from "../services/deadline";
import { fetchPddParcelDetails } from "../services/platform-web-parcels";
import { registerProjectionViewportHost } from "../services/projection-viewport";

const order = "260101-0000000123456";
const shippingId = "4242";
const waybill = "YT0000000000095";
const shipping = { tracking_number: waybill, shipping_id: shippingId, order_sn: order,
  time_forecast: { time_forecast_desc: "预计明天送达" }, traces: [{ time: "10:20", info: "Synthetic scan" }] };

function scenario(t: TestContext, options: {
  billMs?: number; orderMs?: number; needsTraces?: boolean; wrongPackage?: Partial<typeof shipping>;
  verification?: boolean; abort?: boolean;
} = {}) {
  memory.clear();
  let clock = NOW;
  const visits: string[] = [];
  const reads: string[] = [];
  t.mock.method(UUID, "string", randomUUID);
  t.mock.method(Date, "now", () => clock);
  const controller = new AbortController();
  savePlatformLogin("pinduoduo", "", { kind: "web", cookies: [{ name: "PDDAccessToken", value: "synthetic",
    domain: ".yangkeduo.com", path: "/", isSecure: true, isHTTPOnly: true, isSessionOnly: false }] }, "synthetic");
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
      const data = { shipping: { ...shipping, ...options.wrongPackage } };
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
        top: {} as unknown, XMLHttpRequest: Request,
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
      } else if (options.needsTraces) {
        new Request("/proxy/api/api/express/shipping/track?shipping_id=" + shippingId +
          "&tracking_number=" + waybill, "json").send();
      }
      const value = runInNewContext("(() => {" + script + "})()", context);
      if (value?.state === "pending") clock += byOrder ? 5_100 : 3_100;
      return value && JSON.parse(JSON.stringify(value));
    }
    dispose() {}
  } });
  const result = fetchPddParcelDetails(platformSession("pinduoduo")!, shippingId, waybill, false, true, false,
    () => true, controller.signal, options.needsTraces, undefined, order);
  return { result, visits, reads };
}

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

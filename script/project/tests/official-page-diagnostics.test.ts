import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { NOW } from "./state-storage-mock";
import { clearDiagnostics, diagnosticsRecordingDeadlineAtMs, flushDiagnostics, readDiagnostics, setDiagnosticsEnabled } from "../services/logger";
import { observeOfficialPage } from "../services/official-page-diagnostics";

class Browser {
  listeners = new Map<WebViewEventType, (event: WebViewEvent) => void>();
  get url(): string { throw new Error("disposed"); }
  async addEventListener(type: WebViewEventType, listener: (event: WebViewEvent) => void) {
    this.listeners.set(type, listener);
  }
  async removeEventListener(type: WebViewEventType, listener: (event: WebViewEvent) => void) {
    if (this.listeners.get(type) === listener) this.listeners.delete(type);
  }
  emit(type: WebViewEventType, url: string, isMainFrame = true) {
    this.listeners.get(type)?.({ type, isMainFrame, state: { url, title: "private-title" },
      error: { code: "private", message: "private-error" } } as unknown as WebViewEvent);
  }
}

function rows() {
  flushDiagnostics();
  return readDiagnostics().filter(row => row.event === "platform.web.navigation").map(row => row.details);
}

test("only visible main documents contribute, summaries are bounded and private", () => {
  setDiagnosticsEnabled(true);
  clearDiagnostics();
  const browser = new Browser();
  const stop = observeOfficialPage(browser as unknown as WebViewController, "jingdong");
  browser.emit("loadError", "https://o.m.jd.com/ad", false);
  for (let i = 0; i < 8; i++) {
    const url = "https://plogin.m.jd.com/login/private-title?token=private-proof-" + i;
    browser.emit("loadStart", url);
    browser.emit("commit", url);
  }
  const target = "https://o.m.jd.com/private-order#private-fragment";
  browser.emit("redirect", target);
  browser.emit("loadError", target);
  stop();
  stop();
  assert.equal(browser.listeners.size, 0);
  const events = rows();
  assert.equal(events.length, 7);
  assert.equal(new Set(events.map(row => row.flowId)).size, 1);
  assert.equal(events.filter(row => row.gateReason === "web_login" && row.result === "received").length, 3);
  assert.ok(events.some(row => row.result === "retry" && row.attempted === 8));
  assert.ok(events.some(row => row.gateReason === "web_orders" && row.redirectPresent));
  assert.ok(events.some(row => row.result === "failed"));
  assert.ok(events.some(row => row.result === "complete" && row.gateReason === "web_orders"));
  assert.doesNotMatch(JSON.stringify(events), /private|jd\.com/);
});

test("off, expired and detached sessions cannot contribute to a later recording", () => {
  const realNow = Date.now;
  try {
    Date.now = () => NOW;
    setDiagnosticsEnabled(false);
    clearDiagnostics();
    const browser = new Browser();
    const web = browser as unknown as WebViewController;
    const inactive = observeOfficialPage(web, "pinduoduo");
    assert.equal(browser.listeners.size, 0);
    inactive();
    setDiagnosticsEnabled(true);
    const end = diagnosticsRecordingDeadlineAtMs()!;
    const stop = observeOfficialPage(web, "pinduoduo");
    browser.emit("loadStart", "https://m.pinduoduo.net/mdkd/identificationCode");
    assert.ok(rows().some(row => row.gateReason === "web_identity"));
    Date.now = () => end + 1;
    browser.emit("loadError", "https://mobile.yangkeduo.com/login.html");
    setDiagnosticsEnabled(true);
    clearDiagnostics();
    browser.emit("redirect", "https://mobile.yangkeduo.com/login.html");
    stop();
    assert.deepEqual(rows(), []);
  } finally {
    Date.now = realNow;
    setDiagnosticsEnabled(false);
  }
});

test("a failed observer never owns navigation or prevents dismissal", () => {
  setDiagnosticsEnabled(true);
  clearDiagnostics();
  const browser = new Browser();
  browser.removeEventListener = () => { throw new Error("disposed"); };
  const stop = observeOfficialPage(browser as unknown as WebViewController, "cainiao");
  browser.emit("loadStart", "https://page.cainiao.com/punish/private");
  browser.emit("redirect", "https://bad.invalid/private?next=https://login.m.taobao.com");
  stop();
  browser.emit("loadError", "https://login.m.taobao.com/login.htm");
  const events = rows();
  assert.equal(events.length, 3);
  assert.ok(events.some(row => row.gateReason === "web_verification"));
  assert.ok(events.some(row => row.gateReason === "web_external"));
  assert.doesNotMatch(JSON.stringify(events), /private|bad\.invalid/);
  setDiagnosticsEnabled(false);
});

test("visible PDD parcel details keep their request filter and close their own observation", async t => {
  const { platformSession, savePlatformLogin } = await import("../services/platform-accounts");
  const { presentPddParcelH5 } = await import("../services/platform-web-parcels");
  const previous = { UUID: globalThis.UUID, WebViewController: globalThis.WebViewController };
  t.after(() => { Object.assign(globalThis, previous); setDiagnosticsEnabled(false); });
  let disposed = false;
  class ParcelPage extends Browser {
    address = "";
    override get url() { return this.address; }
    shouldAllowRequest!: (request: { url: string }) => Promise<boolean>;
    async setCookie() { return true; }
    async addUserScript() { return "synthetic"; }
    async loadURL(url: string) {
      assert.equal(await this.shouldAllowRequest({ url: "https://other.invalid" }), false);
      assert.equal(await this.shouldAllowRequest({ url }), true);
      this.address = url;
      this.emit("loadStart", url);
      return true;
    }
    async present() { this.emit("commit", this.address); }
    dispose() { assert.equal(this.listeners.size, 0); disposed = true; }
  }
  Object.assign(globalThis, { UUID: { string: randomUUID }, WebViewController: ParcelPage });
  const cookie = { name: "PDDAccessToken", value: "private-proof", domain: ".pinduoduo.com",
    path: "/", isSecure: true, isHTTPOnly: true, isSessionOnly: true };
  assert.ok(savePlatformLogin("pinduoduo", "", { kind: "web", cookies: [cookie] }, "synthetic-owner"));
  setDiagnosticsEnabled(true);
  clearDiagnostics();
  const link = "pinduoduo://com.xunmeng.pinduoduo/psnl_goods_help.html?shipping_id=4242&tracking_number=SYNTHETIC4242";
  assert.ok(await presentPddParcelH5(link, platformSession("pinduoduo")!, () => true, new AbortController().signal));
  assert.equal(disposed, true);
  const events = rows();
  assert.equal(events.length, 2);
  assert.ok(events.every(row => row.gateReason === "web_tracking" && row.sourceProvider === "pinduoduo"));
  assert.doesNotMatch(JSON.stringify(events), /private|SYNTHETIC4242|tracking_number|shipping_id/);
});

import assert from "node:assert/strict";
import { platformShipment } from "./platform-refresh-fixture";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { registerProjectionViewportHost } from "../services/projection-viewport";
import { memory } from "./state-storage-mock";
import { clearPlatformLogin, platformSession, savePlatformLogin } from "../services/platform-accounts";
import { refreshPlatformParcels } from "../services/platform-parcel-sync";
import { sharedData } from "../services/shared-file-transaction";
import { emptyState, saveState } from "../services/storage";

const minute = 60_000;
function fixture(t: test.TestContext) {
  memory.clear();
  t.mock.method(UUID, "string", randomUUID);
  let now = new Date(2026, 11, 26, 8).getTime();
  t.mock.method(Date, "now", () => now);
  saveState({ ...emptyState(), shipments: [platformShipment(now)] }, now);
  const login = (generation = "") => savePlatformLogin("jingdong", generation, { kind: "web", cookies: [
    { name: "pt_key", value: "synthetic", domain: ".jd.com", path: "/", isSecure: true, isHTTPOnly: true, isSessionOnly: false },
  ] }, "fixture", "Fixture");
  login();
  const before = globalThis.WebViewController;
  let calls = 0, active = true, stop = true, succeed = false;
  Object.assign(globalThis, { WebViewController: class {
    constructor() {
      calls++;
      if (stop) active = false;
      if (!succeed) throw Error("synthetic unavailable");
    }
    cookies: Cookie[] = [];
    async setCookie(cookie: Cookie) { this.cookies.push(cookie); }
    async getAllCookies() { return this.cookies; }
    async loadURL() { return true; }
    async evaluateJavaScript() { return { orders: [{ orderId: "98800000000813", title: "Example", forecast: "预计明天送达" }] }; }
    dispose() {}
  } });
  t.after(() => { globalThis.WebViewController = before; memory.clear(); });
  return {
    login,
    async foreground() {
      now += minute;
      succeed = true;
      stop = false;
      registerProjectionViewportHost({ mount: async () => true, unmount() {} });
      try { return await refreshPlatformParcels(() => {}, "manual", "jingdong"); }
      finally { registerProjectionViewportHost(null); }
    },
    async run(elapsed: number, interrupt = true, stopAfterResult = false) {
      now += elapsed;
      active = true;
      stop = interrupt;
      await refreshPlatformParcels(() => {}, "observe", "jingdong", (_platform, running) => {
        if (stopAfterResult && !running) active = false;
      },
        { signal: new AbortController().signal, isCurrent: () => active, deadlineAtMs: now + 120_000 });
      return calls;
    },
  };
}

test("a stopped worker can retry once after fifteen minutes, then waits the normal interval", async t => {
  const { run } = fixture(t);
  assert.equal(await run(0), 1);
  assert.equal(await run(15 * minute - 1), 1);
  assert.equal(await run(1), 2);
  assert.equal(await run(15 * minute), 2);
  assert.equal(await run(225 * minute), 3);
});

test("a completed failure retains the four-hour backoff and a new login is independent", async t => {
  const { run, login } = fixture(t);
  assert.equal(await run(0, false), 1);
  assert.equal(sharedData().platformPeriodicRetries?.jingdong?.pending, undefined);
  assert.equal(await run(15 * minute), 1);
  assert.equal(await run(225 * minute), 2);
  const prior = platformSession("jingdong")!;
  clearPlatformLogin("jingdong", prior.generation);
  const { accountStatus } = await import("../services/platform-accounts");
  assert.ok(login(accountStatus("jingdong").generation));
  assert.equal(await run(minute), 3);
});

test("a completed failure is saved before the rest of the round can be stopped", async t => {
  const { run } = fixture(t);
  assert.equal(await run(0, false, true), 1);
  assert.equal(await run(15 * minute), 1);
  assert.equal(await run(225 * minute), 2);
});

test("a successful foreground read retires the pending retry for this session", async t => {
  const { run, foreground } = fixture(t);
  assert.equal(await run(0), 1);
  assert.equal((await foreground()).succeeded, 1);
  assert.equal(sharedData().platformPeriodicRetries?.jingdong, undefined);
  assert.equal(await run(15 * minute), 2);
});

for (const stopped of [false, true]) {
  test("a new login one minute after " + (stopped ? "interruption" : "failure") + " is independent", async t => {
    const { run, login } = fixture(t);
    assert.equal(await run(0, stopped), 1);
    const prior = platformSession("jingdong")!;
    clearPlatformLogin("jingdong", prior.generation);
    const { accountStatus } = await import("../services/platform-accounts");
    assert.ok(login(accountStatus("jingdong").generation));
    assert.equal(await run(minute), 2);
  });
}

test("widget gives the least recently queried browser platform the first turn and leaves time for JD", async t => {
  const { notePlatformSync } = await import("../services/platform-accounts");
  const { refreshAllShipments } = await import("../services/sync");
  const { setProjectionSceneActive } = await import("../services/projection-viewport");
  fixture(t);
  const now = Date.now();
  const cookie = { name: "PDDAccessToken", value: "synthetic", domain: ".pinduoduo.com",
    path: "/", isSecure: true, isHTTPOnly: true, isSessionOnly: true };
  savePlatformLogin("pinduoduo", "", { kind: "web", cookies: [cookie] }, "fixture-pdd");
  notePlatformSync("jingdong", platformSession("jingdong")!.generation, now - 300 * minute);
  notePlatformSync("pinduoduo", platformSession("pinduoduo")!.generation, now - 360 * minute, { discovery: true });
  const seen: string[] = [];
  setProjectionSceneActive(false);
  t.after(() => setProjectionSceneActive(true));
  t.mock.method(globalThis, "fetch", async () => Response.json({}, { status: 503 }));
  Object.assign(globalThis, { WebViewController: class {
    cookies: Cookie[] = [];
    jd = false;
    async setCookie(value: Cookie) { this.cookies.push(value); }
    async getAllCookies() { return this.cookies; }
    async addUserScript() { return "script"; }
    async loadURL(url: string) {
      this.jd = new URL(url).hostname.endsWith(".jd.com");
      seen.push(this.jd ? "jd" : "pdd");
      return true;
    }
    async evaluateJavaScript() {
      if (!this.jd) return new Promise(() => {});
      return { orders: [{ orderId: "98800000000813", title: "Example", forecast: "预计明天送达" }] };
    }
    dispose() {}
  } });
  const run = () => refreshAllShipments("interface5", { backgroundHostSafe: true, widgetTimeline: true, budgetMs: 7000 });
  await run();
  assert.deepEqual(seen, ["pdd", "jd"]);
  assert.equal(platformSession("jingdong")?.syncedAtMs, now);
  await run();
  assert.deepEqual(seen, ["pdd", "jd"]);
});

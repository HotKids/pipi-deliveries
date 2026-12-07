import assert from "node:assert/strict";
import { test } from "node:test";
import { memory } from "./state-storage-mock";
import { accountStatus, clearPlatformLogin, currentPlatformSessionInTurn, platformSession, savePlatformLogin } from "../services/platform-accounts";

const cookies = [{ name: "fixture", value: "synthetic", domain: ".taobao.com", path: "/", isSecure: true,
  isHTTPOnly: true, isSessionOnly: true }];
test("re-authorizing the same Cainiao account keeps its artwork but fences a late expiry", () => {
  memory.clear();
  assert.ok(savePlatformLogin("cainiao", "", { kind: "web", cookies }, "fixture-owner"));
  const first = platformSession("cainiao")!;
  assert.ok(clearPlatformLogin("cainiao", first.generation, true));
  const expired = accountStatus("cainiao");
  assert.equal(clearPlatformLogin("cainiao", first.generation, true), false);
  assert.ok(savePlatformLogin("cainiao", expired.generation, { kind: "web", cookies }, "fixture-owner"));
  const rebound = platformSession("cainiao")!;
  assert.notEqual(rebound.generation, first.generation);
  assert.ok(currentPlatformSessionInTurn("cainiao", first.generation, true));
  assert.equal(clearPlatformLogin("cainiao", first.generation, true), false);
  assert.equal(accountStatus("cainiao").state, "active");
});

import { expirePlatformLogin } from "../services/platform-accounts";
import { currentExpiredLogin, deliverPlatformLoginReminder, dismissPlatformLoginReminder, expiredPlatformLogins, platformLoginTarget,
  reconcilePlatformLoginReminders } from "../services/platform-login-reminders";
import { readPdd } from "../services/platform-wire";

function notifications(t: import("node:test").TestContext) {
  type Request = { identifier: string; content: { userInfo: Record<string, unknown> } };
  const shown = new Map<string, Request>(), pending = new Map<string, Request>();
  const outcomes: Array<() => boolean | Promise<boolean>> = [];
  const original = globalThis.Notification;
  let calls = 0;
  Object.assign(globalThis, { Notification: {
    schedule(request: Request["content"]) {
      const identifier = "fixture-notice-" + ++calls;
      const value = outcomes.shift()?.() ?? true;
      return Promise.resolve(value).then(accepted => {
        if (accepted) shown.set(identifier, { identifier, content: request });
        return accepted;
      });
    },
    async getAllDeliveredsOfCurrentScript() { return [...shown.values()].map(request => ({ request })); },
    async getAllPendingsOfCurrentScript() { return [...pending.values()]; },
    async removeDelivereds(ids: string[]) { for (const id of ids) shown.delete(id); },
    async removePendings(ids: string[]) { for (const id of ids) pending.delete(id); },
  } });
  t.after(() => Object.assign(globalThis, { Notification: original }));
  return { shown, pending, outcomes, calls: () => calls };
}

test("explicit scheduling failure can recover, denial leaves the banner, dismissal never repeats", async t => {
  memory.clear();
  const host = notifications(t);
  host.outcomes.push(() => { throw Error("synthetic synchronous refusal"); }, () => Promise.reject(Error("synthetic rejection")), () => false);
  assert.ok(savePlatformLogin("jingdong", "", { kind: "web", cookies }, "fixture-jd"));
  const generation = accountStatus("jingdong").generation;
  await expirePlatformLogin("jingdong", generation);
  assert.equal(host.calls(), 1);
  assert.deepEqual(expiredPlatformLogins(), [{ platform: "jingdong", generation }]);
  await reconcilePlatformLoginReminders();
  await reconcilePlatformLoginReminders();
  assert.equal(host.calls(), 3);
  assert.equal(host.shown.size, 0);
  await Promise.all([reconcilePlatformLoginReminders(), deliverPlatformLoginReminder("jingdong", generation)]);
  assert.equal(host.calls(), 4);
  assert.equal(host.shown.size, 1);
  const target = platformLoginTarget([...host.shown.values()][0].content.userInfo)!;
  assert.ok(currentExpiredLogin(target));
  host.shown.clear();
  await reconcilePlatformLoginReminders();
  assert.equal(host.calls(), 4);
  assert.ok(savePlatformLogin("jingdong", generation, { kind: "web", cookies }, "fixture-other-jd"));
  assert.equal(currentExpiredLogin(target), false);
  await expirePlatformLogin("jingdong", accountStatus("jingdong").generation);
  assert.equal(currentExpiredLogin(target), false);
  assert.equal(host.calls(), 5);
});

test("a late accepted alert is removed while another platform's live reminder survives", async t => {
  memory.clear();
  const host = notifications(t);
  let accept!: (accepted: boolean) => void;
  host.outcomes.push(() => new Promise<boolean>(resolve => { accept = resolve; }));
  assert.ok(savePlatformLogin("pinduoduo", "", { kind: "web", cookies }, "fixture-pdd"));
  const first = accountStatus("pinduoduo").generation;
  const stale = expirePlatformLogin("pinduoduo", first);
  await Promise.resolve();
  assert.equal(host.calls(), 1);
  assert.ok(clearPlatformLogin("pinduoduo", first));
  assert.ok(savePlatformLogin("jingdong", "", { kind: "web", cookies }, "fixture-jd"));
  await expirePlatformLogin("jingdong", accountStatus("jingdong").generation);
  accept(true);
  await stale;
  assert.equal(host.shown.size, 1);
  assert.equal(platformLoginTarget([...host.shown.values()][0].content.userInfo)?.platform, "jingdong");
});

test("a legacy expired cabinet login exposes recovery without issuing a retroactive alert", async t => {
  memory.clear();
  const host = notifications(t);
  memory.set("keychain:pipi.deliveries.platform.v1.fengchao", JSON.stringify({
    state: "expired", label: "", generation: "legacy-fc",
  }));
  await reconcilePlatformLoginReminders();
  assert.deepEqual(expiredPlatformLogins(), [{ platform: "fengchao", generation: "legacy-fc" }]);
  assert.equal(host.calls(), 0);
});

test("deleting one expired login silences that generation across reconciles and rearms on a fresh login", async t => {
  memory.clear();
  const host = notifications(t);
  const target = (platform: "pinduoduo" | "jingdong") => ({ platform, generation: accountStatus(platform).generation });
  for (const platform of ["pinduoduo", "jingdong"] as const) {
    assert.ok(savePlatformLogin(platform, "", { kind: "web", cookies }, "fixture-owner"));
    await expirePlatformLogin(platform, target(platform).generation);
  }
  const pdd = target("pinduoduo"), jd = target("jingdong");
  assert.equal(host.shown.size, 2);
  assert.ok(dismissPlatformLoginReminder(pdd));
  assert.equal(accountStatus("pinduoduo").state, "expired");
  await reconcilePlatformLoginReminders();
  assert.deepEqual(expiredPlatformLogins(), [jd]);
  assert.equal(currentExpiredLogin(pdd), false);
  assert.deepEqual([...host.shown.values()].map(r => platformLoginTarget(r.content.userInfo)), [jd]);
  await deliverPlatformLoginReminder(pdd.platform, pdd.generation);
  assert.equal(host.calls(), 2);

  assert.ok(savePlatformLogin("pinduoduo", pdd.generation, { kind: "web", cookies }, "fixture-owner"));
  const next = target("pinduoduo");
  await expirePlatformLogin(next.platform, next.generation);
  assert.equal(dismissPlatformLoginReminder(pdd), false);
  assert.deepEqual(expiredPlatformLogins(), [jd, next]);
  assert.equal(host.calls(), 3);
});

test("an in-flight notification is withdrawn when the user deletes its banner", async t => {
  memory.clear();
  const host = notifications(t);
  let accept!: (accepted: boolean) => void;
  host.outcomes.push(() => new Promise<boolean>(resolve => { accept = resolve; }));
  assert.ok(savePlatformLogin("jingdong", "", { kind: "web", cookies }, "fixture-owner"));
  const generation = accountStatus("jingdong").generation;
  const expiring = expirePlatformLogin("jingdong", generation);
  await Promise.resolve();
  assert.equal(host.calls(), 1);
  assert.ok(dismissPlatformLoginReminder({ platform: "jingdong", generation }));
  accept(true);
  await expiring;
  await reconcilePlatformLoginReminders();
  assert.equal(host.calls(), 1);
  assert.equal(host.shown.size, 0);
  assert.deepEqual(expiredPlatformLogins(), []);
});

test("a temporary provider outage keeps the PDD login and does not issue a notification", async t => {
  memory.clear();
  const host = notifications(t);
  const pdd = { ...cookies[0], domain: ".yangkeduo.com", name: "PDDAccessToken" };
  assert.ok(savePlatformLogin("pinduoduo", "", { kind: "web", cookies: [pdd] }, "fixture-pdd"));
  t.mock.method(globalThis, "fetch", async () => Response.json({}, { status: 503 }));
  await assert.rejects(readPdd(platformSession("pinduoduo")!, "/fixture", {}));
  assert.equal(accountStatus("pinduoduo").state, "active");
  assert.deepEqual(expiredPlatformLogins(), []);
  assert.equal(host.calls(), 0);
});

test("failed dependency and a verification page preserve the PDD session until explicit login proof", async t => {
  memory.clear();
  const host = notifications(t);
  const pdd = { ...cookies[0], domain: ".yangkeduo.com", name: "PDDAccessToken" };
  assert.ok(savePlatformLogin("pinduoduo", "", { kind: "web", cookies: [pdd] }, "fixture-pdd"));
  const session = platformSession("pinduoduo")!;
  const responses = [
    new Response("temporarily unavailable", { status: 424 }),
    new Response("<H5Response>请扫码完成安全验证</H5Response>"),
  ];
  t.mock.method(globalThis, "fetch", async () => responses.shift()!);
  await assert.rejects(readPdd(session, "/fixture", {}), { reason: "unavailable" });
  await assert.rejects(readPdd(session, "/fixture", {}), { reason: "verification" });
  assert.equal(accountStatus("pinduoduo").state, "active");
  assert.equal(host.calls(), 0);

  assert.ok(clearPlatformLogin("pinduoduo", session.generation));
  assert.ok(savePlatformLogin("pinduoduo", accountStatus("pinduoduo").generation, { kind: "web", cookies: [pdd] }, "fixture-pdd"));
  responses.push(new Response("<H5Response>请重新登录</H5Response>", { status: 424 }));
  await assert.rejects(readPdd(platformSession("pinduoduo")!, "/fixture", {}), { reason: "expired" });
  assert.equal(accountStatus("pinduoduo").state, "expired");
  assert.equal(host.calls(), 1);
});

test("an uncertain native timeout keeps its claim while a late schedule can still deliver", async t => {
  memory.clear();
  const host = notifications(t);
  let accept!: (accepted: boolean) => void;
  host.outcomes.push(() => new Promise<boolean>(resolve => { accept = resolve; }));
  assert.ok(savePlatformLogin("jingdong", "", { kind: "web", cookies }, "fixture-jd"));
  await expirePlatformLogin("jingdong", accountStatus("jingdong").generation);
  await reconcilePlatformLoginReminders();
  assert.equal(host.calls(), 1);
  accept(true);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(host.shown.size, 1);
  await reconcilePlatformLoginReminders();
  assert.equal(host.calls(), 1);
});

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { runInNewContext } from "node:vm";
import { test } from "node:test";
import { memory } from "./state-storage-mock";
import { clearDiagnostics, readDiagnostics, setDiagnosticsEnabled } from "../services/logger";
import { cookiesForURL, clearPlatformLogin, currentPlatformSession, onPlatformAccountsChanged, platformSession, savePlatformLogin } from "../services/platform-accounts";
import { fetchStationIdentity, IDENTITY_APP_URL, IDENTITY_WEB_URL, identityWebCookies, PlatformWireError } from "../services/platform-wire";

const check = "https://mobile.yangkeduo.com/proxy/api/api/apoc/binding/mobile/dsd/fast/bind/c/mobile/pre/check?pdduid=4242";
const generate = "https://api.pinduoduo.com/api/express_trackbox/generate_identification_code";
const code = { result: { identification_code: "001234", expire_mills: 60_000 } };
Object.assign(globalThis, { UUID: { string: randomUUID } });

function login(domain = ".yangkeduo.com", extra: { name: string; value: string; domain: string; path?: string }[] = []) {
  memory.clear();
  const cookie = { domain, path: "/", isSecure: true, isHTTPOnly: true, isSessionOnly: true };
  savePlatformLogin("pinduoduo", "", { kind: "web", cookies: [
    { ...cookie, name: "PDDAccessToken", value: "synthetic-session" },
    { ...cookie, name: "pdd_user_id", value: "4242" },
    ...domain === ".yangkeduo.com" ? [] : [
      { ...cookie, domain: ".yangkeduo.com", name: "PDDAccessToken", value: "stale-session" },
      { ...cookie, domain: ".yangkeduo.com", name: "pdd_user_id", value: "1010" },
    ],
    ...extra.map(field => ({ ...cookie, ...field })),
  ] }, "4242");
  return platformSession("pinduoduo")!;
}

test("an explicit missing PDD mobile stops generation, leaving the next refresh free to retry", async (t) => {
  const session = login();
  const requests: string[] = [];
  let bound = false;
  let headers: Headers, body: unknown;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    requests.push(url);
    if (url === generate) return Response.json(code);
    headers = new Headers(init.headers);
    body = init.body;
    return Response.json({ has_binding_express_mobile: bound });
  });
  try {
    clearDiagnostics();
    for (const enabled of [false, true]) {
      setDiagnosticsEnabled(enabled);
      await assert.rejects(fetchStationIdentity("pinduoduo", session), /mobile_unbound/);
      const events = readDiagnostics().filter(row => row.event === "platform.identity.completed");
      assert.equal(events.length, enabled ? 1 : 0);
      if (enabled) {
        assert.equal(events[0].details.result, "mobile_unbound");
        assert.doesNotMatch(JSON.stringify(events), /synthetic-session|pdduid|has_binding_express_mobile/);
      }
    }
    assert.deepEqual(requests, [check, check]);
    assert.equal(headers!.get("accesstoken"), "synthetic-session");
    assert.equal(headers!.get("referer"), "https://mobile.yangkeduo.com/orders.html");
    assert.equal(headers!.get("origin"), "https://mobile.yangkeduo.com");
    assert.equal(body, "{}");
    bound = true;
    assert.equal((await fetchStationIdentity("pinduoduo", session)).value, "001234");
    assert.deepEqual(requests, [check, check, check, generate]);
  } finally {
    setDiagnosticsEnabled(false);
    clearDiagnostics();
  }
});

test("mobile login aliases send only the current account to the precheck", async (t) => {
  const session = login(".pinduoduo.com");
  const request = t.mock.method(globalThis, "fetch", async () => Response.json({ has_binding_express_mobile: false }));
  await assert.rejects(fetchStationIdentity("pinduoduo", session), /mobile_unbound/);
  const [url, init] = request.mock.calls[0].arguments as unknown as [string, RequestInit];
  assert.equal(url, check);
  assert.equal(new Headers(init.headers).get("accesstoken"), "synthetic-session");
  assert.doesNotMatch(new Headers(init.headers).get("cookie")!, /stale-session|1010/);
});

test("the PDD identity browser uses the prechecked owner on both targets without changing the saved account", () => {
  const domain = ".pinduoduo.net";
  const session = login(".pinduoduo.com", [
    { domain, name: "pdd_user_id", value: "1010" },
    { domain, name: "PDDAccessToken", value: "stale-session", path: "/mdkd" },
    { domain, name: "api_uid", value: "stale-device" },
    { domain, name: "theme", value: "light", path: "/mdkd" },
  ]);
  const selected = identityWebCookies("pinduoduo", session);
  for (const url of [generate, IDENTITY_WEB_URL.pinduoduo]) {
    const scoped = cookiesForURL(selected, url);
    assert.deepEqual(scoped.filter(c => c.name === "pdd_user_id").map(c => c.value), ["4242"]);
    assert.deepEqual(scoped.filter(c => c.name === "PDDAccessToken").map(c => c.value), ["synthetic-session"]);
  }
  assert.equal(selected.some(c => c.value.startsWith("stale-") || c.value === "1010"), false);
  assert.equal(selected.find(c => c.name === "theme")?.path, "/mdkd");
  assert.deepEqual(platformSession("pinduoduo"), session);
});

test("identity generation ignores a conflicting API account after a valid precheck", async t => {
  const domain = ".pinduoduo.com";
  const session = login(".yangkeduo.com", [
    { domain, name: "pdd_user_id", value: "1010" },
    { domain, name: "PDDAccessToken", value: "stale-session" },
    { domain, name: "pdd_user_uin", value: "stale-extra" },
  ]);
  const requests: Headers[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    requests.push(new Headers(init.headers));
    return Response.json(url === generate ? code : {});
  });
  assert.equal((await fetchStationIdentity("pinduoduo", session)).value, "001234");
  assert.equal(requests.length, 2);
  for (const headers of requests) {
    assert.equal(headers.get("accesstoken"), "synthetic-session");
    assert.doesNotMatch(headers.get("cookie")!, /stale-|1010/);
  }
});

test("ambiguous, unmatched or split login fields cannot authorize a PDD identity request or page", async t => {
  const request = t.mock.method(globalThis, "fetch", async () => Response.json(code));
  const domain = ".yangkeduo.com";
  for (const variant of ["missing", "wrong", "split", "duplicate", "expired", "restricted"]) {
    memory.clear();
    const cookie = { domain, path: "/", isSecure: true, isHTTPOnly: true, isSessionOnly: true };
    savePlatformLogin("pinduoduo", "", { kind: "web", cookies: [
      { ...cookie, name: "PDDAccessToken", value: "synthetic-session",
        domain: variant === "split" ? "mobile.yangkeduo.com" : domain,
        path: variant === "restricted" ? "/proxy" : "/",
        expiresAtMs: variant === "expired" ? Date.now() - 1000 : undefined },
      ...variant === "missing" ? [] : [{ ...cookie, name: "pdd_user_id", value: "4242" }],
      ...variant === "duplicate" ? [{ ...cookie, name: "PDDAccessToken", value: "stale-session" }] : [],
    ] }, variant === "wrong" ? "1010" : "4242");
    const session = platformSession("pinduoduo")!;
    assert.throws(() => identityWebCookies("pinduoduo", session), /expired/, variant);
    await assert.rejects(fetchStationIdentity("pinduoduo", session), /expired/, variant);
    assert.equal(request.mock.callCount(), 0);
    assert.deepEqual(platformSession("pinduoduo"), session);
  }
});

test("inconclusive PDD checks keep generation available, including partial and failed responses", async (t) => {
  const session = login();
  const requests: string[] = [];
  const missing = { has_binding_express_mobile: false };
  const replies = [Response.json({}), Response.json({ has_binding_express_mobile: "false" }),
    Response.json({ ...missing, success: false }), Response.json({ ...missing, error_code: 54002 }),
    Response.json({ ...missing, errorCode: 54002 }), Response.json(missing, { status: 503 }), new Response("invalid"),
    { text: async () => { throw new Error("interrupted body"); } }, undefined];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    requests.push(url);
    if (url === generate) return Response.json(code);
    const response = replies.shift();
    if (!response) throw new Error("timeout");
    return response;
  });
  while (replies.length) {
    assert.equal((await fetchStationIdentity("pinduoduo", session)).value, "001234");
    assert.deepEqual(requests.splice(0), [check, generate]);
  }
});

test("verification, logout and cancellation during a check prevent generation", async (t) => {
  let session = login();
  const abort = new AbortController();
  const transitions = [() => clearPlatformLogin("pinduoduo", session.generation), () => abort.abort(), () => {}];
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    requests.push(url);
    transitions.shift()!();
    return Response.json(transitions.length ? { has_binding_express_mobile: false } : { error_code: 54001 });
  });
  await assert.rejects(fetchStationIdentity("pinduoduo", session), /changed/);
  session = login();
  await assert.rejects(fetchStationIdentity("pinduoduo", session, abort.signal), /changed/);
  await assert.rejects(fetchStationIdentity("pinduoduo", session), /verification/);
  await assert.rejects(fetchStationIdentity("pinduoduo", session), /verification/);
  assert.deepEqual(requests, [check, check, check]);
});


test("an interrupted check body cannot retry after the user left or changed accounts", async (t) => {
  let session = login();
  const controller = new AbortController();
  const calls = t.mock.method(globalThis, "fetch", async () => ({
    text: async () => {
      if (!controller.signal.aborted) controller.abort();
      else clearPlatformLogin("pinduoduo", session.generation);
      throw new Error("interrupted body");
    },
  }));
  await assert.rejects(fetchStationIdentity("pinduoduo", session, controller.signal), /changed/);
  await assert.rejects(fetchStationIdentity("pinduoduo", session), /changed/);
  assert.equal(calls.mock.callCount(), 2);
});

const page = readFileSync(new URL("../pages/StationIdentityPage.tsx", import.meta.url), "utf8");
function pageAction(start: string, end: string) {
  const from = page.indexOf(start);
  const to = page.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from);
  return stripTypeScriptTypes(page.slice(from, to));
}

function localPage(options: {
  installed?: boolean; leaveDuringOpen?: boolean; prepareWeb?: () => void | Promise<void>;
  verify?: (current?: () => boolean) => Promise<boolean>; ambiguous?: boolean;
} = {}) {
  const session = login(".yangkeduo.com", options.ambiguous
    ? [{ name: "PDDAccessToken", value: "conflict", domain: ".yangkeduo.com" }] : []);
  const calls: string[] = [];
  const mounted = { current: true };
  const active = { current: true };
  const generation = { current: 0 };
  const scan = { value: ["001234", Date.now() + 60_000], setValue(next: unknown[]) { this.value = next; } };
  const cached = { generation: session.generation, code: { value: "001234" } };
  const identityCache = new Map([["pinduoduo", cached]]);
  let full = true;
  let disposed = 0;
  let failure: string | null = null;
  const { refresh, openRecovery } = runInNewContext(`
    ${pageAction("async function openWebIdentity(", "function Barcode(")}
    ${pageAction("async function openRecovery(", "async function copyIdentity(")}
    ${pageAction("function cancelCountdown(", "function tick(")}
    ${pageAction("function showCode(", "async function refresh(")}
    ${pageAction("async function refresh(", "useEffect(() =>")}
    ({ refresh, openRecovery })
  `, {
    currentSession: () => platformSession("pinduoduo")?.generation === session.generation ? session : null,
    mounted, active, generation, identityCache, scan, EMPTY_SCAN: ["", 0, 0, ""],
    countdownTimer: {}, requestedRenewal: { current: 0 }, requestInFlight: {}, openingRecovery: {},
    setTimeout: () => 1, clearTimeout() {}, tick() {},
    platform: options.verify ? "cainiao" : "pinduoduo", variant: "pinduoduo", cainiaoOutbound: false,
    presentCainiaoVerification: (_generation: string, current?: () => boolean) => options.verify!(current),
    setRenewalFailed() {}, setLoading() {}, setFailure(value: string | null) { failure = value; }, setAccountChanged() {}, setNotice() {},
    setFull(value: unknown) { full = value != null; },
    get failure() { return failure; },
    onLogin(expected: string) {
      assert.equal(expected, session.generation);
      calls.push("login");
    },
    EXPRESS_TOAST_COPY: {},
    onClose() { calls.push("close"); },
    IDENTITY_APP_URL, PlatformWireError, AbortController, PICKUP_TOAST_COPY: {},
    fetchStationIdentity: options.verify ? async () => { calls.push("refresh"); return cached.code; } : fetchStationIdentity,
    Safari: { async openURL(url: string) {
      calls.push(url);
      if (options.leaveDuringOpen) { active.current = false; generation.current++; }
      return options.installed !== false;
    } },
    currentPlatformSession, onPlatformAccountsChanged, identityWebCookies, IDENTITY_WEB_URL, IDENTITY_CODE_TITLES: {},
    observeOfficialPage: () => () => {},
    async openProviderController(provider: string) {
      assert.equal(provider, "pinduoduo");
      await options.prepareWeb?.();
      return {
        async present() { calls.push("web"); },
        async loadURL(url: string) { assert.equal(url, IDENTITY_WEB_URL.pinduoduo); },
        dispose() { disposed++; },
      };
    },
  });
  return { refresh, openRecovery, calls, active, mounted, generation, identityCache, cached, disposed: () => disposed,
    shown: () => scan.value[0], failure: () => failure,
    cleared: () => !identityCache.size && !scan.value[0] && !full };
}

test("unbound entry hands off once, removes the stale scan and leaves no page on return", async t => {
  const request = t.mock.method(globalThis, "fetch", async () => Response.json({ has_binding_express_mobile: false }));
  for (const installed of [true, false]) {
    const view = localPage({ installed });
    await view.refresh("open");
    assert.equal(view.cleared(), true);
    assert.deepEqual(view.calls, [IDENTITY_APP_URL.pinduoduo, ...installed ? [] : ["web"], "close"]);
  }
  assert.deepEqual(request.mock.calls.map(c => c.arguments[0]), [check, check]);
});

test("only user actions can leave for PDD, even if opening the app pauses the local page", async t => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ has_binding_express_mobile: false }));
  const renewal = localPage();
  await renewal.refresh();
  assert.equal(renewal.cleared(), true);
  assert.deepEqual(renewal.calls, ["close"]);
  const manual = localPage({ leaveDuringOpen: true });
  await manual.refresh("manual");
  assert.deepEqual(manual.calls, [IDENTITY_APP_URL.pinduoduo, "close"]);
});

test("an unbound result retires only the code observed at request start even after a scene change", async t => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ has_binding_express_mobile: false }));
  for (const replaced of [false, true]) {
    const view = localPage();
    const pending = view.refresh("open");
    view.active.current = false;
    view.generation.current++;
    const newer = { ...view.cached, code: { value: "007654" } };
    if (replaced) view.identityCache.set("pinduoduo", newer);
    await pending;
    assert.equal(view.identityCache.get("pinduoduo"), replaced ? newer : undefined);
    assert.deepEqual(view.calls, []);
  }
});

test("preparing the official web page cannot outlive the originating identity view", async t => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ has_binding_express_mobile: false }));
  for (const interruption of ["exit", "background", "resume", "logout"]) {
    const view = localPage({ installed: false, prepareWeb() {
      if (interruption === "exit") view.mounted.current = false;
      if (interruption === "background") view.active.current = false;
      if (interruption === "resume") view.generation.current++;
      if (interruption === "logout") clearPlatformLogin("pinduoduo", view.cached.generation);
    } });
    await view.refresh("open");
    assert.equal(view.disposed(), 1, interruption);
    assert.deepEqual(view.calls, [IDENTITY_APP_URL.pinduoduo], interruption);
  }
});


test("unverified ownership retires the displayed code and calls for login without changing the account", async t => {
  const request = t.mock.method(globalThis, "fetch", async () => Response.json(code));
  const view = localPage({ ambiguous: true });
  await view.refresh("manual");
  assert.equal(view.cleared(), true);
  assert.equal(view.failure(), "expired");
  assert.deepEqual(view.calls, []);
  assert.equal(request.mock.callCount(), 0);
  assert.equal(platformSession("pinduoduo")?.generation, view.cached.generation);
});

test("an expired PDD identity can sign in directly or via the missing-app fallback", async t => {
  const request = t.mock.method(globalThis, "fetch", async () => Response.json(code));
  for (const [action, installed, expected] of [
    ["login", true, ["login"]],
    ["app", false, [IDENTITY_APP_URL.pinduoduo, "login"]],
    ["app", true, [IDENTITY_APP_URL.pinduoduo]],
  ] as const) {
    const view = localPage({ ambiguous: true, installed });
    await view.refresh("open");
    assert.equal(view.failure(), "expired");
    assert.deepEqual(view.calls, []);
    await view.openRecovery(action);
    assert.deepEqual(view.calls, expected);
    assert.equal(view.disposed(), 0);
    assert.equal(platformSession("pinduoduo")?.generation, view.cached.generation);
  }
  assert.equal(request.mock.callCount(), 0);
});

test("ownership failure first detected on the web route offers login on the same page", async () => {
  const view = localPage({ ambiguous: true, installed: false });
  await view.openRecovery("app");
  assert.equal(view.failure(), "expired");
  await view.openRecovery("login");
  assert.deepEqual(view.calls, [IDENTITY_APP_URL.pinduoduo, "login"]);
  assert.equal(platformSession("pinduoduo")?.generation, view.cached.generation);
});

test("expired recovery ignores a departed page and a replacement account", async () => {
  const left = localPage({ ambiguous: true, installed: false, leaveDuringOpen: true });
  await left.refresh("open");
  await left.openRecovery("app");
  assert.deepEqual(left.calls, [IDENTITY_APP_URL.pinduoduo]);
  const changed = localPage({ ambiguous: true });
  await changed.refresh("open");
  login();
  await changed.openRecovery("login");
  assert.deepEqual(changed.calls, []);
});

test("manual refresh supersedes a pending independent web fallback without losing the new code", async t => {
  const ready = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const view = localPage({ installed: false, prepareWeb() { ready.resolve(); return release.promise; } });
  const updated = { result: { ...code.result, identification_code: "007654" } };
  t.mock.method(globalThis, "fetch", async (url: string) => Response.json(url === generate ? updated : {}));
  const pending = view.openRecovery("app");
  await ready.promise;
  await view.refresh("manual");
  assert.equal(view.identityCache.get("pinduoduo")?.code.value, "007654");
  assert.notEqual(view.identityCache.get("pinduoduo"), view.cached);
  release.resolve();
  await pending;
  assert.equal(view.shown(), "007654");
  assert.equal(view.failure(), null);
  assert.equal(view.disposed(), 1);
  assert.deepEqual(view.calls, [IDENTITY_APP_URL.pinduoduo]);
});

test("the verification callback cannot refresh a superseded identity view", async () => {
  for (const interruption of ["exit", "background", "resume"]) {
    const view = localPage({ async verify(current) {
      assert.equal(current?.(), true);
      if (interruption === "exit") view.mounted.current = false;
      if (interruption === "background") view.active.current = false;
      if (interruption === "resume") view.generation.current++;
      assert.equal(current?.(), false);
      view.calls.push("invalidated");
      return true;
    } });
    await view.openRecovery("verification");
    assert.deepEqual(view.calls, ["invalidated"]);
    assert.equal(view.identityCache.get("pinduoduo"), view.cached);
  }
});

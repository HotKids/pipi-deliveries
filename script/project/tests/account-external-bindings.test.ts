import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { memory } from "./state-storage-mock";
import { saveGatewayToken } from "../services/credentials";
import { ENHANCEMENT_ROUTE, loadEnhancementIdentity, enhancementIdentityFingerprint } from "../services/enhanced-account";
import { AccountApi } from "../services/account-api";
import { parseAccountSyncResponse } from "../services/account-parser";
import { accountListAppRoutes, fetchAccountExternalAppRoutes, parcelToShipment } from "../services/account-sync";
import { loadAccountAppRoutes, pruneAccountAppRoutes, saveAccountAppRoutes } from "../services/routes";
import { emptyState } from "../services/storage";
import { readDiagnostics, setDiagnosticsEnabled, writeDiagnostic } from "../services/logger";
import type { AccountBinding } from "../models";
import { clearPlatformLogin, platformSession, savePlatformLogin } from "../services/platform-accounts";

const owner: AccountBinding = { source: "interface5", phone: "13800000000", boundAtMs: 1 };
const other: AccountBinding = { ...owner, phone: "13900000001" };
const bindings: AccountBinding[] = [other, { ...other, source: "interface6" }, owner];
const mailNo = "CN_SYNTHETIC_1348";
const link = "cainiao://startapp/logistic?comefrom=xiaomi&mailNo=" + mailNo + "&cpCode=ZTO";
const entry = { type: "app", link };
const row = { mailNo, phone: owner.phone, cpCode: "ZTO", provider: "CaiNiao", stateNum: 104, jumpList: [entry] };
const feed = (rows: object[]) => ({ code: 0, data: { expressList: rows } });
const shipment = parcelToShipment(parseAccountSyncResponse("interface5", feed([row]))[0], [other.phone, owner.phone])!;
const original = AccountApi.prototype.sync;
const controller = new AbortController();
const expected = [{ kind: "cainiao", url: link }];
const log = () => readDiagnostics().find(e => e.event === "detail.external.routes")?.details;
let current = { bindings, shipments: [shipment] };
let rows: object[] = [row];
let duringRead = () => {};
let calls = 0;
const open = () => fetchAccountExternalAppRoutes(shipment, controller.signal, owner, () => current);
memory.set("keychain:pipi_deliveries_account_v5_identity_v1", JSON.stringify({
  userId: "1234567890", oaid: "0011223344556677", vaid: "8899aabbccddeeff",
}));
setDiagnosticsEnabled(true);
try {
  AccountApi.prototype.sync = async request => {
    calls++;
    duringRead();
    return feed(request.phones?.length === 2 && request.phones[0] === current.bindings[0].phone &&
      request.phones[1] === owner.phone ? rows : []);
  };
  const cacheInputs = (phone: string) => accountListAppRoutes(
    parseAccountSyncResponse("interface5", feed([{ ...row, phone }])), { ...emptyState(), ...current });
  assert.equal(cacheInputs(owner.phone).length, 1);
  assert.deepEqual(cacheInputs(other.phone), [], "home must not cache another binding's link under this owner");
  assert.deepEqual(await open(), expected, "a single binding returns an empty list while home returns this shipment");
  assert.equal(log()?.v5Bindings, 2);
  assert.equal(log()?.result, "ready");
  assert.deepEqual(await open(), expected);
  assert.equal(log()?.result, "cached");
  assert.equal(calls, 1, "one list request, then cache only");
  current = { bindings: [other], shipments: [shipment] };
  assert.deepEqual(await open(), [], "do not use a cached capability after the binding is removed");
  assert.equal(calls, 1);
  current = { bindings, shipments: [shipment] };
  pruneAccountAppRoutes([]);

  const currentNative = "cainiao://startapp/logistic?from=xiaomi&mailNo=" + mailNo;
  rows = [{ ...row, jumpList: [{ ...entry, link: currentNative }] }];
  assert.deepEqual(await open(), [{ kind: "cainiao", url: currentNative }]);
  assert.deepEqual(loadAccountAppRoutes(shipment.accountRecord!), [{ kind: "cainiao", url: currentNative }]);
  pruneAccountAppRoutes([]);
  rows = [{ ...row, phone: other.phone, jumpList: [{ ...entry, link: currentNative }] }];
  assert.deepEqual(await open(), [], "an omitted link carrier does not permit a different binding");
  assert.equal(log()?.result, "binding_mismatch");

  const jdLink = "openapp.jdmobile://virtual?params=synthetic";
  const jdRow = { ...row, mailNo: "9876543210987654", cpCode: "JDKD", provider: "JingDong",
    jumpList: [{ type: "app", link: jdLink }] };
  const jd = parcelToShipment(parseAccountSyncResponse("interface5", feed([jdRow]))[0], [other.phone, owner.phone])!;
  jd.identity.projectedWaybill = "SF_SYNTHETIC_0020";
  jd.identity.courierCode = "SF";
  current = { bindings, shipments: [shipment, jd] };
  const openJd = () => fetchAccountExternalAppRoutes(jd, controller.signal, owner, () => current);
  const beforeJd = calls;
  rows = [row];
  const [tracking] = await openJd();
  assert.equal(calls, beforeJd, "a confirmed JD order must open without waiting for getList");
  assert.equal(log()?.result, "jd_order_page");
  assert.equal(tracking?.kind, "jd", "an older JD order may have fallen out of the Xiaomi list");
  assert.ok(tracking.url.startsWith("openapp.jdmobile://virtual?params="));
  const params = JSON.parse(new URL(tracking.url).searchParams.get("params")!);
  const page = new URL(params.url);
  assert.equal(params.category, "jump");
  assert.equal(params.des, "m");
  assert.equal(page.origin + page.pathname, "https://trade.m.jd.com/order/deal_wuliu_jdm.shtml");
  assert.deepEqual(page.searchParams.getAll("dealId"), [jdRow.mailNo]);
  assert.ok(!params.url.includes(jd.identity.projectedWaybill));
  assert.deepEqual(loadAccountAppRoutes(jd.accountRecord!), [], "a computed link is not a source credential");
  assert.ok(!JSON.stringify(log()).includes(jdRow.mailNo));
  rows = [{ ...jdRow, jumpList: [] }];
  assert.deepEqual(await openJd(), [tracking], "the same order may omit jumpList");
  const cacheFeed = (entry: object) => saveAccountAppRoutes(accountListAppRoutes(
    parseAccountSyncResponse("interface5", feed([entry])), { ...emptyState(), ...current }));
  assert.equal(cacheFeed(jdRow), 1);
  assert.deepEqual(await openJd(), [tracking, { kind: "jd", url: jdLink }],
    "a missing JD login leaves the order page first and the source link available");
  const renewed = jdLink + "-renewed";
  assert.equal(cacheFeed({ ...jdRow, jumpList: [{ type: "app", link: renewed }] }), 1);
  assert.deepEqual(loadAccountAppRoutes(jd.accountRecord!), [{ kind: "jd", url: renewed }]);
  for (const conflict of [{ phone: other.phone }, { cpCode: "ZTO" }, { provider: "CaiNiao" },
    { mailNo: "9876543210987655" }, { jumpList: [] }, { jumpList: [{ type: "app", link: "https://example.invalid/" }] }]) {
    assert.equal(cacheFeed({ ...jdRow, ...conflict }), 0);
    assert.deepEqual(await openJd(), [tracking, { kind: "jd", url: renewed }], "retain the latest valid original link");
  }
  assert.equal(log()?.result, "jd_login_missing");
  Object.assign(globalThis, { UUID: { string: randomUUID } });
  const credentials = { kind: "web" as const, cookies: ["pt_key", "pt_pin"].map((name, i) => ({
    name, value: "synthetic-" + i, domain: ".jd.com", path: "/", isSecure: true, isHTTPOnly: true, isSessionOnly: false,
  })) };
  const login = () => savePlatformLogin("jingdong", platformSession("jingdong")?.generation ?? "", credentials, "synthetic-1");
  const originalFetch = globalThis.fetch;
  const clock = Date.now;
  let time = clock();
  let requests = 0;
  const empty = { code: "0", orderId: jdRow.mailNo, orderMessageList: [] };
  let response: unknown = empty;
  let beforeResponse = () => {};
  const source = { kind: "jd", url: renewed };
  try {
    Date.now = () => time;
    login();
    globalThis.fetch = async (url, options) => {
      requests++;
      assert.ok(String(url).endsWith("functionId=orderTrackBusiness"));
      assert.equal(JSON.parse(new URLSearchParams(String(options?.body)).get("body")!).orderId, jdRow.mailNo);
      beforeResponse();
      if (response === null) throw new Error("Synthetic timeout");
      return new Response(JSON.stringify(response));
    };
    setDiagnosticsEnabled(false);
    assert.deepEqual(await openJd(), [source]);
    assert.ok(!readDiagnostics().some(event => event.details.result === "jd_order_missing"));
    setDiagnosticsEnabled(true);
    assert.deepEqual(await openJd(), [source]);
    assert.equal(requests, 1);
    time += 121_000;
    assert.deepEqual(await openJd(), [source]);
    assert.equal(log()?.result, "jd_order_missing");
    assert.equal(log()?.selected, false);
    response = { ...empty, orderMessageList: [{ crateTime: "今天 10:08", message: "Private synthetic text" }] };
    time += 121_000;
    assert.deepEqual(await openJd(), [tracking, source]);
    assert.equal(log()?.selected, true);
    assert.equal(log()?.returnedTrackCount, 1);
    assert.equal(requests, 3);
    for (const reply of [
      { code: 0, data: { code: 601, orderMessageList: [] } }, { code: 0, data: [{ msg: "登录失效" }] },
      { code: 0, data: { packages: [{ msg: "请先登录" }] } }, { code: 0, error: "登录失效" },
      { code: 0, data: { errorCode: "601" } }, { code: 0, data: { errorMessage: "请先登录" } },
      { code: 0, data: { packages: "unavailable" } }, { code: 0, packages: [null] },
      { code: 0, data: ["unreadable"] }, { code: [0] }, { code: 0, orderId: [jdRow.mailNo] },
    ]) {
      time += 121_000;
      response = reply;
      assert.deepEqual(await openJd(), [tracking, source], JSON.stringify(reply));
      response = empty;
      assert.deepEqual(await openJd(), [source], "an uncertain result must not be cached");
    }
    for (const trackNodeState of ["收货地址　：Synthetic", "收货地址\u00a0：Synthetic", "暂无物流信息", "暂无物流动态", "\u00a0收货地址：Synthetic", "\uFEFF暂无物流动态　", "已收件"]) {
      time += 121_000;
      response = { ...empty, orderMessageList: [{ message: "", trackNodeState, crateTime: "今天 11:10" }] };
      assert.deepEqual(await openJd(), trackNodeState === "已收件" ? [tracking, source] : [source]);
    }
    const normalFetch = globalThis.fetch;
    for (const latestEmpty of [false, true]) {
      time += 121_000;
      const before = requests;
      const valid = { ...empty, orderMessageList: [{ message: "已收件", crateTime: "今天 11:09" }] };
      const expected = latestEmpty ? [source] : [tracking, source];
      let release!: (response: Response) => void;
      const firstReply = new Promise<Response>(resolve => { release = resolve; });
      globalThis.fetch = async () => { requests++; return firstReply; };
      const earlier = openJd();
      globalThis.fetch = normalFetch;
      response = latestEmpty ? empty : valid;
      assert.deepEqual(await openJd(), expected);
      release(new Response(JSON.stringify(latestEmpty ? valid : empty)));
      const late = await earlier;
      assert.deepEqual(await openJd(), expected, "a late preflight must not supersede the newer decision");
      assert.deepEqual(late, expected);
      assert.equal(requests, before + 2);
    }
    for (const reply of [
      { code: "1", msg: "订单不存在", orderId: jdRow.mailNo },
      { ...empty, orderMessageList: [{ message: "暂无物流信息" }] },
    ]) {
      time += 121_000;
      response = reply;
      assert.deepEqual(await openJd(), [source], "an explicit absence can select the original");
    }
    for (const reply of [null, { code: 0, msg: "请先登录" }, { ...empty, orderMessageList: [{}] },
      { ...empty, success: false }, { ...empty, msg: "请先登录" }, { ...empty, code: "500" },
      { ...empty, code: "1", msg: "订单不存在", orderId: jdRow.mailNo + "1" },
      { ...empty, orderMessageList: [{ message: "暂无物流信息" }, {}] },
      { ...empty, orderId: jdRow.mailNo + "1" }, { ...empty, packages: [{}, {}] },
      { ...empty, other: { orderMessageList: [] } }]) {
      time += 121_000;
      response = reply;
      assert.deepEqual(await openJd(), [tracking, source]);
    }
    time += 121_000;
    const acknowledged = { code: 0, data: { orderId: jdRow.mailNo } };
    response = acknowledged;
    setDiagnosticsEnabled(false);
    assert.deepEqual(await openJd(), [source], "an acknowledged order with no messages uses the issued link");
    assert.ok(!readDiagnostics().some(event => event.details.exitReason === "jd_list_absent"));
    setDiagnosticsEnabled(true);
    time += 121_000;
    assert.deepEqual(await openJd(), [source]);
    assert.equal(log()?.exitReason, "jd_list_absent");
    assert.equal(log()?.matchedOrderCount, 1);
    for (const reply of [{ code: 0 }, { code: "0", data: null },
      { code: 0, orderMessageList: [{ message: "收货地址：Synthetic home" }] }]) {
      time += 121_000;
      response = reply;
      assert.deepEqual(await openJd(), [source], "a successful reply need not echo the requested order");
      assert.equal(log()?.matchedOrderCount, 0);
    }
    for (const message of ["您提交了订单，请等待系统确认", "温馨提示：您的订单预计明天送达，请您做好收货安排"]) {
      response = { ...empty, orderMessageList: [{ crateTime: "今天 18:31:02", message }] };
      time += 121_000;
      assert.deepEqual(await openJd(), [tracking, source], "one JD event is enough");
      assert.equal(log()?.returnedTrackCount, 1);
    }
    for (const [reply, reason] of [
      [{ ...acknowledged, data: { orderId: jdRow.mailNo + "1" } }, "jd_order_conflict"],
      [{ ...empty, packages: [{}, {}] }, "jd_multiple_packages"],
      [{ ...empty, orderMessageList: [{ message: "Private synthetic text" }] }, "jd_untimed_messages"],
      [{ code: 0, data: "unreadable" }, "jd_invalid_data"],
      [{ ...acknowledged, msg: "请先登录" }, "jd_login_required"],
      [{ ...acknowledged, success: false }, "jd_negative_result"],
    ] as const) {
      time += 121_000;
      response = reply;
      assert.deepEqual(await openJd(), [tracking, source]);
      assert.equal(log()?.exitReason, reason);
      if (reason === "jd_untimed_messages") assert.equal(log()?.candidateCount, 1);
    }
    time += 121_000;
    const parcelRow = { ...jdRow, mailNo: "JDTESTPARCEL", jumpList: [{ type: "app", link: renewed }] };
    const parcel = parcelToShipment(parseAccountSyncResponse("interface5", feed([parcelRow]))[0], [owner.phone])!;
    const realParcel = { ...parcel, platformFields: { waybill: parcelRow.mailNo, waybillGeneration: 0,
      jdOrder: { id: jdRow.mailNo, generation: platformSession("jingdong")!.generation } } };
    current = { bindings, shipments: [parcel] };
    assert.equal(cacheFeed(parcelRow), 1);
    const previous = requests;
    assert.deepEqual(await fetchAccountExternalAppRoutes(parcel, controller.signal, owner, () => current),
      [source], "an issued link alone needs no preflight");
    assert.equal(requests, previous);
    assert.deepEqual(await fetchAccountExternalAppRoutes(parcel, controller.signal, owner, () => current, () => jdRow.mailNo),
      [tracking, source], "a cloud-only hint may open the order but cannot query JD");
    assert.equal(requests, previous);
    current = { bindings, shipments: [realParcel] };
    response = empty;
    const openParcel = () => fetchAccountExternalAppRoutes(realParcel, controller.signal, owner, () => current);
    assert.deepEqual(await openParcel(), [source]);
    assert.equal(requests, previous + 1, "a JD order associated locally with a real waybill is eligible");
    time += 121_000;
    beforeResponse = () => { current = { bindings, shipments: [parcel] }; };
    assert.deepEqual(await openParcel(), [], "a removed local association invalidates the result");
    current = { bindings, shipments: [shipment, jd] };
    beforeResponse = () => {};
    const diagnostics = JSON.stringify(readDiagnostics().filter(entry => entry.event === "detail.external.routes"));
    for (const secret of [jdRow.mailNo, owner.phone, "synthetic-1", renewed, "Private synthetic text"]) {
      assert.ok(!diagnostics.includes(secret));
    }
    time += 121_000;
    response = empty;
    const abort = new AbortController();
    beforeResponse = () => abort.abort();
    assert.deepEqual(await fetchAccountExternalAppRoutes(jd, abort.signal, owner, () => current), []);
    beforeResponse = () => { current = { bindings: [other], shipments: [jd] }; };
    assert.deepEqual(await openJd(), [], "the binding changed while the reply was pending");
    current = { bindings, shipments: [shipment, jd] };
    beforeResponse = () => { login(); };
    assert.deepEqual(await openJd(), [], "an old JD session cannot redirect the new login");
    beforeResponse = () => {};
    {
      // A projected order may have only the computed tracking page. A complete
      // carrier timeline does not say whether that page contains order messages.
      Object.assign(Crypto, {
        hmacSHA256: (value: string, key: string) => ({
          toHexString: () => createHmac("sha256", key).update(value).digest("hex"),
        }),
        generateSymmetricKey: () => ({ toHexString: () => "0123456789abcdef0123456789abcdef" }),
      });
      Object.assign(Data, { fromFile: () => null });
      const identity = loadEnhancementIdentity();
      saveGatewayToken("Synthetic-Test01");
      const enhanced = { ...owner, enhancedMode: true as const, enhancedAtMs: time,
        enhancedIdentityFingerprint: enhancementIdentityFingerprint(identity) };
      const parcel = { ...jd, identity: { ...jd.identity, projectedWaybill: "JDSYNTHETIC123", courierCode: "JD" } };
      const restore = () => { current = { bindings: [other, enhanced], shipments: [parcel] }; };
      restore();
      const openMissing = () => fetchAccountExternalAppRoutes(parcel, controller.signal, enhanced, () => current);
      pruneAccountAppRoutes([]);
      const route = jdLink + "-official";
      const legacy = { kind: "jd", url: route };
      const preflight = globalThis.fetch;
      let lookups = 0, issued = route, changed = false;
      let requestBody: any;
      globalThis.fetch = async (url, options) => {
        if (new URL(String(url)).pathname !== ENHANCEMENT_ROUTE) return preflight(url, options);
        lookups++;
        requestBody = JSON.parse(String(options?.body));
        if (changed) current = { ...current, bindings: [owner] };
        return new Response(JSON.stringify({ interface: "v3", jdAppUrl: issued }));
      };
      time += 121_000;
      response = { code: 0 };
      assert.deepEqual(await openMissing(), [legacy], "zero JD messages use a verified Samsung App target even without jumpList");
      assert.deepEqual(requestBody, { operation: "sync", purpose: "jd_app", identity,
        orders: [{ phone: owner.phone, orderId: jdRow.mailNo, waybill: parcel.identity.projectedWaybill }] });
      assert.deepEqual(await openMissing(), [legacy]);
      assert.equal(lookups, 1, "a verified link survives subsequent opens");
      assert.ok(!JSON.stringify(log()).includes(route));
      pruneAccountAppRoutes([]);
      changed = true;
      assert.deepEqual(await openMissing(), [], "the binding was removed while resolving the link");
      assert.deepEqual(loadAccountAppRoutes(parcel.accountRecord!), []);
      restore();
      changed = false;
      issued = "https://invalid.example/";
      assert.deepEqual(await openMissing(), [tracking], "an untrusted response cannot become a target");
      assert.deepEqual(loadAccountAppRoutes(parcel.accountRecord!), []);
      for (const result of [{ code: 0, orderMessageList: [{ message: "Synthetic", crateTime: "今天 11:10" }] },
        { code: 0, orderId: "00000000123" }, null]) {
        time += 121_000;
        response = result;
        const before = lookups;
        assert.deepEqual(await openMissing(), [tracking]);
        assert.equal(lookups, before, "a valid message, mismatch or transport failure never requests a generated link");
      }
      globalThis.fetch = preflight;
      current = { bindings, shipments: [shipment, jd] };
      assert.equal(cacheFeed({ ...jdRow, jumpList: [{ type: "app", link: renewed }] }), 1);
      time += 121_000;
    }
    response = { code: "601" };
    assert.deepEqual(await openJd(), [tracking, source]);
    const refused = requests;
    assert.deepEqual(await openJd(), [tracking, source]);
    assert.equal(requests, refused, "the endpoint refusal is shared");
    assert.equal(log()?.result, "jd_cooldown");
  } finally {
    globalThis.fetch = originalFetch;
    Date.now = clock;
    clearPlatformLogin("jingdong", platformSession("jingdong")?.generation ?? "");
  }
  for (const after of [
    { bindings: [other], shipments: [jd] },
    { bindings: [{ ...owner, boundAtMs: 2 }], shipments: [jd] },
    { bindings, shipments: [{ ...jd, identity: { ...jd.identity, orderId: "9876543210987655" } }] },
  ]) {
    current = after;
    assert.deepEqual(await openJd(), [], "a stale detail must not open a cached JD link");
  }
  pruneAccountAppRoutes([]);
  assert.deepEqual(await openJd(), [], "a changed order must not open the local tracking page");
  assert.equal(calls, beforeJd);

  const unconfirmed = { ...jd, identity: { ...jd.identity, orderId: "" } };
  current = { bindings, shipments: [unconfirmed] };
  const lookup = () => fetchAccountExternalAppRoutes(unconfirmed, controller.signal, owner, () => current);
  for (const conflict of [{ phone: other.phone }, { cpCode: "ZTO" }, { provider: "CaiNiao" },
    { jumpList: [{ type: "app", link: "https://example.invalid/" }] }]) {
    rows = [{ ...jdRow, ...conflict }];
    assert.deepEqual(await lookup(), [], "a conflicting or rejected source must not trigger order navigation");
  }
  rows = [row, jdRow];
  duringRead = () => { current = { bindings: [other], shipments: [unconfirmed] }; };
  assert.deepEqual(await lookup(), [], "unbinding during the list read cancels JD navigation");
  current = { bindings, shipments: [unconfirmed] };
  duringRead = () => { current = { bindings, shipments: [{ ...jd, identity: { ...jd.identity, orderId: "9876543210987655" } }] }; };
  assert.deepEqual(await lookup(), [], "a changed order must not inherit the previous target");
  duringRead = () => {};
  current = { bindings, shipments: [shipment, unconfirmed] };
  assert.deepEqual(loadAccountAppRoutes(jd.accountRecord!), []);
  assert.deepEqual(await lookup(), [{ kind: "jd", url: jdLink }]);
  assert.deepEqual(loadAccountAppRoutes(shipment.accountRecord!), [], "restoring JD must not cache unrelated rows");
  assert.deepEqual(await lookup(), [{ kind: "jd", url: jdLink }]);
  assert.equal(log()?.result, "cached");
  pruneAccountAppRoutes([]);
  rows = [];
  const numeric = { ...jdRow, mailNo: "350000000001", name: "JD Express", jumpList: [] };
  const parcel = parcelToShipment(parseAccountSyncResponse("interface5", feed([numeric]))[0], [owner.phone])!;
  current = { bindings, shipments: [parcel] };
  assert.deepEqual(await fetchAccountExternalAppRoutes(parcel, controller.signal, owner, () => current), [],
    "a numeric carrier waybill is not a shopping order");
  current = { bindings, shipments: [shipment] };

  for (const [input, result] of [
    [[], "record_missing"],
    [[{ ...row, phone: other.phone }], "binding_mismatch"],
    [[{ ...row, phone: "" }], "binding_mismatch"],
    [[{ ...row, provider: "ShunFeng" }], "provider_mismatch"],
    [[{ ...row, cpCode: "YTO" }], "carrier_mismatch"],
    [[{ ...row, jumpList: [{ type: "h5", link: "https://example.invalid" }] }], "links_missing"],
    [[{ ...row, jumpList: [{ ...entry, link: link.replace(mailNo, "OTHER") }] }], "links_rejected"],
  ] as [object[], string][]) {
    rows = input;
    const before = calls;
    assert.deepEqual(await open(), []);
    assert.equal(calls, before + 1);
    assert.equal(log()?.result, result);
    assert.deepEqual(loadAccountAppRoutes(shipment.accountRecord!), []);
    const text = JSON.stringify(log());
    for (const privateValue of [link, mailNo, owner.phone, other.phone]) assert.ok(!text.includes(privateValue));
  }
  rows = [{ ...row, jumpList: [
    { ...entry, link: link.replace("xiaomi", "synthetic") },
    { ...entry, link: link.replace("xiaomi", "synthetic") },
    { ...entry, link: "tbopen://m.taobao.com/tbopen/index.html?action=invalid" },
    { ...entry, link: "alipays://platformapi/startapp?appId=invalid" },
    { ...entry, link: "synthetic://private.invalid/?value=private" },
  ] }];
  assert.deepEqual(await open(), []);
  assert.equal(log()?.appLinkFailures, "cainiao.source,taobao.action,alipay.app,other.scheme");
  writeDiagnostic("detail.external.routes", { result: "links_rejected", appLinkFailures: "cainiao.source," + link });
  assert.equal(log()?.appLinkFailures, undefined, "drop the entire field on an unknown code");
  writeDiagnostic("detail.external.routes", { result: "ready", appLinkFailures: "cainiao.source" });
  assert.equal(log()?.appLinkFailures, undefined, "keep failure evidence out of successful entries");
  current = { bindings: [{ ...other, phone: "13900000000" }, owner], shipments: [shipment] };
  rows = [{ ...row, phone: "****0000" }];
  assert.deepEqual(await open(), [], "a masked suffix must not select either of two possible owners");
  assert.equal(log()?.result, "binding_mismatch");
  rows = [row];
  for (const after of [
    { bindings: [other, { ...owner, boundAtMs: 2 }], shipments: [shipment] },
    { bindings, shipments: [] },
    { bindings, shipments: [{ ...shipment, accountRecord: { ...shipment.accountRecord!, companyCode: "YTO" } }] },
  ]) {
    current = { bindings, shipments: [shipment] };
    duringRead = () => { current = after; };
    assert.deepEqual(await open(), []);
    assert.equal(log()?.result, "stale_target");
    assert.deepEqual(loadAccountAppRoutes(shipment.accountRecord!), []);
  }
} finally {
  AccountApi.prototype.sync = original;
  setDiagnosticsEnabled(false);
}

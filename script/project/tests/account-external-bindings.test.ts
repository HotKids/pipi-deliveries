import assert from "node:assert/strict";
import { memory } from "./state-storage-mock";
import { AccountApi } from "../services/account-api";
import { parseAccountSyncResponse } from "../services/account-parser";
import { accountListAppRoutes, fetchAccountExternalAppRoutes, parcelToShipment } from "../services/account-sync";
import { loadAccountAppRoutes, pruneAccountAppRoutes, saveAccountAppRoutes } from "../services/routes";
import { emptyState } from "../services/storage";
import { readDiagnostics, setDiagnosticsEnabled, writeDiagnostic } from "../services/logger";
import type { AccountBinding } from "../models";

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
  assert.deepEqual(await openJd(), [{ kind: "jd", url: jdLink }],
    "match the original JD record instead of its projected carrier");
  const renewed = jdLink + "-renewed";
  assert.equal(cacheFeed({ ...jdRow, jumpList: [{ type: "app", link: renewed }] }), 1);
  assert.deepEqual(loadAccountAppRoutes(jd.accountRecord!), [{ kind: "jd", url: renewed }]);
  for (const conflict of [{ phone: other.phone }, { cpCode: "ZTO" }, { provider: "CaiNiao" },
    { mailNo: "9876543210987655" }, { jumpList: [] }, { jumpList: [{ type: "app", link: "https://example.invalid/" }] }]) {
    assert.equal(cacheFeed({ ...jdRow, ...conflict }), 0);
    assert.deepEqual(await openJd(), [{ kind: "jd", url: renewed }], "retain the latest valid original link");
  }
  assert.equal(log()?.result, "cached");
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

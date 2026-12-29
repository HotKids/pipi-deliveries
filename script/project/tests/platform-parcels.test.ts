import assert from "node:assert/strict";
import { platformShipment } from "./platform-refresh-fixture";
import { readFileSync as readFixture } from "node:fs";
import { createHash, generateKeyPairSync, privateDecrypt, randomBytes, randomUUID, constants } from "node:crypto";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import type { Shipment } from "../models";
import { memory, NOW } from "./state-storage-mock";
import { code128Widths } from "../services/code128";
import { encryptFengchaoChallenge } from "../services/fengchao-rsa";
import {
  accountStatus, clearPlatformLogin, currentPlatformSession, notePlatformSync, platformAccountSubtitle, platformSession, readPlatformAccount, saveCainiaoNickname, savePlatformLogin,
  trustedPlatformPage,
} from "../services/platform-accounts";
import { identityCodeFromResponse, fetchStationIdentity, openProviderController, readCainiaoProfileNickname, readCainiaoSenderAppointments,
  refreshPddNickname, retainJdLoginView, stationIdentityDestination } from "../services/platform-wire";
import { cainiaoHandoffId, cainiaoHandoffs, cainiaoParcelDetails, cainiaoRecipientParcels, cainiaoStationArrivals,
  displayDeliveryEstimate, parseHandoffWindow, pddParcelAppURL, pddParcelDetailPath, pddPickupParcels,
  recentPddDiscovery } from "../services/platform-parcel-data";
import { cabinetParcels, type CabinetParcel } from "../services/fengchao-account";
import { capturedJdOrder, cloudPddParcelAppURL, displayedPlatformFields, enrichPlatformParcel, hasPddParcelSource,
  keepPlatformFields, matchPlatformParcel, pddParcelProductImage } from "../services/platform-parcel-merge";
import { parseCloudParcelDetails } from "../services/cloud-parcel-metadata";
import { cainiaoImageCacheKey, productImageCachePath } from "../services/product-image-cache";
import { activePickupCards, nextPickupArtwork, parcelActivityContent, shipmentForPickupTarget, withPickupArtwork } from "../services/parcel-pickup";
import { registerProjectionViewportHost } from "../services/projection-viewport";
import { clearDiagnostics, readDiagnostics, setDiagnosticsEnabled } from "../services/logger";
import {
  fetchJdParcels, fetchPddOrders,
  isJdOrderEstimateCoolingDown,
  isJdWaybillDiscoveryCoolingDown,
  resetJdEstimateCooldownsForTests,
} from "../services/platform-web-parcels";
import { needsParcelDetailFields, refreshParcelDetailFields } from "../services/parcel-detail-fields";

const {
  completeCurrentParcelCard, emptyState, expireDueParcelHandoffs, loadState, saveCloudPddParcels, savePlatformParcelData,
  saveCloudPddParcelSource, saveRecognizedParcelCode, saveState, setParcelHandoffWindow, setPickupCardNote, visibleShipments,
} = await import("../services/storage");
const { pickupCabinetActions, performPickupAction, platformRefreshMessage, refreshPlatformParcels } =
  await import("../services/platform-parcel-sync");
const { manualRefreshTasks } = await import("../services/sync/manual-chain-runner");

const waybill = "YT000000008123";
const order = "88000008123";
const key = "synthetic-cainiao-account";
test("PDD app detail opens the exact parcel using the native scheme", () => {
  const parcel = { ownerKey: "synthetic-pdd-owner", orderId: order, shippingId: "73000919" };
  const path = "/psnl_goods_help.html?_t_module_name=assistant_waybill&shipping_id=73000919&tracking_number=" + waybill;
  assert.equal(pddParcelDetailPath(parcel.shippingId, waybill), path);
  assert.equal(pddParcelAppURL(parcel, waybill), "pinduoduo://com.xunmeng.pinduoduo" + path);
  assert.equal(pddParcelAppURL(undefined, waybill), "");
  assert.equal(pddParcelAppURL({ ...parcel, ownerKey: "" }, waybill), "");
  assert.equal(pddParcelAppURL({ ...parcel, orderId: "" }, waybill), "");
  assert.equal(pddParcelAppURL({ ...parcel, shippingId: "1&bad=1" }, waybill), "");
  assert.equal(pddParcelAppURL(parcel, waybill + "#other"), "");
});
const pickupInput = { source: "cainiao", waybill, code: "1-5-0012", name: "测试菜鸟驿站", address: "测试路 1 号" } as const;
const rediscovered = cainiaoRecipientParcels({ packages: [{
  status: "WAIT_PICKUP", mailNo: waybill, tbOrderId: order,
  packageItem: [{ itemTitle: "示例商品" }],
  packageStation: { authCode: "NEED_SMS", showPickupCode: "１-５-００１２", pointName: "测试菜鸟驿站", address: "测试路 1 号" },
  packageDyn: { arriveTime: "预计明天送达" },
}] }, NOW);

function shipment(overrides: Partial<Shipment> = {}): Shipment {
  return {
    identity: { id: "parcel-fixture", bindingSource: null, sourceOwner: "manual", sourceId: waybill, phoneTail: "",
      courierCode: "YTO", companyName: "圆通速递", manuallyAdded: true, createdAtMs: NOW - 20_000 },
    timeline: {
      provider: "picker", waybill, courierCode: "YTO", companyName: "圆通速递", semantic: "WAITING_PICKUP",
      statusEventAtMs: NOW - 10_000, latestTimeText: "2026-09-08 13:59", latestDetail: "快递已到驿站",
      tracks: [{
        timeMs: NOW - 10_000, timeText: "2026-09-08 13:59", detail: "快递已到驿站", statusCode: "", raw: {},
      }], successAtMs: NOW - 10_000,
    },
    updatedAtMs: NOW - 10_000, ...overrides,
  };
}

test("cloud PDD adopts a matching manual waybill and queues a new one without local PDD login", () => {
  memory.clear();
  const manual = shipment({ note: "Keep this note" });
  const before = saveState({ ...emptyState(), shipments: [manual] }, NOW);
  const current = before.shipments[0];
  const cloud = { waybill, anchorAt: NOW - 20_000, terminalAt: 0, carrierCode: "YTO", phone4: "1234" };
  const newBill = "YT000000008124";
  const records = [cloud, { ...cloud, waybill: newBill }];
  assert.deepEqual(saveCloudPddParcels(records, before, () => false, NOW), { state: before, changed: false });
  const { state: imported, changed } = saveCloudPddParcels(records, before, () => true, NOW);
  assert.equal(changed, true);
  const adopted = imported.shipments.find(row => row.identity.id === current.identity.id)!;
  assert.deepEqual(adopted.identity, { ...current.identity, phoneTail: cloud.phone4 });
  assert.deepEqual(adopted.timeline, current.timeline);
  assert.equal(adopted.note, current.note);
  assert.equal(hasPddParcelSource(adopted), true);
  const added = imported.shipments.find(row => row.identity.sourceId === newBill)!;
  assert.equal(imported.shipments.length, 2);
  assert.equal(added.identity.manuallyAdded, true);
  assert.equal(added.identity.phoneTail, "1234");
  assert.equal(added.timeline.semantic, "UNKNOWN");
  assert.deepEqual(added.timeline.tracks, []);
  assert.equal(hasPddParcelSource(added), true);
  assert.ok(manualRefreshTasks(imported, imported.activeSource, NOW, new Set(), false)
    .some(task => task.id === added.identity.id));
  assert.deepEqual(visibleShipments(imported, NOW).map(row => row.identity.id), [current.identity.id]);
  const replayed = saveCloudPddParcels(records, imported, () => true, NOW);
  assert.equal(replayed.state.revision, imported.revision);
  assert.equal(replayed.changed, false);
  assert.equal(hasPddParcelSource(keepPlatformFields(adopted, current)), true);
  assert.equal(hasPddParcelSource({ ...adopted, waybillReuseAtMs: NOW }), false);
});

test("cloud PDD leaves other owners and ambiguous or reused waybills alone", () => {
  memory.clear();
  const current = shipment();
  const before = saveState({ ...emptyState(), shipments: [current] }, NOW);
  const cloud = { waybill, anchorAt: NOW - 20_000, terminalAt: 0, carrierCode: "YTO", phone4: "" };
  assert.equal(saveCloudPddParcels([cloud, cloud], before, () => true, NOW).state.revision, before.revision);
  const earlier = NOW - 3 * 86_400_000;
  assert.equal(saveCloudPddParcels([{ ...cloud, anchorAt: earlier, terminalAt: earlier + 1 }], before, () => true, NOW).state.revision, before.revision);
  const deleted = saveState({ ...before, shipments: [] }, NOW);
  const afterDeletion = saveCloudPddParcels([cloud], before, () => true, NOW);
  assert.equal(afterDeletion.state.revision, deleted.revision);
  assert.equal(afterDeletion.changed, false);
});

test("a cloud PDD link can open a matched parcel with complete local display fields and no PDD session", () => {
  const pddLink = { waybill, anchorAt: NOW - 10_000, terminalAt: 0, shippingId: "73000919", observedAt: NOW - 2_000 };
  const parsed = parseCloudParcelDetails({ ok: true, metadata: null, pddLink }, waybill, NOW);
  assert.equal(parsed?.metadata, undefined);
  assert.equal(cloudPddParcelAppURL(shipment(), parsed?.pddLink, NOW),
    "pinduoduo://com.xunmeng.pinduoduo" + pddParcelDetailPath("73000919", waybill));
  const untrackedManual = shipment({
    timeline: {
      provider: "manual", waybill, courierCode: "SF", companyName: "顺丰速运", semantic: "UNKNOWN",
      statusEventAtMs: null, latestTimeText: "", latestDetail: "", tracks: [], successAtMs: null,
    },
  });
  assert.equal(cloudPddParcelAppURL(untrackedManual, parsed?.pddLink, NOW),
    "pinduoduo://com.xunmeng.pinduoduo" + pddParcelDetailPath("73000919", waybill));
  const reused = { ...pddLink, anchorAt: NOW - 3 * 86_400_000, terminalAt: NOW - 2 * 86_400_000 };
  assert.equal(cloudPddParcelAppURL(shipment(), reused, NOW), "");
  assert.equal(cloudPddParcelAppURL(untrackedManual, reused, NOW), "");
  assert.equal(cloudPddParcelAppURL(shipment(), { ...pddLink, waybill: "SYNTHETIC456" }, NOW), "");
  for (const shippingId of ["", 73000919, "73000919&next=2"]) {
    const metadata = { waybill, anchorAt: NOW - 10_000, productName: "Synthetic item" };
    const validTitle = parseCloudParcelDetails({ ok: true, metadata, pddLink: { ...pddLink, shippingId } }, waybill, NOW);
    assert.equal(validTitle?.pddLink, undefined);
    assert.equal(validTitle?.metadata?.productName, "Synthetic item");
  }
});

test("PDD product images stay with their exact local association or matching cloud parcel", () => {
  const pddImport = { ownerKey: "synthetic-pdd-owner", orderId: order, shippingId: "73000919" };
  const parcel = shipment({ pddImport });
  const image = "https://img.pddpic.com/mms-material-img/synthetic.png";
  const result = { source: "pinduoduo" as const, waybill, shippingId: pddImport.shippingId, productImageURL: image };
  assert.equal(pddParcelProductImage(enrichPlatformParcel(parcel, { ...result, shippingId: "73000920" }, NOW)), "");
  const matched = enrichPlatformParcel(parcel, result, NOW);
  assert.equal(pddParcelProductImage(matched), image);
  assert.equal(pddParcelProductImage(enrichPlatformParcel(matched, {
    ...result, productImageURL: "https://img.pddpic.com/another.png",
  }, NOW)), image);
  assert.equal(pddParcelProductImage({ ...matched, pddImport: { ...pddImport, ownerKey: "other-account" } }), "");
  assert.equal(pddParcelProductImage({ ...matched, waybillReuseAtMs: NOW }), "");

  const metadata = { waybill, anchorAt: NOW - 20_000, terminalAt: 0, productImageUrl: image };
  const cloud = parseCloudParcelDetails({ ok: true, metadata }, waybill, NOW)?.metadata;
  assert.equal(displayedPlatformFields(shipment(), NOW, cloud).productImageURL, image);
  assert.equal(displayedPlatformFields(shipment(), NOW, { ...cloud!, waybill: "YTOTHER00000" }).productImageURL, undefined);
  for (const invalid of ["https://funimg.pddpic.com/carrier.png", image + "?token=synthetic"]) {
    assert.equal(parseCloudParcelDetails({ ok: true, metadata: { ...metadata, productImageUrl: invalid } }, waybill, NOW), undefined);
  }
});

test("a signed PDD link adopts the existing signed manual shipment without replacing its data", () => {
  memory.clear();
  const base = shipment();
  const signed = shipment({ note: "Keep this note", timeline: { ...base.timeline, semantic: "COMPLETED",
    structuredStatus: true } });
  const before = saveState({ ...emptyState(), shipments: [signed] }, NOW);
  const current = before.shipments[0];
  const link = { waybill, anchorAt: NOW - 20_000, terminalAt: NOW - 10_000, shippingId: "73000919" };
  assert.equal(saveCloudPddParcelSource(current, link, () => false, NOW), undefined);
  assert.equal(saveCloudPddParcelSource(current, { ...link, shippingId: "" }, () => true, NOW), undefined);
  const saved = saveCloudPddParcelSource(current, link, () => true, NOW)!;
  assert.equal(saved.shipments.length, 1);
  assert.ok(hasPddParcelSource(saved.shipments[0]));
  assert.deepEqual(saved.shipments[0].identity, current.identity);
  assert.deepEqual(saved.shipments[0].timeline, current.timeline);
  assert.equal(saved.shipments[0].note, current.note);
  assert.equal(saveCloudPddParcelSource(current, link, () => true, NOW), undefined);
  assert.equal(loadState(NOW).revision, saved.revision);
  saveState({ ...saved, shipments: [] }, NOW);
  assert.equal(saveCloudPddParcelSource(current, link, () => true, NOW), undefined);
  assert.deepEqual(loadState(NOW).shipments, []);
});

let generation = 0;
Object.assign(globalThis, { UUID: { string: () => "generation-" + ++generation } });
const sessionCookie = {
  name: "PDDAccessToken", value: "synthetic-pdd-session", domain: ".pinduoduo.com",
  path: "/", isSecure: true, isHTTPOnly: true, isSessionOnly: true,
};

test("Cainiao labels admit a profile nickname, masked phone or numeric ID", async (t) => {
  memory.clear();
  const cookie = (name: string, value: string) => ({ ...sessionCookie, domain: ".taobao.com", name, value });
  const credentials = { kind: "web", cookies: [cookie("lgc", "private-login-name"), cookie("unb", "2200998877")] } as const;
  savePlatformLogin("cainiao", "", credentials, "private-login-name");
  assert.equal(accountStatus("cainiao").label, "****8877");
  const first = platformSession("cainiao")!;
  clearPlatformLogin("cainiao", first.generation);
  savePlatformLogin("cainiao", accountStatus("cainiao").generation,
    { ...credentials, cookies: [...credentials.cookies, cookie("_nk_", "13900139000")] }, "private-login-name");
  assert.equal(accountStatus("cainiao").label, "139****9000");
  assert.equal(saveCainiaoNickname(first.generation, "Stale profile"), false);

  const oldCrypto = globalThis.Crypto;
  Object.assign(globalThis, { Crypto: { ...oldCrypto,
    md5: (data: string) => ({ toHexString: () => createHash("md5").update(data).digest("hex") }),
  } });
  const request = t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.match(String(url), /mtop\.taobao\.reborn\.mclaren\.h5/);
    assert.equal((init.headers as Record<string, string>).Referer, "https://main.m.taobao.com/mytaobao/index.html");
    return new Response(JSON.stringify({ ret: ["SUCCESS"], data: { h5HeaderValve: {
      userInfo: { nickName: "示例昵称" }, accountTip: { userName: "private-login-name" },
    } } }));
  });
  try {
    const active = platformSession("cainiao")!;
    const nickname = await readCainiaoProfileNickname(active);
    assert.equal(nickname, "示例昵称");
    assert.equal(saveCainiaoNickname(active.generation, nickname), true);
    assert.equal(accountStatus("cainiao").label, "示例昵称");
    assert.equal(accountStatus("cainiao").syncedAtMs, undefined);
    request.mock.mockImplementationOnce(async () => new Response(JSON.stringify({ ret: ["SUCCESS"], data: { h5HeaderValve: {
      userInfo: { nickName: "private-login-name" }, accountTip: { userName: "private-login-name" },
    } } })));
    assert.equal(await readCainiaoProfileNickname(active), "");
  } finally {
    Object.assign(globalThis, { Crypto: oldCrypto });
  }
});

test("the account subtitle keeps the nickname or masked label and only dates earlier syncs", (t) => {
  memory.clear();
  t.mock.method(Date, "now", () => new Date(2026, 10, 18, 0, 8).getTime());
  const syncedAt = new Date(2026, 10, 18, 0, 7).getTime();
  const credentials = { kind: "web", cookies: [sessionCookie] } as const;
  savePlatformLogin("pinduoduo", "", credentials, "synthetic-account-0123", "示例昵称");
  const pdd = accountStatus("pinduoduo");
  assert.equal(platformAccountSubtitle(pdd), "示例昵称 · 尚未同步");
  notePlatformSync("pinduoduo", pdd.generation, syncedAt);
  assert.equal(platformAccountSubtitle(accountStatus("pinduoduo")), "示例昵称 · 00:07");
  clearPlatformLogin("pinduoduo", pdd.generation, true);
  assert.equal(platformAccountSubtitle(accountStatus("pinduoduo")), "示例昵称 · 请重新登录");
  savePlatformLogin("cainiao", "", { kind: "web", cookies: [
    { ...sessionCookie, domain: ".taobao.com", name: "unb", value: "2200994321" },
  ] }, "2200994321");
  const cainiao = accountStatus("cainiao");
  notePlatformSync("cainiao", cainiao.generation, new Date(2026, 10, 17, 23, 59).getTime());
  assert.equal(platformAccountSubtitle(accountStatus("cainiao")), "****4321 · 11-17 23:59");
  assert.equal(platformAccountSubtitle({ ...cainiao, label: "账号 ****4321" }), "****4321 · 尚未同步");
  assert.equal(platformAccountSubtitle(accountStatus("fengchao")), "尚未登录");
});

test("PDD manual sync fills a legacy account nickname from its own profile", async (t) => {
  memory.clear();
  const uid = "42000042";
  const cookies = [
    { ...sessionCookie, domain: ".yangkeduo.com" },
    { ...sessionCookie, domain: ".yangkeduo.com", name: "pdd_user_id", value: uid },
  ];
  savePlatformLogin("pinduoduo", "", { kind: "web", cookies }, uid);
  const initial = accountStatus("pinduoduo");
  notePlatformSync("pinduoduo", initial.generation, NOW);
  const accountKey = "pipi.deliveries.platform.v1.pinduoduo";
  const legacy = JSON.parse(Keychain.get(accountKey)!);
  delete legacy.pddLabelKind;
  Keychain.set(accountKey, JSON.stringify(legacy));

  const originalController = globalThis.WebViewController;
  Object.assign(globalThis, { WebViewController: class {
    async setCookie() { return true; }
    dispose() {}
  } });
  registerProjectionViewportHost({ mount: async () => false, unmount: () => {} });
  let result: unknown;
  let requests = 0;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "https://mobile.yangkeduo.com/proxy/api/api/apollo/user/me/simplify");
    assert.equal(init.method, "GET");
    assert.equal(new Headers(init.headers).get("referer"), "https://mobile.yangkeduo.com/personal.html");
    requests++;
    return new Response(JSON.stringify(result));
  });
  const sync = async () => {
    await refreshPlatformParcels(() => {}, "manual", "pinduoduo");
    await new Promise<void>(resolve => setImmediate(resolve));
  };
  try {
    result = { result: { uid: "42000043", nickname: "Other account" } };
    await sync();
    assert.equal(requests, 1);
    assert.equal(accountStatus("pinduoduo").label, initial.label);

    result = { uid, nickname: "游客" };
    await sync();
    assert.equal(accountStatus("pinduoduo").label, initial.label);

    result = { result: { uid, nickname: "  示例昵称  " } };
    await sync();
    const updated = accountStatus("pinduoduo");
    assert.equal(updated.label, "示例昵称");
    assert.equal(updated.generation, initial.generation);
    assert.equal(updated.syncedAtMs, NOW);
    assert.match(platformAccountSubtitle(updated), /^示例昵称 · /u);

    await sync();
    assert.equal(requests, 3, "the saved nickname stops profile reads for this login");
  } finally {
    registerProjectionViewportHost(null);
    globalThis.WebViewController = originalController;
  }
});

test("a PDD profile from the previous login cannot rename its replacement", async (t) => {
  memory.clear();
  const uid = "42000042";
  const cookies = [sessionCookie, { ...sessionCookie, name: "pdd_user_id", value: uid }];
  savePlatformLogin("pinduoduo", "", { kind: "web", cookies }, uid);
  const old = platformSession("pinduoduo")!;
  let reply!: (value: Response) => void;
  let headers: Headers | undefined;
  const request = t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    headers = new Headers(init.headers);
    return new Promise<Response>(resolve => { reply = resolve; });
  });
  const pending = refreshPddNickname(old.generation);
  await refreshPddNickname(old.generation);
  assert.equal(request.mock.callCount(), 1);
  assert.match(headers?.get("cookie") || "", /PDDAccessToken=synthetic-pdd-session/);
  assert.equal(clearPlatformLogin("pinduoduo", old.generation), true);
  const offline = accountStatus("pinduoduo");
  assert.equal(savePlatformLogin("pinduoduo", offline.generation, { kind: "web", cookies }, "42000043", "New nickname"), true);
  reply(new Response(JSON.stringify({ uid, nickname: "Old nickname" })));
  await pending;
  assert.equal(accountStatus("pinduoduo").label, "New nickname");
});

test("recipient field aliases, placeholder rejection and station address", () => {
  assert.equal(rediscovered.length, 1);
  assert.deepEqual(rediscovered[0], {
    ...pickupInput, orderIds: [order], title: "示例商品", estimate: "预计明天送达", unnumbered: false,
    carrierCode: "", carrierName: "",
  });
  assert.equal(cainiaoRecipientParcels({ packages: [{
    status: "SIGNED", mailNo: waybill, packageStation: { authCode: "12345" },
  }] }, NOW)[0]?.taken, true);
  const pdd = pddPickupParcels({ result: { station_name: "页面标题", only_wx_scan: true, combine_list: [{
    company_name: "包裹所属多多驿站", address: "测试路 12 号", combine_track_list: [{ tracking_number: waybill }],
  }] } });
  assert.equal(pdd[0].name, "包裹所属多多驿站");
  assert.equal(pdd[0].code, "");
  const existing = enrichPlatformParcel(shipment(), pickupInput, NOW);
  assert.deepEqual(enrichPlatformParcel(existing, pdd[0], NOW + 5), existing);

  const pddWithPic = pddPickupParcels({ result: { combine_list: [{
    company_name: "多多买菜站点", address: "测试路 18 号", combine_track_list: [{
      tracking_number: waybill,
      jump_url: "https://m.pinduoduo.net/mdkd/detail?order_sn=" + order,
      pic_url: "https://img.pddpic.com/station-first.jpg?imageMogr2/thumbnail/200x",
    }],
  }] } });
  assert.equal(pddWithPic[0]?.productImageURL, "https://img.pddpic.com/station-first.jpg");
  const pddOwned = shipment({
    pddImport: { ownerKey: "pdd-owner-a", orderId: order, shippingId: "73000919" },
  });
  const enrichedImage = enrichPlatformParcel(pddOwned, pddWithPic[0]!, NOW, undefined, "pdd-owner-a");
  assert.equal(pddParcelProductImage(enrichedImage), "https://img.pddpic.com/station-first.jpg");
  const changedPic = { ...pddWithPic[0]!, productImageURL: "https://img-2.pddpic.com/station-second.jpg" };
  assert.equal(
    pddParcelProductImage(enrichPlatformParcel(enrichedImage, changedPic, NOW + 10, undefined, "pdd-owner-a")),
    "https://img.pddpic.com/station-first.jpg",
  );
  assert.equal(
    pddParcelProductImage(enrichPlatformParcel(pddOwned, pddWithPic[0]!, NOW + 10, undefined, "pdd-owner-b")),
    "",
  );
  assert.equal(
    pddParcelProductImage(enrichPlatformParcel(pddOwned, { ...pddWithPic[0]!, orderIds: ["999999999"] }, NOW + 10, undefined, "pdd-owner-a")),
    "",
  );
});

test("ETA keeps the first observation and disappears after the expected day or pickup", () => {
  const moving = shipment({ timeline: { ...shipment().timeline, semantic: "TRANSIT" } });
  const first = enrichPlatformParcel(moving, rediscovered[0], NOW);
  const repeated = enrichPlatformParcel(first, rediscovered[0], NOW + 86_400_000);
  assert.equal(first.platformFields?.estimate?.capturedAtMs, NOW);
  assert.equal(repeated.platformFields?.estimate?.capturedAtMs, NOW);
  assert.deepEqual(displayedPlatformFields(repeated, NOW + 86_400_000), {
    title: "示例商品", estimate: "预计今天送达",
  });
  assert.equal(displayDeliveryEstimate("预计9月8日送达", NOW, NOW), "预计今天送达");
  assert.equal(displayDeliveryEstimate("预计9月9日送达", NOW, NOW), "预计明天送达");
  assert.equal(displayDeliveryEstimate("预计9月10日送达", NOW, NOW), "预计后天送达");
  assert.equal(displayDeliveryEstimate("预计9月8日15:00-21:00送达", NOW, NOW), "预计今天 15:00-21:00 送达");
  assert.equal(displayDeliveryEstimate("预计9月9日09:00-12:00送达", NOW, NOW), "预计明天 09:00-12:00 送达");
  assert.equal(displayDeliveryEstimate("预计9月10日15:00-21:00送达", NOW, NOW), "预计后天 15:00-21:00 送达");
  assert.equal(displayDeliveryEstimate("预计后天送达", NOW, NOW), "预计后天送达");
  assert.equal(displayDeliveryEstimate("预计后天送达", NOW, NOW + 86_400_000), "预计明天送达");
  assert.equal(displayDeliveryEstimate("预计次日送达", NOW, NOW), "预计明天送达");
  assert.equal(displayDeliveryEstimate("预计次日送达", NOW, NOW + 86_400_000), "预计今天送达");
  assert.equal(displayDeliveryEstimate("预计次日送达", NOW, NOW + 2 * 86_400_000), "");
  const nov28 = Date.UTC(2026, 10, 28, 4);
  const nov29 = nov28 + 86_400_000;
  assert.equal(displayDeliveryEstimate("预计11月28日-11月29日送达", nov28, nov28), "预计 11 月 28 日-11 月 29 日送达");
  assert.equal(displayDeliveryEstimate("预计11月28日-11月29日送达", nov28, nov29), "预计 11 月 28 日-11 月 29 日送达");
  assert.equal(displayDeliveryEstimate("预计11月28日-11月29日送达", nov28, nov28 + 2 * 86_400_000), "");
  assert.equal(displayDeliveryEstimate("预计11月28日-29日送达", nov28, nov28), "预计 11 月 28 日-29 日送达");
  assert.equal(displayDeliveryEstimate("预计11月28日-29日送达", nov28, nov29), "预计 11 月 28 日-29 日送达");
  assert.equal(displayDeliveryEstimate("预计11月28日-29日送达", nov28, nov28 + 2 * 86_400_000), "");
  assert.equal(displayDeliveryEstimate("预计11月28-29日送达", nov28, nov28), "预计 11 月 28-29 日送达");
  assert.equal(displayDeliveryEstimate("预计11/28-11/29送达", nov28, nov28), "预计 11/28-11/29 送达");
  assert.equal(displayDeliveryEstimate("预计11月28日至30日送达", nov28, nov28), "预计 11 月 28 日至 30 日送达");
  assert.equal(displayDeliveryEstimate("预计11月28日至30日送达", nov28, nov28 + 2 * 86_400_000), "预计 11 月 28 日至 30 日送达");
  assert.equal(displayDeliveryEstimate("预计11月28日至30日送达", nov28, nov28 + 3 * 86_400_000), "");
  // §6.1: relative words in ranges and 前 advance endpoint-by-endpoint on subsequent days
  assert.equal(displayDeliveryEstimate("预计今天-明天送达", nov28, nov28), "预计今天-明天送达");
  assert.equal(displayDeliveryEstimate("预计今天-明天送达", nov28, nov29), "预计 11 月 28 日-今天送达");
  assert.equal(displayDeliveryEstimate("预计今天-明天送达", nov28, nov28 + 2 * 86_400_000), "");
  assert.equal(displayDeliveryEstimate("预计明天-后天送达", nov28, nov29), "预计今天-明天送达");
  assert.equal(displayDeliveryEstimate("预计明天18:00前送达", nov28, nov28), "预计明天 18:00 前送达");
  assert.equal(displayDeliveryEstimate("预计明天18:00前送达", nov28, nov29), "预计今天 18:00 前送达");
  assert.equal(displayDeliveryEstimate("预计明天前送达", nov28, nov28), "预计明天前送达");
  assert.equal(displayDeliveryEstimate("预计明天前送达", nov28, nov29), "预计今天前送达");
  assert.equal(displayDeliveryEstimate("预计明天15:00-21:00送达", nov28, nov29), "预计今天 15:00-21:00 送达");
  assert.equal(displayDeliveryEstimate("预计11月29日24:00前送达", nov28, nov28), "预计 11 月 29 日 24:00 前送达");
  assert.equal(displayDeliveryEstimate("预计11月29日（周六）24:00前送达", nov28, nov28), "预计 11 月 29 日（周六）24:00 前送达");
  assert.equal(displayDeliveryEstimate("预计11月29日前送达", nov28, nov28), "预计 11 月 29 日前送达");
  assert.equal(displayDeliveryEstimate("预计11月29日 18:00前送达", nov28, nov28), "预计 11 月 29 日 18:00 前送达");
  assert.equal(displayDeliveryEstimate("预计11月29日中午前送达", nov28, nov28), "预计 11 月 29 日中午前送达");
  assert.equal(displayDeliveryEstimate("预计中午前送达", nov28, nov28), "预计中午前送达");
  assert.equal(displayDeliveryEstimate("预计中午前送达", nov28, nov29), "");
  assert.equal(displayDeliveryEstimate("预计11月29日24点前送达", nov28, nov28), "预计 11 月 29 日 24 点前送达");
  assert.equal(displayDeliveryEstimate("预计24点前送达", nov28, nov28), "预计 24 点前送达");
  assert.equal(displayDeliveryEstimate("预计11月29日晚上8点前送达", nov28, nov28), "预计 11 月 29 日晚上 8 点前送达");
  assert.equal(displayDeliveryEstimate("预计晚上8点前送达", nov28, nov28), "预计晚上 8 点前送达");
  assert.equal(displayDeliveryEstimate("预计11月29日前送达", nov28, nov28 + 2 * 86_400_000), "");
  // §6.1 + I10-7: day-count / duration ranges never parse as calendar dates
  assert.equal(displayDeliveryEstimate("预计1-2天送达", nov28, nov28), "");
  assert.equal(displayDeliveryEstimate("预计1-2日送达", nov28, nov28), "");
  assert.equal(displayDeliveryEstimate("预计1-3个工作日送达", nov28, nov28), "");
  assert.equal(displayDeliveryEstimate("预计3-5小时送达", nov28, nov28), "");
  // §6.1: ordinary single dates >2 days out keep year/weekday/slash formatted via formatCjkSpacing
  assert.equal(displayDeliveryEstimate("预计12月2日（周三）送达", nov29, nov29), "预计 12 月 2 日（周三）送达");
  assert.equal(displayDeliveryEstimate("预计2026年12月5日送达", nov29, nov29), "预计 2026 年 12 月 5 日送达");
  assert.equal(displayDeliveryEstimate("预计12/3送达", nov29, nov29), "预计 12/3 送达");
  // §6.1: single date within 0..2 days + time window rewrites date to 今天/明天/后天, strips weekday, preserves time window
  assert.equal(displayDeliveryEstimate("预计11月30日（周一）09:00-15:00送达", nov29, nov29), "预计明天 09:00-15:00 送达");
  assert.equal(displayDeliveryEstimate("预计12月1日（周二）09:00-15:00送达", nov28, nov28), "预计 12 月 1 日（周二）09:00-15:00 送达");
  assert.equal(displayDeliveryEstimate("预计2026年12月1日(周二)09:00-15:00送达", nov28, nov28), "预计 2026 年 12 月 1 日(周二)09:00-15:00 送达");
  assert.equal(displayDeliveryEstimate("预计9月11日送达", NOW, NOW), "预计 9 月 11 日送达");
  assert.equal(displayDeliveryEstimate("预计明天送达", NOW, NOW + 2 * 86_400_000), "");
  assert.equal(displayedPlatformFields({ ...repeated, timeline: shipment().timeline }, NOW).estimate, "");
});

test("cloud metadata fills same-parcel gaps with its original observation and preserves manual titles", () => {
  const moving = shipment({ timeline: { ...shipment().timeline, semantic: "TRANSIT" } });
  const metadata = { waybill, productName: "示例云商品", anchorAt: NOW - 3_600_000,
    deliveryEstimate: "预计明天送达", deliveryEstimateObservedAt: NOW - 86_400_000 };
  assert.deepEqual(displayedPlatformFields(moving, NOW, metadata), {
    title: "示例云商品", estimate: "预计今天送达",
  });
  const manual = { ...moving, platformFields: {
    waybill, waybillGeneration: 0, manualTitle: "示例手动名称",
  } };
  assert.equal(displayedPlatformFields(manual, NOW, metadata).title, "示例手动名称");
  assert.equal(displayedPlatformFields(moving, NOW, { ...metadata, waybill: "MISMATCH123" }).title ?? "", "");
  assert.equal(displayedPlatformFields(moving, NOW, { ...metadata, anchorAt: NOW - 4 * 86_400_000,
    terminalAt: NOW - 3 * 86_400_000 }).title ?? "", "");
  assert.equal(displayedPlatformFields(shipment(), NOW, metadata).estimate, "");
});

test("only same-order uniquely verified waybill reaches a waiting Cainiao order", () => {
  const base = shipment();
  const orderOwner = shipment({
    identity: { ...base.identity, sourceId: order, orderId: order, sourceProvider: "cainiao", accountOrder: true },
    timeline: { ...base.timeline, waybill: order },
  });
  const observed = { ...rediscovered[0], carrierCode: "YTO", carrierName: "圆通速递" };
  assert.equal(matchPlatformParcel([orderOwner], observed, key), orderOwner);
  assert.equal(matchPlatformParcel([orderOwner, { ...orderOwner, identity: { ...orderOwner.identity, id: "split" }}],
    observed, key), undefined);
  const projected = enrichPlatformParcel(orderOwner, observed, NOW);
  assert.equal(projected.identity.projectedWaybill, waybill);
  assert.equal(parcelActivityContent(projected)?.code, pickupInput.code);
});

test("signed, removed and reused waybills cannot acquire a late recipient code", () => {
  for (const replacement of ["completed", "removed", "reused"]) {
    memory.clear();
    const original = saveState({ ...emptyState(), shipments: [shipment()] }, NOW);
    const saved = original.shipments[0];
    const next = replacement === "removed" ? [] : [{
      ...saved,
      ...(replacement === "completed" ? { forcedCompletedAtMs: NOW + 5 } : { waybillReuseAtMs: NOW + 5 }),
    }];
    saveState({ ...original, shipments: next }, NOW + 5);
    const result = savePlatformParcelData({ observed: original, owner: key, current: () => true, parcels: rediscovered }, NOW + 10);
    assert.equal(activePickupCards(visibleShipments(result.state), result.state.pickupCodeRecords).length, 0);
    assert.equal(result.state.shipments[0]?.pickup, undefined);
  }
});

test("genuinely unnumbered Cainiao pickup is separate and never revived after completion", () => {
  memory.clear();
  const original = saveState({ ...emptyState(), shipments: [shipment()] }, NOW);
  const rows = cainiaoRecipientParcels({ packages: [
    { packageStation: { authCode: "A1234", pointName: "示例驿站" } },
    { packageStation: { authCode: "C1234" } },
    { mailNo: "YT000000008985", packageStation: { authCode: "B1234", pointName: "示例驿站" } },
  ] }, NOW);
  const input = { observed: original, owner: key, current: () => true, parcels: rows };
  const { state: result, changed } = savePlatformParcelData(input, NOW + 1000);
  assert.equal(changed, true);
  assert.equal(result.shipments.length, 1);
  assert.equal(result.pickupCodeRecords?.length, 2);
  const cards = activePickupCards(visibleShipments(result), result.pickupCodeRecords);
  const card = cards.find(item => item.code === "A1234")!;
  assert.equal(card.title, "菜鸟驿站");
  assert.equal(cards.find(item => item.code === "C1234")?.title, "菜鸟驿站");
  completeCurrentParcelCard(card, NOW + 2000);
  const { state: repeated, changed: replayChanged } = savePlatformParcelData(input, NOW + 3000);
  assert.equal(replayChanged, false);
  assert.equal(repeated.pickupCodeRecords?.find(item => item.code === "A1234")?.completedAtMs, NOW + 2000);
  assert.deepEqual(activePickupCards(visibleShipments(repeated), repeated.pickupCodeRecords).map(item => item.code), ["C1234"]);
});

test("Cainiao keeps competing unnumbered observations and treats missing arrival evidence as unknown", () => {
  memory.clear();
  let state = saveState(emptyState(), NOW);
  const owner = "synthetic-arrival-owner";
  const arrival = NOW - 30_000;
  const name = "Synthetic station";
  const sync = (recipients: Record<string, unknown>[], rows: Record<string, unknown>[]) => {
    const stations = cainiaoStationArrivals({ allPkgSize: rows.length, stationPackageAssembleList: [{
      stationMessage: { stationName: name }, packageList: rows,
    }] }, false, NOW)!;
    state = savePlatformParcelData({ observed: state, owner, current: () => true,
      parcels: cainiaoRecipientParcels({ packages: recipients }, NOW),
      cainiaoStations: { parcels: stations.parcels, accountComplete: true, phoneComplete: false },
    }, NOW).state;
  };
  const recipient = { packageStation: { pointName: name, authCode: "A1234", arriveTime: arrival } };
  const station = { pickupCode: "A1234", arriveTime: arrival };
  for (let replay = 0; replay < 2; replay++) {
    sync([recipient], [station, station]);
    assert.equal(activePickupCards([], state.pickupCodeRecords).length, 3);
  }
  sync([], [{ pickupCode: "B1234" }]);
  sync([], [{ pickupCode: "B1234", arriveTime: arrival }]);
  assert.equal(activePickupCards([], state.pickupCodeRecords).filter(row => row.code === "B1234").length, 2);
  sync([], []);
  assert.equal(activePickupCards([], state.pickupCodeRecords).filter(row => row.code === "B1234").length, 0);
});

test("Cainiao details take the first valid product image from the exact parcel", () => {
  const image = "https://img.alicdn.com/synthetic-product.jpg";
  const detail = { mailNo: waybill, partnerLogoUrl: "https://img.alicdn.com/synthetic-partner.jpg",
    goodsList: [{ itemPic: "//img.alicdn.com/synthetic-product.jpg" }] };
  const result = cainiaoParcelDetails({ result: [{ ...detail, mailNo: "YT000000007000" }, detail] }, waybill, NOW);
  assert.equal(result?.productImageURL, image);
  assert.equal(cainiaoParcelDetails({ result: [detail, detail] }, waybill, NOW)?.productImageURL, image);
  assert.equal(cainiaoParcelDetails({ result: { ...detail, goodsList: [
    { itemPic: "https://img.alicdn.com/first.jpg" }, { itemPic: "https://img.alicdn.com/second.jpg" },
  ] } }, waybill, NOW)?.productImageURL, "https://img.alicdn.com/first.jpg");
  assert.equal(cainiaoParcelDetails({ result: { ...detail, goodsList: [
    { itemPic: "https://example.invalid/image.jpg" }, { allPicUrl: "https://img.alicdn.com/second.jpg" },
  ] } }, waybill, NOW)?.productImageURL, "https://img.alicdn.com/second.jpg");
  assert.equal(cainiaoParcelDetails({ result: { ...detail, goodsList: [
    { itemPic: "https://img.alicdn.com/synthetic-product.jpg?access=placeholder" },
  ] } }, waybill, NOW)?.productImageURL, undefined);
  const saved = enrichPlatformParcel(shipment(), result!, NOW, "synthetic-session");
  assert.deepEqual(saved.platformFields?.cainiaoImage, { url: image, generation: "synthetic-session" });
});

test("verified sender artwork ignores a saved fallback brand", () => {
  const id = cainiaoHandoffId(key, "SYNTHETIC");
  const common = { kind: "handoff", platform: "cainiao", code: "4221", capturedAtMs: NOW } as const;
  const verified = activePickupCards([], [{ id, ...common }])[0];
  assert.equal(nextPickupArtwork(verified), undefined);
  assert.equal(withPickupArtwork(verified, { ["record:" + id]: "douyin" }).artworkChoice, undefined);
  assert.equal(nextPickupArtwork(activePickupCards([], [{ id: "local-capture", ...common }])[0]), undefined);
  assert.notEqual(nextPickupArtwork(activePickupCards([], [{ id: "local-capture", ...common, platform: "pinduoduo" }])[0]), undefined);
});

test("recipient sync closes only explicitly taken cards without changing tracking", () => {
  memory.clear();
  const original = saveState({ ...emptyState(), shipments: [shipment()] }, NOW);
  const station = { authCode: "A1234", pointName: "示例驿站" };
  const active = cainiaoRecipientParcels({ packages: [
    { mailNo: waybill, packageStation: { authCode: "B1234" } },
    { packageStation: station },
    { packageStation: { authCode: "C1234" } },
  ] }, NOW);
  const sync = (observed, parcels, at) => savePlatformParcelData({ observed, owner: key, current: () => true, parcels }, at);
  const first = sync(original, active, NOW).state;
  assert.equal(activePickupCards(visibleShipments(first, NOW), first.pickupCodeRecords).length, 3);
  assert.equal(sync(first, [], NOW + 1).changed, false);
  const receipts = cainiaoRecipientParcels({ packages: [
    { status: "SIGNED", mailNo: waybill },
    { status: "已取件", packageStation: station },
    { status: "已取消", packageStation: { authCode: "C1234" } },
  ] }, NOW + 2);
  const completed = sync(first, receipts, NOW + 2).state;
  assert.equal(completed.shipments[0].timeline.semantic, "WAITING_PICKUP");
  assert.deepEqual(activePickupCards(visibleShipments(completed, NOW), completed.pickupCodeRecords).map(card => card.code), ["C1234"]);
  assert.equal(sync(completed, active, NOW + 3).changed, false);
});

test("a manual appointment edit and a time-only reschedule keep one card and its expiry", () => {
  memory.clear();
  const record = {
    id: cainiaoHandoffId(key, "APPOINTMENT"), platform: "cainiao", kind: "handoff",
    code: "5629", capturedAtMs: NOW,
  } as const;
  const first = saveRecognizedParcelCode(record, NOW);
  const manualWindow = parseHandoffWindow("09-08 16:00–17:00", NOW, true)!;
  assert.equal(parseHandoffWindow("bad 09-08 16:00–17:00", NOW, true), undefined);
  const manually = setParcelHandoffWindow(first.pickupCodeRecords![0] as typeof record, manualWindow, NOW + 1);
  assert.equal(manually.pickupCodeRecords![0].windowEndAtMs, manualWindow[1]);
  const provider = (packages, existing) => cainiaoHandoffs({ packages }, key, NOW + 2, existing.pickupCodeRecords);
  const sync = (observed, handoffs) => savePlatformParcelData({ observed, owner: key, current: () => true, parcels: [], handoffs }, NOW + 3);
  const waiting = { appointmentId: "APPOINTMENT", status: "WAIT_GOT" };
  assert.equal(sync(manually, provider([waiting], manually)).changed, false);
  const rescheduled = sync(manually, provider([{ ...waiting, appointTimeStr: "09-08 18:00–19:00" }], manually)).state;
  const nextEnd = Date.UTC(2026, 8, 8, 11);
  assert.equal(rescheduled.pickupCodeRecords?.length, 1);
  assert.deepEqual([rescheduled.pickupCodeRecords![0].id, rescheduled.pickupCodeRecords![0].windowEndAtMs], [record.id, nextEnd]);
  assert.throws(() => setParcelHandoffWindow(manually.pickupCodeRecords![0] as typeof record, manualWindow, NOW + 4));
  assert.equal(activePickupCards([], expireDueParcelHandoffs(nextEnd + 3_600_000 - 1).pickupCodeRecords).length, 1);
  assert.equal(activePickupCards([], expireDueParcelHandoffs(nextEnd + 3_600_000).pickupCodeRecords).length, 0);
});

test("active doorstep appointments carry absolute windows and terminal statuses are excluded", () => {
  const input = { appointmentId: "return-order-synthetic", sendCode: "8001", appointTimeStr: "09-08 16:00–18:00 上门" };
  const result = cainiaoHandoffs({ sendPackages: [
    { status: "WAIT_GOT", appointment: { ...input, appointStatus: "APPOINTED" } },
    { status: "已揽收", appointment: { ...input, appointStatus: "APPOINTED" } },
    { status: "WAIT_GOT", appointment: { appointmentId: "courier-no-window", sendCode: "8002" } },
  ] }, key, NOW);
  assert.equal(result.length, 2);
  assert.equal(result[0].code, "8001");
  assert.equal(result[0].windowStartAtMs, Date.UTC(2026, 8, 8, 8));
  assert.equal(result[0].windowEndAtMs, Date.UTC(2026, 8, 8, 10));
  assert.equal(result[1].code, "8002");
  assert.equal(result[1].windowEndAtMs, undefined);
});

test("pickup detail and note writes follow the matching waybill generation", () => {
  memory.clear();
  const state = saveState({ ...emptyState(), shipments: [shipment({ pickup: {
    platform: "cainiao", waybill, waybillGeneration: 0, code: "1-2-3456", capturedAtMs: NOW - 1000,
  } })] }, NOW);
  const visible = visibleShipments(state, NOW);
  const card = activePickupCards(visible)[0];
  const linked = shipmentForPickupTarget(visible, card.target)!;
  assert.equal(linked.identity.id, "interface5:manual:" + waybill);
  assert.equal(shipmentForPickupTarget([{ ...linked, waybillReuseAtMs: NOW }], card.target), undefined);
  const saved = setPickupCardNote(card, "", "  到站后检查  ", NOW + 1);
  assert.equal(saved.shipments[0].note, "到站后检查");
  assert.throws(() => setPickupCardNote(card, "", "旧编辑器", NOW + 2));
  assert.equal(setPickupCardNote(card, "到站后检查", "", NOW + 3).shipments[0].note, undefined);
});

test("a handoff note survives provider refresh and cannot edit a completed card", async (t) => {
  memory.clear();
  t.mock.method(Date, "now", () => NOW + 100);
  const record = {
    id: "synthetic-handoff-note", kind: "handoff", platform: "cainiao", code: "4100", capturedAtMs: NOW,
    windowEndAtMs: NOW + 30_000, windowText: "09-08 14:00–15:00 上门",
  } as const;
  const state = saveRecognizedParcelCode(record, NOW);
  const card = activePickupCards([], state.pickupCodeRecords)[0];
  assert.equal(shipmentForPickupTarget([], card.target), undefined);
  const noted = setPickupCardNote(card, "", "退换货", NOW + 1);
  const refreshed = savePlatformParcelData({
    observed: noted, owner: key, parcels: [], handoffs: [{ ...record, windowEndAtMs: NOW + 60_000 }],
    current: () => true,
  }, NOW + 2).state;
  assert.equal(refreshed.pickupCodeRecords?.find(({ id }) => id === record.id)?.note, "退换货");
  assert.equal(await performPickupAction(card, false, () => {}), "已寄件");
  assert.throws(() => setPickupCardNote(card, "退换货", "迟到备注", NOW + 101));
});

test("Taobao station identity reads the reference script's nested payload and expiry", () => {
  const value = "CS00000000000000001A";
  assert.deepEqual(identityCodeFromResponse("cainiao", { identityCode: value }, NOW),
    { value, expiresAtMs: NOW + 300_000 });
  for (const field of ["result", "data"]) {
    assert.deepEqual(identityCodeFromResponse("cainiao", { [field]: { identityCode: value } }, NOW),
      { value, expiresAtMs: NOW + 300_000 });
  }
  assert.deepEqual(identityCodeFromResponse("cainiao",
    { data: { model: [{ identityCode: value, expireTime: 30 }] } }, NOW),
    { value, expiresAtMs: NOW + 30_000 });
  assert.deepEqual(identityCodeFromResponse("cainiao",
    { result: { model: { code: value, expireTime: 1_200_000 } } }, NOW),
    { value, expiresAtMs: NOW + 1_200_000 });
  assert.throws(() => identityCodeFromResponse("cainiao",
    { result: { unrelatedCode: value } }, NOW));
});

test("PDD identity uses the provider lifetime and standard Code 128 symbols", () => {
  assert.deepEqual(identityCodeFromResponse("pinduoduo", { result: { identification_code: "PD123456", expire_mills: 30_000 } }, NOW),
    { value: "PD123456", expiresAtMs: NOW + 30_000 });
  assert.deepEqual(identityCodeFromResponse("pinduoduo", {
    result: { identification_code: "PD123456", mobile_info_desc: "已绑定常用手机号：138****0000" },
  }, NOW), { value: "PD123456", expiresAtMs: NOW + 300_000, mobile: "138****0000" });
  assert.throws(() => identityCodeFromResponse("pinduoduo",
    { result: { identification_code: "012345", expire_mills: true } }, NOW));
  assert.throws(() => identityCodeFromResponse("pinduoduo", { result: { identification_code: "跨", expire_mills: 10 } }, NOW));
  assert.equal(code128Widths("123456").join(""), "2112321122321311233311211321312331112");
  assert.equal(trustedPlatformPage("pinduoduo", "https://mobile.yangkeduo.com/orders.html"), true);
  assert.equal(trustedPlatformPage("pinduoduo", "https://mobile.yangkeduo.com.example.invalid/orders.html"), false);
});

function identityLogin(value = "synthetic-account", generation = "") {
  const cookies = [sessionCookie, { ...sessionCookie, name: "pdd_user_id", value }];
  savePlatformLogin("pinduoduo", generation, { kind: "web", cookies }, value);
  return platformSession("pinduoduo")!;
}
test("PDD identity accepts Pipi's H5 response envelopes and preserves leading zeroes", async (t) => {
  memory.clear();
  t.mock.method(Date, "now", () => NOW);
  const session = identityLogin("4242"), value = "001234", expiry = 125_000;
  const payload = { result: { identification_code: value, expire_mills: expiry } };
  const replies = [
    JSON.stringify(payload),
    `<H5Response><RESULT>${JSON.stringify(payload)}</RESULT></H5Response>`,
    `<H5Response><DATA_JSON><![CDATA[${JSON.stringify(payload)}]]></DATA_JSON></H5Response>`,
    `<H5Response><identification_code>${value}</identification_code><expire_mills>${expiry}</expire_mills></H5Response>`,
  ];
  const request = t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url.includes("/mobile/pre/check?")) return Response.json({ has_binding_express_mobile: true });
    assert.equal(url, "https://api.pinduoduo.com/api/express_trackbox/generate_identification_code");
    assert.equal(init.method, "POST");
    assert.deepEqual(JSON.parse(String(init.body)), { entry_source: "APP" });
    const headers = new Headers(init.headers);
    assert.equal(headers.get("referer"), "https://m.pinduoduo.net/mdkd/package?pr_page_from=scheme&tab=ID_CODE");
    assert.equal(headers.get("accesstoken"), "synthetic-pdd-session");
    return new Response(replies.shift());
  });
  for (let call = 0; call < 4; call++) {
    assert.deepEqual(await fetchStationIdentity("pinduoduo", session), { value, expiresAtMs: NOW + expiry });
  }
  assert.equal(request.mock.callCount(), 8);
});

test("an H5 sign-in reply to PDD identity still expires that account", async (t) => {
  memory.clear();
  const session = identityLogin();
  t.mock.method(globalThis, "fetch", async (url: string) => url.includes("/mobile/pre/check?") ? Response.json({}) : new Response(
    "<H5Response><FAIL>请先登录</FAIL><SERVICE_NAME>synthetic</SERVICE_NAME></H5Response>",
  ));
  await assert.rejects(fetchStationIdentity("pinduoduo", session), /expired/);
  assert.equal(accountStatus("pinduoduo").state, "expired");
});

test("the Cainiao action requests the Taobao identity with the current account only", async (t) => {
  memory.clear();
  const cookie = { ...sessionCookie, name: "cookie2", domain: ".taobao.com", value: "synthetic-taobao-session" };
  savePlatformLogin("cainiao", "", { kind: "web", cookies: [cookie] }, "synthetic-taobao-account");
  const session = platformSession("cainiao")!;
  t.mock.method(Date, "now", () => NOW);
  const previousCrypto = globalThis.Crypto;
  const value = "CS00000000000000001A";
  const read = (input: string, init: RequestInit) => {
    const url = new URL(input);
    assert.equal(url.hostname, "h5api.m.taobao.com");
    assert.equal(url.searchParams.get("api"), "mtop.cainiao.pickup.identity.getIdentityMessage");
    assert.deepEqual(JSON.parse(url.searchParams.get("data")!), {});
    assert.equal((init.headers as Record<string, string>).Cookie, "cookie2=synthetic-taobao-session");
    return new Response(JSON.stringify({ ret: ["SUCCESS::ok"], data: { data: { model: { identityCode: value, expireTime: 90 } } } }));
  };
  const fetchMock = t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => read(input, init));
  try {
    Object.assign(globalThis, { Crypto: { ...previousCrypto,
      md5: (data: string) => ({ toHexString: () => createHash("md5").update(data).digest("hex") }),
    } });
    assert.deepEqual(await fetchStationIdentity("cainiao", session), { value, expiresAtMs: NOW + 90_000 });
    fetchMock.mock.mockImplementationOnce(async (input: string, init: RequestInit) => {
      const response = read(input, init);
      clearPlatformLogin("cainiao", session.generation);
      return response;
    });
    await assert.rejects(fetchStationIdentity("cainiao", session), /changed/);
  } finally {
    Object.assign(globalThis, { Crypto: previousCrypto });
  }
});

test("old PDD identity response after logout cannot create an active code or clear a newer account", async () => {
  memory.clear();
  const first = identityLogin("synthetic-account-one");
  const ready = Promise.withResolvers<void>(), reply = Promise.withResolvers<Response>();
  const realFetch = globalThis.fetch;
  globalThis.fetch = async url => String(url).includes("/mobile/pre/check?") ? Response.json({}) : (ready.resolve(), reply.promise);
  try {
    const request = fetchStationIdentity("pinduoduo", first);
    await ready.promise;
    clearPlatformLogin("pinduoduo", first.generation);
    identityLogin("synthetic-account-two", accountStatus("pinduoduo").generation);
    reply.resolve(new Response(JSON.stringify({ result: { identification_code: "A12345", expire_mills: 30_000 } })));
    await assert.rejects(request, /changed/);
    assert.notEqual(platformSession("pinduoduo")?.generation, first.generation);
    assert.equal(currentPlatformSession("pinduoduo", first.generation), null);
  } finally { globalThis.fetch = realFetch; }
});

test("a PDD identity rejection records only the HTTP status and numeric provider code", async (t) => {
  t.mock.method(UUID, "string", randomUUID);
  memory.clear();
  setDiagnosticsEnabled(true);
  clearDiagnostics();
  const session = identityLogin();
  t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({
    error_code: 54002, error_msg: "synthetic private response text",
  }), { status: 403 }));
  try {
    await assert.rejects(fetchStationIdentity("pinduoduo", session), /unavailable/);
    const failure = readDiagnostics().find(entry => entry.event === "platform.identity.completed");
    assert.equal(failure?.details.httpStatus, 403);
    assert.equal(failure?.details.upstreamCode, 54002);
    assert.doesNotMatch(JSON.stringify(failure), /synthetic private response text/);
    assert.equal(accountStatus("pinduoduo").state, "active");
  } finally {
    setDiagnosticsEnabled(false);
  }
});

test("an HTTP 200 HTML reply to PDD identity logs its format without logging the body", async (t) => {
  t.mock.method(UUID, "string", randomUUID);
  memory.clear();
  setDiagnosticsEnabled(true);
  clearDiagnostics();
  const session = identityLogin();
  t.mock.method(globalThis, "fetch", async () => new Response(
    "<html><title>Synthetic private response text</title><p>Example recovery page</p></html>",
  ));
  try {
    await assert.rejects(fetchStationIdentity("pinduoduo", session), /unavailable/);
    const failure = readDiagnostics().find(entry => entry.event === "platform.identity.completed");
    assert.equal(failure?.details.httpStatus, 200);
    assert.equal(failure?.details.responseFormat, "html");
    assert.doesNotMatch(JSON.stringify(failure), /Synthetic private response text/);
  } finally {
    setDiagnosticsEnabled(false);
  }
});

test("the same Taobao session reads both Taobao and Cainiao outbound codes", async (t) => {
  t.mock.method(Date, "now", () => NOW);
  memory.clear();
  const cookie = { ...sessionCookie, name: "cookie2", domain: ".taobao.com", value: "synthetic-taobao-session" };
  savePlatformLogin("cainiao", "", { kind: "web", cookies: [cookie] }, "synthetic-account");
  const session = platformSession("cainiao")!;
  const previousCrypto = globalThis.Crypto;
  const calls: string[] = [];
  const code = "CS00000000000000002A";
  const taobaoCode = "XNSTA123456789";
  let outboundAvailable = true;
  t.mock.method(globalThis, "fetch", async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    const api = url.searchParams.get("api")!;
    calls.push(api);
    const data = JSON.parse(url.searchParams.get("data")!);
    assert.equal(url.hostname, "h5api.m.taobao.com");
    assert.equal(new Headers(init?.headers).get("cookie"), "cookie2=synthetic-taobao-session");
    if (api === "mtop.cainiao.pickup.identity.getIdentityMessage") {
      assert.deepEqual(data, {});
      return new Response(JSON.stringify({ ret: ["SUCCESS"], data: { result: { identityCode: taobaoCode } } }));
    }
    assert.equal(api, "mtop.cainiao.nbpickup.identitycode.get");
    assert.equal(url.searchParams.get("v"), "1.0");
    assert.equal(new Headers(init?.headers).get("referer"), "https://h5.m.taobao.com/");
    assert.deepEqual(data, { appName: "GUOGUO", verifyVersion: "V2" });
    if (!outboundAvailable) {
      return new Response(JSON.stringify({ ret: ["FAIL_SYS_SESSION_EXPIRED"] }));
    }
    return new Response(JSON.stringify({ ret: ["SUCCESS"], data: { model: { identityCode: code, expireTime: 240 } } }));
  });
  try {
    Object.assign(globalThis, { Crypto: { ...previousCrypto,
      md5: (data: string) => ({ toHexString: () => createHash("md5").update(data).digest("hex") }),
    } });
    assert.equal((await fetchStationIdentity("cainiao", session)).value, taobaoCode);
    assert.deepEqual(await fetchStationIdentity("cainiao", session, undefined, true),
      { value: code, expiresAtMs: NOW + 240_000 });
    assert.deepEqual(calls, ["mtop.cainiao.pickup.identity.getIdentityMessage", "mtop.cainiao.nbpickup.identitycode.get"]);
    outboundAvailable = false;
    await assert.rejects(fetchStationIdentity("cainiao", session, undefined, true), /unavailable/);
    assert.equal(platformSession("cainiao")?.generation, session.generation);
    assert.equal((await fetchStationIdentity("cainiao", session)).value, taobaoCode);
  } finally {
    Object.assign(globalThis, { Crypto: previousCrypto });
  }
});

test("the station identity entry prefers local codes, then the provider app, then inline login", async (t) => {
  const providers = [
    { platform: "cainiao", scheme: "taobao:", page: "/tbopen/index.html",
      expired: { ret: ["FAIL_SYS_SESSION_EXPIRED"] },
      cookie: { ...sessionCookie, name: "cookie2", domain: ".taobao.com", value: "synthetic-taobao-session" } },
    { platform: "pinduoduo", scheme: "pinduoduo:", page: "/mdkd/package",
      expired: { error_code: 40001 }, cookie: sessionCookie },
  ] as const;
  const previousCrypto = globalThis.Crypto;
  Object.assign(globalThis, { Crypto: { ...previousCrypto,
    md5: (data: string) => ({ toHexString: () => createHash("md5").update(data).digest("hex") }),
  } });
  const fetchMock = t.mock.method(globalThis, "fetch", async () => new Response("{}", { status: 503 }));
  try {
    for (const { platform, scheme, page, expired, cookie } of providers) {
      memory.clear();
      const openApp = t.mock.fn(async (_url: string) => true);
      assert.equal(await stationIdentityDestination(platform, async () => false), "login");
      assert.equal(await stationIdentityDestination(platform, openApp), "app");
      const appURL = new URL(openApp.mock.calls[0].arguments[0]);
      assert.equal(appURL.protocol, scheme);
      assert.equal(appURL.pathname, page);
      if (platform === "cainiao") {
        assert.match(appURL.searchParams.get("h5Url") ?? "", /\/end-collect-platform\/identity-code$/);
      } else {
        assert.equal(appURL.searchParams.get("tab"), "ID_CODE");
      }

      assert.equal(await stationIdentityDestination(platform, async () => {
        if (platform === "pinduoduo") identityLogin();
        else savePlatformLogin(platform, "", { kind: "web", cookies: [cookie] }, "synthetic-account");
        return false;
      }), "local");
      const session = platformSession(platform)!;
      assert.equal(await stationIdentityDestination(platform, openApp), "local");
      await assert.rejects(fetchStationIdentity(platform, session), /unavailable/);
      assert.equal(await stationIdentityDestination(platform, openApp), "local");
      assert.equal(openApp.mock.callCount(), 1);

      fetchMock.mock.mockImplementationOnce(async () => new Response(JSON.stringify(expired)));
      await assert.rejects(fetchStationIdentity(platform, session), /expired/);
      assert.equal(accountStatus(platform).state, "expired");
      assert.equal(await stationIdentityDestination(platform, openApp), "app");
      assert.equal(await stationIdentityDestination(platform, async () => { throw new Error("unavailable"); }), "login");
    }
  } finally {
    Object.assign(globalThis, { Crypto: previousCrypto });
  }
});

test("opening a retained detail reads only its CaiNiao parcel and leaves the account clock alone", async (t) => {
  memory.clear();
  let elapsed = 0;
  t.mock.method(Date, "now", () => NOW + elapsed);
  const base = shipment();
  const selected = { ...base, identity: { ...base.identity, sourceProvider: "cainiao" },
    timeline: { ...base.timeline, semantic: "TRANSIT" as const } };
  saveState({ ...emptyState(), shipments: [selected] }, NOW);
  const cookie = { ...sessionCookie, name: "cookie2", domain: ".taobao.com", value: "synthetic-taobao-session" };
  const previousCrypto = globalThis.Crypto;
  Object.assign(globalThis, { Crypto: { ...previousCrypto,
    md5: (data: string) => ({ toHexString: () => createHash("md5").update(data).digest("hex") }),
  } });
  const fetched = t.mock.method(globalThis, "fetch", async (input: string) => {
    const url = new URL(input);
    assert.equal(url.searchParams.get("api"), "mtop.cainiao.logisticsdetail.packages.pid.orderCode.mailNo.get");
    assert.deepEqual(JSON.parse(url.searchParams.get("data")!), { mailNo: waybill });
    return new Response(JSON.stringify({ ret: ["SUCCESS"], data: { result: [
      { mailNo: "TESTOTHER008", packageItem: [{ itemTitle: "Other parcel" }] },
      { mailNo: waybill, packageItem: [{ itemTitle: "Selected parcel" }],
        packageDyn: { arriveTime: elapsed ? "预计后天送达" : "预计明天送达" },
        goodsList: [{ itemPic: elapsed ? "https://img.alicdn.com/rotated-product.jpg" : "https://img.alicdn.com/synthetic-product.jpg" }] },
    ] } }));
  });
  try {
    const row = visibleShipments(loadState())[0];
    assert.equal(await refreshParcelDetailFields(row, () => true), undefined);
    assert.equal(fetched.mock.callCount(), 0);
    savePlatformLogin("cainiao", "", { kind: "web", cookies: [cookie] }, "synthetic-cainiao-account");
    const priorSync = accountStatus("cainiao").syncedAtMs;
    const update = await refreshParcelDetailFields(row, () => true);
    assert.ok(update);
    assert.deepEqual(displayedPlatformFields(update.shipment, NOW), { title: "Selected parcel", estimate: "预计明天送达" });
    assert.equal(update.shipment.platformFields?.cainiaoImage?.url, "https://img.alicdn.com/synthetic-product.jpg");
    assert.deepEqual(update.shipment.timeline, row.timeline);
    assert.equal(accountStatus("cainiao").syncedAtMs, priorSync);
    assert.equal(fetched.mock.callCount(), 1);
    assert.equal(await refreshParcelDetailFields(update.shipment, () => true), undefined);
    assert.equal(fetched.mock.callCount(), 1, "filling the image does not change the hourly reservation");
    const imageFile = productImageCachePath(cainiaoImageCacheKey(update.shipment));
    const directoryRead = FileManager.readDirectorySync;
    FileManager.readDirectorySync = (path, recursive) => path.endsWith("/product-images") ? [imageFile] : directoryRead?.(path, recursive) ?? [];
    t.after(() => { FileManager.readDirectorySync = directoryRead; });
    elapsed = 3_600_000;
    const second = await refreshParcelDetailFields(update.shipment, () => true);
    assert.ok(second);
    assert.equal(displayedPlatformFields(second.shipment, NOW + elapsed).estimate, "预计后天送达");
    assert.equal(second.shipment.platformFields?.cainiaoImage?.url, update.shipment.platformFields?.cainiaoImage?.url);
    assert.equal(fetched.mock.callCount(), 2);
    assert.equal(accountStatus("cainiao").syncedAtMs, priorSync);
  } finally {
    Object.assign(globalThis, { Crypto: previousCrypto });
  }
});

test("an enhanced Cainiao detail with a title still fetches its own missing image", async (t) => {
  memory.clear();
  t.mock.method(Date, "now", () => NOW);
  const base = shipment();
  const selected: Shipment = {
    ...base,
    identity: { ...base.identity, sourceProvider: "cainiao", enhancedMode: true },
    platformFields: { waybill, waybillGeneration: 0, manualTitle: "Synthetic item", manualTitleEditedAtMs: NOW },
  };
  saveState({ ...emptyState(), shipments: [selected] }, NOW);
  const row = visibleShipments(loadState())[0];
  assert.equal(row.identity.enhancedMode, true);
  assert.equal(needsParcelDetailFields(row, true), false, "no Cainiao login");
  const cookie = { ...sessionCookie, name: "cookie2", domain: ".taobao.com", value: "synthetic-taobao-session" };
  savePlatformLogin("cainiao", "", { kind: "web", cookies: [cookie] }, "synthetic-cainiao-account");
  assert.equal(needsParcelDetailFields(row, true), true, "timeline enhancement does not supply a product image");
  const url = "https://img.alicdn.com/synthetic-detail.jpg";
  assert.equal(needsParcelDetailFields({ ...row, identity: { ...row.identity, productImageURL: url } }, true), false);
  const previousCrypto = globalThis.Crypto;
  t.after(() => { Object.assign(globalThis, { Crypto: previousCrypto }); });
  Object.assign(globalThis, { Crypto: { ...previousCrypto,
    md5: (data: string) => ({ toHexString: () => createHash("md5").update(data).digest("hex") }),
  } });
  const fetched = t.mock.method(globalThis, "fetch", async (input: string) => {
    assert.deepEqual(JSON.parse(new URL(input).searchParams.get("data")!), { mailNo: waybill });
    return new Response(JSON.stringify({ ret: ["SUCCESS"], data: { result: [
      { mailNo: "OTHER000123", goodsList: [{ itemPic: "https://img.alicdn.com/other.jpg" }] },
      { mailNo: waybill, goodsList: [{ itemPic: url }] },
    ] } }));
  });
  const update = await refreshParcelDetailFields(row, () => true);
  assert.ok(update);
  assert.deepEqual(update.shipment.platformFields?.cainiaoImage, { url, generation: platformSession("cainiao")!.generation });
  assert.equal(displayedPlatformFields(update.shipment, NOW).title, "Synthetic item");
  assert.deepEqual(update.shipment.timeline, row.timeline);
  assert.equal(needsParcelDetailFields(update.shipment, true), false);
  assert.equal(await refreshParcelDetailFields(update.shipment, () => true), undefined);
  assert.equal(fetched.mock.callCount(), 1);
});

test("an image-only PDD detail refresh captures the matching product thumbnail", async (t) => {
  memory.clear();
  let elapsed = 0;
  t.mock.method(Date, "now", () => NOW + elapsed);
  savePlatformLogin("pinduoduo", "", { kind: "web", cookies: [sessionCookie] }, "synthetic-pdd-account");
  const session = platformSession("pinduoduo")!;
  const shippingId = "73000919";
  const base = shipment();
  const row = { ...base, pddImport: { ownerKey: session.ownerKey, orderId: order, shippingId },
    platformFields: { waybill, waybillGeneration: 0, title: { source: "pinduoduo" as const, text: "Cached item" } },
    timeline: { ...base.timeline, semantic: "COMPLETED" as const, structuredStatus: true } };
  saveState({ ...emptyState(), shipments: [row] }, NOW);
  const product = "https://img.pddpic.com/mms-material-img/synthetic-item.jpeg";
  const carrier = "https://img.pddpic.com/synthetic-carrier.jpeg";
  const original = globalThis.WebViewController;
  let loads = 0;
  Object.assign(globalThis, { WebViewController: class {
    injected = "";
    sandbox: Record<string, unknown> = {};
    async setCookie() { return true; }
    async addUserScript(options: { source: string }) { this.injected = options.source; return "synthetic-script"; }
    async loadURL(url: string) {
      loads++;
      const location = new URL(url);
      const packet = { shipping_id: shippingId, tracking_number: waybill, express_image_url: carrier };
      this.sandbox = { URL, URLSearchParams, location, document: { body: {}, querySelectorAll: () => [] },
        XMLHttpRequest: class { send() {} },
        fetch: async (address: string) => ({ ok: true, url: address, clone: () => ({
          text: async () => JSON.stringify({ shipping: { ...packet, thumb_url: product } }),
        }) }) };
      this.sandbox.window = this.sandbox;
      this.sandbox.top = this.sandbox;
      runInNewContext(this.injected, this.sandbox);
      const request = location.origin + "/proxy/api/api/express/shipping/track?shipping_id=" + shippingId +
        "&tracking_number=" + waybill;
      await (this.sandbox.fetch as (url: string) => Promise<unknown>)(request);
      await new Promise<void>(resolve => setImmediate(resolve));
      return true;
    }
    async evaluateJavaScript(script: string) {
      elapsed += 2_000;
      return runInNewContext("(function(){" + script + "})()", this.sandbox);
    }
    dispose() {}
  } });
  registerProjectionViewportHost({ mount: async () => true, unmount: () => {} });
  try {
    const result = await refreshParcelDetailFields(visibleShipments(loadState())[0], () => true);
    assert.ok(result);
    assert.equal(pddParcelProductImage(result.shipment), product);
    assert.equal((await refreshParcelDetailFields(result.shipment, () => true)), undefined);
    assert.equal(loads, 1);
  } finally {
    globalThis.WebViewController = original;
    registerProjectionViewportHost(null);
  }
});

test("an empty parcel detail response reserves its waybill and a delayed response cannot write after leaving", async (t) => {
  memory.clear();
  let clock = NOW;
  t.mock.method(Date, "now", () => clock);
  const base = shipment();
  saveState({ ...emptyState(), shipments: [{ ...base, identity: { ...base.identity, sourceProvider: "cainiao" } }] }, NOW);
  const cookie = { ...sessionCookie, name: "cookie2", domain: ".taobao.com", value: "synthetic-taobao-session" };
  savePlatformLogin("cainiao", "", { kind: "web", cookies: [cookie] }, "synthetic-cainiao-account");
  const previousCrypto = globalThis.Crypto;
  Object.assign(globalThis, { Crypto: { ...previousCrypto,
    md5: (data: string) => ({ toHexString: () => createHash("md5").update(data).digest("hex") }),
  } });
  const fetched = t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ ret: ["SUCCESS"], data: { result: [] } })));
  try {
    const row = visibleShipments(loadState())[0];
    assert.equal(await refreshParcelDetailFields(row, () => true), undefined);
    assert.equal(await refreshParcelDetailFields(row, () => true), undefined);
    assert.equal(fetched.mock.callCount(), 1);
    clock += 3_600_000;
    let visible = true;
    fetched.mock.mockImplementationOnce(async () => {
      visible = false;
      return new Response(JSON.stringify({ ret: ["SUCCESS"], data: { result: { mailNo: waybill, packageItem: [{ itemTitle: "Late" }] } } }));
    });
    assert.equal(await refreshParcelDetailFields(row, () => visible), undefined);
    assert.equal(fetched.mock.callCount(), 2);
    assert.equal(visibleShipments(loadState())[0].platformFields, undefined);
  } finally {
    Object.assign(globalThis, { Crypto: previousCrypto });
  }
});

test("Cainiao publishes the recipient sync time before a distinct sender failure", async (t) => {
  memory.clear();
  t.mock.method(UUID, "string", randomUUID);
  saveState(emptyState());
  setDiagnosticsEnabled(true);
  clearDiagnostics();
  const cookie = { ...sessionCookie, name: "cookie2", value: "synthetic-cainiao-refresh", domain: ".taobao.com" };
  savePlatformLogin("cainiao", "", { kind: "web", cookies: [cookie] }, "synthetic-cainiao-owner", "示例昵称");
  const originalFetch = globalThis.fetch;
  const originalCrypto = globalThis.Crypto;
  Object.assign(globalThis, { Crypto: { ...originalCrypto,
    md5: (data: string) => ({ toHexString: () => createHash("md5").update(data).digest("hex") }),
  } });
  globalThis.fetch = (async (url) => {
    const api = new URL(String(url)).searchParams.get("api");
    if (api?.endsWith("queryPdsPackageDataList")) {
      return new Response(JSON.stringify({ ret: ["SUCCESS"], data: { packages: [] } }));
    }
    assert.ok(api?.endsWith("queryUncompletedOrder"));
    assert.ok(accountStatus("cainiao").syncedAtMs);
    assert.match(platformAccountSubtitle(accountStatus("cainiao")), /^示例昵称 · \d\d:\d\d$/);
    return new Response(JSON.stringify({ ret: ["FAIL_SYS_REQUEST_REJECTED"] }));
  }) as typeof fetch;
  try {
    const result = await refreshPlatformParcels(() => {}, "manual", "cainiao");
    assert.deepEqual(result.issues, [{ platform: "cainiao", reason: "partial" }], JSON.stringify(readDiagnostics()));
    assert.ok(readDiagnostics().some((row) => row.event === "platform.cainiao.sync.failed" &&
      row.details.stage === "cainiao_sender_request"));
  } finally {
    globalThis.fetch = originalFetch;
    Object.assign(globalThis, { Crypto: originalCrypto });
    clearPlatformLogin("cainiao", accountStatus("cainiao").generation);
    setDiagnosticsEnabled(false);
  }
});

test("Cainiao sender history reads waiting order codes without requiring an echoed ID or window", async (t) => {
  memory.clear();
  const cookie = { ...sessionCookie, name: "cookie2", value: "synthetic-sender-session", domain: ".taobao.com" };
  savePlatformLogin("cainiao", "", { kind: "web", cookies: [cookie] }, "synthetic-sender-owner");
  const session = platformSession("cainiao")!;
  const originalCrypto = globalThis.Crypto;
  Object.assign(globalThis, { Crypto: { ...originalCrypto,
    md5: (value: string) => ({ toHexString: () => createHash("md5").update(value).digest("hex") }),
  } });
  const ids: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string) => {
    const url = new URL(input);
    const api = url.searchParams.get("api");
    const request = JSON.parse(url.searchParams.get("data")!);
    const wrap = (data: object) => new Response(JSON.stringify({ ret: ["SUCCESS"], data: { data } }));
    if (api?.endsWith("queryUncompletedOrder")) {
      assert.equal(request.pageNo, 0);
      assert.equal(request.pageSize, 199);
      return wrap({ orderBriefList: [
        { orderId: "SYNTH-A", orderStatus: 30, carryoutStatus: 20 },
        { orderId: "SYNTH-B", orderStatus: 100, carryoutStatus: 20 },
        { orderId: "SYNTH-C", orderStatus: 30, carryoutStatus: 20 },
        { orderId: "SYNTH-D", orderStatus: 30, carryoutStatus: 20,
          item: { detail: { title: "示例平台 退货 ｜ 不要显示的补充信息" } } },
        { orderId: "SYNTH-E", orderStatus: 30, carryoutStatus: 20,
          title: "寄给 测试用户 的快递" },
      ] });
    }
    assert.ok(api?.endsWith("queryOrderDetail"));
    ids.push(request.tdOrderId);
    if (request.tdOrderId === "SYNTH-C") return wrap({
      pickupCode: "3571", orderInfo: { orderId: "DETAIL-C" }, detail: { title: "寄给【测试用户】的包裹" },
    });
    if (request.tdOrderId === "SYNTH-D" || request.tdOrderId === "SYNTH-E") return wrap({
      pickupCode: request.tdOrderId === "SYNTH-D" ? "6048" : "4316",
      detail: { ttRefundMsg: "淘宝退货 | 详情补充信息" },
    });
    return wrap({ pickupCode: "5629", orderInfo: { orderId: request.tdOrderId, orderStatus: 30, carryOutStatus: 20 },
      detail: { ttRefundMsg: "我退的示例商品", orderSource: 2, channelId: 10004,
      appointmentStart: NOW + 3_600_000, appointmentEnd: NOW + 7_200_000,
    } });
  });
  try {
    const result = await readCainiaoSenderAppointments(session);
    const handoffs = cainiaoHandoffs(result, session.ownerKey, NOW);
    assert.deepEqual(ids, ["SYNTH-A", "SYNTH-C", "SYNTH-D", "SYNTH-E"]);
    assert.equal(result.incomplete, false);
    assert.equal(handoffs.length, 4);
    assert.equal(handoffs[0].code, "5629");
    assert.equal(handoffs[0].windowEndAtMs, NOW + 7_200_000);
    assert.equal(handoffs[0].providerTitle, "淘宝退货");
    assert.equal(handoffs[1].code, "3571");
    assert.equal(handoffs[1].windowEndAtMs, undefined);
    assert.equal(handoffs[1].providerTitle, "寄给【测试用户】的包裹");
    assert.equal(handoffs[2].providerTitle, "示例平台 退货");
    assert.equal(handoffs[3].providerTitle, "寄给 测试用户 的快递");
  } finally {
    Object.assign(globalThis, { Crypto: originalCrypto });
  }
});

test("Cainiao completed history closes the saved appointment and an empty history preserves it", async (t) => {
  memory.clear();
  t.mock.method(Date, "now", () => NOW + 1000);
  const cookie = { ...sessionCookie, name: "cookie2", value: "synthetic-sent-history", domain: ".taobao.com" };
  savePlatformLogin("cainiao", "", { kind: "web", cookies: [cookie] }, "synthetic-sent-owner", "示例用户");
  const session = platformSession("cainiao")!;
  const id = cainiaoHandoffId(session.ownerKey, "SYNTH-ACTIVE");
  saveRecognizedParcelCode({ id, kind: "handoff", platform: "cainiao", code: "4721",
    capturedAtMs: NOW, windowEndAtMs: NOW + 86_400_000 }, NOW);
  const originalCrypto = globalThis.Crypto;
  Object.assign(globalThis, { Crypto: { ...originalCrypto,
    md5: (value: string) => ({ toHexString: () => createHash("md5").update(value).digest("hex") }),
  } });
  let completed = false;
  t.mock.method(globalThis, "fetch", async (input: string) => {
    const api = new URL(input).searchParams.get("api");
    const wrap = (data: object) => new Response(JSON.stringify({ ret: ["SUCCESS"], data: { data } }));
    if (api?.endsWith("queryPdsPackageDataList")) return wrap({ packages: [] });
    if (api?.endsWith("queryUncompletedOrder")) return wrap({ orderBriefList: [] });
    assert.ok(api?.endsWith("queryCompletedOrder"));
    return wrap({ orderBriefList: [
      { orderId: "OTHER-APPOINTMENT", orderStatus: 100 },
      { orderId: "SYNTH-ACTIVE", orderStatus: completed ? 100 : -1 },
    ] });
  });
  try {
    await refreshPlatformParcels(() => {}, "manual", "cainiao");
    assert.equal(activePickupCards([], loadState().pickupCodeRecords).length, 1);
    completed = true;
    await refreshPlatformParcels(() => {}, "manual", "cainiao");
    const records = loadState().pickupCodeRecords!;
    assert.deepEqual(records.map(record => [record.id, record.completedAtMs]), [[id, NOW + 1000]]);
    assert.equal(activePickupCards([], records).length, 0);
  } finally {
    Object.assign(globalThis, { Crypto: originalCrypto });
    clearPlatformLogin("cainiao", session.generation);
  }
});

for (const loadCompleted of [true, false]) {
  test(`JD reads authenticated mainland orders with native load completion=${loadCompleted}`, { timeout: 2_500 }, async () => {
    memory.clear();
    const cookie = { ...sessionCookie, name: "pt_key", value: "synthetic-jd-session", domain: ".jd.com" };
    savePlatformLogin("jingdong", "", { kind: "web", cookies: [cookie] }, "synthetic-jd-account");
    let enteredOrders = false;
    let profileLoads = 0;
    let controllers = 0;
    let disposed = 0;
    const title = { textContent: "示例商品" };
    const orderData = { getAttribute: () => JSON.stringify({ orderid: order }) };
    const card = {
      querySelector: (selector: string) => selector.includes("order_item") ? title : null,
      querySelectorAll: (selector: string) => selector.includes("order_state") ? [state]
        : selector.includes("data-eparam") ? [orderData] : [title],
    };
    const state = { parentElement: card, textContent: "待收货" };
    const originalController = globalThis.WebViewController;
    Object.assign(globalThis, { WebViewController: class {
      cookies: Cookie[] = [];
      constructor() { controllers++; }
      async setCookie(value: Cookie) { this.cookies.push(value); return true; }
      async getAllCookies() { return this.cookies; }
      async loadURL(url: string) {
        if (url === "https://my.m.jd.com/index.html?sceneval=2") {
          enteredOrders = false;
          profileLoads++;
          return loadCompleted;
        }
        assert.equal(url, "https://trade.m.jd.com/order/orderlist_jdm.shtml");
        assert.equal(trustedPlatformPage("jingdong", "https://mtrade.jd.hk/order/orderlist_jdm.shtml"), false);
        enteredOrders = true;
        return loadCompleted;
      }
      async evaluateJavaScript(script: string) {
        const window = { top: {} };
        window.top = window;
        const document = {
          // The account page can contain a security settings link alongside the order entry.
          body: { innerText: enteredOrders ? "待收货" : "我的京东 全部订单 账号安全验证" },
          querySelectorAll: () => enteredOrders ? [state] : [],
          querySelector: (selector: string) => !enteredOrders && selector === ".my_header_name"
            ? { textContent: "京东示例昵称" } : null,
        };
        return runInNewContext(`(() => {${script}})()`, {
          window, document, location: new URL(enteredOrders
            ? "https://trade.m.jd.com/order/orderlist_jdm.shtml" : "https://my.m.jd.com/index.html?sceneval=2"),
        });
      }
      dispose() { disposed++; }
    } });
    let loginView: WebViewController | undefined;
    let detachLogin: (() => void) | undefined;
    if (loadCompleted) {
      loginView = new WebViewController({ ephemeral: true });
      await loginView.setCookie(cookie);
      const detached = new Promise<void>((resolve) => { detachLogin = resolve; });
      retainJdLoginView(accountStatus("jingdong").generation, loginView, detached);
    }
    let attached = false;
    registerProjectionViewportHost({ mount: async (view) => {
      if (loginView) assert.equal(view, loginView, "the first sync receives the authenticated login view");
      attached = true;
      return true;
    }, unmount: () => {} });
    try {
      const pending = refreshPlatformParcels(() => {}, "manual", "jingdong");
      if (detachLogin) {
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(attached, false, "the sync view is attached only after the login sheet detaches");
        detachLogin();
      }
      const result = await pending;
      assert.equal(result.succeeded, 1);
      assert.deepEqual(result.issues, []);
      assert.equal(enteredOrders, true);
      assert.equal(accountStatus("jingdong").label, "京东示例昵称",
        "the nickname is read from the account page before the mainland order page");
      assert.ok(accountStatus("jingdong").syncedAtMs);
      const next = await refreshPlatformParcels(() => {}, "manual", "jingdong");
      assert.equal(next.succeeded, 1);
      assert.equal(profileLoads, 1, "an established nickname does not require another profile load");
      assert.equal(controllers, 1, "the active account keeps the same isolated JD session across sync rounds");
      assert.equal(disposed, 0);
      clearPlatformLogin("jingdong", accountStatus("jingdong").generation);
      await Promise.resolve();
      assert.equal(disposed, 1, "sign-out releases the isolated browser");
    } finally {
      detachLogin?.();
      globalThis.WebViewController = originalController;
      registerProjectionViewportHost(null);
    }
  });
}

test("JD reads a logistics summary with a past waybill also present in the page text", { timeout: 2_500 }, async () => {
  memory.clear();
  const cookie = { ...sessionCookie, name: "pt_key", value: "synthetic-jd-detail", domain: ".jd.com" };
  savePlatformLogin("jingdong", "", { kind: "web", cookies: [cookie] }, "synthetic-jd-account", "示例昵称");
  const session = platformSession("jingdong")!;
  const parcel = shipment();
  parcel.identity = { ...parcel.identity, manuallyAdded: false, accountOrder: true,
    sourceProvider: "jingdong", orderId: order, projectedWaybill: waybill };
  const original = globalThis.WebViewController;
  let page = new URL("about:blank");
  const card = {
    querySelector: (selector: string) => selector.includes("order_item") ? {} : null,
    querySelectorAll: (selector: string) => selector.includes("order_state") ? [state]
      : selector.includes("data-eparam") ? [{ getAttribute: () => JSON.stringify({ orderid: order }) }] : [],
  };
  const state = { parentElement: card, textContent: "待收货" };
  const summary = { querySelectorAll: (selector: string) => selector.includes("data-copy-cont")
    ? [{ getAttribute: () => waybill }] : [{ textContent: "示例详情商品" }] };
  Object.assign(globalThis, { WebViewController: class {
    cookies: Cookie[] = [];
    async setCookie(value: Cookie) { this.cookies.push(value); return true; }
    async getAllCookies() { return this.cookies; }
    async loadURL(url: string) { page = new URL(url); return true; }
    async evaluateJavaScript(script: string) {
      const window = { top: {} };
      window.top = window;
      const onDetail = page.pathname.endsWith("/deal_wuliu_jdm.shtml");
      const document = {
        body: { innerText: onDetail ? `运单号：${waybill}\n曾用运单号：YT000099999999` : "待收货" },
        querySelector: (selector: string) => onDetail && selector.includes("Summary-module") ? summary : null,
        querySelectorAll: () => onDetail ? [] : [state],
      };
      return runInNewContext(`(() => {${script}})()`, { window, document, location: page, URLSearchParams });
    }
    dispose() {}
  } });
  registerProjectionViewportHost({ mount: async () => true, unmount: () => {} });
  try {
    const result = await fetchJdParcels(session, [parcel], () => {});
    assert.deepEqual(result.parcels, [{ source: "jingdong", waybill, title: "示例详情商品", code: "" }]);
  } finally {
    clearPlatformLogin("jingdong", session.generation);
    globalThis.WebViewController = original;
    registerProjectionViewportHost(null);
  }
});

test("a rejected JD cookie restore records the failed session stage during a manual sync", async (t) => {
  t.mock.method(UUID, "string", randomUUID);
  memory.clear();
  setDiagnosticsEnabled(true);
  clearDiagnostics();
  const cookie = { ...sessionCookie, name: "pt_key", value: "synthetic-jd-restore", domain: ".jd.com" };
  savePlatformLogin("jingdong", "", { kind: "web", cookies: [cookie] }, "synthetic-jd-account");
  let openedPage = false;
  let disposed = false;
  const originalController = globalThis.WebViewController;
  Object.assign(globalThis, { WebViewController: class {
    async setCookie() { return false; }
    async getAllCookies() { return []; }
    async loadURL() { openedPage = true; return true; }
    dispose() { disposed = true; }
  } });
  try {
    const result = await refreshPlatformParcels(() => {}, "manual", "jingdong");
    assert.deepEqual(result.issues, [{ platform: "jingdong", reason: "failed" }]);
    assert.equal(openedPage, false);
    assert.equal(disposed, true);
    assert.equal(accountStatus("jingdong").state, "active");
    const note = readDiagnostics().find(({ event }) => event === "platform.jingdong.sync.failed");
    assert.equal(note?.details.stage, "jd_sync_session");
    assert.equal(note?.details.result, "unavailable");
    assert.doesNotMatch(JSON.stringify(note), /synthetic-jd-restore/);
  } finally {
    globalThis.WebViewController = originalController;
    setDiagnosticsEnabled(false);
  }
});

test("a rejected native JD load is distinguishable from an unreadable order list", async (t) => {
  t.mock.method(UUID, "string", randomUUID);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  memory.clear();
  setDiagnosticsEnabled(true);
  clearDiagnostics();
  const cookie = { ...sessionCookie, name: "pt_key", value: "synthetic-jd-navigation", domain: ".jd.com" };
  savePlatformLogin("jingdong", "", { kind: "web", cookies: [cookie] }, "synthetic-jd-account");
  const originalController = globalThis.WebViewController;
  Object.assign(globalThis, { WebViewController: class {
    async setCookie() { return true; }
    async getAllCookies() { return [cookie]; }
    async loadURL() { return false; }
    async evaluateJavaScript(script: string) {
      if (script.startsWith("window.__pipiDeliveriesPreviousJDPage = true")) return true;
      await Promise.resolve();
      now += 12_001;
      return null;
    }
    dispose() {}
  } });
  registerProjectionViewportHost({ mount: async () => true, unmount: () => {} });
  try {
    const result = await refreshPlatformParcels(() => {}, "manual", "jingdong");
    assert.equal(result.failed, 1);
    const note = readDiagnostics().find(({ event }) => event === "platform.jingdong.sync.failed");
    assert.equal(note?.details.stage, "jd_sync_load_failed");
  } finally {
    clearPlatformLogin("jingdong", accountStatus("jingdong").generation);
    registerProjectionViewportHost(null);
    globalThis.WebViewController = originalController;
    setDiagnosticsEnabled(false);
  }
});

test("an unexpected JD document reports its origin and native load outcome without URL contents", async (t) => {
  t.mock.method(UUID, "string", randomUUID);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  memory.clear();
  setDiagnosticsEnabled(true);
  clearDiagnostics();
  const cookie = { ...sessionCookie, name: "pt_key", value: "synthetic-jd-navigation", domain: ".jd.com" };
  const renewed = { ...cookie, value: "synthetic-jd-renewed-during-navigation" };
  savePlatformLogin("jingdong", "", { kind: "web", cookies: [cookie] }, "synthetic-jd-account");
  const originalController = globalThis.WebViewController;
  const window: { top?: object } = {};
  window.top = window;
  let location = new URL("https://gias.jd.com/synthetic-path?token=synthetic-query#synthetic-fragment");
  Object.assign(globalThis, { WebViewController: class {
    private cookies: Cookie[] = [];
    async setCookie(value: Cookie) { this.cookies.push(value); return true; }
    async getAllCookies() { return this.cookies; }
    async loadURL() { this.cookies = [renewed]; return false; }
    async evaluateJavaScript(script: string) {
      if (script.startsWith("window.__pipiDeliveriesPreviousJDPage = true")) return true;
      setImmediate(() => { now += 12_001; });
      return runInNewContext(`(() => { ${script} })()`, { window, location });
    }
    dispose() {}
  } });
  registerProjectionViewportHost({ mount: async () => true, unmount: () => {} });
  try {
    // D11 (owner 2026-11-21 「三项都改（推荐）」): the page is a closed kind, never a host name.
    for (const [address, expectedPage] of [
      [location.href, "jd_other"],
      ["https://synthetic-host.example/synthetic-path", "web_other"],
      ["applewebdata://synthetic-page/synthetic-path", "local_page"],
    ]) {
      clearDiagnostics();
      location = new URL(address);
      const result = await refreshPlatformParcels(() => {}, "manual", "jingdong");
      assert.equal(result.failed, 1);
      const note = readDiagnostics().find(({ event }) => event === "platform.jingdong.sync.failed");
      assert.equal(note?.details.stage, "jd_sync_unexpected_page");
      assert.equal(note?.details.jdPage, expectedPage);
      assert.equal(note?.details.jdNativeLoad, "returned_false");
      assert.doesNotMatch(JSON.stringify(note), /synthetic-/);
      assert.equal(accountStatus("jingdong").state, "active");
    }
    const saved = platformSession("jingdong")?.credentials;
    assert.equal(saved?.kind, "web");
    if (saved?.kind !== "web") throw new Error("Missing saved JD account");
    const reopened = await openProviderController("jingdong", saved.cookies);
    try {
      assert.equal((await reopened.getAllCookies()).find(({ name }) => name === "pt_key")?.value, renewed.value);
    } finally {
      reopened.dispose();
    }
    location = new URL("https://plogin.m.jd.com/login/login?token=synthetic-query");
    clearDiagnostics();
    const expired = await refreshPlatformParcels(() => {}, "manual", "jingdong");
    assert.deepEqual(expired.issues, [{ platform: "jingdong", reason: "expired" }]);
    assert.equal(platformSession("jingdong"), null);
    const note = readDiagnostics().find(({ event }) => event === "platform.jingdong.sync.failed");
    assert.equal(note?.details.jdPage, "jd_login");
    assert.doesNotMatch(JSON.stringify(note), /synthetic-/);
  } finally {
    clearPlatformLogin("jingdong", accountStatus("jingdong").generation);
    registerProjectionViewportHost(null);
    globalThis.WebViewController = originalController;
    setDiagnosticsEnabled(false);
  }
});

test("JD keeps react order errors separate from logout and backfills a known order outside the list", async (t) => {
  t.mock.method(Date, "now", () => NOW + 100);
  memory.clear();
  const cookies = [
    { ...sessionCookie, name: "pt_key", value: "synthetic-jd-key", domain: ".jd.com" },
    { ...sessionCookie, name: "pt_pin", value: "synthetic-jd-account", domain: ".jd.com" },
  ];
  savePlatformLogin("jingdong", "", { kind: "web", cookies }, "synthetic-jd-account", "示例京东");
  const originalController = globalThis.WebViewController;
  let orderList: object = { status: 3 };
  let detailWaybill = "YT000000008124";
  const detailReads: string[] = [];
  Object.assign(globalThis, { WebViewController: class {
    page = "";
    async setCookie() { return true; }
    async getAllCookies() { return cookies; }
    async addUserScript() { return "synthetic-jd-hook"; }
    async loadURL(address: string) {
      this.page = address;
      if (address.includes("deal_wuliu")) detailReads.push(new URL(address).searchParams.get("dealId") || "");
      return true;
    }
    async evaluateJavaScript(script: string) {
      if (script.startsWith("window.__pipiDeliveriesPreviousJDPage = true")) return true;
      if (this.page.includes("deal_wuliu")) return { state: "ok", waybill: detailWaybill, title: "示例京东商品" };
      const window: { top?: object } = {};
      window.top = window;
      const app = { __reactContainer$test: { memoizedProps: { value: { getState: () => ({ orderList }) } } } };
      return runInNewContext(`(() => { ${script} })()`, {
        window, location: new URL("https://o.m.jd.com/list"), document: {
          body: { innerText: "" }, getElementById: () => app, querySelector: () => null, querySelectorAll: () => [],
        },
      });
    }
    dispose() {}
  } });
  registerProjectionViewportHost({ mount: async () => true, unmount: () => {} });
  try {
    const transient = await refreshPlatformParcels(() => {}, "manual", "jingdong");
    assert.deepEqual(transient.issues, [{ platform: "jingdong", reason: "failed" }]);
    assert.equal(accountStatus("jingdong").state, "active");

    const base = shipment();
    saveState({ ...emptyState(), shipments: [{ ...base,
      identity: { ...base.identity, sourceProvider: "jingdong", orderId: order, manuallyAdded: false },
      timeline: { ...base.timeline, semantic: "TRANSIT", latestDetail: "运输中" },
    }] }, NOW);
    orderList = { status: 0, listQurTime: { newUserAllOrderList: 1 }, data: { orderList: { newUserAllOrderList: [] } } };
    // 6.2 #6: A confirmed different waybill on an associated order is marked checked (no partial failure, no wrong title).
    const mismatched = await refreshPlatformParcels(() => {}, "manual", "jingdong");
    assert.deepEqual(mismatched.issues, []);
    assert.equal(loadState().shipments[0].platformFields?.title, undefined);
    // An unreadable/empty detail waybill still reports partial and backfills once the matching waybill becomes readable.
    resetJdEstimateCooldownsForTests();
    detailWaybill = "";
    const unreadable = await refreshPlatformParcels(() => {}, "manual", "jingdong");
    assert.deepEqual(unreadable.issues, [{ platform: "jingdong", reason: "partial" }]);
    detailWaybill = waybill;
    assert.deepEqual((await refreshPlatformParcels(() => {}, "manual", "jingdong")).issues, []);
    assert.deepEqual(detailReads, [order, order, order]);
    assert.equal(loadState().shipments[0].platformFields?.title?.text, "示例京东商品");

    const linked = loadState().shipments[0];
    saveState({ ...loadState(), shipments: [{ ...linked, identity: {
      ...linked.identity, accountOrder: true, projectedWaybill: waybill,
    } }] }, NOW);
    orderList = { status: 0, listQurTime: { newUserAllOrderList: 1, wait4Delivery: 2 }, data: { orderList: {
      newUserAllOrderList: [], wait4Delivery: [{
        orderId: order, orderMsg: { wareInfoList: [{ wname: "示例待收货商品" }] },
        promiseTip: "预计明天送达", trackProgress: { title: "预计后天送达" },
      }],
    } } };
    assert.deepEqual((await refreshPlatformParcels(() => {}, "manual", "jingdong")).issues, []);
    assert.equal(loadState().shipments[0].platformFields?.title?.text, "示例待收货商品");
    assert.equal(loadState().shipments[0].platformFields?.estimate?.text, "预计明天送达");
    assert.deepEqual(detailReads, [order, order, order]);

    orderList = { status: 3, isLogin: false };
    assert.deepEqual((await refreshPlatformParcels(() => {}, "manual", "jingdong")).issues,
      [{ platform: "jingdong", reason: "expired" }]);
  } finally {
    clearPlatformLogin("jingdong", accountStatus("jingdong").generation);
    registerProjectionViewportHost(null);
    globalThis.WebViewController = originalController;
  }
});

test("PDD waiting pickup sync survives an unavailable order-capture host", async (t) => {
  t.mock.method(Date, "now", () => NOW + 2);
  memory.clear();
  saveState({ ...emptyState(), shipments: [shipment()] }, NOW);
  savePlatformLogin("pinduoduo", "", { kind: "web", cookies: [sessionCookie] }, "synthetic-account");
  const originalFetch = globalThis.fetch;
  const originalController = globalThis.WebViewController;
  Object.assign(globalThis, { WebViewController: class {
    async setCookie() { return true; }
    dispose() {}
  } });
  registerProjectionViewportHost({ mount: async () => true, unmount: () => {} });
  let stationRequests = 0;
  globalThis.fetch = (async (url: string) => {
    assert.equal(url, "https://api.pinduoduo.com/api/express_trackbox/station/package");
    stationRequests++;
    return new Response(JSON.stringify({ result: { combine_list: [{
      company_name: "示例多多驿站", combine_track_list: [{ tracking_number: waybill, pick_code: "5112" }],
    }] } }));
  }) as typeof fetch;
  try {
    const progress: string[] = [];
    const result = await refreshPlatformParcels(() => {}, "manual", "pinduoduo",
      (source, running) => progress.push(`${source}:${running}`));
    assert.equal(stationRequests, 1);
    assert.equal(loadState().shipments[0].pickup?.code, "5112");
    assert.equal(result.succeeded, 1);
    assert.equal(result.failed, 1);
    assert.deepEqual(progress, ["pinduoduo:true", "pinduoduo:false"]);
    assert.equal(platformRefreshMessage(result), "未读到拼多多订单，请稍后重试");
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.WebViewController = originalController;
    registerProjectionViewportHost(null);
  }
});

test("PDD looks up a missing cabinet address only for its own waiting parcel", async (t) => {
  t.mock.method(Date, "now", () => NOW + 100);
  memory.clear();
  savePlatformLogin("pinduoduo", "", { kind: "web", cookies: [sessionCookie] }, "synthetic-cabinet-owner");
  const session = platformSession("pinduoduo")!;
  notePlatformSync("pinduoduo", session.generation, Date.now(), { discovery: true });
  const noMatch = "YT000000008125", second = shipment();
  saveState({ ...emptyState(), shipments: [
    shipment({ pddImport: { ownerKey: session.ownerKey, orderId: order }, platformFields: { waybill, waybillGeneration: 0,
      cloudProductName: "Sample" }, identity: { ...second.identity, productImageURL: "https://img.alicdn.com/item.jpg" } }),
    { ...second, identity: { ...second.identity, id: "other-fixture", sourceId: noMatch },
      timeline: { ...second.timeline, waybill: noMatch } },
  ] }, NOW);
  const originalFetch = globalThis.fetch;
  const cabinetRequests: string[] = [];
  globalThis.fetch = (async (value: string) => {
    const url = new URL(value);
    if (url.pathname === "/api/express_trackbox/station/package") {
      return new Response(JSON.stringify({ result: { combine_list: [] } }));
    }
    cabinetRequests.push(url.pathname.split("/").at(-1) || "");
    return new Response(JSON.stringify({ result: { cabinetInfo: {
      cabinetName: "示例自提柜", cabinetAddress: "示例园区", packageList: [
        { trackingNumber: noMatch, pickCode: "5556" },
        { trackingNumber: waybill, pickCode: "5555" },
      ],
    } } }));
  }) as typeof fetch;
  try {
    const result = await refreshPlatformParcels(() => {}, "pull", "pinduoduo");
    assert.deepEqual(result.issues, []);
    assert.deepEqual(cabinetRequests, [waybill]);
    const synced = loadState().shipments;
    assert.equal(synced.find((row) => row.identity.sourceId === waybill)?.pickup?.address, "示例园区");
    assert.equal(synced.find((row) => row.identity.sourceId === waybill)?.pickup?.code, "5555");
    assert.equal(synced.find((row) => row.identity.sourceId === noMatch)?.pickup, undefined);
  } finally {
    globalThis.fetch = originalFetch;
    clearPlatformLogin("pinduoduo", session.generation);
  }
});

function pddNavigation(active: () => string, receive: () => void) {
  const navigation = {};
  return ["全部", "待付款", "待收货"].map(label => ({
    innerText: label,
    get className() { return "fixture-tab" + (active() === label ? " fixture-selected" : ""); },
    parentElement: { parentElement: navigation, click: label === "待收货" ? receive : () => {} },
  }));
}

test("PDD order capture confirms the receipt tab before paging and retains parcels from both lists", async (t) => {
  let clock = NOW;
  t.mock.method(Date, "now", () => clock);
  memory.clear();
  const user = { ...sessionCookie, name: "pdd_user_id", value: "420042", domain: ".yangkeduo.com" };
  savePlatformLogin("pinduoduo", "", { kind: "web", cookies: [sessionCookie, user] }, user.value);
  const session = platformSession("pinduoduo")!;
  const originalController = globalThis.WebViewController;
  const orderEndpoint = "https://mobile.yangkeduo.com/proxy/api/api/aristotle/order_list_v4";
  const extraBill = "YT000000008126";
  const trackboxBill = "YT000000008127", trackBill = "YT000000008128";
  const receiptBill = "YT000000008130";
  let nextPage = false;
  let leftOrders = false;
  let paginationLabel = "加载更多";
  let trackbox = 0;
  let actions: string[] = [];
  Object.assign(globalThis, { WebViewController: class {
    injected = "";
    context: Record<string, unknown> = {};
    async setCookie() { return true; }
    async addUserScript({ source }: { source: string }) { this.injected = source; return "synthetic-orders-hook"; }
    async loadURL(address: string) {
      const location = new URL(address);
      let attempts = 0;
      let active = "全部";
      const tabs = pddNavigation(() => active, () => {
        actions.push("receipt");
        location.searchParams.set("type", "3");
        if (++attempts === 2) {
          active = "待收货";
          if (paginationLabel === "查看更多") location.search = "";
          void (context.fetch as (url: string) => Promise<unknown>)(orderEndpoint);
        }
      });
      const control = (label: string, click: () => void, href?: string) => ({
        innerText: label, click, contains: () => false,
        closest: (selector: string) => selector === "a[href]"
          ? href ? { getAttribute: () => href, target: "" } : null
          : selector.includes(".orders-content") ? {} : null,
      });
      const promo = control("查看更多", () => { leftOrders = true; }, "/fixture-video");
      const context = this.context = {
        Date, URL, location, scrollTo: () => actions.push(active === "待收货" ? "scroll" : "unfiltered scroll"),
        XMLHttpRequest: class { open() {} send() {} },
        document: {
          readyState: "complete", body: { innerText: "", scrollHeight: 500 },
          querySelectorAll: (selector: string) => selector === "div.fixed-nav-item-orders > span" ? tabs
            : selector !== "div,span,button,a,li" || nextPage || leftOrders ? [] : [
            control("待收货", () => actions.push("order caption")),
            control("查看全部", () => { leftOrders = true; location.search = "?type=0"; }),
            control("查看更多", () => { leftOrders = true; }, "/orders.html?type=0&page=2"),
            control("查看更多", () => { leftOrders = true; }, "/orders.html?type=3&express_tab_id=1&page=2"),
            {
              innerText: "查看更多", closest: () => null, contains: () => false,
              click() { leftOrders = true; },
            },
            { ...control("查看更多", () => { leftOrders = true; }), contains: (element: unknown) => element === promo },
            promo,
            control(paginationLabel, () => {
              actions.push("page");
              nextPage = true;
              void (context.fetch as (url: string) => Promise<unknown>)(orderEndpoint);
            }, paginationLabel === "查看更多" ? "/orders.html?type=3&page=2" : undefined),
          ],
        },
        fetch: async (url: string, init?: { body?: string }) => {
          const direct = new URL(url).pathname.endsWith("/express_trackbox/list");
          if (direct) {
            trackbox++;
            assert.equal(JSON.parse(init?.body || "{}").count, 20);
          }
          const selected = direct ? trackboxBill : new URL(url).pathname.endsWith("/express/shipping/track") ? trackBill
            : nextPage ? extraBill : active === "待收货" ? receiptBill : waybill;
          return { ok: true, url, clone: () => ({ text: async () => JSON.stringify({
            result: [{ tracking_number: selected, [direct ? "shippingTime" : "shipping_time"]: (NOW - 60_000) / 1000 }],
          }) }) };
        },
      } as Record<string, unknown>;
      context.window = context;
      context.top = context;
      runInNewContext(this.injected, context);
      await (context.fetch as (url: string, init: object) => Promise<unknown>)(orderEndpoint, {
        method: "POST", body: JSON.stringify({ anti_content: "synthetic-page-request" }),
      });
      await (context.fetch as (url: string) => Promise<unknown>)(
        new URL("/proxy/api/api/express/shipping/track", address).href);
      await new Promise<void>((resolve) => setImmediate(resolve));
      return true;
    }
    async evaluateJavaScript(script: string) {
      clock += 2_500;
      return runInNewContext("(function(){" + script + "})()", this.context);
    }
    dispose() {}
  } });
  registerProjectionViewportHost({ mount: async () => true, unmount: () => {} });
  try {
    const result = await fetchPddOrders(session);
    assert.deepEqual(actions.slice(0, 4), ["receipt", "receipt", "scroll", "page"]);
    assert.equal(actions.filter(value => value === "receipt").length, 2);
    assert.equal(leftOrders, false, "the unrelated more link must not take the sync out of the order list");
    assert.equal(nextPage, true);
    assert.equal(trackbox, 1);
    assert.deepEqual(new Set(result.map(({ waybill }) => waybill)), new Set([waybill, receiptBill, extraBill, trackboxBill, trackBill]));
    assert.ok(result.every(parcel => parcel.shippedAt === String((NOW - 60_000) / 1000)));
    nextPage = false;
    actions = [];
    paginationLabel = "查看更多";
    const clicked: string[] = [];
    const inspected = await fetchPddOrders(session, {
      viewport: { mount: async () => true, unmount: () => {} },
      signal: new AbortController().signal,
      onControl: label => clicked.push(label),
    });
    assert.deepEqual(clicked, ["待收货", "待收货", "查看更多"]);
    assert.deepEqual(actions.slice(0, 4), ["receipt", "receipt", "scroll", "page"]);
    assert.equal(leftOrders, false);
    assert.deepEqual(inspected, result);
    assert.ok(result.every((parcel) => recentPddDiscovery(parcel, clock)));
    assert.equal(recentPddDiscovery({ source: "pinduoduo", waybill }, clock), false);
    assert.equal(recentPddDiscovery({ source: "pinduoduo", waybill, shippedAt: String((NOW - 16 * 86_400_000) / 1000) }, clock), false);
  } finally {
    globalThis.WebViewController = originalController;
    registerProjectionViewportHost(null);
    clearPlatformLogin("pinduoduo", session.generation);
  }
});

test("multi-platform sync reports the total even when PDD has no orders", () => {
  const result = { succeeded: 4, failed: 0, added: 0, issues: [], pddOrdersEmpty: true };
  assert.equal(platformRefreshMessage(result), "同步完成");
  assert.equal(platformRefreshMessage({ ...result, added: 2 }), "已新增 2 件快递");
});

test("ordinary PDD syncs share their read and an independent visible read does not import its orders", async (t) => {
  memory.clear();
  t.mock.method(Date, "now", () => NOW);
  t.mock.method(UUID, "string", randomUUID);
  t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected external read"); });
  savePlatformLogin("pinduoduo", "", { kind: "web", cookies: [sessionCookie] }, "synthetic-order-list", "示例昵称");
  const session = platformSession("pinduoduo")!;
  const base = shipment({ pddImport: { ownerKey: session.ownerKey, orderId: order } });
  saveState({ ...emptyState(), shipments: [{ ...base, timeline: { ...base.timeline, semantic: "TRANSIT" } }] }, NOW);
  const original = globalThis.WebViewController;
  const hiddenReady = Promise.withResolvers<void>();
  const finishHidden = Promise.withResolvers<void>();
  const hidden: WebViewController[] = [], visible: WebViewController[] = [], disposed: WebViewController[] = [];
  let hiddenReleases = 0, visibleReleases = 0;
  Object.assign(globalThis, { WebViewController: class {
    async setCookie() { return true; }
    async addUserScript() { return "synthetic-orders"; }
    async loadURL(url: string) {
      assert.equal(new URL(url).pathname, "/orders.html");
      if (hidden.includes(this as unknown as WebViewController)) {
        hiddenReady.resolve();
        await finishHidden.promise;
      }
      return true;
    }
    async evaluateJavaScript() {
      const shown = visible.includes(this as unknown as WebViewController);
      if (!shown) await finishHidden.promise;
      return { state: "complete", orderListRead: true, orders: shown
        ? [{ waybill, orderId: order, title: "Visible order", shippedAt: String((NOW - 5_000) / 1000) }] : [] };
    }
    dispose() { disposed.push(this as unknown as WebViewController); }
  } });
  registerProjectionViewportHost({ mount: async web => { hidden.push(web); return true; }, unmount: () => { hiddenReleases++; } });
  try {
    const ordinary = refreshPlatformParcels(() => {}, "manual", "pinduoduo");
    await hiddenReady.promise;
    const repeated = refreshPlatformParcels(() => {}, "manual", "pinduoduo");
    const diagnostic = fetchPddOrders(session, {
      signal: new AbortController().signal,
      viewport: { mount: async web => { visible.push(web); return true; }, unmount: () => { visibleReleases++; } },
    });
    finishHidden.resolve();
    const [previous, second, read] = await Promise.all([ordinary, repeated, diagnostic]);
    assert.equal(previous.pddOrdersEmpty, true);
    assert.deepEqual(second, previous);
    assert.equal(hidden.length, 1);
    assert.equal(visible.length, 1);
    assert.deepEqual(read.map(parcel => parcel.title), ["Visible order"]);
    assert.notEqual(loadState(NOW).shipments.find(row => row.identity.sourceId === waybill)?.platformFields?.title?.text, "Visible order");
    assert.deepEqual(disposed, [hidden[0], visible[0]]);
    assert.deepEqual([hiddenReleases, visibleReleases], [1, 1]);
  } finally {
    finishHidden.resolve();
    globalThis.WebViewController = original;
    registerProjectionViewportHost(null);
    clearPlatformLogin("pinduoduo", session.generation);
  }
});

test("leaving a visible PDD retry releases the displayed controller without recording an empty sync", async (t) => {
  memory.clear();
  t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected external read"); });
  savePlatformLogin("pinduoduo", "", { kind: "web", cookies: [sessionCookie] }, "synthetic-order-list", "示例昵称");
  const session = platformSession("pinduoduo")!;
  const original = globalThis.WebViewController;
  const loading = Promise.withResolvers<void>();
  const finishLoad = Promise.withResolvers<boolean>();
  const abort = new AbortController();
  let released = 0, disposed = 0;
  Object.assign(globalThis, { WebViewController: class {
    async setCookie() { return true; }
    async addUserScript() { return "synthetic-orders"; }
    loadURL() { loading.resolve(); return finishLoad.promise; }
    dispose() { disposed++; }
  } });
  try {
    const task = fetchPddOrders(session, {
      viewport: { mount: async () => true, unmount: () => { released++; } },
      signal: abort.signal,
    });
    await loading.promise;
    abort.abort();
    await assert.rejects(task, (error: { reason?: string }) => error.reason === "changed");
    assert.deepEqual([released, disposed], [1, 1]);
    assert.equal(accountStatus("pinduoduo").state, "active");
  } finally {
    finishLoad.resolve(true);
    globalThis.WebViewController = original;
    clearPlatformLogin("pinduoduo", session.generation);
  }
});

test("PDD only confirms a successful order list and distinguishes the other manual sync outcomes", async (t) => {
  let now = NOW;
  t.mock.method(Date, "now", () => now);
  t.mock.method(UUID, "string", randomUUID);
  const noExternalReads = t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected read"); });
  const originalController = globalThis.WebViewController;
  const orderEndpoint = "https://mobile.yangkeduo.com/proxy/api/api/aristotle/order_list_v4";
  const trackEndpoint = new URL("/proxy/api/api/express/shipping/track", orderEndpoint).href;
  type Fixture = { body: string; code?: string; status?: number; finalUrl?: string; requestUrl?: string; load?: boolean;
    nativeCompletion?: "false" | "rejected" | "pending";
    transport?: "xhr" | "rejected" | "unreadable"; matched?: boolean; noHost?: boolean; bridged?: unknown; verification?: boolean;
    delay?: "start" | "response" | "body" | "control"; stalled?: boolean; noControls?: boolean; otherPage?: boolean;
    emptyPanel?: "standard" | "compact" | "hidden"; panelAtPoll?: number; headerAtPoll?: number; confirmAtPoll?: number;
    orderTab?: string; stuckReceipt?: boolean };
  let fixture: Fixture = { body: "{}" };
  let tabClicks = 0;
  const track = { tracking_number: waybill, order_sn: order, shipping_time: (NOW - 60_000) / 1000,
    order_goods: [{ goods_name: "Matched item" }] };
  const otherWaybill = "YT000000008129";
  const otherHost = new URL(orderEndpoint);
  otherHost.hostname = "fixture.invalid";
  Object.assign(globalThis, { WebViewController: class {
    injected = "";
    context: Record<string, unknown> = {};
    polls = 0;
    resume?: () => void;
    async setCookie() { return true; }
    async addUserScript({ source }: { source: string }) { this.injected = source; return "synthetic-orders-hook"; }
    async loadURL(address: string) {
      if (fixture.load === false) return false;
      const requested = fixture.requestUrl ?? orderEndpoint;
      const finalURL = fixture.finalUrl ?? requested;
      const waitAt = (phase: Fixture["delay"]) => phase === fixture.delay
        ? new Promise<void>(resolve => { this.resume = resolve; }) : Promise.resolve();
      class Xhr {
        status = fixture.status ?? 200;
        responseURL = finalURL;
        responseType = "text";
        responseText = fixture.body;
        events = new Map<string, () => void>();
        addEventListener(type: string, callback: () => void) { this.events.set(type, callback); }
        open(_method: string, _url: string) {}
        send() { void waitAt("response").then(() => { this.events.get("load")?.(); this.events.get("loadend")?.(); }); }
      }
      const location = new URL(fixture.otherPage ? "/fixture" : address, address);
      if (fixture.orderTab) location.searchParams.set("type", fixture.orderTab);
      let activeTab = fixture.orderTab === "3" ? "待收货" : fixture.orderTab === "1" ? "待付款" : "全部";
      const tabs = pddNavigation(() => activeTab, () => {
        tabClicks++;
        if (fixture.stuckReceipt || fixture.confirmAtPoll) return;
        activeTab = "待收货";
        location.searchParams.set("type", "3");
        if (fixture.delay === "control") void sendOrderRequest();
      });
      const compact = fixture.emptyPanel === "compact";
      const allLink = { innerText: "查看全部", matches: (selector: string) => selector === "span.go-all-order" };
      const hint = { tagName: compact ? "SPAN" : "P", innerText: compact ? "没找到订单？试试" : "您还没有相关的订单",
        nextElementSibling: compact ? allLink : { matches: (selector: string) => selector === "p", querySelector: () => allLink },
        getClientRects: () => fixture.emptyPanel === "hidden" ? [] : [{}] };
      const context = this.context = {
        Date, URL, location, XMLHttpRequest: Xhr, getComputedStyle: () => ({ visibility: "visible" }),
        document: { readyState: "complete", body: { innerText: fixture.verification ? "安全验证" : "" },
          querySelectorAll: (selector: string) => {
            if (fixture.confirmAtPoll && tabClicks && this.polls >= fixture.confirmAtPoll) {
              activeTab = "待收货";
              location.searchParams.set("type", "3");
            }
            if (selector.startsWith(".orders-content")) {
              return fixture.emptyPanel && this.polls >= (fixture.panelAtPoll ?? 0) ? [hint] : [];
            }
            if (selector === "div.fixed-nav-item-orders > span" && !fixture.noControls && this.polls >= (fixture.headerAtPoll ?? 0) &&
                (fixture.delay !== "control" || this.polls >= 6)) return tabs;
            return [];
          } },
        fetch: async () => {
          await waitAt("response");
          if (fixture.transport === "rejected") throw new Error("fixture-marker");
          return { ok: (fixture.status ?? 200) < 300, status: fixture.status ?? 200,
            url: finalURL, clone: () => ({ text: async () => {
              await waitAt("body");
              if (fixture.transport === "unreadable") throw new Error("fixture-marker");
              return fixture.body;
            } }) };
        },
      } as Record<string, unknown>;
      context.window = context;
      context.top = context;
      runInNewContext(this.injected, context);
      const sendOrderRequest = async () => {
        if (fixture.transport === "xhr") {
          const xhr = new Xhr();
          xhr.open("GET", requested);
          xhr.send();
        } else {
          await (context.fetch as (url: string) => Promise<unknown>)(requested).catch(() => {});
        }
      };
      if (fixture.delay !== "control") void waitAt("start").then(sendOrderRequest);
      await new Promise<void>(resolve => setImmediate(resolve));
      if (fixture.nativeCompletion === "false") return false;
      if (fixture.nativeCompletion === "rejected") throw new Error("native navigation replaced");
      if (fixture.nativeCompletion === "pending") return new Promise<boolean>(() => {});
      return true;
    }
    async evaluateJavaScript(script: string) {
      now += 2_500;
      if (++this.polls === 6 && !fixture.stalled) {
        this.resume?.();
        await new Promise<void>(resolve => setImmediate(resolve));
      }
      if (fixture.bridged !== undefined) return fixture.bridged;
      return runInNewContext("(function(){" + script + "})()", this.context);
    }
    dispose() {}
  } });
  registerProjectionViewportHost({ mount: async () => !fixture.noHost, unmount: () => {} });
  try {
    for (fixture of [
      { body: '{"orders":[]}', emptyPanel: "compact", confirmAtPoll: 8 },
      { body: JSON.stringify({ orders: [track] }), matched: true, nativeCompletion: "false" },
      { body: JSON.stringify({ orders: [track] }), matched: true, nativeCompletion: "rejected" },
      { body: JSON.stringify({ orders: [track] }), matched: true, nativeCompletion: "pending" },
      { body: "{}", verification: true, nativeCompletion: "false" },
      { body: "{}", nativeCompletion: "false", delay: "start", stalled: true, code: "pdd_no_order_response" },
      { body: "{}", emptyPanel: "standard", panelAtPoll: 11, noControls: true, delay: "start", stalled: true },
      { body: "{}", emptyPanel: "compact", orderTab: "3", delay: "start", stalled: true },
      { body: "{}", emptyPanel: "hidden", delay: "start", stalled: true, code: "pdd_no_order_response" },
      { body: "{}", emptyPanel: "standard", orderTab: "1", delay: "start", stalled: true, stuckReceipt: true, code: "pdd_receipt_tab_unconfirmed" },
      { body: '{"orders":[]}', emptyPanel: "standard", stuckReceipt: true, code: "pdd_receipt_tab_unconfirmed" },
      { body: JSON.stringify({ orders: [{ ...track, shipping_time: (NOW - 16 * 86_400_000) / 1000 }] }),
        headerAtPoll: 4, stuckReceipt: true, code: "pdd_receipt_tab_unconfirmed" },
      { body: "{}", status: 503, emptyPanel: "standard", stuckReceipt: true, code: "pdd_order_http" },
      { body: "{}", emptyPanel: "standard", status: 503, delay: "response", code: "pdd_order_http" },
      { body: "{}", emptyPanel: "standard", verification: true },
      { body: JSON.stringify({ orders: [track] }), emptyPanel: "standard", matched: true, delay: "body" },
      { body: JSON.stringify({ orders: [{ ...track, shipping_time: (NOW - 16 * 86_400_000) / 1000 }] }) },
      { body: JSON.stringify({ orders: [track] }), matched: true, delay: "control" },
      { body: JSON.stringify({ orders: [track] }), matched: true, delay: "response" },
      { body: JSON.stringify({ orders: [track] }), matched: true, delay: "response", transport: "xhr" },
      { body: JSON.stringify({ orders: [track] }), matched: true, delay: "body" },
      { body: '{"orders":[]}', delay: "start", noControls: true },
      { body: '{"orders":[]}', delay: "response", stalled: true, code: "pdd_order_pending" },
      { body: '{"orders":[]}', delay: "start", stalled: true, noControls: true, code: "pdd_order_no_controls" },
      { body: '{}', otherPage: true, requestUrl: otherHost.href, code: "pdd_order_unexpected_page" },
      { body: '{"orders":[]}', finalUrl: otherHost.href, code: "pdd_order_redirect" },
      { body: "{}", bridged: [], code: "pdd_capture_unavailable" },
      { body: "{}", bridged: { state: "unavailable", failureCode: "fixture-marker", httpStatus: 999 }, code: "pdd_capture_unavailable" },
      { body: "{}", noHost: true, code: "pdd_capture_unavailable" },
      { body: '{"private":"fixture-marker"}', code: "pdd_order_shape", status: 200 },
      { body: '{"success":false,"orders":[]}', code: "upstream_business_error", status: 200 },
      { body: '{"orders":[]}', code: "pdd_order_http", status: 503 },
      { body: '{"orders":[]}', code: "pdd_order_http", status: 403, transport: "xhr" },
      { body: '{"orders":[]}', verification: true },
      { body: "", code: "pdd_order_request", transport: "rejected" },
      { body: "", code: "pdd_order_body", transport: "unreadable", status: 200 },
      { body: "fixture-marker", code: "invalid_json", status: 200 },
      { body: "x".repeat(2_097_153), code: "pdd_capture_limit", status: 200 },
      { body: '{"orders":[]}', requestUrl: trackEndpoint, code: "pdd_no_usable_parcel" },
      { body: '{"orders":[]}', requestUrl: trackEndpoint, finalUrl: orderEndpoint, code: "pdd_no_order_response" },
      { body: JSON.stringify(track), requestUrl: otherHost.href, code: "pdd_no_order_response" },
      { body: JSON.stringify(track), finalUrl: otherHost.href, code: "pdd_order_redirect", transport: "xhr" },
      { body: JSON.stringify(track), requestUrl: new URL("/fixture", orderEndpoint).href, code: "pdd_no_order_response" },
      { body: '{"tracking_number":"SHORT"}', requestUrl: trackEndpoint, code: "pdd_no_usable_parcel" },
      { body: JSON.stringify([track, { ...track, order_sn: "fixture-conflict" }]), requestUrl: trackEndpoint, code: "pdd_no_usable_parcel" },
      { body: '{"orders":[]}', load: false, code: "pdd_order_navigation" },
      { body: JSON.stringify(track), requestUrl: trackEndpoint, matched: true, transport: "xhr" },
      { body: '{"orders":[]}' },
    ]) {
      tabClicks = 0;
      memory.clear();
      setDiagnosticsEnabled(true);
      clearDiagnostics();
      savePlatformLogin("pinduoduo", "", { kind: "web", cookies: [sessionCookie] }, "synthetic-order-list", "示例昵称");
      const ownerKey = platformSession("pinduoduo")!.ownerKey;
      const base = shipment({ pddImport: { ownerKey, orderId: order } });
      const other = { ...base, note: "Another parcel", pddImport: { ownerKey, orderId: "fixture-other" },
        identity: { ...base.identity, id: "other-pdd-discovery", sourceId: otherWaybill },
        timeline: { ...base.timeline, waybill: otherWaybill, semantic: "TRANSIT" as const } };
      const cache = saveState({ ...emptyState(), shipments: [
        { ...base, timeline: { ...base.timeline, semantic: "TRANSIT" } }, other,
      ] }, now);
      const previousSync = NOW - 86_400_000;
      notePlatformSync("pinduoduo", accountStatus("pinduoduo").generation, previousSync, { discovery: true });
      const result = await refreshPlatformParcels(() => {}, "manual", "pinduoduo");
      const failed = Boolean(fixture.code || fixture.verification);
      assert.equal(result.failed, failed ? 1 : 0, fixture.code ?? fixture.emptyPanel ?? fixture.delay);
      if (fixture.stuckReceipt) assert.ok(tabClicks > 1 && tabClicks <= 3, `receipt tab click count: ${tabClicks}`);
      if (fixture.confirmAtPoll) assert.equal(tabClicks, 3);
      if (fixture.orderTab === "3") assert.equal(tabClicks, 0);
      assert.equal(accountStatus("pinduoduo").state, "active");
      const after = loadState(now).shipments;
      assert.equal(after.length, 2);
      assert.deepEqual(after.find(row => row.identity.sourceId === otherWaybill), cache.shipments.find(row => row.identity.sourceId === otherWaybill));
      const current = after.find(row => row.identity.sourceId === waybill)!;
      if (fixture.matched) assert.equal(current.platformFields?.title?.text, "Matched item");
      else assert.deepEqual(current, cache.shipments.find(row => row.identity.sourceId === waybill));
      if (failed) {
        assert.equal(accountStatus("pinduoduo").syncedAtMs, previousSync);
        const failure = readDiagnostics().find(entry => entry.details.stage === "pdd_orders");
        assert.equal(failure?.details.failureCode, fixture.code);
        assert.equal(failure?.details.records, undefined);
        if (fixture.verification) assert.equal(failure?.details.errorCategory, "authorization");
        assert.equal(failure?.details.httpStatus, fixture.status);
        assert.doesNotMatch(JSON.stringify(failure), /fixture-marker|aristotle|shipping\/track|tracking_number|yangkeduo/);
      } else {
        assert.ok(accountStatus("pinduoduo").syncedAtMs > previousSync);
        const sync = readDiagnostics().find(entry => entry.event === "platform.parcel_sync.completed");
        assert.equal(sync?.details.records, fixture.matched ? 1 : 0);
        assert.equal(platformRefreshMessage(result), fixture.matched ? "同步完成" : "拼多多暂无可同步快递");
      }
      clearPlatformLogin("pinduoduo", accountStatus("pinduoduo").generation);
    }
    assert.equal(noExternalReads.mock.callCount(), 0);
  } finally {
    setDiagnosticsEnabled(false);
    globalThis.WebViewController = originalController;
    registerProjectionViewportHost(null);
  }
});

test("PDD order capture releases its WebView if native cookie installation stalls", async (t) => {
  memory.clear();
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: NOW });
  savePlatformLogin("pinduoduo", "", { kind: "web", cookies: [sessionCookie] }, "synthetic-account");
  let unblock!: (installed: boolean) => void;
  let started!: () => void;
  const cookieStarted = new Promise<void>(resolve => { started = resolve; });
  let disposed = false;
  const originalController = globalThis.WebViewController;
  Object.assign(globalThis, { WebViewController: class {
    async setCookie() {
      started();
      return new Promise<boolean>(resolve => { unblock = resolve; });
    }
    dispose() { disposed = true; }
  } });
  registerProjectionViewportHost({ mount: async () => false, unmount: () => {} });
  try {
    const capture = fetchPddOrders(platformSession("pinduoduo")!).catch(error => error);
    await cookieStarted;
    t.mock.timers.tick(30_000);
    await new Promise<void>(resolve => setImmediate(resolve));
    const freedBeforeNativeReply = disposed;
    unblock(true);
    const failure = await capture;
    assert.equal(freedBeforeNativeReply, true);
    assert.equal(failure.name, "OperationTimeoutError");
  } finally {
    registerProjectionViewportHost(null);
    globalThis.WebViewController = originalController;
  }
});

test("JD sync links a known waybill without an order reference to its exact page and reuses the link", async (t) => {
  t.mock.method(Date, "now", () => NOW + 100);
  memory.clear();
  const base = shipment();
  const jd = { ...base, identity: { ...base.identity, manuallyAdded: false, sourceProvider: "jingdong" },
    timeline: { ...base.timeline, semantic: "TRANSIT" as const, latestDetail: "运输中" } };
  saveState({ ...emptyState(), shipments: [jd] }, NOW);
  const cookies = [
    { ...sessionCookie, name: "pt_key", value: "synthetic-jd-order-link", domain: ".jd.com" },
    { ...sessionCookie, name: "pt_pin", value: "synthetic-owner", domain: ".jd.com" },
  ];
  savePlatformLogin("jingdong", "", { kind: "web", cookies }, "synthetic-owner", "示例京东");
  const session = platformSession("jingdong")!;
  const originalController = globalThis.WebViewController;
  let detailReads = 0;
  Object.assign(globalThis, { WebViewController: class {
    page = "";
    async setCookie() { return true; }
    async getAllCookies() { return cookies; }
    async addUserScript() { return "synthetic-jd-hook"; }
    async loadURL(url: string) { this.page = url; return true; }
    async evaluateJavaScript(script: string) {
      if (!this.page || !script.includes("return")) return true;
      if (this.page.includes("deal_wuliu")) {
        detailReads++;
        return { state: "ok", waybill, title: "", forecast: "预计明天送达" };
      }
      return { orders: [{ orderId: order, title: "示例京东商品", state: "已完成" }] };
    }
    dispose() {}
  } });
  registerProjectionViewportHost({ mount: async () => true, unmount: () => {} });
  try {
    const synced = await refreshPlatformParcels(() => {}, "pull", "jingdong");
    assert.deepEqual(synced.issues, []);
    const [updated] = loadState().shipments;
    assert.ok(detailReads > 0);
    assert.equal(updated.platformFields?.title?.text, "示例京东商品");
    assert.equal(capturedJdOrder(updated, session.generation), order);
    assert.equal(capturedJdOrder(updated, "other-generation"), "");
    assert.equal(capturedJdOrder({ ...updated, waybillReuseAtMs: NOW }, session.generation), "");
  } finally {
    globalThis.WebViewController = originalController;
    registerProjectionViewportHost(null);
    clearPlatformLogin("jingdong", session.generation);
  }
});

test("Cainiao station records merge into an indexed parcel without keeping a second pickup card", () => {
  memory.clear();
  const owner = "synthetic-station-owner";
  const data = { allPkgSize: 2, stationPackageAssembleList: [
    { stationMessage: { stationName: "示例驿站一" }, packageList: [{ waybillNo: waybill, pickupCode: "3-1-0020" }] },
    { stationMessage: { stationName: "示例驿站二" }, packageList: [{ waybillNo: "YT000000008129", pickupCode: "7-1-0021" }] },
  ] };
  const arrivals = cainiaoStationArrivals(data, false, NOW);
  assert.equal(arrivals?.parcels.length, 2);
  const before = saveState(emptyState(), NOW);
  const snapshot = { parcels: arrivals!.parcels, accountComplete: true, phoneComplete: false };
  const input = { owner, parcels: [], cainiaoStations: snapshot, current: () => true };
  const added = savePlatformParcelData({ ...input, observed: before }, NOW).state;
  assert.equal(added.pickupCodeRecords?.length, 2);
  const indexed = saveState({ ...added, shipments: [shipment()] }, NOW + 1);
  assert.equal(indexed.shipments[0]?.pickup?.code, "3-1-0020");
  assert.deepEqual(indexed.pickupCodeRecords?.map(({ code }) => code), ["7-1-0021"]);
});

test("PDD checks a batch of known orders without decoding the full store per waybill", async (t) => {
  t.mock.method(Date, "now", () => NOW + 2_000);
  memory.clear();
  const orders = Array.from({ length: 30 }, (_, index) => ({
    waybill: `YT900000000${String(index).padStart(3, "0")}`, orderId: String(8_800_000 + index),
  }));
  const shipments = orders.map(({ waybill }, index) => {
    const row = shipment();
    return shipment({
      identity: { ...row.identity, id: `synthetic-order-${index}`, sourceId: waybill },
      timeline: { ...row.timeline, waybill, semantic: "TRANSIT", latestDetail: "运输中",
        tracks: row.timeline.tracks.map(track => ({ ...track, detail: "运输中" })) },
    });
  });
  const seeded = saveState({ ...emptyState(), shipments }, NOW);
  assert.equal(savePlatformLogin("pinduoduo", "", { kind: "web", cookies: [sessionCookie] }, "synthetic-account"), true);
  const parse = JSON.parse;
  const baseline = parse(String(memory.get("pipi_deliveries_state_v1"))).payload;
  let decodes = 0, networkCalls = 0;
  const originalController = globalThis.WebViewController, originalFetch = globalThis.fetch;
  Object.assign(globalThis, { WebViewController: class {
    async setCookie() { return true; }
    async addUserScript() { return "synthetic-script"; }
    async loadURL() { return true; }
    async evaluateJavaScript() { return orders; }
    dispose() {}
  } });
  registerProjectionViewportHost({ mount: async () => true, unmount: () => {} });
  globalThis.fetch = (async () => { networkCalls++; throw new Error("Unexpected request for known orders"); }) as typeof fetch;
  JSON.parse = (value, reviver) => {
    if (value === baseline) decodes++;
    return parse(value, reviver);
  };
  try {
    const result = await refreshPlatformParcels(() => {}, "observe", "pinduoduo");
    assert.equal(result.failed, 0);
    assert.equal(result.succeeded, 1);
    assert.equal(result.added, 0);
    assert.equal(networkCalls, 0);
    assert.ok(decodes <= 4, `a batch used ${decodes} full decodes for ${orders.length} existing waybills`);
    assert.equal(loadState().shipments.length, seeded.shipments.length);
  } finally {
    JSON.parse = parse;
    globalThis.fetch = originalFetch;
    globalThis.WebViewController = originalController;
    registerProjectionViewportHost(null);
  }
});

test("PDD reads station data for a parcel that becomes eligible during order capture", async (t) => {
  t.mock.method(Date, "now", () => NOW + 2_000);
  memory.clear();
  const original = saveState({ ...emptyState(), shipments: [shipment({
    timeline: { ...shipment().timeline, semantic: "TRANSIT" },
  })] }, NOW);
  savePlatformLogin("pinduoduo", "", { kind: "web", cookies: [sessionCookie] }, "synthetic-account");
  const originalFetch = globalThis.fetch;
  const originalController = globalThis.WebViewController;
  Object.assign(globalThis, { WebViewController: class {
    async setCookie() { return true; }
    async addUserScript() { return "synthetic-script"; }
    async loadURL() {
      saveState({ ...original, shipments: [shipment()] }, NOW + 1_000);
      return true;
    }
    async evaluateJavaScript() { return { state: "complete", orders: [], orderListRead: true }; }
    dispose() {}
  } });
  registerProjectionViewportHost({ mount: async () => true, unmount: () => {} });
  let stationRequests = 0;
  globalThis.fetch = (async (url: string) => {
    assert.equal(url, "https://api.pinduoduo.com/api/express_trackbox/station/package");
    stationRequests++;
    return new Response(JSON.stringify({ result: { combine_list: [{
      combine_track_list: [{ tracking_number: waybill, pick_code: "5112" }],
    }] } }));
  }) as typeof fetch;
  try {
    const result = await refreshPlatformParcels(() => {}, "observe", "pinduoduo");
    assert.equal(stationRequests, 1);
    assert.equal(loadState().shipments[0].pickup?.code, "5112");
    assert.equal(result.failed, 0);
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.WebViewController = originalController;
    registerProjectionViewportHost(null);
  }
});

function sampleCabinet(): CabinetParcel {
  return cabinetParcels({ cabinets: [{
    cabinetCode: "TEST-01", cabinetName: "测试丰巢柜", address: "测试路 1 号",
    boxes: [{ boxId: "TEST-02", location: "右侧", packages: [{ code: "9246", expressId: waybill, postId: "TEST-03" }] }],
  }] }, "13000000000")[0];
}

test("expired source rows retain the masked name and distinguish SMS verification from sign-in", () => {
  const expired = { state: "expired", generation: "synthetic", label: "****1234" } as const;
  assert.equal(platformAccountSubtitle(expired, "fengchao"), "****1234 · 请重新验证");
  assert.equal(platformAccountSubtitle(expired, "pinduoduo"), "****1234 · 请重新登录");
});

test("Fengchao expiry retains the login form phone and explicit logout removes it", () => {
  memory.clear();
  const mobile = "13000000000";
  assert.ok(savePlatformLogin("fengchao", "", {
    kind: "cabinet", token: "synthetic-session", flag: "", userAuth: "", mobile, clientIp: "",
  }, mobile));
  assert.ok(clearPlatformLogin("fengchao", accountStatus("fengchao").generation, true));
  const expired = readPlatformAccount("fengchao");
  assert.ok(expired.state === "expired");
  assert.equal(expired.fengchaoMobile, mobile);
  assert.equal(platformSession("fengchao"), null);
  assert.ok(clearPlatformLogin("fengchao", expired.generation));
  const cleared = readPlatformAccount("fengchao");
  assert.ok(cleared.state === "offline");
  assert.equal(cleared.fengchaoMobile, undefined);
});

function prepareCabinetOpening() {
  memory.clear();
  const seed = saveState({ ...emptyState(), shipments: [shipment()] }, NOW);
  const credentials = { kind: "cabinet", token: "fixture", flag: "", userAuth: "", mobile: "13000000000", clientIp: "" } as const;
  savePlatformLogin("fengchao", "", credentials, credentials.mobile);
  const session = platformSession("fengchao")!;
  const parcel = sampleCabinet();
  const committed = savePlatformParcelData({ observed: seed, owner: session.ownerKey, current: () => true,
    parcels: [], cabinets: [parcel] }, NOW + 1);
  assert.equal(committed.state.shipments[0].pickup?.code, "9246");
  notePlatformSync("fengchao", session.generation, NOW + 1, { cabinetLinks: committed.cabinetLinks });
  const [card] = activePickupCards(visibleShipments(committed.state), committed.state.pickupCodeRecords);
  return { card, session };
}

const feedback = JSON.parse(readFixture(new URL("./fixtures/express-feedback.v1.json", import.meta.url), "utf8"));

test("a combined sync keeps SMS verification separate from login recovery", () => {
  const expired = { platform: "fengchao", reason: "expired" } as const;
  assert.equal(platformRefreshMessage({ succeeded: 0, failed: 1, added: 0, issues: [expired] }),
    feedback.fengchaoSyncExpired);
  assert.equal(platformRefreshMessage({ succeeded: 1, failed: 1, added: 0, issues: [expired] }),
    "部分同步完成 · " + feedback.fengchaoSyncExpired);
  assert.equal(platformRefreshMessage({ succeeded: 1, failed: 2, added: 3, issues: [
    expired, { platform: "jingdong", reason: "expired" },
  ] }), "已新增 3 件快递 · 京东需重新登录 · " + feedback.fengchaoSyncExpired);
});

test("expired Fengchao sync and cabinet opening require different recovery", async (t) => {
  assert.equal(platformRefreshMessage({
    only: "fengchao", succeeded: 0, failed: 1, added: 0, issues: [{ platform: "fengchao", reason: "expired" }],
  }), feedback.fengchaoSyncExpired);
  t.mock.method(Date, "now", () => NOW + 2);
  const { card } = prepareCabinetOpening();
  const previousDialog = globalThis.Dialog;
  Object.assign(globalThis, { Dialog: { confirm: async () => true } });
  t.mock.method(globalThis, "fetch", async () => new Response('{"code":401}', { status: 401 }));
  try {
    assert.equal(await performPickupAction(card, true, () => {}), feedback.fengchaoCabinetExpired);
  } finally {
    Object.assign(globalThis, { Dialog: previousDialog });
  }
});

test("cabinet opening requires a live association after confirmation and submits one request", async (t) => {
  t.mock.method(Date, "now", () => NOW + 2);
  const { card, session } = prepareCabinetOpening();
  const readAccount = t.mock.method(Keychain, "get", Keychain.get);
  assert.deepEqual([...pickupCabinetActions([card, { ...card, code: "123456" }])], [card]);
  assert.equal(readAccount.mock.callCount(), 1, "pickup rendering reads one session for multiple cabinet cards");
  let calls = 0;
  let allow!: (selected: boolean) => void;
  Object.assign(globalThis, { Dialog: { confirm: () => new Promise((resolve) => { allow = resolve; }) } });
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, options: RequestInit) => {
    assert.equal(url, "https://consumer.fcbox.com/post/clientGet/openBox");
    assert.equal(options.method, "POST");
    calls++;
    return new Response('{"code":0,"success":true}');
  }) as typeof fetch;
  try {
    const first = performPickupAction(card, true, () => {});
    assert.match(await performPickupAction(card, true, () => {}), /正在请求开柜/);
    allow(false);
    assert.equal(await first, "");
    const confirmed = performPickupAction(card, true, () => {});
    allow(true);
    assert.match(await confirmed, /柜门已开启/);
    assert.equal(calls, 1);
    assert.equal(loadState().shipments[0].forcedCompletedAtMs, undefined);
    const stale = performPickupAction(card, true, () => {});
    clearPlatformLogin("fengchao", session.generation);
    allow(true);
    assert.match(await stale, /状态已变更/);
    assert.equal(calls, 1);
    assert.equal(pickupCabinetActions([card]).size, 0);
  } finally { globalThis.fetch = realFetch; }
});

test("Fengchao challenge uses a real PKCS#1 v1.5 encoded block with random nonzero padding", () => {
  const previousCrypto = globalThis.Crypto;
  const previousData = globalThis.Data;
  function makeData(buffer: Buffer) {
    return {
      toArrayBuffer: () => Uint8Array.from(buffer).buffer,
      toBase64String: () => buffer.toString("base64"),
    };
  }
  Object.assign(globalThis, {
    Data: { fromRawString: (text: string) => makeData(Buffer.from(text)),
      fromBase64String: (value: string) => makeData(Buffer.from(value, "base64")),
      fromUint8Array: (value: Uint8Array) => makeData(Buffer.from(value)),
    },
    Crypto: {
      md5: (value: string) => createHash("md5").update(value),
      generateSymmetricKey: (size: number) => makeData(randomBytes(size / 8)),
    },
  });
  try {
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 1024 });
    const spki = publicKey.export({ type: "spki", format: "der" }).toString("base64");
    const plain = "synthetic challenge message";
    const encrypted = Buffer.from(encryptFengchaoChallenge(plain, spki), "base64");
    const block = privateDecrypt({ key: privateKey, padding: constants.RSA_NO_PADDING }, encrypted);
    assert.deepEqual([...block.subarray(0, 2)], [0, 2]);
    const delimiter = block.indexOf(0, 2);
    assert.ok(delimiter >= 10);
    assert.equal(block.subarray(delimiter + 1).toString(), plain);
  } finally { Object.assign(globalThis, { Crypto: previousCrypto, Data: previousData }); }
});

test("6.2 #1: pre-upgrade untimed Cainiao station card is adopted in place with arrival time and completed when taken", () => {
  memory.clear();
  const owner = "synthetic-preupgrade-owner";
  const place = "示例旧版菜鸟驿站";
  const code = "6-1-8899";
  const arrival = NOW - 45_000;
  // Seed a pre-upgrade (09cf4eb2) untimed Cainiao card: deterministic cn-station:(owner, place, code) ID,
  // no `cainiaoStation` metadata, and no `stationArrivedAtMs`.
  const preUpgradeState = savePlatformParcelData({
    observed: saveState(emptyState(), NOW - 60_000),
    owner,
    parcels: [{ source: "cainiao", waybill: "", unnumbered: true, code, name: place, address: "示例路 9 号" }],
    current: () => true,
  }, NOW - 60_000).state;
  assert.equal(preUpgradeState.pickupCodeRecords?.length, 1);
  const legacyCard = preUpgradeState.pickupCodeRecords![0]!;
  assert.equal(legacyCard.kind === "pickup" && legacyCard.cainiaoStation, undefined);
  assert.equal(legacyCard.kind === "pickup" && legacyCard.stationArrivedAtMs, undefined);

  // Post-upgrade sync reports arrival time -> adopts `legacyCard.id` in place instead of creating a 2nd card.
  const upgraded = savePlatformParcelData({
    observed: preUpgradeState,
    owner,
    parcels: [{
      source: "cainiao",
      waybill: "",
      unnumbered: true,
      code,
      name: place,
      address: "示例路 9 号",
      stationArrivedAtMs: arrival,
    }],
    current: () => true,
  }, NOW).state;
  assert.equal(upgraded.pickupCodeRecords?.length, 1);
  assert.equal(upgraded.pickupCodeRecords?.[0]?.id, legacyCard.id);
  assert.equal(upgraded.pickupCodeRecords?.[0]?.kind === "pickup" && upgraded.pickupCodeRecords[0].stationArrivedAtMs, arrival);
  assert.equal(activePickupCards([], upgraded.pickupCodeRecords).length, 1);

  // Taken round completes that adopted legacy card -> 0 active cards remain.
  const taken = savePlatformParcelData({
    observed: upgraded,
    owner,
    parcels: [{
      source: "cainiao",
      waybill: "",
      unnumbered: true,
      code,
      name: place,
      address: "示例路 9 号",
      stationArrivedAtMs: arrival,
      taken: true,
      takenAtMs: NOW + 5_000,
    }],
    current: () => true,
  }, NOW + 5_000).state;
  assert.equal(taken.pickupCodeRecords?.length, 1);
  assert.equal(taken.pickupCodeRecords?.[0]?.id, legacyCard.id);
  assert.equal(taken.pickupCodeRecords?.[0]?.completedAtMs, NOW + 5_000);
  assert.equal(activePickupCards([], taken.pickupCodeRecords).length, 0);
});

test("d05e4007 review N6: a Cainiao taken time completes only the same-code duplicates captured by then", () => {
  memory.clear();
  const owner = "synthetic-taken-owner";
  const place = "示例取件驿站";
  const code = "5-2-1077";
  const arrival = NOW - 45_000;
  const station = { source: "cainiao" as const, waybill: "", unnumbered: true, code, name: place, address: "示例路 7 号",
    stationArrivedAtMs: arrival };
  const synced = savePlatformParcelData({
    observed: saveState(emptyState(), NOW - 60_000),
    owner,
    parcels: [station],
    current: () => true,
  }, NOW - 60_000).state;
  assert.equal(synced.pickupCodeRecords?.length, 1);
  const stationCard = synced.pickupCodeRecords![0]!;
  // Two hidden waybill-less Cainiao copies of the same station code (as a cloud card from another device):
  // one captured before the parcel was taken, one after it.
  const earlierCopy = { id: randomUUID(), kind: "pickup" as const, platform: "cainiao" as const, code,
    capturedAtMs: NOW - 30_000 };
  const laterCopy = { id: randomUUID(), kind: "pickup" as const, platform: "cainiao" as const, code,
    capturedAtMs: NOW + 10_000 };
  const copies = [stationCard, earlierCopy, laterCopy];
  const withCopies = saveState({ ...synced, pickupCodeRecords: copies }, NOW + 10_000, { pickupCodeRecords: copies });
  assert.equal(withCopies.pickupCodeRecords?.length, 3);
  const takenAtMs = NOW + 5_000;
  const taken = savePlatformParcelData({
    observed: withCopies,
    owner,
    parcels: [{ ...station, taken: true, takenAtMs }],
    current: () => true,
  }, NOW + 20_000).state;
  const byId = new Map((taken.pickupCodeRecords ?? []).map(record => [record.id, record]));
  assert.equal(byId.get(stationCard.id)?.completedAtMs, takenAtMs);
  assert.equal(byId.get(earlierCopy.id)?.completedAtMs, takenAtMs, "a copy captured before the taken time completes with it");
  assert.equal(byId.get(laterCopy.id)?.completedAtMs, undefined,
    "a copy captured after the taken time is not completed before its own capture");
  for (const record of byId.values()) {
    if (record.completedAtMs) assert.ok(record.completedAtMs >= record.capturedAtMs, `${record.id} completes after capture`);
  }
});

test("6.1 #9 (Q3): single-platform manual sync uses Pipi specific toasts while multi-platform sync keeps combined summary", () => {
  assert.equal(
    platformRefreshMessage({ only: "cainiao", succeeded: 1, failed: 0, added: 0, issues: [] }),
    "菜鸟取件信息已同步",
  );
  assert.equal(
    platformRefreshMessage({
      only: "cainiao",
      succeeded: 1,
      failed: 1,
      added: 0,
      issues: [{ platform: "cainiao", reason: "partial" }],
    }),
    "菜鸟部分收件信息未同步，请稍后重试",
  );
  assert.equal(
    platformRefreshMessage({ only: "jingdong", succeeded: 1, failed: 0, added: 0, issues: [] }),
    "京东同步完成",
  );
  assert.equal(
    platformRefreshMessage({
      only: "jingdong",
      succeeded: 1,
      failed: 1,
      added: 0,
      issues: [{ platform: "jingdong", reason: "partial" }],
    }),
    "京东部分物流信息未同步，请稍后重试",
  );
  assert.equal(
    platformRefreshMessage({ only: "fengchao", succeeded: 1, failed: 0, added: 0, issues: [] }),
    "丰巢待取件已同步",
  );
  assert.equal(
    platformRefreshMessage({
      only: "pinduoduo",
      succeeded: 1,
      failed: 1,
      added: 2,
      issues: [{ platform: "pinduoduo", reason: "partial" }],
    }),
    "同步未完成，已新增 2 件快递",
  );
  // Multi-platform combined sync (`only` omitted) preserves combined summary clauses.
  assert.equal(
    platformRefreshMessage({
      succeeded: 1,
      failed: 2,
      added: 0,
      issues: [
        { platform: "jingdong", reason: "expired" },
        { platform: "pinduoduo", reason: "partial" },
      ],
    }),
    "部分同步完成 · 京东需重新登录 · 拼多多同步未完成，请稍后重试",
  );
});

test("6.2 #2, #6 & #8: JD discovery persists 60m waybill cooldown, skips duplicate waybill rows, obeys 10m order cooldown, and marks mismatched split orders checked", async (t) => {
  memory.clear();
  resetJdEstimateCooldownsForTests();
  let clock = NOW;
  t.mock.method(Date, "now", () => clock);

  const jdCookie = {
    name: "pt_key",
    value: "synthetic-jd-cooldown-key",
    domain: ".jd.com",
    path: "/",
    isSecure: true,
    isHTTPOnly: true,
    isSessionOnly: false,
  };
  savePlatformLogin("jingdong", "", { kind: "web", cookies: [jdCookie] }, "synthetic-jd-user", "示例京东用户");
  const session = platformSession("jingdong")!;
  // Mark periodic discovery recently synced so `mode = "pull"` only opens JD if `jdNeedsFields` is true!
  notePlatformSync("jingdong", session.generation, clock);

  const makeJdShipment = (id: string, wb: string, orderId?: string): Shipment => ({
    ...shipment(),
    identity: {
      ...shipment().identity,
      id,
      sourceProvider: "jingdong",
      sourceOwner: "jd",
      sourceId: wb,
      manuallyAdded: false,
      ...(orderId ? { orderId } : {}),
    },
    timeline: {
      ...shipment().timeline,
      waybill: wb,
      courierCode: "JD",
      companyName: "京东快递",
      semantic: "TRANSIT",
      latestDetail: "快件运输中",
      tracks: [{ time: "2026-09-08 12:00", detail: "快件运输中" }],
    },
  });

  const detailReads: string[] = [];
  let orderListLoads = 0;
  let ordersOnPage: Array<{ orderId: string; title: string; state: string }> = [];
  let detailWaybillByOrder: Record<string, string> = {};

  const originalWebView = globalThis.WebViewController;
  Object.assign(globalThis, {
    WebViewController: class {
      currentUrl = "";
      async setCookie() { return true; }
      async getAllCookies() { return [jdCookie]; }
      async addUserScript() { return "ok"; }
      async loadURL(url: string) {
        this.currentUrl = url;
        if (url.includes("orderlist_jdm")) orderListLoads++;
        if (url.includes("deal_wuliu")) detailReads.push(new URL(url).searchParams.get("dealId") ?? "");
        return true;
      }
      async evaluateJavaScript(script: string) {
        if (script.includes("__pipiDeliveriesPreviousJDPage = true")) return true;
        if (this.currentUrl.includes("orderlist_jdm")) {
          return { state: "complete", orders: ordersOnPage };
        }
        if (this.currentUrl.includes("deal_wuliu")) {
          const oid = new URL(this.currentUrl).searchParams.get("dealId") ?? "";
          return {
            state: "ok",
            waybill: detailWaybillByOrder[oid] ?? "",
            title: "测试京东商品",
            forecast: "",
          };
        }
        return {};
      }
      dispose() {}
    },
  });
  registerProjectionViewportHost({ mount: async () => true, unmount: () => {} });

  try {
    // (a) 6.2 #8: Duplicate waybill across two rows skips discovery altogether so order is never misassigned.
    ordersOnPage = [{ orderId: "990000000101", title: "候选订单一", state: "运输中" }];
    detailWaybillByOrder = { "990000000101": "JD0000000099101" };
    const dupA = makeJdShipment("jd-dup-a", "JD0000000099101");
    const dupB = makeJdShipment("jd-dup-b", "JD0000000099101");
    const dupRes = await fetchJdParcels(session, [dupA, dupB], () => {});
    assert.deepEqual(detailReads, [], "duplicate waybill across rows must not run order discovery");
    assert.equal(dupRes.parcels.length, 0);

    // (b) 6.2 #2: Unmatched waybill bought on another JD account settles a persisted 60m waybill cooldown after
    //     checking all candidate cards; a 2nd pull (even after clearing in-memory cooldowns to simulate restart)
    //     does NOT open the JD order list WebView at all!
    detailReads.length = 0;
    orderListLoads = 0;
    const otherAccountRow = makeJdShipment("jd-other-acct", "JD0000000099202");
    saveState({ ...emptyState(), shipments: [otherAccountRow] }, clock);
    ordersOnPage = [{ orderId: "990000000202", title: "本账号其他订单", state: "运输中" }];
    detailWaybillByOrder = { "990000000202": "JD0000000099888" };

    const pull1 = await refreshPlatformParcels(() => {}, "pull", "jingdong");
    assert.equal(pull1.succeeded, 1);
    assert.equal(orderListLoads, 1);
    assert.deepEqual(detailReads, ["990000000202"]);
    assert.equal(isJdWaybillDiscoveryCoolingDown("JD0000000099202", session.generation, clock + 1_000), true);

    // Simulate script restart by clearing only in-memory order map while keeping shared Storage (`memory`)!
    const savedDiscoveryJson = memory.get("pipi.deliveries.jd.discovery.v1");
    assert.ok(savedDiscoveryJson, "waybill cooldown and checked orders are persisted in shared Storage");
    resetJdEstimateCooldownsForTests();
    memory.set("pipi.deliveries.jd.discovery.v1", savedDiscoveryJson);

    clock += 5 * 60_000;
    detailReads.length = 0;
    orderListLoads = 0;
    const pull2 = await refreshPlatformParcels(() => {}, "pull", "jingdong");
    assert.equal(pull2.succeeded, 0, "persisted 60m waybill discovery cooldown skips opening JD order list on pull");
    assert.equal(orderListLoads, 0);
    assert.deepEqual(detailReads, []);

    // (c) 6.2 #8: 10-minute per-order cooldown prevents re-reading an order whose detail had empty waybill within 10m.
    resetJdEstimateCooldownsForTests();
    clock += 65 * 60_000;
    ordersOnPage = [{ orderId: "990000000303", title: "无单号订单", state: "运输中" }];
    detailWaybillByOrder = { "990000000303": "" };
    detailReads.length = 0;
    await fetchJdParcels(session, [otherAccountRow], () => {});
    assert.deepEqual(detailReads, ["990000000303"]);
    assert.equal(isJdOrderEstimateCoolingDown("990000000303", session.generation, clock + 60_000), true);
    detailReads.length = 0;
    clock += 2 * 60_000;
    await fetchJdParcels(session, [otherAccountRow], () => {});
    assert.deepEqual(detailReads, [], "10-minute per-order cooldown blocks re-reading the same order within 10m");

    // (d) 6.2 #6: Associated split-shipment order whose detail confirms a different waybill is marked checked
    //     and does NOT report perpetual partial failure (`京东部分物流信息未同步`).
    resetJdEstimateCooldownsForTests();
    clock += 15 * 60_000;
    const splitRow = makeJdShipment("jd-split", "JD0000000099404", "990000000404");
    saveState({ ...emptyState(), shipments: [splitRow] }, clock);
    ordersOnPage = [{ orderId: "990000000404", title: "", state: "运输中" }];
    detailWaybillByOrder = { "990000000404": "JD0000000099405" };
    detailReads.length = 0;
    const manualSplit1 = await refreshPlatformParcels(() => {}, "manual", "jingdong");
    assert.equal(manualSplit1.failed, 0, "confirmed mismatched associated order must not report partial failure");
    assert.equal(platformRefreshMessage(manualSplit1), "京东同步完成");
    assert.deepEqual(detailReads, ["990000000404"]);

    detailReads.length = 0;
    const manualSplit2 = await refreshPlatformParcels(() => {}, "manual", "jingdong");
    assert.equal(manualSplit2.failed, 0);
    assert.deepEqual(detailReads, [], "confirmed mismatched associated order is remembered and not re-opened on manual retry");
  } finally {
    resetJdEstimateCooldownsForTests();
    clearPlatformLogin("jingdong", session.generation);
    globalThis.WebViewController = originalWebView;
    registerProjectionViewportHost(null);
  }
});

test("background platform refresh uses all four accounts without mounting a viewport", async t => {
  const { refreshAllShipments } = await import("../services/sync");
  const { setProjectionSceneActive } = await import("../services/projection-viewport");
  const afternoon = new Date(2026, 8, 8, 14).getTime();
  let clock = afternoon;
  t.mock.method(Date, "now", () => clock);
  t.mock.method(UUID, "string", randomUUID);
  memory.clear();
  saveState({ ...emptyState(), shipments: [shipment(), platformShipment(afternoon), platformShipment(afternoon, "cainiao", "YT000000008147")] }, NOW);
  const cabinet = { kind: "cabinet", token: "fixture", flag: "", userAuth: "", mobile: "13000000000", clientIp: "" } as const;
  savePlatformLogin("fengchao", "", cabinet, cabinet.mobile);
  savePlatformLogin("cainiao", "", { kind: "web", cookies: [
    { ...sessionCookie, name: "cookie2", domain: ".taobao.com" },
  ] }, "fixture-cn", "Fixture");
  savePlatformLogin("pinduoduo", "", { kind: "web", cookies: [sessionCookie] }, "fixture-pdd");
  savePlatformLogin("jingdong", "", { kind: "web", cookies: [
    { ...sessionCookie, name: "pt_key", domain: ".jd.com" },
  ] }, "fixture-jd", "Fixture");
  const original = { WebViewController: globalThis.WebViewController, Crypto: globalThis.Crypto, fetch: globalThis.fetch };
  const requests: string[] = [];
  let mounts = 0, disposed = 0;
  setProjectionSceneActive(false);
  registerProjectionViewportHost({ mount: async () => { mounts++; return false; }, unmount() {} });
  Object.assign(globalThis, {
    Crypto: { ...original.Crypto, md5: (v: string) => ({ toHexString: () => createHash("md5").update(v).digest("hex") }) },
    WebViewController: class {
      cookies: Cookie[] = [];
      address = "";
      constructor(options: WebViewControllerOptions) {
        if (!options.ephemeral || options.settings?.inactiveSchedulingPolicy !== "none") requests.push("invalid controller");
      }
      async setCookie(cookie: Cookie) { this.cookies.push(cookie); }
      async getAllCookies() { return this.cookies; }
      async addUserScript() { return "script"; }
      async loadURL(address: string) {
        this.address = address;
        requests.push(new URL(address).hostname);
        return true;
      }
      async evaluateJavaScript() { return { orders: [], orderListRead: true, state: "ok", waybill: "YT000000000813" }; }
      dispose() { disposed++; }
    },
    fetch: async (url: string) => {
      const { pathname, searchParams } = new URL(url);
      const api = searchParams.get("api");
      if (api) {
        requests.push(api.split(".").at(-1)!);
        return Response.json({ ret: ["SUCCESS"], data: { orderBriefList: [], packages: [] } });
      }
      if (pathname.includes("queryWaitPick")) {
        requests.push("cabinet");
        return Response.json({ code: "0", data: { cabinets: [] } });
      }
      if (pathname.includes("station/package")) {
        requests.push("station");
        return Response.json({ result: { combine_list: [{
          company_name: "Synthetic station", combine_track_list: [{ tracking_number: waybill, pick_code: "5112" }],
        }] } });
      }
      return Response.json({}, { status: 503 });
    },
  });
  try {
    const run = () => refreshAllShipments("interface5", { backgroundHostSafe: true, widgetTimeline: true, budgetMs: 7000 });
    const result = await run();
    assert.ok(requests.includes("trade.m.jd.com"), JSON.stringify(requests));
    assert.ok(requests.includes("mobile.yangkeduo.com"));
    assert.ok(requests.includes("queryPdsPackageDataList"));
    assert.ok(requests.includes("queryUncompletedOrder"));
    assert.ok(requests.includes("cabinet"));
    assert.ok(requests.includes("station"));
    assert.ok(requests.indexOf("station") < requests.indexOf("mobile.yangkeduo.com"), "station pickup precedes the slower order page");
    assert.equal(mounts, 0);
    assert.equal(disposed, 2);
    assert.equal(result.state.shipments[0].pickup?.code, "5112");
    assert.equal(loadState().shipments[0].pickup?.code, "5112");
    for (const platform of ["cainiao", "jingdong", "pinduoduo", "fengchao"] as const) {
      assert.equal(accountStatus(platform).syncedAtMs, clock, platform);
    }
    requests.length = 0;
    clock += 60_000;
    await run();
    assert.deepEqual(requests, [], "no duplicate lookup for an unchanged ticket");
    clock = afternoon + 10 * 3600_000;
    await run();
    assert.deepEqual(requests, [], "periodic refresh stays quiet overnight");
    clock = afternoon + 17 * 3600_000;
    await refreshAllShipments("interface5", { backgroundHostSafe: true, budgetMs: 120000 });
    assert.ok(requests.includes("trade.m.jd.com") && requests.includes("mobile.yangkeduo.com"));
    assert.ok(requests.includes("cabinet") && requests.includes("queryPdsPackageDataList"));
  } finally {
    setProjectionSceneActive(true);
    registerProjectionViewportHost(null);
    Object.assign(globalThis, original);
    memory.clear();
  }
});

test("background platform failures back off across refreshes and leave the foreground eligible", async t => {
  const { refreshAllShipments } = await import("../services/sync");
  const { setProjectionSceneActive } = await import("../services/projection-viewport");
  let clock = new Date(2026, 8, 8, 8).getTime();
  t.mock.method(Date, "now", () => clock);
  t.mock.method(UUID, "string", randomUUID);
  memory.clear();
  saveState({ ...emptyState(), shipments: [platformShipment(clock)] }, clock);
  savePlatformLogin("jingdong", "", { kind: "web", cookies: [
    { ...sessionCookie, name: "pt_key", domain: ".jd.com" },
  ] }, "fixture-jd", "Fixture");
  const prior = globalThis.WebViewController;
  let attempts = 0, foreground = false;
  setProjectionSceneActive(false);
  Object.assign(globalThis, { WebViewController: class {
    cookies: Cookie[] = [];
    constructor() { attempts++; if (!foreground) throw new Error("offscreen unavailable"); }
    async setCookie(cookie: Cookie) { this.cookies.push(cookie); }
    async getAllCookies() { return this.cookies; }
    async loadURL() { return true; }
    async evaluateJavaScript() { return { orders: [] }; }
    dispose() {}
  } });
  const run = () => refreshAllShipments("interface5", { backgroundHostSafe: true, budgetMs: 120000 });
  try {
    await run();
    assert.equal(attempts, 1);
    assert.equal(accountStatus("jingdong").syncedAtMs, undefined);
    clock += 60_000;
    await run();
    assert.equal(attempts, 1);
    clock += 4 * 3600_000;
    await run();
    assert.equal(attempts, 2);
    clock += 4 * 3600_000;
    await run();
    assert.equal(attempts, 2, "two failed periodic rounds back off for eight hours");
    setProjectionSceneActive(true);
    foreground = true;
    registerProjectionViewportHost({ mount: async () => true, unmount() {} });
    const recovery = await refreshPlatformParcels(() => {}, "observe", "jingdong");
    assert.equal(recovery.succeeded, 1);
    assert.equal(accountStatus("jingdong").syncedAtMs, clock);
  } finally {
    setProjectionSceneActive(true);
    registerProjectionViewportHost(null);
    globalThis.WebViewController = prior;
    memory.clear();
  }
});

test("background platform cancellation closes the browser and refuses a late result after an account change", async t => {
  const { refreshBackgroundPlatformParcels } = await import("../services/platform-parcel-sync");
  const { setProjectionSceneActive } = await import("../services/projection-viewport");
  const clock = new Date(2026, 8, 8, 12).getTime();
  t.mock.method(Date, "now", () => clock);
  t.mock.method(UUID, "string", randomUUID);
  memory.clear();
  saveState(emptyState(), clock);
  const creds = { kind: "web", cookies: [sessionCookie] } as const;
  savePlatformLogin("pinduoduo", "", creds, "fixture-first");
  const prior = globalThis.WebViewController;
  let disposed = 0, published = 0;
  const controller = new AbortController();
  setProjectionSceneActive(false);
  Object.assign(globalThis, { WebViewController: class {
    async setCookie() {}
    async addUserScript() { return "script"; }
    async loadURL() { return true; }
    async evaluateJavaScript() {
      controller.abort();
      return { orders: [], orderListRead: true };
    }
    dispose() { disposed++; }
  } });
  try {
    const run = () => refreshBackgroundPlatformParcels(() => published++, clock + 5000, controller.signal, () => true);
    await assert.rejects(run());
    const previous = accountStatus("pinduoduo").generation;
    assert.equal(savePlatformLogin("pinduoduo", previous, creds, "fixture-second"), true);
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(disposed, 1);
    assert.equal(accountStatus("pinduoduo").syncedAtMs, undefined);
    assert.equal(published, 0);
    await run();
    assert.equal(disposed, 1, "a cancelled lease cannot launch another browser");
  } finally {
    setProjectionSceneActive(true);
    globalThis.WebViewController = prior;
    memory.clear();
  }
});

test("background platform pages save only matched JD and PDD fields with the scene inactive", async t => {
  const { refreshAllShipments } = await import("../services/sync");
  const { setProjectionSceneActive } = await import("../services/projection-viewport");
  const clock = new Date(2026, 8, 8, 14).getTime();
  t.mock.method(Date, "now", () => clock);
  t.mock.method(UUID, "string", randomUUID);
  memory.clear();
  resetJdEstimateCooldownsForTests();
  const base = shipment();
  const jd = { ...base, identity: { ...base.identity, manuallyAdded: false, sourceProvider: "jingdong" },
    timeline: { ...base.timeline, semantic: "TRANSIT" as const, latestDetail: "In transit" } };
  const second = "YT000000008126";
  const pdd = { ...base, identity: { ...base.identity, id: "synthetic-pdd", sourceId: second },
    timeline: { ...base.timeline, waybill: second, semantic: "TRANSIT" as const, latestDetail: "In transit" } };
  saveState({ ...emptyState(), shipments: [jd, pdd] }, clock);
  savePlatformLogin("pinduoduo", "", { kind: "web", cookies: [sessionCookie] }, "synthetic-pdd");
  const cookies = [{ ...sessionCookie, name: "pt_key", domain: ".jd.com" }];
  savePlatformLogin("jingdong", "", { kind: "web", cookies }, "fixture-jd", "Fixture");
  const original = { WebViewController: globalThis.WebViewController, fetch: globalThis.fetch };
  setProjectionSceneActive(false);
  Object.assign(globalThis, {
    fetch: async () => Response.json({}, { status: 503 }),
    WebViewController: class {
      page = "";
      async setCookie() {}
      async getAllCookies() { return cookies; }
      async addUserScript() { return "fixture"; }
      async loadURL(url: string) { this.page = url; return true; }
      async evaluateJavaScript() {
        if (this.page.includes("yangkeduo")) return { orderListRead: true, orders: [
          { orderId: "88000008222", waybill: second, title: "Synthetic PDD", shippedAt: String(clock - 60_000) },
        ] };
        if (this.page.includes("deal_wuliu")) return { state: "ok", waybill, forecast: "预计明天送达" };
        return { orders: [{ orderId: order, title: "Synthetic JD", state: "已完成" }] };
      }
      dispose() {}
    },
  });
  try {
    const { state } = await refreshAllShipments("interface5", { backgroundHostSafe: true, budgetMs: 120000 });
    const find = (id: string) => state.shipments.find(row => row.identity.sourceId === id)!;
    assert.equal(find(waybill).platformFields?.title?.text, "Synthetic JD");
    assert.equal(capturedJdOrder(find(waybill), accountStatus("jingdong").generation), order);
    assert.equal(find(second).platformFields?.title?.text, "Synthetic PDD");
    assert.equal(state.shipments.length, 2);
  } finally {
    setProjectionSceneActive(true);
    Object.assign(globalThis, original);
    memory.clear();
  }
});

test("background platform discovery keeps both PDD parcels but shows only the one with scans", async t => {
  const { refreshAllShipments } = await import("../services/sync");
  const { seedRecognizedCarriers } = await import("./carrier-recognition-seed");
  const { setProjectionSceneActive } = await import("../services/projection-viewport");
  const clock = new Date(2026, 8, 8, 14).getTime();
  t.mock.method(Date, "now", () => clock);
  t.mock.method(UUID, "string", randomUUID);
  memory.clear();
  saveState(emptyState(), clock);
  const pending = "YT000000008127";
  seedRecognizedCarriers({ [pending]: "YTO", [waybill]: "YTO" }, clock);
  savePlatformLogin("pinduoduo", "", { kind: "web", cookies: [sessionCookie] }, "synthetic-pdd");
  const original = { WebViewController: globalThis.WebViewController, fetch: globalThis.fetch };
  const paid: string[] = [];
  setProjectionSceneActive(false);
  Object.assign(globalThis, {
    fetch: async (address: string) => {
      const route = new URL(address).pathname;
      if (/classify|fallback/.test(route)) paid.push(route);
      return Response.json({}, { status: 503 });
    },
    WebViewController: class {
      async setCookie() {}
      async addUserScript() { return "fixture"; }
      async loadURL() { return true; }
      async evaluateJavaScript() {
        const shippedAt = String(clock - 3_600_000);
        return { orderListRead: true, orders: [
          { orderId: "88000008221", waybill: pending, shippedAt },
          { orderId: "88000008222", waybill, shippedAt, traces: [
            { time: "2026-09-07 11:00:00", info: "快件已到达转运中心" },
            { time: "2026-09-07 10:00:00", info: "快件已揽收" },
          ] },
        ] };
      }
      dispose() {}
    },
  });
  try {
    const { state } = await refreshAllShipments("interface5", { backgroundHostSafe: true, budgetMs: 120000 });
    assert.deepEqual(paid, []);
    assert.deepEqual([state.shipments.length, ...visibleShipments(state).map(row => row.identity.sourceId)], [2, waybill]);
    const rows = loadState().shipments.map(row => [row.identity.sourceId, row.pddImport?.orderId, row.timeline.tracks.length]);
    assert.deepEqual(rows.sort(), [[pending, "88000008221", 0], [waybill, "88000008222", 2]].sort());
    assert.equal(state.shipments.find(row => row.identity.sourceId === pending)?.timeline.semantic, "SHIPPED");
    assert.equal(platformSession("pinduoduo")?.lastDiscoveryAtMs, clock);
  } finally {
    setProjectionSceneActive(true);
    Object.assign(globalThis, original);
    memory.clear();
  }
});

test("background platform timeouts leave widget finalization and the current login intact", async t => {
  const { refreshAllShipments } = await import("../services/sync");
  let clock = new Date(2026, 8, 8, 14).getTime();
  t.mock.method(Date, "now", () => clock);
  t.mock.method(UUID, "string", randomUUID);
  memory.clear();
  saveState(emptyState(), clock);
  savePlatformLogin("pinduoduo", "", { kind: "web", cookies: [sessionCookie] }, "synthetic-timeout");
  const prior = globalThis.WebViewController;
  let disposed = 0;
  Object.assign(globalThis, { WebViewController: class {
    async setCookie() {}
    async addUserScript() { return "fixture"; }
    async loadURL() { return true; }
    async evaluateJavaScript() {
      clock += 4501;
      return { state: "expired" };
    }
    dispose() { disposed++; }
  } });
  try {
    const result = await refreshAllShipments("interface5", { backgroundHostSafe: true, widgetTimeline: true, budgetMs: 7000 });
    assert.deepEqual(result.state.shipments, []);
    assert.equal(disposed, 1);
    assert.equal(accountStatus("pinduoduo").state, "active");
    assert.equal(accountStatus("pinduoduo").syncedAtMs, undefined);
  } finally {
    globalThis.WebViewController = prior;
    memory.clear();
  }
});

test("a stalled JD order page releases the shared browser for PDD and backs off across rounds", async t => {
  const { refreshBackgroundPlatformParcels } = await import("../services/platform-parcel-sync");
  const { setProjectionSceneActive } = await import("../services/projection-viewport");
  let now = new Date(2026, 8, 8, 14).getTime();
  t.mock.method(Date, "now", () => now);
  t.mock.method(UUID, "string", randomUUID);
  memory.clear();
  saveState({ ...emptyState(), shipments: [platformShipment(now)] }, now);
  savePlatformLogin("jingdong", "", { kind: "web", cookies: [
    { ...sessionCookie, name: "pt_key", domain: ".jd.com" },
  ] }, "fixture-jd", "Fixture");
  savePlatformLogin("pinduoduo", "", { kind: "web", cookies: [sessionCookie] }, "fixture-pdd");
  const original = globalThis.WebViewController;
  const seen: string[] = [];
  let disposed = 0;
  setProjectionSceneActive(false);
  Object.assign(globalThis, { WebViewController: class {
    cookies: Cookie[] = [];
    jd = false;
    async setCookie(c: Cookie) { this.cookies.push(c); }
    async getAllCookies() { return this.cookies; }
    async addUserScript() { return "script"; }
    async loadURL(url: string) {
      this.jd = new URL(url).hostname.endsWith(".jd.com");
      seen.push(this.jd ? "jd" : "pdd");
      return true;
    }
    async evaluateJavaScript() {
      if (this.jd) return new Promise(() => {});
      return { orders: [], orderListRead: true };
    }
    dispose() { disposed++; }
  } });
  const run = () => refreshBackgroundPlatformParcels(() => {}, now + 800, new AbortController().signal, () => true);
  try {
    const first = await run();
    assert.deepEqual(seen, ["jd", "pdd"]);
    assert.equal(first?.failed, 1);
    assert.equal(first?.succeeded, 1);
    assert.equal(disposed, 2);
    assert.equal(accountStatus("jingdong").syncedAtMs, undefined);
    assert.equal(platformSession("pinduoduo")?.lastDiscoveryAtMs, now);
    now += 60_000;
    await run();
    assert.deepEqual(seen, ["jd", "pdd"]);
  } finally {
    globalThis.WebViewController = original;
    setProjectionSceneActive(true);
    memory.clear();
  }
});

for (const complete of [false, true]) {
  test(`Shortcut reports a PDD-only import and retries only missing fields (complete=${complete})`, async t => {
    const { seedRecognizedCarriers } = await import("./carrier-recognition-seed");
    const { refreshAllShipments } = await import("../services/sync");
    const { refreshIntentMessage } = await import("../services/refresh-result");
    const { backgroundRefreshOptions } = await import("../services/background-refresh");
    const { refreshBackgroundPlatformParcels } = await import("../services/platform-parcel-sync");
    let now = new Date(2026, 8, 8, 14).getTime();
    const shippedAt = String(now - 3_600_000);
    t.mock.method(Date, "now", () => now);
    t.mock.method(UUID, "string", randomUUID);
    memory.clear();
    saveState(emptyState(), now);
    seedRecognizedCarriers({ [waybill]: "YTO" }, now);
    savePlatformLogin("pinduoduo", "", { kind: "web", cookies: [sessionCookie] }, "fixture-pdd");
    const saved = { WebViewController: globalThis.WebViewController, fetch: globalThis.fetch };
    let loads = 0;
    Object.assign(globalThis, {
      fetch: async () => Response.json({}, { status: 503 }),
      WebViewController: class {
        async setCookie() {}
        async addUserScript() { return "fixture"; }
        async loadURL() { loads++; return true; }
        async evaluateJavaScript() {
          return { orderListRead: true, orders: [{
            orderId: order, waybill, shippedAt, ...(complete ? { title: "Synthetic parcel", forecast: "预计明天送达" } : {}),
            traces: [{ time: "2026-09-07 11:00:00", info: "快件已到达转运中心" },
              { time: "2026-09-07 10:00:00", info: "快件已揽收" }],
          }] };
        }
        dispose() {}
      },
    });
    try {
      const summary = await refreshAllShipments(undefined, backgroundRefreshOptions());
      assert.equal(summary.state.shipments.length, 1);
      assert.equal(refreshIntentMessage(summary), platformRefreshMessage({ added: 1, failed: 0, succeeded: 1, issues: [] }));
      assert.equal(loads, 1);
      now += 60_000;
      await refreshBackgroundPlatformParcels(() => {}, now + 5000, new AbortController().signal, () => true);
      assert.equal(loads, complete ? 1 : 2);
    } finally {
      Object.assign(globalThis, saved);
      memory.clear();
    }
  });
}

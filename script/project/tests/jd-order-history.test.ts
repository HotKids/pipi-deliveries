import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { runInNewContext } from "node:vm";
import { readDiagnostics, setDiagnosticsEnabled } from "../services/logger";
import { memory } from "./state-storage-mock";
import type { Shipment, TrackNode } from "../models";
import { savePlatformLogin, platformSession } from "../services/platform-accounts";
import { isProviderErrorDetail, parseProviderTime } from "../services/status";
import { selectShipmentDetailPresentation, shipmentDetailIncompleteReason } from "../services/shipment-policy";
import { checkJdOrderRoute, jdOrderScope, refreshJdOrderHistory, parseJdOrderMessages, richerOrderTracks } from "../services/jd-order-history";

const order = "3300000000009989";
const now = Date.UTC(2026, 0, 1, 8, 32, 39);
const headline: TrackNode = { timeMs: now, timeText: "2026-01-01 16:32:39", detail: "Delivery complete", statusCode: "", raw: {} };
const shipment: Shipment = {
  identity: { id: "synthetic-jd-order", bindingSource: "interface5", sourceOwner: "interface5:order",
    sourceId: order, orderId: order, accountOrder: true, sourceProvider: "JingDong", manuallyAdded: false,
    courierCode: "JDKD", companyName: "Synthetic JD", phoneTail: "", createdAtMs: now - 86400000 },
  timeline: { provider: "v5_list", waybill: order, courierCode: "JDKD", companyName: "Synthetic JD", semantic: "COMPLETED",
    statusEventAtMs: now, latestTimeText: headline.timeText, latestDetail: headline.detail, tracks: [headline], successAtMs: now },
  updatedAtMs: now,
};
const base = selectShipmentDetailPresentation(shipment);
const scope = jdOrderScope(shipment, base.tracks);
assert.ok(scope);
assert.ok(jdOrderScope(shipment, []));
for (const change of [{ manuallyAdded: true }, { sender: true }, { accountOrder: false }, { sourceProvider: "other" },
  { projectedWaybill: "JD00000000009989" }, { sourceId: order + "1" }, { orderId: "invalid" }]) {
  assert.equal(jdOrderScope({ ...shipment, identity: { ...shipment.identity, ...change } }, []), "");
}
assert.equal(jdOrderScope({ ...shipment, timeline: { ...shipment.timeline, semantic: "CANCELLED" } }, []), "");
assert.equal(jdOrderScope(shipment, [headline, { ...headline, detail: "Second" }]), scope);
const local = Array.from({ length: 5 }, (_, index) => ({
  ...headline, timeMs: now - index * 60_000, timeText: "2026-01-01 16:" + (32 - index) + ":39",
  detail: index ? "Local event " + index : headline.detail,
}));
const partial: Shipment = { ...shipment, timeline: { ...shipment.timeline, structuredStatus: true, tracks: local } };
const complete: Shipment = { ...partial, timeline: { ...partial.timeline, tracks: local.map((track, index) =>
  index === local.length - 1 ? { ...track, detail: "您的快件已揽收" } : track) } };
assert.notEqual(jdOrderScope({ ...shipment, waybillReuseAtMs: now }, []), scope);
const messages = [
  { crateTime: "今天 12:30", message: "收货地址：Synthetic home" }, { crateTime: "昨天 22:30", trackNodeState: "Transit" },
  { crateTime: now / 1000, message: "Delivered" }, { crateTime: now, message: "Delivered" },
  { crateTime: "12月30日 8:00", message: "Submitted" }, { crateTime: "2025-02-30 10:00", message: "Bad date" },
  { crateTime: "2026/1/1 10:06:00", message: "Out for delivery" }, { message: "No time" },
  { crateTime: "今天 16:32", message: "暂无物流信息" },
  { crateTime: "今天 16:32", message: "快递状态已更新，点击查看>>" },
];
const data = { orderId: order, details: { orderMessageList: messages } };
const payload = { code: "0", data };
const tracks = parseJdOrderMessages(payload, order, now);
assert.deepEqual(tracks.map(t => t.detail), ["Delivered", "Out for delivery", "Transit", "Submitted"]);
assert.equal(tracks[3].timeMs, parseProviderTime("2025-12-30 08:00:00"));
assert.equal(tracks[2].timeText, "2025-12-31 22:30:00");
assert.deepEqual(parseJdOrderMessages(data.details, order, now), tracks);
for (const change of [{ orderId: order + "1" }, { packages: [{}, {}] }, { other: data.details }]) {
  assert.deepEqual(parseJdOrderMessages({ ...data, ...change }, order, now), []);
}
assert.equal(richerOrderTracks(base.tracks, tracks), tracks);
assert.equal(richerOrderTracks(base.tracks, tracks.slice(1)), base.tracks);
assert.equal(richerOrderTracks(tracks, tracks.slice(1)), tracks);
const credentials = { kind: "web" as const, cookies: ["pt_key", "pt_pin", "unrelated"].map((name, i) => ({
  name, value: "synthetic-" + i, domain: i === 2 ? ".unrelated.invalid" : ".jd.com", path: "/",
  isSecure: true, isHTTPOnly: true, isSessionOnly: false,
})) };
memory.clear();
Object.assign(globalThis, { UUID: { string: randomUUID } });
const previousFetch = globalThis.fetch;
const clock = Date.now;
let tick = now;
let calls = 0;
let current = true;
let onFetch = () => {};
let response: unknown = payload;
const login = () => savePlatformLogin("jingdong", platformSession("jingdong")?.generation ?? "", credentials, "synthetic-1");
const load = (force = false) => refreshJdOrderHistory(shipment, base.tracks, force, new AbortController().signal, () => current);
try {
  Date.now = () => tick;
  assert.equal(shipmentDetailIncompleteReason(partial), "missing_pickup");
  assert.equal(shipmentDetailIncompleteReason(complete), null);
  assert.equal(jdOrderScope(partial, selectShipmentDetailPresentation(partial).tracks), scope);
  assert.equal(jdOrderScope(complete, selectShipmentDetailPresentation(complete).tracks), "");
  globalThis.fetch = async (url, init) => {
    calls++;
    assert.equal(String(url), "https://api.m.jd.com/api?appid=order&functionId=orderTrackBusiness");
    assert.equal(init?.method, "POST");
    assert.equal(await (init as any).handleRedirect({}), null);
    const cookie = (init?.headers as Record<string, string>).Cookie;
    assert.ok(cookie.includes("pt_key=") && !cookie.includes("unrelated"));
    const body = JSON.parse(new URLSearchParams(String(init?.body)).get("body")!);
    assert.equal(body.orderId, order);
    assert.equal(body.showMap, "0");
    onFetch();
    return new Response(JSON.stringify(response));
  };
  assert.equal(await load(), undefined);
  let fallbacks = 0;
  const fallback = async () => { fallbacks++; return tracks; };
  const supplement = (row: Shipment) => refreshJdOrderHistory(row, selectShipmentDetailPresentation(row).tracks,
    false, new AbortController().signal, () => current, fallback);
  const concurrent = await Promise.all([supplement(shipment), supplement(shipment)]);
  assert.deepEqual(concurrent, [tracks, tracks], "orders without JD login share one manual account request");
  assert.deepEqual(await supplement(shipment), tracks);
  assert.equal(await supplement(complete), undefined);
  assert.equal(fallbacks, 1);
  let weaker = 0;
  for (let pass = 0; pass < 2; pass++) {
    assert.equal(await refreshJdOrderHistory(partial, local, false, new AbortController().signal,
      () => current, async () => { weaker++; return [headline]; }), undefined);
  }
  assert.equal(weaker, 1, "do not retry the same incomplete multi-event history immediately");
  login();
  current = false;
  assert.equal(await load(), undefined);
  assert.equal(calls, 0);
  current = true;
  const result = await load();
  assert.deepEqual(result, tracks);
  assert.deepEqual(await supplement(shipment), tracks);
  assert.equal(fallbacks, 1, "a matching JD response does not need a second source");
  assert.deepEqual(await load(true), tracks);
  assert.equal(calls, 1);
  tick += 60_000;
  response = { code: "601" };
  assert.deepEqual(await load(true), tracks);
  tick += 120_000;
  assert.deepEqual(await load(true), tracks);
  assert.equal(calls, 2);
  assert.ok(platformSession("jingdong"));
  tick += 480_000;
  response = payload;
  onFetch = () => login();
  assert.equal(await load(true), undefined);
  assert.equal(calls, 3);
  onFetch = () => { current = false; };
  assert.equal(await load(), undefined);
  assert.equal(calls, 4);
  const page = readFileSync(new URL("../pages/DetailPage.tsx", import.meta.url), "utf8");
  const section = page.slice(page.indexOf("const detailTimeline ="), page.indexOf("const observableTracks ="));
  const displayed = (key: string) => runInNewContext(stripTypeScriptTypes(section) + "\ntrackRows.map(r=>r.track.detail)",
    { useMemo: (get: () => unknown) => get(), detailPresentation: base, isProviderErrorDetail,
      jdOrderDetail: { scope: key, tracks }, orderScope: scope, richerOrderTracks, timelineTimeParts: String });
  assert.deepEqual([...displayed(scope)], tracks.map(t => t.detail));
  assert.deepEqual([...displayed("another-order")], [headline.detail]);
  assert.deepEqual(shipment.timeline.tracks, [headline]);

  login();
  current = true;
  onFetch = () => {};
  const history = (count: number, newest = now) => ({ code: "0", orderId: order,
    orderMessageList: Array.from({ length: count }, (_, i) => ({
      crateTime: newest - i * 60_000, message: "Event " + i,
    })) });
  const refresh = (row: Shipment, force = false) => refreshJdOrderHistory(row,
    selectShipmentDetailPresentation(row).tracks, force, new AbortController().signal, () => current);
  setDiagnosticsEnabled(true);
  response = history(4);
  const previous = calls;
  assert.equal(await refresh(partial), undefined);
  assert.equal(await refresh(partial), undefined);
  tick += 59_999;
  assert.equal(await refresh(partial, true), undefined);
  assert.equal(calls, previous + 1);
  tick++;
  response = history(8);
  const enriched = await refresh(partial, true);
  assert.equal(enriched?.length, 8);
  const diagnostics = readDiagnostics().filter(r => r.details.stage === "jd_order_history");
  assert.ok(diagnostics.some(({ details: d }) => d.attempted === 0 && d.displayedTrackCount === 5));
  assert.ok(diagnostics.some(({ details: d }) => d.httpStatus === 200 && d.upstreamCode === 0 &&
    d.returnedTrackCount === 4 && d.selected === false && d.displayedTrackCount === 5));
  assert.ok(diagnostics.some(({ details: d }) => d.returnedTrackCount === 8 && d.selected === true && d.displayedTrackCount === 8));
  assert.ok(!JSON.stringify(diagnostics).includes(order));
  setDiagnosticsEnabled(false);
  assert.equal(richerOrderTracks(local, enriched), enriched);
  assert.equal(await refresh(complete, true), undefined);
  assert.equal(calls, previous + 2);
  response = history(7);
  tick += 60_000;
  assert.equal(await refresh(partial, true), enriched);
  response = history(9, now - 60_000);
  tick += 15 * 60_000 - 1;
  assert.equal(await refresh(partial), enriched);
  assert.equal(calls, previous + 3);
  tick++;
  assert.equal(await refresh(partial), enriched);
  assert.equal(calls, previous + 4);
  const newer = [{ ...headline, timeMs: now + 60_000 }, ...local];
  assert.equal(richerOrderTracks(newer, enriched), newer);
  assert.equal(partial.timeline.tracks, local);
  assert.equal(partial.timeline.semantic, "COMPLETED");
  assert.equal(partial.timeline.statusEventAtMs, now);

  const route = () => checkJdOrderRoute(shipment, order, new AbortController().signal, () => true);
  for (const slowDetail of [true, false]) {
    login();
    let release!: (response: Response) => void;
    const pending = new Promise<Response>(resolve => { release = resolve; });
    globalThis.fetch = async () => pending;
    const earlier = slowDetail ? load() : route();
    globalThis.fetch = async () => new Response(JSON.stringify(payload));
    if (slowDetail) assert.equal((await route())?.selected, true);
    else assert.deepEqual(await load(), tracks);
    release(new Response(JSON.stringify({ code: 0 })));
    await earlier;
    const verdict = await route();
    assert.equal(verdict?.selected, true);
    assert.equal(verdict?.attempted, 0, "the newer history and route verdict share a cache");
  }

  const other = "3300000000009990";
  const nextOrder: Shipment = { ...shipment,
    identity: { ...shipment.identity, id: "other-order", sourceId: other, orderId: other },
    timeline: { ...shipment.timeline, waybill: other } };
  for (const [status, body, blocked] of [
    [502, "<html>Bad gateway</html>", false], [503, "", false],
    [504, "<html>Gateway timeout</html>", false], [502, '{"code":500}', false],
    [401, "", true], [429, "", true], [200, "invalid", true], [503, '{"code":601}', true],
  ] as const) {
    login();
    const generation = platformSession("jingdong")!.generation;
    let attempts = 0;
    globalThis.fetch = async () => ++attempts === 1 ? new Response(body, { status })
      : new Response(JSON.stringify({ code: "0", orderId: other, orderMessageList: messages }));
    assert.equal(await load(), undefined);
    tick += 1_000;
    assert.deepEqual(await refresh(nextOrder), blocked ? undefined : tracks, "HTTP " + status);
    assert.equal(attempts, blocked ? 1 : 2);
    assert.equal(platformSession("jingdong")?.generation, generation);
  }
} finally {
  globalThis.fetch = previousFetch;
  Date.now = clock;
}


{
  memory.clear();
  const { createHmac } = await import("node:crypto");
  const { saveGatewayToken } = await import("../services/credentials");
  const { queryJdOrderSupplement } = await import("../services/account-sync");
  const phone = "13800000001";
  const row = { ...shipment, identity: { ...shipment.identity, phone, id: "interface5:account:" + order },
    timeline: { ...shipment.timeline, semantic: "ORDERED" as const, structuredStatus: true } };
  const review = "您的订单[Example]已完成，20京豆等您拿，完成评价即有机会获得，不要错过呦！";
  const sample = { mailNo: order, cpCode: "JDKD", name: "京东商品快递", provider: "JingDong", stateNum: 107,
    state: "评价赢京豆", details: [review, "Delivery complete", "Shipped", "预计明天送达"].map((desc, i) =>
      ({ desc, time: "2026-01-01 16:3" + (6 - i) + ":39" })) };
  const replies: any[] = [];
  let extra = {};
  let envelope = {};
  Object.assign(Crypto, {
    hmacSHA256: (value: string, key: string) => ({ toHexString: () => createHmac("sha256", key).update(value).digest("hex") }),
    generateSymmetricKey: () => ({ toHexString: () => "0123456789abcdef0123456789abcdef" }),
  });
  saveGatewayToken("SyntheticKey_001");
  try {
    Date.now = () => now + 600_000;
    globalThis.fetch = async (url, init) => {
      assert.ok(String(url).endsWith("/api/express/timeline/source"));
      replies.push(JSON.parse(String(init?.body)));
      return Response.json({ code: 0, ...envelope, data: { ...sample, ...extra } });
    };
    const query = () => queryJdOrderSupplement(row, new AbortController().signal);
    const first = await query();
    assert.deepEqual(replies[0].record, { waybill: order, companyCode: "JDKD", provider: "JingDong",
      name: "京东商品快递", stateNumber: 0, updateTime: "", phone: "", channel: 2 });
    assert.equal(replies[0].mode, "detail");
    assert.equal(replies[0].interface, "v5");
    assert.deepEqual(first?.tracks.map(track => track.detail), ["Delivery complete", "Shipped", "预计明天送达"]);
    assert.equal(first?.shipment.timeline.semantic, "COMPLETED");
    assert.equal(first?.shipment.platformFields?.estimate, undefined);
    extra = { stateNum: 104, state: "运输中", deliveryEstimate: "预计明天09:00-15:00送达" };
    const transit = await query();
    assert.equal(transit?.shipment.timeline.semantic, "TRANSIT");
    assert.match(transit?.shipment.platformFields?.estimate?.text ?? "", /09:00-15:00/);
    extra = { stateNum: 104, deliveryEstimate: "预计明天送达", deliveryEstimateObservedAt: now - 3600_000 };
    assert.equal((await query())?.shipment.platformFields?.estimate?.capturedAtMs, now - 3600_000);
    assert.equal((await queryJdOrderSupplement(transit!.shipment, new AbortController().signal))?.shipment.platformFields?.estimate?.text,
      transit?.shipment.platformFields?.estimate?.text);
    extra = { stateNum: 0, state: "", details: [{ desc: "您的快件已签收，预计明天送达", time: sample.details[1].time }] };
    assert.equal((await query())?.shipment, row, "prose cannot set a status or an estimate");
    const cancelled = new AbortController();
    cancelled.abort();
    const count = replies.length;
    assert.equal(await queryJdOrderSupplement(row, cancelled.signal), undefined);
    assert.equal(replies.length, count);
    const conflicts = [{ mailNo: order + "1" }, { orderId: order + "1" }, { orderNo: order + "1" },
      { orderCode: order + "1" }, { packages: [{}, {}] }];
    extra = { details: [], stateNum: 104, state: "运输中", logisticsUpdateTime: sample.details[1].time,
      deliveryEstimate: "预计明天09:00-15:00送达" };
    envelope = { orderId: order, packages: [{}] };
    const fieldsOnly = await query();
    assert.equal(fieldsOnly?.tracks.length, 0);
    assert.equal(fieldsOnly?.shipment.timeline.semantic, "TRANSIT");
    assert.match(fieldsOnly?.shipment.platformFields?.estimate?.text ?? "", /09:00-15:00/);
    const fields = extra;
    for (const logisticsUpdateTime of [undefined, "2025-12-31 08:00:00", "2027-01-01 08:00:00"]) {
      extra = { ...fields, logisticsUpdateTime };
      assert.equal((await query())?.shipment.timeline.semantic, "ORDERED");
    }
    extra = fields;
    for (envelope of conflicts) assert.equal(await query(), undefined, "mismatched envelope");
    envelope = {};
    for (extra of [...conflicts, { cpCode: "YTO" }, { provider: "Other" }, { phone: "13900000009" }]) {
      assert.equal(await query(), undefined);
    }
  } finally {
    globalThis.fetch = previousFetch;
    Date.now = clock;
  }
}

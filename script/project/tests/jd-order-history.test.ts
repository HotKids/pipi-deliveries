import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { runInNewContext } from "node:vm";
import { memory } from "./state-storage-mock";
import type { Shipment, TrackNode } from "../models";
import { savePlatformLogin, platformSession } from "../services/platform-accounts";
import { isProviderErrorDetail, parseProviderTime } from "../services/status";
import { selectShipmentDetailPresentation } from "../services/shipment-policy";
import { jdOrderScope, refreshJdOrderHistory, parseJdOrderMessages, richerOrderTracks } from "../services/jd-order-history";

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
assert.equal(jdOrderScope(shipment, [headline, { ...headline, detail: "Second" }]), "");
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
  login();
  current = false;
  assert.equal(await load(), undefined);
  assert.equal(calls, 0);
  current = true;
  const result = await load();
  assert.deepEqual(result, tracks);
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
} finally {
  globalThis.fetch = previousFetch;
  Date.now = clock;
}

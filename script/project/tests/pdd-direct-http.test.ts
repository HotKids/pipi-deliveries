import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { memory } from "./state-storage-mock";
import { evaluateShipmentRowHeader } from "./platform-refresh-fixture";
import { clearPddDirectCooldownForTest, extractWindowRawData, fetchPddOrdersDirect, fetchPddParcelDetailsDirect, pddOrdersFromRows } from "../services/pdd-direct-http";
import { platformSession, savePlatformLogin } from "../services/platform-accounts";
import { recentPddDiscovery } from "../services/platform-parcel-data";
import { fetchPddOrderList, fetchPddOrders } from "../services/platform-web-parcels";

const raw = extractWindowRawData(
  '<script>window.rawData = {"title":"A \\"quoted\\" {brace}","orders":[{"id":1}]};</script>',
);
assert.deepEqual(raw, { title: 'A "quoted" {brace}', orders: [{ id: 1 }] });

assert.equal(extractWindowRawData("<script>window.rawData = null;</script>"), null);
assert.deepEqual(
  extractWindowRawData('<script id="__NEXT_DATA__">{"props":{"pageProps":{"initialState":{"ok":true}}}}</script>'),
  { ok: true },
);
console.log("pdd direct http: window.rawData balanced parser passed");

function login() {
  memory.clear();
  clearPddDirectCooldownForTest();
  Object.assign(globalThis, { UUID: { string: randomUUID } });
  const cookie = { domain: ".yangkeduo.com", path: "/", isSecure: true, isHTTPOnly: true, isSessionOnly: true };
  assert.equal(savePlatformLogin("pinduoduo", "", { kind: "web", cookies: [
    { ...cookie, name: "pdd_user_id", value: "4242" },
    { ...cookie, name: "PDDAccessToken", value: "synthetic" },
  ] }, "synthetic-pdd"), true);
  return platformSession("pinduoduo")!;
}

function order(index: number) {
  return {
    orderSn: "synthetic-" + index, trackingNumber: "YT00000000812" + index,
    shippingId: "4242", shippingTime: Math.floor(Date.now() / 1000),
    orderGoods: [{ goodsName: "First" }, { goodsName: "Last",
      thumbUrl: "https://img.pddpic.com/synthetic.jpg?imageView2/1/w/150" }],
  };
}

function html(orders: unknown[]) {
  return new Response("<script>window.rawData=" + JSON.stringify({ orders }) + "</script>");
}

test("grouped payments normalize camelCase goods and keep the first picture across three pages", async t => {
  const session = login();
  const requests: unknown[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, options: { body?: string }) => {
    if (!options.body) return html([{ type: 2, orders: [{ ...order(1), offset: "cursor" }] }]);
    const body = JSON.parse(options.body);
    requests.push([body.page, body.size, body.offset]);
    return Response.json({ orders: [
      { ...order(1), orderGoods: [{ goodsName: "Last", thumbUrl: "https://img.pddpic.com/later.jpg" }] },
      order(body.page),
    ] });
  });
  const result = await fetchPddOrderList(session);
  assert.deepEqual(requests, [[2, 20, "cursor"], [3, 20, "synthetic-2"]]);
  assert.equal(result.partial, false);
  assert.equal(result.orders.length, 3);
  const first = result.orders[0]!;
  assert.equal(first.title, "Last");
  assert.equal(first.productImageURL, "https://img.pddpic.com/synthetic.jpg");
  assert.equal(recentPddDiscovery(first, Date.now()), true);
});

test("a failed continuation preserves earlier orders without declaring a complete sync", async t => {
  const session = login();
  t.mock.method(globalThis, "fetch", async (_url: string, options: { body?: string }) =>
    options.body ? Response.json({ success: false }) : html([order(1)]));
  const result = await fetchPddOrderList(session);
  assert.equal(result.partial, true);
  assert.deepEqual(result.orders.map(x => x.waybill), [order(1).trackingNumber]);
});

test("cross-page conflicts cannot supply the image or order of a different parcel", async t => {
  const session = login();
  t.mock.method(globalThis, "fetch", async (_url: string, options: { body?: string }) =>
    options.body ? Response.json({ has_more: false, orders: [{ ...order(1), orderSn: "other" },
      { ...order(2), shippingId: "4343" }, order(3)] }) : html([order(1), order(2)]));
  const orders = await fetchPddOrders(session);
  assert.deepEqual(orders.map(x => x.waybill), [order(3).trackingNumber]);
});

test("empty direct lists fall back to the existing pending-receipt capture", async t => {
  const session = login();
  const methods: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, options: { method: string }) => {
    methods.push(options.method);
    return options.method === "GET" ? html([]) : Response.json({ orders: [] });
  });
  const original = globalThis.WebViewController;
  Object.assign(globalThis, { WebViewController: class {
    async setCookie() {}
    async addUserScript() { return "fixture"; }
    async loadURL() { return true; }
    async evaluateJavaScript() {
      return { orderListRead: true, orders: [{ waybill: order(1).trackingNumber, orderId: order(1).orderSn }] };
    }
    dispose() {}
  } });
  try {
    const records = await fetchPddOrders(session, undefined, {
      signal: new AbortController().signal, deadlineAtMs: Date.now() + 5000, isCurrent: () => true,
    });
    assert.deepEqual(methods, ["GET", "POST"]);
    assert.deepEqual(records.map(x => x.waybill), [order(1).trackingNumber]);
  } finally {
    Object.assign(globalThis, { WebViewController: original });
  }
});

test("cancelled requests do not fetch another page", async t => {
  const session = login();
  let hits = 0;
  const abort = new AbortController();
  t.mock.method(globalThis, "fetch", async () => {
    hits++;
    abort.abort();
    return new Response(JSON.stringify({ orders: [order(1)] }));
  });
  assert.equal(await fetchPddOrdersDirect(session, abort.signal), undefined);
  assert.equal(hits, 1);
});

test("partial direct responses remain retryable and a rejected response still rests", async t => {
  const session = login();
  const item = order(1);
  let hits = 0;
  t.mock.method(globalThis, "fetch", async () => {
    ++hits;
    return new Response("window.rawData=" + JSON.stringify({ store: { traceData: { shipping: {
      ...item, goodsName: "Synthetic title", ...(hits > 2 ? { orderSn: "another" } : {}),
    } } } }));
  });
  const read = (title: boolean) => fetchPddParcelDetailsDirect(session, item.shippingId, item.trackingNumber,
    title, true, false, false, undefined, item.orderSn);
  assert.equal(await read(false), undefined);
  assert.equal((await read(true))?.title, "Synthetic title");
  assert.equal(await read(true), undefined);
  assert.equal(await read(true), undefined);
  assert.equal(hits, 3);
});

test("partial direct fallback bounds refusal entries and keeps recent denials", async t => {
  const session = login();
  let hits = 0;
  t.mock.method(globalThis, "fetch", async () => { hits++; return new Response("", { status: 403 }); });
  const read = (n: number) => fetchPddParcelDetailsDirect(session, "4242", "YT0000000" + (1000 + n),
    true, false, false, false);
  for (let n = 0; n <= 256; n++) await read(n);
  await read(256);
  assert.equal(hits, 257);
  await read(0);
  assert.equal(hits, 258);
});

test("partial direct reads require a carrier for images and traces and reject conflicting identities", async t => {
  const session = login();
  const { shippingId, ...item } = order(1);
  const shipping = { ...item, goodsName: "Parcel", thumbUrl: "https://img.pddpic.com/direct.jpg",
    traces: [{ time: "10:20", info: "Synthetic scan" }] };
  let fields: object = shipping;
  t.mock.method(globalThis, "fetch", async () => new Response("window.rawData=" +
    JSON.stringify({ store: { traceData: { shipping: fields } } })));
  const read = () => fetchPddParcelDetailsDirect(session, shippingId, item.trackingNumber, true, false, true, true);
  const result = await read();
  assert.equal(result?.title, "Parcel");
  assert.equal(result?.productImageURL, undefined);
  assert.equal(result?.traces, undefined);
  fields = { ...shipping, shipping_id: shippingId, shippingId: "4243" };
  assert.equal(await read(), undefined);
});

test("image-only direct read rejects an order conflict on the same carrier", async t => {
  const session = login();
  const item = order(1);
  const shipping = { ...item, thumbUrl: "https://img.pddpic.com/synthetic.jpg" };
  t.mock.method(globalThis, "fetch", async () => new Response("window.rawData=" +
    JSON.stringify({ store: { traceData: { shipping } } })));
  assert.equal(await fetchPddParcelDetailsDirect(session, item.shippingId, item.trackingNumber,
    false, false, true, false, undefined, "other-order"), undefined);
});

test("only valid carrier identifiers can conflict across pages, regardless of row order", () => {
  const row = { waybill: "YT000000009110", orderId: "synthetic", shippingId: "42" };
  const incomplete = { ...row, shippingId: "0" };
  for (const rows of [[row, incomplete], [incomplete, row]]) {
    assert.deepEqual(pddOrdersFromRows(rows).map(parcel => parcel.shippingId), ["42"]);
  }
  assert.deepEqual(pddOrdersFromRows([row, { ...row, shippingId: "43" }]), []);
});

const arrival = { time: "2026-09-08 11:00:00", info: "Synthetic parcel out for delivery" };
const pickup = { time: "2026-09-07 08:00:00", info: "Synthetic parcel collected" };
const history = [arrival, pickup];
const shippedHistory = [
  { time: "2026-09-06 15:25:57", info: "Synthetic shipment dispatched" },
  { time: "2026-09-06 15:25:54", info: "Synthetic shipment packed" },
  { time: "2026-09-06 15:25:53", info: "Synthetic shipment checked" },
  { time: "2026-09-06 14:25:32", info: "Synthetic order confirmed" },
  { time: "2026-09-06 14:25:31", info: "Synthetic order submitted" },
];

async function enableSyntheticGateway(t: TestContext) {
  const { saveGatewayToken } = await import("../services/credentials");
  const original = globalThis.Crypto;
  t.after(() => { Object.assign(globalThis, { Crypto: original }); });
  Object.assign(globalThis, { Crypto: { ...original,
    hmacSHA256: (value: string, key: string) => ({ toHexString: () => createHmac("sha256", key).update(value).digest("hex") }),
    generateSymmetricKey: () => ({ toHexString: () => "0123456789abcdef0123456789abcdef" }),
  } });
  saveGatewayToken("syntheticPdd0001");
}

async function importWithHistory(t: TestContext,
  listed: typeof history, detail: typeof history, background = false, station: boolean | "offline" | "shipped" = false, signing = arrival,
  onStationRead?: () => void) {
  const { seedRecognizedCarriers } = await import("./carrier-recognition-seed");
  const { refreshPlatformParcels, waitForPddImportContinuationsForTest } = await import("../services/platform-parcel-sync");
  const { emptyState, loadState, saveState } = await import("../services/storage");
  let now = station === "shipped" ? Date.parse("2026-09-06T16:00:00+08:00") : new Date(2026, 8, 8, 14).getTime();
  t.mock.method(Date, "now", () => now);
  login();
  saveState(emptyState(), now);
  const item = { ...order(1), timeForecast: { timeForecastDesc: "预计明天送达" }, traces: listed };
  if (station === "shipped") item.shippingTime = Date.parse(shippedHistory[0].time.replace(" ", "T") + "+08:00") / 1000;
  seedRecognizedCarriers({ [item.trackingNumber]: "YTO" }, now);
  const reads: string[] = [];
  const providers: string[] = [];
  if (station) await enableSyntheticGateway(t);
  let pending = false;
  let collected = false;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    const route = new URL(url);
    if (route.pathname === "/orders.html") {
      return new Response("window.rawData=" + JSON.stringify({ hasMore: false, orders: [item] }));
    }
    if (route.searchParams.get("_t_module_name") === "assistant_waybill") {
      reads.push(route.searchParams.get("tracking_number")!);
      const shipping = { ...item, traces: detail };
      return new Response("window.rawData=" + JSON.stringify({ store: { traceData: { shipping } } }));
    }
    if (station && route.pathname.startsWith("/api/express/timeline/")) {
      const kind = route.pathname.split("/").pop()!;
      providers.push(kind);
      const eventAtMs = Date.parse("2026-09-08T11:00:00+08:00");
      const status = { version: 1, scope: "SHIPMENT", structured: true, eventAtMs };
      if (station === "shipped") {
        if (kind !== "public" || !collected) return Response.json({}, { status: 503 });
        return Response.json({ status: 0,
          normalizedStatus: { ...status, eventAtMs: Date.parse(pickup.time.replace(" ", "T") + "+08:00"),
            semantic: "PICKED", code: "ACCEPT", text: "已揽件", priority: 0 },
          data: { cpCode: "YTO", logisticsStatus: "ACCEPT", logisticsStatusDesc: "已揽件",
            fullTraceDetail: [{ time: pickup.time, desc: pickup.info }] } });
      }
      if (kind === "source") return Response.json({ code: 200,
        normalizedStatus: { ...status, eventAtMs: Date.parse(signing.time.replace(" ", "T") + "+08:00"),
          semantic: "COMPLETED", code: "SIGN", text: "已签收", priority: 0 },
        value: { nu: item.trackingNumber, com: "YTO", state: "3", data: [{ time: signing.time, context: signing.info }] } });
      if (kind === "public") onStationRead?.();
      if (kind === "public" && station !== "offline") return Response.json({ status: 0,
        normalizedStatus: { ...status, semantic: "DELIVERY", code: "STA_DELIVERING", text: "驿站派送中", priority: 1 },
        data: { cpCode: "YTO", logisticsStatus: "STA_DELIVERING", logisticsStatusDesc: "驿站派送中",
          fullTraceDetail: [{ time: arrival.time, desc: arrival.info }, { time: pickup.time, desc: "快件已揽收" }] } });
    }
    return Response.json({}, { status: 503 });
  });
  const result = await refreshPlatformParcels(state => {
    pending ||= state.pendingQueries.some(row => row.waybill === item.trackingNumber);
  }, background ? "observe" : "manual", "pinduoduo", undefined, background ? {
    signal: new AbortController().signal, deadlineAtMs: now + 120_000, isCurrent: () => true,
  } : undefined);
  await waitForPddImportContinuationsForTest();
  const saved = loadState();
  assert.equal(result.added, station === "shipped" && !listed.length && !detail.length ? 0 : 1);
  assert.deepEqual(saved.pendingQueries, []);
  const row = saved.shipments[0]!;
  assert.equal(row.identity.manuallyAdded, true);
  assert.equal(row.pddImport?.orderId, item.orderSn);
  return { reads, pending, row, detail, providers, advanceTo: (when: number) => { now = when; }, collect: () => {
    collected = true;
    now = Date.parse("2026-09-07T08:05:00+08:00");
  } };
}

const dispatchAt = Date.parse("2026-09-06T15:25:57+08:00");

test("cloud PDD dispatch stays visible while carrier enrichment retries only the free sources", async t => {
  const { emptyState, loadState, saveState, saveCloudPddParcels, visibleShipments } = await import("../services/storage");
  const { enrichPendingCloudShipments } = await import("../services/sync");
  const { selectShipmentDetailPresentation } = await import("../services/shipment-policy");
  memory.clear();
  let now = Date.parse("2026-09-06T16:00:00+08:00");
  t.mock.method(Date, "now", () => now);
  await enableSyntheticGateway(t);
  const waybill = order(1).trackingNumber;
  const state = saveState(emptyState(), now);
  const dispatch = { shippedAtMs: dispatchAt, text: shippedHistory[0].info };
  assert.ok(saveCloudPddParcels([{ waybill, carrierCode: "YTO", phone4: "", anchorAt: dispatchAt,
    terminalAt: 0, dispatch }], state, () => true).changed);
  const visible = () => visibleShipments(loadState())[0]!;
  assert.equal(visible().timeline.provider, "pdd_h5");
  const calls: string[] = [];
  let collected = false;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    const kind = new URL(url).pathname.split("/").pop()!;
    calls.push(kind);
    if (kind === "source") return Response.json({ code: 0, value: { mailNo: waybill, tracks: [] } });
    if (kind === "public") return Response.json({ status: 0, data: { cpCode: "YTO",
      fullTraceDetail: collected ? [{ time: pickup.time, desc: pickup.info }] : [] } });
    return Response.json({}, { status: 503 });
  });
  await enrichPendingCloudShipments();
  assert.deepEqual(calls.splice(0), ["source", "public", "fallback"]);
  assert.ok(visible().pendingKdniaoAttemptAtMs);
  assert.equal(visible().timeline.latestDetail, dispatch.text);
  now += 30 * 60_000;
  await enrichPendingCloudShipments();
  assert.deepEqual(calls.splice(0), ["source", "public"]);
  collected = true;
  now = Date.parse("2026-09-07T08:05:00+08:00");
  await enrichPendingCloudShipments();
  assert.deepEqual(calls.splice(0), ["source", "public"]);
  assert.deepEqual(selectShipmentDetailPresentation(visible()).tracks.map(node => node.detail),
    [pickup.info, dispatch.text]);
  now += 30 * 60_000;
  await enrichPendingCloudShipments();
  assert.deepEqual(calls, []);
});

async function dispatchSync() {
  const cloud = await import("../services/parcel-cloud-sync");
  const projection = await import("../services/parcel-cloud-pull-request");
  const { mealCredentialScope } = await import("../services/meal/rules");
  const scope = mealCredentialScope()!;
  const read = () => cloud.readParcelCloudState(scope);
  const seed = (snapshot: ReturnType<typeof read>) => memory.set("file:/group/pipi-deliveries/parcel-cloud-sync-v1.json",
    JSON.stringify({ version: 1, scopes: { [scope]: snapshot } }));
  const page = { ok: true, schemaVersion: 1, enabled: true, ownerId: "a".repeat(64),
    endpointId: "scripting-parcel:" + "b".repeat(64), generation: 1,
    epoch: randomUUID(), nextSequence: 1, pddDispatchSupported: true, mode: "snapshot", reset: true, cursor: 10 };
  const session = projection.sessionFromParcelResponse(page);
  const base = { schemaVersion: 1 as const, session, cursor: 9, remote: {}, synced: {}, edits: {} };
  const ready = projection.upgradeParcelProjection(base);
  const reconcile = () => {
    cloud.reconcileParcelCloudRecordsWithLocal(scope, Date.now());
    return Object.values(read().edits).find(edit => edit.type === "express");
  };
  return { cloud, projection, seed, read, base, page, ready, reconcile };
}

test("PDD order link backfills after the projection upgrade and reaches the cloud detail cache", async t => {
  const { row } = await importWithHistory(t, shippedHistory, shippedHistory, false, "shipped");
  const orderId = "261125-00000123456";
  const { loadState, saveState } = await import("../services/storage");
  saveState({ ...loadState(), shipments: [{ ...row, pddImport: { ...row.pddImport!, orderId } }] });
  const { cloud, projection, seed, read, base, page, reconcile } = await dispatchSync();
  const link = () => Object.values(read().edits).find(edit => edit.type === "express_pdd_link");
  seed(base);
  reconcile();
  const prior = link()!;
  assert.ok(prior.payload?.shippingId);
  assert.equal(prior.payload.pddOrderId, undefined);
  const previous = { ...prior, revision: 9, changedAt: prior.editedAt, deleted: false };
  const upgraded = { ...page, pddOrderIdSupported: true };
  const state = projection.upgradeParcelProjection({ ...base, pddDispatchSnapshot: true,
    session: projection.sessionFromParcelResponse(upgraded) });
  assert.equal(cloud.parcelPullRequest(state).includePddOrderId, true);
  seed(cloud.applyParcelPage(state, state, { ...upgraded, records: [previous], hasMore: false }));
  reconcile();
  const backfill = link()!;
  assert.equal(backfill?.payload?.pddOrderId, orderId);
  assert.equal(backfill.recordId, prior.recordId);
  const queue = { ...read(), edits: { [backfill.recordId]: backfill } };
  assert.equal(cloud.prepareParcelBatch({ ...queue, session: base.session }, randomUUID()).batch, undefined);
  const batch = cloud.prepareParcelBatch(queue, randomUUID()).batch!;
  assert.equal(batch.includePddOrderId, true);
  seed(cloud.applyParcelReceipt({ ...queue, batch }, batch, { ...upgraded, sequence: batch.sequence,
    nextSequence: batch.sequence + 1, results: [{ mutationId: backfill.mutationId, recordId: backfill.recordId,
      revision: 11, deleted: false }] }, Date.now()));
  reconcile();
  assert.equal(link(), undefined);
  assert.equal(read().pddLinks?.[row.timeline.waybill]?.pddOrderId, orderId);
});

test("PDD dispatch upgrades after the legacy continuation and backfills only the shipping event", async t => {
  const { row, collect } = await importWithHistory(t, shippedHistory, shippedHistory, false, "shipped");
  const { cloud, projection, seed, read, base, page, reconcile } = await dispatchSync();
  const old = { ...base, session: { ...base.session, pddDispatchSupported: undefined } };
  seed(old);
  const prior = reconcile()!;
  assert.ok(prior);
  assert.equal(prior.payload?.pddDispatchText, undefined);
  const remote = { ...prior, revision: 10, changedAt: prior.editedAt, deleted: false };
  const start = cloud.applyParcelPage(old, old, { ...page, records: [remote], hasMore: true, pageToken: "more" });
  assert.equal(projection.upgradeParcelProjection(start), start);
  assert.equal(cloud.parcelPullRequest(start).includePddDispatch, undefined);
  const end = cloud.applyParcelPage(start, start, { ...page, records: [], hasMore: false });
  const reset = projection.upgradeParcelProjection(end);
  assert.equal(reset.cursor, null);
  const pull = cloud.parcelPullRequest(reset);
  assert.equal(pull.includePdd, true);
  assert.equal(pull.includePddDispatch, true);
  seed(cloud.applyParcelPage(reset, reset, { ...page, records: [remote], hasMore: false }));
  assert.equal(projection.needsParcelProjectionUpgrade(read()), false);
  const edit = reconcile()!;
  assert.equal(edit?.recordId, prior.recordId);
  assert.equal(edit.payload?.pddDispatchAt, dispatchAt);
  assert.equal(edit.payload?.pddDispatchText, shippedHistory[0].info);
  const pending = { ...read(), edits: { [edit.recordId]: edit } };
  const queue = cloud.applyParcelPage(pending, pending, { ...page, mode: "delta", reset: false, records: [], hasMore: false });
  assert.deepEqual(queue.edits[edit.recordId], edit);
  assert.equal(cloud.prepareParcelBatch({ ...queue, session: old.session }, randomUUID()).batch, undefined);
  const batch = cloud.prepareParcelBatch(queue, randomUUID()).batch!;
  assert.equal(batch.includePddDispatch, true);
  for (const other of shippedHistory.slice(1)) assert.ok(!JSON.stringify(batch).includes(other.info));
  seed(cloud.applyParcelReceipt({ ...queue, batch }, batch, { ...page, sequence: batch.sequence,
    nextSequence: batch.sequence + 1, results: [{ mutationId: edit.mutationId, recordId: edit.recordId, revision: 11, deleted: false }] }, Date.now()));
  assert.equal(reconcile(), undefined);
  collect();
  const { refreshShipmentById } = await import("../services/sync");
  await refreshShipmentById(row.identity.id, { trigger: "detail_pull", includeKdniaoFallback: true });
  const picked = reconcile();
  assert.equal(picked?.payload?.status, "PICKED");
  assert.equal(picked?.payload?.pddDispatchAt, dispatchAt);
  assert.equal(picked?.payload?.pddDispatchText, shippedHistory[0].info);
  const { selectShipmentDetailPresentation } = await import("../services/shipment-policy");
  const { loadState } = await import("../services/storage");
  assert.deepEqual(selectShipmentDetailPresentation(loadState().shipments[0]!).tracks.map(node => node.detail),
    [pickup, ...shippedHistory].map(node => node.info));
});

for (const { scans, legacy } of [shippedHistory, []].flatMap(scans => [{ scans, legacy: true }, { scans, legacy: false }])) {
  const receipt = legacy ? "updates a legacy cloud parcel" : "creates a cloud parcel";
  test("PDD dispatch " + receipt + " and joins pickup with " + scans.length + " scans", async t => {
    const { row, collect } = await importWithHistory(t, scans, scans, false, "shipped");
    const { cloud, seed, read, ready, page, reconcile } = await dispatchSync();
    const { saveCloudPddParcels, emptyState, loadState, saveState, visibleShipments } = await import("../services/storage");
    const { parseCloudPddShipmentPage } = await import("../services/pdd-cloud-records");
    const { selectShipmentDetailPresentation } = await import("../services/shipment-policy");
    const { shipmentPresentationStatus } = await import("../services/status");
    const { refreshShipmentById } = await import("../services/sync");
    seed(cloud.applyParcelPage(ready, ready, { ...page, records: [], hasMore: false }));
    const edit = reconcile()!;
    assert.equal(edit.payload?.status, "SHIPPED");
    assert.equal(edit.payload?.eventAt, dispatchAt);
    const dispatch = scans.slice(0, 1);
    assert.equal(edit.payload?.pddDispatchAt, dispatch.length ? dispatchAt : undefined);
    assert.equal(edit.payload?.pddDispatchText, dispatch[0]?.info);
    saveState(emptyState(), Date.now());
    if (legacy) {
      const old = parseCloudPddShipmentPage({ ok: true, nextAfter: null, parcels: [
        { waybill: row.timeline.waybill, carrierCode: "YTO", anchorAt: edit.payload!.createdAt },
      ] }, null, Date.now());
      assert.ok(saveCloudPddParcels(old.parcels, loadState(), () => true).changed);
    }
    const remote = { ...edit, payload: { ...edit.payload, phone4: "0069" }, revision: 10, changedAt: edit.editedAt, deleted: false };
    seed(cloud.applyParcelPage(ready, ready, { ...page, records: [remote], hasMore: false }));
    assert.equal(reconcile(), undefined);
    const received = loadState().shipments;
    const { loadWidgetSnapshot } = await import("../services/storage");
    const listed = visibleShipments(loadState());
    assert.equal(listed.length, dispatch.length);
    if (dispatch.length) assert.equal(evaluateShipmentRowHeader(listed[0]!).eventTime, "2026-09-06 15:25");
    assert.equal(loadWidgetSnapshot().totalCount, dispatch.length);
    if (!dispatch.length) assert.equal(received[0].timeline.provider, "pending");
    assert.equal(received.length, 1);
    const { shipmentDetailPhoneTail } = await import("../services/status");
    assert.equal(shipmentDetailPhoneTail(received[0]), "0069");
    assert.equal(shipmentPresentationStatus(received[0]).text, "已发货");
    assert.equal(received[0].timeline.statusEventAtMs, dispatchAt);
    assert.deepEqual(selectShipmentDetailPresentation(received[0]).tracks.map(node => [node.timeText, node.detail]),
      dispatch.map(node => [node.time, node.info]));
    assert.equal(received[0].identity.courierCode, row.identity.courierCode);
    assert.equal(reconcile(), undefined);
    assert.deepEqual(read().edits, {});
    collect();
    const { manualRefreshTasks } = await import("../services/sync/manual-chain-runner");
    const reopened = loadState();
    assert.deepEqual(manualRefreshTasks(reopened, reopened.activeSource, Date.now(), new Set(), false)
      .map(task => task.id), [received[0].identity.id]);
    if (dispatch.length) await refreshShipmentById(received[0].identity.id, { trigger: "detail_pull", includeKdniaoFallback: true });
    else await (await import("../services/sync")).enrichPendingCloudShipments(undefined, { backgroundHostSafe: true });
    assert.equal(loadWidgetSnapshot().totalCount, 1);
    assert.equal(reconcile(), undefined);
    const later = visibleShipments(loadState())[0];
    assert.equal(shipmentPresentationStatus(later).semantic, "PICKED");
    assert.equal(evaluateShipmentRowHeader(later).eventTime, "2026-09-07 08:00");
    assert.equal(shipmentDetailPhoneTail(later), "0069");
    assert.deepEqual(selectShipmentDetailPresentation(later).tracks.map(node => node.detail), [pickup, ...dispatch].map(node => node.info));
  });
}

for (const scans of [shippedHistory, []]) {
  test("PDD shipped manual handoff preserves order history with " + scans.length + " scans", async t => {
    const { selectShipmentDetailPresentation } = await import("../services/shipment-policy");
    const { shipmentPresentationStatus, shipmentDetailPresentationStatus } = await import("../services/status");
    const { loadState, recordShipmentDetailSelection, visibleShipments } = await import("../services/storage");
    const { manualRefreshTasks } = await import("../services/sync/manual-chain-runner");
    const { refreshShipmentById } = await import("../services/sync");
    const { row, providers, collect, reads } = await importWithHistory(t, scans, scans, false, "shipped");
    assert.ok(providers.includes("source"), "the manual lookup started before pickup");
    assert.equal(reads.length, scans.length ? 0 : 1);
    const { loadWidgetSnapshot } = await import("../services/storage");
    assert.equal(visibleShipments(loadState()).length, scans.length ? 1 : 0);
    assert.equal(loadWidgetSnapshot().totalCount, scans.length ? 1 : 0);
    assert.equal(shipmentPresentationStatus(row).text, "已发货");
    assert.equal(row.timeline.provider, scans.length ? "pdd_h5" : "pending");
    if (!scans.length) {
      const path = "file:/group/pipi-deliveries/widget-snapshot-v1.json";
      const { buildWidgetSnapshot } = await import("../services/status");
      const { normalizeShipmentAuthorities } = await import("../services/storage/migration");
      const legacy = { ...row, timeline: { ...row.timeline, provider: "pdd_h5" } };
      assert.equal(normalizeShipmentAuthorities(legacy, Date.now()).timeline.provider, "pending");
      const written = JSON.parse(String(memory.get(path)));
      memory.set(path, JSON.stringify({ ...written, version: 2, snapshot: buildWidgetSnapshot([legacy], Date.now()) }));
      assert.equal(loadWidgetSnapshot().totalCount, 0, "the old widget projection counted status-only parcels");
    }
    assert.equal(row.timeline.statusEventAtMs, Date.parse("2026-09-06T15:25:57+08:00"));
    assert.deepEqual(row.manualTimelines?.map(value => [value.provider, value.semantic]),
      scans.length ? [["pdd_h5", "UNKNOWN"]] : [], "the displayed status is not a carrier response");
    const shown = selectShipmentDetailPresentation(row);
    assert.equal(shipmentDetailPresentationStatus(row, shown).text, "已发货");
    assert.deepEqual(shown.tracks.map(node => node.detail), scans.map(node => node.info));
    if (scans.length) {
      assert.equal(evaluateShipmentRowHeader(row).eventTime, "2026-09-06 15:25");
      recordShipmentDetailSelection(row.identity.id);
      assert.equal(loadState().shipments[0]!.detailSelection?.provider, "pdd_h5");
    }
    collect();
    const reopened = loadState();
    assert.deepEqual(manualRefreshTasks(reopened, reopened.activeSource, Date.now(), new Set(), false)
      .map(task => task.id), [row.identity.id]);
    if (scans.length) await refreshShipmentById(row.identity.id, { trigger: "detail_pull", includeKdniaoFallback: true });
    else await (await import("../services/sync")).enrichPendingCloudShipments(undefined, { backgroundHostSafe: true });
    assert.equal(visibleShipments(loadState()).length, 1);
    assert.equal(loadWidgetSnapshot().totalCount, 1);
    recordShipmentDetailSelection(row.identity.id);
    const saved = loadState().shipments[0]!;
    const after = selectShipmentDetailPresentation(saved);
    assert.equal(shipmentPresentationStatus(saved).semantic, "PICKED");
    assert.equal(evaluateShipmentRowHeader(saved).eventTime, "2026-09-07 08:00");
    assert.equal(shipmentDetailPresentationStatus(saved, after).semantic, "PICKED");
    assert.equal(saved.timeline.tracks.length, 1, "the carrier package retains only the pickup");
    assert.deepEqual(after.tracks.map(node => node.detail), [pickup, ...scans].map(node => node.info));
  });
}

for (const [name, listed, background, requests] of [
  ["no scans", [], false, 1],
  ["single scan", [arrival], false, 1],
  ["duplicate and invalid scans", [arrival, arrival, { time: "invalid", info: "Synthetic" }], true, 1],
  ["two usable scans", history, false, 0],
] as const) {
  test("PDD manual import checks the usable list history: " + name, async t => {
    const { reads, row } = await importWithHistory(t, [...listed], history, background);
    assert.deepEqual(reads, Array(requests).fill(order(1).trackingNumber));
    assert.deepEqual(row.timeline.tracks.map(node => node.detail), history.map(node => node.info));
  });
}

test("the first PDD import retains the matched carrier without waiting for another sync", async t => {
  const { row } = await importWithHistory(t, history, history);
  assert.equal(row.timeline.rawCourierCode, "YTO");
});

for (const [mode, legacy] of [
  ["manual", true], ["background", true], ["changed", true], ["manual", false], ["background", false],
] as const) {
  const name = legacy ? "PDD retries pending imports without duplicating or resurrecting parcels: "
    : "PDD shipped rows receive later H5 scans without another import: ";
  test(name + mode, async t => {
    const { seedRecognizedCarriers } = await import("./carrier-recognition-seed");
    const { refreshPlatformParcels, waitForPddImportContinuationsForTest } = await import("../services/platform-parcel-sync");
    const { emptyState, loadState, saveState, visibleShipments, removePendingQuery, upsertPendingQuery } = await import("../services/storage");
    let now = new Date(2026, 8, 8, 12).getTime();
    t.mock.method(Date, "now", () => now);
    login();
    saveState(emptyState(), now);
    const items = [1, 2, 3].map(i => ({ ...order(i), shippingId: String(1024 + i) }));
    seedRecognizedCarriers(Object.fromEntries(items.map(item => [item.trackingNumber, "YTO"])), now);
    // Pending rows saved before shipping-time publication still need to be completed in place.
    const { SCRIPT_BINDING_SOURCE } = await import("../services/script-source");
    if (legacy) for (const item of items) upsertPendingQuery({
      id: SCRIPT_BINDING_SOURCE + ":" + item.trackingNumber, source: SCRIPT_BINDING_SOURCE,
      waybill: item.trackingNumber, courierCode: "YTO", companyName: "圆通速递", phoneTail: "",
      createdAtMs: now, lastAttemptAtMs: now, attempts: 1, route: null,
    }, now);
    let round = 0;
    t.mock.method(globalThis, "fetch", async (url: string) => {
      if (new URL(url).pathname !== "/orders.html") return Response.json({}, { status: 503 });
      round++;
      if (mode === "changed" && round === 1) {
        const [deleted, replaced] = loadState().pendingQueries;
        removePendingQuery(deleted.id, now);
        upsertPendingQuery({ ...replaced, createdAtMs: now, lastAttemptAtMs: now }, now);
      }
      return new Response("window.rawData=" + JSON.stringify({ hasMore: false,
        orders: items.map(item => ({ ...item, traces: !legacy && round === 1 ? [] : history })) }));
    });
    const manual = () => refreshPlatformParcels(() => {}, "manual", "pinduoduo");
    if (!legacy) {
      assert.equal((await manual()).added, 0);
      await waitForPddImportContinuationsForTest();
    }
    const first = loadState();
    const pending = first.pendingQueries;
    assert.equal(pending.length, legacy ? 3 : 0);
    assert.equal(visibleShipments(first).length, 0);
    assert.equal(first.shipments.length, legacy ? 0 : 3);
    for (const row of first.shipments) {
      assert.equal(row.timeline.semantic, "SHIPPED");
      assert.equal(row.timeline.provider, "pending");
      assert.equal(row.timeline.tracks.length, 0);
    }
    now += 4 * 3_600_000 + 1;
    const retry = mode === "background" ? await refreshPlatformParcels(() => {}, "observe", "pinduoduo", undefined, {
      signal: new AbortController().signal, deadlineAtMs: now + 120_000, isCurrent: () => true,
    }) : await manual();
    assert.equal(round, legacy ? 1 : 2);
    const state = loadState();
    if (mode === "changed") {
      assert.deepEqual(state.shipments.map(row => row.identity.sourceId), [pending[2].waybill]);
      assert.deepEqual(state.pendingQueries.map(row => [row.id, row.createdAtMs]), [[pending[1].id, now]]);
      return;
    }
    assert.equal(retry.added, 3);
    assert.deepEqual(state.pendingQueries, []);
    assert.equal(visibleShipments(state).length, 3);
    for (const row of state.shipments) {
      const before = legacy ? pending.find(item => item.waybill === row.identity.sourceId)
        : first.shipments.find(item => item.identity.id === row.identity.id)?.identity;
      assert.equal(row.identity.createdAtMs, before?.createdAtMs);
      assert.deepEqual(row.timeline.tracks.map(track => track.detail), history.map(track => track.info));
    }
    assert.equal((await manual()).added, 0);
    assert.equal(loadState().shipments.length, 3);
  });
}

for (const mode of ["manual", "pull", "logout", "inactive", "delete"] as const) {
  test("PDD publishes timed imports before serial web continuation: " + mode, async t => {
    const { seedRecognizedCarriers } = await import("./carrier-recognition-seed");
    const sync = await import("../services/platform-parcel-sync");
    const { clearPlatformLogin } = await import("../services/platform-accounts");
    const { registerProjectionViewportHost, setProjectionSceneActive } = await import("../services/projection-viewport");
    const { emptyState, loadState, saveState, visibleShipments } = await import("../services/storage");
    const now = new Date(2026, 8, 8, 14).getTime();
    const start = performance.now();
    t.mock.method(Date, "now", () => now + Math.floor(performance.now() - start));
    const session = login();
    await enableSyntheticGateway(t);
    saveState(emptyState(), now);
    const items = [1, 2, 3].map(i => ({ ...order(i), shippingId: String(1024 + i), traces: history }));
    seedRecognizedCarriers(Object.fromEntries(items.map(item => [item.trackingNumber, "YTO"])), now);
    let stationReads = 0;
    t.mock.method(globalThis, "fetch", async (url: string) => {
      const path = new URL(url).pathname;
      if (path === "/orders.html") return new Response("window.rawData=" + JSON.stringify({ hasMore: false, orders: items }));
      if (path === "/api/express/timeline/public") stationReads++;
      return Response.json({}, { status: 503 });
    });
    const original = globalThis.WebViewController;
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const reads: string[] = [];
    registerProjectionViewportHost({ mount: async () => true, unmount: () => {} });
    Object.assign(globalThis, { WebViewController: class {
      async setCookie() {}
      async addUserScript() { return "fixture"; }
      async loadURL(url: string) {
        if (url.includes("/app/query/")) {
          reads.push(url);
          await blocked;
        }
        return false;
      }
      dispose() {}
    } });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = sync.refreshPlatformParcels(() => {}, mode === "pull" ? "pull" : "manual", "pinduoduo");
    try {
      const outcome = await Promise.race([refresh, new Promise<null>(resolve => {
        timer = setTimeout(() => resolve(null), 1000);
      })]);
      assert.ok(outcome, "foreground synchronization waited for a web provider");
      assert.equal(outcome.added, 3);
      const state = loadState();
      assert.equal(visibleShipments(state).length, 3);
      assert.deepEqual(state.pendingQueries, []);
      assert.equal(reads.length, 1);
      assert.equal(stationReads, 1, "another parcel started Moto before the first web lookup finished");
      if (mode === "logout") clearPlatformLogin("pinduoduo", session.generation);
      if (mode === "inactive") {
        setProjectionSceneActive(false);
        setProjectionSceneActive(true);
      }
      if (mode === "delete") saveState({ ...state, shipments: [] }, Date.now());
    } finally {
      clearTimeout(timer);
      release();
      await refresh;
      await sync.waitForPddImportContinuationsForTest();
      registerProjectionViewportHost(null);
      Object.assign(globalThis, { WebViewController: original });
    }
    assert.equal(reads.length, mode === "manual" || mode === "pull" ? 3 : 1);
    assert.equal(stationReads, reads.length);
    assert.equal(loadState().shipments.length, mode === "delete" ? 0 : 3);
  });
}

test("PDD manual import continues an incomplete preview and keeps its scan when other sources fail", async t => {
  const { reads, row, pending } = await importWithHistory(t, [arrival], [arrival]);
  assert.equal(pending, false);
  assert.deepEqual(reads, [order(1).trackingNumber]);
  assert.deepEqual(row.timeline.tracks.map(node => node.detail), [arrival.info]);
});

test("PDD manual detail retries a single scan with complete product fields and respects the read lease", async t => {
  const { refreshParcelDetailFields, needsParcelDetailFields } = await import("../services/parcel-detail-fields");
  const { hasSinglePddDetailTrack } = await import("../services/shipment-policy");
  const { row, detail, reads, pending } = await importWithHistory(t, [arrival], [arrival], true);
  assert.equal(pending, false);
  assert.equal(hasSinglePddDetailTrack(row), true);
  assert.equal(needsParcelDetailFields(row, true), true);
  assert.equal(needsParcelDetailFields({ ...row, forcedCompletedAtMs: Date.now() }, true), false);
  const automatic = { ...row, identity: { ...row.identity, manuallyAdded: false } };
  assert.equal(hasSinglePddDetailTrack(automatic), false);
  assert.equal(needsParcelDetailFields(automatic), false);
  // Dispatch is now known. Detail reads can refresh its ETA independently of a history repair.
  assert.equal(needsParcelDetailFields(automatic, true), true);
  detail.push(pickup);
  const update = await refreshParcelDetailFields(row, () => true);
  assert.deepEqual(update?.shipment.timeline.tracks.map(node => node.detail), history.map(node => node.info));
  assert.equal(hasSinglePddDetailTrack(update!.shipment), false);
  assert.equal(needsParcelDetailFields(update!.shipment), false);
  assert.equal(needsParcelDetailFields(update!.shipment, true), true);
  assert.equal(await refreshParcelDetailFields(row, () => true), undefined);
  assert.deepEqual(reads, Array(2).fill(order(1).trackingNumber));
});

test("PDD manual import keeps a list scan when no usable detail returns", async t => {
  const { reads, row } = await importWithHistory(t, [arrival], [{ time: "invalid", info: "No event" }]);
  assert.deepEqual(reads, [order(1).trackingNumber]);
  assert.deepEqual(row.timeline.tracks.map(node => node.detail), [arrival.info]);
});

test("PDD manual import asks Moto after a one-scan signing and uses its same-time station dispatch", async t => {
  const { selectShipmentDetailPresentation } = await import("../services/shipment-policy");
  const { shipmentDetailPresentationStatus, shipmentPresentationStatus } = await import("../services/status");
  const { providers, row } = await importWithHistory(t, [arrival], [arrival], false, true);
  assert.deepEqual(providers, ["source", "public"]);
  const shown = selectShipmentDetailPresentation(row);
  assert.equal(shipmentPresentationStatus(row).text, "待上门");
  assert.equal(shipmentDetailPresentationStatus(row, shown).text, "待上门");
  assert.deepEqual(shown.tracks.map(node => node.detail), [arrival.info]);
  assert.equal(shown.latestDetail, arrival.info);
});

test("late PDD station status cannot cross a shipping ID change on the same order", async t => {
  const { loadState, saveState } = await import("../services/storage");
  const { providers, row } = await importWithHistory(t, [arrival], [arrival], false, true, arrival, () => {
    const state = loadState();
    saveState({ ...state, shipments: state.shipments.map(entry => ({
      ...entry, pddImport: { ...entry.pddImport!, shippingId: "9999" },
    })) }, Date.now());
  });
  assert.deepEqual(providers, ["source", "public"]);
  assert.equal(row.pddImport?.shippingId, "9999");
  assert.notEqual(row.timeline.normalizedStatus?.code, "STA_DELIVERING");
});

test("A complete PDD list does not suppress a manual status lookup", async t => {
  const { row, reads, providers } = await importWithHistory(t, history, [], false, true);
  assert.deepEqual(reads, []);
  assert.deepEqual(providers, ["source", "public"]);
  assert.equal(row.timeline.normalizedStatus?.code, "STA_DELIVERING");
});

test("opening a frozen single-scan PDD import corrects its status and keeps the aligned history on reopen", async t => {
  const { needsDetailEntryQuery, selectShipmentDetailPresentation, signedRefreshFrozen } = await import("../services/shipment-policy");
  const { shipmentDetailPresentationStatus, shipmentPresentationStatus } = await import("../services/status");
  const { loadState, recordShipmentDetailSelection } = await import("../services/storage");
  const { refreshShipmentById } = await import("../services/sync");
  const { row, providers } = await importWithHistory(t, [arrival], [arrival], true, true);
  assert.deepEqual(providers, ["source"]);
  assert.equal(signedRefreshFrozen(row), true);
  assert.equal(shipmentPresentationStatus(row).text, "已签收");
  assert.equal(selectShipmentDetailPresentation(row).tracks.length, 1);
  assert.equal(needsDetailEntryQuery({ ...row, forcedCompletedAtMs: Date.now() }), false);
  assert.equal(needsDetailEntryQuery({ ...row, pddImport: undefined }), false);
  const fromCloud = { ...row, pddImport: undefined, pddCloudOrigin: { waybill: row.timeline.waybill, waybillGeneration: 0 } };
  assert.equal(needsDetailEntryQuery(fromCloud), true);
  assert.equal(needsDetailEntryQuery({ ...fromCloud, waybillReuseAtMs: Date.now() }), false);
  assert.equal(needsDetailEntryQuery({ ...row, identity: { ...row.identity, manuallyAdded: false } }), false);
  assert.equal(needsDetailEntryQuery(row), true, "the cached signing must not block the first manual history repair");
  recordShipmentDetailSelection(row.identity.id);
  await refreshShipmentById(row.identity.id, { trigger: "detail_open", includeKdniaoFallback: true });
  assert.deepEqual(providers, ["source", "public"]);
  recordShipmentDetailSelection(row.identity.id);
  const saved = loadState().shipments[0]!;
  const shown = selectShipmentDetailPresentation(saved);
  assert.equal(shipmentPresentationStatus(saved).text, "待上门");
  assert.equal(shipmentDetailPresentationStatus(saved, shown).text, "待上门");
  assert.deepEqual(shown.tracks.map(node => node.detail), [arrival.info]);
  assert.equal(shown.latestDetail, arrival.info);
  assert.equal(needsDetailEntryQuery(saved), false);
});

test("opening an old PDD import preserves a signing later than the station dispatch", async t => {
  const { needsDetailEntryQuery, selectShipmentDetailPresentation } = await import("../services/shipment-policy");
  const { shipmentDetailPresentationStatus, shipmentPresentationStatus } = await import("../services/status");
  const { loadState } = await import("../services/storage");
  const { refreshShipmentById } = await import("../services/sync");
  const signed = { time: "2026-09-08 11:10:00", info: "Synthetic parcel delivered" };
  const { row, providers } = await importWithHistory(t, [arrival], [arrival], true, true, signed);
  assert.equal(needsDetailEntryQuery(row), true);
  await refreshShipmentById(row.identity.id, { trigger: "detail_open", includeKdniaoFallback: true });
  const saved = loadState().shipments[0]!;
  const shown = selectShipmentDetailPresentation(saved);
  assert.equal(shipmentPresentationStatus(saved).text, "已签收");
  assert.equal(shipmentDetailPresentationStatus(saved, shown).text, "已签收");
  assert.equal(shown.statusEventAtMs, Date.parse("2026-09-08T11:10:00+08:00"));
  assert.deepEqual(providers, ["source", "public"]);
});

test("a failed free lookup leaves the signed scan for the matching PDD detail read", async t => {
  const { refreshParcelDetailFields, needsParcelDetailFields } = await import("../services/parcel-detail-fields");
  const { refreshShipmentById } = await import("../services/sync");
  const { loadState } = await import("../services/storage");
  const { row, providers, reads, detail } = await importWithHistory(t, [arrival], [arrival], true, "offline");
  await refreshShipmentById(row.identity.id, { trigger: "detail_open", includeKdniaoFallback: true });
  const cached = loadState().shipments[0]!;
  assert.deepEqual(providers, ["source", "public"]);
  assert.equal(cached.timeline.tracks.length, 1);
  assert.equal(needsParcelDetailFields(cached, true), true);
  assert.equal(reads.length, 2);
  assert.equal(await refreshParcelDetailFields(cached, () => true), undefined);
  detail.push(pickup);
  const update = await refreshParcelDetailFields(cached, () => true, loadState, undefined, true);
  assert.equal(update?.shipment.manualTimelines?.find(timeline => timeline.provider === "pdd_h5")?.tracks.length, 2);
  assert.equal(await refreshParcelDetailFields(cached, () => true), undefined);
  assert.equal(reads.length, 3);
});

function carrierWebReads(t: TestContext, reads: string[], before: number) {
  const attempts: number[] = [];
  const priorController = globalThis.WebViewController;
  t.after(() => { globalThis.WebViewController = priorController; });
  globalThis.WebViewController = class {
    async setCookie() {}
    async addUserScript() { return "fixture"; }
    async loadURL(url: string) {
      if (url.includes("/app/query/")) attempts.push(reads.length - before);
      return false;
    }
    dispose() {}
  } as unknown as typeof WebViewController;
  return attempts;
}

test("a fresh complete timeline from the linked PDD session satisfies the manual H5 step", async t => {
  const { refreshShipmentById } = await import("../services/sync");
  const { loadState } = await import("../services/storage");
  const { row, detail, reads, advanceTo, providers } = await importWithHistory(t, shippedHistory, [...shippedHistory], false, "shipped");
  providers.length = 0;
  const before = reads.length;
  advanceTo(Date.parse("2026-09-08T16:00:00+08:00"));
  detail.splice(0, detail.length,
    { time: "2026-09-08 15:00:00", info: arrival.info, traceStatusTip: "派送中" },
    { time: "2026-09-08 14:30:00", info: "快件已揽收", traceStatusTip: "已揽收" });
  const attempts = carrierWebReads(t, reads, before);
  let started = 0;
  await refreshShipmentById(row.identity.id, { trigger: "detail_pull", forceManualRefresh: true,
    includeKdniaoFallback: true, onPddDetailRead: () => { started++; } });
  const refreshed = loadState().shipments[0];
  assert.equal(started, 1);
  assert.deepEqual(providers, ["public"]);
  assert.deepEqual(reads.slice(before), [order(1).trackingNumber]);
  assert.equal(refreshed?.timeline.provider, "pdd_h5");
  assert.equal(refreshed?.timeline.semantic, "DELIVERY");
  assert.deepEqual(refreshed?.timeline.tracks.slice(0, 2).map(track => track.timeText), detail.map(track => track.time));
  assert.deepEqual(attempts, []);
});

test("PDD order stages alone continue to the carrier H5, as does a missing PDD login", async t => {
  const { refreshWebTimeline } = await import("../services/sync/h5-capture");
  const { clearPlatformLogin } = await import("../services/platform-accounts");
  const { row, reads, detail, advanceTo } = await importWithHistory(t, shippedHistory, [...shippedHistory], false, "shipped");
  const before = reads.length;
  const attempts = carrierWebReads(t, reads, before);
  detail.splice(0, detail.length, { ...shippedHistory[0], traceStatusTip: "已发货" }, ...shippedHistory.slice(1));
  const refresh = () => refreshWebTimeline(row, Date.now() + 15_000);
  await refresh();
  assert.deepEqual(attempts, [1]);
  clearPlatformLogin("pinduoduo", platformSession("pinduoduo")!.generation);
  advanceTo(Date.now() + 31 * 60_000);
  await refresh();
  assert.deepEqual(attempts, [1, 1]);
  assert.deepEqual(reads.slice(before), [order(1).trackingNumber]);
});

test("an incomplete linked PDD read reports the carrier stage that actually ran", async t => {
  const { refreshShipmentById } = await import("../services/sync");
  const { readDiagnostics, setDiagnosticsEnabled } = await import("../services/logger");
  const { row, detail, reads, advanceTo } = await importWithHistory(t, shippedHistory, [...shippedHistory], false, "shipped");
  advanceTo(Date.parse("2026-09-08T16:00:00+08:00"));
  detail.splice(0, detail.length, { ...shippedHistory[0], traceStatusTip: "已发货" }, ...shippedHistory.slice(1));
  const attempts = carrierWebReads(t, reads, reads.length);
  setDiagnosticsEnabled(true);
  t.after(() => { setDiagnosticsEnabled(false); });
  await refreshShipmentById(row.identity.id, { trigger: "detail_pull", forceManualRefresh: true });
  assert.deepEqual(attempts, [1]);
  const result = readDiagnostics().find(entry => entry.event === "detail.refresh.stage_failed" &&
    entry.details.timelineProvider === "k100_h5");
  assert.equal(result?.details.stage, "k100_h5");
});

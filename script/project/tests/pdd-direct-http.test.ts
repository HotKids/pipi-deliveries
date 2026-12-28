import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { memory } from "./state-storage-mock";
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
  listed: typeof history, detail: typeof history, background = false, station: boolean | "offline" = false, signing = arrival,
  onStationRead?: () => void) {
  const { seedRecognizedCarriers } = await import("./carrier-recognition-seed");
  const { refreshPlatformParcels, waitForPddImportContinuationsForTest } = await import("../services/platform-parcel-sync");
  const { emptyState, loadState, saveState } = await import("../services/storage");
  const now = new Date(2026, 8, 8, 14).getTime();
  t.mock.method(Date, "now", () => now);
  login();
  saveState(emptyState(), now);
  const item = { ...order(1), timeForecast: { timeForecastDesc: "预计明天送达" }, traces: listed };
  seedRecognizedCarriers({ [item.trackingNumber]: "YTO" }, now);
  const reads: string[] = [];
  const providers: string[] = [];
  if (station) await enableSyntheticGateway(t);
  let pending = false;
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
  assert.equal(result.added, 1);
  assert.deepEqual(saved.pendingQueries, []);
  const row = saved.shipments[0]!;
  assert.equal(row.identity.manuallyAdded, true);
  assert.equal(row.pddImport?.orderId, item.orderSn);
  return { reads, pending, row, detail, providers };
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

for (const mode of ["manual", "background", "changed"] as const) {
  test("PDD retries pending imports without duplicating or resurrecting parcels: " + mode, async t => {
    const { seedRecognizedCarriers } = await import("./carrier-recognition-seed");
    const { refreshPlatformParcels } = await import("../services/platform-parcel-sync");
    const { emptyState, loadState, saveState, visibleShipments, removePendingQuery, upsertPendingQuery } = await import("../services/storage");
    let now = new Date(2026, 8, 8, 12).getTime();
    t.mock.method(Date, "now", () => now);
    login();
    saveState(emptyState(), now);
    const items = [1, 2, 3].map(i => ({ ...order(i), shippingId: String(1024 + i) }));
    seedRecognizedCarriers(Object.fromEntries(items.map(item => [item.trackingNumber, "YTO"])), now);
    let round = 0;
    t.mock.method(globalThis, "fetch", async (url: string) => {
      if (new URL(url).pathname !== "/orders.html") return Response.json({}, { status: 503 });
      round++;
      if (mode === "changed" && round === 2) {
        const [deleted, replaced] = loadState().pendingQueries;
        removePendingQuery(deleted.id, now);
        upsertPendingQuery({ ...replaced, createdAtMs: now, lastAttemptAtMs: now }, now);
      }
      return new Response("window.rawData=" + JSON.stringify({ hasMore: false,
        orders: items.map(item => ({ ...item, traces: round === 1 ? [] : history })) }));
    });
    const manual = () => refreshPlatformParcels(() => {}, "manual", "pinduoduo");
    assert.equal((await manual()).added, 0);
    const pending = loadState().pendingQueries;
    assert.equal(pending.length, 3);
    assert.equal(visibleShipments(loadState()).length, 0);
    now += 4 * 3_600_000 + 1;
    const retry = mode === "background" ? await refreshPlatformParcels(() => {}, "observe", "pinduoduo", undefined, {
      signal: new AbortController().signal, deadlineAtMs: now + 120_000, isCurrent: () => true,
    }) : await manual();
    assert.equal(round, 2);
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
      assert.equal(row.identity.createdAtMs, pending.find(item => item.waybill === row.identity.sourceId)?.createdAtMs);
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
  const { row, detail, reads, pending } = await importWithHistory(t, [arrival], [arrival], true);
  assert.equal(pending, false);
  assert.equal(needsParcelDetailFields(row, true), true);
  assert.equal(needsParcelDetailFields({ ...row, forcedCompletedAtMs: Date.now() }, true), false);
  assert.equal(needsParcelDetailFields({ ...row, identity: { ...row.identity, manuallyAdded: false } }, true), false);
  detail.push(pickup);
  const update = await refreshParcelDetailFields(row, () => true);
  assert.deepEqual(update?.shipment.timeline.tracks.map(node => node.detail), history.map(node => node.info));
  assert.equal(needsParcelDetailFields(update!.shipment, true), false);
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
  assert.equal(shown.tracks.length, 2);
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

test("opening a frozen single-scan PDD import repairs its status and history and survives reopening", async t => {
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
  assert.equal(shown.tracks.length, 2);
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
  detail.push(pickup);
  const update = await refreshParcelDetailFields(cached, () => true);
  assert.equal(update?.shipment.manualTimelines?.find(timeline => timeline.provider === "pdd_h5")?.tracks.length, 2);
  assert.equal(await refreshParcelDetailFields(cached, () => true), undefined);
  assert.equal(reads.length, 2);
});

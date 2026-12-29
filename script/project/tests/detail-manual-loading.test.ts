import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { runInNewContext } from "node:vm";
import { jdRiskControlRetryText } from "../services/express-toast-copy";
import type { AccountOrderProjectionDiagnostics } from "../services/account-order-projection";

// Exercise the owning page's actual async closure without pretending to render the iOS host.
const page = readFileSync(new URL("../pages/DetailPage.tsx", import.meta.url), "utf8");
function capture(pattern: RegExp): string {
  const match = page.match(pattern);
  assert.ok(match, `Page seam is missing: ${pattern}`);
  return match[1]!;
}
const initialLoading = capture(/const \[loadingManualDetail, setLoadingManualDetail\] = useState\(\s*([\s\S]*?),\s*\);/);
const statusExpression = capture(/const statusText = ([\s\S]*?);/);
const emptyExpression = capture(/\{(loadingManualDetail \? MANUAL_QUERY_IN_FLIGHT_TEXT : "暂无物流信息")\}/);
const pendingText = capture(/const MANUAL_QUERY_IN_FLIGHT_TEXT = "([^"]+)"/);
const refreshStart = page.indexOf("  function refresh(forceManualRefresh");
const refreshEnd = page.indexOf("  async function copyWaybill()", refreshStart);
assert.ok(refreshStart >= 0 && refreshEnd > refreshStart);
const refreshSource = stripTypeScriptTypes(page.slice(refreshStart, refreshEnd));
const presentationSource = stripTypeScriptTypes(capture(/  (function showShipment\([\s\S]*?)\n  const cloudAbortRef/));
const cleanup = capture(/return \(\) => \{\s*(refreshGenerationRef\.current \+= 1;[\s\S]*?)\s*\};\s*\}, \[props\.shipment\.identity\.id\]\);/);

function deferred() {
  let resolve!: (value: any) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<any>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function shipment(semantic = "UNKNOWN", tracks: any[] = []) {
  return { identity: { id: "manual:synthetic" }, timeline: { semantic, tracks } };
}
function pageHarness(seed = shipment()) {
  const network = deferred();
  const state = { loading: false, shipment: seed, notices: [] as string[], updates: 0, calls: 0 };
  let signal: AbortSignal | undefined;
  let onPreview: ((value: any) => void) | undefined;
  const context: any = {
    props: {
      shipment: seed,
      refreshOnAppear: "manual_submit",
      manualPreview: { shipment: seed, roundComplete: false },
      onStateChange: () => { state.updates++; },
    },
    shipment: seed,
    cloudLifecycle: seed.identity.id,
    shipmentLifecycleKey: (value: any) => value.identity.id,
    imageScope: seed.identity.id,
    imageDownloadScope: "",
    needsParcelDetailFields: () => false,
    isJdExpressParcel: () => false,
    animateSmooth: (_duration: number, update: () => void) => update(),
    syncedInternational: false,
    readOwnerState: () => ({ bindings: [] }),
    refreshCloudMetadata: async () => {},
    shouldRequestDetailProductImage: () => false,
    loadState: () => ({ bindings: [] }),
    AbortController,
    refreshGenerationRef: { current: 0 },
    refreshInFlightRef: { current: null },
    refreshAbortRef: { current: null },
    productImageRequestRef: { current: null },
    pullInFlightRef: { current: null },
    joinedJdPullRef: { current: false },
    detailEntryRef: { current: undefined },
    displayTracks: seed.timeline.tracks,
    pendingWhileScrolling: { current: { moving: false } },
    setNotice: (text: string) => { state.notices.push(text); },
    setLoadingManualDetail: (value: boolean) => { state.loading = value; },
    setShipment: (update: (value: any) => any) => { state.shipment = update(state.shipment); },
    setCloud: () => {},
    preferNewerShipment: (_old: any, next: any) => next,
    continueManualShipmentPreview: (_preview: any, options: any) => {
      state.calls++;
      signal = options.signal;
      onPreview = options.onPreview;
      return network.promise;
    },
    refreshShipmentById: () => { throw new Error("Initial preview must use continuation"); },
    hasActiveAccountOrderProjection: () => false,
    isJingDongSourceShipment: () => false,
    unprojectedAccountOrder: () => false,
    selectShipmentDetailTimeline: (value: any) => value.timeline,
    manualPreviewNeedsDetailRefresh: (value: any) => value.timeline.complete !== true,
    isProviderErrorDetail: () => false,
    manualDetailRefreshToast: (refreshed: boolean, usable: boolean) => refreshed && usable ? "success" : "empty",
    detailPullToast: () => "pull",
    jdRiskControlRetryText,
    EXPRESS_TOAST_COPY: { detailRefreshFailed: "failed" },
    diagnosticErrorDetails: () => ({ errorCategory: "unexpected" }),
    writeDiagnostic: () => {},
  };
  state.loading = runInNewContext(initialLoading, context);
  context.setImageDownloadScope = (value: string) => { context.imageDownloadScope = value; };
  const { refresh, finishDetailOpening } = runInNewContext(
    `${presentationSource}\n${refreshSource}\n({ refresh, finishDetailOpening });`, context);
  const labels = () => {
    const expressions = {
      loadingManualDetail: state.loading,
      presentationStatus: {
        semantic: state.shipment.timeline.semantic,
        text: state.shipment.timeline.semantic === "UNKNOWN" ? "暂无状态" : "运输中",
      },
      MANUAL_QUERY_IN_FLIGHT_TEXT: pendingText,
    };
    return {
      status: runInNewContext(statusExpression, expressions),
      empty: state.shipment.timeline.tracks.length ? null : runInNewContext(emptyExpression, expressions),
    };
  };
  return { state, network, refresh, finishDetailOpening, labels,
    context,
    scrollPhase: (phase: string) => runInNewContext("onScrollPhaseChange('idle', phase)", { ...context, phase }),
    preview: (value: any) => onPreview?.(value),
    unmount: () => runInNewContext(cleanup, context),
    aborted: () => signal?.aborted,
  };
}

{
  const current = shipment("TRANSIT", [{ detail: "Cached track" }]);
  const next = shipment("TRANSIT", [{ detail: "New track" }]);
  const page = pageHarness(current);
  const opening = page.refresh(false);
  page.scrollPhase("interacting");
  page.preview(next);
  assert.equal(page.state.shipment, current, "a preview must not move visible rows while scrolling");
  page.scrollPhase("idle");
  assert.equal(page.state.shipment, next, "the latest preview becomes visible when scrolling ends");
  page.unmount();
  page.network.resolve({ shipment: next, state: {}, refreshed: true });
  await opening;
}

// Opening and pulling are different operations, but repeated pulls share the same continuation.
for (const entryFails of [false, true]) for (const unprojectedJd of [false, true]) {
  const page = pageHarness(shipment("TRANSIT", [{ detail: "Cached event" }]));
  page.context.props.refreshOnAppear = "detail_open";
  page.context.props.manualPreview = null;
  page.context.isJingDongSourceShipment = () => unprojectedJd;
  page.context.unprojectedAccountOrder = () => unprojectedJd;
  const calls: any[] = [];
  const entry = deferred();
  const pull = deferred();
  page.context.refreshShipmentById = (_id: string, options: any) => {
    calls.push(options);
    return options.trigger === "detail_open" ? entry.promise : pull.promise;
  };
  const opening = page.refresh(false);
  const pulling = page.refresh(true);
  assert.equal(page.refresh(true), pulling);
  assert.equal(calls.length, 1);
  const observation = { fingerprint: "same-request", gaveTimeline: !entryFails };
  entry.resolve({ shipment: page.state.shipment, state: {}, refreshed: false,
    querySucceeded: !entryFails, detailEntry: observation });
  await opening;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 2);
  assert.equal(calls[1].trigger, "detail_pull");
  assert.equal(calls[1].detailEntry, observation, "failed entry outcomes travel to pull too");
  assert.equal(page.refresh(true), page.context.pullInFlightRef.current);
  const noticesBeforePull = page.state.notices.filter(Boolean).length;
  pull.resolve({ shipment: page.state.shipment, state: {}, refreshed: false, querySucceeded: false });
  await pulling;
  // User default #10 / audit R3 (2026-09-25): with a cached timeline on screen a failed pull is
  // silent — neither 「轨迹更新失败」 nor a misleading 「当前轨迹已是最新」.
  assert.equal(page.state.notices.filter(Boolean).length, noticesBeforePull,
    "a failed pull over cached content is silent");
}

// A pull during actual JD capture reuses it, including failure, without queuing a second load.
for (const captureFails of [false, true]) {
  const page = pageHarness(shipment("TRANSIT", [{ detail: "Cached JD event" }]));
  page.context.props.refreshOnAppear = "detail_open";
  page.context.props.manualPreview = null;
  page.context.hasActiveAccountOrderProjection = () => true;
  page.context.isJingDongSourceShipment = () => true;
  page.context.unprojectedAccountOrder = () => true;
  const capture = deferred();
  let calls = 0;
  page.context.refreshShipmentById = () => { calls++; return capture.promise; };
  const opening = page.refresh(false);
  assert.equal(page.refresh(true), opening);
  assert.equal(page.refresh(true), opening);
  if (captureFails) capture.reject(new Error("JD capture timeout"));
  else capture.resolve({ shipment: page.state.shipment, state: {}, refreshed: false, querySucceeded: false });
  await opening;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 1, "a joined gesture never adds a capture when the first one ends");
}

// A pull joining the page's entry still receives fresh or persisted risk-control remaining time.
for (const freshRisk of [true, false]) {
  const page = pageHarness(shipment("TRANSIT", [{ detail: "Cached JD event" }]));
  page.context.props.refreshOnAppear = "detail_open";
  page.context.props.manualPreview = null;
  page.context.hasActiveAccountOrderProjection = () => true;
  const capture = deferred();
  page.context.refreshShipmentById = () => capture.promise;
  const opening = page.refresh(false);
  assert.equal(page.refresh(true), opening);
  capture.resolve({ shipment: page.state.shipment, state: {}, refreshed: false, querySucceeded: false,
    ...(freshRisk ? { expressToast: "jdRiskControl" } : {}), expressToastRemainingMs: 60_001 });
  await opening;
  assert.equal(page.state.notices.at(-1), "京东风控中，请在 2 分钟后重试");
}

// A pull that throws is silent over cached content too, and reports the failure without it.
for (const [tracks, expected] of [[[{ detail: "Cached event" }], 0], [[], 1]] as const) {
  const page = pageHarness(shipment("TRANSIT", [...tracks]));
  page.context.props.refreshOnAppear = "detail_open";
  page.context.props.manualPreview = null;
  page.context.refreshShipmentById = async () => { throw new Error("synthetic pull failure"); };
  const shown = () => page.state.notices.filter(Boolean).length; // setNotice("") only clears the toast
  const before = shown();
  await page.refresh(true);
  assert.equal(shown() - before, expected,
    `thrown pull with ${tracks.length} cached tracks: ${JSON.stringify(page.state.notices)}`);
}

// A blocked pull reports the remaining risk-control time even while cached history is visible.
{
  assert.equal(jdRiskControlRetryText(60_001), "京东风控中，请在 2 分钟后重试");
  assert.equal(jdRiskControlRetryText(1), "京东风控中，请在 1 分钟后重试");
  const page = pageHarness(shipment("TRANSIT", [{ detail: "Cached JD event" }]));
  page.context.props.refreshOnAppear = "detail_open";
  page.context.props.manualPreview = null;
  page.context.refreshShipmentById = async () => ({ shipment: page.state.shipment, state: {},
    refreshed: false, querySucceeded: false, expressToast: "jdRiskControl", expressToastRemainingMs: 60_001 });
  await page.refresh(true);
  assert.equal(page.state.notices.at(-1), "京东风控中，请在 2 分钟后重试");
}

// Without any timeline to show, a failed pull still reports the failure.
{
  const page = pageHarness(shipment("TRANSIT", []));
  page.context.props.refreshOnAppear = "detail_open";
  page.context.props.manualPreview = null;
  page.context.refreshShipmentById = async () =>
    ({ shipment: page.state.shipment, state: {}, refreshed: false, querySucceeded: false });
  await page.refresh(true);
  assert.equal(page.state.notices.at(-1), "failed", "no cached content: the failure is reported");
}

// A primary provider may finish while its peer is still pending after an empty Picker.
{
  const page = pageHarness();
  const pending = page.refresh();
  page.preview(shipment("TRANSIT", [{ detail: "First usable provider result" }]));
  assert.deepEqual(page.labels(), { status: "运输中", empty: null });
  assert.equal(page.state.loading, true);
  assert.equal(page.state.updates, 0, "preview is local to this detail page");
  const full = shipment("TRANSIT", [{ detail: "Full history" }]);
  (full.timeline as any).complete = true;
  page.preview(full);
  assert.equal(page.state.loading, false, "a complete preview no longer needs a loading footer");
  page.network.resolve({ shipment: full, state: {}, refreshed: true });
  await pending;
  assert.equal(page.state.updates, 1);
}

// The logged Picker-empty interval starts on the very first render, before any effect runs.
{
  const page = pageHarness();
  assert.deepEqual(page.labels(), { status: "查询中", empty: "查询中" });
  const first = page.refresh();
  assert.equal(page.refresh(), first, "a repeated refresh joins the existing round");
  assert.equal(page.state.calls, 1);
  assert.deepEqual(page.labels(), { status: "查询中", empty: "查询中" });
  page.network.resolve({ shipment: shipment("TRANSIT", [{ detail: "快件运输中" }]), state: {}, refreshed: true });
  await first;
  assert.deepEqual(page.labels(), { status: "运输中", empty: null });
  assert.equal(page.state.loading, false);
  assert.equal(page.state.updates, 1);
}

// A partial Picker result stays visible while enrichment is pending.
{
  const page = pageHarness(shipment("TRANSIT", [{ detail: "快件运输中" }]));
  const pending = page.refresh();
  assert.deepEqual(page.labels(), { status: "运输中", empty: null });
  page.network.resolve({ shipment: shipment("TRANSIT", [{ detail: "节点一" }, { detail: "节点二" }]), state: {}, refreshed: true });
  await pending;
  assert.equal(page.state.shipment.timeline.tracks.length, 2);
  assert.equal(page.state.loading, false);
}

for (const fails of [false, true]) {
  const page = pageHarness();
  const pending = page.refresh();
  if (fails) page.network.reject(new Error("synthetic failure"));
  else page.network.resolve({ shipment: shipment(), state: {}, refreshed: false });
  await pending;
  assert.equal(page.state.loading, false);
  assert.deepEqual(page.labels(), { status: "暂无状态", empty: "暂无物流信息" });
  assert.equal(page.state.notices.at(-1), fails ? "failed" : "empty");
}

// Leaving the page aborts the round and fences every late UI write, including loading cleanup.
{
  const page = pageHarness();
  const pending = page.refresh();
  const notices = page.state.notices.length;
  page.unmount();
  assert.equal(page.aborted(), true);
  page.preview(shipment("TRANSIT", [{ detail: "Late preview" }]));
  assert.equal(page.state.shipment.timeline.semantic, "UNKNOWN");
  page.network.resolve({ shipment: shipment("TRANSIT", [{ detail: "late" }]), state: {}, refreshed: true });
  await pending;
  assert.equal(page.state.updates, 0);
  assert.equal(page.state.notices.length, notices);
  assert.equal(page.state.shipment.timeline.semantic, "UNKNOWN");
  assert.equal(page.state.loading, true, "unmounted state must not be updated by finally");
}

// A gesture queued during the account query remains explicit if the entry later starts a capture.
// Exercise the page closure and real sync state transitions; only provider responses are synthetic.
{
  const { memory, NOW } = await import("./state-storage-mock");
  const { parseAccountSyncResponse } = await import("../services/account-parser");
  const { parcelToShipment } = await import("../services/account-sync");
  const { OperationTimeoutError } = await import("../services/deadline");
  const { emptyState, loadState, saveState } = await import("../services/storage");
  const { saveOrderProjectionReferences } = await import("../services/routes");
  const { runProjectionAwareShipmentRefreshForTesting, hasActiveAccountOrderProjection } =
    await import("../services/sync");
  const realNow = Date.now;
  const realFetch = globalThis.fetch;
  Date.now = () => NOW;
  globalThis.fetch = async () => { throw new Error("Unexpected network in detail continuation test"); };
  Object.assign(globalThis, { Widget: { reloadAll() {} }, Notification: { schedule: async () => {} } });
  try {
    for (const riskControl of [false, true]) {
      memory.clear();
      const order = "3999999000000006";
      const phone = "13800009996";
      const route = "https://u.jd.com/forward?synthetic=detail-continuation";
      const parcel = parseAccountSyncResponse("interface5", { code: 0, data: { expressList: [{
        mailNo: order, provider: "JingDong", cpCode: "JDKD", name: "京东商品快递", phone, stateNum: 103,
        details: [{ time: "2026-09-08 13:00:00", desc: "您的订单已出库" }],
        jumpList: [{ type: "h5", link: route }],
      }] } })[0]!;
      const row = parcelToShipment(parcel, [phone], NOW)!;
      saveState({ ...emptyState(), shipments: [row],
        bindings: [{ source: "interface5", phone, boundAtMs: NOW - 86400000 }] }, NOW);
      saveOrderProjectionReferences([{ ownerId: row.identity.id, source: "interface5", url: route }], NOW);
      const page = pageHarness(row);
      page.context.props.refreshOnAppear = "detail_open";
      page.context.props.manualPreview = null;
      page.context.isJingDongSourceShipment = () => true;
      page.context.unprojectedAccountOrder = () => true;
      page.context.hasActiveAccountOrderProjection = () => hasActiveAccountOrderProjection(row.identity.id);
      const query = deferred();
      let accountQueries = 0;
      let captures = 0;
      const captureActivity: boolean[] = [];
      const triggers: string[] = [];
      page.context.refreshShipmentById = (id: string, options: any) => {
        triggers.push(options.trigger);
        return runProjectionAwareShipmentRefreshForTesting(id, { ...options, deadlineAtMs: NOW + 30000 }, {
          refreshAccountParcel: async () => { accountQueries++; await query.promise; return null; },
          projectAccountOrderWithCarrier: async (_parcel, _pageDeadline, _recognitionDeadline, observe) => {
            captures++;
            captureActivity.push(hasActiveAccountOrderProjection(row.identity.id));
            if (riskControl) observe?.({ unionResponseStatuses: "403", riskControlSeen: true } as
              AccountOrderProjectionDiagnostics);
            throw new OperationTimeoutError("Synthetic JD page timeout");
          },
          queryManualForSource: async () => ({ shipment: null, pending: null, routeUrl: "" }),
          refreshWebTimeline: async () => null,
        });
      };
      const opened = page.refresh(false);
      for (let i = 0; i < 20 && !accountQueries; i++) await new Promise(resolve => setImmediate(resolve));
      assert.equal(accountQueries, 1);
      assert.equal(hasActiveAccountOrderProjection(row.identity.id), false);
      const pulled = page.refresh(true);
      assert.notEqual(pulled, opened);
      assert.equal(page.refresh(true), pulled);
      query.resolve();
      await pulled;
      assert.deepEqual(triggers, ["detail_open", "detail_pull"]);
      assert.equal(accountQueries, 1, "the explicit pull retains the entry query observation");
      assert.equal(captures, riskControl ? 1 : 2,
        "a queued explicit retry bypasses ordinary rest, but never a new risk-control answer");
      assert.deepEqual(captureActivity, riskControl ? [true] : [true, true]);
      assert.equal(hasActiveAccountOrderProjection(row.identity.id), false);
      const retry = loadState().shipments[0]?.identity.orderProjectionRetry;
      assert.equal(retry?.failedAtMs, NOW);
      assert.equal(Boolean(retry?.riskControlAtMs), riskControl);
      if (riskControl) assert.equal(page.state.notices.at(-1), jdRiskControlRetryText(3600000));
    }
  } finally {
    Date.now = realNow;
    globalThis.fetch = realFetch;
  }
}

{
  const page = pageHarness(shipment("TRANSIT", [{ detail: "Cached event" }]));
  page.context.props.refreshOnAppear = "detail_open";
  page.context.props.persistedShipment = true;
  page.context.props.manualPreview = null;
  page.context.needsParcelDetailFields = () => true;
  page.context.shouldRequestDetailProductImage = () => true;
  const calls: string[] = [];
  const fields = deferred();
  const cloud = deferred();
  const next = { shipment: page.state.shipment, state: {}, refreshed: true };
  page.context.refreshShipmentById = (_id: string, options: any) => {
    calls.push(options.trigger);
    return options.trigger === "detail_open" ? page.network.promise : Promise.resolve(next);
  };
  page.context.refreshParcelDetailFields = () => { calls.push("fields"); return fields.promise; };
  page.context.refreshCloudMetadata = () => { calls.push("cloud"); return cloud.promise; };

  const trajectory = page.refresh(false);
  const opening = page.finishDetailOpening(new AbortController().signal);
  assert.deepEqual(calls, ["detail_open"]);
  assert.equal(page.context.imageDownloadScope, "");

  page.network.resolve(next);
  await trajectory;
  assert.deepEqual(calls, ["detail_open", "fields", "cloud"]);
  fields.resolve(undefined);
  await Promise.resolve();
  assert.equal(page.context.imageDownloadScope, "");
  cloud.resolve(undefined);
  await opening;
  assert.deepEqual(calls, ["detail_open", "fields", "cloud", "product_image"]);
  assert.equal(page.context.imageDownloadScope, page.context.imageScope);
}

// 2026-11-20 review, part 3 rule 4: an international Watch detail opens with the shared cloud metadata
// read and its image scope, without the domestic shopping-platform fields.
{
  const page = pageHarness(shipment("TRANSIT", [{ detail: "Cached event" }]));
  page.context.props.refreshOnAppear = "detail_open";
  page.context.props.persistedShipment = true;
  page.context.props.manualPreview = null;
  page.context.syncedInternational = true;
  page.context.needsParcelDetailFields = () => true;
  const calls: string[] = [];
  const cloud = deferred();
  const next = { shipment: page.state.shipment, state: {}, refreshed: true };
  page.context.refreshShipmentById = (_id: string, options: any) => {
    calls.push(options.trigger);
    return options.trigger === "detail_open" ? page.network.promise : Promise.resolve(next);
  };
  page.context.refreshParcelDetailFields = () => { calls.push("fields"); return Promise.resolve(undefined); };
  page.context.refreshCloudMetadata = () => { calls.push("cloud"); return cloud.promise; };

  const trajectory = page.refresh(false);
  const opening = page.finishDetailOpening(new AbortController().signal);
  page.network.resolve(next);
  await trajectory;
  assert.deepEqual(calls, ["detail_open", "cloud"]);
  cloud.resolve(undefined);
  await opening;
  assert.deepEqual(calls, ["detail_open", "cloud"], "a Watch parcel requests no account product image");
  assert.equal(page.context.imageDownloadScope, page.context.imageScope);
}

{
  const page = pageHarness(shipment("TRANSIT", [{ detail: "Cached event" }]));
  page.context.props.refreshOnAppear = "detail_open";
  page.context.props.persistedShipment = true;
  page.context.props.manualPreview = null;
  const calls: string[] = [];
  const result = { shipment: page.state.shipment, state: {}, refreshed: true, querySucceeded: true };
  page.context.refreshShipmentById = async (_id: string, options: any) => {
    calls.push(options.trigger);
    if (options.trigger === "product_image") assert.equal(options.revalidateProductImage, undefined);
    return result;
  };
  page.context.refreshParcelDetailFields = async (_row: any, active: () => boolean, _load: any, _signal: any, force: boolean) => {
    assert.ok(active() && force);
    calls.push("fields");
    return result;
  };
  page.context.shouldRequestDetailProductImage = (_row: any, _bindings: any, force?: boolean) => {
    assert.equal(force, undefined, "a pull must use the same missing-image check as opening the page");
    return true;
  };
  const pull = page.refresh(true);
  assert.equal(page.refresh(true), pull);
  await pull;
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ["detail_pull", "fields", "product_image"]);
}

// An optional image request cannot extend or replace the trajectory outcome.
for (const imageOutcome of ["timeout", "next-pull", "dismiss"] as const) {
  const page = pageHarness(shipment("TRANSIT", [{ detail: "Cached event" }]));
  page.context.props.refreshOnAppear = "detail_open";
  page.context.props.manualPreview = null;
  page.context.shouldRequestDetailProductImage = () => true;
  const calls: string[] = [];
  const images: Array<{ request: ReturnType<typeof deferred>; signal: AbortSignal }> = [];
  page.context.refreshShipmentById = (_id: string, options: any) => {
    calls.push(options.trigger);
    if (options.trigger !== "product_image") {
      assert.equal(options.requestProductImage, false, "necessary trajectory requests never await image metadata");
      return Promise.resolve({ shipment: page.state.shipment, state: {}, refreshed: true, querySucceeded: true });
    }
    assert.equal(options.requestProductImage, true);
    const request = deferred();
    options.signal.addEventListener("abort", () => request.reject(new Error("Synthetic cancelled metadata")), { once: true });
    images.push({ request, signal: options.signal });
    return request.promise;
  };
  const trajectory = page.refresh(false);
  const opening = page.finishDetailOpening(new AbortController().signal);
  await trajectory;
  for (let step = 0; step < 10 && !images.length; step++) await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ["detail_open", "product_image"]);
  assert.equal(page.state.updates, 1, "the trajectory result is already presented while image metadata never resolves");
  assert.equal(page.context.refreshInFlightRef.current, null, "the trajectory operation is complete before optional metadata");
  const notices = [...page.state.notices];
  const imageTask = page.context.productImageRequestRef.current;
  if (imageOutcome === "timeout") {
    images[0].request.reject(new Error("Synthetic metadata deadline expired"));
    await imageTask;
    assert.deepEqual(page.state.notices, notices, "a later metadata timeout cannot replace the trajectory's feedback");
    assert.equal(page.state.updates, 1);
  } else if (imageOutcome === "dismiss") {
    page.unmount();
    await imageTask;
    assert.equal(images[0].signal.aborted, true);
    assert.equal(page.state.updates, 1, "a dismissed detail cannot apply late image metadata");
  } else {
    await page.refresh(true);
    assert.equal(images[0].signal.aborted, true, "the next trajectory operation cancels the page's pending optional metadata");
    assert.equal(calls.filter(trigger => trigger === "detail_pull").length, 1,
      "a never-resolving image cannot consume or replace the next explicit history pull");
    page.unmount();
    await page.context.productImageRequestRef.current;
  }
  await opening;
}

console.log("manual detail loading lifecycle tests passed");

{
  const { readFileSync } = await import("node:fs");
  const { stripTypeScriptTypes } = await import("node:module");
  const { runInNewContext } = await import("node:vm");
  const raw = readFileSync(new URL("../pages/DetailPage.tsx", import.meta.url), "utf8");
  const begin = raw.indexOf("  useEffect(() => {", raw.indexOf("const pendingProjection ="));
  const body = raw.slice(begin, raw.indexOf("  useEffect(() => {", begin + 1));
  const effect = stripTypeScriptTypes(body);
  for (const openingFinished of [true, false]) {
    const pendingProjection = { current: null };
    let reads = 0, downloadScope = openingFinished ? "order" : "";
    function render(projected: boolean, lifecycle = "A") {
      runInNewContext(effect, {
        useEffect: (f: Function) => f(), pendingProjection, detailPostPaintReady: true,
        props: { persistedShipment: true }, shipment: {}, unprojectedAccountOrder: () => !projected,
        cloudLifecycle: lifecycle, imageScope: projected ? "waybill" : "order",
        imageDownloadScope: downloadScope, setImageDownloadScope: (s: string) => { downloadScope = s; },
        cloudCredential: projected ? { rejected: false } : null, refreshCloudMetadata: () => { reads++; },
      });
    }
    render(false);
    render(true);
    if (!openingFinished) downloadScope = "order";
    render(true);
    render(true);
    assert.equal(reads, 1, "the new real waybill hydrates without a second opening operation");
    assert.equal(downloadScope, "waybill");
    render(false);
    render(true, "reused");
    assert.equal(reads, 1, "a reused number cannot inherit the pending projection");
  }
}

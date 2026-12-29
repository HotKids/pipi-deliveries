import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { runInNewContext } from "node:vm";
import { memory, NOW } from "./state-storage-mock";
import * as productImages from "../services/product-images";
import * as imageCache from "../services/product-image-cache";
import type { Shipment } from "../models";
import { emptyState, isStoredShipmentRetained, loadState, readAppStateSnapshot, removeShipment, saveState } from "../services/storage";
import { cainiaoProductImageURL } from "../services/product-image-url";
import { cachedProductImage, cainiaoImageCacheKey, cloudProductImageCacheKey, pddImageCacheKey, productImageCacheKey,
  rememberProductImage } from "../services/product-image-cache";
import { initialProductImage, loadProductImage } from "../services/product-images";
import { pddParcelProductImage } from "../services/platform-parcel-merge";
import { accountStatus, clearPlatformLogin, currentPlatformSession, currentPlatformSessionInTurn, notePlatformSync, onPlatformAccountsChanged,
  platformSession, replacePlatformCookies, saveCainiaoNickname, savePlatformLogin } from "../services/platform-accounts";
import { beginGatewayCredentialObservation, gatewayCredentialForLocalCache, recordGatewayCredentialOutcome,
  removeGatewayToken, saveGatewayToken } from "../services/credentials";
import { shipmentLifecycleKey } from "../services/shipment-lifecycle";
import { sharedData, withSharedFileTransaction } from "../services/shared-file-transaction";

type View = { type: "CourierIcon" } | { type: "Image"; image: UIImage };
type Props = {
  shipment: Shipment; cacheKey: string; imageURL?: string; cloudImage?: { url: string; scope: string };
  courierCode: string; companyName: string; size: number; allowDownload?: boolean;
  deferDiskDecode?: boolean; postPaintReady?: boolean; onCainiaoPlaceholder?: (signal: AbortSignal) => void;
};

const DAY = 86_400_000;
const ACCOUNT_KEY = "pipi.deliveries.platform.v1.cainiao";
const thumbnail = readFileSync(new URL("../components/ProductThumbnail.tsx", import.meta.url), "utf8");
const stack = thumbnail.indexOf("  return (\n    <ZStack");
assert.ok(stack > 0);
const thumbnailModule = stripTypeScriptTypes(thumbnail.slice(0, stack).replace(/^import[\s\S]*?;\n/gm, "").replace(/^export /gm, "") + `
  const photo = layers.find(layer => layer.opacity === 1).photo;
  return photo ? { type: "Image", image: photo } : { type: "CourierIcon" };
}`, { mode: "transform" });

const services = {
  cainiaoProductImageURL, isCainiaoPlaceholder: productImages.isCainiaoPlaceholder, warmCachedProductImage: productImages.warmCachedProductImage,
  cachedProductImage, cainiaoImageCacheKey, cloudProductImageCacheKey, pddImageCacheKey, productImageCacheKey,
  initialProductImage, loadProductImage, pddParcelProductImage, onPlatformAccountsChanged,
  currentCainiaoImageCacheKey: imageCache.currentCainiaoImageCacheKey,
  gatewayCredentialForLocalCache, isStoredShipmentRetained, readAppStateSnapshot, shipmentLifecycleKey,
  sharedData, withSharedFileTransaction,
};

// One module evaluation serves every mounted thumbnail, as one Scripting runtime does. Only the hooks and
// the native view tree are substituted. The caller may flush deferred effects after first paint.
function loadThumbnails(scope: Partial<typeof services> = {}, effects?: Array<() => void | (() => void)>) {
  let current: { values: unknown[]; hook: number } | undefined;
  const { ProductThumbnail } = runInNewContext(`${thumbnailModule}\n({ ProductThumbnail });`, {
    AbortController, ...services, ...scope,
    useState(initial: unknown) {
      const instance = current!;
      const at = instance.hook++;
      if (!(at in instance.values)) instance.values[at] = typeof initial === "function" ? (initial as () => unknown)() : initial;
      return [instance.values[at], (value: unknown) => {
        instance.values[at] = typeof value === "function" ? (value as (old: unknown) => unknown)(instance.values[at]) : value;
      }];
    },
    useEffect(effect: () => void | (() => void)) { effects?.push(effect); },
  }) as { ProductThumbnail: (props: Props) => View };
  return (props: () => Props) => {
    const instance = { values: [] as unknown[], hook: 0 };
    return (): View => {
      current = instance;
      instance.hook = 0;
      try { return ProductThumbnail(props()); } finally { current = undefined; }
    };
  };
}
const shown = (view: View) => view.type === "Image" ? view.image : null;
const image = (name: string) => ({ syntheticImage: name }) as unknown as UIImage;

function manualRow(id: string, waybill: string, overrides: Partial<Shipment> = {}): Shipment {
  return {
    identity: { id, bindingSource: null, sourceOwner: "manual", sourceId: waybill, phoneTail: "",
      courierCode: "YTO", companyName: "圆通速递", manuallyAdded: true, createdAtMs: NOW - 20_000 },
    timeline: { provider: "picker", waybill, courierCode: "YTO", companyName: "圆通速递", semantic: "WAITING_PICKUP",
      statusEventAtMs: NOW - 10_000, latestTimeText: "2026-09-08 13:59", latestDetail: "快递已到驿站",
      tracks: [{ timeMs: NOW - 10_000, timeText: "2026-09-08 13:59", detail: "快递已到驿站", statusCode: "", raw: {} }],
      successAtMs: NOW - 10_000 },
    updatedAtMs: NOW - 10_000,
    ...overrides,
  };
}
function signedRow(id: string, signedAt = NOW - 60_000): Shipment {
  const timeText = new Date(signedAt + 8 * 3_600_000).toISOString().replace("T", " ").slice(0, 19);
  return {
    identity: { id, bindingSource: "interface5", sourceOwner: "account", sourceId: id,
      phone: "13800000000", phoneTail: "0000", courierCode: "JD", rawCourierCode: "JD",
      companyName: "JD", manuallyAdded: false, createdAtMs: signedAt, enhancedMode: true,
      productImageURL: "https://img.jd.com/synthetic.jpg" },
    timeline: { provider: "v5_query", waybill: `JD${id}`, courierCode: "JD", companyName: "JD",
      semantic: "COMPLETED", structuredStatus: true, statusEventAtMs: signedAt, latestTimeText: timeText,
      latestDetail: "Signed", tracks: [{ timeText, timeMs: signedAt, detail: "Signed", statusCode: "107", raw: {} }],
      successAtMs: NOW },
    updatedAtMs: NOW,
  };
}
// Storage gives manual rows their canonical id, so the records are found by their stable source id.
const stored = (sourceId: string) => loadState().shipments.find(row => row.identity.sourceId === sourceId);
const cookie = { name: "cookie2", value: "synthetic-taobao-session", domain: ".taobao.com", path: "/",
  isSecure: true, isHTTPOnly: true, isSessionOnly: true };

const realNow = Date.now;
const realGet = Keychain.get;
const realHash = Crypto.sha256;
let clock = NOW;
Date.now = () => clock;
try {
  // C1: every Cainiao thumbnail rendered in one synchronous turn shares one saved-account read.
  memory.clear();
  savePlatformLogin("cainiao", "", { kind: "web", cookies: [cookie] }, "synthetic-cainiao-account");
  const generation = platformSession("cainiao")!.generation;
  const cainiaoRows = saveState({ ...emptyState(), shipments: Array.from({ length: 12 }, (_, index) => {
    const waybill = `YT00000000710${String(index).padStart(2, "0")}`;
    return manualRow(`thumb-cainiao-${index}`, waybill, { platformFields: { waybill, waybillGeneration: 0,
      cainiaoImage: { url: `https://img.alicdn.com/thumb-${index}.jpg`, generation } } });
  }) }, NOW).shipments;
  assert.equal(cainiaoRows.length, 12);
  const cainiaoImages = new Map(cainiaoRows.map(row => {
    const key = cainiaoImageCacheKey(row);
    assert.ok(key, "the stored row keeps its Cainiao product image");
    return [row.identity.id, rememberProductImage(key, image(row.identity.id))];
  }));
  await Promise.resolve();
  let accountReads = 0;
  Keychain.get = (key: string) => {
    if (key === ACCOUNT_KEY) accountReads += 1;
    return realGet(key);
  };
  const cainiaoThumbnails = loadThumbnails();
  const cainiaoViews = cainiaoRows.map(shipment => cainiaoThumbnails(() => ({ shipment, cacheKey: "", imageURL: "",
    courierCode: "YTO", companyName: "圆通速递", size: 72, allowDownload: false })));
  cainiaoViews.forEach((render, index) => assert.equal(shown(render()), cainiaoImages.get(cainiaoRows[index].identity.id),
    "a current Cainiao login keeps each row's cached product image on its first render"));
  assert.equal(accountReads, 1, "every Cainiao row rendered in one turn shares one Keychain read");
  for (const render of cainiaoViews) render();
  assert.equal(accountReads, 1, "repeated renders in the same turn reuse that read");
  await Promise.resolve();
  for (const render of cainiaoViews) assert.ok(shown(render()));
  assert.equal(accountReads, 2, "the next turn reads the saved account again");

  // The same two-glyph tile used by the Android regression, sampled at its reference size.
  const tile = [0x3fe3ff, 0x020241, 0x0202f9, 0x020351, 0x7ff221, 0x050251,
    0x0503ad, 0x090211, 0x091261, 0x111211, 0x61f3ff];
  const pixels = new Uint8Array(40 * 40 * 4).fill(255);
  tile.forEach((bits, i) => {
    for (let x = 9; x <= 31; x++) {
      const offset = ((i + 15) * 40 + x) * 4;
      if (bits & (1 << (31 - x))) pixels.fill(0, offset, offset + 3);
    }
  });
  const unavailable = { preparingThumbnail() { return this; },
    getPixelData: () => ({ width: 40, height: 40, data: { toUint8Array: () => pixels } }) } as unknown as UIImage;
  const repairs: AbortSignal[] = [];
  const repairEffects: Array<() => void | (() => void)> = [];
  const renderTile = loadThumbnails({ initialProductImage: () => unavailable,
    cachedProductImage: () => unavailable }, repairEffects)(() => ({
    shipment: cainiaoRows[0], cacheKey: "", courierCode: "YTO", companyName: "YTO", size: 72,
    onCainiaoPlaceholder: signal => repairs.push(signal),
  }));
  assert.equal(shown(renderTile()), null, "the missing-image tile must not replace carrier artwork");
  for (const effect of repairEffects) effect()?.();
  assert.equal(repairs.length, 1);
  assert.equal(repairs[0].aborted, true);

  // Exercise both detail entry points with the same enhanced waybill and the real thumbnail hooks.
  const page = readFileSync(new URL("../pages/DetailPage.tsx", import.meta.url), "utf8");
  const prefetch = page.slice(page.indexOf("    const directKey ="), page.indexOf("    if (imageKey &&"));
  const display = page.match(/<ProductThumbnail\s+shipment=\{shipment\}\s+cacheKey=\{([^}]+)\}/)![1];
  const prefetchedKey = Function("scope", `with(scope) { ${stripTypeScriptTypes(prefetch)}; return imageKey; }`);
  const displayedKey = Function("scope", `with(scope) { return (${display}); }`);
  const enhanced: Shipment = { ...cainiaoRows[0], identity: {
    ...cainiaoRows[0].identity, sourceProvider: "cainiao", enhancedMode: true,
  } };
  // Use the real page gate while the metadata request has not yet completed.
  const canDownload = Function("detailPostPaintReady", "imageDownloadScope", "imageScope",
    `return (${page.match(/allowDownload=\{([^}]+)\}/)![1]});`);
  const requests: Array<{ url: string; signal?: AbortSignal }> = [];
  const pendingEffects: Array<() => void | (() => void)> = [];
  const mount = loadThumbnails({
    cachedProductImage: () => null,
    loadProductImage: async (url, signal) => { requests.push({ url, signal }); return null; },
  }, pendingEffects);
  let painted = false;
  const entry = mount(() => ({ shipment: enhanced, cacheKey: "", courierCode: "YTO", companyName: "YTO",
    size: 72, deferDiskDecode: true, postPaintReady: painted, allowDownload: canDownload(painted, "", "detail") }));
  entry();
  for (const run of pendingEffects.splice(0)) run()?.();
  assert.equal(requests.length, 0);
  painted = true;
  entry();
  const dispose = pendingEffects.splice(0).map(run => run());
  assert.deepEqual(requests.map(item => item.url), [enhanced.platformFields!.cainiaoImage!.url]);
  for (const stop of dispose) stop?.();
  assert.equal(requests[0].signal?.aborted, true);

  const withoutLocal = { ...enhanced, platformFields: undefined };
  const jd: Shipment = { ...withoutLocal, identity: { ...enhanced.identity, sourceProvider: "JingDong", accountOrder: true } };
  const direct: Shipment = { ...enhanced, identity: { ...enhanced.identity, productImageURL: "https://img.alicdn.com/own.jpg" } };
  saveGatewayToken("SyntheticKey_308");
  const cloud = { scope: gatewayCredentialForLocalCache()!.scope, url: "https://img.alicdn.com/cloud.jpg" };
  const effects: Array<() => void | (() => void)> = [];
  const cloudTile = loadThumbnails({ initialProductImage: () => unavailable, cachedProductImage: () => unavailable })(() => ({
    shipment: withoutLocal, cacheKey: "", courierCode: "YTO", companyName: "YTO", size: 72, cloudImage: cloud,
  }));
  assert.equal(shown(cloudTile()), null, "the same Cainiao tile is not a product image when received from cloud");
  const orderImage = { productImageURL: "https://img10.360buyimg.com/synthetic/order.jpg" };
  const property = page.slice(page.indexOf("  const cloudImageProp ="), page.indexOf("  const imageDiagnostics ="));
  const orderProp = Function("scope", `with(scope) { ${stripTypeScriptTypes(property)}; return cloudImageProp; }`)({
    useMemo: (value: () => unknown) => value(), platformFields: orderImage, jdOrderTitle: orderImage,
    gatewayCredentialForLocalCache, cloudCredential: null,
  });
  assert.deepEqual(orderProp, { url: orderImage.productImageURL, scope: cloud.scope });
  const orderReads: string[] = [];
  const orderView = loadThumbnails({ warmCachedProductImage: async () => null, cachedProductImage: () => null,
    loadProductImage: async url => { orderReads.push(url); return image(url); } }, effects)(() => ({
    shipment: jd, cacheKey: imageCache.sourceProductImageCacheKey(jd), deferDiskDecode: true, postPaintReady: true,
    cloudImage: orderProp, courierCode: "JD", companyName: "JD", size: 72,
  }));
  orderView();
  for (const effect of effects.splice(0)) effect();
  await Promise.resolve();
  orderView();
  for (const effect of effects.splice(0)) effect();
  await Promise.resolve();
  assert.deepEqual(orderReads, [orderImage.productImageURL], "a missing local bitmap allows the verified order image");
  assert.deepEqual(shown(orderView()), image(orderImage.productImageURL));
  effects.length = 0;
  const deferred = loadThumbnails({}, effects);
  function checkDetail(shipment: Shipment, expected: string) {
    const scope = { ...imageCache, shipment, credential: cloud, metadata: { productImageURL: cloud.url } };
    const bitmap = rememberProductImage(expected, image(expected));
    let ready = false;
    const render = deferred(() => ({ shipment, cacheKey: displayedKey(scope), deferDiskDecode: true,
      postPaintReady: ready, allowDownload: false, imageURL: shipment.identity.productImageURL, cloudImage: cloud,
      courierCode: "YTO", companyName: "YTO", size: 72 }));
    const before = accountReads;
    const first = render();
    for (const effect of effects.splice(0)) effect()?.();
    assert.equal(accountReads, before, "deferred first paint does not read the account");
    if (shipment.platformFields?.cainiaoImage && !shipment.identity.productImageURL) {
      assert.equal(shown(first), null, "a deferred Cainiao bitmap waits for its account check");
    }
    ready = true;
    render();
    const cleanups = effects.splice(0).map(effect => effect());
    assert.equal(shown(render()), bitmap, "the rendered detail reads the current owner's image");
    effects.length = 0;
    assert.equal(prefetchedKey(scope), expected, "prefetch uses the same eligible image source");
    return { render, dispose: () => cleanups.forEach(cleanup => cleanup?.()) };
  }
  for (const [shipment, expected] of [
    [enhanced, cainiaoImageCacheKey(enhanced)],
    [withoutLocal, cloudProductImageCacheKey(withoutLocal, cloud.scope, cloud.url)],
    [jd, productImageCacheKey(jd.identity)],
    [direct, productImageCacheKey(direct.identity)],
  ] as const) {
    checkDetail(shipment, expected).dispose();
  }
  assert.equal(displayedKey({ ...imageCache, shipment: withoutLocal }), "", "no empty URL download for an enhanced waybill");

  // C1: a saved account change is read by the same turn's next check.
  assert.ok(currentPlatformSessionInTurn("cainiao", generation));
  const open = checkDetail(enhanced, cainiaoImageCacheKey(enhanced));
  clearPlatformLogin("cainiao", generation);
  const cloudKey = cloudProductImageCacheKey(enhanced, cloud.scope, cloud.url);
  assert.equal(shown(open.render()), cachedProductImage(cloudKey), "an open detail drops the removed login's image");
  open.dispose();
  effects.length = 0;
  checkDetail(enhanced, cloudKey).dispose();
  for (const render of cainiaoViews) assert.equal(render().type, "CourierIcon", "a removed login hides its Cainiao images at once");
  assert.equal(currentPlatformSessionInTurn("cainiao", generation), null);
  savePlatformLogin("cainiao", accountStatus("cainiao").generation, { kind: "web", cookies: [cookie] }, "synthetic-cainiao-account");
  const rebound = platformSession("cainiao")!;
  assert.notEqual(rebound.generation, generation);
  checkDetail(enhanced, cloudKey).dispose();
  removeGatewayToken();
  assert.deepEqual(currentPlatformSessionInTurn("cainiao", rebound.generation), rebound, "a new login is read at once");
  for (const render of cainiaoViews) {
    assert.equal(render().type, "CourierIcon", "an image of the previous login generation stays hidden after rebinding");
  }
  assert.ok(notePlatformSync("cainiao", rebound.generation, NOW + 5));
  assert.equal(currentPlatformSessionInTurn("cainiao", rebound.generation)?.syncedAtMs, NOW + 5, "a saved sync is read at once");
  assert.ok(saveCainiaoNickname(rebound.generation, "Synthetic nickname"));
  assert.equal(currentPlatformSessionInTurn("cainiao", rebound.generation)?.label, "Synthetic nickname");
  const renewed = [{ ...cookie, value: "synthetic-taobao-session-2" }];
  assert.ok(replacePlatformCookies("cainiao", rebound.generation, [cookie], renewed));
  assert.deepEqual(currentPlatformSessionInTurn("cainiao", rebound.generation), platformSession("cainiao"),
    "renewed cookies are read at once");
  clearPlatformLogin("cainiao", rebound.generation, true);
  assert.equal(currentPlatformSessionInTurn("cainiao", rebound.generation), null, "an expired login is read at once");
  assert.equal(accountStatus("cainiao").state, "expired");

  // Another runtime's write is read from the next turn, as the Access Key scope already is.
  await Promise.resolve();
  savePlatformLogin("cainiao", accountStatus("cainiao").generation, { kind: "web", cookies: [cookie] }, "synthetic-cainiao-account");
  const external = platformSession("cainiao")!;
  await Promise.resolve();
  assert.ok(currentPlatformSessionInTurn("cainiao", external.generation));
  const reads = accountReads;
  memory.set(`keychain:${ACCOUNT_KEY}`, JSON.stringify({ state: "offline", generation: "another-runtime", label: "" }));
  assert.ok(currentPlatformSessionInTurn("cainiao", external.generation), "checks in one turn share one read");
  assert.equal(accountReads, reads);
  await Promise.resolve();
  assert.equal(currentPlatformSessionInTurn("cainiao", external.generation), null, "the next turn observes another runtime's change");
  assert.equal(accountReads, reads + 1);
  Keychain.get = realGet;

  // C2: thumbnails of one state version share one owner index; a new version or an expired owner rebuilds it once.
  memory.clear();
  await Promise.resolve();
  const indexRows = saveState({ ...emptyState(), shipments: [
    ...Array.from({ length: 11 }, (_, index) => signedRow(`thumb-index-${index}`)),
    signedRow("thumb-index-old", NOW - 20 * DAY),
  ] }, NOW).shipments;
  assert.equal(indexRows.length, 12);
  const keyInputs = new Set(indexRows.map(({ identity }) => JSON.stringify([identity.bindingSource, identity.id, identity.sourceId,
    identity.phone || "", identity.orderId || ""])));
  let snapshotReads = 0, keyHashes = 0;
  const indexThumbnails = loadThumbnails({
    readAppStateSnapshot: (...args: Parameters<typeof readAppStateSnapshot>) => {
      snapshotReads += 1;
      return readAppStateSnapshot(...args);
    },
  });
  const indexViews = indexRows.map(shipment => {
    const cacheKey = productImageCacheKey(shipment.identity);
    return { id: shipment.identity.id, image: rememberProductImage(cacheKey, image(shipment.identity.id)),
      render: indexThumbnails(() => ({ shipment, cacheKey, imageURL: "", courierCode: "JD", companyName: "JD", size: 72,
        allowDownload: false })) };
  });
  Crypto.sha256 = ((value: string) => {
    if (keyInputs.has(value)) keyHashes += 1;
    return realHash(value);
  }) as typeof Crypto.sha256;
  const renderAll = () => new Map(indexViews.map(view => [view.id, shown(view.render())]));
  for (const [id, displayed] of renderAll()) assert.equal(displayed, indexViews.find(view => view.id === id)!.image);
  assert.equal(snapshotReads, 1, "one state version builds one owner index for all twelve thumbnails");
  renderAll();
  renderAll();
  assert.equal(snapshotReads, 1, "unchanged state reuses that index for every later check");

  saveState({ ...loadState(), shipments: [...loadState().shipments, manualRow("thumb-index-extra", "YT000000007199")] }, NOW + 1);
  for (const [id, displayed] of renderAll()) assert.equal(displayed, indexViews.find(view => view.id === id)!.image,
    "an ordinary commit keeps every same-lifecycle image");
  assert.equal(snapshotReads, 2, "a new state version rebuilds the index once, not once per thumbnail");

  removeShipment("thumb-index-1", NOW + 2);
  for (const [id, displayed] of renderAll()) {
    assert.equal(displayed, id === "thumb-index-1" ? null : indexViews.find(view => view.id === id)!.image);
  }
  assert.equal(snapshotReads, 3, "a deletion is one more state version");

  clock = NOW + 1.5 * DAY;
  for (const [id, displayed] of renderAll()) {
    assert.equal(displayed, ["thumb-index-1", "thumb-index-old"].includes(id) ? null : indexViews.find(view => view.id === id)!.image,
      "time-based retention hides only the expired owner's image, before any commit");
  }
  assert.equal(snapshotReads, 4, "the expired owner rebuilds the index once for all thumbnails");
  renderAll();
  assert.equal(snapshotReads, 4);
  assert.equal(keyHashes, 0, "neither the index nor the row checks hash a key again");
  Crypto.sha256 = realHash;
  clock = NOW;

  // The retained/evicted decision equals the previous per-check scan across representative states.
  memory.clear();
  await Promise.resolve();
  const selection = thumbnail.slice(thumbnail.indexOf("  const cainiao ="), thumbnail.indexOf("  const lifecycle ="));
  const owner = thumbnail.slice(thumbnail.indexOf("  const lifecycle ="), thumbnail.indexOf("  const [loaded,"));
  const prelude = thumbnail.slice(0, thumbnail.indexOf("export function ProductThumbnail(")).replace(/^import[\s\S]*?;\n/gm, "");
  // The owner check before this change, verbatim, including its direct Keychain read through the selection.
  const previous = `
  const lifecycle = shipmentLifecycleKey(props.shipment);
  let checkedStateRef: string | undefined;
  let retained = false;
  let checkedShipment = props.shipment;
  const isRetained = () => {
    if (!cacheKey || useCainiao && !cainiaoCurrent() || cloud && !cloudCurrent()) return false;
    const stateRef = sharedData().stateRef;
    if (stateRef && stateRef === checkedStateRef && (!retained || isStoredShipmentRetained(checkedShipment))) return retained;
    return withSharedFileTransaction(() => {
      const current = readAppStateSnapshot().state.shipments.find(shipment =>
        shipmentLifecycleKey(shipment) === lifecycle && keyFor(shipment) === cacheKey);
      retained = current != null;
      if (current) checkedShipment = current;
      checkedStateRef = sharedData().stateRef;
      return retained;
    });
  };`;
  const { storedImageOwner } = Function("scope", `with(scope) { ${stripTypeScriptTypes(prelude)}; return { storedImageOwner }; }`)(services);
  const ownerChecks = (props: Props) => ({
    current: Function("scope", `with(scope) { ${stripTypeScriptTypes(selection + owner)}; return isRetained; }`)(
      { ...services, storedImageOwner, props }) as () => boolean,
    previous: Function("scope", `with(scope) { ${stripTypeScriptTypes(selection + previous)}; return isRetained; }`)(
      { ...services, currentCainiaoImageCacheKey: (row: Shipment) => {
        const item = row.platformFields?.cainiaoImage;
        return item && currentPlatformSession("cainiao", item.generation, true) ? cainiaoImageCacheKey(row) : "";
      }, props }) as () => boolean,
  });
  const decisionThumbnails = loadThumbnails();

  saveGatewayToken("SyntheticKey_301");
  const scope = gatewayCredentialForLocalCache()!.scope;
  const pddAssociation = JSON.stringify(["synthetic-pdd-owner", "88000009301", "73000301"]);
  saveState({ ...emptyState(), shipments: [
    signedRow("decision-signed"),
    manualRow("decision-cainiao", "YT000000009301"),
    manualRow("decision-pdd", "YT000000009302", {
      pddImport: { ownerKey: "synthetic-pdd-owner", orderId: "88000009301", shippingId: "73000301" },
      platformFields: { waybill: "YT000000009302", waybillGeneration: 0,
        pddImage: { url: "https://img.pddpic.com/decision.jpeg", association: pddAssociation } },
    }),
    manualRow("decision-cloud", "YT000000009303"),
  ] }, NOW);
  const cases: Array<{ name: string; props: () => Props }> = [
    { name: "identity", props: () => {
      const shipment = stored("decision-signed") ?? signedRow("decision-signed");
      return { shipment, cacheKey: productImageCacheKey(shipment.identity), courierCode: "JD", companyName: "JD", size: 72 };
    } },
    { name: "cainiao", props: () => ({ shipment: stored("YT000000009301") ?? manualRow("decision-cainiao", "YT000000009301"),
      cacheKey: "", courierCode: "YTO", companyName: "圆通速递", size: 72 }) },
    { name: "pdd", props: () => ({ shipment: stored("YT000000009302") ?? manualRow("decision-pdd", "YT000000009302"),
      cacheKey: "", courierCode: "YTO", companyName: "圆通速递", size: 72 }) },
    { name: "cloud", props: () => ({ shipment: stored("YT000000009303") ?? manualRow("decision-cloud", "YT000000009303"),
      cacheKey: "", cloudImage: { url: "https://img.alicdn.com/decision-cloud.jpg", scope }, courierCode: "YTO",
      companyName: "圆通速递", size: 72 }) },
    { name: "foreign scope", props: () => ({ shipment: stored("YT000000009303") ?? manualRow("decision-cloud", "YT000000009303"),
      cacheKey: "", cloudImage: { url: "https://img.alicdn.com/decision-cloud.jpg", scope: "another-access-key" },
      courierCode: "YTO", companyName: "圆通速递", size: 72 }) },
    { name: "unrelated", props: () => {
      const shipment = signedRow("decision-unrelated");
      return { shipment, cacheKey: productImageCacheKey(shipment.identity), courierCode: "JD", companyName: "JD", size: 72 };
    } },
    { name: "carrier only", props: () => ({ shipment: manualRow("decision-carrier", "YT000000009304"), cacheKey: "",
      courierCode: "YTO", companyName: "圆通速递", size: 72 }) },
  ];
  const keyOf = (props: Props) => Function("scope", `with(scope) { ${stripTypeScriptTypes(selection)}; return cacheKey; }`)(
    { ...services, props }) as string;
  let persistent: Array<{ name: string; checks: ReturnType<typeof ownerChecks> }> = [];
  function verify(step: string, expected: Record<string, boolean>) {
    for (const item of cases) {
      const props = item.props();
      const fresh = ownerChecks(props);
      const decision = fresh.previous();
      assert.equal(fresh.current(), decision, `${step}: a new ${item.name} check keeps the previous decision`);
      if (item.name in expected) assert.equal(decision, expected[item.name], `${step}: ${item.name}`);
      const key = keyOf(props);
      const cachedImage = key ? rememberProductImage(key, image(`${item.name}:${key}`)) : null;
      assert.equal(shown(decisionThumbnails(item.props)()), decision ? cachedImage : null,
        `${step}: the rendered ${item.name} thumbnail is unchanged`);
    }
    for (const { name, checks } of persistent) {
      assert.equal(checks.current(), checks.previous(), `${step}: an earlier ${name} owner keeps the previous decision`);
    }
  }

  verify("without a Cainiao login", { identity: true, cainiao: false, pdd: true, cloud: true, "foreign scope": false,
    unrelated: false, "carrier only": false });
  savePlatformLogin("cainiao", accountStatus("cainiao").generation, { kind: "web", cookies: [cookie] }, "synthetic-cainiao-account");
  const decisionGeneration = platformSession("cainiao")!.generation;
  saveState({ ...loadState(), shipments: loadState().shipments.map(row => row.identity.sourceId !== "YT000000009301" ? row : {
    ...row, platformFields: { waybill: "YT000000009301", waybillGeneration: 0,
      cainiaoImage: { url: "https://img.alicdn.com/decision-cainiao.jpg", generation: decisionGeneration } } }) }, NOW);
  persistent = cases.map(item => ({ name: item.name, checks: ownerChecks(item.props()) }));
  verify("present", { identity: true, cainiao: true, pdd: true, cloud: true, "foreign scope": false, unrelated: false,
    "carrier only": false });
  saveState({ ...loadState(), shipments: [...loadState().shipments, manualRow("decision-extra", "YT000000009305")] }, NOW + 1);
  verify("after an unrelated commit", { identity: true, cainiao: true, pdd: true, cloud: true });
  clearPlatformLogin("cainiao", decisionGeneration);
  verify("after the Cainiao login is removed", { cainiao: false, identity: true });
  savePlatformLogin("cainiao", accountStatus("cainiao").generation, { kind: "web", cookies: [cookie] }, "synthetic-cainiao-account");
  verify("after a new Cainiao login", { cainiao: false, identity: true });
  recordGatewayCredentialOutcome(beginGatewayCredentialObservation(), 401, "unauthorized");
  verify("after the Access Key is rejected", { cloud: false, identity: true });
  removeGatewayToken();
  verify("after the Access Key is removed", { cloud: false, identity: true });
  removeShipment(stored("YT000000009302")!.identity.id, NOW + 2);
  verify("after deletion", { pdd: false, identity: true });
  const reimported = { ...signedRow("decision-signed"), identity: { ...signedRow("decision-signed").identity, createdAtMs: NOW - 30_000 } };
  saveState({ ...loadState(), shipments: [...loadState().shipments.filter(row => row.identity.id !== "decision-signed"), reimported] }, NOW + 3);
  const earlier = persistent.find(item => item.name === "identity")!.checks;
  assert.equal(earlier.current(), false, "an earlier owner of a deleted and reimported record is evicted");
  verify("after reimport", { identity: true });
  clock = NOW + 15 * DAY;
  verify("fifteen days after signing", { identity: true });
  clock = NOW + 22 * DAY;
  verify("twenty-two days after signing", { identity: false });
} finally {
  Date.now = realNow;
  Keychain.get = realGet;
  Crypto.sha256 = realHash;
}
assert.equal(cachedProductImage(""), null);
console.log("product thumbnails share one account read per turn and one owner index per state version");

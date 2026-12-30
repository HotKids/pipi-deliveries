import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readSyncSource } from "./sync-source-helper";

const sync = readSyncSource();
const manual = readFileSync(
  new URL("../services/manual-query.ts", import.meta.url),
  "utf8",
);
const home = readFileSync(
  new URL("../pages/HomePage.tsx", import.meta.url),
  "utf8",
);
const webTimeline = readFileSync(
  new URL("../services/web-timeline.ts", import.meta.url),
  "utf8",
);
const orderProjection = readFileSync(
  new URL("../services/account-order-projection.ts", import.meta.url),
  "utf8",
);
const shipmentPolicy = readFileSync(
  new URL("../services/shipment-policy/timelines.ts", import.meta.url),
  "utf8",
);
const status = readFileSync(
  new URL("../services/status.ts", import.meta.url),
  "utf8",
);
const packageVerifier = readFileSync(
  new URL("../tools/verify-package.sh", import.meta.url),
  "utf8",
);

assert.match(
  sync,
  /const stateParcel = parcel;/,
  "JD's own H5 must retain the full captured trace list instead of reducing it to the latest visible event",
);
// The fixed K100 app/query webpage does not authorize the obsolete JSON-query adapter.
assert.doesNotMatch(
  sync,
  /queryKuaidi100JdTimeline\(/,
  "详情链不得再直连 m.kuaidi100.com/query",
);
assert.match(
  sync,
  /const h5Stage = h5Provider === "jt_h5" \? "jt_h5" : "kuaidi100_query";/,
  "the JT carrier branch gets its own stage while other K100 pages retain theirs",
);
assert.doesNotMatch(
  sync,
  /function refreshJingDongH5\(/,
  "JD timeline capture must reuse order projection instead of loading JD H5 twice",
);
assert.match(
  orderProjection,
  /function projectionTrack\([\s\S]*?raw:[\s\S]*?_pipiStatusSource:\s*"jingdong_h5"/,
  "the initial order-projection response must mark its full traceList as JD H5 source data",
);
assert.match(
  sync,
  /const stateParcel = parcel;[\s\S]*?parcelToShipment\([\s\S]*?applyTargetedAccountShipment\(/,
  "the initial projection must commit its waybill, carrier, and traceList to the same automatic owner",
);
// Picker retains its own slot; the K100 page remains a separate eligible stage.
assert.match(
  manual,
  /query: async \(signal, deadlineAtMs\) => queryMeizuShipment\(\{ \.\.\.queryInput, signal, deadlineAtMs \}\)/,
  "the route stage uses the single Online query without a separate endpoint mode",
);
assert.doesNotMatch(
  manual,
  /queryJingDongKuaidi100Shipment\(queryInput\)/,
  "京东不得再走直连 K100 的 route 槽",
);
// 用户定 2026-09-04：京东手动链只在两个自动源都不完整时启动，判据是揽收。唯一例外（Pipi 用户定
// 2026-09-24，三端同口径）：已签收、feed 有揽收但显示的历史没到签收，只有详情下拉放行一次
// （行为见 jd-pull-after-entry.test.ts）。
assert.match(
  sync,
  /\(!jingDongFeedReachedPickup\(original\) \|\| signedHistoryGap\) &&[\s\S]*?parcel\?\.projectionUrl,/,
  "联合页重开的判据必须是揽收，不是「已下单或揽收」；例外只有已签收的历史缺口",
);
assert.match(
  sync,
  /const signedHistoryGap = trigger === "detail_pull" && requestedJingDongDetailSupplement &&\s*jingDongSignedHistoryGap\(original\);/,
  "已签收的历史缺口只在详情下拉时放行",
);
assert.doesNotMatch(
  sync,
  /jingDongFeedReachedStart\(original\)/,
  "ORDERED 也算的旧判据不得留在重开闸门上",
);
// 用户定 2026-09-04：complete 只证明「这次抓取展开了列表」，不代表轨迹到此为止。拿它当重开闸门
// 会把一个还在运输中的包永久冻住（极兔 4547：抓到 9 条止于 06:17 后联合页再也不开）。
// 用户定 2026-09-04：签收即冻结，但**详情仍不完整时照样可以刷**（iOS 需用户下拉）。
assert.match(
  sync,
  /const reopenForTimeline = Boolean\(\s*normalizedProjectedWaybill\(original.identity\) &&\s*requestedJingDongDetailSupplement &&/,
  "signed history repair uses current detail completeness, covered by jd-pull-after-entry.test.ts",
);
assert.doesNotMatch(
  sync,
  /!jingDongAutomaticH5TimelineAvailable\(original\) &&/,
  "「H5 包被判完整就永不重开」的旧闸门不得回归",
);
assert.doesNotMatch(
  sync,
  /webRouteUrl|trustedWebTimelineRoute/,
  "Picker-returned URLs cannot control K100 stage eligibility or target",
);assert.match(
  sync,
  /const historyContest = hasRealWaybill && primaryNeeded && \(\s*requestedKuaidi100Timeline \|\| ordinaryAutomaticPrimaryRequested \|\| missingStatusRefresh\s*\);[\s\S]*?const h5Kind = historyContest \? "web" : "none";/,
  "an eligible K100 stage needs no Picker URL and a Moto-only pull does not start it",
);assert.doesNotMatch(
  sync,
  /refreshKuaidi100H5\(/,
  "详情链不得再直连 m.kuaidi100.com/query",
);
assert.match(sync, /const motoSupported = \(historyContest \|\| deliveryPull\) &&\s*\(enrichmentBase\.identity\.manuallyAdded \|\| provider === "cainiao"\) &&\s*normalizedCarrier !== "SF";\s*const primaryContestRequested = historyContest \|\| motoSupported;/,
  "only eligible manual and Cainiao-owned parcels can use V4, including a dedicated delivery pull");
assert.match(
  sync,
  /!primaryContestRequested &&[\s\S]*?!jingDongAutomaticH5Available &&[\s\S]*?needsDetailFallback\(refreshed\)/,
  "a successful JD H5 must also block the standalone final fallback",
);
const selectedManualProviders = shipmentPolicy.slice(
  shipmentPolicy.indexOf("function selectedManualTimelines"),
  shipmentPolicy.indexOf("const PRE_KDNIAO_TIMELINE_PROVIDERS"),
);
assert.doesNotMatch(
  selectedManualProviders,
  /"jingdong_h5"/,
  "JD H5 is an automatic same-source timeline and must not enter manual package selection",
);
const manualProviderRegistry = status.slice(
  status.indexOf("const MANUAL_TIMELINE_PROVIDERS"),
  status.indexOf("export type TimelineCapability"),
);
assert.doesNotMatch(
  manualProviderRegistry,
  /"jingdong_h5"/,
  "legacy JD H5 labels must not be registered as manual providers",
);
assert.doesNotMatch(
  home,
  /jingdong_timeline/,
  "opening an identified JD shipment must not query K100 in the background",
);
assert.doesNotMatch(
  webTimeline,
  /reserveKuaidi100Query|KUAIDI100_QUERY_COOLDOWN_MS|retryAfterMs/,
  "the page loader must not restore the retired JSON query throttle",
);
assert.doesNotMatch(
  packageVerifier,
  /kuaidi100-query-guard/,
  "the removed local cooldown module must not remain in the package contract",
);
assert.doesNotMatch(
  sync,
  /kuaidi100ToastMessage|feedback/,
  "provider free-text feedback was removed: pages render only the shared toast table (AGENTS §11)",
);

console.log("JingDong direct K100 wiring tests passed");

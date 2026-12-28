import { stripTypeScriptTypes } from "node:module";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { backgroundRefreshOptions } from "../services/background-refresh";
import {
  bestEffortWidgetRefresh,
  safelyLoadWidgetSnapshot,
  shouldRunWidgetNetworkRefresh,
  WIDGET_REFRESH_BUDGET_MS,
  WIDGET_REFRESH_WAIT_MS,
  WIDGET_RECENT_STATE_MS,
  WIDGET_RELOAD_AFTER_MS,
  widgetReloadPolicy,
  widgetPresentationKind,
} from "../widget/runtime";
import {
  FULL_REFRESH_FINALIZATION_RESERVE_MS,
  WIDGET_FINALIZATION_RESERVE_MS,
  fullRefreshHostPolicy,
} from "../services/refresh-mode";
import {
  ACCOUNT_FOLLOWUP_RESERVE_MS,
  ACCOUNT_LIST_BUDGET_MS,
  accountChildDeadline,
} from "../services/account-sync-policy";

assert.equal(widgetPresentationKind("systemSmall"), "small");
assert.equal(widgetPresentationKind("systemMedium"), "medium");
for (const family of [
  "systemLarge",
  "systemExtraLarge",
  "accessoryCircular",
  "accessoryRectangular",
  "accessoryInline",
  "",
  "unknown",
]) {
  assert.equal(widgetPresentationKind(family), "unsupported");
}

assert.deepEqual(safelyLoadWidgetSnapshot(() => ({ rows: 1 })), {
  ok: true,
  value: { rows: 1 },
});
assert.deepEqual(
  safelyLoadWidgetSnapshot(() => {
    throw new Error("unreadable state");
  }),
  { ok: false },
);

assert.equal(WIDGET_REFRESH_BUDGET_MS, 7_000);
assert.equal(WIDGET_REFRESH_WAIT_MS, 8_000);
assert.equal(backgroundRefreshOptions().budgetMs, 120_000);
assert.equal(WIDGET_RECENT_STATE_MS, 60_000);
assert.equal(WIDGET_RELOAD_AFTER_MS, 15 * 60 * 1_000);
assert.equal(widgetReloadPolicy(1_000).policy, "after");
assert.equal(widgetReloadPolicy(1_000).date.getTime(), 1_000 + 15 * 60 * 1_000);
for (const summary of [
  { attempted: 0, succeeded: 0, failed: 0 },
  { attempted: 2, succeeded: 2, failed: 0 },
]) {
  assert.equal(await bestEffortWidgetRefresh(async () => summary), "completed");
}
assert.equal(
  await bestEffortWidgetRefresh(async () => ({ attempted: 1, succeeded: 0, failed: 1 })),
  "failed",
  "a resolved account failure summary must not report completed widget refresh",
);
assert.equal(
  await bestEffortWidgetRefresh(async () => ({ attempted: 2, succeeded: 1, failed: 1 })),
  "partial",
  "mixed stage results remain partial even when cached state can be presented",
);
assert.equal(
  await bestEffortWidgetRefresh(async () => ({
    attempted: 0, succeeded: 0, failed: 0, skipReason: "active_cross_runtime_refresh" as const,
  })),
  "skipped",
  "joining another runtime's refresh is not completed network work",
);
assert.equal(
  await bestEffortWidgetRefresh(async () => {
    throw new Error("offline");
  }),
  "failed",
);
assert.equal(
  await bestEffortWidgetRefresh(() => { throw new Error("shared state unavailable"); }),
  "failed",
  "a failure before the refresh returns its Promise must still allow cached widget presentation",
);
assert.equal(
  await bestEffortWidgetRefresh(() => new Promise(() => {}), 1),
  "timed_out",
);
assert.equal(shouldRunWidgetNetworkRefresh(0, 1_000_000), true);
assert.equal(shouldRunWidgetNetworkRefresh(Number.NaN, 1_000_000), true);
assert.equal(shouldRunWidgetNetworkRefresh(999_999, 1_000_000), false);
assert.equal(
  shouldRunWidgetNetworkRefresh(1_000_000 - WIDGET_RECENT_STATE_MS, 1_000_000),
  true,
);
const widgetHostPolicy = fullRefreshHostPolicy({
  accountOrderProjection: true,
  backgroundHostSafe: true,
});
assert.deepEqual(widgetHostPolicy, {
  accountOrderProjection: false,
  accountFollowupReserveMs: 0,
});
assert.deepEqual(
  fullRefreshHostPolicy({
    accountOrderProjection: true,
    backgroundHostSafe: false,
  }),
  {
    accountOrderProjection: true,
    accountFollowupReserveMs: ACCOUNT_FOLLOWUP_RESERVE_MS,
  },
);

assert.equal(FULL_REFRESH_FINALIZATION_RESERVE_MS, 3_000);
assert.equal(WIDGET_FINALIZATION_RESERVE_MS, 2_500);
const widgetRefreshStartedAt = 1_000_000;
const widgetAccountParentDeadline = widgetRefreshStartedAt +
  WIDGET_REFRESH_BUDGET_MS - WIDGET_FINALIZATION_RESERVE_MS;
const widgetAccountListDeadline = accountChildDeadline(
  widgetAccountParentDeadline,
  ACCOUNT_LIST_BUDGET_MS,
  widgetHostPolicy.accountFollowupReserveMs,
  widgetRefreshStartedAt,
);
assert.equal(
  widgetAccountListDeadline - widgetRefreshStartedAt,
  Math.min(ACCOUNT_LIST_BUDGET_MS, WIDGET_REFRESH_BUDGET_MS - WIDGET_FINALIZATION_RESERVE_MS),
);
assert.ok(widgetAccountListDeadline > widgetRefreshStartedAt);

const projectDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const widgetSource = await readFile(resolve(projectDir, "widget.tsx"), "utf8");
const widgetRun = widgetSource.slice(widgetSource.indexOf("async function run()"), widgetSource.lastIndexOf("void run();"));
const presented: unknown[] = [];
const fallbackView = { cached: true };
await runInNewContext(stripTypeScriptTypes(widgetRun) + "\nrun()", {
  Widget: { family: "systemSmall", present: (view: unknown) => presented.push(view) },
  createDiagnosticFlowId: () => "synthetic-widget",
  writeRuntimeCapabilities() {}, writeDiagnostic() {}, flushDiagnostics() {}, beginDiagnosticFlow() {},
  widgetRunGapMs() {}, readWidgetRunAtMs() {}, recordWidgetRunAtMs() {},
  lastNetworkRefreshSuccessAtMs: () => 0,
  backgroundHostBootstrap() { throw new Error("unavailable carrier cache"); },
  refreshAllShipments() { assert.fail("refresh must not start when its bootstrap fails"); },
  widgetContent: () => fallbackView,
  widgetPresentationKind, createWidgetStateHolder: () => ({ state: null }),
  WIDGET_REFRESH_BUDGET_MS, WIDGET_REFRESH_WAIT_MS, WIDGET_RELOAD_AFTER_MS,
  shouldRunWidgetNetworkRefresh, bestEffortWidgetRefresh, widgetReloadPolicy,
});
assert.deepEqual(presented, [fallbackView], "bootstrap failure must still present one cached view");
const cachedTimelineEvents: string[] = [];
await runInNewContext(stripTypeScriptTypes(widgetRun) + "\nrun()", {
  Widget: { family: "systemMedium", present: () => cachedTimelineEvents.push("present") },
  createDiagnosticFlowId: () => "synthetic-cached-widget",
  writeRuntimeCapabilities() {}, writeDiagnostic() {}, flushDiagnostics() {}, beginDiagnosticFlow() {},
  widgetRunGapMs() {}, readWidgetRunAtMs() {}, recordWidgetRunAtMs() {}, backgroundHostBootstrap() {},
  lastNetworkRefreshSuccessAtMs: () => Date.now(),
  refreshAllShipments() { assert.fail("the cached timeline must stay offline"); },
  retireExpiredMealActivities: async () => { cachedTimelineEvents.push("retire"); },
  widgetContent: () => fallbackView, widgetPresentationKind, createWidgetStateHolder: () => ({ state: null }),
  WIDGET_REFRESH_BUDGET_MS, WIDGET_REFRESH_WAIT_MS, WIDGET_RELOAD_AFTER_MS,
  shouldRunWidgetNetworkRefresh, bestEffortWidgetRefresh, widgetReloadPolicy,
});
assert.deepEqual(cachedTimelineEvents, ["retire", "present"],
  "a cached timeline must retire expired meal activities before handing control back to WidgetKit");
const indexSource = await readFile(resolve(projectDir, "index.tsx"), "utf8");
const { readSyncSource } = await import("./sync-source-helper");
const syncSource = readSyncSource();
assert.match(
  widgetSource,
  /shouldRunWidgetNetworkRefresh\(\s*lastNetworkRefreshSuccessAtMs\(\),?\s*\)[\s\S]*?if \(bootstrapReady && \(shouldRefresh \|\| retryWaybills\) && waitMs > 1_000\)[\s\S]*?await bestEffortWidgetRefresh[\s\S]*?const budget = Math\.min\(WIDGET_REFRESH_BUDGET_MS, waitMs - 1_000\)[\s\S]*?backgroundRefreshOptions\(budget\)[\s\S]*?Widget\.present\(content,/,
  "widget freshness must be based on successful network work rather than unrelated local state writes",
);
// Watch rows run concurrently beside the domestic pass inside the same budget and never discard its result (§8.4 #6).
assert.match(
  widgetSource,
  /const options = \{ \.\.\.backgroundRefreshOptions\(budget\), widgetTimeline: true \};[\s\S]*?Promise\.all\(\[\s*refreshAllShipments\(undefined, options\),\s*initialState \? refreshDueWatchShipments\(initialState, budget\)/,
  "the widget runs Watch reads concurrently with the domestic pass while isolating failures",
);
assert.deepEqual(backgroundRefreshOptions(WIDGET_REFRESH_BUDGET_MS), {
  budgetMs: WIDGET_REFRESH_BUDGET_MS, accountOrderProjection: true, backgroundHostSafe: true,
});
assert.equal(fullRefreshHostPolicy(backgroundRefreshOptions(WIDGET_REFRESH_BUDGET_MS)).accountOrderProjection, false);
assert.doesNotMatch(widgetSource, /BackgroundKeeper/);

const runFullRefreshSource = syncSource.match(
  /async function runFullRefresh\([\s\S]*?\n}\n\nexport function refreshAllShipments/,
)?.[0] || "";
const synchronizeAccountListSource = syncSource.match(
  /async function synchronizeAccountList\([\s\S]*?\n}\n\nexport async function bindPhone/,
)?.[0] || "";
const bindPhoneSource = syncSource.match(
  /export async function bindPhone\([\s\S]*?^}/m,
)?.[0];
assert.ok(bindPhoneSource, "the binding operation must be found before checking its side effects");
assert.match(
  runFullRefreshSource,
  /synchronizeAccountList\([\s\S]*?hostPolicy\.accountFollowupReserveMs/,
);
assert.doesNotMatch(runFullRefreshSource, /refreshMissingShipmentHistories/);
assert.match(runFullRefreshSource, /projectAccountOrders\([\s\S]*?!hostPolicy\.accountOrderProjection/,
  "background projection only applies text identity; it cannot load H5");
assert.match(
  runFullRefreshSource,
  /refreshShipmentEnrichment\([\s\S]*?enrichmentDeadlineAtMs/,
  "the pipeline must receive the host's enrichment deadline",
);
const enrichmentSource = syncSource.match(
  /async function refreshShipmentEnrichment\([\s\S]*?\n}/,
)?.[0] || "";
assert.match(
  enrichmentSource,
  /while \(active\.size < MANUAL_REFRESH_CONCURRENCY && queued\.length && !deadlineExpired\(deadlineAtMs\)\)/,
  "the pipeline must check the host deadline before admitting either account or manual work",
);
assert.doesNotMatch(
  runFullRefreshSource,
  /requestWidgetReload\(\)/,
  "persisting a checkpoint must not launch a competing widget runtime",
);
assert.doesNotMatch(
  indexSource,
  /requestWidgetReload\(\)/,
  "opening the app must not launch a widget refresh beside the foreground refresh",
);
assert.match(
  syncSource,
  /!options\.backgroundHostSafe[\s\S]*?statePresentationFingerprint\(summary\.state\) !==[\s\S]*?statePresentationFingerprint\(before\.state\)[\s\S]*?requestWidgetReload\(\)/,
  "a foreground full refresh reloads widgets only after visible shipment state changes",
);
assert.doesNotMatch(
  bindPhoneSource,
  /requestWidgetReload\(\)/,
  "persisting a binding must not launch a widget beside its immediate full refresh",
);
// D4/D175: the list stage starts without a line (beginDiagnosticFlow) and ends with account.sync.completed or failed.
for (const [writer, event] of [["beginDiagnosticFlow", "account.sync.started"], ["writeDiagnostic", "account.sync.failed"],
  ["writeDiagnostic", "account.sync.completed"]]) {
  assert.match(synchronizeAccountListSource, new RegExp(
    `${writer}\\(\\s*"${event.replaceAll(".", "\\.")}"[\\s\\S]*?budgetMs: stageBudgetMs\\(listDeadlineAtMs, startedAt\\)`,
  ), `${event} must report the account stage budget`);
}

console.log("widget runtime family dispatch tests passed");

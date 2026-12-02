import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import { runInNewContext } from "node:vm";
import {
  bestEffortWidgetRefresh,
  createWidgetStateHolder,
  shouldRunWidgetNetworkRefresh,
  WIDGET_REFRESH_BUDGET_MS,
  WIDGET_REFRESH_WAIT_MS,
  WIDGET_RELOAD_AFTER_MS,
  widgetPresentationKind,
  widgetReloadPolicy,
} from "../widget/runtime";
import { backgroundRefreshOptions } from "../services/background-refresh";
import { readSyncSource } from "./sync-source-helper";

test("background refresh admits observed Cainiao automatic rows lacking listHeadline without manual pull-to-refresh", () => {
  const syncSource = readSyncSource();
  const runFullRefreshSource = syncSource.match(
    /async function runFullRefresh\([\s\S]*?\n}\n\nexport function refreshAllShipments/,
  )?.[0] || "";
  assert.ok(runFullRefreshSource.length > 0, "located runFullRefresh");
  assert.doesNotMatch(
    runFullRefreshSource,
    /forceManualRefresh\s*&&\s*account\.observedOwnerKeys\.has\(ownerKey\)\)[\s\S]{0,80}!listHeadline/,
    "missing listHeadline supplementation must not be gated behind forceManualRefresh",
  );
  assert.match(
    runFullRefreshSource,
    /account\.succeeded > 0 && account\.observedOwnerKeys\.has\(ownerKey\) &&\s*\(cainiaoHasTrajectoryGap\(shipment, gapNow\) \|\| !listHeadline\(shipment\.timeline\)\)/,
    "observed Cainiao automatic rows without a headline enter cainiaoFollowupIds in both background and foreground refreshes",
  );
});

test("backgroundHostSafe prioritizes refreshShipmentEnrichment ahead of pullCloudPddParcels so v5_query headlines are never starved", () => {
  const syncSource = readSyncSource();
  const runFullRefreshSource = syncSource.match(
    /async function runFullRefresh\([\s\S]*?\n}\n\nexport function refreshAllShipments/,
  )?.[0] || "";
  const foregroundGuardIdx = runFullRefreshSource.indexOf("if (!backgroundHostSafe) {\n      await runCloudPddPull();");
  const enrichmentCallIdx = runFullRefreshSource.indexOf("await refreshShipmentEnrichment(");
  const backgroundTailIdx = runFullRefreshSource.indexOf("if (backgroundHostSafe) {\n      await runCloudPddPull();");
  assert.ok(
    foregroundGuardIdx > 0 && enrichmentCallIdx > foregroundGuardIdx && backgroundTailIdx > enrichmentCallIdx,
    "foreground pulls cloud PDD before enrichment while backgroundHostSafe runs enrichment before bounded cloud PDD pull",
  );
});

test("widget background refresh runs synchronizeParcelCloudRecords + enrichPendingCloudShipments within remaining budget and presents enriched state", async () => {
  const widgetSource = readFileSync(new URL("../widget.tsx", import.meta.url), "utf8");
  const widgetRun = widgetSource.slice(
    widgetSource.indexOf("async function run()"),
    widgetSource.lastIndexOf("void run();"),
  );
  const callOrder: string[] = [];
  const presented: unknown[] = [];
  const enrichedState = { revision: 9, shipments: [{ id: "yto-9604", headline: "【重庆市】您的包裹已由物流公司揽收" }] };

  await runInNewContext(`${stripTypeScriptTypes(widgetRun)}\nrun()`, {
    Date: { now: () => 10_000 },
    Widget: { family: "systemMedium", present: (view: unknown) => presented.push(view) },
    createDiagnosticFlowId: () => "widget-bg-headline-test",
    writeRuntimeCapabilities() {},
    writeDiagnostic() {},
    flushDiagnostics() {},
    beginDiagnosticFlow: () => () => {},
    widgetRunGapMs: () => 120_000,
    readWidgetRunAtMs: () => 0,
    recordWidgetRunAtMs() {},
    lastNetworkRefreshSuccessAtMs: () => 0,
    backgroundHostBootstrap() {
      callOrder.push("bootstrap");
    },
    loadWidgetSnapshot: () => ({ headline: null, rows: [] }),
    safelyLoadWidgetSnapshot: (fn: () => unknown) => ({ ok: true, value: fn() }),
    loadState: () => ({ revision: 5, shipments: [] }),
    peekStateRevision: () => 5,
    refreshAllShipments: async () => {
      callOrder.push("refreshAllShipments");
      return { attempted: 1, succeeded: 1, failed: 0, state: { revision: 6, shipments: [] } };
    },
    refreshDueWatchShipments: async () => undefined,
    ensureMealRules: async () => true,
    synchronizeMeals: async () => {
      callOrder.push("synchronizeMeals");
    },
    mealCredentialScope: () => "formal-scope",
    synchronizeParcelCloudRecords: async (budgetMs: number) => {
      assert.ok(budgetMs >= 800 && budgetMs <= 3_000);
      callOrder.push("synchronizeParcelCloudRecords");
    },
    enrichPendingCloudShipments: async (_publish: unknown, opts: { budgetMs?: number; backgroundHostSafe?: boolean }) => {
      assert.equal(opts?.backgroundHostSafe, true);
      assert.ok((opts?.budgetMs ?? 0) > 1_000);
      callOrder.push("enrichPendingCloudShipments");
      return enrichedState;
    },
    retireCompletedParcelActivities: async () => {},
    lastBackgroundRefreshMetrics: () => undefined,
    widgetContent: (state: unknown) => ({ presentedState: state }),
    widgetPresentationKind,
    createWidgetStateHolder,
    WIDGET_REFRESH_BUDGET_MS,
    WIDGET_REFRESH_WAIT_MS,
    WIDGET_RELOAD_AFTER_MS,
    shouldRunWidgetNetworkRefresh,
    bestEffortWidgetRefresh,
    widgetReloadPolicy,
    backgroundRefreshOptions,
  });

  assert.ok(callOrder.includes("refreshAllShipments"));
  assert.ok(callOrder.includes("synchronizeParcelCloudRecords"));
  assert.ok(callOrder.includes("enrichPendingCloudShipments"));
  assert.ok(
    callOrder.indexOf("refreshAllShipments") < callOrder.indexOf("synchronizeParcelCloudRecords") &&
      callOrder.indexOf("synchronizeParcelCloudRecords") < callOrder.indexOf("enrichPendingCloudShipments"),
    `expected domestic refresh -> cloud pull -> pending headline enrichment order, got ${callOrder.join(" -> ")}`,
  );
  assert.deepEqual(presented, [{ presentedState: enrichedState }]);
});

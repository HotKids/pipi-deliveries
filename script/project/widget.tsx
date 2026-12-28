import { Script, Widget } from "scripting";
import type { AppState, WidgetSnapshot } from "./models";
import { formatCjkSpacing } from "./services/cjk-spacing";
import { readAppStateSnapshot, loadWidgetSnapshot, peekStateRevision, refreshDueWatchShipments, visibleShipments } from "./services/storage";
import { retireCompletedParcelActivities, retireExpiredMealActivities } from "./services/parcel-live-activity";
import { pendingWidgetWaybills } from "./services/account-sync";
import { buildWidgetSnapshot } from "./services/status";
import {
  lastNetworkRefreshSuccessAtMs,
  lastWidgetNetworkFailure,
  recordWidgetNetworkFailure,
} from "./services/refresh-runtime-state";
import { FallbackWidget } from "./widget/FallbackWidget";
import { MediumWidget } from "./widget/MediumWidget";
import { SmallWidget } from "./widget/SmallWidget";
import { enrichPendingCloudShipments, lastBackgroundRefreshMetrics, refreshAllShipments } from "./services/sync";
import { ensureMealRules } from "./services/carrier-authority";
import { mealCredentialScope } from "./services/meal/rules";
import { synchronizeMeals } from "./services/meal/cloud";
import { synchronizeParcelCloudRecords } from "./services/parcel-cloud-sync";
import {
  bestEffortWidgetRefresh,
  createWidgetStateHolder,
  safelyLoadWidgetSnapshot,
  shouldRunWidgetNetworkRefresh,
  WIDGET_REFRESH_BUDGET_MS,
  WIDGET_REFRESH_WAIT_MS,
  WIDGET_RELOAD_AFTER_MS,
  widgetRefreshWaitBudgetMs,
  widgetReloadPolicy,
  widgetPresentationKind,
} from "./widget/runtime";
import {
  readWidgetRunAtMs,
  recordWidgetRunAtMs,
  widgetRunGapMs,
} from "./widget/telemetry";
import {
  beginDiagnosticFlow, createDiagnosticFlowId, flushDiagnostics, writeDiagnostic, writeRuntimeCapabilities,
  type DiagnosticDetails,
} from "./services/logger";
import { backgroundHostBootstrap, backgroundRefreshOptions } from "./services/background-refresh";

function formatWidgetSnapshotForDisplay(raw: WidgetSnapshot): WidgetSnapshot {
  return {
    ...raw,
    headline: raw.headline ? { ...raw.headline, label: formatCjkSpacing(raw.headline.label) } : null,
    rows: raw.rows.map((row) => ({
      ...row,
      statusLabel: formatCjkSpacing(row.statusLabel),
      latestDetail: formatCjkSpacing(row.latestDetail),
      ...(row.note ? { note: formatCjkSpacing(row.note) } : {}),
    })),
  };
}

function widgetContent(refreshedState?: AppState | null, preparedSnapshot?: WidgetSnapshot) {
  const kind = widgetPresentationKind(String(Widget.family || ""));
  if (kind === "unsupported") {
    return (
      <FallbackWidget
        title="暂不支持此尺寸"
        detail="请选择 2×2 或 4×2 小组件"
      />
    );
  }
  try {
    const snapshotResult = safelyLoadWidgetSnapshot(() => {
      if (!refreshedState && preparedSnapshot) return preparedSnapshot;
      const now = Date.now();
      return refreshedState
        ? buildWidgetSnapshot(visibleShipments(refreshedState, now), now)
        : loadWidgetSnapshot(now);
    });
    if (!snapshotResult.ok) throw new Error("widget state unavailable");
    const snapshot = formatWidgetSnapshotForDisplay(snapshotResult.value);
    const displaySize = Widget.displaySize;
    const openSearchURL = Script.createRunSingleURLScheme(Script.name, {
      focus: "search",
    });
    const openHomeURL = Script.createRunSingleURLScheme(Script.name, {});
    const openShipmentURL = (shipment: string) =>
      Script.createRunSingleURLScheme(Script.name, { shipment });
    return kind === "medium" ? (
      <MediumWidget
        snapshot={snapshot}
        openHomeURL={openHomeURL}
        openSearchURL={openSearchURL}
        openShipmentURL={openShipmentURL}
        displayHeight={displaySize.height}
      />
    ) : (
      <SmallWidget
        snapshot={snapshot}
        openHomeURL={openHomeURL}
        openSearchURL={openSearchURL}
        openShipmentURL={openShipmentURL}
        displayWidth={displaySize.width}
        displayHeight={displaySize.height}
      />
    );
  } catch {
    let openURL: string | undefined;
    try {
      openURL = Script.createRunSingleURLScheme(Script.name, {});
    } catch {
      openURL = undefined;
    }
    return (
      <FallbackWidget
        title="本地数据暂不可用"
        detail="打开派派助手后重试"
        openURL={openURL}
      />
    );
  }
}

async function run() {
  // 方案 A 验证 (2026-09-04): the widget timeline is our only background refresh path, and WidgetKit documents neither
  // its cadence nor an execution budget. One record answers both from the log alone (D159, plan step 5, owner
  // 2026-11-21 「删噪声，低价值类保底降到 10（推荐）」): `widget.run.completed` carries the observed cadence
  // (`sincePreviousMs`), the refresh outcome and the run's duration. A run the extension killed writes no end line;
  // its marker is reported as unfinished by the next host start (D4).
  const startedAtMs = Date.now();
  const flowId = createDiagnosticFlowId("widget");
  writeRuntimeCapabilities("widget", flowId);
  const gapMs = widgetRunGapMs(readWidgetRunAtMs(), startedAtMs);
  recordWidgetRunAtMs(startedAtMs);
  const kind = widgetPresentationKind(String(Widget.family || ""));
  const checkpoint = beginDiagnosticFlow("widget.run.started", {
    flowId,
    stage: "widget_timeline",
    widgetSize: kind,
    budgetMs: WIDGET_REFRESH_BUDGET_MS,
    ...(gapMs == null ? {} : { sincePreviousMs: gapMs }),
  });
  const finish = (result: string, extra: DiagnosticDetails = {}, level: "info" | "warning" = "info") =>
    writeDiagnostic("widget.run.completed", {
      flowId,
      stage: "widget_timeline",
      widgetSize: kind,
      budgetMs: WIDGET_REFRESH_BUDGET_MS,
      ...(gapMs == null ? {} : { sincePreviousMs: gapMs }),
      ...extra,
      ...checkpoint?.("present"),
      result,
      durationMs: Date.now() - startedAtMs,
      reloadAfterMs: WIDGET_RELOAD_AFTER_MS,
    }, level);
  if (kind === "unsupported") {
    // 不支持的尺寸直接兜底，不做网络刷新，也不等预算（2026-09-06 静态审查发现）。
    checkpoint?.("render");
    const content = widgetContent();
    finish("unsupported");
    flushDiagnostics();
    Widget.present(content, { reloadPolicy: widgetReloadPolicy() });
    return;
  }
  const prepStartedAtMs = Date.now();
  let bootstrapReady = false;
  try {
    backgroundHostBootstrap();
    bootstrapReady = true;
  } catch {
    /* Reported as the run's result below. */
  }
  let initialState: AppState | undefined;
  let preparedSnapshot: WidgetSnapshot | undefined;
  if (bootstrapReady && typeof readAppStateSnapshot === "function") {
    try {
      initialState = readAppStateSnapshot().state;
      if (
        initialState &&
        typeof buildWidgetSnapshot === "function" &&
        typeof visibleShipments === "function"
      ) {
        const snapshotNow = Date.now();
        preparedSnapshot = buildWidgetSnapshot(
          visibleShipments(initialState, snapshotNow),
          snapshotNow,
        );
      }
    } catch {
      /* Domestic refresh still runs with its own state load. */
    }
  }
  if (typeof retireExpiredMealActivities === "function") await retireExpiredMealActivities();
  const preparationMs = Date.now() - prepStartedAtMs;
  let shouldRefresh = true;
  let backedOffAfterFailure = false;
  let retryWaybills = false;
  try {
    shouldRefresh = shouldRunWidgetNetworkRefresh(
      lastNetworkRefreshSuccessAtMs(),
    );
    if (!shouldRefresh && initialState) {
      retryWaybills = pendingWidgetWaybills(initialState).length > 0;
    } else if (shouldRefresh && typeof lastWidgetNetworkFailure === "function") {
      const failure = lastWidgetNetworkFailure();
      if (
        !shouldRunWidgetNetworkRefresh(0, Date.now(), {
          failedAtMs: failure.failedAtMs,
          stateRevision: failure.stateRevision,
          currentStateRevision: initialState?.revision,
        })
      ) {
        shouldRefresh = false;
        backedOffAfterFailure = true;
      }
    }
  } catch {
    shouldRefresh = true;
  }
  const refreshed = createWidgetStateHolder();
  const waitMs = WIDGET_REFRESH_WAIT_MS - (Date.now() - startedAtMs);
  let result = "bootstrap_failed";
  let extra: DiagnosticDetails = {};
  let level: "info" | "warning" = "warning";
  let checkpointLookupMs = 0;
  if (bootstrapReady && (shouldRefresh || retryWaybills) && waitMs > 1_000) {
    checkpoint?.("refresh");
    const refreshStartedAtMs = Date.now();
    let watchState: AppState | undefined;
    const effectiveWaitMs = typeof widgetRefreshWaitBudgetMs === "function"
      ? widgetRefreshWaitBudgetMs(waitMs)
      : Math.max(1, waitMs - 600);
    const outcome = await bestEffortWidgetRefresh(async () => {
      const budget = Math.min(WIDGET_REFRESH_BUDGET_MS, waitMs - 1_000);
      const options = { ...backgroundRefreshOptions(budget), widgetTimeline: true };
      if (retryWaybills) {
        const summary = await refreshAllShipments(undefined, { ...options, widgetWaybillRetry: true });
        refreshed.state = summary.state;
        return summary;
      }
      const syncWidgetMeals = async (mealBudgetMs: number): Promise<void> => {
        try {
          if (typeof synchronizeMeals !== "function") return;
          const remainingBeforeRules = mealBudgetMs - (Date.now() - refreshStartedAtMs);
          if (remainingBeforeRules <= 1_000) return;
          if (typeof ensureMealRules === "function" && !(await ensureMealRules("meal_sync"))) return;
          const remainingForMeals = mealBudgetMs - (Date.now() - refreshStartedAtMs);
          if (remainingForMeals <= 800) return;
          await synchronizeMeals(Math.min(4_000, Math.max(800, remainingForMeals)));
        } catch {
          /* Best-effort cloud meal sync never blocks domestic or Watch widget refresh. */
        }
      };
      if (!initialState && typeof readAppStateSnapshot === "function") {
        try { initialState = readAppStateSnapshot().state; } catch { /* Domestic refresh still runs with its own state load. */ }
      }
      const [summary, watch] = await Promise.all([
        refreshAllShipments(undefined, options),
        initialState ? refreshDueWatchShipments(initialState, budget) : Promise.resolve(undefined),
        syncWidgetMeals(budget),
      ]);
      watchState = watch;
      let domestic = !summary.skipReason && summary.state ? summary.state : null;
      let ranCloudSync = false;
      try {
        const remainingForCloud = budget - (Date.now() - refreshStartedAtMs);
        if (
          remainingForCloud > 1_200 &&
          typeof synchronizeParcelCloudRecords === "function" &&
          (typeof mealCredentialScope !== "function" || Boolean(mealCredentialScope()))
        ) {
          ranCloudSync = true;
          await synchronizeParcelCloudRecords(Math.min(3_000, Math.max(800, remainingForCloud - 400)));
          const remainingForEnrich = budget - (Date.now() - refreshStartedAtMs);
          if (remainingForEnrich > 1_000 && typeof enrichPendingCloudShipments === "function") {
            // Cloud-imported parcels lacking tracks stay hidden until supplemented; disable paid AI carrier
            // recognition and paid Kdniao fallback inside the 7s widget budget so an interrupted widget never burns lifetime attempts.
            const cloudEnriched = await enrichPendingCloudShipments(undefined, {
              budgetMs: remainingForEnrich,
              backgroundHostSafe: true,
              allowPaidCarrierRecognition: false,
              allowKdniao: false,
            });
            if (cloudEnriched && (!domestic || cloudEnriched.revision > domestic.revision)) {
              domestic = cloudEnriched;
            }
          }
        }
      } catch {
        /* Best-effort cloud parcel sync and pending cloud-parcel track supplement never block widget presentation. */
      }
      if (typeof readAppStateSnapshot === "function") {
        const shouldReloadAfterCloud =
          ranCloudSync ||
          !domestic ||
          (typeof peekStateRevision === "function"
            ? (() => {
                const rev = peekStateRevision();
                return rev === 0 || rev > domestic.revision;
              })()
            : false);
        if (shouldReloadAfterCloud) {
          try {
            const latestAfterCloud = readAppStateSnapshot().state;
            if (latestAfterCloud && (!domestic || latestAfterCloud.revision > domestic.revision)) {
              domestic = latestAfterCloud;
            }
          } catch {
            /* Keep earlier domestic snapshot if trailing disk read fails. */
          }
        }
      }
      refreshed.state = watch && (!domestic || watch.revision > domestic.revision) ? watch : domestic;
      if (typeof retireCompletedParcelActivities === "function" && refreshed.state) {
        await retireCompletedParcelActivities(refreshed.state);
      }
      return summary;
    }, effectiveWaitMs);
    if (outcome !== "completed" && outcome !== "partial") {
      const checkpointStartedAtMs = Date.now();
      let checkpointState: AppState | undefined;
      const shouldReadDiskState =
        !initialState ||
        (typeof peekStateRevision === "function"
          ? (() => {
              const rev = peekStateRevision();
              return rev === 0 || rev > initialState.revision;
            })()
          : true);
      if (shouldReadDiskState && typeof readAppStateSnapshot === "function") {
        try {
          const latestPersisted = readAppStateSnapshot().state;
          if (latestPersisted && (!initialState || latestPersisted.revision > initialState.revision)) {
            checkpointState = latestPersisted;
          }
        } catch {
          /* Keep watchState or early prepared initialState when disk read is unavailable. */
        }
      }
      checkpointLookupMs = Math.max(0, Date.now() - checkpointStartedAtMs);
      refreshed.state =
        watchState && (!checkpointState || watchState.revision >= checkpointState.revision)
          ? watchState
          : (checkpointState ?? null);
      if (
        !retryWaybills && (outcome === "timed_out" || outcome === "failed") &&
        !refreshed.state &&
        typeof recordWidgetNetworkFailure === "function"
      ) {
        try {
          recordWidgetNetworkFailure(initialState?.revision ?? 0);
        } catch {
          /* Best-effort failure backoff metadata. */
        }
      }
    }
    const bgMetrics = typeof lastBackgroundRefreshMetrics === "function"
      ? lastBackgroundRefreshMetrics()
      : undefined;
    const totalCheckpointMs = (bgMetrics?.checkpointMs ?? 0) + checkpointLookupMs;
    result = outcome;
    extra = {
      preparationMs,
      ...(bgMetrics?.accountHttpMs != null ? { accountHttpMs: bgMetrics.accountHttpMs } : {}),
      ...(bgMetrics?.ownerWaitMs != null ? { ownerWaitMs: bgMetrics.ownerWaitMs } : {}),
      ...(totalCheckpointMs > 0 || outcome === "timed_out" ? { checkpointMs: totalCheckpointMs } : {}),
      ...(initialState ? { baseRevision: initialState.revision } : {}),
      ...(refreshed.state ? { resultRevision: refreshed.state.revision } : {}),
      ...(outcome === "skipped" ? { skipReason: "active_cross_runtime_refresh" } : {}),
      refreshMs: Date.now() - refreshStartedAtMs,
    };
    level = outcome === "completed" || outcome === "skipped" ? "info" : "warning";
  } else if (bootstrapReady) {
    result = shouldRefresh || retryWaybills ? "budget_exhausted" : "recent_state";
    extra = {
      preparationMs,
      ...(initialState ? { baseRevision: initialState.revision } : {}),
      skipReason: backedOffAfterFailure ? "cooldown" : result,
    };
    level = "info";
  }
  // The host destroys this context as soon as the timeline is presented, so the run must be
  // reported before that call, not after it.
  checkpoint?.("render");
  const finalizationStartedAtMs = Date.now();
  const snapshotReused = Boolean(!refreshed.state && preparedSnapshot);
  const content = widgetContent(
    snapshotReused ? undefined : (refreshed.state ?? initialState),
    snapshotReused ? preparedSnapshot : undefined,
  );
  const finalizationMs = Date.now() - finalizationStartedAtMs;
  const publicationBudgetLeftMs = Math.max(0, WIDGET_REFRESH_WAIT_MS - (Date.now() - startedAtMs));
  extra = {
    ...extra,
    ...(preparedSnapshot !== undefined || refreshed.state ? { snapshotReused } : {}),
    publicationBudgetLeftMs,
    finalizationMs,
  };
  finish(result, extra, level);
  flushDiagnostics();
  Widget.present(content, { reloadPolicy: widgetReloadPolicy() });
}

void run();

import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { inflateSync } from "node:zlib";
import { parcelCardArtwork } from "../services/parcel-card-appearance";
import { PARCEL_ACTIVITY_PREVIEW, type ParcelActivityContent } from "../services/parcel-pickup";
import * as widgetRuntime from "../widget/runtime";
import { widgetRunGapMs } from "../widget/telemetry";
import { installSharedFileMock } from "./shared-file-mock";

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

// --- Setup shared Scripting runtime mock for logger & storage tests ---
const memory = new Map<string, unknown>();
const appFiles = new Map<string, string>();
let diskReadCount = 0;
let sha256Count = 0;

Object.assign(globalThis, {
  Path: {
    join: (...parts: string[]) => parts.join("/").replace(/\/+/g, "/"),
  },
  Storage: {
    get<T>(key: string): T | null {
      return (memory.get(key) as T | undefined) ?? null;
    },
    set(key: string, value: unknown): boolean {
      memory.set(key, structuredClone(value));
      return true;
    },
    remove(key: string): void {
      memory.delete(key);
    },
  },
  Keychain: {
    get: (key: string) => (memory.get("kc:" + key) as string | undefined) ?? null,
    set: (key: string, value: string) => {
      memory.set("kc:" + key, value);
      return true;
    },
    remove: (key: string) => {
      memory.delete("kc:" + key);
      return true;
    },
  },
  Crypto: {
    sha256: (raw: string) => {
      sha256Count += 1;
      return {
        toHexString: () => createHmac("sha256", "").update(raw).digest("hex"),
      };
    },
    hmacSHA256: (data: string, key: string) => ({
      toHexString: () => createHmac("sha256", Buffer.from(key, "hex")).update(data).digest("hex"),
    }),
  },
  FileManager: {
    appGroupDocumentsDirectory: "/group",
    documentsDirectory: "/docs",
    createDirectorySync: (path: string) => {
      memory.set("dir:" + path, true);
    },
    existsSync: (path: string) => appFiles.has(path) || memory.has("dir:" + path),
    isFileSync: (path: string) => appFiles.has(path),
    isDirectorySync: (path: string) => memory.has("dir:" + path),
    readDirectorySync: (path: string) =>
      [...appFiles.keys()]
        .filter(k => k.slice(0, k.lastIndexOf("/")) === path)
        .map(k => k.slice(path.length + 1)),
    readAsStringSync: (path: string) => {
      diskReadCount += 1;
      const val = appFiles.get(path);
      if (val === undefined) throw new Error(`missing file: ${path}`);
      return val;
    },
    writeAsStringSync: (path: string, content: string) => {
      appFiles.set(path, content);
    },
    renameSync: (src: string, dst: string) => {
      const val = appFiles.get(src);
      if (val === undefined) throw new Error(`missing rename src: ${src}`);
      appFiles.delete(src);
      appFiles.set(dst, val);
    },
    removeSync: (path: string) => {
      appFiles.delete(path);
    },
  },
});
installSharedFileMock(memory);

// ============================================================================
// 1. Diagnostic recording 60-minute auto-stop, cutoff, legacy migration & footer
// ============================================================================
{
  let fakeNow = Date.UTC(2026, 10, 28, 12, 0, 0);
  const realDateNow = Date.now;
  Date.now = () => fakeNow;
  try {
    const logger = await import("../services/logger");
    assert.equal(logger.DIAGNOSTIC_RECORDING_WINDOW_MS, 60 * 60 * 1_000);

    // Cold-open snapshot loaded flag starts false until first read completes.
    logger.resetDiagnosticsSnapshotLoadedForTests();
    assert.equal(logger.hasLoadedDiagnosticsSnapshot(), false);
    await logger.readDiagnosticsSnapshot();
    assert.equal(logger.hasLoadedDiagnosticsSnapshot(), true);

    // Manual start creates a 60-minute session.
    logger.clearDiagnostics();
    logger.setDiagnosticsEnabled(false);
    assert.equal(logger.diagnosticsEnabled(), false);
    assert.equal(logger.diagnosticsRecordingDeadlineAtMs(), null);

    logger.setDiagnosticsEnabled(true);
    const firstDeadline = fakeNow + logger.DIAGNOSTIC_RECORDING_WINDOW_MS;
    assert.equal(logger.diagnosticsEnabled(), true);
    assert.equal(logger.diagnosticsRecordingDeadlineAtMs(), firstDeadline);

    logger.writeDiagnostic("app.foreground.completed", { result: "reloaded", readDurationMs: 2 });
    logger.flushDiagnostics();
    await Promise.resolve();
    assert.equal(logger.readDiagnostics().length, 1);
    assert.equal(logger.readDiagnostics()[0]?.details.readDurationMs, 2);

    // Just before 60 minutes: still active.
    fakeNow = firstDeadline - 1;
    await Promise.resolve();
    assert.equal(logger.diagnosticsEnabled(), true);

    // At 60 minutes: expires cleanly, switch resets to stopped, new entries ignored, recorded entries preserved!
    fakeNow = firstDeadline;
    await Promise.resolve();
    assert.equal(logger.diagnosticsEnabled(), false);
    assert.equal(logger.diagnosticsRecordingDeadlineAtMs(), null);
    assert.equal(memory.get("pipi_deliveries_diagnostic_enabled_v1"), false);
    logger.writeDiagnostic("app.foreground.completed", { result: "reloaded", readDurationMs: 99 });
    logger.flushDiagnostics();
    await Promise.resolve();
    assert.equal(logger.readDiagnostics().length, 1, "expired session keeps prior entries and drops new writes");

    // Subsequent manual start begins a fresh 60-minute window.
    fakeNow += 10_000;
    logger.setDiagnosticsEnabled(true);
    const secondDeadline = fakeNow + logger.DIAGNOSTIC_RECORDING_WINDOW_MS;
    assert.equal(logger.diagnosticsEnabled(), true);
    assert.equal(logger.diagnosticsRecordingDeadlineAtMs(), secondDeadline);

    // Pending async batch from an expired session is dropped even if a new session starts before flush!
    logger.clearDiagnostics();
    logger.writeDiagnostic("app.foreground.completed", { result: "reloaded", readDurationMs: 5 });
    // Advance past secondDeadline BEFORE flushing bufferedEntries, then start Session 3.
    fakeNow = secondDeadline + 1_000;
    await Promise.resolve();
    logger.setDiagnosticsEnabled(true);
    logger.flushDiagnostics();
    await Promise.resolve();
    assert.equal(
      logger.readDiagnostics().length,
      0,
      "queued entry from expired session must not publish into a newly started session",
    );

    // Legacy formal migration: enabled boolean without deadline starts and persists a single 60m window.
    logger.setDiagnosticsEnabled(false);
    memory.set("pipi_deliveries_diagnostic_enabled_v1", true);
    memory.delete("pipi_deliveries_diagnostic_deadline_ms_v1");
    memory.delete("pipi_deliveries_diagnostic_started_at_ms_v1");
    memory.delete("pipi_deliveries_diagnostic_session_v1");
    await Promise.resolve();
    assert.equal(logger.diagnosticsEnabled(), true);
    assert.equal(
      memory.get("pipi_deliveries_diagnostic_deadline_ms_v1"),
      fakeNow + logger.DIAGNOSTIC_RECORDING_WINDOW_MS,
    );

    // Legacy installation with saved start timestamp older than 60m expires immediately.
    memory.set("pipi_deliveries_diagnostic_enabled_v1", true);
    memory.delete("pipi_deliveries_diagnostic_deadline_ms_v1");
    memory.set("pipi_deliveries_diagnostic_started_at_ms_v1", fakeNow - logger.DIAGNOSTIC_RECORDING_WINDOW_MS - 1);
    await Promise.resolve();
    assert.equal(logger.diagnosticsEnabled(), false);
    assert.equal(memory.get("pipi_deliveries_diagnostic_enabled_v1"), false);
  } finally {
    Date.now = realDateNow;
  }

  // Exact two-line footer & snapshotLoaded / async copy checks on DiagnosticLogPage.tsx
  const diagPage = readFileSync(join(projectRoot, "pages/DiagnosticLogPage.tsx"), "utf8");
  assert.ok(
    diagPage.includes("仅采集必要的诊断信息，相关数据仅限本地存储与使用。\\n无需调试时，建议保持关闭。"),
    "DiagnosticLogPage footer must match exact two-line copy",
  );
  assert.match(
    diagPage,
    /!groups\.length \? \(\s*snapshotLoaded \?/,
    "DiagnosticLogPage must only show empty state after a completed snapshot read",
  );
  assert.match(
    diagPage,
    /const menuItems = recent\.length >= items\.length \? recent : items;[\s\S]*?Dialog\.actionSheet[\s\S]*?const latestItems = await readDiagnosticsSnapshot\(\);/,
    "I9-9: Action menu reuses loaded items on open without awaiting disk I/O, and flushes/reads snapshot inside copy",
  );
  const beforeActionSheet = diagPage.slice(
    diagPage.indexOf("async function runAction()"),
    diagPage.indexOf("Dialog.actionSheet"),
  );
  assert.doesNotMatch(
    beforeActionSheet,
    /await\s+(?:drainAppDiagnostics|readDiagnosticsSnapshot)\b/,
    "I9-9: runAction must NEVER await drainAppDiagnostics or readDiagnosticsSnapshot before opening Dialog.actionSheet",
  );

  // I8-8 & I9-9 functional test: opening the menu performs ZERO disk flushes/reads beforehand, exposes
  // 复制日志 and 清空日志 immediately even when in-memory items are empty, and flushes/reads disk upon selecting 复制日志!
  const beginIdx = diagPage.indexOf("async function actions()");
  const endIdx = diagPage.indexOf("\n  return (\n", beginIdx);
  const actionBlock = stripTypeScriptTypes(diagPage.slice(beginIdx, endIdx));
  let capturedSheetActions: Array<{ label: string; destructive?: boolean }> = [];
  let shownItemsCount = -1;
  let drainsBeforeSheet = -1;
  let readsBeforeSheet = -1;
  let drainCalls = 0;
  let readCalls = 0;
  let copiedPayload = "";
  const diskWidgetEntry = {
    id: "widget-entry-1",
    at: "2026-11-28T12:00:00.000Z",
    level: "info",
    event: "widget.run.completed",
    details: { runtimeHost: "widget", result: "completed" },
  };
  const actionScope = {
    diagnosticsEnabled: () => false,
    setRecording: () => {},
    drainAppDiagnostics: async () => {
      drainCalls += 1;
    },
    peekRecentDiagnostics: () => [],
    readDiagnosticsSnapshot: async () => {
      readCalls += 1;
      return [diskWidgetEntry];
    },
    items: [],
    showItems: (next: unknown[]) => {
      shownItemsCount = next.length;
    },
    setSnapshotLoaded: () => {},
    diagnosticSummaryText: (entries: unknown[]) => `summary:${entries.length}`,
    diagnosticText: (entries: unknown[]) => `body:${entries.length}`,
    copyText: async (text: string) => {
      copiedPayload = text;
      return "copied";
    },
    Dialog: {
      actionSheet: async (opts: { actions: Array<{ label: string; destructive?: boolean }> }) => {
        drainsBeforeSheet = drainCalls;
        readsBeforeSheet = readCalls;
        capturedSheetActions = opts.actions;
        return 1; // Select 复制日志
      },
    },
    setNotice: () => {},
    ACTION_FAILED_TOAST: "操作失败，请稍后重试",
  };
  const invokeActions = Function(
    ...Object.keys(actionScope),
    `${actionBlock}\nreturn actions;`,
  )(...Object.values(actionScope)) as () => Promise<void>;
  await invokeActions();
  assert.equal(drainsBeforeSheet, 0, "I9-9: menu opens immediately without awaiting drainAppDiagnostics");
  assert.equal(readsBeforeSheet, 0, "I9-9: menu opens immediately without awaiting readDiagnosticsSnapshot");
  assert.deepEqual(
    capturedSheetActions.map((item) => item.label),
    ["开始记录", "复制日志", "清空日志"],
    "I8-8: action sheet still exposes both 复制日志 and 清空日志 when in-process memory is empty",
  );
  assert.equal(drainCalls, 1, "I9-9: drainAppDiagnostics runs after selecting 复制日志");
  assert.equal(readCalls, 1, "I9-9: readDiagnosticsSnapshot runs after selecting 复制日志");
  assert.equal(shownItemsCount, 1, "selecting 复制日志 updates displayed entries from persisted disk snapshot");
  assert.equal(copiedPayload, "summary:1\nbody:1");

  // I10-6: selecting 清空日志 with 0 logs shows "暂无日志" directly without opening Dialog.confirm,
  // while selecting 清空日志 when logs exist opens Dialog.confirm and clears on confirmation.
  let sheetSelection = 2; // 清空日志
  let snapshotEntries: unknown[] = [];
  let confirmCalls = 0;
  let clearCalls = 0;
  const notices: string[] = [];
  const clearScope = {
    ...actionScope,
    drainAppDiagnostics: async () => {
      drainCalls += 1;
    },
    readDiagnosticsSnapshot: async () => {
      readCalls += 1;
      return snapshotEntries;
    },
    clearDiagnostics: () => {
      clearCalls += 1;
    },
    Dialog: {
      actionSheet: async (opts: { actions: Array<{ label: string; destructive?: boolean }> }) => {
        drainsBeforeSheet = drainCalls;
        readsBeforeSheet = readCalls;
        capturedSheetActions = opts.actions;
        return sheetSelection;
      },
      confirm: async () => {
        confirmCalls += 1;
        return true;
      },
    },
    setNotice: (msg: string) => {
      notices.push(msg);
    },
  };
  const invokeClearFlow = Function(
    ...Object.keys(clearScope),
    `${actionBlock}\nreturn actions;`,
  )(...Object.values(clearScope)) as () => Promise<void>;

  drainCalls = 0;
  readCalls = 0;
  await invokeClearFlow();
  assert.equal(drainsBeforeSheet, 0, "I10-6 + I9-9: menu still opens immediately with 0 drains before sheet");
  assert.equal(readsBeforeSheet, 0, "I10-6 + I9-9: menu still opens immediately with 0 disk reads before sheet");
  assert.equal(confirmCalls, 0, "I10-6: empty log skips pointless confirmation dialog");
  assert.equal(clearCalls, 0);
  assert.deepEqual(notices, ["暂无日志"]);

  notices.length = 0;
  snapshotEntries = [diskWidgetEntry];
  await invokeClearFlow();
  assert.equal(confirmCalls, 1, "I10-6: non-empty log still prompts for confirmation before clearing");
  assert.equal(clearCalls, 1);
  assert.deepEqual(notices, ["日志已清空"]);
}

// ============================================================================
// 2. Optimization #1: Widget timeout publication headroom & preparedSnapshot reuse
// ============================================================================
{
  assert.equal(widgetRuntime.WIDGET_PUBLICATION_RESERVE_MS, 600);
  assert.equal(widgetRuntime.widgetRefreshWaitBudgetMs(7_800), 7_200);
  assert.equal(widgetRuntime.widgetRefreshWaitBudgetMs(400), 1);

  const widgetSource = readFileSync(join(projectRoot, "widget.tsx"), "utf8");
  assert.match(
    widgetSource,
    /if \(!refreshedState && preparedSnapshot\) return preparedSnapshot;/,
    "widgetContent must return preparedSnapshot directly when refreshedState is absent",
  );
  const runFn = widgetSource.slice(
    widgetSource.indexOf("async function run()"),
    widgetSource.lastIndexOf("void run();"),
  );

  let loadStateCalls = 0;
  let buildSnapshotCalls = 0;
  let presentedContent: unknown = null;
  const widgetContentCalls: Array<[unknown, unknown]> = [];
  const completedEntries: Array<{ event: string; details: Record<string, unknown>; level?: string }> = [];
  const preparedSnap = { headline: "1 件待取", activeCount: 1, rows: [] };

  await runInNewContext(
    `${stripTypeScriptTypes(runFn)}\nrun();`,
    {
      ...widgetRuntime,
      widgetContent: (refreshedState: unknown, preparedSnapshot: unknown) => {
        widgetContentCalls.push([refreshedState, preparedSnapshot]);
        if (!refreshedState && preparedSnapshot) return { reused: preparedSnapshot };
        throw new Error("expected preparedSnapshot reuse without re-running buildWidgetSnapshot");
      },
      Widget: {
        family: "systemMedium",
        displaySize: { width: 329, height: 155 },
        present: (content: unknown) => {
          presentedContent = content;
        },
      },
      Script: {
        name: "Pipi",
        createRunSingleURLScheme: (_name: string, q: Record<string, string>) =>
          "scripting://run?" + new URLSearchParams(q).toString(),
      },
      bestEffortWidgetRefresh: (refresh: Parameters<typeof widgetRuntime.bestEffortWidgetRefresh>[0]) =>
        widgetRuntime.bestEffortWidgetRefresh(refresh, 5),
      refreshAllShipments: () => new Promise(() => {}),
      refreshDueWatchShipments: () => Promise.resolve(undefined),
      lastBackgroundRefreshMetrics: () => ({
        accountHttpMs: 5_610,
        ownerWaitMs: 12,
        checkpointMs: 18,
      }),
      readAppStateSnapshot: () => {
        loadStateCalls += 1;
        return { state: { revision: 7, shipments: [] } };
      },
      peekStateRevision: () => 7,
      visibleShipments: () => [],
      buildWidgetSnapshot: () => {
        buildSnapshotCalls += 1;
        return preparedSnap;
      },
      loadWidgetSnapshot: () => {
        throw new Error("must reuse preparedSnapshot instead of reloading from disk");
      },
      createDiagnosticFlowId: () => "widget-timeout-reuse",
      writeRuntimeCapabilities() {},
      backgroundHostBootstrap() {},
      recordWidgetRunAtMs() {},
      recordWidgetNetworkFailure() {},
      beginDiagnosticFlow() {},
      backgroundRefreshOptions: (budgetMs: number) => ({ budgetMs }),
      flushDiagnostics() {},
      readWidgetRunAtMs: () => 0,
      lastNetworkRefreshSuccessAtMs: () => 0,
      lastWidgetNetworkFailure: () => ({ failedAtMs: 0, stateRevision: 0 }),
      widgetRunGapMs,
      writeDiagnostic: (event: string, details: Record<string, unknown>, level?: string) => {
        completedEntries.push({ event, details, level });
      },
    },
  );

  assert.equal(loadStateCalls, 1, "timeout with unchanged revision must not re-read full AppState from disk");
  assert.equal(buildSnapshotCalls, 1, "timeout with unchanged revision must reuse preparedSnapshot directly");
  assert.deepEqual(widgetContentCalls, [[undefined, preparedSnap]]);
  assert.ok(presentedContent != null, "Widget.present must receive rendered widget content");
  const done = completedEntries.find(e => e.event === "widget.run.completed");
  assert.ok(done, "widget.run.completed must be written before Widget.present");
  assert.equal(done.details.result, "timed_out");
  assert.equal(done.details.snapshotReused, true);
  assert.equal(done.details.accountHttpMs, 5_610);
  assert.equal(done.details.ownerWaitMs, 12);
  assert.equal(typeof done.details.checkpointMs, "number");
  assert.equal(typeof done.details.publicationBudgetLeftMs, "number");
  assert.equal(typeof done.details.finalizationMs, "number");
}

// ============================================================================
// 3. Optimization #2, #3, #4, #5: Storage appSnapshot reuse + source invariants
// ============================================================================
{
  const storage = await import("../services/storage");
  const baseState = storage.loadState();
  const saved = storage.saveState({
    ...baseState,
    shipments: baseState.shipments,
  });
  diskReadCount = 0;
  sha256Count = 0;
  const snapAfterSave = storage.readAppStateSnapshot();
  assert.equal(snapAfterSave.state, saved, "verified saveState must update in-memory appSnapshot identity");
  assert.ok(sha256Count <= 1, "verified appSnapshot skips inner payload SHA-256 and JSON.parse re-decoding");
  assert.ok(
    diskReadCount <= 2,
    "verified appSnapshot checks only the authoritative shared state and skips reading backup slots",
  );
  const reread = await storage.loadAppState();
  assert.equal(reread.revision, saved.revision);

  const homeSource = readFileSync(join(projectRoot, "pages/HomePage.tsx"), "utf8");
  assert.match(homeSource, /onAccountCheckpoint:\s*publishAccountCheckpoint/);
  const syncSource = readFileSync(join(projectRoot, "services/sync.ts"), "utf8");
  assert.match(syncSource, /firstUpdateMs/);
  assert.match(syncSource, /accountSucceeded/);
  assert.match(syncSource, /enrichmentAttempted/);
  assert.match(syncSource, /enrichmentSucceeded/);
  assert.match(syncSource, /enrichmentFailed/);

  const detailSource = readFileSync(join(projectRoot, "pages/DetailPage.tsx"), "utf8");
  assert.match(detailSource, /const WARM_DETAIL_CLOUD_CACHE_LIMIT = 64;/);
  assert.match(detailSource, /warmDetailCloudCache\.get\(/);

  const productImagesSource = readFileSync(join(projectRoot, "services/product-images.ts"), "utf8");
  assert.match(productImagesSource, /cacheLookupMs/);
  assert.match(productImagesSource, /decodeMs/);
  assert.match(productImagesSource, /networkMs/);
  assert.match(productImagesSource, /diagnosticIdentity/);
  const productThumbnailSource = readFileSync(join(projectRoot, "components/ProductThumbnail.tsx"), "utf8");
  assert.match(productThumbnailSource, /imageDiagnostics/);
}

// ============================================================================
// 4. Dynamic Island 60 × 60 circular artwork & locked 1:1 aspect ratio
// ============================================================================
function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodePngRgba(filePath: string): {
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
  rgba: Uint8Array;
} {
  const buf = readFileSync(filePath);
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < sig.length; i++) {
    assert.equal(buf[i], sig[i], `${filePath}: invalid PNG signature byte ${i}`);
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idatChunks: Buffer[] = [];
  while (offset < buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString("ascii");
    const data = buf.subarray(offset + 8, offset + 8 + length);
    offset += 12 + length;
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8]!;
      colorType = data[9]!;
    } else if (type === "IDAT") {
      idatChunks.push(data);
    } else if (type === "IEND") {
      break;
    }
  }
  assert.equal(bitDepth, 8, `${filePath}: expected 8-bit PNG`);
  assert.equal(colorType, 6, `${filePath}: expected RGBA (colorType=6) PNG`);
  const raw = inflateSync(Buffer.concat(idatChunks));
  const bpp = 4;
  const stride = width * bpp;
  assert.equal(raw.length, height * (1 + stride), `${filePath}: unexpected decompressed scanline byte count`);
  const rgba = new Uint8Array(width * height * bpp);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (1 + stride)]!;
    const rowIn = y * (1 + stride) + 1;
    const rowOut = y * stride;
    for (let i = 0; i < stride; i++) {
      const x = raw[rowIn + i]!;
      const left = i >= bpp ? rgba[rowOut + i - bpp]! : 0;
      const up = y > 0 ? rgba[rowOut - stride + i]! : 0;
      const upLeft = y > 0 && i >= bpp ? rgba[rowOut - stride + i - bpp]! : 0;
      let val = x;
      if (filter === 1) val = (x + left) & 0xff;
      else if (filter === 2) val = (x + up) & 0xff;
      else if (filter === 3) val = (x + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) val = (x + paethPredictor(left, up, upLeft)) & 0xff;
      else assert.equal(filter, 0, `${filePath}: unsupported PNG filter ${filter}`);
      rgba[rowOut + i] = val;
    }
  }
  return { width, height, bitDepth, colorType, rgba };
}

{
  const activityDir = join(projectRoot, "assets/parcel-activity");
  const expectedPlatforms = ["cainiao", "pinduoduo", "fengchao", "jingdong", "douyin"] as const;
  const expectedCouriers = [
    "danniao", "dbl", "default", "ems", "emsgj", "jd",
    "jtsd", "kysy", "sf", "sto", "uc", "yd", "yto", "yzpy", "zjs", "zto",
  ] as const;

  const islandFiles = readdirSync(activityDir).filter(name => name.startsWith("island-") && name.endsWith(".png"));
  assert.equal(
    islandFiles.length,
    expectedPlatforms.length + expectedCouriers.length,
    "all 5 platform + 16 distinct courier circular island icons must exist",
  );

  for (const name of [
    ...expectedPlatforms.map(p => `island-platform-${p}.png`),
    ...expectedCouriers.map(c => `island-carrier-${c}.png`),
  ]) {
    const fullPath = join(activityDir, name);
    const { width, height, rgba } = decodePngRgba(fullPath);
    assert.equal(width, 156, `${name}: width must be 156`);
    assert.equal(height, 156, `${name}: height must be 156`);

    const alphaAt = (x: number, y: number) => rgba[(y * width + x) * 4 + 3]!;
    // Outer 1px border (including all 4 corners) must be 100% transparent.
    for (let i = 0; i < 156; i++) {
      assert.equal(alphaAt(i, 0), 0, `${name}: top edge (x=${i}, y=0) must be transparent`);
      assert.equal(alphaAt(i, 155), 0, `${name}: bottom edge (x=${i}, y=155) must be transparent`);
      assert.equal(alphaAt(0, i), 0, `${name}: left edge (x=0, y=${i}) must be transparent`);
      assert.equal(alphaAt(155, i), 0, `${name}: right edge (x=155, y=${i}) must be transparent`);
    }
    // Diagonal corners inside the 152×152 box must also be transparent (true circle, not square!).
    for (const [cx, cy] of [[8, 8], [147, 8], [8, 147], [147, 147]] as const) {
      assert.equal(alphaAt(cx, cy), 0, `${name}: circle exterior (${cx},${cy}) must be transparent`);
    }

    // Non-transparent bounding box must be exact 2..153 on both X and Y (152×152 1:1 circle).
    let minX = 156, maxX = -1, minY = 156, maxY = -1;
    for (let y = 0; y < 156; y++) {
      for (let x = 0; x < 156; x++) {
        if (alphaAt(x, y) > 0) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    assert.equal(minX, 2, `${name}: minX must be 2`);
    assert.equal(maxX, 153, `${name}: maxX must be 153`);
    assert.equal(minY, 2, `${name}: minY must be 2`);
    assert.equal(maxY, 153, `${name}: maxY must be 153`);
    assert.equal(maxX - minX, maxY - minY, `${name}: circle width and height must be identical (1:1)`);
    assert.equal(alphaAt(78, 78), 255, `${name}: center pixel must be opaque`);
  }

  // Verify parcelCardArtwork mark vs sticker routing across station, handoff, and couriers.
  for (const platform of ["cainiao", "pinduoduo", "fengchao"] as const) {
    const art = parcelCardArtwork({ ...PARCEL_ACTIVITY_PREVIEW, platform });
    assert.deepEqual(art.mark, {
      path: `parcel-activity/island-platform-${platform}.png`,
      name: `island-platform-${platform}.png`,
    });
    assert.deepEqual(art.sticker, {
      path: `parcel-activity/${platform}.png`,
      name: `${platform}.png`,
    });
  }
  for (const platform of ["cainiao", "pinduoduo", "jingdong", "douyin"] as const) {
    const art = parcelCardArtwork({
      ...PARCEL_ACTIVITY_PREVIEW,
      kind: "handoff",
      platform: "pinduoduo",
      artworkChoice: platform,
    } as ParcelActivityContent);
    assert.deepEqual(art.mark, {
      path: `parcel-activity/island-platform-${platform}.png`,
      name: `island-platform-${platform}.png`,
    });
    assert.deepEqual(art.sticker, {
      path: `platform-accounts/${platform}.png`,
      name: `sticker-${platform}.png`,
    });
  }
  for (const carrierIcon of [
    "danniao", "dbl", "ems", "jd", "jdshopping", "jtsd",
    "kysy", "sf", "sto", "uc", "yd", "yto", "yzpy", "zjs", "zto",
  ] as const) {
    const art = parcelCardArtwork({ ...PARCEL_ACTIVITY_PREVIEW, carrierIcon });
    const expectedSticker = carrierIcon === "jdshopping" ? "jd" : carrierIcon;
    assert.deepEqual(art.mark, {
      path: carrierIcon === "jdshopping" ? "parcel-activity/island-platform-jingdong.png"
        : `parcel-activity/island-carrier-${carrierIcon}.png`,
      name: `island-carrier-${carrierIcon}.png`,
    });
    assert.deepEqual(art.sticker, {
      path: `parcel-activity/${expectedSticker}.png`,
      name: `${expectedSticker}.png`,
    });
  }

  // Verify live_activity.tsx locks 1:1 square aspectRatio and proportional scaleToFit for both minimal & compactLeading.
  const liveActivitySource = readFileSync(join(projectRoot, "live_activity.tsx"), "utf8");
  assert.match(liveActivitySource, /aspectRatio=\{\{\s*value:\s*1,\s*contentMode:\s*"fit"\s*\}\}/);
  assert.match(liveActivitySource, /idealWidth:\s*badgeSize[\s\S]*?maxWidth:\s*badgeSize[\s\S]*?idealHeight:\s*badgeSize[\s\S]*?maxHeight:\s*badgeSize/);
  assert.match(
    liveActivitySource,
    /<Image image=\{brand\} renderingMode="original" resizable scaleToFit frame=\{badgeFrame\} clipShape="circle" \/>/,
  );
  assert.doesNotMatch(liveActivitySource, /scaleToFill/);
  assert.match(liveActivitySource, /compactLeading=\{<HStack widgetURL=\{url\}>\{glyph\}<\/HStack>\}/);
  assert.match(liveActivitySource, /minimal=\{<HStack widgetURL=\{url\}>\{glyph\}<\/HStack>\}/);
}

console.log("ios responsiveness 2026-11-28 & circular Dynamic Island tests passed");

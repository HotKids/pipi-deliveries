import { RefreshInvalidatedError } from "../services/refresh-coordination";
import assert from "node:assert/strict";
import { setDiagnosticsEnabled, writeRuntimeCapabilities } from "../services/logger";
import { OperationTimeoutError } from "../services/deadline";
import { SCRIPT_CLIENT_BUILD } from "../services/build-track";
import { installSharedFileMock } from "./shared-file-mock";

const memory = new Map<string, unknown>();
let rejectWrites = false;
let rejectRemovals = false;
const DIAGNOSTIC_KEY = "pipi_deliveries_diagnostic_log_v1";

Object.assign(globalThis, {
  Storage: {
    get<T>(key: string): T | null {
      return (memory.get(key) as T | undefined) ?? null;
    },
    set(key: string, value: unknown): boolean {
      if (rejectWrites) throw new Error("synthetic storage failure");
      memory.set(key, structuredClone(value));
      return true;
    },
    remove(key: string): void {
      if (rejectRemovals) throw new Error("synthetic storage failure");
      memory.delete(key);
    },
  },
});
installSharedFileMock(memory);

// Diagnostics are recorded only when enabled: the formal track ships with recording off
// (user decision 2026-09-04), so a test that asserts on the log has to opt in explicitly.
setDiagnosticsEnabled(true);

const {
  beginDiagnosticFlow,
  classifyDiagnosticError,
  clearDiagnostics,
  diagnosticErrorDetails,
  diagnosticText,
  readDiagnostics,
  writeDiagnostic,
  writeDiagnosticBatch,
} = await import("../services/logger");

assert.equal(
  classifyDiagnosticError(Object.assign(new Error("快递同步响应异常"), {
    name: "AccountParseError",
  })),
  "protocol",
);
assert.equal(
  classifyDiagnosticError(Object.assign(new Error("快递详情参数无效"), {
    name: "AccountApiError",
  })),
  "validation",
);
assert.equal(
  classifyDiagnosticError(Object.assign(new Error("无法打开该快递详情"), {
    name: "AccountApiError",
  })),
  "validation",
);
assert.equal(
  classifyDiagnosticError(new Error("快递详情响应与当前运单不匹配")),
  "protocol",
);
assert.equal(
  classifyDiagnosticError(
    new Error("返回的物流信息与当前运单不符，请稍后重试"),
  ),
  "protocol",
);
assert.equal(
  classifyDiagnosticError(new Error("该快递已从列表中移除")),
  "removed",
);
assert.equal(
  classifyDiagnosticError(Object.assign(new Error("暂无轨迹"), {
    name: "Kuaidi100QueryError",
  })),
  "no_result",
);
assert.equal(
  classifyDiagnosticError(Object.assign(new Error("请求失败"), { status: 429 })),
  "rate_limited",
);
assert.equal(
  classifyDiagnosticError(Object.assign(new Error("上游拒绝"), {
    code: "upstream_rejected",
  })),
  "upstream",
);
assert.equal(
  classifyDiagnosticError(Object.assign(new Error("响应不匹配"), {
    code: "invalid_upstream_response",
  })),
  "protocol",
);
assert.equal(
  classifyDiagnosticError(Object.assign(new Error("承运商不支持"), {
    code: "invalid_company_code",
  })),
  "validation",
);
assert.equal(
  classifyDiagnosticError(new Error("Access Key 无效或已失效")),
  "authorization",
);
assert.equal(classifyDiagnosticError(new Error("服务暂不可用，请稍后重试")), "service");
for (const status of [401, 403, 502, 503]) {
  assert.deepEqual(diagnosticErrorDetails(Object.assign(new Error("服务暂不可用，请稍后重试"), {
    status, gatewayCode: "upstream_unavailable",
  })), {
    errorCategory: "upstream", httpStatus: status, failureCode: "upstream_unavailable",
  });
}
for (const [status, gatewayCode] of [[401, "unauthorized"], [403, "forbidden"]] as const) {
  assert.deepEqual(diagnosticErrorDetails(Object.assign(new Error("授权失败"), {
    status, gatewayCode,
  })), {
    errorCategory: "authorization", httpStatus: status, failureCode: gatewayCode,
  });
}
assert.deepEqual(
  diagnosticErrorDetails(Object.assign(new Error("授权失败"), {
    status: 401,
    gatewayCode: "expired_request",
  })),
  {
    errorCategory: "authorization",
    httpStatus: 401,
    failureCode: "expired_request",
  },
);
assert.deepEqual(
  diagnosticErrorDetails(Object.assign(new Error("授权失败"), {
    status: 403,
    gatewayCode: "phone_13800138000",
  })),
  {
    errorCategory: "authorization",
    httpStatus: 403,
  },
);
assert.deepEqual(
  diagnosticErrorDetails(Object.assign(new Error("上游拒绝"), {
    name: "AccountApiError",
    code: "UPSTREAM_REJECTED",
  })),
  {
    errorCategory: "upstream",
    failureCode: "upstream_rejected",
  },
);
assert.deepEqual(
  diagnosticErrorDetails(Object.assign(new Error("授权失败"), {
    status: 401,
    gatewayCode: "AbCdEfGhIjKlMnOp",
  })),
  {
    errorCategory: "authorization",
    httpStatus: 401,
  },
);

writeDiagnostic("binding.persisted", {
  source: "interface5",
  activeSource: "interface5",
  revision: 4,
  v5Bindings: 1,
  flowId: "binding-safe",
  result: "succeeded",
  phone: "13800138000",
  token: "secret-token",
} as never);

const first = readDiagnostics();
assert.equal(first.length, 1);
// 统一用词（2026-09-05）：调用点传 interface5，落日志一律写 v5。
assert.deepEqual(first[0]?.details, {
  clientBuild: SCRIPT_CLIENT_BUILD,
  source: "v5",
  activeSource: "v5",
  revision: 4,
  v5Bindings: 1,
  flowId: "binding-safe",
  result: "succeeded",
});
assert.equal(diagnosticText(first).includes("13800138000"), false);
assert.equal(diagnosticText(first).includes("secret-token"), false);

writeDiagnostic("detail.refresh.stage_failed", {
  waybillTail: "9613",
  sourceProvider: "cainiao",
  carrierCode: "YTO",
  routeKind: "cainiao",
  automatic: true,
  selected: true,
  webViewAllowed: true,
  routePointerPresent: true,
  routePresent: true,
  routeTrusted: true,
  waybillPresent: true,
  loadSettled: true,
  loadCompleted: true,
  evaluationAttempts: 7,
  evaluationFailures: 2,
  extractionSource: "dom",
  rawTrackCount: 4,
  validTrackCount: 3,
  effectiveTrackCount: 3,
  persisted: false,
  timelineProvider: "interface5",
  finalTimelineProvider: "interface5",
  detailTimelineProvider: "kuaidi100_h5",
  detailEffectiveTrackCount: 5,
  scriptVersion: "0.5-beta19",
  clientBuild: 25,
  exitReason: "no_timed_tracks",
  skipReason: "deadline_exhausted",
  routeUrl: "https://page.cainiao.com/secret",
  fullWaybill: "YT12345678909613",
} as never, "warning");
const cainiaoDiagnostic = readDiagnostics()[0]!;
assert.deepEqual(cainiaoDiagnostic.details, {
  // 统一用词（2026-09-05）：由 timelineProvider=interface5 推导出 level / interface；
  // interface5 是 feed（v5_list），不是按件详情槽 v5_query（2026-09-06）。
  interface: "v5",
  level: "v5_list",
  waybillTail: "9613",
  sourceProvider: "cainiao",
  carrierCode: "YTO",
  routeKind: "cainiao",
  automatic: true,
  selected: true,
  // D170: webViewAllowed was never written by the app and left the key list.
  routePointerPresent: true,
  routePresent: true,
  routeTrusted: true,
  waybillPresent: true,
  loadSettled: true,
  loadCompleted: true,
  evaluationAttempts: 7,
  evaluationFailures: 2,
  extractionSource: "dom",
  rawTrackCount: 4,
  validTrackCount: 3,
  effectiveTrackCount: 3,
  persisted: false,
  // 统一用词：包名落日志时写 level 词。
  timelineProvider: "v5_list",
  finalTimelineProvider: "v5_list",
  detailTimelineProvider: "k100_h5",
  detailEffectiveTrackCount: 5,
  scriptVersion: "0.5-beta19",
  clientBuild: SCRIPT_CLIENT_BUILD,
  exitReason: "no_timed_tracks",
  skipReason: "deadline_exhausted",
});
assert.equal(diagnosticText([cainiaoDiagnostic]).includes("9613"), true);
assert.equal(
  diagnosticText([cainiaoDiagnostic]).includes("YT12345678909613"),
  false,
);
assert.equal(
  diagnosticText([cainiaoDiagnostic]).includes("page.cainiao.com"),
  false,
);

writeDiagnostic("detail.refresh.primary_contest.completed", {
  executionBoundary: "host_budget",
  routeCaptured: true,
  v4QuerySupported: true,
  v4QuerySucceeded: false,
  k100H5Succeeded: true,
  primarySuccessCount: 1,
  primaryReachedTimelineStart: true,
  kdniaoAttempted: false,
  kdniaoSucceeded: false,
});
assert.deepEqual(readDiagnostics()[0]?.details, {
  clientBuild: SCRIPT_CLIENT_BUILD,
  executionBoundary: "host_budget",
  routeCaptured: true,
  v4QuerySupported: true,
  v4QuerySucceeded: false,
  k100H5Succeeded: true,
  primarySuccessCount: 1,
  primaryReachedTimelineStart: true,
  kdniaoAttempted: false,
  kdniaoSucceeded: false,
});

writeDiagnostic("detail.refresh.stage_failed", {
  waybillTail: "YT12345678909613",
} as never, "warning");
assert.equal(readDiagnostics()[0]?.details.waybillTail, undefined);

writeDiagnostic("binding.code.failed", {
  failureCode: "phone_13800138000",
} as never, "error");
assert.equal(readDiagnostics()[0]?.details.failureCode, undefined);
assert.equal(diagnosticText().includes("phone_13800138000"), false);

writeDiagnostic("binding.code.failed", {
  failureCode: "AbCdEfGhIjKlMnOp",
} as never, "error");
assert.equal(readDiagnostics()[0]?.details.failureCode, undefined);
assert.equal(diagnosticText().includes("AbCdEfGhIjKlMnOp"), false);

for (let index = 0; index < 505; index++) {
  writeDiagnostic("refresh.succeeded", {
    revision: index,
    result: "succeeded",
  });
}
assert.equal(readDiagnostics().length, 200);

clearDiagnostics();
writeDiagnostic("refresh.stage.skipped", {
  flowId: "refresh-terminal-owner",
  stage: "manual_refresh",
});
writeDiagnostic("refresh.failed", {
  flowId: "refresh-terminal-owner",
  errorCategory: "timeout",
});
writeDiagnostic("refresh.stage.succeeded", {
  flowId: "refresh-terminal-owner",
  stage: "manual_refresh",
});
assert.deepEqual(
  readDiagnostics().map((entry) => entry.event),
  ["refresh.failed", "refresh.stage.skipped"],
  "a refresh terminal event must remain the final record for its flow",
);

rejectWrites = true;
assert.doesNotThrow(() => {
  writeDiagnostic("storage.state.failed", { result: "write_rejected" }, "error");
});

rejectWrites = false;

writeDiagnostic("account.sync.failed", {
  source: "interface5",
  stage: "account_list",
  errorCategory: "authorization",
  httpStatus: 401,
  failureCode: "unauthorized",
});
assert.equal(readDiagnostics()[0].details.httpStatus, 401);
assert.equal(readDiagnostics()[0].details.failureCode, "unauthorized");

writeDiagnostic("account.sync.completed", {
  source: "interface5",
  rawRecords: 3,
  records: 2,
  rejectedRecords: 1,
});
assert.deepEqual(readDiagnostics()[0].details, {
  clientBuild: SCRIPT_CLIENT_BUILD,
  source: "v5",
  rawRecords: 3,
  records: 2,
  rejectedRecords: 1,
});

writeDiagnostic("refresh.failed", {
  budgetMs: 30_000,
  blockedMs: 2_000,
  deadlineLagMs: 450,
});
assert.deepEqual(readDiagnostics()[0].details, {
  clientBuild: SCRIPT_CLIENT_BUILD,
  budgetMs: 30_000,
  blockedMs: 2_000,
  deadlineLagMs: 450,
});

writeDiagnostic("order.projection.failed", {
  source: "interface5",
  stage: "webview",
  errorCategory: "timeout",
  loadSettled: false,
  loadCompleted: false,
  captureSeen: true,
  replayAttempted: true,
  replaySucceeded: false,
  probeInstalled: true,
  probeMatched: false,
  probeRequestCount: 3,
  unionSignalSeen: false,
  unionResourceSeen: true,
  unionResponseStatuses: "200,403",
  probeCaptureCount: 0,
  domMatched: false,
  requestCallbackCount: 7,
  evaluationAttempts: 2,
  evaluationFailures: 0,
  loadDurationMs: 9_000,
  resourceCount: 12,
  pageClass: "jd",
  readyState: "complete",
  visibilityState: "hidden",
  viewportAvailable: false,
});
assert.deepEqual(readDiagnostics()[0].details, {
  clientBuild: SCRIPT_CLIENT_BUILD,
  source: "v5",
  stage: "webview",
  errorCategory: "timeout",
  loadSettled: false,
  loadCompleted: false,
  captureSeen: true,
  replayAttempted: true,
  replaySucceeded: false,
  probeInstalled: true,
  probeMatched: false,
  probeRequestCount: 3,
  unionSignalSeen: false,
  unionResourceSeen: true,
  unionResponseStatuses: "200,403",
  probeCaptureCount: 0,
  domMatched: false,
  requestCallbackCount: 7,
  evaluationAttempts: 2,
  evaluationFailures: 0,
  loadDurationMs: 9_000,
  resourceCount: 12,
  pageClass: "jd",
  readyState: "complete",
  visibilityState: "hidden",
  viewportAvailable: false,
});
assert.equal(diagnosticText([readDiagnostics()[0]!]).includes("loadCompleted=false"), true);
assert.equal(diagnosticText([readDiagnostics()[0]!]).includes("loadDurationMs=9000"), true);
assert.equal(diagnosticText([readDiagnostics()[0]!]).includes("probeInstalled=true"), true);
assert.equal(diagnosticText([readDiagnostics()[0]!]).includes("viewportAvailable=false"), true);
assert.equal(diagnosticText([readDiagnostics()[0]!]).includes("unionResponseStatuses=200,403"), true);
assert.equal(diagnosticText([readDiagnostics()[0]!]).includes("probeCaptureCount=0"), true);
for (const statuses of ["200,response-body", "13800000000", "200,".repeat(9), "999"]) {
  writeDiagnostic("order.projection.failed", { unionResponseStatuses: statuses });
  assert.equal(readDiagnostics()[0].details.unionResponseStatuses, undefined);
}
for (const count of [-1, 1.5, 5]) {
  writeDiagnostic("order.projection.failed", { probeCaptureCount: count });
  assert.equal(readDiagnostics()[0].details.probeCaptureCount, undefined);
}


memory.clear();
setDiagnosticsEnabled(true);
memory.set(DIAGNOSTIC_KEY, [{
  id: "expired-entry",
  at: new Date(Date.now() - 8 * 24 * 60 * 60 * 1_000).toISOString(),
  level: "info",
  event: "refresh.succeeded",
  details: {},
}]);
assert.deepEqual(readDiagnostics(), []);
assert.equal(memory.has(DIAGNOSTIC_KEY), false);

for (let index = 0; index < 520; index++) {
  writeDiagnostic("refresh.stage.skipped", {
    flowId: `flow-${String(index).padStart(3, "0")}`,
    stage: "account_detail",
  });
}
const retainedDiagnostics = readDiagnostics();
assert.equal(retainedDiagnostics.length, 200);
assert.equal(retainedDiagnostics[0]?.details.flowId, "flow-519");
assert.equal(retainedDiagnostics.at(-1)?.details.flowId, "flow-320");
clearDiagnostics();

writeDiagnostic("refresh.succeeded", { result: "succeeded" });
rejectRemovals = true;
assert.throws(() => clearDiagnostics(), /诊断日志清空失败/);
rejectRemovals = false;
assert.equal(readDiagnostics().length, 1);

clearDiagnostics();
assert.deepEqual(readDiagnostics(), []);

writeDiagnostic("detail.refresh.skipped", {
  trigger: "identity_projection", statusSemantic: "UNKNOWN", detailStatusSemantic: "UNKNOWN",
  missingStatusRefresh: true, unprojectedOrder: false, detailComplete: true,
});
assert.deepEqual(readDiagnostics()[0]?.details, {
  clientBuild: SCRIPT_CLIENT_BUILD,
  trigger: "identity_projection", statusSemantic: "UNKNOWN", detailStatusSemantic: "UNKNOWN",
  missingStatusRefresh: true, unprojectedOrder: false, detailComplete: true,
});
clearDiagnostics();

console.log("diagnostic logger privacy and retention tests passed");

// D4: the refresh writes no start line; its trigger still reaches its child lines.
beginDiagnosticFlow("refresh.started", { flowId: "progress-test", trigger: "list_pull" });
writeDiagnostic("refresh.stage.skipped", {
  flowId: "progress-test", stage: "manual_refresh", requestProvider: "v6_query",
  displayTimelineProvider: "v5_list",
});
const requestLog = readDiagnostics()[0].details;
assert.equal(requestLog.clientBuild, SCRIPT_CLIENT_BUILD, "every new entry identifies the writer build");
assert.equal(requestLog.trigger, "list_pull", "child stages retain the owning flow trigger");
assert.equal(requestLog.level, "v6_query", "the requested provider determines the query level");
assert.equal(requestLog.requestProvider, "v6_query");
assert.equal(requestLog.displayTimelineProvider, "v5_list");
writeDiagnostic("detail.timeline.selected", { trigger: "cache_read", candidateCount: 6,
  availableCandidateCount: 5, incompleteReason: "latest_unknown", captureComplete: true,
  latestEventAtMs: 1789073940000, latestTrackAtMs: 1788998300000,
  feedEventAtMs: 1788998400000, statusEventAtMs: 1789073940000 });
const cacheEntry = readDiagnostics()[0];
const cacheLog = cacheEntry.details;
const cacheAt = Date.parse(cacheEntry.at);
assert.equal(cacheLog.candidateCount, 6);
assert.equal(cacheLog.availableCandidateCount, 5);
assert.equal(cacheLog.attempted, undefined, "cache candidates are not network attempts");
assert.equal(cacheLog.incompleteReason, "latest_unknown");
assert.equal(cacheLog.captureComplete, true);
// D6 (owner 2026-11-21 「改成相对量（推荐）」): absolute business times are kept as their age at the line's own time.
assert.equal(cacheLog.latestEventAtMs, undefined);
assert.equal(cacheLog.latestEventAgeMs, cacheAt - 1789073940000);
assert.equal(cacheLog.latestTrackAgeMs, cacheAt - 1788998300000);
assert.equal(cacheLog.feedEventAgeMs, cacheAt - 1788998400000);
assert.equal(cacheLog.statusEventAgeMs, cacheAt - 1789073940000);
writeDiagnostic("refresh.succeeded", { flowId: "progress-test", result: "succeeded" });
assert.equal(readDiagnostics()[0].details.trigger, "list_pull");
clearDiagnostics();
memory.clear();
setDiagnosticsEnabled(true);
memory.set(DIAGNOSTIC_KEY, [{ id: "historical", at: new Date().toISOString(), level: "info",
  event: "refresh.started", details: { stage: "account_list" } }]);
assert.equal(readDiagnostics()[0].details.clientBuild, undefined, "old records must not be relabeled with this build");
clearDiagnostics();

assert.equal(classifyDiagnosticError(new RefreshInvalidatedError("ownership_lost")), "ownership_lost");
assert.equal(classifyDiagnosticError(new RefreshInvalidatedError("superseded")), "superseded");

writeDiagnostic("refresh.failed", diagnosticErrorDetails(new OperationTimeoutError(undefined, undefined, {
  waitTimeoutOrigin: "deadline", waitBudgetMs: 100, waitElapsedMs: 600, deadlineLagMs: 500,
})));
assert.deepEqual(readDiagnostics()[0].details, {
  errorCategory: "timeout", waitTimeoutOrigin: "deadline", waitBudgetMs: 100,
  waitElapsedMs: 600, deadlineLagMs: 500, clientBuild: SCRIPT_CLIENT_BUILD,
});
writeDiagnostic("refresh.stage.succeeded", {
  selectionScope: "display", requestProvider: "v6_query",
  displayTimelineProvider: "k100_h5", displayedTrackCount: 16,
});
assert.equal(readDiagnostics()[0].details.displayedTrackCount, 16);
assert.equal(readDiagnostics()[0].details.selectionScope, "display");

const runtime = globalThis as unknown as Record<string, unknown>;
const completeFileApi = runtime.FileManager as Record<string, unknown>;
delete runtime.SQLite;
delete runtime.FileManager;
writeRuntimeCapabilities("widget", "widget-capability-test");
assert.equal(readDiagnostics()[0].details.runtimeHost, "widget");
assert.equal(readDiagnostics()[0].details.sqliteOpenAvailable, false);
assert.equal(readDiagnostics()[0].details.sharedFilesAvailable, false);
assert.equal(readDiagnostics()[0].level, "warning", "missing runtime capabilities remain visible");
runtime.SQLite = { open() { throw new Error("presence probing must not open a database"); } };
runtime.FileManager = {
  ...completeFileApi,
  appGroupDocumentsDirectory: "/synthetic/private-path",
};
clearDiagnostics();
writeRuntimeCapabilities("app");
writeRuntimeCapabilities("widget");
assert.deepEqual(readDiagnostics(), [], "healthy runtime capabilities do not produce repeated INFO records");
assert.equal(diagnosticText().includes("private-path"), false);
const healthySQLite = runtime.SQLite, healthyFiles = runtime.FileManager;
delete runtime.SQLite;
writeRuntimeCapabilities("widget");
assert.equal(readDiagnostics()[0].details.sqliteOpenAvailable, false);
assert.equal(readDiagnostics()[0].details.sharedFilesAvailable, true);
assert.equal(readDiagnostics()[0].level, "warning");
runtime.SQLite = healthySQLite;
delete runtime.FileManager;
writeRuntimeCapabilities("app");
assert.equal(readDiagnostics()[0].details.sqliteOpenAvailable, true);
assert.equal(readDiagnostics()[0].details.sharedFilesAvailable, false);
assert.equal(readDiagnostics()[0].level, "warning");
runtime.FileManager = healthyFiles;
Object.defineProperty(runtime, "SQLite", {
  configurable: true, get() { throw new Error("synthetic host bridge unavailable"); },
});
writeRuntimeCapabilities("widget");
assert.equal(readDiagnostics()[0].details.result, "probe_failed");
delete runtime.SQLite;

writeDiagnostic("notification.replay.completed", {
  scheduleDurationMs: 21.5,
  writeDurationMs: 33,
});
assert.equal(readDiagnostics()[0].details.scheduleDurationMs, 22);
assert.equal(readDiagnostics()[0].details.writeDurationMs, 33);
assert.equal(diagnosticText([readDiagnostics()[0]!]).includes("scheduleDurationMs=22"), true);
for (const invalid of [-1, Infinity, NaN, "synthetic private value"]) {
  writeDiagnostic("notification.replay.completed", { scheduleDurationMs: invalid as number });
  assert.equal(readDiagnostics()[0].details.scheduleDurationMs, undefined);
}
setDiagnosticsEnabled(false);
const diagnosticCount = readDiagnostics().length;
writeRuntimeCapabilities("app");
assert.equal(readDiagnostics().length, diagnosticCount);

setDiagnosticsEnabled(true);
clearDiagnostics();
beginDiagnosticFlow("refresh.started", { flowId: "batch-log", trigger: "list_pull" });
const originalGet = Storage.get, originalSet = Storage.set;
const originalPublish = FileManager.createLinkSync;
let logReads = 0, logWrites = 0;
Storage.get = (key, ...options) => {
  if (key === DIAGNOSTIC_KEY) logReads++;
  return originalGet(key, ...options);
};
Storage.set = (key, value, ...options) => {
  if (key === DIAGNOSTIC_KEY) logWrites++;
  return originalSet(key, value, ...options);
};
FileManager.createLinkSync = (path, target) => { if (path.endsWith(".ready")) logWrites++; return originalPublish(path, target); };
try {
  writeDiagnosticBatch("account.list.record", [
    { flowId: "batch-log", waybillTail: "1234", result: "stored", phone: "synthetic-private-value" } as never,
    { flowId: "batch-log", waybillTail: "5678", result: "omitted" },
  ]);
  assert.equal(logReads, 0, "new batches do not read the retired shared array");
  assert.equal(logWrites, 1);
  const records = readDiagnostics().filter(entry => entry.event === "account.list.record");
  assert.deepEqual(records.map(entry => entry.details.waybillTail), ["5678", "1234"]);
  assert.ok(records.every(entry => entry.details.trigger === "list_pull"));
  assert.equal(diagnosticText().includes("synthetic-private-value"), false);
  writeDiagnostic("widget.run.completed", { flowId: "other-runtime" });
  writeDiagnosticBatch("account.list.record", [{ flowId: "batch-log", waybillTail: "9012" }]);
  assert.ok(readDiagnostics().some(entry => entry.details.flowId === "other-runtime"),
    "each batch reads current storage instead of reusing an earlier snapshot");
  const beforeDisabled = logWrites;
  setDiagnosticsEnabled(false);
  writeDiagnosticBatch("account.list.record", [{ flowId: "batch-log" }]);
  assert.equal(logWrites, beforeDisabled);
  setDiagnosticsEnabled(true);
  rejectWrites = true;
  assert.doesNotThrow(() => writeDiagnosticBatch("account.list.record", [{ flowId: "batch-log" }]));
} finally {
  FileManager.createLinkSync = originalPublish;
  rejectWrites = false;
  Storage.get = originalGet; Storage.set = originalSet;
}

clearDiagnostics();
writeDiagnostic("refresh.stage.skipped", {
  stage: "manual_refresh", requestProvider: "kdniao", skipReason: "cooldown",
  cooldownReason: "upstream_rejected", cooldownRemainingMs: 123000,
  providerLastAttemptAtMs: Date.now() - 1000, providerNextDueAtMs: Date.now() + 123000, providerFailures: 2,
});
const cooldown = readDiagnostics()[0].details;
assert.equal(cooldown.cooldownReason, "upstream_rejected");
assert.equal(cooldown.cooldownRemainingMs, 123000);
// D6: the attempt reads as its age and the next due time as the time left; neither absolute time is kept.
assert.equal(cooldown.providerLastAttemptAtMs, undefined);
assert.equal(cooldown.providerNextDueAtMs, undefined);
assert.ok(Math.abs(Number(cooldown.providerLastAttemptAgeMs) - 1000) < 1000);
assert.ok(Math.abs(Number(cooldown.providerNextDueInMs) - 123000) < 1000);
assert.equal(cooldown.providerFailures, 2);
clearDiagnostics();
writeDiagnostic("refresh.stage.skipped", {
  cooldownReason: "synthetic-private-value", providerFailures: -1,
  scheduleKey: "synthetic-private-key", identityFingerprint: "synthetic-private-identity",
} as never);
assert.equal(readDiagnostics()[0].details.cooldownReason, undefined);
assert.equal(readDiagnostics()[0].details.providerFailures, undefined);
assert.equal(diagnosticText().includes("synthetic-private"), false,
  "cooldown diagnostics admit only fixed reasons and numeric metadata");

const unionCounterKeys = [
  "unionFetchResponseCount", "unionXhrResponseCount", "unionXhrJsonResponseCount",
  "unionBodyReadCount", "unionBodyReadFailureCount", "unionBodyParseFailureCount",
  "unionBodyNoIdentityCount", "unionBodyAcceptedCount", "unionBodyTypeRejectedCount",
  "unionBodySizeRejectedCount", "domModalItemCount",
] as const;
for (const key of ["projectionProbeRevision", ...unionCounterKeys] as const) {
  const maximum = key === "projectionProbeRevision" ? 100 : 100_000;
  for (const value of [0, 3, maximum]) {
    writeDiagnostic("order.projection.failed", { [key]: value } as never);
    assert.equal((readDiagnostics()[0].details as Record<string, unknown>)[key], value,
      `${key} preserves a bounded integer`);
  }
  for (const value of [-1, maximum + 1, 0.5, NaN, Infinity, -Infinity, "3", "synthetic-private-value",
    true, false, {}, [], null, undefined]) {
    writeDiagnostic("order.projection.failed", { [key]: value } as never);
    assert.equal((readDiagnostics()[0].details as Record<string, unknown>)[key], undefined,
      `${key} rejects non-integers and out-of-range metadata`);
  }
}
for (const key of ["fullProgressClicked", "fullProgressControlSeen", "unionResourceBeforeProbe",
  "domModalHeaderPresent", "domModalWaybillPresent"] as const) {
  for (const value of [true, false]) {
    writeDiagnostic("order.projection.failed", { [key]: value } as never);
    assert.equal((readDiagnostics()[0].details as Record<string, unknown>)[key], value,
      `${key} preserves a boolean`);
  }
  for (const value of [0, 1, "true", "false", "synthetic-private-value", {}, [], null, undefined]) {
    writeDiagnostic("order.projection.failed", { [key]: value } as never);
    assert.equal((readDiagnostics()[0].details as Record<string, unknown>)[key], undefined,
      `${key} rejects values that are not booleans`);
  }
}
clearDiagnostics();
writeDiagnostic("order.projection.failed", Object.fromEntries([
  ["projectionProbeRevision", 3],
  ...unionCounterKeys.map(key => [key, 1]),
  ["fullProgressClicked", true], ["domModalHeaderPresent", true], ["domModalWaybillPresent", false],
  ["fullProgressControlSeen", true], ["unionResourceBeforeProbe", false],
  ["unionBody", "synthetic-private-body"], ["unionUrl", "synthetic-private-url"],
  ["unionContentType", "synthetic-private-type"], ["xhrResponseType", "synthetic-private-type"],
]) as never);
const boundedProbeText = diagnosticText();
assert.ok(boundedProbeText.includes("projectionProbeRevision=3"));
assert.ok(boundedProbeText.includes("unionBodyAcceptedCount=1"));
assert.ok(boundedProbeText.includes("domModalWaybillPresent=false"));
assert.equal(boundedProbeText.includes("synthetic-private"), false,
  "probe diagnostics never allow response bodies, URLs, MIME values or arbitrary response types");
console.log("bounded JD probe diagnostic fields passed");

for (const key of [
  "requestedOrderCount", "matchedOrderCount", "realWaybillCount", "imageURLCount", "productImageCount", "ambiguousOrderCount",
  "requestedParcelCount", "matchedParcelCount", "parcelEventCount",
  "cainiaoSamsungCount", "cainiaoXiaomiFallbackCount", "cainiaoDetailBehindForcedCount", "cainiaoOtherFollowupCount",
] as const) {
  for (const value of [0, 1, 100_000]) {
    writeDiagnostic("account.enhanced.completed", { [key]: value } as never);
    assert.equal(readDiagnostics()[0].details[key], value);
  }
  for (const value of [-1, 100_001, 1.5, NaN, Infinity, "1", "13800138000", true, {}, [], null, undefined]) {
    writeDiagnostic("account.enhanced.completed", { [key]: value } as never);
    assert.equal(readDiagnostics()[0].details[key], undefined, `${key} accepts only bounded integer counts`);
  }
}
for (const purpose of ["waybill", "image"]) {
  writeDiagnostic("account.enhanced.completed", { interface: "v3", requestProvider: "v3_list", purpose } as never);
  const details = readDiagnostics()[0].details;
  assert.equal(details.interface, "v3");
  assert.equal(details.level, "v3_list");
  assert.equal(details.requestProvider, "v3_list");
  assert.equal(details.purpose, purpose);
}
for (const purpose of ["synthetic-private-purpose", "13800138000", 1, {}, null]) {
  writeDiagnostic("account.enhanced.failed", { purpose } as never);
  assert.equal(readDiagnostics()[0].details.purpose, undefined, "only request-purpose enums enter diagnostics");
}
writeDiagnostic("product.image.completed", { stage: "decode", result: "loaded" });
assert.equal(readDiagnostics()[0].details.interface, undefined, "image bytes are loaded separately from interface v3 metadata");
assert.equal(readDiagnostics()[0].details.requestProvider, undefined);
for (const key of ["enhancedMode", "productImagePresent"] as const) {
  for (const value of [true, false]) {
    writeDiagnostic("account.list.record", { [key]: value } as never);
    assert.equal(readDiagnostics()[0].details[key], value);
  }
  for (const value of [0, 1, "true", "https://img.jd.com/private.jpg", {}, [], null, undefined]) {
    writeDiagnostic("account.list.record", { [key]: value } as never);
    assert.equal(readDiagnostics()[0].details[key], undefined, `${key} accepts only booleans`);
  }
}

// Online recognition identity (owner 2026-11-21: 记上（推荐）): closed provider and protocol values, and a model
// name of 1–64 letters, digits, `.`, `_` or `-`; anything else is left out.
writeDiagnostic("recognition.online.completed", {
  onlineProvider: "compatible", onlineProtocol: "responses", onlineModel: "gpt-5.1_vision-mini",
});
assert.deepEqual([readDiagnostics()[0].details.onlineProvider, readDiagnostics()[0].details.onlineProtocol,
  readDiagnostics()[0].details.onlineModel], ["compatible", "responses", "gpt-5.1_vision-mini"]);
for (const [key, value] of [["onlineProvider", "Synthetic Provider"], ["onlineProvider", "anthropic"],
  ["onlineProtocol", "graphql"], ["onlineProtocol", 1], ["onlineModel", "models/gemini-4"], ["onlineModel", "m".repeat(65)],
  ["onlineModel", "model name"], ["onlineModel", "https://example.invalid/model"], ["onlineModel", "sk:synthetic"],
  ["onlineModel", ""], ["onlineModel", 7]] as const) {
  writeDiagnostic("recognition.online.completed", { [key]: value } as never);
  assert.equal((readDiagnostics()[0].details as Record<string, unknown>)[key], undefined, `${key} rejects ${String(value).slice(0, 20)}`);
}
console.log("online recognition identity sanitizer checks passed");

writeDiagnostic("recognition.online.fallback", {
  result: "no_match", onlineFamily: "takeout", onlineMissReason: "takeout_platform_missing",
});
const missLine = diagnosticText([readDiagnostics()[0]]);
assert.match(missLine, /onlineFamily=takeout/);
assert.match(missLine, /onlineMissReason=takeout_platform_missing/);
writeDiagnostic("recognition.online.fallback", {
  onlineFamily: "SyntheticPrivate", onlineMissReason: "SyntheticPrivate", fetchDispatchMs: -1,
  responseFirstChunkAfterMs: "SyntheticPrivate", requestBuildMs: 1.2,
} as never);
assert.doesNotMatch(diagnosticText([readDiagnostics()[0]]),
  /SyntheticPrivate|onlineFamily=|onlineMissReason=|fetchDispatchMs=|responseFirstChunkAfterMs=|requestBuildMs=/);

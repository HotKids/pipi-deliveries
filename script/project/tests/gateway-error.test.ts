import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { installSharedFileMock } from "./shared-file-mock";

const realClock = Date.now;
const clockOffset = Date.parse("2026-10-16T12:00:00+08:00") - realClock();
Date.now = () => realClock() + clockOffset;

type FakeData = { value: string };

const memory = new Map<string, string>();
const shared = new Map<string, unknown>();
const files = new Map<string, string>();
let fetchCalls = 0;
let responseStatus = 401;
type FakeFetchInit = { signal?: AbortSignal; headers?: Record<string, string> };

function gatewayResponse(status: number) {
  return {
    ok: status >= 200 && status < 300,
    status,
    expectedContentLength: 24,
    text: async () => JSON.stringify({
      error: status === 401 ? "unauthorized" : "forbidden",
    }),
  };
}

let fetchHandler: (
  init?: FakeFetchInit,
) => Promise<ReturnType<typeof gatewayResponse>> = async () =>
  gatewayResponse(responseStatus);

Object.assign(globalThis, {
  Data: {
    fromIntArray: () => ({ value: "" }),
    fromRawString: (value: string) => ({ value }),
  },
  Crypto: {
    sha256: (data: FakeData) => ({
      toHexString: () => createHash("sha256").update(data.value).digest("hex"),
    }),
    hmacSHA256: (data: FakeData, key: FakeData) => ({
      toHexString: () => createHmac("sha256", key.value)
        .update(data.value)
        .digest("hex")
        .toUpperCase(),
    }),
    generateSymmetricKey: () => ({
      toHexString: () => "0123456789abcdef0123456789abcdef",
    }),
  },
  Path: {
    join(...parts: string[]) {
      return parts.join("/").replace(/\/{2,}/g, "/");
    },
  },
  FileManager: {
    appGroupDocumentsDirectory: "/group",
    createDirectorySync() {},
    existsSync(path: string) {
      return files.has(path);
    },
    isFileSync(path: string) {
      return files.has(path);
    },
    readAsStringSync(path: string) {
      const value = files.get(path);
      if (value == null) throw new Error("missing synthetic file");
      return value;
    },
    removeSync(path: string) {
      files.delete(path);
    },
    renameSync(path: string, newPath: string) {
      const value = files.get(path);
      if (value == null || files.has(newPath)) {
        throw new Error("synthetic rename rejected");
      }
      files.set(newPath, value);
      files.delete(path);
    },
    writeAsStringSync(path: string, value: string) {
      files.set(path, value);
    },
  },
  Keychain: {
    get(key: string): string | null {
      return memory.get(key) ?? null;
    },
    set(key: string, value: string): boolean {
      memory.set(key, value);
      return true;
    },
    remove(key: string): boolean {
      memory.delete(key);
      return true;
    },
  },
  UUID: { string: () => "00000000-0000-4000-8000-000000000001" },
  Storage: {
    get<T>(key: string): T | null {
      return (shared.get(key) as T | undefined) ?? null;
    },
    set(key: string, value: unknown): boolean {
      shared.set(key, structuredClone(value));
      return true;
    },
    remove(key: string): void {
      shared.delete(key);
    },
  },
  fetch: (_url: string, init?: FakeFetchInit) => {
    fetchCalls += 1;
    return fetchHandler(init);
  },
});
installSharedFileMock(shared);

const {
  GatewayError,
  gatewayErrorCode,
  hmacSha256Hex,
  postGateway,
  scriptingAuthHeaders,
} = await import("../services/gateway");
const { OperationTimeoutError } = await import("../services/deadline");
const { diagnosticErrorDetails, writeDiagnostic, readDiagnostics, setDiagnosticsEnabled } = await import("../services/logger");
const {
  gatewayCredentialStatus,
  loadGatewayCredentials,
  removeGatewayToken,
  saveGatewayToken,
  gatewayAccessKeyRejected,
  gatewayAccessKeyState,
} = await import("../services/credentials");

assert.equal(
  hmacSha256Hex("synthetic-key", "synthetic-message"),
  createHmac("sha256", "synthetic-key")
    .update("synthetic-message")
    .digest("hex"),
);

const token = "AbCdEfGh_123-456";
const timestamp = 1_777_777_777;
const nonce = "0123456789abcdef0123456789abcdef";
const route = "/api/express/classify";
const body = JSON.stringify({ waybill: "SYNTHETIC123" });
const bodySha256 = createHash("sha256").update(body).digest("hex");
const activationIdentity = "42".repeat(32);
const privateRoot = createHash("sha256").update(token).digest("hex");
const publicId = createHash("sha256").update("pipi-scripting-key-id-v2\n" + privateRoot).digest("hex");
const macKey = createHmac("sha256", privateRoot).update("pipi-scripting-request-mac-v2").digest("hex");
const activationHash = createHash("sha256")
  .update("pipi-scripting-activation-v1\n" + activationIdentity).digest("hex");
const { GATEWAY_ORIGIN } = await import("../services/build-track");
const canonical = [
  "scripting-v2",
  String(timestamp),
  nonce,
  "POST",
  GATEWAY_ORIGIN,
  route,
  bodySha256,
  publicId,
  activationHash,
].join("\n");
assert.deepEqual(
  scriptingAuthHeaders(token, timestamp, nonce, route, bodySha256, activationIdentity, "2"),
  {
    "X-Scripting-Version": "2",
    "X-Scripting-Key-Id": publicId,
    "X-Scripting-Activation": activationHash,
    "X-Scripting-Timestamp": String(timestamp),
    "X-Scripting-Nonce": nonce,
    "X-Scripting-Signature": createHmac("sha256", macKey)
      .update(canonical)
      .digest("hex"),
  },
);
const wire = JSON.stringify(scriptingAuthHeaders(token, timestamp, nonce, route,
  bodySha256, activationIdentity, "2"));
for (const secret of [token, privateRoot, macKey, activationIdentity]) {
  assert.equal(wire.includes(secret), false);
}

assert.equal(gatewayErrorCode('{"error":"unauthorized"}'), "unauthorized");
assert.equal(gatewayErrorCode('{"error":"expired_request"}'), "expired_request");
assert.equal(gatewayErrorCode('{"error":"phone=13800138000"}'), "");
assert.equal(gatewayErrorCode('{"error":"phone_13800138000"}'), "");
assert.equal(gatewayErrorCode('{"error":"AbCdEfGhIjKlMnOp"}'), "");
assert.equal(gatewayErrorCode('{"message":"private upstream text"}'), "");
assert.equal(gatewayErrorCode("not json"), "");
assert.equal(gatewayErrorCode("x".repeat(4_097)), "");

function rejectedWithStatus(status: number, message?: string) {
  return (error: unknown): boolean => {
    assert.ok(error instanceof GatewayError);
    assert.equal(error.status, status);
    if (message) assert.equal(error.message, message);
    return true;
  };
}

// A generic authorization failure belongs to that request only. The gateway has no
// durable revocation contract, so the next request must still reach the network.
saveGatewayToken(token);
responseStatus = 401;
await assert.rejects(
  postGateway("/api/express/classify", { waybill: "SYNTHETIC123" }),
  rejectedWithStatus(401, "Access Key 无效或已失效"),
);
assert.equal(gatewayCredentialStatus(), "configured");
assert.deepEqual(loadGatewayCredentials(), { token });
const callsAfterRejection = fetchCalls;
responseStatus = 200;
await postGateway("/api/express/classify", { waybill: "SYNTHETIC123" });
assert.equal(fetchCalls, callsAfterRejection + 1);

responseStatus = 403;
await assert.rejects(
  postGateway("/api/express/timeline/preferred", {
    waybill: "SF-SYNTHETIC456",
    companyCode: "shunfeng",
  }),
  rejectedWithStatus(403, "当前授权不可使用此功能"),
);
assert.equal(gatewayCredentialStatus(), "configured");
const callsAfterShunFengRejection = fetchCalls;
responseStatus = 200;
await postGateway("/api/express/timeline/preferred", {
  waybill: "STO-SYNTHETIC456",
  companyCode: "shentong",
});
assert.equal(fetchCalls, callsAfterShunFengRejection + 1);

const replacementToken = "ZyXwVuTs_987-654";
responseStatus = 401;
await assert.rejects(postGateway("/api/express/classify", {}), rejectedWithStatus(401));
assert.equal(gatewayAccessKeyRejected(), true, "the shared gateway response boundary publishes unauthorized");
for (const text of ["invalid JSON", "x".repeat(8 * 1024 * 1024 + 1)]) {
  fetchHandler = async () => ({ ...gatewayResponse(200), expectedContentLength: 0, text: async () => text });
  await assert.rejects(postGateway("/api/express/classify", {}), /服务响应异常/);
  assert.equal(gatewayAccessKeyRejected(), true, "an unusable 2xx body cannot restore the key");
}
fetchHandler = async () => gatewayResponse(responseStatus);
responseStatus = 200;
await postGateway("/api/express/classify", {});
assert.equal(gatewayAccessKeyRejected(), false, "a later successful request clears the notice");
saveGatewayToken(replacementToken);
assert.deepEqual(loadGatewayCredentials(), { token: replacementToken });

// A delayed rejection must not affect a newer credential saved while the request
// was in flight.
let resolveDelayedResponse:
  | ((response: ReturnType<typeof gatewayResponse>) => void)
  | undefined;
fetchHandler = () => new Promise((resolve) => {
  resolveDelayedResponse = resolve;
});
const delayedRequest = postGateway(
  "/api/express/classify",
  { waybill: "SYNTHETIC789" },
);
const newestToken = "MnOpQrSt_246-810";
saveGatewayToken(newestToken);
assert.ok(resolveDelayedResponse);
resolveDelayedResponse(gatewayResponse(401));
await assert.rejects(delayedRequest, rejectedWithStatus(401));
assert.equal(gatewayCredentialStatus(), "configured");
assert.deepEqual(loadGatewayCredentials(), { token: newestToken });
assert.equal(gatewayAccessKeyRejected(), false, "old credential responses cannot publish a notice");

for (const [status, code] of [[401, "expired_request"], [403, "key_activated_elsewhere"],
  [403, "forbidden"], [502, "upstream_unavailable"]] as const) {
  fetchHandler = async () => ({ ...gatewayResponse(status), text: async () => JSON.stringify({ error: code }) });
  await assert.rejects(postGateway("/api/express/classify", {}), rejectedWithStatus(status));
  assert.equal(gatewayAccessKeyRejected(), false, `${status} ${code} is not an expired key`);
}
for (const status of [401, 403, 502, 503]) {
  fetchHandler = async () => ({ ...gatewayResponse(status),
    text: async () => JSON.stringify({ error: "upstream_unavailable" }) });
  await assert.rejects(postGateway("/api/express/accounts/enhanced", { operation: "code" }), (error: unknown) => {
    assert.ok(error instanceof GatewayError);
    assert.equal(error.message, "服务暂不可用，请稍后重试");
    assert.equal(error.status, status, "upstream status remains available for diagnosis");
    assert.equal(error.gatewayCode, "upstream_unavailable");
    assert.deepEqual(diagnosticErrorDetails(error), {
      errorCategory: "upstream", httpStatus: status, failureCode: "upstream_unavailable",
      ...(status === 401 ? { authRuntime: "data-key" } : {}),
    });
    return true;
  });
  assert.equal(gatewayAccessKeyRejected(), false, "an upstream failure cannot reject the saved Access Key");
  assert.deepEqual(loadGatewayCredentials(), { token: newestToken });
}
fetchHandler = async () => { throw new Error("synthetic offline"); };
await assert.rejects(postGateway("/api/express/classify", {}), /网络连接异常/);
assert.equal(gatewayAccessKeyRejected(), false, "network failures do not invent key rejection");

let resolveOlder: ((response: ReturnType<typeof gatewayResponse>) => void) | undefined;
fetchHandler = () => new Promise(resolve => { resolveOlder = resolve; });
const olderRejection = postGateway("/api/express/classify", {});
fetchHandler = async () => gatewayResponse(200);
await postGateway("/api/express/classify", {});
resolveOlder!(gatewayResponse(401));
await assert.rejects(olderRejection, rejectedWithStatus(401));
assert.equal(gatewayAccessKeyRejected(), false, "late old HTTP responses cannot undo newer success");
for (const [status, code] of [[403, "key_activated_elsewhere"], [503, "upstream_unavailable"]] as const) {
  fetchHandler = () => new Promise(resolve => { resolveOlder = resolve; });
  const oldUnauthorized = postGateway("/api/express/classify", {});
  fetchHandler = async () => ({ ...gatewayResponse(status), text: async () => JSON.stringify({ error: code }) });
  await assert.rejects(postGateway("/api/express/classify", {}), rejectedWithStatus(status));
  resolveOlder!(gatewayResponse(401));
  await assert.rejects(oldUnauthorized, rejectedWithStatus(401));
  assert.equal(gatewayAccessKeyRejected(), false, "newer completed non-auth HTTP response fences an old 401");
}
for (const status of [200, 503]) {
  fetchHandler = () => new Promise(resolve => { resolveOlder = resolve; });
  const oldUnauthorized = postGateway("/api/express/classify", {});
  fetchHandler = async () => ({ ...gatewayResponse(status), expectedContentLength: 0,
    text: async () => "x".repeat(8 * 1024 * 1024 + 1) });
  await assert.rejects(postGateway("/api/express/classify", {}), /服务响应异常/);
  resolveOlder!(gatewayResponse(401));
  await assert.rejects(oldUnauthorized, rejectedWithStatus(401));
  assert.equal(gatewayAccessKeyRejected(), false, "a completed oversized response still fences older replies");
}

async function rejectsAsOperationTimeout(promise: Promise<unknown>, origin?: string, phase?: string) {
  let guard: ReturnType<typeof setTimeout> | undefined;
  let received: InstanceType<typeof OperationTimeoutError> | undefined;
  try {
    await assert.rejects(
      Promise.race([
        promise,
        new Promise((_, reject) => {
          guard = setTimeout(
            () => reject(new Error("gateway deadline did not settle")),
            500,
          );
        }),
      ]),
      (error: unknown) => {
        if (!(error instanceof OperationTimeoutError)) return false;
        received = error;
        if (origin) assert.equal(error.requestDetails?.timeoutOrigin, origin);
        if (phase) assert.equal(error.requestDetails?.requestPhase, phase);
        return true;
      },
    );
  } finally {
    if (guard != null) clearTimeout(guard);
  }
  return received!;
}

let stalledFetchSignal: AbortSignal | undefined;
fetchHandler = (init) => new Promise((_resolve, reject) => {
  stalledFetchSignal = init?.signal;
  init?.signal?.addEventListener("abort", () => {
    const aborted = new Error("synthetic abort");
    aborted.name = "AbortError";
    reject(aborted);
  }, { once: true });
});
await rejectsAsOperationTimeout(postGateway(
  "/api/express/classify",
  { waybill: "SYNTHETIC-TIMEOUT-FETCH" },
  { deadlineAtMs: Date.now() + 20 },
), "timeout_signal", "request");
assert.equal(stalledFetchSignal?.aborted, true);

{
  const bodyNow = Date.now;
  const bodyTimeoutSignal = AbortSignal.timeout;
  const bodyController = new AbortController();
  let bodyClock = Date.now();
  let bodyBudgetMs: number | undefined;
  // Use one clock so native timer rounding cannot alter the diagnostic budget.
  Date.now = () => bodyClock;
  AbortSignal.timeout = milliseconds => {
    bodyBudgetMs = milliseconds;
    return bodyController.signal;
  };
  try {
    let stalledBodySignal: AbortSignal | undefined;
    let resolveLateBody: ((value: string) => void) | undefined;
    fetchHandler = async (init) => {
      stalledBodySignal = init?.signal;
      return {
        ...gatewayResponse(200),
        text: () => new Promise<string>((resolve) => {
          resolveLateBody = resolve;
        }),
      };
    };
    const bodyRequest = postGateway(
      "/api/express/classify",
      { waybill: "SYNTHETIC-TIMEOUT-BODY" },
      { deadlineAtMs: Date.now() + 20 },
    );
    let bodySettled = false;
    void bodyRequest.then(() => { bodySettled = true; }, () => { bodySettled = true; });
    await Promise.resolve();
    assert.ok(resolveLateBody);
    assert.equal(bodyBudgetMs, 20);
    bodyClock += 19;
    await Promise.resolve();
    assert.equal(stalledBodySignal?.aborted, false);
    assert.equal(bodySettled, false);
    bodyClock += 1;
    bodyController.abort();
    const bodyTimeout = await rejectsAsOperationTimeout(bodyRequest, "timeout_signal", "response_body");
    assert.equal(stalledBodySignal?.aborted, true);
    // D8: the request id is a locally generated non-negative number.
    assert.match(String(bodyTimeout.requestDetails?.requestId), /^\d+$/);
    assert.ok(bodyTimeout.requestDetails?.signalAbortAfterMs! >= bodyTimeout.requestDetails?.requestBudgetMs!);
    assert.equal(typeof bodyTimeout.requestDetails?.responseHeadersAfterMs, "number");
    assert.equal(bodyTimeout.requestDetails?.responseBodyAfterMs, undefined);
    setDiagnosticsEnabled(true);
    writeDiagnostic("account.sync.failed", diagnosticErrorDetails(bodyTimeout));
    const savedTimeout = readDiagnostics()[0].details;
    assert.equal(savedTimeout.timeoutOrigin, "timeout_signal");
    assert.equal(savedTimeout.requestPhase, "response_body");
    assert.ok(savedTimeout.requestBudgetMs! > 0);
    assert.ok(savedTimeout.requestElapsedMs! >= savedTimeout.requestBudgetMs!);
    assert.equal(typeof savedTimeout.deadlineLagMs, "number");
    assert.equal(savedTimeout.requestId, bodyTimeout.requestDetails?.requestId);
    assert.equal(savedTimeout.signalAbortAfterMs, bodyTimeout.requestDetails?.signalAbortAfterMs);
    assert.equal(JSON.stringify(savedTimeout).includes("SYNTHETIC-TIMEOUT-BODY"), false);
    setDiagnosticsEnabled(false);
    resolveLateBody(JSON.stringify({ ok: true }));
    await Promise.resolve();
  } finally {
    AbortSignal.timeout = bodyTimeoutSignal;
    Date.now = bodyNow;
  }
}

const parentController = new AbortController();
let parentControlledSignal: AbortSignal | undefined;
fetchHandler = async (init) => {
  parentControlledSignal = init?.signal;
  return {
    ...gatewayResponse(200),
    text: () => new Promise<string>(() => {}),
  };
};
const parentControlledRequest = postGateway(
  "/api/express/classify",
  { waybill: "SYNTHETIC-PARENT-ABORT" },
  { deadlineAtMs: Date.now() + 10_000, signal: parentController.signal },
);
await Promise.resolve();
parentController.abort();
await rejectsAsOperationTimeout(parentControlledRequest, "parent_signal", "response_body");
assert.equal(parentControlledSignal?.aborted, true);

const preAborted = new AbortController();
preAborted.abort();
const callsBeforePreAbort = fetchCalls;
await rejectsAsOperationTimeout(postGateway(
  "/api/express/classify",
  { waybill: "SYNTHETIC-PRE-ABORT" },
  { deadlineAtMs: Date.now() + 10_000, signal: preAborted.signal },
));
assert.equal(fetchCalls, callsBeforePreAbort);

fetchHandler = async () => {
  const error = new Error("synthetic native timeout"); error.name = "TimeoutError"; throw error;
};
await rejectsAsOperationTimeout(postGateway("/api/express/classify", {}, { timeoutMs: 1000 }),
  "native_timeout", "request");
const realNow = Date.now;
const requestClock = realNow();
Date.now = () => requestClock;
fetchHandler = async () => ({ ...gatewayResponse(200), text: async () => {
  Date.now = () => requestClock + 5000;
  return JSON.stringify({ ok: true });
} });
try {
  const late = await rejectsAsOperationTimeout(postGateway("/api/express/classify", {}, { timeoutMs: 1000 }),
    "deadline_after_body", "response_complete");
  assert.equal(late.requestDetails?.responseHeadersAfterMs, 0);
  assert.equal(late.requestDetails?.responseBodyAfterMs, 5000);
  assert.equal(late.requestDetails?.deadlineLagMs, 4000);
} finally { Date.now = realNow; }

let lateHeaderBodyReads = 0;
let lateHeaderSignal: AbortSignal | undefined;
Date.now = () => requestClock;
fetchHandler = async (init) => {
  lateHeaderSignal = init?.signal;
  Date.now = () => requestClock + 5_000;
  return { ...gatewayResponse(200), text: async () => {
    lateHeaderBodyReads += 1;
    return JSON.stringify({ ok: true });
  } };
};
try {
  const late = await rejectsAsOperationTimeout(postGateway("/api/express/classify", {}, { timeoutMs: 1000 }),
    "deadline_after_headers", "request");
  assert.equal(late.requestDetails?.responseHeadersAfterMs, 5_000);
  assert.equal(late.requestDetails?.responseBodyAfterMs, undefined);
  assert.equal(lateHeaderBodyReads, 0, "expired headers must not start body reading");
  assert.equal(lateHeaderSignal?.aborted, true, "expired request transport must be cancelled");
} finally { Date.now = realNow; }

// A request ignoring cancellation may deliver headers after its caller already left.
let deliverCancelledHeaders: ((response: ReturnType<typeof gatewayResponse>) => void) | undefined;
let cancelledBodyReads = 0;
const cancelledHeaders = new AbortController();
fetchHandler = () => new Promise(resolve => { deliverCancelledHeaders = resolve; });
setDiagnosticsEnabled(true);
const cancelledRequest = postGateway("/api/express/classify", {}, { signal: cancelledHeaders.signal });
cancelledHeaders.abort();
const cancelledError = await rejectsAsOperationTimeout(cancelledRequest, "parent_signal", "request");
const cancelledId = cancelledError.requestDetails?.requestId;
assert.ok(cancelledId);
assert.equal(readDiagnostics().some(entry => entry.event === "gateway.request.late_settled" && entry.details.requestId === cancelledId), false);
deliverCancelledHeaders!({ ...gatewayResponse(200), text: async () => {
  cancelledBodyReads += 1;
  return JSON.stringify({ ok: true });
} });
await Promise.resolve();
await Promise.resolve();
assert.equal(cancelledBodyReads, 0, "cancelled requests must not resume body reading");
const lateSettlement = readDiagnostics().find(entry => entry.event === "gateway.request.late_settled" && entry.details.requestId === cancelledId);
assert.ok(lateSettlement, "native completion after caller cancellation must remain observable");
assert.equal(lateSettlement.details.signalAbortAfterMs, cancelledError.requestDetails?.signalAbortAfterMs);
assert.ok(lateSettlement.details.requestElapsedMs! >= lateSettlement.details.callerSettledAfterMs!);
assert.equal(typeof lateSettlement.details.responseHeadersAfterMs, "number");
assert.equal(lateSettlement.details.responseBodyAfterMs, undefined);
assert.equal(JSON.stringify(lateSettlement).includes("/api/express"), false);
setDiagnosticsEnabled(false);

Date.now = () => requestClock;
fetchHandler = async () => {
  Date.now = () => requestClock + 5_000;
  throw new Error("synthetic delayed transport error");
};
try {
  await rejectsAsOperationTimeout(postGateway("/api/express/classify", {}, { timeoutMs: 1000 }),
    "deadline_after_error", "request");
} finally { Date.now = realNow; }

console.log("gateway error diagnostics tests passed");

// Timer dispatch delay and a native operation ignoring cancellation are different
// observations. Keep their times separate without requiring a real slow service.
const realTimeoutSignal = AbortSignal.timeout;
const delayedTimeoutSignal = new AbortController();
let delayedClock = realNow();
Date.now = () => delayedClock;
AbortSignal.timeout = () => delayedTimeoutSignal.signal;
fetchHandler = () => new Promise(() => {});
try {
  const delayedTimerRequest = postGateway("/api/express/classify", {}, { timeoutMs: 1000 });
  delayedClock += 5000;
  delayedTimeoutSignal.abort();
  const delayedTimerError = await rejectsAsOperationTimeout(delayedTimerRequest, "timeout_signal", "request");
  assert.equal(delayedTimerError.requestDetails?.signalAbortAfterMs, 5000);
  assert.equal(delayedTimerError.requestDetails?.requestElapsedMs, 5000);
  assert.equal(delayedTimerError.requestDetails?.deadlineLagMs, 4000);
} finally {
  AbortSignal.timeout = realTimeoutSignal;
  Date.now = realNow;
}

setDiagnosticsEnabled(true);
let latestFakeClock = 0;
for (const phase of ["response_body", "request"] as const) {
  let settleNative!: () => void;
  const parent = new AbortController();
  let clock = realNow();
  Date.now = () => clock;
  const attempts: boolean[] = [];
  fetchHandler = phase === "response_body"
    ? async () => ({ ...gatewayResponse(200), text: () => new Promise(resolve => {
      settleNative = () => resolve('{"private":"synthetic-response"}');
    }) })
    : () => new Promise((_resolve, reject) => {
      settleNative = () => reject(new Error("synthetic-private-native-error"));
    });
  try {
    const pending = postGateway("/api/express/classify", {}, {
      signal: parent.signal, timeoutMs: 1000,
      onQueryAttempted: value => attempts.push(value),
    });
    await Promise.resolve();
    clock += 100;
    parent.abort();
    const cancelled = await rejectsAsOperationTimeout(pending, "parent_signal", phase);
    const waitEnded = readDiagnostics().find(row => row.event === "gateway.request.wait_ended" &&
      row.details.requestId === cancelled.requestDetails?.requestId);
    assert.ok(waitEnded, "a caller leaving must be observable even if native work never returns");
    assert.equal(waitEnded.details.result, "native_pending");
    assert.equal(waitEnded.details.callerSettledAfterMs, 100);
    clock += 4900;
    settleNative();
    await Promise.resolve();
    await Promise.resolve();
    const entry = readDiagnostics().find(row => row.event === "gateway.request.late_settled" &&
      row.details.requestId === cancelled.requestDetails?.requestId);
    assert.ok(entry);
    assert.equal(entry.details.signalAbortAfterMs, 100);
    assert.equal(entry.details.callerSettledAfterMs, 100);
    assert.equal(entry.details.requestElapsedMs, 5000);
    assert.deepEqual(attempts, [true], "a late native callback must not finish the query twice");
    assert.equal(JSON.stringify(entry).includes("private"), false);
  } finally {
    latestFakeClock = Math.max(latestFakeClock, clock);
    Date.now = realNow;
  }
}
// The lines above are dated by the fake clock, up to 5 s ahead of real time, and readDiagnostics hides a line dated
// after its `now` until real time reaches it. Both counts read at one time past every such line, so they see the same
// lines; a line the request writes is dated at that time and still counted.
const countClock = Math.max(realNow(), latestFakeClock) + 1;
Date.now = () => countClock;
try {
  const diagnosticCount = readDiagnostics().length;
  fetchHandler = async () => ({ ...gatewayResponse(200), text: async () => '{"ok":true}' });
  await postGateway("/api/express/classify", {});
  assert.equal(readDiagnostics().length, diagnosticCount, "normal completion must not add per-request log noise");
} finally { Date.now = realNow; }
setDiagnosticsEnabled(false);

// Empty-history retirement may count only a real request that was not denied access.
for (const status of [200, 401, 403, 502]) {
  const attempts: boolean[] = [];
  fetchHandler = async () => gatewayResponse(status);
  const result = postGateway("/api/express/classify", { waybill: "SYNTHETIC-ATTEMPT" }, {
    onQueryAttempted: (authorized) => attempts.push(authorized),
  });
  if (status === 200) await result;
  else await assert.rejects(result, rejectedWithStatus(status));
  assert.deepEqual(attempts, [status !== 401 && status !== 403]);
}
const attemptsBeforeDispatch: boolean[] = [];
await rejectsAsOperationTimeout(postGateway("/api/express/classify", { waybill: "SYNTHETIC-ATTEMPT" }, {
  signal: preAborted.signal,
  onQueryAttempted: (authorized) => attemptsBeforeDispatch.push(authorized),
}));
assert.deepEqual(attemptsBeforeDispatch, []);
const failedAttempts: boolean[] = [];
fetchHandler = async () => { throw new Error("synthetic network failure"); };
await assert.rejects(postGateway("/api/express/classify", { waybill: "SYNTHETIC-ATTEMPT" }, {
  onQueryAttempted: (authorized) => failedAttempts.push(authorized),
}), GatewayError);
assert.deepEqual(failedAttempts, [true], "a dispatched network failure completes an allowed attempt");
const timedOutAttempts: boolean[] = [];
fetchHandler = () => new Promise(() => {});
await rejectsAsOperationTimeout(postGateway("/api/express/classify", { waybill: "SYNTHETIC-ATTEMPT" }, {
  deadlineAtMs: Date.now() + 20,
  onQueryAttempted: (authorized) => timedOutAttempts.push(authorized),
}));
assert.deepEqual(timedOutAttempts, [true]);
memory.clear();
shared.clear();
files.clear();
const missingCredentialAttempts: boolean[] = [];
await assert.rejects(postGateway("/api/express/classify", { waybill: "SYNTHETIC-ATTEMPT" }, {
  onQueryAttempted: (authorized) => missingCredentialAttempts.push(authorized),
}), GatewayError);
assert.deepEqual(missingCredentialAttempts, [], "credential preflight has not queried a parcel");
console.log("gateway attempted-query evidence tests passed");

// The safe pending code and numeric retry deadline survive the actual gateway boundary.
saveGatewayToken(token);
const pendingRetryAt = Date.now() + 60_000;
fetchHandler = async () => ({ ...gatewayResponse(502), text: async () => JSON.stringify({
  error: "recognition_pending", retryAt: pendingRetryAt,
}) });
await assert.rejects(postGateway("/api/express/classify", { waybill: "PENDING123456" }),
  (error: unknown) => {
    assert.ok(error instanceof GatewayError);
    assert.equal(error.gatewayCode, "recognition_pending");
    assert.equal(error.retryAtMs, pendingRetryAt);
    return true;
  });
const { recognizeNonSyncCarrier } = await import("../services/carrier-recognition");
let pendingEntries: readonly import("../services/carrier-recognition").CarrierRecognitionEntry[] = [];
const pendingResult = await recognizeNonSyncCarrier("PENDING123456", {
  store: { load: () => pendingEntries, save: (entries) => { pendingEntries = entries; } },
  detect: async () => [],
});
assert.equal(pendingResult.terminal, false);
assert.equal(pendingEntries[0].networkFailures, 0);
assert.equal(pendingEntries[0].retryAfterMs, pendingRetryAt);
for (const retryAt of ["later", -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
  fetchHandler = async () => ({ ...gatewayResponse(502), text: async () => JSON.stringify({
    error: "recognition_pending", retryAt,
  }) });
  await assert.rejects(postGateway("/api/express/classify", { waybill: "PENDING123456" }),
    (error: unknown) => { assert.ok(error instanceof GatewayError); assert.equal(error.retryAtMs, 0); return true; });
}
console.log("gateway pending-recognition metadata tests passed");

for (const [code, expected] of [["upstream_business_error", "upstream_business_error"],
    ["rate_limited", "rate_limited"], ["phone_verification_required", "phone_verification_required"], ["private upstream message", "upstream_business_error"]]) {
  fetchHandler = async () => ({ ...gatewayResponse(200), text: async () => JSON.stringify({
    status: 0, data: { tracks: [] }, normalizedError: { version: 1, code },
  }) });
  await assert.rejects(postGateway("/api/express/timeline/public", { waybill: "TEST123456" }),
    (error: unknown) => {
      assert.ok(error instanceof GatewayError);
      assert.equal(error.gatewayCode, expected);
      if (code === "rate_limited") assert.equal(error.message, "操作过于频繁，请稍后重试");
      if (code === "phone_verification_required") assert.equal(error.message, "请输入 4 位手机尾号");
      assert.ok(!error.message.includes("private upstream"));
      return true;
    });
}
console.log("Worker business error boundary tests passed");

fetchHandler = async () => ({ ...gatewayResponse(400), text: async () => JSON.stringify({
  normalizedError: { version: 1, code: "phone_verification_required" },
}) });
await assert.rejects(postGateway("/api/express/timeline/preferred", { waybill: "TEST123456" }),
  (error: unknown) => error instanceof GatewayError && error.gatewayCode === "phone_verification_required");

const callsBeforeRetirement = fetchCalls;
Date.now = () => Date.parse("2026-11-01T00:00:00+08:00");
try {
  fetchHandler = async init => {
    assert.equal(init?.headers?.["X-Scripting-Version"], "2");
    assert.equal(init?.headers?.["X-Scripting-Token"], undefined);
    return gatewayResponse(200);
  };
  await postGateway("/api/express/carriers", {});
  assert.equal(fetchCalls, callsBeforeRetirement + 1, "The v2 package still sends after legacy retirement");
  fetchHandler = async () => gatewayResponse(401);
  await assert.rejects(postGateway("/api/express/carriers", {}),
    (error: unknown) => error instanceof GatewayError && error.status === 401);
  assert.equal(fetchCalls, callsBeforeRetirement + 2, "A v2 rejection never retries with legacy v1");
  assert.equal(gatewayCredentialStatus(), "configured", "Retirement does not erase the user's key");
} finally {
  Date.now = realClock;
}

const { checkSavedAccessKey, refreshCarrierAuthorityIfNeeded } = await import("../services/carrier-authority");
saveGatewayToken(token);
assert.equal(gatewayAccessKeyState().verification, "unchecked", "saving a key is only a local operation");
fetchHandler = async () => gatewayResponse(200);
await checkSavedAccessKey();
assert.equal(gatewayAccessKeyState().verification, "accepted");

const callsBeforeReopen = fetchCalls;
let replyToProbe: ((response: ReturnType<typeof gatewayResponse>) => void) | undefined;
fetchHandler = () => new Promise(resolve => { replyToProbe = resolve; });
const openedSettings = checkSavedAccessKey();
const resumedSettings = checkSavedAccessKey();
const carrierRefresh = refreshCarrierAuthorityIfNeeded();
assert.equal(fetchCalls, callsBeforeReopen + 1, "visible settings and regular refresh share one signed carrier request");
assert.ok(replyToProbe);
replyToProbe(gatewayResponse(401));
await Promise.all([openedSettings, resumedSettings, carrierRefresh]);
assert.equal(gatewayAccessKeyState().verification, "rejected", "opening settings observes replacement despite the catalog cooldown");
assert.equal(gatewayCredentialStatus(), "configured", "the local key remains replaceable in Settings");

fetchHandler = async () => gatewayResponse(503);
await checkSavedAccessKey();
assert.equal(gatewayAccessKeyState().verification, "rejected", "network or provider failures cannot clear confirmed revocation");
saveGatewayToken(replacementToken);
await checkSavedAccessKey();
assert.equal(gatewayAccessKeyState().verification, "unchecked", "failed verification cannot authorize a replacement key");
fetchHandler = async () => gatewayResponse(200);
await checkSavedAccessKey();
assert.equal(gatewayAccessKeyState().verification, "accepted");

saveGatewayToken(token);
let replyForOldKey: ((response: ReturnType<typeof gatewayResponse>) => void) | undefined;
fetchHandler = () => new Promise(resolve => { replyForOldKey = resolve; });
const checkWithOldKey = checkSavedAccessKey();
saveGatewayToken(newestToken);
const checkWithNewKey = checkSavedAccessKey();
const callsBeforeOldReply = fetchCalls;
fetchHandler = async () => gatewayResponse(200);
assert.ok(replyForOldKey);
replyForOldKey(gatewayResponse(401));
await Promise.all([checkWithOldKey, checkWithNewKey]);
assert.equal(fetchCalls, callsBeforeOldReply + 1, "a newly saved key gets its own check after the old one settles");
assert.equal(gatewayAccessKeyState().verification, "accepted", "an old key's rejection cannot reach the replacement key");

removeGatewayToken();
const callsWithoutKey = fetchCalls;
await checkSavedAccessKey();
assert.equal(fetchCalls, callsWithoutKey, "Settings does not contact the gateway without a saved key");
console.log("Settings Access Key checks detect replacement without shipment queries or duplicate requests");

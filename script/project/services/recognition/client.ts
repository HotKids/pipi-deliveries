import { metricCount } from "../diagnostic-recognition";
import { fetch, type AbortSignal } from "scripting";
import { GATEWAY_ORIGIN } from "../build-track";
import { linkedTimeoutSignal, remainingTimeoutMs, waitForRefresh } from "../deadline";
import { gatewayCredentialForLocalCache, gatewayCredentialGeneration } from "../credentials";
import { GatewayError, GatewayTransportError, postGateway } from "../gateway";
import { savedKeyActivatedElsewhere } from "../scripting-activation";
import { beginDiagnosticOperation, diagnosticErrorDetails, type DiagnosticDetails } from "../logger";
import { sha256Hex, utf8Data } from "../scripting-data";
import type { RecognitionConfig } from "./settings";
import { parseRecognitionResult, providerRecognitionText, recognitionRequest, RecognitionValidationError } from "./wire";

const PROMPT_ROUTE = "/api/recognition/prompt";
const PROMPT_LIMIT = 64 * 1024;
const RESPONSE_LIMIT = 4 * 1024 * 1024;
const REQUEST_LIMIT = 20_000_000;
export const ONLINE_BUDGET_MS = 25_000;
export const CONNECTION_TEST_BUDGET_MS = 30_000;

/** Who asked for the attempt, recorded as the diagnostic trigger. */
export type OnlineRecognitionTrigger = "connection_test" | "shortcut";

/** Timing and status of the latest HTTP exchange; never its URL, headers, key or body. */
type ExchangeFacts = Pick<DiagnosticDetails, "httpStatus" | "requestPhase" | "requestBudgetMs" |
  "fetchDispatchMs" | "responseFirstChunkAfterMs" | "providerProcessingMs" | "requestElapsedMs" | "responseHeadersAfterMs" | "responseBodyAfterMs" | "timeoutOrigin">;

/** The code and status only feed the diagnostic record; callers still see an ordinary failure. */
class OnlineRecognitionError extends Error {
  constructor(message: string, readonly code: "invalid_input" | "invalid_response" | "body_too_large" | "upstream_rejected",
    readonly status?: number) {
    super(message);
    this.name = "OnlineRecognitionError";
  }
}

/**
 * A safe category of a failed attempt for the connection test's Toast (IOS-SR-04, owner 2026-11-21). It is derived
 * from the stage, the HTTP status and the exchange phase that the diagnostic record also names, never from the
 * provider's message. An attempt without a fitting category, such as an HTTP 400 or 5xx, has none.
 */
type ScriptFailure = "script_missing" | "script_rejected" | "script_elsewhere" | "script_forbidden";
export type OnlineRecognitionFailure = ScriptFailure
  | "authorization" | "model" | "rate_limited" | "timeout" | "network" | "invalid_response" | "prompt";
const failures = new WeakMap<object, OnlineRecognitionFailure>();

class ScriptAccessError extends GatewayError {
  constructor(readonly failure: ScriptFailure) {
    super("Script Access Key unavailable");
  }
}

/** The category recorded for an error thrown by requestOnlineRecognition; the error itself is unchanged. */
export function onlineRecognitionFailure(error: unknown): OnlineRecognitionFailure | undefined {
  return error && typeof error === "object" ? failures.get(error) : undefined;
}

function failureCategory(error: unknown, stage: string, facts: ExchangeFacts,
  errorCategory: string | undefined): OnlineRecognitionFailure | undefined {
  if (errorCategory === "timeout" || facts.timeoutOrigin === "timeout_signal" || facts.timeoutOrigin === "native_timeout") {
    return "timeout";
  }
  if (error instanceof ScriptAccessError) return error.failure;
  if (error instanceof GatewayTransportError) return "network";
  if (error instanceof GatewayError) {
    if (error.status === 401 && error.gatewayCode === "unauthorized") return "script_rejected";
    if (error.status === 403) return error.gatewayCode === "key_activated_elsewhere" ? "script_elsewhere" : "script_forbidden";
    return "prompt";
  }
  // The transport failed: no response arrived, or the response stopped while it was read.
  const transport = (stage === "prompt" || stage === "request") && !(error instanceof OnlineRecognitionError) &&
    (facts.requestPhase === "request" && facts.httpStatus == null || facts.requestPhase === "response_body");
  if (transport) return "network";
  if (stage === "prompt") return "prompt";
  if (error instanceof OnlineRecognitionError) {
    if (error.status === 401 || error.status === 403) return "authorization";
    if (error.status === 404) return "model";
    if (error.status === 429) return "rate_limited";
    return (error.code === "invalid_response" || error.code === "body_too_large") &&
      facts.requestPhase === "response_body" ? "invalid_response" : undefined;
  }
  return stage === "provider_parse" || stage === "result_parse" ? "invalid_response" : undefined;
}

/**
 * The provider, protocol and model name of an attempt for its records, like Pipi (owner 2026-11-21: 记上（推荐）).
 * The logger keeps only the closed provider and protocol values and a model name of 1–64 letters, digits, `.`,
 * `_` or `-`; it never receives the URL, key or provider name.
 */
export function onlineRecognitionIdentity(config: RecognitionConfig): DiagnosticDetails {
  // A key pasted into the model field fits the model pattern; it is never recorded (AGENTS.md section 10).
  const model = config.model && config.model !== config.apiKey.trim() ? config.model : undefined;
  return { onlineProvider: config.provider, onlineProtocol: config.protocol, ...(model ? { onlineModel: model } : {}) };
}

async function readResponse(url: string, response: Awaited<ReturnType<typeof fetch>>, signal: AbortSignal,
  limit: number, startedAt: number, facts: ExchangeFacts) {
  facts.httpStatus = response.status;
  facts.responseHeadersAfterMs = Date.now() - startedAt;
  facts.requestPhase = "response_body";
  if (response.url !== url) throw new OnlineRecognitionError("Invalid recognition response", "invalid_response");
  if ((response.expectedContentLength ?? 0) > limit) {
    throw new OnlineRecognitionError("Invalid recognition response", "body_too_large");
  }
  const data = Data.fromIntArray([]);
  const read = response.dataStream.getReader();
  try {
    while (!signal.aborted) {
      const { done, value } = await read.read();
      if (done) {
        const text = data.toRawString("utf-8") ?? "";
        facts.responseBodyAfterMs = Date.now() - startedAt;
        facts.requestPhase = "response_complete";
        return text;
      }
      if (!value) throw new OnlineRecognitionError("Recognition response exceeds limit", "invalid_response");
      if (value.size && facts.responseFirstChunkAfterMs == null) facts.responseFirstChunkAfterMs = Date.now() - startedAt;
      if (data.size + value.size > limit) {
        throw new OnlineRecognitionError("Recognition response exceeds limit", "body_too_large");
      }
      data.append(value);
    }
    throw new Error("Recognition request expired");
  } finally {
    void read.cancel().catch(() => undefined);
  }
}

async function providerResponse(url: string, headers: Record<string, string>, body: string,
  deadline: number, owner: AbortSignal | undefined, facts: ExchangeFacts) {
  for (const key of Object.keys(facts) as (keyof ExchangeFacts)[]) delete facts[key];
  const startedAt = Date.now();
  facts.requestPhase = "request";
  const timeoutMs = remainingTimeoutMs(deadline, CONNECTION_TEST_BUDGET_MS);
  facts.requestBudgetMs = timeoutMs;
  const request = linkedTimeoutSignal(timeoutMs, owner);
  try {
    return await waitForRefresh((async () => {
      if (request.signal.aborted) throw new Error("Recognition request expired");
      const dispatch = Date.now();
      const pending = fetch(url, {
        method: "POST", headers: { ...headers, "Accept-Encoding": "identity" }, body,
        timeout: timeoutMs / 1000, signal: request.signal, handleRedirect: async () => null,
      });
      facts.fetchDispatchMs = Date.now() - dispatch;
      const response = await pending;
      const ms = response.headers?.get?.("openai-processing-ms");
      if (ms && /^[0-9]{1,10}$/.test(ms)) facts.providerProcessingMs = metricCount(Number(ms));
      const text = await readResponse(url, response, request.signal, RESPONSE_LIMIT, startedAt, facts);
      return { status: response.status, text };
    })(), deadline, request.signal);
  } catch (error) {
    const name = error instanceof Error ? error.name : "";
    facts.timeoutOrigin = owner?.aborted ? "parent_signal" : request.signal.aborted ? "timeout_signal"
      : name === "TimeoutError" ? "native_timeout" : name === "AbortError" ? "native_abort" : undefined;
    throw error;
  } finally {
    facts.requestElapsedMs = Date.now() - startedAt;
    request.cancel();
    request.dispose();
  }
}

// A concurrent refusal invalidates any earlier, still pending authorization for this key.
let promptDenials = 0;

function scriptGeneration(): number {
  const elsewhere = savedKeyActivatedElsewhere();
  const credential = gatewayCredentialForLocalCache();
  if (!credential) throw new ScriptAccessError("script_missing");
  if (credential.rejected) throw new ScriptAccessError("script_rejected");
  if (elsewhere) throw new ScriptAccessError("script_elsewhere");
  return credential.generation;
}

async function recognitionPrompt(deadline: number, signal: AbortSignal | undefined, facts: ExchangeFacts) {
  const generation = scriptGeneration();
  const denials = promptDenials;
  const checkAccess = () => {
    if (scriptGeneration() !== generation || promptDenials !== denials) throw new ScriptAccessError("script_forbidden");
  };
  const startedAt = Date.now();
  facts.requestBudgetMs = remainingTimeoutMs(deadline, CONNECTION_TEST_BUDGET_MS);
  facts.requestPhase = "request";
  try {
    const value = await postGateway(PROMPT_ROUTE, {}, {
      deadlineAtMs: deadline, signal, beforeQuery: checkAccess,
      readDirectResponse: async (response, owner) => {
        try {
          const text = await readResponse(GATEWAY_ORIGIN + PROMPT_ROUTE, response, owner, PROMPT_LIMIT, startedAt, facts);
          if (response.ok) checkAccess();
          return text;
        } catch (error) {
          if (error instanceof OnlineRecognitionError) throw new GatewayError(error.message, response.status, error.code);
          throw error;
        }
      },
    });
    if (facts.httpStatus !== 200 || value.schemaVersion !== 1 || typeof value.prompt !== "string" ||
        !value.prompt.trim() || value.version !== sha256Hex(value.prompt)) {
      throw new OnlineRecognitionError("Invalid recognition prompt", "invalid_response", facts.httpStatus);
    }
    return { prompt: value.prompt, checkAccess };
  } catch (error) {
    if (error instanceof GatewayError) {
      if ((error.status === 401 || error.status === 403) && generation === gatewayCredentialGeneration()) promptDenials++;
      if (error.status >= 500) {
        throw new OnlineRecognitionError("Recognition prompt is unavailable", "upstream_rejected", error.status);
      }
    }
    throw error;
  } finally {
    facts.requestElapsedMs = Date.now() - startedAt;
  }
}

/**
 * Records one start and one end per attempt (AGENTS.md section 10). Both carry the provider, protocol and
 * model name (see onlineRecognitionIdentity). The end names the stage that stopped the attempt, the latest
 * exchange's HTTP status and timing, and `attempt: 2` when the Gemini thinking retry ran; it never carries the
 * URL, key, prompt, image or reply. A failure also keeps its Toast category for onlineRecognitionFailure.
 */
export async function requestOnlineRecognition(config: RecognitionConfig, image: UIImage, deadline: number,
  signal?: AbortSignal, trigger?: OnlineRecognitionTrigger,
  /** Who aborted `signal`, read when the attempt ends cancelled (D119); diagnostics only. */
  cancelReason?: () => DiagnosticDetails["cancelReason"]) {
  const finish = beginDiagnosticOperation("recognition.online", {
    ...(trigger ? { trigger } : {}), ...onlineRecognitionIdentity(config), budgetMs: Math.max(0, deadline - Date.now()),
  });
  const facts: ExchangeFacts = {};
  const timing: DiagnosticDetails = { onlineFormat: config.outputFormat };
  const startedAt = Date.now();
  let stage = "prompt";
  let attempt: 1 | 2 | undefined;
  try {
    const { prompt, checkAccess } = await recognitionPrompt(deadline, signal, facts);
    checkAccess();
    if (signal?.aborted) throw new Error("Recognition cancelled");
    stage = "image";
    const data = image.toJPEGData(0.9);
    if (!data) throw new OnlineRecognitionError("Recognition image exceeds limit", "invalid_input");
    if (data.size * 4 / 3 >= REQUEST_LIMIT) throw new OnlineRecognitionError("Recognition image exceeds limit", "body_too_large");
    timing.imageWidth = Math.round(image.width * image.scale);
    timing.imageHeight = Math.round(image.height * image.scale);
    timing.imageBytes = data.size;
    const encoded = data.toBase64String();
    async function exchange(thinkingLow: boolean, number: 1 | 2) {
      stage = "request";
      attempt = number;
      const buildStarted = Date.now();
      const request = recognitionRequest(config, prompt, encoded, thinkingLow);
      timing.reasoningEffort = request.effort;
      timing.promptChars = request.promptChars;
      timing.requestBytes = utf8Data(request.body).size;
      timing.requestBuildMs = Date.now() - buildStarted;
      if (timing.requestBytes > REQUEST_LIMIT) {
        throw new OnlineRecognitionError("Recognition request exceeds limit", "body_too_large");
      }
      checkAccess();
      const response = await providerResponse(request.url, request.headers, request.body, deadline, signal, facts);
      checkAccess();
      return response;
    }
    const prepared = Date.now();
    timing.preparationMs = Math.max(0, prepared - startedAt);
    let response: Awaited<ReturnType<typeof exchange>>;
    try {
      response = await exchange(true, 1);
      if (config.protocol === "gemini" && response.status === 400 && /thinking/iu.test(response.text)) {
        response = await exchange(false, 2);
      }
    } finally {
      timing.networkMs = Math.max(0, Date.now() - prepared);
    }
    stage = "response";
    if (response.status < 200 || response.status >= 300) {
      throw new OnlineRecognitionError("Recognition provider rejected the request", "upstream_rejected", response.status);
    }
    stage = "provider_parse";
    const decodeStarted = Date.now();
    let result: ReturnType<typeof parseRecognitionResult>;
    try {
      const text = providerRecognitionText(config.protocol, response.text, timing);
      stage = "result_parse";
      result = parseRecognitionResult(text, timing);
    } finally {
      timing.decodeMs = Math.max(0, Date.now() - decodeStarted);
    }
    finish(result ? "succeeded" : "empty", { ...timing, ...facts, attempt });
    return result;
  } catch (error) {
    try {
      const cancelled = signal?.aborted === true;
      const details = diagnosticErrorDetails(error);
      if (!cancelled && error instanceof RecognitionValidationError) details.skipReason = error.reason;
      const category = cancelled ? undefined : failureCategory(error, stage, facts, details.errorCategory);
      if (category && error && typeof error === "object") failures.set(error, category);
      finish(cancelled ? "cancelled" : "failed", {
        ...timing, ...facts, stage, attempt, ...details,
        ...(cancelled ? { cancelReason: cancelReason?.() } : {}),
      }, cancelled ? "info" : "warning");
    } catch { /* Diagnostics and the Toast category never replace the recognition failure. */ }
    throw error;
  }
}

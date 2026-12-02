import type { AbortSignal } from "scripting";
import { TIMELINE_SLOT } from "./timeline-slot";
import type { TimelinePackage, TrackNode } from "../models";
import {
  OperationTimeoutError,
  pauseWhileActive,
  remainingTimeoutMs,
} from "./deadline";
import {
  packageSemantic,
  parseProviderTime,
  semanticFromText,
  usableTimedTracks,
} from "./status";
import { sha256Hex } from "./scripting-data";
import { asPlainObject as object } from "./value-guards";

const CAINIAO_H5_TIMEOUT_MS = 8_000;
const CAINIAO_H5_EVALUATION_TIMEOUT_MS = 1_000;
const CAINIAO_H5_POLL_INTERVAL_MS = 250;
const CAINIAO_H5_MAX_ATTEMPTS = 32;
const MAX_ROUTE_LENGTH = 16_384;
const MAX_TRACKS = 100;
const MAX_DETAIL_LENGTH = 2_000;

/**
 * First-party extraction baseline verified on 2026-08-30 from
 * page.cainiao.com/guoguo/app-myexpress-taobao/ld.html and its 0.0.8 asset:
 * feed[].time, feed[].standerdDesc, cpInfo.statusDesc, .package-status, and
 * .feed-item_* are all owned template fields. Revalidate this adapter when the
 * loader's publicPath version changes.
 */
export const CAINIAO_H5_ASSET_BASELINE_VERSION = "0.0.8";

export type CainiaoH5TimelineInput = Readonly<{
  routeUrl: string;
  waybill: string;
  courierCode: string;
  companyName: string;
  deadlineAtMs?: number;
  successAtMs?: number;
  signal?: AbortSignal;
  onQueryAttempted?: (authorized: boolean) => void;
  beforeQuery?: () => void;
}>;

export type CainiaoH5Diagnostics = Readonly<{
  routePresent: boolean;
  routeTrusted: boolean;
  waybillPresent: boolean;
  loadSettled: boolean;
  loadCompleted: boolean;
  evaluationAttempts: number;
  evaluationFailures: number;
  extractionSource: "vue" | "dom" | "none";
  rawTrackCount: number;
  validTrackCount: number;
  trackCount: number;
  exitReason: string;
  durationMs: number;
}>;

function text(value: unknown, maxLength = MAX_DETAIL_LENGTH): string {
  if (typeof value !== "string" && typeof value !== "number") return "";
  return String(value).trim().replace(/\s+/g, " ").slice(0, maxLength);
}

function trustedHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === "cainiao.com" ||
    host.endsWith(".cainiao.com") ||
    host === "taobao.com" ||
    host.endsWith(".taobao.com");
}

export function trustedCainiaoH5Route(value: string): boolean {
  const clean = String(value || "").trim();
  if (!clean || clean.length > MAX_ROUTE_LENGTH) return false;
  try {
    const parsed = new URL(clean);
    return parsed.protocol === "https:" && trustedHost(parsed.hostname);
  } catch {
    return false;
  }
}

export function httpsRequest(value: string): boolean {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

const CAINIAO_H5_DETAIL_API = "mtop.cainiao.ld.detail.h5.mailno.rescode.get";
const CAINIAO_BRAND_STORAGE_KEY = "pipi_deliveries_cainiao_brand_v1";
const MAX_REMEMBERED_BRAND_CODES = 256;
type JtCainiaoBrandCode = "JT" | "HTKY" | "JTSD";

const rememberedBrandByWaybill = new Map<string, JtCainiaoBrandCode>();

function normalizeWaybillKey(value: string): string {
  return String(value || "").trim().toUpperCase().replace(/[^0-9A-Z]/g, "");
}

function asJtBrandCode(value: unknown): JtCainiaoBrandCode | "" {
  const upper = String(value == null ? "" : value).trim().toUpperCase();
  return upper === "JT" || upper === "HTKY" || upper === "JTSD" ? upper : "";
}

function waybillStorageDigest(normWaybill: string): string {
  if (!normWaybill) return "";
  try {
    if (typeof Crypto !== "undefined" && typeof Data !== "undefined") {
      return sha256Hex(`cainiao-h5-brand-v1\n${normWaybill}`);
    }
  } catch {
    /* Node test environments without Scripting Crypto use the in-memory LRU map */
  }
  return "";
}

function readStoredBrandMap(): Record<string, JtCainiaoBrandCode> {
  try {
    if (typeof Storage === "undefined") return {};
    const raw = Storage.get<string>(CAINIAO_BRAND_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, JtCainiaoBrandCode> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      const code = asJtBrandCode(v);
      if (/^[0-9a-f]{64}$/.test(k) && code) out[k] = code;
    }
    return out;
  } catch {
    return {};
  }
}

export function rememberCainiaoH5BrandCode(waybill: string, brandCode: string): void {
  const norm = normalizeWaybillKey(waybill);
  const code = asJtBrandCode(brandCode);
  if (!norm || !code) return;
  rememberedBrandByWaybill.delete(norm);
  rememberedBrandByWaybill.set(norm, code);
  while (rememberedBrandByWaybill.size > MAX_REMEMBERED_BRAND_CODES) {
    const oldest = rememberedBrandByWaybill.keys().next().value;
    if (oldest === undefined) break;
    rememberedBrandByWaybill.delete(oldest);
  }
  const digest = waybillStorageDigest(norm);
  if (!digest) return;
  try {
    const existing = readStoredBrandMap();
    delete existing[digest];
    existing[digest] = code;
    const entries = Object.entries(existing);
    const trimmed = entries.length > MAX_REMEMBERED_BRAND_CODES
      ? Object.fromEntries(entries.slice(entries.length - MAX_REMEMBERED_BRAND_CODES))
      : existing;
    Storage.set(CAINIAO_BRAND_STORAGE_KEY, JSON.stringify(trimmed));
  } catch {
    /* persistence is best-effort */
  }
}

export function rememberedCainiaoH5BrandCode(waybill: string): JtCainiaoBrandCode | "" {
  const norm = normalizeWaybillKey(waybill);
  if (!norm) return "";
  const inMemory = rememberedBrandByWaybill.get(norm);
  if (inMemory) {
    rememberedBrandByWaybill.delete(norm);
    rememberedBrandByWaybill.set(norm, inMemory);
    return inMemory;
  }
  const digest = waybillStorageDigest(norm);
  if (!digest) return "";
  const persisted = readStoredBrandMap()[digest] ?? "";
  if (persisted) {
    rememberedBrandByWaybill.set(norm, persisted);
  }
  return persisted;
}

export function clearRememberedCainiaoH5BrandCodes(): void {
  rememberedBrandByWaybill.clear();
  try {
    if (typeof Storage !== "undefined") Storage.remove(CAINIAO_BRAND_STORAGE_KEY);
  } catch {
    /* ignore */
  }
}

export function forgetRememberedCainiaoH5BrandCode(waybill: string): void {
  const norm = normalizeWaybillKey(waybill);
  if (!norm) return;
  rememberedBrandByWaybill.delete(norm);
  const digest = waybillStorageDigest(norm);
  if (!digest) return;
  try {
    if (typeof Storage === "undefined") return;
    const existing = readStoredBrandMap();
    if (!(digest in existing)) return;
    delete existing[digest];
    if (Object.keys(existing).length === 0) {
      Storage.remove(CAINIAO_BRAND_STORAGE_KEY);
    } else {
      Storage.set(CAINIAO_BRAND_STORAGE_KEY, JSON.stringify(existing));
    }
  } catch {
    /* best-effort cleanup */
  }
}

export function isJtFamilyCainiaoBrand(courierCode: string, routeUrl: string): boolean {
  if (asJtBrandCode(courierCode)) return true;
  try {
    const parsed = new URL(String(routeUrl || "").trim());
    return Boolean(asJtBrandCode(parsed.searchParams.get("cpCode")));
  } catch {
    return false;
  }
}

function brandChainSetupCoreJavaScript(preferredBrandCode = ""): string {
  const safePreferred = asJtBrandCode(preferredBrandCode);
  return `
      const cleanChain = (value) => String(value == null ? "" : value).trim();
      const normWaybill = (value) => cleanChain(value).toUpperCase().replace(/[^0-9A-Z]/g, "");
      const preferredBrandHint = "${safePreferred}";
      const isTrustedHost = (hostname) => {
        const host = cleanChain(hostname).toLowerCase();
        return host === "cainiao.com" || host.endsWith(".cainiao.com") ||
          host === "taobao.com" || host.endsWith(".taobao.com");
      };
      const joinRetParts = (payload) => {
        if (!payload || typeof payload !== "object") return cleanChain(payload);
        const parts = [];
        if (Array.isArray(payload.ret)) {
          for (const entry of payload.ret) parts.push(cleanChain(entry));
        } else if (payload.ret) {
          parts.push(cleanChain(payload.ret));
        }
        if (payload.data && typeof payload.data === "object") {
          parts.push(cleanChain(payload.data.errorCode));
          parts.push(cleanChain(payload.data.errorMsg));
          parts.push(cleanChain(payload.data.errorMessage));
        }
        parts.push(cleanChain(payload.message));
        parts.push(cleanChain(payload.errorMessage));
        return parts.join(" | ");
      };
      const isRiskPayload = (payload) => {
        if (!payload || typeof payload !== "object") return false;
        const rawJoined = joinRetParts(payload);
        const joined = rawJoined.toUpperCase();
        return joined.includes("RGV587_ERROR") ||
          joined.includes("FAIL_SYS_USER_VALIDATE") ||
          joined.includes("ANTICREEP") ||
          joined.includes("FAIL_BIZ_CROWDED") ||
          rawJoined.includes("挤爆") ||
          rawJoined.includes("滑块");
      };
      const isTimeoutOrKeyMismatch = (payload) => {
        if (!payload || typeof payload !== "object") return false;
        const rawJoined = joinRetParts(payload);
        const joined = rawJoined.toUpperCase();
        return joined.includes("TIMEOUT") ||
          joined.includes("TIMED_OUT") ||
          rawJoined.includes("超时") ||
          joined.includes("S47") ||
          rawJoined.includes("密钥非法") ||
          rawJoined.includes("渠道密钥");
      };
      const isNormalNonErrorResponse = (res) => {
        if (!res || typeof res !== "object" || isRiskPayload(res) || isTimeoutOrKeyMismatch(res)) return false;
        if (res.ret !== undefined && !Array.isArray(res.ret)) return false;
        if (Array.isArray(res.ret) && res.ret.length > 0 &&
            !res.ret.some((entry) => cleanChain(entry).toUpperCase().startsWith("SUCCESS"))) {
          return false;
        }
        const data = res.data;
        if (!data || typeof data !== "object" || data.success === false) return false;
        return true;
      };
      const hasNonEmptyTracks = (item) => {
        for (const key of ["detailList", "detailInfoList", "traceList", "transitList", "steps", "feed"]) {
          if (Array.isArray(item[key]) && item[key].length > 0) return true;
        }
        return false;
      };
      const hasMatchingWaybill = (res, expectedNorm) => {
        if (!isNormalNonErrorResponse(res)) return false;
        const data = res.data;
        const views = Array.isArray(data.detailViewList)
          ? data.detailViewList
          : Array.isArray(data.detailInfoList)
            ? data.detailInfoList
            : [];
        for (const item of views) {
          if (!item || typeof item !== "object") continue;
          const itemNorm = normWaybill(item.mailNo);
          if (expectedNorm && itemNorm !== expectedNorm) continue;
          if (!expectedNorm && !itemNorm) continue;
          if (hasNonEmptyTracks(item)) return true;
        }
        return false;
      };
      const installBrandChain = () => {
        let pageUrl = null;
        try {
          pageUrl = new URL(window.location.href);
          if (pageUrl.protocol !== "https:" || !isTrustedHost(pageUrl.hostname)) {
            return false;
          }
        } catch (_) {
          return false;
        }
        const urlCpCode = cleanChain(pageUrl.searchParams && pageUrl.searchParams.get("cpCode")).toUpperCase();
        const urlMailNo = cleanChain(pageUrl.searchParams && pageUrl.searchParams.get("mailNo"));
        const wrapRequest = (origRequest) => {
          if (typeof origRequest !== "function" || origRequest.__pipiBrandChainWrapped) {
            return origRequest;
          }
          const wrapped = function (opts, onSuccess, onFailure) {
            if (!opts || typeof opts !== "object" ||
                cleanChain(opts.api).toLowerCase() !== "${CAINIAO_H5_DETAIL_API}") {
              return origRequest.apply(this, arguments);
            }
            let parsedData = null;
            let dataWasString = false;
            if (typeof opts.data === "string") {
              dataWasString = true;
              try {
                const candidateObj = JSON.parse(opts.data);
                if (candidateObj && typeof candidateObj === "object" && !Array.isArray(candidateObj)) {
                  parsedData = candidateObj;
                }
              } catch (_) {
                parsedData = null;
              }
            } else if (opts.data && typeof opts.data === "object" && !Array.isArray(opts.data)) {
              parsedData = opts.data;
            }
            if (!parsedData) {
              return origRequest.apply(this, arguments);
            }
            const explicitBrand = cleanChain(parsedData.brandCode).toUpperCase();
            const rawBrand = explicitBrand || urlCpCode;
            if (rawBrand !== "HTKY" && rawBrand !== "JTSD" && rawBrand !== "JT") {
              return origRequest.apply(this, arguments);
            }
            const expectedNorm = normWaybill(parsedData.mailNo || urlMailNo);
            const baseCandidates = ["JT", "HTKY"];
            if (rawBrand === "JTSD" || urlCpCode === "JTSD") {
              baseCandidates.push("JTSD");
            }
            const inPageRemembered = expectedNorm && window.__pipiRememberedBrandByWaybill
              ? cleanChain(window.__pipiRememberedBrandByWaybill[expectedNorm]).toUpperCase()
              : "";
            const preferred = (inPageRemembered === "JT" || inPageRemembered === "HTKY" || inPageRemembered === "JTSD")
              ? inPageRemembered
              : preferredBrandHint;
            const candidates = preferred
              ? [preferred].concat(baseCandidates.filter((code) => code !== preferred))
              : baseCandidates;
            const optSuccess = typeof opts.success === "function" ? opts.success : null;
            const optFailure = typeof opts.failure === "function" ? opts.failure : null;
            const self = this;
            const invokeOnce = (brandCode) => new Promise((resolve, reject) => {
              let settled = false;
              const finishOk = (val) => {
                if (settled) return;
                settled = true;
                resolve(val);
              };
              const finishErr = (err) => {
                if (settled) return;
                settled = true;
                reject(err);
              };
              const nextPayload = Object.assign({}, parsedData, { brandCode });
              const nextOpts = Object.assign({}, opts, {
                data: dataWasString ? JSON.stringify(nextPayload) : nextPayload,
              });
              if (optSuccess || optFailure) {
                nextOpts.success = finishOk;
                nextOpts.failure = finishErr;
              }
              try {
                const ret = origRequest.call(self, nextOpts, finishOk, finishErr);
                if (ret && typeof ret.then === "function") {
                  ret.then(finishOk, finishErr);
                }
              } catch (err) {
                finishErr(err);
              }
            });
            const chainPromise = (async () => {
              let hasFirstNormal = false;
              let firstNormalValue = undefined;
              let hasFirstResolved = false;
              let firstResolvedValue = undefined;
              let lastError = undefined;
              for (let idx = 0; idx < candidates.length; idx++) {
                const brandCode = candidates[idx];
                try {
                  const res = await invokeOnce(brandCode);
                  if (hasMatchingWaybill(res, expectedNorm)) {
                    window.__pipiMatchedCainiaoBrandCode = brandCode;
                    if (expectedNorm) {
                      if (!window.__pipiRememberedBrandByWaybill) window.__pipiRememberedBrandByWaybill = {};
                      window.__pipiRememberedBrandByWaybill[expectedNorm] = brandCode;
                    }
                    return res;
                  }
                  if (isRiskPayload(res)) {
                    return hasFirstNormal ? firstNormalValue : res;
                  }
                  if (isNormalNonErrorResponse(res) && !hasFirstNormal) {
                    hasFirstNormal = true;
                    firstNormalValue = res;
                  }
                  if (!hasFirstResolved) {
                    hasFirstResolved = true;
                    firstResolvedValue = res;
                  }
                } catch (err) {
                  if (isRiskPayload(err)) {
                    if (hasFirstNormal) return firstNormalValue;
                    throw err;
                  }
                  lastError = err;
                }
              }
              if (hasFirstNormal) {
                return firstNormalValue;
              }
              if (hasFirstResolved) {
                return firstResolvedValue;
              }
              throw lastError;
            })();
            if (typeof onSuccess === "function" || typeof onFailure === "function" || optSuccess || optFailure) {
              const outPromise = chainPromise.then(
                (res) => {
                  if (optSuccess) optSuccess(res);
                  if (typeof onSuccess === "function") onSuccess(res);
                  return res;
                },
                (err) => {
                  if (optFailure) optFailure(err);
                  if (typeof onFailure === "function") onFailure(err);
                  throw err;
                },
              );
              outPromise.catch(() => {});
              return outPromise;
            }
            return chainPromise;
          };
          try {
            Object.defineProperty(wrapped, "__pipiBrandChainWrapped", {
              value: true,
              configurable: true,
            });
          } catch (_) {
            wrapped.__pipiBrandChainWrapped = true;
          }
          return wrapped;
        };
        const isMtopRequestWrapped = () => Boolean(
          window.lib && window.lib.mtop && window.lib.mtop.request &&
          window.lib.mtop.request.__pipiBrandChainWrapped
        );
        const stopBrandChainObserver = () => {
          const activeObs = window.__pipiCainiaoBrandChainObserver;
          if (activeObs) {
            window.__pipiCainiaoBrandChainObserver = null;
            try { activeObs.disconnect(); } catch (_) {}
          }
        };
        const hookMtopObject = (mtopObj) => {
          if (!mtopObj || (typeof mtopObj !== "object" && typeof mtopObj !== "function")) return;
          if (typeof mtopObj.request === "function") {
            const wrapped = wrapRequest(mtopObj.request);
            if (wrapped !== mtopObj.request) {
              try {
                mtopObj.request = wrapped;
              } catch (_) {}
            }
          }
          if (mtopObj.__pipiMtopHooked) {
            if (isMtopRequestWrapped()) stopBrandChainObserver();
            return;
          }
          const desc = Object.getOwnPropertyDescriptor(mtopObj, "request");
          if (desc && desc.configurable === false) {
            if (isMtopRequestWrapped()) stopBrandChainObserver();
            return;
          }
          let currentReq = typeof mtopObj.request === "function" ? wrapRequest(mtopObj.request) : mtopObj.request;
          try {
            Object.defineProperty(mtopObj, "__pipiMtopHooked", { value: true, configurable: true });
            Object.defineProperty(mtopObj, "request", {
              configurable: true,
              enumerable: true,
              get() { return currentReq; },
              set(next) {
                currentReq = typeof next === "function" ? wrapRequest(next) : next;
                if (isMtopRequestWrapped()) stopBrandChainObserver();
              },
            });
          } catch (_) {}
          if (isMtopRequestWrapped()) stopBrandChainObserver();
        };
        const hookLibObject = (libObj) => {
          if (!libObj || (typeof libObj !== "object" && typeof libObj !== "function")) return;
          if (libObj.mtop) hookMtopObject(libObj.mtop);
          if (libObj.__pipiLibHooked) return;
          const desc = Object.getOwnPropertyDescriptor(libObj, "mtop");
          if (desc && desc.configurable === false) return;
          let currentMtop = libObj.mtop;
          try {
            Object.defineProperty(libObj, "__pipiLibHooked", { value: true, configurable: true });
            Object.defineProperty(libObj, "mtop", {
              configurable: true,
              enumerable: true,
              get() { return currentMtop; },
              set(next) {
                currentMtop = next;
                hookMtopObject(next);
              },
            });
          } catch (_) {}
        };
        const tryHookWindow = () => {
          if (window.lib) hookLibObject(window.lib);
          if (!window.__pipiWindowLibHooked) {
            const desc = Object.getOwnPropertyDescriptor(window, "lib");
            if (!desc || desc.configurable !== false) {
              let currentLib = window.lib;
              try {
                Object.defineProperty(window, "__pipiWindowLibHooked", { value: true, configurable: true });
                Object.defineProperty(window, "lib", {
                  configurable: true,
                  enumerable: true,
                  get() { return currentLib; },
                  set(next) {
                    currentLib = next;
                    hookLibObject(next);
                  },
                });
              } catch (_) {}
            }
          }
          if (isMtopRequestWrapped()) stopBrandChainObserver();
        };
        if (!window.__pipiCainiaoBrandChainInstalled) {
          window.__pipiCainiaoBrandChainInstalled = true;
          tryHookWindow();
          if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
            document.addEventListener("load", tryHookWindow, true);
            document.addEventListener("DOMContentLoaded", tryHookWindow, true);
          }
          if (!isMtopRequestWrapped() && typeof MutationObserver === "function" && typeof document !== "undefined") {
            const rootNode = document.documentElement || document;
            if (rootNode) {
              try {
                const obs = new MutationObserver(() => tryHookWindow());
                window.__pipiCainiaoBrandChainObserver = obs;
                obs.observe(rootNode, { childList: true, subtree: true });
                if (isMtopRequestWrapped()) stopBrandChainObserver();
              } catch (_) {}
            }
          }
        } else {
          tryHookWindow();
        }
        return true;
      };
  `;
}

export function brandChainJavaScript(preferredBrandCode = ""): string {
  return `
    (() => {
      ${brandChainSetupCoreJavaScript(preferredBrandCode)}
      installBrandChain();
    })();
  `;
}

function extractionJavaScript(): string {
  return `
    return (() => {
      const clean = (value) => String(value == null ? "" : value).trim().replace(/\\s+/g, " ");
      const trustedHost = (hostname) => {
        const host = clean(hostname).toLowerCase();
        return host === "cainiao.com" || host.endsWith(".cainiao.com") ||
          host === "taobao.com" || host.endsWith(".taobao.com");
      };
      let page = null;
      try {
        page = new URL(window.location.href);
        if (page.protocol !== "https:" || !trustedHost(page.hostname)) {
          return { extractionSource: "none", statusText: "", matchedBrandCode: "", tracks: [] };
        }
      } catch (_) {
        return { extractionSource: "none", statusText: "", matchedBrandCode: "", tracks: [] };
      }
      const matchedBrandCode = clean(window.__pipiMatchedCainiaoBrandCode).toUpperCase();
      const domStatus = () => clean(
        document.querySelector(".package-status") &&
          document.querySelector(".package-status").textContent
      );
      const compactTracks = (values) => values
        .map((item) => ({
          timeText: clean(item && item.time),
          detail: clean(item && item.standerdDesc),
        }))
        .filter((item) => item.timeText && item.detail)
        .slice(0, ${MAX_TRACKS});
      const roots = [
        document.body,
        document.querySelector(".container"),
        document.querySelector(".mcn"),
        document.querySelector("#app"),
      ].filter(Boolean);
      const queue = [];
      const seen = new Set();
      for (const root of roots) {
        if (root && root.__vue__) queue.push(root.__vue__);
      }
      let vueStatus = "";
      for (let index = 0; index < queue.length && index < 32; index++) {
        const vm = queue[index];
        if (!vm || typeof vm !== "object" || seen.has(vm)) continue;
        seen.add(vm);
        const data = vm._data && typeof vm._data === "object" ? vm._data : vm;
        const cpInfo = data.cpInfo && typeof data.cpInfo === "object" ? data.cpInfo : null;
        if (!vueStatus && cpInfo) vueStatus = clean(cpInfo.statusDesc);
        const feed = Array.isArray(data.feed) ? data.feed : Array.isArray(vm.feed) ? vm.feed : null;
        if (feed) {
          const tracks = compactTracks(feed);
          if (tracks.length) {
            return {
              extractionSource: "vue",
              statusText: vueStatus || domStatus(),
              matchedBrandCode,
              tracks,
            };
          }
        }
        const children = Array.isArray(vm.$children) ? vm.$children : [];
        for (const child of children) queue.push(child);
      }
      const tracks = Array.from(document.querySelectorAll(".feed-item"))
        .map((item) => {
          const time = clean(item.querySelector(".feed-item_time") &&
            item.querySelector(".feed-item_time").textContent);
          const date = clean(item.querySelector(".feed-item_date") &&
            item.querySelector(".feed-item_date").textContent);
          const detail = clean(item.querySelector(".feed-item_content") &&
            item.querySelector(".feed-item_content").textContent);
          return { timeText: date && time ? date + " " + time : date || time, detail };
        })
        .filter((item) => item.timeText && item.detail)
        .slice(0, ${MAX_TRACKS});
      return {
        extractionSource: tracks.length ? "dom" : "none",
        statusText: vueStatus || domStatus(),
        matchedBrandCode,
        tracks,
      };
    })();
  `;
}

function assertCainiaoH5Active(signal?: AbortSignal): void {
  if (signal?.aborted) throw new OperationTimeoutError();
}

function timeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new OperationTimeoutError());
      return;
    }
    let settled = false;
    const finish = (settle: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      settle();
    };
    const abort = () => finish(() => reject(new OperationTimeoutError()));
    const timer = setTimeout(
      () => finish(() =>
        reject(new OperationTimeoutError("读取菜鸟物流超时，请稍后重试"))
      ),
      Math.max(1, timeoutMs),
    );
    signal?.addEventListener("abort", abort);
    promise.then(
      (value) => finish(() => resolve(value)),
      (error) => finish(() => reject(error)),
    );
  });
}

function normalizedTimeText(value: unknown): string {
  const clean = text(value, 64)
    .replace(/[./]/g, "-")
    .replace("T", " ");
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(clean)) {
    return `${clean}:00`;
  }
  return clean;
}

function timelineFromExtraction(
  value: unknown,
  input: CainiaoH5TimelineInput,
  successAtMs: number,
): Readonly<{
  timeline: TimelinePackage | null;
  extractionSource: "vue" | "dom" | "none";
  rawTrackCount: number;
  validTrackCount: number;
}> {
  const root = object(value);
  const extractionSource = root.extractionSource === "vue" || root.extractionSource === "dom"
    ? root.extractionSource
    : "none";
  const sourceTracks = Array.isArray(root.tracks)
    ? root.tracks.slice(0, MAX_TRACKS)
    : [];
  const rawTrackCount = sourceTracks.length;
  if (extractionSource === "none" || !sourceTracks.length) {
    return {
      timeline: null,
      extractionSource,
      rawTrackCount,
      validTrackCount: 0,
    };
  }
  const tracks: TrackNode[] = [];
  const seen = new Set<string>();
  for (const raw of sourceTracks) {
    const item = object(raw);
    const timeText = normalizedTimeText(item.timeText);
    const timeMs = parseProviderTime(timeText);
    const detail = text(item.detail);
    if (timeMs == null || !detail) continue;
    const key = `${timeText}\u0000${detail}`;
    if (seen.has(key)) continue;
    seen.add(key);
    tracks.push({
      timeText,
      timeMs,
      detail,
      statusCode: "",
      raw: { _pipiStatusSource: "web" },
    });
  }
  tracks.sort((left, right) => (right.timeMs || 0) - (left.timeMs || 0));
  const timed = usableTimedTracks(tracks);
  if (!timed.length) {
    return {
      timeline: null,
      extractionSource,
      rawTrackCount,
      validTrackCount: 0,
    };
  }
  const inferred = packageSemantic("", tracks);
  const statusSemantic = semanticFromText(text(root.statusText, 128));
  const semantic = statusSemantic === "UNKNOWN" ? inferred.semantic : statusSemantic;
  const latest = timed[0];
  const statusEventAtMs = semantic === "UNKNOWN"
    ? inferred.eventAtMs
    : latest.timeMs;
  return {
    extractionSource,
    rawTrackCount,
    validTrackCount: timed.length,
    timeline: {
      provider: TIMELINE_SLOT.CN_H5,
      complete: timed.length >= 2,
      waybill: String(input.waybill || "").trim(),
      courierCode: String(input.courierCode || "").trim(),
      companyName: String(input.companyName || "").trim(),
      semantic,
      statusEventAtMs,
      latestTimeText: latest.timeText,
      latestDetail: latest.detail,
      tracks,
      successAtMs,
    },
  };
}

export async function scrapeCainiaoH5Timeline(
  input: CainiaoH5TimelineInput,
  observe?: (diagnostics: CainiaoH5Diagnostics) => void,
): Promise<TimelinePackage | null> {
  assertCainiaoH5Active(input.signal);
  const startedAtMs = Date.now();
  const routePresent = Boolean(String(input.routeUrl || "").trim());
  const routeTrusted = trustedCainiaoH5Route(input.routeUrl);
  const waybillPresent = Boolean(String(input.waybill || "").trim());
  const initialExitReason = !routePresent
    ? "route_missing"
    : !routeTrusted
      ? "route_untrusted"
      : !waybillPresent
        ? "waybill_missing"
        : "pending";
  if (!routeTrusted || !waybillPresent) {
    try {
      observe?.({
        routePresent,
        routeTrusted,
        waybillPresent,
        loadSettled: false,
        loadCompleted: false,
        evaluationAttempts: 0,
        evaluationFailures: 0,
        extractionSource: "none",
        rawTrackCount: 0,
        validTrackCount: 0,
        trackCount: 0,
        exitReason: initialExitReason,
        durationMs: Date.now() - startedAtMs,
      });
    } catch {
      /* diagnostics are best-effort and contain only aggregate state */
    }
    return null;
  }
  const budgetMs = remainingTimeoutMs(
    input.deadlineAtMs,
    CAINIAO_H5_TIMEOUT_MS,
    startedAtMs,
  );
  const deadlineAtMs = startedAtMs + budgetMs;
  const successAtMs = typeof input.successAtMs === "number" &&
      Number.isFinite(input.successAtMs) && input.successAtMs > 0
    ? input.successAtMs
    : startedAtMs;
  const controller = new WebViewController({ ephemeral: true });
  let disposed = false;
  const disposeController = () => {
    if (disposed) return;
    disposed = true;
    try {
      controller.dispose();
    } catch {
      /* cancellation still owns the result even when native cleanup reports an error */
    }
  };
  const abort = () => disposeController();
  input.signal?.addEventListener("abort", abort);
  let requestStarted = false;
  let loadSettled = false;
  let loadCompleted = false;
  let evaluationAttempts = 0;
  let evaluationFailures = 0;
  let extractionSource: CainiaoH5Diagnostics["extractionSource"] = "none";
  let rawTrackCount = 0;
  let validTrackCount = 0;
  let trackCount = 0;
  let exitReason = "no_timed_tracks";
  controller.shouldAllowRequest = async (request) => {
    if (input.signal?.aborted) return false;
    if (!httpsRequest(request.url)) return false;
    if (request.navigationType === "other" || !request.navigationType) return true;
    return trustedCainiaoH5Route(request.url);
  };
  try {
    assertCainiaoH5Active(input.signal);
    input.beforeQuery?.();
    const supported = controller as WebViewController & {
      addUserScript?: (options: {
        source: string;
        injectionTime: "documentStart";
        forMainFrameOnly: boolean;
      }) => Promise<string>;
    };
    if (
      typeof supported.addUserScript === "function" &&
      isJtFamilyCainiaoBrand(input.courierCode, input.routeUrl)
    ) {
      const hookRemaining = deadlineAtMs - Date.now();
      if (hookRemaining > 0) {
        try {
          await timeout(
            supported.addUserScript({
              source: brandChainJavaScript(rememberedCainiaoH5BrandCode(input.waybill)),
              injectionTime: "documentStart",
              forMainFrameOnly: true,
            }),
            Math.min(CAINIAO_H5_EVALUATION_TIMEOUT_MS, hookRemaining),
            input.signal,
          );
        } catch {
          if (input.signal?.aborted) throw new OperationTimeoutError();
        }
      }
    }
    assertCainiaoH5Active(input.signal);
    try {
      requestStarted = true;
      void controller.loadURL(input.routeUrl).then(
        (loaded) => {
          if (input.signal?.aborted) return;
          loadSettled = true;
          loadCompleted = loaded;
        },
        () => {
          if (input.signal?.aborted) return;
          loadSettled = true;
        },
      );
    } catch {
      loadSettled = true;
    }
    while (
      evaluationAttempts < CAINIAO_H5_MAX_ATTEMPTS &&
      Date.now() < deadlineAtMs
    ) {
      assertCainiaoH5Active(input.signal);
      if (loadSettled && !loadCompleted) {
        exitReason = "load_failed";
        return null;
      }
      const remaining = deadlineAtMs - Date.now();
      if (remaining <= 0) break;
      try {
        evaluationAttempts++;
        const raw = await timeout(
          controller.evaluateJavaScript<unknown>(extractionJavaScript()),
          Math.min(CAINIAO_H5_EVALUATION_TIMEOUT_MS, remaining),
          input.signal,
        );
        assertCainiaoH5Active(input.signal);
        const extracted = timelineFromExtraction(raw, input, successAtMs);
        extractionSource = extracted.extractionSource;
        rawTrackCount = Math.max(rawTrackCount, extracted.rawTrackCount);
        validTrackCount = Math.max(validTrackCount, extracted.validTrackCount);
        if (extracted.timeline) {
          const matchedBrand = asJtBrandCode(object(raw).matchedBrandCode);
          if (matchedBrand) {
            rememberCainiaoH5BrandCode(input.waybill, matchedBrand);
          }
          trackCount = extracted.timeline.tracks.length;
          exitReason = "timed_tracks";
          return extracted.timeline;
        }
        if (Date.now() >= deadlineAtMs) {
          exitReason = "deadline_exhausted";
          throw new OperationTimeoutError("读取菜鸟物流超时，请稍后重试");
        }
      } catch (error) {
        if (input.signal?.aborted) throw new OperationTimeoutError();
        if (
          error instanceof OperationTimeoutError &&
          exitReason === "deadline_exhausted"
        ) throw error;
        evaluationFailures++;
      }
      const delay = Math.min(
        CAINIAO_H5_POLL_INTERVAL_MS,
        deadlineAtMs - Date.now(),
      );
      if (delay > 0) await pauseWhileActive(delay, input.signal);
    }
    assertCainiaoH5Active(input.signal);
    exitReason = Date.now() >= deadlineAtMs
      ? "deadline_exhausted"
      : "evaluation_exhausted";
    return null;
  } finally {
    if (requestStarted) input.onQueryAttempted?.(true);
    if (
      !input.signal?.aborted &&
      (exitReason === "timed_tracks" || !(input.signal && Date.now() >= deadlineAtMs))
    ) {
      try {
        observe?.({
          routePresent,
          routeTrusted,
          waybillPresent,
          loadSettled,
          loadCompleted,
          evaluationAttempts,
          evaluationFailures,
          extractionSource,
          rawTrackCount,
          validTrackCount,
          trackCount,
          exitReason,
          durationMs: Date.now() - startedAtMs,
        });
      } catch {
        /* diagnostics are best-effort and contain only aggregate state */
      }
    }
    input.signal?.removeEventListener("abort", abort);
    disposeController();
  }
}

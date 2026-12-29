import { AbortController, type AbortSignal } from "scripting";
import { resolveCarrierQuery } from "./carrier-query";
import { TIMELINE_SLOT } from "./timeline-slot";
import { claimKuaidi100Capture, releaseKuaidi100Capture } from "./refresh-runtime-state";
import { jtH5JavaScript, primaryH5Provider, primaryH5Route, webPhoneTails, WebTimelinePhoneError } from "./jt-h5";
import type { TimelinePackage, TrackNode } from "../models";
import {
  OperationTimeoutError,
  remainingTimeoutMs,
  waitForRefresh,
} from "./deadline";
import {
  packageSemantic,
  semanticFromEventCode,
  statusLabel,
  normalizeWaybill,
  parseProviderTime,
  usableTimedTracks,
  isProviderErrorDetail,
} from "./status";
import { asPlainObject as object } from "./value-guards";

/** Only a submitted K100 phone check may outlast the initial page budget. */
export const WEB_TIMELINE_LOAD_TIMEOUT_MS = 8_000;
const LOAD_TIMEOUT_MS = WEB_TIMELINE_LOAD_TIMEOUT_MS;
const EVALUATION_TIMEOUT_MS = 1_000;
const POLL_INTERVAL_MS = 250;
export const K100_VERIFICATION_BUDGET_MS = 15_000;
const MAX_ATTEMPTS = Math.ceil(K100_VERIFICATION_BUDGET_MS / POLL_INTERVAL_MS);
const MAX_TRACKS = 100;
const SCRIPT_MARKERS = ["baidinet", "jquery", "app_base", "promotion", "appGuide", "vue", "result", "inline", "other"];

export type WebTimelineProbe = {
  mainPresent?: boolean;
  parsedScriptCount?: number;
  lastParsedScript?: string;
  vuePresent?: boolean;
  jqueryPresent?: boolean;
  phoneChallengeVisible?: boolean;
  locationNuMatches?: boolean;
  vmNumMatches?: boolean;
  lastQueriedNumMatches?: boolean;
  vmLoading?: boolean;
  carrierSelected?: boolean;
  carrierCandidateCount?: number;
  allListsCount?: number;
  listsCount?: number;
  queryErrorType?: string;
  rawExtractedCount?: number;
  firstTimePresent?: boolean;
  firstFtimePresent?: boolean;
  firstContextPresent?: boolean;
  firstRowOutcome?: string;
  startupRecovery?: string;
};

export type WebTimelineDiagnostics = Readonly<WebTimelineProbe & {
  routePresent: boolean;
  routeTrusted: boolean;
  loadSettled: boolean;
  loadCompleted: boolean;
  evaluationAttempts: number;
  evaluationFailures: number;
  trackCount: number;
  phoneVerificationAttempted: boolean;
  readyState?: string;
  timedTrackCount: number;
  exitReason: string;
  durationMs: number;
}>;

export type WebTimelineInput = Readonly<{
  waybill: string;
  courierCode: string;
  companyName: string;
  phoneTail?: string;
  phoneTails?: readonly string[];
  deadlineAtMs?: number;
  signal?: AbortSignal;
  onQueryAttempted?: (authorized: boolean) => void;
  beforeQuery?: () => void;
}>;

function trustedHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === "kuaidi100.com" || host.endsWith(".kuaidi100.com");
}

export function trustedWebTimelineRoute(value: string): boolean {
  const clean = String(value || "").trim();
  if (!clean || clean.length > 16_384) return false;
  try {
    const url = new URL(clean);
    return url.protocol === "https:" && trustedHost(url.hostname);
  } catch {
    return false;
  }
}

// Match Pipi's ExpressCarrierH5CaptureCore.kuaidi100CaptureScript before showList decorates the rows.
function k100ResponseScript(waybill: string): string {
  return `(() => {
    if (location.origin !== "https://m.kuaidi100.com" || window.__pipiK100ResponseProbe) return;
    const expected = ${JSON.stringify(waybill)};
    const probe = window.__pipiK100ResponseProbe = { sequence: 0, pending: false, response: null };
    function matches(input, body) {
      try {
        const url = new URL(input, location.href);
        if (url.origin !== location.origin || url.pathname !== "/query") return false;
        const values = url.searchParams.getAll("postid");
        const form = typeof body === "string" ? new URLSearchParams(body) : body;
        if (typeof form?.getAll === "function") values.push(...form.getAll("postid"));
        return values.length === 1 && values[0] === expected;
      } catch { return false; }
    }
    function begin() {
      probe.pending = true;
      probe.response = null;
      return ++probe.sequence;
    }
    function finish(sequence, status, text) {
      if (sequence !== probe.sequence) return;
      probe.pending = false;
      if (status < 200 || status >= 300 || typeof text !== "string" || text.length > 2097152) return;
      try {
        const r = JSON.parse(text);
        const challenge = String(r.status) === "408";
        if (r.nu != null && !(challenge && typeof r.nu === "string" && !r.nu.trim()) &&
            String(r.nu).toUpperCase().replace(/[^A-Z0-9]/g, "") !== expected) {
          probe.response = { foreign: true };
        } else if (challenge) {
          probe.response = { challenge: true };
        } else if (String(r.status) === "200" && Array.isArray(r.data)) {
          probe.response = { rows: r.data, nu: r.nu, com: r.com, state: r.state };
        }
      } catch { /* No packet to attribute to this query. */ }
    }
    if (window.XMLHttpRequest) {
      const xhr = window.XMLHttpRequest.prototype;
      const { open, send } = xhr;
      xhr.open = function(method, url) {
        this.__pipiK100Url = url;
        this.__pipiK100Generation = (this.__pipiK100Generation || 0) + 1;
        return open.apply(this, arguments);
      };
      xhr.send = function(body) {
        if (matches(this.__pipiK100Url, body)) {
          const sequence = begin(), generation = this.__pipiK100Generation;
          this.addEventListener("loadend", () => {
            if (this.__pipiK100Generation !== generation) return;
            try { finish(sequence, this.status, this.responseText); } catch { finish(sequence); }
          }, { once: true });
        }
        return send.apply(this, arguments);
      };
    }
    const fetch = window.fetch;
    if (fetch) window.fetch = function(input, options) {
      const sequence = matches(typeof input === "string" ? input : input?.url, options?.body) ? begin() : 0;
      const request = fetch.apply(this, arguments);
      if (sequence) request.then(async response => finish(sequence, response.status, await response.clone().text()))
        .catch(() => finish(sequence));
      return request;
    };
  })();`;
}

// K100 leaves nu blank until showList. The phone challenge belongs to the current query.
const k100IdentityCheck = `
  const conflicts = (value) => value != null && String(value).trim() !== "" &&
    String(value).toUpperCase().replace(/[^A-Z0-9]/g, "") !== expectedWaybill;
  const foreignQuery = vm && (conflicts(vm.num) || conflicts(vm.lastnum) || conflicts(vm.nu));
`;

function extractionJavaScript(waybill: string, kuaidi100Com: string): string {
  return `
    return (() => {
      const clean = (value) => String(value == null ? "" : value).trim().replace(/\\s+/g, " ");
      // Vue 组件对象里 time/context 同名的常是过滤器函数，序列化就成假节点（Android 同页实测）；只收字符串/数字。
      const text = (value) => (typeof value === "string" || typeof value === "number") ? clean(value) : "";
      const main = document.querySelector("#main");
      const page = {
        mainPresent: Boolean(main),
        startupRecovery: window.__pipiK100StartupRecovery,
        readyState: ["loading", "interactive", "complete"].includes(document.readyState)
          ? document.readyState : "unknown"
      };
      const host = clean(location.hostname).toLowerCase();
      if (!(host === "kuaidi100.com" || host.endsWith(".kuaidi100.com"))) {
        return { tracks: [], page };
      }
      // Parsed script elements identify the startup boundary without exposing page or script contents.
      const scripts = document.querySelectorAll("script");
      page.parsedScriptCount = Math.min(100, scripts.length);
      page.vuePresent = typeof window.Vue === "function";
      page.jqueryPresent = typeof window.jQuery === "function";
      if (scripts.length) {
        const src = scripts[scripts.length - 1].src;
        page.lastParsedScript = src ? "other" : "inline";
        if (src) {
          try {
            const script = new URL(src, location.href);
            if (script.hostname === "a.baidinet.com" && script.pathname === "/common/hc/static/b/common/i/ubd/resource/di.js") {
              page.lastParsedScript = "baidinet";
            } else if (script.hostname === "cdn.kuaidi100.com") {
              page.lastParsedScript = ({
                "/js/util/jquery-1.12.4.min.js": "jquery",
                "/js/page/smart/app_base.js": "app_base",
                "/js/share/promotion.js": "promotion",
                "/js/page/smart/libs/appGuide.js": "appGuide",
                "/js/share/vue.js": "vue",
                "/js/page/smart/query/result.js": "result"
              })[script.pathname] || "other";
            }
          } catch { /* malformed script attributes remain unclassified */ }
        }
      }
      const vm = main && main.__vue__;
      const expectedWaybill = ${JSON.stringify(waybill)};
      try {
        const numbers = new URL(location.href).searchParams.getAll("nu");
        page.locationNuMatches = numbers.length === 1 && numbers[0] === expectedWaybill;
        if (numbers.length > 1 || (numbers[0] && !page.locationNuMatches)) page.identityMismatch = true;
      } catch { /* a malformed location supplies no diagnostic evidence */ }
      if (vm) {
        // The official query sets lastnum before auto recognition; compare identities without returning them.
        page.vmNumMatches = vm.num === expectedWaybill;
        page.lastQueriedNumMatches = vm.lastnum === expectedWaybill;
        if (typeof vm.loading === "boolean") page.vmLoading = vm.loading;
        if (typeof vm.com === "string") page.carrierSelected = vm.com.length > 0;
        if (Array.isArray(vm.autos)) page.carrierCandidateCount = Math.min(100, vm.autos.length);
        if (Array.isArray(vm.alllists)) page.allListsCount = Math.min(100, vm.alllists.length);
        if (Array.isArray(vm.lists)) page.listsCount = Math.min(100, vm.lists.length);
        if (vm.errors && ["", "empty", "network", "none"].includes(vm.errors.type)) {
          page.queryErrorType = vm.errors.type;
        }
      }
      const checkCode = vm && vm.checkCode;
      if (checkCode && typeof checkCode.show === "boolean") page.phoneChallengeVisible = checkCode.show;
      ${k100IdentityCheck}
      const probe = window.__pipiK100ResponseProbe;
      const response = probe?.response;
      if (foreignQuery || page.identityMismatch || response?.foreign) {
        return { tracks: [], page: { ...page, identityMismatch: true } };
      }
      if (page.phoneChallengeVisible || probe?.pending || response?.challenge ||
          (!response && vm && typeof vm.nu === "string" && !vm.nu.trim())) {
        return { tracks: [], page };
      }
      const timeKeys = ["time", "ftime", "timeText", "datetime", "date"];
      const detailKeys = ["context", "desc", "detail", "remark", "status", "text"];
      const tracks = [];
      const seenTrack = new Set();
      const append = (item) => {
        if (!item || typeof item !== "object") return;
        let timeText = "";
        let detail = "";
        for (const key of timeKeys) if (!timeText) timeText = text(item[key]);
        for (const key of detailKeys) if (!detail) detail = text(item[key]);
        if (!timeText || !detail || timeText === detail) return;
        const key = timeText + "\\u0000" + detail;
        if (seenTrack.has(key)) return;
        seenTrack.add(key);
        tracks.push({ timeText, detail });
      };
      // Keep state and rows from one answer. A previous Vue result cannot fill gaps in a new response.
      const source = response || vm;
      const packet = source && page.locationNuMatches && source.nu === expectedWaybill &&
        source.com === ${JSON.stringify(kuaidi100Com)} && text(source.state) &&
        (!vm || vm.loading !== true && (!vm.errors || vm.errors.type === "")) &&
        (response || vm.loading === false && vm.num === expectedWaybill && vm.lastnum === expectedWaybill &&
          Array.isArray(vm.alllists) && vm.alllists.length)
        ? { state: text(source.state), waybill: expectedWaybill, com: source.com } : null;
      const rows = response ? response.rows : packet ? vm.alllists : null;
      if (rows) for (const row of rows) if (response || row?.type !== "gift") append(row);
      const queue = rows ? [] : [window.__INITIAL_STATE__, window.__NUXT__, window.__NEXT_DATA__];
      for (const node of rows ? [] : document.querySelectorAll("body,#main,#app,.container")) {
        if (node && node.__vue__) queue.push(node.__vue__);
      }
      const seen = new Set();
      for (let index = 0; index < queue.length && index < 800 && tracks.length < ${MAX_TRACKS}; index++) {
        const value = queue[index];
        // The verification form has no timeline; never inspect its entered value.
        if (value === checkCode) continue;
        if (!value || typeof value !== "object" || seen.has(value)) continue;
        seen.add(value);
        if (Array.isArray(value)) {
          for (const child of value) {
            append(child);
            if (child && typeof child === "object") queue.push(child);
          }
          continue;
        }
        append(value);
        for (const child of Object.values(value)) {
          if (child && typeof child === "object") queue.push(child);
        }
      }
      if (!rows && !tracks.length) {
        const selectors = [
          ".result-list li", ".result-list .item", ".result-list .row",
          ".trace-list li", ".timeline li", ".logistics li", "[class*=trace] li"
        ];
        for (const selector of selectors) {
          for (const row of document.querySelectorAll(selector)) {
            const timeNode = row.querySelector("time,.time,.date,[class*=time],[class*=date]");
            const detailNode = row.querySelector(".context,.desc,.text,.status,[class*=context],[class*=desc]");
            const timeText = clean(timeNode && timeNode.textContent);
            const detail = clean(detailNode && detailNode.textContent);
            if (timeText && detail) append({ time: timeText, context: detail });
          }
          if (tracks.length) break;
        }
      }
      try {
        if (vm && Array.isArray(vm.alllists) && vm.alllists.length && vm.alllists[0] !== checkCode) {
          const first = vm.alllists[0];
          const row = first && typeof first === "object" ? first : null;
          page.firstTimePresent = Boolean(row && text(row.time));
          page.firstFtimePresent = Boolean(row && text(row.ftime));
          page.firstContextPresent = Boolean(row && text(row.context));
          const selectedTime = row && timeKeys.map(key => text(row[key])).find(Boolean);
          const selectedDetail = row && detailKeys.map(key => text(row[key])).find(Boolean);
          page.firstRowOutcome = !row ? "not_object" : !selectedTime ? "missing_time"
            : !selectedDetail ? "missing_detail" : selectedTime === selectedDetail ? "same_text" : "not_extracted";
          if (page.firstRowOutcome === "not_extracted") {
            // Reference the existing extraction only; do not export an extra copy of the source row.
            page.firstRowTrackIndex = tracks.findIndex(track => track.timeText === selectedTime && track.detail === selectedDetail);
          }
        }
      } catch { /* row diagnostics must not change extraction success */ }
      return { tracks: tracks.slice(0, ${MAX_TRACKS}), page, ...(packet ? { kuaidi100: packet } : {}) };
    })();
  `;
}

/** Resume the observed blocking ad script without changing the page's browser origin. */
export function k100StartupRecoveryJavaScript(waybill: string, timeoutMs: number): string {
  return `return (() => {
    const url = new URL(location.href);
    const expected = ${JSON.stringify(waybill)};
    const stalled = () => {
      const scripts = document.querySelectorAll("script");
      const last = scripts.length ? new URL(scripts[scripts.length - 1].src, location.href) : null;
      return document.readyState === "loading" && document.querySelector("#main") &&
        typeof window.Vue !== "function" && typeof window.jQuery !== "function" &&
        last?.hostname === "a.baidinet.com" && last.pathname === "/common/hc/static/b/common/i/ubd/resource/di.js";
    };
    if (url.origin !== "https://m.kuaidi100.com" || url.pathname !== "/app/query/" ||
        url.searchParams.get("nu") !== expected || window.__pipiK100StartupRecovery || !stalled()) return false;
    window.__pipiK100StartupRecovery = "pending";
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ${Math.max(1, Math.floor(timeoutMs))});
    fetch(url.href, { signal: controller.signal, redirect: "error" }).then(response => {
      if (!response.ok) throw new Error("startup response failed");
      return response.text();
    }).then(html => {
      const tag = '<script type="text/javascript" src="//a.baidinet.com/common/hc/static/b/common/i/ubd/resource/di.js"></script>';
      if (controller.signal.aborted || location.href !== url.href || !stalled() || !html.includes(tag)) {
        window.__pipiK100StartupRecovery = "skipped";
        return;
      }
      document.open();
      document.write(html.replace(tag, ""));
      document.close();
      window.__pipiK100StartupRecovery = "applied";
    }).catch(() => { window.__pipiK100StartupRecovery = "failed"; })
      .finally(() => clearTimeout(timer));
    return true;
  })();`;
}

function phoneVerificationJavaScript(waybill: string, phoneTail: string): string {
  return `
    return (() => {
      const page = new URL(location.href);
      const expectedWaybill = ${JSON.stringify(waybill)};
      if (page.protocol !== "https:" || page.hostname !== "m.kuaidi100.com" ||
          page.pathname !== "/app/query/" || page.searchParams.getAll("nu").length !== 1 ||
          page.searchParams.get("nu") !== expectedWaybill) return;
      const main = document.querySelector("#main");
      const vm = main && main.__vue__;
      ${k100IdentityCheck}
      if (!vm || foreignQuery || vm.num !== expectedWaybill || !vm.checkCode || vm.checkCode.show !== true ||
          typeof vm.doCheckCode !== "function") return;
      vm.checkCode.value = ${JSON.stringify(phoneTail)};
      vm.doCheckCode();
      return {started: vm.loading === true};
    })();
  `;
}

function normalizeTime(value: unknown): string {
  const clean = String(value || "").trim().replace(/[./]/g, "-").replace("T", " ");
  return /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(clean) ? `${clean}:00` : clean;
}

export function webTimelineFromExtraction(
  value: unknown,
  input: Omit<WebTimelineInput, "deadlineAtMs" | "signal">,
  successAtMs: number,
): TimelinePackage | null {
  const root = object(value);
  const rows = Array.isArray(root.tracks) ? root.tracks.slice(0, MAX_TRACKS) : [];
  // The fixed page is queried for this waybill; retain the owner's carrier marker on its isolated K100 package.
  const provider = primaryH5Provider(input.courierCode);
  const kuaidi100Com = provider === TIMELINE_SLOT.JT_H5 ? ""
    : resolveCarrierQuery(input.courierCode)?.kuaidi100Code || "";
  const seen = new Set<string>();
  const tracks: TrackNode[] = [];
  for (const raw of rows) {
    const row = object(raw);
    const timeText = normalizeTime(row.timeText);
    const timeMs = parseProviderTime(timeText);
    const detail = String(row.detail || "").trim().replace(/\s+/g, " ").slice(0, 2_000);
    const jtLabel = provider === TIMELINE_SLOT.JT_H5 && Object.prototype.hasOwnProperty.call(row, "jtStatusLabel");
    const displayContext = provider === TIMELINE_SLOT.JT_H5 && typeof row.displayContext === "string"
      ? row.displayContext.trim().replace(/\s+/g, " ").slice(0, 2_000) : "";
    const key = `${timeText}\u0000${detail}`;
    if (timeMs == null || !detail || seen.has(key)) continue;
    seen.add(key);
    tracks.push({
      timeText,
      timeMs,
      detail,
      ...(displayContext ? { displayContext } : {}),
      statusCode: "",
      raw: jtLabel
        ? { _pipiStatusSource: "jt_h5", _pipiJtLabelElementPresent: true,
          jtStatusLabel: typeof row.jtStatusLabel === "string" ? row.jtStatusLabel.trim() : "" }
        : kuaidi100Com
        ? { _pipiStatusSource: "web", _pipiKuaidi100Com: kuaidi100Com }
        : { _pipiStatusSource: "web" },
    });
  }
  tracks.sort((left, right) => (right.timeMs || 0) - (left.timeMs || 0));
  const timed = usableTimedTracks(tracks);
  if (!timed.length) return null;
  const captured = object(root.kuaidi100);
  const code = typeof captured.state === "string" || typeof captured.state === "number"
    ? String(captured.state).trim() : "";
  const semantic = /^[0-9]{1,4}$/.test(code) ? semanticFromEventCode(code) : "UNKNOWN";
  const structuredK100 = provider === TIMELINE_SLOT.K100_H5 && Boolean(normalizeWaybill(input.waybill)) &&
    normalizeWaybill(captured.waybill as string) === normalizeWaybill(input.waybill) &&
    Boolean(kuaidi100Com) && captured.com === kuaidi100Com && semantic !== "UNKNOWN";
  const status = structuredK100 ? { semantic, eventAtMs: timed[0].timeMs } : packageSemantic("", tracks);
  return {
    provider,
    structuredStatus: structuredK100 || provider === TIMELINE_SLOT.JT_H5 && status.semantic !== "UNKNOWN" &&
      tracks.some(track => track.raw._pipiStatusSource === "jt_h5"),
    ...(structuredK100 ? { normalizedStatus: { version: 1 as const, scope: "SHIPMENT" as const,
      semantic, code, text: statusLabel(semantic), priority: 0, eventAtMs: timed[0].timeMs!, structured: true } } : {}),
    complete: timed.length >= 2,
    waybill: input.waybill,
    courierCode: input.courierCode,
    companyName: input.companyName,
    semantic: status.semantic,
    statusEventAtMs: status.eventAtMs,
    latestTimeText: timed[0].timeText,
    latestDetail: timed[0].detail,
    tracks,
    successAtMs,
  };
}

function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new OperationTimeoutError());
    const timer = setTimeout(done, ms);
    const abort = () => done(new OperationTimeoutError());
    function done(error?: Error) {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      error ? reject(error) : resolve();
    }
    signal?.addEventListener("abort", abort);
  });
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new OperationTimeoutError()), Math.max(1, ms));
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

export async function scrapeWebTimeline(
  input: WebTimelineInput,
  observe?: (diagnostics: WebTimelineDiagnostics) => void,
): Promise<TimelinePackage | null> {
  const startedAtMs = Date.now();
  const waybill = normalizeWaybill(input.waybill);
  if (!waybill) return null;
  const tails = webPhoneTails(input.phoneTail, input.phoneTails);
  const jt = primaryH5Provider(input.courierCode) === TIMELINE_SLOT.JT_H5;
  // This stage queries the actual waybill directly; Picker links do not own its target page.
  const routeUrl = primaryH5Route(waybill, input.courierCode);
  const routePresent = true;
  const routeTrusted = jt || trustedWebTimelineRoute(routeUrl);
  if (!routeTrusted) return null;
  let deadlineAtMs = startedAtMs + remainingTimeoutMs(
    input.deadlineAtMs,
    LOAD_TIMEOUT_MS,
    startedAtMs,
  );
  const controller = new WebViewController({ ephemeral: true });
  let requestStarted = false;
  let loadSettled = false;
  let loadCompleted = false;
  let attempts = 0;
  let failures = 0;
  let trackCount = 0;
  let mainPresent: boolean | undefined;
  let parsedScriptCount: number | undefined;
  let lastParsedScript: string | undefined;
  let vuePresent: boolean | undefined;
  let jqueryPresent: boolean | undefined;
  let phoneChallengeVisible: boolean | undefined;
  let locationNuMatches: boolean | undefined;
  let vmNumMatches: boolean | undefined;
  let lastQueriedNumMatches: boolean | undefined;
  let vmLoading: boolean | undefined;
  let carrierSelected: boolean | undefined;
  let carrierCandidateCount: number | undefined;
  let allListsCount: number | undefined;
  let listsCount: number | undefined;
  let queryErrorType: string | undefined;
  let rawExtractedCount: number | undefined;
  let firstTimePresent: boolean | undefined;
  let firstFtimePresent: boolean | undefined;
  let firstContextPresent: boolean | undefined;
  let firstRowOutcome: string | undefined;
  let startupRecovery: string | undefined;
  let startupRecoveryAttempted = false;
  let stalledSnapshots = 0;
  let readyState: string | undefined;
  let phoneVerificationAttempted = false;
  let phoneAttemptIndex = 0;
  let phoneAttemptStarted = false;
  let exitReason = "no_timed_tracks";
  const dispose = () => { try { controller.dispose(); } catch { /* best effort */ } };
  const abort = () => dispose();
  input.signal?.addEventListener("abort", abort);
  controller.shouldAllowRequest = async (request) => {
    if (input.signal?.aborted) return false;
    try {
      const url = new URL(request.url);
      if (url.protocol !== "https:") return false;
      return request.navigationType === "other" || !request.navigationType
        ? true
        : jt ? request.url === routeUrl : trustedWebTimelineRoute(request.url);
    } catch {
      return false;
    }
  };
  try {
    if (input.signal?.aborted) throw new OperationTimeoutError();
    if (jt) input.beforeQuery?.();
    else if (!claimKuaidi100Capture(waybill, input.beforeQuery, Date.now(), tails)) {
      exitReason = "cooldown";
      return null;
    }
    if (!jt && typeof controller.addUserScript === "function") {
      try {
        await waitForRefresh(controller.addUserScript({
          source: k100ResponseScript(waybill), injectionTime: "documentStart", forMainFrameOnly: true,
        }), Math.min(deadlineAtMs, Date.now() + EVALUATION_TIMEOUT_MS), input.signal);
      } catch {
        // The page's existing showList result is still usable when document-start capture is unavailable.
      }
      if (input.signal?.aborted || Date.now() >= deadlineAtMs) {
        releaseKuaidi100Capture(waybill, tails);
        throw new OperationTimeoutError();
      }
    }
    requestStarted = true;
    void controller.loadURL(routeUrl).then(
      (loaded) => { loadSettled = true; loadCompleted = loaded; },
      () => { loadSettled = true; },
    );
    while (attempts < MAX_ATTEMPTS && Date.now() < deadlineAtMs) {
      if (input.signal?.aborted) throw new OperationTimeoutError();
      if (loadSettled && !loadCompleted && startupRecovery !== "pending" && startupRecovery !== "applied") {
        exitReason = "load_failed";
        break;
      }
      try {
        attempts++;
        const raw = await withTimeout(
          controller.evaluateJavaScript<unknown>(jt ? jtH5JavaScript(waybill, tails) : extractionJavaScript(waybill, resolveCarrierQuery(input.courierCode)?.kuaidi100Code || "")),
          Math.min(EVALUATION_TIMEOUT_MS, deadlineAtMs - Date.now()),
        );
        const page = object(object(raw).page);
        mainPresent = typeof page.mainPresent === "boolean" ? page.mainPresent : undefined;
        parsedScriptCount = typeof page.parsedScriptCount === "number" && Number.isInteger(page.parsedScriptCount) &&
          page.parsedScriptCount >= 0 && page.parsedScriptCount <= 100 ? page.parsedScriptCount : undefined;
        lastParsedScript = SCRIPT_MARKERS.includes(String(page.lastParsedScript)) ? String(page.lastParsedScript) : undefined;
        vuePresent = typeof page.vuePresent === "boolean" ? page.vuePresent : undefined;
        jqueryPresent = typeof page.jqueryPresent === "boolean" ? page.jqueryPresent : undefined;
        if (["pending", "applied", "skipped", "failed"].includes(String(page.startupRecovery))) {
          startupRecovery = String(page.startupRecovery);
        }
        phoneChallengeVisible = typeof page.phoneChallengeVisible === "boolean" ? page.phoneChallengeVisible : undefined;
        if (jt && page.phoneVerificationAttempted === true) phoneVerificationAttempted = true;
        if (jt && (page.phoneFailure === "required" || page.phoneFailure === "rejected")) {
          exitReason = "phone_tail";
          throw new WebTimelinePhoneError();
        }
        locationNuMatches = typeof page.locationNuMatches === "boolean" ? page.locationNuMatches : undefined;
        vmNumMatches = typeof page.vmNumMatches === "boolean" ? page.vmNumMatches : undefined;
        lastQueriedNumMatches = typeof page.lastQueriedNumMatches === "boolean" ? page.lastQueriedNumMatches : undefined;
        vmLoading = typeof page.vmLoading === "boolean" ? page.vmLoading : undefined;
        carrierSelected = typeof page.carrierSelected === "boolean" ? page.carrierSelected : undefined;
        carrierCandidateCount = typeof page.carrierCandidateCount === "number" && Number.isInteger(page.carrierCandidateCount) &&
          page.carrierCandidateCount >= 0 && page.carrierCandidateCount <= 100 ? page.carrierCandidateCount : undefined;
        allListsCount = typeof page.allListsCount === "number" && Number.isInteger(page.allListsCount) &&
          page.allListsCount >= 0 && page.allListsCount <= 100 ? page.allListsCount : undefined;
        listsCount = typeof page.listsCount === "number" && Number.isInteger(page.listsCount) &&
          page.listsCount >= 0 && page.listsCount <= 100 ? page.listsCount : undefined;
        queryErrorType = ["", "empty", "network", "none"].includes(page.queryErrorType as string)
          ? page.queryErrorType as string : undefined;
        readyState = ["loading", "interactive", "complete", "unknown"].includes(String(page.readyState))
          ? String(page.readyState) : undefined;
        if (!jt && page.identityMismatch === true) {
          exitReason = "identity_mismatch";
          return null;
        }
        stalledSnapshots = !jt && readyState === "loading" && mainPresent &&
          lastParsedScript === "baidinet" && vuePresent === false && jqueryPresent === false && locationNuMatches
          ? stalledSnapshots + 1 : 0;
        if (stalledSnapshots >= 2 && !startupRecoveryAttempted && Date.now() < deadlineAtMs) {
          startupRecoveryAttempted = true;
          const started = await withTimeout(controller.evaluateJavaScript<boolean>(
            k100StartupRecoveryJavaScript(waybill, deadlineAtMs - Date.now())),
            Math.min(EVALUATION_TIMEOUT_MS, deadlineAtMs - Date.now()));
          if (started === true) startupRecovery = "pending";
        }
        const extractedRows = Array.isArray(object(raw).tracks) ? object(raw).tracks as unknown[] : [];
        rawExtractedCount = Math.min(MAX_TRACKS, extractedRows.length);
        firstTimePresent = typeof page.firstTimePresent === "boolean" ? page.firstTimePresent : undefined;
        firstFtimePresent = typeof page.firstFtimePresent === "boolean" ? page.firstFtimePresent : undefined;
        firstContextPresent = typeof page.firstContextPresent === "boolean" ? page.firstContextPresent : undefined;
        firstRowOutcome = ["not_object", "missing_time", "missing_detail", "same_text", "not_extracted", "invalid_time", "provider_error", "valid"].includes(page.firstRowOutcome as string) ? page.firstRowOutcome as string : undefined;
        const firstIndex = page.firstRowTrackIndex;
        if (firstRowOutcome === "not_extracted" && typeof firstIndex === "number" &&
            Number.isInteger(firstIndex) && firstIndex >= 0 && firstIndex < rawExtractedCount) {
          const first = object(extractedRows[firstIndex]);
          const detail = String(first.detail || "").trim().replace(/\s+/g, " ").slice(0, 2_000);
          firstRowOutcome = parseProviderTime(normalizeTime(String(first.timeText || ""))) == null ? "invalid_time"
            : isProviderErrorDetail(detail) ? "provider_error" : "valid";
        }
        const timeline = webTimelineFromExtraction(raw, { ...input, waybill }, startedAtMs);
        if (!jt && phoneChallengeVisible === true && Date.now() < deadlineAtMs) {
          if (!tails.length) {
            try { releaseKuaidi100Capture(waybill, tails); } catch { /* Best-effort cooldown rollback */ }
            exitReason = "phone_tail";
            throw new WebTimelinePhoneError();
          }
          let shouldSubmit = !phoneVerificationAttempted;
          // Only a later snapshot after an acknowledged query can prove a normal 408 rejection.
          if (phoneAttemptStarted && vmLoading === false && queryErrorType === "") {
            phoneAttemptStarted = false;
            if (phoneAttemptIndex >= tails.length) {
              exitReason = "phone_tail";
              throw new WebTimelinePhoneError();
            }
            shouldSubmit = true;
          }
          if (shouldSubmit) {
            // Claim before evaluation: an unacknowledged or timed-out submission is never retried.
            phoneVerificationAttempted = true;
            const submitted = await withTimeout(
              controller.evaluateJavaScript<unknown>(phoneVerificationJavaScript(waybill, tails[phoneAttemptIndex++])),
              Math.min(EVALUATION_TIMEOUT_MS, deadlineAtMs - Date.now()),
            );
            phoneAttemptStarted = object(submitted).started === true;
            if (phoneAttemptStarted) {
              deadlineAtMs = startedAtMs + remainingTimeoutMs(
                input.deadlineAtMs, K100_VERIFICATION_BUDGET_MS, startedAtMs,
              );
            }
          }
        } else if (timeline) {
          trackCount = timeline.tracks.length;
          exitReason = "timed_tracks";
          return timeline;
        }
      } catch (error) {
        if (error instanceof WebTimelinePhoneError) throw error;
        failures++;
      }
      const wait = Math.min(POLL_INTERVAL_MS, deadlineAtMs - Date.now());
      if (wait > 0) await pause(wait, input.signal);
    }
    exitReason = Date.now() >= deadlineAtMs ? "deadline_exhausted" : exitReason;
    return null;
  } finally {
    if (requestStarted) input.onQueryAttempted?.(true);
    input.signal?.removeEventListener("abort", abort);
    dispose();
    try {
      observe?.({
        routePresent,
        routeTrusted,
        loadSettled,
        loadCompleted,
        evaluationAttempts: attempts,
        evaluationFailures: failures,
        trackCount,
        mainPresent,
        parsedScriptCount,
        lastParsedScript,
        vuePresent,
        jqueryPresent,
        phoneChallengeVisible,
        locationNuMatches,
        vmNumMatches,
        lastQueriedNumMatches,
        vmLoading,
        carrierSelected,
        carrierCandidateCount,
        allListsCount,
        listsCount,
        queryErrorType,
        rawExtractedCount,
        firstTimePresent,
        firstFtimePresent,
        firstContextPresent,
        firstRowOutcome,
        startupRecovery,
        phoneVerificationAttempted,
        readyState,
        timedTrackCount: trackCount,
        exitReason,
        durationMs: Date.now() - startedAtMs,
      });
    } catch {
      /* aggregate diagnostics are best effort */
    }
  }
}

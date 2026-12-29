import { fetch, type AbortSignal } from "scripting";
import type { Shipment, TrackNode } from "../models";
import { writeDiagnostic } from "./logger";
import { JD_MOBILE_UA } from "./jd-express-enhancement";
import { cookieHeader, cookiesForURL, currentPlatformSession, platformSession } from "./platform-accounts";
import { jdLoginProof } from "./platform-wire";
import { jdShoppingOrder } from "./platform-parcel-merge";
import { sha256Hex } from "./scripting-data";
import { shipmentLifecycleKey } from "./shipment-lifecycle";
import { shipmentDetailComplete } from "./shipment-policy";
import { isAccountUpdateSummary, isJingDongOrderCompletionText, isNonEventDetail, parseListEventTime, parseProviderTime, shipmentPresentationStatus } from "./status";

const ENDPOINT = "https://api.m.jd.com/api?appid=order&functionId=orderTrackBusiness";
const ORIGIN = "https://o.m.jd.com";
const VERSION = "16.2.50";
const BUILD = "2612.08.02";
const REFUSAL = "pipi.jdOrderHistory.refusal";
const MINUTE = 60_000;
const cache = new Map<string, { at: number; tracks?: TrackNode[]; attemptedBase: string }>();

function events(tracks: readonly TrackNode[]) {
  return tracks.filter(row => row.detail.trim() && !isNonEventDetail(row.detail) && !isAccountUpdateSummary(row.detail) &&
    !isJingDongOrderCompletionText(row.detail, ""));
}

export function jdOrderScope(row: Shipment, tracks: readonly TrackNode[]): string {
  if (!jdShoppingOrder(row) || (events(tracks).length >= 2 && shipmentDetailComplete(row))) return "";
  return orderScope(row);
}

function orderScope(row: Shipment, order = row.identity.sourceId): string {
  return JSON.stringify([shipmentLifecycleKey(row), row.identity.sourceOwner, row.identity.phone, order]);
}

function latest(rows: readonly TrackNode[]): number {
  return rows.reduce((last, row) => Math.max(last, row.timeMs ?? 0), 0);
}

function latestMinute(rows: readonly TrackNode[]): number {
  return Math.floor(latest(rows) / MINUTE);
}

export function richerOrderTracks(local: readonly TrackNode[], history?: readonly TrackNode[]) {
  if (!history) return local;
  const usable = events(local);
  return history.length > usable.length && latestMinute(history) >= latestMinute(usable)
    ? history : local;
}

function chinaText(ms: number): string {
  return new Date(ms + 8 * 3_600_000).toISOString().slice(0, 19).replace("T", " ");
}

function eventTime(value: unknown, today: string): number | null {
  const raw = text(value);
  if (/^[1-9]\d{9}(\d{3})?$/.test(raw)) return Number(raw.padEnd(13, "0"));
  const parsed = parseListEventTime(raw);
  if (parsed !== null) return parsed;
  const local = /^(?:(?:(20\d\d)\s*[-/.年]\s*)?(\d{1,2})\s*[-/.月]\s*(\d{1,2})日?|(今天|昨天|前天))(?:\s*(\d{1,2}):(\d\d)(?::(\d\d))?)?$/.exec(raw);
  if (!local) return null;
  let day: string;
  if (local[4]) {
    const ago = ["今天", "昨天", "前天"].indexOf(local[4]);
    day = chinaText(parseProviderTime(today + " 00:00:00")! - ago * 86_400_000).slice(0, 10);
  } else {
    const monthDay = local[2].padStart(2, "0") + "-" + local[3].padStart(2, "0");
    const year = local[1] || Number(today.slice(0, 4)) - Number(monthDay > today.slice(5));
    day = year + "-" + monthDay;
  }
  return parseProviderTime(day + " " + (local[5] || "0").padStart(2, "0") + ":" +
    (local[6] || "00") + ":" + (local[7] || "00"));
}

type Json = Record<string, unknown>;
function text(value: unknown): string {
  return typeof value === "string" || typeof value === "number" ? String(value).trim() : "";
}

export function parseJdOrderMessages(payload: unknown, order: string, now: number): TrackNode[] {
  return orderTimeline(payload, order, now).tracks;
}

type Observation = { exitReason?: string; matchedOrderCount: number; candidateCount?: number };
type Timeline = { tracks: TrackNode[]; missing: boolean; observation?: Observation };

function eventText(item: Json): string {
  return text(item.message) || text(item.trackNodeState);
}

const PLACEHOLDER = /^(?:收货地址\s*[:：]|暂无物流(?:信息|动态)$)/;

function orderTimeline(payload: unknown, order: string, now: number, success = true): Timeline {
  // JD moves the message list between page sections. Reject a split shipment or a competing list.
  const lists: unknown[][] = [];
  let matched = false, emptyPackages = false, absent = false;
  function collect(value: unknown, depth: number, envelope: boolean): string {
    if (depth > 20) return "jd_depth_exceeded";
    if (value === null || typeof value !== "object") return envelope ? "jd_invalid_data" : "";
    if (Array.isArray(value)) {
      for (const entry of value) {
        if (envelope && Array.isArray(entry)) return "jd_invalid_data";
        const issue = collect(entry, depth + 1, envelope);
        if (issue) return issue;
      }
      return "";
    }
    const data = value as Json;
    if ("orderId" in data) {
      if (text(data.orderId) !== order) return "jd_order_conflict";
      matched = true;
    }
    if (envelope || "orderMessageList" in data) {
      const notice = responseNotice(data, depth === 0);
      if (notice === "jd_declared_absent") absent = true;
      else if (notice) return notice;
    }
    if ("packages" in data) {
      if (!Array.isArray(data.packages)) return "jd_invalid_data";
      if (data.packages.length > 1) return "jd_multiple_packages";
      if (!data.packages.length) emptyPackages = true;
    }
    if ("orderMessageList" in data) {
      if (!Array.isArray(data.orderMessageList)) return data.orderMessageList === null ? "jd_list_null" : "jd_list_invalid";
      if (lists.length) return "jd_multiple_lists";
      lists.push(data.orderMessageList);
    }
    for (const [key, child] of Object.entries(data)) {
      const wrapper = key === "packages" || envelope && key === "data" && child != null;
      const issue = collect(child, depth + 1, wrapper);
      if (issue) return issue;
    }
    return "";
  }
  const issue = collect(payload, 0, true);
  if (issue) return { tracks: [], missing: false, observation: { exitReason: issue, matchedOrderCount: 0 } };
  const messages = lists[0];
  const today = chinaText(now).slice(0, 10);
  const tracks = new Map<string, TrackNode>();
  let hasEventText = false;
  for (const message of success && messages ? messages : []) {
    if (!message || typeof message !== "object") continue;
    const item = message as Json;
    const detail = eventText(item);
    if (!detail || PLACEHOLDER.test(detail) || isNonEventDetail(detail) || isAccountUpdateSummary(detail)) continue;
    hasEventText = true;
    const ms = eventTime(item.crateTime, today);
    if (!ms || ms < 0) continue;
    const timeText = chinaText(ms);
    tracks.set(timeText + detail, { timeText, timeMs: Math.floor(ms / 1000) * 1000, detail, statusCode: "", raw: {} });
  }
  const body = payload as Json | null;
  const observation: Observation = { matchedOrderCount: matched ? 1 : 0, candidateCount: messages?.length };
  if (!tracks.size) {
    if (absent) observation.exitReason = "jd_declared_absent";
    else if (messages) observation.exitReason = !messages.length ? "jd_list_empty"
      : hasEventText ? "jd_untimed_messages" : "jd_no_event_text";
    else if (emptyPackages) observation.exitReason = "jd_packages_empty";
    else observation.exitReason = body?.data === null ? "jd_data_null" : "jd_list_absent";
  }
  return { tracks: [...tracks.values()].sort((a, b) => b.timeMs! - a.timeMs!),
    missing: !tracks.size && explicitlyMissing(absent, messages, success), observation };
}

// Only response wrappers carry business errors. A message inside a track is event text.
function responseNotice(part: Json, root: boolean): string {
  if (!root && "code" in part && text(part.code) !== "0") return "jd_negative_result";
  for (const key of ["errorCode", "errCode", "error"]) {
    const value = part[key];
    if (value == null || value === false || value === "" || text(value) === "0") continue;
    return text(value).includes("登录") ? "jd_login_required" : "jd_negative_result";
  }
  let absent = false;
  for (const field of ["msg", "message", "errorMsg", "errorMessage", "errMsg"]) {
    if (part[field] == null) continue;
    const value = text(part[field]);
    if (!value && typeof part[field] !== "string") return "jd_invalid_data";
    if (/^(?:该?订单不存在|未查询到该订单|暂无物流信息|暂无物流动态)$/.test(value)) absent = true;
    else if (value && !/^(?:success|ok|成功|操作成功|查询成功)$/i.test(value)) {
      return value.includes("登录") ? "jd_login_required" : "jd_reply_notice";
    }
  }
  if ("success" in part && part.success !== true && text(part.success).toLowerCase() !== "true" && !absent) {
    return "jd_negative_result";
  }
  return absent ? "jd_declared_absent" : "";
}

function explicitlyMissing(absent: boolean, messages: unknown[] | undefined, success: boolean): boolean {
  // A verified single-order request can succeed without a list or an order echo.
  if (!messages?.length) return absent || success;
  return success && messages.every(item =>
    item && typeof item === "object" && PLACEHOLDER.test(eventText(item as Json)));
}

function form(orderId: string, t: number): string {
  const body = { externalLoginType: "1", bizType: "2", appType: "3", platform: 3, tenantCode: "jgm",
    bizModelCode: "2", bizModeClientType: "M", appVersion: VERSION, businessVersion: BUILD, orderId,
    virtual3cChildOrderId: "", trackExtendMap: {}, packageCode: "", bigTrack: "1", isDegradeToZh: "",
    showMap: "0", firstPackage: "", shareData: "", fromPage: "" };
  const fields = { body: JSON.stringify(body), t, client: "mSite", clientVersion: VERSION, build: "30636",
    loginType: 2, isBackground: "N", lang: "zh_CN", networkType: "unknown", uemps: "0-0-999",
    xAPIClientLanguage: "zh_CN", xAPIRegion: "CN", xAPITz: "Asia/Shanghai", xAPIClientMode: "0",
    xAPICurrency: "CNY", xAPIDevice: "1", xAPILockdownMode: "0", xAPINeoType: "999", xAPIOSName: "iphone",
    xAPITaroBizVersion: BUILD, xAPIUserTags: "0", area: "0_0_0_0" };
  return Object.entries(fields).map(([key, value]) => key + "=" + encodeURIComponent(String(value))).join("&");
}

function orderSession() {
  const account = platformSession("jingdong");
  if (account?.credentials.kind !== "web") return;
  const cookies = cookiesForURL(account.credentials.cookies, ENDPOINT);
  const proof = jdLoginProof(cookies, ENDPOINT);
  if (!proof?.id || sha256Hex("jingdong:" + proof.id) !== account.ownerKey) return;
  return { generation: account.generation, cookies };
}

type OrderReply = Timeline & { reason: string; httpStatus?: number; code: string };

async function queryOrder(session: NonNullable<ReturnType<typeof orderSession>>, order: string,
  signal: AbortSignal, active: () => boolean, timeout: number): Promise<OrderReply> {
  const { generation, cookies } = session;
  const now = Date.now();
  let httpStatus: number | undefined;
  let code = "";
  const failed = (reason: string): OrderReply => ({ tracks: [], missing: false, reason, httpStatus, code });
  const blocked = Storage.get<{ generation: string; at: number }>(REFUSAL);
  if (blocked?.generation === generation && now >= blocked.at && now - blocked.at < 10 * MINUTE) {
    return failed("jd_cooldown");
  }
  let response, raw: string;
  try {
    response = await fetch(ENDPOINT, {
      method: "POST", timeout, signal, handleRedirect: async () => null,
      headers: { "User-Agent": JD_MOBILE_UA, Origin: ORIGIN, Referer: ORIGIN + "/",
        "Content-Type": "application/x-www-form-urlencoded", Cookie: cookieHeader(cookies) },
      body: form(order, now),
    });
    httpStatus = response.status;
    raw = await response.text();
  } catch {
    return failed("jd_transport_failed");
  }
  if (!active()) return failed("jd_session_changed");
  if (raw.length > 1024 * 1024) return failed("jd_invalid_response");
  let payload: Json | null;
  try { payload = JSON.parse(raw); } catch { payload = null; }
  code = text(payload?.code);
  const at = Date.now();
  // A gateway can replace the JD reply with an empty or HTML error page.
  if ((response.status >= 300 && response.status < 400) || [401, 403, 429].includes(response.status) ||
      /^(3|302|60\d)$/.test(code) || (!payload && (response.status < 500 || response.status >= 600))) {
    Storage.set(REFUSAL, { generation, at });
    return failed(payload ? "jd_refused" : "jd_invalid_response");
  }
  if (!response.ok || !/^\d{1,8}$/.test(code)) return failed("jd_request_failed");
  return { ...orderTimeline(payload, order, at, code === "0"), reason: code === "0" ? "" : "jd_request_failed",
    httpStatus, code };
}

// A route choice expires independently of the richer history used for display. Never let a
// preflight suppress a detail refresh, or retain message text for a navigation-only read.
type Verdict = { at: number; count: number };
type RouteRead = { key: string; cached?: Verdict };
const routes = new Map<string, RouteRead>();

function fresh(read?: RouteRead): Verdict | undefined {
  const verdict = read?.cached;
  if (!verdict) return;
  const age = Date.now() - verdict.at;
  return age >= 0 && age < 2 * MINUTE ? verdict : undefined;
}

function beginRoute(key: string): RouteRead {
  const read = { key, cached: fresh(routes.get(key)) };
  routes.delete(key);
  routes.set(key, read);
  if (routes.size > 64) routes.delete(routes.keys().next().value!);
  return read;
}

function finishRoute(read: RouteRead, reply: OrderReply): Verdict | undefined {
  // Compare request identity, including when two requests start in the same millisecond.
  const current = routes.get(read.key);
  if (current !== read) return fresh(current);
  if (!reply.missing && !reply.tracks.length) return;
  read.cached = { at: Date.now(), count: reply.tracks.length };
  return read.cached;
}

export async function checkJdOrderRoute(row: Shipment, order: string, signal: AbortSignal,
  current: () => boolean) {
  if (signal.aborted || !current()) return;
  const session = orderSession();
  if (!session) return { result: "jd_login_missing", attempted: 0, selected: true };
  const { generation } = session;
  const key = JSON.stringify([generation, orderScope(row, order)]);
  const active = () => !signal.aborted && !!currentPlatformSession("jingdong", generation) && current();
  const hit = fresh(routes.get(key));
  if (hit) {
    return { result: "cached", attempted: 0, selected: hit.count > 0, returnedTrackCount: hit.count };
  }
  const read = beginRoute(key);
  const reply = await queryOrder(session, order, signal, active, 3);
  if (!active()) return;
  const verdict = finishRoute(read, reply);
  const missing = verdict?.count === 0;
  return { result: missing ? "jd_order_missing" : reply.reason ||
      (verdict ? "jd_order_page" : "jd_no_usable_messages"),
    selected: !missing, attempted: reply.reason === "jd_cooldown" ? 0 : 1,
    ...reply.observation, returnedTrackCount: reply.tracks.length, httpStatus: reply.httpStatus,
    upstreamCode: /^\d{1,8}$/.test(reply.code) ? Number(reply.code) : undefined };
}

type OrderSupplement = (active: () => boolean) => Promise<TrackNode[] | undefined>;
const pendingHistory = new Map<string, { signal: AbortSignal; result: Promise<TrackNode[] | undefined> }>();

export async function refreshJdOrderHistory(row: Shipment, base: readonly TrackNode[], forced: boolean,
  signal: AbortSignal, current: () => boolean, supplement?: OrderSupplement): Promise<TrackNode[] | undefined> {
  const scope = jdOrderScope(row, base);
  if (!scope || signal.aborted || !current()) return;
  const session = orderSession();
  const key = JSON.stringify([session?.generation, scope]);
  const pending = pendingHistory.get(key);
  if (pending && !pending.signal.aborted) {
    const result = await pending.result;
    return !signal.aborted && current() ? result : undefined;
  }
  const result = readHistory(row, base, forced, signal, current, session, key, supplement);
  pendingHistory.set(key, { signal, result });
  try { return await result; }
  finally { if (pendingHistory.get(key)?.result === result) pendingHistory.delete(key); }
}

async function readHistory(row: Shipment, base: readonly TrackNode[], forced: boolean, signal: AbortSignal,
  current: () => boolean, session: ReturnType<typeof orderSession>, key: string, supplement?: OrderSupplement) {
  const usable = events(base);
  let reply: OrderReply | undefined;
  let manual = false;
  function report(result: string, attempted: boolean, displayed = usable.length, returned = 0) {
    const failure = result === "unavailable" || result.startsWith("jd_") && result !== "jd_cooldown";
    writeDiagnostic(failure ? "platform.parcel_detail.unavailable" : "platform.parcel_detail.completed", {
      sourceProvider: "jingdong", stage: "jd_order_history", result, attempted: attempted ? 1 : 0,
      ...(manual ? { requestProvider: "v5_query" } : reply?.observation), httpStatus: reply?.httpStatus,
      upstreamCode: reply && /^\d{1,8}$/.test(reply.code) ? Number(reply.code) : undefined,
      effectiveTrackCount: usable.length, returnedTrackCount: returned, displayedTrackCount: displayed,
      selected: result === "succeeded", trigger: forced ? "detail_pull" : "detail_open",
    }, failure ? "warning" : "info");
  }
  if (!session && !supplement) {
    report("jd_login_missing", false);
    return;
  }
  const generation = session?.generation;
  const active = () => !signal.aborted && current() &&
    (generation ? !!currentPlatformSession("jingdong", generation) : !orderSession());
  const hit = cache.get(key);
  const best = hit?.tracks && richerOrderTracks(base, hit.tracks) === hit.tracks ? hit.tracks : undefined;
  // Reopening the same incomplete multi-event timeline must not keep querying
  // an empty or weaker response. Preserve the immediate retry for a lone summary.
  const attemptedBase = usable.length < 2 ? "" : usable.length + ":" + latest(usable);
  const now = Date.now();
  const ttl = forced ? 1 : shipmentPresentationStatus(row).semantic === "COMPLETED" ? 15 : 2;
  if (hit && now >= hit.at && now - hit.at < ttl * MINUTE &&
      (best || (attemptedBase && hit.attemptedBase === attemptedBase))) {
    report("cached", false, best?.length);
    return best;
  }
  if (session) {
    const read = beginRoute(key);
    reply = await queryOrder(session, row.identity.sourceId, signal, active, 8);
    if (!active()) return;
    finishRoute(read, reply);
  }
  const finish = (result: string, returned: TrackNode[] = []) => {
    const selected = result === "succeeded" ? returned : undefined;
    const tracks = selected ?? best;
    if (selected || attemptedBase) {
      cache.delete(key);
      cache.set(key, { at: Date.now(), tracks, attemptedBase });
      if (cache.size > 64) cache.delete(cache.keys().next().value!);
    }
    report(result, true, tracks?.length, returned.length);
    return tracks;
  };
  const better = (tracks: TrackNode[]) => richerOrderTracks(base, tracks) === tracks &&
    (!best || tracks.length >= best.length && latestMinute(tracks) >= latestMinute(best));
  if (reply && better(reply.tracks)) return finish("succeeded", reply.tracks);
  if (supplement && active()) {
    if (reply) report(reply.reason || "rejected", reply.reason !== "jd_cooldown", best?.length, reply.tracks.length);
    reply = undefined;
    manual = true;
    let tracks: TrackNode[] | undefined;
    try { tracks = await supplement(active); }
    catch { return active() ? finish("unavailable") : undefined; }
    if (!active()) return;
    return tracks?.length ? finish(better(tracks) ? "succeeded" : "rejected", tracks) : finish("empty");
  }
  if (!reply || reply.reason === "jd_cooldown") {
    report(reply?.reason || "jd_login_missing", false, best?.length);
    return best;
  }
  return reply.tracks.length ? finish("rejected", reply.tracks) : finish(reply.reason || "jd_no_usable_messages");
}

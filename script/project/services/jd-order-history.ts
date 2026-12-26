import { fetch, type AbortSignal } from "scripting";
import type { Shipment, TrackNode } from "../models";
import { writeDiagnostic } from "./logger";
import { JD_MOBILE_UA } from "./jd-express-enhancement";
import { cookieHeader, cookiesForURL, currentPlatformSession, platformSession } from "./platform-accounts";
import { jdLoginProof } from "./platform-wire";
import { SCRIPT_BINDING_SOURCE } from "./script-source";
import { sha256Hex } from "./scripting-data";
import { shipmentLifecycleKey } from "./shipment-lifecycle";
import { shipmentDetailComplete, unprojectedAccountOrder } from "./shipment-policy";
import { isAccountUpdateSummary, isNonEventDetail, parseListEventTime, parseProviderTime, shipmentPresentationStatus } from "./status";

const ENDPOINT = "https://api.m.jd.com/api?appid=order&functionId=orderTrackBusiness";
const ORIGIN = "https://o.m.jd.com";
const VERSION = "16.2.50";
const BUILD = "2612.08.02";
const REFUSAL = "pipi.jdOrderHistory.refusal";
const MINUTE = 60_000;
const cache = new Map<string, { at: number; tracks?: TrackNode[]; attemptedBase: string }>();

function events(tracks: readonly TrackNode[]) {
  return tracks.filter(row => row.detail.trim() && !isNonEventDetail(row.detail) && !isAccountUpdateSummary(row.detail));
}

export function jdOrderScope(row: Shipment, tracks: readonly TrackNode[]): string {
  const id = row.identity;
  if (id.bindingSource !== SCRIPT_BINDING_SOURCE || id.manuallyAdded || id.sender ||
      id.sourceProvider?.toLowerCase() !== "jingdong" || !unprojectedAccountOrder(row) ||
      !/^\d{8,32}$/.test(id.sourceId) || (id.orderId && id.sourceId !== id.orderId) ||
      shipmentPresentationStatus(row).semantic === "CANCELLED" ||
      (events(tracks).length >= 2 && shipmentDetailComplete(row))) return "";
  return JSON.stringify([shipmentLifecycleKey(row), id.sourceOwner, id.sourceId]);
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
  const raw = String(value ?? "").trim();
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
  // JD moves the message list between page sections. Reject a split shipment or a competing list.
  const lists: unknown[][] = [];
  function collect(value: unknown, depth: number): boolean {
    if (depth > 20) return false;
    if (value === null || typeof value !== "object") return true;
    const data = value as Json;
    if (("orderId" in data && String(data.orderId) !== order) ||
        (Array.isArray(data.packages) && data.packages.length > 1)) return false;
    if (Array.isArray(data.orderMessageList)) lists.push(data.orderMessageList);
    return lists.length <= 1 && Object.values(data).every(child => collect(child, depth + 1));
  }
  if (!collect(payload, 0) || lists.length !== 1) return [];
  const today = chinaText(now).slice(0, 10);
  const tracks = new Map<string, TrackNode>();
  for (const message of lists[0]) {
    if (!message || typeof message !== "object") continue;
    const item = message as Json;
    const detail = text(item.message) || text(item.trackNodeState);
    if (!detail || /^收货地址\s*[:：]/.test(detail) || isNonEventDetail(detail) || isAccountUpdateSummary(detail)) continue;
    const ms = eventTime(item.crateTime, today);
    if (!ms || ms < 0) continue;
    const timeText = chinaText(ms);
    tracks.set(timeText + detail, { timeText, timeMs: Math.floor(ms / 1000) * 1000, detail, statusCode: "", raw: {} });
  }
  return [...tracks.values()].sort((a, b) => b.timeMs! - a.timeMs!);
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

export async function refreshJdOrderHistory(row: Shipment, base: readonly TrackNode[], forced: boolean,
  signal: AbortSignal, current: () => boolean): Promise<TrackNode[] | undefined> {
  const scope = jdOrderScope(row, base);
  if (!scope || signal.aborted || !current()) return;
  const usable = events(base);
  let httpStatus: number | undefined;
  let code = "";
  function report(result: string, attempted: boolean, displayed = usable.length, returned = 0) {
    const failure = result.startsWith("jd_") && result !== "jd_cooldown";
    writeDiagnostic(failure ? "platform.parcel_detail.unavailable" : "platform.parcel_detail.completed", {
      sourceProvider: "jingdong", stage: "jd_order_history", result, attempted: attempted ? 1 : 0,
      httpStatus, upstreamCode: /^\d{1,8}$/.test(code) ? Number(code) : undefined,
      effectiveTrackCount: usable.length, returnedTrackCount: returned, displayedTrackCount: displayed,
      selected: result === "succeeded", trigger: forced ? "detail_pull" : "detail_open",
    }, failure ? "warning" : "info");
  }
  const account = platformSession("jingdong");
  if (account?.credentials.kind !== "web") {
    report("jd_login_missing", false);
    return;
  }
  const cookies = cookiesForURL(account.credentials.cookies, ENDPOINT);
  const proof = jdLoginProof(cookies, ENDPOINT);
  if (!proof?.id || sha256Hex("jingdong:" + proof.id) !== account.ownerKey) {
    report("jd_login_missing", false);
    return;
  }
  const generation = account.generation;
  const active = () => !signal.aborted && currentPlatformSession("jingdong", generation) && current();
  const key = JSON.stringify([generation, scope]);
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
  const blocked = Storage.get<{ generation: string; at: number }>(REFUSAL);
  if (blocked?.generation === generation && now >= blocked.at && now - blocked.at < 10 * MINUTE) {
    report("jd_cooldown", false, best?.length);
    return best;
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
  let response, raw: string;
  try {
    response = await fetch(ENDPOINT, {
      method: "POST", timeout: 8, signal, handleRedirect: async () => null,
      headers: { "User-Agent": JD_MOBILE_UA, Origin: ORIGIN, Referer: ORIGIN + "/",
        "Content-Type": "application/x-www-form-urlencoded", Cookie: cookieHeader(cookies) },
      body: form(row.identity.sourceId, now),
    });
    httpStatus = response.status;
    raw = await response.text();
  } catch {
    if (!active()) return;
    return finish("jd_transport_failed");
  }
  if (!active()) return;
  if (raw.length > 1024 * 1024) return finish("jd_invalid_response");
  let payload: Json | null;
  try { payload = JSON.parse(raw); } catch { payload = null; }
  code = String(payload?.code ?? "").trim();
  const at = Date.now();
  // A gateway can replace the JD reply with an empty or HTML error page.
  if ((response.status >= 300 && response.status < 400) || [401, 403, 429].includes(response.status) ||
      /^(3|302|60\d)$/.test(code) || (!payload && (response.status < 500 || response.status >= 600))) {
    Storage.set(REFUSAL, { generation, at });
    return finish(payload ? "jd_refused" : "jd_invalid_response");
  }
  if (!response.ok || code !== "0") return finish("jd_request_failed");
  const tracks = parseJdOrderMessages(payload, row.identity.sourceId, at);
  if (!tracks.length) return finish("jd_no_usable_messages");
  if (richerOrderTracks(base, tracks) !== tracks || best &&
      (tracks.length < best.length || latestMinute(tracks) < latestMinute(best))) return finish("rejected", tracks);
  return finish("succeeded", tracks);
}

import { fetch, type AbortSignal } from "scripting";
import type { Shipment, TrackNode } from "../models";
import { JD_MOBILE_UA } from "./jd-express-enhancement";
import { cookieHeader, cookiesForURL, currentPlatformSession, platformSession } from "./platform-accounts";
import { jdLoginProof } from "./platform-wire";
import { SCRIPT_BINDING_SOURCE } from "./script-source";
import { sha256Hex } from "./scripting-data";
import { shipmentLifecycleKey } from "./shipment-lifecycle";
import { unprojectedAccountOrder } from "./shipment-policy";
import { isAccountUpdateSummary, isNonEventDetail, parseListEventTime, parseProviderTime, shipmentPresentationStatus } from "./status";

const ENDPOINT = "https://api.m.jd.com/api?appid=order&functionId=orderTrackBusiness";
const ORIGIN = "https://o.m.jd.com";
const VERSION = "16.2.50";
const BUILD = "2612.08.02";
const REFUSAL = "pipi.jdOrderHistory.refusal";
const MINUTE = 60_000;
const cache = new Map<string, { at: number; tracks: TrackNode[] }>();

function events(tracks: readonly TrackNode[]) {
  return tracks.filter(row => row.detail.trim() && !isNonEventDetail(row.detail) && !isAccountUpdateSummary(row.detail));
}

export function jdOrderScope(row: Shipment, tracks: readonly TrackNode[]): string {
  const id = row.identity;
  if (id.bindingSource !== SCRIPT_BINDING_SOURCE || id.manuallyAdded || id.sender ||
      id.sourceProvider?.toLowerCase() !== "jingdong" || !unprojectedAccountOrder(row) ||
      !/^\d{8,32}$/.test(id.sourceId) || (id.orderId && id.sourceId !== id.orderId) ||
      shipmentPresentationStatus(row).semantic === "CANCELLED" || events(tracks).length > 1) return "";
  return JSON.stringify([shipmentLifecycleKey(row), id.sourceOwner, id.sourceId]);
}

function latestMinute(rows: readonly TrackNode[]): number {
  return Math.floor(rows.reduce((last, row) => Math.max(last, row.timeMs ?? 0), 0) / MINUTE);
}

export function richerOrderTracks(local: readonly TrackNode[], history?: readonly TrackNode[]) {
  if (!history) return local;
  const usable = events(local);
  return usable.length < 2 && history.length > usable.length && latestMinute(history) >= latestMinute(usable)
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
  const account = platformSession("jingdong");
  if (account?.credentials.kind !== "web") return;
  const cookies = cookiesForURL(account.credentials.cookies, ENDPOINT);
  const proof = jdLoginProof(cookies, ENDPOINT);
  if (!proof?.id || sha256Hex("jingdong:" + proof.id) !== account.ownerKey) return;
  const generation = account.generation;
  const active = () => !signal.aborted && currentPlatformSession("jingdong", generation) && current();
  const key = JSON.stringify([generation, scope]);
  const hit = cache.get(key);
  const best = hit && richerOrderTracks(base, hit.tracks) === hit.tracks ? hit : undefined;
  const now = Date.now();
  const ttl = forced ? 1 : shipmentPresentationStatus(row).semantic === "COMPLETED" ? 15 : 2;
  if (best && now >= best.at && now - best.at < ttl * MINUTE) return best.tracks;
  const blocked = Storage.get<{ generation: string; at: number }>(REFUSAL);
  if (blocked?.generation === generation && now >= blocked.at && now - blocked.at < 10 * MINUTE) return best?.tracks;
  const response = await fetch(ENDPOINT, {
    method: "POST", timeout: 8, signal, handleRedirect: async () => null,
    headers: { "User-Agent": JD_MOBILE_UA, Origin: ORIGIN, Referer: ORIGIN + "/",
      "Content-Type": "application/x-www-form-urlencoded", Cookie: cookieHeader(cookies) },
    body: form(row.identity.sourceId, now),
  });
  const raw = await response.text();
  if (!active()) return;
  if (raw.length > 1024 * 1024) return best?.tracks;
  let payload: Json | null;
  try { payload = JSON.parse(raw); } catch { payload = null; }
  const code = String(payload?.code ?? "");
  const at = Date.now();
  if (!payload || (response.status >= 300 && response.status < 400) ||
      [401, 403, 429].includes(response.status) || /^(3|302|60\d)$/.test(code)) {
    Storage.set(REFUSAL, { generation, at });
    return best?.tracks;
  }
  if (!response.ok || code !== "0") return best?.tracks;
  const tracks = parseJdOrderMessages(payload, row.identity.sourceId, at);
  if (richerOrderTracks(base, tracks) !== tracks || best &&
      (tracks.length < best.tracks.length || latestMinute(tracks) < latestMinute(best.tracks))) return best?.tracks;
  cache.delete(key);
  cache.set(key, { at, tracks });
  if (cache.size > 64) cache.delete(cache.keys().next().value!);
  return tracks;
}

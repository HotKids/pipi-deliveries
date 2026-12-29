import { fetch, type AbortSignal } from "scripting";
import { observeOfficialPage } from "./official-page-diagnostics";
import {
  platformSession, expirePlatformLogin, cookieHeader, cookiesForURL, cookieValue, currentPlatformSession,
  needsPddNickname, onPlatformAccountsChanged, providerCookies, replacePlatformCookies, savePddNickname, trustedPlatformPage,
  type IdentityPlatform, type PlatformCookie, type PlatformSession, type WebPlatform,
} from "./platform-accounts";
import { sha256Hex, utf8Data } from "./scripting-data";
import { asPlainObject, cleanScalarText, isPlainObject, type JsonObject } from "./value-guards";
import { OperationTimeoutError, waitForRefresh } from "./deadline";
import { beginDiagnosticOperation, diagnosticErrorDetails, type DiagnosticDetails } from "./logger";

export const IDENTITY_WEB_URL = {
  cainiao: "https://pages-fast.m.taobao.com/wow/z/uniapp/1011717/last-mile-fe/end-collect-platform/identity-code",
  pinduoduo: "https://m.pinduoduo.net/mdkd/identificationCode",
} as const;
export const IDENTITY_APP_URL = {
  cainiao: "taobao://m.taobao.com/tbopen/index.html?h5Url=" + encodeURIComponent(IDENTITY_WEB_URL.cainiao),
  pinduoduo: "pinduoduo://com.xunmeng.pinduoduo/mdkd/package?tab=ID_CODE&entry_source=11",
} as const;
const CAINIAO_OUTBOUND_PAGE = "https://page.cainiao.com/cn-app-web/identity-code/index.html";
export const CAINIAO_OUTBOUND_WEB_URL = CAINIAO_OUTBOUND_PAGE + "#/?bizEntry=TAOBAO_GUOGUO";
export const CAINIAO_OUTBOUND_APP_URL = "guoguo://go/station_code";

export async function stationIdentityDestination(
  platform: IdentityPlatform, openApp: (url: string) => Promise<boolean>,
): Promise<"local" | "app" | "login"> {
  const finish = beginDiagnosticOperation("platform.identity", { sourceProvider: platform, stage: "station_identity_entry" });
  let route: "local" | "app" | "login" = "login";
  try {
    if (platformSession(platform)) route = "local";
    else if (await openApp(IDENTITY_APP_URL[platform]).catch(() => false)) route = "app";
    else if (platformSession(platform)) route = "local";
  } catch (error) {
    finish("failed", {}, "warning");
    throw error;
  }
  finish(route);
  return route;
}

export const CAINIAO_RECIPIENT_LIST = "mtop.cainiao.lpc.packageservice.queryPdsPackageDataList";
export const CAINIAO_STATION_PACKAGES = "mtop.cainiao.pickup.search.queryMultiStationPackages";
export const CAINIAO_PICKUP_USER = "mtop.com.cainiao.pickup.user.get";
const CAINIAO_COUNT = "mtop.cainiao.lpc.packageservice.user.package.count.query";
export const TAOBAO_BOUGHT_LIST = "mtop.order.queryBoughtList";
export const TAOBAO_LOGISTICS_DETAIL = "mtop.taobao.order.query.detailv2";
const TAOBAO_ORDER_QUERY = {
  ttid: "201200@taobao_h5_9.18.0", isSec: "0", ecode: "1", AntiFlood: "true",
  AntiCreep: "true", H5Request: "true", needLogin: "true", LoginRequest: "true",
} as const;
const TAOBAO_PROFILE = "mtop.taobao.reborn.mclaren.h5";
const TAOBAO_PROFILE_PAGE = "https://main.m.taobao.com/mytaobao/index.html";
const TAOBAO_IDENTITY_API = "mtop.cainiao.pickup.identity.getIdentityMessage";
const CAINIAO_OUTBOUND_CODE = "mtop.cainiao.nbpickup.identitycode.get";
const TAOBAO_H5_PAGE = "https://h5.m.taobao.com/";
const CAINIAO_SENDER_LIST = "mtop.cainiao.tdtradeplatform.order.queryUncompletedOrder";
const CAINIAO_SENT_LIST = "mtop.cainiao.tdtradeplatform.order.queryCompletedOrder";
const CAINIAO_SENDER_DETAIL = "mtop.cainiao.tdtradeplatform.order.queryOrderDetail";
const CAINIAO_SENDER_PAGE = "https://page.cainiao.com/mcn/fulfill_new/index.html?from=tbcn";
// Public channel identifier shipped by the sender-history page.
const CAINIAO_SENDER_CHANNEL = "881ce457-c0ce-45df-bb2d-6078a781c613";
export const CAINIAO_LIST_PARAMETERS = {
  pageSize: 50,
  currentPage: 1,
  needTemporality: false,
  needDynInfo: "{'needFindTemporality':true,'needAppointment':true}",
};

const MTOP = "https://h5api.m.taobao.com";
const MTOP_APP_KEY = "12574478";
const PDD = "https://api.pinduoduo.com";
export const PDD_MOBILE = "https://mobile.yangkeduo.com";
const PDD_BINDING_PATH = "/api/apoc/binding/mobile/dsd/fast/bind/c/mobile/pre/check";
const PDD_STATION_PAGE = "https://m.pinduoduo.net/mdkd/package?pr_page_from=scheme";
const PDD_PROFILE_PAGE = "https://mobile.yangkeduo.com/personal.html";
const PDD_PROFILE_URL = "https://mobile.yangkeduo.com/proxy/api/api/apollo/user/me/simplify";
const PDD_LOGIN_ALIASES = ["https://mobile.pinduoduo.com/", "https://m.pinduoduo.com/"];
const PDD_SESSION_NAMES = ["PDDAccessToken", "pdd_user_id", "pdd_user_uin", "api_uid", "pdduid"];
const MOBILE_WEB_USER_AGENT = "Mozilla/5.0 (Linux; Android 15; Mobile) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";
const pddVerifyUntil = new Map<string, number>();
const pddProfileReads = new Set<string>();

export const TAOBAO_VERIFICATION_FALLBACK_URL = "https://main.m.taobao.com/olist/index.html";

/** Accepts only HTTPS Taobao/Tmall URLs without credentials; falls back to official orders page. */
export function trustedTaobaoVerifyUrl(raw: unknown): string {
  if (typeof raw !== "string") return TAOBAO_VERIFICATION_FALLBACK_URL;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    return TAOBAO_VERIFICATION_FALLBACK_URL;
  }
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    const trusted = host === "taobao.com" || host.endsWith(".taobao.com") ||
      host === "tmall.com" || host.endsWith(".tmall.com");
    if (parsed.protocol !== "https:" || parsed.port || parsed.username || parsed.password || !trusted) {
      return TAOBAO_VERIFICATION_FALLBACK_URL;
    }
    return parsed.href;
  } catch {
    return TAOBAO_VERIFICATION_FALLBACK_URL;
  }
}

export class PlatformWireError extends Error {
  constructor(readonly reason: "expired" | "verification" | "unavailable" | "changed" | "mobile_unbound",
    readonly status?: number, readonly upstreamCode?: number,
    readonly responseFormat?: DiagnosticDetails["responseFormat"],
    readonly verifyUrl?: string) {
    super("Parcel provider " + reason);
    this.name = "PlatformWireError";
  }
}

export class PlatformNetworkError extends PlatformWireError {
  constructor(status?: number) { super("unavailable", status); }
}

let cainiaoChallenge: { generation: string; error: PlatformWireError } | undefined;
let cainiaoLimit: { generation: string; until: number; error: PlatformWireError } | undefined;

export function cainiaoVerificationUrl(generation?: string): string {
  return generation && cainiaoChallenge?.generation === generation ? cainiaoChallenge.error.verifyUrl || "" : "";
}

function cainiaoBlock(generation: string): PlatformWireError | undefined {
  if (cainiaoChallenge?.generation === generation) return cainiaoChallenge.error;
  if (cainiaoLimit?.generation === generation && Date.now() < cainiaoLimit.until) return cainiaoLimit.error;
}

export function cainiaoReadPaused(generation: string): boolean {
  return !!cainiaoBlock(generation);
}

export const JD_ORDERS_PAGE = "https://my.m.jd.com/index.html?sceneval=2";
const JD_HOME_PAGE = "https://home.m.jd.com/myJd/newhome.action";
export const JD_ORDER_LIST_URL = new URL("/order/orderlist_jdm.shtml", "https://trade.m.jd.com").href;
const JD_ACCOUNT_PAGES = [JD_HOME_PAGE, JD_ORDERS_PAGE, JD_ORDER_LIST_URL, "https://o.m.jd.com/list"];

/** The sign-in view and the order reader use the same JD account evidence. */
export function jdLoginProof(cookies: readonly PlatformCookie[], address?: string) {
  let proof = "";
  for (const url of address ? [address, ...JD_ACCOUNT_PAGES] : JD_ACCOUNT_PAGES) {
    const matching = cookiesForURL(cookies, url);
    const key = cookieValue(matching, "pt_key");
    if (!key) continue;
    proof ||= key;
    const pin = cookieValue(matching, "pt_pin");
    if (!pin || pin.length > 160) continue;
    let id = pin;
    try { id = decodeURIComponent(pin); } catch { /* Keep a literal account ID when it is not URL-encoded. */ }
    return { id, proof: key };
  }
  return proof ? { id: "", proof } : null;
}

type JdBrowser = Readonly<{ generation: string; view: WebViewController; detached: Promise<void> }>;
let jdBrowser: JdBrowser | undefined;

function replaceJdBrowser(next?: JdBrowser): void {
  const previous = jdBrowser;
  jdBrowser = next;
  if (previous && previous.view !== next?.view) {
    void previous.detached.then(() => previous.view.dispose()).catch(() => undefined);
  }
}

onPlatformAccountsChanged((platform) => {
  if (jdBrowser && !currentPlatformSession("jingdong", jdBrowser.generation)) replaceJdBrowser();
  if (platform === "cainiao") {
    const generation = platformSession(platform)?.generation;
    if (cainiaoChallenge?.generation !== generation) cainiaoChallenge = undefined;
    if (cainiaoLimit?.generation !== generation) cainiaoLimit = undefined;
  }
});

export function retainJdLoginView(generation: string, view: WebViewController, detached: Promise<void>): void {
  replaceJdBrowser({ generation, view, detached });
}

export async function verifiedJdCookies(view: WebViewController, session: PlatformSession, deadline: number, signal?: AbortSignal) {
  if (session.credentials.kind !== "web") throw new PlatformWireError("changed");
  const cookies = providerCookies("jingdong", await waitForRefresh(view.getAllCookies(), deadline, signal));
  if (!currentPlatformSession("jingdong", session.generation)) throw new PlatformWireError("changed");
  const observed = jdLoginProof(cookies);
  const expected = jdLoginProof(session.credentials.cookies);
  if (!observed || (expected?.id && observed.id && expected.id !== observed.id)) {
    throw new PlatformWireError("unavailable");
  }
  return cookies;
}

export async function jdSyncView(session: PlatformSession, deadline: number, signal?: AbortSignal): Promise<WebViewController> {
  if (session.credentials.kind !== "web" || !currentPlatformSession("jingdong", session.generation)) {
    throw new PlatformWireError("changed");
  }
  const retained = jdBrowser;
  if (retained?.generation === session.generation) {
    await waitForRefresh(retained.detached, deadline, signal);
    if (retained !== jdBrowser || !currentPlatformSession("jingdong", session.generation)) {
      throw new PlatformWireError("changed");
    }
    return retained.view;
  }
  const view = await openProviderController("jingdong", session.credentials.cookies, "default", deadline, signal);
  try {
    await verifiedJdCookies(view, session, deadline, signal);
    retainJdLoginView(session.generation, view, Promise.resolve());
    return view;
  } catch (error) {
    view.dispose();
    throw error;
  }
}

export async function providerRequest(url: string, headers: Record<string, string>, body?: JsonObject | "", timeout = 10,
  signal?: AbortSignal) {
  try {
    return await fetch(url, {
      method: body === undefined ? "GET" : "POST",
      headers: body === undefined ? headers : { "Content-Type": "application/json;charset=UTF-8", ...headers },
      body: body === undefined || body === "" ? body : JSON.stringify(body),
      timeout,
      signal,
      handleRedirect: async () => null,
    });
  } catch {
    if (signal?.aborted) throw new PlatformWireError("changed");
    throw new PlatformNetworkError();
  }
}

export function jsonObject(text: string): JsonObject | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return isPlainObject(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function cookieKey(cookie: PlatformCookie): string {
  return JSON.stringify([cookie.name, cookie.domain, cookie.path]);
}

function mergeMtopCookies(cookies: readonly PlatformCookie[], incoming: readonly PlatformCookie[]): PlatformCookie[] {
  const result = new Map(cookies.map((cookie) => [cookieKey(cookie), cookie]));
  for (const cookie of incoming) {
    if (cookie.name !== "_m_h5_tk" && cookie.name !== "_m_h5_tk_enc") continue;
    const key = cookieKey(cookie);
    if (cookie.value && cookie.value.toLowerCase() !== "deleted" &&
      (!cookie.expiresAtMs || cookie.expiresAtMs > Date.now())) result.set(key, cookie);
    else result.delete(key);
  }
  return Array.from(result.values());
}

async function mtopOnce(api: string, data: string, cookies: readonly PlatformCookie[], signal?: AbortSignal) {
  const version = api === TAOBAO_BOUGHT_LIST ? "4.0" : "1.0";
  const endpoint = MTOP + "/h5/" + api.toLowerCase() + "/" + version + "/";
  const attached = cookiesForURL(cookies, endpoint);
  const token = cookieValue(attached, "_m_h5_tk").split("_")[0];
  const now = String(Date.now());
  const sign = Crypto.md5(utf8Data([token, now, MTOP_APP_KEY, data].join("&"))).toHexString().toLowerCase();
  const query = Object.entries({
    jsv: "2.7.4", appKey: MTOP_APP_KEY, t: now, sign, api, v: version,
    type: "originaljson", dataType: "json", data,
    ...(api === TAOBAO_BOUGHT_LIST || api === TAOBAO_LOGISTICS_DETAIL ? TAOBAO_ORDER_QUERY : {}),
  }).map(([key, value]) => key + "=" + encodeURIComponent(value)).join("&");
  const referer = api === TAOBAO_PROFILE ? TAOBAO_PROFILE_PAGE :
    api === TAOBAO_BOUGHT_LIST ? "https://main.m.taobao.com/" :
    api === TAOBAO_LOGISTICS_DETAIL ? "https://pages-g.m.taobao.com/" :
    isCainiaoSenderApi(api) ? CAINIAO_SENDER_PAGE : TAOBAO_H5_PAGE;
  const response = await providerRequest(endpoint + "?" + query, {
    Cookie: cookieHeader(attached), Referer: referer,
    Accept: "application/json",
    "User-Agent": MOBILE_WEB_USER_AGENT,
  }, undefined, api === TAOBAO_PROFILE ? 3 : 10, signal);
  const payload = jsonObject(await response.text());
  const ret = Array.isArray(payload?.ret) ? payload.ret.join(" ").toUpperCase() : "";
  const url = isPlainObject(payload?.data) && typeof payload.data.url === "string" ? payload.data.url : "";
  const verifyUrl = /USER_VALIDATE|RGV587|PUNISH/i.test(ret + " " + url) ? trustedTaobaoVerifyUrl(url) : "";
  const limited = response.status === 429 || /TRAFFIC_LIMIT|FLOW_LIMIT/.test(ret);
  return {
    ret, status: response.status, verifyUrl, limited,
    data: payload?.data,
    ok: response.ok && ret.startsWith("SUCCESS") && !verifyUrl && !limited,
    cookies: mergeMtopCookies(cookies, providerCookies("cainiao", response.cookies ?? [])),
  };
}

async function mtop(api: string, body: JsonObject, cookies: readonly PlatformCookie[], current?: () => boolean,
  signal?: AbortSignal) {
  const data = JSON.stringify(body);
  const first = await mtopOnce(api, data, cookies, signal);
  if (signal?.aborted) throw new PlatformWireError("changed");
  if (first.verifyUrl || first.limited || !/TOKEN_EMPTY|TOKEN_EXPIRED|TOKEN_EXOIRED|ILLEGAL_ACCESS/.test(first.ret)) return first;
  let fresh = first.cookies;
  if ((api === TAOBAO_IDENTITY_API || api === CAINIAO_OUTBOUND_CODE) &&
      JSON.stringify(fresh) === JSON.stringify(cookies)) {
    if (!current?.()) throw new PlatformWireError("changed");
    const deadline = Date.now() + 15_000;
    const web = await openProviderController("cainiao", cookies, "default", deadline, signal);
    try {
      await waitForRefresh(web.loadURL(TAOBAO_H5_PAGE), deadline, signal);
      await waitForRefresh(web.waitForLoad(), deadline, signal);
      const incoming = await waitForRefresh(web.getAllCookies(), deadline, signal);
      fresh = mergeMtopCookies(cookies, providerCookies("cainiao", incoming));
    } finally {
      web.dispose();
    }
  }
  if (current && !current()) throw new PlatformWireError("changed");
  return JSON.stringify(fresh) === JSON.stringify(cookies) ? first : mtopOnce(api, data, fresh, signal);
}

export function cainiaoLoginProof(cookies: readonly PlatformCookie[]) {
  const apiCookies = cookiesForURL(cookies, "https://h5api.m.taobao.com/h5/");
  const id = cookieValue(apiCookies, "unb") || cookieValue(apiCookies, "lgc") || cookieValue(apiCookies, "_nk_");
  const proof = cookieValue(apiCookies, "cookie2") || cookieValue(apiCookies, "sgcookie");
  if (!id || !proof) return null;
  let identifier = id;
  try { identifier = decodeURIComponent(id); } catch { /* Keep the provider identifier verbatim. */ }
  return { id: identifier, proof };
}

export async function presentCainiaoVerification(generation: string, isSourceCurrent: () => boolean = () => true): Promise<boolean> {
  const challenge = cainiaoChallenge;
  const address = cainiaoVerificationUrl(generation);
  const account = currentPlatformSession("cainiao", generation);
  if (!address || account?.credentials.kind !== "web" || !isSourceCurrent()) return false;
  const before = account.credentials.cookies;
  const controller = await openProviderController("cainiao", before, "default", Date.now() + 15_000);
  const stopObserving = observeOfficialPage(controller, "cainiao");
  const current = () => isSourceCurrent() && challenge === cainiaoChallenge && !!currentPlatformSession("cainiao", generation);
  const unsubscribe = onPlatformAccountsChanged(() => {
    if (!current()) controller.dismiss();
  });
  try {
    if (!current()) return false;
    const shown = controller.present({ fullscreen: true, navigationTitle: "完成安全验证" });
    const loaded = waitForRefresh(controller.loadURL(address), Date.now() + 15_000)
      .catch(() => false).then(ok => { if (!ok) controller.dismiss(); return ok; });
    await shown;
    if (!await loaded || !current()) return false;
    const incoming = providerCookies("cainiao", await waitForRefresh(controller.getAllCookies(), Date.now() + 5_000));
    const proof = cainiaoLoginProof(incoming);
    if (!current() || !proof || sha256Hex("cainiao:" + proof.id) !== account.ownerKey) return false;
    const verified = await checkCainiaoLogin(incoming, current);
    if (!current() || !replacePlatformCookies("cainiao", generation, before, verified)) return false;
    cainiaoChallenge = undefined;
    return true;
  } finally {
    unsubscribe();
    stopObserving();
    controller.dispose();
  }
}

export async function checkCainiaoLogin(cookies: readonly PlatformCookie[], current?: () => boolean): Promise<PlatformCookie[]> {
  const result = await mtop(CAINIAO_COUNT, { appName: "GUOGUO" }, cookies, current);
  if (!result.ok) throw new PlatformWireError("unavailable");
  return result.cookies;
}

export async function readCainiaoProfileNickname(session: PlatformSession): Promise<string> {
  if (session.credentials.kind !== "web") return "";
  const profile = await readSessionMtop(session, TAOBAO_PROFILE, {});
  if (!profile.ok) return "";
  const header = asPlainObject(asPlainObject(profile.data).h5HeaderValve);
  const nickname = cleanScalarText(asPlainObject(header.userInfo).nickName);
  const loginName = cleanScalarText(asPlainObject(header.accountTip).userName);
  return nickname === loginName || nickname === "我的淘宝昵称" ? "" : nickname;
}

function isCainiaoSenderApi(api: string): boolean {
  return api === CAINIAO_SENDER_LIST || api === CAINIAO_SENT_LIST || api === CAINIAO_SENDER_DETAIL;
}

async function readSessionMtop(session: PlatformSession, api: string, params: JsonObject, signal?: AbortSignal) {
  if (signal?.aborted) throw new PlatformWireError("changed");
  const generation = session.generation;
  const active = currentPlatformSession("cainiao", generation);
  if (active?.credentials.kind !== "web") throw new PlatformWireError("changed");
  const block = cainiaoBlock(generation);
  if (block) throw block;
  const before = active.credentials.cookies;
  const current = () => !cainiaoReadPaused(generation) && currentPlatformSession("cainiao", generation) != null;
  const result = await mtop(api, params, before, current, signal);
  if (signal?.aborted || !currentPlatformSession("cainiao", generation)) throw new PlatformWireError("changed");
  // An older in-flight success or a rate limit cannot clear a pending user challenge.
  if (result.verifyUrl && cainiaoChallenge?.generation !== generation) {
    cainiaoChallenge = { generation, error: new PlatformWireError("verification", undefined, undefined, undefined, result.verifyUrl) };
  } else if (!result.verifyUrl && result.limited) {
    cainiaoLimit = { generation, until: Date.now() + 60_000, error: new PlatformWireError("unavailable", 429) };
  }
  const paused = cainiaoBlock(generation);
  if (paused) throw paused;
  return { ...result, before };
}

export async function readCainiao(session: PlatformSession, api: string, params: JsonObject, signal?: AbortSignal): Promise<JsonObject> {
  const generation = session.generation;
  const result = await readSessionMtop(session, api, params, signal);
  if (signal?.aborted || !currentPlatformSession("cainiao", generation)) throw new PlatformWireError("changed");
  if (/SESSION_EXPIRED|USER_NOT_LOGIN|NOT_LOGIN|NEED_LOGIN/.test(result.ret)) {
    if (api === CAINIAO_OUTBOUND_CODE || api === CAINIAO_STATION_PACKAGES || api === CAINIAO_PICKUP_USER ||
        api === TAOBAO_BOUGHT_LIST || api === TAOBAO_LOGISTICS_DETAIL) {
      throw new PlatformWireError("unavailable");
    }
    if (isCainiaoSenderApi(api)) {
      await readCainiao(session, CAINIAO_COUNT, { appName: "GUOGUO" }, signal);
      throw new PlatformWireError("unavailable");
    }
    await expirePlatformLogin("cainiao", generation);
    throw new PlatformWireError("expired");
  }
  replacePlatformCookies("cainiao", generation, result.before, result.cookies);
  if (!result.ok) {
    if (result.status >= 500 || /FAIL_SYS_SERVICE_UNAVAILABLE|FAIL_SYS_REQUEST_TIMEOUT/.test(result.ret)) {
      throw new PlatformNetworkError(result.status);
    }
    throw new PlatformWireError("unavailable");
  }
  if (!isPlainObject(result.data)) throw new PlatformWireError("unavailable");
  if (api === CAINIAO_RECIPIENT_LIST && isPlainObject(result.data.data)) return result.data.data;
  return result.data;
}

function senderOrderId(order: JsonObject): string {
  const id = cleanScalarText(order.orderId);
  return /^[A-Za-z0-9_-]{1,64}$/.test(id) ? id : "";
}

function senderOrderSent(order: JsonObject): boolean {
  return cleanScalarText(order.orderStatus) === "100" ||
    ["status", "statusDesc", "orderStatusDesc"].some((key) =>
      /^(?:已寄件|已寄出|已揽收)$/.test(cleanScalarText(order[key])));
}

function senderSummaryPrefix(value: unknown): string {
  return cleanScalarText(value).split(/[|｜]/, 1)[0].trim();
}

function senderProviderTitle(rows: readonly JsonObject[], inferTaobao: boolean): string {
  for (const row of rows) {
    const refund = cleanScalarText(row.ttRefundMsg);
    const title = [refund, row.title].map(senderSummaryPrefix)
      .find((prefix) => /^[\p{L}\p{N}][\p{L}\p{N}\p{Zs}·.-]{0,27}退货$/u.test(prefix));
    if (title) return title;
    if (inferTaobao && refund && !/^(?:null|false|0|\{\}|\[\])$/i.test(refund) &&
        cleanScalarText(row.orderSource) === "2") {
      return "淘宝退货";
    }
  }
  return rows.flatMap((row) => Object.values(row)).map(senderSummaryPrefix)
    .find((title) => /^寄给[^|｜\u0000-\u001f]{1,28}的(?:快递|包裹)$/u.test(title)) || "";
}

export async function readCainiaoSenderAppointments(session: PlatformSession,
  shouldReadCompleted: (observedIds: readonly string[]) => boolean = () => false, signal?: AbortSignal) {
  const accessCode = CAINIAO_SENDER_CHANNEL;
  const listParams = { accessCode, pageSize: 199, pageNo: 0 };
  const list = await readCainiao(session, CAINIAO_SENDER_LIST, listParams, signal);
  const orders = asPlainObject(list.data ?? list).orderBriefList;
  if (!Array.isArray(orders)) throw new PlatformWireError("unavailable");
  const packages: JsonObject[] = [];
  const waiting = new Map<string, JsonObject>();
  const sentOrders = new Set<string>();
  for (const row of orders) {
    const order = asPlainObject(row);
    const id = senderOrderId(order);
    if (!id) continue;
    if (senderOrderSent(order)) sentOrders.add(id);
    else if (/^\d{1,3}$/.test(cleanScalarText(order.orderStatus)) &&
        cleanScalarText(order.carryoutStatus) === "20" && !waiting.has(id)) waiting.set(id, order);
  }
  let incomplete = false;
  for (const [tdOrderId, brief] of waiting) {
    if (sentOrders.has(tdOrderId)) continue;
    try {
      const response = await readCainiao(session, CAINIAO_SENDER_DETAIL, { accessCode, tdOrderId }, signal);
      const item = asPlainObject(response.data ?? response);
      const order = asPlainObject(item.orderInfo);
      const detail = asPlainObject(item.detail);
      const listedItem = asPlainObject(brief.item);
      const listedDetail = asPlainObject(listedItem.detail);
      if (senderOrderSent(order) || senderOrderSent(item) || senderOrderSent(detail)) {
        sentOrders.add(tdOrderId);
        continue;
      }
      // The authenticated detail request is scoped to the waiting ID from the list.
      packages.push({
        appointmentId: tdOrderId, status: "WAIT_GOT",
        mailNo: order.packageMailNo, pickupCode: item.pickupCode,
        providerTitle: senderProviderTitle([listedDetail, listedItem, brief], false) ||
          senderProviderTitle([detail, listedDetail, item, order, brief, listedItem], true),
        appointStartTime: cleanScalarText(detail.appointmentStart) || cleanScalarText(order.appointmentStart) ||
          cleanScalarText(order.appointStartTime) || cleanScalarText(order.expectedGotStartTime) ||
          cleanScalarText(order.expectGotDate) || cleanScalarText(item.appointmentStart) || listedDetail.appointmentStart,
        appointEndTime: cleanScalarText(detail.appointmentEnd) || cleanScalarText(order.appointmentEnd) ||
          cleanScalarText(order.appointEndTime) || cleanScalarText(order.expectedGotEndTime) ||
          cleanScalarText(item.appointmentEnd) || listedDetail.appointmentEnd,
        appointTimeStr: cleanScalarText(order.appointTimeStr) || cleanScalarText(order.appointTimeDesc) || item.appointTimeStr,
      });
    } catch (error) {
      if (!(error instanceof PlatformWireError) || error.reason !== "unavailable") throw error;
      incomplete = true;
    }
  }
  if (shouldReadCompleted([...waiting.keys(), ...sentOrders])) {
    try {
      // A completed appointment may disappear from the unfinished list.
      const result = await readCainiao(session, CAINIAO_SENT_LIST, listParams, signal);
      const completed = asPlainObject(result.data ?? result).orderBriefList;
      if (!Array.isArray(completed)) incomplete = true;
      else for (const row of completed) {
        const order = asPlainObject(row);
        const id = senderOrderId(order);
        if (id && senderOrderSent(order)) sentOrders.add(id);
      }
    } catch (error) {
      if (!(error instanceof PlatformWireError) || error.reason !== "unavailable") throw error;
      incomplete = true;
    }
  }
  return { packages, sentOrders: [...sentOrders], incomplete };
}

function pddCredentialsFor(cookies: readonly PlatformCookie[], target: string) {
  const native = cookiesForURL(cookies, target);
  const original = cookiesForURL(cookies, "https://mobile.yangkeduo.com/orders.html");
  const extras = original.filter((cookie) => PDD_SESSION_NAMES.includes(cookie.name) &&
    !native.some((current) => current.name === cookie.name));
  return [...native, ...extras];
}

/** Match PddExpressApiClient.parseLooseJson for the provider's H5 envelopes. */
function pddResponseObject(raw: string): JsonObject | undefined {
  const text = raw.trim();
  const plain = jsonObject(text);
  if (plain || pddResponseFormat(text) === "html") return plain;
  for (const tag of ["RESULT", "result", "DATA", "data", "DATA_JSON", "body"]) {
    const opening = `<${tag}>`;
    const start = text.indexOf(opening);
    if (start < 0) continue;
    const contentStart = start + opening.length;
    const end = text.indexOf(`</${tag}>`, contentStart);
    if (end <= contentStart) continue;
    const content = text.slice(contentStart, end).trim().replace(/^<!\[CDATA\[([\s\S]*)\]\]>$/, "$1");
    const parsed = jsonObject(content);
    if (parsed) return parsed;
  }
  const fields = [...text.matchAll(/<([A-Za-z_][\w.-]*)>([^<]+)<\/\1>/g)]
    .filter(([, key]) => !/^(H5Response|SUCCESS|FAIL|REQUEST_ID|SERVICE_NAME|ERROR_CODE)$/i.test(key));
  if (fields.length >= 2) {
    const result = Object.fromEntries(fields.map(([, key, value]) => [key, value.trim()]));
    return { ...result, result };
  }
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  return start >= 0 && end > start ? jsonObject(text.slice(start, end + 1)) : undefined;
}

function pddResponseFormat(raw: string): NonNullable<DiagnosticDetails["responseFormat"]> {
  const text = raw.trimStart();
  if (!text) return "empty";
  if (/^<(?:!doctype\s+html|html|head)\b/i.test(text)) return "html";
  if (text.startsWith("<")) return "xml";
  if (text.startsWith("{") || text.startsWith("[")) return "json";
  return "text";
}

function pddLoginMatches(session: PlatformSession, candidate: readonly PlatformCookie[]) {
  const uid = cookieValue(candidate, "pdd_user_id");
  return uid && cookieValue(candidate, "PDDAccessToken") && sha256Hex("pinduoduo:" + uid) === session.ownerKey;
}

function pddMobileLogin(session: PlatformSession, endpoint: string) {
  if (session.credentials.kind !== "web") return;
  const cookies = session.credentials.cookies;
  const scoped = cookiesForURL(cookies, endpoint);
  const login = [scoped, ...PDD_LOGIN_ALIASES.map(url => cookiesForURL(cookies, url))]
    .find(candidate => pddLoginMatches(session, candidate));
  if (!login) return;
  return login === scoped ? scoped : [
    ...scoped.filter((cookie) => !PDD_SESSION_NAMES.includes(cookie.name)),
    ...login.filter((cookie) => PDD_SESSION_NAMES.includes(cookie.name)),
  ];
}

function pddIdentityLogin(session: PlatformSession | null): PlatformCookie[] {
  if (session?.credentials.kind === "web") {
    // Only root-scoped logins can be shared by the precheck, generation and identity page.
    for (const url of [PDD_MOBILE + "/", ...PDD_LOGIN_ALIASES]) {
      const fields = cookiesForURL(session.credentials.cookies, url).filter(c => c.path === "/" && PDD_SESSION_NAMES.includes(c.name));
      for (const domain of new Set(fields.map(c => c.domain.toLowerCase()))) {
        const group = fields.filter(c => c.domain.toLowerCase() === domain);
        if (!pddLoginMatches(session, group)) continue;
        if (new Set(group.map(c => c.name)).size !== group.length ||
            group.some(c => c.name === "pdduid" && c.value !== cookieValue(group, "pdd_user_id"))) continue;
        return group;
      }
    }
  }
  // A local ambiguity is not a provider logout. Leave the stored login untouched.
  throw new PlatformWireError("expired");
}

export async function refreshPddNickname(generation: string): Promise<void> {
  if (pddProfileReads.has(generation)) return;
  pddProfileReads.add(generation);
  try {
    const session = currentPlatformSession("pinduoduo", generation);
    if (session?.credentials.kind !== "web" || !needsPddNickname(session)) return;
    const attached = pddMobileLogin(session, PDD_PROFILE_URL);
    if (!attached) return;
    const deadline = Date.now() + 4_000;
    const response = await waitForRefresh(providerRequest(PDD_PROFILE_URL, {
      Cookie: cookieHeader(attached), Referer: PDD_PROFILE_PAGE, "User-Agent": MOBILE_WEB_USER_AGENT,
    }, undefined, 4), deadline);
    if (!response.ok) return;
    const payload = pddResponseObject(await waitForRefresh(response.text(), deadline));
    const profile = isPlainObject(payload?.result) ? payload.result : payload;
    if (cleanScalarText(profile?.uid) === cookieValue(attached, "pdd_user_id")) {
      savePddNickname(generation, profile?.nickname);
    }
  } catch {
    // An optional profile read does not expire the account or affect parcel sync.
  } finally {
    pddProfileReads.delete(generation);
  }
}

export async function readPdd(session: PlatformSession, path: string, body: JsonObject, identity = false,
  signal?: AbortSignal): Promise<JsonObject> {
  if (signal?.aborted) throw new PlatformWireError("changed");
  const active = currentPlatformSession("pinduoduo", session.generation);
  if (active?.credentials.kind !== "web") throw new PlatformWireError("changed");
  const until = pddVerifyUntil.get(session.generation) ?? 0;
  if (until > Date.now()) throw new PlatformWireError("verification");
  pddVerifyUntil.delete(session.generation);
  const checkBinding = path === PDD_BINDING_PATH;
  const endpoint = (checkBinding ? PDD_MOBILE + "/proxy/api" : PDD) + path;
  const attached = identity || checkBinding ? [
    ...cookiesForURL(active.credentials.cookies, endpoint).filter(c => !PDD_SESSION_NAMES.includes(c.name)),
    ...pddIdentityLogin(active),
  ] : pddCredentialsFor(active.credentials.cookies, endpoint);
  const token = cookieValue(attached, "PDDAccessToken");
  const address = checkBinding ? endpoint + "?pdduid=" + encodeURIComponent(cookieValue(attached, "pdd_user_id")) : endpoint;
  const response = await providerRequest(address, {
    Cookie: cookieHeader(attached), "User-Agent": MOBILE_WEB_USER_AGENT,
    ...(checkBinding ? { Origin: PDD_MOBILE, Referer: PDD_MOBILE + "/orders.html" }
      : { Referer: PDD_STATION_PAGE + (identity ? "&tab=ID_CODE" : "") }),
    ...(token ? { AccessToken: token } : {}),
  }, body, checkBinding ? 2 : 10, signal);
  const raw = checkBinding ? await response.text().catch(() => "") : await response.text();
  const result = pddResponseObject(raw);
  const code = cleanScalarText(result?.error_code ?? (checkBinding ? result?.errorCode : undefined));
  const upstreamCode = /^\d{1,8}$/.test(code) ? Number(code) : undefined;
  if (signal?.aborted || !currentPlatformSession("pinduoduo", session.generation)) throw new PlatformWireError("changed");
  if (response.status >= 500) throw new PlatformWireError("unavailable", response.status, upstreamCode, pddResponseFormat(raw));
  const h5Message = !result && /<h5response/i.test(raw) ? raw.replace(/<[^>]*>/g, " ").trim() : "";
  const needsLogin = /未登录|请(?:先|重新|扫码)?登录|登录(?:状态)?已?(?:失效|过期)|(?:not logged in|login required|please log in|session expired)/i.test(h5Message);
  if (response.status === 401 || code === "40001" || needsLogin) {
    await expirePlatformLogin("pinduoduo", session.generation);
    throw new PlatformWireError("expired", response.status, upstreamCode, pddResponseFormat(raw));
  }
  if (code === "54001" || /安全验证|滑动验证|人机验证|captcha|verification|verify/i.test(h5Message)) {
    pddVerifyUntil.set(session.generation, Date.now() + 600_000);
    throw new PlatformWireError("verification", response.status, upstreamCode, pddResponseFormat(raw));
  }
  if (!response.ok || !result || (code && code !== "0" && code !== "1000000")) {
    throw new PlatformWireError("unavailable", response.status, upstreamCode, pddResponseFormat(raw));
  }
  return result;
}

export async function readPddCabinet(session: PlatformSession, waybill: string, signal?: AbortSignal): Promise<JsonObject | undefined> {
  if (!/^[A-Z0-9]{6,64}$/.test(waybill)) return undefined;
  return readPddExpress(session, new URL("/proxy/api/api/express/cabinet/" + encodeURIComponent(waybill), PDD_MOBILE), signal);
}

export function readPddSplitPackages(session: PlatformSession, fields: Record<string, string>, signal?: AbortSignal) {
  const endpoint = new URL("/proxy/api/api/express/split/pack", PDD_MOBILE);
  return readPddExpress(session, endpoint, signal, fields);
}

async function readPddExpress(session: PlatformSession, endpoint: URL, signal?: AbortSignal, fields: Record<string, string> = {}) {
  const active = currentPlatformSession("pinduoduo", session.generation);
  if (signal?.aborted || active?.credentials.kind !== "web" ||
    (pddVerifyUntil.get(session.generation) ?? 0) > Date.now()) return undefined;
  const attached = cookiesForURL(active.credentials.cookies, endpoint.href);
  const user = cookieValue(attached, "pdd_user_id");
  const token = cookieValue(attached, "PDDAccessToken");
  const query = Object.entries({ ...fields, ...(user ? { pdduid: user } : {}) })
    .map(([key, value]) => encodeURIComponent(key) + "=" + encodeURIComponent(value)).join("&");
  const address = endpoint.href + (query ? "?" + query : "");
  const response = await providerRequest(address, {
    Cookie: cookieHeader(attached), Referer: "https://mobile.yangkeduo.com/orders.html",
    "User-Agent": MOBILE_WEB_USER_AGENT, Accept: "application/json",
    ...(token ? { AccessToken: token } : {}),
  }, undefined, 6, signal);
  if (signal?.aborted || !response.ok || !currentPlatformSession("pinduoduo", session.generation)) return undefined;
  return pddResponseObject(await response.text());
}

export async function fetchPddBoundPhoneTails(session: PlatformSession, signal?: AbortSignal): Promise<string[]> {
  try {
    if (signal?.aborted) return [];
    const active = currentPlatformSession("pinduoduo", session.generation);
    if (active?.credentials.kind !== "web") return [];
    const endpoint = PDD + "/api/apoc/express/detail";
    const attached = pddCredentialsFor(active.credentials.cookies, endpoint);
    const token = cookieValue(attached, "PDDAccessToken");
    const response = await providerRequest(endpoint, {
      Cookie: cookieHeader(attached),
      Referer: PDD_STATION_PAGE,
      "User-Agent": MOBILE_WEB_USER_AGENT,
      ...(token ? { AccessToken: token } : {}),
    }, { entry_source: 17 }, 5, signal);
    if (!response.ok) return [];
    const payload = pddResponseObject(await response.text());
    if (!payload) return [];
    const result = asPlainObject(payload.result ?? payload);
    const lists = [result.new_binding_list, result.binding_list, payload.new_binding_list, payload.binding_list];
    const tails = new Set<string>();
    const collect = (node: unknown, depth: number) => {
      if (depth > 4 || !node) return;
      if (typeof node === "string") {
        const masked = node.match(/\b1[3-9]\d\*{4}(\d{4})\b/) || node.match(/\b1[3-9]\d{5}(\d{4})\b/);
        if (masked?.[1]) tails.add(masked[1]);
        return;
      }
      if (Array.isArray(node)) {
        for (const item of node) collect(item, depth + 1);
        return;
      }
      if (typeof node === "object") {
        for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
          if (/mobile|phone/i.test(key) && typeof value === "string") collect(value, depth + 1);
          else if (Array.isArray(value) || isPlainObject(value)) collect(value, depth + 1);
        }
      }
    };
    for (const list of lists) collect(list, 0);
    if (!tails.size) collect(result, 0);
    return [...tails];
  } catch {
    return [];
  }
}

export function identityWebCookies(platform: IdentityPlatform, session: PlatformSession | null): readonly PlatformCookie[] {
  const cookies = session?.credentials.kind === "web" ? session.credentials.cookies : [];
  if (platform !== "pinduoduo") return cookies;
  const login = pddIdentityLogin(session);
  const aliases = [PDD, IDENTITY_WEB_URL.pinduoduo].flatMap((url) => {
    if (cookiesForURL(login, url).length) return [];
    const domain = new URL(url).hostname;
    return login.map(cookie => ({ ...cookie, domain, isSecure: true }));
  });
  return [...cookies.filter(c => !PDD_SESSION_NAMES.includes(c.name)), ...login, ...aliases];
}

export type StationIdentityCode = Readonly<{ value: string; expiresAtMs: number; mobile?: string }>;

const STATION_IDENTITY_DEFAULT_MS = 300_000;

function validStationCode(value: unknown): value is string {
  return typeof value === "string" && /^[ -~]{1,80}$/.test(value) && !!value.trim();
}

function taobaoIdentity(response: JsonObject): { value: string; lifetime: number } | undefined {
  const identityCodes = new Map<string, number>();
  const nestedCodes = new Map<string, number>();
  function read(node: unknown, inheritedLifetime: number, depth: number) {
    if (depth > 6 || node === null || typeof node !== "object") return;
    const fields = asPlainObject(node);
    const seconds = Object.entries(fields).find(([key, value]) => /expire/i.test(key) &&
      typeof value === "number" && Number.isFinite(value) && value > 0)?.[1];
    const lifetime = typeof seconds === "number"
      ? Math.round(seconds > 1e6 ? seconds : seconds * 1000) : inheritedLifetime;
    const explicit = fields.identityCode ?? fields.identity_code;
    const value = validStationCode(explicit) ? explicit : fields.code;
    if (validStationCode(value) && (value === explicit || /^[A-Z]{2}[0-9A-Z]{8,26}$/.test(value))) {
      const codes = value === explicit ? identityCodes : nestedCodes;
      codes.set(value, Math.min(codes.get(value) ?? lifetime, lifetime));
    }
    (Array.isArray(node) ? node : Object.values(fields)).forEach((child) => read(child, lifetime, depth + 1));
  }
  read(response.data ?? response.result ?? response, STATION_IDENTITY_DEFAULT_MS, 0);
  const codes = identityCodes.size ? identityCodes : nestedCodes;
  if (codes.size !== 1) return undefined;
  const [[value, lifetime]] = codes;
  return { value, lifetime };
}

export function identityCodeFromResponse(
  platform: IdentityPlatform, response: JsonObject, now = Date.now(),
): StationIdentityCode {
  const fields = asPlainObject(response.result);
  const taobao = platform === "cainiao" ? taobaoIdentity(response) : undefined;
  const value = platform === "cainiao" ? taobao?.value : fields.identification_code;
  const lifetime = platform === "cainiao" ? taobao?.lifetime ?? 0 : fields.expire_mills == null
    ? STATION_IDENTITY_DEFAULT_MS : Number(cleanScalarText(fields.expire_mills));
  if (!validStationCode(value) || !Number.isSafeInteger(lifetime) || lifetime <= 0 ||
    !Number.isSafeInteger(now + lifetime)) throw new PlatformWireError("unavailable");
  const info = asPlainObject(fields.mobile_info);
  const mobile = platform === "pinduoduo"
    ? cleanScalarText(info.mobile_desc ?? info.mobile ?? info.mobile_info_desc ?? fields.mobile_info_desc)
      .match(/\b1\d{2}\*{4}\d{4}\b/)?.[0] : undefined;
  return { value, expiresAtMs: now + lifetime, ...(mobile ? { mobile } : {}) };
}

export async function fetchStationIdentity(platform: IdentityPlatform, session: PlatformSession,
  signal?: AbortSignal, cainiaoOutbound = false): Promise<StationIdentityCode> {
  let stage = "station_identity_request";
  const trigger = cainiaoOutbound ? "station_identity_outbound"
    : platform === "cainiao" ? "station_identity_taobao" : "station_identity_pdd";
  const finish = beginDiagnosticOperation("platform.identity", { sourceProvider: platform, trigger, stage });
  try {
    if (platform === "cainiao" && cainiaoOutbound) {
      const result = await readCainiao(session, CAINIAO_OUTBOUND_CODE, {
        appName: "GUOGUO", verifyVersion: "V2",
      }, signal);
      stage = "station_identity_response";
      const { identityCode, expireTime } = asPlainObject(result.model);
      const lifetime = Number(cleanScalarText(expireTime)) * 1_000;
      const now = Date.now();
      if (!validStationCode(identityCode) || !Number.isSafeInteger(lifetime) || lifetime <= 0 ||
          !Number.isSafeInteger(now + lifetime)) throw new PlatformWireError("unavailable");
      finish("succeeded", { stage });
      return { value: identityCode, expiresAtMs: now + lifetime };
    }
    if (platform === "pinduoduo") {
      const binding = await readPdd(session, PDD_BINDING_PATH, {}, true, signal).catch((error: unknown) => {
        if (error instanceof PlatformWireError && error.reason === "unavailable") return undefined;
        throw error;
      });
      if (binding?.has_binding_express_mobile === false && (binding.success === undefined || binding.success === true)) {
        throw new PlatformWireError("mobile_unbound");
      }
    }
    const result = platform === "cainiao"
      ? await readCainiao(session, TAOBAO_IDENTITY_API, {}, signal)
      : await readPdd(session, "/api/express_trackbox/generate_identification_code", { entry_source: "APP" }, true, signal);
    stage = "station_identity_response";
    const decoded = identityCodeFromResponse(platform, result);
    finish("succeeded", { stage });
    return decoded;
  } catch (error) {
    if (signal?.aborted) finish("cancelled", { stage });
    else finish(error instanceof PlatformWireError ? error.reason : "failed", {
      stage, ...diagnosticErrorDetails(error),
      ...(error instanceof PlatformWireError ? { upstreamCode: error.upstreamCode, responseFormat: error.responseFormat } : {}),
    }, "warning");
    throw error;
  }
}

export async function openProviderController(
  platform: WebPlatform,
  cookies: readonly PlatformCookie[] = [],
  mode: "default" | "login" | "background" = "default",
  deadline?: number,
  signal?: AbortSignal,
) {
  if (signal?.aborted) throw new PlatformWireError("changed");
  // Match Pipi Android's desktop user agent for the provider's QR sign-in.
  const controller = new WebViewController({ ephemeral: true,
    ...(mode === "background" ? { settings: { inactiveSchedulingPolicy: "none" as const } } : {}),
  });
  try {
    if (platform === "pinduoduo" && mode === "login") {
      const desktopUserAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) " +
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
      await controller.setCustomUserAgent(desktopUserAgent);
    }
    controller.shouldAllowRequest = async ({ url }) => trustedPlatformPage(platform, url);
    for (const { expiresAtMs, ...cookie } of cookies) {
      if (!expiresAtMs || expiresAtMs > Date.now()) {
        const install = controller.setCookie({ ...cookie, expiresDate: expiresAtMs ? new Date(expiresAtMs) : undefined });
        if (deadline === undefined) await install;
        else await waitForRefresh(install, deadline, signal);
      }
    }
    return controller;
  } catch (error) {
    controller.dispose();
    if (error instanceof OperationTimeoutError) throw error;
    throw new PlatformWireError("unavailable");
  }
}

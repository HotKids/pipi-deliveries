import { cleanScalarText } from "./value-guards";

export type AccountAppTarget = Readonly<{
  kind: "jd" | "cainiao" | "taobao" | "alipay" | "sf";
  url: string;
}>;

/** Validated links and their same-packet credential stay together in encrypted route storage. */
export type AccountAppRoute = Readonly<{
  targets: readonly AccountAppTarget[];
  secretKey: string;
}>;

export function jdParcelURL(order: string, skuId?: unknown, shopId?: unknown): string {
  const digits = (value: unknown) => /^\d{1,32}$/.test(cleanScalarText(value)) ? cleanScalarText(value) : "";
  return "https://trade.m.jd.com/order/deal_wuliu_jdm.shtml?from=orderdetail&dealState=7&dealId=" + order +
    "&orderType=22&skuid=" + digits(skuId) + "&shopid=" + digits(shopId) + "&source=m_inner_orderList.track_orderTrack";
}

const JD_APP_PREFIX = "openapp.jdmobile://virtual?params=";

export function jdOrderNumber(value: unknown, waybill: string): string {
  return typeof value === "string" && /^[0-9]{8,32}$/.test(value) && value !== waybill ? value : "";
}

export function jdOrderTrackingTarget(orderId: string): AccountAppTarget {
  const params = { category: "jump", des: "m", url: jdParcelURL(orderId) };
  return { kind: "jd", url: JD_APP_PREFIX + encodeURIComponent(JSON.stringify(params)) };
}

const PARCEL_FIELDS = ["from", "showcard", "insertPackage", "cpCode", "mailNo"];

const APP_SCHEMES = new Map<string, AccountAppTarget["kind"]>([
  ["cainiao", "cainiao"], ["tbopen", "taobao"], ["alipays", "alipay"],
  ["openapp.jdmobile", "jd"], ["com.sf-express", "sf"],
]);
const APP_CHECKS = [
  "size", "format", "scheme", "destination", "credential", "encoding", "fields", "tuple", "source",
  "action", "module", "outer", "inner", "host", "path", "app", "nested", "page", "flags",
] as const;
type AppCheck = typeof APP_CHECKS[number];
const MAX_FAILURES = 6;
const KNOWN_FAILURES = new Set([...APP_SCHEMES.values(), "other"]
  .flatMap(kind => APP_CHECKS.map(check => kind + "." + check)));

export function isAppLinkFailures(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 128) return false;
  const codes = value.split(",");
  return codes.length <= MAX_FAILURES && codes.every(code => KNOWN_FAILURES.has(code));
}

function decode(value: string): string | null {
  try {
    const decoded = decodeURIComponent(value.replace(/\+/g, " "));
    return /[\u0000-\u001f\u007f-\u009f]/.test(decoded) ? null : decoded;
  } catch {
    return null;
  }
}

function query(value: string): Map<string, string> | null {
  const fields = new Map<string, string>();
  for (const field of value.split("&")) {
    const separator = field.indexOf("=");
    if (separator <= 0) return null;
    const key = decode(field.slice(0, separator));
    const content = decode(field.slice(separator + 1));
    if (!key || content == null || !/^[A-Za-z0-9_.~-]+$/.test(key)) return null;
    const normalized = key.toLowerCase();
    if (fields.has(normalized)) return null;
    fields.set(normalized, content);
  }
  return fields;
}

function get(fields: Map<string, string> | null, name: string): string {
  return fields?.get(name.toLowerCase()) || "";
}

function url(value: string): URL | null {
  if (value !== value.trim() || /[\u0000-\u001f\u007f-\u009f#\\]/.test(value)) return null;
  try {
    const parsed = new URL(value);
    return parsed.username || parsed.password || parsed.port ? null : parsed;
  } catch {
    return null;
  }
}

function matchesTuple(fields: Map<string, string> | null, waybill: string, cp: string): boolean {
  return fields != null &&
    (!fields.has("mailno") || get(fields, "mailNo") === waybill) &&
    (!fields.has("cpcode") || get(fields, "cpCode") === cp);
}

function attribution(fields: Map<string, string> | null, waybill: string, cp: string): boolean {
  return get(fields, "from") === "xiaomi" && get(fields, "showcard") === "true" &&
    get(fields, "insertPackage") === "true" && get(fields, "mailNo") === waybill &&
    get(fields, "cpCode") === cp;
}

function matchesLogisticPage(page: string, waybill: string, cp: string): boolean {
  const separator = page.indexOf("?");
  if (separator < 0 || page.slice(0, separator) !== "pages/logistic/logistic") return false;
  const detail = query(page.slice(separator + 1));
  return get(detail, "mailNo") === waybill && matchesTuple(detail, waybill, cp);
}

// Match Pipi's v5 CainiaoAppLinks boundary: every nested capability belongs to this packet.
function credentialFailure(value: string, secret: string): AppCheck | null {
  for (let depth = 0; depth < 5; depth++) {
    for (const match of value.matchAll(/(?:^|[?&#])secretKey=([^&#]*)/gi)) {
      if (decode(match[1]) !== secret) return "credential";
    }
    const decoded = decode(value);
    if (decoded == null) return "encoding";
    if (decoded === value) return null;
    value = decoded;
  }
  return null;
}

function xiaomiPageSource(value: string): boolean {
  return value === "xiaomifuyiping" || value === "xiaomifuyiping202409";
}

function cainiaoTarget(
  link: string, waybill: string, cp: string, secret: string, reject: (reason: AppCheck) => null,
): AccountAppTarget["kind"] | null {
  const outer = url(link);
  if (!outer) return reject("format");
  const failure = credentialFailure(link, secret);
  if (failure) return reject(failure);
  const fields = query(outer.search.slice(1));
  if (!fields) return reject("fields");
  if (!matchesTuple(fields, waybill, cp)) return reject("tuple");
  if (outer.protocol === "cainiao:" && outer.hostname === "startapp" && outer.pathname === "/logistic") {
    if (get(fields, "mailNo") !== waybill) return reject("tuple");
    // The new Xiaomi URI carries only the waybill. Its owner packet still has to match the carrier.
    if (!fields.has("cpcode") && !fields.has("comefrom")) {
      return get(fields, "from") === "xiaomi" ? "cainiao" : reject("source");
    }
    if (get(fields, "cpCode") !== cp) return reject("tuple");
    return get(fields, "comefrom") === "xiaomi" ? "cainiao" : reject("source");
  }
  if (outer.protocol === "tbopen:" && outer.hostname === "m.taobao.com" && outer.pathname === "/tbopen/index.html") {
    if (get(fields, "action") !== "ali.open.nav") return reject("action");
    if (get(fields, "module") !== "h5") return reject("module");
    if (PARCEL_FIELDS.some((key) => fields.has(key.toLowerCase()))) return reject("outer");
    const rawInner = get(fields, "h5Url");
    const inner = url(rawInner.replace(/^h5\.m\.taobao\.com\//i, "https://h5.m.taobao.com/"));
    if (!inner || inner.protocol !== "https:") return reject("inner");
    const direct = query(inner.search.slice(1));
    if (inner.hostname === "h5.m.taobao.com" && inner.pathname === "/awp/mtb/oper.htm") {
      return get(direct, "mailNo") === waybill && matchesTuple(direct, waybill, cp) ? "taobao" : reject("tuple");
    }
    if (inner.hostname !== "m.duanqu.com") return reject("host");
    if (inner.pathname !== "/") return reject("path");
    if (!direct) return reject("inner");
    if (get(direct, "_ariver_appid") !== "11509317") return reject("app");
    const nested = query(get(direct, "query"));
    if (!nested) return reject("nested");
    if (direct.has("page")) {
      // A matching outer ticket cannot override the destination selected by the miniapp.
      const from = get(nested, "from");
      if ((from !== "xiaomi" && !xiaomiPageSource(from)) ||
        (direct.has("from") && get(direct, "from") !== from)) return reject("source");
      if (!matchesTuple(direct, waybill, cp) || !matchesTuple(nested, waybill, cp)) return reject("tuple");
      return matchesLogisticPage(get(direct, "page"), waybill, cp) ? "taobao" : reject("page");
    }
    return attribution(direct, waybill, cp) && attribution(nested, waybill, cp) ? "taobao" : reject("flags");
  }
  if (outer.protocol === "alipays:" && outer.hostname === "platformapi" && outer.pathname === "/startapp") {
    if (get(fields, "appId") !== "2021001141626787") return reject("app");
    const nested = query(get(fields, "query"));
    if (!nested) return reject("nested");
    if (fields.has("page")) {
      if (!matchesLogisticPage(get(fields, "page"), waybill, cp)) return reject("page");
      if (!xiaomiPageSource(get(nested, "from"))) return reject("source");
      return matchesTuple(nested, waybill, cp) ? "alipay" : reject("tuple");
    }
    return attribution(nested, waybill, cp) ? "alipay" : reject("flags");
  }
  return reject(APP_SCHEMES.has(outer.protocol.slice(0, -1)) ? "destination" : "scheme");
}

/** Keep upstream bytes and duplicate order within each App, then apply Pipi's App priority. */
export function accountAppTargets(
  links: readonly unknown[], provider: string, waybill: string, cp: string, secret: string,
  failures?: Set<string>,
): AccountAppTarget[] {
  const bytes = encodeURIComponent(JSON.stringify(links)).replace(/%[0-9a-f]{2}/gi, "_").length;
  if (bytes > 128 * 1024) {
    failures?.add("other.size");
    return [];
  }
  const targets: AccountAppTarget[] = [];
  for (const entry of links) {
    if (!entry || typeof entry !== "object") continue;
    const { type, link } = entry as Record<string, unknown>;
    if (typeof type !== "string" || type.toLowerCase() !== "app") continue;
    const reject = (reason: AppCheck): null => {
      if (failures && failures.size < MAX_FAILURES) {
        const scheme = typeof link === "string" ? link.slice(0, 32).split(":")[0].toLowerCase() : "";
        failures.add((APP_SCHEMES.get(scheme) ?? "other") + "." + reason);
      }
      return null;
    };
    if (typeof link !== "string" || !link || link.length > 16_384 ||
      link !== link.trim() || /[\u0000-\u001f\u007f-\u009f#]/.test(link)) {
      reject("format");
      continue;
    }
    if (provider === "jingdong") {
      if (link.toLowerCase().startsWith(JD_APP_PREFIX) && link.length > JD_APP_PREFIX.length) {
        targets.push({ kind: "jd", url: link });
      } else reject("scheme");
    } else if (provider === "cainiao" && waybill && cp) {
      const kind = cainiaoTarget(link, waybill, cp, secret, reject);
      if (kind) targets.push({ kind, url: link });
    } else if (provider === "shunfeng" && waybill && cp) {
      // Match Pipi's SfAppLinks boundary; quick-app and webpage entries are not native App routes.
      const prefix = "com.sf-express://";
      if (link.toLowerCase().startsWith(prefix) && link.length > prefix.length) {
        targets.push({ kind: "sf", url: link });
      } else reject("scheme");
    }
  }
  return (["jd", "cainiao", "taobao", "alipay", "sf"] as const)
    .flatMap((kind) => targets.filter((target) => target.kind === kind));
}

import type { Cookie } from "scripting";
import type { PickupPlatform } from "../models";
import type { CabinetParcel } from "./fengchao-account";
import { sha256Hex } from "./scripting-data";
import { asPlainObject, cleanString } from "./value-guards";
import { writeDiagnostic } from "./logger";
import { deliverPlatformLoginReminder, removePlatformLoginReminder } from "./platform-login-reminders";

export const PLATFORM_SOURCES = ["cainiao", "jingdong", "pinduoduo", "fengchao"] as const;
export type ExpressPlatform = typeof PLATFORM_SOURCES[number];
export type IdentityPlatform = Extract<PickupPlatform, "cainiao" | "pinduoduo">;
export type WebPlatform = Exclude<ExpressPlatform, "fengchao">;

export const PLATFORM_NAMES: Record<ExpressPlatform, string> = {
  cainiao: "菜鸟",
  jingdong: "京东",
  pinduoduo: "拼多多",
  fengchao: "丰巢",
};

export type PlatformCookie = Readonly<Omit<Cookie, "expiresDate"> & { expiresAtMs?: number }>;

type AccountBase = Readonly<{
  generation: string;
  label: string;
  syncedAtMs?: number;
  fieldGeneration?: string;
  cainiaoLabelKind?: "nickname" | "identifier";
  pddLabelKind?: "nickname" | "identifier";
}>;

type WebCredentials = Readonly<{ kind: "web"; cookies: readonly PlatformCookie[]; pddPhoneTails?: readonly string[] }>;
export type CabinetCredentials = Readonly<{
  kind: "cabinet";
  token: string;
  flag: string;
  userAuth: string;
  mobile: string;
  clientIp: string;
  cabinetLinks?: readonly (Readonly<{ recordKey: string; parcel: CabinetParcel }>)[];
}>;
export type PlatformCredentials = WebCredentials | CabinetCredentials;

export type PlatformSession = AccountBase & Readonly<{
  state: "active";
  ownerKey: string;
  credentials: PlatformCredentials;
  lastDiscoveryAtMs?: number;
}>;

export type PlatformAccount = PlatformSession | AccountBase & Readonly<{
  state: "offline" | "expired";
  ownerKey?: string;
  fengchaoMobile?: string;
  remindOnExpiry?: boolean;
}>;

export type AccountStatus = AccountBase & Readonly<{ state: PlatformAccount["state"] }>;

export function platformRecoveryAction(platform?: ExpressPlatform): string {
  return platform === "fengchao" ? "重新验证" : "重新登录";
}

export function platformAccountSubtitle({ state, label, syncedAtMs }: AccountStatus, platform?: ExpressPlatform): string {
  if (state === "offline") return "尚未登录";
  // Older logins stored the generic prefix with the already-masked account.
  const savedLabel = cleanString(label);
  const name = savedLabel === "已登录账号" ? "" : savedLabel.replace(/^账号 (?=\*{4}.{4}$)/u, "");
  let detail = state === "expired" ? "请" + platformRecoveryAction(platform) : "尚未同步";
  if (state === "active" && syncedAtMs) {
    const time = new Date(syncedAtMs);
    if (Number.isFinite(time.getTime())) {
      const today = new Date(Date.now());
      const two = (part: number) => String(part).padStart(2, "0");
      const clock = `${two(time.getHours())}:${two(time.getMinutes())}`;
      detail = time.toDateString() === today.toDateString()
        ? clock : `${two(time.getMonth() + 1)}-${two(time.getDate())} ${clock}`;
      return `${name || "账号已脱敏"} · ${detail}`;
    }
  }
  return name ? `${name} · ${detail}` : detail;
}

const INITIAL: PlatformAccount = { state: "offline", generation: "", label: "" };

export const WEB_PLATFORMS = {
  cainiao: {
    login: "https://login.m.taobao.com/login.htm",
    families: ["taobao.com", "tmall.com", "cainiao.com", "alicdn.com", "alibaba.com", "tbcdn.cn", "mmstat.com"],
    sessionFamilies: ["taobao.com", "tmall.com", "cainiao.com"],
  },
  jingdong: {
    login: "https://plogin.m.jd.com/login/login?appid=0&returnurl=https%3A%2F%2Fhome.m.jd.com%2FmyJd%2Fnewhome.action",
    families: ["jd.com", "360buyimg.com"],
    sessionFamilies: ["jd.com"],
  },
  pinduoduo: {
    login: "https://mobile.yangkeduo.com/login.html",
    families: ["yangkeduo.com", "pinduoduo.com", "pinduoduo.net", "pddpic.com", "pddugc.com"],
    sessionFamilies: ["yangkeduo.com", "pinduoduo.com", "pinduoduo.net"],
  },
} as const;

function underDomain(host: string, domain: string): boolean {
  return host === domain || host.endsWith("." + domain);
}

export function trustedPlatformPage(platform: WebPlatform, value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !url.port &&
      WEB_PLATFORMS[platform].families.some((domain) => underDomain(url.hostname, domain));
  } catch {
    return false;
  }
}

function sessionCookieDomain(platform: WebPlatform, domain: string): boolean {
  const host = domain.toLowerCase().replace(/^\./, "");
  return WEB_PLATFORMS[platform].sessionFamilies.some((family) => underDomain(host, family));
}

export function providerCookies(platform: WebPlatform, cookies: readonly Cookie[]): PlatformCookie[] {
  return cookies.filter((cookie) => sessionCookieDomain(platform, cookie.domain)).map((cookie) => ({
    name: cookie.name,
    value: cookie.value,
    domain: cookie.domain,
    path: cookie.path,
    isSecure: cookie.isSecure,
    isHTTPOnly: cookie.isHTTPOnly,
    isSessionOnly: cookie.isSessionOnly,
    expiresAtMs: cookie.expiresDate?.getTime(),
  }));
}

export function cookieValue(cookies: readonly PlatformCookie[], name: string): string {
  return cookies.find((cookie) => cookie.name === name)?.value || "";
}

export function cookiesForURL(cookies: readonly PlatformCookie[], target: string, now = Date.now()): PlatformCookie[] {
  const url = new URL(target);
  return cookies.filter((cookie) => {
    const domain = cookie.domain.toLowerCase();
    return (domain.startsWith(".") ? underDomain(url.hostname, domain.slice(1)) : url.hostname === domain) &&
      (cookie.path === url.pathname ||
        url.pathname.startsWith(cookie.path.endsWith("/") ? cookie.path : cookie.path + "/")) &&
      (!cookie.expiresAtMs || cookie.expiresAtMs > now);
  }).sort((a, b) => b.path.length - a.path.length);
}

export function cookieHeader(cookies: readonly PlatformCookie[]): string {
  return cookies.filter(({ name, value }) => /^[!#$%&'*+.^_`|~\w-]+$/.test(name) && !/[;\r\n\0]/.test(value))
    .map(({ name, value }) => name + "=" + value).join("; ");
}

function accountKey(platform: ExpressPlatform): string {
  return "pipi.deliveries.platform.v1." + platform;
}

function maskedAccountLabel(platform: ExpressPlatform, identifier: string): string {
  const value = cleanString(identifier);
  if (!value) return "";
  if (platform === "fengchao" && /^1[3-9]\d{9}$/.test(value)) return value.slice(0, 3) + "****" + value.slice(-4);
  const characters = Array.from(value);
  if (platform === "jingdong") {
    return characters.length > 2 ? characters[0] + "****" + characters.at(-1) : "****";
  }
  if (characters.length > 6) {
    return characters.slice(0, 3).join("") + "****" + characters.slice(-3).join("");
  }
  return characters.length > 1 ? characters[0] + "****" + characters.at(-1) : "****";
}

function cainiaoAccountLabel(cookies: readonly PlatformCookie[]): string {
  const scoped = cookiesForURL(cookies, "https://h5api.m.taobao.com/h5/");
  for (const key of ["_nk_", "lgc", "tracknick"]) {
    const value = cookieValue(scoped, key);
    let decoded: string;
    try { decoded = decodeURIComponent(value); } catch { continue; }
    const mobile = decoded.trim().replace(/^(?:\+86|86)(?=1[3-9]\d{9}$)/, "");
    if (/^1[3-9]\d(?:\d{4}|\*{4})\d{4}$/.test(mobile)) return mobile.slice(0, 3) + "****" + mobile.slice(-4);
  }
  const userId = cookieValue(scoped, "unb");
  return /^\d{4,}$/.test(userId) ? "****" + userId.slice(-Math.min(4, userId.length - 2)) : "";
}

export function readPlatformAccount(platform: ExpressPlatform): PlatformAccount {
  const raw = Keychain.get(accountKey(platform));
  if (!raw) return INITIAL;
  const value = asPlainObject(JSON.parse(raw));
  if (!cleanString(value.generation) ||
    !["offline", "expired", "active"].includes(String(value.state))) {
    throw new Error("Invalid saved platform account");
  }
  if (value.state === "active") {
    const credentials = asPlainObject(value.credentials);
    const valid = platform === "fengchao"
      ? credentials?.kind === "cabinet" && cleanString(credentials.token) && cleanString(credentials.mobile)
      : credentials?.kind === "web" && Array.isArray(credentials.cookies) && credentials.cookies.length > 0;
    if (!valid) throw new Error("Invalid saved platform account");
  }
  const account = value as PlatformAccount;
  if (platform !== "cainiao" || account.cainiaoLabelKind === "nickname" || account.cainiaoLabelKind === "identifier") {
    return account;
  }
  const label = account.state === "active" && account.credentials.kind === "web"
    ? cainiaoAccountLabel(account.credentials.cookies) : "";
  return { ...account, label, cainiaoLabelKind: "identifier" };
}

const listeners = new Set<(platform: ExpressPlatform) => void>();

export function onPlatformAccountsChanged(listener: (platform: ExpressPlatform) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

// One synchronous turn shares the Keychain read and parse behind display-only session checks. Every saved
// account change forgets it before writing; a change made by another runtime is read from the next turn.
const accountsInTurn = new Map<ExpressPlatform, PlatformAccount>();

function forgetSessionsInTurn(): void {
  accountsInTurn.clear();
}

function saveAccount(platform: ExpressPlatform, account: PlatformAccount): void {
  forgetSessionsInTurn();
  if (!Keychain.set(accountKey(platform), JSON.stringify(account), {
    accessibility: "first_unlock_this_device",
    synchronizable: false,
  })) throw new Error("Unable to save platform account");
  for (const listener of listeners) listener(platform);
}

export function accountStatus(platform: ExpressPlatform): AccountStatus {
  const { generation, label, syncedAtMs, state } = readPlatformAccount(platform);
  return { generation, label, syncedAtMs, state };
}

export function platformSession(platform: ExpressPlatform): PlatformSession | null {
  const account = readPlatformAccount(platform);
  return account.state === "active" ? account : null;
}

export function platformFieldGeneration(account: AccountBase): string {
  return account.fieldGeneration || account.generation;
}

export function currentPlatformSession(
  platform: ExpressPlatform, expected: string, allowExpired = false,
): PlatformSession | null {
  const account = readPlatformAccount(platform);
  if ((allowExpired ? platformFieldGeneration(account) : account.generation) !== expected) return null;
  if (account.state === "active") return account;
  if (allowExpired && account.state === "expired") {
    return { ...account, state: "active", ownerKey: account.ownerKey || "", credentials: { kind: "web", cookies: [] } };
  }
  return null;
}

/** The display-only form of currentPlatformSession: checks made in one synchronous turn share one read. */
export function currentPlatformSessionInTurn(
  platform: ExpressPlatform, expected: string, allowExpired = false,
): PlatformSession | null {
  let account = accountsInTurn.get(platform);
  if (account === undefined) {
    account = readPlatformAccount(platform);
    accountsInTurn.set(platform, account);
    void Promise.resolve().then(forgetSessionsInTurn);
  }
  if ((allowExpired ? platformFieldGeneration(account) : account.generation) !== expected) return null;
  if (account.state === "active") return account;
  if (allowExpired && account.state === "expired") {
    return { ...account, state: "active", ownerKey: account.ownerKey || "", credentials: { kind: "web", cookies: [] } };
  }
  return null;
}

export function savePlatformLogin(
  platform: ExpressPlatform,
  expected: string,
  credentials: PlatformCredentials,
  identifier: string,
  nickname = "",
): boolean {
  const previous = readPlatformAccount(platform);
  if (previous.generation !== expected) {
    writeDiagnostic("platform.account.changed", { sourceProvider: platform, result: "stale", stage: "login" });
    return false;
  }
  const pdd = platform === "pinduoduo";
  const confirmedName = pdd ? pddProfileName(nickname) : cleanString(nickname);
  const cainiao = platform === "cainiao" && credentials.kind === "web";
  const ownerKey = sha256Hex(platform + ":" + identifier);
  const retainedFields = cainiao && previous.state === "expired" && previous.ownerKey === ownerKey
    ? platformFieldGeneration(previous) : "";
  saveAccount(platform, {
    state: "active",
    generation: UUID.string(),
    ...(retainedFields ? { fieldGeneration: retainedFields } : {}),
    ownerKey,
    label: confirmedName || (cainiao ? cainiaoAccountLabel(credentials.cookies) : maskedAccountLabel(platform, identifier)),
    ...(cainiao ? { cainiaoLabelKind: confirmedName ? "nickname" : "identifier" } : {}),
    ...(pdd ? { pddLabelKind: confirmedName ? "nickname" : "identifier" } : {}),
    credentials,
  });
  if (previous.state === "expired") void removePlatformLoginReminder(platform, previous.generation);
  // D117: one line per sign-in, sign-out or expiry; no account label, cookie or identifier.
  writeDiagnostic("platform.account.changed", { sourceProvider: platform, result: "login" });
  return true;
}

function endPlatformLogin(platform: ExpressPlatform, expected: string, expired: boolean): Promise<void> | null {
  const current = readPlatformAccount(platform);
  if (current.generation !== expected || current.state === "offline" || (expired && current.state !== "active")) return null;
  const fengchaoMobile = current.state === "active" && current.credentials.kind === "cabinet"
    ? current.credentials.mobile : current.state === "expired" ? current.fengchaoMobile : undefined;
  saveAccount(platform, {
    state: expired ? "expired" : "offline",
    generation: expired ? current.generation : UUID.string(),
    ...(expired ? { remindOnExpiry: true, fieldGeneration: current.fieldGeneration } : {}),
    label: expired ? current.label : "",
    ...(expired && "ownerKey" in current && current.ownerKey ? { ownerKey: current.ownerKey } : {}),
    ...(expired && current.cainiaoLabelKind ? { cainiaoLabelKind: current.cainiaoLabelKind } : {}),
    ...(expired && platform === "fengchao" && fengchaoMobile ? { fengchaoMobile } : {}),
  });
  writeDiagnostic("platform.account.changed", { sourceProvider: platform, result: expired ? "expired" : "logout" },
    expired ? "warning" : "info");
  if (expired) return deliverPlatformLoginReminder(platform, expected);
  if (current.state === "expired") return removePlatformLoginReminder(platform, expected);
  return Promise.resolve();
}

export function clearPlatformLogin(platform: ExpressPlatform, expected: string, expired = false): boolean {
  return endPlatformLogin(platform, expected, expired) !== null;
}

export async function expirePlatformLogin(platform: ExpressPlatform, expected: string): Promise<void> {
  await endPlatformLogin(platform, expected, true);
}

export function saveCainiaoNickname(generation: string, nickname: string): boolean {
  const current = currentPlatformSession("cainiao", generation);
  if (!current || !nickname.trim()) return false;
  saveAccount("cainiao", { ...current, label: nickname.trim(), cainiaoLabelKind: "nickname" });
  return true;
}

export function needsJdNickname(label: string): boolean {
  return !label || label === "京东用户" || label === "已登录账号" || /\*{4}/.test(label);
}

export function saveJdNickname(generation: string, nickname: string): void {
  const current = currentPlatformSession("jingdong", generation);
  const name = cleanString(nickname);
  if (current && needsJdNickname(current.label) && !needsJdNickname(name) && name.length <= 80) {
    saveAccount("jingdong", { ...current, label: name });
  }
}

function pddProfileName(raw: unknown): string {
  const name = cleanString(raw);
  return name !== "游客" && name.length <= 80 ? name : "";
}

export function needsPddNickname({ label, pddLabelKind }: PlatformSession): boolean {
  if (pddLabelKind) return pddLabelKind === "identifier";
  return !label || label === "已登录账号" || /^(?:账号 )?.{0,3}\*{4}.{0,3}$/u.test(label);
}

export function savePddNickname(generation: string, nickname: unknown): void {
  const current = currentPlatformSession("pinduoduo", generation);
  const name = pddProfileName(nickname);
  if (current && needsPddNickname(current) && name) {
    saveAccount("pinduoduo", { ...current, label: name, pddLabelKind: "nickname" });
  }
}

export function replacePlatformCookies(
  platform: WebPlatform, generation: string, previous: readonly PlatformCookie[], cookies: readonly PlatformCookie[],
): boolean {
  const current = currentPlatformSession(platform, generation);
  if (current?.credentials.kind !== "web") return false;
  if (JSON.stringify(current.credentials.cookies) !== JSON.stringify(previous)) return false;
  if (JSON.stringify(previous) !== JSON.stringify(cookies)) {
    saveAccount(platform, { ...current, credentials: { ...current.credentials, kind: "web", cookies } });
  }
  return true;
}

export function pddQueryPhoneTails(ownerKey: string, supplied: string | undefined, bound: readonly string[],
  session: PlatformSession | null, fetched: readonly string[] = [], extension = ""): string[] {
  const cached = ownerKey && session?.ownerKey === ownerKey && session.credentials.kind === "web"
    ? [...fetched, ...(session.credentials.pddPhoneTails || [])] : [];
  return [...new Set([supplied?.trim() || "", extension, ...cached, ...bound].filter(tail => /^\d{4}$/.test(tail)))];
}

export function savePddPhoneTails(generation: string, tails: readonly string[]): void {
  const current = currentPlatformSession("pinduoduo", generation);
  if (current?.credentials.kind !== "web") return;
  const normalized = [...new Set(tails.filter(tail => /^\d{4}$/.test(tail)))];
  if (!normalized.length) return;
  const existing = current.credentials.pddPhoneTails || [];
  const merged = [...new Set([...normalized, ...existing])].slice(0, 16);
  if (JSON.stringify(merged) !== JSON.stringify(existing)) {
    saveAccount("pinduoduo", { ...current, credentials: { ...current.credentials, pddPhoneTails: merged } });
  }
}

export function notePlatformSync(
  platform: ExpressPlatform, generation: string, atMs: number,
  fields: { discovery?: boolean; cabinetLinks?: CabinetCredentials["cabinetLinks"] } = {},
): boolean {
  const current = currentPlatformSession(platform, generation);
  if (!current) return false;
  if (!current.syncedAtMs || current.syncedAtMs < atMs || fields.discovery || fields.cabinetLinks) {
    const credentials = current.credentials.kind === "cabinet" && fields.cabinetLinks
      ? { ...current.credentials, cabinetLinks: fields.cabinetLinks } : current.credentials;
    saveAccount(platform, {
      ...current, credentials, syncedAtMs: Math.max(current.syncedAtMs || 0, atMs),
      ...(fields.discovery ? { lastDiscoveryAtMs: atMs } : {}),
    });
  }
  return true;
}

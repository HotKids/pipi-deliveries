import type { DeliveryEstimateOrigin, ParcelHandoffRecord, PddParcelImport, Shipment, TimelinePackage, TrackNode } from "../models";
import { formatCjkSpacing } from "./cjk-spacing";
import { platformPickupCode } from "./fengchao-account";
import { trustedPlatformPage, type ExpressPlatform } from "./platform-accounts";
import { sha256Hex } from "./scripting-data";
import { isNonEventDetail, normalizeWaybill, parseListEventTime, parseProviderTime, usableTimedTracks } from "./status";
import { exactStructuredSemantic } from "./status-labels";
import { normalizeTimelineSlot, TIMELINE_SLOT } from "./timeline-slot";
import { cainiaoProductImageURL, pddProductImageURL } from "./product-image-url";
import { asPlainObject, cleanScalarText, firstCleanScalarText, isPlainObject, type JsonObject } from "./value-guards";

export type PddTrace = Readonly<{ time: string; info: string; traceStatusTip?: string }>;

export type PddOrderPhones = Readonly<{ privacyExtension?: string; recipientTail?: string }>;

export type PlatformParcel = PddOrderPhones & Readonly<{
  pddDetails?: PddParcelImport["details"];
  courierPhone?: string;
  source: ExpressPlatform;
  waybill: string;
  orderIds?: readonly string[];
  taobaoTradeId?: string;
  jdOrder?: { id: string; generation: string };
  shippingId?: string;
  title?: string;
  cainiaoTitleRank?: number;
  estimate?: string;
  estimateOrigin?: "tb";
  shippedAt?: string;
  code?: string;
  name?: string;
  address?: string;
  carrierCode?: string;
  carrierName?: string;
  stationDispatch?: boolean;
  stationArrivedAtMs?: number;
  unnumbered?: boolean;
  taken?: boolean;
  takenAtMs?: number;
  productImageURL?: string;
  traces?: readonly PddTrace[];
}>;

export function pddOrderPageId(orderId?: unknown): string {
  return typeof orderId === "string" && /^[0-9]{6}-[0-9]{8,24}$/.test(orderId) ? orderId : "";
}

export function hasSavedPddOrderHistory(shipment: Shipment, waybill: string, shippedAtMs: number): boolean {
  return !!shipment.manualTimelines?.some(row => normalizeTimelineSlot(row.provider) === TIMELINE_SLOT.PDD_H5 &&
    normalizeWaybill(row.waybill) === waybill && pddOrderHistoryComplete(row, shippedAtMs));
}

// A carrier history can have many scans without including any of the order stages.
export function pddOrderHistoryComplete(timeline: TimelinePackage | null | undefined, shippedAtMs: number): boolean {
  if (!timeline || !shippedAtMs) return !!timeline?.complete;
  const dispatch = Math.floor(shippedAtMs / 1000);
  const times = usableTimedTracks(timeline.tracks).map(track => Math.floor(track.timeMs! / 1000));
  return times.some(time => time > 0 && time < dispatch) && times.some(time => time >= dispatch);
}

export function pddTimelineFromTraces(
  waybill: string,
  courierCode: string,
  companyName: string,
  traces: readonly PddTrace[] | undefined,
  now: number,
  rawCourierCode?: string,
): TimelinePackage | null {
  if (!traces?.length || !waybill) return null;
  const seen = new Set<string>();
  const tracks: TrackNode[] = [];
  for (const item of traces.slice(0, 100)) {
    const rawTime = cleanScalarText(item?.time).replace(/[./]/g, "-").replace("T", " ");
    const timeText = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(rawTime) ? `${rawTime}:00` : rawTime;
    const timeMs = parseProviderTime(timeText);
    const detail = cleanScalarText(item?.info).replace(/\s+/g, " ").slice(0, 2_000);
    const key = `${timeText}\u0000${detail}`;
    if (timeMs == null || !detail || isNonEventDetail(detail) || seen.has(key)) continue;
    seen.add(key);
    tracks.push({
      timeText,
      timeMs,
      detail,
      statusCode: "",
      raw: { _pipiStatusSource: "pdd_h5", ...(item.traceStatusTip ? { traceStatusTip: item.traceStatusTip } : {}) },
    });
  }
  tracks.sort((left, right) => (right.timeMs || 0) - (left.timeMs || 0));
  const timed = usableTimedTracks(tracks);
  if (!timed.length) return null;
  // Only the latest timed node owns the current title. Earlier headings describe past stages.
  const semantic = exactStructuredSemantic(cleanScalarText(timed[0].raw.traceStatusTip)) || "UNKNOWN";
  return {
    provider: TIMELINE_SLOT.PDD_H5,
    structuredStatus: semantic !== "UNKNOWN",
    complete: timed.length >= 2,
    waybill,
    ...(rawCourierCode ? { rawCourierCode } : {}),
    courierCode,
    companyName,
    semantic,
    statusEventAtMs: semantic === "UNKNOWN" ? null : timed[0].timeMs,
    latestTimeText: timed[0].timeText,
    latestDetail: timed[0].detail,
    tracks,
    successAtMs: now,
  };
}

export function pddParcelDetailPath(shippingId: string, waybill: string): string {
  if (!/^[1-9][0-9]{0,19}$/.test(shippingId) || !/^[A-Z0-9]{6,64}$/.test(waybill)) return "";
  return "/psnl_goods_help.html?_t_module_name=assistant_waybill" +
    "&shipping_id=" + shippingId + "&tracking_number=" + waybill;
}

export function pddOrderDetailPath(orderId: string): string {
  const order = pddOrderPageId(orderId);
  return order ? "/psnl_goods_help.html?_t_module_name=goods_express&order_sn=" + order : "";
}

const PDD_APP_ORIGIN = "pinduoduo://com.xunmeng.pinduoduo";

export function pddParcelAppURL(parcel: PddParcelImport | undefined, waybill: string): string {
  // Imports retain the shipping ID only for a single associated order.
  if (!parcel?.ownerKey || !parcel.orderId || !parcel.shippingId) return "";
  return pddParcelNativeAppURL(parcel.shippingId, waybill, parcel.orderId);
}

export function pddParcelNativeAppURL(shippingId: string, waybill: string, orderId?: string): string {
  const byBill = pddParcelDetailPath(shippingId, waybill);
  if (!byBill) return "";
  const byOrder = pddOrderDetailPath(orderId || "");
  return PDD_APP_ORIGIN + (byOrder ? byOrder + "&fold=n" : byBill);
}

export function objectList(value: unknown): JsonObject[] {
  return Array.isArray(value) ? value.filter(isPlainObject) : [];
}

export function cainiaoPackageRows(value: JsonObject): JsonObject[] | undefined {
  for (const key of ["packages", "sendPackages", "packageList", "list", "result", "items"]) {
    if (Array.isArray(value[key])) return objectList(value[key]);
  }
}

const ORDER_KEYS = ["tbOrderId", "tb_order_id", "tradeId", "trade_id", "orderId", "order_id",
  "bizOrderId", "biz_order_id", "orderCode", "order_code"];
const CN_RECIPIENT_TERMINAL = /^(?:SIGN|SIGNED|CANCEL|CANCELLED|CANCELED|REJECT|RETURN|LOST|CLOSED|CLOSE|已签收|已取件|已取出|已取消|已退回|已关闭)$/i;
const CN_RECIPIENT_TAKEN = /^(?:SIGN|SIGNED|已签收|已取件|已取出)$/i;
const CHINA_OFFSET = 8 * 3_600_000;
const DAY = 86_400_000;

function cainiaoStationDispatch(statuses: readonly string[]): boolean {
  return statuses.some(status => ["STA_DELIVERING", "驿站派送中", "待上门", "待上门派送"].includes(status));
}

function chinaDay(time: number): number {
  return Math.floor((time + CHINA_OFFSET) / DAY) * DAY;
}

const ESTIMATE_WEEKDAY_PART = "(?:\\s*[（(]?(?:周|星期)[一二三四五六日天][)）]?)?";
const ESTIMATE_NON_DATE_UNIT_NO_RI =
  "(?:(?:个\\s*)?(?:天|小时|时|点|分钟|分|秒|周|工作日|自然日)|元|块|折|%|(?:kg|g|ml|l|cm|mm|m)(?![a-z]))";
const ESTIMATE_NON_DATE_UNIT_PART = `(?:日|号|${ESTIMATE_NON_DATE_UNIT_NO_RI})`;
const ESTIMATE_DATE_PREFIX = "(?<![:\\d/.])(?<![¥￥]\\s*)";
const ESTIMATE_RELATIVE_DAY = "明早(?:上)?|今明两[天日]|今天|今日|明天|明日|次日|后天";
// Disambiguate only the join between complete dates. Keep source offsets for display.
const ESTIMATE_DATE_ENDPOINT = `(?:(?:\\d{4}[-/.年])?(?:0?[1-9]|1[0-2])(?:[-.月]|\\s*/\\s*)(?:0?[1-9]|[12]\\d|3[01])(?:\\s*[日号])?|${ESTIMATE_RELATIVE_DAY})`;
const ESTIMATE_DATE_JOIN = new RegExp(
  `(?<![¥￥:\\d/.-])(${ESTIMATE_DATE_ENDPOINT}${ESTIMATE_WEEKDAY_PART}\\s*)-(?=\\s*${ESTIMATE_DATE_ENDPOINT}(?![:\\d/.-]|\\s*${ESTIMATE_NON_DATE_UNIT_NO_RI}))`,
  "gi",
);
function estimateDateScan(text: string): string {
  if (!text.includes("-")) return text;
  const scan = text.replace(ESTIMATE_DATE_JOIN, "$1至"); // cjk-spacing-raw
  return /(?<![\d\/.-])\d{1,2}-\d{1,2}-\d{1,2}(?![\d\/.:月])/u.test(scan) ? "" : scan;
}

const ESTIMATE_DAY_RE = new RegExp(
  `(?:(?<rel>${ESTIMATE_RELATIVE_DAY}|(?<![今明])(?:今晚|今|明)(?=\\s*[-~～至到—―–])|(?<=[-~～至到—―–]\\s*)明(?![天日早晚夜年]))(?<relwk>${ESTIMATE_WEEKDAY_PART})` +
    `|${ESTIMATE_DATE_PREFIX}(?<yyr>\\d{4})\\s*[年/\\-.]\\s*(?<ymo>\\d{1,2})(?:\\s*月\\s*(?<yd1>\\d{1,2})\\s*[日号]?|[/\\-.](?<yd2>\\d{1,2})(?![:\\d/.]|\\s*${ESTIMATE_NON_DATE_UNIT_NO_RI})(?:\\s*[日号])?)(?<ywk>${ESTIMATE_WEEKDAY_PART})` +
    `|${ESTIMATE_DATE_PREFIX}(?<mo>\\d{1,2})(?:\\s*月\\s*(?<md>\\d{1,2})\\s*[日号]?|\\s*/\\s*(?<sd>\\d{1,2})(?![:\\d/]|\\s*${ESTIMATE_NON_DATE_UNIT_NO_RI})(?:\\s*(?<sri>[日号]))?|-(?<dd>\\d{1,2})(?![:\\d/-]|\\s*${ESTIMATE_NON_DATE_UNIT_NO_RI})(?:\\s*(?<dri>[日号]))?|\\.(?<pd>\\d{1,2})(?![:\\d/.]|\\s*${ESTIMATE_NON_DATE_UNIT_PART}))(?<wk>${ESTIMATE_WEEKDAY_PART})` +
    `|(?<=(?<qualifier>最晚|最迟|最快))\\s*(?<shortDay>\\d{1,2})\\s*[日号](?!\\s*内)${ESTIMATE_WEEKDAY_PART})` +
    `(?:\\s*[-~～至到—―–]\\s*(?<endDay>\\d{1,2})(?:\\s*[日号](?!\\s*内)|(?=\\s*(?:[（(]|(?:周|星期)[一二三四五六日天]|送达|[，,]|$)))${ESTIMATE_WEEKDAY_PART})?`,
  "gi",
);
const ESTIMATE_CLOCK = "(?:(?:凌晨|早上|上午|中午|下午|傍晚|晚上|夜间|今晚|今夜)\\s*)?(?:(?:[01]?\\d|2[0-3])(?::[0-5]\\d|\\s*[点时](?:\\s*[0-5]?\\d\\s*分?|\\s*半)?)|24(?::00|\\s*[点时]))";
const ESTIMATE_UNDATED_CLOCK_RE = new RegExp(
  `^预计\\s*(?:${ESTIMATE_CLOCK}(?:\\s*[-~～至到—―–]\\s*${ESTIMATE_CLOCK})?\\s*前?|(?:中午|傍晚|午夜|凌晨)\\s*前)\\s*送达$`,
);

function resolveMonthDay(yearRaw: string | undefined, month: number, date: number, observed: number): number | null {
  let year = yearRaw ? Number(yearRaw) : new Date(observed).getUTCFullYear();
  let arrival = Date.UTC(year, month - 1, date);
  if (!yearRaw && arrival < observed - 10 * DAY) arrival = Date.UTC(++year, month - 1, date);
  const resolved = new Date(arrival);
  if (resolved.getUTCMonth() !== month - 1 || resolved.getUTCDate() !== date) return null;
  return arrival;
}

function formatMonthDayLabel(arrival: number): string {
  const date = new Date(arrival);
  return (date.getUTCMonth() + 1) + "月" + date.getUTCDate() + "日";
}

function formatRelativeOrMonthDayLabel(arrival: number, today: number): string {
  const diffDays = Math.round((arrival - today) / DAY);
  if (diffDays === 0) return "今天";
  if (diffDays === 1) return "明天";
  if (diffDays === 2) return "后天";
  return formatMonthDayLabel(arrival);
}

type EstimateDayToken = Readonly<{
  match: RegExpExecArray;
  arrivals: readonly number[];
  isRelative: boolean;
}>;

function estimateTokenLabel(token: EstimateDayToken, today: number): string {
  const relative = token.match.groups?.rel;
  const label = formatRelativeOrMonthDayLabel(token.arrivals[0]!, today);
  if (relative?.startsWith("今明")) return label + "至" + formatRelativeOrMonthDayLabel(token.arrivals[1]!, today);
  if (relative === "今晚") return label + "晚上";
  return relative?.startsWith("明早") ? label + "早上" : label;
}

function isDayCountRangeMatch(day: RegExpExecArray): boolean {
  const groups = day.groups ?? {};
  if (!groups.dd || !groups.dri) return false;
  const first = Number(groups.mo);
  const second = Number(groups.dd);
  return first >= 1 && first <= 7 && second >= 1 && second <= 7 && first < second;
}

function resolveDayOfMonth(anchor: number, day: number, earlier: boolean): number | null {
  const first = new Date(anchor);
  let month = first.getUTCMonth();
  if (earlier && day > first.getUTCDate()) month--;
  if (!earlier && day < first.getUTCDate()) month++;
  const value = Date.UTC(first.getUTCFullYear(), month, day);
  return new Date(value).getUTCDate() === day ? value : null;
}

function resolveEstimateDay(day: RegExpExecArray, observed: number, anchor?: number): EstimateDayToken | null {
  const groups = day.groups ?? {};
  let start: number | null;
  if (groups.shortDay) {
    if (anchor == null) return null;
    start = resolveDayOfMonth(anchor, Number(groups.shortDay), groups.qualifier === "最快");
    if (start == null) return null;
  } else if (groups.rel) {
    const offset = groups.rel.startsWith("明") || groups.rel.startsWith("今明") || groups.rel === "次日"
      ? 1
      : groups.rel === "后天"
        ? 2
        : 0;
    start = observed + offset * DAY;
  } else {
    const month = Number(groups.ymo || groups.mo);
    const date = Number(groups.yd1 || groups.yd2 || groups.md || groups.sd || groups.dd || groups.pd);
    start = resolveMonthDay(groups.yyr, month, date, observed);
    if (start == null) return null;
  }
  const arrivals = groups.rel?.startsWith("今明") ? [observed, start] : [start];
  if (groups.endDay) {
    const end = resolveDayOfMonth(start, Number(groups.endDay), false);
    if (end == null) return null;
    arrivals.push(end);
  }
  return { match: day, arrivals, isRelative: Boolean(groups.rel) };
}

export const MAX_ESTIMATE_LENGTH = 120;
const ESTIMATE_DURATION_DAYS_RE =
  /(?<![:\d月/-])(?:\d{1,2}\s*[-~～至到—―–]\s*)?\d{1,2}\s*(?:个)?(?:天|日|号|工作日|自然日)/gu;
const ESTIMATE_DURATION_HOURS_RE =
  /(?<![:\d])(?:\d{1,2}\s*[-~～至到—―–]\s*)?\d{1,2}\s*(?:个)?(?:小时|分钟)/gu;
const ESTIMATE_TIME_OF_DAY_RE =
  new RegExp(`(?<!\\d)${ESTIMATE_CLOCK}(?!\\d)|中午|傍晚|午夜|凌晨`, "gu");
const ESTIMATE_PHONE_OR_LONG_DIGITS_PATTERN = "(?:\\d{3,4}-\\d{5,}|\\d{5,})";
const ESTIMATE_PHONE_OR_LONG_DIGITS_RE = new RegExp(ESTIMATE_PHONE_OR_LONG_DIGITS_PATTERN, "u");
const ESTIMATE_NON_DELIVERY_ACTION_RE =
  /(?:发货|揽收|发出|出库|处理|审核|揽件|寄出|配货|打包|清关|退回|退款|售后|联系|详询|客服)/u;
const ESTIMATE_PURE_PRE_COMMA_RESIDUE_RE = /(?:将于|于|在|内|左右|前后|前|[-~～至到—―–]|\s)+/gu;
export const ESTIMATE_BEFORE_DISQUALIFIER_PATTERN =
  "(?:(?:如|若|万一|超过|逾期|晚于|力争|争取|尽量|努力|原|(?:变更|改期|调整)前)\\s*$|(?:如|若|万一)\\s*(?:遇|未能|未按时|无法|不能|延误|延迟|受阻|超时|逾期)|(?:超过|逾期|晚于)|(?:无法|未能|不能|未按|没能|难以))";
const ESTIMATE_BEFORE_DISQUALIFIER_RE = new RegExp(ESTIMATE_BEFORE_DISQUALIFIER_PATTERN, "u");
const ESTIMATE_SPAN_DISQUALIFIER_PATTERN =
  "(?:未(?:送达|到达|抵达)|无法|未能|不能|未按|没能|难以|取消|不再|暂不|待定|未知|另行通知|力争|争取|尽量|努力|超过|逾期|晚于|万一|(?:如|若)(?!今|期|常|无意外|约|实|初|旧))";
const ESTIMATE_SPAN_DISQUALIFIER_RE = new RegExp(ESTIMATE_SPAN_DISQUALIFIER_PATTERN, "u");
const ESTIMATE_ALLOWED_AFTER_PREFIX_PATTERN = "\\s*(?:如有疑问|如需|[（(]?如遇)";
export const ESTIMATE_AFTER_DISQUALIFIER_PATTERN =
  `^(?:${ESTIMATE_ALLOWED_AFTER_PREFIX_PATTERN}|(?!${ESTIMATE_ALLOWED_AFTER_PREFIX_PATTERN}))[\\s\\S]*?(?:${ESTIMATE_SPAN_DISQUALIFIER_PATTERN})`;
const ESTIMATE_AFTER_DISQUALIFIER_RE = new RegExp(ESTIMATE_AFTER_DISQUALIFIER_PATTERN, "u");
const ESTIMATE_SHORT_BOUNDS = /最快\s*\d{1,2}\s*[日号]\s*[，,]\s*(?:最晚|最迟)\s*\d{1,2}\s*[日号]\s*送达/u.source;
const ESTIMATE_COMPOUND_PREFIX = /预计(?<pre>(?:(?!预计)[^，,\r\n"<>。；;]){1,40}?)(?:送达)?[，,]\s*/u.source;
const PRIMARY_ESTIMATE_SINGLE = /预计(?:(?!预计)[^，,\r\n"<>。；;]){1,70}?送达/u.source;
export const ESTIMATE_FORECAST_CAPTURE_PATTERN =
  ESTIMATE_COMPOUND_PREFIX + `(?:${ESTIMATE_SHORT_BOUNDS}|` +
  "(?:最晚|最迟|最快|(?:(?:变更|改期|调整)后\\s*)?预计)" +
  `(?!(?:(?!送达)[^，,\\r\\n"<>。；;])*(?:${ESTIMATE_SPAN_DISQUALIFIER_PATTERN}|${ESTIMATE_PHONE_OR_LONG_DIGITS_PATTERN}))` +
  `[^，,\\r\\n"<>。；;]{1,50}?送达)|${PRIMARY_ESTIMATE_SINGLE}`;
const PRIMARY_ESTIMATE_SINGLE_RE = new RegExp(`^${PRIMARY_ESTIMATE_SINGLE}$`, "u");
const COMPOUND_ESTIMATE = ESTIMATE_COMPOUND_PREFIX +
  String.raw`(?<post>${ESTIMATE_SHORT_BOUNDS}|(?:最晚|最迟|最快)(?:(?!预计)[^，,\r\n"<>。；;]){1,50}?送达)`;
const COMPOUND_ESTIMATE_LATEST_RE = new RegExp(`^${COMPOUND_ESTIMATE}$`, "u");
const MULTI_YUJI_SPLIT_RE = /[，,]\s*(?:(?:变更|改期|调整)后\s*)?(?=预计)/u;
const ESTIMATE_WRAP_DATE =
  "(?<![0-9])(?:[0-9]{1,2}[ \\t]*[-/.][ \\t]*[0-9]{1,2}|(?:[0-9]{1,2}[ \\t]*月[ \\t]*)?[0-9]{1,2}[ \\t]*日(?:[ \\t]*-[ \\t]*[0-9]{1,2}[ \\t]*日)?)";
const ESTIMATE_WRAP_CLOCK =
  "(?<![0-9])[0-9]{1,2}(?::[0-9]{2}|[ \\t]*点(?:[0-9]{1,2}分?|半)?)";
const ESTIMATE_WRAP_WORD = "上午|中午|下午|傍晚|晚上|凌晨|午夜|之前|前";
const ESTIMATE_WRAP_GAP = "[ \\t\\u3000\\u00a0]*[\\r\\n]+[ \\t\\u3000\\u00a0]*";
const ESTIMATE_WRAP_TRAILING = "[ \\t\\u3000\\u00a0\\r\\n]*";
const ESTIMATE_WRAP_BOUNDARY = "[\\r\\n。，；！？、.,;!?]";
const WRAP_BEFORE_DELIVERY_RE = new RegExp(
  `(${ESTIMATE_WRAP_DATE}|${ESTIMATE_WRAP_CLOCK}|${ESTIMATE_WRAP_WORD})` +
    `${ESTIMATE_WRAP_GAP}(送达)(?:${ESTIMATE_WRAP_TRAILING}(?![\\s\\S])|(?=${ESTIMATE_WRAP_BOUNDARY}))`,
  "gu",
);
const PRIMARY_ESTIMATE_SCAN_RE = new RegExp(`${COMPOUND_ESTIMATE}|${PRIMARY_ESTIMATE_SINGLE}`, "gu");

export function jsForecastMatchesFunction(fnName = "pipiForecastMatches"): string {
  return (
    `function ${fnName}(s){` +
    `if(typeof s!=='string'||!s.includes('预计')||!s.includes('送达'))return [];` +
    `s=s.replace(${WRAP_BEFORE_DELIVERY_RE},'$1$2');` +
    `var pattern=new RegExp(${JSON.stringify(ESTIMATE_FORECAST_CAPTURE_PATTERN)},'g'),` +
    `badBefore=new RegExp(${JSON.stringify(ESTIMATE_BEFORE_DISQUALIFIER_PATTERN)}),` +
    `badAfter=new RegExp(${JSON.stringify(ESTIMATE_AFTER_DISQUALIFIER_PATTERN)}),` +
    `m,kept=[];` +
    `while((m=pattern.exec(s))!==null){` +
    `var pre=s.slice(0,m.index).split(/[，,。；;\\r\\n]/).pop()||'';` +
    `var post=s.slice(m.index+m[0].length).split(/[，,。；;\\r\\n]/,1)[0]||'';` +
    `if(m[0].length<=${MAX_ESTIMATE_LENGTH}&&!badBefore.test(pre)&&!badAfter.test(post))kept.push(m[0].trim());` +
    `}return kept;}`
  );
}

function isPureForecastPreComma(preComma: string): boolean {
  const trimmed = estimateDateScan(preComma.replace(/送达\s*$/u, "").trim());
  if (
    !trimmed ||
    ESTIMATE_NON_DELIVERY_ACTION_RE.test(trimmed) ||
    ESTIMATE_PHONE_OR_LONG_DIGITS_RE.test(trimmed) ||
    ESTIMATE_SPAN_DISQUALIFIER_RE.test(trimmed)
  ) {
    return false;
  }
  const hasDateOrDuration =
    Array.from(trimmed.matchAll(ESTIMATE_DAY_RE)).length > 0 ||
    Array.from(trimmed.matchAll(ESTIMATE_DURATION_DAYS_RE)).length > 0 ||
    Array.from(trimmed.matchAll(ESTIMATE_DURATION_HOURS_RE)).length > 0;
  if (!hasDateOrDuration) return false;
  const stripped = trimmed
    .replace(ESTIMATE_DAY_RE, " ")
    .replace(ESTIMATE_DURATION_DAYS_RE, " ")
    .replace(ESTIMATE_DURATION_HOURS_RE, " ")
    .replace(ESTIMATE_TIME_OF_DAY_RE, " ")
    .replace(ESTIMATE_PURE_PRE_COMMA_RESIDUE_RE, "");
  return stripped.length === 0;
}

function hasConditionalEstimateClause(text: string): boolean {
  return ESTIMATE_SPAN_DISQUALIFIER_RE.test(text);
}

export function isCainiaoProbability(text: unknown): boolean {
  return typeof text === "string" && /^(?:100|[1-9]?[0-9])%[ \t]*概率[ \t]*(?:今天|明天|后天)[ \t]*到(?:代收点|菜鸟驿站)$/u.test(text);
}

export function deliveryEstimateOrigin(payload: JsonObject): DeliveryEstimateOrigin | undefined {
  const origin = payload.deliveryEstimateSource;
  if (origin !== "moto" && origin !== "tb" && origin !== "cn" && origin !== "jd" && origin !== "pdd") return;
  if (typeof payload.deliveryEstimate !== "string" || !payload.deliveryEstimate.trim() ||
      (payload.orderSubject && origin !== "jd") || (isCainiaoProbability(payload.deliveryEstimate) && origin !== "cn")) return;
  return origin;
}

// Compare the priority at the later observation, without moving the selected forecast's clock.
export function preferIncomingEstimate(previous: unknown, before: number, incoming: unknown, after: number,
  options: { previousSource?: DeliveryEstimateOrigin; incomingSource?: DeliveryEstimateOrigin; acceptTie?: boolean } = {}): boolean {
  if (!after || !incoming) return false;
  if (!before || !previous) return true;
  const priorRank = isCainiaoProbability(previous) ? 0 : options.previousSource === "moto" ? 2 : 1;
  const nextRank = isCainiaoProbability(incoming) ? 0 : options.incomingSource === "moto" ? 2 : 1;
  if (priorRank !== nextRank) {
    const higher = nextRank > priorRank;
    const promise = higher ? incoming : previous;
    const valid = typeof promise === "string" && displayDeliveryEstimate(promise, higher ? after : before, Math.max(before, after));
    return higher ? Boolean(valid) : !valid;
  }
  return after > before || (options.acceptTie === true && before === after);
}

function displaySingleOrCompoundEstimate(text: string, capturedAt: number, now: number): string {
  const compoundMatch = PRIMARY_ESTIMATE_SINGLE_RE.test(text) ? null : COMPOUND_ESTIMATE_LATEST_RE.exec(text);
  const preComma = compoundMatch?.groups?.pre ?? "";
  if (
    capturedAt <= 0 ||
    capturedAt > now ||
    (!PRIMARY_ESTIMATE_SINGLE_RE.test(text) && (!compoundMatch || !isPureForecastPreComma(preComma))) ||
    hasConditionalEstimateClause(text) ||
    ESTIMATE_PHONE_OR_LONG_DIGITS_RE.test(text)
  ) {
    return "";
  }
  const observed = chinaDay(capturedAt);
  const today = chinaDay(now);
  const allMatches = Array.from(estimateDateScan(text).matchAll(ESTIMATE_DAY_RE));
  const matches = allMatches.filter((match) => !isDayCountRangeMatch(match));
  if (!matches.length) {
    if (observed === today && ESTIMATE_UNDATED_CLOCK_RE.test(text)) {
      return formatCjkSpacing(text);
    }
    return "";
  }
  const validMatches: EstimateDayToken[] = [];
  const post = compoundMatch?.groups?.post;
  let anchor: number | undefined;
  for (const match of matches) {
    const token = resolveEstimateDay(match, observed, anchor);
    if (!token) return "";
    validMatches.push(token);
    // Both bounds refer to the primary promise, even when the earliest day is in the previous year.
    if (post && match.index < text.length - post.length) anchor = token.arrivals[token.arrivals.length - 1];
  }
  const lastValid = validMatches[validMatches.length - 1]!;
  const dates = validMatches.flatMap(item => item.arrivals);
  const totalDates = dates.length;
  const arrival = post ? Math.max(...dates) : dates[dates.length - 1]!;
  if (arrival < today || arrival > observed + 60 * DAY) return "";
  const { match: day } = lastValid;
  const afterDay = text.slice((day.index ?? 0) + day[0].length);
  // §3 #7: Cross-comma compound single dates ("预计 12 月 1 日，最晚 12 月 2 日送达") rewrite each
  // comma-separated date to 今天/明天/后天 when within 0..2 days (when neither clause is a dash range).
  if (
    compoundMatch &&
    validMatches.length === 2 &&
    totalDates === 2 &&
    !text.includes("前") &&
    validMatches.every((item) => item.arrivals.length === 1)
  ) {
    const firstEnd = (validMatches[0]!.match.index ?? 0) + validMatches[0]!.match[0].length;
    const secondStart = validMatches[1]!.match.index ?? 0;
    const between = text.slice(firstEnd, secondStart);
    if (between.includes("，") || between.includes(",")) {
      let rewritten = text;
      for (let idx = 1; idx >= 0; idx -= 1) {
        const token = validMatches[idx]!;
        const tokenArrival = token.arrivals[0]!;
        const diff = Math.round((tokenArrival - today) / DAY);
        if ((diff >= 0 && diff <= 2) || token.isRelative) {
          const label = estimateTokenLabel(token, today);
          const before = rewritten.slice(0, token.match.index).replace(/\s+$/u, "");
          const after = rewritten.slice((token.match.index ?? 0) + token.match[0].length).replace(/^\s+/u, "");
          rewritten = before + label + after;
        }
      }
      return formatCjkSpacing(rewritten);
    }
  }
  const isRangeOrQualified = totalDates >= 2 || afterDay.includes("前");
  if (isRangeOrQualified) {
    if (observed === today) return formatCjkSpacing(text);
    const relativeTokens = validMatches.filter((token) => token.isRelative);
    if (!relativeTokens.length) return formatCjkSpacing(text);
    let rewritten = "";
    let cursor = 0;
    for (const token of relativeTokens) {
      const start = token.match.index ?? 0;
      const relWord = token.match.groups?.rel ?? token.match[0];
      const end = start + relWord.length;
      const replacement = estimateTokenLabel(token, today);
      rewritten += text.slice(cursor, start) + replacement;
      cursor = end;
    }
    return formatCjkSpacing(rewritten + text.slice(cursor));
  }
  const diffDays = Math.round((arrival - today) / DAY);
  if (diffDays > 2 && !lastValid.isRelative) {
    return formatCjkSpacing(text);
  }
  const dateLabel = estimateTokenLabel(lastValid, today);
  const beforeDay = text.slice(0, day.index).replace(/\s+$/u, "");
  const trimmedAfter = afterDay.replace(/^\s+/u, "");
  return formatCjkSpacing(beforeDay + dateLabel + trimmedAfter);
}

export function displayDeliveryEstimate(rawText: string, capturedAt: number, now = Date.now()): string {
  if (isCainiaoProbability(rawText)) {
    if (capturedAt <= 0 || capturedAt > now) return "";
    const day = Array.from(rawText.matchAll(ESTIMATE_DAY_RE))[0];
    const target = day && resolveEstimateDay(day, chinaDay(capturedAt));
    const today = chinaDay(now);
    if (!target || target.arrivals[0]! < today) return "";
    return rawText.replace(day[0], estimateTokenLabel(target, today));
  }
  const text = rawText.replace(WRAP_BEFORE_DELIVERY_RE, "$1$2").replace(/。$/, "");
  if (
    capturedAt <= 0 ||
    capturedAt > now ||
    text.length > MAX_ESTIMATE_LENGTH ||
    !/^预计[^\r\n。；;]+送达$/u.test(text) ||
    hasConditionalEstimateClause(text)
  ) {
    return "";
  }
  if (MULTI_YUJI_SPLIT_RE.test(text)) {
    // Expiry of the selected revision must not reinstate a previous forecast.
    for (const raw of text.split(MULTI_YUJI_SPLIT_RE).reverse()) {
      const clause = raw.trim();
      const original = displaySingleOrCompoundEstimate(clause, capturedAt, capturedAt);
      if (original) return now === capturedAt ? original : displaySingleOrCompoundEstimate(clause, capturedAt, now);
    }
    return "";
  }
  return displaySingleOrCompoundEstimate(text, capturedAt, now);
}

export function normalizeParcelDeliveryEstimate(raw: unknown, now = Date.now()): string {
  const cleaned = cleanScalarText(typeof raw === "string" ? raw.replace(WRAP_BEFORE_DELIVERY_RE, "$1$2") : raw);
  if (!cleaned) return "";
  let chosen = "";
  for (const match of cleaned.matchAll(PRIMARY_ESTIMATE_SCAN_RE)) {
    const start = match.index ?? 0;
    const candidate = match[0];
    const end = start + candidate.length;
    const beforeBoundary = cleaned.slice(0, start).split(/[，,。；;\r\n]/).pop() ?? "";
    const afterBoundary = cleaned.slice(end).split(/[，,。；;\r\n]/, 1)[0] ?? "";
    if (
      candidate.length > MAX_ESTIMATE_LENGTH ||
      ESTIMATE_BEFORE_DISQUALIFIER_RE.test(beforeBoundary) ||
      ESTIMATE_SPAN_DISQUALIFIER_RE.test(candidate) ||
      ESTIMATE_AFTER_DISQUALIFIER_RE.test(afterBoundary) ||
      ESTIMATE_PHONE_OR_LONG_DIGITS_RE.test(candidate)
    ) {
      continue;
    }
    const preComma = match.groups?.pre;
    if (preComma !== undefined && !isPureForecastPreComma(preComma)) {
      continue;
    }
    if (displaySingleOrCompoundEstimate(candidate, now, now)) {
      chosen = candidate;
    }
  }
  return chosen;
}

function deliveryForecast(raw: unknown, now: number): string {
  return normalizeParcelDeliveryEstimate(raw, now);
}

export function uniqueDeliveryForecast(values: readonly unknown[], now: number): string {
  const estimates = new Set(values.map((value) => deliveryForecast(value, now)).filter(Boolean));
  return estimates.size === 1 ? [...estimates][0] : "";
}

export function productTitle(value: unknown): string {
  const title = typeof value === "string" ? value.trim() : "";
  return title.length <= 512 && !/[\u0000-\u0008\u000E-\u001F]/.test(title) ? title : "";
}

function timestamp(value: unknown): number | undefined {
  const text = cleanScalarText(value, true);
  if (/^\d{10}$/.test(text)) return Number(text) * 1000;
  if (/^\d{13}$/.test(text)) return Number(text);
  return parseListEventTime(text) || undefined;
}

function firstTime(row: JsonObject, fields: readonly string[]): number | undefined {
  for (const name of fields) {
    const value = timestamp(row[name]);
    if (value) return value;
  }
  return undefined;
}

const PDD_DISCOVERY_WINDOW_MS = 14 * DAY;

export function pddShippedAtMs(parcel: PlatformParcel, now: number): number {
  const shipped = timestamp(parcel.shippedAt) || 0;
  return shipped > 0 && shipped <= now ? shipped : 0;
}

export function recentPddDiscovery(parcel: PlatformParcel, now: number): boolean {
  const shipped = pddShippedAtMs(parcel, now);
  const latestTrack = Math.max(0, ...(parcel.traces ?? []).map((item) => timestamp(item.time) || 0));
  return [shipped, latestTrack].some((at) => at > 0 && at <= now && now - at <= PDD_DISCOVERY_WINDOW_MS);
}

// Recovery uses the start of this shipment. A recent scan alone still admits a first import.
export function oldPddDiscoveryAnchor(parcel: PlatformParcel, now: number): number {
  let start = pddShippedAtMs(parcel, now);
  if (!start) {
    for (const trace of parcel.traces ?? []) {
      const at = timestamp(trace.time) || 0;
      if (at > 0 && at <= now && (!start || at < start) && !isNonEventDetail(trace.info)) start = at;
    }
  }
  return start && now - start > PDD_DISCOVERY_WINDOW_MS ? start : 0;
}

// The same object can contain the last scan, which is not an independent delivery estimate.
const CAINIAO_ESTIMATE_FIELD = /^(?:expectTimeDesc|forecast(?:Time|Text)?|arriveTime|deliveryEstimate|deliveryForecast|eta|(?:estimated?|expected|predict(?:ed)?|promise(?:d)?)(?:Arrival|Arrive|Delivery|Deliver|Receive|Sign)?(?:Time|Date|Text)?)$/i;

function cainiaoDynamicObject(value: unknown): JsonObject {
  if (typeof value !== "string") return asPlainObject(value);
  try { return asPlainObject(JSON.parse(value)); } catch { return {}; }
}

// Unranked titles include verified item names and titles saved before fallback ranks existed.
export function cainiaoTitleRank(parcel: Pick<PlatformParcel, "title" | "cainiaoTitleRank">): number {
  return parcel.title ? parcel.cainiaoTitleRank ?? 4 : 0;
}

function cainiaoItemImage(item: JsonObject, rejected: string) {
  return [item.itemPic, item.item_pic, item.allPicUrl].map(cainiaoProductImageURL)
    .find(url => url && url !== rejected) || "";
}

function cainiaoItemName(item: JsonObject) {
  return productTitle(item.itemTitle) || productTitle(item.item_title) || productTitle(item.goodsName);
}

function cainiaoProducts(items: JsonObject[], feature: JsonObject = {}, goods: JsonObject[] = [], rejected = "") {
  let title = "", rank = 0, matchingImage = "", firstImage = "";
  for (const item of items) {
    const image = cainiaoItemImage(item, rejected);
    firstImage ||= image;
    const name = cainiaoItemName(item);
    const composed = productTitle(item.composeImageTitle);
    if (name || (composed && rank < 4)) {
      title = name || composed;
      rank = name ? 4 : 3;
      matchingImage = image;
    }
  }
  const recommended = productTitle(feature.recommendPackageTitle) || productTitle(feature.recommend_package_title);
  const waybill = productTitle(feature.waybillItemName) || productTitle(feature.waybill_item_name);
  title ||= recommended || waybill;
  rank ||= recommended ? 2 : waybill ? 1 : 0;
  let goodsImage = "";
  for (const item of goods) {
    if (matchingImage) break;
    const image = cainiaoItemImage(item, rejected);
    goodsImage ||= image;
    if (title && title === cainiaoItemName(item)) matchingImage = image;
  }
  const image = matchingImage || goodsImage || firstImage ||
    [feature.recommendPackagePic, feature.recommend_package_pic, feature.waybillItemPic, feature.waybill_item_pic]
      .map(cainiaoProductImageURL).find(url => url && url !== rejected);
  return {
    title,
    ...(rank && rank < 4 ? { cainiaoTitleRank: rank } : {}),
    ...(image ? { productImageURL: image } : {}),
  };
}

function cainiaoEstimate(parcel: JsonObject, now: number): string {
  const dynamic = cainiaoDynamicObject(parcel.packageDyn);
  const info = cainiaoDynamicObject(dynamic.packageDynInfo);
  const estimates = [parcel, dynamic].flatMap(item => Object.entries(item)
    .filter(([name]) => CAINIAO_ESTIMATE_FIELD.test(name.replace(/_/g, ""))).map(([, value]) => value));
  estimates.push(info.expectTimeDesc, info.expect_time_desc);
  const probability = estimates.map(value => typeof value === "string" ? value.trim() : "").find(isCainiaoProbability);
  return uniqueDeliveryForecast(estimates, now) || probability || "";
}

function cainiaoParcelFields(parcel: JsonObject, now: number, goods: JsonObject[] = [], rejected = "") {
  const tradeId = cleanScalarText(parcel.tradeId);
  return {
    ...cainiaoProducts(objectList(parcel.packageItem), asPlainObject(parcel.feature), goods, rejected),
    ...((parcel.pkgSource === "TAOBAO" || parcel.pkgSource === "TMALL") && /^[0-9]{10,}$/.test(tradeId)
      ? { taobaoTradeId: tradeId } : {}),
    estimate: CN_RECIPIENT_TERMINAL.test(firstCleanScalarText(parcel, "status", "statusDesc", "packageStatus"))
      ? "" : cainiaoEstimate(parcel, now),
  };
}

const TAOBAO_ORDER_ID_FIELD = /^(?:mainOrderId|subOrderId|orderId|bizOrderId|tradeId|subTradeId)$/i;

// Cainiao may issue a child order ID while Taobao displays the promise on a sibling cell of the main order.
function matchingTradeIds(row: JsonObject, wanted: ReadonlySet<string>, matched: Set<string>, mainIds: Set<string>) {
  for (const [key, value] of Object.entries(row)) {
    const name = key.replace(/_/g, "");
    if (!TAOBAO_ORDER_ID_FIELD.test(name)) continue;
    const id = cleanScalarText(value);
    if (wanted.has(id)) matched.add(id);
    if (name.toLowerCase() === "mainorderid" && /^[0-9]{10,}$/.test(id)) mainIds.add(id);
  }
}

export function taobaoOrderEstimates(data: JsonObject, wanted: ReadonlySet<string>, now: number) {
  const results = new Map<string, { estimate: string; mainOrderId?: string }>();
  const pending: unknown[] = [data];
  while (pending.length) {
    const node = pending.pop();
    if (Array.isArray(node)) { pending.push(...node); continue; }
    if (!isPlainObject(node)) continue;
    for (const [key, value] of Object.entries(node)) {
      if (!Array.isArray(value) || !value.some(item => isPlainObject(item) && Array.isArray(item.cellData))) {
        if (typeof value === "object" && value) pending.push(value);
        continue;
      }
      const fields: unknown[] = [...value];
      const matched = new Set<string>();
      const groupId = key.match(/[0-9]{10,}/)?.[0];
      if (groupId && wanted.has(groupId)) matched.add(groupId);
      const main = cleanScalarText(node.mainOrderId);
      if (wanted.has(main)) matched.add(main);
      const mainIds = new Set<string>();
      if (/^[0-9]{10,}$/.test(main)) mainIds.add(main);
      const predictions: string[] = [];
      while (fields.length) {
        const field = fields.pop();
        if (Array.isArray(field)) { fields.push(...field); continue; }
        if (!isPlainObject(field)) continue;
        matchingTradeIds(field, wanted, matched, mainIds);
        const forecast = cainiaoEstimate(field, now);
        if (forecast && !isCainiaoProbability(forecast)) predictions.push(forecast);
        const text = cleanScalarText(field.text);
        if (text.startsWith("预计") && text.endsWith("送达")) predictions.push(text);
        fields.push(field.cellData, field.fields, field.extra);
      }
      if (!matched.size) continue;
      const forecast = uniqueDeliveryForecast(predictions, now);
      const candidate = mainIds.values().next().value;
      for (const id of matched) {
        const previous = results.get(id);
        const mainOrderId = mainIds.size > 1 || candidate && previous?.mainOrderId && candidate !== previous.mainOrderId
          ? id : candidate || previous?.mainOrderId;
        results.set(id, { estimate: previous?.estimate || forecast, mainOrderId });
      }
    }
  }
  return results;
}

export function taobaoLogisticsEstimate(data: JsonObject, waybill: string, now: number): string {
  // The map and carrier label can be siblings. Use a page-level label only for a single waybill.
  const labels = new Set<string>();
  const matched: string[] = [], maps: string[] = [];
  for (const component of Object.values(isPlainObject(data.data) ? data.data : data)) {
    const fields = asPlainObject(asPlainObject(component).fields);
    const mailNo = normalizeWaybill(cleanScalarText(fields.mailNo));
    if (mailNo) labels.add(mailNo);
    const attr = asPlainObject(fields.packageResult).extPackageAttr;
    if (!isPlainObject(attr)) continue;
    const marker = asPlainObject(asPlainObject(attr.TRACE_SERVICE).markerInfo);
    const timing = Array.isArray(attr.TEMPORALITY_SERVICE) ? attr.TEMPORALITY_SERVICE[0] : undefined;
    const estimate = deliveryForecast(marker.titleText, now) || deliveryForecast(asPlainObject(timing).desc, now);
    if (mailNo === waybill) matched.push(estimate);
    maps.push(estimate);
  }
  if (matched.length) return uniqueDeliveryForecast(matched, now);
  return labels.size === 1 && labels.has(waybill) ? uniqueDeliveryForecast(maps, now) : "";
}

function cainiaoCarrier(row: JsonObject) {
  return {
    carrierCode: firstCleanScalarText(row, "cpCode", "cp_code", "tpCode", "partnerCode"),
    carrierName: firstCleanScalarText(row, "cpName", "cp_name", "companyName", "partnerName"),
  };
}

function cainiaoDetailCarrier(rows: JsonObject[]) {
  // Recheck identity at commit if the local carrier changed while the detail request was in flight.
  return rows.map(cainiaoCarrier).find(carrier => carrier.carrierCode || carrier.carrierName);
}

type CainiaoCarrierCheck = (carrier: ReturnType<typeof cainiaoCarrier>) => boolean;

function cainiaoMatchingRows(data: JsonObject, waybill: string, accepts?: CainiaoCarrierCheck): JsonObject[] {
  const result = data.result;
  return (Array.isArray(result) ? objectList(result) : [isPlainObject(result) ? result : data])
    .filter(row => waybill === normalizeWaybill(firstCleanScalarText(row, "mailNo", "mail_no")) &&
      (!cleanScalarText(row.mail_no) || waybill === normalizeWaybill(cleanScalarText(row.mail_no))) &&
      (!accepts || accepts(cainiaoCarrier(row))));
}

export function cainiaoCarrierCode(data: JsonObject, waybill: string): string {
  const result = data.result;
  const single = Array.isArray(result) && result.length === 1 ? result[0] : result;
  // The single-carrier response can omit the waybill. A list must identify exactly one target.
  if (isPlainObject(single) && !firstCleanScalarText(single, "mailNo", "mail_no")) return cleanScalarText(single.tpCode);
  const matches = cainiaoMatchingRows(data, waybill);
  return matches.length === 1 ? cleanScalarText(matches[0].tpCode) : "";
}

export function cainiaoImageConfirmedMissing(data: JsonObject, waybill: string, accepts?: CainiaoCarrierCheck): boolean {
  if (Array.isArray(data.result) && !data.result.length) return true;
  const rows = cainiaoMatchingRows(data, waybill, accepts);
  if (rows.length !== 1) return false;
  const items = rows[0].packageItems;
  // A discarded or malformed image field does not establish absence.
  return Array.isArray(items) && items.every(item => isPlainObject(item) &&
    [item.itemPic, item.item_pic, item.allPicUrl].every(raw => raw == null || raw === ""));
}

export function cainiaoParcelDetails(data: JsonObject, waybill: string, now: number, accepts?: CainiaoCarrierCheck,
  title = "", rejected = ""): PlatformParcel | undefined {
  const matches = cainiaoMatchingRows(data, waybill, accepts);
  const goods = (row: JsonObject) => Array.isArray(row.goodsList) ? objectList(row.goodsList) : [asPlainObject(row.goodsList)];
  if (matches.length === 1) {
    return { source: "cainiao", waybill, ...cainiaoDetailCarrier(matches),
      ...cainiaoParcelFields(matches[0], now, goods(matches[0]), rejected) };
  }
  // Repeated rows can agree on a photo without identifying a unique title or delivery estimate.
  const images = new Map<string, JsonObject>();
  const sameProduct = new Map<string, JsonObject>();
  for (const row of matches) {
    const item = cainiaoProducts(objectList(row.packageItem), asPlainObject(row.feature), goods(row), rejected);
    if (!item.productImageURL) continue;
    images.set(item.productImageURL, row);
    if (title && item.title === title) sameProduct.set(item.productImageURL, row);
  }
  const selected = sameProduct.size ? sameProduct : images;
  if (selected.size !== 1) return undefined;
  const [productImageURL, row] = selected.entries().next().value!;
  return { source: "cainiao", waybill, ...cainiaoCarrier(row), productImageURL };
}

export function cainiaoAllTraceDetails(data: JsonObject, waybill: string, accepts?: CainiaoCarrierCheck, rejected = ""): PlatformParcel | undefined {
  const rows = cainiaoMatchingRows(data, waybill, accepts);
  const { title, ...product } = cainiaoProducts(rows.flatMap(row => objectList(row.packageItems)), {}, [], rejected);
  if (!title && !product.productImageURL) return undefined;
  return { source: "cainiao", waybill, ...cainiaoDetailCarrier(rows), ...(title ? { title } : {}), ...product };
}

const CAINIAO_RECIPIENT_UPDATE_TIMES = ["updateTime", "modifyTime", "lastTime", "statusTime", "gmtModified", "createTime"];

function cainiaoArrivalTime(parcel: JsonObject, station: JsonObject, now: number): number | undefined {
  for (const source of [station, parcel]) {
    for (const key of ["arriveTime", "arrive_time", "inStationTime", "in_station_time"]) {
      if (String(source[key] ?? "").includes("预计")) continue;
      const value = timestamp(source[key]);
      if (value && value > 0 && value <= now + 5 * 60_000) return value;
    }
  }
  return undefined;
}

export function cainiaoRecipientParcels(data: JsonObject, now: number): PlatformParcel[] {
  const output: PlatformParcel[] = [];
  for (const pkg of cainiaoPackageRows(data) ?? []) {
    const statuses = ["status", "statusDesc", "packageStatus"].map((field) => cleanScalarText(pkg[field]));
    if (statuses.some(status => CN_RECIPIENT_TERMINAL.test(status) && !CN_RECIPIENT_TAKEN.test(status))) continue;
    const taken = statuses.some((status) => CN_RECIPIENT_TAKEN.test(status));
    const updateTime = firstTime(pkg, CAINIAO_RECIPIENT_UPDATE_TIMES);
    if (updateTime && updateTime < now - 14 * DAY) continue;
    const rawWaybill = firstCleanScalarText(pkg, "mailNo", "mail_no");
    const waybill = normalizeWaybill(rawWaybill);
    const alias = cleanScalarText(pkg.mail_no);
    if (alias && normalizeWaybill(alias) !== waybill) continue;
    const carrier = cainiaoCarrier(pkg);
    const feature = asPlainObject(pkg.feature);
    const items = objectList(pkg.packageItem);
    const orderIds = [...new Set([pkg, feature, items[0] || {}].flatMap((row) =>
      ORDER_KEYS.map((key) => cleanScalarText(row[key])).filter((value) => value && !/^(?:null|0)$/i.test(value) && value !== rawWaybill),
    ))];
    const station = asPlainObject(pkg.packageStation);
    const candidates = [firstCleanScalarText(station, "authCode", "auth_code"),
      firstCleanScalarText(station, "showPickupCode", "show_pickup_code", "pickUpCode", "pickupCode"),
      firstCleanScalarText(feature, "stationOrderPickUpCode", "station_order_pick_up_code")];
    const code = candidates.map((value) => platformPickupCode(value, rawWaybill, ...orderIds)).find(Boolean);
    const name = firstCleanScalarText(station, "pointName", "point_name", "stationName", "station_name", "name");
    const address = firstCleanScalarText(station, "address", "stationAddress", "station_address", "pointAddress", "addr");
    const stationArrivedAtMs = name && code ? cainiaoArrivalTime(pkg, station, now) : undefined;
    const arrival = stationArrivedAtMs ? { stationArrivedAtMs } : {};
    if (!waybill && (rawWaybill || !code)) continue;
    if (taken) {
      const takenAtMs = firstTime(pkg, ["statusTime", "statusUpdateTime", "status_update_time"]);
      if (takenAtMs && (takenAtMs > now || takenAtMs < now - 14 * DAY)) continue;
      const fields = waybill ? cainiaoParcelFields(pkg, now) : undefined;
      output.push({ source: "cainiao", waybill, code, name, address, unnumbered: !rawWaybill, taken, takenAtMs,
        ...carrier, ...(fields?.title ? { title: fields.title } : {}),
        ...(fields?.cainiaoTitleRank ? { cainiaoTitleRank: fields.cainiaoTitleRank } : {}),
        ...(fields?.productImageURL ? { productImageURL: fields.productImageURL } : {}), ...arrival });
      continue;
    }
    const postman = cleanScalarText(pkg.postmanMobile);
    const courier = waybill && /^1[0-9]{10}$/.test(postman) ? { courierPhone: postman } : {};
    const stationDispatch = cainiaoStationDispatch(statuses);
    if (stationDispatch && !waybill) continue;
    output.push({
      source: "cainiao", waybill, ...(stationDispatch ? { stationDispatch: true } : { orderIds }),
      ...carrier, ...cainiaoParcelFields(pkg, now), ...courier,
      code, name, address, unnumbered: !rawWaybill, ...arrival,
    });
  }
  return output;
}

export function cainiaoRecipientPageHasMore(data: JsonObject, page: number, now: number): boolean {
  const totalPages = Number(cleanScalarText(data.totalPage));
  return Number.isSafeInteger(totalPages) && page < totalPages && cainiaoPackageRows(data)?.some((pkg) => {
    const updated = firstTime(pkg, CAINIAO_RECIPIENT_UPDATE_TIMES);
    return updated === undefined || updated >= now - 14 * DAY;
  }) === true;
}

const CN_STATION_WAYBILLS = ["waybillNo", "mailNo", "mail_no", "trackingNumber", "waybillCode"];
const CN_STATION_NAMES = ["stationName", "stationAliasName", "siteName", "pointName"];
const CN_STATION_ADDRESSES = ["address", "stationAddress", "pointAddress"];
const CN_STATION_PACKAGE_LISTS = ["packageList", "stationPackageList", "packages", "pkgList",
  "packageAssembleList", "list", "items"];
const CN_STATION_INFO = ["stationMessage", "packageStation", "stationInfo", "station", "siteInfo"];
const CN_STATION_CODES = ["pickupCode", "shelfNo", "gridNo", "cabinetNo", "desensitizedPickupCode"];

export type CainiaoStationArrival = PlatformParcel & Readonly<{
  source: "cainiao";
  viaPhone: boolean;
  stationDispatch: boolean;
}>;

export type CainiaoStationSnapshot = Readonly<{
  parcels: readonly CainiaoStationArrival[];
  accountComplete: boolean;
  phoneComplete: boolean;
}>;

export function cainiaoStationParcelKey(parcel: Pick<PlatformParcel, "waybill" | "code" | "name" | "address" | "stationArrivedAtMs">): string {
  return parcel.waybill ? "waybill:" + parcel.waybill :
    JSON.stringify([parcel.name || parcel.address || "", parcel.code, parcel.stationArrivedAtMs]);
}

export function cainiaoStationWaybillKey(waybill: string): string {
  return waybill ? sha256Hex(waybill) : "";
}

export function cainiaoBoundMobile(raw: JsonObject): { recognized: boolean; mobile: string } {
  const data = isPlainObject(raw.data) ? raw.data : raw;
  const embedded = data.__PICK_UP_USER_INFO__;
  let embeddedValue = embedded;
  if (typeof embedded === "string") {
    try { embeddedValue = JSON.parse(embedded); } catch { /* Unrecognized provider data. */ }
  }
  for (const fields of [data, data.userInfo, data.model, data.result, embeddedValue]) {
    const row = asPlainObject(fields);
    for (const key of ["mobile", "phone", "mobilePhone", "userMobile"]) {
      const mobile = cleanScalarText(row[key]).normalize("NFKC").replace(/^(?:\+86|86(?=[\s-]))\s*/, "")
        .replace(/[\s-]/g, "").replace(/^86(?=1[3-9]\d{9}$)/, "");
      if (/^1[3-9]\d{9}$/.test(mobile)) return { recognized: true, mobile };
    }
  }
  return { recognized: ["mobile", "phone", "userInfo", "userId", "nick"].some((key) => key in data), mobile: "" };
}

export function cainiaoStationArrivals(raw: JsonObject, viaPhone: boolean, now: number):
  { parcels: CainiaoStationArrival[]; complete: boolean; empty: boolean } | undefined {
  const data = isPlainObject(raw.data) ? raw.data : raw;
  const groups = Array.isArray(data.stationPackageAssembleList) ? data.stationPackageAssembleList : undefined;
  const declared = cleanScalarText(data.allPkgSize);
  const total = /^\d+$/.test(declared) ? Number(declared) : undefined;
  const parcels: CainiaoStationArrival[] = [];
  let observed = 0;
  let ambiguous = false;

  function readPackage(row: JsonObject, inheritedName: string, inheritedAddress: string, grouped: boolean) {
    const station = CN_STATION_INFO.map((key) => row[key]).find(isPlainObject) ?? {};
    const name = firstCleanScalarText(row, ...CN_STATION_NAMES) ||
      firstCleanScalarText(station, ...CN_STATION_NAMES) || inheritedName;
    const address = firstCleanScalarText(row, ...CN_STATION_ADDRESSES) ||
      firstCleanScalarText(station, ...CN_STATION_ADDRESSES) || inheritedAddress;
    const rawWaybill = firstCleanScalarText(row, ...CN_STATION_WAYBILLS);
    const waybill = normalizeWaybill(rawWaybill);
    if (CN_STATION_WAYBILLS.some(key => cleanScalarText(row[key]) && normalizeWaybill(cleanScalarText(row[key])) !== waybill)) {
      ambiguous = true;
      return true;
    }
    const orderIds = [...new Set(ORDER_KEYS.map((key) => cleanScalarText(row[key]))
      .filter((value) => value && !/^(?:null|0)$/i.test(value) && value !== rawWaybill))];
    const code = [row, station].flatMap((fields) => CN_STATION_CODES.map((key) => cleanScalarText(fields[key])))
      .filter((value) => !value.includes("*"))
      .map((value) => platformPickupCode(value, rawWaybill, ...orderIds)).find(Boolean);
    if (!grouped && (!waybill || (!code && !name && !address))) return false;
    const statuses = ["status", "statusDesc", "packageStatus", "pkgStatus"].map((key) => cleanScalarText(row[key]));
    const taken = statuses.some((status) => CN_RECIPIENT_TAKEN.test(status));
    const terminal = statuses.some((status) => CN_RECIPIENT_TERMINAL.test(status));
    if (!terminal && !waybill && !code) return false;
    observed++;
    if (taken || !terminal) {
      const time = taken ? firstTime(row, ["statusTime", "statusUpdateTime", "gmtModified"]) : undefined;
      const stationArrivedAtMs = name && code ? cainiaoArrivalTime(row, station, now) : undefined;
      parcels.push({
        source: "cainiao", waybill, viaPhone, name, address, code, orderIds,
        ...(stationArrivedAtMs ? { stationArrivedAtMs } : {}),
        stationDispatch: cainiaoStationDispatch(statuses),
        ...cainiaoCarrier(row),
        ...(!waybill && !rawWaybill ? { unnumbered: true } : {}),
        ...(taken ? { taken, takenAtMs: time && time <= now ? time : now } : {}),
      });
    }
    return true;
  }

  function walk(value: unknown, inheritedName: string, inheritedAddress: string, depth: number) {
    if (depth > 12) return;
    if (Array.isArray(value)) {
      for (const item of value) walk(item, inheritedName, inheritedAddress, depth + 1);
    } else if (isPlainObject(value)) {
      const station = CN_STATION_INFO.map((key) => value[key]).find(isPlainObject) ?? {};
      const name = firstCleanScalarText(station, ...CN_STATION_NAMES) ||
        firstCleanScalarText(value, ...CN_STATION_NAMES) || inheritedName;
      const address = firstCleanScalarText(station, ...CN_STATION_ADDRESSES) ||
        firstCleanScalarText(value, ...CN_STATION_ADDRESSES) || inheritedAddress;
      if (readPackage(value, name, address, false)) return;
      for (const [key, child] of Object.entries(value)) {
        if (!CN_STATION_INFO.includes(key)) walk(child, name, address, depth + 1);
      }
    }
  }

  let groupsEmpty = groups !== undefined;
  for (const value of groups ?? []) {
    if (!isPlainObject(value)) {
      groupsEmpty = false;
      continue;
    }
    const station = CN_STATION_INFO.map((key) => value[key]).find(isPlainObject) ?? {};
    const name = firstCleanScalarText(station, ...CN_STATION_NAMES) || firstCleanScalarText(value, ...CN_STATION_NAMES);
    const address = firstCleanScalarText(station, ...CN_STATION_ADDRESSES) ||
      firstCleanScalarText(value, ...CN_STATION_ADDRESSES);
    const packages = CN_STATION_PACKAGE_LISTS.map((key) => value[key]).find(Array.isArray);
    if (packages) {
      if (packages.length) groupsEmpty = false;
      for (const row of packages) {
        if (isPlainObject(row)) readPackage(row, name, address, true);
      }
    } else {
      groupsEmpty = false;
      walk(value, name, address, 0);
    }
  }
  if (!observed && (!groups || !groupsEmpty || (total ?? 0) > 0) &&
    (groups || total !== undefined || !("packages" in data))) {
    walk(data, "", "", 0);
  }
  if (!observed && ((total ?? 0) > 0 || !(groups ? groupsEmpty : total === 0 && !("packages" in data)))) {
    return undefined;
  }
  return { parcels, complete: !ambiguous && (total ?? 0) <= observed, empty: observed === 0 };
}

const SENDER_ACTIVE = /^(?:WAIT_[A-Z_]+|WAITING_[A-Z_]+|APPOINTED|APPOINTMENT|BOOKED|CREATE|CREATED|INIT|ASSIGNED|DISPATCHED|ACCEPT|ACCEPTED|预约成功|已接单|等待揽收|待快递员上门)$/i;
const SENDER_TERMINAL = /(?:^|_)(?:SIGN|SIGNED|COLLECTED|GOT|TAKEN|PICKED|PICKED_UP|SEND|SENDING|TRANSIT|IN_TRANSIT|DELIVER|DELIVERING|CANCEL|CANCELLED|CANCELED|CLOSE|CLOSED|REJECT|FINISH|FINISHED|COMPLETED|COMPLETE|EXPIRED)$|已揽收|已取件|已寄出|运输中|派送中|已签收|已取消|已关闭|已作废/i;
const START_KEYS = ["appointStartTime", "appoint_start_time", "expectStartTime", "bookStartTime", "pickupStartTime", "doorStartTime"];
const END_KEYS = ["appointEndTime", "appoint_end_time", "expectEndTime", "bookEndTime", "pickupEndTime", "doorEndTime"];
const WINDOW_KEYS = ["appointTimeDesc", "appointTimeStr", "appointTime", "bookTimeDesc", "doorTimeText", "windowText"];

function senderWaiting(status: string): boolean {
  return SENDER_ACTIVE.test(status) || /待取件|待揽收|待上门/.test(status);
}

export function nearestCalendarYear(month: number, date: number, referenceMs: number): number {
  const observed = chinaDay(referenceMs);
  let year = new Date(observed).getUTCFullYear();
  let candidate = Date.UTC(year, month - 1, date);
  if (candidate < observed - 180 * DAY) candidate = Date.UTC(++year, month - 1, date);
  else if (candidate > observed + 180 * DAY) candidate = Date.UTC(--year, month - 1, date);
  return year;
}

export function parseHandoffWindow(text: string, now: number, exact = false): [number, number] | undefined {
  const range = /(?:(\d{4})[-/])?(\d{1,2})[-/](\d{1,2})\s+(\d{1,2}):(\d{2})\s*[-–~至]\s*(?:(\d{1,2})[-/](\d{1,2})\s+)?(\d{1,2}):(\d{2})/.exec(text);
  if (!range || exact && range[0] !== text) return undefined;
  const startMonth = Number(range[2]);
  const startDate = Number(range[3]);
  const startYear = range[1] ? Number(range[1]) : nearestCalendarYear(startMonth, startDate, now);
  const build = (year: number, month: string, date: string, hour: string, minute: string) =>
    parseListEventTime([String(year), month.padStart(2, "0"), date.padStart(2, "0")].join("-") + " " + hour.padStart(2, "0") + ":" + minute);
  const start = build(startYear, range[2], range[3], range[4], range[5]);
  const endMonthStr = range[6] || range[2];
  const endDateStr = range[7] || range[3];
  let end = build(startYear, endMonthStr, endDateStr, range[8], range[9]);
  if (start && end && end < start && range[6]) {
    end = build(startYear + 1, endMonthStr, endDateStr, range[8], range[9]);
  }
  return start && end && end >= start ? [start, end] : undefined;
}

export function cainiaoHandoffId(owner: string, orderId: string): string {
  return "cn-handoff:" + sha256Hex(owner + ":" + orderId);
}

export function cainiaoHandoffs(data: JsonObject, owner: string, now: number,
  existing: readonly ParcelHandoffRecord[] = []): ParcelHandoffRecord[] {
  const output: ParcelHandoffRecord[] = [];
  for (const pkg of cainiaoPackageRows(data) ?? []) {
    const appointment = ["appointment", "appointInfo", "packageAppointment", "sendInfo"]
      .map((key) => pkg[key]).find(isPlainObject) || {};
    const feature = asPlainObject(pkg.feature);
    const statuses = [firstCleanScalarText(appointment, "appointStatus", "status", "statusCode", "statusDesc"),
      firstCleanScalarText(pkg, "status", "packageStatus", "orderStatus", "statusCode", "statusDesc")];
    if (statuses.some((status) => !senderWaiting(status) && SENDER_TERMINAL.test(status)) ||
      !statuses.some(senderWaiting)) continue;
    const ids = ["appointmentId", "appointId", "sendOrderCode", "logisticsOrderCode", "orderCode"];
    const id = firstCleanScalarText(appointment, ...ids) || firstCleanScalarText(pkg, ...ids, "lpOrderId", "packageId", "id");
    const names = ["gotCode", "got_code", "sendCode", "send_code", "pickupCode", "pickUpCode"];
    const raw = firstCleanScalarText(appointment, ...names, "doorCode", "takeCode", "verifyCode") ||
      firstCleanScalarText(feature, ...names) || firstCleanScalarText(pkg, ...names, "doorCode", "takeCode");
    const key = cainiaoHandoffId(owner, id);
    const code = platformPickupCode(raw, id, firstCleanScalarText(pkg, "mailNo", "mail_no")) ||
      (!raw ? existing.find((record) => record.id === key && !record.completedAtMs && !record.expiredAtMs)?.code : "");
    if (!id || !code) continue;
    const text = (firstCleanScalarText(appointment, ...WINDOW_KEYS) || firstCleanScalarText(feature, ...WINDOW_KEYS.slice(0, 2)) ||
      firstCleanScalarText(pkg, ...WINDOW_KEYS)).replace(/(?:预约上门|上门取件|预计上门|上门)[:：\s]*$/, "")
      .replace(/^(?:预约时间|上门时间|取件时间)[:：\s]*/, "").trim();
    let start = firstTime(appointment, [...START_KEYS, "startTime"]) || firstTime(pkg, START_KEYS);
    let end = firstTime(appointment, [...END_KEYS, "endTime"]) || firstTime(pkg, END_KEYS);
    const window = parseHandoffWindow(text, now);
    start ||= window?.[0];
    end ||= window?.[1];
    if (start && end && end < start) end = undefined;
    output.push({
      id: key,
      platform: "cainiao", kind: "handoff", code, capturedAtMs: now,
      providerTitle: firstCleanScalarText(pkg, "providerTitle") || undefined,
      windowStartAtMs: start, windowEndAtMs: end, windowText: start && end ? "" : text,
    });
  }
  return output;
}

function pddOrderFor(pkg: JsonObject): string {
  try {
    const jump = new URL(cleanScalarText(pkg.jump_url), "https://m.pinduoduo.net");
    if (!trustedPlatformPage("pinduoduo", jump.toString())) return "";
    return jump.searchParams.get("order_sn") || cleanScalarText(pkg.order_sn);
  } catch { return ""; }
}

export function pddPickupParcels(data: JsonObject): PlatformParcel[] {
  const result = isPlainObject(data.result) ? data.result : data;
  return objectList(result.combine_list).flatMap((group) => {
    const primary = objectList(group.combine_track_list);
    return (primary.length ? primary : objectList(group.list)).map((pkg): PlatformParcel => {
      const rawWaybill = cleanScalarText(pkg.tracking_number);
      const order = pddOrderFor(pkg);
      const productImageURL = pddProductImageURL(pkg.pic_url ?? pkg.picUrl);
      return {
        source: "pinduoduo", waybill: normalizeWaybill(rawWaybill), orderIds: order ? [order] : [],
        code: platformPickupCode(pkg.pick_code, rawWaybill, order),
        name: cleanScalarText(group.company_name), address: cleanScalarText(group.address),
        ...(productImageURL ? { productImageURL } : {}),
      };
    });
  });
}

const PDD_CABINET_WAYBILLS = ["tracking_number", "trackingNumber", "waybill_no", "waybillNo",
  "mail_no", "mailNo", "express_no", "expressNo"];
const PDD_CABINET_NAMES = ["cabinet_name", "cabinetName", "station_name", "stationName", "company_name",
  "companyName", "point_name", "pointName", "site_name", "siteName", "express_cabinet_name", "name"];
const PDD_CABINET_ADDRESSES = ["address", "cabinet_address", "cabinetAddress", "station_address", "stationAddress",
  "point_address", "pointAddress", "pick_address", "pickAddress", "detail_address", "detailAddress", "location", "addr"];
const PDD_CABINET_CODES = ["pick_code", "pickCode", "pickup_code", "pickupCode", "verify_code", "verifyCode",
  "fetch_code", "fetchCode", "auth_code", "authCode", "take_code", "takeCode", "shelf_no", "shelfNo", "grid_no", "gridNo"];

export function pddCabinetParcels(data: JsonObject, waybill: string): PlatformParcel[] {
  if (data.success === false || !["", "0", "1000000"].includes(cleanScalarText(data.error_code))) return [];
  const parcels: PlatformParcel[] = [];
  function walk(value: unknown, inheritedName: string, inheritedAddress: string, depth: number) {
    if (depth > 8) return;
    if (Array.isArray(value)) {
      for (const item of value) walk(item, inheritedName, inheritedAddress, depth + 1);
      return;
    }
    if (!isPlainObject(value)) return;
    const rawWaybill = firstCleanScalarText(value, ...PDD_CABINET_WAYBILLS);
    if (rawWaybill && normalizeWaybill(rawWaybill) !== waybill) return;
    const ownAddress = firstCleanScalarText(value, ...PDD_CABINET_ADDRESSES);
    const address = ownAddress || inheritedAddress;
    const name = PDD_CABINET_NAMES.map((key) => cleanScalarText(value[key]))
      .find((candidate) => candidate && candidate !== ownAddress) || inheritedName;
    const children = ["result", "data", "cabinet", "cabinet_info", "cabinetInfo", "express_cabinet",
      "expressCabinet", "station", "station_info", "combine_list", "combine_track_list", "cabinet_list",
      "cabinetList", "packages", "package_list", "packageList", "list", "items"]
      .map((key) => value[key]).filter((item) => Array.isArray(item) || isPlainObject(item));
    if (children.length) {
      for (const child of children) walk(child, name, address, depth + 1);
      return;
    }
    const order = pddOrderFor(value) || cleanScalarText(value.orderSn);
    const code = PDD_CABINET_CODES.map((key) => cleanScalarText(value[key])).filter((value) => !value.includes("*"))
      .map((value) => platformPickupCode(value, waybill, order)).find(Boolean);
    if (code || address || name) {
      parcels.push({ source: "pinduoduo", waybill, code, name, address, orderIds: order ? [order] : [],
        carrierName: firstCleanScalarText(value, "shipping_name", "shippingName", "company_label") });
    }
  }
  walk(data, "", "", 0);
  return parcels;
}

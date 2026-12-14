import type { ParcelRow } from "./parcel-waybill-ocr";

type TaxiState = "PICKUP" | "IN_TRIP";
type Plate = { plate: string; capturedAt: number };
export type TaxiCapture =
  | { action: "cancel"; payload: Plate }
  | { action: "publish"; payload: Plate & {
      title: string; vehicle: string; state: TaxiState;
      pickupStartedAt: number; pickupExpectedAt: number; arrivalExpectedAt: number;
      expectedAt: number; expiresAt: number;
    } };

type Block = { text: string; bounds: NonNullable<ParcelRow["bounds"]> };
const minuteMs = 60_000;
const dayMs = 1440 * minuteMs;

// Keep the plate, service and ETA grammar aligned with TaxiParser and taxi_recognition.py.
const provinces: Record<string, string> = { 粵: "粤", 奥: "粤", 鱼: "鲁", 责: "贵", 尔: "沪" };
const platePattern = /([京津沪渝冀豫云辽黑湘皖鲁新苏浙赣鄂桂甘晋蒙陕吉闽贵粤青藏川宁琼港澳粵奥鱼责尔])\s*([A-Z])\s*([A-Z0-9]{5,6})(?![A-Za-z0-9])/;
const services = ["礼橙专车", "特惠快车", "极速拼车", "滴滴特快", "青菜拼车", "特惠专车", "惊喜特快", "六座商务",
  "滴滴快车", "滴滴专车", "花小猪", "豪华车", "商务车", "出租车", "舒适型", "专车", "快车", "优享", "拼车", "优选", "特快"];
const colors = /银灰色|深灰色|浅灰色|香槟色|咖啡色|珍珠白|银色|红色|金色|棕色|橙色|紫色|粉色|米色|渐变绿|蓝白|黄绿|蓝|黄|绿|黑|白色|白|灰/;
const detachedColor = /^·?\s*([银白黑灰红金蓝绿棕橙紫粉黄])色?$/;
const suffixColor = /^(?:\s*·\s*|\s+)([银白黑灰红金蓝绿棕橙紫粉黄])色?(?![\u4e00-\u9fa5])/;
const leadingColor = new RegExp("^(" + colors.source + ")色?(?:\\s*·|\\s)\\s*\\S");
const pickup = /司机正在赶来|正在赶来|司机已接单|已接单|司机距您|距您.{0,6}公里|前免费取消|分钟后接驾|分钟后到达|等待接驾|准备出发/;
const inTrip = /行程中|服务中|已上车|前往目的地|距目的地/;
const ending = /感谢您的使用|请对本次|已到达|已完成|已取消|已支付/;
const context = /司机|师傅|接驾|滴滴|快车|专车|拼车|出租车/;
const etaAnchor = /公里|km|千米|司机距|距您|正在赶来|后接驾|内到达/i;
const arrivalTime = /(?:预计\s*)?(?:到达|抵达)(?:时间)?\s*:?\s*(\d{1,2})\s*:\s*(\d{2})|(?:预计\s*)?(\d{1,2})\s*:\s*(\d{2})\s*(?:到达|抵达)/;
const minutePattern = /(\d{1,3})\s*分钟/;

function height(row: Block): number {
  return Math.max(1, row.bounds.bottom - row.bounds.top);
}

function vehicleDetails(blocks: Block[], plate: Block, suffix: string) {
  let service = services.find(name => blocks.some(block => block.text.includes(name))) ?? "";
  if (service === "专车") service = "滴滴专车";
  const box = plate.bounds, size = height(plate);
  let color = suffix.match(colors)?.[0] || suffix.match(suffixColor)?.[1] || "";
  let model = "", best = Infinity;
  for (const row of blocks) {
    if (row === plate) continue;
    const bounds = row.bounds, gap = bounds.top - box.bottom;
    const overlap = Math.min(box.right, bounds.right) - Math.max(box.left, bounds.left);
    const right = bounds.left >= box.right && bounds.left - box.right <= size &&
      Math.abs(bounds.top - box.top) <= size;
    if (!color && (right || gap >= 0 && gap <= size / 2 && overlap > 0)) {
      color = row.text.match(colors)?.[0] || (right ? row.text.match(detachedColor)?.[1] : "") || "";
    }
    const coverage = overlap / Math.max(1, Math.min(box.right - box.left, bounds.right - bounds.left));
    if (gap < -0.3 * size || gap > 2 * size || coverage < 0.3 || gap - coverage * size >= best) continue;
    const prefix = services.find(name => row.text.startsWith(name));
    const value = row.text.slice(prefix?.length ?? 0).replace(/^[· ]+/, "")
      .replace(/\s*\d+(?:\.\d+)?\s*(?:分|星|km|公里)\s*$/, "").trim();
    // Only the vehicle line belongs on the wire, even when a driver or pickup location sits below the plate.
    if (value.length < 2 || value.length > 12 || !/[\u4e00-\u9fa5]/.test(value) || platePattern.test(value) ||
        /司机|师傅|先生|女士|联系|电话|地址|乘客|接驾|分钟|公里|目的地|行程|订单|上车|取消|安全中心|导航|服务中|小区|公园|大厦|路口|[东西南北]门|号楼|单元|街道|[路街巷]\d|\d{5}/.test(value)) continue;
    model = value;
    best = gap - coverage * size;
  }
  if (!color) color = model.match(leadingColor)?.[1] ?? "";
  if (color.length === 1) color += "色";
  return { color, vehicle: [service, model].filter(Boolean).join(" · ") };
}

function etaMinutes(blocks: Block[], state: TaxiState | undefined): number {
  let score = 0, minutes = 0, top = Infinity;
  for (const row of blocks) {
    const text = row.text;
    const value = Number(text.match(minutePattern)?.[1]);
    if (!(value >= 1 && value <= 90) || /优惠|倒计时|免费取消|步行/.test(text)) continue;
    let rank = etaAnchor.test(text) ? 10 : 0;
    if (state === "IN_TRIP" && /距目的地|到达|抵达|前往目的地/.test(text)) rank += 20;
    if (state === "PICKUP" && /司机距|距您|赶来|接驾/.test(text)) rank += 20;
    if (!rank && blocks.some(other => other !== row && Math.abs(other.bounds.top - row.bounds.top) < 200 &&
        etaAnchor.test(other.text))) rank = 5;
    if (rank && (rank > score || rank === score && row.bounds.top < top)) {
      score = rank;
      minutes = value;
      top = row.bounds.top;
    }
  }
  return minutes;
}

function arrival(blocks: Block[], capturedAt: number): number {
  // China wall time is independent of the device time zone. Only an evening trip may roll past midnight.
  const sinceMidnight = (capturedAt + 480 * minuteMs) % dayMs;
  for (const { text } of blocks) {
    const match = text.match(arrivalTime);
    if (!match) continue;
    const hour = Number(match[1] ?? match[3]), minute = Number(match[2] ?? match[4]);
    if (hour > 23 || minute > 59) continue;
    const expectedAt = capturedAt - sinceMidnight + (hour * 60 + minute) * minuteMs;
    if (expectedAt >= capturedAt - 5 * minuteMs) return expectedAt;
    if (sinceMidnight >= 18 * 60 * minuteMs && hour <= 6) return expectedAt + dayMs;
  }
  return 0;
}

export function taxiCapture(rows: readonly ParcelRow[], capturedAt: number): TaxiCapture | "missing_eta" | undefined {
  if (!Number.isSafeInteger(capturedAt) || capturedAt <= 0) return;
  const blocks: Block[] = [];
  for (const row of rows) {
    if (!row.bounds) continue;
    const text = row.text.normalize("NFKC").replace(/[\u200b-\u200f\ufeff]/g, "")
      .replace(/[•・‧∙⋅]/g, "·").replace(/\s+/g, " ").trim();
    if (text) blocks.push({ text, bounds: row.bounds });
  }
  const plateMatches = new RegExp(platePattern.source, "g");
  const plates = blocks.flatMap(row => Array.from(row.text.matchAll(plateMatches), match => {
    const plate = (provinces[match[1]] ?? match[1]) + match[2] + match[3].replace(/O/g, "0");
    return { row, plate, suffix: row.text.slice((match.index ?? 0) + match[0].length) };
  })).sort((a, b) => height(b.row) - height(a.row) || a.row.bounds.top - b.row.bounds.top);
  if (!plates.length) return;
  const { row, plate, suffix } = plates[0];
  const all = blocks.map(block => block.text).join(" ");
  if (/取餐码|取件码|寄件码|快递单号|运单号|淘宝闪购|美团外卖/.test(all)) return;
  const state = inTrip.test(all) ? "IN_TRIP" : pickup.test(all) ? "PICKUP" : undefined;
  if (!state && (/行程结束/.test(all) || ending.test(all) && context.test(all))) {
    if (plates.some(other => other.plate !== plate)) return;
    return { action: "cancel", payload: { plate, capturedAt } };
  }
  const minutes = etaMinutes(blocks, state);
  const explicit = state === "IN_TRIP" ? arrival(blocks, capturedAt) : 0;
  if (!minutes && !explicit) return state && context.test(all) ? "missing_eta" : undefined;
  const expectedAt = explicit || capturedAt + minutes * minuteMs;
  const expiresAt = expectedAt + (state === "IN_TRIP" ? 15 : 30) * minuteMs;
  if (expectedAt <= 0 || !Number.isSafeInteger(expiresAt)) return;
  const { color, vehicle } = vehicleDetails(blocks, row, suffix);
  return { action: "publish", payload: {
    plate, title: color ? plate + " · " + color : plate, vehicle, state: state ?? "PICKUP",
    pickupStartedAt: state === "IN_TRIP" ? 0 : capturedAt,
    pickupExpectedAt: state === "IN_TRIP" ? 0 : expectedAt,
    arrivalExpectedAt: state === "IN_TRIP" ? expectedAt : 0, expectedAt, expiresAt, capturedAt,
  } };
}

import type { ParcelRow } from "./parcel-waybill-ocr";

export type TakeoutHint = {
  provider: "meituan" | "taobao";
  merchant?: string;
  arrival?: string;
};

// Keep these rules in sync with Android and tests/fixtures/takeout-captures.json.
const meituanMarker = /美团外卖|^美团(?:订单(?:详情|信息|跟踪)?)?$|放心吃|准时宝/;
const taobaoMarker = /闪购|悦享|吃货豆|食无忧/;
const unrelated = /到店自取|到店取餐|自提订单|堂食|待取餐|待取茶|取餐[码号]|取单[码号]|取茶码|取件码|取货码|提货码|凭证码|口令|(?:pickup|collection)code|^订单号[:：]?[A-Za-z]{0,2}[0-9]{2,6}$|取票码|寄件码|运单号|天天领(?:外卖)?红包|^支付成功$|^付款成功$|优惠券已到账|订单已取消|订单已完成|退款成功|本单[0-9]+分钟送达|^(?:已取消|已送达|已完成|订单已送达)$/i;
const labelledMerchant = /^(?:门店(?:名称)?|店铺(?:名称)?|商家(?:名称)?|店名)\s*[:：]\s*/;
const nonMerchant = /配送|送达|骑手|骑士已|骑士正|订单|联系|商家|地址|收货|收件人|电话|备注|门牌|预计|超时|付款|下单|红包|优惠|满减|支付|取消|客服|详情|去评价|再来一单|点击查看|www\.|淘宝闪购|美团外卖|先生|女士|验证码|复制|小区|单元|街道|宿舍|[路街巷]\d|[0-9]+[号室栋楼]|[0-9]{5}/i;
const merchantPrefix = /(?:[（(][^（）()]*|咖啡|茶铺|茶社|茶馆|小馆|餐厅|餐馆|饭馆|饭店|烘焙|面馆|coffee|cafe|pizza)$/i;
const clock = "((?:[01]?\\d|2[0-3]):[0-5]\\d)";
const interval = clock + "(?:[-~—–至]" + clock + ")?";
const timeRow = new RegExp("^" + interval + "$");
const time = new RegExp("(^|[^\\d–—~至-])" + interval + "(?![\\d:–—~至-])", "g");
const otherTime = /未送达|赔付|取消|付款|支付|下单|营业|工作时间|服务时间|取餐时间|为什么|[?？]|预计还需/;
const otherLabel = /^(?:营业时间|营业时段|工作时间|服务时间|取餐时间|超时赔付|赔付时段):?$/;

function estimateAt(rows: string[], index: number): string | undefined {
  const text = rows[index], before = rows[index - 1] ?? "", after = rows[index + 1] ?? "";
  if (otherTime.test(text) || (timeRow.test(text) && otherLabel.test(before))) return;
  const times = [...text.matchAll(time)];
  if (times.length !== 1) return;
  const [full, prefix, first, last] = times[0];
  if (!last) {
    const at = times[0].index! + prefix.length;
    const inline = (text.includes("送达") && text.slice(0, at).includes("预计")) ||
      text.startsWith("预计送达", times[0].index! + full.length);
    if (!inline && !(timeRow.test(text) && (/^预计送达(?:时间)?:?$/.test(before) || after === "预计送达"))) return;
  }
  const start = first.padStart(5, "0");
  const end = last?.padStart(5, "0");
  return !end ? start : validInterval(start, end) ? start + "–" + end : undefined;
}

function merchantHeading(line: string): string | undefined {
  const arrow = /\s*[>＞›〉]$/;
  const heading = line.replace(labelledMerchant, "").replace(arrow, "");
  const name = heading.split(/…|\.{2,}/, 1)[0].trim().replace(/\s+/g, " ");
  if (!name || name.length > 80 || nonMerchant.test(name.replace(/\s/g, "")) ||
      !/^[\u3400-\u9fffA-Za-z0-9][\u3400-\u9fffA-Za-z0-9 （）()·•&'’+.-]*$/.test(name)) return;
  if (labelledMerchant.test(line) || arrow.test(line) || /店[）)]?$/.test(name) ||
      (/…|\.{2,}/.test(heading) && merchantPrefix.test(name))) return name;
}

function validInterval(start: string, end: string): boolean {
  const minutes = (text: string) => Number(text.slice(0, 2)) * 60 + Number(text.slice(3));
  const duration = (minutes(end) - minutes(start) + 1440) % 1440;
  return duration > 0 && duration <= 720;
}

export function takeoutHint(rows: readonly ParcelRow[]): TakeoutHint | undefined {
  const lines = rows.map(row => row.text.trim());
  const compact = lines.map(line => line.normalize("NFKC").replace(/\s/g, ""));
  if (compact.some(line => unrelated.test(line))) return;
  const headings = lines.map(merchantHeading);
  const evidence = compact.filter((_, index) => !headings[index]);
  let meituan = evidence.some(line => meituanMarker.test(line));
  let taobao = evidence.some(line => taobaoMarker.test(line));
  // Taobao orders can also say 联系骑手. Rider wording is only a fallback.
  if (!meituan && !taobao) {
    meituan = evidence.some(line => line.includes("骑手"));
    taobao = evidence.some(line => line.includes("骑士"));
  }
  if (meituan === taobao) return;
  const provider = meituan ? "meituan" : "taobao";
  const merchants = new Set<string>();
  const arrivals = new Set<string>();
  headings.forEach((name, index) => {
    if (name) merchants.add(name);
    const estimate = estimateAt(compact, index);
    if (estimate) arrivals.add(estimate);
  });
  if ([...arrivals].some(value => value.includes("–"))) {
    for (const value of arrivals) if (!value.includes("–")) arrivals.delete(value);
  }
  const names = [...merchants];
  const merchant = names.find(name => names.every(prefix => name.startsWith(prefix)));
  // A mixed list cannot bind an estimate to any one merchant.
  const arrival = arrivals.size === 1 && (!names.length || merchant) ? [...arrivals][0] : undefined;
  return { provider, ...(merchant ? { merchant } : {}), ...(arrival ? { arrival } : {}) };
}

import { gatewayCredentialForLocalCache } from "./credentials";
import { postGateway, transientGatewayFailure } from "./gateway";
import { savedKeyActivatedElsewhere } from "./scripting-activation";
import type { ParcelRow } from "./parcel-waybill-ocr";

export type TakeoutHint = {
  provider: "meituan" | "taobao";
  merchant?: string;
  arrival?: string;
};

// Keep these rules in sync with Android and tests/fixtures/takeout-captures.json.
const platform = /^(美团外卖|淘宝闪购)(?:订单(?:详情|信息|跟踪)?)?$/;
const active = /^(?:商家已接单|骑手正(?:在)?赶往商家|骑手到店取货中|骑手已到店|骑手已取货|骑手正在送货|骑手配送中|骑手已接单|已送出|配送中)$/;
const unrelated = /到店自取|到店取餐|自提订单|取餐码|取件码|寄件码|运单号|订单已取消|订单已完成|退款成功|^(?:已取消|已送达|已完成|订单已送达)$/;
const labelledMerchant = /^(?:门店(?:名称)?|店铺(?:名称)?|商家(?:名称)?|店名)\s*[:：]\s*/;
const nonMerchant = /配送|送达|骑手|订单|联系|商家|地址|收货|收件人|电话|备注|门牌|预计|超时|付款|下单|红包|优惠|满减|支付|取消|客服|详情|去评价|再来一单|点击查看|www\.|淘宝闪购|美团外卖|先生|女士|验证码|复制|小区|单元|街道|宿舍|[路街巷]\d|[0-9]+[号室栋楼]|[0-9]{5}/i;
const merchantPrefix = /(?:[（(][^（）()]*|咖啡|茶铺|茶社|茶馆|小馆|餐厅|餐馆|饭馆|饭店|烘焙|面馆|coffee|cafe|pizza)$/i;
const estimate = /^预计(?:送达(?:时间)?[:：]?)?((?:[01]?\d|2[0-3]):[0-5]\d)(?:[-~～—–至]((?:[01]?\d|2[0-3]):[0-5]\d))?(?:送达)?(?:[（(]已超时[）)])?$/;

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
  const compact = lines.map(line => line.replace(/\s/g, ""));
  const providers = new Set(compact.map(line => line.match(platform)?.[1]).filter(Boolean));
  if (providers.size !== 1 || !compact.some(line => active.test(line)) || compact.some(line => unrelated.test(line))) return;
  const provider = providers.has("美团外卖") ? "meituan" : "taobao";
  const merchants = new Set<string>();
  const arrivals = new Set<string>();
  lines.forEach((line, index) => {
    const name = merchantHeading(line);
    if (name) merchants.add(name);
    const text = compact[index].replace(/：/g, ":");
    const times = estimate.exec(text);
    if (times && text.includes("送达")) {
      const start = times[1].padStart(5, "0");
      const end = times[2]?.padStart(5, "0");
      if (!end || validInterval(start, end)) arrivals.add(end ? start + "–" + end : start);
    }
  });
  const names = [...merchants];
  const merchant = names.find(name => names.every(prefix => name.startsWith(prefix)));
  // A mixed list cannot bind an estimate to any one merchant.
  const arrival = arrivals.size === 1 && (!names.length || merchant) ? [...arrivals][0] : undefined;
  return { provider, ...(merchant ? { merchant } : {}), ...(arrival ? { arrival } : {}) };
}

export function takeoutCaptureGeneration(): number | null {
  const credential = gatewayCredentialForLocalCache();
  return credential && !credential.rejected && !savedKeyActivatedElsewhere() ? credential.generation : null;
}

export type TakeoutResult = "accepted" | "no_subscriber" | "failed" | "cancelled";

export async function submitTakeoutCapture(
  hint: TakeoutHint, sentAt: number, generation: number, isCurrent: () => boolean, deadline: number,
): Promise<TakeoutResult> {
  const deadlineAtMs = Math.min(deadline, Date.now() + 6_000);
  const current = () => isCurrent() && generation === takeoutCaptureGeneration();
  const payload = { eventId: UUID.string().toLowerCase(), sentAt, ...hint };
  // A lost acknowledgement must not cause the same capture to be delivered twice.
  for (let attempt = 0; attempt < 2 && Date.now() < deadlineAtMs; attempt++) {
    if (!current()) return "cancelled";
    try {
      const response = await postGateway("/api/takeout/capture", payload, {
        deadlineAtMs, timeoutMs: 3_000,
        beforeQuery: () => {
          if (!current()) throw new Error("Capture cancelled");
        },
      });
      if (!current()) return "cancelled";
      if (response.ok === true && (response.result === "accepted" || response.result === "no_subscriber")) {
        return response.result;
      }
      return "failed";
    } catch (error) {
      if (!transientGatewayFailure(error)) return "failed";
    }
  }
  return "failed";
}

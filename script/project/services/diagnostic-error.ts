import { RefreshInvalidatedError } from "./refresh-coordination";

const PDD_ORDER_FAILURE_CATEGORIES = {
  pdd_no_order_response: "unknown",
  pdd_order_no_controls: "unknown",
  pdd_receipt_tab_unconfirmed: "unknown",
  pdd_order_unexpected_page: "protocol",
  pdd_order_pending: "timeout",
  pdd_order_redirect: "protocol",
  pdd_no_usable_parcel: "protocol",
  pdd_order_request: "unknown",
  pdd_order_http: "upstream",
  pdd_order_body: "protocol",
  invalid_json: "protocol",
  upstream_business_error: "upstream",
  pdd_order_shape: "protocol",
  pdd_capture_limit: "validation",
  pdd_order_navigation: "unknown",
  pdd_capture_unavailable: "unknown",
} as const;
export type PddOrderFailureCode = keyof typeof PDD_ORDER_FAILURE_CATEGORIES;
export function isPddOrderFailureCode(value: unknown): value is PddOrderFailureCode {
  return typeof value === "string" && Object.hasOwn(PDD_ORDER_FAILURE_CATEGORIES, value);
}

/**
 * R5-NEW-07 ③: a parcel provider's PlatformWireError (platform-wire.ts) names its reason; it reads in the same categories
 * as Pipi's PDD lines (ExpressDiagnosticLog.pddCategory): an expired or verification-gated login is an authorization
 * failure, an unavailable answer a service failure and a changed session a validation failure. Matched by name, as the
 * account errors are, so the logger imports no provider code.
 */
const PLATFORM_WIRE_CATEGORIES: Readonly<Record<string, string>> = {
  expired: "authorization",
  verification: "authorization",
  unavailable: "service",
  changed: "validation",
};

export function classifyDiagnosticError(error: unknown): string {
  if (error instanceof RefreshInvalidatedError) return error.reason;
  const name = error instanceof Error ? error.name.toLowerCase() : "";
  if (name === "recognitionvalidationerror") return "validation";
  if (name === "platformwireerror") {
    const reason = (error as { reason?: unknown }).reason;
    const code = (error as { code?: unknown }).code;
    if (reason === "unavailable" && isPddOrderFailureCode(code)) return PDD_ORDER_FAILURE_CATEGORIES[code];
    const category = typeof reason === "string" ? PLATFORM_WIRE_CATEGORIES[reason] : undefined;
    if (category) return category;
  }
  const message = error instanceof Error ? error.message.toLowerCase() : "";
  const rawCode = error && typeof error === "object" && "code" in error
    ? (error as { code?: unknown }).code
    : "";
  const code = typeof rawCode === "string" ? rawCode.trim().toLowerCase() : "";
  const rawGatewayCode = error && typeof error === "object" && "gatewayCode" in error
    ? (error as { gatewayCode?: unknown }).gatewayCode
    : "";
  const status = Number(
    error && typeof error === "object" && "status" in error
      ? (error as { status?: unknown }).status
      : 0,
  );
  if (name.includes("abort") || message.includes("取消")) return "cancelled";
  if (name.includes("timeout") || message.includes("超时")) return "timeout";
  if (typeof rawGatewayCode === "string" && rawGatewayCode.trim().toLowerCase() === "upstream_unavailable") return "upstream";
  if (status === 401 || status === 403) return "authorization";
  if (status === 408) return "timeout";
  if (status === 429) return "rate_limited";
  if (status >= 500) return "service";
  if (code === "invalid_upstream_response") return "protocol";
  if (code === "invalid_company_code" || code === "invalid_input") {
    return "validation";
  }
  if (code === "rate_limited") return "rate_limited";
  if (
    code === "upstream_rejected" ||
    code === "upstream_unavailable"
  ) return "upstream";
  if (
    name.includes("accountparse") ||
    message.includes("响应与当前运单不匹配") ||
    message.includes("物流信息与当前运单不符")
  ) return "protocol";
  if (name.includes("accountapi")) {
    return message.includes("参数") || message.includes("手机号") ||
        message.includes("验证码") || message.includes("身份") ||
        message.includes("设备验证") || message.includes("无法打开")
      ? "validation"
      : "upstream";
  }
  if (
    name.includes("kuaidi100") ||
    message.includes("暂无轨迹") ||
    message.includes("无法识别")
  ) return "no_result";
  if (
    message.includes("已不在列表") ||
    message.includes("已从列表中移除")
  ) return "removed";
  if (message.includes("状态已更新")) return "state_changed";
  if (message.includes("服务暂不可用")) return "service";
  if (
    message.includes("网络") ||
    message.includes("连接")
  ) return "network";
  if (
    message.includes("token") ||
    message.includes("access key") ||
    message.includes("授权")
  ) return "authorization";
  if (message.includes("保存") || message.includes("storage")) return "storage";
  if (message.includes("手机号") || message.includes("验证码")) return "validation";
  return "unknown";
}

import { createDiagnosticFlowId, diagnosticsRecordingDeadlineAtMs, jdDiagnosticPage, writeDiagnostic } from "./logger";
import { trustedPlatformPage, type WebPlatform } from "./platform-accounts";

function pageKind(platform: WebPlatform, address: string | null) {
  if (!address || address === "about:blank") return "web_empty";
  if (!trustedPlatformPage(platform, address)) return "web_external";
  const { hostname, pathname, protocol } = new URL(address);
  const path = pathname.toLowerCase();
  if (platform === "jingdong") {
    switch (jdDiagnosticPage(protocol, hostname)) {
      case "jd_login": return "web_login";
      case "jd_account": return "web_account";
      case "jd_orders": return "web_orders";
      default: return "web_other";
    }
  }
  if (/^(?:login|passport)\./.test(hostname) || path.includes("/login") || path.includes("/havanaone/")) return "web_login";
  if (hostname === "mobile.yangkeduo.com" && path === "/psnl_goods_help.html") return "web_tracking";
  if (path.includes("/identity-code") || path.includes("/identificationcode")) return "web_identity";
  if (/punish|verify|captcha/.test(path)) return "web_verification";
  return "web_other";
}

const events = ["loadStart", "redirect", "commit", "loadError", "webContentProcessTerminated"] as const;

// A JD login controller can outlive its visible page. Never replace the provider's request filter.
export function observeOfficialPage(web: WebViewController, platform: WebPlatform): () => void {
  const deadline = diagnosticsRecordingDeadlineAtMs();
  if (!deadline || typeof web.addEventListener !== "function") return () => {};
  const flowId = createDiagnosticFlowId();
  const visits = new Map<string, number>();
  let last = "web_empty";
  let closed = false;
  function record(gateReason: string, result: string, attempted: number, redirectPresent?: boolean) {
    writeDiagnostic("platform.web.navigation", {
      flowId, sourceProvider: platform, stage: "callback", gateReason, result, attempted, redirectPresent,
    });
  }
  function observe(event: WebViewEvent) {
    if (closed || !event.isMainFrame || diagnosticsRecordingDeadlineAtMs() !== deadline) return;
    const page = pageKind(platform, event.state.url);
    // A commit can supply the first usable URL, but does not start a second visit.
    if (event.type === "commit" && page === last) return;
    last = page;
    const failed = event.type === "loadError" || event.type === "webContentProcessTerminated";
    const key = failed ? "web_failure" : page;
    const n = (visits.get(key) ?? 0) + 1;
    visits.set(key, n);
    if (n <= 3) record(page, failed ? "failed" : "received", n, event.type === "redirect");
  }
  function listen(add: boolean) {
    for (const type of events) {
      try {
        const pending = add ? web.addEventListener(type, observe) : web.removeEventListener(type, observe);
        void pending.catch(() => {});
      } catch { /* The host may have disposed the WebView before its presentation unwinds. */ }
    }
  }
  listen(true);
  return () => {
    if (closed) return;
    closed = true;
    listen(false);
    if (!visits.size || diagnosticsRecordingDeadlineAtMs() !== deadline) return;
    for (const [page, n] of visits) if (n > 3) record(page, "retry", n);
    record(last, "complete", visits.get(last) ?? 0);
  };
}

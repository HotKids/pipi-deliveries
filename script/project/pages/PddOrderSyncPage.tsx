import { AbortController, ProgressView, Text, VStack, WebView, useRef, useState } from "scripting";
import type { AppState } from "../models";
import { platformRefreshMessage, refreshPlatformParcels } from "../services/platform-parcel-sync";
import { createProjectionViewportHost, type ProjectionViewportView } from "../services/projection-viewport";

// A committed URL may contain account and order identifiers. Only display known page names.
function pageLabel(raw: string | null): string | undefined {
  if (!raw || raw === "about:blank") return;
  try {
    const url = new URL(raw);
    if (url.origin === "https://mobile.yangkeduo.com") {
      switch (url.pathname) {
        case "/orders.html": return "订单列表";
        case "/personal.html": return "个人中心";
        case "/login.html": return "登录页";
        case "/goods.html": return "商品页";
        case "/order.html": return "订单详情";
        case "/psnl_goods_help.html": return "物流详情";
        case "/": case "/index.html": return "拼多多首页";
        default: return "拼多多其他页面";
      }
    }
  } catch { /* The page can be replaced before WebKit commits a URL. */ }
  return "其他页面";
}

export function PddOrderSyncPage({ onStateChange }: { onStateChange: (state: AppState) => void }) {
  const [view, setView] = useState<ProjectionViewportView | null>(null);
  const [steps, setSteps] = useState<string[]>([]);
  const [orderCounts, setOrderCounts] = useState("");
  const [result, setResult] = useState("");
  const run = useRef<AbortController | null>(null);

  function start() {
    if (run.current) return;
    const abort = new AbortController();
    run.current = abort;
    setSteps([]);
    setOrderCounts("");
    setView(null);
    setResult("");
    function note(label: string) {
      if (!abort.signal.aborted) setSteps(current =>
        current[current.length - 1] === label ? current : [...current.slice(-5), label]);
    }
    const host = createProjectionViewportHost(next => {
      if (!abort.signal.aborted) setView(next);
    });
    void refreshPlatformParcels(onStateChange, "manual", "pinduoduo", undefined, {
      signal: abort.signal,
      viewport: {
        mount(web) {
          void web.addEventListener?.("commit", event => {
            const label = event.isMainFrame && pageLabel(event.state.url);
            if (label) note(label);
          }).catch(() => undefined);
          return host.mount(web);
        },
        unmount: host.unmount,
      },
      onControl: label => note("点击" + label),
      onOrderCounts: (read, recent) => {
        if (!abort.signal.aborted) setOrderCounts(`读到 ${read} 个运单 · 近 14 天 ${recent} 个`);
      },
    }).then(outcome => {
      if (!abort.signal.aborted) setResult(platformRefreshMessage(outcome));
    }, () => {
      if (!abort.signal.aborted) setResult("拼多多同步失败，请稍后重试");
    });
  }

  return (
    <VStack spacing={8} frame={{ maxWidth: "infinity", maxHeight: "infinity" }}
      navigationTitle="拼多多订单同步" navigationBarTitleDisplayMode="inline"
      onAppear={start} onDisappear={() => { run.current?.abort(); run.current = null; }}>
      {steps.length ? <Text font="footnote" foregroundStyle="secondaryLabel"
        padding={{ horizontal: 16 }}>{steps.join(" → ")}</Text> : null}
      {orderCounts ? <Text font="footnote" foregroundStyle="secondaryLabel">{orderCounts}</Text> : null}
      {view ? <WebView key={view.id} controller={view.controller}
        frame={{ maxWidth: "infinity", maxHeight: "infinity" }} onAppear={view.appeared} />
        : result ? <Text>{result}</Text> : <ProgressView />}
    </VStack>
  );
}

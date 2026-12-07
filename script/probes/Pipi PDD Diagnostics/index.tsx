import { AbortController, Navigation, NavigationStack, ProgressView, Script, Text, VStack, WebView, useRef, useState } from "scripting";
import { isPddOrderFailureCode } from "./services/logger";
import { platformSession } from "./services/platform-accounts";
import { recentPddDiscovery } from "./services/platform-parcel-data";
import { fetchPddOrders } from "./services/platform-web-parcels";
import { createProjectionViewportHost, type ProjectionViewportView } from "./services/projection-viewport";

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

function PddOrderSyncPage() {
  const [view, setView] = useState<ProjectionViewportView | null>(null);
  const [steps, setSteps] = useState<string[]>([]);
  const [result, setResult] = useState("");
  const run = useRef<AbortController | null>(null);

  function start() {
    if (run.current) return;
    const session = platformSession("pinduoduo");
    if (!session) {
      setResult("当前调试项目没有可用的拼多多登录状态");
      return;
    }
    const abort = new AbortController();
    run.current = abort;
    setSteps([]);
    setView(null);
    setResult("");
    function note(label: string) {
      if (!abort.signal.aborted) setSteps(current =>
        current[current.length - 1] === label ? current : [...current.slice(-5), label]);
    }
    const host = createProjectionViewportHost(next => {
      if (!abort.signal.aborted) setView(next);
    });
    void fetchPddOrders(session, {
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
    }).then(orders => {
      if (abort.signal.aborted) return;
      const now = Date.now();
      const recent = orders.filter(parcel => recentPddDiscovery(parcel, now)).length;
      setResult(`读到 ${orders.length} 个运单 · 近 14 天 ${recent} 个`);
    }, (error: unknown) => {
      if (abort.signal.aborted) return;
      const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
      setResult(isPddOrderFailureCode(code) ? `订单读取未完成（${code}）` : "订单读取未完成");
    });
  }

  return (
    <VStack spacing={8} frame={{ maxWidth: "infinity", maxHeight: "infinity" }}
      navigationTitle="拼多多订单同步" navigationBarTitleDisplayMode="inline"
      onAppear={start} onDisappear={() => { run.current?.abort(); run.current = null; }}>
      {steps.length ? <Text font="footnote" foregroundStyle="secondaryLabel"
        padding={{ horizontal: 16 }}>{steps.join(" → ")}</Text> : null}
      {view ? <WebView key={view.id} controller={view.controller}
        frame={{ maxWidth: "infinity", maxHeight: "infinity" }} onAppear={view.appeared} />
        : result ? <Text>{result}</Text> : <ProgressView />}
    </VStack>
  );
}

async function run() {
  try {
    await Navigation.present({ element: <NavigationStack><PddOrderSyncPage /></NavigationStack> });
  } finally {
    Script.exit();
  }
}

void run();

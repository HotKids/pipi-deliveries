import assert from "node:assert/strict";
import {
  CAINIAO_H5_ASSET_BASELINE_VERSION,
  brandChainJavaScript,
  clearRememberedCainiaoH5BrandCodes,
  forgetRememberedCainiaoH5BrandCode,
  isJtFamilyCainiaoBrand,
  rememberCainiaoH5BrandCode,
  rememberedCainiaoH5BrandCode,
  scrapeCainiaoH5Timeline,
  trustedCainiaoH5Route,
} from "../services/cainiao-h5";

const ROUTE =
  "https://page.cainiao.com/guoguo/app-myexpress-taobao/ld.html?secretKey=test-only";
const WAYBILL = "SF1234567890123";
const SUCCESS_AT_MS = Date.UTC(2026, 7, 30, 12, 0, 0);

assert.equal(CAINIAO_H5_ASSET_BASELINE_VERSION, "0.0.8");

assert.equal(trustedCainiaoH5Route(ROUTE), true);
assert.equal(
  trustedCainiaoH5Route("https://detail.taobao.com/express?id=1"),
  true,
);
assert.equal(trustedCainiaoH5Route("http://page.cainiao.com/detail"), false);
assert.equal(
  trustedCainiaoH5Route("https://page.cainiao.com.attacker.invalid/detail"),
  false,
);
assert.equal(trustedCainiaoH5Route("not-a-route"), false);
assert.equal(
  trustedCainiaoH5Route(`https://page.cainiao.com/detail?x=${"a".repeat(20_000)}`),
  false,
);

type RequestGuard = (request: {
  url: string;
  navigationType?: string;
}) => Promise<boolean>;

const body = {} as Record<string, unknown>;
const emptyDocument = {
  body,
  querySelector(selector: string): unknown {
    if (selector === ".package-status") return null;
    return null;
  },
  querySelectorAll(): unknown[] {
    return [];
  },
};

Object.assign(globalThis, {
  window: { location: { href: ROUTE } },
  document: emptyDocument,
});

let vueCreationOptions: unknown = null;
let vueDisposed = 0;
let vueEvaluations = 0;
let passiveHttpsAllowed: boolean | null = null;
let insecureRequestAllowed: boolean | null = null;
let activeUntrustedAllowed: boolean | null = null;
let activeTrustedAllowed: boolean | null = null;

class VueCainiaoWebView {
  shouldAllowRequest?: RequestGuard;

  constructor(options: unknown) {
    vueCreationOptions = options;
  }

  async loadURL(url: string): Promise<boolean> {
    assert.equal(url, ROUTE);
    passiveHttpsAllowed = await this.shouldAllowRequest?.({
      url: "https://cn.alicdn.com/cainiao/runtime.js",
      navigationType: "other",
    }) ?? null;
    insecureRequestAllowed = await this.shouldAllowRequest?.({
      url: "http://cn.alicdn.com/cainiao/runtime.js",
      navigationType: "other",
    }) ?? null;
    activeUntrustedAllowed = await this.shouldAllowRequest?.({
      url: "https://attacker.invalid/landing",
      navigationType: "linkActivated",
    }) ?? null;
    activeTrustedAllowed = await this.shouldAllowRequest?.({
      url: "https://detail.taobao.com/express",
      navigationType: "linkActivated",
    }) ?? null;
    return true;
  }

  async evaluateJavaScript<T>(source: string): Promise<T> {
    vueEvaluations++;
    new Function(source);
    assert.equal(source.includes(ROUTE), false);
    assert.equal(source.includes(WAYBILL), false);
    assert.equal(source.includes("secretKey"), false);
    if (vueEvaluations === 2) {
      body.__vue__ = {
        _data: {
          cpInfo: { statusDesc: "已签收" },
          feed: [{
            time: "2026-08-29 10:20:00",
            standerdDesc: "您的包裹已签收",
          }, {
            time: "2026-08-30 11:30:00",
            standerdDesc: "  快件已由本人签收  ",
          }, {
            time: "invalid",
            standerdDesc: "无效时间不会进入时间线",
          }],
        },
      };
    }
    return new Function(source)() as T;
  }

  dispose(): void {
    vueDisposed++;
  }
}

Object.assign(globalThis, { WebViewController: VueCainiaoWebView });
let vueDiagnostics: Parameters<NonNullable<Parameters<
  typeof scrapeCainiaoH5Timeline
>[1]>>[0] | null = null;
const vueTimeline = await scrapeCainiaoH5Timeline({
  routeUrl: ROUTE,
  waybill: WAYBILL,
  courierCode: "SF",
  companyName: "顺丰速运",
  successAtMs: SUCCESS_AT_MS,
  deadlineAtMs: Date.now() + 2_000,
}, (diagnostics) => {
  vueDiagnostics = diagnostics;
});

assert.deepEqual(vueCreationOptions, { ephemeral: true });
assert.equal(passiveHttpsAllowed, true);
assert.equal(insecureRequestAllowed, false);
assert.equal(activeUntrustedAllowed, false);
assert.equal(activeTrustedAllowed, true);
assert.equal(vueDisposed, 1);
assert.equal(vueTimeline?.provider, "cn_h5");
assert.equal(vueTimeline?.waybill, WAYBILL);
assert.equal(vueTimeline?.courierCode, "SF");
assert.equal(vueTimeline?.companyName, "顺丰速运");
assert.equal(vueTimeline?.semantic, "COMPLETED");
assert.equal(vueTimeline?.latestTimeText, "2026-08-30 11:30:00");
assert.equal(vueTimeline?.latestDetail, "快件已由本人签收");
assert.equal(vueTimeline?.tracks.length, 2);
assert.equal(vueTimeline?.successAtMs, SUCCESS_AT_MS);
assert.deepEqual(vueTimeline?.tracks[0]?.raw, {
  _pipiStatusSource: "web",
});
assert.equal(vueDiagnostics?.extractionSource, "vue");
assert.equal(vueDiagnostics?.routePresent, true);
assert.equal(vueDiagnostics?.routeTrusted, true);
assert.equal(vueDiagnostics?.waybillPresent, true);
assert.equal(vueDiagnostics?.rawTrackCount, 3);
assert.equal(vueDiagnostics?.validTrackCount, 2);
assert.equal(vueDiagnostics?.trackCount, 2);
assert.equal(vueDiagnostics?.exitReason, "timed_tracks");
assert.equal(vueDiagnostics?.evaluationAttempts, 2);
assert.equal(vueDiagnostics?.evaluationFailures, 0);

function domNode(values: Record<string, string>) {
  return {
    querySelector(selector: string): { textContent: string } | null {
      return selector in values ? { textContent: values[selector] } : null;
    },
  };
}

const statusNode = { textContent: "运输中" };
const domDocument = {
  body: {},
  querySelector(selector: string): unknown {
    if (selector === ".package-status") return statusNode;
    return null;
  },
  querySelectorAll(selector: string): unknown[] {
    if (selector !== ".feed-item") return [];
    return [domNode({
      ".feed-item_time": "08:09",
      ".feed-item_date": "2026-08-28",
      ".feed-item_content": "快件到达深圳转运中心",
    })];
  },
};
Object.assign(globalThis, { document: domDocument });

let domDisposed = 0;
class DomCainiaoWebView {
  shouldAllowRequest?: RequestGuard;

  async loadURL(): Promise<boolean> {
    return true;
  }

  async evaluateJavaScript<T>(source: string): Promise<T> {
    new Function(source);
    return new Function(source)() as T;
  }

  dispose(): void {
    domDisposed++;
  }
}

Object.assign(globalThis, { WebViewController: DomCainiaoWebView });
const domTimeline = await scrapeCainiaoH5Timeline({
  routeUrl: ROUTE,
  waybill: WAYBILL,
  courierCode: "SF",
  companyName: "顺丰速运",
  deadlineAtMs: Date.now() + 1_000,
});
assert.equal(domTimeline?.semantic, "TRANSIT");
assert.equal(domTimeline?.latestTimeText, "2026-08-28 08:09:00");
assert.equal(domTimeline?.latestDetail, "快件到达深圳转运中心");
assert.equal(domDisposed, 1);

let untrustedCreations = 0;
class MustNotCreateWebView {
  constructor() {
    untrustedCreations++;
  }
}
Object.assign(globalThis, { WebViewController: MustNotCreateWebView });
let rejectedRouteDiagnostics: Parameters<NonNullable<Parameters<
  typeof scrapeCainiaoH5Timeline
>[1]>>[0] | null = null;
assert.equal(await scrapeCainiaoH5Timeline({
  routeUrl: "https://cainiao.com.attacker.invalid/detail",
  waybill: WAYBILL,
  courierCode: "SF",
  companyName: "顺丰速运",
}, (diagnostics) => {
  rejectedRouteDiagnostics = diagnostics;
}), null);
assert.equal(untrustedCreations, 0);
assert.equal(rejectedRouteDiagnostics?.routePresent, true);
assert.equal(rejectedRouteDiagnostics?.routeTrusted, false);
assert.equal(rejectedRouteDiagnostics?.evaluationAttempts, 0);
assert.equal(rejectedRouteDiagnostics?.exitReason, "route_untrusted");

let failedLoadDisposed = 0;
class FailedLoadCainiaoWebView {
  shouldAllowRequest?: RequestGuard;

  loadURL(): Promise<boolean> {
    throw new Error("synthetic load failure");
  }

  async evaluateJavaScript<T>(): Promise<T> {
    throw new Error("evaluation must not run after a synchronous load failure");
  }

  dispose(): void {
    failedLoadDisposed++;
  }
}
Object.assign(globalThis, { WebViewController: FailedLoadCainiaoWebView });
assert.equal(await scrapeCainiaoH5Timeline({
  routeUrl: ROUTE,
  waybill: WAYBILL,
  courierCode: "SF",
  companyName: "顺丰速运",
}), null);
assert.equal(failedLoadDisposed, 1);

let timedOutDisposed = 0;
class TimedOutCainiaoWebView {
  shouldAllowRequest?: RequestGuard;

  loadURL(): Promise<boolean> {
    return new Promise<boolean>(() => {});
  }

  async evaluateJavaScript<T>(): Promise<T> {
    throw new Error("synthetic page-not-ready failure");
  }

  dispose(): void {
    timedOutDisposed++;
  }
}
Object.assign(globalThis, { WebViewController: TimedOutCainiaoWebView });
let timeoutDiagnostics: Parameters<NonNullable<Parameters<
  typeof scrapeCainiaoH5Timeline
>[1]>>[0] | null = null;
assert.equal(await scrapeCainiaoH5Timeline({
  routeUrl: ROUTE,
  waybill: WAYBILL,
  courierCode: "SF",
  companyName: "顺丰速运",
  deadlineAtMs: Date.now() + 20,
}, (diagnostics) => {
  timeoutDiagnostics = diagnostics;
}), null);
assert.equal((timeoutDiagnostics?.evaluationAttempts || 0) >= 1, true);
assert.equal((timeoutDiagnostics?.evaluationFailures || 0) >= 1, true);
assert.equal(timeoutDiagnostics?.rawTrackCount, 0);
assert.equal(timeoutDiagnostics?.validTrackCount, 0);
assert.equal(timeoutDiagnostics?.trackCount, 0);
assert.equal(timeoutDiagnostics?.exitReason, "deadline_exhausted");
assert.equal(timedOutDisposed, 1);

let cancelledEvaluations = 0;
let cancelledDisposed = 0;
let cancelledDiagnostics = 0;
class CancelledCainiaoWebView {
  shouldAllowRequest?: RequestGuard;

  async loadURL(): Promise<boolean> {
    return true;
  }

  evaluateJavaScript<T>(): Promise<T> {
    cancelledEvaluations++;
    return new Promise<T>(() => {});
  }

  dispose(): void {
    cancelledDisposed++;
  }
}

Object.assign(globalThis, { WebViewController: CancelledCainiaoWebView });
const cancelledController = new AbortController();
const cancelledTimeline = scrapeCainiaoH5Timeline({
  routeUrl: ROUTE,
  waybill: WAYBILL,
  courierCode: "SF",
  companyName: "顺丰速运",
  deadlineAtMs: Date.now() + 10_000,
  signal: cancelledController.signal,
}, () => {
  cancelledDiagnostics++;
});
await Promise.resolve();
assert.equal(cancelledEvaluations, 1);
cancelledController.abort();
await assert.rejects(
  cancelledTimeline,
  (error: unknown) => error instanceof Error && error.name === "OperationTimeoutError",
);
assert.equal(cancelledDisposed, 1);
assert.equal(cancelledDiagnostics, 0);
await new Promise<void>((resolve) => setTimeout(resolve, 20));
assert.equal(cancelledEvaluations, 1);

let blockedEvaluationDisposed = 0;
let blockedEvaluationDiagnostics = 0;
class BlockingCainiaoWebView {
  shouldAllowRequest?: RequestGuard;

  async loadURL(): Promise<boolean> {
    return true;
  }

  evaluateJavaScript<T>(): Promise<T> {
    const startedAt = Date.now();
    while (Date.now() - startedAt < 40) {
      // Simulate a native bridge that blocks JS timers past the parent deadline.
    }
    return Promise.resolve({
      extractionSource: "dom",
      statusText: "运输中",
      tracks: [{
        timeText: "2026-08-30 12:00:00",
        detail: "快件运输中",
      }],
    } as T);
  }

  dispose(): void {
    blockedEvaluationDisposed++;
  }
}

Object.assign(globalThis, { WebViewController: BlockingCainiaoWebView });
const blockedCainiaoController = new AbortController();
const blockedCainiaoAbort = setTimeout(
  () => blockedCainiaoController.abort(),
  5,
);
const blockedCainiaoTimeline = await scrapeCainiaoH5Timeline({
  routeUrl: ROUTE,
  waybill: WAYBILL,
  courierCode: "SF",
  companyName: "顺丰速运",
  deadlineAtMs: Date.now() + 5,
  signal: blockedCainiaoController.signal,
}, () => {
  blockedEvaluationDiagnostics++;
});
assert.equal(blockedCainiaoTimeline, null);
await new Promise<void>((resolve) => setTimeout(resolve, 0));
clearTimeout(blockedCainiaoAbort);
assert.equal(blockedCainiaoController.signal.aborted, true);
assert.equal(blockedEvaluationDisposed, 1);
assert.equal(blockedEvaluationDiagnostics, 0, "expired signal-bound reads publish no timeline diagnostics");

// Owner 2026-12-02: Cainiao H5 documentStart mtop.request brandCode chain (JT -> HTKY -> JTSD -> fallback, J-3 / J-4 / J-8 / J-10 / J-11)
{
  clearRememberedCainiaoH5BrandCodes();
  const jtWaybill = "JT0000000091426";
  const htkyWaybill = "JT0000000082519";
  const jtRoute =
    `https://page.cainiao.com/guoguo/app-myexpress-taobao/ld.html?from=LIANXIANG&secretKey=test-jt&mailNo=${jtWaybill}&cpCode=HTKY`;
  const htkyRoute =
    `https://page.cainiao.com/guoguo/app-myexpress-taobao/ld.html?from=LIANXIANG&secretKey=test-htky&mailNo=${htkyWaybill}&cpCode=HTKY`;
  assert.equal(brandChainJavaScript().includes("secretKey"), false);
  assert.equal(brandChainJavaScript().includes("https://"), false);
  assert.equal(brandChainJavaScript().includes("_fetchData"), false);
  assert.equal(brandChainJavaScript().includes("fetchDetail"), false);

  // J-10: isJtFamilyCainiaoBrand matches ONLY JT / HTKY / JTSD and skips SF, YTO, ZTO, STO, YD, EMS.
  assert.equal(isJtFamilyCainiaoBrand("JT", ROUTE), true);
  assert.equal(isJtFamilyCainiaoBrand("HTKY", ROUTE), true);
  assert.equal(isJtFamilyCainiaoBrand("JTSD", ROUTE), true);
  assert.equal(isJtFamilyCainiaoBrand("", jtRoute), true);
  for (const nonJt of ["SF", "YTO", "ZTO", "STO", "YD", "EMS", "POSTB"]) {
    assert.equal(
      isJtFamilyCainiaoBrand(nonJt, `https://page.cainiao.com/guoguo/app-myexpress-taobao/ld.html?secretKey=test&mailNo=${WAYBILL}&cpCode=${nonJt}`),
      false,
    );
  }

  // Verify scrapeCainiaoH5Timeline skips addUserScript completely for non-JT carriers (SF).
  let sfUserScriptInstalled = false;
  const sfRoute = `https://page.cainiao.com/guoguo/app-myexpress-taobao/ld.html?secretKey=test-sf&mailNo=${WAYBILL}&cpCode=SF`;
  const sfPageBody: Record<string, unknown> = {};
  Object.assign(globalThis, {
    window: { location: { href: sfRoute } },
    document: {
      body: sfPageBody,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {},
    },
  });
  class NonJtSkipUserScriptWebView {
    shouldAllowRequest?: RequestGuard;
    async addUserScript(): Promise<string> {
      sfUserScriptInstalled = true;
      return "unexpected";
    }
    async loadURL(): Promise<boolean> {
      sfPageBody.__vue__ = {
        _data: {
          cpInfo: { statusDesc: "运输中" },
          feed: [{ time: "2026-12-01 12:00:00", standerdDesc: "顺丰已揽收" }],
        },
      };
      return true;
    }
    async evaluateJavaScript<T>(source: string): Promise<T> {
      assert.equal(source.includes("installBrandChain"), false, "extraction script must never install brand chain");
      assert.equal(source.includes("_fetchData"), false, "extraction script must not call internal _fetchData (J-11②)");
      return new Function(source)() as T;
    }
    dispose(): void {}
  }
  Object.assign(globalThis, { WebViewController: NonJtSkipUserScriptWebView });
  const sfTimeline = await scrapeCainiaoH5Timeline({
    routeUrl: sfRoute,
    waybill: WAYBILL,
    courierCode: "SF",
    companyName: "顺丰速运",
    deadlineAtMs: Date.now() + 2_000,
  });
  assert.equal(sfUserScriptInstalled, false, "non-JT carrier must NOT install brandChain userScript (J-10)");
  assert.equal(sfTimeline?.tracks.length, 1);

  // Case 1: addUserScript runs at documentStart BEFORE window.lib exists, then ld.js calls HTKY -> tries JT first and succeeds immediately.
  const chainOrder: string[] = [];
  let userScriptMeta: { injectionTime: string; forMainFrameOnly: boolean; source: string } | null = null;
  const pageWindow: Record<string, unknown> = {
    location: { href: jtRoute },
  };
  const pageBody: Record<string, unknown> = {};
  Object.assign(globalThis, {
    window: pageWindow,
    document: {
      body: pageBody,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {},
    },
  });

  class BrandChainJtFirstWebView {
    shouldAllowRequest?: RequestGuard;

    async addUserScript(options: {
      source: string;
      injectionTime: "documentStart";
      forMainFrameOnly: boolean;
    }): Promise<string> {
      userScriptMeta = options;
      new Function(options.source)();
      return "cainiao-brand-chain";
    }

    async loadURL(url: string): Promise<boolean> {
      assert.equal(url, jtRoute);
      pageWindow.lib = {
        mtop: {
          request(opts: { api: string; data: { mailNo: string; brandCode: string; secretKey: string } }) {
            chainOrder.push(opts.data.brandCode);
            assert.equal(opts.data.secretKey, "test-jt");
            return Promise.resolve({
              ret: ["SUCCESS::调用成功"],
              data: {
                detailViewList: [{
                  mailNo: jtWaybill,
                  detailList: [
                    { time: "2026-12-01 09:10:00", standerdDesc: "极兔速递 已揽收" },
                    { time: "2026-12-01 21:30:00", standerdDesc: "快件离开金华转运中心" },
                  ],
                }],
              },
            });
          },
        },
      };
      const mtop = (pageWindow.lib as { mtop: { request: (opts: unknown) => Promise<{ data: { detailViewList: Array<{ detailList: unknown[] }> } }> } }).mtop;
      const response = await mtop.request({
        api: "mtop.cainiao.ld.detail.h5.mailNo.resCode.get",
        v: "1.0",
        data: { mailNo: jtWaybill, brandCode: "HTKY", secretKey: "test-jt" },
      });
      pageBody.__vue__ = {
        _data: {
          cpInfo: { statusDesc: "运输中" },
          feed: response.data.detailViewList[0].detailList,
        },
      };
      return true;
    }

    async evaluateJavaScript<T>(source: string): Promise<T> {
      assert.equal(source.includes("secretKey"), false);
      return new Function(source)() as T;
    }

    dispose(): void {}
  }

  Object.assign(globalThis, { WebViewController: BrandChainJtFirstWebView });
  const jtTimeline = await scrapeCainiaoH5Timeline({
    routeUrl: jtRoute,
    waybill: jtWaybill,
    courierCode: "HTKY",
    companyName: "极兔速递",
    deadlineAtMs: Date.now() + 2_000,
  });
  assert.equal(userScriptMeta?.injectionTime, "documentStart");
  assert.equal(userScriptMeta?.forMainFrameOnly, true);
  assert.deepEqual(chainOrder, ["JT"]);
  assert.equal(jtTimeline?.tracks.length, 2);
  assert.equal(jtTimeline?.latestDetail, "快件离开金华转运中心");
  assert.equal(rememberedCainiaoH5BrandCode(jtWaybill), "JT");

  // Case 1b (J-3 & J-8): JT fails / empty -> HTKY succeeds on 1st open of htkyWaybill;
  // opening the SAME waybill a 2nd time in a fresh WebView tries remembered HTKY FIRST (1 request)!
  const twoOpensLog: string[][] = [];
  let activeOpenWindow: Record<string, unknown> = {};
  let activeOpenBody: Record<string, unknown> = {};
  class HtkyMemoryWebView {
    shouldAllowRequest?: RequestGuard;

    async addUserScript(options: {
      source: string;
      injectionTime: "documentStart";
      forMainFrameOnly: boolean;
    }): Promise<string> {
      activeOpenWindow = { location: { href: htkyRoute } };
      activeOpenBody = {};
      Object.assign(globalThis, {
        window: activeOpenWindow,
        document: {
          body: activeOpenBody,
          querySelector: () => null,
          querySelectorAll: () => [],
          addEventListener: () => {},
        },
      });
      new Function(options.source)();
      return "cainiao-brand-chain";
    }

    async loadURL(url: string): Promise<boolean> {
      assert.equal(url, htkyRoute);
      const thisOpenCalls: string[] = [];
      twoOpensLog.push(thisOpenCalls);
      activeOpenWindow.lib = {
        mtop: {
          request(opts: { api: string; data: { mailNo: string; brandCode: string; secretKey: string } }) {
            thisOpenCalls.push(opts.data.brandCode);
            if (opts.data.brandCode === "JT") {
              return Promise.resolve({
                ret: ["SUCCESS::调用成功"],
                data: { detailViewList: [{ mailNo: htkyWaybill, detailList: [] }] },
              });
            }
            return Promise.resolve({
              ret: ["SUCCESS::调用成功"],
              data: {
                detailViewList: [{
                  mailNo: htkyWaybill,
                  detailList: [
                    { time: "2026-12-01 08:00:00", standerdDesc: "百世极兔老单 已揽收" },
                    { time: "2026-12-01 18:00:00", standerdDesc: "快件到达杭州转运中心" },
                  ],
                }],
              },
            });
          },
        },
      };
      const mtop = (activeOpenWindow.lib as { mtop: { request: (opts: unknown) => Promise<{ data: { detailViewList: Array<{ detailList: unknown[] }> } }> } }).mtop;
      const response = await mtop.request({
        api: "mtop.cainiao.ld.detail.h5.mailNo.resCode.get",
        data: { mailNo: htkyWaybill, brandCode: "HTKY", secretKey: "test-htky" },
      });
      activeOpenBody.__vue__ = {
        _data: {
          cpInfo: { statusDesc: "运输中" },
          feed: response.data.detailViewList[0].detailList,
        },
      };
      return true;
    }

    async evaluateJavaScript<T>(source: string): Promise<T> {
      return new Function(source)() as T;
    }

    dispose(): void {}
  }

  Object.assign(globalThis, { WebViewController: HtkyMemoryWebView });
  const firstOpen = await scrapeCainiaoH5Timeline({
    routeUrl: htkyRoute,
    waybill: htkyWaybill,
    courierCode: "HTKY",
    companyName: "极兔速递",
    deadlineAtMs: Date.now() + 2_000,
  });
  assert.equal(firstOpen?.tracks.length, 2);
  assert.equal(rememberedCainiaoH5BrandCode(htkyWaybill), "HTKY");

  const secondOpen = await scrapeCainiaoH5Timeline({
    routeUrl: htkyRoute,
    waybill: htkyWaybill,
    courierCode: "HTKY",
    companyName: "极兔速递",
    deadlineAtMs: Date.now() + 2_000,
  });
  assert.equal(secondOpen?.tracks.length, 2);
  assert.deepEqual(twoOpensLog, [["JT", "HTKY"], ["HTKY"]], "2nd open must try remembered HTKY first");

  // Case 2: JT rejects with S47, HTKY resolves with empty detailViewList, JTSD resolves with matching waybill -> JT -> HTKY -> JTSD.
  const jtsdOrder: string[] = [];
  const jtsdWindow: Record<string, unknown> = {
    location: {
      href: `https://page.cainiao.com/guoguo/app-myexpress-taobao/ld.html?from=XIAOMI&secretKey=test-jtsd&mailNo=${jtWaybill}&cpCode=JTSD`,
    },
  };
  Object.assign(globalThis, { window: jtsdWindow });
  new Function(brandChainJavaScript())();
  jtsdWindow.lib = {
    mtop: {
      request(opts: { api: string; data: string }) {
        const parsed = JSON.parse(opts.data) as { brandCode: string; mailNo: string };
        jtsdOrder.push(parsed.brandCode);
        if (parsed.brandCode === "JT") {
          return Promise.reject({ ret: ["S47::运单签名不匹配"] });
        }
        if (parsed.brandCode === "HTKY") {
          return Promise.resolve({ ret: ["SUCCESS::调用成功"], data: { detailViewList: [] } });
        }
        return Promise.resolve({
          ret: ["SUCCESS::调用成功"],
          data: {
            detailViewList: [{
              mailNo: jtWaybill,
              detailList: [{ time: "2026-12-01 20:00:00", standerdDesc: "极兔派送中" }],
            }],
          },
        });
      },
    },
  };
  const jtsdMtop = (jtsdWindow.lib as { mtop: { request: (opts: unknown) => Promise<{ data: { detailViewList: Array<{ mailNo: string }> } }> } }).mtop;
  const jtsdRes = await jtsdMtop.request({
    api: "mtop.cainiao.ld.detail.h5.mailNo.resCode.get",
    data: JSON.stringify({ mailNo: jtWaybill, brandCode: "JTSD", secretKey: "test-jtsd" }),
  });
  assert.deepEqual(jtsdOrder, ["JT", "HTKY", "JTSD"]);
  assert.equal(jtsdRes.data.detailViewList[0].mailNo, jtWaybill);

  // Case 3 (J-4 & J-8): Callback-style mtop.request (both opts.success/opts.failure AND positional callbacks)
  //                     does NOT fire intermediate failure callback on JT and delivers HTKY success once!
  const cbOrder: string[] = [];
  const cbSuccessPayloads: unknown[] = [];
  const cbFailurePayloads: unknown[] = [];
  const cbWindow: Record<string, unknown> = {
    location: { href: htkyRoute },
  };
  Object.assign(globalThis, { window: cbWindow });
  new Function(brandChainJavaScript())();
  cbWindow.lib = {
    mtop: {
      request(opts: { api: string; data: { brandCode: string; mailNo: string }; success?: (v: unknown) => void; failure?: (e: unknown) => void }) {
        cbOrder.push(opts.data.brandCode);
        if (opts.data.brandCode === "JT") {
          opts.failure?.({ ret: ["S47::JT"] });
          return;
        }
        opts.success?.({
          ret: ["SUCCESS::调用成功"],
          data: {
            detailViewList: [{
              mailNo: htkyWaybill,
              detailList: [{ time: "2026-12-01 16:00:00", standerdDesc: "回调模式成功" }],
            }],
          },
        });
      },
    },
  };
  await new Promise<void>((resolve, reject) => {
    const mtop = (cbWindow.lib as { mtop: { request: (opts: unknown) => void } }).mtop;
    mtop.request({
      api: "mtop.cainiao.ld.detail.h5.mailNo.resCode.get",
      data: { mailNo: htkyWaybill, brandCode: "HTKY" },
      success(res: unknown) {
        cbSuccessPayloads.push(res);
        resolve();
      },
      failure(err: unknown) {
        cbFailurePayloads.push(err);
        reject(new Error("intermediate failure callback must not fire"));
      },
    });
  });
  assert.deepEqual(cbOrder, ["JT", "HTKY"]);
  assert.equal(cbSuccessPayloads.length, 1);
  assert.equal(cbFailurePayloads.length, 0);

  // Case 4 (J-11① & risk control):
  // - Risk control on 1st attempt stops immediately without retrying HTKY (both reject and HTTP-200 ret array).
  // - J-11①: When JT returns a normal non-error empty response ("暂无轨迹") and HTKY rejects (S47 or risk control),
  //   retains JT's first normal response instead of HTKY's rejection!
  // - All-fail propagates rejection for local fallback.
  const miscOrder: string[] = [];
  const miscWindow: Record<string, unknown> = {
    location: { href: jtRoute },
  };
  Object.assign(globalThis, { window: miscWindow });
  new Function(brandChainJavaScript())();
  let mode: "risk_reject" | "risk_200" | "normal_then_reject" | "all_fail" = "risk_reject";
  miscWindow.lib = {
    mtop: {
      request(opts: { api: string; data: { brandCode: string; mailNo: string } }) {
        miscOrder.push(opts.data.brandCode);
        if (mode === "risk_reject") {
          return Promise.reject({ ret: ["RGV587_ERROR::SM::被挤爆啦"] });
        }
        if (mode === "risk_200") {
          return Promise.resolve({ ret: ["FAIL_BIZ_CROWDED::哎哟喂,被挤爆啦"], data: {} });
        }
        if (mode === "normal_then_reject") {
          if (opts.data.brandCode === "JT") {
            return Promise.resolve({
              ret: ["SUCCESS::调用成功"],
              data: { marker: "first_normal_empty", detailViewList: [] },
            });
          }
          return Promise.reject({ ret: ["RGV587_ERROR::SM::HTKY风控"] });
        }
        return Promise.reject({ ret: [`S47::${opts.data.brandCode}`] });
      },
    },
  };
  const miscMtop = (miscWindow.lib as { mtop: { request: (opts: unknown) => Promise<{ data?: { marker?: string }; ret?: string[] }> } }).mtop;
  await assert.rejects(
    miscMtop.request({
      api: "mtop.cainiao.ld.detail.h5.mailNo.resCode.get",
      data: { mailNo: jtWaybill, brandCode: "HTKY" },
    }),
  );
  assert.deepEqual(miscOrder, ["JT"]);

  miscOrder.length = 0;
  mode = "risk_200";
  const risk200Res = await miscMtop.request({
    api: "mtop.cainiao.ld.detail.h5.mailNo.resCode.get",
    data: { mailNo: jtWaybill, brandCode: "HTKY" },
  });
  assert.deepEqual(miscOrder, ["JT"], "HTTP-200挤爆 risk response must stop immediately without retrying HTKY");
  assert.ok(risk200Res.ret?.[0]?.includes("挤爆"));

  miscOrder.length = 0;
  mode = "normal_then_reject";
  const retainedNormal = await miscMtop.request({
    api: "mtop.cainiao.ld.detail.h5.mailNo.resCode.get",
    data: { mailNo: jtWaybill, brandCode: "HTKY" },
  });
  assert.deepEqual(miscOrder, ["JT", "HTKY"]);
  assert.equal(retainedNormal.data?.marker, "first_normal_empty", "J-11① must retain first normal response when HTKY rejects");

  miscOrder.length = 0;
  mode = "all_fail";
  await assert.rejects(
    miscMtop.request({
      api: "mtop.cainiao.ld.detail.h5.mailNo.resCode.get",
      data: { mailNo: jtWaybill, brandCode: "HTKY" },
    }),
    (err: unknown) => Array.isArray((err as { ret?: string[] })?.ret) &&
      (err as { ret: string[] }).ret[0] === "S47::HTKY",
  );
  assert.deepEqual(miscOrder, ["JT", "HTKY"]);
  clearRememberedCainiaoH5BrandCodes();

  // I-5: non-JT parcel (e.g. ZTO/STO) passes through untouched without brand-chain wrapping
  assert.equal(isJtFamilyCainiaoBrand("ZTO", "https://page.cainiao.com/guoguo/app-myexpress-taobao/ld.html?mailNo=SYNTHZTO0001001&cpCode=ZTO"), false);
  assert.equal(isJtFamilyCainiaoBrand("STO", "https://page.cainiao.com/guoguo/app-myexpress-taobao/ld.html?mailNo=SYNTHSTO0001002&cpCode=STO"), false);
  const nonJtSeen: Array<{ brandCode?: string; mailNo?: string }> = [];
  const nonJtWindow: Record<string, unknown> = {
    location: { href: "https://page.cainiao.com/guoguo/app-myexpress-taobao/ld.html?mailNo=SYNTHZTO0001001&cpCode=ZTO" },
  };
  Object.assign(globalThis, { window: nonJtWindow });
  new Function(brandChainJavaScript())();
  nonJtWindow.lib = {
    mtop: {
      request(opts: { api: string; data: { brandCode?: string; mailNo?: string } }) {
        nonJtSeen.push({ ...opts.data });
        return Promise.resolve({ ret: ["SUCCESS::调用成功"], data: { passthrough: true, detailViewList: [] } });
      },
    },
  };
  const nonJtRes = await (nonJtWindow.lib as { mtop: { request: (opts: unknown) => Promise<{ data?: { passthrough?: boolean } }> } }).mtop.request({
    api: "mtop.cainiao.ld.detail.h5.mailNo.resCode.get",
    data: { mailNo: "SYNTHZTO0001001", brandCode: "ZTO" },
  });
  assert.equal(nonJtRes.data?.passthrough, true);
  assert.deepEqual(nonJtSeen, [{ mailNo: "SYNTHZTO0001001", brandCode: "ZTO" }], "ZTO parcel passes through untouched without JT/HTKY rewriting");

  // I-6: MutationObserver disconnects immediately once window.lib.mtop.request is wrapped
  let observerConnected = false;
  let observerDisconnectedCalls = 0;
  let observerCallback: (() => void) | null = null;
  class FakeMutationObserver {
    constructor(cb: () => void) {
      observerCallback = cb;
    }
    observe() {
      observerConnected = true;
    }
    disconnect() {
      observerDisconnectedCalls += 1;
      observerConnected = false;
    }
  }
  const obsWindow: Record<string, unknown> = {
    location: { href: jtRoute },
  };
  const fakeDoc = {
    documentElement: {},
    addEventListener() {},
  };
  Object.assign(globalThis, {
    window: obsWindow,
    document: fakeDoc,
    MutationObserver: FakeMutationObserver,
  });
  new Function(brandChainJavaScript())();
  assert.equal(observerConnected, true, "MutationObserver observes before mtop.request exists");
  assert.equal(observerDisconnectedCalls, 0);
  obsWindow.lib = { mtop: { request: () => Promise.resolve({}) } };
  if (observerCallback) (observerCallback as () => void)();
  assert.equal(
    Boolean((obsWindow.lib as { mtop: { request: { __pipiBrandChainWrapped?: boolean } } }).mtop.request.__pipiBrandChainWrapped),
    true,
  );
  assert.equal(observerConnected, false);
  assert.ok(observerDisconnectedCalls >= 1, "MutationObserver.disconnect() must be called immediately once wrapped");
  delete (globalThis as Record<string, unknown>).document;
  delete (globalThis as Record<string, unknown>).MutationObserver;

  // P-13: unified errorMessage + 滑块 risk-control markers and transitList track key
  const p13Order: string[] = [];
  const p13Window: Record<string, unknown> = {
    location: { href: jtRoute },
  };
  Object.assign(globalThis, { window: p13Window });
  new Function(brandChainJavaScript())();
  let p13Mode: "slider_error_message" | "transit_list" = "slider_error_message";
  p13Window.lib = {
    mtop: {
      request(opts: { api: string; data: { brandCode: string; mailNo: string } }) {
        p13Order.push(opts.data.brandCode);
        if (p13Mode === "slider_error_message") {
          return Promise.resolve({
            ret: ["FAIL_BIZ::需要验证"],
            errorMessage: "请拖动滑块完成安全验证",
            data: {},
          });
        }
        if (opts.data.brandCode === "JT") {
          return Promise.resolve({
            ret: ["SUCCESS::调用成功"],
            data: {
              detailInfoList: [
                {
                  mailNo: jtWaybill,
                  detailList: [],
                  transitList: [{ time: "2026-12-02 10:00:00", message: "快件已到达中转站" }],
                },
              ],
            },
          });
        }
        return Promise.reject(new Error("should not retry HTKY after transitList hit"));
      },
    },
  };
  const p13Mtop = (p13Window.lib as { mtop: { request: (opts: unknown) => Promise<{ errorMessage?: string }> } }).mtop;
  const sliderRes = await p13Mtop.request({
    api: "mtop.cainiao.ld.detail.h5.mailNo.resCode.get",
    data: { mailNo: jtWaybill, brandCode: "JT" },
  });
  assert.deepEqual(p13Order, ["JT"], "P-13: errorMessage containing 滑块 stops immediately without retrying HTKY");
  assert.ok(sliderRes.errorMessage?.includes("滑块"));

  p13Order.length = 0;
  p13Mode = "transit_list";
  await p13Mtop.request({
    api: "mtop.cainiao.ld.detail.h5.mailNo.resCode.get",
    data: { mailNo: jtWaybill, brandCode: "JT" },
  });
  assert.deepEqual(p13Order, ["JT"], "P-13: non-empty transitList counts as hit even when detailList is empty");

  // I-4: forgetRememberedCainiaoH5BrandCode + storage single-row delete, waybill reuse, manual re-add, and clear-all-data
  rememberCainiaoH5BrandCode("JT0000000044111", "HTKY");
  rememberCainiaoH5BrandCode("JT0000000044222", "JT");
  assert.equal(rememberedCainiaoH5BrandCode("JT0000000044111"), "HTKY");
  forgetRememberedCainiaoH5BrandCode("JT0000000044111");
  assert.equal(rememberedCainiaoH5BrandCode("JT0000000044111"), "", "forgetRememberedCainiaoH5BrandCode removes only target waybill");
  assert.equal(rememberedCainiaoH5BrandCode("JT0000000044222"), "JT");
  clearRememberedCainiaoH5BrandCodes();
  assert.equal(rememberedCainiaoH5BrandCode("JT0000000044222"), "");
}

{
  const { memory } = await import("./state-storage-mock");
  const key = "pipi_deliveries_cainiao_brand_v1";
  const id = (i: number) => "JTTEST" + String(i).padStart(5, "0");
  clearRememberedCainiaoH5BrandCodes();
  for (let i = 0; i < 256; i++) rememberCainiaoH5BrandCode(id(i), "JT");
  // Reading recent entries changes memory recency without rewriting disk order.
  for (let i = 0; i < 128; i++) assert.equal(rememberedCainiaoH5BrandCode(id(i)), "JT");
  for (let i = 256; i < 384; i++) rememberCainiaoH5BrandCode(id(i), "HTKY");
  const stored = memory.get(key);
  for (let i = 128; i < 384; i++) {
    assert.equal(rememberedCainiaoH5BrandCode(id(i)), i < 256 ? "JT" : "HTKY");
  }
  assert.equal(memory.get(key), stored);
  memory.delete(key);
  for (let i = 0; i < 128; i++) assert.equal(rememberedCainiaoH5BrandCode(id(i)), "");
  for (let i = 128; i < 384; i++) assert.ok(rememberedCainiaoH5BrandCode(id(i)));
  clearRememberedCainiaoH5BrandCodes();
}

console.log("Cainiao H5 timeline tests passed");

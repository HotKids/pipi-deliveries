import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { runInNewContext } from "node:vm";
import { isParcelWaybill, parcelImageRows, parcelTextRows } from "../services/parcel-waybill-ocr";
import { normalizeWaybill } from "../services/status";
import { recognizeParcelCodes } from "../services/parcel-code-ocr";
import { takeoutHint, type TakeoutHint } from "../services/takeout-capture";
import { formatCjkSpacing } from "../services/cjk-spacing";

const captures: { name: string; lines: string[]; expected: TakeoutHint | null }[] =
  JSON.parse(readFileSync(new URL("./fixtures/takeout-captures.json", import.meta.url), "utf8"));
const candidates = (lines: string[]) => lines.map((content, index) => ({
  content, boundingBox: { x: 0.1, y: 0.86 - 0.07 * index, width: 0.6, height: 0.025 },
}));
for (const { name, lines, expected } of captures) {
  assert.deepEqual(takeoutHint(parcelImageRows(candidates(lines), 500, 900)) ?? null, expected, name);
}

function executable(name: string) {
  return stripTypeScriptTypes(readFileSync(new URL("../" + name, import.meta.url), "utf8"), { mode: "transform" })
    .replace(/^import[\s\S]*?;\n/gm, "").replace(/^export /gm, "");
}
const source = ["services/shortcut-capture.ts", "services/takeout-capture.ts", "services/taxi-capture.ts",
  "services/capture-relay.ts", "services/meal/ocr-geometry.ts", "intent.tsx"]
  .map(executable).join("\n").replace(/void run\(\);\s*$/, "run();");
const notificationSource = executable("services/parcel-shortcut.ts");
const eventId = "aaaa0000-0000-4000-8000-000000000001";
const sentAt = 1780000000000;

async function shortcut(options: {
  mode?: "local" | "online"; lines?: string[]; input?: "text" | "sms" | "rescan" | "old";
  observations?: ReturnType<typeof candidates>; model?: "takeout" | "taxi" | "miss" | "train"; transcript?: string;
  auth?: "missing" | "rejected" | "switched" | "blocked"; changed?: boolean; delayed?: boolean;
  responses?: string[]; visionFailed?: boolean; notification?: "rejected" | "failed";
} = {}) {
  const fallbacks: Record<string, unknown>[] = [];
  const ocr: Record<string, unknown>[] = [];
  let clock = sentAt;
  let generation = 4;
  let current = true;
  let requests = 0;
  let reads = 0;
  let uuidCalls = 0;
  const payloads: Record<string, unknown>[] = [];
  const routes: string[] = [];
  const notices: Record<string, unknown>[] = [];
  const noticeResults: string[] = [];
  const notificationHost = {
    formatCjkSpacing, deadlineAfter: (budget: number) => clock + budget,
    Path: { join: (...parts: string[]) => parts.join("/") },
    Script: { directory: "/synthetic" },
    Data: { fromFile: (path: string) => path },
    Notification: { schedule: async (notice: Record<string, unknown>) => {
      notices.push({ ...notice });
      if (options.notification === "failed") throw new Error("Synthetic scheduling error");
      return options.notification !== "rejected";
    } },
    diagnosticErrorDetails: () => ({}),
    writeDiagnostic: (name: string, details: {result: string}) => {
      if (name.startsWith("shortcut.notification.")) noticeResults.push(details.result);
    },
  };
  runInNewContext(notificationSource, notificationHost);
  const lines = options.lines ?? captures[0].lines;
  const responses = [...(options.responses ?? ["accepted"])];
  const input = options.input === "text" ? { type: "text", value: lines.join("\n") }
    : options.input === "sms" ? { type: "json", value: { kind: "pipi.sms.pickup" } }
    : { type: "fileURL", value: "/synthetic/capture.png" };
  let exit: string | undefined;
  await runInNewContext(source, {
    ...notificationHost,
    Intent: { shortcutParameter: input, text: (text: string) => text,
      textsParameter: options.input === "rescan" ? [] : [options.input === "old" ? "pipi.luckin.rescan@0" : "pipi.luckin.rescan@1"] },
    Script: { exit(value: string) { exit = value; } },
    Date: { now: () => clock },
    UUID: { string: () => { uuidCalls++; return eventId.toUpperCase(); } },
    UIImage: { fromFile: () => ({ width: 500, height: 900, scale: 1 }) },
    Vision: { recognizeText: async () => {
      reads++;
      if (options.visionFailed) throw new Error("Unavailable synthetic Vision");
      clock += options.delayed ? 46_000 : 200;
      if (options.changed) current = false;
      if (options.auth === "switched") generation++;
      return { candidates: options.observations ?? candidates(lines) };
    } },
    parcelImageRows, parcelTextRows, recognizeParcelCodes, normalizeWaybill, isParcelWaybill,
    gatewayCredentialForLocalCache: () => options.auth === "missing" ? null : {
      generation, scope: "synthetic", rejected: options.auth === "rejected",
    },
    savedKeyActivatedElsewhere: () => options.auth === "blocked",
    transientGatewayFailure: (error: unknown) => error === "timeout",
    postGateway: async (route: string, payload: unknown, opts: { beforeQuery?: () => void }) => {
      opts.beforeQuery?.();
      routes.push(route);
      payloads.push(JSON.parse(JSON.stringify(payload)));
      const response = responses.shift();
      if (response === "guest" || response === "timeout") throw response;
      return { ok: response !== "malformed", result: response };
    },
    mealCredentialScope: () => options.input === "rescan" ? "synthetic" : "",
    currentLuckinDraft: () => ({ automaticRescan: true }),
    loadCachedMealRules: () => null,
    saveSmsPickupFromIntent: () => undefined,
    recognitionOperation: () => ({ mode: options.mode ?? "local", isCurrent: () => current, config: {} }),
    requestOnlineRecognition: async () => {
      requests++;
      assert.equal(reads, 0, "No local OCR before the configured image provider");
      if (options.model === "miss") return null;
      if (!options.visionFailed) {
        const pageText = options.transcript ?? (options.observations?.map(row => row.content) ?? lines).join("\n");
        return { family: options.model ?? "takeout", fields: { pageText } };
      }
      return options.visionFailed ? { family: "express", fields: { waybill: "TEST81234567" } } : null;
    },
    submitScreenShortcut: ({ waybill }: { waybill: string }) => waybill,
    showShortcutPickupActivities: async () => true,
    onlineRecognitionIdentity: () => ({}), ONLINE_BUDGET_MS: 15000,
    writeRuntimeCapabilities() {}, diagnosticErrorDetails: () => ({ errorCategory: "unknown" }),
    writeDiagnostic(event: string, details: Record<string, unknown>) {
      if (event === "recognition.online.fallback") fallbacks.push(details);
      if (event === "recognition.ocr.completed") ocr.push(details);
    }, flushDiagnostics() {},
    beginDiagnosticOperation: () => () => {},
  });
  assert.equal(ocr.length, reads, "Each local Vision read has exactly one diagnostic event");
  if (options.visionFailed) {
    assert.equal(ocr[0]?.result, "failed");
    assert.equal(ocr[0]?.errorCategory, "unknown");
    assert.doesNotMatch(JSON.stringify(ocr), /Unavailable synthetic Vision/);
  }
  return { exit, notices, fallbacks, noticeResults, reads, requests, routes, payloads, uuidCalls };
}

// Local Vision can find an order even when the provider returned a different or incomplete page.
for (const [model, transcript, reason] of [
  ["miss", "", "empty_result"],
  ["train", "", "unsupported_family"],
  ["takeout", "SyntheticPrivate", "takeout_platform_missing"],
  ["takeout", "美团外卖\n淘宝闪购", "takeout_platform_conflict"],
  ["takeout", "美团外卖\n取餐码", "takeout_excluded_page"],
  ["taxi", "司机距您 5分钟", "taxi_plate_missing"],
  ["taxi", "粤BDA0001\n粤BDA0002", "taxi_plate_conflict"],
  ["taxi", "粤BDA0001\n取件码", "taxi_excluded_page"],
  ["taxi", "粤BDA0001", "taxi_trip_context_missing"],
] as const) {
  const result = await shortcut({ mode: "online", lines: ["美团外卖"], model, transcript });
  assert.deepEqual([result.requests, result.reads, result.routes.length, result.fallbacks.length], [1, 1, 1, 1]);
  const [fallback] = result.fallbacks;
  assert.equal(fallback.result, "no_match");
  assert.equal(fallback.onlineFamily, model === "miss" ? "none" : model);
  assert.equal(fallback.onlineMissReason, reason);
  assert.doesNotMatch(JSON.stringify(fallback), /SyntheticPrivate|粤BDA/);
}
assert.equal((await shortcut({ mode: "online", lines: ["美团外卖"] })).fallbacks.length, 0);

function recognized(result: Awaited<ReturnType<typeof shortcut>>, platform: string, icon: string, body: string) {
  const title = platform + " · 已识别";
  assert.equal(result.exit, [title, body].filter(Boolean).join("\n"));
  assert.deepEqual(result.notices, [{
    title, body, iconImageData: "/synthetic/assets/capture/" + icon + ".png", tapAction: "none",
  }]);
  assert.deepEqual(result.noticeResults, ["scheduled"]);
}

for (const mode of ["local", "online"] as const) {
  const joined = captures.find(c => c.name === "meituan_shop_and_fan_group")!;
  const observations = candidates(joined.lines.slice(0, -1));
  observations.push(
    { content: "示例桃•手作酸奶铺（东街广场店）〉", boundingBox: { x: 0.05, y: 0.25, width: 0.62, height: 0.018 } },
    { content: "旦 进商家粉丝群", boundingBox: { x: 0.73, y: 0.25, width: 0.22, height: 0.018 } },
  );
  const joinedResult = await shortcut({ mode, observations });
  assert.equal(joinedResult.requests, mode === "online" ? 1 : 0);
  assert.deepEqual(joinedResult.payloads, [{ eventId, sentAt, ...joined.expected }]);
  recognized(joinedResult, "美团外卖", "meituan", "🏪 示例桃•手作酸奶铺（东街广场店）\n🛵 预计 12:30–12:45 送达");
  for (const name of ["taobao_edit_address_before_merchant", "taobao_edit_action_without_merchant",
    "meituan_fan_group_after_arrow", "meituan_fan_group_without_arrow", "meituan_fan_group_without_shop",
    "meituan_fan_group_address", "meituan_fan_group_two_shops", "taobao_ignores_meituan_fan_group",
    "taobao_edit_action_still_rejects_two_shops", "taobao_merchant_contains_edit", "native_clock_first", "native_clock_before_split_label", "meituan_platform_only", "taobao_eta_only",
    "meituan_unlabelled_interval", "taobao_unlabelled_midnight", "meituan_title_only", "taobao_beans",
    "taobao_rider", "meituan_rider", "meituan_coverage"]) {
    const row = captures.find(c => c.name === name)!;
    const request = await shortcut({ mode, lines: row.lines });
    assert.equal(request.requests, mode === "online" ? 1 : 0);
    assert.equal(request.reads, mode === "online" ? 0 : 1, name);
    assert.deepEqual(request.routes, ["/api/takeout/capture"]);
    assert.deepEqual(request.payloads, [{ eventId, sentAt, ...row.expected }]);
  }
  const received = await shortcut({ mode });
  assert.deepEqual(received.routes, ["/api/takeout/capture"]);
  assert.deepEqual(received.payloads, [{ eventId, sentAt, ...captures[0].expected }]);
  assert.equal(received.requests, mode === "online" ? 1 : 0);
  assert.equal(received.reads, mode === "online" ? 0 : 1);
  recognized(received, "美团外卖", "meituan", "🏪 MNO coffee（东街店）\n🛵 预计 12:30–12:45 送达");
}
const retried = await shortcut({ responses: ["timeout", "accepted"], lines: ["淘宝闪购", "已送出"] });
assert.equal(retried.uuidCalls, 1);
assert.deepEqual(retried.payloads, Array(2).fill({ eventId, sentAt, provider: "taobao" }));
recognized(retried, "淘宝闪购", "taobao_flash", "");
recognized(await shortcut({ lines: ["淘宝闪购", "配送中", "门店：示例茶铺"] }),
  "淘宝闪购", "taobao_flash", "🏪 示例茶铺");
recognized(await shortcut({ lines: ["美团外卖", "配送中", "预计 12:30 送达"] }),
  "美团外卖", "meituan", "🛵 预计 12:30 送达");
for (const notification of ["rejected", "failed"] as const) {
  const result = await shortcut({ notification });
  assert.deepEqual(result.noticeResults, [notification]);
  assert.equal(result.routes.length, 1);
  assert.match(result.exit!, /^美团外卖 · 已识别/);
}
for (const response of ["guest", "malformed", "unrecognized"]) {
  const failed = await shortcut({ responses: [response] });
  assert.equal(failed.routes.length, 1);
  assert.match(failed.exit!, /外卖提醒提交失败，请稍后重试。/);
  assert.equal(failed.notices[0].title, "截屏识别");
}
const empty = await shortcut({ responses: ["no_subscriber"] });
assert.match(empty.exit!, /暂无接收设备，请在同账号的 Android 端派派助手中开启「外卖提醒」。/);
assert.doesNotMatch(empty.exit!, /已提交/);
assert.doesNotMatch(empty.exit!, /已识别/);
for (const input of ["text", "sms", "rescan", "old"] as const) {
  const ignored = await shortcut({ input });
  assert.equal(ignored.reads, 0, input);
  assert.equal(ignored.routes.length, 0, input);
}
for (const auth of ["missing", "blocked", "switched", "rejected"] as const) {
  assert.equal((await shortcut({ auth })).routes.length, 0, auth);
}
assert.equal((await shortcut({ changed: true })).routes.length, 0);
assert.equal((await shortcut({ delayed: true })).routes.length, 0);
for (const mode of ["local", "online"] as const) {
  const meal = await shortcut({ mode, lines: ["美团", "取餐号", "0526", "制作中", "骑手"] });
  assert.equal(meal.requests, mode === "online" ? 1 : 0);
  assert.deepEqual(meal.routes, []);
}
const ordinary = await shortcut({ mode: "online", lines: ["美团外卖", "天天领红包"] });
assert.equal(ordinary.requests, 1);
assert.equal(ordinary.reads, 1);
assert.equal(ordinary.routes.length, 0);

const onlineParcel = await shortcut({ mode: "online", lines: ["快递"], visionFailed: true });
assert.equal(onlineParcel.reads, 1);
assert.equal(onlineParcel.requests, 1);
assert.equal(onlineParcel.routes.length, 0);
assert.equal(onlineParcel.exit, "TEST81234567", "a Vision failure still permits online parcel recognition");
const localFailure = await shortcut({ lines: ["快递"], visionFailed: true });
assert.equal(localFailure.reads, 1);
assert.equal(localFailure.requests, 0);
assert.match(localFailure.exit!, /处理截屏识别结果失败，请稍后重试。/);

const pickupLines = ["司机距您 1.6公里 5分钟", "专车 司机正在赶来", "粤BDA0001 · 灰", "比亚迪汉EV"];
for (const mode of ["local", "online"] as const) {
  const ride = await shortcut({ mode, lines: pickupLines, model: "taxi" });
  assert.deepEqual(ride.routes, ["/api/taxi/capture"]);
  assert.deepEqual(ride.payloads, [{ eventId, action: "publish", payload: {
    plate: "粤BDA0001", title: "粤BDA0001 · 灰色", vehicle: "滴滴专车 · 比亚迪汉EV",
    state: "PICKUP", pickupStartedAt: sentAt, pickupExpectedAt: sentAt + 270_000,
    arrivalExpectedAt: 0, expectedAt: sentAt + 270_000, expiresAt: sentAt + 2_070_000, capturedAt: sentAt,
  } }]);
  assert.equal(ride.reads, mode === "online" ? 0 : 1);
  assert.equal(ride.requests, mode === "online" ? 1 : 0);
  recognized(ride, "滴滴", "didi", "粤 BDA0001 · 灰色\n🚖 滴滴专车 · 比亚迪汉 EV");
}
recognized(await shortcut({ lines: ["司机距您 5分钟", "粤BDA0001"] }), "滴滴", "didi", "粤 BDA0001");
const endLines = ["滴滴专车", "粤BDA0001", "行程结束"];
const onlineEnd = await shortcut({ mode: "online", model: "taxi", lines: endLines });
assert.equal(onlineEnd.reads, 0);
assert.deepEqual(onlineEnd.payloads, [{ eventId, action: "cancel", payload: { plate: "粤BDA0001", capturedAt: sentAt } }]);
const missed = await shortcut({ mode: "online", model: "miss", lines: pickupLines });
assert.equal(missed.reads, 1);
assert.deepEqual(missed.routes, ["/api/taxi/capture"]);
const ended = await shortcut({ lines: endLines, responses: ["timeout", "accepted"] });
assert.deepEqual(ended.routes, ["/api/taxi/capture", "/api/taxi/capture"]);
assert.deepEqual(ended.payloads, Array(2).fill({ eventId, action: "cancel", payload: { plate: "粤BDA0001", capturedAt: sentAt } }));
assert.equal(ended.uuidCalls, 1);
assert.match(ended.exit!, /结束/);
assert.deepEqual(ended.notices, [{ title: "截屏识别", body: ended.exit, tapAction: "none" }]);
const unmatched = await shortcut({ lines: endLines, responses: ["no_match"] });
assert.match(unmatched.exit!, /未找到/);
assert.doesNotMatch(unmatched.exit!, /已提交/);
assert.doesNotMatch(unmatched.exit!, /已识别/);
const incomplete = await shortcut({ mode: "online", model: "taxi", lines: [
  "专车 司机正在赶来", "您可在 21:44 前免费取消", "粤BDA0001 · 灰", "比亚迪汉EV", "取消订单",
] });
assert.equal(incomplete.fallbacks[0].onlineMissReason, "taxi_missing_eta");
assert.equal(incomplete.requests, 1);
assert.equal(incomplete.reads, 1);
assert.equal(incomplete.routes.length, 0);
assert.match(incomplete.exit!, /接驾或到达时间/);
const ad = await shortcut({ mode: "online", lines: ["滴滴专车", "今日优惠"] });
assert.equal(ad.requests, 1);
assert.equal(ad.routes.length, 0);
assert.match((await shortcut({ lines: endLines, responses: ["no_subscriber"] })).exit!, /失败/);
assert.match((await shortcut({ lines: pickupLines, responses: ["guest"] })).exit!, /失败/);
for (const auth of ["missing", "blocked", "switched", "rejected"] as const) {
  assert.equal((await shortcut({ auth, lines: pickupLines })).routes.length, 0);
}
for (const input of ["rescan", "sms", "text", "old"] as const) {
  assert.equal((await shortcut({ input, lines: pickupLines })).routes.length, 0);
}

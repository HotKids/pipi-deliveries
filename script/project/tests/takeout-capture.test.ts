import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { runInNewContext } from "node:vm";
import { isParcelWaybill, parcelImageRows, parcelTextRows } from "../services/parcel-waybill-ocr";
import { normalizeWaybill } from "../services/status";
import { recognizeParcelCodes } from "../services/parcel-code-ocr";
import { takeoutHint, type TakeoutHint } from "../services/takeout-capture";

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
const source = ["services/shortcut-capture.ts", "services/takeout-capture.ts", "intent.tsx"]
  .map(executable).join("\n").replace(/void run\(\);\s*$/, "run();");
const eventId = "aaaa0000-0000-4000-8000-000000000001";
const sentAt = 1780000000000;

async function shortcut(options: {
  mode?: "local" | "online"; lines?: string[]; input?: "text" | "sms" | "rescan" | "old";
  auth?: "missing" | "rejected" | "switched" | "blocked"; changed?: boolean; delayed?: boolean;
  responses?: string[]; visionFailed?: boolean;
} = {}) {
  let clock = sentAt;
  let generation = 4;
  let current = true;
  let requests = 0;
  let reads = 0;
  let uuidCalls = 0;
  const payloads: Record<string, unknown>[] = [];
  const routes: string[] = [];
  const statuses: string[] = [];
  const lines = options.lines ?? captures[0].lines;
  const responses = [...(options.responses ?? ["accepted"])];
  const input = options.input === "text" ? { type: "text", value: lines.join("\n") }
    : options.input === "sms" ? { type: "json", value: { kind: "pipi.sms.pickup" } }
    : { type: "fileURL", value: "/synthetic/capture.png" };
  let exit: string | undefined;
  await runInNewContext(source, {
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
      return { candidates: candidates(lines) };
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
      return options.visionFailed ? { family: "express", fields: { waybill: "TEST81234567" } } : null;
    },
    submitScreenShortcut: ({ waybill }: { waybill: string }) => waybill,
    showShortcutPickupActivities: async () => true,
    onlineRecognitionIdentity: () => ({}), ONLINE_BUDGET_MS: 15000,
    writeRuntimeCapabilities() {}, diagnosticErrorDetails: () => ({}), writeDiagnostic() {}, flushDiagnostics() {},
    beginDiagnosticOperation: () => () => {},
    notifyScreenShortcutStatus: (value: string) => { statuses.push(value); return value; },
    scheduleScreenShortcutStatus: () => true,
  });
  return { exit, statuses, reads, requests, routes, payloads, uuidCalls };
}

for (const mode of ["local", "online"] as const) {
  const received = await shortcut({ mode });
  assert.deepEqual(received.routes, ["/api/takeout/capture"]);
  assert.deepEqual(received.payloads, [{ eventId, sentAt, ...captures[0].expected }]);
  assert.equal(received.requests, 0, "a delivery screenshot stays off the image provider");
  assert.equal(received.reads, 1);
  assert.deepEqual(received.statuses, [received.exit]);
  assert.match(received.exit!, /已提交/);
}
const retried = await shortcut({ responses: ["timeout", "accepted"], lines: ["淘宝闪购", "已送出"] });
assert.equal(retried.uuidCalls, 1);
assert.deepEqual(retried.payloads, Array(2).fill({ eventId, sentAt, provider: "taobao" }));
for (const response of ["guest", "malformed", "unrecognized"]) {
  const failed = await shortcut({ responses: [response] });
  assert.equal(failed.routes.length, 1);
  assert.match(failed.exit!, /失败/);
}
const empty = await shortcut({ responses: ["no_subscriber"] });
assert.match(empty.exit!, /设备/);
assert.doesNotMatch(empty.exit!, /已提交/);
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
assert.match(localFailure.exit!, /处理截屏识别结果失败/);

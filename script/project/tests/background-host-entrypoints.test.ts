import assert from "node:assert/strict";
import { parseRecognitionResult } from "../services/recognition/wire";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { posix as Path } from "node:path";
import { runInNewContext } from "node:vm";
import { normalizeRecognizedPickupCode, recognizeParcelCodes, type ParcelLookup } from "../services/parcel-code-ocr";
import { isParcelWaybill, parcelImageRows, parcelTextRows } from "../services/parcel-waybill-ocr";
import { listHeadline, normalizeWaybill } from "../services/status";
import { EXPRESS_TOAST_COPY } from "../services/express-toast-copy";
import { formatCjkSpacing } from "../services/cjk-spacing";
import { independentPickupContent, PLATFORM_ACCOUNT_NAMES } from "../services/parcel-pickup";
import { parcelCardArtwork } from "../services/parcel-card-appearance";
import { SCREEN_SHORTCUT_INSTALL_URL, SCREEN_SHORTCUT_VERSION, SMS_SHORTCUT_INSTALL_URL, SMS_SHORTCUT_VERSION } from "../services/shortcut-capture";
import { saveSmsPickupFromIntent } from "../services/parcel-shortcut";
import { linkedPickupIdentity } from "../services/parcel-cloud-pickup";
import { parcelDetailRecordId } from "../services/parcel-cloud-sync";
import type { ParcelActivityCompletion } from "../services/parcel-activity-action";

function executable(name: string): string {
  return stripTypeScriptTypes(readFileSync(new URL(`../${name}`, import.meta.url), "utf8"), { mode: "transform" })
    .replace(/^import[\s\S]*?;\n/gm, "").replace(/^export /gm, "");
}

const source = [executable("services/shortcut-capture.ts"), executable("services/meal/ocr-geometry.ts"),
  executable("intent.tsx")].join("\n");
function runShortcut(bindings: Record<string, unknown>) {
  return runInNewContext(source.replace(/void run\(\);\s*$/, "run();"), {
    beginDiagnosticOperation: () => () => {},
    // The host's own diagnostic calls (D103, D119); this harness checks the host's behaviour, not its lines.
    writeRuntimeCapabilities: () => {}, diagnosticErrorDetails: () => ({}), writeDiagnostic: () => {},
    flushDiagnostics: () => {},
    currentLuckinDraft: () => undefined,
    captureGeneration: () => null,
    ...bindings,
  });
}
const manifest = JSON.parse(readFileSync(new URL("../script.json", import.meta.url), "utf8"));
assert.deepEqual(manifest.intentInputTypes, [], "parcel recognition must stay out of the system Share Sheet");
assert.equal(manifest.runInApp, false, "the Shortcut can finish without opening the main app");
const events: string[] = [];
let exited: unknown;
await runShortcut({
  backgroundHostBootstrap: () => events.push("cache"),
  backgroundRefreshOptions: () => ({ budgetMs: 120_000, accountOrderProjection: true, backgroundHostSafe: true }),
  refreshAllShipments: async (_source: unknown, options: unknown) => {
    assert.deepEqual(JSON.parse(JSON.stringify(options)), {
      budgetMs: 120_000, accountOrderProjection: true, backgroundHostSafe: true,
    });
    events.push("refresh");
    return { attempted: 1, succeeded: 1, failed: 0 };
  },
  refreshIntentMessage: () => "completed",
  flushDiagnostics: () => events.push("flush"),
  Script: { exit: (value: unknown) => { events.push("exit"); exited = value; } },
  Intent: { text: (value: string) => value },
});
assert.equal(exited, "completed");
assert.equal(events[0], "cache", "Shortcuts must bootstrap the last-good carrier cache before refreshing");
assert.ok(events.indexOf("flush") < events.indexOf("exit"), "Shortcuts flush before the host exits");

// G-HIGH-10: the Shortcut refresh reads the Watch rows after its domestic pass too.
{
  const calls: string[] = [];
  const state = { revision: 7 };
  let message: unknown;
  await runShortcut({
    backgroundHostBootstrap: () => calls.push("cache"),
    backgroundRefreshOptions: () => ({ budgetMs: 120_000, accountOrderProjection: true, backgroundHostSafe: true }),
    refreshAllShipments: async () => { calls.push("refresh"); return { attempted: 1, succeeded: 1, failed: 0, state }; },
    refreshDueWatchShipments: async (current: unknown) => { assert.equal(current, state); calls.push("watch"); return undefined; },
    refreshIntentMessage: () => "completed",
    flushDiagnostics: () => calls.push("flush"),
    Script: { exit: (value: unknown) => { calls.push("exit"); message = value; } },
    Intent: { text: (value: string) => value },
  });
  assert.equal(message, "completed");
  assert.deepEqual(calls, ["cache", "refresh", "watch", "flush", "exit"]);
}

assert.match(SCREEN_SHORTCUT_INSTALL_URL, /^https:\/\/www\.icloud\.com\/shortcuts\/[a-f0-9]{32}$/);
await runShortcut({
  Intent: {
    shortcutParameter: { type: "fileURL", value: "/synthetic/update-check.png" },
    textsParameter: [`pipi.luckin.rescan@${SCREEN_SHORTCUT_VERSION - 1}`],
    text: (value: string) => value,
  },
  Script: { exit: (value: unknown) => { exited = value; } },
  UIImage: { fromFile: () => assert.fail("a stale recipe must open its update before recognizing") },
});
assert.equal(exited, SCREEN_SHORTCUT_INSTALL_URL);

const smsCard = { kind: "pipi.sms.pickup", station: "菜鸟驿站", pickupCode: "1-2-3010", pickupLocation: "示例站" };
const smsNotices: { name: string; code: string; details: string[]; parameters: Record<string, string> }[] = [];
async function runSmsRevision(revision: number, save: (...args: any[]) => unknown, sms = smsCard) {
  let result: unknown;
  await runShortcut({
    Intent: {
      shortcutParameter: { type: "json", value: sms }, textsParameter: [`pipi.sms.pickup@${revision}`],
      text: (value: string) => value,
    },
    Script: { exit: (value: unknown) => { result = value; } },
    saveSmsPickupFromIntent: save,
    independentPickupContent, parcelCardArtwork, PLATFORM_ACCOUNT_NAMES,
    PARCEL_SHORTCUT_RECORD_PARAMETER: "parcelCodeRecord",
    notifyScreenPickupSaved: async (notice: typeof smsNotices[number]) => {
      smsNotices.push(notice);
      return `已添加 ${notice.name} · ${notice.code}`;
    },
    mealCredentialScope: () => undefined,
  });
  return result;
}
let smsSaves = 0;
const updateSms = await runSmsRevision(SMS_SHORTCUT_VERSION - 1, () => { smsSaves++; });
assert.match(SMS_SHORTCUT_INSTALL_URL, /^https:\/\/www\.icloud\.com\/shortcuts\/[a-f0-9]{32}$/);
assert.notEqual(SMS_SHORTCUT_INSTALL_URL, SCREEN_SHORTCUT_INSTALL_URL);
assert.equal(updateSms, SMS_SHORTCUT_INSTALL_URL, "older SMS shortcuts open the same recipe as the SMS button in Settings");
assert.equal(smsSaves, 0, "the update check must run before the pickup card is saved");
// 2026-12-08: the owner shared the revision 2 SMS recipe (any sender) as a new link. An installed
// revision 1 recipe opens that link; revision 2 saves its card.
assert.equal(SMS_SHORTCUT_VERSION, 2);
assert.equal(SMS_SHORTCUT_INSTALL_URL, "https://www.icloud.com/shortcuts/2d8a036712f04276a79345bbf6fd121d");
assert.equal(SCREEN_SHORTCUT_VERSION, 1, "the screenshot recipe keeps revision 1");
assert.equal(SCREEN_SHORTCUT_INSTALL_URL, "https://www.icloud.com/shortcuts/4d660f6862fc477d958f6c90694e2626");
assert.equal(await runSmsRevision(1, () => { smsSaves++; }), "https://www.icloud.com/shortcuts/2d8a036712f04276a79345bbf6fd121d",
  "pipi.sms.pickup@1 opens the revision 2 link");
assert.equal(smsSaves, 0);
for (const revision of [SMS_SHORTCUT_VERSION, SMS_SHORTCUT_VERSION + 1]) {
  const record = { kind: "pickup", platform: "cainiao", code: smsCard.pickupCode,
    locationName: smsCard.pickupLocation, capturedAtMs: 1, id: "sms:synthetic" };
  const result = await runSmsRevision(revision, () => { smsSaves++; return { record, added: true }; });
  assert.match(String(result), /已添加/);
  const notice = smsNotices.at(-1)!;
  assert.equal(notice.code, record.code);
  assert.equal(notice.details.filter(Boolean).join(""), record.locationName);
  assert.equal(notice.parameters.parcelCodeRecord, record.id);
}
assert.equal(smsSaves, 2, "a compatible or newer native recipe can send its pickup card");
await runSmsRevision(SMS_SHORTCUT_VERSION, () => ({ added: false, record: { kind: "pickup", platform: "cainiao" } }));
await runSmsRevision(SMS_SHORTCUT_VERSION, () => undefined);
assert.equal(smsNotices.length, 2, "only newly saved cards schedule a notification");

await import("./state-storage-mock");
await runSmsRevision(SMS_SHORTCUT_VERSION, saveSmsPickupFromIntent, { ...smsCard, pickupLocation: "样例纸鸢园3号柜" });
await runSmsRevision(SMS_SHORTCUT_VERSION, saveSmsPickupFromIntent, { ...smsCard, station: "欢猫驿站", pickupLocation: "样例纸鸢园快递驿站" });
assert.equal(smsNotices.length, 3, "one physical pickup across two SMS templates produces a single notification");
const unsignedSms = { ...smsCard, station: "", pickupCode: "A-007", pickupLocation: "样例北门服务台" };
await runSmsRevision(SMS_SHORTCUT_VERSION, saveSmsPickupFromIntent, unsignedSms);
const unsignedNotice = smsNotices.at(-1)!;
assert.equal(unsignedNotice.name, "取件码");
assert.equal(unsignedNotice.code, unsignedSms.pickupCode);
assert.equal(unsignedNotice.details.filter(Boolean).join(""), unsignedSms.pickupLocation);
await runSmsRevision(SMS_SHORTCUT_VERSION, saveSmsPickupFromIntent, { ...unsignedSms, station: "样例便利" });
assert.equal(smsNotices.length, 4, "a later signature for the same code and location does not notify twice");

const app = executable("app_intents.tsx");
const AppIntentProtocol = { AppIntent: 0, LiveActivityIntent: 3 };
type RegisteredIntent = {
  name: string;
  protocol: number;
  perform: (params?: ParcelActivityCompletion) => Promise<void>;
};
function runAppIntents(bindings: Record<string, unknown>): Map<string, RegisteredIntent> {
  const intents = new Map<string, RegisteredIntent>();
  runInNewContext(app, {
    AppIntentProtocol,
    AppIntentManager: { register: (intent: RegisteredIntent) => intents.set(intent.name, intent) },
    // The host's own diagnostic calls (D103); this harness checks the host's behaviour, not its lines.
    writeRuntimeCapabilities: () => {}, diagnosticErrorDetails: () => ({}), writeDiagnostic: () => {},
    ...bindings,
  });
  return intents;
}

for (const failingStage of ["cache", "refresh"] as const) {
  const calls: string[] = [];
  const intents = runAppIntents({
    loadCarrierAuthorityCache: () => { calls.push("cache"); if (failingStage === "cache") throw new Error("synthetic upstream error"); },
    backgroundHostBootstrap: () => { calls.push("cache"); if (failingStage === "cache") throw new Error("synthetic upstream error"); },
    backgroundRefreshOptions: () => ({ budgetMs: 120_000, accountOrderProjection: true, backgroundHostSafe: true }),
    refreshAllShipments: async () => { calls.push("refresh"); throw new Error("synthetic upstream error"); },
    flushDiagnostics: () => calls.push("flush"),
  });
  const refresh = intents.get("RefreshPipiDeliveriesIntent");
  assert.ok(refresh);
  await assert.rejects(refresh.perform(), { message: "快递更新失败，请稍后重试。" });
  assert.equal(calls.at(-1), "flush");
  assert.equal(calls.includes("refresh"), failingStage === "refresh");
}

const successCalls: string[] = [];
const intents = runAppIntents({
  backgroundHostBootstrap: () => successCalls.push("cache"),
  backgroundRefreshOptions: () => ({ budgetMs: 120_000, accountOrderProjection: true, backgroundHostSafe: true }),
  refreshAllShipments: async () => { successCalls.push("refresh"); },
  completeParcelActivity: async ({ linkId, kind }: ParcelActivityCompletion) => { successCalls.push(linkId, kind); },
  flushDiagnostics: () => successCalls.push("flush"),
});
const refresh = intents.get("RefreshPipiDeliveriesIntent");
assert.equal(refresh?.protocol, AppIntentProtocol.AppIntent);
assert.equal(await refresh.perform(), undefined, "the App Intent keeps its supported void result contract");
assert.deepEqual(successCalls, ["cache", "refresh", "flush"]);

// G-HIGH-10 (2026-11-20 review): the App Intent refresh reads the international Watch rows after its domestic pass, as
// the widget does; a skipped pass leaves them to their owner and a Watch failure cannot fail the intent.
for (const skipped of [false, true]) {
  const calls: string[] = [];
  const state = { revision: 4 };
  const watched = runAppIntents({
    backgroundHostBootstrap: () => calls.push("cache"),
    backgroundRefreshOptions: () => ({ budgetMs: 120_000, accountOrderProjection: true, backgroundHostSafe: true }),
    refreshAllShipments: async () => {
      calls.push("refresh");
      return { attempted: 1, succeeded: 1, failed: 0, state, ...(skipped ? { skipReason: "active_cross_runtime_refresh" } : {}) };
    },
    refreshDueWatchShipments: async (current: unknown) => {
      assert.equal(current, state, "the Watch read follows the committed domestic state");
      calls.push("watch");
      return undefined;
    },
    flushDiagnostics: () => calls.push("flush"),
  });
  assert.equal(await watched.get("RefreshPipiDeliveriesIntent")!.perform(), undefined);
  assert.deepEqual(calls, skipped ? ["cache", "refresh", "flush"] : ["cache", "refresh", "watch", "flush"]);
}

successCalls.length = 0;
const complete = intents.get("CompleteParcelActivityIntent");
assert.equal(complete?.protocol, AppIntentProtocol.LiveActivityIntent);
assert.equal(await complete.perform({ linkId: "synthetic-shipment-link", kind: "pickup" }), undefined);
assert.deepEqual(successCalls, ["synthetic-shipment-link", "pickup", "flush"]);

for (const failingStage of ["cache", "refresh"] as const) {
  const calls: string[] = [];
  let result: unknown;
  await runShortcut({
    backgroundHostBootstrap: () => { calls.push("cache"); if (failingStage === "cache") throw new Error("synthetic upstream error"); },
    backgroundRefreshOptions: () => ({ budgetMs: 120_000, accountOrderProjection: true, backgroundHostSafe: true }),
    refreshAllShipments: async () => { calls.push("refresh"); throw new Error("synthetic upstream error"); },
    refreshIntentMessage: () => assert.fail("a failed refresh has no success message"),
    flushDiagnostics: () => calls.push("flush"),
    Script: { exit: (value: unknown) => { calls.push("exit"); result = value; } },
    Intent: { text: (value: string) => value },
  });
  assert.equal(result, "快递更新失败，请稍后重试。");
  assert.deepEqual(calls.slice(-2), ["flush", "exit"]);
}

const track = "TEST81234567";
const text = (value: string) => ({ shortcutParameter: { type: "text", value } });
const file = (value: string) => ({ shortcutParameter: { type: "fileURL", value } });
for (const [intent, expected, fileRead, record, failedSave] of [
  [text("快递单号：" + track + " 取件码 A1-2345"), track],
  [text("快递单号：" + track), track],
  [text("菜鸟驿站\n取件码 A1-2345"), "", undefined, "pickup"],
  [text("菜鸟\n待上门取件\n寄件码 ABC123"), "", undefined, "handoff"],
  [file("file:///synthetic/Photo%201.png"), track, "/synthetic/Photo 1.png"],
  [file("/synthetic/Photo 1.png"), track, "/synthetic/Photo 1.png"],
  [{ imagePathsParameter: ["/synthetic/Photo 1.png"] }, track, "/synthetic/Photo 1.png"],
  [{ fileURLsParameter: ["file:///synthetic/Photo%201.png"] }, track, "/synthetic/Photo 1.png"],
  [{ imagePathsParameter: ["/synthetic/standalone.png"] }, "", "/synthetic/standalone.png", "pickup"],
  [{ imagePathsParameter: ["/synthetic/one.png", "/synthetic/two.png"] }, ""],
  [file("file://remote.invalid/screenshot.png"), ""],
  [file("https://remote.invalid/screenshot.png"), ""],
  [{ shortcutParameter: { type: "json", value: { parcel: "快递单号：" + track } } }, ""],
  [text(""), ""],
  [{ textsParameter: ["快递单号：" + track] }, ""],
  [text("运单号 TEST81234567\n运单号 TEST91234567"), ""],
  [file("file:///synthetic/unreadable.png"), "", "/synthetic/unreadable.png"],
  [text("菜鸟\n待上门取件\n寄件码 ABC123\n快递单号：" + track), "", undefined, "handoff", true],
] as const) {
  const plainText = "shortcutParameter" in intent && intent.shortcutParameter?.value === "快递单号：" + track;
  const screenSubmission = Boolean(expected && !plainText);
  let staged: ParcelLookup | undefined;
  let queried: ParcelLookup | undefined;
  const saved: string[] = [];
  const activityRecords: string[] = [];
  const discarded: string[] = [];
  const decodedFiles: string[] = [];
  let foregroundCalls = 0;
  let result: unknown;
  await runShortcut({
    Intent: { ...intent, text: (value: string) => value,
      get imagesParameter() { assert.fail("recognition only decodes the selected local path"); } },
    URL,
    UIImage: {
      fromFile: (path: string) => {
        decodedFiles.push(path);
        return path === "/synthetic/unreadable.png" ? null : { path, width: 1000, height: 1600, scale: 1 };
      },
    },
    Script: {
      createRunSingleURLScheme: () => { foregroundCalls++; return "synthetic:open-draft"; },
      exit: (value: unknown) => { result = value; },
    },
    Safari: { openURL: async () => { foregroundCalls++; return true; } },
    Vision: {
      recognizeText: async ({ path }: { path: string }) => ({
        candidates: (path.endsWith("standalone.png") ? [
          ["丰巢", 0.1, 0.8], ["取件码 1-23-456", 0.1, 0.7],
        ] as const : [
          ["快递单号", 0.1, 0.8], [track, 0.5, 0.8], ["取件码 A1-2345", 0.1, 0.7],
        ] as const).map(([content, x, y]) => ({ content, boundingBox: { x, y, width: 0.18, height: 0.03 } })),
      }),
    },
    UUID: { string: () => "synthetic-record" },
    recognitionOperation: () => ({ mode: "local", isCurrent: () => true }),
    mealCredentialScope: () => "",
    waitForRefresh: (work: unknown) => work,
    parcelImageRows,
    parcelTextRows,
    recognizeParcelCodes,
    stageShortcutLookup: (lookup: ParcelLookup) => {
      staged = lookup;
      return "draft-token";
    },
    insertRecognizedParcelCode: (value: { kind: string; id: string }) => {
      assert.equal(value.id, "synthetic-record");
      if (failedSave) throw new Error("synthetic write failure");
      saved.push(value.kind);
      return { added: true, record: value };
    },
    submitScreenShortcut: async (lookup: ParcelLookup) => { queried = lookup; return "已添加 测试快递"; },
    showShortcutPickupActivities: async (targets: { recordId: string }[]) => {
      assert.deepEqual(saved, ["pickup"], "the record must already be saved");
      activityRecords.push(...targets.map(target => target.recordId));
      return true;
    },
    independentPickupContent, parcelCardArtwork, PLATFORM_ACCOUNT_NAMES,
    PARCEL_SHORTCUT_RECORD_PARAMETER: "parcelCodeRecord",
    notifyScreenPickupSaved: async (notice: { name: string; code: string; iconPath: string; parameters: Record<string, string> }) => {
      assert.deepEqual(saved, ["pickup"], "the notification requires a durable pickup record");
      assert.equal(notice.name, "丰巢");
      assert.equal(notice.iconPath, "parcel-activity/island-platform-fengchao.png");
      assert.equal(notice.parameters.parcelCodeRecord, "synthetic-record");
      return `已添加 ${notice.name} · ${notice.code}`;
    },
    notifyScreenShortcutStatus: async (message: string) => message,
    writeDiagnostic() {},
    flushDiagnostics() {},
    discardShortcutDraft: (token: string) => discarded.push(token),
    backgroundHostBootstrap: () => assert.fail("Recognition must not invoke the refresh action"),
  });
  assert.equal(staged?.waybill ?? "", screenSubmission ? "" : expected);
  assert.equal(queried?.waybill ?? "", screenSubmission ? expected : "");
  if (expected && !plainText && !record) assert.equal((queried ?? staged)?.pickup?.code, "A1-2345");
  assert.deepEqual(saved, record && !failedSave ? [record] : []);
  assert.deepEqual(activityRecords, record === "pickup" && fileRead ? ["synthetic-record"] : []);
  assert.equal(foregroundCalls, 0, "recognition never opens the main app");
  assert.deepEqual(decodedFiles, fileRead ? [fileRead] : []);
  assert.deepEqual(discarded, []);
  if (failedSave) assert.match(String(result), /处理快递识别结果失败，请稍后重试。/);
  else if (screenSubmission) assert.match(String(result), /已添加 测试快递/);
  else if (activityRecords.length) assert.equal(result, "已添加 丰巢 · 1-23-456");
  else if (expected || record) assert.match(String(result), /已识别快递信息/);
  else assert.match(String(result), /未识别|无法读取|请传入|请运行/);
}

const parcelCases = JSON.parse(readFileSync(new URL("./fixtures/parcel-code-recognition.v1.json", import.meta.url), "utf8"));
for (const sample of parcelCases.cases) {
  const saved: any[] = [], calls: string[] = [];
  const captured = Date.parse(parcelCases.capturedAt + ":00+08:00");
  const local = recognizeParcelCodes(parcelTextRows(sample.lines.join("\n")), captured).independent;
  assert.equal(local?.kind ?? null, sample.kind, sample.id);
  const provider = parseRecognitionResult(JSON.stringify({
    express: { waybill: "reportedWaybill" in sample ? sample.reportedWaybill : sample.waybill ?? null,
      pickupCode: sample.code, pickupLocation: null, parcelCodeText: sample.lines.join("\n") },
    pickup: null, movie: null, train: null, flight: null,
  }));
  await runShortcut({
    Date: class extends Date { static now() { return captured; } },
    Intent: { ...file("/synthetic/parcel.png"), text: (value: string) => value },
    UIImage: { fromFile: () => ({ width: 800, height: 1200, scale: 1 }) },
    Script: { exit() {} }, UUID: { string: () => "synthetic-parcel" },
    recognitionOperation: () => ({ mode: "online", config: {}, isCurrent: () => true }), ONLINE_BUDGET_MS: 25000,
    mealCredentialScope: () => "", requestOnlineRecognition: async () => { calls.push("provider"); return provider; },
    Vision: { recognizeText: async () => { calls.push("ocr"); return { candidates: [] }; } },
    normalizeWaybill, isParcelWaybill, normalizeRecognizedPickupCode, parcelImageRows, parcelTextRows, recognizeParcelCodes,
    independentPickupContent, parcelCardArtwork, PLATFORM_ACCOUNT_NAMES,
    PARCEL_SHORTCUT_RECORD_PARAMETER: "parcelCodeRecord",
    insertRecognizedParcelCode(record: unknown) { saved.push(record); return { added: true, record }; },
    submitScreenShortcut: async () => { calls.push("query"); },
    notifyScreenShortcutStatus: async () => "", notifyScreenPickupSaved: async () => "Saved",
    scheduleScreenShortcutStatus: async () => { calls.push("fallback"); },
    showShortcutPickupActivities: async () => true,
  });
  assert.equal(saved.length, sample.kind ? 1 : 0, sample.id);
  assert.ok(!calls.includes("query"));
  if (!sample.kind) continue;
  assert.deepEqual(calls, ["provider"], sample.id);
  const { id, ...card } = saved[0];
  assert.deepEqual(card, local, sample.id);
  assert.equal(card.code, sample.code);
  assert.equal(card.waybill, sample.waybill, sample.id);
  if (sample.waybill) {
    assert.equal(card.windowStartAtMs, undefined);
    assert.equal(card.platform, undefined);
  }
  assert.equal(card.carrierCode, sample.carrier);
  if (sample.start) {
    assert.equal(card.windowStartAtMs, Date.parse(sample.start + ":00+08:00"));
    assert.equal(card.windowEndAtMs, Date.parse(sample.end + ":00+08:00"));
  }
}

for (const conflicting of [false, true]) {
  const saved: { kind: string; code: string; carrierCode?: string; platform?: string; waybill?: string }[] = [];
  const lookups: ParcelLookup[] = [];
  const messages: string[] = [];
  const lines = ["寄件详情", "待上门取件", "预约 17:00–19:00 上门取件", "取件码 6203", "［顺丰速运承运（示例服务）］服务说明", track + " 示"];
  if (conflicting) lines.push("寄件码 6294");
  const candidates = lines.flatMap((line, index) => {
    const box = { x: 0.1, y: 0.9 - index * 0.09, width: 0.55, height: 0.03 };
    return line.startsWith("［") ? [
      { content: "［顺丰速运", boundingBox: { ...box, width: 0.2 } },
      { content: "承运（示例服务）］服务说明", boundingBox: { ...box, x: 0.31, width: 0.3 } },
    ] : [{ content: line, boundingBox: box }];
  });
  await runShortcut({
    Intent: { ...file("/synthetic/sending.png"), text: (value: string) => value },
    UIImage: { fromFile: () => ({ width: 800, height: 1200, scale: 1 }) },
    Script: { exit() {} }, UUID: { string: () => "synthetic-shipping" },
    recognitionOperation: () => ({ mode: "online", config: {}, isCurrent: () => true }), ONLINE_BUDGET_MS: 25000,
    mealCredentialScope: () => "", requestOnlineRecognition: async () => ({
      family: "express", fields: { waybill: track, pickupCode: "6203" },
    }),
    Vision: { recognizeText: async () => ({ candidates }) },
    normalizeWaybill, isParcelWaybill, normalizeRecognizedPickupCode, parcelImageRows, recognizeParcelCodes,
    independentPickupContent, parcelCardArtwork, PLATFORM_ACCOUNT_NAMES,
    PARCEL_SHORTCUT_RECORD_PARAMETER: "parcelCodeRecord",
    insertRecognizedParcelCode(record: typeof saved[number]) { saved.push(record); return { added: true, record }; },
    submitScreenShortcut: async (lookup: ParcelLookup) => { lookups.push(lookup); return "Tracked"; },
    notifyScreenPickupSaved: async (notice: { code: string }) => { messages.push(notice.code); return notice.code; },
    showShortcutPickupActivities: async (targets: { recordId: string }[]) => targets[0].recordId === "synthetic-shipping",
  });
  if (conflicting) {
    assert.equal(saved.length, 0);
    assert.equal(lookups.length, 1);
    assert.equal(lookups[0].pickup, undefined);
  } else {
    assert.equal(lookups.length, 0);
    assert.deepEqual(saved.map(row => [row.kind, row.platform, row.carrierCode, row.waybill, row.code]),
      [["handoff", undefined, "SF", track, "6203"]]);
    assert.deepEqual(messages, ["6203"]);
  }
}

// Exercise the same production shortcut with the selected provider conclusive, unavailable or unable to match.
for (const phase of ["local", "online-express", "online-empty", "missing-code", "online-error", "cancelled"] as const) {
  const calls: string[] = [];
  const fallbacks: Record<string, unknown>[] = [];
  const ocr: Record<string, unknown>[] = [];
  let final = "";
  await runShortcut({
    Intent: { ...file("/synthetic/image.png"), text: (value: string) => value },
    Script: { exit: (value: string) => { final = value; } },
    UIImage: { fromFile: () => ({ width: 800, height: 1100, scale: 1 }) },
    Vision: { recognizeText: async () => { calls.push("local"); return { candidates: [] }; } },
    recognitionOperation: () => ({ mode: phase === "local" ? "local" : "online", config: {},
      isCurrent: () => phase !== "cancelled" || calls.length === 0 }),
    ONLINE_BUDGET_MS: 25000,
    mealCredentialScope: () => "",
    requestOnlineRecognition: async () => {
      calls.push("provider");
      if (phase === "online-error") throw new Error("synthetic offline");
      if (phase === "missing-code") return { family: "pickup", fields: { brand: "Synthetic" } };
      return phase === "online-express" || phase === "cancelled"
        ? { family: "express", fields: { waybill: track, pickupCode: "A1-2345" } } : null;
    },
    // The fallback record names the configured provider, protocol and model (owner 2026-11-21: 记上（推荐）).
    onlineRecognitionIdentity: (config: unknown) => ({ onlineProvider: "gemini", config }),
    waitForRefresh: (work: unknown) => work,
    recognizeParcelCodes,
    parcelImageRows, parcelTextRows, normalizeWaybill, isParcelWaybill, normalizeRecognizedPickupCode,
    submitScreenShortcut: (lookup: ParcelLookup) => {
      assert.equal(lookup.waybill, track);
      calls.push("query");
      return "已添加";
    },
    showShortcutPickupActivities: async () => true,
    notifyScreenShortcutStatus: (message: string) => message,
    writeDiagnostic(event: string, details: Record<string, unknown>) {
      if (event === "recognition.online.fallback") fallbacks.push(details);
      if (event === "recognition.ocr.completed") ocr.push(details);
    },
    flushDiagnostics() {},
  });
  assert.deepEqual(calls, phase === "local" ? ["local"] :
    phase === "online-express" ? ["provider", "local", "query"] :
    phase === "cancelled" ? ["provider"] : ["provider", "local"]);
  assert.equal(ocr.length, phase === "cancelled" ? 0 : 1, phase);
  if (ocr.length) {
    assert.equal(ocr[0].result, "empty");
    assert.equal(ocr[0].records, 0);
    assert.equal(ocr[0].stage, "vision_ocr");
    assert.ok(Number(ocr[0].durationMs) >= 0);
  }
  if (phase === "online-empty" || phase === "online-error") {
    assert.equal(fallbacks.length, 1);
    assert.equal(fallbacks[0].onlineProvider, "gemini");
    assert.equal(fallbacks[0].result, phase === "online-empty" ? "no_match" : "unavailable");
  }
  if (phase === "missing-code") assert.equal(fallbacks[0].skipReason, "missing_pickup_code");
  if (phase === "cancelled") assert.match(final, /识别已取消/);
}

for (const phase of ["luckin-online-unreadable-qr", "luckin-online-missing-code",
  "local-meal", "online-meal", "luckin-draft", "luckin-auto", "luckin-auto-versioned", "luckin-auto-status-bar", "luckin-auto-with-image-array",
  "luckin-auto-no-banner", "luckin-online-follow-up", "luckin-online-qr-only", "luckin-local-follow-up", "luckin-online-unrelated",
  "local-meal-no-activity", "chayan-redemption"] as const) {
  const calls: string[] = [];
  const notices: string[] = [];
  const scope = "synthetic-scope";
  const diagnostic: {event: string; details: Record<string, unknown>}[] = [];
  const brandId = phase === "chayan-redemption" ? "chayanyuese" : "ruixing";
  const followUp = phase === "luckin-online-qr-only" || phase === "luckin-online-follow-up" || phase === "luckin-local-follow-up";
  const retryCodePage = phase === "luckin-online-unreadable-qr" || phase === "luckin-online-missing-code";
  const hasPendingDraft = followUp || retryCodePage || phase === "luckin-online-unrelated";
  const qrPayload = followUp || phase === "luckin-online-missing-code" ? "a1234567AA0=" : undefined;
  const observation = { payload: { code: phase === "chayan-redemption" ? "" : "0123", brandId, qrPayload } };
  const rescan = "pipi.luckin.rescan";
  const imagePath = "/synthetic/meal.png";
  const automatic = phase.startsWith("luckin-auto");
  const orderDraft = automatic || phase === "luckin-draft";
  const captureToken = phase === "luckin-auto-versioned" ? `${rescan}@${SCREEN_SHORTCUT_VERSION}` : rescan;
  const intent = phase === "luckin-auto-with-image-array" ? { ...text(rescan), imagePathsParameter: [imagePath] } :
    automatic || phase === "local-meal" ? { ...file(imagePath), textsParameter: [captureToken] } : file(imagePath);
  let final = "";
  let onlineCalls = 0;
  let qrChecks = 0;
  const contentImage = { width: 800, height: 990, scale: 1 };
  const rawImage = { width: 800, height: 1100, scale: 1,
    ...(phase === "luckin-auto-status-bar" ? { croppedTo: () => contentImage } : {}) };
  const codeLabel = { content: "取餐码", boundingBox: { x: 0.6, y: 0.45, width: 0.1, height: 0.045 } };
  const statusLabel = { content: "10:00", boundingBox: { x: 0.1, y: 0.89, width: 0.1, height: 0.04 } };
  await runShortcut({
    Intent: { ...intent, text: (value: string) => value },
    Script: { exit: (value: string) => { final = value; } },
    Device: { safeAreaInsets: { top: 110 } },
    UIImage: { fromFile: () => rawImage },
    Vision: { recognizeText: async (image: unknown) => ({ candidates: image === rawImage ? [statusLabel, codeLabel] : [] }) },
    recognitionOperation: () => ({ mode: phase === "online-meal" || phase.startsWith("luckin-online-") ? "online" : "local",
      config: {}, isCurrent: () => true }),
    ONLINE_BUDGET_MS: 25_000,
    mealCredentialScope: () => scope,
    currentLuckinDraft: () => hasPendingDraft ? { ...observation,
      payload: { ...observation.payload, code: "" }, pendingCode: phase === "luckin-online-qr-only" ? "0123" : undefined, automaticRescan: followUp || retryCodePage } : undefined,
    readLuckinPickupQR: async () => { qrChecks++; return qrPayload; },
    requestOnlineRecognition: async () => { onlineCalls++; return { family: "pickup",
      fields: phase === "luckin-online-follow-up" ? { pickupCode: "0123" } : {} }; },
    onlineRecognitionIdentity: () => ({}),
    loadCachedMealRules: () => ({}),
    ensureMealRules: async () => {
      assert.equal(followUp || retryCodePage, false, "the scheduled code page only reads the stored rule pack");
      return {};
    },
    prepareOnlineMeal: () => ({ requiresQr: false, meal: observation }),
    mealFromModel: () => observation,
    recognizeMealImage: async (...args: unknown[]) => {
      if (followUp) assert.equal(args[5], qrPayload);
      if (phase === "luckin-auto-status-bar") {
        assert.equal(args[0], contentImage);
        const lines = args[1] as (typeof codeLabel)[];
        assert.equal(lines.length, 1);
        assert.equal(lines[0].content, codeLabel.content);
        assert.equal(lines[0].boundingBox.y, 0.5);
        assert.ok(Math.abs(lines[0].boundingBox.height - 0.05) < 1e-8);
      }
      if (phase === "luckin-online-missing-code") return { meals: [] };
      return orderDraft ? { meals: [], draft: observation } : { meals: [observation] };
    },
    putMealObservations: (account: string, entries: unknown[]) => {
      assert.equal(account, scope);
      assert.equal(entries[0], observation);
      calls.push("save");
      return ["meal-id"];
    },
    readMeals: () => ({}),
    currentMeal: (_store: unknown, id: string) => {
      assert.equal(id, "meal-id");
      assert.deepEqual(calls, ["save"]);
      return { ...observation.payload, productName: "已合并的商品名", merchantName: "已合并的门店" };
    },
    MEAL_SHORTCUT_RECORD_PARAMETER: "mealPickupRecord",
    parcelCardArtwork,
    notifyScreenPickupSaved: async (notice: { code: string; details: string[]; iconPath: string; parameters: Record<string, string> }) => {
      assert.equal(notice.code, observation.payload.code);
      assert.equal(notice.iconPath, `meal-pickup/brand-${brandId}.png`);
      assert.equal(notice.parameters.mealPickupRecord, "meal-id");
      assert.deepEqual([...notice.details], ["已合并的商品名", "已合并的门店"]);
      calls.push("notification");
    },
    stageLuckinDraft: (_scope: string, _draft: unknown, optedIn: boolean) => {
      assert.equal(optedIn, automatic);
      calls.push("draft");
    },
    showShortcutPickupActivities: async (targets: { mealId: string; mealScope: string }[]) => {
      assert.equal(targets[0].mealId, "meal-id");
      assert.equal(targets[0].mealScope, scope);
      calls.push("activity");
      return phase !== "local-meal-no-activity";
    },
    notifyScreenShortcutStatus: (message: string) => {
      notices.push(message);
      calls.push("notification");
      return message;
    },
    scheduleScreenShortcutStatus: async (message: string) => {
      notices.push(message);
      calls.push("notification");
      return phase !== "luckin-auto-no-banner";
    },
    synchronizeMeals: async () => { calls.push("sync"); },
    waitForRefresh: (work: unknown) => {
      if (followUp || retryCodePage) throw new Error("Timers cannot be scheduled in this Shortcut extension");
      return work;
    },
    recognizeParcelCodes: () => followUp ? { lookup: { waybill: track, capturedAtMs: Date.now() } } : {},
    parcelImageRows: () => [],
    beginDiagnosticOperation: () => Object.assign(() => {}, { flowId: "synthetic-flow" }),
    writeDiagnostic(event: string, details: Record<string, unknown>) { diagnostic.push({ event, details }); },
    flushDiagnostics() {},
  });
  if (phase === "online-meal") {
    assert.equal(onlineCalls, 1);
    assert.equal(diagnostic.filter(row => row.details.stage === "vision_ocr").length, 1);
    assert.equal(calls.filter(value => value === "save").length, 1);
  }
  if (phase === "local-meal") {
    const stages = diagnostic.filter(row => row.event.startsWith("recognition."));
    assert.deepEqual(stages.map(({event, details}) => [event, details.stage, details.result, details.flowId]), [
      ["recognition.ocr.completed", "vision_ocr", "success", "synthetic-flow"],
      ["recognition.meal.completed", "meal_recognition", "success", "synthetic-flow"],
    ]);
    for (const {details} of stages) {
      assert.ok(Number(details.records) > 0 && Number(details.durationMs) >= 0);
      assert.deepEqual(Object.keys(details).sort(), ["durationMs", "flowId", "records", "result", "stage"]);
    }
  }
  if (retryCodePage) {
    assert.equal(onlineCalls, phase === "luckin-online-missing-code" ? 1 : 0);
    assert.deepEqual(calls, ["notification"]);
    assert.match(final, /瑞幸取餐码/);
    assert.deepEqual(notices, [final]);
    continue;
  }
  if (automatic) {
    if (phase === "luckin-auto-no-banner") assert.match(final, /再运行一次截屏识别/);
    else assert.equal(final, rescan, "the host can wait and capture a new image only after the draft and prompt");
    assert.deepEqual(notices, ["请在 3 秒内打开取餐码，等待自动二次识别"]);
  } else {
    assert.match(final, orderDraft ? /再运行一次截屏识别/ : /已添加 1 张取餐码/);
  }
  assert.deepEqual(calls, orderDraft ? ["draft", "notification"] :
    ["save", "notification", "activity", "sync"]);
  if (hasPendingDraft) assert.equal(qrChecks, 1);
  if (followUp) {
    assert.equal(onlineCalls, phase === "luckin-online-follow-up" ? 1 : 0);
    if (phase.startsWith("luckin-online-")) assert.ok(!diagnostic.some(row => row.details.stage === "vision_ocr"));
  }
  if (phase === "luckin-online-unrelated") assert.equal(onlineCalls, 1);
}

const shortcutService = executable("services/parcel-shortcut.ts");
const screenshotLookup: ParcelLookup = { waybill: track, capturedAtMs: Date.now(), pickup: { code: "A1-2345" } };
const waybillOnly: ParcelLookup = { waybill: track, capturedAtMs: screenshotLookup.capturedAtMs };
const nativeTitle = "中通快递 4567 · 运输中";
const latestBody = "快件到达示例分拨中心";
const savedShipment = { identity: { id: "synthetic-shipment", waybill: track }, timeline: {
  provider: "v6_query", tracks: [
    { timeMs: 1000, detail: "快件已揽收" },
    { timeMs: 3000, detail: "快递状态已更新" },
    { timeMs: 2000, detail: latestBody },
  ],
} };

function screenshotRuntime(mode: "new" | "known" | "partial" | "phone" | "empty" | "noBanner", activity?: boolean) {
  const calls: string[] = [];
  const banners: Record<string, unknown>[] = [];
  const files = new Map<string, string>();
  let shipments = mode === "known" ? [savedShipment] : [];
  let expectedLookup = screenshotLookup;
  const currentState = () => ({ shipments, pendingQueries: [], activeSource: "v5" });
  const host = runInNewContext(`${shortcutService}\n({ notifyScreenPickupSaved, scheduleScreenShortcutStatus, submitScreenShortcut, submitScreenShortcutPhoneTail });`, {
    beginDiagnosticOperation: () => () => {},
    diagnosticErrorDetails: () => ({}),
    Path, isParcelWaybill, normalizeRecognizedPickupCode, listHeadline, normalizeWaybill,
    linkedPickupIdentity, parcelDetailRecordId,
    EXPRESS_TOAST_COPY, MANUAL_QUERY_BUDGET_MS: 30_000,
    backgroundHostBootstrap() {},
    independentPickupContent, parcelCardArtwork,
    insertRecognizedParcelCode: (record: { kind: "pickup"; code: string; waybill: string }) => {
      assert.equal(record.waybill, track);
      assert.equal(record.code, screenshotLookup.pickup!.code);
      calls.push("saved pickup");
      if (mode === "known") return { state: { shipments: [{ ...savedShipment, pickup: { waybill: track, code: record.code } }] } };
      return { record, state: currentState() };
    },
    deadlineAfter: (budgetMs: number) => NOW_FOR_SHORTCUT + budgetMs,
    loadState: currentState,
    visibleShipments: (state: ReturnType<typeof currentState>) => state.shipments,
    displayWaybill: (shipment: typeof savedShipment) => shipment.identity.waybill,
    selectShipmentTimeline: (shipment: typeof savedShipment) => shipment.timeline,
    parcelActivityContent: (shipment: typeof savedShipment) => activity === undefined ? null : {
      target: { shipmentId: shipment.identity.id, waybill: track, waybillGeneration: 0 },
      code: screenshotLookup.pickup!.code, location: "示例驿站",
    },
    canonicalCarrierName: () => "中通快递",
    carrierDisplayName: () => "中通快递",
    saveRecognizedShipmentPickup: (_shipment: unknown, lookup: ParcelLookup) => {
      assert.equal(lookup.pickup?.code, expectedLookup.pickup?.code);
      calls.push("attach existing");
      return currentState();
    },
    detectManualCarrier: async () => { calls.push("carrier"); return { requiresPhoneTail: mode === "phone" }; },
    queryManualShipmentPreview: async (input: { waybill: string; phoneTail?: string; deadlineAtMs: number }) => {
      assert.equal(input.waybill, track);
      assert.equal(input.deadlineAtMs, NOW_FOR_SHORTCUT + 30_000);
      calls.push("picker");
      if (mode === "phone" && input.phoneTail !== "0007") throw { needsPhoneTail: true };
      return { shipment: savedShipment, roundComplete: mode !== "partial" && mode !== "empty",
        pending: {}, commitBase: { shipment: null } };
    },
    commitManualShipmentPreview: (preview: { roundComplete: boolean }, _now: number, lookup: ParcelLookup) => {
      assert.equal(lookup.pickup?.code, expectedLookup.pickup?.code);
      calls.push("commit");
      if (preview.roundComplete) shipments = [savedShipment];
      return currentState();
    },
    continueManualShipmentPreview: async (_preview: unknown, options: { backgroundHostSafe: boolean; deadlineAtMs: number; lookup: ParcelLookup }) => {
      assert.equal(options.backgroundHostSafe, true);
      assert.equal(options.deadlineAtMs, NOW_FOR_SHORTCUT + 30_000);
      assert.equal(options.lookup.pickup?.code, expectedLookup.pickup?.code);
      calls.push("continue");
      if (mode !== "empty") shipments = [savedShipment];
      return { state: currentState() };
    },
    shipmentNotificationPresentation: () => ({ title: nativeTitle, body: "old headline", shipmentId: "synthetic-shipment", iconName: "zto" }),
    scheduleShipmentNotification: async (event: Record<string, unknown>) => {
      assert.equal(shipments.length, 1, "the notification follows the durable shipment commit");
      calls.push("tracking notification");
      banners.push(event);
      return mode !== "noBanner";
    },
    Notification: { schedule: async (request: Record<string, unknown>) => { banners.push(request); return true; } },
    Data: { fromFile: (path: string) => path },
    Script: { name: "Pipi", directory: "/synthetic", createRunSingleURLScheme: (_script: string, args: Record<string, string>) =>
      "synthetic:" + new URLSearchParams(args).toString() },
    waitForRefresh: () => { throw new Error("The background intent cannot create a timer after recognition"); },
    needsManualPhoneTail: (error: { needsPhoneTail?: boolean }) => error.needsPhoneTail === true,
    manualQueryFailureToast: () => EXPRESS_TOAST_COPY.manualQueryFailed,
    formatCjkSpacing,
    UUID: { string: () => "aaaaaaaa-aaaa-4aaa-8aaa-000000000001" },
    FileManager: {
      appGroupDocumentsDirectory: "/synthetic",
      createDirectorySync() {},
      writeAsStringSync: (path: string, value: string) => { files.set(path, value); },
      renameSync: (from: string, to: string) => { files.set(to, files.get(from)!); files.delete(from); },
      readAsStringSync: (path: string) => files.get(path),
      removeSync: (path: string) => files.delete(path),
    },
    writeDiagnostic: (name: string) => { if (name === "shortcut.notification.failed") calls.push("notification unavailable"); },
    flushDiagnostics() {},
  }) as {
    notifyScreenPickupSaved: typeof import("../services/parcel-shortcut").notifyScreenPickupSaved;
    scheduleScreenShortcutStatus: (message: string) => Promise<boolean>;
    submitScreenShortcut: (lookup: ParcelLookup, present: (targets: { shipmentId: string }[]) => Promise<boolean>) => Promise<string>;
    submitScreenShortcutPhoneTail: (token: string, tail: string,
      present?: (targets: { shipmentId: string }[]) => Promise<boolean>) => Promise<{ done: boolean; message: string }>;
  };
  const present = async (targets: { shipmentId: string; recordId?: string }[]) => {
    if (targets[0].recordId) assert.ok(calls.includes("saved pickup"), "the activity follows the durable pickup commit");
    else {
      assert.equal(shipments.length, 1, "the activity follows the durable shipment commit");
      assert.equal(targets[0].shipmentId, savedShipment.identity.id);
    }
    calls.push("activity");
    return activity === true;
  };
  return { ...host, calls, banners, files,
    submitScreenShortcut: (lookup: ParcelLookup) => {
      expectedLookup = lookup;
      return host.submitScreenShortcut(lookup, present);
    },
    submitScreenShortcutPhoneTail: (token: string, tail: string) => host.submitScreenShortcutPhoneTail(token, tail, present),
  };
}

const NOW_FOR_SHORTCUT = 1_790_000_000_000;
const nativeStatus = screenshotRuntime("new");
assert.equal(await nativeStatus.scheduleScreenShortcutStatus("截屏识别测试"), true);
assert.equal(nativeStatus.banners[0].body, "截屏识别测试");
assert.deepEqual(nativeStatus.calls, []);

for (const [brand, code, expectedTitle] of [["瑞幸咖啡", "949", "已添加 瑞幸咖啡 · 949"],
  ["茶颜悦色", undefined, "已添加 茶颜悦色"]] as const) {
  const host = screenshotRuntime("new");
  await host.notifyScreenPickupSaved({ name: brand, code, details: ["饮品", "示例门店"],
    iconPath: "meal-pickup/brand-demo.png", parameters: { mealPickupRecord: "meal-id" } });
  assert.equal(host.banners.length, 1);
  assert.equal(host.banners[0].title, expectedTitle);
  assert.equal(host.banners[0].body, "饮品\n示例门店");
  assert.equal(host.banners[0].iconImageData, "/synthetic/assets/meal-pickup/brand-demo.png");
  assert.equal((host.banners[0].tapAction as { url: string }).url, "synthetic:mealPickupRecord=meal-id");
}

for (const mode of ["new", "known", "partial", "noBanner"] as const) {
  const host = screenshotRuntime(mode);
  const title = mode === "known" ? nativeTitle : `已添加 ${nativeTitle}`;
  assert.equal(await host.submitScreenShortcut(waybillOnly), `${title}\n${latestBody}`);
  assert.deepEqual(host.calls, mode === "known" ? ["tracking notification"] : [
    "carrier", "picker", "commit", ...(mode === "partial" ? ["continue"] : []), "tracking notification",
    ...(mode === "noBanner" ? ["notification unavailable"] : []),
  ]);
  assert.equal(host.banners.length, 1);
  assert.equal(host.banners[0].title, title);
  assert.equal(host.banners[0].body, latestBody);
  assert.equal(host.banners[0].iconName, "zto");
  assert.equal(host.files.size, 0, "a successful query must not create a foreground search draft");
}

for (const accepted of [true, false]) {
  const host = screenshotRuntime("known", accepted);
  assert.equal(await host.submitScreenShortcut(screenshotLookup), `已添加 中通快递 · A1-2345\n示例驿站\n${latestBody}`);
  assert.deepEqual(host.calls, ["saved pickup", "activity"]);
  assert.equal(host.banners.length, 1);
  assert.equal(host.banners[0].iconImageData, "/synthetic/assets/couriers/zto.png");
}
const trackingOnly = screenshotRuntime("new", true);
await trackingOnly.submitScreenShortcut({ ...screenshotLookup, pickup: undefined });
assert.ok(!trackingOnly.calls.includes("activity"));
assert.equal(trackingOnly.banners[0].body, latestBody);

const needsTail = screenshotRuntime("phone");
assert.equal(await needsTail.submitScreenShortcut(waybillOnly), "请长按通知，输入手机号后 4 位。");
assert.equal(needsTail.banners[0].customUI, true);
assert.equal(needsTail.banners[0].tapAction, "none");
assert.equal(needsTail.banners[0].actions, undefined);
const { screenShortcutDraft } = needsTail.banners[0].userInfo as { screenShortcutDraft: string };
assert.match(screenShortcutDraft, /^screen-/);
assert.deepEqual(Object.keys(needsTail.banners[0].userInfo as object), ["screenShortcutDraft"]);
assert.equal((await needsTail.submitScreenShortcutPhoneTail(screenShortcutDraft, "007")).done, false);
assert.deepEqual(needsTail.calls, ["carrier", "picker"]);
assert.equal((await needsTail.submitScreenShortcutPhoneTail(screenShortcutDraft, "0008")).done, false);
assert.equal(needsTail.files.size, 1, "a rejected tail leaves its exact draft available for retry");
assert.equal((await needsTail.submitScreenShortcutPhoneTail(screenShortcutDraft, "0007")).done, true);
assert.equal(needsTail.files.size, 0);
assert.equal(needsTail.banners[1].body, latestBody);
assert.equal((await needsTail.submitScreenShortcutPhoneTail(screenShortcutDraft, "0007")).done, true);
assert.equal(needsTail.banners.length, 2, "a consumed prompt cannot repeat the query or notification");

// A first-seen waybill never blocks an explicitly captured pickup code on the carrier's required phone tail.
for (const accepted of [true, false]) {
  const coded = screenshotRuntime("phone", accepted);
  assert.match(await coded.submitScreenShortcut(screenshotLookup), /A1-2345/);
  assert.deepEqual(coded.calls, ["saved pickup", "activity"]);
  assert.equal(coded.banners[0].customUI, undefined);
  assert.equal(coded.files.size, 0);
  assert.match((coded.banners[0].tapAction as { url: string }).url, /parcelCodeRecord=/);
}

const noTracks = screenshotRuntime("empty");
assert.equal(await noTracks.submitScreenShortcut(waybillOnly), EXPRESS_TOAST_COPY.manualQueryNoTrack);
assert.equal(noTracks.files.size, 1);
assert.equal(noTracks.banners[0].tapAction, "none");
assert.equal(noTracks.banners[0].customUI, undefined);
assert.ok(!noTracks.calls.includes("tracking notification"));

console.log("background host entrypoint tests passed");

for (const reason of ["current", "deadline", "settings_saved"]) {
  const note: { cancelReason?: string } = {};
  let now = 1, current = true;
  const recognize = runInNewContext(source.replace(/void run\(\);\s*$/, "recognizeShortcutImage;"), {
    captureGeneration: () => null,
    Date: { now: () => now }, recognitionOperation: () => ({ mode: "online", config: {}, isCurrent: () => current }),
    mealCredentialScope: () => "", normalizeWaybill, isParcelWaybill, ONLINE_BUDGET_MS: 15000,
    requestOnlineRecognition: async () => ({ family: "express", fields: { waybill: "YT000000008125" } }),
    Vision: { recognizeText: async () => {
      if (reason === "deadline") now += 45000;
      if (reason === "settings_saved") current = false;
      throw new Error("synthetic OCR failure");
    } },
  });
  const result = await recognize({}, now, false, note);
  assert.equal(Boolean(result.cancelled), reason !== "current");
  assert.equal(Boolean(result.parcel.lookup), reason === "current");
  assert.equal(note.cancelReason, reason === "current" ? undefined : reason);
}

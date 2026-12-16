import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  detailPullToast,
  errorMessage,
  manualQueryFeedback,
  manualDetailRefreshToast,
  manualQueryFailureToast,
  noteSavedToast,
  noteSaveFailedToast,
  refreshSummaryToast,
  transientToast,
} from "../services/ui-feedback";
import { EXPRESS_TOAST_COPY, MEAL_TOAST_COPY } from "../services/express-toast-copy";
import { OperationTimeoutError } from "../services/deadline";
import { ShipmentLifecycleChangedError } from "../services/shipment-lifecycle";

let dismissedMessage = "运单号已复制";
const visibleToast = transientToast("运单号已复制", (message) => {
  dismissedMessage = typeof message === "function" ? message(dismissedMessage) : message;
});
assert.equal(visibleToast.isPresented, true);
assert.equal(visibleToast.message, "运单号已复制");
assert.equal(visibleToast.duration, 2);
assert.equal(visibleToast.position, "bottom");
visibleToast.onChanged(true);
assert.equal(dismissedMessage, "运单号已复制");
visibleToast.onChanged(false);
assert.equal(dismissedMessage, "");
dismissedMessage = "已标记为签收";
visibleToast.onChanged(false);
assert.equal(dismissedMessage, "已标记为签收", "dismissing older feedback must preserve a newer result");
assert.equal(transientToast("", () => {}).isPresented, false);
assert.equal(noteSavedToast("note"), "备注已保存");
assert.equal(noteSavedToast("  "), "备注已删除");
assert.equal(noteSaveFailedToast(new ShipmentLifecycleChangedError()), "快递信息已变更，请重新打开备注");
assert.equal(noteSaveFailedToast(new Error()), "保存失败，请稍后重试");
// 统一 toast 表（AGENTS §11，2026-09-05）：手动查件的提示是短 toast 一次，不再常驻到查完。
assert.equal(EXPRESS_TOAST_COPY.manualQuerying, "正在查询，请稍候");
assert.equal(refreshSummaryToast({ attempted: 0, succeeded: 0, failed: 0,
  skipReason: "active_cross_runtime_refresh" }), EXPRESS_TOAST_COPY.refreshFailed,
  "another runtime's lease is not proof that this user's pull is up to date");
assert.equal(manualQueryFailureToast(new OperationTimeoutError()), "请求超时，请稍后重试");
assert.equal(manualQueryFailureToast(new Error("K100 查询超时")), "请求超时，请稍后重试");
assert.equal(
  manualQueryFailureToast(new Error("网关暂不可用")),
  "查询失败，请稍后重试",
  "upstream text never reaches the page; only the unified copy does",
);
for (const [message, field] of [
  ["请输入 4 位手机尾号", "phone_tail"],
  ["请输入手机尾号", "phone_tail"],
  ["手机尾号不正确，请重新输入", "phone_tail"],
  ["请输入有效的快递单号", "waybill"],
  ["查询失败，请稍后重试", null],
] as const) {
  assert.deepEqual(manualQueryFeedback(new Error(message)), { field, message });
}
const revisedPrompt = "请重新输入";
for (const [code, field] of [["phone_tail", "phone_tail"], ["invalid_waybill", "waybill"]] as const) {
  assert.deepEqual(manualQueryFeedback(Object.assign(new Error(revisedPrompt), { code })),
    { field, message: revisedPrompt });
}
assert.equal(manualQueryFeedback(Object.assign(new Error(revisedPrompt), { needsPhoneTail: true })).field, "phone_tail");
for (const [code, fallback] of [["phone_tail", "请输入手机尾号"], ["invalid_waybill", "请输入有效的快递单号"]] as const) {
  const raw = Object.assign(new Error("TypeError: 无效输入"), { code });
  assert.equal(manualQueryFeedback(raw).message, errorMessage(raw, fallback));
  assert.equal(manualQueryFeedback(raw).message, fallback);
}
assert.equal(manualQueryFeedback(new Error("快递单号查询服务暂不可用")).field, null);
assert.equal(manualQueryFeedback(Object.assign(new Error("请输入手机尾号"), { code: "network" })).field, null);
assert.equal(manualQueryFeedback(new OperationTimeoutError("请输入手机尾号")).field, null);
assert.equal(manualQueryFailureToast(Object.assign(new Error("超时"), { code: "network" })),
  EXPRESS_TOAST_COPY.manualQueryFailed);
assert.equal(manualQueryFailureToast(Object.assign(new Error(revisedPrompt), { code: "timeout" })),
  EXPRESS_TOAST_COPY.manualQueryTimeout);
assert.equal(detailPullToast(true, true), "轨迹加载成功");
assert.equal(detailPullToast(false, true), "当前轨迹已是最新");
assert.equal(detailPullToast(false, false), "暂未查询到或未揽收");
assert.equal(
  refreshSummaryToast({ attempted: 3, succeeded: 2, failed: 1, accountListUpdated: true }),
  "列表已更新",
  "a committed account list remains a successful list update when Online supplementation fails",
);
assert.equal(
  refreshSummaryToast({ attempted: 3, succeeded: 2, failed: 1, accountListUpdated: false }),
  "列表已更新",
  "partial success has one list-update toast regardless of which stage succeeded",
);
assert.equal(
  refreshSummaryToast({ attempted: 5, succeeded: 4, failed: 1 }),
  "列表已更新",
);
assert.equal(
  refreshSummaryToast({ attempted: 2, succeeded: 0, failed: 2 }),
  "刷新失败，请稍后重试",
);
assert.equal(
  refreshSummaryToast({ attempted: 0, succeeded: 0, failed: 0 }),
  "当前已是最新",
);
assert.equal(
  refreshSummaryToast({ attempted: 2, succeeded: 2, failed: 0 }),
  "刷新完成",
);
assert.equal(
  errorMessage(new Error("网关暂不可用"), "刷新失败，请稍后重试"),
  "网关暂不可用",
  "the source's own message always wins over the page's fallback",
);
assert.equal(
  errorMessage(new Error(""), "刷新失败，请稍后重试"),
  "刷新失败，请稍后重试",
);
assert.equal(
  errorMessage("not an Error", "刷新失败，请稍后重试"),
  "刷新失败，请稍后重试",
  "a non-Error throw from a host API must still name the failed operation",
);
assert.equal(
  manualDetailRefreshToast(false, true),
  "",
  "cached tracks without a committed enrichment must not report success",
);
assert.equal(manualDetailRefreshToast(true, true), "轨迹加载成功");
assert.equal(
  manualDetailRefreshToast(false, false),
  "暂未查询到或未揽收",
);

const projectDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const transientPages = [
  "DetailPage.tsx",
  "DiagnosticLogPage.tsx",
  "HomePage.tsx",
  "NotificationSettingsPage.tsx",
  "PhoneBindingPage.tsx",
  "PhoneManagerPage.tsx",
  "SettingsPage.tsx",
];

for (const file of transientPages) {
  const source = await readFile(resolve(projectDir, "pages", file), "utf8");
  const helper = "transientToast";
  assert.match(
    source,
    new RegExp(
      `import\\s*\\{[\\s\\S]*?${helper}[\\s\\S]*?\\}\\s*from "\\.\\.\\/services\\/ui-feedback";`,
    ),
    `${file} must use the shared transient feedback presentation`,
  );
  const toastBinding = "toast={transientToast(notice, setNotice)}";
  assert.ok(
    source.includes(toastBinding),
    `${file} must show operation feedback without occupying page layout`,
  );
  assert.doesNotMatch(
    source,
    /\{notice \? \([\s\S]{0,180}?<Text/,
    `${file} must not render transient notice text inline`,
  );
}

// Every page that reports a failed operation must reach the shared helper rather than keep a
// private copy with its own hard-coded fallback; three byte-identical copies are what let one
// gesture answer 刷新失败 on one path and 查询失败 on the other.
for (const file of ["HomePage.tsx", "PhoneBindingPage.tsx", "PhoneManagerPage.tsx"]) {
  const source = await readFile(resolve(projectDir, "pages", file), "utf8");
  const helper = file === "HomePage.tsx" ? "manualQueryFeedback" : "errorMessage";
  assert.match(
    source,
    new RegExp(
      `import\\s*\\{[\\s\\S]*?${helper}[\\s\\S]*?\\}\\s*from "\\.\\.\\/services\\/ui-feedback";`,
    ),
    `${file} must take its failure copy from the shared ${helper} helper`,
  );
  assert.doesNotMatch(
    source,
    /function errorMessage\(/,
    `${file} must not redefine errorMessage locally`,
  );
}

// Every toolbar glyph sits in a plain Button, which strips the button's own padding, so the
// tap target is exactly the label's frame. Without the explicit 44x44 the same affordance is
// ~17pt on one page and ~44pt on the next, and sits at a different inset from the trailing edge.
for (const file of transientPages) {
  const source = await readFile(resolve(projectDir, "pages", file), "utf8");
  const slots = source.match(
    /(?:(?:topBarLeading|topBarTrailing):\s*\(|<ToolbarItem placement="(?:topBarLeading|topBarTrailing)">)\s*<Button[\s\S]{0,600}?<\/Button>/g,
  ) ?? [];
  for (const slot of slots) {
    if (!slot.includes("<Image")) continue;
    assert.ok(
      slot.includes("frame={{ width: 44, height: 44 }}"),
      `${file} toolbar glyphs must keep the shared 44pt tap target`,
    );
  }
}

const managerSource = await readFile(
  resolve(projectDir, "pages/PhoneManagerPage.tsx"),
  "utf8",
);
// The manager's pull-to-refresh makes the identical refreshAllShipments call HomePage makes,
// so it must report the identical four outcomes. refreshAllShipments resolves with failed > 0
// instead of rejecting, so "did the action throw" is not a usable success signal here.
assert.match(
  managerSource,
  /async function refresh\(\)[\s\S]*?await props\.onRefresh\(\)[\s\S]*?refreshSummaryToast\(summary\)[\s\S]*?EXPRESS_TOAST_COPY\.refreshFailed/,
  "the manager refresh must report through refreshSummaryToast, as HomePage does",
);
assert.ok(
  !managerSource.includes('"刷新完成"'),
  "the manager must not claim success from a summary it never inspected",
);
const settingsSource = await readFile(
  resolve(projectDir, "pages/SettingsPage.tsx"),
  "utf8",
);
assert.match(
  settingsSource,
  /onRefresh=\{async \(\) => \{[\s\S]*?return summary;[\s\S]*?\}\}/,
  "onRefresh must hand the summary counts to the manager instead of dropping them",
);

const phoneBindingSource = await readFile(
  resolve(projectDir, "pages/PhoneBindingPage.tsx"),
  "utf8",
);
assert.ok(
  phoneBindingSource.includes("{validationNotice || bindError ? ("),
  "phone and verification-code validation must remain inline",
);

const homeSource = await readFile(
  resolve(projectDir, "pages/HomePage.tsx"),
  "utf8",
);
assert.ok(
  homeSource.includes("{validationNotice && !phoneTailValidation ? ("),
  "manual-query validation must remain inline",
);
assert.match(
  homeSource,
  /setQuerying\(true\)[\s\S]*?await carrierDetectionCoordinatorRef\.current!\.resolve/,
  "query progress must begin before carrier recognition and network lookup",
);
assert.ok(homeSource.includes("setNotice(EXPRESS_TOAST_COPY.deleted)"));
// One gesture, one outcome: the resolve path and the reject path of the same pull-to-refresh
// must name the same failure, and a failed deletion must not be reported as a failed query.
assert.match(
  homeSource,
  // G-HIGH-10: the resolved pull's summary first counts its Watch read.
  /setNotice\(refreshSummaryToast\(withWatchPullOutcome\(summary, watch \|\| undefined\)\)\);[\s\S]{0,320}?setNotice\(EXPRESS_TOAST_COPY\.refreshFailed\)/,
  "a rejected refresh must name the same failure refreshSummaryToast names",
);
assert.match(
  homeSource,
  /async function confirmDelete[\s\S]*?setNotice\(EXPRESS_TOAST_COPY\.deleteFailed\)/,
  "a failed deletion reports the shared 删除失败 copy (AGENTS §11)",
);
assert.match(
  homeSource,
  /<TabFloatingActionButton title="查询" symbol="magnifyingglass" action=\{\(\) => searchPresented\.setValue\(true\)\}/,
  "the Home floating search button opens the search page",
);

assert.ok(phoneBindingSource.includes('setNotice(EXPRESS_TOAST_COPY.codeSent)'));

const notificationSource = await readFile(
  resolve(projectDir, "pages/NotificationSettingsPage.tsx"),
  "utf8",
);
assert.ok(notificationSource.includes("setNotice(SAVE_FAILED_TOAST)"));

const diagnosticsSource = await readFile(
  resolve(projectDir, "pages/DiagnosticLogPage.tsx"),
  "utf8",
);
assert.ok(diagnosticsSource.includes('setNotice("暂无可复制的日志")'));
assert.ok(diagnosticsSource.includes('"日志复制失败，请稍后重试"'));

const app = await readFile(resolve(projectDir, "index.tsx"), "utf8");
const completionStart = app.indexOf("async function finishPickup(");
const completionEnd = app.indexOf("\n  }", completionStart);
assert.ok(completionStart >= 0 && completionEnd > completionStart);
const completion = stripTypeScriptTypes(app.slice(completionStart, completionEnd + 4));
const pickup = await readFile(resolve(projectDir, "pages/PickupPage.tsx"), "utf8");
assert.match(app, /<PickupPage[\s\S]*?toast=\{transientToast\(pickupNotice, setPickupNotice\)\}/);
assert.match(pickup, /<VStack spacing=\{0\} toast=\{toast\}/);
const pickupNotices: string[] = [];
const pickupDiagnostics: Array<{ event: string; level?: string }> = [];
let rowVisible = true;
let pickupError: Error | null = null;
const finishPickup = Function("scope", `with(scope) { ${completion}; return finishPickup; }`)({
  EXPRESS_TOAST_COPY, MEAL_TOAST_COPY, ShipmentLifecycleChangedError,
  beginDiagnosticOperation() { return () => {}; },
  writeDiagnostic(event: string, _details?: unknown, level?: string) {
    pickupDiagnostics.push({ event, level });
  },
  diagnosticErrorDetails() { return {}; },
  setPickupNotice(message: string) { pickupNotices.push(message); },
  async performPickupAction(_card: unknown, openCabinet: boolean, publish: () => void) {
    if (pickupError) throw pickupError;
    if (openCabinet) return "";
    publish();
    return EXPRESS_TOAST_COPY.signed;
  },
  applyImmediateState() { rowVisible = false; },
  mealCredentialScope: () => "account",
  completeMeal: () => true,
  refreshMeals() { rowVisible = false; },
  reloadMeals() {},
});
await finishPickup({ target: { shipmentId: "parcel" } }, false);
assert.equal(rowVisible, false);
assert.deepEqual(pickupNotices, ["已标记为签收"]);
await finishPickup({ target: { recordId: "cabinet" } }, true);
assert.deepEqual(pickupNotices, ["已标记为签收"], "cancelling cabinet opening is silent");
await finishPickup({ target: { mealScope: "account", mealId: "meal" } }, false);
assert.deepEqual(pickupNotices, ["已标记为签收", "已标记取餐"]);

// Error branches: stale lifecycle vs unexpected runtime error
pickupNotices.length = 0;
pickupDiagnostics.length = 0;
pickupError = new ShipmentLifecycleChangedError();
await finishPickup({ target: { shipmentId: "parcel" } }, false);
await finishPickup({ target: { recordId: "pickup-rec" } }, false);
await finishPickup({ kind: "handoff", target: { recordId: "handoff-rec" } }, false);
assert.deepEqual(pickupNotices, ["该快递已失效", "未找到该取件码", "未找到该寄件码"]);
assert.deepEqual(pickupDiagnostics, [], "stale lifecycle notices do not emit failure diagnostics");

pickupNotices.length = 0;
pickupError = new Error("synthetic disk error");
await finishPickup({ target: { shipmentId: "parcel" } }, false);
await finishPickup({ target: { recordId: "pickup-rec" } }, false);
assert.deepEqual(pickupNotices, [EXPRESS_TOAST_COPY.signFailed, EXPRESS_TOAST_COPY.pickupRecordActionFailed]);
assert.deepEqual(pickupDiagnostics, [
  { event: "pickup.parcel.complete.failed", level: "warning" },
  { event: "pickup.parcel.complete.failed", level: "warning" },
]);

console.log("transient toast presentation tests passed");

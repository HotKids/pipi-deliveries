import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import "./state-storage-mock";
import { shouldRequestDetailProductImage } from "../services/sync";
import { cainiaoProductImageURL } from "../services/product-image-url";
import { shipmentLifecycleKey } from "../services/shipment-lifecycle";
import { accountStatus, onPlatformAccountsChanged, PLATFORM_SOURCES } from "../services/platform-accounts";

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path: string) => readFileSync(join(projectRoot, path), "utf8");
const bindingSource = read("pages/PhoneBindingPage.tsx");
const managerSource = read("pages/PhoneManagerPage.tsx");
const samsungSource = read("pages/SamsungAssistantPage.tsx");
const detailSource = read("pages/DetailPage.tsx");
const thumbnailSource = read("components/ProductThumbnail.tsx");
const settingsSource = read("pages/SettingsPage.tsx");

// Execute the page's real handlers; only the host view tree and hooks are substituted.
function mountHandlers(source: string, name: string, props: any, exports: string, globals = {}) {
  const hookValues: any[] = [];
  const effectCleanups: Array<(() => void) | undefined> = [];
  const effectDeps: any[][] = [];
  let index = 0;
  let pendingEffects: Array<() => void> = [];
  const page = runInNewContext(stripTypeScriptTypes(
    `${source.replace("export function", "function")}\nreturn { ${exports} };\n}\n${name}`,
    { mode: "transform" },
  ), {
    AbortController,
    Date,
    setTimeout: () => 1,
    clearTimeout: () => {},
    SCRIPT_BINDING_SOURCE: "interface5",
    INPUT_ROW_HEIGHT: 52,
    accountStatus,
    onPlatformAccountsChanged,
    PLATFORM_SOURCES,
    EXPRESS_POLICY: { sources: { maxBindingsPerSource: 5 } },
    EXPRESS_TOAST_COPY: { codeSent: "sent", codeSendFailed: "send failed", bindFailed: "bind failed" },
    createDiagnosticFlowId: () => "synthetic-flow",
    beginDiagnosticFlow: () => {},
    diagnosticErrorDetails: () => ({}),
    writeDiagnostic: () => {},
    errorMessage: (_error: unknown, fallback: string) => fallback,
    SAVE_FAILED_TOAST: "保存失败，请稍后重试",
    readStationIdentitySettings: () => ({ cainiao: true, pinduoduo: true }),
    onStationIdentitySettingsChanged: () => () => {},
    setStationIdentityEnabled: (_platform: string, enabled: boolean) => ({ cainiao: enabled, pinduoduo: true }),
    useState(initial: any) {
      const at = index++;
      if (!(at in hookValues)) hookValues[at] = typeof initial === "function" ? initial() : initial;
      return [hookValues[at], (value: any) => {
        hookValues[at] = typeof value === "function" ? value(hookValues[at]) : value;
      }];
    },
    useRef(initial: any) {
      const at = index++;
      return hookValues[at] ??= { current: initial };
    },
    useMemo(factory: () => unknown) {
      index++;
      return factory();
    },
    useEffect(effect: () => (() => void) | undefined, deps: any[]) {
      const at = index++;
      if (!effectDeps[at] || deps.some((value, item) => value !== effectDeps[at][item])) {
        pendingEffects.push(() => {
          effectCleanups[at]?.();
          effectCleanups[at] = effect();
          effectDeps[at] = deps;
        });
      }
    },
    ...globals,
  });
  return {
    render() {
      index = 0;
      pendingEffects = [];
      const value = page(props);
      for (const effect of pendingEffects) effect();
      return value;
    },
    unmount() { for (const cleanup of effectCleanups) cleanup?.(); },
  };
}

const handlers = bindingSource.slice(
  bindingSource.indexOf("function normalizedPhone("),
  bindingSource.indexOf("  return (\n    <List"),
);
const basePhone = "13800000000";
const bindings = Array.from({ length: 5 }, (_, index) => ({
  source: "interface5", phone: `1380000000${index}`, boundAtMs: 1,
}));
const sent: any[][] = [];
const bound: any[][] = [];
const formProps = {
  bindings,
  onSendCode: async (...args: any[]) => { sent.push(args); },
  onBind: async (...args: any[]) => { bound.push(args); },
};
const formState = "phone, code, enhanced, verificationPhone, canBind, validationNotice, remainingSeconds, changePhone, changeCode, sendCode, bindPhone, setNowMs, submitTitle";
const binding = mountHandlers(handlers, "PhoneBindingPage", formProps, formState);
assert.equal(binding.render().submitTitle, "绑定");
binding.render().changePhone("13900000000");
assert.equal(binding.render().canBind, false);
await binding.render().sendCode();
assert.equal(sent.length, 0, "a sixth basic phone cannot send a binding code");

const unboundSamsung = mountHandlers(handlers, "PhoneBindingPage", {
  ...formProps, purpose: "samsung", initialPhone: "13900000000",
}, formState);
assert.equal(unboundSamsung.render().validationNotice, "请先在手机号同步中绑定该手机号");
await unboundSamsung.render().sendCode();
assert.equal(sent.length, 0, "enhancement requires this exact phone's basic binding");
unboundSamsung.unmount();

const samsung = mountHandlers(handlers, "PhoneBindingPage", { ...formProps, purpose: "samsung", initialPhone: basePhone }, formState);
assert.equal(samsung.render().submitTitle, "验证");
samsung.render().changePhone(bindings[1].phone);
assert.equal(samsung.render().phone, basePhone, "the form keeps the selected base phone");
await samsung.render().sendCode();
assert.equal(sent[0][0], basePhone);
assert.equal(sent[0][2], true, "five basic bindings must still allow enhancement");
samsung.render().changeCode("123456789");
assert.equal(samsung.render().code, "12345678");
assert.equal(samsung.render().canBind, true);
await samsung.render().bindPhone();
assert.equal(bound[0][1], "12345678");
assert.equal(bound[0][3], true);
assert.ok(samsung.render().remainingSeconds > 0, "a Samsung request keeps the resend cooldown");
await samsung.render().sendCode();
assert.equal(sent.length, 1, "Samsung verification cannot resend during the cooldown");
samsung.unmount();

binding.render().changePhone(basePhone);
assert.equal(binding.render().code, "");
assert.equal(binding.render().verificationPhone, "");
binding.render().changeCode("12345678");
assert.equal(binding.render().code, "123456");
assert.equal(binding.render().canBind, false, "an enhanced code cannot authorize basic binding");
await binding.render().sendCode();
assert.equal(sent[1][2], false);
binding.render().changeCode("1234");
await binding.render().bindPhone();
assert.equal(bound[1][3], false);
binding.unmount();

let finishSend!: () => void;
// R5-NEW-07 ②: the code request's flow ends with its line on every exit, so no marker stays open.
const codeLines: Array<[string, any]> = [];
const codeDiagnostics = {
  beginDiagnosticFlow: (event: string, details: any) => { codeLines.push([event, details]); },
  writeDiagnostic: (event: string, details: any) => { codeLines.push([event, details]); },
};
const late = mountHandlers(handlers, "PhoneBindingPage", {
  bindings: [],
  onSendCode: () => new Promise<void>((resolve) => { finishSend = resolve; }),
  onBind: () => {},
}, "changePhone, sendCode, verificationPhone", codeDiagnostics);
late.render().changePhone(basePhone);
const pendingSend = late.render().sendCode();
late.unmount();
finishSend();
await pendingSend;
assert.equal(late.render().verificationPhone, "", "a dismissed page cannot accept a late SMS result");
assert.deepEqual(codeLines.map(([event, details]) => [event, details.cancelReason]),
  [["binding.code.started", undefined], ["binding.code.succeeded", "page_closed"]],
  "a dismissed page still ends the code request it started");

codeLines.length = 0;
const changed = mountHandlers(handlers, "PhoneBindingPage", {
  bindings: [],
  onSendCode: () => new Promise<void>((resolve) => { finishSend = resolve; }),
  onBind: () => {},
}, "changePhone, sendCode, verificationPhone", codeDiagnostics);
changed.render().changePhone(basePhone);
const changedSend = changed.render().sendCode();
changed.render().changePhone("13900000000");
finishSend();
await changedSend;
assert.equal(changed.render().verificationPhone, "", "a changed phone cannot accept the earlier SMS result");
assert.deepEqual(codeLines.map(([event, details]) => [event, details.cancelReason]),
  [["binding.code.started", undefined], ["binding.code.succeeded", "user"]],
  "a phone changed during the request still ends the request it started");
changed.unmount();

const managerBindings: Array<{ finish: () => void }> = [];
const managerHandlers = managerSource.slice(
  managerSource.indexOf("export function PhoneManagerPage("),
  managerSource.indexOf("  return (\n    <List"),
);
const manager = mountHandlers(managerHandlers, "PhoneManagerPage", {
  bindings,
  stateRevision: 1,
  busy: false,
  onBind: () => new Promise<void>((finish) => { managerBindings.push({ finish }); }),
}, "add, openSamsung, changeBindingPresentation, bind, bindingDestination, notice, samsungState", {
  EXPRESS_TOAST_COPY: { phoneBound: "bound" },
  SAVE_FAILED_TOAST: "保存失败，请稍后重试",
  readStationIdentitySettings: () => ({ cainiao: true, pinduoduo: true }),
  onStationIdentitySettingsChanged: () => () => {},
  setStationIdentityEnabled: (_platform: string, enabled: boolean) => ({ cainiao: enabled, pinduoduo: true }),
});
assert.equal(manager.render().samsungState, "offline");
manager.render().add();
assert.equal(manager.render().bindingDestination, "phone");
const previousBind = manager.render().bind(basePhone, "123456", "previous-flow", false);
manager.render().changeBindingPresentation(false);
manager.render().openSamsung();
managerBindings[0].finish();
await previousBind;
assert.equal(manager.render().bindingDestination, "samsung", "a previous binding cannot close the Samsung page");
assert.equal(manager.render().notice, "", "a previous binding cannot show success on the new page");
manager.render().changeBindingPresentation(false);
manager.render().add();
const currentBind = manager.render().bind(basePhone, "123456", "current-flow", false);
managerBindings[1].finish();
await currentBind;
assert.equal(manager.render().bindingDestination, undefined, "the current form closes after successful binding");
assert.equal(manager.render().notice, "bound");
manager.unmount();

const samsungPageHandlers = samsungSource.slice(samsungSource.indexOf("export function SamsungAssistantPage("),
  samsungSource.indexOf("  return (\n    <List"));
let finishVerification!: () => void;
const samsungPage = mountHandlers(samsungPageHandlers, "SamsungAssistantPage", {
  onBind: () => new Promise<void>((finish) => { finishVerification = finish; }),
}, "selectPhone, verifyPhone, selectedPhone, notice");
samsungPage.render().selectPhone(basePhone);
const oldVerification = samsungPage.render().verifyPhone(basePhone, "12345678", "old-flow", true);
samsungPage.render().selectPhone(bindings[1].phone);
finishVerification();
await oldVerification;
assert.equal(samsungPage.render().selectedPhone, bindings[1].phone);
assert.equal(samsungPage.render().notice, "");
const currentVerification = samsungPage.render().verifyPhone(bindings[1].phone, "12345678", "current-flow", true);
finishVerification();
await currentVerification;
assert.equal(samsungPage.render().selectedPhone, "");
assert.equal(samsungPage.render().notice, "验证成功");
samsungPage.unmount();

for (const [pending, unresolved, expected] of [
  [0, 0, ""],
  [1, 0, "原验证身份可用后将自动重试"],
  [2, 1, "无法自动重试"],
] as const) {
  const pendingManager = mountHandlers(managerHandlers, "PhoneManagerPage", {
    bindings: [], stateRevision: 1, busy: false,
    pendingEnhancementUnsubscribeCount: pending,
    unresolvedEnhancementUnsubscribeCount: unresolved,
  }, "unsubscribeNotice");
  const notice = pendingManager.render().unsubscribeNotice;
  if (pending) assert.ok(notice.includes(expected));
  else assert.equal(notice, "", "acknowledged obligations have no pending notice");
  pendingManager.unmount();
}

const settingsCalls: any[][] = [];
const settingsBindings = { bindings };
const settingsScope = {
  SCRIPT_BINDING_SOURCE: "interface5",
  props: { state: settingsBindings, onStateChange: () => {} },
  diagnosticState: () => ({}),
  diagnosticErrorDetails: () => ({}),
  writeDiagnostic: () => {},
  bindPhone: async (...args: any[]) => { settingsCalls.push(args); return settingsBindings; },
  refreshAllShipments: async () => ({ state: settingsBindings }),
  loadState: () => settingsBindings,
  requireEnhancementBinding: (_bindings: unknown, phone: string) => { settingsCalls.push(["require", phone]); },
  enhancementOperation: async (...args: any[]) => { settingsCalls.push(args); },
  sendAccountCode: async (...args: any[]) => { settingsCalls.push(args); },
  setManagerNotice: () => { assert.fail("binding success belongs to the current manager generation"); },
};
const settingsBindText = settingsSource.slice(
  settingsSource.indexOf("async function bindCurrentPhone("),
  settingsSource.indexOf("  const boundPhoneCount"),
);
const settingsBind = runInNewContext(
  `${stripTypeScriptTypes(settingsBindText)}\nbindCurrentPhone`, settingsScope,
);
await settingsBind(basePhone, "12345678", "synthetic-enhanced", true);
assert.equal(settingsCalls[0][4], true, "Settings must forward enhancement to the binding service");
await settingsBind(basePhone, "123456", "synthetic-basic");
assert.equal(settingsCalls[1][4], false, "ordinary binding keeps its basic mode");
const settingsSendText = settingsSource.match(/onSendCode=\{(\(phone, _flowId, enhanced\) => \{[\s\S]*?\n              \})\}/)?.[1];
assert.ok(settingsSendText, "Settings must accept the binding page's selected mode");
const settingsSend = runInNewContext(`(${settingsSendText})`, settingsScope);
await settingsSend(basePhone, "synthetic-flow", true);
assert.equal(settingsCalls[2][0], "require");
assert.equal(settingsCalls[3][0], "code");
await settingsSend(basePhone, "synthetic-flow", false);
assert.equal(settingsCalls[4][0], "interface5");

const appearStart = detailSource.indexOf("    if (props.refreshOnAppear) {");
const appearEnd = detailSource.indexOf("    return () => {", appearStart);
assert.ok(appearStart >= 0 && appearEnd > appearStart);
const entryFieldsStart = detailSource.indexOf("  async function finishDetailOpening(");
const entryFieldsEnd = detailSource.indexOf("  async function copyWaybill()", entryFieldsStart);
assert.ok(entryFieldsStart >= 0 && entryFieldsEnd > entryFieldsStart);
const entryFields = stripTypeScriptTypes(detailSource.slice(entryFieldsStart, entryFieldsEnd));
for (const [identity, refreshOnAppear, expectedCalls] of [
  [{ accountOrder: true, sourceProvider: "jingdong" }, false, 0],
  [{ accountOrder: true, sourceProvider: "jingdong", enhancedMode: true }, false, 1],
  [{ accountOrder: true, sourceProvider: "jingdong", productImageURL: "https://img.jd.com/known.jpg" }, false, 0],
  [{ accountOrder: true, sourceProvider: "CaiNiao" }, false, 0],
  [{ manuallyAdded: true }, false, 0],
  [{ accountOrder: true, sourceProvider: "jingdong" }, "detail_open", 1],
] as const) {
  let refreshes = 0;
  const shipment = { identity: { bindingSource: "interface5", sourceId: "synthetic-order",
    phone: "13800001234", ...identity }, timeline: { tracks: [] } };
  await runInNewContext(`${detailSource.slice(appearStart, appearEnd)}\n${entryFields}\nfinishDetailOpening(signal)`, {
    props: { shipment, refreshOnAppear, persistedShipment: false }, shipment, syncedInternational: false,
    signal: new AbortController().signal,
    refreshGenerationRef: { current: 1 },
    refreshInFlightRef: { current: null },
    pullInFlightRef: { current: null },
    refreshCloudMetadata: async () => {},
    imageScope: "synthetic-order",
    setImageDownloadScope: () => {},
    refreshProductImage: (current: any) => {
      if (shouldRequestDetailProductImage(current, [{ source: "interface5", phone: "13800001234",
        boundAtMs: 1, enhancedMode: "enhancedMode" in identity && identity.enhancedMode === true }])) refreshes++;
    },
    loadState: () => ({ bindings: [{ source: "interface5", phone: "13800001234",
      enhancedMode: "enhancedMode" in identity && identity.enhancedMode === true }] }),
    refresh: () => { refreshes++; },
    setLoadingManualDetail: () => {},
  });
  assert.equal(refreshes, expectedCalls,
    "a frozen JD detail can request a missing image without enabling other detail refreshes");
}

const imageRequests: Array<{ url: string; signal: AbortSignal; finish: (image: any) => void }> = [];
const imageProps = { imageURL: "", cacheKey: "", courierCode: "JD", companyName: "京东快递", size: 72,
  get shipment() { return { identity: { id: this.cacheKey, createdAtMs: 1 } }; } };
// The component's module-level owner index is evaluated with it; only its imports are left out.
const thumbnail = mountHandlers(thumbnailSource.slice(0, thumbnailSource.indexOf("export function ProductThumbnail("))
  .replace(/^import[\s\S]*?;\n/gm, "") + thumbnailSource.slice(
  thumbnailSource.indexOf("export function ProductThumbnail("),
  thumbnailSource.indexOf("  const signPhoto ="),
), "ProductThumbnail", imageProps, "image", {
  cachedProductImage: () => null,
  initialProductImage: () => null,
  productImageCacheKey: (identity: any) => identity.id,
  shipmentLifecycleKey, cainiaoProductImageURL, isStoredShipmentRetained: () => true,
  sharedData: () => ({ stateRef: imageProps.cacheKey }),
  withSharedFileTransaction: (fn: () => unknown) => fn(),
  readAppStateSnapshot: () => ({ state: { shipments: [imageProps.shipment] } }),
  loadProductImage: (url: string, signal: AbortSignal) => new Promise((finish) => {
    imageRequests.push({ url, signal, finish });
  }),
});
assert.equal(thumbnail.render().image, null);
assert.equal(imageRequests.length, 0);
imageProps.imageURL = "https://img10.360buyimg.com/synthetic-first.png";
imageProps.cacheKey = "synthetic-order-one";
assert.equal(thumbnail.render().image, null);
imageRequests[0].finish({ syntheticImage: 1 });
await Promise.resolve();
assert.equal(thumbnail.render().image.syntheticImage, 1);
imageProps.imageURL = "https://img10.360buyimg.com/synthetic-next.png";
assert.equal(thumbnail.render().image.syntheticImage, 1, "a changed address keeps this record's successful image");
assert.equal(imageRequests[0].signal.aborted, true);
imageRequests[1].finish(null);
await Promise.resolve();
assert.equal(thumbnail.render().image.syntheticImage, 1, "an optional refresh failure keeps this record's successful image");
imageProps.cacheKey = "synthetic-order-two";
assert.equal(thumbnail.render().image, null, "a different record immediately hides the previous product image");
imageRequests[2].finish(null);
await Promise.resolve();
assert.equal(thumbnail.render().image, null, "a record without a successful image keeps the carrier icon");
imageProps.imageURL = "https://img10.360buyimg.com/synthetic-last.png";
thumbnail.render();
thumbnail.unmount();
assert.equal(imageRequests[3].signal.aborted, true);
imageRequests[3].finish({ syntheticImage: 3 });
await Promise.resolve();
assert.equal(thumbnail.render().image, null, "a dismissed detail ignores a late product image");

assert.match(bindingSource, /prompt="请输入验证码"/);
assert.match(managerSource, /<PhoneBindingPage\s+bindings=\{props\.bindings\}/);
assert.match(managerSource, /const ACCOUNT_ICON_SIZE = 32;/, "account rows use 32 pt icon tiles");
assert.match(managerSource, /const XIAOMI_BRAND_ORANGE = "#FF6900";/);
assert.match(managerSource, /<SettingsRowIcon systemName="phone.fill" backgroundColor=\{XIAOMI_BRAND_ORANGE\} size=\{ACCOUNT_ICON_SIZE\}/);
assert.match(samsungSource, /const SAMSUNG_PHONE_TILE_BLUE = "#1576BB";/);
assert.match(samsungSource, /<SettingsRowIcon systemName="phone.fill" backgroundColor=\{SAMSUNG_PHONE_TILE_BLUE\}/);
assert.match(managerSource, /<PlatformIcon platform=\{platform\} size=\{ACCOUNT_ICON_SIZE\}/);
assert.doesNotMatch(bindingSource, /<Toggle|initialEnhanced/);
assert.match(managerSource, /更多数据源[\s\S]*platform="samsung"[\s\S]*title="三星生活助手"/);
assert.doesNotMatch(managerSource, /disabled=\{\s*busy \|\|\s*visibleBindings\.length/);
assert.match(detailSource, /<ProductThumbnail[\s\S]*?size=\{72\}[\s\S]*?imageURL=\{shipment\.identity\.productImageURL\}/);
assert.match(detailSource, /requestProductImage: false/);
assert.match(detailSource, /trigger: "product_image", requestProductImage: true, signal: controller\.signal/);
assert.match(thumbnailSource, /clipShape=\{iconTileShape\(props\.size\)\}/);
assert.doesNotMatch(thumbnailSource, /imageUrl=|UIImage\.fromURL/);

class SyntheticUnbindUnavailable extends Error {}
class SyntheticIdentityMissing extends Error {
  constructor() { super("synthetic identity requires verification"); }
}
const enhancedBinding = { ...bindings[0], enhancedMode: true, enhancedAtMs: 2,
  enhancedIdentityFingerprint: "synthetic-original-identity" };
for (const acceptLocalRemoval of [false, true]) {
  const confirmations = [true, acceptLocalRemoval];
  const removeCalls: boolean[] = [];
  let localMessage: string | undefined;
  let identityReads = 0;
  const removal = mountHandlers(managerHandlers, "PhoneManagerPage", {
    bindings: [enhancedBinding], stateRevision: 1, busy: false,
    onRemove: async (_binding: unknown, localOnly?: boolean) => {
      removeCalls.push(Boolean(localOnly));
      if (!localOnly) throw new SyntheticUnbindUnavailable("synthetic upstream unavailable");
    },
  }, "remove, notice, enhancementNotice, samsungState, setVisible", {
    EXPRESS_TOAST_COPY: { phoneUnbound: "unbound", unbindFailed: "failed" },
    EnhancementUnbindUnavailable: SyntheticUnbindUnavailable,
    EnhancementIdentityMissing: SyntheticIdentityMissing,
    existingEnhancementIdentity: () => { identityReads++; return null; },
    Dialog: { confirm: async (options: any) => {
      assert.ok(confirmations.length);
      if (confirmations.length === 1) {
        assert.equal(options.confirmLabel, "仍要解除本机绑定");
        localMessage = options.message;
      }
      return confirmations.shift();
    } },
  });
  const hidden = removal.render();
  assert.equal(identityReads, 0, "hidden account management does not read the enhancement identity");
  hidden.setVisible(true);
  removal.render();
  assert.equal(removal.render().enhancementNotice, "synthetic identity requires verification",
    "an enhanced binding without its original identity visibly requires re-verification");
  assert.equal(removal.render().samsungState, "expired");
  await removal.render().remove(enhancedBinding);
  assert.equal(localMessage, "本机解绑后将停止同步，远端订阅可能仍保留。将记录退订状态，原验证身份恢复后将自动重试。",
    "local-only removal must qualify automatic retry on the original verification identity");
  assert.deepEqual(removeCalls, acceptLocalRemoval ? [false, true] : [false],
    "local removal requires the second explicit confirmation after remote failure");
  assert.equal(removal.render().notice, acceptLocalRemoval ? "unbound" : "failed");
}

for (const choice of [null, 0, 1] as const) {
  const legacyBinding = { ...enhancedBinding, enhancedIdentityFingerprint: undefined };
  const removeCalls: boolean[] = [];
  let localMessage: string | undefined;
  let recoveryChoices = 0;
  const legacy = mountHandlers(managerHandlers, "PhoneManagerPage", {
    bindings: [legacyBinding], stateRevision: 1, busy: false,
    onRemove: async (_binding: unknown, localOnly?: boolean) => {
      removeCalls.push(Boolean(localOnly));
      if (!localOnly) throw new SyntheticUnbindUnavailable("original subscription identity is unknown");
    },
  }, "remove, add, bindingDestination, bindingTarget, notice", {
    EXPRESS_TOAST_COPY: { phoneUnbound: "unbound", unbindFailed: "failed" },
    EnhancementUnbindUnavailable: SyntheticUnbindUnavailable,
    existingEnhancementIdentity: () => ({ syntheticIdentity: true }),
    Dialog: {
      confirm: async (options: any) => {
        if (options.title === "远端解绑未完成") {
          assert.equal(choice, 1, "only an explicit local-only choice may reach removal confirmation");
          localMessage = options.message;
        }
        return true;
      },
      actionSheet: async (options: any) => {
        recoveryChoices++;
        assert.deepEqual(Array.from(options.actions, (action: any) => action.label),
          ["重新验证", "仅解除本机绑定"]);
        return choice;
      },
    },
  });
  await legacy.render().remove(legacyBinding);
  assert.equal(localMessage, choice === 1 ? "本机解绑后将停止同步，远端订阅可能仍保留。将记录退订状态，但无法自动重试。" : undefined,
    "local-only removal must not promise a retry without the original identity evidence");
  assert.equal(recoveryChoices, 1, "legacy removal must offer re-verification before local-only confirmation");
  assert.deepEqual(removeCalls, choice === 1 ? [false, true] : [false]);
  assert.equal(legacy.render().bindingDestination, choice === 0 ? "phone" : undefined);
  assert.equal(legacy.render().bindingTarget?.phone, choice === 0 ? basePhone : undefined);
  assert.equal(legacy.render().notice, choice === 1 ? "unbound" : "");
  if (choice === 0) {
    legacy.render().add();
    assert.equal(legacy.render().bindingTarget, undefined, "ordinary add must clear the recovery target");
  }
  legacy.unmount();
}

const prefilledRequests: any[][] = [];
const prefilled = mountHandlers(handlers, "PhoneBindingPage", {
  bindings, initialPhone: basePhone, purpose: "samsung",
  onSendCode: async (...args: any[]) => { prefilledRequests.push(args); },
  onBind: async () => {},
}, "phone, enhanced, sendCode");
assert.equal(prefilled.render().phone, basePhone);
assert.equal(prefilled.render().enhanced, true);
await prefilled.render().sendCode();
assert.equal(prefilledRequests[0][0], basePhone);
assert.equal(prefilledRequests[0][2], true, "the prefilled form must use the existing enhancement verification path");
prefilled.unmount();
assert.match(managerSource, /initialPhone=\{bindingTarget\?\.phone\}/);
assert.match(managerSource, /purpose=\{bindingTarget \? "samsung" : undefined\}/);

const identityAvailable = mountHandlers(managerHandlers, "PhoneManagerPage", {
  bindings: [enhancedBinding], stateRevision: 1, busy: false,
}, "enhancementNotice, samsungState", {
  EnhancementIdentityMissing: SyntheticIdentityMissing,
  existingEnhancementIdentity: () => ({ syntheticIdentity: true }),
});
identityAvailable.render();
assert.equal(identityAvailable.render().enhancementNotice, "", "a valid original identity does not show a recovery warning");
assert.equal(identityAvailable.render().samsungState, "active");
assert.match(managerSource, /远端退订尚未确认，记录已保留/);

console.log("enhanced mode UI handler tests passed");

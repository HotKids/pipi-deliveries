import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const settings = readFileSync(join(projectRoot, "pages/SettingsPage.tsx"), "utf8");
const settingsRowIcon = readFileSync(join(projectRoot, "components/SettingsRowIcon.tsx"), "utf8");
const manifest = JSON.parse(
  readFileSync(join(projectRoot, "script.json"), "utf8"),
) as Record<string, unknown>;
const manager = readFileSync(
  join(projectRoot, "pages/PhoneManagerPage.tsx"),
  "utf8",
);
const privacy = readFileSync(join(projectRoot, "pages/PrivacyPage.tsx"), "utf8");

for (const expected of [
  "<Text>同步</Text>",
  "<Text>管理账号</Text>",
  "<Text>通知</Text>",
  "<Text>授权</Text>",
  "<Text>支持</Text>",
  "<Text>隐私政策</Text>",
  "<Text>关于</Text>",
  "<Text>派派助手</Text>",
  '<Text foregroundStyle="label">项目地址</Text>',
  "https://github.com/HotKids/pipi-deliveries",
  'title="Access Key"',
  '"请输入 Access Key"',
  '"Access Key 已保存"',
  '"Access Key 已失效"',
  '"未授权"',
  '"已授权"',
  '"已失效"',
  '"待验证"',
  '"不可用"',
  "Access Key 用于激活脚本使用权限，并授权同步快递信息。请妥善保管，勿与他人分享。",
]) {
  assert.ok(settings.includes(expected), `missing settings copy: ${expected}`);
}
for (const retiredTokenCopy of [
  'title="Token"',
  "粘贴 16 位 Token",
  "粘贴新 Token 以更新",
  "粘贴 16 位 Access Key",
  "粘贴新 Access Key 以更新",
  "Token 仅用于验证脚本访问资格",
]) {
  assert.equal(
    settings.includes(retiredTokenCopy),
    false,
    `found retired Token copy: ${retiredTokenCopy}`,
  );
}
assert.ok(
  settings.includes('credentialStatus === "unavailable"'),
  "server-rejected credentials must map to the unavailable settings state",
);
assert.equal(settings.includes("已开启 ${enabledNotificationCount} 项"), false);
assert.equal(settings.includes('title="已授权"'), false);
assert.equal(settings.includes('tint="systemGreen"'), false);
assert.equal(settings.includes("绑定手机号后，将自动同步关联的快递信息。"), false);
for (const symbol of [
  "phone",
  "bell",
  "key",
  "doc.text.magnifyingglass",
  "hand.raised",
  "square.on.square",
  "rectangle.inset.filled.badge.record",
  "link",
]) {
  assert.ok(
    settings.includes(`<SettingsRowIcon systemName="${symbol}" backgroundColor=`),
    `missing unified settings icon: ${symbol}`,
  );
}
assert.match(settingsRowIcon, /background=\{\{ style: backgroundColor, shape: iconTileShape\(size\) \}\}/);
assert.match(settingsRowIcon, /foregroundStyle="white"/);
const appIconStart = settings.indexOf("function SettingsAppIcon() {");
const appIconEnd = settings.indexOf(
  "export function SettingsPage",
  appIconStart,
);
assert.ok(appIconStart >= 0 && appIconEnd > appIconStart);
const appIcon = settings.slice(appIconStart, appIconEnd);
assert.ok(appIcon.includes('<SettingsRowIcon systemName="cat" backgroundColor='));
assert.equal(appIcon.includes("cat.fill"), false);
assert.equal(appIcon.includes("script-icon.png"), false);
assert.equal(manifest.icon, "cat.fill");
assert.equal(manifest.color, "rgba(184, 114, 171, 1)");
assert.equal(Object.hasOwn(manifest, "iconImage"), false);
assert.ok(settings.includes("<SettingsAppIcon />"));
assert.equal(
  settings.includes('<SettingsRowIcon systemName="shippingbox"'),
  false,
);

const supportStart = settings.indexOf('<Section header={<Text>支持</Text>}>');
const moreStart = settings.indexOf('<Section header={<Text>更多</Text>}>');
const authorizationStart = settings.indexOf('header={<Text>授权</Text>}');
const aboutStart = settings.indexOf('<Section header={<Text>关于</Text>}>');
assert.ok(moreStart >= 0 && moreStart < supportStart &&
  supportStart < authorizationStart && authorizationStart < aboutStart);
const supportSection = settings.slice(supportStart, authorizationStart);
for (const diagnosticContract of [
  'action={() => setDestination("diagnostics")}',
  "{diagnosticCount ? (",
  "{diagnosticCount}",
]) {
  assert.ok(
    supportSection.includes(diagnosticContract),
    `missing diagnostic navigation contract: ${diagnosticContract}`,
  );
}
assert.match(settings, /destination === "diagnostics" \? \(\s*<DiagnosticLogPage\b/);

const projectLinkStart = settings.indexOf("<Link url={PROJECT_URL}>");
const projectLinkEnd = settings.indexOf("</Link>", projectLinkStart);
assert.ok(projectLinkStart >= 0 && projectLinkEnd > projectLinkStart);
const projectLink = settings.slice(projectLinkStart, projectLinkEnd);
for (const linkContract of [
  '<Text foregroundStyle="label">项目地址</Text>',
  '<Text foregroundStyle="secondaryLabel">GitHub</Text>',
  '<SettingsAccessoryIcon systemName="arrow.up.right" />',
]) {
  assert.ok(
    projectLink.includes(linkContract),
    `missing project link contract: ${linkContract}`,
  );
}
for (const oldSymbol of [
  "phone.fill",
  "bell.badge.fill",
  "key.fill",
  "hand.raised.fill",
  "shippingbox.fill",
]) {
  assert.equal(
    settings.includes(`systemName="${oldSymbol}"`),
    false,
    `found mixed filled settings icon: ${oldSymbol}`,
  );
}

assert.ok(manager.includes('navigationTitle="管理账号"'));
assert.ok(
  manager.includes(
    "绑定手机号后，自动同步关联的快递信息。最多可绑定 {EXPRESS_POLICY.sources.maxBindingsPerSource} 个手机号。",
  ),
);
assert.ok(manager.includes(
  "登录后可获取已绑定手机号关联的快递信息，包括运单号、取件码、商品名称、商品图片和预计送达时间等。菜鸟和拼多多支持查看驿站身份码。拼多多支持同步在途快递，丰巢支持一键开柜。",
));

assert.ok(privacy.includes('navigationTitle="隐私政策"'));
assert.doesNotMatch(privacy, /Worker 按当前设计不持久化保存业务数据/);
assert.match(privacy, /临时中转[\s\S]*保存在本机[\s\S]*使用账号跨端同步时，云端还会加密保存同步的业务记录及其变更/);
assert.match(privacy, /本地识别在设备上处理截图。使用在线识别时，截图会从本机直接发送至您配置的模型服务/);
assert.match(privacy, /获取身份码或在您确认后开柜。/);
const privacyHeadings = ["隐私声明", "免责声明", "传播限制", "诊断日志"];
let previousHeadingIndex = -1;
for (const heading of privacyHeadings) {
  const headingIndex = privacy.indexOf(`<Text>${heading}</Text>`);
  assert.ok(headingIndex >= 0, `missing privacy heading: ${heading}`);
  assert.ok(
    headingIndex > previousHeadingIndex,
    `privacy heading is out of order: ${heading}`,
  );
  previousHeadingIndex = headingIndex;
}

// The saved key's legacy activation warning and the current gateway rejection are separate results.
const gateway = readFileSync(join(projectRoot, "services/gateway.ts"), "utf8");
assert.ok(gateway.includes('ACCESS_KEY_INVALID_MESSAGE = "Access Key 无效或已失效"'));
assert.ok(gateway.includes('ACCESS_KEY_ACTIVATED_ELSEWHERE_MESSAGE = "Access Key 已使用"'));
const refreshStart = settings.indexOf("function refreshAuthorization()");
const refreshEnd = settings.indexOf("function saveToken()", refreshStart);
assert.ok(refreshStart >= 0 && refreshEnd > refreshStart);
const refreshSource = settings.slice(refreshStart, refreshEnd);
assert.match(refreshSource, /gatewayAccessKeyState\(\)/,
  "Settings must consult the gateway's answer for the saved key");
assert.match(settings, /subscribeGatewayAccessKeyVerification\(\(\) => scheduleOverview\(\["authorization"\]\)\)/);
assert.match(settings, /checkAuthorization\.current = false;\s*void checkSavedAccessKey\(\)\.catch/);
assert.match(settings, /if \(verification === "accepted"\) return "authorized";\s*if \(verification === "rejected"\) return "rejected";\s*return "saved";/);
assert.ok(
  /\(next === "saved" \|\| next === "authorized"\) && savedKeyActivatedElsewhere\(\)\s*\?\s*ACCESS_KEY_ACTIVATED_ELSEWHERE_MESSAGE/
    .test(refreshSource),
  "the saved key's activated-elsewhere answer must reach the authorization notice",
);
const saveStart = settings.indexOf("function saveToken()");
const saveEnd = settings.indexOf("async function removeToken()", saveStart);
const saveSource = settings.slice(saveStart, saveEnd);
assert.doesNotMatch(saveSource, /postGateway|checkSavedAccessKey/, "saving remains a local operation");

console.log("settings and privacy copy contract tests passed");

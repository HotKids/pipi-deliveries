import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const home = readFileSync(new URL("../pages/HomePage.tsx", import.meta.url), "utf8");
const app = readFileSync(new URL("../index.tsx", import.meta.url), "utf8");
const settings = readFileSync(new URL("../pages/SettingsPage.tsx", import.meta.url), "utf8");
const row = readFileSync(new URL("../components/DeliveryNoticeRow.tsx", import.meta.url), "utf8");
const bannerStart = home.indexOf("const shownAccessKeyNotice =");
assert.ok(bannerStart > 0);
const banner = home.slice(bannerStart, home.indexOf("\n  return (", bannerStart));

// The notices share one row; the 401 notice keeps its copy, the unreadable-key notices are new (2026-11-21).
assert.match(home, /rejected: "Access Key 已失效，请在 Bot 发送 \/key 重新获取。",/);
assert.match(home, /missing: "Access Key 未设置，请重新填写。",/);
assert.match(home, /conflict: "检测到本地授权记录不一致，请重新保存 Access Key。",/,
  "the conflict notice repeats the Settings authorization notice");
assert.match(banner, /\{ACCESS_KEY_NOTICE_COPY\[shownAccessKeyNotice\]\}/);
assert.match(home, /useState\(accessKeyReminder\)/);
assert.match(home, /return subscribeAccessKeyReminder\(setAccessKeyNoticeKind\)/);
assert.match(home, /\[dismissedAccessKeyNotice, setDismissedAccessKeyNotice\] = useState<AccessKeyReminder \| null>\(null\)/);
assert.match(banner, /accessKeyNoticeKind && accessKeyNoticeKind !== dismissedAccessKeyNotice/,
  "closing hides the notice that was shown, and a different notice still appears");
assert.match(banner, /onDismiss=\{\(\) => setDismissedAccessKeyNotice\(shownAccessKeyNotice\)\}/);

// Every notice opens Settings, where the key is entered; the 401 notice keeps its text (owner decision 2026-11-21:
// 「已失效」提醒也能点进设置（推荐）).
assert.match(banner, /<DeliveryNoticeRow message=\{ACCESS_KEY_NOTICE_COPY\[shownAccessKeyNotice\]\} onOpen=\{props\.onOpenSettings\}/);
assert.doesNotMatch(banner, /!== "rejected"/, "the rejected notice is tappable too");
assert.match(row, /\{props\.onOpen \? <Button buttonStyle="plain" action=\{props\.onOpen\}>\{text\}<\/Button> : text\}/);
assert.match(row, /frame=\{\{ maxWidth: "infinity", minHeight: 44, alignment: "leading" \}\}\s*contentShape="rect"/,
  "the text keeps a 44-point target inside the existing row height");
assert.match(home, /onOpenSettings\?: \(\) => void;/);
assert.match(app, /<HomePage[\s\S]*?onOpenSettings=\{\(\) => \{\s*setSettingsRootRequest\(value => value \+ 1\);\s*selection\.setValue\("settings"\);\s*\}\}/,
  "the app opens its Settings tab and asks it for its root");
// Settings keeps its own sub-page state, so a notice brings it back to the root where the Access Key field is (N2).
assert.match(app, /const \[settingsRootRequest, setSettingsRootRequest\] = useState\(0\);/);
assert.match(app, /<SettingsPage [^>]*rootRequest=\{settingsRootRequest\}/);
assert.match(settings, /rootRequest\?: number;/);
assert.match(settings, /useEffect\(\(\) => \{\s*if \(props\.rootRequest\) setDestination\(""\);\s*\}, \[props\.rootRequest\]\);/,
  "each request closes the open sub-page (recognition, diagnostics, phones and the rest)");
assert.match(app, /<Tab key="settings" title="设置" systemImage="gearshape\.fill" value="settings">/);

assert.match(row, /background="secondarySystemBackground"/);
assert.doesNotMatch(banner, /expiredLogin/, "an Access Key notice keeps its flat surface");
assert.match(home, /<DeliveryNoticeRow key=\{target\.platform\} expiredLogin\b/);
assert.match(row, /props\.expiredLogin \? \([\s\S]*?<RoundedRectangle[^>]*fill="secondarySystemGroupedBackground"/);
assert.match(row, /shadow=\{dark \? undefined : \{ color: "rgba\(0,0,0,0\.085\)", radius: 9, y: 3 \}\}/);
assert.match(row, /stroke=\{dark \? \{ shapeStyle: "rgba\(255,255,255,0\.085\)", strokeStyle: \{ lineWidth: 0\.7 \} \} : undefined\}/);
assert.match(row, /systemName="xmark"\s*font=\{16\}\s*foregroundStyle="secondaryLabel"/);
assert.match(row, /frame=\{\{ width: 44, height: 44 \}\}/);
assert.match(row, /cornerRadius: 20/);
assert.equal((row.match(/foregroundStyle="secondaryLabel"/g) ?? []).length, 2);
assert.doesNotMatch(banner, /Storage|Keychain|fetch|postGateway|refreshAllShipments|saveGatewayToken/,
  "dismissing the common Home banner adds neither a persistent setting nor network work");
assert.match(row, /<Section listSectionMargins=\{0\} listSectionSpacing=\{16\} listSectionSeparator="hidden">/);
assert.match(home, /const shipmentListSection = useMemo\(\(\) => \(shipments\.length \? \(/);
assert.match(home, /\{accessKeyNotice\}\s*\{shipmentListSection\}/, "notices stay ahead of the shipment rows");
assert.match(row, /listRowInsets=\{\{ top: 0, bottom: 0, leading: ROOT_PAGE_MARGIN, trailing: ROOT_PAGE_MARGIN \}\}/,
  "the notice and the filter use the same left and right inset");
assert.match(row, /accessibilityLabel="关闭提示" role="close" buttonStyle="plain" action=\{props\.onDismiss\}/);
assert.doesNotMatch(row, /contextMenu|onLongPress/);
assert.match(home, /props\.expiredLogins\?\.map\(target => \(\s*<DeliveryNoticeRow[\s\S]*?onOpen=\{\(\) => props\.onOpenExpiredLogin\?\.\(target\)\}[\s\S]*?onDismiss=\{\(\) => props\.onDismissExpiredLogin\?\.\(target\)\}/);
const deliveryTab = app.slice(app.indexOf('<Tab key="deliveries"'), app.indexOf('<Tab key="settings"'));
assert.match(deliveryTab, /expiredLogins=\{expiredLogins\}/);
assert.doesNotMatch(app.replace(deliveryTab, ""), /expiredLogins=\{expiredLogins\}|<DeliveryNoticeRow/);
console.log("Home Access Key notice copy, placement, dismissal, Settings entry and semantic theme checks passed");

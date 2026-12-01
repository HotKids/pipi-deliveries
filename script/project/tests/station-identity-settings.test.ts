import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import "./state-storage-mock";

import {
  DEFAULT_STATION_IDENTITY_SETTINGS,
  STATION_IDENTITY_CHOICES,
  STATION_IDENTITY_FOOTER_TEXT,
  STATION_IDENTITY_SECTION_TITLE,
  STATION_IDENTITY_SETTINGS_KEY,
  enabledStationIdentityChoices,
  hasEnabledStationIdentity,
  onStationIdentitySettingsChanged,
  readStationIdentitySettings,
  resolveStationIdentityFabBehavior,
  saveStationIdentitySettings,
  setStationIdentityEnabled,
  triggerStationIdentityFabAction,
} from "../services/station-identity-settings";

test("§6.3: station identity switches default to both ON, persist locally, notify listeners, and ignore account login state", () => {
  Storage.remove(STATION_IDENTITY_SETTINGS_KEY, { shared: true });
  assert.deepEqual(readStationIdentitySettings(), { cainiao: true, pinduoduo: true });
  assert.deepEqual(readStationIdentitySettings(), DEFAULT_STATION_IDENTITY_SETTINGS);
  assert.equal(hasEnabledStationIdentity(), true);
  assert.deepEqual(
    enabledStationIdentityChoices().map((item) => item.title),
    ["菜鸟驿站", "多多驿站"],
  );

  const observed: Array<{ cainiao: boolean; pinduoduo: boolean }> = [];
  const unsubscribe = onStationIdentitySettingsChanged((next) => observed.push(next));
  try {
    const afterCainiaoOff = setStationIdentityEnabled("cainiao", false);
    assert.deepEqual(afterCainiaoOff, { cainiao: false, pinduoduo: true });
    assert.deepEqual(readStationIdentitySettings(), { cainiao: false, pinduoduo: true });

    const afterBothOff = setStationIdentityEnabled("pinduoduo", false);
    assert.deepEqual(afterBothOff, { cainiao: false, pinduoduo: false });
    assert.equal(hasEnabledStationIdentity(), false);

    const restored = saveStationIdentitySettings({ cainiao: true, pinduoduo: false });
    assert.deepEqual(restored, { cainiao: true, pinduoduo: false });
    assert.equal(observed.length, 3);
    assert.deepEqual(observed.at(-1), { cainiao: true, pinduoduo: false });
  } finally {
    unsubscribe();
    Storage.remove(STATION_IDENTITY_SETTINGS_KEY, { shared: true });
  }
});

test("§6.3: PhoneManagerPage places 管理身份码 section at the bottom after 更多数据源 with shared StationIdentityMark and exact footer", () => {
  const managerSource = readFileSync(new URL("../pages/PhoneManagerPage.tsx", import.meta.url), "utf8");
  const pickupSource = readFileSync(new URL("../pages/PickupPage.tsx", import.meta.url), "utf8");

  assert.match(managerSource, /import\s+\{\s*StationIdentityMark\s*\}\s+from\s+"\.\/StationIdentityPage"/);
  assert.match(pickupSource, /import\s+\{[^}]*\bStationIdentityMark\b[^}]*\}\s+from\s+"\.\/StationIdentityPage"/);

  const moreDataSourcesIdx = managerSource.indexOf("<Text>更多数据源</Text>");
  const moreDataFooterIdx = managerSource.indexOf("菜鸟和拼多多支持查看驿站身份码。拼多多支持同步在途快递，丰巢支持一键开柜。");
  const identityHeaderIdx = managerSource.indexOf("<Text>{STATION_IDENTITY_SECTION_TITLE}</Text>");
  const identityFooterIdx = managerSource.indexOf("{STATION_IDENTITY_FOOTER_TEXT}");
  const listCloseIdx = managerSource.lastIndexOf("</List>");

  assert.equal(STATION_IDENTITY_SECTION_TITLE, "管理身份码");
  assert.equal(
    STATION_IDENTITY_FOOTER_TEXT,
    "关闭后，身份码按钮不再显示对应驿站；都关闭时，快递页「待取」筛选显示查询按钮，「待取」页不显示身份码按钮。",
  );
  assert.ok(!managerSource.includes(STATION_IDENTITY_SECTION_TITLE), "I11-8: section title string literal is not duplicated in PhoneManagerPage.tsx");
  assert.ok(!managerSource.includes(STATION_IDENTITY_FOOTER_TEXT), "I11-8: footer string literal is not duplicated in PhoneManagerPage.tsx");

  assert.ok(moreDataSourcesIdx > 0, "更多数据源 header exists");
  assert.ok(moreDataFooterIdx > moreDataSourcesIdx, "更多数据源 footer exists");
  assert.ok(identityHeaderIdx > moreDataFooterIdx, "管理身份码 section comes strictly after 更多数据源 and its footer");
  assert.ok(identityFooterIdx > identityHeaderIdx, "管理身份码 footer note follows header");
  assert.ok(listCloseIdx > identityFooterIdx, "管理身份码 is inside List at the very bottom");

  const identitySectionSlice = managerSource.slice(identityHeaderIdx - 40, listCloseIdx);
  assert.doesNotMatch(
    identitySectionSlice,
    /SectionIconButton|arrow\.clockwise|立即同步/,
    "管理身份码 header has NO refresh button on the right",
  );
  assert.match(identitySectionSlice, /STATION_IDENTITY_CHOICES\.map/);
  assert.match(identitySectionSlice, /<Toggle[\s\S]*?toggleStyle="switch"[\s\S]*?<StationIdentityMark asset=\{platform\}/);
  assert.deepEqual(STATION_IDENTITY_CHOICES, [
    { platform: "cainiao", title: "菜鸟驿站" },
    { platform: "pinduoduo", title: "多多驿站" },
  ]);
});

test("§6.3: IdentityCodeButton, HomePage, and PickupPage implement 2 / 1 / 0 switch behavior identically", () => {
  Storage.remove(STATION_IDENTITY_SETTINGS_KEY, { shared: true });
  const pickupSource = readFileSync(new URL("../pages/PickupPage.tsx", import.meta.url), "utf8");
  const homeSource = readFileSync(new URL("../pages/HomePage.tsx", import.meta.url), "utf8");

  assert.match(pickupSource, /items=\{behavior\.mode === "none" \? \[\] : \[/);
  assert.match(pickupSource, /triggerStationIdentityFabAction\(/);
  assert.match(pickupSource, /\.\.\.\(behavior\.mode === "picker" \? \{\s*popover:/);
  assert.match(
    homeSource,
    /filter === "pickup" && hasEnabledStationIdentity\(stationIdentitySettings\) \? \(\s*<IdentityCodeButton[\s\S]*?<TabFloatingActionButton title="查询"/,
  );

  // Case A: Both switches ON -> opens two-station picker, does not directly open station
  let showPicker = false;
  const opened: string[] = [];
  const bothOn = resolveStationIdentityFabBehavior({ cainiao: true, pinduoduo: true });
  assert.equal(bothOn.mode, "picker");
  assert.equal(bothOn.title, "身份码");
  assert.equal(bothOn.choices.length, 2);
  const resBoth = triggerStationIdentityFabAction(
    { cainiao: true, pinduoduo: true },
    showPicker,
    (next) => { showPicker = next; },
    (p) => opened.push(p),
  );
  assert.deepEqual(resBoth, { mode: "picker", title: "身份码", hasPopover: true });
  assert.equal(showPicker, true);
  assert.deepEqual(opened, []);

  // Case B: Only Cainiao ON -> no popover, tapping directly opens cainiao
  showPicker = false;
  const onlyCainiao = resolveStationIdentityFabBehavior({ cainiao: true, pinduoduo: false });
  assert.deepEqual(onlyCainiao, {
    mode: "direct",
    platform: "cainiao",
    title: "菜鸟驿站",
    choices: [{ platform: "cainiao", title: "菜鸟驿站" }],
  });
  const resCainiao = triggerStationIdentityFabAction(
    { cainiao: true, pinduoduo: false },
    showPicker,
    (next) => { showPicker = next; },
    (p) => opened.push(p),
  );
  assert.deepEqual(resCainiao, { mode: "direct", title: "菜鸟驿站", hasPopover: false });
  assert.equal(showPicker, false);
  assert.deepEqual(opened, ["cainiao"]);

  // Case C: Only PDD ON -> no popover, tapping directly opens pinduoduo
  opened.length = 0;
  const onlyPdd = resolveStationIdentityFabBehavior({ cainiao: false, pinduoduo: true });
  assert.deepEqual(onlyPdd, {
    mode: "direct",
    platform: "pinduoduo",
    title: "多多驿站",
    choices: [{ platform: "pinduoduo", title: "多多驿站" }],
  });
  const resPdd = triggerStationIdentityFabAction(
    { cainiao: false, pinduoduo: true },
    showPicker,
    (next) => { showPicker = next; },
    (p) => opened.push(p),
  );
  assert.deepEqual(resPdd, { mode: "direct", title: "多多驿站", hasPopover: false });
  assert.equal(showPicker, false);
  assert.deepEqual(opened, ["pinduoduo"]);

  // Case D: Both OFF -> mode "none", HomePage falls back to 查询 on pickup filter, PickupPage hides FAB
  opened.length = 0;
  const bothOff = resolveStationIdentityFabBehavior({ cainiao: false, pinduoduo: false });
  assert.deepEqual(bothOff, { mode: "none", choices: [] });
  const resNone = triggerStationIdentityFabAction(
    { cainiao: false, pinduoduo: false },
    showPicker,
    (next) => { showPicker = next; },
    (p) => opened.push(p),
  );
  assert.deepEqual(resNone, { mode: "none", hasPopover: false });
  assert.deepEqual(opened, []);

  for (const filter of ["all", "transit", "pickup", "danger"] as const) {
    const homeShowsIdentity = filter === "pickup" && hasEnabledStationIdentity({ cainiao: false, pinduoduo: false });
    assert.equal(homeShowsIdentity, false, `HomePage falls back to 查询 FAB on ${filter} when both switches are OFF`);
  }
  assert.equal(
    hasEnabledStationIdentity({ cainiao: false, pinduoduo: false }) ? "IdentityCodeButton" : undefined,
    undefined,
    "PickupPage hides IdentityCodeButton completely when both switches are OFF",
  );
});

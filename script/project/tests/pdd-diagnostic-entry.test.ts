import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const project = fileURLToPath(new URL("../", import.meta.url));
const probes = resolve(project, "../probes");
const source = (path: string) => readFileSync(path, "utf8");
const scratch = execFileSync("python3", [join(project, "tools/package-files.py"), "--temp-root"],
  { encoding: "utf8" }).trim();
mkdirSync(scratch, { recursive: true });

test("the distributable app has ordinary PDD sync and no interactive order inspection entry", () => {
  const files = execFileSync("python3", [join(project, "tools/package-files.py")], { encoding: "utf8" }).trim().split("\n");
  assert.ok(!files.includes("pages/PddOrderSyncPage.tsx"));
  for (const path of files.filter(path => path.endsWith(".tsx"))) {
    assert.doesNotMatch(source(join(project, path)),
      /PddOrderSyncPage|inspectPdd|查看拼多多订单同步过程|查看订单同步过程/, path);
  }
  assert.match(source(join(project, "pages/SettingsPage.tsx")), /refreshPlatformParcels\(props\.onStateChange, "manual", platform/);
  assert.doesNotMatch(source(join(project, "services/platform-parcel-sync.ts")), /PddOrderInspection|inspectPddOrders|onOrderCounts/);
});

test("the independently prepared PDD project reads its own orders without importing them into the delivery app", () => {
  const scripts = mkdtempSync(join(scratch, "pipi-pdd-probe-"));
  try {
    const formal = join(scripts, "Pipi Deliveries");
    mkdirSync(formal);
    writeFileSync(join(formal, "index.tsx"), "existing formal script");
    const prepare = () => execFileSync("python3", [join(probes, "prepare-pdd-diagnostics.py"), scripts]);
    prepare();
    const debug = join(scripts, "Pipi PDD Diagnostics");
    const manifest = JSON.parse(source(join(debug, "script.json")));
    assert.equal(manifest.name, "Pipi PDD Diagnostics");
    assert.notEqual(manifest.localizedNames.zh, JSON.parse(source(join(project, "script.json"))).localizedNames.zh);
    const entry = source(join(debug, manifest.entry));
    assert.match(entry, /platformSession\("pinduoduo"\)/);
    assert.match(entry, /fetchPddOrders\(session,/);
    assert.match(entry, /recentPddDiscovery\(parcel, now\)/);
    assert.doesNotMatch(entry, /refreshPlatformParcels|importPddParcels|presentPlatformLogin/);
    for (const path of ["services/platform-accounts.ts", "services/platform-parcel-data.ts", "services/platform-web-parcels.ts"]) {
      assert.equal(source(join(debug, path)), source(join(project, path)));
    }
    for (const path of ["pages", "normal-app.tsx", "intent.tsx", "widget.tsx"]) assert.ok(!existsSync(join(debug, path)));
    const localManifest = JSON.stringify({ ...manifest, description: "existing local manifest" });
    writeFileSync(join(debug, "script.json"), localManifest);
    prepare();
    assert.equal(source(join(debug, "script.json")), localManifest);
    assert.equal(source(join(formal, "index.tsx")), "existing formal script");
  } finally {
    rmSync(scripts, { recursive: true, force: true });
  }
});

test("diagnostic preparation refuses a Scripting project or its subdirectory as the scripts directory", () => {
  const scripts = mkdtempSync(join(scratch, "pipi-project-selection-"));
  try {
    const formal = join(scripts, "Pipi Deliveries");
    const subdirectory = join(formal, "services");
    mkdirSync(subdirectory, { recursive: true });
    const manifest = source(join(project, "script.json"));
    writeFileSync(join(formal, "script.json"), manifest);
    for (const directory of [formal, subdirectory]) {
      assert.throws(() => execFileSync("python3", [join(probes, "prepare-pdd-diagnostics.py"), directory], {
        stdio: "pipe",
      }), /scripts directory outside a Scripting project/);
      assert.ok(!existsSync(join(directory, "Pipi PDD Diagnostics")));
    }
    assert.equal(source(join(formal, "script.json")), manifest);
  } finally {
    rmSync(scripts, { recursive: true, force: true });
  }
});

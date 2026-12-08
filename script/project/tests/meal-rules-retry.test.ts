import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import { installSharedFileMock } from "./shared-file-mock";
import { recognizeMealText } from "../services/meal/recognize";
import { compileMealRules } from "../services/meal/rules";

// Meal rules after a failed first fetch (owner decision, 2026-11-21: 取餐规则包失败后及时重试). Only an
// accepted rule pack settles a key's rules: a later meal pull asks again, while the carrier table's own
// refresh keeps its 24-hour throttle and concurrent pulls share one request. After a request that brought no
// pack, automatic pulls (launch, foreground return, list pull, a Shortcut) wait 30 seconds; 立即同步 and a key
// change ask at once (N3, 2026-11-21).

const realNow = Date.now;
let clock = realNow();
Date.now = () => clock;
process.on("exit", () => { Date.now = realNow; });

const files = new Map<string, string>();
const memory = new Map<string, unknown>();
const keychain = new Map<string, string>();
Object.assign(globalThis, {
  Storage: {
    get: (key: string) => memory.get(key) ?? null,
    set: (key: string, value: unknown) => { memory.set(key, structuredClone(value)); return true; },
    remove: (key: string) => { memory.delete(key); },
  },
  Path: { join: (...parts: string[]) => parts.join("/").replace(/\/+/g, "/") },
  FileManager: {
    appGroupDocumentsDirectory: "/group",
    existsSync: (path: string) => files.has(path),
    isFileSync: (path: string) => files.has(path),
    readDirectorySync: () => [],
    readAsStringSync: (path: string) => files.get(path) || "",
    createDirectorySync: () => {},
    writeAsStringSync: (path: string, value: string) => files.set(path, value),
    renameSync: (from: string, to: string) => {
      const value = files.get(from);
      if (value == null) throw new Error("missing source");
      files.delete(from);
      files.set(to, value);
    },
    removeSync: (path: string) => files.delete(path),
  },
  Keychain: {
    get: (name: string) => keychain.get(name),
    set: (name: string, value: string) => { keychain.set(name, value); return true; },
    remove: (name: string) => keychain.delete(name),
  },
});
installSharedFileMock(memory);

const {
  MEAL_RULES_RETRY_BACKOFF_MS, cachedMealRules, ensureMealRules, loadCarrierAuthorityCache, refreshCarrierAuthorityIfNeeded,
  resetCarrierAuthorityRuntimeForTesting,
} = await import("../services/carrier-authority");
const { activeCarrierQueryRecords } = await import("../services/carrier-query");
const { saveGatewayToken } = await import("../services/credentials");
const { sha256Hex } = await import("../services/scripting-data");

const table = {
  schemaVersion: 2,
  version: "carrier-test-meal-retry",
  source: "meal-rule-retry-test",
  entries: activeCarrierQueryRecords().map((record) => ({
    standardCode: record.standardCode,
    displayName: record.displayName,
    kuaidi100Code: record.kuaidi100Code,
    kuaidi100CodeAliases: record.kuaidi100CodeAliases,
    hotline: record.hotline,
    iconKey: record.iconKey,
    requiresPhoneTail: record.requiresPhoneTail,
    codeAliases: record.aliases,
    codePrefixAliases: record.codePrefixAliases,
    nameAliases: record.nameAliases,
  })),
};
const pack = readFileSync(new URL("../../../pickup-rules.json", import.meta.url), "utf8");
const withRules = { ...table, mealRules: { pack, sha256: sha256Hex(pack) } };
const requests: string[] = [];
function post(answer: () => Promise<unknown>) {
  return {
    post: async (route: string, body: { includeMealRules?: true }) => {
      assert.equal(route, "/api/express/carriers");
      requests.push(body.includeMealRules ? "with_rules" : "table_only");
      return answer();
    },
  };
}
const failing = post(async () => { throw new Error("synthetic network failure"); });

resetCarrierAuthorityRuntimeForTesting();
saveGatewayToken("AAAAAAAAAAAAAAAA");

// The launch refresh asks for the saved key's first pack and fails. The launch meal pull right after it does not
// ask again within the backoff; a later automatic pull, for example on a foreground return or a list pull, asks
// again instead of waiting for the daily carrier refresh.
assert.equal(MEAL_RULES_RETRY_BACKOFF_MS, 30_000);
assert.equal(await refreshCarrierAuthorityIfNeeded(Date.now(), failing), false);
assert.deepEqual(requests, ["with_rules"]);
assert.equal(await ensureMealRules("meal_sync", failing), null);
assert.equal(await ensureMealRules(undefined, failing), null, "a Shortcut capture is automatic too");
assert.deepEqual(requests, ["with_rules"], "automatic pulls wait 30 seconds after a failed rules request");
clock += MEAL_RULES_RETRY_BACKOFF_MS - 1;
assert.equal(await ensureMealRules("meal_sync", failing), null);
assert.deepEqual(requests, ["with_rules"]);
clock += 1;
assert.equal(await ensureMealRules("meal_sync", failing), null);
assert.deepEqual(requests, ["with_rules", "with_rules"], "a failed answer does not hold the key's rules for 24 hours");
// The backoff counts from the end of the latest failed request.
assert.equal(await ensureMealRules("meal_sync", failing), null);
assert.deepEqual(requests, ["with_rules", "with_rules"]);
// 立即同步 and a key change ask at once.
assert.equal(await ensureMealRules("meal_sync", { ...failing, explicit: true }), null);
assert.deepEqual(requests, ["with_rules", "with_rules", "with_rules"]);
clock += MEAL_RULES_RETRY_BACKOFF_MS;
assert.equal(await ensureMealRules(undefined, failing), null);
assert.deepEqual(requests.slice(3), ["with_rules"]);

// An answer that parses but carries no pack also leaves the rules unsettled, and holds automatic pulls the same way.
clock += MEAL_RULES_RETRY_BACKOFF_MS;
assert.equal(await ensureMealRules(undefined, post(async () => table)), null);
assert.deepEqual(requests.slice(4), ["with_rules"]);
assert.equal(await ensureMealRules("meal_sync", post(async () => assert.fail("backoff after a rules-less answer"))), null);
assert.deepEqual(requests.slice(4), ["with_rules"]);
clock += MEAL_RULES_RETRY_BACKOFF_MS;

// The carrier table's own refresh keeps its daily throttle after these attempts.
requests.length = 0;
assert.equal(await refreshCarrierAuthorityIfNeeded(Date.now() + 60_000, post(async () => assert.fail("table cooldown"))), false);
assert.deepEqual(requests, []);

// A restarted app keeps the recorded attempt and still retries the rules (the backoff is per process).
resetCarrierAuthorityRuntimeForTesting();
assert.equal(loadCarrierAuthorityCache(), true);
assert.equal(await ensureMealRules(undefined, failing), null);
assert.deepEqual(requests, ["with_rules"], "the retry survives a new process");

// Concurrent meal pulls share one request, and the accepted pack settles the key. A pull made during the backoff
// while a request for the same key runs still waits for that request.
requests.length = 0;
let release: ((value: unknown) => void) | undefined;
const gated = post(() => new Promise(resolve => { release = resolve; }));
const first = ensureMealRules(undefined, { ...gated, explicit: true });
const second = ensureMealRules(undefined, gated);
await new Promise(resolve => setTimeout(resolve, 0));
assert.deepEqual(requests, ["with_rules"], "requests for the same key coalesce");
release!(withRules);
assert.equal((await first)?.parsed.ttlSeconds, 7200);
assert.equal((await second)?.parsed.ttlSeconds, 7200);
assert.ok(cachedMealRules());
assert.equal((await ensureMealRules(undefined, post(async () => assert.fail("accepted rules are cached"))))?.parsed.ttlSeconds,
  7200);
assert.deepEqual(requests, ["with_rules"]);
assert.equal(await refreshCarrierAuthorityIfNeeded(Date.now() + 60_000, post(async () => assert.fail("table cooldown"))), false);
console.log("meal rule retry after a failed first fetch checks passed");

// Exported trees can supply the signed pack when the original Git object is unavailable.
const releasedPacks = [
  { revision: 10, blob: "08d34f15c38af90efc465faabdee56883d87fd11", digest: "b752f211577db507042db3ac86c52d5075eeedc35800b6c99a54337bcd248a83" },
  { revision: 11, blob: "21d7c2b0883637df9495e91e39a7bc3d966bdb3a", digest: "02e0f6e39ea4836be4d97ab65d63310a973090bf4fcb0a5cd51528837b0933bd" },
  { revision: 12, blob: "9cf5c35c7ab5b11839e1d9ffbb4b1fc7436bc5fb", digest: "2384961411be21fb734151454fedea25cd4e1333f2760f515a15ac57f25e09c3" },
];
for (const { revision, blob, digest } of releasedPacks) {
  const filename = process.env[`PIPI_TEST_MEAL_RULES_REV${revision}`];
  const archived = filename ? readFileSync(filename, "utf8")
    : spawnSync("git", ["cat-file", "blob", blob], { cwd: new URL(".", import.meta.url), encoding: "utf8" }).stdout;
  test(`a cached revision ${revision} keeps its numbered branch when the Shortcut is offline`, {
    skip: !archived && `the released blob is absent; supply PIPI_TEST_MEAL_RULES_REV${revision}`,
  }, async () => {
    assert.equal(sha256Hex(archived), digest);
    clock += 24 * 60 * 60_000;
    const released = { pack: archived, sha256: digest };
    assert.ok(await refreshCarrierAuthorityIfNeeded(clock, post(async () => ({ ...table, mealRules: released }))));
    resetCarrierAuthorityRuntimeForTesting();
    assert.ok(loadCarrierAuthorityCache());
    const before = requests.length;
    const cached = await ensureMealRules(undefined, failing);
    assert.ok(cached);
    assert.equal(requests.length, before, "the Shortcut must be able to recognize offline");
    const row = (content: string, y: number) => ({
      content, boundingBox: { x: 0.1, y, width: 0.4, height: 0.03 },
    });
    const detail = [
      row("瑞幸咖啡", 0.95), row("精心制作中", 0.88), row("取餐码", 0.82),
      row("云帆示例广场2楼平台店 (NO.31415)", 0.7), row("薄荷美式", 0.52),
      row("大杯/冰/不另外加糖", 0.44), row("共1件商品", 0.24),
    ];
    const draft = recognizeMealText(detail, 1000, 1040, clock, [], cached).draft;
    assert.equal(draft?.payload.merchantName, "云帆示例广场2楼平台店");
    const fullPage = [...detail];
    fullPage[3] = row("云帆示例广场2楼平台店 (NO.Z7401)", 0.7);
    const normal = recognizeMealText([...fullPage, row("取餐码 842", 0.79)], 1000, 1040,
      clock, ["a1234567AA0="], cached).meals[0];
    assert.equal(normal?.payload.merchantName, draft.payload.merchantName);
    const truncated = [...detail];
    truncated[3] = row("云帆示例广场2楼平台店 (NO.Z7401", 0.7);
    const truncatedMeal = recognizeMealText([...truncated, row("取餐码 842", 0.79)], 1000, 1040,
      clock, ["a1234567AA0="], cached).meals[0];
    assert.equal(truncatedMeal?.payload.merchantName, "云帆示例广场2楼平台店");
  });
}

test("other verified rule packs preserve their own merchant and address patterns", () => {
  const custom = JSON.parse(pack);
  const local = custom.postV2Overrides.localHeuristics;
  local.merchant.edgeSuffixRegex = "archived-suffix$";
  local.product.addressRegex = "^custom-address$";
  const future = JSON.stringify(custom);
  assert.equal(compileMealRules({ pack: future, sha256: releasedPacks[0].digest }), null);
  const rules = compileMealRules({ pack: future, sha256: sha256Hex(future) });
  assert.equal(rules?.parsed.local.merchant.edgeSuffix.source, "archived-suffix$");
  assert.equal(rules?.parsed.local.product.address.source, "^custom-address$");
});

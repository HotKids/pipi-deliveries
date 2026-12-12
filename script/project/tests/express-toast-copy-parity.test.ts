import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { EXPRESS_TOAST_COPY } from "../services/express-toast-copy";

function javaToastTable(path: string) {
  const source = readFileSync(new URL(path, import.meta.url), "utf8");
  return new Map<string, string>(Array.from(
    source.matchAll(/static final String ([A-Z0-9_]+) = "((?:[^"\\]|\\.)*)";/g),
    match => [match[1], JSON.parse(`"${match[2]}"`)],
  ));
}

const liteTable = javaToastTable("../../../app/src/main/java/me/pipi/deliveries/feature/express/ExpressToastCopy.java");
const pipiUrl = new URL("../../../../flutter_app/android/app/src/main/java/me/pipi/assistant/express/ExpressToastCopy.java", import.meta.url);
const pipiTable = existsSync(pipiUrl) ? javaToastTable(pipiUrl.href) : null;
const snake = (key: string) => key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toUpperCase();
const iosTable = new Map(Object.entries(EXPRESS_TOAST_COPY).map(([key, value]) => [snake(key), value]));

const iosCount = iosTable.size;
const pipiExceptions = [
  "ACCOUNT_UPDATE_FAILED", "HANDOFF_COPY_FAILED", "HANDOFF_RECORD_DELETED", "HANDOFF_UNAVAILABLE",
  "INTERFACE_THREE_DISABLED", "INTERFACE_THREE_ENABLED", "PHONE_DISABLED", "PHONE_ENABLED",
];
// Lite has no standalone pickup or handoff cards.
for (const [iosKey, pipiKey] of Object.entries({
  PICKUP_CODE_COPIED: "PICKUP_CODE_COPIED",
  HANDOFF_CODE_COPIED: "HANDOFF_CODE_COPIED",
  HANDOFF_COMPLETED: "HANDOFF_COMPLETED",
  HANDOFF_EXPIRED: "HANDOFF_EXPIRED",
  PICKUP_RECORD_ACTION_FAILED: "HANDOFF_FAILED",
  PICKUP_RECORD_DELETED: "PICKUP_RECORD_DELETED",
})) {
  assert.ok(iosTable.has(iosKey), iosKey);
  if (pipiTable) assert.equal(iosTable.get(iosKey), pipiTable.get(pipiKey), iosKey);
  assert.ok(!liteTable.has(iosKey), iosKey);
  iosTable.delete(iosKey);
}

assert.ok(iosTable.size >= 31);
assert.deepEqual([...liteTable.keys()].sort(), [...iosTable.keys()].sort(), "the shared iOS and Lite rows");
for (const [key, value] of iosTable) assert.equal(liteTable.get(key), value, key);

if (pipiTable) {
  for (const [key, value] of iosTable) assert.equal(pipiTable.get(key), value, key);
  for (const key of pipiExceptions) assert.ok(pipiTable.has(key), key);
  assert.equal(pipiTable.size, iosCount + pipiExceptions.length);
}
console.log("Express feedback rows", { pipi: pipiTable?.size, ios: iosCount, lite: liteTable.size });

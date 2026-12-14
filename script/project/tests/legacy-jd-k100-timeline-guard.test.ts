import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
// The retired JSON endpoint bypasses the per-waybill carrier selection.
assert.equal(existsSync(join(root, "services", "kuaidi100-h5.ts")), false);
const offenders: string[] = [];
function walk(directory: string): void {
  for (const name of readdirSync(directory)) {
    const path = join(directory, name);
    const rel = relative(root, path);
    if (statSync(path).isDirectory()) {
      if (rel === "tests" || rel === "node_modules" || rel === "assets") continue;
      walk(path);
      continue;
    }
    if (!/\.(ts|tsx|mjs|js)$/.test(name)) continue;
    if (/queryKuaidi100JdTimeline|m\.kuaidi100\.com\/query\b/.test(readFileSync(path, "utf8"))) offenders.push(rel);
  }
}
walk(root);
assert.deepEqual(offenders, [], "no production module may call queryKuaidi100JdTimeline");

console.log("legacy JD Kuaidi100 timeline guard passed");

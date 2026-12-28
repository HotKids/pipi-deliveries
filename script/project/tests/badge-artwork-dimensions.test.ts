import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function readPngDimensions(fileUrl: URL): { width: number; height: number } {
  const bytes = readFileSync(fileUrl);
  assert.ok(bytes.length >= 24, `${fileUrl.pathname}: PNG shorter than 24 bytes`);
  assert.ok(bytes.subarray(0, 8).equals(PNG_SIGNATURE), `${fileUrl.pathname}: invalid PNG signature`);
  assert.equal(bytes.subarray(12, 16).toString("ascii"), "IHDR", `${fileUrl.pathname}: first chunk must be IHDR`);
  return {
    width: bytes.readUInt32BE(16),
    height: bytes.readUInt32BE(20),
  };
}

test("6.2 #1: Live Activity badgeSize * 3 <= 156 and every brand-*.png & island-*.png IHDR is at least 156x156", () => {
  const liveActivitySource = readFileSync(new URL("../live_activity.tsx", import.meta.url), "utf8");
  const match = liveActivitySource.match(/\bconst\s+badgeSize\s*=\s*(\d+)\s*;/);
  assert.ok(match, "live_activity.tsx must declare const badgeSize = <number>;");
  const badgeSize = Number.parseInt(match[1]!, 10);
  assert.ok(Number.isSafeInteger(badgeSize) && badgeSize > 0, `invalid badgeSize: ${match[1]}`);
  assert.ok(156 >= badgeSize * 3, `expected 156 >= badgeSize * 3 (${badgeSize * 3})`);

  const groups = [
    { dirUrl: new URL("../assets/meal-pickup/", import.meta.url), prefix: "brand-", minFiles: 39 },
    // JD Shopping and the JD platform use the same PNG under distinct display names.
    { dirUrl: new URL("../assets/parcel-activity/", import.meta.url), prefix: "island-", minFiles: 21 },
  ] as const;

  for (const { dirUrl, prefix, minFiles } of groups) {
    const files = readdirSync(dirUrl)
      .filter((name) => name.startsWith(prefix) && name.endsWith(".png"))
      .sort();
    assert.ok(
      files.length >= minFiles,
      `expected at least ${minFiles} ${prefix}*.png files in ${dirUrl.pathname}, found ${files.length}`,
    );
    for (const name of files) {
      const { width, height } = readPngDimensions(new URL(name, dirUrl));
      assert.ok(width >= 156, `${name}: expected width >= 156, got ${width}`);
      assert.ok(height >= 156, `${name}: expected height >= 156, got ${height}`);
      assert.ok(width >= badgeSize * 3 && height >= badgeSize * 3, `${name}: expected >= 3x badgeSize`);
    }
  }
});

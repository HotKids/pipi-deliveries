import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { test } from "node:test";

test("load the bundled QR decoder once, only for a recognition branch that scans pixels", async t => {
  let loads = 0;
  const hooks = registerHooks({
    load(url, context, next) {
      if (url.endsWith("/meal/vendor/jsQR.js")) loads++;
      return next(url, context);
    },
  });
  t.after(() => hooks.deregister());
  const { readMealBarcodes } = await import("../services/meal/recognize");
  const { createPickupRuntime } = await import("../services/meal/pickup-runtime");
  const raw = JSON.parse(readFileSync(new URL("../../../pickup-rules.json", import.meta.url), "utf8"));
  const rules = { raw, parsed: createPickupRuntime(raw) };
  let native: string | null = null;
  const original = globalThis.QRCode;
  Object.assign(globalThis, { QRCode: { parseImage: async () => native } });
  t.after(() => { Object.assign(globalThis, { QRCode: original }); });
  let scans = 0;
  const image = { width: 8, height: 8, scale: 1, toPixels() {
    scans++;
    return { data: new Uint8Array(256), width: 8, height: 8 };
  } } as unknown as UIImage;
  assert.deepEqual(await readMealBarcodes(image, rules), []);
  assert.equal(loads, 0);
  assert.equal(scans, 0);
  native = "a1234567AA0=";
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await readMealBarcodes(image, rules), [native]);
  }
  assert.equal(loads, 1);
  assert.equal(scans, 2);
});

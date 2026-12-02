import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { MEAL_ARTWORK_TOKENS } from "../components/pickup-card-tokens.generated";
import { resolvePickupVisualStyle } from "../services/meal/pickup-artwork";
import {
  PARCEL_LOCK_SCREEN_BOX,
  PICKUP_CARD_FOREGROUND,
  legibleCodeOnDark,
  parcelCardArtwork,
  pickupCardAppearance,
  pickupCardPalette,
  type ParcelLockScreenStyle,
} from "../services/parcel-card-appearance";
import { PARCEL_ACTIVITY_PREVIEW, parcelPickupShortCode, parcelPickupSubtitle, type ParcelActivityContent } from "../services/parcel-pickup";
import { rgbLuminance } from "../services/status";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function readPngDimensions(bytes: Buffer): [number, number] {
  assert.ok(bytes.length >= 24 && bytes.subarray(0, 8).equals(PNG_SIGNATURE), "valid PNG signature");
  return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
}

test("§6.1 I12-8: every meal pickup cup image has a 100×117 -watch.png counterpart matching box-lock-screen.png", () => {
  const mealAssetDir = new URL("../assets/meal-pickup/", import.meta.url);
  const files = readdirSync(mealAssetDir);
  const cupFiles = files
    .filter((name) => /^aod_static_.*\.png$/u.test(name) && !name.endsWith("-frames.png") && !name.endsWith("-watch.png"))
    .sort();
  assert.ok(cupFiles.length >= 20, `expected >= 20 meal cup PNGs, found ${cupFiles.length}`);

  const watchBox = readFileSync(new URL(`../assets/parcel-activity/${PARCEL_LOCK_SCREEN_BOX}`, import.meta.url));
  assert.deepEqual(readPngDimensions(watchBox), [100, 117]);

  for (const cup of cupFiles) {
    const fullBytes = readFileSync(new URL(cup, mealAssetDir));
    assert.deepEqual(readPngDimensions(fullBytes), [300, 351], `${cup} full phone cup must be 300×351`);

    const watchName = cup.replace(/\.png$/u, "-watch.png");
    assert.ok(files.includes(watchName), `missing Watch Smart Stack cup image ${watchName} for ${cup}`);
    const watchBytes = readFileSync(new URL(watchName, mealAssetDir));
    assert.deepEqual(readPngDimensions(watchBytes), [100, 117], `${watchName} Watch cup must be 100×117`);
    assert.ok(
      watchBytes.length > 0 && watchBytes.length < 25 * 1024,
      `${watchName} file size (${watchBytes.length} B) stays compact on Apple Watch`,
    );
  }

  // Also verify every brand & category cup resolved by pickup-rules.json maps to an existing -watch.png asset
  const rawRules = JSON.parse(readFileSync(new URL("../../../pickup-rules.json", import.meta.url), "utf8")) as {
    brands: ReadonlyArray<{ id: string }>;
  };
  for (const brand of rawRules.brands) {
    for (const evidenceText of ["热", "冰"]) {
      const style = resolvePickupVisualStyle(rawRules, { brandId: brand.id, productName: "拿铁", evidenceText });
      const art = parcelCardArtwork({ kind: "meal", mealBrandId: brand.id, mealStyle: style });
      assert.ok(art.meal && art.mealWatch, `resolved meal and mealWatch assets for ${brand.id} (${evidenceText})`);
      assert.equal(art.mealWatch.name, art.meal.name.replace(/\.png$/u, "-watch.png"));
      assert.ok(files.includes(art.mealWatch.name), `${art.mealWatch.name} exists in assets/meal-pickup`);
      if (art.mealSticker) {
        assert.ok(art.mealStickerWatch, `resolved mealStickerWatch asset for ${brand.id}`);
        assert.equal(art.mealStickerWatch.name, art.mealSticker.name.replace(/\.png$/u, "-watch.png"));
        assert.ok(files.includes(art.mealStickerWatch.name), `${art.mealStickerWatch.name} exists in assets/meal-pickup`);
        const watchStickerBytes = readFileSync(new URL(art.mealStickerWatch.name, mealAssetDir));
        assert.deepEqual(readPngDimensions(watchStickerBytes), [52, 52], `${art.mealStickerWatch.name} Watch sticker must be 52×52`);
        assert.ok(
          watchStickerBytes.length > 0 && watchStickerBytes.length < 15 * 1024,
          `${art.mealStickerWatch.name} file size (${watchStickerBytes.length} B) stays compact on Apple Watch`,
        );
      }
    }
  }
});

test("§6.1 I12-8: prepareArtwork stages both 300×351 <cup>.png and 100×117 <cup>-watch.png into App Group", async () => {
  const rawRules = JSON.parse(readFileSync(new URL("../../../pickup-rules.json", import.meta.url), "utf8"));
  const starbucksStyle = resolvePickupVisualStyle(rawRules, {
    brandId: "xingbake",
    productName: "太妃榛果拿铁",
    evidenceText: "热",
  });
  assert.equal(starbucksStyle.artworkAsset, "aod_static_coffee_xingbake_hot.webp");

  const serviceSource = ["parcel-activity-action", "parcel-live-activity"]
    .map((name) =>
      stripTypeScriptTypes(readFileSync(new URL(`../services/${name}.ts`, import.meta.url), "utf8"), { mode: "transform" })
        .replace(/^import[\s\S]*?;\n/gm, "")
        .replace(/^export /gm, ""),
    )
    .join("\n");

  const copied = new Map<string, string>();
  let session: unknown = null;
  let owner: symbol | undefined;
  const starbucksMeal: ParcelActivityContent = {
    kind: "meal",
    target: { mealScope: "watch-scope", mealId: "meal-1" },
    title: "太妃榛果拿铁",
    location: "海岸城店",
    code: "96.笑一个吧",
    mealCompactCode: "96",
    mealBrandId: "xingbake",
    mealStyle: starbucksStyle,
    capturedAtMs: 1_000,
    expiresAtMs: 61_000,
  };

  const host = runInNewContext(
    `${serviceSource}\n({ startAllParcelActivities });`,
    {
      Path: { join: (...parts: string[]) => parts.join("/") },
      Script: { directory: "/bundle" },
      UUID: { string: () => "watch-link-1" },
      Date: { now: () => 2_000 },
      FileManager: {
        appGroupDocumentsDirectory: "/app-group",
        createDirectorySync: () => {},
        existsSync: (dest: string) => copied.has(dest),
        isFileSync: () => true,
        copyFileSync: (src: string, dest: string) => {
          copied.set(dest, src);
        },
      },
      Storage: {
        get: () => session,
        set: (_k: string, val: unknown) => {
          session = val;
          return true;
        },
        remove: () => {
          session = null;
        },
      },
      LiveActivity: {
        areActivitiesEnabled: async () => true,
        getAllActivities: async () => [],
        getActivityState: async () => "active",
        from: async () => null,
      },
      PipiParcelActivity: () => ({
        activityId: "act-1",
        start: async () => {
          // Verify both full and watch meal cup images are staged BEFORE native LiveActivity snapshot runs
          assert.equal(
            copied.get("/app-group/art/aod_static_coffee_xingbake_hot.png"),
            "/bundle/assets/meal-pickup/aod_static_coffee_xingbake_hot.png",
          );
          assert.equal(
            copied.get("/app-group/art/aod_static_coffee_xingbake_hot-watch.png"),
            "/bundle/assets/meal-pickup/aod_static_coffee_xingbake_hot-watch.png",
          );
          assert.equal(
            copied.get("/app-group/art/xingbake.png"),
            "/bundle/assets/meal-pickup/xingbake.png",
          );
          assert.equal(
            copied.get("/app-group/art/xingbake-watch.png"),
            "/bundle/assets/meal-pickup/xingbake-watch.png",
          );
          assert.equal(
            copied.get("/app-group/art/brand-xingbake.png"),
            "/bundle/assets/meal-pickup/brand-xingbake.png",
          );
          return true;
        },
        end: async () => true,
      }),
      PARCEL_ACTIVITY_ART: "art",
      PARCEL_LOCK_SCREEN_BOX,
      PARCEL_ACTIVITY_PREVIEW,
      parcelCardArtwork,
      activePickupCards: () => [],
      activeMealCards: () => [starbucksMeal],
      parcelCardKey: () => "watch-scope:meal-1",
      loadState: () => ({ revision: 0, shipments: [], pickupCodeRecords: [] }),
      peekStateRevision: () => 0,
      stateLoadFailure: () => false,
      visibleShipments: () => [],
      acquireDurableRefreshLease: () => {
        if (owner) return null;
        const token = Symbol("lease");
        owner = token;
        return {
          isCurrent: () => owner === token,
          release: () => {
            if (owner === token) owner = undefined;
          },
        };
      },
      pauseWhileActive: async () => {},
      writeDiagnostic: () => {},
      beginDiagnosticOperation: () => () => {},
    },
  ) as { startAllParcelActivities: () => Promise<void> };

  await host.startAllParcelActivities();
  assert.ok(copied.has("/app-group/art/aod_static_coffee_xingbake_hot-watch.png"));
});

test("§6.1 I12-8: ParcelLiveActivityCard uses 100×117 -watch.png on Smart Stack, falls back to SF Symbol when -watch.png is missing (never 300×351), and keeps 300×351 on iPhone surfaces", () => {
  const cardSource = readFileSync(new URL("../components/ParcelLiveActivityCard.tsx", import.meta.url), "utf8");
  const constBlockStart = cardSource.indexOf("export const PIPI_CARD = {");
  const helperEnd = cardSource.indexOf("export type ParcelLiveActivityCardProps");
  const fnStart = cardSource.indexOf("export function ParcelLiveActivityCard(");
  const preJsxEnd = cardSource.indexOf("  const dividerDots = (");
  const watchVarsStart = cardSource.indexOf("  const watchScale = ");
  const smartStackJsxStart = cardSource.indexOf("  const smartStack = (");
  assert.ok(
    constBlockStart > 0 &&
      helperEnd > constBlockStart &&
      fnStart > helperEnd &&
      preJsxEnd > fnStart &&
      watchVarsStart > preJsxEnd &&
      smartStackJsxStart > watchVarsStart,
  );

  // Verify the Smart Stack JSX branch never references `artworkImage`, `artworkFile`, or `mealImagePath`
  const smartStackJsx = cardSource.slice(smartStackJsxStart, cardSource.indexOf("  const regularMask = ("));
  assert.doesNotMatch(smartStackJsx, /\b(?:artworkImage|artworkFile|mealImagePath)\b/,
    "Smart Stack JSX never references the 300×351 full-size artwork");
  assert.match(
    smartStackJsx,
    /\{watchArtworkImage \? <Image \{\.\.\.watchArtworkImage\} resizable scaleToFit frame=\{watchArtFrame\} \/>\s*: <Image systemName=\{artworkSymbol\} font=\{isMeal \? 42 \* watchScale : 30\} foregroundStyle=\{PICKUP_CARD_FOREGROUND\.titleColor\} \/>\}/,
    "Smart Stack falls back to artworkSymbol when watchArtworkImage is undefined",
  );
  assert.match(
    smartStackJsx,
    /\{watchStickerImage \? <Image \{\.\.\.watchStickerImage\} resizable scaleToFit frame=\{\{ width: watchStickerWidth, height: watchStickerWidth \}\}\s+position=\{\{ x: logoX \* watchScale, y: logoY \* watchScale \}\} \/> : null\}/,
    "Smart Stack prefers the 52×52 Watch meal sticker at native watchScale",
  );

  // Compile and execute the real ParcelLiveActivityCard artwork resolution logic across all 4 surfaces
  const executableSource = stripTypeScriptTypes(
    `${cardSource.slice(constBlockStart, helperEnd).replace(/^export /gm, "")}\n` +
      `${cardSource.slice(fnStart, preJsxEnd).replace(/^export /gm, "")}\n` +
      `${cardSource.slice(watchVarsStart, smartStackJsxStart)}\n` +
      `  return { sharesSmartStack, mealImagePath, mealWatchPath, mealStickerPath, mealStickerWatchPath, artworkFile, artworkImage, stickerImage, watchStickerImage, artworkSymbol, watchMealFile, watchBoxFile, watchArtworkImage, watchScale, watchStickerWidth, watchDividerInkOffset, pickupCode };\n}`,
    { mode: "transform" },
  );

  const existingFiles = new Set<string>();
  const evaluateCard = Function(
    "MEAL_ARTWORK_TOKENS",
    "PARCEL_LOCK_SCREEN_BOX",
    "PICKUP_CARD_FOREGROUND",
    "legibleCodeOnDark",
    "parcelCardArtwork",
    "pickupCardAppearance",
    "pickupCardPalette",
    "rgbLuminance",
    "parcelPickupShortCode",
    "parcelPickupSubtitle",
    "Script",
    "FileManager",
    "UIImage",
    "gradient",
    `${executableSource}\nreturn ParcelLiveActivityCard;`,
  )(
    MEAL_ARTWORK_TOKENS,
    PARCEL_LOCK_SCREEN_BOX,
    PICKUP_CARD_FOREGROUND,
    legibleCodeOnDark,
    parcelCardArtwork,
    pickupCardAppearance,
    pickupCardPalette,
    rgbLuminance,
    parcelPickupShortCode,
    parcelPickupSubtitle,
    { directory: "/bundle" },
    { isFileSync: (path: string) => existingFiles.has(path) },
    { fromFile: (path: string) => (existingFiles.has(path) ? { uiImage: path } : null) },
    (_kind: string, spec: unknown) => spec,
  ) as (props: {
    data: ParcelActivityContent;
    imageRoot: string;
    width?: number;
    expanded?: boolean;
    lockScreen?: boolean;
    lockScreenStyle?: ParcelLockScreenStyle;
  }) => {
    sharesSmartStack: boolean | undefined;
    mealImagePath: string | undefined;
    mealWatchPath: string | undefined;
    mealStickerWatchPath: string | undefined;
    artworkImage: { filePath?: string; image?: unknown } | undefined;
    stickerImage: { filePath?: string; image?: unknown } | undefined;
    watchStickerImage: { filePath?: string; image?: unknown } | undefined;
    artworkSymbol: string;
    watchArtworkImage: { filePath?: string; image?: unknown } | undefined;
    watchDividerInkOffset: number;
  };

  const rawRules = JSON.parse(readFileSync(new URL("../../../pickup-rules.json", import.meta.url), "utf8"));
  const starbucksStyle = resolvePickupVisualStyle(rawRules, {
    brandId: "xingbake",
    productName: "太妃榛果拿铁",
    evidenceText: "热",
  });
  const mealData: ParcelActivityContent = {
    kind: "meal",
    title: "太妃榛果拿铁",
    location: "海岸城店",
    code: "96.笑一个吧",
    mealBrandId: "xingbake",
    mealStyle: starbucksStyle,
  };
  const imageRoot = "/app-group/art";
  const fullCup = `${imageRoot}/aod_static_coffee_xingbake_hot.png`;
  const watchCup = `${imageRoot}/aod_static_coffee_xingbake_hot-watch.png`;
  const sticker = `${imageRoot}/xingbake.png`;
  const watchSticker = `${imageRoot}/xingbake-watch.png`;

  // 1) Both full and watch cup + watch sticker exist in App Group:
  //    - Smart Stack uses `-watch.png` (100×117 cup and 52×52 sticker)
  //    - iPhone Lock Screen (`regular`) uses `.png` (300×351 cup and 256×256 sticker)
  existingFiles.clear();
  existingFiles.add(fullCup);
  existingFiles.add(watchCup);
  existingFiles.add(sticker);
  existingFiles.add(watchSticker);

  const lockAndWatch = evaluateCard({ data: mealData, imageRoot, width: 365, lockScreen: true });
  assert.equal(lockAndWatch.sharesSmartStack, true);
  assert.deepEqual(lockAndWatch.artworkImage, { filePath: fullCup }, "iPhone Lock Screen keeps 300×351 cup image");
  assert.deepEqual(lockAndWatch.watchArtworkImage, { filePath: watchCup }, "Apple Watch Smart Stack uses 100×117 -watch.png");
  assert.deepEqual(lockAndWatch.stickerImage, { filePath: sticker }, "iPhone Lock Screen keeps 256×256 sticker");
  assert.deepEqual(lockAndWatch.watchStickerImage, { filePath: watchSticker }, "Apple Watch Smart Stack uses 52×52 -watch.png sticker");
  assert.ok(Math.abs(lockAndWatch.watchDividerInkOffset - 1.5255) < 0.01, "CJK meal pickup codes use derived 3:2:2:3 divider ink offset");

  // 1b) I-1 (W-1): `-watch.png` sticker is MISSING in App Group while 256×256 `.png` sticker EXISTS:
  //     - Smart Stack MUST set `watchStickerImage = undefined` (no badge, NEVER falling back to 256×256 `stickerImage`)!
  //     - iPhone Lock Screen STILL renders 256×256 `stickerImage`!
  existingFiles.delete(watchSticker);
  const missingWatchSticker = evaluateCard({ data: mealData, imageRoot, width: 365, lockScreen: true });
  assert.deepEqual(missingWatchSticker.stickerImage, { filePath: sticker }, "iPhone Lock Screen still renders 256×256 sticker");
  assert.equal(missingWatchSticker.watchStickerImage, undefined, "Watch small card renders no sticker when -watch.png is missing");
  existingFiles.add(watchSticker);

  // 2) `-watch.png` is MISSING in App Group while 300×351 `.png` EXISTS:
  //    - Smart Stack MUST set `watchArtworkImage = undefined` so it falls back to `artworkSymbol` ("fork.knife")
  //      and NEVER falls back to 300×351 `fullCup`!
  //    - iPhone Lock Screen STILL renders 300×351 `fullCup`!
  existingFiles.delete(watchCup);
  const missingWatch = evaluateCard({ data: mealData, imageRoot, width: 365, lockScreen: true });
  assert.equal(missingWatch.sharesSmartStack, true);
  assert.deepEqual(missingWatch.artworkImage, { filePath: fullCup }, "iPhone Lock Screen still renders 300×351 cup");
  assert.equal(missingWatch.watchArtworkImage, undefined, "missing -watch.png falls back to SF Symbol, never 300×351 cup");
  assert.equal(missingWatch.artworkSymbol, "fork.knife");

  // 3) Dynamic Island expanded (`expanded: true, width: 365`):
  const island = evaluateCard({ data: mealData, imageRoot, width: 365, expanded: true });
  assert.equal(Boolean(island.sharesSmartStack), false);
  assert.deepEqual(island.artworkImage, { filePath: fullCup }, "Dynamic Island expanded keeps 300×351 cup");

  // 4) In-app 待取 tab (`lockScreen: false, expanded: false`):
  const bundleCup = "/bundle/assets/meal-pickup/aod_static_coffee_xingbake_hot.png";
  existingFiles.add(bundleCup);
  const inApp = evaluateCard({ data: mealData, imageRoot });
  assert.equal(Boolean(inApp.sharesSmartStack), false);
  assert.deepEqual(inApp.artworkImage, { filePath: bundleCup }, "待取 tab keeps 300×351 bundled cup");
});

test("[L-3]: missing -watch.png on disk never aborts prepareArtwork, LiveActivity.start still executes once, and Watch card falls back to fork.knife", async () => {
  const rawRules = JSON.parse(readFileSync(new URL("../../../pickup-rules.json", import.meta.url), "utf8"));
  const starbucksStyle = resolvePickupVisualStyle(rawRules, {
    brandId: "xingbake",
    productName: "太妃榛果拿铁",
    evidenceText: "热",
  });
  const serviceSource = ["parcel-activity-action", "parcel-live-activity"]
    .map((name) =>
      stripTypeScriptTypes(readFileSync(new URL(`../services/${name}.ts`, import.meta.url), "utf8"), { mode: "transform" })
        .replace(/^import[\s\S]*?;\n/gm, "")
        .replace(/^export /gm, ""),
    )
    .join("\n");

  const copied = new Map<string, string>();
  let session: unknown = null;
  let owner: symbol | undefined;
  let startCalls = 0;
  const starbucksMeal: ParcelActivityContent = {
    kind: "meal",
    target: { mealScope: "watch-scope", mealId: "meal-missing-watch" },
    title: "太妃榛果拿铁",
    location: "海岸城店",
    code: "96.笑一个吧",
    mealCompactCode: "96",
    mealBrandId: "xingbake",
    mealStyle: starbucksStyle,
    capturedAtMs: 1_000,
    expiresAtMs: 61_000,
  };

  const host = runInNewContext(
    `${serviceSource}\n({ startAllParcelActivities });`,
    {
      Path: { join: (...parts: string[]) => parts.join("/") },
      Script: { directory: "/bundle" },
      UUID: { string: () => "watch-link-missing" },
      Date: { now: () => 2_000 },
      FileManager: {
        appGroupDocumentsDirectory: "/app-group",
        createDirectorySync: () => {},
        existsSync: (dest: string) => copied.has(dest),
        isFileSync: (path: string) =>
          path.startsWith("/app-group/") ? copied.has(path) : !path.endsWith("-watch.png"),
        copyFileSync: (src: string, dest: string) => {
          if (src.endsWith("-watch.png")) {
            throw new Error(`ENOENT: unexpected copy attempt on absent ${src}`);
          }
          copied.set(dest, src);
        },
      },
      Storage: {
        get: () => session,
        set: (_k: string, val: unknown) => {
          session = val;
          return true;
        },
        remove: () => {
          session = null;
        },
      },
      LiveActivity: {
        areActivitiesEnabled: async () => true,
        getAllActivities: async () => [],
        getActivityState: async () => "active",
        from: async () => null,
      },
      PipiParcelActivity: () => ({
        activityId: "act-missing-watch",
        start: async () => {
          startCalls += 1;
          return true;
        },
        end: async () => true,
      }),
      PARCEL_ACTIVITY_ART: "art",
      PARCEL_LOCK_SCREEN_BOX,
      PARCEL_ACTIVITY_PREVIEW,
      parcelCardArtwork,
      activePickupCards: () => [],
      activeMealCards: () => [starbucksMeal],
      parcelCardKey: () => "watch-scope:meal-missing-watch",
      loadState: () => ({ revision: 0, shipments: [], pickupCodeRecords: [] }),
      peekStateRevision: () => 0,
      stateLoadFailure: () => false,
      visibleShipments: () => [],
      acquireDurableRefreshLease: () => {
        if (owner) return null;
        const token = Symbol("lease");
        owner = token;
        return {
          isCurrent: () => owner === token,
          release: () => {
            if (owner === token) owner = undefined;
          },
        };
      },
      pauseWhileActive: async () => {},
      writeDiagnostic: () => {},
      beginDiagnosticOperation: () => () => {},
    },
  ) as { startAllParcelActivities: () => Promise<void> };

  await host.startAllParcelActivities();
  assert.equal(startCalls, 1, "LiveActivity.start executes once even when -watch.png is absent on disk");
  assert.equal(
    copied.get("/app-group/art/aod_static_coffee_xingbake_hot.png"),
    "/bundle/assets/meal-pickup/aod_static_coffee_xingbake_hot.png",
  );
  assert.equal(
    copied.get("/app-group/art/xingbake.png"),
    "/bundle/assets/meal-pickup/xingbake.png",
    "mealSticker after mealWatch still stages cleanly",
  );
  assert.equal(copied.has("/app-group/art/aod_static_coffee_xingbake_hot-watch.png"), false);

  // Verify ParcelLiveActivityCard against the resulting App Group files falls back to fork.knife on Watch
  const cardSource = readFileSync(new URL("../components/ParcelLiveActivityCard.tsx", import.meta.url), "utf8");
  const constBlockStart = cardSource.indexOf("export const PIPI_CARD = {");
  const helperEnd = cardSource.indexOf("export type ParcelLiveActivityCardProps");
  const fnStart = cardSource.indexOf("export function ParcelLiveActivityCard(");
  const preJsxEnd = cardSource.indexOf("  const dividerDots = (");
  const watchVarsStart = cardSource.indexOf("  const watchScale = ");
  const smartStackJsxStart = cardSource.indexOf("  const smartStack = (");
  const executableSource = stripTypeScriptTypes(
    `${cardSource.slice(constBlockStart, helperEnd).replace(/^export /gm, "")}\n` +
      `${cardSource.slice(fnStart, preJsxEnd).replace(/^export /gm, "")}\n` +
      `${cardSource.slice(watchVarsStart, smartStackJsxStart)}\n` +
      `  return { artworkImage, watchArtworkImage, artworkSymbol };\n}`,
    { mode: "transform" },
  );
  const evaluateCard = Function(
    "MEAL_ARTWORK_TOKENS",
    "PARCEL_LOCK_SCREEN_BOX",
    "PICKUP_CARD_FOREGROUND",
    "legibleCodeOnDark",
    "parcelCardArtwork",
    "pickupCardAppearance",
    "pickupCardPalette",
    "rgbLuminance",
    "parcelPickupShortCode",
    "parcelPickupSubtitle",
    "Script",
    "FileManager",
    "UIImage",
    "gradient",
    `${executableSource}\nreturn ParcelLiveActivityCard;`,
  )(
    MEAL_ARTWORK_TOKENS,
    PARCEL_LOCK_SCREEN_BOX,
    PICKUP_CARD_FOREGROUND,
    legibleCodeOnDark,
    parcelCardArtwork,
    pickupCardAppearance,
    pickupCardPalette,
    rgbLuminance,
    parcelPickupShortCode,
    parcelPickupSubtitle,
    { directory: "/bundle" },
    { isFileSync: (path: string) => copied.has(path) },
    { fromFile: (path: string) => (copied.has(path) ? { uiImage: path } : null) },
    (_kind: string, spec: unknown) => spec,
  ) as (props: { data: ParcelActivityContent; imageRoot: string; width: number; lockScreen: boolean }) => {
    artworkImage: { filePath?: string } | undefined;
    watchArtworkImage: { filePath?: string } | undefined;
    artworkSymbol: string;
  };
  const rendered = evaluateCard({ data: starbucksMeal, imageRoot: "/app-group/art", width: 365, lockScreen: true });
  assert.deepEqual(rendered.artworkImage, { filePath: "/app-group/art/aod_static_coffee_xingbake_hot.png" });
  assert.equal(rendered.watchArtworkImage, undefined);
  assert.equal(rendered.artworkSymbol, "fork.knife");
});

test("[L-3]: copyFileSync throwing specifically on -watch.png never blocks iPhone LiveActivity.start or update", async () => {
  const rawRules = JSON.parse(readFileSync(new URL("../../../pickup-rules.json", import.meta.url), "utf8"));
  const starbucksStyle = resolvePickupVisualStyle(rawRules, {
    brandId: "xingbake",
    productName: "太妃榛果拿铁",
    evidenceText: "热",
  });
  const serviceSource = ["parcel-activity-action", "parcel-live-activity"]
    .map((name) =>
      stripTypeScriptTypes(readFileSync(new URL(`../services/${name}.ts`, import.meta.url), "utf8"), { mode: "transform" })
        .replace(/^import[\s\S]*?;\n/gm, "")
        .replace(/^export /gm, ""),
    )
    .join("\n");

  const copied = new Map<string, string>();
  let session: unknown = null;
  let owner: symbol | undefined;
  let startCalls = 0;
  let updateCalls = 0;
  let watchCopyAttempts = 0;
  const starbucksMeal: ParcelActivityContent = {
    kind: "meal",
    target: { mealScope: "watch-scope", mealId: "meal-copy-throw" },
    title: "太妃榛果拿铁",
    location: "海岸城店",
    code: "96.笑一个吧",
    mealCompactCode: "96",
    mealBrandId: "xingbake",
    mealStyle: starbucksStyle,
    capturedAtMs: 1_000,
    expiresAtMs: 61_000,
  };

  const host = runInNewContext(
    `${serviceSource}\n({ startAllParcelActivities, setParcelLockScreenStyle });`,
    {
      Path: { join: (...parts: string[]) => parts.join("/") },
      Script: { directory: "/bundle" },
      UUID: { string: () => "watch-link-throw" },
      Date: { now: () => 2_000 },
      FileManager: {
        appGroupDocumentsDirectory: "/app-group",
        createDirectorySync: () => {},
        existsSync: (dest: string) => copied.has(dest),
        isFileSync: (path: string) => (path.startsWith("/app-group/") ? copied.has(path) : true),
        copyFileSync: (src: string, dest: string) => {
          if (src.endsWith("-watch.png") || dest.endsWith("-watch.png")) {
            watchCopyAttempts += 1;
            throw new Error("EIO: simulated -watch.png copy failure");
          }
          copied.set(dest, src);
        },
      },
      Storage: {
        get: () => session,
        set: (_k: string, val: unknown) => {
          session = val;
          return true;
        },
        remove: () => {
          session = null;
        },
      },
      LiveActivity: {
        areActivitiesEnabled: async () => true,
        getAllActivities: async () => [{ id: "act-copy-throw", state: "active" }],
        getActivityState: async () => "active",
        from: async () => ({
          update: async () => {
            updateCalls += 1;
            return true;
          },
        }),
      },
      PipiParcelActivity: () => ({
        activityId: "act-copy-throw",
        start: async () => {
          startCalls += 1;
          return true;
        },
        end: async () => true,
      }),
      PARCEL_ACTIVITY_ART: "art",
      PARCEL_LOCK_SCREEN_BOX,
      PARCEL_ACTIVITY_PREVIEW,
      parcelCardArtwork,
      activePickupCards: () => [],
      activeMealCards: () => [starbucksMeal],
      parcelCardKey: () => "watch-scope:meal-copy-throw",
      loadState: () => ({ revision: 0, shipments: [], pickupCodeRecords: [] }),
      peekStateRevision: () => 0,
      stateLoadFailure: () => false,
      visibleShipments: () => [],
      acquireDurableRefreshLease: () => {
        if (owner) return null;
        const token = Symbol("lease");
        owner = token;
        return {
          isCurrent: () => owner === token,
          release: () => {
            if (owner === token) owner = undefined;
          },
        };
      },
      pauseWhileActive: async () => {},
      writeDiagnostic: () => {},
      beginDiagnosticOperation: () => () => {},
      diagnosticErrorDetails: () => ({}),
    },
  ) as {
    startAllParcelActivities: () => Promise<void>;
    setParcelLockScreenStyle: (style: ParcelLockScreenStyle) => Promise<void>;
  };

  await host.startAllParcelActivities();
  assert.equal(watchCopyAttempts, 2, "both mealWatch and mealStickerWatch copy errors are isolated");
  assert.equal(startCalls, 1, "LiveActivity.start executes once even when copying -watch.png throws");
  assert.equal(
    copied.get("/app-group/art/aod_static_coffee_xingbake_hot.png"),
    "/bundle/assets/meal-pickup/aod_static_coffee_xingbake_hot.png",
  );
  assert.equal(
    copied.get("/app-group/art/xingbake.png"),
    "/bundle/assets/meal-pickup/xingbake.png",
    "subsequent mealSticker copy still completes after -watch.png throws",
  );

  await host.setParcelLockScreenStyle("black");
  assert.equal(watchCopyAttempts, 4);
  assert.equal(updateCalls, 1, "LiveActivity.update executes once even when copying -watch.png throws");
});

test("I-1 & I-2: Watch small card keeps 68pt cup / 58pt column, verifies 52×52 watch stickers, and proves 3 : 2 : 2 : 3 vertical whitespace bands", () => {
  const mealAssetDir = new URL("../assets/meal-pickup/", import.meta.url);
  const files = readdirSync(mealAssetDir);
  const stickerFiles = files.filter(
    (name) =>
      name.endsWith(".png") &&
      !name.startsWith("aod_static_") &&
      !name.startsWith("brand-") &&
      !name.endsWith("-frames.png") &&
      !name.endsWith("-watch.png"),
  );
  assert.ok(stickerFiles.length >= 34, `expected at least 34 meal stickers, got ${stickerFiles.length}`);
  for (const stickerName of stickerFiles) {
    const watchStickerName = stickerName.replace(/\.png$/, "-watch.png");
    const [width, height] = readPngDimensions(readFileSync(new URL(watchStickerName, mealAssetDir)));
    assert.deepEqual([width, height], [52, 52], `${watchStickerName} must be exact 52×52`);
  }

  const cardSource = readFileSync(new URL("../components/ParcelLiveActivityCard.tsx", import.meta.url), "utf8");
  assert.match(cardSource, /const SMART_STACK_ART_COLUMN_WIDTH = 58;/, "keeps 58pt Watch left column width");
  assert.match(cardSource, /const SMART_STACK_ART_WIDTH = 68;/, "keeps 68pt Watch cup width");

  const constBlockStart = cardSource.indexOf("export const PIPI_CARD = {");
  const helperEnd = cardSource.indexOf("export type ParcelLiveActivityCardProps");
  const helperJs = stripTypeScriptTypes(cardSource.slice(constBlockStart, helperEnd).replace(/^export /gm, ""), {
    mode: "transform",
  });
  const { PIPI_CARD, computeSmartStackVerticalBands } = Function(
    "UIImage",
    `${helperJs}\nreturn { PIPI_CARD, computeSmartStackVerticalBands };`,
  )({ fromFile: () => null }) as {
    PIPI_CARD: { artWidth: number; artHeight: number; dotDiameter: number };
    computeSmartStackVerticalBands: (hasCjkPickupCode: boolean, cardHeight?: number) => {
      cardHeight: number;
      topMargin: number;
      titleToDotsGap: number;
      dotsToCodeGap: number;
      bottomMargin: number;
      rowGap: number;
      dividerInkOffset: number;
      textOffsetY: number;
    };
  };

  const asciiBands = computeSmartStackVerticalBands(false);
  assert.ok(Math.abs(asciiBands.cardHeight - 79.56) < 1e-6);
  // Prove exact 3 : 2 : 2 : 3 ratio on ASCII meal pickup codes (12.23pt : 8.16pt : 8.16pt : 12.23pt):
  const asciiUnit = (asciiBands.topMargin + asciiBands.titleToDotsGap + asciiBands.dotsToCodeGap + asciiBands.bottomMargin) / 10;
  assert.ok(Math.abs(asciiBands.topMargin - 3 * asciiUnit) < 1e-9);
  assert.ok(Math.abs(asciiBands.titleToDotsGap - 2 * asciiUnit) < 1e-9);
  assert.ok(Math.abs(asciiBands.dotsToCodeGap - 2 * asciiUnit) < 1e-9);
  assert.ok(Math.abs(asciiBands.bottomMargin - 3 * asciiUnit) < 1e-9);
  assert.ok(Math.abs(asciiBands.topMargin - 12.2328) < 1e-3);
  assert.ok(Math.abs(asciiBands.titleToDotsGap - 8.1552) < 1e-3);
  assert.ok(Math.abs(asciiBands.dotsToCodeGap - 8.1552) < 1e-3);
  assert.ok(Math.abs(asciiBands.bottomMargin - 12.2328) < 1e-3);

  // Also verify from independent geometry reconstruction (`cardHeight`, `vstackHeight`, `textOffsetY`, `rowGap`, `dividerInkOffset`):
  const titleTopBlank = 3.696;
  const titleInk = 15.056;
  const titleBotBlank = 3.648;
  const titleLineH = 22.4;
  const asciiTopBlank = 7.307;
  const asciiInk = 21.028;
  const asciiBotBlank = 5.819;
  const asciiLineH = 34.154;
  const vstackTop = (asciiBands.cardHeight - (titleLineH + asciiBands.rowGap + asciiLineH)) / 2 + asciiBands.textOffsetY;
  const actualTop = vstackTop + titleTopBlank;
  const actualUpperGap = titleBotBlank + (asciiBands.rowGap - PIPI_CARD.dotDiameter) / 2 + asciiBands.dividerInkOffset;
  const actualLowerGap = (asciiBands.rowGap - PIPI_CARD.dotDiameter) / 2 - asciiBands.dividerInkOffset + asciiTopBlank;
  const actualBottom = asciiBands.cardHeight - (vstackTop + titleLineH + asciiBands.rowGap + asciiLineH) + asciiBotBlank;
  assert.ok(Math.abs(actualTop / 3 - actualUpperGap / 2) < 1e-9);
  assert.ok(Math.abs(actualUpperGap - actualLowerGap) < 1e-9);
  assert.ok(Math.abs(actualBottom / 3 - actualLowerGap / 2) < 1e-9);
  assert.ok(Math.abs(actualTop + titleInk + actualUpperGap + PIPI_CARD.dotDiameter + actualLowerGap + asciiInk + actualBottom - asciiBands.cardHeight) < 1e-9);

  // Prove exact 3 : 2 : 2 : 3 ratio on CJK meal pickup codes too (10.39pt : 6.93pt : 6.93pt : 10.39pt):
  const cjkBands = computeSmartStackVerticalBands(true);
  const cjkUnit = (cjkBands.topMargin + cjkBands.titleToDotsGap + cjkBands.dotsToCodeGap + cjkBands.bottomMargin) / 10;
  assert.ok(Math.abs(cjkBands.topMargin - 3 * cjkUnit) < 1e-9);
  assert.ok(Math.abs(cjkBands.titleToDotsGap - 2 * cjkUnit) < 1e-9);
  assert.ok(Math.abs(cjkBands.dotsToCodeGap - 2 * cjkUnit) < 1e-9);
  assert.ok(Math.abs(cjkBands.bottomMargin - 3 * cjkUnit) < 1e-9);
  assert.ok(Math.abs(cjkBands.topMargin - 10.3893) < 1e-3);
  assert.ok(Math.abs(cjkBands.titleToDotsGap - 6.9262) < 1e-3);
});

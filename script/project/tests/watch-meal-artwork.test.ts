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
  parcelCardArtwork,
  pickupCardAppearance,
  pickupCardPalette,
  type ParcelLockScreenStyle,
} from "../services/parcel-card-appearance";
import { PARCEL_ACTIVITY_PREVIEW, parcelPickupSubtitle, type ParcelActivityContent } from "../services/parcel-pickup";
import { formatCjkSpacing } from "../services/cjk-spacing";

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
        // prepareArtwork copies to a temporary name and renames it; an identical staged file is not copied again.
        removeSync: (path: string) => { copied.delete(path); },
        renameSync: (from: string, to: string) => { copied.set(to, copied.get(from)!); copied.delete(from); },
        statSync: () => ({ size: 1 }),
        readAsDataSync: (path: string) => ({ toBase64String: () => copied.get(path) ?? path }),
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
      `  return { sharesSmartStack, mealImagePath, mealWatchPath, mealStickerPath, mealStickerWatchPath, artworkFile, artworkImage, stickerImage, watchStickerImage, artworkSymbol, watchMealFile, watchBoxFile, watchArtworkImage, watchScale, watchStickerWidth, pickupCode };\n}`,
    { mode: "transform" },
  );

  const existingFiles = new Set<string>();
  const evaluateCard = Function(
    "MEAL_ARTWORK_TOKENS",
    "PARCEL_LOCK_SCREEN_BOX",
    "PICKUP_CARD_FOREGROUND",
    "parcelCardArtwork",
    "pickupCardAppearance",
    "pickupCardPalette",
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
    parcelCardArtwork,
    pickupCardAppearance,
    pickupCardPalette,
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
        // prepareArtwork copies to a temporary name and renames it; an identical staged file is not copied again.
        removeSync: (path: string) => { copied.delete(path); },
        renameSync: (from: string, to: string) => { copied.set(to, copied.get(from)!); copied.delete(from); },
        statSync: () => ({ size: 1 }),
        readAsDataSync: (path: string) => ({ toBase64String: () => copied.get(path) ?? path }),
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
    "parcelCardArtwork",
    "pickupCardAppearance",
    "pickupCardPalette",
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
    parcelCardArtwork,
    pickupCardAppearance,
    pickupCardPalette,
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
        // prepareArtwork copies to a temporary name and renames it; an identical staged file is not copied again.
        removeSync: (path: string) => { copied.delete(path); },
        renameSync: (from: string, to: string) => { copied.set(to, copied.get(from)!); copied.delete(from); },
        statSync: () => ({ size: 1 }),
        readAsDataSync: (path: string) => ({ toBase64String: () => copied.get(path) ?? path }),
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

type RenderedVNode = {
  type: string;
  props: Record<string, unknown>;
  children: unknown[];
};

function findMatchingBrace(source: string, openBraceIndex: number): number {
  let depth = 0;
  let i = openBraceIndex;
  while (i < source.length) {
    const ch = source[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      i += 1;
      while (i < source.length) {
        if (source[i] === "\\") {
          i += 2;
          continue;
        }
        if (quote === "`" && source[i] === "$" && source[i + 1] === "{") {
          i = findMatchingBrace(source, i + 1) + 1;
          continue;
        }
        if (source[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      const nl = source.indexOf("\n", i + 2);
      i = nl === -1 ? source.length : nl + 1;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      i = end === -1 ? source.length : end + 2;
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  throw new Error(`Unclosed brace at ${openBraceIndex}`);
}

function lowerTsxJsx(source: string): string {
  const parseElement = (start: number): { code: string; end: number } | null => {
    if (source.startsWith("<>", start)) {
      const children = parseChildren(start + 2, "");
      return { code: `__h("Fragment", {}, ${children.items.join(", ")})`, end: children.end };
    }
    const tagMatch = /^<([A-Z][A-Za-z0-9]*)\b/.exec(source.slice(start));
    if (!tagMatch) return null;
    const tagName = tagMatch[1];
    let i = start + tagMatch[0].length;
    const propParts: string[] = [];
    let currentObjEntries: string[] = [];
    const flushObj = () => {
      if (currentObjEntries.length > 0) {
        propParts.push(`{ ${currentObjEntries.join(", ")} }`);
        currentObjEntries = [];
      }
    };
    while (i < source.length) {
      while (i < source.length && /\s/.test(source[i])) i += 1;
      if (source.startsWith("/>", i)) {
        flushObj();
        const propsExpr = propParts.length === 0 ? "{}" : propParts.length === 1 ? propParts[0] : `Object.assign({}, ${propParts.join(", ")})`;
        return { code: `__h(${tagName}, ${propsExpr})`, end: i + 2 };
      }
      if (source[i] === ">") {
        flushObj();
        const propsExpr = propParts.length === 0 ? "{}" : propParts.length === 1 ? propParts[0] : `Object.assign({}, ${propParts.join(", ")})`;
        const children = parseChildren(i + 1, tagName);
        const childSuffix = children.items.length > 0 ? `, ${children.items.join(", ")}` : "";
        return { code: `__h(${tagName}, ${propsExpr}${childSuffix})`, end: children.end };
      }
      if (source.startsWith("{...", i)) {
        flushObj();
        const close = findMatchingBrace(source, i);
        propParts.push(lowerTsxJsx(source.slice(i + 4, close)));
        i = close + 1;
        continue;
      }
      const attrMatch = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(source.slice(i));
      if (!attrMatch) throw new Error(`Unexpected JSX attribute near: ${source.slice(i, i + 40)}`);
      const attrName = attrMatch[1];
      i += attrName.length;
      if (source[i] === "=") {
        i += 1;
        if (source[i] === "{") {
          const close = findMatchingBrace(source, i);
          const expr = lowerTsxJsx(source.slice(i + 1, close));
          currentObjEntries.push(`${attrName}: (${expr})`);
          i = close + 1;
        } else if (source[i] === '"' || source[i] === "'") {
          const q = source[i];
          let endQ = i + 1;
          while (endQ < source.length && source[endQ] !== q) {
            if (source[endQ] === "\\") endQ += 2;
            else endQ += 1;
          }
          currentObjEntries.push(`${attrName}: ${source.slice(i, endQ + 1)}`);
          i = endQ + 1;
        } else {
          throw new Error(`Unsupported JSX attribute value near: ${source.slice(i, i + 30)}`);
        }
      } else {
        currentObjEntries.push(`${attrName}: true`);
      }
    }
    throw new Error(`Unclosed JSX opening tag <${tagName}`);
  };

  const parseChildren = (start: number, expectedTag: string): { items: string[]; end: number } => {
    const closeToken = expectedTag ? `</${expectedTag}>` : "</>";
    const items: string[] = [];
    let i = start;
    let textStart = start;
    const flushText = (endIdx: number) => {
      const raw = source.slice(textStart, endIdx);
      const trimmed = raw.replace(/^\s*\n\s*/g, "").replace(/\s*\n\s*$/g, "");
      if (trimmed) items.push(JSON.stringify(trimmed));
    };
    while (i < source.length) {
      if (source.startsWith(closeToken, i)) {
        flushText(i);
        return { items, end: i + closeToken.length };
      }
      if (source[i] === "{") {
        flushText(i);
        const close = findMatchingBrace(source, i);
        const inner = source.slice(i + 1, close).trim();
        if (inner && !/^\/\*[\s\S]*\*\/$/.test(inner)) {
          items.push(`(${lowerTsxJsx(inner)})`);
        }
        i = close + 1;
        textStart = i;
        continue;
      }
      if (source[i] === "<" && (source.startsWith("<>", i) || /^<[A-Z]/.test(source.slice(i)))) {
        flushText(i);
        const childEl = parseElement(i);
        if (!childEl) throw new Error(`Failed to parse child JSX at ${source.slice(i, i + 30)}`);
        items.push(childEl.code);
        i = childEl.end;
        textStart = i;
        continue;
      }
      i += 1;
    }
    throw new Error(`Missing closing tag ${closeToken}`);
  };

  let out = "";
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      const q = ch;
      let j = i + 1;
      while (j < source.length) {
        if (source[j] === "\\") {
          j += 2;
          continue;
        }
        if (q === "`" && source[j] === "$" && source[j + 1] === "{") {
          const close = findMatchingBrace(source, j + 1);
          out += source.slice(i, j + 2) + lowerTsxJsx(source.slice(j + 2, close)) + "}";
          i = close + 1;
          j = i;
          continue;
        }
        if (source[j] === q) {
          j += 1;
          break;
        }
        j += 1;
      }
      out += source.slice(i, j);
      i = j;
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      const nl = source.indexOf("\n", i + 2);
      const end = nl === -1 ? source.length : nl + 1;
      out += source.slice(i, end);
      i = end;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      const endComment = source.indexOf("*/", i + 2);
      const end = endComment === -1 ? source.length : endComment + 2;
      out += source.slice(i, end);
      i = end;
      continue;
    }
    const prev = i > 0 ? source[i - 1] : "";
    if (ch === "<" && !/[A-Za-z0-9_$]/.test(prev) && (source.startsWith("<>", i) || /^<[A-Z][A-Za-z0-9]*\b/.test(source.slice(i)))) {
      const el = parseElement(i);
      if (el) {
        out += el.code;
        i = el.end;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

test("Smart Stack renders native Watch artwork and places the divider at the same height for both code scripts", () => {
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

  // Compile and execute the REAL unmodified ParcelLiveActivityCard component JSX tree:
  const cardSource = readFileSync(new URL("../components/ParcelLiveActivityCard.tsx", import.meta.url), "utf8");
  const bodySlice = cardSource.slice(cardSource.indexOf("export const PIPI_CARD = {")).replace(/^export /gm, "");
  const loweredJsx = lowerTsxJsx(bodySlice);
  const compiledJs = stripTypeScriptTypes(loweredJsx);

  const existingFiles = new Set<string>([
    "/app-group/art/aod_static_coffee_xingbake_hot.png",
    "/app-group/art/aod_static_coffee_xingbake_hot-watch.png",
    "/app-group/art/xingbake.png",
    "/app-group/art/xingbake-watch.png",
  ]);
  const h = (type: string, props: Record<string, unknown>, ...children: unknown[]): RenderedVNode => ({
    type,
    props: props ?? {},
    children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false),
  });

  const renderCard = Function(
    "__h",
    "Button",
    "Circle",
    "HStack",
    "Image",
    "Link",
    "Rectangle",
    "Spacer",
    "Text",
    "VStack",
    "ZStack",
    "MEAL_ARTWORK_TOKENS",
    "PARCEL_LOCK_SCREEN_BOX",
    "PICKUP_CARD_FOREGROUND",
    "parcelCardArtwork",
    "pickupCardAppearance",
    "pickupCardPalette",
    "formatCjkSpacing",
    "parcelPickupSubtitle",
    "Script",
    "FileManager",
    "UIImage",
    "gradient",
    `${compiledJs}\nreturn ParcelLiveActivityCard;`,
  )(
    h,
    "Button",
    "Circle",
    "HStack",
    "Image",
    "Link",
    "Rectangle",
    "Spacer",
    "Text",
    "VStack",
    "ZStack",
    MEAL_ARTWORK_TOKENS,
    PARCEL_LOCK_SCREEN_BOX,
    PICKUP_CARD_FOREGROUND,
    parcelCardArtwork,
    pickupCardAppearance,
    pickupCardPalette,
    formatCjkSpacing,
    parcelPickupSubtitle,
    { directory: "/bundle" },
    { isFileSync: (p: string) => existingFiles.has(p) },
    { fromFile: (p: string) => (existingFiles.has(p) ? { uiImage: p } : null) },
    (_kind: string, spec: unknown) => spec,
  ) as (props: {
    data: ParcelActivityContent;
    imageRoot: string;
    width?: number;
    lockScreen?: boolean;
  }) => RenderedVNode;

  const rawRules = JSON.parse(readFileSync(new URL("../../../pickup-rules.json", import.meta.url), "utf8"));
  const starbucksStyle = resolvePickupVisualStyle(rawRules, {
    brandId: "xingbake",
    productName: "太妃榛果拿铁",
    evidenceText: "热",
  });

  const assertSmartStackTree = (
    title: string,
    code: string,
    codeMetrics: { lineHeight: number; topBlank: number; inkHeight: number; bottomBlank: number },
    expectedLowerGap: number,
  ) => {
    const rootZStack = renderCard({
      data: {
        kind: "meal",
        title,
        location: "海岸城店",
        code,
        mealBrandId: "xingbake",
        mealStyle: starbucksStyle,
      },
      imageRoot: "/app-group/art",
      width: 365,
      lockScreen: true,
    });
    assert.equal(rootZStack.type, "ZStack");
    const bgProp = rootZStack.props.background as { alignment: string; content: RenderedVNode };
    assert.equal(bgProp.alignment, "center");
    const smartStack = bgProp.content;
    assert.equal(smartStack.type, "HStack");
    assert.equal(smartStack.props.spacing, 4.6);
    assert.deepEqual(smartStack.props.padding, { trailing: 10 });

    const [leftColumn, rightColumn] = smartStack.children as [RenderedVNode, RenderedVNode];
    // 1) Left artwork column rendered props: 58pt column, 68pt x 79.56pt cup ZStack, -watch.png cup & 52x52 sticker
    assert.equal(leftColumn.type, "Rectangle");
    const leftFrame = leftColumn.props.frame as { width: number; height: number };
    assert.equal(leftFrame.width, 58, "rendered Watch left column width is 58pt");
    assert.ok(Math.abs(leftFrame.height - 79.56) < 1e-6, "rendered Watch card height is 79.56pt");
    const cupZStack = (leftColumn.props.overlay as { alignment: string; content: RenderedVNode }).content;
    assert.equal(cupZStack.type, "ZStack");
    const cupFrame = cupZStack.props.frame as { width: number; height: number };
    assert.equal(cupFrame.width, 68, "rendered Watch cup artwork width is 68pt");
    assert.ok(Math.abs(cupFrame.height - 79.56) < 1e-6);
    const [cupImage, stickerImage] = cupZStack.children as [RenderedVNode, RenderedVNode];
    assert.equal(cupImage.type, "Image");
    assert.equal(cupImage.props.filePath, "/app-group/art/aod_static_coffee_xingbake_hot-watch.png");
    assert.equal(stickerImage.type, "Image");
    assert.equal(stickerImage.props.filePath, "/app-group/art/xingbake-watch.png");

    // 2) Right text column rendered props (`spacing: 0`, `offset.y`, title `Text`, divider `HStack`, code `Text`):
    assert.equal(rightColumn.type, "VStack");
    assert.equal(rightColumn.props.spacing, 0);
    const textOffsetY = (rightColumn.props.offset as { x: number; y: number }).y;
    const [titleNode, dividerNode, codeNode] = rightColumn.children as [RenderedVNode, RenderedVNode, RenderedVNode];
    assert.equal(titleNode.type, "Text");
    assert.equal(titleNode.props.font, 16);
    assert.deepEqual(titleNode.children, [formatCjkSpacing(title)]);
    const titleFrame = titleNode.props.frame as { height: number; alignment: string };
    assert.deepEqual(titleFrame, { height: 22.4, alignment: "leading" });

    assert.equal(dividerNode.type, "HStack");
    const dividerFrame = dividerNode.props.frame as { minHeight: number; maxHeight: number };
    assert.equal(dividerFrame.minHeight, dividerFrame.maxHeight);
    const renderedRowGap = dividerFrame.minHeight;
    const renderedDividerOffsetY = (dividerNode.props.offset as { x: number; y: number }).y;
    const firstDotHolder = dividerNode.children[0] as RenderedVNode;
    const firstCircle = firstDotHolder.children[0] as RenderedVNode;
    assert.equal(firstCircle.type, "Circle");
    const dotDiameter = (firstCircle.props.frame as { width: number; height: number }).height;
    assert.equal(dotDiameter, 2.7);

    assert.equal(codeNode.type, "Text");
    assert.equal(codeNode.props.font, 29);
    const codeFrame = codeNode.props.frame as { height: number; alignment: string };
    assert.deepEqual(codeFrame, { height: codeMetrics.lineHeight, alignment: "leading" });
    assert.deepEqual(codeNode.children, [code]);

    // 3) Reconstruct the 4 optical whitespace bands strictly from the rendered component props:
    const titleTopBlank = 3.696;
    const titleInk = 15.056;
    const titleBotBlank = 3.648;
    const cardHeight = leftFrame.height;
    const vstackHeight = titleFrame.height + renderedRowGap + codeFrame.height;
    const vstackTop = (cardHeight - vstackHeight) / 2 + textOffsetY;
    const dividerCenter = vstackTop + titleFrame.height + renderedRowGap / 2 + renderedDividerOffsetY;
    const topBand = vstackTop + titleTopBlank;
    const upperGap = titleBotBlank + (renderedRowGap - dotDiameter) / 2 + renderedDividerOffsetY;
    const lowerGap = (renderedRowGap - dotDiameter) / 2 - renderedDividerOffsetY + codeMetrics.topBlank;
    const bottomBand = cardHeight - (vstackTop + vstackHeight) + codeMetrics.bottomBlank;

    assert.ok(Math.abs(dividerCenter - 36.794) < 1e-3, `expected the numeric reference divider at 36.794, got ${dividerCenter}`);
    assert.ok(Math.abs(topBand - 12.2328) < 1e-3);
    assert.ok(Math.abs(upperGap - 8.1552) < 1e-3);
    assert.ok(Math.abs(lowerGap - expectedLowerGap) < 1e-3);
    assert.ok(Math.abs(topBand / 3 - upperGap / 2) < 1e-9);
    assert.ok(Math.abs(bottomBand / 3 - lowerGap / 2) < 1e-9);
    assert.ok(Math.abs(topBand + titleInk + upperGap + dotDiameter + lowerGap + codeMetrics.inkHeight + bottomBand - cardHeight) < 1e-9);
  };

  for (const title of ["拿铁", "手冲·哥伦比亚白山瑰夏"]) {
    for (const code of ["A018", "472"]) {
      assertSmartStackTree(title, code,
        { lineHeight: 34.154, topBlank: 7.307, inkHeight: 21.028, bottomBlank: 5.819 }, 8.1552);
    }
    for (const code of ["96.笑一个吧", "待核销"]) {
      assertSmartStackTree(title, code,
        { lineHeight: 40.6, topBlank: 6.699, inkHeight: 27.173, bottomBlank: 6.728 }, 5.6972);
    }
  }
});

// 2026-12-08: the App Group artwork folder keeps its name across app updates. prepareArtwork used to skip every file
// that already existed there, so an image changed by an update never reached a Live Activity. These cases drive the
// real prepareArtwork against a byte-level file mock whose copy and rename reject an existing destination.
function artworkHarness(staged: Record<string, string>, missingSources: readonly string[] = []) {
  const files = new Map(Object.entries(staged));
  const calls: string[] = [];
  const bundled = (path: string) => path.startsWith("/bundle/assets/") && !missingSources.some(name => path.endsWith(`/${name}`));
  const bytes = (path: string) => {
    if (files.has(path)) return files.get(path)!;
    if (bundled(path)) return `bundled ${path.slice(path.lastIndexOf("/") + 1)} 1.0.4`;
    throw new Error(`ENOENT ${path}`);
  };
  const FileManager = {
    appGroupDocumentsDirectory: "/app-group",
    createDirectorySync: () => {},
    existsSync: (path: string) => files.has(path) || bundled(path),
    isFileSync: (path: string) => files.has(path) || bundled(path),
    statSync: (path: string) => ({ type: "file", size: Buffer.byteLength(bytes(path)) }),
    readAsDataSync: (path: string) => {
      const value = bytes(path);
      return { toBase64String: () => Buffer.from(value).toString("base64") };
    },
    copyFileSync: (from: string, to: string) => {
      calls.push(`copy ${from} ${to}`);
      if (files.has(to)) throw new Error("copy rejected: destination exists");
      files.set(to, bytes(from));
    },
    removeSync: (path: string) => {
      calls.push(`remove ${path}`);
      files.delete(path);
    },
    renameSync: (from: string, to: string) => {
      calls.push(`rename ${from} ${to}`);
      if (!files.has(from) || files.has(to)) throw new Error("rename rejected");
      files.set(to, files.get(from)!);
      files.delete(from);
    },
  };
  const serviceSource = ["parcel-activity-action", "parcel-live-activity"]
    .map((name) =>
      stripTypeScriptTypes(readFileSync(new URL(`../services/${name}.ts`, import.meta.url), "utf8"), { mode: "transform" })
        .replace(/^import[\s\S]*?;\n/gm, "")
        .replace(/^export /gm, ""),
    )
    .join("\n");
  const { prepareArtwork } = runInNewContext(`${serviceSource}\n({ prepareArtwork });`, {
    Path: { join: (...parts: string[]) => parts.join("/") },
    Script: { directory: "/bundle" },
    Date: { now: () => 2_000 },
    FileManager,
    PARCEL_ACTIVITY_ART: "art",
    PARCEL_LOCK_SCREEN_BOX,
    parcelCardArtwork,
  }) as { prepareArtwork: (content: ParcelActivityContent) => void };
  return { files, calls, prepareArtwork };
}

const syntheticPickup: ParcelActivityContent = {
  kind: "pickup", platform: "cainiao", title: "示例商品", location: "示例驿站", code: "1-2-3001",
};
const bundledBox = "bundled box.png 1.0.4";

test("Live Activity artwork: a staged file with different bytes is replaced by the bundled image", () => {
  const { files, calls, prepareArtwork } = artworkHarness({ "/app-group/art/box.png": "box.png from 1.0.3, longer" });
  prepareArtwork(syntheticPickup);
  assert.equal(files.get("/app-group/art/box.png"), bundledBox);
  assert.ok(calls.includes("remove /app-group/art/box.png"), "the old file is removed right before the rename");
  assert.ok(calls.some(call => /^rename \/app-group\/art\/box\.png\.pending-\S+ \/app-group\/art\/box\.png$/.test(call)),
    "the new bytes arrive through a temporary file in the same folder");
  assert.deepEqual([...files.keys()].filter(path => path.includes(".pending-")), [], "no temporary file is left behind");

  // The same size with other bytes is compared by content.
  const sameSize = artworkHarness({ "/app-group/art/box.png": bundledBox.replace("1.0.4", "1.0.3") });
  sameSize.prepareArtwork(syntheticPickup);
  assert.equal(sameSize.files.get("/app-group/art/box.png"), bundledBox);
});

test("Live Activity artwork: an identical staged file is not copied or renamed", () => {
  const staged = Object.fromEntries(["box.png", PARCEL_LOCK_SCREEN_BOX, "island-platform-cainiao.png", "cainiao.png"]
    .map(name => [`/app-group/art/${name}`, `bundled ${name} 1.0.4`]));
  const { calls, prepareArtwork } = artworkHarness(staged);
  prepareArtwork(syntheticPickup);
  assert.deepEqual(calls, []);
});

test("Live Activity artwork: a missing staged file is copied", () => {
  const { files, calls, prepareArtwork } = artworkHarness({});
  prepareArtwork(syntheticPickup);
  for (const name of ["box.png", PARCEL_LOCK_SCREEN_BOX, "island-platform-cainiao.png", "cainiao.png"]) {
    assert.equal(files.get(`/app-group/art/${name}`), `bundled ${name} 1.0.4`);
  }
  assert.equal(calls.filter(call => call.startsWith("remove ")).length, 0, "nothing is removed when nothing was staged");
});

test("Live Activity artwork: a meal without a bundled brand mark skips the mark and stages the rest", () => {
  const meal: ParcelActivityContent = {
    kind: "meal", title: "示例拿铁", location: "示例门店", code: "A101", mealBrandId: "synthetic-brand",
    mealStyle: { artworkAsset: "aod_static_coffee_synthetic_hot.webp" } as ParcelActivityContent["mealStyle"],
  };
  const { files, calls, prepareArtwork } = artworkHarness({}, ["brand-synthetic-brand.png"]);
  prepareArtwork(meal);
  assert.equal(files.has("/app-group/art/brand-synthetic-brand.png"), false);
  assert.ok(!calls.some(call => call.includes("brand-synthetic-brand.png")), "the missing mark is never copied");
  assert.equal(files.get("/app-group/art/aod_static_coffee_synthetic_hot.png"),
    "bundled aod_static_coffee_synthetic_hot.png 1.0.4");
  assert.equal(files.get("/app-group/art/box.png"), bundledBox);
});

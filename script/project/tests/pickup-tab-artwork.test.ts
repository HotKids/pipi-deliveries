import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import { MEAL_ARTWORK_TOKENS, PICKUP_STICKER_ENTRANCE } from "../components/pickup-card-tokens.generated";
import { MEAL_ARTWORK_FRAME_ENDS } from "../services/meal/artwork-motion.generated";
import { createPickupAnimationGate } from "../services/parcel-pickup";

/**
 * I11-9 (`AGENTS.md` §6 root-cause verification note):
 * Physical iPhone / live Scripting device check was run first (`system_profiler SPUSBDataType` — no iOS USB device
 * mounted/reachable on this Mac). Because no live iOS Scripting host is attached, the root cause in `PickupTabArtwork`
 * introduced in `2325b4f5` (`0.9.43`):
 *   1. `visible.current` gated both `useEffect([autoPlay])` and `useEffect([replayRequest])` on child `ZStack.onAppear`
 *      events that Scripting does not reliably forward when switching tabs back to `待取`; and
 *   2. `showStaticSticker` (`Boolean(logo && (!autoPlay || !playback || atlas === null))`) hid the static cup sticker
 *      whenever `autoPlay && playback` was true and frames were cached/pending, even when no animation was playing or
 *      scheduled — leaving a blank logo-less cup on screen until card reconstruction
 * is reproduced and verified deterministically below by executing `PickupTabArtwork`'s state machine directly across
 * the exact missing-`onAppear` tab-switch, foreground-return, and tap-replay sequences.
 */

type ArtworkRenderSnapshot = {
  keepStaticUnderlay: boolean;
  still: { asset: string } | undefined;
  logo: { asset: string } | null;
  showStaticSticker: boolean;
  showCanvas: boolean;
  appearance: number;
  atlas: unknown;
  handleAppear?: () => void;
  handleDisappear?: () => void;
  handOff: () => void;
};

type ArtworkProps = {
  baseAsset: string;
  logoAsset?: string;
  logoSize: number;
  logoX: number;
  logoY: number;
  playback?: {
    path: string;
    pixelScale: number;
    frameEnds: readonly number[];
    stickerDelay: number;
    firstVisibleFrame?: number;
  };
  autoPlay: boolean;
  tabVisible?: boolean;
  isTabVisible?: () => boolean;
  canScrollOffScreen?: () => boolean;
  onViewportAppear?: () => void;
  playOnMount: boolean;
  replayRequest: number;
};

function createPickupArtworkHarness(options?: { failAtlasPaths?: ReadonlySet<string> }) {
  const source = readFileSync(new URL("../components/PickupTabCard.tsx", import.meta.url), "utf8");
  const constStart = source.indexOf("const PLAYBACK_START_DELAY_MS");
  const cacheStart = source.indexOf("const ATLAS_CACHE_SLOTS");
  const easeStart = source.indexOf("function stickerEase(");
  const artworkStart = source.indexOf("function PickupTabArtwork(");
  const returnStart = source.indexOf("  return (\n    <ZStack alignment=\"topLeading\"", artworkStart);
  assert.ok(
    constStart > 0 && cacheStart > constStart && easeStart > cacheStart && artworkStart > easeStart && returnStart > artworkStart,
    "located PickupTabArtwork and atlas cache slices in components/PickupTabCard.tsx",
  );

  const delaySlice = stripTypeScriptTypes(source.slice(constStart, source.indexOf("\n", constStart) + 1));
  const cacheAndEaseSlice = stripTypeScriptTypes(source.slice(cacheStart, source.indexOf("function AnimatedPickupArtwork(", easeStart)));
  const artworkHeadSlice = stripTypeScriptTypes(
    `${source.slice(artworkStart, returnStart)}\n` +
      `  return { keepStaticUnderlay, still, logo, showStaticSticker, showCanvas, appearance, atlas, handleAppear, handleDisappear, handOff: () => setCanvasHandedOff(true) };\n}`,
  );

  let nowMs = 0;
  let nextTimerId = 1;
  const timers = new Map<number, { runAt: number; fn: () => void }>();

  const setTimeoutMock = (fn: () => void, delay = 0): number => {
    const id = nextTimerId++;
    timers.set(id, { runAt: nowMs + Math.max(0, delay), fn });
    return id;
  };
  const clearTimeoutMock = (id: number | undefined): void => {
    if (id !== undefined) timers.delete(id);
  };

  type HookSlot =
    | { kind: "state"; value: unknown }
    | { kind: "ref"; ref: { current: unknown } }
    | { kind: "effect"; deps: readonly unknown[] | undefined; cleanup?: () => void };

  const slots: HookSlot[] = [];
  let cursor = 0;
  let dirty = false;
  let pendingEffects: Array<{ index: number; fn: () => void | (() => void); deps: readonly unknown[] | undefined }> = [];

  const useStateMock = <T>(initial: T | (() => T)): [T, (updater: T | ((prev: T) => T)) => void] => {
    const idx = cursor++;
    if (!slots[idx]) {
      const value = typeof initial === "function" ? (initial as () => T)() : initial;
      slots[idx] = { kind: "state", value };
    }
    const slot = slots[idx] as { kind: "state"; value: T };
    const setter = (updater: T | ((prev: T) => T)) => {
      const next = typeof updater === "function" ? (updater as (prev: T) => T)(slot.value) : updater;
      if (!Object.is(next, slot.value)) {
        slot.value = next;
        dirty = true;
      }
    };
    return [slot.value, setter];
  };

  const useRefMock = <T>(initial: T): { current: T } => {
    const idx = cursor++;
    if (!slots[idx]) {
      slots[idx] = { kind: "ref", ref: { current: initial } };
    }
    return (slots[idx] as { kind: "ref"; ref: { current: T } }).ref;
  };

  const useEffectMock = (fn: () => void | (() => void), deps?: readonly unknown[]) => {
    const idx = cursor++;
    if (!slots[idx]) {
      slots[idx] = { kind: "effect", deps: undefined };
    }
    pendingEffects.push({ index: idx, fn, deps });
  };

  const bundledImageMock = (asset?: string) => (asset ? { asset } : undefined);
  const failPaths = options?.failAtlasPaths ?? new Set<string>();

  const compiled = Function(
    "FileManager",
    "UIImage",
    "Script",
    "PICKUP_STICKER_ENTRANCE",
    "useState",
    "useRef",
    "useEffect",
    "setTimeout",
    "clearTimeout",
    "bundledImage",
    `${delaySlice}\n${cacheAndEaseSlice}\n${artworkHeadSlice}\nreturn { PickupTabArtwork, loadArtworkAtlas, cachedArtworkAtlas, stickerEase, stickerRotation };`,
  )(
    {
      readAsData: async (path: string) => {
        if ([...failPaths].some((bad) => path.endsWith(bad))) throw new Error("decode failed");
        return path;
      },
    },
    { fromData: (data: string) => ({ atlasData: data }) },
    { directory: "/synthetic" },
    PICKUP_STICKER_ENTRANCE,
    useStateMock,
    useRefMock,
    useEffectMock,
    setTimeoutMock,
    clearTimeoutMock,
    bundledImageMock,
  ) as {
    PickupTabArtwork: (props: ArtworkProps) => ArtworkRenderSnapshot;
    loadArtworkAtlas: (path: string) => Promise<unknown>;
    cachedArtworkAtlas: (path: string) => unknown;
    stickerEase: (progress: number) => number;
    stickerRotation: (elapsed: number) => number;
  };

  let latestProps!: ArtworkProps;
  let latestSnapshot!: ArtworkRenderSnapshot;

  function renderOnly(props: ArtworkProps): ArtworkRenderSnapshot {
    latestProps = props;
    cursor = 0;
    dirty = false;
    pendingEffects = [];
    latestSnapshot = compiled.PickupTabArtwork(props);
    return latestSnapshot;
  }

  function flushEffects() {
    let guard = 0;
    while (pendingEffects.length > 0 || dirty) {
      if (++guard > 25) throw new Error("Effect loop exceeded guard");
      const batch = pendingEffects;
      pendingEffects = [];
      for (const item of batch) {
        const slot = slots[item.index] as { kind: "effect"; deps: readonly unknown[] | undefined; cleanup?: () => void };
        const changed =
          !item.deps ||
          !slot.deps ||
          item.deps.length !== slot.deps.length ||
          item.deps.some((val, i) => !Object.is(val, slot.deps![i]));
        if (changed) {
          slot.cleanup?.();
          slot.deps = item.deps;
          const cleanup = item.fn();
          slot.cleanup = typeof cleanup === "function" ? cleanup : undefined;
        }
      }
      if (dirty) {
        renderOnly(latestProps);
      }
    }
  }

  async function flushMicrotasks() {
    for (let i = 0; i < 8; i++) {
      await Promise.resolve();
    }
  }

  async function renderAndCommit(props: ArtworkProps): Promise<ArtworkRenderSnapshot> {
    renderOnly(props);
    flushEffects();
    await flushMicrotasks();
    if (dirty) {
      renderOnly(latestProps);
      flushEffects();
    }
    return latestSnapshot;
  }

  async function advanceTimersBy(ms: number): Promise<ArtworkRenderSnapshot> {
    const target = nowMs + ms;
    while (true) {
      let earliestId: number | undefined;
      let earliestTime = Infinity;
      for (const [id, entry] of timers) {
        if (entry.runAt <= target && entry.runAt < earliestTime) {
          earliestTime = entry.runAt;
          earliestId = id;
        }
      }
      if (earliestId === undefined) break;
      const entry = timers.get(earliestId)!;
      timers.delete(earliestId);
      nowMs = entry.runAt;
      entry.fn();
      await flushMicrotasks();
      if (dirty) {
        renderOnly(latestProps);
        flushEffects();
      }
    }
    nowMs = target;
    return latestSnapshot;
  }

  function unmount() {
    for (const slot of slots) {
      if (slot.kind === "effect") slot.cleanup?.();
    }
  }

  return {
    ...compiled,
    renderOnly,
    flushEffects,
    renderAndCommit,
    advanceTimersBy,
    getSnapshot: () => latestSnapshot,
    pendingTimerCount: () => timers.size,
    unmount,
  };
}

const MEAL_CUP_PLAYBACK = {
  path: "meal-pickup/aod_static_coffee_common_cold-frames.png",
  pixelScale: 2,
  frameEnds: MEAL_ARTWORK_FRAME_ENDS["aod_static_coffee_common_cold.png"]!,
  stickerDelay: PICKUP_STICKER_ENTRANCE.mealDelay,
};

function mealProps(
  autoPlay: boolean,
  replayRequest = 0,
  visibility?: {
    tabVisible?: boolean;
    isTabVisible?: () => boolean;
    canScrollOffScreen?: () => boolean;
    onViewportAppear?: () => void;
  },
): ArtworkProps {
  return {
    baseAsset: "meal-pickup/aod_static_coffee_common_cold.png",
    logoAsset: "meal-pickup/peetscoffee.png",
    logoSize: MEAL_ARTWORK_TOKENS.stickerSize,
    logoX: MEAL_ARTWORK_TOKENS.logoX,
    logoY: MEAL_ARTWORK_TOKENS.logoY,
    playback: MEAL_CUP_PLAYBACK,
    autoPlay,
    tabVisible: visibility?.tabVisible,
    isTabVisible: visibility?.isTabVisible,
    canScrollOffScreen: visibility?.canScrollOffScreen,
    onViewportAppear: visibility?.onViewportAppear,
    playOnMount: false,
    replayRequest,
  };
}

test("I11-9: switching away from 待取 tab and back WITHOUT child onAppear replays cup sticker animation, and static sticker shows whenever not playing", async () => {
  const harness = createPickupArtworkHarness();

  // Pre-cache cup frames so we also exercise the exact cached-atlas branch that previously hid the static sticker.
  await harness.loadArtworkAtlas(MEAL_CUP_PLAYBACK.path);
  assert.ok(harness.cachedArtworkAtlas(MEAL_CUP_PLAYBACK.path), "cup animation atlas is warm in cache");

  let pageAnimate = false;
  const gate = createPickupAnimationGate((next) => {
    pageAnimate = next;
  });

  // 1) Initial PickupPage render before page onAppear (`animate = false`, cached atlas):
  // Static cup AND static brand sticker are BOTH visible on first paint (never a blank cup!).
  let snap = await harness.renderAndCommit(mealProps(pageAnimate, 0));
  assert.equal(snap.showCanvas, false);
  assert.equal(snap.keepStaticUnderlay, true);
  assert.equal(snap.still?.asset, "meal-pickup/aod_static_coffee_common_cold.png");
  assert.equal(snap.showStaticSticker, true, "static cup sticker is visible before playback starts even when frames are cached");

  // Also verify first synchronous render frame when `autoPlay` flips `true` BEFORE `useEffect` arms timer:
  gate.setVisible(true);
  assert.equal(pageAnimate, true);
  const firstPaintBeforeEffect = harness.renderOnly(mealProps(pageAnimate, 0));
  assert.equal(firstPaintBeforeEffect.showCanvas, false);
  assert.equal(firstPaintBeforeEffect.showStaticSticker, true, "first paint before effect schedules timer never shows a blank cup");

  // Commit effect -> timer armed (`PLAYBACK_START_DELAY_MS = 200ms`), then advance 200ms -> initial animation plays!
  harness.flushEffects();
  assert.equal(harness.pendingTimerCount(), 1);
  snap = await harness.advanceTimersBy(200);
  assert.equal(snap.showCanvas, true, "initial entrance animation starts on page visibility without needing child onAppear");
  assert.equal(snap.appearance, 0);
  snap.handOff();
  snap = await harness.renderAndCommit(mealProps(pageAnimate, 0));
  assert.equal(snap.keepStaticUnderlay, false, "static underlay hands off once TimelineCanvas draws first frame");

  // 2) User switches away from 待取 tab (`PickupPage` `onDisappear` -> `animate: false`, plus child `onDisappear`):
  gate.setVisible(false);
  assert.equal(pageAnimate, false);
  snap.handleDisappear?.();
  snap = await harness.renderAndCommit(mealProps(pageAnimate, 0));
  assert.equal(snap.showCanvas, false);
  assert.equal(snap.keepStaticUnderlay, true);
  assert.equal(snap.showStaticSticker, true, "static cup sticker is visible immediately when leaving 待取 tab");

  // 3) User switches BACK to 待取 tab (`PickupPage` `onAppear` -> `animate: true`),
  //    WITHOUT Scripting firing child `ZStack.onAppear` (`handleAppear` is NOT called!):
  gate.setVisible(true);
  assert.equal(pageAnimate, true);
  snap = await harness.renderAndCommit(mealProps(pageAnimate, 0));
  assert.equal(harness.pendingTimerCount(), 1, "page-level animate=true schedules replay without child onAppear");
  snap = await harness.advanceTimersBy(200);
  assert.equal(snap.showCanvas, true, "cup sticker entrance animation replays on returning to 待取 tab without child onAppear");
  assert.equal(snap.appearance, 1, "appearance key increments so AnimatedPickupArtwork restarts from frame 0");

  // 4) App goes to background and returns to foreground while on 待取 tab, again without child `onAppear`:
  gate.setSceneActive(false);
  assert.equal(pageAnimate, false);
  snap = await harness.renderAndCommit(mealProps(pageAnimate, 0));
  assert.equal(snap.showCanvas, false);
  assert.equal(snap.showStaticSticker, true, "static cup sticker is visible while paused in background");

  gate.setSceneActive(true);
  assert.equal(pageAnimate, true);
  snap = await harness.renderAndCommit(mealProps(pageAnimate, 0));
  snap = await harness.advanceTimersBy(200);
  assert.equal(snap.showCanvas, true);
  assert.equal(snap.appearance, 2, "foreground return replays animation from frame 0");

  harness.unmount();
  gate.dispose();
});

test("I11-9: tapping card (`replayRequest` increment) ALWAYS replays immediately even without child onAppear, and cancelled/failed playback never shows a blank cup", async () => {
  const harness = createPickupArtworkHarness();
  await harness.loadArtworkAtlas(MEAL_CUP_PLAYBACK.path);

  // Enter tab, let initial playback run, then simulate child `onDisappear` (e.g. list row scrolled off-screen and back
  // without Scripting firing child `onAppear`) while `autoPlay` remains `true` and atlas is cached!
  let snap = await harness.renderAndCommit(mealProps(true, 0));
  snap = await harness.advanceTimersBy(200);
  assert.equal(snap.showCanvas, true);
  assert.equal(snap.appearance, 0);

  snap.handleDisappear?.();
  snap = await harness.renderAndCommit(mealProps(true, 0));
  assert.equal(snap.showCanvas, false, "disappear stopped active canvas");
  assert.equal(
    snap.showStaticSticker,
    true,
    "even with autoPlay=true and cached frames, when animation is neither playing nor scheduled, static cup sticker is shown (never a blank cup!)",
  );

  // User taps the card (`replayRequest: 0 -> 1`) WITHOUT `handleAppear` ever firing:
  snap = await harness.renderAndCommit(mealProps(true, 1));
  assert.equal(snap.showCanvas, true, "tap replay starts immediately without waiting 200ms or requiring child onAppear");
  assert.equal(snap.appearance, 1, "tap increments appearance to replay entrance & cup sticker animation");

  // Tapping again (`replayRequest: 1 -> 2`) on a non-autoPlay card (e.g. second card in list or preview card in Settings):
  snap = await harness.renderAndCommit(mealProps(false, 1));
  assert.equal(snap.showCanvas, false);
  assert.equal(snap.showStaticSticker, true, "non-autoPlay card displays static sticker");
  snap = await harness.renderAndCommit(mealProps(false, 2));
  assert.equal(snap.showCanvas, true, "tapping non-autoPlay card replays immediately");
  assert.equal(snap.appearance, 2);

  harness.unmount();

  // Failed atlas decode (`atlas === null`) falls back cleanly to static cup + static sticker:
  const failingHarness = createPickupArtworkHarness({ failAtlasPaths: new Set([MEAL_CUP_PLAYBACK.path]) });
  let failedSnap = await failingHarness.renderAndCommit(mealProps(true, 0));
  failedSnap = await failingHarness.advanceTimersBy(200);
  assert.equal(failedSnap.atlas, null);
  assert.equal(failedSnap.showCanvas, false);
  assert.equal(failedSnap.showStaticSticker, true, "failed atlas decode renders static cup sticker");
  failingHarness.unmount();

  // Verify approved cup sticker entrance curve & tokens (`docs/EXPRESS_PICKUP_CARD_PLAN.md`) remain intact:
  assert.equal(PICKUP_STICKER_ENTRANCE.mealDelay, 367);
  assert.equal(PICKUP_STICKER_ENTRANCE.parcelDelay, 1250);
  assert.equal(PICKUP_STICKER_ENTRANCE.duration, 600);
  assert.equal(PICKUP_STICKER_ENTRANCE.alphaDuration, 500);
  assert.deepEqual(PICKUP_STICKER_ENTRANCE.rotationDegrees, [4, -4, 3, -1, 0]);
  assert.deepEqual(PICKUP_STICKER_ENTRANCE.rotationIntervals, [183, 200, 150, 67]);
  assert.ok(harness.stickerEase(0) < 1e-9);
  assert.equal(harness.stickerEase(1), 1);
  assert.equal(harness.stickerRotation(600), 0);
});

test("I13-3, I14-4 & N-22: tab-switch vs scroll-offscreen works under BOTH disappear event orders (including microtask drain before parent onDisappear) and restores immediate flick + tab-switch scroll-back replay", async () => {
  const cardSource = readFileSync(new URL("../components/PickupTabCard.tsx", import.meta.url), "utf8");
  const pageSource = readFileSync(new URL("../pages/PickupPage.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(cardSource, /OFF_SCREEN_DWELL_MS|offScreenTimer/, "50ms timer heuristic removed in favor of page-driven tab visibility");
  assert.doesNotMatch(cardSource, /Promise\.resolve\(\)\.then/, "microtask race removed in favor of commit-phase tracking (N-22)");
  assert.match(pageSource, /\btabVisible=\{/, "PickupPage passes explicit tabVisible state to PickupTabCard");
  assert.match(pageSource, /\bisTabVisible=\{/, "PickupPage passes synchronous isTabVisible reader to PickupTabCard");

  const harness = createPickupArtworkHarness();
  await harness.loadArtworkAtlas(MEAL_CUP_PLAYBACK.path);

  let tabVisibleRef = true;
  let pageAnimate = true;
  const gate = createPickupAnimationGate((next) => {
    pageAnimate = next;
  });
  gate.setVisible(true);
  const vis = () => ({ tabVisible: tabVisibleRef, isTabVisible: () => tabVisibleRef });

  // 1) Initial entrance playback on screen (`appearance = 0`):
  let snap = await harness.renderAndCommit(mealProps(pageAnimate, 0, vis()));
  snap = await harness.advanceTimersBy(200);
  assert.equal(snap.showCanvas, true);
  assert.equal(snap.appearance, 0);

  // 2) User scrolls down on 待取 tab so Card #1 leaves the viewport (`handleDisappear` fires while `tabVisible === true`),
  //    then switches away from 待取 tab (`tabVisible = false`) and back (`tabVisible = true`):
  snap.handleDisappear?.();
  assert.equal(harness.pendingTimerCount(), 0, "no wall-clock dwell timer is armed on handleDisappear");
  snap = await harness.renderAndCommit(mealProps(pageAnimate, 0, vis()));
  assert.equal(snap.showCanvas, false);
  assert.equal(snap.showStaticSticker, true);

  tabVisibleRef = false;
  gate.setVisible(false);
  snap = await harness.renderAndCommit(mealProps(pageAnimate, 0, vis()));
  assert.equal(snap.showCanvas, false);

  tabVisibleRef = true;
  gate.setVisible(true);
  snap = await harness.renderAndCommit(mealProps(pageAnimate, 0, vis()));
  assert.equal(harness.pendingTimerCount(), 0, "off-screen card does NOT schedule playback while scrolled off-screen");
  snap = await harness.advanceTimersBy(300);
  assert.equal(snap.showCanvas, false, "off-screen card never plays animation off-screen");
  assert.equal(snap.showStaticSticker, true);
  assert.equal(snap.appearance, 0, "appearance counter was not wasted off-screen");

  // 3) User scrolls back up to Card #1 -> SwiftUI fires `onAppear` (`handleAppear`) -> replays from frame 0!
  snap.handleAppear?.();
  assert.equal(harness.pendingTimerCount(), 1, "scrolling back onto screen schedules entrance playback");
  snap = await harness.advanceTimersBy(200);
  assert.equal(snap.showCanvas, true, "animation plays when scrolled back onto screen");
  assert.equal(snap.appearance, 1, "appearance increments to replay from frame 0");

  // 4) Event Order A: Parent `PickupPage.onDisappear` fires FIRST (`tabVisibleRef = false`), then child `handleDisappear`:
  tabVisibleRef = false;
  gate.setVisible(false);
  snap.handleDisappear?.();
  await harness.advanceTimersBy(250);
  snap = await harness.renderAndCommit(mealProps(pageAnimate, 0, vis()));
  assert.equal(harness.pendingTimerCount(), 0);

  tabVisibleRef = true;
  gate.setVisible(true);
  snap = await harness.renderAndCommit(mealProps(pageAnimate, 0, vis()));
  assert.equal(harness.pendingTimerCount(), 1, "Order A (parent onDisappear first): replays on tab return");
  snap = await harness.advanceTimersBy(200);
  assert.equal(snap.showCanvas, true);
  assert.equal(snap.appearance, 2);

  // 5) Event Order B (N-22): Child `handleDisappear` fires FIRST in its own bridge callback (and microtasks drain!)
  //    BEFORE `PickupPage.onDisappear` sets `tabVisibleRef = false`:
  snap.handleDisappear?.();
  await Promise.resolve();
  await Promise.resolve();
  tabVisibleRef = false;
  gate.setVisible(false);
  snap = await harness.renderAndCommit(mealProps(pageAnimate, 0, vis()));
  assert.equal(harness.pendingTimerCount(), 0);

  tabVisibleRef = true;
  gate.setVisible(true);
  snap = await harness.renderAndCommit(mealProps(pageAnimate, 0, vis()));
  assert.equal(harness.pendingTimerCount(), 1, "Order B (child onDisappear + microtask drain before parent onDisappear): replays on tab return");
  snap = await harness.advanceTimersBy(200);
  assert.equal(snap.showCanvas, true);
  assert.equal(snap.appearance, 3);

  // 6) Restored deleted scenario (N-22): even if user flicks Card #1 off-screen AND switches tabs in the exact same turn
  //    before any intermediate commit, returning to the tab and scrolling back up (`handleAppear`) STILL replays from frame 0!
  snap.handleDisappear?.();
  tabVisibleRef = false;
  gate.setVisible(false);
  await harness.renderAndCommit(mealProps(pageAnimate, 0, vis()));
  tabVisibleRef = true;
  gate.setVisible(true);
  await harness.renderAndCommit(mealProps(pageAnimate, 0, vis()));
  snap = await harness.advanceTimersBy(200);
  assert.equal(snap.showCanvas, true);
  assert.equal(snap.appearance, 4);
  snap.handleAppear?.();
  snap = await harness.advanceTimersBy(200);
  assert.equal(snap.showCanvas, true);
  assert.equal(snap.appearance, 5, "scrolling back onto screen after immediate same-turn tab switch replays from frame 0");

  harness.unmount();
  gate.dispose();
});

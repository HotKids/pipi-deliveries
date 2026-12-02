import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import { MEAL_ARTWORK_TOKENS, PICKUP_STICKER_ENTRANCE } from "../components/pickup-card-tokens.generated";
import { MEAL_ARTWORK_FRAME_ENDS } from "../services/meal/artwork-motion.generated";
import { createPickupAnimationGate } from "../services/parcel-pickup";

type ArtworkSnapshot = {
  keepStaticUnderlay: boolean;
  still: { asset: string } | undefined;
  logo: { asset: string } | null;
  showStaticSticker: boolean;
  showCanvas: boolean;
  appearance: number;
  atlas: unknown;
  playbackReady: boolean;
  playbackScheduled: boolean;
  handleAppear?: () => void;
  handleDisappear?: () => void;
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
  playOnMount: boolean;
  replayRequest: number;
};

const MEAL_CUP_PLAYBACK = {
  path: "meal-pickup/aod_static_coffee_common_cold-frames.png",
  pixelScale: 2,
  frameEnds: MEAL_ARTWORK_FRAME_ENDS["aod_static_coffee_common_cold.png"],
  stickerDelay: PICKUP_STICKER_ENTRANCE.mealDelay,
};

function createHarness(options?: { asyncAtlasDelayMs?: number }) {
  const source = readFileSync(new URL("../components/PickupTabCard.tsx", import.meta.url), "utf8");
  const constStart = source.indexOf("const PLAYBACK_START_DELAY_MS");
  const cacheStart = source.indexOf("const ATLAS_CACHE_SLOTS");
  const easeStart = source.indexOf("function stickerEase(");
  const artworkStart = source.indexOf("function PickupTabArtwork(");
  const returnStart = source.indexOf("  return (\n    <ZStack alignment=\"topLeading\"", artworkStart);
  assert.ok(constStart > 0 && cacheStart > constStart && easeStart > cacheStart && artworkStart > easeStart && returnStart > artworkStart);

  const delaySlice = stripTypeScriptTypes(source.slice(constStart, source.indexOf("\n", constStart) + 1));
  const cacheAndEaseSlice = stripTypeScriptTypes(source.slice(cacheStart, source.indexOf("function AnimatedPickupArtwork(", easeStart)));
  const artworkHeadSlice = stripTypeScriptTypes(
    `${source.slice(artworkStart, returnStart)}\n` +
      `  return { keepStaticUnderlay, still, logo, showStaticSticker, showCanvas, appearance, atlas, playbackReady, playbackScheduled, handleAppear, handleDisappear };\n}`,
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
  let latestProps!: ArtworkProps;
  let latestSnapshot!: ArtworkSnapshot;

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
    if (!slots[idx]) slots[idx] = { kind: "ref", ref: { current: initial } };
    return (slots[idx] as { kind: "ref"; ref: { current: T } }).ref;
  };

  const useEffectMock = (fn: () => void | (() => void), deps?: readonly unknown[]) => {
    const idx = cursor++;
    if (!slots[idx]) slots[idx] = { kind: "effect", deps: undefined };
    pendingEffects.push({ index: idx, fn, deps });
  };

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
    `${delaySlice}\n${cacheAndEaseSlice}\n${artworkHeadSlice}\nreturn { PickupTabArtwork, loadArtworkAtlas };`,
  )(
    {
      readAsData: (path: string) =>
        options?.asyncAtlasDelayMs
          ? new Promise<string>((resolve) => {
              setTimeoutMock(() => resolve(path), options.asyncAtlasDelayMs);
            })
          : Promise.resolve(path),
    },
    { fromData: (data: string) => ({ atlasData: data }) },
    { directory: "/synthetic" },
    PICKUP_STICKER_ENTRANCE,
    useStateMock,
    useRefMock,
    useEffectMock,
    setTimeoutMock,
    clearTimeoutMock,
    (asset?: string) => (asset ? { asset } : undefined),
  ) as {
    PickupTabArtwork: (props: ArtworkProps) => ArtworkSnapshot;
    loadArtworkAtlas: (path: string) => Promise<unknown>;
  };

  function renderOnly(props: ArtworkProps): ArtworkSnapshot {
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
      if (dirty) renderOnly(latestProps);
    }
  }

  async function flushMicrotasks() {
    for (let i = 0; i < 8; i++) await Promise.resolve();
  }

  async function renderAndCommit(props: ArtworkProps): Promise<ArtworkSnapshot> {
    renderOnly(props);
    flushEffects();
    await flushMicrotasks();
    if (dirty) {
      renderOnly(latestProps);
      flushEffects();
    }
    return latestSnapshot;
  }

  async function flushChildStateIfDirty(): Promise<ArtworkSnapshot> {
    if (dirty) {
      renderOnly(latestProps);
      flushEffects();
      await flushMicrotasks();
    }
    return latestSnapshot;
  }

  async function advanceTimersBy(ms: number): Promise<ArtworkSnapshot> {
    const target = nowMs + ms;
    while (true) {
      let earliestId: number | undefined;
      let earliestAt = Infinity;
      for (const [id, entry] of timers) {
        if (entry.runAt <= target && entry.runAt < earliestAt) {
          earliestAt = entry.runAt;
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
    timers.clear();
  }

  return {
    renderAndCommit,
    flushChildStateIfDirty,
    advanceTimersBy,
    loadArtworkAtlas: compiled.loadArtworkAtlas,
    isDirty: () => dirty,
    pendingTimerCount: () => timers.size,
    unmount,
  };
}

function propsFor(autoPlay: boolean, vis: { tabVisible: boolean; isTabVisible: () => boolean }): ArtworkProps {
  return {
    baseAsset: "meal-pickup/aod_static_coffee_common_cold.png",
    logoAsset: "meal-pickup/ruixing.png",
    logoSize: MEAL_ARTWORK_TOKENS.stickerSize,
    logoX: MEAL_ARTWORK_TOKENS.logoX,
    logoY: MEAL_ARTWORK_TOKENS.logoY,
    playback: MEAL_CUP_PLAYBACK,
    autoPlay,
    tabVisible: vis.tabVisible,
    isTabVisible: vis.isTabVisible,
    playOnMount: false,
    replayRequest: 0,
  };
}

test("I-3: PickupTabCard removes redundant unused props and never misclassifies tab-switch while !playbackReady as scrolling off-screen", async () => {
  const source = readFileSync(new URL("../components/PickupTabCard.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(
    source,
    /\b(?:canScrollOffScreen|onViewportAppear|setExitCommitTick)\b/,
    "unused viewport parameters and exitCommitTick state trigger are removed cleanly",
  );

  // Phase 1: Tab switch while !playbackReady during PickupPage's 200ms animationGate settle window (`autoPlay = false`, `tabVisible = true`),
  // including separate bridge calls where child `handleDisappear` runs BEFORE `PickupPage.onDisappear`!
  const harness = createHarness();
  await harness.loadArtworkAtlas(MEAL_CUP_PLAYBACK.path);

  let tabVisibleRef = true;
  let pageAnimate = false;
  const gate = createPickupAnimationGate((next) => {
    pageAnimate = next;
  });
  gate.setSceneActive(false); // scene not active yet -> `pageAnimate === false`, `!playbackReady && !playbackScheduled`
  gate.setVisible(true);
  assert.equal(pageAnimate, false);
  const vis = () => ({ tabVisible: tabVisibleRef, isTabVisible: () => tabVisibleRef });

  let snap = await harness.renderAndCommit(propsFor(pageAnimate, vis()));
  assert.equal(snap.playbackReady, false);
  assert.equal(snap.playbackScheduled, false);
  assert.equal(snap.showCanvas, false);

  // Order B during !playbackReady (!autoPlay): child handleDisappear fires in its own native callback BEFORE parent onDisappear!
  snap.handleDisappear?.();
  assert.equal(harness.isDirty(), false, "child handleDisappear while !playbackReady && !playbackScheduled queues no premature child commit");
  snap = await harness.flushChildStateIfDirty();
  tabVisibleRef = false;
  gate.setVisible(false);
  snap = await harness.renderAndCommit(propsFor(pageAnimate, vis()));

  // Return to 待取 tab and activate scene: must NOT be stuck as scrolledOffScreen; must schedule and play!
  tabVisibleRef = true;
  gate.setVisible(true);
  snap = await harness.renderAndCommit(propsFor(pageAnimate, vis()));
  gate.setSceneActive(true);
  assert.equal(pageAnimate, true, "animationGate settles to true");
  snap = await harness.renderAndCommit(propsFor(pageAnimate, vis()));
  assert.equal(snap.playbackScheduled, true, "playback schedules after returning from !playbackReady tab switch");
  snap = await harness.advanceTimersBy(200);
  assert.equal(snap.playbackReady, true);
  assert.equal(snap.showCanvas, true, "animation plays cleanly after !playbackReady tab switch (Order B)");
  assert.equal(snap.appearance, 0);

  // Phase 2: Tab switch while !playbackReady during the 200ms PLAYBACK_START_DELAY_MS window (`autoPlay = true, playbackScheduled = true, playbackReady = false`)
  // under BOTH Order A (parent first) and Order B (child first)!
  // Reset back to tab leave -> return -> stop at 100ms (halfway through PLAYBACK_START_DELAY_MS, so !playbackReady!)
  tabVisibleRef = false;
  gate.setVisible(false);
  snap.handleDisappear?.();
  snap = await harness.renderAndCommit(propsFor(pageAnimate, vis()));

  tabVisibleRef = true;
  pageAnimate = true;
  snap = await harness.renderAndCommit(propsFor(pageAnimate, vis()));
  snap = await harness.advanceTimersBy(100);
  assert.equal(snap.playbackScheduled, true);
  assert.equal(snap.playbackReady, false, "still !playbackReady at 100ms of start delay");

  // Order B tab switch while playbackScheduled && !playbackReady:
  snap.handleDisappear?.();
  await Promise.resolve();
  tabVisibleRef = false;
  pageAnimate = false;
  snap = await harness.renderAndCommit(propsFor(pageAnimate, vis()));
  assert.equal(harness.pendingTimerCount(), 0);

  // Return to 待取 tab -> must schedule and play!
  tabVisibleRef = true;
  pageAnimate = true;
  snap = await harness.renderAndCommit(propsFor(pageAnimate, vis()));
  assert.equal(snap.playbackScheduled, true, "Order B during PLAYBACK_START_DELAY_MS still schedules on tab return");
  snap = await harness.advanceTimersBy(200);
  assert.equal(snap.playbackReady, true);
  assert.equal(snap.showCanvas, true);
  assert.equal(snap.appearance, 1);

  // Phase 3: Genuine scroll off-screen while !playbackReady (`autoPlay = false`, `tabVisible = true` stays true!)
  // MUST still prevent off-screen playback when `autoPlay` flips to `true`, and replay on `handleAppear`!
  tabVisibleRef = false;
  pageAnimate = false;
  snap.handleDisappear?.();
  snap = await harness.renderAndCommit(propsFor(pageAnimate, vis()));

  tabVisibleRef = true;
  pageAnimate = false;
  snap = await harness.renderAndCommit(propsFor(pageAnimate, vis()));
  // User scrolls Card #1 off-screen at t=50ms while staying on 待取 tab (`tabVisibleRef === true`):
  snap.handleDisappear?.();
  // At t=200ms, animationGate flips `pageAnimate = true` while user is still on 待取 tab with Card #1 off-screen:
  pageAnimate = true;
  snap = await harness.renderAndCommit(propsFor(pageAnimate, vis()));
  assert.equal(harness.pendingTimerCount(), 0, "card scrolled off-screen while !playbackReady does NOT start off-screen");
  snap = await harness.advanceTimersBy(250);
  assert.equal(snap.showCanvas, false);

  // Scrolling Card #1 back onto screen (`handleAppear`) starts playback cleanly:
  snap.handleAppear?.();
  assert.equal(harness.pendingTimerCount(), 1);
  snap = await harness.advanceTimersBy(200);
  assert.equal(snap.showCanvas, true);
  assert.equal(snap.appearance, 2);

  harness.unmount();
  gate.dispose();
});

test("I-3: tab-switch while cold async loadArtworkAtlas is still decoding (!playbackReady) replays cleanly on tab return", async () => {
  const harness = createHarness({ asyncAtlasDelayMs: 150 });
  let tabVisibleRef = true;
  const vis = () => ({ tabVisible: tabVisibleRef, isTabVisible: () => tabVisibleRef });

  let snap = await harness.renderAndCommit(propsFor(true, vis()));
  // Advance past 200ms start delay into the 150ms async decode window (`startTimer === undefined`, `playbackReady === false`)!
  snap = await harness.advanceTimersBy(250);
  assert.equal(snap.playbackScheduled, true);
  assert.equal(snap.playbackReady, false, "cold atlas is mid-decode (!playbackReady)");

  // Switch tabs away in Order B while mid-decode (!playbackReady):
  snap.handleDisappear?.();
  tabVisibleRef = false;
  snap = await harness.renderAndCommit(propsFor(false, vis()));
  // Let in-flight atlas decode finish while off-tab:
  snap = await harness.advanceTimersBy(200);
  assert.equal(snap.showCanvas, false, "cancelled generation never activates while off-tab");

  // Switch back to 待取 tab: must schedule and play from frame 0 (`appearance = 0` since it never played yet)!
  tabVisibleRef = true;
  snap = await harness.renderAndCommit(propsFor(true, vis()));
  snap = await harness.advanceTimersBy(200);
  assert.equal(snap.playbackReady, true);
  assert.equal(snap.showCanvas, true);
  assert.equal(snap.appearance, 0);

  harness.unmount();
});

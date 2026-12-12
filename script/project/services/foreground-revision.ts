import type { FullRefreshOutcome } from "./sync";

export type ScenePhase = "active" | "inactive" | "background";

export type RevisionWatch = Readonly<{
  subscribeRefreshOutcome: (listener: (outcome: FullRefreshOutcome) => void) => () => void;
  peekRevision: () => number;
  setTimer: (callback: () => void, delayMs: number) => unknown;
  clearTimer: (handle: unknown) => void;
  watchIntervalMs?: number;
}>;

export type ForegroundController = Readonly<{
  scenePhaseChanged: (phase: ScenePhase) => void;
  stop: () => void;
}>;

export function watchForegroundRevision(
  dependencies: RevisionWatch,
  run: (onScreen: () => boolean) => Promise<void>,
  policy: Readonly<{
    accepts?: (outcome: FullRefreshOutcome) => boolean;
    retryPending?: () => boolean;
  }>,
): ForegroundController {
  const watchIntervalMs = dependencies.watchIntervalMs ?? 3_000;
  let active = true;
  let stopped = false;
  let scheduled: unknown = null;
  let running = false;
  let rerun = false;
  let watchTimer: unknown = null;
  const onScreen = () => active && !stopped;
  const peek = () => {
    try { return dependencies.peekRevision(); } catch { return 0; }
  };
  let seenRevision = peek();

  function request(): void {
    if (!onScreen() || scheduled != null) return;
    if (running) {
      rerun = true;
      return;
    }
    // Never inside the caller's stack: a refresh publishing its outcome finishes first.
    scheduled = dependencies.setTimer(() => {
      scheduled = null;
      if (!onScreen()) return;
      running = true;
      void runChain();
    }, 0);
  }

  async function runChain(): Promise<void> {
    try {
      await run(onScreen);
    } finally {
      running = false;
      // Do not interpret this chain’s own commits as updates from another runtime.
      seenRevision = peek();
      if (rerun) {
        rerun = false;
        request();
      }
    }
  }

  function watch(): void {
    watchTimer = null;
    if (!onScreen()) return;
    if (!running && scheduled == null) {
      const revision = peek();
      if (revision > seenRevision || policy.retryPending?.()) {
        seenRevision = Math.max(seenRevision, revision);
        request();
      } else if (revision > 0 && revision < seenRevision) {
        seenRevision = revision;
      }
    }
    watchTimer = dependencies.setTimer(watch, watchIntervalMs);
  }

  function startWatching(): void {
    if (watchTimer == null && onScreen()) {
      watchTimer = dependencies.setTimer(watch, watchIntervalMs);
    }
  }

  function stopWatching(): void {
    if (scheduled != null) {
      dependencies.clearTimer(scheduled);
      scheduled = null;
    }
    if (watchTimer == null) return;
    dependencies.clearTimer(watchTimer);
    watchTimer = null;
  }

  const unsubscribe = dependencies.subscribeRefreshOutcome((outcome) => {
    if (policy.accepts?.(outcome) !== false) request();
  });
  startWatching();

  return {
    scenePhaseChanged(phase) {
      if (stopped) return;
      active = phase === "active";
      if (!active) {
        stopWatching();
        return;
      }
      startWatching();
      request();
    },
    stop() {
      stopped = true;
      stopWatching();
      unsubscribe();
    },
  };
}

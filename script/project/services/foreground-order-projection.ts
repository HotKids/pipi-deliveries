import { watchForegroundRevision, type ForegroundController, type RevisionWatch } from "./foreground-revision";
export type { ScenePhase } from "./foreground-revision";
import type { AppState } from "../models";
import { peekStateRevision } from "./storage";
import {
  projectStoredAccountOrders,
  subscribeFullRefreshOutcome,
  type StoredOrderProjectionResult,
} from "./sync";

/**
 * 用户 2026-09-24 采纳：App 在屏幕上时自己抓京东订单的运单号，与 Lite 首页（onStart、每轮同步结束）同口径。
 * 只有 App 根视图创建它；它在三种时候跑一遍存盘行投影（projectStoredAccountOrders，不请求账号列表）：
 * 1. 这个运行时的全量刷新落地（自己的启动 / 恢复 / 下拉刷新），或因为别的运行时（小组件）占着租约被跳过——
 *    跳过时那一遍先等对方放租约；
 * 2. 场景回到 active；
 * 3. 在前台时发现别的运行时落了盘（持久化 revision 变新）。
 * 一次只投一单；还有别的单该投就接着下一单，同一串里每单只试一次。
 * 在屏幕上时，已完成、还没运单号的订单也取一次号（用户 2026-09-25 同意；`onScreen`）。
 */

export type ForegroundOrderProjectionDependencies = RevisionWatch & Readonly<{
  runPass: (options: Readonly<{
    isActive: () => boolean;
    excludeOwnerIds: ReadonlySet<string>;
    /** On screen: completed orders are then projected too (2026-09-25). */
    onScreen: () => boolean;
  }>) => Promise<StoredOrderProjectionResult>;
  applyState: (state: AppState) => void;
}>;

export type ForegroundOrderProjection = ForegroundController;

export function createForegroundOrderProjection(
  dependencies: ForegroundOrderProjectionDependencies,
): ForegroundOrderProjection {
  return watchForegroundRevision(dependencies, async (onScreen) => {
    const tried = new Set<string>();
    try {
      while (onScreen()) {
        const outcome = await dependencies.runPass({
          isActive: onScreen,
          excludeOwnerIds: tried,
          onScreen,
        });
        if (outcome.state) dependencies.applyState(outcome.state);
        if (!outcome.ownerId) break;
        tried.add(outcome.ownerId);
        if (!outcome.moreDue) break;
        // A macrotask between orders lets a pull that queued behind this pass go first.
        await new Promise<void>((resolve) => { dependencies.setTimer(resolve, 0); });
      }
    } catch {
      /* the pass records its own failure; the next trigger simply tries again */
    }
  }, {
    accepts: (outcome) => outcome.trigger !== "background",
  });
}

/** The app root's wiring; widget and App Intent entry points never import this module. */
export function startForegroundOrderProjection(
  host: Readonly<{ applyState: (state: AppState) => void }>,
): ForegroundOrderProjection {
  return createForegroundOrderProjection({
    runPass: (options) => projectStoredAccountOrders({ ...options, waitForOtherRuntime: true }),
    subscribeRefreshOutcome: subscribeFullRefreshOutcome,
    peekRevision: peekStateRevision,
    applyState: host.applyState,
    setTimer: (callback, delayMs) => setTimeout(callback, delayMs),
    clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  });
}

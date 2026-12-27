import { LiveActivity, Path, Script, type LiveActivityDetail, type ScenePhase } from "scripting";
import { PARCEL_ACTIVITY_ART, PipiParcelActivity } from "../live_activity";
import type { AppState } from "../models";
import { pauseWhileActive } from "./deadline";
import { activeMealCards } from "./meal/cards";
import { beginDiagnosticOperation, diagnosticErrorDetails, writeDiagnostic } from "./logger";
import { acquireDurableRefreshLease } from "./refresh-runtime-state";
import { PARCEL_LOCK_SCREEN_BOX, parcelCardArtwork, type ParcelLockScreenStyle } from "./parcel-card-appearance";
import {
  EMPTY_CONTENT,
  PARCEL_ACTIVITY_NAME,
  ParcelActivityError,
  endActivity,
  mealForActivityTarget,
  nativePickupTabCloseId,
  parcelActivityRegistry,
  cabinetActionId,
  parcelForTarget,
  saveParcelActivityRegistry,
  type ParcelActivityState,
  type Receipt,
} from "./parcel-activity-action";
import {
  PARCEL_ACTIVITY_PREVIEW,
  activePickupCards,
  type ParcelActivityContent,
  type ParcelActivityTarget,
} from "./parcel-pickup";
import { loadState, parcelCardKey, peekStateRevision, stateLoadFailure, visibleShipments } from "./storage";

let pending: Promise<unknown> = Promise.resolve();
let queuedReconciliation: { state?: AppState; cards?: readonly ParcelActivityContent[] } | undefined;
let foreground = true;
let restoreOnOpen = true;
const displayed = new Map<string, string>();
type ParcelActivityChange =
  | { kind: "preview" }
  | { kind: "pickup-tab-empty"; activityId: string }
  | { kind: "activity-ended"; activityId: string };
const activityListeners = new Set<(change: ParcelActivityChange) => void>();

export function onParcelActivityChanged(listener: (change: ParcelActivityChange) => void): () => void {
  if (!activityListeners.size) LiveActivity.addActivityUpdateListener?.(observeActivityState);
  activityListeners.add(listener);
  return () => {
    if (activityListeners.delete(listener) && !activityListeners.size) {
      LiveActivity.removeActivityUpdateListener?.(observeActivityState);
    }
  };
}

function notifyActivityChanged(change: ParcelActivityChange): void {
  for (const listener of activityListeners) listener(change);
}

function observeActivityState({ id, state }: LiveActivityDetail): void {
  if (state === "stale") {
    void retireExpiredMealActivities(id);
    return;
  }
  if (state !== "ended" && state !== "dismissed") return;
  void serialize(async () => {
    const receipt = parcelActivityRegistry().receipts.find(item => item.id === id);
    if (!receipt) return;
    if (nativePickupTabCloseId() === id) notifyActivityChanged({ kind: "pickup-tab-empty", activityId: id });
    else if (receipt.target) notifyActivityChanged({ kind: "activity-ended", activityId: id });
    await withActivityOwnership(async isCurrent => {
      if (!receipt.target) return forgetReceipt(receipt, isCurrent);
      // A suspended app may receive the last event before the ID disappears from the host's list.
      if (state === "ended") return setRetention(receipt, retentionLimit(receipt), isCurrent);
      const registry = parcelActivityRegistry();
      const key = parcelCardKey(receipt);
      const sibling = registry.receipts.some(item => item.id !== id && parcelCardKey(item) === key);
      forgetReceipt(receipt, isCurrent, registry.showAll && !sibling ? key : undefined);
    });
  }).catch(() => writeDiagnostic("activity.parcel.end.observe.failed", {}, "warning"));
}

export function parcelActivitySceneChanged(phase: ScenePhase): void {
  // Opening Notification Center can make the app inactive while the user dismisses a card.
  if (phase === "background") restoreOnOpen = true;
  foreground = phase === "active";
}

function serialize<T>(operation: () => Promise<T>): Promise<T> {
  const next = pending.then(operation);
  pending = next.catch(() => undefined);
  return next;
}

type ActivityOwnership = () => boolean;

async function withActivityOwnership<T>(operation: (isCurrent: ActivityOwnership) => Promise<T>): Promise<T> {
  // A Shortcut and the main page can run in separate JS contexts against the same receipts.
  const deadline = Date.now() + 1_500;
  do {
    const lease = acquireDurableRefreshLease("parcel-activities", 30_000);
    if (lease) {
      try { return await operation(lease.isCurrent); }
      finally { lease.release(); }
    }
    await pauseWhileActive(100);
  } while (Date.now() < deadline);
  throw new ParcelActivityError("实时活动正在更新，请稍后重试。");
}

function serializeMutation<T>(operation: (isCurrent: ActivityOwnership) => Promise<T>): Promise<T> {
  return serialize(() => withActivityOwnership(operation));
}

function requireActivityOwnership(isCurrent: ActivityOwnership): void {
  if (!isCurrent()) throw new ParcelActivityError("实时活动状态已更新，请稍后重试。");
}

type NativeState = LiveActivityDetail["state"];
function runningState(state: NativeState | null | undefined): state is "active" | "stale" {
  return state === "active" || state === "stale";
}

async function isRunning(receipt: Receipt): Promise<boolean> {
  return runningState(await LiveActivity.getActivityState(receipt.id));
}

// ActivityKit can retain the last snapshot for four hours after ending an activity (twelve hours total).
const RETENTION_MS = 4 * 60 * 60 * 1000;
const MAX_LIFETIME_MS = 12 * 60 * 60 * 1000;

function retentionLimit(receipt: Receipt): number {
  return Math.min(receipt.retainedUntilMs ?? Infinity, Date.now() + RETENTION_MS,
    receipt.startedAtMs === undefined ? Infinity : receipt.startedAtMs + MAX_LIFETIME_MS);
}

function setRetention(receipt: Receipt, until: number | undefined, isCurrent: ActivityOwnership): void {
  if (until === receipt.retainedUntilMs) return;
  requireActivityOwnership(isCurrent);
  const registry = parcelActivityRegistry();
  const saved = registry.receipts.find(item => item.id === receipt.id);
  if (!saved || saved.linkId !== receipt.linkId || saved.retainedUntilMs === until) return;
  saveParcelActivityRegistry({ ...registry, receipts: registry.receipts.map(item =>
    item === saved ? { ...item, retainedUntilMs: until } : item) });
}

async function recheckActivity(receipt: Receipt, listed: "ended" | undefined, content: ParcelActivityContent): Promise<NativeState> {
  const finish = beginDiagnosticOperation("activity.parcel.operation", {
    stage: "reconcile", trigger: listed ?? "missing", ...activitySurface(content),
  });
  try {
    const state = await LiveActivity.getActivityState(receipt.id);
    if (runningState(state) || state === "dismissed") {
      finish(state);
      return state;
    }
    // Older Scripting hosts lack the dismissal observer. A null lookup alone cannot prove removal.
    const removal = await LiveActivity.waitForDismissal?.(receipt.id, { timeoutMs: 100 });
    if (removal === "dismissed") {
      finish("dismissed");
      return "dismissed";
    }
    const elapsed = retentionLimit(receipt) <= Date.now();
    finish(elapsed ? "retention_elapsed" : "retained", {
      skipReason: removal === "timedOut" ? "timed_out" : removal === "unknown" ? "unknown" : "unsupported",
    });
    return elapsed ? "dismissed" : "ended";
  } catch {
    finish("lookup_failed", {}, "warning");
    return retentionLimit(receipt) <= Date.now() ? "dismissed" : "ended";
  }
}

export function parcelActivityStatus(includeRealCards = true): Promise<{ showAll: boolean; count: number; previewing: boolean; lockScreenStyle: ParcelLockScreenStyle }> {
  return serialize(async () => {
    const { showAll, receipts, lockScreenStyle } = parcelActivityRegistry();
    const relevant = includeRealCards ? receipts : receipts.filter(receipt => !receipt.target);
    const running = (await Promise.all(relevant.map(async (receipt) => await isRunning(receipt) ? receipt : null)))
      .filter(receipt => receipt !== null);
    return { showAll, lockScreenStyle, count: running.filter(receipt => receipt.target).length,
      previewing: running.some(receipt => !receipt.target) };
  });
}

export function hasRegisteredParcelPreview(): boolean {
  return parcelActivityRegistry().receipts.some(receipt => !receipt.target);
}

export function parcelActivityPreviewing(): Promise<boolean> {
  return serialize(async () => {
    for (const receipt of parcelActivityRegistry().receipts) {
      if (!receipt.target && await isRunning(receipt)) return true;
    }
    return false;
  });
}

function committedState(): AppState {
  const state = loadState();
  if (stateLoadFailure()) throw new ParcelActivityError("本地数据暂不可用，请稍后重试。");
  return state;
}

export type MealQRCodeTarget = { id: string; scope: string };

export function parcelActivityTarget(state: AppState, linkId: unknown): (ParcelActivityTarget & { mealQRCode?: MealQRCodeTarget }) | undefined {
  if (typeof linkId !== "string" || !linkId || stateLoadFailure()) return undefined;
  const receipt = parcelActivityRegistry().receipts.find((item) => item.linkId === linkId);
  if (!receipt?.target) return undefined;
  const { target } = receipt;
  const card = parcelForTarget(state, target);
  if (!card) return undefined;
  return "mealId" in target && card.hasMealQR
    ? { ...target, mealQRCode: { id: target.mealId, scope: target.mealScope } }
    : target;
}

export async function resolveCabinetActivity(request: { linkId: string; actionId: string }): Promise<ParcelActivityContent | null> {
  const { linkId, actionId } = request;
  if (!linkId || !actionId) return null;
  const receipt = parcelActivityRegistry().receipts.find(item => item.linkId === linkId);
  if (!receipt?.target || !await isRunning(receipt)) return null;
  const current = parcelActivityRegistry().receipts.find(item => item.id === receipt.id && item.linkId === linkId);
  if (!current?.target) return null;
  const card = parcelForTarget(committedState(), current.target);
  return card && cabinetActionId(card, linkId) === actionId ? card : null;
}

function prepareArtwork(content: ParcelActivityContent): void {
  const root = Path.join(FileManager.appGroupDocumentsDirectory, PARCEL_ACTIVITY_ART);
  FileManager.createDirectorySync(root, true);
  const { mark, sticker, meal, mealWatch, mealSticker, mealStickerWatch } = parcelCardArtwork(content);
  const sources = [
    { kind: "box", file: { path: "parcel-activity/box.png", name: "box.png" } },
    { kind: "lockScreenBox", file: { path: `parcel-activity/${PARCEL_LOCK_SCREEN_BOX}`, name: PARCEL_LOCK_SCREEN_BOX } },
    { kind: "mark", file: mark },
    { kind: "sticker", file: sticker },
    { kind: "meal", file: meal },
    { kind: "mealWatch", file: mealWatch },
    { kind: "mealSticker", file: mealSticker },
    { kind: "mealStickerWatch", file: mealStickerWatch },
  ] as const;
  for (const { kind, file } of sources) {
    if (!file) continue;
    const destination = Path.join(root, file.name);
    if (kind === "mealWatch" || kind === "mealStickerWatch") {
      try {
        const source = Path.join(Script.directory, "assets", file.path);
        if (!FileManager.isFileSync(source)) continue;
        FileManager.createDirectorySync(root, true);
        stageArtworkFile(source, destination);
      } catch {
        continue;
      }
      continue;
    }
    const source = Path.join(Script.directory, "assets", file.path);
    if (content.kind === "meal" && kind === "mark" && !FileManager.isFileSync(source)) continue;
    stageArtworkFile(source, destination);
  }
}

function sameArtworkBytes(source: string, destination: string): boolean {
  try {
    if (FileManager.statSync(source).size !== FileManager.statSync(destination).size) return false;
    return FileManager.readAsDataSync(source).toBase64String() === FileManager.readAsDataSync(destination).toBase64String();
  } catch {
    return false;
  }
}

/**
 * Copies one bundled image into the App Group folder that the Live Activity reads. The folder name stays the same
 * across app updates, so a file whose bytes differ from the bundled image (an image changed by an update) is
 * replaced; an identical file is left alone. The copy goes to a temporary name in the same folder and is renamed
 * into place. Like the widget sidecar in storage.ts, it does not rely on rename replacing an existing file: the old
 * file is removed right before the rename. An existing file whose bundled source is missing is kept.
 */
function stageArtworkFile(source: string, destination: string): void {
  const present = FileManager.existsSync(destination) && FileManager.isFileSync(destination);
  if (present && (!FileManager.isFileSync(source) || sameArtworkBytes(source, destination))) return;
  const pending = `${destination}.pending-${Date.now()}-${Math.random().toString(36).slice(2) || "0"}`;
  try {
    FileManager.copyFileSync(source, pending);
    if (FileManager.existsSync(destination)) FileManager.removeSync(destination);
    FileManager.renameSync(pending, destination);
  } catch (error) {
    // Another process may have published the same bundled image first.
    if (FileManager.existsSync(destination) && sameArtworkBytes(source, destination)) return;
    throw error;
  } finally {
    try {
      if (FileManager.existsSync(pending)) FileManager.removeSync(pending);
    } catch {
      /* A leftover temporary file is harmless; the next copy uses a new name. */
    }
  }
}

/**
 * D190 (D38): the surface word Pipi uses for the same live content: a parcel code is the express live activity, a
 * handoff code the handoff activity and a meal code the meal pickup activity. A preview has none.
 */
function activitySurface(content: ParcelActivityContent): { surface?: "express_live" | "handoff_live" | "pickup_live" } {
  if (!content.target) return {};
  return { surface: content.kind === "handoff" ? "handoff_live" : content.kind === "meal" ? "pickup_live" : "express_live" };
}

function activityData(content: ParcelActivityContent, lockScreenStyle: ParcelLockScreenStyle, linkId?: string, relevanceScore?: number) {
  const { target, expiresAtMs, capturedAtMs: _capturedAtMs, businessDateKey: _businessDateKey, ...card } = content;
  const link = target ? { linkId, cabinetActionId: cabinetActionId(content, linkId) } : { previewLinkId: linkId };
  return { card: { ...card, ...link, lockScreenStyle }, options: { staleDate: target ? expiresAtMs : undefined, relevanceScore } };
}

async function createActivity(content: ParcelActivityContent, lockScreenStyle: ParcelLockScreenStyle, isCurrent: ActivityOwnership,
  relevanceScore?: number): Promise<boolean> {
  const finish = beginDiagnosticOperation("activity.parcel.operation", {
    stage: "start", trigger: content.target ? content.kind ?? "pickup" : "preview", lockScreenStyle,
    ...activitySurface(content),
  });
  try {
    const created = await registerActivity(content, lockScreenStyle, isCurrent, relevanceScore);
    finish(created ? "succeeded" : "rejected", {}, created ? "info" : "warning");
    return created;
  } catch (error) {
    finish(isCurrent() ? "failed" : "cancelled", isCurrent() ? diagnosticErrorDetails(error) : {},
      isCurrent() ? "warning" : "info");
    throw error;
  }
}

async function registerActivity(content: ParcelActivityContent, lockScreenStyle: ParcelLockScreenStyle,
  isCurrent: ActivityOwnership, relevanceScore?: number): Promise<boolean> {
  const linkId = UUID.string();
  const { card, options } = activityData(content, lockScreenStyle, linkId, relevanceScore);
  prepareArtwork(content);
  requireActivityOwnership(isCurrent);
  const activity = PipiParcelActivity();
  if (!await activity.start(card, options)) return false;
  const id = activity.activityId;
  try {
    requireActivityOwnership(isCurrent);
    if (!id) throw new ParcelActivityError("无法保存实时活动，请稍后重试。");
    const registry = parcelActivityRegistry();
    saveParcelActivityRegistry({
      ...registry, receipts: [...registry.receipts, { id, target: content.target, linkId, startedAtMs: Date.now() }],
    });
  } catch (error) {
    await activity.end(EMPTY_CONTENT, { dismissTimeInterval: 0 });
    throw error;
  }
  displayed.set(id, JSON.stringify({ card, options }));
  if (!content.target) notifyActivityChanged({ kind: "preview" });
  return true;
}

function forgetReceipt(receipt: Receipt, isCurrent: ActivityOwnership, dismissedKey?: string): void {
  requireActivityOwnership(isCurrent);
  const registry = parcelActivityRegistry();
  if (!registry.receipts.some(item => item.id === receipt.id)) return;
  saveParcelActivityRegistry({
    ...registry,
    receipts: registry.receipts.filter((item) => item.id !== receipt.id),
    dismissed: dismissedKey ? [...new Set([...registry.dismissed, dismissedKey])] : registry.dismissed,
  });
  displayed.delete(receipt.id);
  if (!receipt.target) notifyActivityChanged({ kind: "preview" });
}

async function closeActivity(receipt: Receipt, isCurrent: ActivityOwnership, survivor?: Receipt): Promise<void> {
  const finish = beginDiagnosticOperation("activity.parcel.operation", {
    stage: "end", trigger: survivor ? "duplicate" : receipt.target ? "pickup_card" : "preview",
  });
  try {
    if (survivor && !await isRunning(survivor)) {
      finish("survivor_unavailable", {}, "warning");
      return;
    }
    requireActivityOwnership(isCurrent);
    await endActivity(receipt.id, !!survivor);
    forgetReceipt(receipt, isCurrent);
    finish("succeeded");
  } catch (error) {
    finish(isCurrent() ? "failed" : "cancelled", {}, isCurrent() ? "warning" : "info");
    throw error;
  }
}

function isInactiveMeal(receipt: Receipt, activityId?: string): boolean {
  const target = receipt.target;
  return (!activityId || receipt.id === activityId) && !!target && "mealId" in target && !mealForActivityTarget(target);
}

async function retireInactiveMealActivities(isCurrent: ActivityOwnership, activityId?: string): Promise<void> {
  for (const receipt of parcelActivityRegistry().receipts) {
    try {
      if (isInactiveMeal(receipt, activityId)) await closeActivity(receipt, isCurrent);
    } catch {
      writeDiagnostic("activity.parcel.expiry.failed", {}, "warning");
    }
  }
}

export function retireExpiredMealActivities(activityId?: string): Promise<void> {
  return serialize(async () => {
    // Most widget timelines only reuse a snapshot. Take the shared lease only for a due meal,
    // then recheck the current receipts in case another runtime has already retired it.
    if (parcelActivityRegistry().receipts.some(receipt => isInactiveMeal(receipt, activityId))) {
      await withActivityOwnership(isCurrent => retireInactiveMealActivities(isCurrent, activityId));
    }
  }).catch(() => writeDiagnostic("activity.parcel.expiry.failed", {}, "warning"));
}

async function updateActivity(receipt: Receipt, content: ParcelActivityContent, lockScreenStyle: ParcelLockScreenStyle,
  isCurrent: ActivityOwnership, relevanceScore?: number): Promise<boolean> {
  if (!receipt.target && !receipt.linkId) {
    requireActivityOwnership(isCurrent);
    const registry = parcelActivityRegistry();
    receipt = { ...receipt, linkId: UUID.string() };
    saveParcelActivityRegistry({ ...registry, receipts: registry.receipts.map(item => item.id === receipt.id ? receipt : item) });
  }
  const { card, options } = activityData(content, lockScreenStyle, receipt.linkId, relevanceScore);
  const serialized = JSON.stringify({ card, options });
  if (displayed.get(receipt.id) === serialized) return true;
  const finish = beginDiagnosticOperation("activity.parcel.operation", {
    stage: "update", trigger: content.target ? content.kind ?? "pickup" : "preview", lockScreenStyle,
    ...activitySurface(content),
  });
  try {
    const activity = await LiveActivity.from<ParcelActivityState>(receipt.id, PARCEL_ACTIVITY_NAME);
    prepareArtwork(content);
    requireActivityOwnership(isCurrent);
    if (await activity?.update(card, options)) {
      displayed.set(receipt.id, serialized);
      const current = isCurrent();
      finish(current ? "succeeded" : "cancelled");
      return current;
    }
    if (await isRunning(receipt)) throw new ParcelActivityError("实时活动更新失败，请稍后重试。");
    // D121: the activity is no longer running; the update ends without repainting it.
    finish("not_running");
    return false;
  } catch (error) {
    finish(isCurrent() ? "failed" : "cancelled", isCurrent() ? diagnosticErrorDetails(error) : {},
      isCurrent() ? "warning" : "info");
    throw error;
  }
}

async function requireActivitiesEnabled(): Promise<void> {
  if (!(await LiveActivity.areActivitiesEnabled())) {
    throw new ParcelActivityError("请在系统设置中允许 Scripting 显示实时活动。");
  }
}

export function startParcelActivity(target: ParcelActivityTarget): Promise<void> {
  return serializeMutation(async isCurrent => {
    const registry = parcelActivityRegistry();
    if (registry.showAll || registry.receipts.some(item => (item.retainedUntilMs ?? 0) > Date.now()) ||
        (await Promise.all(registry.receipts.map(isRunning))).some(Boolean)) {
      throw new ParcelActivityError("请先结束当前实时活动。");
    }
    await requireActivitiesEnabled();
    const content = parcelForTarget(committedState(), target);
    if (!content || (content.expiresAtMs !== undefined && content.expiresAtMs <= Date.now())) {
      throw new ParcelActivityError("该快递码已不可用。");
    }
    if (registry.receipts.length) {
      requireActivityOwnership(isCurrent);
      for (const receipt of registry.receipts) displayed.delete(receipt.id);
      saveParcelActivityRegistry({ ...registry, receipts: [] });
    }
    if (!await createActivity(content, registry.lockScreenStyle, isCurrent)) throw new ParcelActivityError("实时活动启动失败，请稍后重试。");
  });
}

export function startParcelActivityPreview(): Promise<void> {
  return serializeMutation(async isCurrent => {
    const { receipts, lockScreenStyle } = parcelActivityRegistry();
    const preview = receipts.find(receipt => !receipt.target);
    if (preview && await isRunning(preview)) {
      await updateActivity(preview, PARCEL_ACTIVITY_PREVIEW, lockScreenStyle, isCurrent);
      return;
    }
    await requireActivitiesEnabled();
    if (preview) forgetReceipt(preview, isCurrent);
    if (!await createActivity(PARCEL_ACTIVITY_PREVIEW, lockScreenStyle, isCurrent)) {
      throw new ParcelActivityError("锁屏预览暂时无法启动，请稍后重试。");
    }
  });
}

export function stopParcelActivityPreview(): Promise<void> {
  return serializeMutation(async isCurrent => {
    const preview = parcelActivityRegistry().receipts.find(receipt => !receipt.target);
    if (preview) await closeActivity(preview, isCurrent);
  });
}

type RankedCard = { key: string; content: ParcelActivityContent; rank: number };

async function replaceOldest(candidate: RankedCard, cards: readonly RankedCard[], isCurrent: ActivityOwnership): Promise<boolean> {
  if (!foreground || !await LiveActivity.areActivitiesEnabled()) return false;
  const { receipts, lockScreenStyle } = parcelActivityRegistry();
  for (let i = cards.length - 1; i >= 0; i--) {
    const oldest = cards[i];
    if (oldest.rank >= candidate.rank) return false;
    const receipt = receipts.find((item) => parcelCardKey(item) === oldest.key);
    if (!receipt || !await isRunning(receipt)) continue;
    if (!foreground) return false;
    await closeActivity(receipt, isCurrent);
    let replaced = false;
    try {
      replaced = foreground && await createActivity(candidate.content, lockScreenStyle, isCurrent, candidate.rank);
      return replaced;
    } finally {
      if (!replaced && isCurrent() && foreground && (oldest.content.expiresAtMs ?? Infinity) > Date.now() &&
        !await createActivity(oldest.content, lockScreenStyle, isCurrent, oldest.rank)) {
        writeDiagnostic("activity.parcel.restore.failed", { result: "rejected" }, "warning");
      }
    }
  }
  return false;
}

async function synchronizeActivities(
  state: AppState, isCurrent: ActivityOwnership,
  { cards, shortcutKeys, updateOnly }: {
    cards?: readonly ParcelActivityContent[];
    shortcutKeys?: ReadonlySet<string>;
    updateOnly?: boolean;
  } = {},
): Promise<Set<string>> {
  const registry = parcelActivityRegistry();
  const { lockScreenStyle } = registry;
  const shown = new Set<string>();
  if (!registry.showAll && (shortcutKeys || !registry.receipts.length)) return shown;
  const reopening = restoreOnOpen && foreground && registry.showAll && !shortcutKeys && !updateOnly;
  if (stateLoadFailure() || (cards || reopening) && peekStateRevision() > state.revision) {
    // Meal records have their own persisted revision and can still retire their activities.
    if (!updateOnly && !shortcutKeys) await retireInactiveMealActivities(isCurrent);
    return shown;
  }
  if (shortcutKeys && !await LiveActivity.areActivitiesEnabled()) return shown;
  const now = Date.now();
  // A minimized view may still hold meals and pickups that expired or were completed elsewhere.
  const projected = reopening ? undefined : cards;
  const byTime = (projected ?? [...activePickupCards(visibleShipments(state), state.pickupCodeRecords, state.pickupArtworkChoices), ...activeMealCards()])
    .filter((card) => card.target && (card.kind !== "meal" || (card.expiresAtMs ?? Infinity) > now))
    .sort((left, right) => (right.capturedAtMs ?? 0) - (left.capturedAtMs ?? 0) ||
      parcelCardKey(left).localeCompare(parcelCardKey(right)));
  const ranked = byTime.map((content, index) => ({
    key: parcelCardKey(content), content, rank: byTime.length - index,
  }));
  const byKey = new Map(ranked.map((card) => [card.key, card]));
  const activityStates = new Map((registry.receipts.length ? await LiveActivity.getAllActivities() : [])
    .map(({ id, state }) => [id, state]));
  const receipts = [...new Map(registry.receipts.map(item => [item.id, item])).values()];
  if (receipts.length !== registry.receipts.length) {
    requireActivityOwnership(isCurrent);
    saveParcelActivityRegistry({ ...registry, receipts });
  }
  await Promise.all(receipts.map(async receipt => {
    const key = parcelCardKey(receipt);
    const next = byKey.get(key);
    const listed = activityStates.get(receipt.id);
    if (!next || (shortcutKeys && !shortcutKeys.has(key)) || (listed !== undefined && listed !== "ended")) return;
    activityStates.set(receipt.id, await recheckActivity(receipt, listed, next.content));
  }));
  requireActivityOwnership(isCurrent);
  if (receipts.length && (stateLoadFailure() || peekStateRevision() > state.revision)) return shown;

  // Prefer a live card to a stale one, then the most recent registration and its matching action link.
  const preferred = new Map<string, Receipt>();
  for (const receipt of receipts) {
    const key = parcelCardKey(receipt);
    const state = activityStates.get(receipt.id);
    if (!key || !runningState(state)) continue;
    const prior = preferred.get(key);
    if (!prior || state === "active" || activityStates.get(prior.id) !== "active") preferred.set(key, receipt);
  }
  const duplicates: Receipt[] = [];
  let latest: AppState | undefined;
  for (const receipt of receipts) {
    const key = parcelCardKey(receipt);
    const next = byKey.get(key);
    const activityState = activityStates.get(receipt.id);
    if (shortcutKeys && !shortcutKeys.has(key)) {
      const target = receipt.target;
      if (!next && target && "mealId" in target) {
        // A Shortcuts run is another chance to retire a meal after ActivityKit marks it stale.
        try {
          if (activityState === "stale" &&
              !mealForActivityTarget(target)) await closeActivity(receipt, isCurrent);
        } catch {
          writeDiagnostic("activity.parcel.expiry.failed", {}, "warning");
        }
      }
      continue;
    }
    if (key && !next) {
      if (updateOnly) continue;
      // A page snapshot can predate a meal or parcel committed by the Shortcut's separate runtime.
      const target = receipt.target;
      if (cards && target && ("mealId" in target
        ? mealForActivityTarget(target) : parcelForTarget(latest ??= committedState(), target))) continue;
      if (activityState === undefined || runningState(activityState)) await closeActivity(receipt, isCurrent);
      else forgetReceipt(receipt, isCurrent);
      continue;
    }
    if (next && activityState === "ended") {
      setRetention(receipt, retentionLimit(receipt), isCurrent);
      continue;
    }
    if (!runningState(activityState)) {
      if (!updateOnly) forgetReceipt(receipt, isCurrent,
        registry.showAll && next && !reopening && !preferred.has(key) ? key : undefined);
    } else if (next) {
      if (preferred.get(key) !== receipt) {
        duplicates.push(receipt);
        continue;
      }
      setRetention(receipt, undefined, isCurrent);
      if (await updateActivity(receipt, next.content, lockScreenStyle, isCurrent, registry.showAll ? next.rank : undefined)) shown.add(key);
    } else if (!receipt.target) {
      await updateActivity(receipt, PARCEL_ACTIVITY_PREVIEW, lockScreenStyle, isCurrent);
    }
  }
  if (updateOnly) return shown;
  for (const receipt of duplicates) {
    const key = parcelCardKey(receipt);
    const survivor = preferred.get(key);
    if (!survivor || !shown.has(key)) continue;
    try { await closeActivity(receipt, isCurrent, survivor); }
    catch {
      // Keep the failed receipt for the next pass without blocking a different pickup.
      requireActivityOwnership(isCurrent);
    }
  }
  if (!registry.showAll) return shown;
  const current = parcelActivityRegistry();
  const dismissed = reopening ? [] : shortcutKeys ? current.dismissed : current.dismissed.filter((key) => byKey.has(key));
  if (dismissed.length !== current.dismissed.length) {
    requireActivityOwnership(isCurrent);
    saveParcelActivityRegistry({ ...current, dismissed });
  }
  if (reopening && foreground) restoreOnOpen = false;
  if (!shortcutKeys && (!foreground || !await LiveActivity.areActivitiesEnabled())) return shown;
  for (const card of ranked) {
    if (shortcutKeys) {
      if (!shortcutKeys.has(card.key)) continue;
    } else if (!foreground) return shown;
    if (dismissed.includes(card.key) || (card.content.expiresAtMs ?? Infinity) <= Date.now() ||
      parcelActivityRegistry().receipts.some((item) => parcelCardKey(item) === card.key)) continue;
    if (await createActivity(card.content, lockScreenStyle, isCurrent, card.rank)) {
      shown.add(card.key);
      continue;
    }
    if (shortcutKeys) continue;
    const preview = parcelActivityRegistry().receipts.find(receipt => !receipt.target);
    if (preview) {
      await closeActivity(preview, isCurrent);
      if (await createActivity(card.content, lockScreenStyle, isCurrent, card.rank)) continue;
    }
    if (await replaceOldest(card, ranked, isCurrent)) continue;
    throw new ParcelActivityError("部分实时活动暂时无法显示，请在取件页查看。");
  }
  return shown;
}

export function retireCompletedParcelActivities(state: AppState): Promise<void> {
  return serialize(async () => {
    if (stateLoadFailure()) return;
    const registry = parcelActivityRegistry();
    if (!registry.receipts.length) return;
    await withActivityOwnership(async isCurrent => {
      if (stateLoadFailure()) return;
      const diskRevision = peekStateRevision();
      const effective = diskRevision === 0 || diskRevision > state.revision ? committedState() : state;
      const now = Date.now();
      const activeKeys = new Set(
        [...activePickupCards(visibleShipments(effective), effective.pickupCodeRecords, effective.pickupArtworkChoices), ...activeMealCards()]
          .filter(card => card.target && (card.kind !== "meal" || (card.expiresAtMs ?? Infinity) > now))
          .map(parcelCardKey),
      );
      for (const receipt of parcelActivityRegistry().receipts) {
        const target = receipt.target;
        if (!target) continue;
        const key = parcelCardKey(receipt);
        if (key && !activeKeys.has(key)) {
          try {
            const stillActive = "mealId" in target
              ? mealForActivityTarget(target)
              : parcelForTarget(committedState(), target);
            if (stillActive) continue;
            await closeActivity(receipt, isCurrent);
          } catch {
            writeDiagnostic("activity.parcel.expiry.failed", {}, "warning");
          }
        }
      }
    });
  }).catch(() => { /* Background host retirement is best-effort. */ });
}

export async function showShortcutPickupActivities(targets: readonly ParcelActivityTarget[]): Promise<boolean> {
  if (!targets.length) return false;
  try {
    if (!parcelActivityRegistry().showAll) return false;
    const keys = new Set(targets.map(target => parcelCardKey({ target })));
    const shown = await serializeMutation(isCurrent => synchronizeActivities(committedState(), isCurrent, { shortcutKeys: keys }));
    if (shown.size === keys.size) return true;
  } catch { /* The recognized records were already committed. */ }
  try { writeDiagnostic("shortcut.activity.unavailable", {}, "warning"); } catch { /* Diagnostics are optional. */ }
  return false;
}

export function startAllParcelActivities(): Promise<void> {
  return serializeMutation(async isCurrent => {
    await requireActivitiesEnabled();
    const state = committedState();
    requireActivityOwnership(isCurrent);
    saveParcelActivityRegistry({ ...parcelActivityRegistry(), showAll: true, dismissed: [] });
    await synchronizeActivities(state, isCurrent);
  });
}

export function setParcelLockScreenStyle(lockScreenStyle: ParcelLockScreenStyle): Promise<void> {
  return serializeMutation(async isCurrent => {
    const registry = parcelActivityRegistry();
    if (registry.lockScreenStyle === lockScreenStyle) return;
    const finish = beginDiagnosticOperation("activity.parcel.operation", {
      stage: "style", lockScreenStyle, records: registry.receipts.length,
    });
    let persisted = false;
    try {
      requireActivityOwnership(isCurrent);
      saveParcelActivityRegistry({ ...registry, lockScreenStyle });
      persisted = true;
      if (registry.receipts.length) {
        // Repainting an existing activity cannot take a slot from the preview or another record.
        await synchronizeActivities(committedState(), isCurrent, { updateOnly: true });
      }
      finish("succeeded", { persisted });
    } catch (error) {
      finish(isCurrent() ? "failed" : "cancelled", { persisted }, isCurrent() ? "warning" : "info");
      throw error;
    }
  });
}

export function stopParcelActivity(): Promise<void> {
  return serializeMutation(async isCurrent => {
    const registry = parcelActivityRegistry();
    requireActivityOwnership(isCurrent);
    saveParcelActivityRegistry({ ...registry, showAll: false, dismissed: [] });
    let failure: unknown;
    for (const receipt of registry.receipts) {
      try {
        // Stopping a finished activity cannot remove its retained snapshot on every host.
        if ((receipt.retainedUntilMs ?? 0) > Date.now() && !await isRunning(receipt)) continue;
        await closeActivity(receipt, isCurrent);
      } catch (error) {
        failure ??= error;
      }
    }
    if (failure) throw failure;
  });
}

export function reopenParcelActivities(state: AppState): void {
  restoreOnOpen = true;
  reconcileParcelActivity(state);
}

export function reconcileParcelActivity(state?: AppState, cards?: readonly ParcelActivityContent[]): void {
  if (queuedReconciliation && queuedReconciliation.state === state && queuedReconciliation.cards === cards) return;
  const request = { state, cards };
  queuedReconciliation = request;
  void serialize(async () => {
    if (queuedReconciliation !== request) return;
    queuedReconciliation = undefined;
    const registry = parcelActivityRegistry();
    if (registry.showAll || registry.receipts.length) {
      await withActivityOwnership(async isCurrent => {
        if (state) await synchronizeActivities(state, isCurrent, { cards });
        else await retireInactiveMealActivities(isCurrent);
      });
    }
  }).catch(() => {
    writeDiagnostic("activity.parcel.reconcile.failed", { result: "failed" }, "warning");
  });
}

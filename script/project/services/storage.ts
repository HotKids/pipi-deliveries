/**
 * Pipi Deliveries iOS App Group 持久化状态与原子提交边界（AGENTS §9 / §11）。
 *
 * - **职责边界**：管理 `AppState` 读写、旧槽位一次性迁移、同运单占号与拆分（`waybill-ownership.ts`）、
 *   运单重用清理（`waybill-reuse.ts`）、14/21 天签收留存与 4 小时取消裁剪、通知事件队列及桌面小组件快照生成。
 * - **并发契约**：跨宿主变更一律通过 `withSharedFileTransaction` 验证前序代次后原子发布，路由与行台账按哈希侧存。
 * - **跨端对等文件**：Pipi `ExpressRepository.java`、Lite `ExpressRepository.java`、Bot `pipi-bot/bot/business_records.py`。
 */
export { emptyState, peekStateRevision } from "./storage/envelope";
export { privateHash } from "./storage/account-state";
export {
  IGNORED_CLOUD_MANUAL_WAYBILL_MAX,
  IGNORED_CLOUD_MANUAL_WAYBILL_TTL_MS,
  prunePickupCodeRecords,
  visibleShipments,
  storedShipmentsForProcessing,
  isStoredShipmentRetained,
  stateRetentionExpired,
} from "./storage/retention";
export { pruneRoutesForState } from "./storage/sidecars";
export {
  stateLoadFailure,
  loadState,
  readAppStateSnapshot,
  loadAppState,
  type LoadedStateSnapshot,
  loadStateSnapshot,
  loadWidgetSnapshot,
  saveState,
  commitWatchSnapshot,
  watchRefreshDue,
  refreshStoredWatchShipments,
  refreshDueWatchShipments,
  STORAGE_SLOW_COMMIT_MS,
} from "./storage/transaction";
export type { RefreshNotificationContext } from "./storage/signing";
export {
  upsertShipment,
  setShipmentNote,
  setShipmentProductName,
  recordShipmentDetailSelection,
  removeShipment,
  removeShipmentWithCleanup,
  forceCompleteShipment,
  upsertPendingQuery,
  removePendingQuery,
} from "./storage/shipments";
export { saveCloudPddParcels, saveCloudPddParcelSource, savePlatformParcelData } from "./storage/platform-parcels";
export {
  expireDueParcelHandoffs,
  saveRecognizedParcelCode,
  insertRecognizedParcelCode,
  deleteIndependentParcelCode,
  completeIndependentParcelCode,
  saveRecognizedShipmentPickup,
  toggleParcelArtwork,
  completeCurrentParcelCard,
  setPickupCardNote,
  setParcelHandoffWindow,
} from "./storage/pickup";
export {
  type RefreshCommitFence,
  type RefreshStateCommit,
  refreshValueFingerprint,
  commitRefreshState,
  type TargetShipmentRefreshCommit,
  commitTargetShipmentRefresh,
  type RoutePointerTarget,
  commitRoutePointers,
} from "./storage/refresh";
export {
  acknowledgeShipmentNotification,
  acknowledgeShipmentNotificationsSnapshot,
  deferShipmentNotification,
  deferShipmentNotificationSnapshot,
  releaseShipmentNotificationSnapshot,
} from "./storage/reminders";
export {
  acknowledgeEnhancementUnsubscribe,
  bindingsForSource,
  addBinding,
  enableBindingEnhancement,
  removeBinding,
} from "./storage/accounts";
export { parcelCardKey } from "./parcel-pickup";

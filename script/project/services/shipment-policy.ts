/**
 * Pipi Deliveries iOS 快递归属仲裁、选包优先级与冻结策略纯函数中心（AGENTS §9）。
 *
 * - **职责边界**：实现三级数据优先级（feed 增量 -> 京东/菜鸟 H5 -> 手动链；顺丰 Online 例外）、粘性选包、
 *   结构化状态覆盖、京东已签收列表头条窄例外、头条与状态 5 分钟对齐探针及签收三态冻结判定。
 * - **无副作用约束**：本模块仅对内存快照做确定性计算，不直接触发网络请求或文件 I/O。
 * - **跨端对等文件**：Pipi `ExpressRepository.java` / `ExpressDetailTimelinePolicy.java`、
 *   Lite `ExpressRepository.java` / `Kuaidi100TimelinePolicy.java`、Bot `pipi-bot/bot/express.py`。
 */
export {
  MANUAL_REFRESH_MIN_INTERVAL_MS,
  isFrozenSignedNotification,
  hasCachedTimelineBeforeKdniao,
  hasTimelineStartBeforeKdniao,
  hasPickerTimelineStart,
  needsDetailFallback,
  hasCachedKdniaoTimeline,
  hasSettledTimelineHistory,
  hasUsableShipmentDynamics,
  cainiaoHasTrajectoryGap,
  cainiaoCandidateAlignsWithLatestStatus,
  statusAlignmentTimes,
  FORCED_COMPLETION_REFRESH_WINDOW_MS,
  signedTripleReached,
  forcedCompletionRefreshOpen,
  signedRefreshFrozen,
  refreshGateView,
  shouldRefreshShipmentRow,
  shipmentDetailComplete,
  shipmentDetailIncompleteReason,
  activeManualRefreshLease,
  ownsManualRefreshLease,
  beginManualRefreshAttempt,
  releaseManualRefreshLease,
  manualRefreshIntervalElapsed,
  shouldScheduleManualRefresh,
  manualPullHistoryIncomplete,
  needsAutomaticListSupplement,
  isHomeAccountQuerySource,
  type DetailEntryQueryReason,
  detailEntryQueryReason,
  needsDetailEntryQuery,
  hasSinglePddDetailTrack,
} from "./shipment-policy/refresh";
export {
  AUTOMATIC_TAKEOVER_COOLDOWN_MS,
  applyTargetedAccountShipment,
  observeQualifiedAutomaticShipment,
  absorbAutomaticShipment,
  accountShipmentReusesWaybill,
  manualShipmentReusedBy,
  accountShipmentIsSupersededRecord,
  reusedWaybillShipment,
  applyAccountShipment,
  invalidateAutomaticOwner,
  type AutomaticRefreshExecution,
  recordAutomaticOwnerRefresh,
} from "./shipment-policy/automatic";
export {
  FOREIGN_PACKAGE_ANCHOR_SLACK_MS,
  foreignPackageAnchorMs,
  isForeignManualPackage,
  isVerifiedKuaidi100Timeline,
  shipmentStageRank,
  headlineStageAtLeastStatus,
  resolveFirstHeadlineTrackStage,
  isShunFengSourceShipment,
  isJingDongSourceShipment,
  mergeAutomaticSourceTimeline,
  cainiaoAutomaticNeedsH5Supplement,
  activateCainiaoManualFallback,
  clearCainiaoManualFallback,
  jingDongAutomaticH5TimelineAvailable,
  isJingDongCarrierShipment,
  isFrozenJingDongShipment,
  forcedCompletedAt,
  currentPddCloudOrigin,
  pddDispatchTime,
  pddDispatchEvent,
  hasPddParcelSource,
  displayWaybill,
  unprojectedAccountOrder,
  isCompletedUnprojectedAccountOrder,
  manualTimelineOwnsShipment,
  usesManualSourceQuery,
  supportsOrdinaryAutomaticDetailSupplement,
  needsAutomaticManualFallback,
  sourceTimelineOwnsShipment,
  jingDongFeedReachedPickup,
  jingDongSignedGapCompletionAt,
  jingDongSignedHistoryGap,
  jingDongOrderPastPickup,
  isCainiaoV5AutomaticShipment,
  isCainiaoEnhancementActive,
  cainiaoSamsungPackage,
} from "./shipment-policy/timelines";
export { rankShipmentDetailCandidates } from "./shipment-policy/ranking";
export {
  hasRealShipmentHeadline,
  shipmentSelectionEvidence,
  shipmentHeadlineMatchesStatus,
  selectShipmentDetailPresentation,
  jingDongOrderStagePrepended,
  shipmentDetailCandidateEvidence,
  rawListCaptureCompletionAt,
  hasEligibleShunFengManualTimeline,
  withDetailSelection,
} from "./shipment-policy/details";
export type { ShipmentSelectionEvidence } from "./shipment-policy/status";
export {
  type CainiaoStatusAuthority,
  resolveCainiaoStatusAuthority,
  cainiaoTimelineMatchesStatus,
  selectShipmentTimeline,
  withoutForcedCompletion,
  statusPackageHeadlineShown,
  selectShipmentDetailTimeline,
} from "./shipment-policy/selection";
export {
  STATUS_ALIGNMENT_MS,
  type StatusAlignmentReason,
  type StatusAlignmentTimes,
  statusAlignmentGroupKey,
  type HeadlineBaseline,
  nodeNewerThanHeadline,
  type RawListStatus,
  statusAlignmentOutOfStep,
  statusAlignmentReason,
} from "./shipment-policy/alignment";
export {
  cainiaoSupplementTimes,
  firstCainiaoHeadlineMatchesStage,
  withFirstCainiaoDetailPolicy,
} from "./shipment-policy/cainiao";
export {
  type StoredHeadlineNode,
  headlineBaselineBefore,
  shownHeadlineBaselineBefore,
  storedSignedNode,
  newerStoredNode,
  shownHeadlineNewerThan,
  signingNewerNodeArrived,
  rawListStatus,
  withoutStaleStatusClock,
  staleStatusClockFor,
} from "./shipment-policy/headline-history";
export type { DetailIncompleteReason } from "./shipment-policy/quality";
export {
  sameCanonicalWaybill,
  asAccountDetailObservation,
  isHistoricalAccountDuplicate,
} from "./shipment-policy/account-merge";
export {
  automaticBindingIdentityOf,
  automaticSourceOf,
  normalizeAutomaticOwnership,
  isQualifiedAutomaticShipment,
} from "./shipment-policy/ownership";
export {
  preserveSettledShipment,
  applySameSourceTimeline,
  applyManualShipment,
  rebaseManualTimelineCaches,
  absorbManualShipment,
  absorbHistoricalShipment,
} from "./shipment-policy/manual";
export { isHeadlinePlaceholder } from "./status";

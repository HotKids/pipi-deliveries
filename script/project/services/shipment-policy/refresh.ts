import { timelineNormalizedStatus } from "../worker-status";
import { normalizeTimelineSlot, TIMELINE_SLOT } from "../timeline-slot";
import type { Shipment, TimelinePackage, TrackNode } from "../../models";
import {
  containsTimelinePickupTrack,
  containsTimelineStartTrack,
  latestTimelineTrackSemantic,
  manualTimelineIsComplete,
  isNonEventDetail,
  normalizeWaybill,
  selectTimelineAuthority,
  terminalEvidenceAtMs,
  shipmentDetailPresentationStatus,
  shipmentPresentationStatus,
  shouldRefreshShipment,
  timedTracks,
  timelineCapability,
  timelineLatestEventAt,
  isJingDongOrderCompletionNode,
} from "../status";
import {
  sourceTimeline,
  manualTimelines,
  isForeignManualPackage,
  selectedManualTimelines,
  accountPresentationReference,
  PRE_KDNIAO_TIMELINE_PROVIDERS,
  isShunFengManualTimeline,
  timelineForCapability,
  timelineHasUsableHistory,
  hasSourceProvider,
  isShunFengSourceShipment,
  forcedCompletedAt,
  hasPddParcelSource,
  displayWaybill,
  unprojectedAccountOrder,
  sourceTimelineOwnsShipment,
  jingDongSignedHistoryGap,
  isCainiaoV5AutomaticShipment,
} from "./timelines";
import { detailHistoryCandidates } from "./ranking";
import type { ShipmentSelectionEvidence } from "./status";
import {
  cainiaoTimelineMatchesStatus,
  selectShipmentTimeline,
  withStatusPackageHeadline,
  alignmentReading,
  withoutForcedCompletion,
  selectUnalignedShipmentTimeline,
  selectShipmentDetailTimeline,
} from "./selection";
import {
  STATUS_ALIGNMENT_MS,
  type StatusAlignmentTimes,
  type AlignmentReading,
  coarseAlignmentPackage,
} from "./alignment";
import {
  withoutTemporaryReviews,
  withoutKeptReviewNodes,
  shunFengHistoryReferenceAt,
  projectedJdCarrierStatusMissing,
  type DetailIncompleteReason,
  timelineStatusIncompleteReason,
  detailTimelineIncompleteReason,
} from "./quality";

export const MANUAL_REFRESH_MIN_INTERVAL_MS = 30_000;

function isStructuredCompletedWaybillShipment(
  shipment: Shipment | undefined,
): boolean {
  if (!shipment || unprojectedAccountOrder(shipment) || !displayWaybill(shipment)) {
    return false;
  }
  const sourceView = withoutForcedCompletion(shipment);
  if (shipmentPresentationStatus(sourceView).semantic !== "COMPLETED") {
    return false;
  }
  const candidates = [
    sourceView.timeline,
    sourceView.sourceTimeline,
    ...(sourceView.manualTimelines ?? []),
  ];
  return candidates.some(
    (pkg) =>
      pkg != null &&
      pkg.semantic === "COMPLETED" &&
      (pkg.structuredStatus === true || timelineNormalizedStatus(pkg)?.structured === true),
  );
}

/**
 * Owner 2026-11-28 / 2026-11-29 (A4 / I8-2 / I9-1, four-client parity): suppress repeat ordinary
 * post-signing notifications ONLY when a parcel with a real waybill was already in confirmed
 * structured `COMPLETED` (`previous`) and the incoming displayed status (`current`, without manual
 * right-swipe latch) is still `COMPLETED`. Purely text-inferred `COMPLETED` without structured
 * `COMPLETED` never freezes, and real transitions out of `COMPLETED` (such as `DANGER`,
 * `WAITING_PICKUP`, `PICKED`, `DELIVERY`, `TRANSIT`) notify normally.
 */
export function isFrozenSignedNotification(
  previous: Shipment | undefined,
  current?: Shipment | undefined,
): boolean {
  if (!isStructuredCompletedWaybillShipment(previous)) return false;
  if (current === undefined) return true;
  if (unprojectedAccountOrder(current) || !displayWaybill(current)) return false;
  return shipmentPresentationStatus(withoutForcedCompletion(current)).semantic === "COMPLETED";
}

/** Detail refresh reuses these durable caches before requesting KDNiao. */
export function hasCachedTimelineBeforeKdniao(shipment: Shipment): boolean {
  if (isShunFengSourceShipment(shipment)) {
    return selectedManualTimelines(shipment).some((timeline) =>
      isShunFengManualTimeline(timeline) &&
      PRE_KDNIAO_TIMELINE_PROVIDERS.has(normalizeTimelineSlot(timeline.provider)) &&
      timelineHasUsableHistory(timeline)
    );
  }
  const source = sourceTimeline(shipment);
  if (
    source && sourceTimelineOwnsShipment(shipment) &&
    timelineHasUsableHistory(source)
  ) return true;
  return manualTimelines(shipment).some((timeline) =>
    PRE_KDNIAO_TIMELINE_PROVIDERS.has(
      normalizeTimelineSlot(timeline.provider),
    ) && timelineHasUsableHistory(timeline)
  );
}

/** Revalidate accumulated origin evidence against the current whole-package clock and status. */
export function hasTimelineStartBeforeKdniao(shipment: Shipment): boolean {
  const source = sourceTimeline(shipment);
  const sf = isShunFengSourceShipment(shipment);
  // SF account/query/H5 packages are display fallback, never evidence that its manual chain is complete.
  const manuals = sf
    ? selectedManualTimelines(shipment).filter(isShunFengManualTimeline)
    : manualTimelines(shipment);
  return hasAlignedTimelineStart(shipment, [
    ...(!sf && source ? [source] : []),
    ...manuals.filter((timeline) =>
      PRE_KDNIAO_TIMELINE_PROVIDERS.has(
        normalizeTimelineSlot(timeline.provider),
      )
    ),
  ]);
}

/** Only the refreshed Picker's aligned accumulated origin can stop the primary round. */
export function hasPickerTimelineStart(shipment: Shipment): boolean {
  return hasAlignedTimelineStart(shipment, manualTimelines(shipment).filter((timeline) =>
    normalizeTimelineSlot(timeline.provider) === TIMELINE_SLOT.V6_QUERY
  ));
}

function hasAlignedTimelineStart(input: Shipment, packages: readonly TimelinePackage[]): boolean {
  // Judged as an ordinary row while a right-swipe sign-off still refreshes (用户 2026-10-02「显示已签收、照常刷新」).
  const shipment = withoutTemporaryReviews(refreshGateView(input));
  const candidates = packages.map((timeline) => withoutKeptReviewNodes(input, timeline));
  const pool = detailHistoryCandidates(shipment);
  const waybill = displayWaybill(shipment);
  const now = Date.now();
  const sf = isShunFengSourceShipment(shipment);
  const references = sf ? pool.sfManuals : pool.candidates;
  const reference = sf ? null : shipment.identity.manuallyAdded
    ? references.filter(candidate => normalizeWaybill(candidate.waybill) === waybill &&
      timelineLatestEventAt(candidate) > 0 && timelineLatestEventAt(candidate) <= now)
      .reduce<TimelinePackage | null>((latest, candidate) =>
      !latest || timelineLatestEventAt(candidate) > timelineLatestEventAt(latest) ? candidate : latest, null)
    : accountPresentationReference(shipment);
  const sfReferenceAt = shunFengHistoryReferenceAt(shipment, references);
  const referenceAt = Math.max(reference ? timelineLatestEventAt(reference) : 0, sfReferenceAt);
  if (!(referenceAt > 0 && referenceAt <= now)) return false;
  const selected = selectShipmentDetailTimeline(shipment);
  const expected = shipmentDetailPresentationStatus(shipment, selected).semantic;
  const terminalAt = terminalEvidenceAtMs({ ...shipment, timeline: selected });
  return candidates.some(timeline =>
    normalizeWaybill(timeline.waybill) === waybill &&
    !isForeignManualPackage(shipment, timeline) &&
    detailTimelineIncompleteReason(timeline, reference, expected, terminalAt,
      containsTimelineStartTrack(timeline.tracks), sfReferenceAt, pool.sfManuals) === null
  );
}

function timelineCompleteEnoughForFallback(value: TimelinePackage | null): boolean {
  if (!value) return false;
  return timedTracks(value.tracks).length > 0 && manualTimelineIsComplete(value);
}

/** Source-specific final-fallback gate used only by an explicit detail refresh. */
export function needsDetailFallback(input: Shipment): boolean {
  const shipment = withoutTemporaryReviews(input);
  if (isShunFengSourceShipment(shipment)) return !hasTimelineStartBeforeKdniao(shipment);
  if (
    containsTimelineStartTrack(
      selectShipmentDetailTimeline(shipment).tracks,
    )
  ) return false;
  const source = sourceTimeline(shipment);
  const manuals = selectedManualTimelines(shipment);
  const local = timelineForCapability(manuals, "local");
  const route = timelineForCapability(manuals, "route");
  const web = timelineForCapability(manuals, "web");
  if (shipment.identity.manuallyAdded) {
    return ![local, web, route].some(timelineCompleteEnoughForFallback);
  }
  if (hasSourceProvider(shipment, "JingDong")) {
    return ![source, web].some((timeline) =>
      Boolean(timeline && timedTracks(timeline.tracks).length)
    );
  }
  if (hasSourceProvider(shipment, "CaiNiao")) {
    return ![source, web, local].some(timelineCompleteEnoughForFallback);
  }
  return !hasCachedTimelineBeforeKdniao(shipment);
}

export function hasCachedKdniaoTimeline(shipment: Shipment): boolean {
  return manualTimelines(shipment).some((timeline) =>
    timelineCapability(timeline.provider) === "fallback" &&
    manualTimelineIsComplete(timeline)
  );
}

export function hasSettledTimelineHistory(input: Shipment, now = Date.now()): boolean {
  // A right-swipe sign-off settles the row only once it is hard-frozen (用户 2026-10-02「我已取件这种硬冻结 也要等三态都是
  // 签收才冻结」); before that its own sources decide, as for any row.
  const shipment = refreshGateView(input, now);
  if (forcedCompletedAt(shipment)) return true;
  const timeline = withoutTemporaryReviews(shipment).timeline;
  return (
    timeline.semantic === "COMPLETED" || timeline.semantic === "CANCELLED"
  ) && terminalEvidenceAtMs(shipment, now) > 0 && timelineHasUsableHistory(timeline);
}

export function hasUsableShipmentDynamics(shipment: Shipment): boolean {
  const timeline = selectShipmentTimeline(withoutTemporaryReviews(shipment));
  return Boolean(String(timeline.latestDetail || "").trim() &&
    !isNonEventDetail(timeline.latestDetail)) || timedTracks(timeline.tracks).length > 0;
}

export function cainiaoHasTrajectoryGap(input: Shipment, now = Date.now()): boolean {
  const shipment = withoutTemporaryReviews(refreshGateView(input, now));
  if (!isCainiaoV5AutomaticShipment(shipment) || shipment.timeline.provider === "demo") return false;
  const raw = sourceTimeline(shipment);
  if (raw?.semantic === "CANCELLED") return false;
  const evidence: ShipmentSelectionEvidence = {
    historyProvider: "none", headlineProvider: "none", statusProvider: "none", selectionReason: "source_policy",
  };
  const unaligned = selectUnalignedShipmentTimeline(shipment, evidence);
  const candidate = withStatusPackageHeadline(shipment, unaligned, evidence.headlineProvider, evidence);
  if (candidate.semantic === "CANCELLED") return false;
  if (candidate.structuredStatus === true && candidate.semantic !== "UNKNOWN") {
    return !cainiaoTimelineMatchesStatus(shipment, candidate, evidence.headlineProvider);
  }
  return !timedTracks(candidate.tracks).length && Boolean(shipment.accountRecord);
}

export function cainiaoCandidateAlignsWithLatestStatus(shipment: Shipment, now = Date.now()): boolean {
  return !cainiaoHasTrajectoryGap(shipment, now);
}

/**
 * Alignment reads the source status, pre-alignment headline and selected history, without temporary JD reviews.
 * Missing status time borrows a valid donor node only for comparison; a sign-off latch never supplies evidence.
 * See docs/EXPRESS_HEAD_STATUS_ALIGNMENT_20261002.md, the 2026-10-08 revision.
 */
export function statusAlignmentTimes(
  input: Shipment,
  now = Date.now(),
): StatusAlignmentTimes | null {
  const shipment = refreshGateView(input, now);
  if (forcedCompletedAt(shipment)) return null;
  return statusAlignmentReading(shipment)?.times ?? null;
}

/** The three times and the status they belong to, read on a row without the sign-off latch. */
function statusAlignmentReading(input: Shipment): AlignmentReading | null {
  const shipment = withoutTemporaryReviews(input);
  const evidence: ShipmentSelectionEvidence = { historyProvider: "none", headlineProvider: "none",
    statusProvider: "none", selectionReason: "source_policy" };
  return alignmentReading(shipment, selectUnalignedShipmentTimeline(shipment, evidence), evidence.headlineProvider);
}

/**
 * 手动签收后仍照常刷新的最长时间（用户 2026-10-02 手动签收满 72 小时硬冻结）：满 72 小时仍未三态签收，也按硬冻结处理。
 */
export const FORCED_COMPLETION_REFRESH_WINDOW_MS = 72 * 60 * 60_000;

/**
 * 签收三态（用户 2026-10-02「头条 状态 详情页 都推进到了签收状态（之前京东定的那种临时签收例外）就冻结快递 后续不再进行任何
 * 刷新」，弹窗判据「按时间对齐」，协调方规格「签收三态冻结」）。三个时间就是状态对齐比较的那三个
 * （statusAlignmentTimes）：S 是已签收的结构化状态，状态时间 T 有效（> 0、不在未来）；头条时间 H 与本地详情最新一条 D 都有，
 * 且都不早于 T 五分钟以上（与状态对齐同一个五分钟）。iOS 详情页都是原生页，D 总在比较之列。另有两条：
 * - 京东业务来源行的头条或详情最新一条是 AGENTS §9 保留为首次签收证据的评价 / 订单完成节点（「临时头条」）时不算——识别沿用
 *   isJingDongOrderCompletionNode（已清理的包里还剩的这类节点就是保留下来的那条）；
 * - 京东签收缺口那一次京粉页（jingDongSignedHistoryGap，详情下拉在详情不完整时放行）还没用掉时不算：先跑那一次再冻结。
 *   用掉没有读每行的签收后台账（用户 2026-10-03「这轮就统一」，优化 1：这一代里京粉页有过回答就算用掉）。
 * 手动签收行读来源自己的结构化状态（withoutForcedCompletion），点击时间不算签收证据。取消件不参与。
 * 还没投影出真实运单号的京东订单行从不算到达（用户 2026-10-02 未投影出真实运单号前不冻结，取到运单号后再判定，与 Lite 现状一致）：取号与它
 * 既有的刷新照旧跑，投影出运单号以后才按上面的三态判。
 */
export function signedTripleReached(input: Shipment, now = Date.now()): boolean {
  const shipment = withoutForcedCompletion(input);
  if (unprojectedAccountOrder(shipment)) return false;
  const reading = statusAlignmentReading(shipment);
  if (!reading || reading.semantic !== "COMPLETED" || !reading.trustedTime) return false;
  if (reading.headlineSemantic !== "UNKNOWN" && reading.headlineSemantic !== "COMPLETED") return false;
  if (reading.detail && !["UNKNOWN", "COMPLETED"].includes(latestTimelineTrackSemantic([reading.detail]))) return false;
  if (reading.sf && (!reading.headline || reading.packages.some(timeline =>
      timeline.provider === reading.headline!.provider && coarseAlignmentPackage(shipment, timeline)) ||
      coarseAlignmentPackage(shipment, selectUnalignedShipmentTimeline(shipment)))) return false;
  const { statusAtMs, headlineAtMs, detailAtMs } = reading.times;
  const floor = statusAtMs - STATUS_ALIGNMENT_MS;
  if (!(statusAtMs <= now && headlineAtMs > 0 && headlineAtMs >= floor && detailAtMs > 0 && detailAtMs >= floor)) {
    return false;
  }
  const shown = selectUnalignedShipmentTimeline(shipment);
  const newest = timedTracks(shown.tracks).reduce<TrackNode | null>(
    (latest, track) => !latest || track.timeMs! > latest.timeMs! ? track : latest,
    null,
  );
  if (isJingDongOrderCompletionNode(shown, shipment.identity, shown.latestDetail) ||
      (newest && isJingDongOrderCompletionNode(shown, shipment.identity, newest.detail))) return false;
  return !(jingDongSignedHistoryGap(shipment) && shipmentDetailIncompleteReason(shipment) !== null);
}

/**
 * 右滑签收（forcedCompletedAtMs）之后还照常刷新吗（用户 2026-10-02「我已取件这种硬冻结 也要等三态都是签收才冻结」，弹窗
 * 「iOS 右滑签收一起改」「显示已签收、照常刷新」）：点击后来源自己的三态没到签收、也没满 72 小时时为真。展示不变（立即已签收、
 * 状态闩住、不发通知、只能删行撤销）。
 */
export function forcedCompletionRefreshOpen(shipment: Shipment, now = Date.now()): boolean {
  const forcedAt = forcedCompletedAt(shipment);
  if (!forcedAt || now - forcedAt >= FORCED_COMPLETION_REFRESH_WINDOW_MS) return false;
  return !signedTripleReached(shipment, now);
}

/**
 * 签收冻结：本机不再为这一行发起任何逐票请求（定时 / 后台、打开详情与详情下拉、手动链、京粉页、快递100、快递鸟、
 * 状态对齐强刷、首页下拉里这一行的逐票工作）。普通行在三态到签收时冻结；手动签收行在三态到签收或点击满 72 小时
 * 后进入硬冻结。来源账号的列表同步、承运商识别与身份（运单号）提取不在此列；条件不再成立时自然解冻。
 */
export function signedRefreshFrozen(shipment: Shipment, now = Date.now()): boolean {
  return forcedCompletedAt(shipment)
    ? !forcedCompletionRefreshOpen(shipment, now)
    : signedTripleReached(shipment, now);
}

/**
 * What the refresh gates read: a right-swipe signed row still inside its refresh window is judged as the ordinary row
 * its own sources make it (用户 2026-10-02「显示已签收、照常刷新」); every other row, including a hard-frozen signed
 * one, is read as it is.
 */
export function refreshGateView(shipment: Shipment, now = Date.now()): Shipment {
  return forcedCompletionRefreshOpen(shipment, now) ? withoutForcedCompletion(shipment) : shipment;
}

/**
 * The row-level counterpart of status.ts shouldRefreshShipment for scheduled and explicit refresh decisions: the
 * signed freeze above, and a right-swipe signed row inside its window refreshes by its own status.
 */
export function shouldRefreshShipmentRow(shipment: Shipment, now = Date.now()): boolean {
  return shouldRefreshShipment(refreshGateView(shipment, now), now) &&
    (forcedCompletedAt(shipment) > 0 || !signedTripleReached(shipment, now));
}

export function shipmentDetailComplete(shipment: Shipment): boolean {
  return shipmentDetailIncompleteReason(shipment) === null;
}

/**
 * 刷新、完整缓存、冻结、进详情查询这些闸门照 HEAD 的样子判（助手按用户 2026-09-27 规则对齐）：临时评价不算，按去掉它
 * 的整行来看。
 */
export function shipmentDetailIncompleteReason(input: Shipment): DetailIncompleteReason | null {
  // A right-swipe signed row inside its refresh window is judged by its own status, as an ordinary row (用户 2026-10-02
  // 「显示已签收、照常刷新」).
  const shipment = withoutTemporaryReviews(refreshGateView(input));
  const selected = selectShipmentDetailTimeline(shipment);
  if (!timedTracks(selected.tracks).length) return "no_tracks";
  if (normalizeTimelineSlot(selected.provider) === TIMELINE_SLOT.V3_LIST) return "time_mismatch";
  if (projectedJdCarrierStatusMissing(shipment, selected)) return "status_unknown";
  const expected = shipmentDetailPresentationStatus(shipment, selected).semantic;
  const terminalAt = terminalEvidenceAtMs({ ...shipment, timeline: selected });
  const statusReason = timelineStatusIncompleteReason(selected, expected, terminalAt);
  if (statusReason) return statusReason;
  // SF's coarse feed can stay unchanged while the carrier adds events; alignment cannot freeze an active parcel.
  if (isShunFengSourceShipment(shipment) && selected.semantic !== "COMPLETED" && selected.semantic !== "CANCELLED") {
    return "sf_active";
  }
  const sfManuals = isShunFengSourceShipment(shipment) ? detailHistoryCandidates(shipment).sfManuals : [];
  const source = isShunFengSourceShipment(shipment) ? null : accountPresentationReference(shipment);
  const acceptedAt = shunFengHistoryReferenceAt(shipment, sfManuals);
  const sourceAt = Math.max(source ? timelineLatestEventAt(source) : 0, acceptedAt);
  // 没有 feed 作时间基准（纯手动件、feed 没有有效时间）时判不了「到此为止」：只有终态才算完整，
  // 在途的照常允许重拉——beta51 实测 EMS 手动件下拉被当成已完整、100ms 就跳过了。
  if (sourceAt <= 0) {
    if (selected.semantic !== "COMPLETED" && selected.semantic !== "CANCELLED") return "missing_source_time";
    return containsTimelinePickupTrack(selected.tracks) ? null : "missing_pickup";
  }
  const incomplete = detailTimelineIncompleteReason(selected, source, expected, terminalAt,
    containsTimelinePickupTrack(selected.tracks), acceptedAt, sfManuals);
  if (incomplete) return incomplete;
  return isCainiaoV5AutomaticShipment(shipment) && cainiaoHasTrajectoryGap(shipment) ? "time_mismatch" : null;
}

export function activeManualRefreshLease(
  shipment: Shipment,
  now: number,
): boolean {
  const lease = shipment.manualRefreshLease;
  if (!lease || !String(lease.attemptId || "").trim()) return false;
  const startedAtMs = Number(lease.startedAtMs);
  const expiresAtMs = Number(lease.expiresAtMs);
  return Number.isFinite(startedAtMs) &&
    Number.isFinite(expiresAtMs) &&
    startedAtMs > 0 &&
    expiresAtMs > startedAtMs &&
    now >= startedAtMs &&
    now < expiresAtMs;
}

export function ownsManualRefreshLease(
  shipment: Shipment | undefined,
  attemptId: string,
): boolean {
  return Boolean(
    shipment?.manualRefreshLease?.attemptId &&
      shipment.manualRefreshLease.attemptId === attemptId,
  );
}

export function beginManualRefreshAttempt(
  shipment: Shipment,
  attemptId: string,
  startedAtMs: number,
  expiresAtMs: number,
): Shipment {
  return {
    ...shipment,
    manualRefreshAttemptAtMs: startedAtMs,
    manualRefreshLease: {
      attemptId,
      startedAtMs,
      expiresAtMs: Math.max(startedAtMs + 1, expiresAtMs),
    },
  };
}

export function releaseManualRefreshLease(
  shipment: Shipment,
  attemptId: string,
): Shipment {
  if (!ownsManualRefreshLease(shipment, attemptId)) return shipment;
  return { ...shipment, manualRefreshLease: undefined };
}

export function shouldScheduleManualRefresh(
  input: Shipment,
  now: number,
): boolean {
  // A right-swipe signed row inside its refresh window is scheduled by its own status (用户 2026-10-02「显示已签收、
  // 照常刷新」); once hard-frozen the latch below stops it, as before.
  const shipment = refreshGateView(input, now);
  if (Number(shipment.emptyTimelineHiddenAtMs) > 0) return false;
  if (forcedCompletedAt(shipment)) return false;
  // A local retention anchor is not delivery evidence; undated completion still needs refresh.
  if (hasSettledTimelineHistory(shipment, now)) return false;
  if (activeManualRefreshLease(shipment, now)) return false;
  const lastAttemptAtMs = Number(shipment.manualRefreshAttemptAtMs);
  // Owner 2026-11-10 (item 1): a Home list pull keeps this 30-second minimum too; it no longer bypasses it.
  if (
    Number.isFinite(lastAttemptAtMs) &&
    lastAttemptAtMs > 0 &&
    now >= lastAttemptAtMs &&
    now - lastAttemptAtMs < MANUAL_REFRESH_MIN_INTERVAL_MS
  ) {
    return false;
  }
  if (shipment.identity.manuallyAdded) {
    const selectedManual = selectTimelineAuthority(
      null,
      selectedManualTimelines(shipment),
    );
    if (selectedManual?.semantic === "COMPLETED" &&
      terminalEvidenceAtMs({ ...shipment, timeline: selectedManual }, now) > 0) {
      return !manualTimelineIsComplete(selectedManual);
    }
    return true;
  }
  if (hasSourceProvider(shipment, "ShunFeng")) {
    const selectedManual = selectTimelineAuthority(null, selectedManualTimelines(shipment));
    return !(
      selectedManual?.semantic === "COMPLETED" &&
      terminalEvidenceAtMs({ ...shipment, timeline: selectedManual }, now) > 0 &&
      manualTimelineIsComplete(selectedManual)
    );
  }
  return needsAutomaticListSupplement(shipment);
}

/**
 * Owner 2026-11-10 (item 1): a Home list pull skips a manual/SF row inside its per-waybill Picker/Moto cooldown unless
 * the history the list currently shows is incomplete — unknown status, no timed node, or no start (ordered/pickup) node.
 */
export function manualPullHistoryIncomplete(shipment: Shipment): boolean {
  const selected = selectShipmentTimeline(withoutTemporaryReviews(shipment));
  return selected.semantic === "UNKNOWN" || timedTracks(selected.tracks).length === 0 ||
    !containsTimelineStartTrack(selected.tracks);
}

/** List supplementation fills missing status or timed history after same-ticket cache selection. */
export function needsAutomaticListSupplement(shipment: Shipment): boolean {
  if (shipment.identity.manuallyAdded || shipment.identity.bindingSource !== "interface5" ||
      unprojectedAccountOrder(shipment) || displayWaybill(shipment).length < 6) return false;
  const selected = selectShipmentTimeline(withoutTemporaryReviews(shipment));
  return selected.semantic === "UNKNOWN" || timedTracks(selected.tracks).length === 0;
}

/** Home handles these account sources before considering independent manual work. */
export function isHomeAccountQuerySource(shipment: Shipment): boolean {
  const provider = String(shipment.identity.sourceProvider || "").toLowerCase();
  return !shipment.identity.manuallyAdded && shipment.identity.bindingSource === "interface5" &&
    (provider === "jingdong" || provider === "cainiao");
}

/** 打开详情时查 v5 的理由：账号状态要刷新。 */
export type DetailEntryQueryReason = "refresh";

/**
 * 用户 2026-10-03「v5 对不上并进对齐」（优化 2）：京东接口 5 列表最新一条与详情最新一条对不上（原来一分钟、只记在内存里）
 * 不再是打开详情查 v5 的理由；超过五分钟的由状态对齐（services/status-alignment.ts）按同一份持久化的「同组时间只刷一次」
 * 记录强刷，京东件的强刷先问按件详情。打开详情的其余行为不变。
 */
export function detailEntryQueryReason(input: Shipment): DetailEntryQueryReason | null {
  // 签收三态冻结（用户 2026-10-02「头条 状态 详情页 都推进到了签收状态…就冻结快递 后续不再进行任何刷新」）：打开详情不再查，
  // 详情页照常显示缓存。右滑签收的行在硬冻结之前按来源自己的状态判（用户 2026-10-02「我已取件这种硬冻结 也要等三态都是签收
  // 才冻结」）。
  if (signedRefreshFrozen(input)) return null;
  const shipment = refreshGateView(input);
  const provider = String(shipment.identity.sourceProvider || "").toLowerCase();
  const selected = selectShipmentTimeline(shipment);
  if (shipment.identity.manuallyAdded || !shipment.accountRecord ||
      (provider !== "jingdong" && provider !== "cainiao") ||
      // Complete cached JD history does not prove its account status is still current.
      !((provider === "jingdong" && selected.semantic !== "CANCELLED") ||
        !shipmentDetailComplete(shipment) || selected.semantic === "UNKNOWN")) return null;
  return shouldRefreshShipment({ ...shipment, timeline: selected }) ? "refresh" : null;
}

export function hasSinglePddDetailTrack(shipment: Shipment): boolean {
  return shipment.identity.manuallyAdded && !forcedCompletedAt(shipment) && hasPddParcelSource(shipment) &&
    timedTracks(selectShipmentDetailTimeline(shipment).tracks).length === 1;
}

export function needsDetailEntryQuery(shipment: Shipment): boolean {
  // A background PDD import can have a single structured signing before the manual history round runs.
  if (shipment.identity.manuallyAdded) {
    return hasSinglePddDetailTrack(shipment) && shipmentPresentationStatus(shipment).semantic === "COMPLETED" &&
      !shipmentDetailComplete(shipment);
  }
  return detailEntryQueryReason(shipment) !== null;
}

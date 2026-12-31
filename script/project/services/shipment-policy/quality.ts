import { timelineNormalizedStatus } from "../worker-status";
import { isValidNonFutureStatusClock, preservesDeliveryProgress } from "../terminal-clock-policy";
import { normalizeTimelineSlot, TIMELINE_SLOT } from "../timeline-slot";
import type { Shipment, StatusSemantic, TimelinePackage, TrackNode } from "../../models";
import {
  compareTimelineProviderOrder,
  containsTimelinePickupTrack,
  latestTimelineTrackStatuses,
  manualTimelineIsComplete,
  normalizedProjectedWaybill,
  normalizeWaybill,
  parseProviderTime,
  timedTracks,
  timelineCapability,
  timelineLatestEventAt,
  timelineLatestTrackAt,
  isJingDongOrderCompletionNode,
} from "../status";
import { primaryH5Provider } from "../jt-h5";
import {
  isVerifiedKuaidi100Timeline,
  selectedManualTimelines,
  accountPresentationCandidates,
  accountPresentationReference,
  displayedTimelinePresentation,
  pddDispatchTime,
  isShunFengSourceShipment,
  isJingDongSourceShipment,
  cainiaoAutomaticNeedsH5Supplement,
  cainiaoManualFallbackActivated,
  displayWaybill,
  shipmentStageRank,
  unprojectedAccountOrder,
  supportsOrdinaryAutomaticDetailSupplement,
  isCainiaoV5AutomaticShipment,
  isCainiaoEnhancementActive,
} from "./timelines";

const temporaryReviewViews = new WeakMap<Shipment, Shipment>();

/**
 * The row as HEAD saw it (助手按用户 2026-09-27 规则对齐): every package without its kept review nodes, status
 * untouched. Refresh, complete-cache, freeze and entry-query gates read this; display and ranking read the row itself.
 */
export function withoutTemporaryReviews(shipment: Shipment): Shipment {
  const cached = temporaryReviewViews.get(shipment);
  if (cached) return cached;
  const strip = (timeline: TimelinePackage) => withoutKeptReviewNodes(shipment, timeline);
  const timeline = strip(shipment.timeline);
  const source = shipment.sourceTimeline ? strip(shipment.sourceTimeline) : shipment.sourceTimeline;
  const manuals = shipment.manualTimelines?.map(strip);
  const changed = timeline !== shipment.timeline || source !== shipment.sourceTimeline ||
    Boolean(manuals?.some((value, index) => value !== shipment.manualTimelines![index]));
  const value = changed
    ? { ...shipment, timeline, sourceTimeline: source, ...(manuals ? { manualTimelines: manuals } : {}) }
    : shipment;
  temporaryReviewViews.set(shipment, value);
  return value;
}

/**
 * A package without the review nodes kept as first signing (用户 2026-09-27: temporary nodes), for the
 * baselines that ask how far the real trace reached. Status fields stay as the package gave them.
 */
export function withoutKeptReviewNodes(shipment: Shipment, timeline: TimelinePackage): TimelinePackage {
  const isReview = (detail: string) => isJingDongOrderCompletionNode(timeline, shipment.identity, detail);
  const tracks = timeline.tracks.filter((track) => !isReview(track.detail));
  if (tracks.length === timeline.tracks.length && !isReview(timeline.latestDetail)) return timeline;
  const latest = timedTracks(tracks).reduce<TrackNode | null>(
    (newest, track) => !newest || track.timeMs! > newest.timeMs! ? track : newest,
    null,
  ) || tracks[0];
  return { ...timeline, tracks, latestDetail: latest?.detail || "", latestTimeText: latest?.timeText || "" };
}

export function isTerminalSemantic(semantic: string): boolean {
  return semantic === "COMPLETED" || semantic === "CANCELLED";
}

/** Only a packet's own dated shipment status can advance a competing history. */
export function queryProgress(shipment: Shipment, packet: TimelinePackage) {
  const statusAt = packet.statusEventAtMs;
  const slot = normalizeTimelineSlot(packet.provider);
  const projection = timelineNormalizedStatus(packet);
  if (unprojectedAccountOrder(shipment) || packet.semantic === "UNKNOWN" || packet.semantic === "DANGER" ||
      packet.semantic === "CANCELLED" || !packet.structuredStatus || !isValidNonFutureStatusClock(statusAt) ||
      slot === TIMELINE_SLOT.CN_H5 || slot === TIMELINE_SLOT.JD_H5 || slot === TIMELINE_SLOT.V3_LIST ||
      (slot === TIMELINE_SLOT.K100_H5 && projectedJdCarrierStatusMissing(shipment, packet)) ||
      (packet.normalizedStatus && projection?.scope !== "SHIPMENT") ||
      !packet.waybill || normalizeWaybill(packet.waybill) !== displayWaybill(shipment)) return null;
  const latest = timelineLatestTrackAt(packet);
  return isValidNonFutureStatusClock(latest)
    ? { rank: shipmentStageRank(packet.semantic), latest, statusAt, priority: projection?.priority || 0, packet }
    : null;
}

/** A stored selection may outlive its provider cache. Never borrow its status for another packet. */
export function retainedDeliveryPacket(
  shipment: Shipment, previous: TimelinePackage | null, selected: TimelinePackage,
): TimelinePackage | null {
  return previous && preservesDeliveryProgress(previous, selected) && queryProgress(shipment, previous) ? previous : null;
}

type QueryProgress = NonNullable<ReturnType<typeof queryProgress>>;

export function stationDelivery(timeline: TimelinePackage): boolean {
  const status = timelineNormalizedStatus(timeline);
  return status?.scope === "SHIPMENT" && status.structured && status.semantic === "DELIVERY" &&
    status.code === "STA_DELIVERING";
}

/** Only station dispatch holds its subtype across different event times. */
export function preferredQuerySubtype(left: QueryProgress, right: QueryProgress): boolean {
  const semantic = left.packet.semantic;
  if (semantic !== right.packet.semantic || semantic === "COMPLETED") return false;
  if (semantic === "DELIVERY" && stationDelivery(left.packet) !== stationDelivery(right.packet)) {
    return stationDelivery(left.packet);
  }
  return left.latest === right.latest && left.statusAt === right.statusAt && left.priority > right.priority;
}

export function canReplaceQuery(previous: QueryProgress, candidate: QueryProgress): boolean {
  const from = previous.packet.semantic;
  const to = candidate.packet.semantic;
  if (preservesDeliveryProgress(previous.packet, candidate.packet) || preferredQuerySubtype(previous, candidate)) return false;
  if (preferredQuerySubtype(candidate, previous)) return true;
  if (candidate.latest < previous.latest || candidate.statusAt < previous.statusAt) return false;
  if (from === "DELIVERY" && to === "WAITING_PICKUP" || from === "WAITING_PICKUP" && to === "DELIVERY") {
    return candidate.statusAt > previous.statusAt;
  }
  return candidate.rank >= previous.rank ||
    (from !== "COMPLETED" && previous.priority === 0 &&
      candidate.latest > previous.latest && candidate.statusAt > previous.statusAt);
}

export const STATUS_SEMANTICS = new Set<string>([
  "CANCELLED", "DANGER", "ORDERED", "SHIPPED", "PICKED", "TRANSIT", "DELIVERY", "WAITING_PICKUP",
  "COMPLETED", "UNKNOWN",
]);

function acceptedShunFengStatusAt(shipment: Shipment): number {
  const at = Number(shipment.timeline.statusEventAtMs) || 0;
  return isShunFengSourceShipment(shipment) && shipment.timeline.structuredStatus === true &&
    shipment.timeline.semantic !== "UNKNOWN" && at > 0 && at <= Date.now() ? at : 0;
}

function validShunFengReferenceTracks(timeline: TimelinePackage): TrackNode[] {
  const now = Date.now();
  return timedTracks(timeline.tracks).filter(track => track.timeMs! > 0 && track.timeMs! <= now);
}

function shunFengLatestReferenceTrackAt(timeline: TimelinePackage): number {
  return Math.max(0, ...validShunFengReferenceTracks(timeline).map(track => track.timeMs!));
}

/** A future node cannot erase valid history in the same SF provider packet. */
export function shunFengHistoryReferenceAt(shipment: Shipment, timelines: readonly TimelinePackage[]): number {
  if (!isShunFengSourceShipment(shipment)) return 0;
  const now = Date.now();
  let reference = acceptedShunFengStatusAt(shipment);
  for (const timeline of timelines) {
    if (normalizeWaybill(timeline.waybill) !== displayWaybill(shipment)) continue;
    for (const at of [timeline.statusEventAtMs || 0, parseProviderTime(timeline.latestTimeText) || 0,
      shunFengLatestReferenceTrackAt(timeline)]) {
      if (at > reference && at <= now) reference = at;
    }
  }
  return reference;
}

export function projectedJdOrderAccount(shipment: Shipment, account: TimelinePackage | null): boolean {
  // Legacy order observations can predate the Worker scope field. A verified shipment scope still wins.
  return !shipment.identity.manuallyAdded && Boolean(shipment.identity.accountOrder) &&
    isJingDongSourceShipment(shipment) && Boolean(normalizedProjectedWaybill(shipment.identity)) &&
    Boolean(account && timelineNormalizedStatus(account)?.scope !== "SHIPMENT" &&
      account.semantic !== "COMPLETED" && account.semantic !== "CANCELLED");
}

/** Legacy K100 history lacks the enum needed to resolve this order's shipment status. */
export function projectedJdCarrierStatusMissing(shipment: Shipment, timeline: TimelinePackage): boolean {
  const status = timelineNormalizedStatus(timeline);
  return projectedJdOrderAccount(shipment, accountPresentationReference(shipment)) &&
    normalizeTimelineSlot(timeline.provider) === TIMELINE_SLOT.K100_H5 &&
    normalizeWaybill(timeline.waybill) === displayWaybill(shipment) &&
    !(status?.scope === "SHIPMENT" && status.structured && status.semantic !== "UNKNOWN");
}

/** 详情完整判据的容差：不同接口对同一事件的时间戳有偏差（实测 1m14s ~ 11m53s）。 */
const DETAIL_COMPLETE_SKEW_MS = 30 * 60_000;

/** feed 攒出历史（≥2 条有效节点）才算轨迹；只有一条时它是状态摘要。 */
export const SOURCE_TIMELINE_MIN_TRACKS = 2;

/**
 * 详情页候选包的层级（用户定 2026-09-04，与 Pipi 的 ExpressDetailTimelinePolicy 同值）：
 * 接口完整轨迹 → 本地 feed 增量 → 免费手动包 → feed 摘要 → 付费手动包 → 顺丰粗轨迹。
 */
const DETAIL_TIER = {
  sourceComplete: 0,
  sourceIncrement: 1,
  freeManual: 2,
  sourceSummaryOnly: 3,
  paidManual: 4,
  coarseSource: 5,
} as const;

export type DetailTimelineQuality = {
  timeline: TimelinePackage;
  complete: boolean;
  coverage: number;
  declared: boolean;
  tier: number;
};

export function detailTimelineQuality(timeline: TimelinePackage, complete: boolean,
  source: TimelinePackage | null, coarseSource: boolean, ranked = timeline): DetailTimelineQuality {
  const coverage = timedTracks(ranked.tracks).length;
  const tier = timeline === source
    ? coarseSource ? DETAIL_TIER.coarseSource : complete ? DETAIL_TIER.sourceComplete
      : coverage >= SOURCE_TIMELINE_MIN_TRACKS ? DETAIL_TIER.sourceIncrement : DETAIL_TIER.sourceSummaryOnly
    : isPaidTimelineProvider(timeline.provider) ? DETAIL_TIER.paidManual : DETAIL_TIER.freeManual;
  return { timeline, complete, coverage, declared: manualTimelineIsComplete(ranked), tier };
}

/** History and equal-time status donors share quality rules without invoking selection. */
export function compareDetailTimelineQuality(left: DetailTimelineQuality, right: DetailTimelineQuality): number {
  return Number(right.complete) - Number(left.complete) || right.coverage - left.coverage ||
    Number(right.declared) - Number(left.declared) || left.tier - right.tier ||
    compareTimelineProviderOrder(left.timeline, right.timeline);
}

/**
 * Missing node enums leave status consistency unverified, not disproven.
 * Known latest-node conflicts still veto history independently of pickup and event-time checks.
 */
export type DetailIncompleteReason = "no_tracks" | "status_unknown" |
  "status_mismatch" | "sf_active" | "missing_source_time" | "missing_pickup" | "time_mismatch";

export function detailTimelineComplete(
  timeline: TimelinePackage,
  source: TimelinePackage | null,
  expectedStatus: StatusSemantic,
  terminalAt: number,
): boolean {
  return detailTimelineIncompleteReason(timeline, source, expectedStatus, terminalAt) === null;
}

export function timelineStatusIncompleteReason(
  timeline: TimelinePackage, expected: StatusSemantic, terminalAt: number,
): DetailIncompleteReason | null {
  if (expected === "UNKNOWN") return "status_unknown";
  // Undated completion cannot certify older history or suppress its refresh.
  if (expected === "COMPLETED" && terminalAt <= 0) return "missing_source_time";
  // The retained carrier history can still label a confirmed station event as awaiting collection.
  if (expected === "DELIVERY" && stationDelivery(timeline)) return null;
  return latestTimelineTrackStatuses(timeline.tracks).some(
    semantic => semantic !== "UNKNOWN" && semantic !== expected,
  ) ? "status_mismatch" : null;
}

export function detailTimelineIncompleteReason(
  timeline: TimelinePackage,
  source: TimelinePackage | null,
  expectedStatus: StatusSemantic,
  terminalAt: number,
  hasStart = containsTimelinePickupTrack(timeline.tracks),
  acceptedAt = 0,
  statusReferences: readonly TimelinePackage[] = [],
): DetailIncompleteReason | null {
  const statusReason = timelineStatusIncompleteReason(timeline, expectedStatus, terminalAt);
  if (statusReason) return statusReason;
  const known = latestTimelineTrackStatuses(timeline.tracks).filter(status => status !== "UNKNOWN");
  // A newer eligible SF node can disprove an old origin without replacing sticky history or deriving status from prose.
  if (statusReferences.some(reference => shunFengLatestReferenceTrackAt(reference) >= timelineLatestTrackAt(timeline) &&
      latestTimelineTrackStatuses(validShunFengReferenceTracks(reference)).some(status => status !== "UNKNOWN" &&
        known.some(candidate => candidate !== status)))) return "status_mismatch";
  if (!hasStart) return "missing_pickup";
  const sourceAt = Math.max(source ? timelineLatestEventAt(source) : 0, acceptedAt);
  if (sourceAt <= 0) return null;
  const timelineAt = timelineLatestTrackAt(timeline);
  if (timelineAt <= 0) return "time_mismatch";
  // Account updates may lag carrier history; only older tracks need a tolerance.
  return sourceAt - timelineAt <= DETAIL_COMPLETE_SKEW_MS ? null : "time_mismatch";
}

/**
 * 付费兜底只有快递鸟一家（用户定 2026-09-04：「只有自动链、手动链免费接口都没有符合的数据时
 * 才调用 kdniao」）。不能用 `timelineCapability(...) === "fallback"` 代替——那个分类把免费的
 * 快递100 也归进了 fallback，会让免费包被当成付费包排到最后。
 */
function isPaidTimelineProvider(provider: string): boolean {
  const value = String(provider || "").trim().toLowerCase();
  return normalizeTimelineSlot(value) === TIMELINE_SLOT.KDNIAO;
}

/** Diagnostics and ranking must reject a cached provider at the same source boundary. */
export function detailManualRejectionReason(shipment: Shipment, timeline: TimelinePackage): string | null {
  const cainiaoNeedsH5 = cainiaoAutomaticNeedsH5Supplement(shipment);
  const cainiaoFallbackActive = cainiaoManualFallbackActivated(shipment);
  const supportsPrimaryContest = shipment.identity.manuallyAdded ||
    isJingDongSourceShipment(shipment) ||
    isShunFengSourceShipment(shipment) ||
    cainiaoFallbackActive ||
    supportsOrdinaryAutomaticDetailSupplement(shipment);

  const capability = timelineCapability(timeline.provider);
  const provider = normalizeTimelineSlot(timeline.provider);
  if (provider === TIMELINE_SLOT.PDD_H5) {
    // Once carrier scans exist, the order stage belongs in the detail presentation only.
    const dispatched = pddDispatchTime(shipment);
    if (dispatched && timelineLatestTrackAt(timeline) <= dispatched &&
        selectedManualTimelines(shipment).some(other =>
          normalizeTimelineSlot(other.provider) !== TIMELINE_SLOT.PDD_H5 &&
          normalizeWaybill(other.waybill) === displayWaybill(shipment) &&
          timelineLatestTrackAt(other) > dispatched)) return "order_stage_only";
  }
  if (provider === TIMELINE_SLOT.V3_LIST) {
    if (!isCainiaoV5AutomaticShipment(shipment)) return "source_policy";
    if (!isCainiaoEnhancementActive(shipment)) return "enhancement_inactive";
    return normalizeWaybill(timeline.waybill) === displayWaybill(shipment) ? null : "waybill_mismatch";
  }
  if (provider === TIMELINE_SLOT.V5_QUERY &&
      normalizeWaybill(timeline.waybill) !== displayWaybill(shipment)) return "waybill_mismatch";
  if (unprojectedAccountOrder(shipment) && provider !== TIMELINE_SLOT.V5_QUERY) return "unprojected_order";
  // A delivery pull admits the V4 packet without enabling an unrelated cached fallback.
  if (provider === TIMELINE_SLOT.V4_QUERY && isCainiaoV5AutomaticShipment(shipment) &&
      (stationDelivery(timeline) || accountPresentationCandidates(shipment).some(t => t.semantic === "DELIVERY") ||
        shipment.timeline.semantic === "DELIVERY") && queryProgress(shipment, timeline)) return null;
  if (cainiaoNeedsH5 && !cainiaoFallbackActive) return provider === TIMELINE_SLOT.CN_H5 ||
    provider === TIMELINE_SLOT.V5_QUERY ? null : "cainiao_h5_required";
  const allowed = () => {
    // 接口 5 按件详情（v5_query）只有自动件才有，跟 feed 增量先竞争（用户定 2026-09-05 晚）。
    if (capability === "account") return !shipment.identity.manuallyAdded;
    if (!supportsPrimaryContest) return provider === TIMELINE_SLOT.CN_H5;
    if (capability === "local") {
      return (shipment.identity.manuallyAdded ||
        cainiaoFallbackActive ||
        supportsOrdinaryAutomaticDetailSupplement(shipment)) &&
        !isJingDongSourceShipment(shipment);
    }
    if (capability === "route") {
      const picker = provider === TIMELINE_SLOT.V6_QUERY;
      return supportsOrdinaryAutomaticDetailSupplement(shipment) ||
        (picker && (
          shipment.identity.manuallyAdded ||
          isShunFengSourceShipment(shipment) ||
          cainiaoFallbackActive ||
          isJingDongSourceShipment(shipment)
        ));
    }
    if (capability === "web") {
      return provider === TIMELINE_SLOT.CN_H5 ||
        provider === TIMELINE_SLOT.PDD_H5 ||
        (provider === TIMELINE_SLOT.JD_H5 && isJingDongSourceShipment(shipment)) ||
        (provider === TIMELINE_SLOT.JT_H5 &&
          primaryH5Provider(shipment.identity.courierCode) === TIMELINE_SLOT.JT_H5 &&
          normalizeWaybill(timeline.waybill) === displayWaybill(shipment)) ||
        shipment.identity.manuallyAdded ||
        isShunFengSourceShipment(shipment) ||
        isVerifiedKuaidi100Timeline(timeline);
    }
    return capability === "fallback";
  };
  return allowed() ? null : "source_policy";
}

export function eligibleDetailManuals(shipment: Shipment): TimelinePackage[] {
  return selectedManualTimelines(shipment)
    .map(timeline => displayedTimelinePresentation(shipment, timeline))
    .filter(timeline => !detailManualRejectionReason(shipment, timeline) && timedTracks(timeline.tracks).length > 0);
}

import { normalizeTimelineSlot, TIMELINE_SLOT } from "../timeline-slot";
import type { Shipment, TimelinePackage } from "../../models";
import { preservesDeliveryProgress } from "../terminal-clock-policy";
import {
  containsTimelinePickupTrack,
  normalizeWaybill,
  terminalEvidenceAtMs,
  timedTracks,
  timelineLatestEventAt,
  timelineLatestTrackAt,
} from "../status";
import {
  sourceTimeline,
  accountPresentationCandidates,
  accountPresentationReference,
  displayedTimelinePresentation,
  isShunFengManualTimeline,
  isShunFengSourceShipment,
} from "./timelines";
import { stationDelivery, withSelectedDetailStatus } from "./status";
import {
  withoutKeptReviewNodes,
  shunFengHistoryReferenceAt,
  SOURCE_TIMELINE_MIN_TRACKS,
  type DetailTimelineQuality,
  detailTimelineQuality,
  compareDetailTimelineQuality,
  detailTimelineComplete,
  detailTimelineIncompleteReason,
  eligibleDetailManuals,
  queryProgress,
  canReplaceQuery,
  preferredQuerySubtype,
} from "./quality";

/** The account reference detail ranking aligns to, read without temporary reviews (用户 2026-09-27「不算」). */
function rankingAccountReference(shipment: Shipment): TimelinePackage | null {
  return accountPresentationCandidates(shipment).map(candidate => withoutKeptReviewNodes(shipment, candidate))
    .reduce<TimelinePackage | null>((latest, candidate) =>
      !latest || timelineLatestEventAt(candidate) > timelineLatestEventAt(latest) ? candidate : latest,
    null);
}

export function detailHistoryCandidates(shipment: Shipment) {
  const rawSource = sourceTimeline(shipment);
  const source = rawSource ? displayedTimelinePresentation(shipment, rawSource) : null;
  const eligible = eligibleDetailManuals(shipment);
  const sfManuals = isShunFengSourceShipment(shipment) ? eligible.filter(isShunFengManualTimeline) : [];
  // Compare a summary only when both sides have their own timed shipment evidence.
  const presentedSource = source ? withSelectedDetailStatus(shipment, source) : null;
  const sourceSummaryOnly = Boolean(source && timedTracks(source.tracks).length < SOURCE_TIMELINE_MIN_TRACKS &&
    !detailTimelineComplete(source, accountPresentationReference(shipment), presentedSource!.semantic,
      terminalEvidenceAtMs({ ...shipment, timeline: presentedSource! })) &&
    eligible.some(timeline =>
      normalizeTimelineSlot(timeline.provider) !== TIMELINE_SLOT.V3_LIST &&
      timedTracks(timeline.tracks).length >= SOURCE_TIMELINE_MIN_TRACKS) &&
    !(queryProgress(shipment, source) && eligible.some(packet => queryProgress(shipment, packet))));
  const candidates = sfManuals.length ? sfManuals : [
    ...(source && !sourceSummaryOnly && timedTracks(source.tracks).length ? [source] : []), ...eligible,
  ];
  return { source, eligible, sfManuals, sourceSummaryOnly, candidates };
}

/** Rank eligible whole packages by completeness, coverage, capture proof and source priority. */
export function rankShipmentDetailCandidates(
  shipment: Shipment,
  onSelection?: (reason: string, wholePacket: boolean) => void,
  station?: TimelinePackage,
): TimelinePackage | null {
  const finish = (timeline: TimelinePackage | null, reason: string, wholePacket = false) => {
    onSelection?.(reason, wholePacket);
    return timeline;
  };
  const { source, eligible, sfManuals, candidates: all } = detailHistoryCandidates(shipment);
  // A confirmed station scan can supply status without taking ownership of existing history.
  const candidates = station ? all.filter(packet =>
    !stationDelivery(packet) && normalizeWaybill(packet.waybill) === normalizeWaybill(station.waybill) &&
    timedTracks(packet.tracks).length) : all;
  const sourceIsCoarseFallback = isShunFengSourceShipment(shipment);
  if (sourceIsCoarseFallback && !sfManuals.length && shipment.detailSelection?.reason === "sf_refresh_failed") {
    const fallback = (station ? candidates : eligible).find(timeline => normalizeTimelineSlot(timeline.provider) === TIMELINE_SLOT.V5_QUERY);
    if (fallback) return finish(fallback, "sf_cached_query_fallback");
  }
  if (!candidates.length) return finish(null, "no_eligible_history");
  const samsungCandidates = candidates.filter(
    timeline => normalizeTimelineSlot(timeline.provider) === TIMELINE_SLOT.V3_LIST,
  );
  const primaryCandidates = samsungCandidates.length
    ? candidates.filter(timeline => normalizeTimelineSlot(timeline.provider) !== TIMELINE_SLOT.V3_LIST)
    : candidates;
  if (!primaryCandidates.length) {
    return samsungCandidates.length
      ? finish(samsungCandidates[0], "enhanced_cainiao_fallback")
      : finish(null, "no_eligible_history");
  }

  const accountCandidates = accountPresentationCandidates(shipment);
  const isAccountCandidate = (timeline: TimelinePackage): boolean =>
    !sourceIsCoarseFallback && accountCandidates.some(candidate =>
      candidate.provider === timeline.provider && candidate.waybill === timeline.waybill);
  const rank = (pool: readonly TimelinePackage[], view: (timeline: TimelinePackage) => TimelinePackage,
    accountReference: TimelinePackage | null) => rankDetailPackages(shipment, pool, {
    source, sfManuals, sourceIsCoarseFallback, isAccountCandidate, view, accountReference,
  });
  // 用户 2026-09-27「不算」「收窄」「要求」定了取舍；下面的比较顺序是助手按这些规则对齐的：作为第一次签收保留下来的
  // 评价（临时评价）照原来的排法算进账号自己的包（feed、v5_query）。先比一轮：去掉它的账号包对完成时间当时或之后抓到的非账号包（jd_h5 / cn_h5 / 手动链）——
  // 完整性（含账号参照对齐）、最新节点、节点数和粘性选包都按去掉它来算，胜出的是非账号包就选它。否则账号包与
  // 完成之前抓到的非账号包按原来的排法（评价照算）再比。没有临时评价的行与原来一字不差。选中的包照原样显示。
  const accounts = primaryCandidates.filter(isAccountCandidate);
  const stripped = new Map(accounts.map(timeline => [timeline, withoutKeptReviewNodes(shipment, timeline)]));
  if (accounts.every(timeline => stripped.get(timeline) === timeline)) {
    return finish(...rank(primaryCandidates, (timeline) => timeline, accountPresentationReference(shipment)));
  }
  const captured = primaryCandidates.filter(timeline =>
    !isAccountCandidate(timeline) && capturedAtOrAfterCompletion(shipment, timeline));
  if (captured.length) {
    const [winner, reason, whole] = rank(primaryCandidates.filter(timeline => isAccountCandidate(timeline) || captured.includes(timeline)),
      (timeline) => stripped.get(timeline) || timeline, rankingAccountReference(shipment));
    if (!isAccountCandidate(winner)) return finish(winner, reason, whole);
  }
  return finish(...rank(primaryCandidates.filter(timeline => !captured.includes(timeline)),
    (timeline) => timeline, accountPresentationReference(shipment)));
}

/**
 * 「完成之后抓到」（用户 2026-09-27「要求」；判法是助手按该规则对齐的）：包的抓取时间（successAtMs）不早于 feed 结构化签收的时间，与签收缺口
 * 「完成时间当时或之后抓过」同一口径。没有结构化签收时间就谈不上完成之后。
 */
export function capturedAtOrAfterCompletion(shipment: Shipment, timeline: TimelinePackage): boolean {
  const completedAt = captureCompletionAt(shipment);
  return completedAt > 0 && Number(timeline.successAtMs) >= completedAt;
}

/** The feed's structured completion time a package's capture clock is compared with (capturedAtOrAfterCompletion). */
export function captureCompletionAt(shipment: Shipment): number {
  const source = sourceTimeline(shipment);
  return source?.structuredStatus === true && source.semantic === "COMPLETED" ? source.statusEventAtMs || 0 : 0;
}

export function fullyExtends(candidate: TimelinePackage, previous: TimelinePackage): boolean {
  const latest = timelineLatestTrackAt(previous);
  if (latest <= 0 || timelineLatestTrackAt(candidate) <= latest) return false;
  const available = new Map<string, number>();
  const key = (track: TimelinePackage["tracks"][number]) => track.timeMs + ":" + track.detail.replace(/\s+/g, "");
  for (const row of timedTracks(candidate.tracks)) {
    const id = key(row);
    available.set(id, (available.get(id) || 0) + 1);
  }
  return timedTracks(previous.tracks).every(row => {
    const id = key(row);
    const remaining = available.get(id) || 0;
    if (!remaining) return false;
    available.set(id, remaining - 1);
    return true;
  });
}

function rankDetailPackages(
  shipment: Shipment,
  candidates: readonly TimelinePackage[],
  context: Readonly<{
    source: TimelinePackage | null;
    sfManuals: readonly TimelinePackage[];
    sourceIsCoarseFallback: boolean;
    isAccountCandidate: (timeline: TimelinePackage) => boolean;
    view: (timeline: TimelinePackage) => TimelinePackage;
    accountReference: TimelinePackage | null;
  }>,
): [TimelinePackage, string, boolean?] {
  const { source, sfManuals, sourceIsCoarseFallback, isAccountCandidate, view, accountReference } = context;
  const latestTrackAt = (timeline: TimelinePackage): number => timelineLatestTrackAt(view(timeline));
  // 优先级（用户定 2026-09-04）：接口完整轨迹 → 本地 feed 增量 → 免费手动包 → 付费手动包。
  // 顺丰是唯一例外：它的 feed 只有粗略轨迹，退到最后兜底，Picker 才是第一优先级。
  // SF's coarse feed is not a freshness ceiling. Only eligible same-parcel packages may advance the reference.
  const completenessSource = sourceIsCoarseFallback ? null : shipment.identity.manuallyAdded
    ? view(candidates.reduce((latest, candidate) =>
      timelineLatestEventAt(view(candidate)) > timelineLatestEventAt(view(latest)) ? candidate : latest
    ))
    : accountReference;
  const readings = candidates.flatMap(packet => {
    const value = queryProgress(shipment, view(packet));
    return value ? [{ ...value, packet }] : [];
  });
  const complete = (timeline: TimelinePackage): boolean => {
    const presented = readings.length > 1 && readings.some(value => value.packet === timeline)
      ? timeline : withSelectedDetailStatus(shipment, timeline);
    const expected = presented.semantic;
    return detailTimelineIncompleteReason(view(timeline), completenessSource, expected,
      terminalEvidenceAtMs({ ...shipment, timeline: presented }),
      containsTimelinePickupTrack(view(timeline).tracks), shunFengHistoryReferenceAt(shipment, sfManuals), sfManuals) === null;
  };
  const qualities = new Map<TimelinePackage, DetailTimelineQuality>();
  const quality = (timeline: TimelinePackage): DetailTimelineQuality => {
    const existing = qualities.get(timeline);
    if (existing) return existing;
    const value = detailTimelineQuality(timeline, complete(timeline), source, sourceIsCoarseFallback, view(timeline));
    qualities.set(timeline, value);
    return value;
  };
  const ranked = candidates.slice().sort((left, right) =>
    compareDetailTimelineQuality(quality(left), quality(right)));
  const preferredProvider = String(shipment.detailSelection?.provider || "").trim().toLowerCase();
  const qualityReason = (winner: TimelinePackage, runner: TimelinePackage) =>
    quality(winner).complete !== quality(runner).complete ? "complete_history"
    : quality(winner).coverage !== quality(runner).coverage ? "track_coverage"
    : quality(winner).declared !== quality(runner).declared ? "capture_complete"
    : quality(winner).tier !== quality(runner).tier ? "source_tier" : "provider_order";
  // Account-only ties still allow a complete display-only order history.
  const orderHistory = normalizeTimelineSlot(ranked[0].provider) === TIMELINE_SLOT.JD_H5 &&
    readings.every(value => isAccountCandidate(value.packet));
  if (!shipment.forcedCompletedAtMs && !orderHistory && readings.some(value => value.packet !== source)) {
    const previous = ranked.find(packet => packet.provider.trim().toLowerCase() === preferredProvider);
    const baseline = previous || (source && candidates.includes(source) ? source : ranked[0]);
    // A provider preference can predate the delivery packet actually displayed.
    const displayed = preservesDeliveryProgress(shipment.timeline, baseline) && readings.find(value =>
      value.packet.semantic === "DELIVERY" && value.statusAt === shipment.timeline.statusEventAtMs &&
      normalizeTimelineSlot(value.packet.provider) === normalizeTimelineSlot(shipment.timeline.provider));
    const current = displayed || readings.find(value => value.packet === baseline);
    // A history without a shipment status can be replaced only by a current packet.
    const comparable = current && readings.length > 1
      ? readings.filter(value => canReplaceQuery(current, value))
      : baseline.semantic === "UNKNOWN" && !baseline.structuredStatus
        ? readings.filter(value => value.latest >= latestTrackAt(baseline)) : [];
    // Resolve priorities within a semantic first, to avoid a cycle between time and subtype.
    const station = comparable.find(value => stationDelivery(value.packet));
    const eligible = comparable.filter(value =>
      (!station || value.rank >= station.rank) && !comparable.some(other => preferredQuerySubtype(other, value)));
    eligible.sort((left, right) => right.latest - left.latest || right.rank - left.rank ||
      compareDetailTimelineQuality(quality(left.packet), quality(right.packet)));
    const [best, next] = eligible;
    if (best) {
      const other = next || comparable.find(value => value !== best) || readings.find(value => value !== best);
      const reason = !other ? "only_eligible_history"
        : preferredQuerySubtype(best, other) ? "status_priority"
        : best.latest !== other.latest ? "newer_event"
        : best.rank !== other.rank ? "status_progress" : qualityReason(best.packet, other.packet);
      return [best.packet, reason, true];
    }
  }
  // Without comparable structured packets retain the existing history-only ranking.
  const newestAccountAt = Math.max(0, ...ranked.filter(isAccountCandidate).map(latestTrackAt));
  const accountAdvances = newestAccountAt > 0 && ranked.every(candidate => {
    const at = latestTrackAt(candidate);
    return at > 0 && (isAccountCandidate(candidate)
      ? at <= newestAccountAt
      : at < newestAccountAt && !complete(candidate));
  });
  const finalists = accountAdvances
    ? ranked.filter(candidate => isAccountCandidate(candidate) && latestTrackAt(candidate) === newestAccountAt)
    : ranked;
  const preferred = preferredProvider
    ? finalists.find((timeline) => timeline.provider.trim().toLowerCase() === preferredProvider)
    : undefined;
  const winner = finalists[0];
  if (preferred && preferred !== winner) {
    if (complete(preferred) && complete(winner) && fullyExtends(view(winner), view(preferred))) {
      return [winner, "track_coverage"];
    }
    // Older Online coverage cannot replace the newer manual packet already shown for this SF lifecycle.
    const olderOnline = sourceIsCoarseFallback && normalizeTimelineSlot(winner.provider) === TIMELINE_SLOT.V6_QUERY &&
      isShunFengManualTimeline(preferred) && normalizeTimelineSlot(preferred.provider) !== TIMELINE_SLOT.V6_QUERY &&
      latestTrackAt(winner) > 0 && latestTrackAt(winner) < latestTrackAt(preferred);
    return complete(preferred) || !complete(winner) || olderOnline
      ? [preferred, "sticky_history"]
      : [winner, "complete_replaces_partial"];
  }
  const runner = finalists[1];
  const reason = accountAdvances && finalists.length < ranked.length ? "newer_account_history"
    : !runner ? sfManuals.length ? "sf_manual_history" : "only_eligible_history"
    : qualityReason(winner, runner);
  return [winner, reason];
}

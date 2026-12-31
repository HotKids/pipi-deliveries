import { withAttachedOrderStage, withJingDongOwnerOrderStage, withPddOrderStage } from "../order-stage-policy";
import { normalizeTimelineSlot, TIMELINE_SLOT } from "../timeline-slot";
import type { Shipment, TimelinePackage } from "../../models";
import {
  containsTimelinePickupTrack,
  listHeadline,
  isHeadlinePlaceholder,
  normalizeWaybill,
  terminalEvidenceAtMs,
  timedTracks,
  timelineLatestEventAt,
  jingDongAnchorEvidence,
  jingDongSignedAnchorAtMs,
  withoutJingDongOrderCompletion,
} from "../status";
import { statusAlignmentTimes, refreshGateView } from "./refresh";
import {
  sourceTimeline,
  hasPddParcelSource,
  foreignPackageAnchorMs,
  isForeignManualPackage,
  selectedManualTimelines,
  accountPresentationReference,
  displayedTimelinePresentation,
  isShunFengManualTimeline,
  isShunFengSourceShipment,
  isJingDongSourceShipment,
  cainiaoManualFallbackActivated,
  displayWaybill,
  isCainiaoEnhancementActive,
} from "./timelines";
import { detailHistoryCandidates, rankShipmentDetailCandidates, captureCompletionAt } from "./ranking";
import { type ShipmentSelectionEvidence, withSelectedDetailStatus } from "./status";
import {
  selectShipmentTimeline,
  alignmentReading,
  withoutForcedCompletion,
  selectShipmentDetailTimeline,
  temporaryStationTrack,
} from "./selection";
import { coarseFallbackAttemptFinished, sameStateNode } from "./alignment";
import {
  withoutTemporaryReviews,
  withoutKeptReviewNodes,
  shunFengHistoryReferenceAt,
  projectedJdCarrierStatusMissing,
  detailTimelineIncompleteReason,
  detailManualRejectionReason,
} from "./quality";

export function hasRealShipmentHeadline(shipment: Shipment): boolean {
  const timeline = isCainiaoEnhancementActive(shipment) ? selectShipmentTimeline(shipment) : shipment.timeline;
  const headline = listHeadline(timeline);
  return Boolean(headline && !isHeadlinePlaceholder(headline.detail, timeline.semantic));
}

export function shipmentSelectionEvidence(shipment: Shipment): ShipmentSelectionEvidence {
  const evidence = { historyProvider: "none", headlineProvider: "none",
    statusProvider: "none", selectionReason: "source_policy" };
  selectShipmentTimeline(shipment, evidence);
  return evidence;
}

/** Read the same-state node selected for every surface; prose never supplies a node's state. */
export function shipmentHeadlineMatchesStatus(shipment: Shipment): boolean {
  const evidence = { historyProvider: "none", headlineProvider: "none",
    statusProvider: "none", selectionReason: "source_policy" };
  const presented = selectShipmentTimeline(shipment, evidence);
  const reading = alignmentReading(shipment, presented, evidence.headlineProvider);
  if (reading?.times.needsNonCoarse) {
    const times = statusAlignmentTimes(shipment);
    if (!times || !coarseFallbackAttemptFinished(shipment.identity.id, times)) return false;
  }
  return Boolean(reading?.headline &&
    sameStateNode(reading.headline.track, presented.semantic, reading.times.statusAtMs));
}

/**
 * JD detail presentation (Pipi 1.4.0 `ExpressDetailTimelinePolicy.prependOwnerOrderStage`, user
 * decision 2026-09-17, parity backlog D-8): a selected carrier fallback package stays the sole
 * authority for the courier phase; only the feed's own timed nodes older than the package's
 * earliest timed node — the shopping-order stage reported before a waybill existed — follow it,
 * newest first, never interleaved. Account packages and JD H5 already carry that stage. Detail
 * completeness keeps judging the raw selected package.
 */
export function selectShipmentDetailPresentation(
  shipment: Shipment,
  attachedOrders: readonly Shipment[] = [],
): TimelinePackage {
  const selected = selectShipmentDetailTimeline(shipment);
  const pdd = shipment.identity.manuallyAdded && hasPddParcelSource(shipment);
  const presented = withAttachedOrderStage(
    withJingDongOwnerOrderStage(
      shipment,
      pdd ? withPddOrderStage(shipment, selected) : selected,
      isJingDongSourceShipment(shipment),
      sourceTimeline,
    ),
    attachedOrders,
    sourceTimeline,
  );
  const station = temporaryStationTrack(shipment, presented);
  return station ? { ...presented, tracks: [station, ...presented.tracks] } : presented;
}

export function jingDongOrderStagePrepended(
  shipment: Shipment,
  attachedOrders: readonly Shipment[] = [],
  detailPresentation?: TimelinePackage,
): boolean {
  const selected = selectShipmentDetailTimeline(shipment);
  const presentation = detailPresentation ?? selectShipmentDetailPresentation(shipment, attachedOrders);
  const extra = presentation.tracks.length - selected.tracks.length;
  return extra > 0 && (extra > 1 || presentation.tracks[0] !== temporaryStationTrack(shipment, selected));
}

/** Inspect every candidate at the same eligibility and completeness boundaries as selection. */
export function shipmentDetailCandidateEvidence(input: Shipment, timeline: TimelinePackage) {
  // Its completeness is a refresh gate: a right-swipe signed row inside its refresh window is judged by its own status
  // (用户 2026-10-02「显示已签收、照常刷新」).
  const shipment = refreshGateView(input);
  const candidate = displayedTimelinePresentation(shipment,
    withoutJingDongOrderCompletion(timeline, shipment.identity, false, jingDongSignedAnchorAtMs(shipment),
      jingDongAnchorEvidence(shipment)));
  const tracks = timedTracks(candidate.tracks);
  const presented = withSelectedDetailStatus(shipment, candidate);
  const pool = detailHistoryCandidates(shipment);
  const isSource = !shipment.identity.manuallyAdded &&
    normalizeTimelineSlot(candidate.provider) === normalizeTimelineSlot(sourceTimeline(shipment)?.provider || "");
  const gateReason = !tracks.length ? "no_tracks" : isSource
    ? pool.sfManuals.length ? "sf_manual_authority" : pool.sourceSummaryOnly ? "source_summary_only" : null
    : isForeignManualPackage(shipment, candidate) ? "foreign_package"
    : !selectedManualTimelines({ ...shipment, manualTimelines: [candidate] }).length ? "provider_not_qualified"
    : pool.sfManuals.length && !isShunFengManualTimeline(candidate) ? "sf_manual_authority"
    : detailManualRejectionReason(shipment, candidate);
  // A gate (sync's cached JD H5 check): judged as HEAD did, without temporary reviews (助手按用户 2026-09-27 规则对齐).
  const evaluated = withoutKeptReviewNodes(shipment, candidate);
  const reference = isShunFengSourceShipment(shipment) ? null : shipment.identity.manuallyAdded
    ? pool.candidates.reduce<TimelinePackage | null>((latest, value) =>
      !latest || timelineLatestEventAt(value) > timelineLatestEventAt(latest) ? value : latest, null)
    : accountPresentationReference(withoutTemporaryReviews(shipment));
  const incompleteReason = normalizeTimelineSlot(candidate.provider) === TIMELINE_SLOT.V3_LIST ? "time_mismatch"
    : projectedJdCarrierStatusMissing(shipment, candidate) ? "status_unknown"
    : timedTracks(evaluated.tracks).length
    ? detailTimelineIncompleteReason(evaluated, reference,
        presented.semantic, terminalEvidenceAtMs({ ...shipment, timeline: presented }),
        containsTimelinePickupTrack(evaluated.tracks), shunFengHistoryReferenceAt(shipment, pool.sfManuals), pool.sfManuals)
    : "no_tracks";
  return {
    candidateEligible: gateReason === null,
    gateReason: gateReason ?? undefined,
    cainiaoFallbackActive: cainiaoManualFallbackActivated(shipment),
    hasPickup: containsTimelinePickupTrack(candidate.tracks),
    foreignPackage: isForeignManualPackage(shipment, candidate),
    foreignAnchorAtMs: foreignPackageAnchorMs(shipment) || 0,
    earliestTrackAtMs: tracks.length ? Math.min(...tracks.map(track => track.timeMs!)) : 0,
    waybillMatches: normalizeWaybill(candidate.waybill) === displayWaybill(shipment),
    waybillMatchesOrder: Boolean(shipment.identity.accountOrder &&
      normalizeWaybill(candidate.waybill) === normalizeWaybill(shipment.identity.sourceId)),
    detailComplete: incompleteReason === null,
    incompleteReason: incompleteReason ?? undefined,
  };
}

/**
 * 4039 review (2026-12-08), saveState cost: the completion time rawListStatus compares capture clocks with,
 * on the row as its selection reads it. A capture clock (successAtMs) is read by the list reading only there
 * (capturedAtOrAfterCompletion), so the row's stored reading depends on each capture clock only through whether it is
 * at or after this time (never when it is 0).
 */
export function rawListCaptureCompletionAt(input: Shipment): number {
  return captureCompletionAt(withoutTemporaryReviews(withoutForcedCompletion(input)));
}

export function hasEligibleShunFengManualTimeline(shipment: Shipment): boolean {
  const selected = isShunFengSourceShipment(shipment) ? rankShipmentDetailCandidates(shipment) : null;
  return selected != null && isShunFengManualTimeline(selected);
}

/** 记住详情页这次显示的包，下一轮默认还显示它（粘性选包，用户定 2026-09-05 晚）。 */
export function withDetailSelection(shipment: Shipment, now: number): Shipment {
  const selected = selectShipmentDetailTimeline(shipment);
  const provider = selected.provider.trim();
  if (!provider) return shipment;
  const waybill = normalizeWaybill(selected.waybill || displayWaybill(shipment));
  if (
    shipment.detailSelection?.provider.trim().toLowerCase() === provider.toLowerCase() &&
    (!shipment.detailSelection.waybill ||
      normalizeWaybill(shipment.detailSelection.waybill) === waybill)
  ) {
    return shipment;
  }
  return {
    ...shipment,
    detailSelection: {
      provider,
      selectedAtMs: now,
      ...(waybill ? { waybill } : {}),
    },
  };
}

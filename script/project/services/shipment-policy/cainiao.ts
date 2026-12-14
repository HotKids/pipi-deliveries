import { normalizeTimelineSlot, TIMELINE_SLOT } from "../timeline-slot";
import type { Shipment, StatusSemantic, TimelinePackage, TrackNode } from "../../models";
import {
  isHeadlinePlaceholder,
  parseProviderTime,
  timedTracks,
  FIRST_TIME_LAGGING_HEADLINE_RAW_KEY,
  SUPPRESSED_FIRST_HEADLINE_RAW_KEY,
} from "../status";
import { cainiaoCandidateAlignsWithLatestStatus, statusAlignmentTimes, refreshGateView } from "./refresh";
import {
  headlineStageAtLeastStatus,
  resolveFirstHeadlineTrackStage,
  isCainiaoV5AutomaticShipment,
} from "./timelines";
import { hasRealShipmentHeadline } from "./details";
import type { ShipmentSelectionEvidence } from "./status";
import {
  selectShipmentTimeline,
  withStatusPackageHeadline,
  withoutForcedCompletion,
  selectUnalignedShipmentTimeline,
} from "./selection";
import { cainiaoHeadlineAtMs, statusAlignmentGroupKey, alignmentPackages, newestTrack } from "./alignment";
import { withoutTemporaryReviews } from "./quality";

export function cainiaoSupplementTimes(
  input: Shipment,
  now = Date.now(),
): Readonly<{ timesKey: string; statusAtMs: number; headlineAtMs: number; detailAtMs: number; statusSemantic: StatusSemantic }> | null {
  const shipment = withoutTemporaryReviews(refreshGateView(input, now));
  if (!isCainiaoV5AutomaticShipment(shipment)) return null;
  const evidence: ShipmentSelectionEvidence = {
    historyProvider: "none", headlineProvider: "none", statusProvider: "none", selectionReason: "source_policy",
  };
  const unaligned = selectUnalignedShipmentTimeline(shipment, evidence);
  const candidate = withStatusPackageHeadline(shipment, unaligned, evidence.headlineProvider, evidence);
  const presented = selectShipmentTimeline(shipment);
  const statusAtMs = Number(candidate.statusEventAtMs) || 0;
  const headlineAtMs = cainiaoHeadlineAtMs(shipment, presented);
  const detailAtMs = normalizeTimelineSlot(presented.provider) === TIMELINE_SLOT.V3_LIST
    ? 0
    : (newestTrack(presented)?.timeMs || 0);
  // 4039: this writes the same per-row ledger slot as the status alignment, so a status that changed at an unchanged
  // clock keys the same status group there; two keys would keep resetting each other's attempts.
  const alignment = statusAlignmentTimes(input, now);
  return {
    timesKey: statusAlignmentGroupKey({ statusAtMs, headlineAtMs, detailAtMs,
      statusSemantic: alignment?.statusSemantic ?? candidate.semantic,
      ...(alignment?.statusClockUnknown ? { statusClockUnknown: true } : {}) }),
    statusAtMs,
    headlineAtMs,
    detailAtMs,
    statusSemantic: candidate.semantic,
  };
}

export function firstCainiaoHeadlineMatchesStage(
  shipment: Shipment,
  candidate: TimelinePackage = shipment.timeline,
  headlineProvider: string = candidate.headlineDisplay?.provider || candidate.provider || "none",
): boolean {
  if (!candidate.semantic || candidate.semantic === "UNKNOWN") return false;
  const detailText = String(candidate.latestDetail || "").trim();
  if (!detailText || isHeadlinePlaceholder(detailText, candidate.semantic)) return true;
  const headlineAtMs = cainiaoHeadlineAtMs(shipment, candidate);
  const isHeadline = (track: TrackNode) => track.detail === detailText &&
    (track.timeMs === headlineAtMs || parseProviderTime(track.timeText) === headlineAtMs);
  const packages = alignmentPackages(shipment);
  const matches = packages.flatMap(pkg => timedTracks(pkg.tracks).filter(isHeadline)
    .map(track => ({ pkg, track })));
  const preferred = matches.find(item => item.pkg.provider === headlineProvider) ||
    matches[0] ||
    (timedTracks(candidate.tracks).find(isHeadline)
      ? { pkg: candidate, track: timedTracks(candidate.tracks).find(isHeadline)! }
      : null);
  if (!preferred) return false;
  return headlineStageAtLeastStatus(
    resolveFirstHeadlineTrackStage(preferred.track),
    candidate.semantic,
  );
}

export function withFirstCainiaoDetailPolicy(
  previous: Shipment,
  next: Shipment,
  now = Date.now(),
): Shipment {
  const unforcedPrevious = withoutForcedCompletion(previous);
  if (
    !isCainiaoV5AutomaticShipment(previous) ||
    hasRealShipmentHeadline(unforcedPrevious)
  ) {
    return next;
  }
  if (
    unforcedPrevious.timeline.semantic === "UNKNOWN" ||
    unforcedPrevious.timeline.semantic === "CANCELLED"
  ) {
    return next;
  }
  const unforcedNext = withoutForcedCompletion(next);
  if (!hasRealShipmentHeadline(unforcedNext)) {
    return next;
  }
  const stageAccepted = firstCainiaoHeadlineMatchesStage(unforcedNext);
  const lagging = !cainiaoCandidateAlignsWithLatestStatus(unforcedNext, now);
  const detailText = String(unforcedNext.timeline.latestDetail || "").trim();
  const timeText = String(unforcedNext.timeline.latestTimeText || "").trim();
  const headlineAtMs = cainiaoHeadlineAtMs(unforcedNext, unforcedNext.timeline);
  const matchesHeadline = (track: TrackNode): boolean =>
    track.detail === detailText &&
    (track.timeText === timeText ||
      track.timeMs === headlineAtMs ||
      parseProviderTime(track.timeText) === headlineAtMs);
  if (stageAccepted && !lagging) {
    const hasStaleMark = (next.manualTimelines || []).some((pkg) =>
      pkg.tracks.some(
        (track) =>
          matchesHeadline(track) &&
          (track.raw?.[SUPPRESSED_FIRST_HEADLINE_RAW_KEY] === true ||
            track.raw?.[FIRST_TIME_LAGGING_HEADLINE_RAW_KEY] === true),
      ),
    );
    if (!hasStaleMark) return next;
    const clearedList = next.manualTimelines?.map((pkg) => ({
      ...pkg,
      tracks: pkg.tracks.map((track) => {
        if (!matchesHeadline(track) || !track.raw) return track;
        const cleanedRaw = { ...track.raw };
        delete cleanedRaw[SUPPRESSED_FIRST_HEADLINE_RAW_KEY];
        delete cleanedRaw[FIRST_TIME_LAGGING_HEADLINE_RAW_KEY];
        return { ...track, raw: cleanedRaw };
      }),
    }));
    const clearedBase: Shipment = {
      ...next,
      ...(clearedList ? { manualTimelines: clearedList } : {}),
    };
    return { ...clearedBase, timeline: selectShipmentTimeline(clearedBase) };
  }
  const rawFlagKey = !stageAccepted
    ? SUPPRESSED_FIRST_HEADLINE_RAW_KEY
    : FIRST_TIME_LAGGING_HEADLINE_RAW_KEY;
  const markTrack = (track: TrackNode): TrackNode => {
    if (matchesHeadline(track)) {
      const cleanedRaw = { ...(track.raw || {}) };
      delete cleanedRaw[
        !stageAccepted ? FIRST_TIME_LAGGING_HEADLINE_RAW_KEY : SUPPRESSED_FIRST_HEADLINE_RAW_KEY
      ];
      cleanedRaw[rawFlagKey] = true;
      return { ...track, raw: cleanedRaw };
    }
    return track;
  };
  const manualList = next.manualTimelines?.map((pkg) => ({
    ...pkg,
    tracks: pkg.tracks.map(markTrack),
  }));
  const markedBase: Shipment = {
    ...next,
    ...(manualList ? { manualTimelines: manualList } : {}),
  };
  return { ...markedBase, timeline: selectShipmentTimeline(markedBase) };
}

import { normalizeTimelineSlot, TIMELINE_SLOT } from "../timeline-slot";
import type { Shipment, StaleStatusClock, StatusSemantic, TimelinePackage, TrackNode } from "../../models";
import {
  latestTimelineTrackSemantic,
  semanticFromText,
  listHeadline,
  isAccountUpdateSummary,
  isHeadlinePlaceholder,
  isHeldTrack,
  normalizeWaybill,
  parseProviderTime,
  timedTracks,
  jingDongAnchorEvidence,
  jingDongSignedAnchorAtMs,
  withoutJingDongOrderCompletion,
  SUPPRESSED_FIRST_HEADLINE_RAW_KEY,
} from "../status";
import { alignmentAttemptFinished } from "../row-ledger";
import {
  sourceTimeline,
  selectedManualTimelines,
  displayedTimelinePresentation,
  isShunFengSourceShipment,
  forcedCompletedAt,
  displayWaybill,
  isCainiaoV5AutomaticShipment,
  resolveFirstHeadlineTrackStage,
} from "./timelines";

export function cainiaoHeadlineSemantic(
  shipment: Shipment,
  timeline: TimelinePackage,
  headlineAtMs: number,
  headlineProvider?: string,
): StatusSemantic {
  const detailText = String(timeline.latestDetail || "").trim();
  if (!detailText || !(headlineAtMs > 0)) return "UNKNOWN";
  const isHeadline = (track: TrackNode) => track.detail === detailText &&
    (track.timeMs === headlineAtMs || parseProviderTime(track.timeText) === headlineAtMs);
  const packages = alignmentPackages(shipment);
  const matches = packages.flatMap(candidate => timedTracks(candidate.tracks).filter(isHeadline)
    .map(track => ({ provider: candidate.provider, track })));
  const preferred = (headlineProvider && matches.find(item => item.provider === headlineProvider)?.track) ||
    timedTracks(timeline.tracks).find(isHeadline) ||
    matches[0]?.track ||
    null;
  return preferred ? latestTimelineTrackSemantic([preferred]) : "UNKNOWN";
}

export function cainiaoHeadlineAtMs(shipment: Shipment, timeline: TimelinePackage): number {
  const parsed = parseProviderTime(timeline.latestTimeText || "");
  if (parsed && parsed > 0) return parsed;
  const timeText = String(timeline.latestTimeText || "").trim();
  if (!timeText) return 0;
  const detailText = String(timeline.latestDetail || "").trim();
  const candidates = [timeline, ...alignmentPackages(shipment)];
  for (const candidate of candidates) {
    const exact = timedTracks(candidate.tracks).find(
      track => track.timeText === timeText && (!detailText || track.detail === detailText),
    );
    if (exact?.timeMs) return exact.timeMs;
  }
  for (const candidate of candidates) {
    const byTime = timedTracks(candidate.tracks).find(track => track.timeText === timeText);
    if (byTime?.timeMs) return byTime.timeMs;
  }
  return 0;
}

function cainiaoPackageSelfAligned(shipment: Shipment, baseline: TimelinePackage): boolean {
  const waybill = displayWaybill(shipment);
  if (!waybill || normalizeWaybill(baseline.waybill) !== waybill) return false;
  if (baseline.provider === "demo" || baseline.provider === "pending") return false;
  if (baseline.semantic === "UNKNOWN" || baseline.semantic === "CANCELLED") return false;
  const tracks = timedTracks(baseline.tracks);
  const detailText = String(baseline.latestDetail || "").trim();
  if (!tracks.length || !detailText || isHeadlinePlaceholder(detailText, baseline.semantic)) {
    return false;
  }
  const headlineAtMs = cainiaoHeadlineAtMs(shipment, baseline);
  if (!(headlineAtMs > 0)) return false;
  // A previously displayed exception must revalidate its current query and binding on each read.
  if (tracks.some(track => track.raw?.[SUPPRESSED_FIRST_HEADLINE_RAW_KEY] === true &&
      track.timeMs === headlineAtMs && track.detail === detailText)) return false;
  const headlineSemantic = cainiaoHeadlineSemantic(shipment, baseline, headlineAtMs,
    baseline.headlineDisplay?.provider || baseline.provider);
  if (headlineSemantic !== "UNKNOWN" && headlineSemantic !== baseline.semantic) return false;
  const statusAtMs = Number(baseline.statusEventAtMs) || 0;
  if (statusAtMs > 0 && headlineAtMs < statusAtMs - STATUS_ALIGNMENT_MS) return false;
  return tracks.some(track => {
    const own = latestTimelineTrackSemantic([track]);
    if (own !== "UNKNOWN" && own !== baseline.semantic) return false;
    return statusAtMs <= 0 || track.timeMs! >= statusAtMs - STATUS_ALIGNMENT_MS;
  });
}

export function retainedAlignedCainiaoBaseline(shipment: Shipment): TimelinePackage | null {
  if (!isCainiaoV5AutomaticShipment(shipment) || forcedCompletedAt(shipment)) return null;
  const rawStored = withoutJingDongOrderCompletion(
    shipment.timeline, shipment.identity, false, jingDongSignedAnchorAtMs(shipment), jingDongAnchorEvidence(shipment),
  );
  const baseline = displayedTimelinePresentation(shipment, rawStored);
  return cainiaoPackageSelfAligned(shipment, baseline) ? baseline : null;
}

export function cainiaoFeedHasRealHeadline(shipment: Shipment): boolean {
  const src = sourceTimeline(shipment);
  if (!src) return false;
  const headline = listHeadline(src);
  return Boolean(headline && !isHeadlinePlaceholder(headline.detail, src.semantic));
}

const nonReceiptText = /正在(?:为您)?派[件送]|派件中|待派[件送]|待配送|请.*取[件货]|待取[件货]|取货码|请.*领取|即将送达|订单.*完成|^已完成$|已退回|拒收|异常|问题件|广告|优惠券|领券|领红包|促销|点击领取/;

// An exact, currently owned query may supply display text, never a new completion or retention anchor.
function matchesSignedAccountDetail(
  shipment: Shipment, candidate: TimelinePackage, pkg: TimelinePackage, track: TrackNode,
): boolean {
  const feed = shipment.sourceTimeline;
  if (!feed || forcedCompletedAt(shipment) || !isCainiaoV5AutomaticShipment(shipment) ||
      normalizeTimelineSlot(pkg.provider) !== TIMELINE_SLOT.V5_QUERY ||
      normalizeWaybill(feed.waybill) !== displayWaybill(shipment) ||
      feed.semantic !== "COMPLETED" || !feed.structuredStatus || candidate.semantic !== "COMPLETED" ||
      !feed.statusEventAtMs || feed.statusEventAtMs !== candidate.statusEventAtMs ||
      pkg.semantic !== "COMPLETED" || !pkg.structuredStatus || track.timeMs !== feed.statusEventAtMs ||
      resolveFirstHeadlineTrackStage(track) !== "UNKNOWN") return false;
  const ownership = shipment.automaticOwnership;
  if (!ownership || ownership.ownerSource !== shipment.identity.bindingSource ||
      ownership.lastTakeoverAtMs > pkg.successAtMs || !ownership.observations.some(observation =>
        observation.bindingValid !== false && observation.source === ownership.ownerSource &&
        observation.bindingIdentity === ownership.ownerBindingIdentity &&
        observation.identity.id === shipment.identity.id && observation.identity.phone === shipment.identity.phone
      )) return false;
  const newest = timedTracks(pkg.tracks)
    .filter(node => !isHeadlinePlaceholder(node.detail, pkg.semantic))
    .reduce<TrackNode | null>((best, node) => !best || node.timeMs! > best.timeMs! ? node : best, null);
  return newest === track && semanticFromText(track.detail) === "UNKNOWN" &&
    !nonReceiptText.test(track.detail.replace(/\s+/g, ""));
}

export function cainiaoCandidateHeadlineSuppressed(
  shipment: Shipment,
  candidate: TimelinePackage,
  headlineProvider?: string,
): boolean {
  const detailText = String(candidate.latestDetail || "").trim();
  if (!detailText || isHeadlinePlaceholder(detailText, candidate.semantic)) return false;
  const headlineAtMs = cainiaoHeadlineAtMs(shipment, candidate);
  const isHeadline = (track: TrackNode) =>
    track.detail === detailText &&
    (track.timeMs === headlineAtMs || parseProviderTime(track.timeText) === headlineAtMs);
  const packages = alignmentPackages(shipment);
  const matches = packages.flatMap((pkg) =>
    timedTracks(pkg.tracks).filter(isHeadline).map((track) => ({ pkg, track })),
  );
  const preferred =
    matches.find((item) => item.pkg.provider === headlineProvider) ||
    matches[0] ||
    (timedTracks(candidate.tracks).find(isHeadline)
      ? { pkg: candidate, track: timedTracks(candidate.tracks).find(isHeadline)! }
      : null);
  if (preferred?.track.raw?.[SUPPRESSED_FIRST_HEADLINE_RAW_KEY] !== true) return false;
  return !packages.includes(preferred.pkg) ||
    !matchesSignedAccountDetail(shipment, candidate, preferred.pkg, preferred.track);
}

/**
 * Status and headline more than this apart are out of step (用户 2026-10-02 弹窗判据填「五分钟」；与 Pipi
 * ExpressRepository.STATUS_ALIGNMENT_MILLIS 同值)。
 */
export const STATUS_ALIGNMENT_MS = 5 * 60_000;

/**
 * 4039: `status_clock_unknown`, the status changed while its clock stayed (R1, owner 2026-12-08; the Bot's reason);
 * `signing_awaits_node` (4039 review (2026-12-08)), the row is forced only because its queued signing still waits for a
 * node newer than the headline shown before it.
 */
export type StatusAlignmentReason = "status_ahead" | "headline_ahead" | "detail_behind" | "status_clock_unknown" |
  "signing_awaits_node";

export type StatusAlignmentTimes = { statusAtMs: number; headlineAtMs: number; detailAtMs: number;
  statusSemantic?: StatusSemantic; headlineSemantic?: StatusSemantic; needsNonCoarse?: boolean;
  /** True when the only available detail package is Samsung `v3_list` (`detailAtMs = 0`), so full detail still lags. */
  missingDetail?: boolean;
  /** 4039: the status changed while its clock stayed (Shipment.staleStatusClock); the clock counts as unknown. */
  statusClockUnknown?: boolean };

/**
 * The ledger's group key. A status whose clock stayed through a change (4039) is its own group, per status, so the
 * retry allowance of an earlier status at the same three times (say 派送中, then 已签收 at one clock) is neither reused
 * nor reported as finished.
 */
export function statusAlignmentGroupKey(times: Readonly<StatusAlignmentTimes>): string {
  const clock = times.statusClockUnknown ? `|clock:${times.statusSemantic || "UNKNOWN"}` : "";
  return `${times.statusAtMs}|${times.headlineAtMs}|${times.detailAtMs}${clock}`;
}

/**
 * Whether the SF coarse-node fallback is open: an attempt of the row's alignment group has finished. Either group of the
 * row's S|H|D counts (4039 review (2026-12-08)), the plain one or the one keyed by a status that changed at its
 * unchanged clock (4039), whether or not this reading carries the marker: the marked and the unmarked row read the same,
 * so the marker never changes what the list, widgets or card show (display stays put).
 */
export function coarseFallbackAttemptFinished(rowId: string, times: Readonly<StatusAlignmentTimes>): boolean {
  return alignmentAttemptFinished(rowId, statusAlignmentGroupKey(times));
}

type HeadlineEvidence = { provider: string; track: TrackNode };

export type AlignmentReading = { semantic: StatusSemantic; trustedTime: boolean; times: StatusAlignmentTimes;
  packages: TimelinePackage[]; donors: TimelinePackage[]; headline: HeadlineEvidence | null;
  headlineSemantic: StatusSemantic; detail: TrackNode | null; sf: boolean };

export function alignmentPackages(shipment: Shipment): TimelinePackage[] {
  const source = sourceTimeline(shipment);
  return [...(source ? [source] : []), ...selectedManualTimelines(shipment)]
    .filter(timeline => normalizeWaybill(timeline.waybill) === displayWaybill(shipment))
    .map(timeline => displayedTimelinePresentation(shipment, timeline));
}

export function coarseAlignmentPackage(shipment: Shipment, timeline: Pick<TimelinePackage, "provider">): boolean {
  if (!isShunFengSourceShipment(shipment)) return false;
  const source = sourceTimeline(shipment);
  return normalizeTimelineSlot(timeline.provider) === "v2_query" || Boolean(source &&
    normalizeTimelineSlot(timeline.provider) === normalizeTimelineSlot(source.provider));
}

export function newestTrack(timeline: TimelinePackage): TrackNode | null {
  return timedTracks(timeline.tracks).reduce<TrackNode | null>((latest, track) =>
    !latest || track.timeMs! > latest.timeMs! ? track : latest, null);
}

export function sameStateNode(track: TrackNode, semantic: StatusSemantic, statusAt: number): boolean {
  const own = latestTimelineTrackSemantic([track]);
  return own === semantic || (own === "UNKNOWN" && statusAt > 0 &&
    Math.abs(track.timeMs! - statusAt) <= STATUS_ALIGNMENT_MS);
}

/** The headline shown before a change: its time and, when known, its text. */
export type HeadlineBaseline = Readonly<{ atMs: number; text?: string }>;

export function nodeAt(track: TrackNode, atMs: number): boolean {
  return track.timeMs === atMs || parseProviderTime(track.timeText) === atMs;
}

/**
 * 4039 rule N (owner 2026-12-08 22:40「采纳」, `同一时间、排在旧头条前面的也算`): whether `track` of `timeline` is newer
 * than the baseline headline. It is when its time is strictly later, or when its time is equal and this timeline also holds the baseline's own node (same
 * time, same text) and lists `track` ahead of it in the source's own newest-first order. Without the baseline's text, or
 * with no such node in this timeline, an equal time is not newer. Update summaries are not nodes. The held signing and
 * the stale-clock marker use this one test.
 */
export function nodeNewerThanHeadline(timeline: Pick<TimelinePackage, "tracks">, track: TrackNode,
  baseline: HeadlineBaseline): boolean {
  if (isAccountUpdateSummary(track.detail) || isHeldTrack(track)) return false;
  if (!nodeAt(track, baseline.atMs)) return (track.timeMs ?? 0) > baseline.atMs;
  if (!baseline.text || track.detail === baseline.text) return false;
  const tracks = newestFirstTracks(timeline.tracks);
  const old = tracks.findIndex(item => nodeAt(item, baseline.atMs) && item.detail === baseline.text);
  const own = tracks.indexOf(track);
  return old >= 0 && own >= 0 && own < old;
}

/**
 * A timeline in the source's own newest-first order (4039 rule N; 4039 review (2026-12-08)): one stored oldest-first is
 * reversed, so nodes at the same time keep the source's true recency.
 */
export function newestFirstTracks(tracks: readonly TrackNode[]): readonly TrackNode[] {
  const timed = timedTracks(tracks);
  return timed.length >= 2 && timed[0].timeMs! < timed[timed.length - 1].timeMs! ? [...tracks].reverse() : tracks;
}

function packagesHaveNodeNewerThan(packages: readonly TimelinePackage[], baseline: HeadlineBaseline): boolean {
  return packages.some(timeline => timedTracks(timeline.tracks)
    .some(track => nodeNewerThanHeadline(timeline, track, baseline)));
}

/**
 * The marker still describes this list status: same status, same clock, nothing newer than the old headline. The
 * stored packages are scanned last, only when status and clock still match (4039 review (2026-12-08), saveState cost).
 */
export function staleStatusClockApplies(marker: StaleStatusClock | undefined, list: TimelinePackage,
  packages: () => readonly TimelinePackage[]): boolean {
  return list.structuredStatus === true &&
    staleStatusClockMatches(marker, { semantic: list.semantic, statusAtMs: list.statusEventAtMs || 0 }, packages);
}

export function staleStatusClockMatches(marker: StaleStatusClock | undefined, list: RawListStatus,
  packages: () => readonly TimelinePackage[]): boolean {
  return Boolean(marker && marker.semantic === list.semantic &&
    marker.statusAtMs > 0 && marker.statusAtMs === list.statusAtMs &&
    !packagesHaveNodeNewerThan(packages(), { atMs: marker.headlineAtMs, text: marker.headlineText }));
}

/** The structured list status and its clock (0 for none) that R1 compares (4039). */
export type RawListStatus = Readonly<{ semantic: StatusSemantic; statusAtMs: number }>;

export function sameStateHeadline(shipment: Shipment, list: TimelinePackage, reading: AlignmentReading): HeadlineEvidence | null {
  // A held Watch scan is never a donor headline (isHeldTrack).
  const newest = (packages: readonly TimelinePackage[]) => packages.flatMap(timeline =>
    timedTracks(timeline.tracks).filter(track => !isHeldTrack(track) &&
      sameStateNode(track, list.semantic, reading.times.statusAtMs))
      .map(track => ({ provider: timeline.provider, track })))
    .sort((left, right) => right.track.timeMs! - left.track.timeMs!)[0] || null;
  if (!reading.sf) return newest(reading.donors);
  const detailed = newest(reading.packages.filter(timeline => !coarseAlignmentPackage(shipment, timeline)));
  if (detailed) return detailed;
  const times = reading.times;
  return coarseFallbackAttemptFinished(shipment.identity.id, times)
    ? newest(reading.donors) : null;
}

/**
 * Time skew, a known conflicting headline enum, SF's missing non-coarse same-state history, or a status that changed
 * at an unchanged clock (4039) needs repair.
 */
export function statusAlignmentOutOfStep(
  times: Readonly<StatusAlignmentTimes>,
): boolean {
  const values = [times.statusAtMs, times.headlineAtMs, times.detailAtMs];
  return times.needsNonCoarse === true || times.statusClockUnknown === true || times.missingDetail === true ||
    Boolean(times.headlineSemantic && times.statusSemantic && times.headlineSemantic !== times.statusSemantic) ||
    values.some((left, index) => values.slice(index + 1).some(right =>
      left > 0 && right > 0 && Math.abs(left - right) > STATUS_ALIGNMENT_MS));
}

/** Which side is behind, for the log only (Pipi ExpressStatusAlignment.reason, same order). */
export function statusAlignmentReason(
  times: Readonly<{ statusAtMs: number; headlineAtMs: number; detailAtMs: number; statusClockUnknown?: boolean }>,
): StatusAlignmentReason {
  // 4039 R1: the status moved without its clock, so its time is unknown.
  if (times.statusClockUnknown) return "status_clock_unknown";
  if (times.headlineAtMs > 0 && times.statusAtMs - times.headlineAtMs > STATUS_ALIGNMENT_MS) return "status_ahead";
  if (times.headlineAtMs > 0 && times.headlineAtMs - times.statusAtMs > STATUS_ALIGNMENT_MS) return "headline_ahead";
  return "detail_behind";
}

import { nodeNormalizedStatus, timelineNormalizedStatus, statusProjectionFields } from "../worker-status";
import { isValidNonFutureStatusClock, preservesDeliveryProgress, preservesTerminalStatus } from "../terminal-clock-policy";
import { normalizeTimelineSlot, TIMELINE_SLOT } from "../timeline-slot";
import type { Shipment, StatusSemantic, TimelinePackage, TrackNode } from "../../models";
import {
  accountOrderSemantic,
  compareTimelinePackageCompleteness,
  latestTimelineTrackSemantic,
  isAccountUpdateSummary,
  isHeadlinePlaceholder,
  isNonEventDetail,
  isHeldTrack,
  normalizeWaybill,
  parseListEventTime,
  parseProviderTime,
  selectTimelineAuthority,
  timedTracks,
  timelineLatestTrackAt,
  isJingDongOrderCompletionNode,
  jingDongAnchorEvidence,
  jingDongSignedAnchorAtMs,
  withoutJingDongOrderCompletion,
} from "../status";
import { SCRIPT_BINDING_SOURCE } from "../script-source";
import {
  sourceTimeline,
  selectedManualTimelines,
  accountPresentationCandidates,
  accountPresentationReference,
  displayedTimelinePresentation,
  timelineForCapability,
  supplementTimelineHistory,
  hasSourceProvider,
  isShunFengSourceShipment,
  isJingDongSourceShipment,
  cainiaoAutomaticNeedsH5Supplement,
  cainiaoManualFallbackActivated,
  isFrozenJingDongShipment,
  forcedCompletedAt,
  applyForcedCompletion,
  displayWaybill,
  pddDispatchTime,
  unprojectedAccountOrder,
  supportsOrdinaryAutomaticDetailSupplement,
  restoreDisplayableTracks,
  isCainiaoV5AutomaticShipment,
  isCainiaoEnhancementActive,
  cainiaoSamsungPackage,
  storedTimelineWithoutInactiveSamsungTerminal,
} from "./timelines";
import { rankShipmentDetailCandidates, capturedAtOrAfterCompletion, fullyExtends } from "./ranking";
import {
  type ShipmentSelectionEvidence,
  manualStructuredStatusOverRetainedSigning,
  resolveStationDelivery,
  stationDelivery,
  withAttachedCarrierStatus,
  structuredStatusOverride,
} from "./status";
import {
  cainiaoHeadlineSemantic,
  cainiaoHeadlineAtMs,
  retainedAlignedCainiaoBaseline,
  cainiaoFeedHasRealHeadline,
  cainiaoCandidateHeadlineSuppressed,
  STATUS_ALIGNMENT_MS,
  type AlignmentReading,
  alignmentPackages,
  coarseAlignmentPackage,
  newestTrack,
  sameStateNode,
  staleStatusClockApplies,
  sameStateHeadline,
} from "./alignment";
import { withoutTemporaryReviews, withoutKeptReviewNodes, detailManualRejectionReason, retainedDeliveryPacket } from "./quality";

export type CainiaoStatusAuthority = Readonly<{
  owner: "samsung" | "xiaomi" | "none";
  samsungTimeline: TimelinePackage | null;
  statusTimeline: TimelinePackage | null;
  headlineText: string;
  headlineTimeText: string;
  headlineProvider: string;
  xiaomiSemantic: StatusSemantic;
  xiaomiStatusAtMs: number;
  samsungStatusAtMs: number;
}>;

function isRealCainiaoHeadlineTrack(track: TrackNode, semantic: StatusSemantic): boolean {
  const detail = String(track.detail || "").trim();
  return Boolean(
    typeof track.timeMs === "number" &&
    Number.isFinite(track.timeMs) &&
    track.timeMs > 0 &&
    detail &&
    !isNonEventDetail(detail) &&
    !isAccountUpdateSummary(detail) &&
    !isHeldTrack(track) &&
    !isHeadlinePlaceholder(detail, semantic),
  );
}

/**
 * Single unified Cainiao status and headline handover decision (§2.3): compares Samsung `v3_list` whole-parcel status
 * clock `S3` against the row's Xiaomi-only status clock `S5` (including `v5_query` updates), hands status and headline
 * to Samsung when eligible (`S3 >= S5`, `S5 <= 0`, or `S3 >= S5 - 5min` with the same semantic), advances headline to a
 * strictly newer real node in the selected non-Samsung detail package when present, and otherwise falls back cleanly to
 * Xiaomi status and headline.
 */
export function resolveCainiaoStatusAuthority(
  shipment: Shipment,
  rankedDetail?: TimelinePackage | null,
): CainiaoStatusAuthority {
  if (!isCainiaoEnhancementActive(shipment)) {
    return {
      owner: "none",
      samsungTimeline: null,
      statusTimeline: null,
      headlineText: "",
      headlineTimeText: "",
      headlineProvider: "none",
      xiaomiSemantic: "UNKNOWN",
      xiaomiStatusAtMs: 0,
      samsungStatusAtMs: 0,
    };
  }
  const { enhancedMode: _enhanced, ...unenhancedIdentity } = shipment.identity;
  const { forcedCompletedAtMs: _latch, ...withoutLatch } = shipment;
  const nonSamsungManuals = (shipment.manualTimelines || []).filter(
    timeline => normalizeTimelineSlot(timeline.provider) !== TIMELINE_SLOT.V3_LIST,
  );
  const baseSource = sourceTimeline(shipment);
  const nonSamsungHasTerminal = [baseSource, ...nonSamsungManuals].some(
    pkg => pkg != null && (pkg.semantic === "COMPLETED" || pkg.semantic === "CANCELLED") && pkg.structuredStatus === true,
  );
  const xiaomiStoredTimeline = nonSamsungHasTerminal && normalizeTimelineSlot(shipment.timeline.provider) !== TIMELINE_SLOT.V3_LIST
    ? shipment.timeline
    : baseSource || {
        ...shipment.timeline,
        provider: SCRIPT_BINDING_SOURCE,
        semantic: "UNKNOWN" as const,
        structuredStatus: false,
        statusEventAtMs: null,
        normalizedStatus: undefined,
      };
  const xiaomiOnlyView: Shipment = {
    ...withoutLatch,
    identity: unenhancedIdentity,
    timeline: xiaomiStoredTimeline,
    manualTimelines: nonSamsungManuals,
  };
  const xiaomiEvidence: ShipmentSelectionEvidence = {
    historyProvider: "none", headlineProvider: "none", statusProvider: "none", selectionReason: "source_policy",
  };
  const xiaomiUnaligned = selectUnalignedShipmentTimeline(xiaomiOnlyView, xiaomiEvidence);
  const xiaomiAligned = withStatusPackageHeadline(
    xiaomiOnlyView, xiaomiUnaligned, xiaomiEvidence.headlineProvider, xiaomiEvidence,
  );
  const xiaomiSemantic = xiaomiAligned.semantic;
  const S5 = xiaomiAligned.structuredStatus === true && xiaomiSemantic !== "UNKNOWN"
    ? (Number(xiaomiAligned.statusEventAtMs) || 0)
    : 0;

  const rawSamsung = cainiaoSamsungPackage(shipment);
  if (!rawSamsung) {
    return {
      owner: "xiaomi",
      samsungTimeline: null,
      statusTimeline: xiaomiAligned,
      headlineText: xiaomiAligned.latestDetail,
      headlineTimeText: xiaomiAligned.latestTimeText,
      headlineProvider: xiaomiEvidence.headlineProvider,
      xiaomiSemantic,
      xiaomiStatusAtMs: S5,
      samsungStatusAtMs: 0,
    };
  }
  const samsung = displayedTimelinePresentation(shipment, rawSamsung);
  const samsungHeadlineTrack = timedTracks(samsung.tracks)
    .filter(track => isRealCainiaoHeadlineTrack(track, samsung.semantic))
    .reduce<TrackNode | null>((latest, track) =>
      !latest || track.timeMs! > latest.timeMs! ? track : latest, null);
  const projection = timelineNormalizedStatus(samsung);
  const samsungStructured = samsung.structuredStatus === true && samsung.semantic !== "UNKNOWN" &&
    (projection ? projection.structured && projection.semantic !== "UNKNOWN" : true);
  const S3 = samsungStructured ? (Number(projection?.eventAtMs ?? samsung.statusEventAtMs) || 0) : 0;
  const retainsStation = stationDelivery(xiaomiAligned) && samsung.semantic === "DELIVERY" && !stationDelivery(samsung);
  const takesOver = !retainsStation && !preservesDeliveryProgress(xiaomiAligned, samsung) &&
    Boolean(samsungHeadlineTrack) && samsungStructured && S3 > 0 && (
    S5 <= 0 ||
    S3 >= S5 ||
    (S3 >= S5 - STATUS_ALIGNMENT_MS && samsung.semantic === xiaomiSemantic)
  );
  if (!takesOver) {
    return {
      owner: "xiaomi",
      samsungTimeline: samsung,
      statusTimeline: xiaomiAligned,
      headlineText: xiaomiAligned.latestDetail,
      headlineTimeText: xiaomiAligned.latestTimeText,
      headlineProvider: xiaomiEvidence.headlineProvider,
      xiaomiSemantic,
      xiaomiStatusAtMs: S5,
      samsungStatusAtMs: S3,
    };
  }
  const detailCandidate = rankedDetail === undefined ? rankShipmentDetailCandidates(shipment) : rankedDetail;
  const nonSamsungDetail = detailCandidate && normalizeTimelineSlot(detailCandidate.provider) !== TIMELINE_SLOT.V3_LIST
    ? displayedTimelinePresentation(shipment, detailCandidate)
    : null;
  const newestDetailRealTrack = nonSamsungDetail
    ? timedTracks(nonSamsungDetail.tracks)
        .filter(track => isRealCainiaoHeadlineTrack(track, samsung.semantic))
        .reduce<TrackNode | null>((latest, track) =>
          !latest || track.timeMs! > latest.timeMs! ? track : latest, null)
    : null;
  const detailAhead = Boolean(
    nonSamsungDetail &&
    newestDetailRealTrack &&
    newestDetailRealTrack.timeMs! > samsungHeadlineTrack!.timeMs!,
  );
  return {
    owner: "samsung",
    samsungTimeline: samsung,
    statusTimeline: samsung,
    headlineText: detailAhead ? newestDetailRealTrack!.detail : samsungHeadlineTrack!.detail,
    headlineTimeText: detailAhead ? newestDetailRealTrack!.timeText : samsungHeadlineTrack!.timeText,
    headlineProvider: detailAhead ? nonSamsungDetail!.provider : TIMELINE_SLOT.V3_LIST,
    xiaomiSemantic,
    xiaomiStatusAtMs: S5,
    samsungStatusAtMs: S3,
  };
}

export function cainiaoTimelineMatchesStatus(
  shipment: Shipment,
  presented: TimelinePackage,
  headlineProvider?: string,
  retainedBaseline: TimelinePackage | null = retainedAlignedCainiaoBaseline(shipment),
): boolean {
  if (presented.structuredStatus !== true || presented.semantic === "UNKNOWN" || presented.semantic === "CANCELLED") {
    return true;
  }
  const waybill = displayWaybill(shipment);
  if (!waybill || normalizeWaybill(presented.waybill) !== waybill) return false;
  const tracks = normalizeTimelineSlot(presented.provider) === TIMELINE_SLOT.V3_LIST
    ? []
    : timedTracks(presented.tracks);
  const detailText = String(presented.latestDetail || "").trim();
  if (!tracks.length || !detailText || isHeadlinePlaceholder(detailText, presented.semantic)) {
    return false;
  }
  if (stationScan(shipment, presented)) {
    return cainiaoHeadlineAtMs(shipment, presented) >= presented.statusEventAtMs! - STATUS_ALIGNMENT_MS;
  }
  const samsungHandover = isCainiaoEnhancementActive(shipment) &&
    resolveCainiaoStatusAuthority(shipment).owner === "samsung";
  if (
    !samsungHandover &&
    !retainedBaseline &&
    isCainiaoV5AutomaticShipment(shipment) &&
    !cainiaoFeedHasRealHeadline(shipment) &&
    cainiaoCandidateHeadlineSuppressed(shipment, presented, headlineProvider)
  ) {
    return false;
  }
  const headlineAtMs = cainiaoHeadlineAtMs(shipment, presented);
  if (!(headlineAtMs > 0)) return false;
  const headlineSemantic = cainiaoHeadlineSemantic(shipment, presented, headlineAtMs, headlineProvider);
  if (headlineSemantic !== "UNKNOWN" && headlineSemantic !== presented.semantic) return false;
  const statusAtMs = Number(presented.statusEventAtMs) || 0;
  if (statusAtMs > 0 && headlineAtMs < statusAtMs - STATUS_ALIGNMENT_MS) return false;
  if (!samsungHandover && retainedBaseline && retainedBaseline.semantic !== presented.semantic) {
    const retainedHeadlineAtMs = cainiaoHeadlineAtMs(shipment, retainedBaseline);
    const retainedDetail = String(retainedBaseline.latestDetail || "").trim();
    if (headlineSemantic !== presented.semantic &&
        headlineAtMs <= retainedHeadlineAtMs &&
        detailText === retainedDetail) {
      return false;
    }
  }
  const referenceAtMs = samsungHandover ? Math.max(statusAtMs, headlineAtMs) : statusAtMs;
  return tracks.some(track => {
    const own = latestTimelineTrackSemantic([track]);
    if (own !== "UNKNOWN" && own !== presented.semantic) return false;
    return referenceAtMs <= 0 || track.timeMs! >= referenceAtMs - STATUS_ALIGNMENT_MS;
  });
}

export function selectShipmentTimeline(
  shipment: Shipment, evidence?: ShipmentSelectionEvidence,
): TimelinePackage {
  const selection = { jingDongDetailHeadline: false, cainiaoSamsungHandover: false };
  const selectedEvidence = evidence ?? { historyProvider: "none", headlineProvider: "none",
    statusProvider: "none", selectionReason: "source_policy" };
  const unaligned = selectUnalignedShipmentTimeline(shipment, selectedEvidence, selection);
  // 京东已签收头条例外（AGENTS §9，2026-09-24 / 09-27 / 09-28）选定的头条照旧：2026-10-02 的规则不改它（协调方规格
  // 「不变」一节）；它若仍落后于状态，只由状态对齐强刷去追。三星菜鸟接管时同样已按时间取最新有效头条，不再被旧包换回。
  const candidate = selection.jingDongDetailHeadline || selection.cainiaoSamsungHandover ? unaligned
    : withStatusPackageHeadline(shipment, unaligned, selectedEvidence.headlineProvider, selectedEvidence);
  const delivery = retainedDeliveryPacket(shipment, shipment.timeline, candidate);
  const retained = delivery ?? (!stationDelivery(candidate) && isCainiaoV5AutomaticShipment(shipment) && !forcedCompletedAt(shipment) && !selection.cainiaoSamsungHandover
    ? retainedAlignedCainiaoBaseline(shipment) : null);
  const retainsAlignedBaseline = Boolean(delivery || retained &&
    !cainiaoTimelineMatchesStatus(shipment, candidate, selectedEvidence.headlineProvider, retained));
  if (retainsAlignedBaseline && retained) {
    const retainedHeadlineProvider = retained.headlineDisplay?.provider || retained.provider || "none";
    selectedEvidence.historyProvider = retained.provider || "none";
    selectedEvidence.headlineProvider = retained.latestDetail ? retainedHeadlineProvider : "none";
    selectedEvidence.statusProvider = retained.semantic === "UNKNOWN" ? "none" : retained.provider;
    selectedEvidence.selectionReason = "retained_aligned_baseline";
  }
  const presented = retainsAlignedBaseline && retained ? retained : candidate;
  const provider = selectedEvidence.headlineProvider;
  if (
    isCainiaoV5AutomaticShipment(shipment) &&
    !selection.cainiaoSamsungHandover &&
    !cainiaoFeedHasRealHeadline(shipment) &&
    !retainsAlignedBaseline && !stationDelivery(presented) &&
    cainiaoCandidateHeadlineSuppressed(shipment, presented, provider)
  ) {
    selectedEvidence.headlineProvider = "none";
    return {
      ...presented,
      latestDetail: "",
      latestTimeText: "",
      headlineDisplay: { provider: "suppressed", timeText: "", detail: "" },
    };
  }
  const donor = normalizeTimelineSlot(provider) === TIMELINE_SLOT.JT_H5
    ? alignmentPackages(shipment).filter(value => normalizeTimelineSlot(value.provider) === TIMELINE_SLOT.JT_H5)
      .flatMap(value => value.tracks).find(track => track.timeText === presented.latestTimeText && track.detail === presented.latestDetail)
    : undefined;
  return { ...presented, headlineDisplay: { provider, timeText: presented.latestTimeText, detail: presented.latestDetail,
    ...(typeof donor?.displayContext === "string" && donor.displayContext.trim() ? { displayContext: donor.displayContext } : {}) } };
}

/** Align display only; comparison-only times never become signing or notification evidence. */
export function withStatusPackageHeadline(
  shipment: Shipment,
  presented: TimelinePackage,
  headlineProvider: string,
  evidence?: ShipmentSelectionEvidence,
): TimelinePackage {
  if (forcedCompletedAt(shipment) || stationDelivery(presented) || presented.structuredStatus !== true ||
      presented.semantic === "UNKNOWN" || presented.semantic === "CANCELLED") return presented;
  if (!shipment.identity.manuallyAdded && isJingDongSourceShipment(shipment)) return presented;
  if (isCainiaoEnhancementActive(shipment) && resolveCainiaoStatusAuthority(shipment).owner === "samsung") {
    return presented;
  }
  const reading = alignmentReading(shipment, presented, headlineProvider);
  if (!reading) return presented;
  const { statusAtMs: S, headlineAtMs: H } = reading.times;
  const Hs = reading.headlineSemantic;
  const headAhead = H > S + STATUS_ALIGNMENT_MS || (Hs !== "UNKNOWN" && H > S);
  const statusAhead = S > H || (Hs !== "UNKNOWN" && Hs !== presented.semantic && S >= H - STATUS_ALIGNMENT_MS);
  if (!headAhead && !statusAhead) return presented;
  // Identical nodes in different packages still retain the selected headline's source.
  if (headAhead && Hs !== "UNKNOWN" && !(presented.semantic === "COMPLETED" && Hs !== "COMPLETED") &&
      !coarseAlignmentPackage(shipment, { provider: headlineProvider })) {
    const projection = reading.headline && nodeNormalizedStatus(reading.headline.track.raw);
    return { ...presented, semantic: Hs, structuredStatus: true, statusEventAtMs: H,
      normalizedStatus: projection?.structured ? { ...projection, eventAtMs: H } : undefined };
  }
  const donor = sameStateHeadline(shipment, presented, reading);
  if (!donor) return presented;
  if (headAhead && Hs === "UNKNOWN" && shipment.identity.manuallyAdded && H <= Date.now() &&
      ["PICKED", "TRANSIT", "DELIVERY"].includes(presented.semantic) &&
      reading.packages.some(history => history.provider === donor.provider && fullyExtends(presented, history))) {
    return presented;
  }
  if (evidence) evidence.headlineProvider = donor.provider;
  return { ...presented, latestDetail: donor.track.detail, latestTimeText: donor.track.timeText };
}

export function alignmentReading(shipment: Shipment, list: TimelinePackage,
  headlineProvider: string): AlignmentReading | null {
  if (list.structuredStatus !== true || list.semantic === "UNKNOWN" || list.semantic === "CANCELLED") return null;
  const packages = alignmentPackages(shipment);
  const donors = packages.filter(timeline => timeline.structuredStatus === true && timeline.semantic === list.semantic &&
    (timeline.statusEventAtMs || 0) === (list.statusEventAtMs || 0));
  const clockUnknown = staleStatusClockApplies(shipment.staleStatusClock, list, () => newsPackages(shipment));
  // 4039 review (2026-12-08): the unchanged clock (R1) does not lift the signed freeze; only the forced
  // status_alignment of the row's group may pass it, while that group has attempts left (statusAlignmentDue).
  const trustedTime = (list.statusEventAtMs || 0) > 0;
  const statusAtMs = list.statusEventAtMs || Math.max(0, ...donors.map(timelineLatestTrackAt));
  if (!(statusAtMs > 0)) return null;
  const headlineAtMs = parseProviderTime(list.latestTimeText || "") || 0;
  // A provider may retain milliseconds in its raw clock while its own time text has only seconds.
  // Read that exact textual clock as well, retaining package order and each node's original projection.
  const isHeadline = (track: TrackNode) => track.detail === list.latestDetail &&
    (track.timeMs === headlineAtMs || parseProviderTime(track.timeText) === headlineAtMs);
  const matches = packages.flatMap(timeline => timedTracks(timeline.tracks).filter(isHeadline)
    .map(track => ({ provider: timeline.provider, track })));
  // Selected history may belong to another provider than a metadata-only account headline.
  const ownHeadline = list.provider === headlineProvider ? timedTracks(list.tracks).find(isHeadline) : null;
  const headline = matches.find(item => item.provider === headlineProvider) ||
    (ownHeadline ? { provider: list.provider, track: ownHeadline } : null);
  const station = stationScan(shipment, list);
  const headlineSemantic = headline && !station ? latestTimelineTrackSemantic([headline.track]) : "UNKNOWN";
  const samsungOnlyDetail = normalizeTimelineSlot(list.provider) === TIMELINE_SLOT.V3_LIST;
  const latest = samsungOnlyDetail ? null : newestTrack(list);
  const detail = samsungOnlyDetail ? null : temporaryStationTrack(shipment, list, station) ?? latest;
  const sf = isShunFengSourceShipment(shipment);
  const nonCoarseMatch = packages.some(timeline => !coarseAlignmentPackage(shipment, timeline) &&
    timedTracks(timeline.tracks).some(track => sameStateNode(track, list.semantic, statusAtMs)));
  return { semantic: list.semantic, trustedTime, packages, donors, headline, headlineSemantic, detail, sf,
    times: { statusAtMs, headlineAtMs, detailAtMs: detail?.timeMs || 0,
      statusSemantic: list.semantic,
      ...(headlineSemantic !== "UNKNOWN" ? { headlineSemantic } : {}),
      ...(samsungOnlyDetail ? { missingDetail: true } : {}),
      ...(sf && donors.some(timeline => coarseAlignmentPackage(shipment, timeline)) && !nonCoarseMatch
        ? { needsNonCoarse: true } : {}),
      ...(clockUnknown ? { statusClockUnknown: true } : {}) } };
}

/**
 * Every stored package of the row that the held signing and the stale-clock marker read (one node set, 4039): the
 * source package and each selected detail package of the shown waybill, as alignment reads them, without the sign-off
 * latch and temporary JD reviews. A package the list headline does not use still counts.
 */
export function storedNodePackages(shipment: Shipment): TimelinePackage[] {
  return alignmentPackages(withoutTemporaryReviews(withoutForcedCompletion(shipment)));
}

/**
 * The stored packages whose nodes can be news for rule b and the R1 lapse check: every stored package, except an SF
 * row's coarse packages (4039 review (2026-12-08): a coarse node is never newer than B and is never quoted, except by the
 * existing SF final fallback).
 */
export function newsPackages(shipment: Shipment): TimelinePackage[] {
  const packages = storedNodePackages(shipment);
  return isShunFengSourceShipment(shipment)
    ? packages.filter(timeline => !coarseAlignmentPackage(shipment, timeline)) : packages;
}

/**
 * The row as its sources report it, without the right-swipe sign-off latch: the selection is redone with no
 * forcedCompletedAtMs, and a stored presentation that only carries the latch (COMPLETED at the click time) is
 * not kept as an already shown terminal status — the click is not signing evidence (用户 2026-10-02 以来源上报的
 * 结构化签收为准). Rows without the latch come back unchanged.
 */
export function withoutForcedCompletion(shipment: Shipment): Shipment {
  const forcedAt = forcedCompletedAt(shipment);
  if (!forcedAt) return shipment;
  const { forcedCompletedAtMs: _latch, ...rest } = shipment;
  const stored = shipment.timeline;
  const unlatched: Shipment = stored.semantic === "COMPLETED" && stored.statusEventAtMs === forcedAt
    ? { ...rest, timeline: { ...stored, semantic: "UNKNOWN", structuredStatus: false, statusEventAtMs: null,
        normalizedStatus: undefined } }
    : rest;
  return { ...unlatched, timeline: selectShipmentTimeline(unlatched) };
}

/** Whether the list currently shows the status package's node in place of its own headline (diagnostics). */
export function statusPackageHeadlineShown(shipment: Shipment): boolean {
  const selection = { jingDongDetailHeadline: false, cainiaoSamsungHandover: false };
  const evidence = { historyProvider: "none", headlineProvider: "none",
    statusProvider: "none", selectionReason: "source_policy" };
  const unaligned = selectUnalignedShipmentTimeline(shipment, evidence, selection);
  return !selection.jingDongDetailHeadline && !selection.cainiaoSamsungHandover &&
    withStatusPackageHeadline(shipment, unaligned, evidence.headlineProvider) !== unaligned;
}

export function selectUnalignedShipmentTimeline(
  shipment: Shipment, evidence?: ShipmentSelectionEvidence,
  selection?: { jingDongDetailHeadline: boolean; cainiaoSamsungHandover?: boolean },
): TimelinePackage {
  const rawSource = sourceTimeline(shipment);
  const source = rawSource ? displayedTimelinePresentation(shipment, rawSource) : null;
  const selectedManuals = selectedManualTimelines(shipment)
    .filter(timeline => !unprojectedAccountOrder(shipment) ||
      !detailManualRejectionReason(shipment, timeline))
    // Empty source presentation must not restore a query rejected by the same-waybill rank gate.
    .filter(timeline => !hasSourceProvider(shipment, "CaiNiao") ||
      normalizeTimelineSlot(timeline.provider) !== TIMELINE_SLOT.V5_QUERY ||
      normalizeWaybill(timeline.waybill) === displayWaybill(shipment))
    .map(timeline => displayedTimelinePresentation(shipment, timeline));
  // V5 list gaps may use already persisted detail/Online history without opening H5.
  const manuals = cainiaoAutomaticNeedsH5Supplement(shipment) &&
      !cainiaoManualFallbackActivated(shipment) &&
      !(shipment.identity.bindingSource === SCRIPT_BINDING_SOURCE &&
        !timedTracks(source?.tracks || []).length)
    ? selectedManuals.filter((timeline) => {
        const slot = normalizeTimelineSlot(timeline.provider);
        return slot === TIMELINE_SLOT.CN_H5 || slot === TIMELINE_SLOT.V3_LIST;
      })
    : selectedManuals;
  let wholePacket = false;
  const onSelection = (reason: string, whole: boolean) => {
    wholePacket = whole;
    if (evidence) evidence.selectionReason = reason;
  };
  // 详情候选排第一的包；这条选包路径排过才有值（接口 5 的行都排），没排过是 undefined。
  let rankedDetail: TimelinePackage | null | undefined = undefined;
  let selected: TimelinePackage;
  if (source && unprojectedAccountOrder(shipment)) {
    const orderTimeline = accountPresentationReference(shipment) || source;
    // Order identity does not exempt its account history from the shared summary gate.
    rankedDetail = rankShipmentDetailCandidates(shipment, onSelection);
    const history = rankedDetail || orderTimeline;
    selected = {
      ...history,
      semantic: timelineNormalizedStatus(source) ? source.semantic
        : accountOrderSemantic(orderTimeline.latestDetail, source.semantic),
      structuredStatus: source.structuredStatus,
      statusEventAtMs: source.statusEventAtMs,
      ...statusProjectionFields(source, history),
    };
  } else {
    const capabilityTimeline = (
      capability: "account" | "local" | "route" | "web" | "fallback",
    ): TimelinePackage | null => capability === "account"
      ? source && timedTracks(source.tracks).length ? source : null
      : timelineForCapability(manuals, capability);
    const priorities: readonly (
      "account" | "local" | "route" | "web" | "fallback"
    )[] = shipment.identity.manuallyAdded
      ? ["route"]
      : isShunFengSourceShipment(shipment)
        ? ["route", "fallback", "account"]
        : isJingDongSourceShipment(shipment)
          ? ["account", "fallback"]
          : hasSourceProvider(shipment, "CaiNiao")
            ? ["account", "web", "local", "fallback"]
            : ["account", "web", "local", "route", "fallback"];
    const ordered = priorities
      .map(capabilityTimeline)
      .filter((timeline): timeline is TimelinePackage => Boolean(timeline));
    const jingDongAccount = isJingDongSourceShipment(shipment)
      ? capabilityTimeline("account")
      : null;
    const manualRaceWinner = shipment.identity.manuallyAdded
      ? [capabilityTimeline("local"), capabilityTimeline("web")]
        .filter((timeline): timeline is TimelinePackage => Boolean(timeline))
        .sort(compareTimelinePackageCompleteness)[0] || null
      : null;
    const terminal = shipment.identity.manuallyAdded ||
        isShunFengSourceShipment(shipment) ||
        supportsOrdinaryAutomaticDetailSupplement(shipment)
      ? null
      : ordered.find(
          (timeline) => timeline.semantic === "COMPLETED" ||
            timeline.semantic === "CANCELLED",
        );
    // 用户定 2026-09-05：手动件的首页头条/状态跟详情同一套选包（完整 → 节点数 → 层级 → 次序），
    // 不再由 picker 包独占——picker 只回几条且后续冷却时，首页会停在旧节点上（EMS 8146 实测）。
    // SF uses the same whole manual package on Home and detail, including a usable partial K100 package.
    const ranksDetail = shipment.identity.manuallyAdded || isShunFengSourceShipment(shipment) ||
      shipment.identity.bindingSource === SCRIPT_BINDING_SOURCE;
    if (ranksDetail) rankedDetail = rankShipmentDetailCandidates(shipment, onSelection);
    selected = ranksDetail
      ? rankedDetail || ordered[0] || manualRaceWinner ||
        capabilityTimeline("fallback") ||
        selectTimelineAuthority(source, manuals) || shipment.timeline
      : isJingDongSourceShipment(shipment)
        // Keep feed ownership; the shared resolver below fills only a missing status.
        ? jingDongAccount || source || shipment.timeline
        : terminal || ordered[0] ||
          selectTimelineAuthority(source, manuals) || shipment.timeline;
  }
  let supplemented = restoreDisplayableTracks(
    supplementTimelineHistory(
      selected,
      [...(source ? [source] : []), ...manuals],
    ),
    [...(source ? [source] : []), ...manuals],
  );
  if (evidence) {
    evidence.historyProvider = supplemented.provider || "none";
    evidence.headlineProvider = supplemented.latestDetail ? supplemented.provider : "none";
    evidence.statusProvider = supplemented.semantic === "UNKNOWN" ? "none" : supplemented.provider;
  }
  const cainiaoAuthority = isCainiaoEnhancementActive(shipment)
    ? resolveCainiaoStatusAuthority(shipment, rankedDetail)
    : null;
  let statusResolved: TimelinePackage;
  if (cainiaoAuthority && cainiaoAuthority.owner === "samsung" && cainiaoAuthority.statusTimeline) {
    const donor = cainiaoAuthority.statusTimeline;
    if (evidence) {
      evidence.statusProvider = TIMELINE_SLOT.V3_LIST;
      evidence.headlineProvider = cainiaoAuthority.headlineProvider;
    }
    if (selection) selection.cainiaoSamsungHandover = true;
    statusResolved = {
      ...supplemented,
      semantic: donor.semantic,
      structuredStatus: donor.structuredStatus,
      statusEventAtMs: donor.statusEventAtMs,
      ...statusProjectionFields(donor, supplemented),
      latestDetail: cainiaoAuthority.headlineText,
      latestTimeText: cainiaoAuthority.headlineTimeText,
    };
  } else if (cainiaoAuthority && cainiaoAuthority.owner === "xiaomi" &&
      normalizeTimelineSlot(supplemented.provider) === TIMELINE_SLOT.V3_LIST &&
      cainiaoAuthority.statusTimeline) {
    const donor = cainiaoAuthority.statusTimeline;
    if (evidence) {
      evidence.statusProvider = donor.semantic === "UNKNOWN" ? "none" : donor.provider;
      evidence.headlineProvider = cainiaoAuthority.headlineText ? cainiaoAuthority.headlineProvider : "none";
    }
    statusResolved = {
      ...supplemented,
      semantic: donor.semantic,
      structuredStatus: donor.structuredStatus,
      statusEventAtMs: donor.statusEventAtMs,
      ...statusProjectionFields(donor, supplemented),
      latestDetail: cainiaoAuthority.headlineText,
      latestTimeText: cainiaoAuthority.headlineTimeText,
    };
  } else {
    statusResolved = withAttachedCarrierStatus(
      shipment, wholePacket ? supplemented : structuredStatusOverride(shipment, supplemented, evidence), evidence,
    );
  }
  // The order's dispatch timestamp is evidence even when the carrier has no scans yet.
  const dispatched = pddDispatchTime(shipment);
  if (dispatched && (statusResolved.semantic === "UNKNOWN" || statusResolved.semantic === "ORDERED")) {
    if (evidence) evidence.statusProvider = TIMELINE_SLOT.PDD_H5;
    statusResolved = { ...statusResolved, semantic: "SHIPPED", structuredStatus: true,
      statusEventAtMs: dispatched, normalizedStatus: undefined };
  }
  // Earlier versions labeled a dispatch clock alone as a PDD timeline.
  if (dispatched && statusResolved.provider === TIMELINE_SLOT.PDD_H5 && !timedTracks(statusResolved.tracks).length) {
    statusResolved = { ...statusResolved, provider: "pending" };
  }
  // 首页和详情页走的是同一个选包（selectShipmentDetailTimeline 就是本函数），这里只换表头两个字段，
  // 轨迹、状态不动；接口 5 的行上表头取自的正是上面选中的那个包。
  const detailHeadline = jingDongDetailHeadlineAheadOfFeed(shipment, statusResolved, rankedDetail);
  if (detailHeadline && evidence) evidence.headlineProvider = detailHeadline.provider;
  if (detailHeadline && selection) selection.jingDongDetailHeadline = true;
  const resolved = detailHeadline
    ? { ...statusResolved, latestDetail: detailHeadline.latestDetail, latestTimeText: detailHeadline.latestTimeText }
    : statusResolved;
  const storedBaseline = storedTimelineWithoutInactiveSamsungTerminal(shipment);
  const presented = manualStructuredStatusOverRetainedSigning(shipment, resolved, applyForcedCompletion(
    shipment,
    preservesTerminalStatus(
      withoutJingDongOrderCompletion(storedBaseline, shipment.identity,
        false, jingDongSignedAnchorAtMs(shipment), jingDongAnchorEvidence(shipment)),
      resolved,
      isFrozenJingDongShipment(shipment) || storedBaseline.structuredStatus === true,
      isFrozenJingDongShipment(shipment),
    ),
  ));
  if (evidence && (presented.semantic !== resolved.semantic ||
      presented.statusEventAtMs !== resolved.statusEventAtMs)) {
    evidence.statusProvider = shipment.forcedCompletedAtMs ? "forced_completion" : "retained_terminal";
  }
  const resolvedStation = resolveStationDelivery(shipment, presented, evidence);
  return displayedTimelinePresentation(shipment, withStationHistory(shipment, resolvedStation, evidence));
}

function stationScan(shipment: Shipment, selected: TimelinePackage) {
  if (!stationDelivery(selected) || !isValidNonFutureStatusClock(selected.statusEventAtMs)) return null;
  for (const packet of alignmentPackages(shipment)) {
    if (!stationDelivery(packet) || packet.statusEventAtMs !== selected.statusEventAtMs) continue;
    const track = newestTrack(packet);
    if (track?.timeMs === packet.statusEventAtMs) return { track, provider: packet.provider };
  }
  return null;
}

// Only the native detail view may show a confirmed station event ahead of another provider's history.
export function temporaryStationTrack(shipment: Shipment, selected: TimelinePackage, scan = stationScan(shipment, selected)) {
  if (!scan || normalizeTimelineSlot(selected.provider) === TIMELINE_SLOT.CN_H5) return null;
  return scan.track.timeMs! - timelineLatestTrackAt(selected) > STATUS_ALIGNMENT_MS ? scan.track : null;
}

function withStationHistory(shipment: Shipment, selected: TimelinePackage, evidence?: ShipmentSelectionEvidence): TimelinePackage {
  if (!stationDelivery(selected)) return selected;
  const history = rankShipmentDetailCandidates(shipment, undefined, selected);
  if (!history) return selected;
  const scan = stationScan(shipment, selected);
  const advance = scan && (!history.latestDetail?.trim() || isHeadlinePlaceholder(history.latestDetail, history.semantic) ||
    selected.statusEventAtMs! - (parseListEventTime(history.latestTimeText) ?? cainiaoHeadlineAtMs(shipment, history)) > STATUS_ALIGNMENT_MS);
  if (evidence) {
    evidence.historyProvider = history.provider;
    evidence.headlineProvider = advance ? scan.provider : history.latestDetail ? history.provider : "none";
  }
  return {
    ...history, semantic: selected.semantic, structuredStatus: true, statusEventAtMs: selected.statusEventAtMs,
    ...statusProjectionFields(selected, history),
    ...(advance ? { latestDetail: scan.track.detail, latestTimeText: scan.track.timeText } : {}),
  };
}

/**
 * 列表归 feed 的一个窄口子（2026-09-24，问题 3）：京东列表的完成事件常是被拦掉的评价文案，或者根本
 * 不带节点，feed 能显示的最新一条就停在更早的「派送中」，于是首页「已签收」配「派送中」，而详情页选中的
 * 包（京粉页）里明明有签收节点。只在「结构化状态已签收、feed 能显示的最新节点不晚于完成时间（用户 2026-10-01
 * 「改成「不晚于」」，原为「早于」）、详情排第一的包有比它更新的节点」时，表头取那个包里最新的有效节点；其它情况
 * 仍由 feed 定表头。与 Lite、Pipi 同口径：
 * 只认轨迹，不读包上存的 latestDetail/latestTimeText（Lite 的同源合并会让它们停在旧包那条，Fold7
 * 2026-09-24 京粉页重抓后首页表头因此倒退到 09-22 22:12）。
 */
function jingDongDetailHeadlineAheadOfFeed(
  shipment: Shipment,
  homeHeadline: TimelinePackage,
  rankedDetail: TimelinePackage | null | undefined,
): TimelinePackage | null {
  if (shipment.identity.manuallyAdded || !isJingDongSourceShipment(shipment)) return null;
  const source = sourceTimeline(shipment);
  if (!source?.structuredStatus || source.semantic !== "COMPLETED") return null;
  if (isJingDongOrderCompletionNode(source, shipment.identity, homeHeadline.latestDetail)) {
    return signingTraceOverTemporaryReview(shipment, source, rankedDetail);
  }
  const feedHeadlineAt = parseProviderTime(homeHeadline.latestTimeText || "") || 0;
  // 用户 2026-10-01「改成「不晚于」，三端一起」：feed 表头可以与完成时间相同；没有完成时间照旧不算（Pipi 的状态证据要求有）。
  const completedAt = source.statusEventAtMs || 0;
  if (!(completedAt > 0 && completedAt >= feedHeadlineAt)) return null;
  // selectShipmentTimeline 每次加载、保存、小组件都跑：接口 5 的行在选包时已经排过一次，直接用那个
  // 结果，不再排第二遍；只有没排过的路径（非接口 5 的京东行）才在这里排。
  const detail = rankedDetail === undefined ? rankShipmentDetailCandidates(shipment) : rankedDetail;
  const newest = timedTracks(detail?.tracks || []).reduce<TrackNode | null>(
    (latest, track) => !latest || track.timeMs! > latest.timeMs! ? track : latest,
    null,
  );
  if (!detail || !newest || !(newest.timeMs! > feedHeadlineAt)) return null;
  return { ...detail, latestDetail: newest.detail, latestTimeText: newest.timeText };
}

/**
 * 用户 2026-09-27：「这个已完成只能当作临时轨迹 打开详情页时签收轨迹可以覆盖列表页头条轨迹」，取详情页排第一的包，
 * 原为「不早于账号最后一条」，用户 2026-09-28「改成严格晚于」。表头是临时评价时：B 是这一行自己的账号包（feed 与同
 * 账号的 v5_query）里最新的非临时节点；详情排第一的包不是账号自己的包、是完成时间当时或之后抓到的（「要求」），且它
 * 最新的非临时节点严格晚于 B，表头和时间就换成那个节点，否则表头仍是这条评价。
 * 2026-09-24 例外的其余条件（结构化签收、基准不晚于完成时间）照旧，基准换成 B；用户 2026-10-01「除了 13 14 16 17 其他都做」
 * 批准这一支也改成「不晚于」（原为完成时间晚于 B）。
 */
function signingTraceOverTemporaryReview(
  shipment: Shipment,
  source: TimelinePackage,
  rankedDetail: TimelinePackage | null | undefined,
): TimelinePackage | null {
  const own = accountPresentationCandidates(shipment);
  const accountAt = Math.max(0, ...own.map(timeline =>
    timelineLatestTrackAt(withoutKeptReviewNodes(shipment, displayedTimelinePresentation(shipment, timeline)))));
  // 用户 2026-10-01：B 可以与完成时间相同；没有完成时间照旧不算（与非评价一支同一个零值守卫）。
  const completedAt = source.statusEventAtMs || 0;
  if (!(completedAt > 0 && completedAt >= accountAt)) return null;
  const detail = rankedDetail === undefined ? rankShipmentDetailCandidates(shipment) : rankedDetail;
  if (!detail || own.some(timeline =>
    normalizeTimelineSlot(timeline.provider) === normalizeTimelineSlot(detail.provider) &&
    normalizeWaybill(timeline.waybill) === normalizeWaybill(detail.waybill))) return null;
  // 用户 2026-09-27「要求」：只有完成时间当时或之后抓到的包能换掉临时评价，与签收缺口「完成之后抓过」同一口径。
  if (!capturedAtOrAfterCompletion(shipment, detail)) return null;
  const newest = timedTracks(withoutKeptReviewNodes(shipment, detail).tracks).reduce<TrackNode | null>(
    (latest, track) => !latest || track.timeMs! > latest.timeMs! ? track : latest,
    null,
  );
  // 用户 2026-09-28「改成严格晚于」：只有严格晚于账号最后一条的节点才换上去。
  if (!newest || !(newest.timeMs! > 0 && newest.timeMs! > accountAt)) return null;
  return { ...detail, latestDetail: newest.detail, latestTimeText: newest.timeText };
}

export function selectShipmentDetailTimeline(
  shipment: Shipment,
): TimelinePackage {
  return selectShipmentDetailTimelineInner(shipment);
}

function selectShipmentDetailTimelineInner(
  shipment: Shipment,
): TimelinePackage {
  return selectShipmentTimeline(shipment);
}

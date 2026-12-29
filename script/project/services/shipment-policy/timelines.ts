import { statusProjectionFields } from "../worker-status";
import { normalizeTimelineSlot, TIMELINE_SLOT } from "../timeline-slot";
import type { PddCloudOrigin, Shipment, StatusSemantic, TimelinePackage, TrackNode } from "../../models";
import {
  accountListOriginAtMs,
  compareTimelinePackageCompleteness,
  containsTimelinePickupTrack,
  latestTimelineTrackSemantic,
  isAccountUpdateSummary,
  isHeadlinePlaceholder,
  isNonEventDetail,
  headlineTrack,
  mergeTimelinePackage,
  mergeTracks,
  normalizedProjectedWaybill,
  normalizeWaybill,
  parseProviderTime,
  selectTimelineAuthority,
  splitJingDongH5Nodes,
  timedTracks,
  timelineCapability,
  timelineLatestEventAt,
  withMergedHeadline,
  jingDongAnchorEvidence,
  jingDongSignedAnchorAtMs,
  withoutJingDongOrderCompletion,
} from "../status";
import { proseContains, textConfirmsCompletion } from "../status-labels";
import { EXPRESS_POLICY } from "../../contracts/express-policy.generated";
import { samsungReuseCut, shipmentReuseAnchorAtMs, WAYBILL_REUSE_MIN_GAP_MS } from "../waybill-reuse";
import { SCRIPT_BINDING_SOURCE } from "../script-source";
import { signedReleaseUsed } from "../row-ledger";
import { resolveCarrierCpCode, resolveCarrierKuaidi100Code, resolveCarrierQuery } from "../carrier-query";

export function sourceTimeline(shipment: Shipment): TimelinePackage | null {
  if (shipment.identity.manuallyAdded) return null;
  return withoutJingDongOrderCompletion(
    shipment.sourceTimeline || shipment.timeline, shipment.identity,
    false, jingDongSignedAnchorAtMs(shipment), jingDongAnchorEvidence(shipment),
  );
}

export function manualTimelines(shipment: Shipment): TimelinePackage[] {
  if (Array.isArray(shipment.manualTimelines)) {
    return shipment.manualTimelines.map((timeline) =>
      withoutJingDongOrderCompletion(timeline, shipment.identity, false, jingDongSignedAnchorAtMs(shipment),
        jingDongAnchorEvidence(shipment))
    );
  }
  return shipment.identity.manuallyAdded ? [shipment.timeline] : [];
}

/**
 * AGENTS §9 (user decision 2026-09-03, plan R-29): a manual provider package (Picker / K100 H5 /
 * KDNiao) for an account-projected waybill whose nodes predate the order's own first feed node by
 * more than a day belongs to another parcel — reused waybills make K100 answer with a foreign
 * history (the JT order on 2026-09-03 received 14 EMS nodes from 2025-11). Such a package is
 * dropped whole, never cached, and never selected; an older cache is repaired the same way.
 */
export const FOREIGN_PACKAGE_ANCHOR_SLACK_MS = 24 * 60 * 60 * 1000;

function accountAnchorPackage(shipment: Shipment): TimelinePackage | null {
  if (!shipment.identity.accountOrder || shipment.identity.manuallyAdded) return null;
  if (shipment.sourceTimeline) return shipment.sourceTimeline;
  const provider = String(shipment.timeline?.provider || "").trim().toLowerCase();
  return provider === "interface5" || provider === "interface6" || provider === "account"
    ? shipment.timeline
    : null;
}

export function foreignPackageAnchorMs(shipment: Shipment): number | null {
  const anchor = accountAnchorPackage(shipment);
  // Keep the list's observed origin when its next snapshot replaces older nodes.
  const originAt = accountListOriginAtMs(anchor);
  return originAt > 0 ? originAt - FOREIGN_PACKAGE_ANCHOR_SLACK_MS : null;
}

export function isForeignManualPackage(
  shipment: Shipment,
  timeline: TimelinePackage,
): boolean {
  const anchorMs = foreignPackageAnchorMs(shipment);
  if (anchorMs == null) return false;
  const provider = timeline.provider.trim().toLowerCase();
  if (provider === "interface5" || provider === "interface6" || provider === "account") {
    return false;
  }
  // The anchor judges only the Picker / K100 H5 / KDNiao packages (AGENTS §9, R-29). The order's own
  // per-waybill query and its own union page are this order's history, whatever its first feed node
  // says (audit D1, adopted 2026-09-25; Pipi already exempts both).
  const slot = normalizeTimelineSlot(provider);
  if (slot === TIMELINE_SLOT.V5_QUERY || slot === TIMELINE_SLOT.JD_H5) return false;
  return timedTracks(timeline.tracks).some((track) =>
    typeof track.timeMs === "number" && track.timeMs > 0 && track.timeMs < anchorMs
  );
}

export function withoutForeignManualPackages(
  shipment: Shipment,
  values: readonly TimelinePackage[],
): TimelinePackage[] {
  return values.filter((timeline) => !isForeignManualPackage(shipment, timeline));
}

export function isVerifiedKuaidi100Timeline(
  timeline: TimelinePackage,
): boolean {
  const rawProvider = timeline.provider.trim().toLowerCase();
  if (normalizeTimelineSlot(rawProvider) !== TIMELINE_SLOT.K100_H5) return false;
  const expected = resolveCarrierQuery(timeline.courierCode);
  const rawCourierCode = String(timeline.rawCourierCode || "").trim();
  const rawCarrier = rawCourierCode
    ? resolveCarrierKuaidi100Code(rawCourierCode)
    : null;
  const tracks = timedTracks(timeline.tracks);
  if (!tracks.length) return false;
  // The H5 page is requested for this waybill; legacy `web` packages share that owner binding.
  // Only the legacy JSON-query id `kuaidi100_h5` requires a carrier marker on every node.
  const marked = tracks.some((track) =>
    String(track.raw?._pipiKuaidi100Com || "").trim()
  );
  if (!marked) return rawProvider !== "kuaidi100_h5";
  return Boolean(
    expected &&
    (!rawCourierCode || rawCarrier?.standardCode === expected.standardCode) &&
    tracks.length &&
    tracks.every((track) => {
      const marker = String(track.raw?._pipiKuaidi100Com || "").trim();
      const returned = resolveCarrierKuaidi100Code(marker);
      return returned?.standardCode === expected.standardCode &&
        (!rawCourierCode || marker === rawCourierCode);
    }),
  );
}

export function selectedManualTimelines(shipment: Shipment): TimelinePackage[] {
  const values = withoutForeignManualPackages(shipment, manualTimelines(shipment));
  if (shipment.identity.manuallyAdded) {
    return values.filter(timeline => normalizeTimelineSlot(timeline.provider) !== TIMELINE_SLOT.V3_LIST);
  }
  const cainiaoEnhanced = isCainiaoEnhancementActive(shipment);
  const providers = new Set<string>([
    TIMELINE_SLOT.V5_QUERY,
    TIMELINE_SLOT.V4_QUERY,
    TIMELINE_SLOT.V6_QUERY,
    TIMELINE_SLOT.V2_QUERY,
    TIMELINE_SLOT.CN_H5,
    TIMELINE_SLOT.PDD_H5,
    TIMELINE_SLOT.K100_H5,
    TIMELINE_SLOT.JT_H5,
    TIMELINE_SLOT.JD_H5,
    TIMELINE_SLOT.KDNIAO,
    TIMELINE_SLOT.K100_PAID,
    ...(cainiaoEnhanced ? [TIMELINE_SLOT.V3_LIST] : []),
  ]);
  const prunedSamsung = cainiaoEnhanced ? cainiaoSamsungPackage(shipment) : null;
  return values.flatMap((timeline) => {
    const provider = normalizeTimelineSlot(timeline.provider);
    if (!providers.has(provider)) return [];
    if (provider === TIMELINE_SLOT.V3_LIST) {
      return prunedSamsung && normalizeWaybill(timeline.waybill) === normalizeWaybill(prunedSamsung.waybill)
        ? [prunedSamsung]
        : [];
    }
    return provider !== TIMELINE_SLOT.K100_H5 || isVerifiedKuaidi100Timeline(timeline) ? [timeline] : [];
  });
}

/** Only the owner's same-waybill account query can compete with its feed fields. */
export function accountPresentationCandidates(shipment: Shipment): TimelinePackage[] {
  const source = sourceTimeline(shipment);
  if (!source || shipment.identity.manuallyAdded || isShunFengSourceShipment(shipment)) return source ? [source] : [];
  return [source, ...selectedManualTimelines(shipment).filter(timeline =>
    normalizeTimelineSlot(timeline.provider) === TIMELINE_SLOT.V5_QUERY &&
    normalizeWaybill(timeline.waybill) === displayWaybill(shipment)
  )];
}

export function accountPresentationReference(shipment: Shipment): TimelinePackage | null {
  return accountPresentationCandidates(shipment).reduce<TimelinePackage | null>((latest, candidate) =>
    !latest || timelineLatestEventAt(candidate) > timelineLatestEventAt(latest) ? candidate : latest,
  null);
}

/**
 * What a surface may show of one package: the provider's update placeholder (「快递状态已更新」 in any
 * of its forms) is never a timeline node or a headline, from any source (user instruction 2026-09-12,
 * restated 2026-09-26; previously Cainiao sources only). The stored package keeps it.
 */
export function displayedTimelinePresentation(_shipment: Shipment, value: TimelinePackage): TimelinePackage {
  const tracks = value.tracks.filter(track => !isAccountUpdateSummary(track.detail));
  const summaryHeadline = isAccountUpdateSummary(value.latestDetail);
  if (tracks.length === value.tracks.length && !summaryHeadline) return value;
  const latest = headlineTrack(tracks);
  // Keep the raw source clock for change detection; only real nodes belong to the displayed package.
  return { ...value, tracks,
    ...(summaryHeadline ? { latestDetail: latest?.detail || "", latestTimeText: latest?.timeText || "" } : {}),
    ...(tracks.length ? {} : { complete: false }),
  };
}

export function shipmentStageRank(semantic: StatusSemantic): number {
  switch (semantic) {
    case "UNKNOWN": return 0;
    case "ORDERED": return 1;
    case "SHIPPED": return 2;
    case "PICKED": return 3;
    case "TRANSIT": return 4;
    case "DELIVERY": return 5;
    case "WAITING_PICKUP": return 6;
    case "DANGER": return 7;
    case "COMPLETED": return 8;
    case "CANCELLED": return 9;
    default: return 0;
  }
}

export function headlineStageAtLeastStatus(
  nodeSemantic: StatusSemantic,
  rowStatus: StatusSemantic,
): boolean {
  if (!rowStatus || rowStatus === "UNKNOWN") return false;
  if (rowStatus === "COMPLETED") return nodeSemantic === "COMPLETED";
  if (!nodeSemantic || nodeSemantic === "UNKNOWN") return true;
  if (rowStatus === "CANCELLED") return nodeSemantic === "CANCELLED";
  if (nodeSemantic === "CANCELLED") return false;
  return shipmentStageRank(nodeSemantic) >= shipmentStageRank(rowStatus);
}

export function resolveFirstHeadlineTrackStage(
  track: TrackNode,
): StatusSemantic {
  const structured = latestTimelineTrackSemantic([track]);
  if (structured !== "UNKNOWN") return structured;
  const rawDetail = String(track.detail || "").trim();
  if (!rawDetail) return "UNKNOWN";
  if (textConfirmsCompletion(rawDetail)) {
    return "COMPLETED";
  }
  const clean = rawDetail.replace(/[ \t\r\n\f\v]+/g, "");
  if (!clean) return "UNKNOWN";
  if (
    !proseContains("timelineStart", "notStartWords", clean) &&
    proseContains("timelineStart", "pickedWords", clean)
  ) {
    return "PICKED";
  }
  if (proseContains("timelineStart", "orderedWords", clean)) {
    return "ORDERED";
  }
  return "UNKNOWN";
}

export function accountHeadlineReference(shipment: Shipment): TimelinePackage | null {
  if (!hasSourceProvider(shipment, "CaiNiao")) {
    const reference = accountPresentationReference(shipment);
    return reference ? displayedTimelinePresentation(shipment, reference) : null;
  }
  // A generic feed update or bare state-title placeholder may carry a newer summary clock,
  // but real event prose from v5_query takes the headline whenever available.
  const candidates = accountPresentationCandidates(shipment)
    .map(candidate => displayedTimelinePresentation(shipment, candidate))
    .filter(candidate => candidate.latestDetail && !isNonEventDetail(candidate.latestDetail));
  const realCandidates = candidates.filter(
    candidate => !isHeadlinePlaceholder(candidate.latestDetail, candidate.semantic),
  );
  const pool = realCandidates.length ? realCandidates : candidates;
  return pool.reduce<TimelinePackage | null>((latest, candidate) => !latest ||
    (parseProviderTime(candidate.latestTimeText) || 0) > (parseProviderTime(latest.latestTimeText) || 0)
    ? candidate : latest, null);
}

export const PRE_KDNIAO_TIMELINE_PROVIDERS = new Set<string>([
  TIMELINE_SLOT.V5_QUERY,
  TIMELINE_SLOT.V4_QUERY,
  TIMELINE_SLOT.V6_QUERY,
  TIMELINE_SLOT.V2_QUERY,
  TIMELINE_SLOT.CN_H5,
  TIMELINE_SLOT.PDD_H5,
  TIMELINE_SLOT.K100_H5,
  TIMELINE_SLOT.JT_H5,
  TIMELINE_SLOT.JD_H5,
]);

export function isShunFengManualTimeline(timeline: TimelinePackage): boolean {
  const slot = normalizeTimelineSlot(timeline.provider);
  return slot === TIMELINE_SLOT.V6_QUERY || slot === TIMELINE_SLOT.PDD_H5 ||
    isVerifiedKuaidi100Timeline(timeline) || timelineCapability(timeline.provider) === "fallback";
}

export function timelineForCapability(
  values: readonly TimelinePackage[],
  capability: "local" | "route" | "web" | "fallback",
): TimelinePackage | null {
  return selectTimelineAuthority(
    null,
    values.filter((timeline) => timelineCapability(timeline.provider) === capability),
  );
}

const TERMINAL_HISTORY_MIN_TRACKS = 2;

export function timelineHasUsableHistory(value: TimelinePackage): boolean {
  const tracks = timedTracks(value.tracks);
  if (!tracks.length) return false;
  const terminal = value.semantic === "COMPLETED" ||
    value.semantic === "CANCELLED";
  return !terminal || tracks.length >= TERMINAL_HISTORY_MIN_TRACKS;
}

export function supplementTimelineHistory(
  selected: TimelinePackage,
  candidates: readonly TimelinePackage[],
): TimelinePackage {
  const waybill = normalizeWaybill(selected.waybill);
  let tracks = [...selected.tracks];
  for (const candidate of candidates) {
    if (candidate === selected) continue;
    if (
      candidate.provider.trim().toLowerCase() !==
        selected.provider.trim().toLowerCase()
    ) continue;
    if (!waybill || normalizeWaybill(candidate.waybill) !== waybill) continue;
    if (!timedTracks(candidate.tracks).length) continue;
    // Only the selected provider's own cache may restore omitted incremental
    // nodes. Timeline nodes from different providers are never composable.
    tracks = mergeTracks(candidate.tracks, tracks);
  }
  // Same rule as every other merge: a track set that just grew owns the headline it carries.
  return withMergedHeadline({ ...selected, tracks });
}

export function hasSourceProvider(shipment: Shipment | undefined, expected: string): boolean {
  return String(shipment?.identity.sourceProvider || "")
    .trim()
    .toLowerCase() === expected.toLowerCase();
}

export function isShunFengSourceShipment(shipment: Shipment): boolean {
  return hasSourceProvider(shipment, "ShunFeng");
}

export function isJingDongSourceShipment(shipment: Shipment): boolean {
  return hasSourceProvider(shipment, "JingDong");
}

export function withoutFeedRebuildFlag(timeline: TimelinePackage): TimelinePackage {
  if (!timeline.feedRebuildPending) return timeline;
  const copy: TimelinePackage = { ...timeline };
  delete copy.feedRebuildPending;
  return copy;
}

export function mergeAutomaticSourceTimeline(
  current: TimelinePackage | null,
  incoming: TimelinePackage,
): TimelinePackage {
  // v5 list owns a replaceable snapshot; query and H5 histories remain in their own slots.
  const feedCurrent = current ? splitJingDongH5Nodes(current).feed : null;
  const v5List = ["interface5", "account", "v5_list"].includes(incoming.provider.toLowerCase());
  return mergeTimelinePackage(feedCurrent, splitJingDongH5Nodes(incoming).feed, !v5List);
}

export function cainiaoAutomaticNeedsH5Supplement(
  shipment: Shipment,
): boolean {
  if (shipment.identity.manuallyAdded || !hasSourceProvider(shipment, "CaiNiao")) {
    return false;
  }
  const source = sourceTimeline(shipment);
  return Boolean(
    source &&
      source.semantic !== "UNKNOWN" &&
      !containsTimelinePickupTrack(source.tracks),
  );
}

export function activateCainiaoManualFallback(
  shipment: Shipment,
  now = Date.now(),
): Shipment {
  if (!cainiaoAutomaticNeedsH5Supplement(shipment)) return shipment;
  return {
    ...shipment,
    cainiaoH5FallbackActivatedAtMs: Math.max(1, now),
  };
}

export function clearCainiaoManualFallback(shipment: Shipment): Shipment {
  if (shipment.cainiaoH5FallbackActivatedAtMs == null) return shipment;
  return { ...shipment, cainiaoH5FallbackActivatedAtMs: undefined };
}

export function cainiaoManualFallbackActivated(
  shipment: Shipment,
): boolean {
  const activatedAtMs = Number(shipment.cainiaoH5FallbackActivatedAtMs);
  return cainiaoAutomaticNeedsH5Supplement(shipment) &&
    Number.isFinite(activatedAtMs) && activatedAtMs > 0;
}

/** JingDong H5 remains independent of both account list and query history. */
function jingDongH5Package(shipment: Shipment): TimelinePackage | null {
  return manualTimelines(shipment).find((timeline) =>
    normalizeTimelineSlot(timeline.provider) === TIMELINE_SLOT.JD_H5
  ) || null;
}

export function jingDongAutomaticH5TimelineAvailable(
  shipment: Shipment,
): boolean {
  if (
    shipment.identity.manuallyAdded ||
    !shipment.identity.accountOrder ||
    !isJingDongSourceShipment(shipment)
  ) return false;
  const projectedWaybill = normalizedProjectedWaybill(shipment.identity);
  const jdH5 = jingDongH5Package(shipment);
  return Boolean(
    projectedWaybill &&
      jdH5 &&
      jdH5.complete === true &&
      timedTracks(jdH5.tracks).length &&
      normalizeWaybill(jdH5.waybill) === projectedWaybill,
  );
}

export function isJingDongCarrierShipment(shipment: Shipment): boolean {
  if (isJingDongSourceShipment(shipment)) return true;
  const rawCode = String(shipment.identity.rawCourierCode || "").trim();
  const carrier = rawCode
    ? resolveCarrierCpCode(rawCode)
    : resolveCarrierQuery(shipment.identity.courierCode);
  return carrier?.iconKey === "jd";
}

/** A confirmed completed JD shipment cannot be downgraded by an order summary. */
export function isFrozenJingDongShipment(
  shipment: Shipment | undefined,
): boolean {
  return Boolean(
    shipment &&
    hasSourceProvider(shipment, "JingDong") &&
    !unprojectedAccountOrder(shipment) &&
    shipment.timeline.semantic === "COMPLETED",
  );
}

export function forcedCompletedAt(shipment: Shipment): number {
  const value = Number(shipment.forcedCompletedAtMs);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

export function applyForcedCompletion(
  shipment: Shipment,
  timeline: TimelinePackage,
): TimelinePackage {
  const completedAtMs = forcedCompletedAt(shipment);
  if (!completedAtMs) return timeline;
  return {
    ...timeline,
    semantic: "COMPLETED",
    statusEventAtMs: completedAtMs,
    normalizedStatus: undefined,
    successAtMs: Math.max(timeline.successAtMs, completedAtMs),
  };
}

export function displayWaybill(shipment: Shipment): string {
  return normalizeWaybill(
    normalizedProjectedWaybill(shipment.identity) || shipment.timeline.waybill,
  );
}

export function currentPddCloudOrigin(shipment: Shipment, origin: PddCloudOrigin | undefined): PddCloudOrigin | undefined {
  return origin && origin.waybill === normalizeWaybill(displayWaybill(shipment)) &&
    origin.waybillGeneration === (shipment.waybillReuseAtMs ?? 0) ? origin : undefined;
}

export function pddDispatchTime(shipment: Shipment): number {
  if (!shipment.identity.manuallyAdded) return 0;
  return shipment.pddImport?.shippedAtMs || currentPddCloudOrigin(shipment, shipment.pddCloudOrigin)?.shippedAtMs || 0;
}

export function pddDispatchEvent(shipment: Shipment, waybill: string, shippedAtMs: number) {
  if (!shippedAtMs) return;
  const h5 = shipment.manualTimelines?.find(value =>
    normalizeTimelineSlot(value.provider) === TIMELINE_SLOT.PDD_H5 && normalizeWaybill(value.waybill) === waybill);
  return h5?.tracks.find(track => !!track.timeMs && Math.floor(track.timeMs / 1000) === Math.floor(shippedAtMs / 1000));
}

export function hasPddParcelSource(shipment: Shipment): boolean {
  return Boolean(shipment.pddImport || currentPddCloudOrigin(shipment, shipment.pddCloudOrigin));
}

export function unprojectedAccountOrder(shipment: Shipment): boolean {
  return Boolean(
    shipment.identity.accountOrder &&
    !normalizedProjectedWaybill(shipment.identity),
  );
}

/** Order completion is presentation-only until a real carrier waybill is known. */
export function isCompletedUnprojectedAccountOrder(
  shipment: Shipment | undefined,
): boolean {
  return Boolean(
    shipment &&
    unprojectedAccountOrder(shipment) &&
    shipment.statusPresentation?.scope === "ORDER" &&
    shipment.statusPresentation.semantic === "COMPLETED",
  );
}

export function manualTimelineOwnsShipment(shipment: Shipment): boolean {
  return !sourceTimelineOwnsShipment(shipment) && selectedManualTimelines(shipment).some(
    (timeline) => timedTracks(timeline.tracks).length > 0,
  );
}

export function usesManualSourceQuery(shipment: Shipment): boolean {
  return shipment.identity.manuallyAdded ||
    isShunFengSourceShipment(shipment) ||
    (
      hasSourceProvider(shipment, "CaiNiao") &&
      !sourceTimelineOwnsShipment(shipment)
    );
}

/** Ordinary automatic detail supplementation excludes every source-owned route. */
export function supportsOrdinaryAutomaticDetailSupplement(
  shipment: Shipment,
): boolean {
  return Boolean(
    !shipment.identity.manuallyAdded &&
    shipment.identity.bindingSource === SCRIPT_BINDING_SOURCE &&
    !unprojectedAccountOrder(shipment) &&
    !hasSourceProvider(shipment, "CaiNiao") &&
    !isJingDongSourceShipment(shipment) &&
    !isShunFengSourceShipment(shipment) &&
    displayWaybill(shipment).length >= 6,
  );
}

/** The owner stays authoritative while detail may use one fuller provider package. */
export function needsAutomaticManualFallback(shipment: Shipment): boolean {
  if (!supportsOrdinaryAutomaticDetailSupplement(shipment)) return false;
  const source = sourceTimeline(shipment);
  return !source || !containsTimelinePickupTrack(feedOwnTracks(source.tracks));
}

/** Interface 5 owns automatic shipment presentation when it returned a timed timeline. */
export function sourceTimelineOwnsShipment(shipment: Shipment): boolean {
  const source = sourceTimeline(shipment);
  const projectedWaybill = normalizedProjectedWaybill(shipment.identity);
  const sourceWaybill = normalizeWaybill(source?.waybill || "");
  const sourceIsOrderSummary = Boolean(
    shipment.identity.accountOrder &&
      projectedWaybill &&
      sourceWaybill !== projectedWaybill,
  );
  return Boolean(
    !shipment.identity.manuallyAdded &&
    shipment.identity.bindingSource === SCRIPT_BINDING_SOURCE &&
    EXPRESS_POLICY.orders.preferTimedSource &&
    !sourceIsOrderSummary &&
    source?.provider.trim().toLowerCase() === SCRIPT_BINDING_SOURCE &&
    timedTracks(source.tracks).length > 0,
  );
}

/**
 * 用户定 2026-09-04：抓取的判据是**揽收**，只有「已下单」不算。这是 Pipi
 * `ExpressDetailTimelinePolicy.hasPickupEvidence`（orderedCounts=false）在 iOS 的同位实现。
 */
export function jingDongFeedReachedPickup(shipment: Shipment): boolean {
  if (!isJingDongSourceShipment(shipment)) return false;
  const source = sourceTimeline(shipment);
  return Boolean(source && containsTimelinePickupTrack(feedOwnTracks(source.tracks)));
}

/**
 * 京东件签收那一条常是被拦掉的评价文案（或者根本没有节点），feed 虽然早有揽收，显示的历史却停在「派送中」，
 * 签收节点只在京粉页里。已签收（结构化、带完成时间）、已有真实运单号且 feed 已到揽收时，详情下拉放行一次
 * 京粉页（调用方另要求详情判为不完整、触发是详情下拉）；手动链照旧被揽收挡住，同单冷却照旧。Pipi
 * ExpressPoller.signedJdHistoryGap 是用户 2026-09-24 定的，这里与 Lite
 * ExpressDetailActivity.signedJingDongHistoryGap 按三端同口径跟上。
 *
 * 返回这一放行所属的完成时间 T（不满足上面这些条件时为 0）：用户 2026-10-03「这轮就统一」（优化 1），签收后的一次性
 * 放行记在每行一份、按 T 分代的台账里（services/row-ledger.ts）。
 */
export function jingDongSignedGapCompletionAt(shipment: Shipment): number {
  if (shipment.identity.manuallyAdded || !isJingDongSourceShipment(shipment) ||
      !normalizedProjectedWaybill(shipment.identity)) return 0;
  const source = sourceTimeline(shipment);
  const completedAt = source?.statusEventAtMs || 0;
  return source?.structuredStatus && source.semantic === "COMPLETED" && completedAt > 0 &&
      jingDongFeedReachedPickup(shipment)
    ? completedAt
    : 0;
}

/**
 * 上面那次京粉页还没用掉。每次完成只放行一次（2026-09-24）：完成包可能在真正签收几天后才到（自动确认收货），这时详情永远
 * 判不完整，每次下拉都会重开京粉页。完成时间当时或之后抓过的京粉页已经是这一单的最终历史，有它就不再开；用户 2026-10-03
 * 「这轮就统一」（优化 1，口径「拿到回答就算用掉」）：这一代（同一个 T）里京粉页有过回答——没轨迹、只抓到部分包也算——
 * 同样算用掉（台账 jingDongUnionGap）；网络失败、超时、风控、冷却跳过不记。T 变了是新的一代，放行重新算。
 */
export function jingDongSignedHistoryGap(shipment: Shipment): boolean {
  const completedAt = jingDongSignedGapCompletionAt(shipment);
  if (!completedAt) return false;
  if (manualTimelines(shipment).some(timeline =>
    normalizeTimelineSlot(timeline.provider) === TIMELINE_SLOT.JD_H5 && timeline.successAtMs >= completedAt)) return false;
  return !signedReleaseUsed(shipment.identity.id, completedAt, "jingDongUnionGap");
}

/**
 * 首页投影只问「承运商揽收了没有、京粉页上有没有运单号」，跟上面那条问的「feed 历史全不全」不是一回事。
 * 京东列表经常只给最新一条（「您的订单正在派送中」），feed 里没有揽收字样，结构化状态却已经是派送中——
 * 只认文字节点时这类单首页永远投影不出来，只能靠详情页下拉（2026-09-24，与 Lite
 * ExpressHomeOrderProjectionCapture 同口径）。已下单、已发货不算揽收；已签收的单照旧只认文字节点，
 * 免得一次刷新给所有老单都开一遍京粉页。
 *
 * 未投影的订单行存盘时「已揽收」已被压成「已下单」（parcelToShipment），行上读不出结构化的 PICKED；
 * 调用方要把列表这一行压之前的结构化状态（accountParcelStructuredSemantic）传进来，否则 PICKED 永远
 * 不算（2026-09-24）。
 *
 * `includeCompleted`（用户 2026-09-25 同意）：App 在屏幕上时的存盘行投影也给已完成、还没运单号的订单
 * 取一次号——真实运单号出来了就不该再停在「京东购物 + 订单号」，同一个包裹另有一行运单时取号后并成一行。
 * 只有这一处传 true；小组件和同步本身照旧只认揽收。
 */
export function jingDongOrderPastPickup(
  shipment: Shipment,
  listStructuredSemantic: StatusSemantic | null = null,
  includeCompleted = false,
): boolean {
  if (jingDongFeedReachedPickup(shipment)) return true;
  if (!isJingDongSourceShipment(shipment)) return false;
  const source = sourceTimeline(shipment);
  const pastPickup = ["PICKED", "TRANSIT", "DELIVERY", "WAITING_PICKUP", ...(includeCompleted ? ["COMPLETED"] : [])];
  return [source?.structuredStatus ? source.semantic : null, listStructuredSemantic].some(semantic =>
    semantic != null && pastPickup.includes(semantic));
}

/** The feed's own nodes: the H5 capture merges into the same package, and its grafted rows never count as feed evidence. */
function feedOwnTracks(tracks: readonly TrackNode[]): readonly TrackNode[] {
  return tracks.filter((track) =>
    String(track.raw?._pipiStatusSource || "").trim().toLowerCase() !==
      "jingdong_h5"
  );
}

/** An empty presentation may use a whole cached package, without relabelling its tracks. */
export function restoreDisplayableTracks(
  selected: TimelinePackage,
  candidates: readonly TimelinePackage[],
): TimelinePackage {
  if (timedTracks(selected.tracks).length) return selected;
  const richest = candidates
    .filter((candidate) => candidate !== selected)
    .filter((candidate) => timedTracks(candidate.tracks).length > 0)
    .sort(compareTimelinePackageCompleteness)[0];
  if (!richest) return selected;
  return { ...richest, semantic: selected.semantic, structuredStatus: selected.structuredStatus,
    statusEventAtMs: selected.statusEventAtMs, ...statusProjectionFields(selected, richest) };
}

export function isCainiaoV5AutomaticShipment(shipment: Shipment): boolean {
  return !shipment.identity.manuallyAdded &&
    shipment.identity.bindingSource === SCRIPT_BINDING_SOURCE &&
    hasSourceProvider(shipment, "CaiNiao") &&
    !unprojectedAccountOrder(shipment);
}

export function isCainiaoEnhancementActive(shipment: Shipment): boolean {
  if (!isCainiaoV5AutomaticShipment(shipment) || shipment.identity.enhancedMode !== true) return false;
  const observation = shipment.automaticOwnership?.observations.find(value =>
    value.identity.id === shipment.identity.id && value.source === SCRIPT_BINDING_SOURCE &&
    (!shipment.identity.phone || value.identity.phone === shipment.identity.phone));
  return observation?.bindingValid !== false;
}

function pruneReusedSamsungTimeline(shipment: Shipment, raw: TimelinePackage): TimelinePackage | null {
  const timed = timedTracks(raw.tracks);
  if (!timed.length) return null;
  const sortedTimes = [...new Set(timed.map(track => track.timeMs!).filter(t => t > 0))].sort((a, b) => a - b);
  let cut = samsungReuseCut(sortedTimes, at =>
    latestTimelineTrackSemantic(timed.filter(track => track.timeMs === at)));
  const waybill = displayWaybill(shipment);
  const originCandidates = [
    sourceTimeline(shipment),
    ...manualTimelines(shipment).filter(timeline =>
      normalizeTimelineSlot(timeline.provider) !== TIMELINE_SLOT.V3_LIST &&
      normalizeWaybill(timeline.waybill) === waybill),
  ].map(timeline => accountListOriginAtMs(timeline)).filter(at => at > 0);
  if (originCandidates.length) {
    cut = Math.max(cut, Math.min(...originCandidates) - WAYBILL_REUSE_MIN_GAP_MS);
  }
  if (Number(shipment.waybillReuseAtMs) > 0) {
    const reuseAnchor = shipmentReuseAnchorAtMs(shipment);
    if (reuseAnchor > 0) {
      const floor = reuseAnchor - WAYBILL_REUSE_MIN_GAP_MS;
      const newestAt = sortedTimes[sortedTimes.length - 1] || 0;
      if (newestAt > 0 && newestAt <= floor) return null;
      for (let index = 1; index < sortedTimes.length; index += 1) {
        if (sortedTimes[index - 1] <= floor &&
            sortedTimes[index] - sortedTimes[index - 1] >= WAYBILL_REUSE_MIN_GAP_MS) {
          cut = Math.max(cut, sortedTimes[index]);
        }
      }
    }
  }
  const tracks = cut > 0
    ? raw.tracks.filter(track => !(typeof track.timeMs === "number" && track.timeMs > 0 && track.timeMs < cut))
    : raw.tracks;
  if (!timedTracks(tracks).length) return null;
  if (cut <= 0 && raw.complete === false && normalizeTimelineSlot(raw.provider) === TIMELINE_SLOT.V3_LIST) {
    return raw;
  }
  const head = headlineTrack(tracks) || tracks[0];
  const statusStale = Boolean(cut > 0 && raw.statusEventAtMs && raw.statusEventAtMs < cut);
  return {
    ...raw,
    provider: TIMELINE_SLOT.V3_LIST,
    complete: false,
    tracks,
    latestTimeText: head?.timeText || "",
    latestDetail: head?.detail || "",
    ...(statusStale ? {
      semantic: "UNKNOWN" as const,
      structuredStatus: false,
      statusEventAtMs: null,
      normalizedStatus: undefined,
    } : {}),
  };
}

export function cainiaoSamsungPackage(shipment: Shipment): TimelinePackage | null {
  if (!isCainiaoEnhancementActive(shipment)) return null;
  const waybill = displayWaybill(shipment);
  if (!waybill) return null;
  const raw = manualTimelines(shipment).find(timeline =>
    normalizeTimelineSlot(timeline.provider) === TIMELINE_SLOT.V3_LIST &&
    normalizeWaybill(timeline.waybill) === waybill) || null;
  return raw ? pruneReusedSamsungTimeline(shipment, raw) : null;
}

export function storedTimelineWithoutInactiveSamsungTerminal(shipment: Shipment): TimelinePackage {
  const stored = shipment.timeline;
  if (!isCainiaoV5AutomaticShipment(shipment) || isCainiaoEnhancementActive(shipment) || forcedCompletedAt(shipment)) {
    return stored;
  }
  if (stored.semantic !== "COMPLETED" && stored.semantic !== "CANCELLED") return stored;
  const nonSamsungHasTerminal = [
    sourceTimeline(shipment),
    ...manualTimelines(shipment).filter(timeline => normalizeTimelineSlot(timeline.provider) !== TIMELINE_SLOT.V3_LIST),
  ].some(pkg => pkg != null && pkg.semantic === stored.semantic);
  if (nonSamsungHasTerminal) return stored;
  return { ...stored, semantic: "UNKNOWN", structuredStatus: false, statusEventAtMs: null, normalizedStatus: undefined };
}

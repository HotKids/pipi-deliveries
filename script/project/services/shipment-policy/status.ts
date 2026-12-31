import { timelineNormalizedStatus, statusPriority, statusProjectionFields } from "../worker-status";
import { isValidNonFutureStatusClock, preservesTerminalStatus } from "../terminal-clock-policy";
import { normalizeTimelineSlot, TIMELINE_SLOT } from "../timeline-slot";
import type { Shipment, StatusSemantic, TimelinePackage } from "../../models";
import {
  compareTimelineProviderOrder,
  isNonEventDetail,
  mergeTimelineAuthorities,
  normalizedProjectedWaybill,
  normalizeWaybill,
  parseProviderTime,
  terminalEvidenceAtMs,
  timelineLatestEventAt,
  jingDongAnchorEvidence,
  jingDongSignedAnchorAtMs,
  withoutJingDongOrderCompletion,
  latestEventEvidence,
} from "../status";
import {
  sourceTimeline,
  selectedManualTimelines,
  accountPresentationCandidates,
  accountPresentationReference,
  displayedTimelinePresentation,
  accountHeadlineReference,
  isShunFengManualTimeline,
  isShunFengSourceShipment,
  isJingDongSourceShipment,
  isFrozenJingDongShipment,
  applyForcedCompletion,
  displayWaybill,
  unprojectedAccountOrder,
  storedTimelineWithoutInactiveSamsungTerminal,
} from "./timelines";
import {
  isTerminalSemantic,
  STATUS_SEMANTICS,
  projectedJdOrderAccount,
  type DetailTimelineQuality,
  detailTimelineQuality,
  compareDetailTimelineQuality,
  detailTimelineComplete,
  eligibleDetailManuals,
  queryProgress,
  retainedDeliveryPacket,
  stationDelivery,
  detailManualRejectionReason,
} from "./quality";

export type ShipmentSelectionEvidence = {
  historyProvider: string;
  headlineProvider: string;
  statusProvider: string;
  selectionReason: string;
};

export { stationDelivery } from "./quality";

/** A station dispatch and a disputed signing can describe the same scan. */
export function resolveStationDelivery(
  shipment: Shipment, selected: TimelinePackage, evidence?: ShipmentSelectionEvidence,
  statusProvider = selected.provider,
): TimelinePackage {
  if (shipment.forcedCompletedAtMs || !selected.structuredStatus ||
      !isValidNonFutureStatusClock(selected.statusEventAtMs) || unprojectedAccountOrder(shipment)) return selected;
  const station = stationDelivery(selected);
  if (!station && selected.semantic !== "COMPLETED" && selected.semantic !== "WAITING_PICKUP" &&
      !(selected.semantic === "TRANSIT" && !statusPriority(selected))) return selected;
  if (!station && !shipment.manualTimelines?.some(stationDelivery) &&
      !(shipment.sourceTimeline && stationDelivery(shipment.sourceTimeline)) &&
      !shipment.attachedCarrierStatus?.normalizedStatus) return selected;
  const waybill = displayWaybill(shipment);
  if (!waybill || normalizeWaybill(selected.waybill) !== waybill ||
      timelineNormalizedStatus(selected)?.scope === "ORDER") return selected;
  const source = sourceTimeline(shipment);
  const candidates = [...(source ? [source] : []), ...selectedManualTimelines(shipment)];
  const carrier = shipment.attachedCarrierStatus;
  if (carrier && shipment.identity.accountOrder && !shipment.identity.manuallyAdded &&
      normalizedProjectedWaybill(shipment.identity) === waybill) {
    candidates.push({ ...selected, provider: "attached_carrier", semantic: carrier.semantic,
      statusEventAtMs: carrier.statusEventAtMs, normalizedStatus: carrier.normalizedStatus });
  }
  const eligible = candidates.filter(pkg => normalizeWaybill(pkg.waybill) === waybill &&
    pkg.structuredStatus && isValidNonFutureStatusClock(pkg.statusEventAtMs) &&
    timelineNormalizedStatus(pkg)?.scope !== "ORDER");
  const provider = normalizeTimelineSlot(evidence?.statusProvider === "retained_terminal"
    ? shipment.timeline.provider : evidence?.statusProvider || statusProvider);
  const usable = (pkg: TimelinePackage) => pkg.provider !== "attached_carrier" && queryProgress(shipment, pkg) &&
    (pkg === source || !detailManualRejectionReason(shipment, pkg));
  const latest = eligible.sort((a, b) => b.statusEventAtMs! - a.statusEventAtMs! || compareTimelineProviderOrder(a, b));
  const dispatch = station ? selected : latest.find(pkg =>
    normalizeTimelineSlot(pkg.provider) !== provider && stationDelivery(pkg) &&
    (selected.semantic === "WAITING_PICKUP"
      ? pkg.statusEventAtMs! >= selected.statusEventAtMs! && usable(pkg)
      : pkg.statusEventAtMs === selected.statusEventAtMs));
  if (!dispatch) return selected;
  // Only the same pickup scan can be corrected; subsequent collection and signing still advance.
  const signing = latest.find(pkg => pkg.semantic === "COMPLETED" && pkg.statusEventAtMs! > dispatch.statusEventAtMs! &&
    !eligible.some(other => stationDelivery(other) && other.statusEventAtMs === pkg.statusEventAtMs &&
      normalizeTimelineSlot(other.provider) !== normalizeTimelineSlot(pkg.provider)));
  const donor = signing || latest.find(pkg => pkg.semantic === "WAITING_PICKUP" &&
    pkg.statusEventAtMs! > dispatch.statusEventAtMs! && usable(pkg)) || dispatch;
  if (donor === selected) return selected;
  if (evidence) evidence.statusProvider = donor.provider;
  if (usable(donor)) {
    if (evidence) {
      evidence.historyProvider = donor.provider;
      evidence.headlineProvider = donor.provider;
      evidence.selectionReason = donor === dispatch ? "station_correction" : "newer_event";
    }
    return donor;
  }
  return { ...selected, semantic: donor.semantic, statusEventAtMs: donor.statusEventAtMs,
    ...statusProjectionFields(donor, selected) };
}

/** A retained signing keeps its original provider even after the history switches. */
export function mergeTerminalSelection(
  shipment: Shipment, previous: TimelinePackage | null, selected: TimelinePackage, frozen: boolean,
): TimelinePackage {
  const retained = retainedDeliveryPacket(shipment, previous, selected) ??
    preservesTerminalStatus(previous, selected, frozen, frozen);
  return resolveStationDelivery(shipment, retained, undefined, retained === selected ? selected.provider : previous?.provider);
}

/** A disputed signing cannot lock its provider's completion clock against a later confirmation. */
export function beforeSigningMerge(
  shipment: Shipment | undefined, previous: TimelinePackage | null, incoming: TimelinePackage,
): TimelinePackage | null {
  if (!shipment || previous?.semantic !== "COMPLETED" || incoming.semantic !== "COMPLETED" ||
      normalizeTimelineSlot(incoming.provider) !== normalizeTimelineSlot(previous.provider) ||
      !incoming.structuredStatus || timelineNormalizedStatus(incoming)?.scope === "ORDER" ||
      !isValidNonFutureStatusClock(incoming.statusEventAtMs) || incoming.statusEventAtMs! <= (previous.statusEventAtMs || 0) ||
      normalizeWaybill(previous.waybill) !== normalizeWaybill(incoming.waybill) ||
      resolveStationDelivery(shipment, previous) === previous) return previous;
  return { ...previous, semantic: "UNKNOWN", statusEventAtMs: null, structuredStatus: false, normalizedStatus: undefined };
}

export function mergeManualStatus(
  shipment: Shipment, packages: TimelinePackage[], incoming: TimelinePackage,
): TimelinePackage[] {
  const current = incoming.semantic === "COMPLETED"
    ? packages.map(pkg => beforeSigningMerge(shipment, pkg, incoming)!) : packages;
  return mergeTimelineAuthorities(current, incoming);
}

/**
 * Owner 2026-12-09 (「我们只能从 status 跟 statusdesc 获取状态」, then 「A」, 尾号 5716): on a manual row, a 已签收 kept
 * from before does not hold against the selected structured status when that status is at the same time or later.
 * A 已签收 the selected status itself gives, and every other status, is left as it is.
 */
export function manualStructuredStatusOverRetainedSigning(
  shipment: Shipment,
  resolved: TimelinePackage,
  presented: TimelinePackage,
): TimelinePackage {
  if (!shipment.identity.manuallyAdded || shipment.forcedCompletedAtMs || presented.semantic !== "COMPLETED" ||
      resolved.semantic === "COMPLETED" || resolved.semantic === "UNKNOWN" || resolved.structuredStatus !== true) {
    return presented;
  }
  const resolvedAt = Number(resolved.statusEventAtMs) || 0;
  return resolvedAt > 0 && resolvedAt >= (Number(presented.statusEventAtMs) || 0) ? resolved : presented;
}

/**
 * 订单先占号时的签收（用户 2026-09-26 采纳 A）：订单先取到运单号、同一运单自己的承运商记录后来才出现并被挂靠时，
 * 可见订单行的状态与表头采用挂靠承运商记录报出的更新的结构化状态，做法与「同票 v5_query 比 feed 新就由列表采用」
 * 相同（structuredStatusOverride / accountHeadlineReference）。轨迹各存各的：这里只换状态和表头两件事。
 * 反方向不成立：挂靠的订单从不把状态借给运单行（落库时只给先占号的投影订单带上这份状态）。
 */
export function withAttachedCarrierStatus(
  shipment: Shipment,
  selected: TimelinePackage,
  selectionEvidence?: ShipmentSelectionEvidence,
): TimelinePackage {
  const carrier = shipment.attachedCarrierStatus;
  if (!carrier || shipment.identity.manuallyAdded || !shipment.identity.accountOrder ||
      !normalizedProjectedWaybill(shipment.identity)) return selected;
  const eventAt = Number(carrier.statusEventAtMs);
  if (!STATUS_SEMANTICS.has(carrier.semantic) || carrier.semantic === "UNKNOWN" ||
      !Number.isFinite(eventAt) || eventAt <= 0) return selected;
  const ownAt = Number(selected.statusEventAtMs) || 0;
  const donor: TimelinePackage = { ...selected, semantic: carrier.semantic, structuredStatus: true,
    statusEventAtMs: eventAt, normalizedStatus: carrier.normalizedStatus };
  // Lite and iOS combined (user 2026-09-26, 跨端对齐裁决 #9): a newer carrier event takes the status; with
  // the same status a higher source priority also takes it, a lower one never does; a signed or
  // cancelled row never falls back to a non-terminal status. Priority is the Worker's own
  // (normalizedStatus.priority), the one Lite reads through WorkerStatusProjection.priority.
  if (selected.semantic !== "UNKNOWN") {
    const sameSemantic = carrier.semantic === selected.semantic;
    const ownPriority = statusPriority(selected);
    const carrierPriority = statusPriority(donor);
    const takes = (!sameSemantic || carrierPriority >= ownPriority) &&
      (eventAt > ownAt || (sameSemantic && carrierPriority > ownPriority)) &&
      !(isTerminalSemantic(selected.semantic) && !isTerminalSemantic(carrier.semantic));
    if (!takes) return selected;
  }
  // The headline follows the newest node: an older carrier headline does not replace a newer one.
  const takesHeadline = Boolean(carrier.latestDetail && !isNonEventDetail(carrier.latestDetail)) &&
    (parseProviderTime(carrier.latestTimeText) || 0) >= (parseProviderTime(selected.latestTimeText) || 0);
  if (selectionEvidence) {
    selectionEvidence.statusProvider = "attached_carrier";
    if (takesHeadline) selectionEvidence.headlineProvider = "attached_carrier";
  }
  return {
    ...selected,
    semantic: carrier.semantic,
    structuredStatus: true,
    statusEventAtMs: eventAt,
    ...statusProjectionFields(donor, selected),
    ...(takesHeadline ? { latestDetail: carrier.latestDetail, latestTimeText: carrier.latestTimeText } : {}),
  };
}

/**
 * 用户 2026-10-02「对齐 Lite」（3611）：feed 只有「快递状态已更新」占位时，列表退到非账号包（菜鸟页等）；
 * 账号头条（v5_query）比这个包自己的头条旧时不换，与 Lite restoreAccountActivity「query 更新才接管」同口径。
 * feed 自己有能显示的头条（哪怕不带时间）、或列表包是 feed / v5_query 时，照旧由账号头条定。
 */
function fallbackHeadlineNewerThanAccount(
  shipment: Shipment, selected: TimelinePackage, reference: TimelinePackage,
): boolean {
  const source = sourceTimeline(shipment);
  const feedHeadline = source ? displayedTimelinePresentation(shipment, source).latestDetail : "";
  if (feedHeadline && !isNonEventDetail(feedHeadline)) return false;
  const slot = normalizeTimelineSlot(selected.provider);
  if (slot === TIMELINE_SLOT.V5_QUERY ||
      slot === normalizeTimelineSlot(source?.provider || "")) return false;
  if (!selected.latestDetail || isNonEventDetail(selected.latestDetail)) return false;
  return (parseProviderTime(selected.latestTimeText) || 0) > (parseProviderTime(reference.latestTimeText) || 0);
}

/** Account query takeover is independent of H5/manual history selection. */
export function structuredStatusOverride(
  shipment: Shipment,
  selected: TimelinePackage,
  selectionEvidence?: ShipmentSelectionEvidence,
): TimelinePackage {
  const evidence = selectionEvidence || { historyProvider: selected.provider, headlineProvider: selected.provider,
    statusProvider: selected.provider, selectionReason: "source_policy" };
  const resolved = resolveStructuredStatus(shipment, selected, evidence);
  const accepted = shipment.timeline;
  const acceptedAt = Number(accepted.statusEventAtMs) || 0;
  const incomingAt = resolved.statusEventAtMs || 0;
  const undatedSigning = acceptedAt === 0 && incomingAt === 0 &&
    accepted.semantic === "TRANSIT" && resolved.semantic === "COMPLETED";
  if (isShunFengSourceShipment(shipment) && accepted.structuredStatus === true && accepted.semantic !== "UNKNOWN" &&
      acceptedAt >= 0 && acceptedAt <= Date.now() &&
      (incomingAt > Date.now() || incomingAt < acceptedAt || incomingAt === acceptedAt && !undatedSigning && resolved.semantic !== accepted.semantic &&
      isShunFengManualTimeline({ ...resolved, provider: evidence.statusProvider }))) {
    if (selectionEvidence) selectionEvidence.statusProvider = accepted.provider;
    return { ...resolved, semantic: accepted.semantic, structuredStatus: true,
      statusEventAtMs: acceptedAt, ...statusProjectionFields(accepted, resolved) };
  }
  return resolved;
}

/** A resolved JD order summary cannot displace a qualified carrier response (owner, 2026-11-05). */
function projectedJdKuaidi100Status(shipment: Shipment, account: TimelinePackage | null): TimelinePackage | null {
  if (!projectedJdOrderAccount(shipment, account)) return null;
  return eligibleDetailManuals(shipment).filter(candidate => {
    const projection = timelineNormalizedStatus(candidate);
    const at = Number(candidate.statusEventAtMs) || 0;
    return normalizeTimelineSlot(candidate.provider) === TIMELINE_SLOT.K100_H5 &&
      normalizeWaybill(candidate.waybill) === displayWaybill(shipment) &&
      candidate.complete === true && candidate.structuredStatus === true && projection?.structured === true &&
      projection.scope === "SHIPMENT" && candidate.semantic !== "UNKNOWN" && at > 0 && at <= Date.now() &&
      detailTimelineComplete(candidate, account, candidate.semantic,
        terminalEvidenceAtMs({ ...shipment, timeline: candidate }));
  }).sort((left, right) => (right.statusEventAtMs || 0) - (left.statusEventAtMs || 0))[0] || null;
}

function resolveStructuredStatus(
  shipment: Shipment,
  selected: TimelinePackage,
  selectionEvidence?: ShipmentSelectionEvidence,
): TimelinePackage {
  if (!shipment.identity.manuallyAdded && !isShunFengSourceShipment(shipment)) {
    const candidates = accountPresentationCandidates(shipment);
    // A JD order query can advance the status without supplying a replacement history.
    if (unprojectedAccountOrder(shipment) &&
        normalizeTimelineSlot(selected.provider) !== TIMELINE_SLOT.V5_QUERY &&
        !(isJingDongSourceShipment(shipment) && candidates.some(candidate =>
          normalizeTimelineSlot(candidate.provider) === TIMELINE_SLOT.V5_QUERY &&
          candidate.structuredStatus && candidate.semantic !== "UNKNOWN" &&
          isValidNonFutureStatusClock(candidate.statusEventAtMs)))) return selected;
    const source = sourceTimeline(shipment);
    const reference = accountHeadlineReference(shipment);
    // Other providers only fill absent account fields; they do not inherit v5 query authority.
    if (reference?.latestDetail && !isNonEventDetail(reference.latestDetail) &&
        !fallbackHeadlineNewerThanAccount(shipment, selected, reference)) {
      selected = { ...selected, latestDetail: reference.latestDetail, latestTimeText: reference.latestTimeText };
      if (selectionEvidence) selectionEvidence.headlineProvider = reference.provider;
    }
    let authority = source;
    for (const candidate of candidates) {
      if (candidate.structuredStatus !== true || candidate.semantic === "UNKNOWN" ||
          !(candidate.statusEventAtMs! > 0)) continue;
      const priorityDifference = authority?.semantic === candidate.semantic
        ? statusPriority(candidate) - statusPriority(authority) : 0;
      if (!authority || authority.semantic === "UNKNOWN" || priorityDifference > 0 ||
          (priorityDifference === 0 && candidate.statusEventAtMs! > (authority.statusEventAtMs || 0))) authority = candidate;
    }
    const carrier = projectedJdKuaidi100Status(shipment, authority);
    if (carrier) {
      if (selectionEvidence) {
        selectionEvidence.statusProvider = carrier.provider;
        selectionEvidence.headlineProvider = carrier.provider;
      }
      return { ...selected, semantic: carrier.semantic, structuredStatus: true,
        statusEventAtMs: carrier.statusEventAtMs, ...statusProjectionFields(carrier, selected),
        latestDetail: carrier.latestDetail, latestTimeText: carrier.latestTimeText };
    }
    if (authority?.semantic !== "UNKNOWN" && authority) {
      if (selectionEvidence) selectionEvidence.statusProvider = authority.provider;
      return { ...selected, semantic: authority.semantic, structuredStatus: authority.structuredStatus,
        statusEventAtMs: authority.statusEventAtMs, ...statusProjectionFields(authority, selected) };
    }
    if (normalizeTimelineSlot(selected.provider) === TIMELINE_SLOT.V5_QUERY) {
      selected = { ...selected, semantic: "UNKNOWN", structuredStatus: false, statusEventAtMs: null, normalizedStatus: undefined };
      if (selectionEvidence) selectionEvidence.statusProvider = "none";
    }
  }
  // Legacy automatic packages may lack the provenance flag; missing-status fallback
  // does not authorize replacing a status they already own.
  const preserveAutomaticStatus = !shipment.identity.manuallyAdded && selected.semantic !== "UNKNOWN";
  if (preserveAutomaticStatus && !isShunFengSourceShipment(shipment)) return selected;
  const evidenceOf = (timeline: TimelinePackage) => {
    const slot = normalizeTimelineSlot(timeline.provider);
    if (slot === TIMELINE_SLOT.JD_H5 || slot === TIMELINE_SLOT.V3_LIST) {
      return { semantic: "UNKNOWN" as const, eventAtMs: null };
    }
    const projection = timelineNormalizedStatus(timeline);
    if (projection) return { semantic: projection.structured ? projection.semantic : "UNKNOWN" as const,
      eventAtMs: projection.eventAtMs || null };
    return timeline.structuredStatus && timeline.semantic !== "UNKNOWN"
      ? { semantic: timeline.semantic, eventAtMs: timeline.statusEventAtMs }
      : latestEventEvidence(timeline.tracks.map((track) => ({ ...track, detail: "" })));
  };
  const selectedEvidence = evidenceOf(selected);
  const source = sourceTimeline(shipment);
  const packages = [source, ...selectedManualTimelines(shipment)]
    .filter((timeline): timeline is TimelinePackage => timeline != null &&
      normalizeWaybill(timeline.waybill) === displayWaybill(shipment));
  const donors = packages.flatMap(timeline => {
    const evidence = evidenceOf(timeline);
    return evidence.semantic === "UNKNOWN" ? [] : [{ timeline, ...evidence,
      normalizedStatus: timelineNormalizedStatus(timeline) }];
  });
  const coarseSource = isShunFengSourceShipment(shipment);
  // Missing-status history cannot change the quality reference of status-bearing donors.
  const reference = coarseSource && donors.length
    ? donors.map(donor => donor.timeline).reduce((latest, candidate) =>
      timelineLatestEventAt(candidate) > timelineLatestEventAt(latest) ? candidate : latest)
    : accountPresentationReference(shipment);
  type Donor = typeof donors[number];
  const qualities = new Map<Donor, DetailTimelineQuality>();
  const quality = (donor: Donor): DetailTimelineQuality => {
    const existing = qualities.get(donor);
    if (existing) return existing;
    const presented = { ...donor.timeline, semantic: donor.semantic,
      statusEventAtMs: donor.eventAtMs, structuredStatus: true };
    const value = detailTimelineQuality(donor.timeline,
      detailTimelineComplete(donor.timeline, reference, donor.semantic,
        terminalEvidenceAtMs({ ...shipment, timeline: presented })), source, coarseSource);
    qualities.set(donor, value);
    return value;
  };
  const compareDonors = (left: Donor, right: Donor): number =>
    (right.eventAtMs || 0) - (left.eventAtMs || 0) ||
    compareDetailTimelineQuality(quality(left), quality(right));
  if (selectedEvidence.semantic !== "UNKNOWN") {
    const preferred = donors.filter(donor =>
      donor.timeline.semantic === selectedEvidence.semantic && donor.timeline.structuredStatus &&
      (donor.eventAtMs || 0) >= (selectedEvidence.eventAtMs || 0) &&
      statusPriority(donor.timeline) > statusPriority(selected))
      .sort((left, right) => statusPriority(right.timeline) - statusPriority(left.timeline) ||
        compareDonors(left, right))[0]?.timeline;
    if (preferred) {
      if (selectionEvidence) selectionEvidence.statusProvider = preferred.provider;
      return { ...selected, semantic: preferred.semantic, structuredStatus: true,
        statusEventAtMs: preferred.statusEventAtMs, ...statusProjectionFields(preferred, selected) };
    }
  }
  // D-23（用户 2026-10-02「修」）：顺丰来源件选中的 Picker / K100 手动包只有文案推出的状态（structuredStatus 不为真）时不保留
  // 它，按 AGENTS §9「状态看结构化，不看文案」（2026-09-05）改用同一运单各包里事件时间最新的结构化状态（下面的 donors），
  // 一个都没有才回到文案——与 Pipi applyStructuredStatus、Lite selectStructuredStatus 同口径。这一行自己的来源包（legacy
  // 自动包可能缺来源标记）与带结构化状态的包照旧保留自己的状态。
  const keepsOwnStatus = preserveAutomaticStatus && (selected.structuredStatus === true ||
    normalizeTimelineSlot(selected.provider) === normalizeTimelineSlot(source?.provider || ""));
  if (keepsOwnStatus) return selected;
  if (selectedEvidence.semantic !== "UNKNOWN") {
    if (selectionEvidence) selectionEvidence.statusProvider = selected.provider;
    return selected.semantic !== "UNKNOWN" ? selected : {
      ...selected, semantic: selectedEvidence.semantic,
      statusEventAtMs: selectedEvidence.eventAtMs, structuredStatus: true, normalizedStatus: undefined,
    };
  }
  // Pairwise subtype priority versus cross-semantic time can form a comparison cycle.
  // Choose one representative per semantic before comparing their event clocks.
  const representatives = new Map<StatusSemantic, Donor>();
  for (const donor of donors) {
    const current = representatives.get(donor.semantic);
    const priorityDifference = (donor.normalizedStatus?.priority || 0) -
      (current?.normalizedStatus?.priority || 0);
    if (!current || priorityDifference > 0 ||
        (priorityDifference === 0 && compareDonors(donor, current) < 0)) {
      representatives.set(donor.semantic, donor);
    }
  }
  const best = [...representatives.values()].sort(compareDonors)[0];
  if (!best) return selected;
  // 终态不退回（表格「若选中的包会丢掉终态，保留」）。
  if (
    (selected.semantic === "COMPLETED" || selected.semantic === "CANCELLED") &&
    best.semantic !== selected.semantic
  ) return selected;
  if (selectionEvidence) selectionEvidence.statusProvider = best.timeline.provider;
  return {
    ...selected,
    semantic: best.semantic,
    statusEventAtMs: best.eventAtMs,
    normalizedStatus: best.normalizedStatus,
    structuredStatus: true,
  };
}

export function withSelectedDetailStatus(shipment: Shipment, selected: TimelinePackage): TimelinePackage {
  const storedBaseline = storedTimelineWithoutInactiveSamsungTerminal(shipment);
  return applyForcedCompletion(
    shipment,
    preservesTerminalStatus(
      withoutJingDongOrderCompletion(storedBaseline, shipment.identity,
        false, jingDongSignedAnchorAtMs(shipment), jingDongAnchorEvidence(shipment)),
      structuredStatusOverride(shipment, selected),
      storedBaseline.structuredStatus === true,
      isFrozenJingDongShipment(shipment),
    ),
  );
}

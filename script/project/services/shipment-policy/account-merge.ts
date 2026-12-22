import { preservesTerminalStatus } from "../terminal-clock-policy";
import { normalizeTimelineSlot, TIMELINE_SLOT } from "../timeline-slot";
import type { Shipment, TimelinePackage } from "../../models";
import {
  withAccountListOrigin,
  mergeTimelineAuthorities,
  mergeTimelinePackage,
  normalizedProjectedWaybill,
  normalizeWaybill,
  splitJingDongH5Nodes,
  timedTracks,
  timelineCapability,
  timelineLatestTrackAt,
  jingDongAnchorEvidence,
  jingDongSignedAnchorAtMs,
  withoutJingDongOrderCompletion,
} from "../status";
import { SCRIPT_BINDING_SOURCE } from "../script-source";
import { projectedCarrierPresentation } from "../carrier-presentation";
import { resolveCarrierQuery, normalizeCarrierCode } from "../carrier-query";
import {
  sourceTimeline,
  manualTimelines,
  isForeignManualPackage,
  withoutForeignManualPackages,
  isShunFengSourceShipment,
  isJingDongSourceShipment,
  withoutFeedRebuildFlag,
  mergeAutomaticSourceTimeline,
  isFrozenJingDongShipment,
  displayWaybill,
  needsAutomaticManualFallback,
  isCainiaoV5AutomaticShipment,
  storedTimelineWithoutInactiveSamsungTerminal,
} from "./timelines";
import { selectShipmentTimeline } from "./selection";
import { beforeSigningMerge, mergeManualStatus, resolveStationDelivery } from "./status";
import { automaticSourceOf } from "./ownership";

export function sameCanonicalWaybill(
  left: Shipment,
  right: Shipment,
): boolean {
  return sameDisplayedWaybill(left, right) &&
    left.identity.bindingSource === right.identity.bindingSource;
}

function sameDisplayedWaybill(
  left: Shipment,
  right: Shipment,
): boolean {
  const leftWaybill = displayWaybill(left);
  const rightWaybill = displayWaybill(right);
  return Boolean(
    leftWaybill &&
    rightWaybill &&
    leftWaybill === rightWaybill,
  );
}

/**
 * An already projected owner keeps its carrier unless the incoming observation names a different,
 * resolvable carrier for the same projected waybill (feed text or H5 evidence); the order-stage
 * label is never such evidence.
 */
function repairedProjectedCarrier(
  current: Shipment["identity"],
  incoming: Shipment["identity"],
): { courierCode: string; companyName: string } {
  const incomingCode = normalizeCarrierCode(incoming.courierCode || "");
  const currentCode = normalizeCarrierCode(current.courierCode || "");
  if (
    incomingCode &&
    incomingCode !== currentCode &&
    normalizedProjectedWaybill(incoming) === normalizedProjectedWaybill(current) &&
    resolveCarrierQuery(incomingCode)
  ) {
    return {
      courierCode: incomingCode,
      companyName: incoming.companyName || current.companyName,
    };
  }
  return { courierCode: current.courierCode, companyName: current.companyName };
}

/**
 * Detail responses belong to v5_query and must not rewrite the raw list snapshot.
 * JingDong may subsequently extend this query with matching list increments
 * (user decision, 2026-09-13); H5 and other providers remain independent.
 * The list placeholder carries accepted identity without copying query nodes.
 */
export function asAccountDetailObservation(
  current: Shipment,
  incoming: Shipment,
): Shipment {
  const detail = incoming.sourceTimeline || incoming.timeline;
  const feed = sourceTimeline(current);
  // 没有 feed 槽时不要凭空造一个空包盖掉这一行：签收后详情只回摘要的那一轮，占位包会把已经
  // 存下来的节点整份抹掉，界面变成「已签收 · 暂无物流动态」，而且没有签收时间就连 14 天保留期
  // 都不会到期（用户 2026-09-07 报，下拉刷新才重新拉回来）。存着的节点优先当占位。
  const stored = current.timeline;
  const placeholder: TimelinePackage = feed
    ? { ...feed, waybill: detail.waybill || feed.waybill }
    : timedTracks(stored.tracks).length
      ? { ...stored, waybill: detail.waybill || stored.waybill }
      : { ...detail, tracks: [] };
  const queryPackage: TimelinePackage = { ...detail, provider: TIMELINE_SLOT.V5_QUERY };
  const manuals = timedTracks(detail.tracks).length || (detail.structuredStatus && detail.semantic !== "UNKNOWN")
    ? mergeTimelineAuthorities(incoming.manualTimelines || [], queryPackage)
    : incoming.manualTimelines || [];
  return {
    ...incoming,
    // Query evidence has its own slot; the durable request tuple belongs to the list row.
    accountRecord: current.accountRecord ?? incoming.accountRecord,
    identity: {
      ...incoming.identity,
      sender: current.identity.sender ?? incoming.identity.sender,
      ...(current.identity.enhancedMode ? { enhancedMode: true as const } : {}),
    },
    timeline: placeholder,
    sourceTimeline: placeholder,
    manualTimelines: manuals,
  };
}

export function isHistoricalAccountDuplicate(
  candidate: Shipment,
  accountOwner: Shipment,
): boolean {
  return Boolean(
    !candidate.identity.manuallyAdded &&
    candidate.identity.bindingSource == null &&
    !accountOwner.identity.manuallyAdded &&
    accountOwner.identity.bindingSource === SCRIPT_BINDING_SOURCE &&
    sameDisplayedWaybill(candidate, accountOwner),
  );
}

/**
 * 归属方案 T1（用户 2026-09-25 采纳）：同一来源的两条上游记录（订单号的行与运单号的行、两张订单）各写各的行和观测槽，
 * 从不合并；记录号就是行 id。例外只有一个：已投影订单按件详情回来的包以投影运单号为号，仍是这张订单自己的。
 * 不同来源对同一运单的观测照 §5.1 各自留存，不在此列。
 */
export function isDifferentAccountRecord(current: Shipment, incoming: Shipment): boolean {
  if (current.identity.manuallyAdded || incoming.identity.manuallyAdded) return false;
  if (current.identity.id === incoming.identity.id) return false;
  if (automaticSourceOf(current) !== automaticSourceOf(incoming)) return false;
  const projection = normalizedProjectedWaybill(current.identity);
  return !(current.identity.accountOrder && projection &&
    normalizeWaybill(incoming.identity.sourceId) === projection);
}

export function mergeAccountShipmentPackage(
  current: Shipment | undefined,
  incoming: Shipment,
  now: number,
): Shipment {
  if (current && isDifferentAccountRecord(current, incoming)) return current;
  const accountOrder = Boolean(
    current?.identity.accountOrder || incoming.identity.accountOrder,
  );
  const currentSourceValue = current ? sourceTimeline(current) : null;
  const incomingSourceValue = withoutJingDongOrderCompletion(
    incoming.sourceTimeline || incoming.timeline, incoming.identity,
    false, jingDongSignedAnchorAtMs(current), jingDongAnchorEvidence(current),
  );
  const currentSource = currentSourceValue;
  const incomingSource = incomingSourceValue;
  const incomingProjection = normalizeWaybill(
    normalizedProjectedWaybill(incoming.identity),
  );
  const currentProjection = normalizedProjectedWaybill(current?.identity);
  const currentSourceId = normalizeWaybill(current?.identity.sourceId || "");
  const incomingTimelineWaybill = normalizeWaybill(incoming.timeline.waybill);
  const detailProjection = current?.identity.accountOrder &&
      !incoming.identity.accountOrder &&
      incomingTimelineWaybill !== currentSourceId
    ? incomingTimelineWaybill
    : "";
  const nextProjection = incomingProjection || detailProjection;
  // The completed order snapshot is only a fallback until H5 establishes a
  // carrier waybill. It may neither replace nor contribute tracks to that
  // shipment, while later carrier packages remain mergeable.
  const rejectsUnprojectedOrderCompletion = Boolean(
    currentSource &&
      current?.identity.accountOrder &&
      incoming.identity.accountOrder &&
      currentProjection &&
      !incomingProjection &&
      incoming.statusPresentation?.scope === "ORDER" &&
      incoming.statusPresentation.semantic === "COMPLETED",
  );
  const establishesProjection = Boolean(
    current?.identity.accountOrder &&
      !currentProjection &&
      nextProjection,
  );
  const reclassifiesAccountOrder = Boolean(
    current &&
      !current.identity.accountOrder &&
      incoming.identity.accountOrder &&
      !nextProjection,
  );
  // 一次性修复（2026-09-06，见 TimelinePackage.feedRebuildPending）：带标记的 feed 槽被下一次列表
  // 同步整包替换；按件详情的占位副本自带标记，走不到这里的替换分支。
  const rebuildsFeedSlot = Boolean(
    currentSource?.feedRebuildPending &&
      !incomingSource.feedRebuildPending &&
      timedTracks(incomingSource.tracks).length,
  );
  const mergedSource = establishesProjection || reclassifiesAccountOrder
    ? withoutFeedRebuildFlag(establishesProjection
      ? withAccountListOrigin(currentSource, incomingSource) : incomingSource)
    : rejectsUnprojectedOrderCompletion
    ? currentSource!
    : rebuildsFeedSlot
    ? withoutFeedRebuildFlag(splitJingDongH5Nodes(incomingSource).feed)
    : mergeAutomaticSourceTimeline(beforeSigningMerge(current, currentSource, incomingSource), incomingSource);
  const anchorShipment: Shipment = {
    ...(current || incoming),
    identity: { ...(current || incoming).identity, accountOrder },
    sourceTimeline: mergedSource,
  };
  let manuals = current && !reclassifiesAccountOrder
    ? withoutForeignManualPackages(anchorShipment, manualTimelines(current))
    : [];
  // 混在 source 里的 H5 节点（老数据，或直接把 H5 包当 source 传进来的调用方）拆出来归 jd_h5
  // 槽；只收完整的包（用户定 2026-09-05 晚：不拼接，不完整的 H5 包不存）。
  for (const stranded of [
    currentSource && !reclassifiesAccountOrder
      ? splitJingDongH5Nodes(currentSource).jdH5
      : null,
    splitJingDongH5Nodes(incomingSource).jdH5,
  ]) {
    if (stranded && stranded.complete === true && timedTracks(stranded.tracks).length) {
      manuals = mergeTimelineAuthorities(manuals, stranded);
    }
  }
  for (const timeline of incoming.manualTimelines || []) {
    if (isForeignManualPackage(anchorShipment, timeline)) continue;
    manuals = mergeManualStatus(anchorShipment, manuals,
      withoutJingDongOrderCompletion(timeline, incoming.identity, false, jingDongSignedAnchorAtMs(current),
        jingDongAnchorEvidence(current)));
  }
  // JingDong list/detail share account evidence. Only an accepted same-waybill list advance
  // extends an existing query; independent H5/manual packages remain untouched.
  if (!rejectsUnprojectedOrderCompletion && !reclassifiesAccountOrder &&
      isJingDongSourceShipment(incoming) && timelineCapability(mergedSource.provider) === "account" &&
      ["interface5", "account", "v5_list"].includes(mergedSource.provider.toLowerCase()) &&
      normalizeWaybill(mergedSource.waybill)) {
    manuals = manuals.map(timeline => normalizeTimelineSlot(timeline.provider) === TIMELINE_SLOT.V5_QUERY &&
      normalizeWaybill(timeline.waybill) === normalizeWaybill(mergedSource.waybill) &&
      timelineLatestTrackAt(mergedSource) > timelineLatestTrackAt(timeline)
      ? mergeTimelinePackage(timeline, { ...mergedSource, provider: timeline.provider })
      : timeline);
  }
  const preservesExistingProjection = Boolean(
    current?.identity.accountOrder &&
    currentProjection &&
    !nextProjection,
  );
    // Establishing the projection may only use the incoming carrier evidence; the current
  // order-stage label (京东购物 / JDKD) is never carrier evidence for the carrier waybill.
  const projectedPresentation = nextProjection
    ? projectedCarrierPresentation(
        nextProjection,
        incoming.identity.courierCode ||
          (establishesProjection ? "" : current?.identity.courierCode || ""),
        incoming.identity.companyName ||
          (establishesProjection ? "" : current?.identity.companyName || ""),
      )
    : null;
  const incomingSourceProvider = String(incoming.identity.sourceProvider || "").trim();
  const currentSourceProvider = String(current?.identity.sourceProvider || "").trim();
  const mergedIdentity = current
    ? {
        ...current.identity,
        ...incoming.identity,
        sourceProvider: incomingSourceProvider || currentSourceProvider,
        createdAtMs: current.identity.createdAtMs,
      }
    : incoming.identity;
  let identity: Shipment["identity"] = current && accountOrder
    ? {
        ...mergedIdentity,
        id: current.identity.accountOrder
          ? current.identity.id
          : mergedIdentity.id,
        bindingSource: current.identity.accountOrder
          ? current.identity.bindingSource
          : mergedIdentity.bindingSource,
        sourceOwner: current.identity.accountOrder
          ? current.identity.sourceOwner
          : mergedIdentity.sourceOwner,
        sourceId: current.identity.accountOrder
          ? current.identity.sourceId
          : mergedIdentity.sourceId,
        orderId: current.identity.orderId || incoming.identity.orderId,
        projectedWaybill: nextProjection || currentProjection,
        orderProjectionRetry: nextProjection
          ? undefined
          : current.identity.orderProjectionRetry ||
            incoming.identity.orderProjectionRetry,
        accountOrder: true,
        manuallyAdded: false,
                courierCode: reclassifiesAccountOrder
          ? incoming.identity.courierCode
          : preservesExistingProjection || !nextProjection
          ? repairedProjectedCarrier(current.identity, incoming.identity).courierCode
          : projectedPresentation?.courierCode || "",
        companyName: reclassifiesAccountOrder
          ? incoming.identity.companyName
          : preservesExistingProjection || !nextProjection
          ? repairedProjectedCarrier(current.identity, incoming.identity).companyName
          : projectedPresentation?.companyName || "",
        sourceProvider: incomingSourceProvider || currentSourceProvider,
      }
    : mergedIdentity;
  // T23 (user 2026-09-26): a union-page waybill held for its carrier ends once the order is projected.
  if (identity.pendingProjection && (nextProjection || currentProjection)) {
    const { pendingProjection: _settled, ...rest } = identity;
    identity = rest;
  }
  const keepsCainiaoRoute = String(identity.sourceProvider || "")
    .trim()
    .toLowerCase() === "cainiao";
  const hasProjection = Boolean(nextProjection || currentProjection);
  const incomingOrderPresentation =
    incoming.statusPresentation?.scope === "ORDER" &&
      accountOrder &&
      !hasProjection
      ? incoming.statusPresentation
      : undefined;
  const sameUnprojectedAccountOrder = Boolean(
    current?.identity.accountOrder &&
    !hasProjection &&
    currentSourceId &&
    (
      normalizeWaybill(incoming.identity.sourceId) === currentSourceId ||
      incomingTimelineWaybill === currentSourceId
    ),
  );
  const retainedOrderPresentation =
    sameUnprojectedAccountOrder &&
      current?.statusPresentation?.scope === "ORDER"
      ? current.statusPresentation
      : undefined;
  const candidate: Shipment = {
    ...incoming,
    identity,
    timeline: current && (
      (isShunFengSourceShipment(current) && !(mergedSource.structuredStatus === true &&
        mergedSource.semantic !== "UNKNOWN" && (mergedSource.statusEventAtMs || 0) >= (current.timeline.statusEventAtMs || 0))) ||
      (!reclassifiesAccountOrder && isCainiaoV5AutomaticShipment(current))
    )
      ? current.timeline : mergedSource,
    sourceTimeline: mergedSource,
    manualTimelines: manuals,
    statusPresentation:
      incomingOrderPresentation || retainedOrderPresentation,
    forcedCompletedAtMs:
      current?.forcedCompletedAtMs ?? incoming.forcedCompletedAtMs,
    manualRefreshAttemptAtMs:
      current?.manualRefreshAttemptAtMs ?? incoming.manualRefreshAttemptAtMs,
    manualRefreshLease:
      current?.manualRefreshLease ?? incoming.manualRefreshLease,
    // The account response cannot revoke eligibility already established by this owner's H5 attempt.
    cainiaoH5FallbackActivatedAtMs:
      current?.cainiaoH5FallbackActivatedAtMs ?? incoming.cainiaoH5FallbackActivatedAtMs,
    ...((current?.pendingKdniaoAttemptAtMs ?? incoming.pendingKdniaoAttemptAtMs) !== undefined
      ? { pendingKdniaoAttemptAtMs: current?.pendingKdniaoAttemptAtMs ?? incoming.pendingKdniaoAttemptAtMs }
      : {}),
    route: keepsCainiaoRoute
      ? incoming.route || current?.route || null
      : null,
    accountRecord:
      incoming.accountRecord == null
        ? current?.accountRecord
        : incoming.accountRecord,
    // The ownership bookkeeping of this row (occupied-at, the carried carrier status) is not the package's to drop;
    // every save recomputes both from the whole list.
    ...((current || incoming).occupiedAtMs !== undefined
      ? { occupiedAtMs: (current || incoming).occupiedAtMs } : {}),
    ...((current || incoming).attachedCarrierStatus
      ? { attachedCarrierStatus: (current || incoming).attachedCarrierStatus } : {}),
    // The list sync owns the stored list status (audit L8); a detail or query packet keeps it.
    ...((current || incoming).listStructuredSemantic
      ? { listStructuredSemantic: (current || incoming).listStructuredSemantic } : {}),
    updatedAtMs: now,
  };
  const selected = selectShipmentTimeline(candidate);
  const currentBaseline = current ? storedTimelineWithoutInactiveSamsungTerminal(current) : null;
  const protectsManualTerminal = Boolean(
    current &&
      !reclassifiesAccountOrder &&
      (isFrozenJingDongShipment(current) || currentBaseline?.structuredStatus === true ||
        current.identity.manuallyAdded ||
        isShunFengSourceShipment(current) ||
        needsAutomaticManualFallback(current)),
  );
  return {
    ...candidate,
    timeline: protectsManualTerminal
      ? resolveStationDelivery(candidate, preservesTerminalStatus(
          currentBaseline ? withoutJingDongOrderCompletion(currentBaseline, current!.identity,
            false, jingDongSignedAnchorAtMs(current), jingDongAnchorEvidence(current)) : null,
          selected,
          isFrozenJingDongShipment(current),
          isFrozenJingDongShipment(current),
        ))
      : selected,
  };
}

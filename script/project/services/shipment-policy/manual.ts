import { preservesTerminalStatus } from "../terminal-clock-policy";
import { normalizeTimelineSlot, TIMELINE_SLOT } from "../timeline-slot";
import type { Shipment, TimelinePackage } from "../../models";
import {
  mergeTimelineAuthorities,
  mergeTimelinePackage,
  normalizeWaybill,
  selectTimelineAuthority,
  timedTracks,
  jingDongAnchorEvidence,
  jingDongSignedAnchorAtMs,
  withoutJingDongOrderCompletion,
} from "../status";
import { newerWaybillReuseGeneration } from "../waybill-reuse";
import { SCRIPT_BINDING_SOURCE } from "../script-source";
import { resolveCarrierQuery } from "../carrier-query";
import { shipmentDetailComplete } from "./refresh";
import {
  sourceTimeline,
  manualTimelines,
  isForeignManualPackage,
  withoutForeignManualPackages,
  isVerifiedKuaidi100Timeline,
  timelineHasUsableHistory,
  isShunFengSourceShipment,
  mergeAutomaticSourceTimeline,
  isFrozenJingDongShipment,
  forcedCompletedAt,
  displayWaybill,
  needsAutomaticManualFallback,
  isCainiaoEnhancementActive,
} from "./timelines";
import { selectShipmentTimeline } from "./selection";
import { beforeSigningMerge, mergeManualStatus, resolveStationDelivery } from "./status";

/**
 * 用户自己写的字段不归任何来源：备注（用户定 2026-09-05 晚）跟着存着的那一行走，同步合并从不改它；
 * 粘性选包的记录以这次刷新盖的为准，没有就沿用存着的。合并函数里有些分支是重新拼对象的，所以在
 * 这里统一兜住，而不是逐个分支补字段。
 */
/**
 * 签收（或取消）那一刻的轨迹是这一票的定稿：进入终态之后，后续任何合并都不得让它的节点变少。
 * 用户定 2026-09-07：「签收之后所有状态、冻结之前的轨迹都要保留，直到生命周期结束」。
 * 冻结判据本身要求「终态 + 可用历史」，所以一旦节点被抹掉，这一行反而不再冻结、继续参与刷新，
 * 下一轮再抹一次——丢轨迹的行就是这么长期卡住的。这里只兜「不许变少」，变多（更完整的包）照收。
 */
/**
 * 「签收之后轨迹不许变少」（用户定 2026-09-07）。除了合并路径，落库前也要过一遍：整行被 feed
 * 重建（`current` 丢了）时合并里的这道闸根本不会执行，那一行会被写成只有 feed 包的空壳
 * （用户 2026-09-08 报：签收件每轮刷新之后「暂无物流动态」）。
 */
export function preserveSettledShipment(
  current: Shipment | undefined,
  merged: Shipment,
): Shipment {
  return preserveSettledTimeline(current, merged);
}

function preserveSettledTimeline(
  current: Shipment | undefined,
  merged: Shipment,
): Shipment {
  // A number a carrier reused: the old parcel's settled history is not the new parcel's (user 2026-10-02).
  if (newerWaybillReuseGeneration(current, merged)) return merged;
  if (current && !isCainiaoEnhancementActive(merged) &&
      normalizeTimelineSlot(current.timeline.provider) === TIMELINE_SLOT.V3_LIST) {
    return merged;
  }
  // History remains durable even when a missing terminal timestamp keeps refresh eligible.
  if (!current || (!forcedCompletedAt(current) &&
    !((current.timeline.semantic === "COMPLETED" || current.timeline.semantic === "CANCELLED") &&
      timelineHasUsableHistory(current.timeline)))) return merged;
  const kept = timedTracks(current.timeline.tracks).length;
  if (!kept) return merged;
  const next = timedTracks(merged.timeline.tracks).length;
  if (next >= kept) return merged;
  // A shorter complete package may close the status gap in an older terminal snapshot.
  // Its independent provider slots retain the previous history.
  if (shipmentDetailComplete(merged) && !shipmentDetailComplete(current)) return merged;
  return {
    ...merged,
    timeline: current.timeline,
    sourceTimeline: current.sourceTimeline ?? merged.sourceTimeline,
    manualTimelines: manualTimelines(current).length
      ? manualTimelines(current)
      : merged.manualTimelines,
  };
}

export function preserveUserFields(
  current: Shipment | undefined,
  incoming: Shipment,
  mergedInput: Shipment,
): Shipment {
  const settled = preserveSettledTimeline(current, mergedInput);
  // The takeover generation of a reused number stays with the row through later merges (user 2026-10-02).
  const merged = current?.waybillReuseAtMs && !settled.waybillReuseAtMs
    ? { ...settled, waybillReuseAtMs: current.waybillReuseAtMs }
    : settled;
  const note = String(merged.note || current?.note || "").trim();
  const detailSelection = merged.detailSelection || incoming.detailSelection ||
    current?.detailSelection;
  if ((merged.note || "") === note && merged.detailSelection === detailSelection) {
    return merged;
  }
  const result: Shipment = { ...merged };
  if (note) result.note = note;
  else delete result.note;
  if (detailSelection) result.detailSelection = detailSelection;
  else delete result.detailSelection;
  return result;
}

/** Caches hidden H5 extraction as an independent incremental authority. */
export function applySameSourceTimeline(
  current: Shipment,
  incomingTimeline: TimelinePackage,
  now: number,
): Shipment {
  if (!current.identity.manuallyAdded && !current.identity.bindingSource) {
    return current;
  }
  let manuals = manualTimelines(current);
  if (normalizeTimelineSlot(incomingTimeline.provider) === TIMELINE_SLOT.K100_H5) {
    if (!isVerifiedKuaidi100Timeline(incomingTimeline)) return current;
    const incomingCarrier = resolveCarrierQuery(incomingTimeline.courierCode);
    const incomingWaybill = normalizeWaybill(incomingTimeline.waybill);
    manuals = manuals.filter((timeline) =>
      normalizeTimelineSlot(timeline.provider) !== TIMELINE_SLOT.K100_H5 ||
      (
        isVerifiedKuaidi100Timeline(timeline) &&
        resolveCarrierQuery(timeline.courierCode)?.standardCode ===
          incomingCarrier?.standardCode &&
        normalizeWaybill(timeline.waybill) === incomingWaybill
      )
    );
  }
  manuals = mergeManualStatus(current, manuals, incomingTimeline);
  const candidate: Shipment = {
    ...current,
    detailSelection: current.detailSelection?.reason === "sf_refresh_failed" &&
      timedTracks(incomingTimeline.tracks).length > 0 &&
      !isForeignManualPackage(current, incomingTimeline)
      ? undefined : current.detailSelection,
    manualTimelines: manuals,
    updatedAtMs: now,
  };
  return {
    ...candidate,
    timeline: selectShipmentTimeline(candidate),
  };
}

export function applyManualShipment(
  current: Shipment | undefined,
  incoming: Shipment,
  now: number,
): Shipment {
  if (current?.detailSelection?.reason === "sf_refresh_failed" && timedTracks(incoming.timeline.tracks).length &&
      !isForeignManualPackage(current, incoming.timeline)) {
    current = { ...current, detailSelection: undefined };
    incoming = { ...incoming, detailSelection: undefined };
  }
  return preserveUserFields(
    current,
    incoming,
    applyManualShipmentInner(current, incoming, now),
  );
}

/** A cache rebase is not a provider response: displayed status and failure markers keep their owners. */
export function rebaseManualTimelineCaches(
  current: Shipment,
  incoming: Shipment,
  now: number,
): Shipment {
  return preserveUserFields(current, current,
    applyManualShipmentInner(current, current, now, incoming.manualTimelines || []));
}

function applyManualShipmentInner(
  current: Shipment | undefined,
  incoming: Shipment,
  now: number,
  timelines: readonly TimelinePackage[] = [...(incoming.manualTimelines || []), incoming.timeline],
): Shipment {
  if (!current) {
    let manuals: TimelinePackage[] = [];
    for (const timeline of timelines) {
      manuals = mergeTimelineAuthorities(manuals, timeline);
    }
    const keepsCainiaoRoute = String(incoming.identity.sourceProvider || "")
      .trim()
      .toLowerCase() === "cainiao";
    const route = incoming.identity.manuallyAdded && incoming.route?.kind === "web"
      ? incoming.route
      : keepsCainiaoRoute && incoming.route?.kind === "cainiao"
        ? incoming.route
        : null;
    return {
      ...incoming,
      route,
      timeline: resolveStationDelivery({ ...incoming, manualTimelines: manuals },
        selectTimelineAuthority(null, manuals) || incoming.timeline),
      sourceTimeline: null,
      manualTimelines: manuals,
      updatedAtMs: now,
    };
  }
  const source = sourceTimeline(current);
  let manuals = withoutForeignManualPackages(current, manualTimelines(current));
  for (const timeline of timelines) {
    // R-29: a provider package from another parcel never enters the cache.
    if (isForeignManualPackage(current, timeline)) continue;
    manuals = mergeManualStatus(current, manuals, timeline);
  }
  const identity = current.identity.manuallyAdded
    ? {
        ...current.identity,
        ...incoming.identity,
        id: current.identity.id,
        bindingSource: current.identity.bindingSource,
        createdAtMs: current.identity.createdAtMs,
        // 尾号是用户自己输进来的，后续刷新的来源包不一定带它；这里是整份 spread，空值会把它
        // 覆盖掉，之后需要校验尾号的承运商就再也查不动了（2026-09-07 复查）。空值一律不覆盖。
        phoneTail: String(incoming.identity.phoneTail || "").trim() ||
          current.identity.phoneTail,
        phone: String(incoming.identity.phone || "").trim() || current.identity.phone,
      }
    : current.identity;
  const keepsCainiaoRoute = String(identity.sourceProvider || "")
    .trim()
    .toLowerCase() === "cainiao";
  const route = identity.manuallyAdded && (
      current.route?.kind === "web" || incoming.route?.kind === "web"
    )
    ? current.route?.kind === "web" ? current.route : incoming.route || null
    : keepsCainiaoRoute && current.route?.kind === "cainiao"
      ? current.route
      : null;
  const candidate: Shipment = {
    ...current,
    identity,
    timeline: isShunFengSourceShipment(current) ? current.timeline : source || incoming.timeline,
    sourceTimeline: source,
    manualTimelines: manuals,
    route,
    forcedCompletedAtMs:
      current.forcedCompletedAtMs ?? incoming.forcedCompletedAtMs,
    ...((current.pendingKdniaoAttemptAtMs ?? incoming.pendingKdniaoAttemptAtMs) !== undefined
      ? { pendingKdniaoAttemptAtMs: current.pendingKdniaoAttemptAtMs ?? incoming.pendingKdniaoAttemptAtMs }
      : {}),
    ...((current.cloudExpressOrigin ?? incoming.cloudExpressOrigin) !== undefined
      ? { cloudExpressOrigin: current.cloudExpressOrigin ?? incoming.cloudExpressOrigin }
      : {}),
    updatedAtMs: now,
  };
  const selected = selectShipmentTimeline(candidate);
  const protectsManualTerminal = isFrozenJingDongShipment(current) || current.timeline.structuredStatus === true ||
    current.identity.manuallyAdded ||
    isShunFengSourceShipment(current) || needsAutomaticManualFallback(current);
  return {
    ...candidate,
    timeline: protectsManualTerminal
      ? resolveStationDelivery(candidate, preservesTerminalStatus(
          withoutJingDongOrderCompletion(current.timeline, current.identity,
            false, jingDongSignedAnchorAtMs(current), jingDongAnchorEvidence(current)),
          selected,
          isFrozenJingDongShipment(current),
          isFrozenJingDongShipment(current),
        ))
      : selected,
  };
}

export function absorbManualShipment(
  accountOwner: Shipment,
  manualOwner: Shipment,
  now: number,
): Shipment {
  let result = accountOwner;
  for (const timeline of manualTimelines(manualOwner)) {
    result = applyManualShipment(
      result,
      { ...manualOwner, timeline },
      now,
    );
  }
  if (manualOwner.identity.sender) return result;
  const waybill = normalizeWaybill(displayWaybill(result));
  const sameBill = Boolean(waybill && waybill === normalizeWaybill(displayWaybill(manualOwner)));
  const generation = result.waybillReuseAtMs ?? 0;
  const manualGen = manualOwner.waybillReuseAtMs ?? 0;
  const pickup = !result.pickup && !result.identity.sender && sameBill && manualOwner.pickup &&
    normalizeWaybill(manualOwner.pickup.waybill) === waybill &&
    manualOwner.pickup.waybillGeneration === manualGen
    ? { ...manualOwner.pickup, waybill: displayWaybill(result), waybillGeneration: generation }
    : result.pickup;
  const forcedCompletedAtMs = result.forcedCompletedAtMs ?? (sameBill ? manualOwner.forcedCompletedAtMs : undefined);
  const settledAtMs = result.settledAtMs ??
    (forcedCompletedAtMs ? manualOwner.settledAtMs ?? forcedCompletedAtMs : undefined);
  const ownFields = result.platformFields;
  const carriedFields = sameBill && manualOwner.platformFields &&
    normalizeWaybill(manualOwner.platformFields.waybill) === waybill &&
    manualOwner.platformFields.waybillGeneration === manualGen
    ? manualOwner.platformFields
    : undefined;
  let platformFields = ownFields;
  if (carriedFields) {
    const manualTitleNewer = carriedFields.manualTitle !== undefined &&
      (!ownFields?.manualTitle || (carriedFields.manualTitleEditedAtMs ?? 0) > (ownFields.manualTitleEditedAtMs ?? 0));
    const cloudTitleNewer = carriedFields.cloudProductName !== undefined &&
      (!ownFields?.cloudProductName || (carriedFields.cloudProductNameObservedAtMs ?? 0) > (ownFields.cloudProductNameObservedAtMs ?? 0));
    const nonPddTitle = !ownFields?.title && carriedFields.title && carriedFields.title.source !== "pinduoduo"
      ? carriedFields.title
      : undefined;
    const nonPddEstimate = !ownFields?.estimate && carriedFields.estimate && carriedFields.estimate.source !== "pinduoduo"
      ? carriedFields.estimate
      : undefined;
    const cainiaoImage = !ownFields?.cainiaoImage && carriedFields.cainiaoImage
      ? carriedFields.cainiaoImage
      : undefined;
    if (manualTitleNewer || cloudTitleNewer || nonPddTitle || nonPddEstimate || cainiaoImage) {
      platformFields = {
        ...ownFields,
        waybill: displayWaybill(result),
        waybillGeneration: generation,
        ...(manualTitleNewer
          ? {
              manualTitle: carriedFields.manualTitle,
              ...(carriedFields.manualTitleEditedAtMs !== undefined
                ? { manualTitleEditedAtMs: carriedFields.manualTitleEditedAtMs }
                : {}),
            }
          : {}),
        ...(cloudTitleNewer
          ? {
              cloudProductName: carriedFields.cloudProductName,
              ...(carriedFields.cloudProductNameObservedAtMs !== undefined
                ? { cloudProductNameObservedAtMs: carriedFields.cloudProductNameObservedAtMs }
                : {}),
            }
          : {}),
        ...(nonPddTitle ? { title: nonPddTitle } : {}),
        ...(nonPddEstimate ? { estimate: nonPddEstimate } : {}),
        ...(cainiaoImage ? { cainiaoImage } : {}),
      };
    }
  }
  const note = String(result.note || "").trim() || String(manualOwner.note || "").trim();
  let merged: Shipment = {
    ...result,
    ...(pickup ? { pickup } : {}),
    ...(forcedCompletedAtMs !== undefined ? { forcedCompletedAtMs } : {}),
    ...(settledAtMs !== undefined ? { settledAtMs } : {}),
    ...(platformFields ? { platformFields } : {}),
    ...(note ? { note } : {}),
  };
  if (forcedCompletedAtMs !== undefined && !result.forcedCompletedAtMs) {
    merged = { ...merged, timeline: selectShipmentTimeline(merged) };
  }
  return merged;
}

export function absorbHistoricalShipment(
  accountOwner: Shipment,
  historicalOwner: Shipment,
  now: number,
): Shipment {
  const accountSource = sourceTimeline(accountOwner);
  let manuals = manualTimelines(accountOwner);
  const historicalSource = sourceTimeline(historicalOwner);
  // 老行的 feed 若来自同一个 feed 来源（interface5），并进 source 槽——当前行的 feed 拥有展示，老节点
  // 只补空；以前它被当成 provider=interface5 的手动包，读盘改名后就混进了 v5_query 槽（2026-09-06）。
  // 别的来源（interface6）的老包照旧当手动权威保留。
  const sameFeed = Boolean(
    historicalSource &&
      historicalSource.provider.trim().toLowerCase() ===
        (accountSource?.provider || SCRIPT_BINDING_SOURCE).trim().toLowerCase(),
  );
  const source = sameFeed && historicalSource
    ? accountSource
      ? mergeAutomaticSourceTimeline(historicalSource, accountSource)
      : historicalSource
    : accountSource;
  const authorities = [
    ...(historicalSource && !sameFeed ? [historicalSource] : []),
    ...manualTimelines(historicalOwner),
  ];
  for (const timeline of authorities) {
    const provider = timeline.provider.trim().toLowerCase();
    const previous = manuals.find(
      (item) => item.provider.trim().toLowerCase() === provider,
    ) || null;
    manuals = [
      ...manuals.filter(
        (item) => item.provider.trim().toLowerCase() !== provider,
      ),
      mergeTimelinePackage(beforeSigningMerge(accountOwner, previous, timeline), timeline),
    ];
  }
  const candidate: Shipment = {
    ...accountOwner,
    timeline: source || accountOwner.timeline,
    sourceTimeline: source,
    manualTimelines: manuals,
    updatedAtMs: now,
  };
  const selected = selectShipmentTimeline(candidate);
  const protectsManualTerminal = isFrozenJingDongShipment(accountOwner) || accountOwner.timeline.structuredStatus === true ||
    accountOwner.identity.manuallyAdded ||
    isShunFengSourceShipment(accountOwner) ||
    needsAutomaticManualFallback(accountOwner);
  return {
    ...candidate,
    timeline: protectsManualTerminal
      ? resolveStationDelivery(candidate, preservesTerminalStatus(
          withoutJingDongOrderCompletion(accountOwner.timeline, accountOwner.identity,
            false, jingDongSignedAnchorAtMs(accountOwner), jingDongAnchorEvidence(accountOwner)),
          selected,
          isFrozenJingDongShipment(accountOwner),
          isFrozenJingDongShipment(accountOwner),
        ))
      : selected,
  };
}

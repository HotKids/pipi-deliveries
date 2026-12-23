import { statusProjectionFields } from "../worker-status";
import { normalizeTimelineSlot, TIMELINE_SLOT } from "../timeline-slot";
import type { AppState, PendingManualQuery, Shipment, TimelinePackage } from "../../models";
import {
  hasSavedOrderWaybill,
  isHeldTrack,
  isNonEventDetail,
  mergeTimelineAuthorities,
  normalizedProjectedWaybill,
  normalizeWaybill,
  sortShipments,
  splitJingDongH5Nodes,
  terminalEvidenceAtMs,
  timedTracks,
  isJingDongOrderCompletionNode,
  jingDongAnchorEvidence,
  jingDongSignedAnchorAtMs,
  withoutJingDongOrderCompletion,
} from "../status";
import {
  mergeAutomaticSourceTimeline,
  automaticSourceOf,
  displayWaybill,
  foreignPackageAnchorMs,
  isForeignManualPackage,
  isHistoricalAccountDuplicate,
  isVerifiedKuaidi100Timeline,
  normalizeAutomaticOwnership,
  selectShipmentTimeline,
} from "../shipment-policy";
import { isJingDongAccountOrder } from "../account-parser";
import { createDiagnosticFlowId, writeDiagnostic } from "../logger";
import { splitMergedOrderRows, withWaybillOwnership, type MergedOrderSplitPlan } from "../waybill-ownership";
import { SCRIPT_BINDING_SOURCE } from "../script-source";
import type { LegacyShipmentRouteMigration } from "../routes";
import { type LegacyAppState, emptyState, isCurrentState } from "./envelope";
import {
  uniqueBindings,
  normalizeEnhancementUnsubscribes,
  reconcileCainiaoShipmentEnhancement,
} from "./account-state";
import {
  prunePending,
  pruneExpiredManualPlaceholders,
  mergeEmptyTimelineRetirements,
  applyEmptyTimelineRetirements,
  prunePickupCodeRecords,
  normalizeWatchFeedback,
  normalizeCloudPddTombstones,
  normalizeIgnoredCloudManualWaybills,
  collectPrunedSignedManualIgnores,
  retainDurableShipments,
} from "./retention";
import { migrateShipmentSource, migrateShipmentSources } from "./shipment-migration";
import { withoutDuplicateSmsPickups } from "./pickup-merge";

function hasRetiredMeizuProvider(provider: string | undefined): boolean {
  const normalized = String(provider || "").trim().toLowerCase();
  return normalized === "v6_picker" || normalized === "meizu_picker";
}

function isCanonicalMigratedState(
  value: LegacyAppState | AppState,
): boolean {
  if (
    !isCurrentState(value) ||
    value.activeSource !== SCRIPT_BINDING_SOURCE ||
    typeof value.feedSlotRebuiltAtMs !== "number" ||
    !(value.feedSlotRebuiltAtMs > 0)
  ) {
    return false;
  }
  const seenPendingIds = new Set<string>();
  for (const pending of value.pendingQueries) {
    const waybill = normalizeWaybill(pending.waybill);
    if (
      !waybill ||
      pending.source !== SCRIPT_BINDING_SOURCE ||
      pending.id !== `${SCRIPT_BINDING_SOURCE}:${waybill}` ||
      seenPendingIds.has(pending.id)
    ) {
      return false;
    }
    if (
      pending.route &&
      (
        pending.route.source !== SCRIPT_BINDING_SOURCE ||
        (pending.route.kind !== "cainiao" && pending.route.kind !== "web")
      )
    ) {
      return false;
    }
    seenPendingIds.add(pending.id);
  }
  const seenManualWaybills = new Set<string>();
  for (const shipment of value.shipments) {
    const identity = shipment.identity;
    if (!identity) return false;
    const manuallyAdded = Boolean(identity.manuallyAdded);
    const bindingSource = identity.bindingSource;
    if (manuallyAdded) {
      const canonicalWaybill = displayWaybill(shipment);
      if (
        !canonicalWaybill ||
        bindingSource !== SCRIPT_BINDING_SOURCE ||
        identity.id !== `${SCRIPT_BINDING_SOURCE}:manual:${canonicalWaybill}` ||
        identity.sourceId !== canonicalWaybill ||
        seenManualWaybills.has(canonicalWaybill)
      ) {
        return false;
      }
      seenManualWaybills.add(canonicalWaybill);
    } else {
      if (bindingSource !== SCRIPT_BINDING_SOURCE) {
        return false;
      }
      const autoSource = automaticSourceOf(shipment);
      const sourceProvider = String(identity.sourceProvider || "").trim().toLowerCase();
      if ((autoSource === "interface1" || autoSource === "vivo") && sourceProvider === "jingdong") {
        return false;
      }
      if (
        !identity.accountOrder &&
        !normalizedProjectedWaybill(identity) &&
        isJingDongAccountOrder(
          identity.sourceId,
          String(identity.sourceProvider || ""),
          shipment.statusPresentation?.scope || "",
          identity.rawCourierCode || identity.courierCode,
          identity.rawCompanyName || "",
        )
      ) {
        return false;
      }
      if (!(Number(shipment.occupiedAtMs) > 0)) {
        return false;
      }
    }
    if (
      identity.orderProjectionRetry ||
      identity.jingDongH5Retry ||
      (identity.accountOrder && normalizedProjectedWaybill(identity))
    ) {
      return false;
    }
    if (
      hasRetiredMeizuProvider(shipment.timeline?.provider) ||
      hasRetiredMeizuProvider(shipment.sourceTimeline?.provider) ||
      hasRetiredMeizuProvider(shipment.detailSelection?.provider) ||
      (shipment.manualTimelines || []).some((t) => hasRetiredMeizuProvider(t.provider)) ||
      (shipment.automaticOwnership?.observations || []).some((o) =>
        hasRetiredMeizuProvider(o?.sourceTimeline?.provider)
      )
    ) {
      return false;
    }
    if (shipment.route) {
      const allowedKind =
        shipment.route.kind === "cainiao" ||
        (manuallyAdded && shipment.route.kind === "web");
      if (!allowedKind || shipment.route.source !== SCRIPT_BINDING_SOURCE) {
        return false;
      }
    }
  }
  return true;
}

function stripLegacyManualCloudImported(shipment: Shipment): Shipment {
  if (!shipment.identity?.manuallyAdded || !shipment.cloudExpressOrigin) return shipment;
  const { cloudExpressOrigin: _cleared, ...rest } = shipment;
  return rest;
}

export function migrate(value: LegacyAppState | AppState, now: number): AppState {
  const canonical = isCanonicalMigratedState(value);
  const base = isCurrentState(value)
    ? value
    : {
        ...emptyState(),
        revision: value.revision,
        updatedAtMs: value.updatedAtMs,
        shipments: value.shipments,
      };
  const feedSlotRebuiltAtMs = isCurrentState(value) && typeof value.feedSlotRebuiltAtMs === "number"
    ? value.feedSlotRebuiltAtMs
    : 0;
  const alreadyClearedManualCloudImported =
    isCurrentState(value) && value.migratedClearManualCloudImported_0948 === true;
  const emptyTimelineRetirements = mergeEmptyTimelineRetirements(
    undefined, base.emptyTimelineRetirements, base.shipments || [],
  );
  // 归属-4：旧版本合并出来的行一次性拆开；只看还没有占号时间的行，下面一步给所有行记上占号时间后就不会再拆。
  const split: MergedOrderSplitPlan = canonical
    ? { shipments: [...base.shipments], splits: [], skipped: [] }
    : splitMergedOrderRows(migrateShipmentSources(base.shipments || []), now);
  if (!canonical) logMergedOrderSplits(split);
  const splitShipments = alreadyClearedManualCloudImported
    ? split.shipments
    : split.shipments.map(stripLegacyManualCloudImported);
  const normalizedBindings = uniqueBindings(base.bindings || []);
  const preRetentionShipments = applyEmptyTimelineRetirements(withWaybillOwnership(
    null,
    splitShipments
      .map((shipment) => reconcileCainiaoShipmentEnhancement(shipment, normalizedBindings))
      .map((shipment) => normalizeShipmentAuthorities(shipment, now))
      .map((shipment) => feedSlotRebuiltAtMs ? shipment : markFeedSlotRebuild(shipment)),
    now,
    (shipment) => normalizeShipmentAuthorities(shipment, now),
  ), emptyTimelineRetirements, now);
  const durableShipments = retainDurableShipments(preRetentionShipments, now);
  const prunedManualIgnores = collectPrunedSignedManualIgnores(preRetentionShipments, durableShipments, now);
  const retainedShipments = pruneExpiredManualPlaceholders(durableShipments, now);
  const watchFeedback = normalizeWatchFeedback(base.watchFeedback);
  const cloudPddTombstones = normalizeCloudPddTombstones(base.cloudPddTombstones, now);
  const ignoredCloudManualWaybills = normalizeIgnoredCloudManualWaybills(
    prunedManualIgnores.length
      ? [...(base.ignoredCloudManualWaybills ?? []), ...prunedManualIgnores]
      : base.ignoredCloudManualWaybills,
    now,
  );
  const restored: AppState = {
    version: 2,
    revision: base.revision,
    updatedAtMs: base.updatedAtMs,
    activeSource: SCRIPT_BINDING_SOURCE,
    bindings: normalizedBindings,
    pendingQueries: prunePending(
      canonical ? base.pendingQueries : migratePendingSources(base.pendingQueries || []),
      now,
    ),
    shipments: sortShipments(retainedShipments),
    ...(base.watchSource ? { watchSource: base.watchSource } : {}),
    ...(watchFeedback.length ? { watchFeedback } : {}),
    ...(cloudPddTombstones.length ? { cloudPddTombstones } : {}),
    ...(ignoredCloudManualWaybills.length ? { ignoredCloudManualWaybills } : {}),
    migratedClearManualCloudImported_0948: true,
    ...(Array.isArray(base.pickupCodeRecords)
      ? { pickupCodeRecords: prunePickupCodeRecords(base.pickupCodeRecords, now) ?? [] }
      : {}),
    ...(base.pickupArtworkChoices && typeof base.pickupArtworkChoices === "object" && !Array.isArray(base.pickupArtworkChoices)
      ? { pickupArtworkChoices: base.pickupArtworkChoices } : {}),
    pendingNotifications: base.pendingNotifications || [],
    ...(base.pendingEnhancementUnsubscribes?.length ? {
      pendingEnhancementUnsubscribes: normalizeEnhancementUnsubscribes(base.pendingEnhancementUnsubscribes),
    } : {}),
    feedSlotRebuiltAtMs: feedSlotRebuiltAtMs || now,
    ...(emptyTimelineRetirements.length ? { emptyTimelineRetirements } : {}),
  };
  const pickupCodeRecords = withoutDuplicateSmsPickups(restored, restored.pickupCodeRecords, now);
  return pickupCodeRecords === restored.pickupCodeRecords ? restored : { ...restored, pickupCodeRecords };
}

/**
 * 归属-4 的日志（AGENTS §10）：只记固定事件、结果、原因与计数，不带任何单号或尾号。拆开与拆不开的行各一条，外加一条汇总，
 * 同一次迁移共用一个 flowId。
 */
function logMergedOrderSplits(plan: MergedOrderSplitPlan): void {
  if (!plan.splits.length && !plan.skipped.length) return;
  const flowId = createDiagnosticFlowId("ownership");
  for (const _split of plan.splits) {
    writeDiagnostic("ownership.split.applied", { flowId, stage: "state", result: "split" });
  }
  for (const reason of plan.skipped) {
    writeDiagnostic("ownership.split.skipped", {
      flowId, stage: "state", result: "ambiguous", skipReason: reason,
    }, "warning");
  }
  writeDiagnostic("ownership.split.completed", {
    flowId,
    stage: "state",
    records: plan.splits.length + plan.skipped.length,
    succeeded: plan.splits.length,
    failed: plan.skipped.length,
  });
}

/**
 * 一次性修复（2026-09-06）：beta58 之前接口 5 按件详情被并进了 feed 槽，存着的 feed 包里混着详情
 * 节点，光改合并规则救不回来（增量缓存从不丢节点，混包节点多还会在详情页选包时压过 v5_query）。
 * 给自动件的 feed 包打上 `feedRebuildPending`，下一次列表同步整包替换；指向 feed 的粘性选包记录
 * 一并清掉，让详情页重新选。列表里已经没有的行不会再同步，保留原样（只是多显示几条）。
 */
function markFeedSlotRebuild(shipment: Shipment): Shipment {
  if (
    shipment.identity.manuallyAdded ||
    shipment.identity.bindingSource !== SCRIPT_BINDING_SOURCE ||
    !shipment.sourceTimeline ||
    !timedTracks(shipment.sourceTimeline.tracks).length
  ) return shipment;
  const selection = String(shipment.detailSelection?.provider || "").trim().toLowerCase();
  const pointsAtFeed = selection === "interface5" || selection === "account" ||
    selection === "v5_list";
  const marked: Shipment = {
    ...shipment,
    sourceTimeline: { ...shipment.sourceTimeline, feedRebuildPending: true },
  };
  // 展示包就是 feed 包本身时一起打标记，读盘两次的结果才一致（展示包会从 source 重新选出来）。
  if (
    shipment.timeline.provider.trim().toLowerCase() ===
      shipment.sourceTimeline.provider.trim().toLowerCase()
  ) {
    marked.timeline = { ...shipment.timeline, feedRebuildPending: true };
  }
  if (pointsAtFeed) delete marked.detailSelection;
  return marked;
}

export function legacyRouteMigrations(
  value: LegacyAppState | AppState,
): LegacyShipmentRouteMigration[] {
  if (isCurrentState(value) && isCanonicalMigratedState(value)) {
    const migrations: LegacyShipmentRouteMigration[] = [];
    for (const shipment of value.shipments) {
      if (shipment.route) {
        migrations.push({ fromId: shipment.identity.id, toId: shipment.identity.id });
      }
    }
    for (const pending of value.pendingQueries) {
      if (pending.route) {
        migrations.push({ fromId: pending.id, toId: pending.id });
      }
    }
    return migrations;
  }
  const migrations: LegacyShipmentRouteMigration[] = [];
  const finalShipments = migrateShipmentSources(value.shipments || []);
  const finalById = new Map(
    finalShipments.map((shipment) => [shipment.identity.id, shipment]),
  );
  for (const shipment of value.shipments || []) {
    if (!shipment.route) continue;
    const migrated = migrateShipmentSource(shipment);
    if (!migrated) continue;
    const target = finalById.get(migrated.identity.id) ||
      finalShipments.find((candidate) =>
        isHistoricalAccountDuplicate(migrated, candidate)
      );
    if (!target) continue;
    migrations.push({
      fromId: shipment.identity.id,
      toId: target.identity.id,
    });
  }
  // 归属-4：拆开旧合并行时，运单记录自己的菜鸟路由跟着重建的运单行走（与 migrate 用同一份输入，得到同一份拆分）。
  for (const split of splitMergedOrderRows(finalShipments, Date.now()).splits) {
    if (split.routeMoved) migrations.push({ fromId: split.orderId, toId: split.waybillRowId });
  }
  if (isCurrentState(value)) {
    for (const pending of value.pendingQueries || []) {
      if (!pending.route) continue;
      const migrated = migratePendingSource(pending);
      if (!migrated) continue;
      migrations.push({ fromId: pending.id, toId: migrated.id });
    }
  }
  return migrations;
}

function migratePendingSource(pending: PendingManualQuery): PendingManualQuery | null {
  const waybill = normalizeWaybill(pending.waybill);
  if (!waybill) return null;
  const canonicalId = `${SCRIPT_BINDING_SOURCE}:${waybill}`;
  return {
    ...pending,
    id: canonicalId,
    source: SCRIPT_BINDING_SOURCE,
    waybill,
    route: pending.route && (
        pending.route.kind === "cainiao" || pending.route.kind === "web"
      )
      ? { kind: pending.route.kind, source: SCRIPT_BINDING_SOURCE }
      : null,
  };
}

export function migratePendingSources(
  values: readonly PendingManualQuery[],
): PendingManualQuery[] {
  const result = new Map<string, PendingManualQuery>();
  for (const raw of values) {
    const pending = migratePendingSource(raw);
    if (!pending) continue;
    const previous = result.get(pending.id);
    if (!previous) {
      result.set(pending.id, pending);
      continue;
    }
    const newer = pending.lastAttemptAtMs >= previous.lastAttemptAtMs
      ? pending
      : previous;
    result.set(pending.id, {
      ...newer,
      createdAtMs: Math.min(previous.createdAtMs, pending.createdAtMs),
      lastAttemptAtMs: Math.max(
        previous.lastAttemptAtMs,
        pending.lastAttemptAtMs,
      ),
      attempts: Math.max(previous.attempts, pending.attempts),
      phoneTail: newer.phoneTail || previous.phoneTail || pending.phoneTail,
      courierCode:
        newer.courierCode || previous.courierCode || pending.courierCode,
      companyName:
        newer.companyName || previous.companyName || pending.companyName,
      route: previous.route || pending.route || null,
    });
  }
  return [...result.values()];
}

function repairLegacyJtLabelEncoding(timeline: TimelinePackage): TimelinePackage {
  if (normalizeTimelineSlot(timeline.provider) !== TIMELINE_SLOT.JT_H5) return timeline;
  let repaired = false;
  const tracks = timeline.tracks.map((track) => {
    if (track.raw._pipiStatusSource !== "jt_h5" || track.raw.jtStatusLabel !== "" ||
        track.raw._pipiJtLabelElementPresent === true) return track;
    // Older captures encoded an absent DOM label as empty. Keep actual empty elements
    // distinguishable, and repair provenance without deriving parcel status from prose.
    const { jtStatusLabel: _absent, ...raw } = track.raw;
    repaired = true;
    return { ...track, raw: { ...raw, _pipiStatusSource: "web" } };
  });
  return repaired ? { ...timeline, tracks } : timeline;
}

function repairLegacyWebStatus(timeline: TimelinePackage): TimelinePackage {
  if (timeline.structuredStatus !== false || timeline.normalizedStatus || timeline.semantic === "UNKNOWN") return timeline;
  // These web packets had no independent label. A borrowed status is stored as structured.
  const slot = normalizeTimelineSlot(timeline.provider);
  if (slot !== TIMELINE_SLOT.PDD_H5 && slot !== TIMELINE_SLOT.K100_H5 && slot !== TIMELINE_SLOT.JT_H5) return timeline;
  if (!timeline.tracks.some(track => ["web", "pdd_h5"].includes(String(track.raw?._pipiStatusSource)))) return timeline;
  return { ...timeline, semantic: "UNKNOWN", statusEventAtMs: null };
}

function sanitizeProviderErrorTimeline(
  timeline: TimelinePackage,
): TimelinePackage {
  // Provider errors and forecast notes (AGENTS §9, 2026-09-03) are both non-events: an older
  // cache that still carries them is repaired here without a data reset.
  const removed = timeline.tracks.filter((track) =>
    isNonEventDetail(track.detail)
  );
  if (!removed.length && !isNonEventDetail(timeline.latestDetail)) {
    return timeline;
  }
  const tracks = timeline.tracks.filter((track) =>
    !isNonEventDetail(track.detail)
  );
  // A held Watch scan never becomes the headline (isHeldTrack).
  const latest = tracks.filter((track) => !isHeldTrack(track)).sort(
    (left, right) => (right.timeMs || 0) - (left.timeMs || 0),
  )[0] || null;
  // Legacy packages did not record whether package-level metadata came from a
  // removed error node or a surviving event, so the old metadata is unusable.
  const invalidatedMetadata = removed.length > 0 ||
    isNonEventDetail(timeline.latestDetail);
  return {
    ...timeline,
    complete: tracks.length && !invalidatedMetadata
      ? timeline.complete
      : false,
    structuredStatus: invalidatedMetadata ? false : timeline.structuredStatus,
    normalizedStatus: !tracks.length || invalidatedMetadata ? undefined : timeline.normalizedStatus,
    semantic: !tracks.length || invalidatedMetadata
      ? "UNKNOWN"
      : timeline.semantic,
    statusEventAtMs: !tracks.length || invalidatedMetadata
      ? null
      : timeline.statusEventAtMs,
    latestTimeText: latest?.timeText || "",
    latestDetail: latest?.detail || "",
    tracks,
  };
}

function isFeedProvider(provider: string): boolean {
  const raw = String(provider || "").trim().toLowerCase();
  return raw === "interface5" || raw === "account";
}

/** Preserve a stable fallback for undated signed rows and the existing cancelled lifecycle. */
function stampSettledAt(shipment: Shipment, now: number): Shipment {
  const terminal = shipment.timeline.semantic === "COMPLETED" ||
    shipment.timeline.semantic === "CANCELLED";
  if (!terminal) {
    if (shipment.settledAtMs === undefined) return shipment;
    const { settledAtMs: _dropped, ...rest } = shipment;
    return rest as Shipment;
  }
  const current = Number(shipment.settledAtMs);
  if (Number.isFinite(current) && current > 0 && current <= now) return shipment;
  return { ...shipment, settledAtMs: terminalEvidenceAtMs(shipment, now) || now };
}

export function normalizeShipmentAuthorities(shipment: Shipment, now: number): Shipment {
  if (shipment.pickup && shipment.pickup.capturedAtMs < (shipment.waybillReuseAtMs ?? 0)) {
    shipment = { ...shipment, pickup: undefined };
  }
  if (!shipment.identity.hadRealWaybill && hasSavedOrderWaybill(shipment)) {
    shipment = { ...shipment, identity: { ...shipment.identity, hadRealWaybill: true } };
  }
  const anchorAtMs = jingDongSignedAnchorAtMs(shipment);
  const normalized = normalizeShipmentAuthoritiesWithAnchor(shipment, now, anchorAtMs);
  // The save that first stamps settledAtMs cleans JD reviews with that same anchor (助手按用户 2026-09-27 规则对齐),
  // so the committed row, its pending notification and every later read agree on each review.
  const stampedAtMs = jingDongSignedAnchorAtMs(normalized);
  return stampedAtMs > 0 && stampedAtMs !== anchorAtMs && keepsJingDongReviewNode(normalized)
    ? normalizeShipmentAuthoritiesWithAnchor({ ...shipment, settledAtMs: normalized.settledAtMs }, now, stampedAtMs)
    : normalized;
}

/** Whether any package of the row still carries a JD review node the order rule covers. */
function keepsJingDongReviewNode(shipment: Shipment): boolean {
  const covers = (timeline: TimelinePackage | null | undefined, identity: Shipment["identity"]) =>
    Boolean(timeline) && [timeline!.latestDetail, ...timeline!.tracks.map((track) => track.detail)]
      .some((detail) => isJingDongOrderCompletionNode(timeline!, identity, detail));
  return [shipment.timeline, shipment.sourceTimeline, ...shipment.manualTimelines || []]
    .some((timeline) => covers(timeline, shipment.identity)) ||
    (shipment.automaticOwnership?.observations || [])
      .some((observation) => covers(observation.sourceTimeline, observation.identity));
}

function normalizeShipmentAuthoritiesWithAnchor(
  shipment: Shipment,
  now: number,
  signedAnchorAtMs: number,
): Shipment {
  // Remaining supported Meizu aliases share the current slot and sticky selection.
  const canonicalMeizu = (timeline: TimelinePackage): TimelinePackage =>
    normalizeTimelineSlot(timeline.provider) === TIMELINE_SLOT.V6_QUERY
      ? { ...timeline, provider: TIMELINE_SLOT.V6_QUERY }
      : timeline;
  shipment = {
    ...shipment,
    timeline: canonicalMeizu(shipment.timeline),
    ...(shipment.sourceTimeline ? { sourceTimeline: canonicalMeizu(shipment.sourceTimeline) } : {}),
    ...(shipment.manualTimelines ? { manualTimelines: shipment.manualTimelines.map(canonicalMeizu) } : {}),
    ...(shipment.detailSelection && normalizeTimelineSlot(shipment.detailSelection.provider) === TIMELINE_SLOT.V6_QUERY
      ? { detailSelection: { ...shipment.detailSelection, provider: TIMELINE_SLOT.V6_QUERY } } : {}),
  };
  const manuallyAdded = Boolean(shipment.identity.manuallyAdded);
  // A review kept as the first signing (its time is not after settledAtMs) leaves the timeline as it
  // was, so the settledAtMs repair below does not fire for it.
  // The row's stored packages show what its anchor was (用户 2026-09-28「修，按规则保留」).
  const anchorEvidence = jingDongAnchorEvidence(shipment);
  const repairedOrderTimeline = withoutJingDongOrderCompletion(
    shipment.timeline, shipment.identity, false, signedAnchorAtMs, anchorEvidence,
  );
  const sanitizeTimeline = (timeline: TimelinePackage): TimelinePackage =>
    withoutJingDongOrderCompletion(
      sanitizeProviderErrorTimeline(repairLegacyWebStatus(repairLegacyJtLabelEncoding(
        { ...timeline, ...statusProjectionFields(timeline, timeline) },
      ))), shipment.identity,
      false, signedAnchorAtMs, anchorEvidence,
    );
  const sourceTimelineRaw = manuallyAdded
    ? null
    : shipment.sourceTimeline || shipment.timeline;
  // 用户定 2026-09-05 晚：feed 增量与 query 独立。老行的 source 里混着联合页嫁接的 H5 节点，
  // 读盘时拆出去：feed 节点留在 source，完整的 H5 包归 jd_h5 槽。
  const sourceSplit = sourceTimelineRaw
    ? splitJingDongH5Nodes(sanitizeTimeline(sourceTimelineRaw))
    : null;
  // 老数据里 provider=interface5 的「手动包」是 absorbHistoricalShipment 塞进去的 feed，折回 source
  // 槽，不再改名成 v5_query（2026-09-06：那样 feed 节点会混进 query 包）。
  const strayFeeds = (Array.isArray(shipment.manualTimelines) ? shipment.manualTimelines : [])
    .filter((timeline) => isFeedProvider(timeline.provider) && timeline.tracks.length > 0)
    .map(sanitizeTimeline);
  const sourceTimeline = strayFeeds.reduce<TimelinePackage | null>(
    (current, stray) => current ? mergeAutomaticSourceTimeline(stray, current) : stray,
    sourceSplit ? sourceSplit.feed : null,
  );
  const strandedJingDongH5 = sourceSplit?.jdH5 && sourceSplit.jdH5.complete === true &&
      timedTracks(sourceSplit.jdH5.tracks).length
    ? sourceSplit.jdH5
    : null;
  const anchorShipment: Shipment = { ...shipment, sourceTimeline };
  // Status-only replies survive a reload as donors, never as replacement histories.
  const keepManualTimeline = (timeline: TimelinePackage): boolean => {
    if (timeline.tracks.length) return true;
    const waybill = normalizeWaybill(timeline.waybill);
    if (!waybill || waybill !== displayWaybill(anchorShipment) ||
        timeline.structuredStatus !== true || timeline.semantic === "UNKNOWN") return false;
    const at = timeline.statusEventAtMs;
    return at == null || at === 0 || (at > 0 && at <= now &&
      at >= Math.max(shipment.waybillReuseAtMs || 0, foreignPackageAnchorMs(anchorShipment) || 0));
  };
  // 槽名统一（用户定 2026-09-05）：旧行在读盘时改成统一槽名；旧 `web` 包按票据来源分到
  // cn_h5 / k100_h5。
  const legacyWebSlot = !manuallyAdded && String(shipment.identity.sourceProvider || "")
    .trim()
    .toLowerCase() === "cainiao"
    ? TIMELINE_SLOT.CN_H5
    : TIMELINE_SLOT.K100_H5;
  const manualTimelines = Array.isArray(shipment.manualTimelines)
    ? shipment.manualTimelines
      .filter((timeline) => !isFeedProvider(timeline.provider))
      .map(sanitizeTimeline)
      // 校验用旧行原来的 provider 字面量：直连抓取器的旧 id kuaidi100_h5 没有承运商标记就丢，
      // picker 那页的旧 id web 不要标记；改名要放在校验之后。
      .filter((timeline) =>
        keepManualTimeline(timeline) && (
          normalizeTimelineSlot(timeline.provider) !== TIMELINE_SLOT.K100_H5 ||
          isVerifiedKuaidi100Timeline(timeline)
        ) &&
        // R-29 cache repair: a package from another parcel is dropped on load.
        !isForeignManualPackage(anchorShipment, timeline)
      )
      .map((timeline) => ({
        ...timeline,
        provider: normalizeTimelineSlot(timeline.provider, legacyWebSlot),
      }))
      .reduce<TimelinePackage[]>((values, timeline) => timeline.provider === TIMELINE_SLOT.V6_QUERY
        ? mergeTimelineAuthorities(values, timeline) : [...values, timeline], [])
    : manuallyAdded
      ? [sanitizeTimeline(shipment.timeline)]
        .filter(keepManualTimeline)
      : [];
  const keepsCainiaoRoute = String(shipment.identity.sourceProvider || "")
    .trim()
    .toLowerCase() === "cainiao";
  const normalized: Shipment = {
    ...shipment,
    settledAtMs: repairedOrderTimeline !== shipment.timeline &&
        shipment.settledAtMs === shipment.timeline.statusEventAtMs
      ? repairedOrderTimeline.statusEventAtMs || undefined
      : shipment.settledAtMs,
    route: shipment.route?.kind === "web" && manuallyAdded
      ? shipment.route
      : keepsCainiaoRoute && shipment.route?.kind === "cainiao"
        ? shipment.route
        : null,
    sourceTimeline,
    manualTimelines: strandedJingDongH5 &&
        !manualTimelines.some((timeline) =>
          normalizeTimelineSlot(timeline.provider) === TIMELINE_SLOT.JD_H5
        )
      ? mergeTimelineAuthorities(manualTimelines, strandedJingDongH5)
      : manualTimelines,
    // The selected package may carry a terminal status borrowed from another source.
    // Keep that evidence separate from the feed when rebuilding display authority.
    timeline: sanitizeTimeline(shipment.timeline),
  };
  const selected = { ...normalized, timeline: selectShipmentTimeline(normalized) };
  return normalizeAutomaticOwnership(stampSettledAt(selected, now), now);
}

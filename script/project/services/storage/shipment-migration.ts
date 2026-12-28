import type { Shipment, TimelinePackage } from "../../models";
import { normalizedProjectedWaybill, normalizeWaybill } from "../status";
import {
  absorbHistoricalShipment,
  applyManualShipment,
  automaticSourceOf,
  displayWaybill,
  isHistoricalAccountDuplicate,
} from "../shipment-policy";
import { projectedCarrierPresentation } from "../carrier-presentation";
import { isJingDongAccountOrder } from "../account-parser";
import { SCRIPT_BINDING_SOURCE } from "../script-source";

export function migrateShipmentSource(shipment: Shipment): Shipment | null {
  const bindingSource = shipment.identity?.bindingSource;
  const manuallyAdded = Boolean(shipment.identity?.manuallyAdded);
  if (
    !manuallyAdded &&
    bindingSource !== SCRIPT_BINDING_SOURCE &&
    bindingSource !== "interface6" &&
    bindingSource != null
  ) return null;

  const migrateManual = manuallyAdded && bindingSource !== SCRIPT_BINDING_SOURCE;
  const migrateHistoricalAccount = !manuallyAdded &&
    bindingSource !== SCRIPT_BINDING_SOURCE;
  const canonicalWaybill = manuallyAdded
    ? displayWaybill(shipment)
    : "";
  if (manuallyAdded && !canonicalWaybill) return null;
  const canonicalId = manuallyAdded
    ? `${SCRIPT_BINDING_SOURCE}:manual:${canonicalWaybill}`
    : shipment.identity.id;
  const existingProjectedWaybill = normalizedProjectedWaybill(shipment.identity);
  const repairsJingDongOrder = Boolean(
    !manuallyAdded &&
      !shipment.identity.accountOrder &&
      !existingProjectedWaybill &&
      isJingDongAccountOrder(
        shipment.identity.sourceId,
        String(shipment.identity.sourceProvider || ""),
        shipment.statusPresentation?.scope || "",
        shipment.identity.rawCourierCode || shipment.identity.courierCode,
        // 上游那一行的 name（account-parser 解析时存进 rawCompanyName），不是展示用的 companyName。
        shipment.identity.rawCompanyName || "",
      ),
  );
  const projectedWaybill = repairsJingDongOrder
    ? ""
    : existingProjectedWaybill;
  const rawProjectionRetry = shipment.identity.orderProjectionRetry;
  const routeHash = String(rawProjectionRetry?.routeHash || "")
    .trim()
    .toLowerCase();
  const failedAtMs = Number(rawProjectionRetry?.failedAtMs);
  const rawAttemptId = String(rawProjectionRetry?.attemptId || "").trim();
  const rawAttemptExpiresAtMs = Number(
    rawProjectionRetry?.attemptExpiresAtMs,
  );
  const attemptId = /^[a-z0-9-]{8,80}$/.test(rawAttemptId)
    ? rawAttemptId
    : undefined;
  const attemptExpiresAtMs = attemptId &&
      Number.isFinite(rawAttemptExpiresAtMs) &&
      rawAttemptExpiresAtMs > 0
    ? rawAttemptExpiresAtMs
    : undefined;
  const validFailedAtMs = Number.isFinite(failedAtMs) && failedAtMs > 0
    ? failedAtMs
    : undefined;
  // AGENTS §9: a risk-controlled order rests for an hour, not ten minutes. This runs on every
  // save and every load, so dropping the stamp here would silently shorten the whole window.
  const riskControlAtMs = Number(rawProjectionRetry?.riskControlAtMs);
  const validRiskControlAtMs =
    Number.isFinite(riskControlAtMs) && riskControlAtMs > 0
      ? riskControlAtMs
      : undefined;
  // 方案 A (user 2026-09-25): the empty-page strikes of a completed order live in the same record.
  const emptyShellAtMs = Number(rawProjectionRetry?.emptyShellAtMs);
  const emptyShellConfirmedAtMs = Number(rawProjectionRetry?.emptyShellConfirmedAtMs);
  const orderProjectionRetry =
    !projectedWaybill &&
      /^[a-f0-9]{64}$/.test(routeHash) &&
      (validFailedAtMs != null || (attemptId && attemptExpiresAtMs))
      ? {
          routeHash,
          ...(validFailedAtMs != null ? { failedAtMs: validFailedAtMs } : {}),
          ...(validRiskControlAtMs != null
            ? { riskControlAtMs: validRiskControlAtMs }
            : {}),
          ...(attemptId && attemptExpiresAtMs
            ? { attemptId, attemptExpiresAtMs }
            : {}),
          ...(Number.isFinite(emptyShellAtMs) && emptyShellAtMs > 0 ? { emptyShellAtMs } : {}),
          ...(Number.isFinite(emptyShellConfirmedAtMs) && emptyShellConfirmedAtMs > 0
            ? { emptyShellConfirmedAtMs }
            : {}),
        }
      : undefined;
  // D-13 裁决 (2026-09-04): the reopen cooldown belongs to an order that is already projected,
  // so it must survive exactly where `orderProjectionRetry` is cleared.
  const rawReopenRetry = shipment.identity.jingDongH5Retry;
  const reopenRouteHash = String(rawReopenRetry?.routeHash || "")
    .trim()
    .toLowerCase();
  const reopenFailedAtMs = Number(rawReopenRetry?.failedAtMs);
  const reopenRiskControlAtMs = Number(rawReopenRetry?.riskControlAtMs);
  const reopenAttemptId = String(rawReopenRetry?.attemptId || "").trim();
  const reopenAttemptExpiresAtMs = Number(rawReopenRetry?.attemptExpiresAtMs);
  const validReopenAttemptId = /^[a-z0-9-]{8,80}$/.test(reopenAttemptId)
    ? reopenAttemptId
    : undefined;
  const validReopenAttemptExpiresAtMs = validReopenAttemptId &&
      Number.isFinite(reopenAttemptExpiresAtMs) &&
      reopenAttemptExpiresAtMs > 0
    ? reopenAttemptExpiresAtMs
    : undefined;
  const jingDongH5Retry = /^[a-f0-9]{64}$/.test(reopenRouteHash)
    ? {
        routeHash: reopenRouteHash,
        ...(Number.isFinite(reopenFailedAtMs) && reopenFailedAtMs > 0
          ? { failedAtMs: reopenFailedAtMs }
          : {}),
        ...(Number.isFinite(reopenRiskControlAtMs) && reopenRiskControlAtMs > 0
          ? { riskControlAtMs: reopenRiskControlAtMs }
          : {}),
        ...(validReopenAttemptId && validReopenAttemptExpiresAtMs
          ? {
              attemptId: validReopenAttemptId,
              attemptExpiresAtMs: validReopenAttemptExpiresAtMs,
            }
          : {}),
      }
    : undefined;
  const projectedPresentation = projectedWaybill
    ? projectedCarrierPresentation(
        projectedWaybill,
        shipment.identity.courierCode,
        shipment.identity.companyName,
      )
    : null;
  const rawForcedCompletedAtMs = Number(shipment.forcedCompletedAtMs);
  const forcedCompletedAtMs =
    Number.isFinite(rawForcedCompletedAtMs) && rawForcedCompletedAtMs > 0
      ? rawForcedCompletedAtMs
      : undefined;
  const rawManualRefreshAttemptAtMs = Number(
    shipment.manualRefreshAttemptAtMs,
  );
  const manualRefreshAttemptAtMs =
    Number.isFinite(rawManualRefreshAttemptAtMs) &&
      rawManualRefreshAttemptAtMs > 0
      ? rawManualRefreshAttemptAtMs
      : undefined;
  const rawCainiaoH5FallbackActivatedAtMs = Number(
    shipment.cainiaoH5FallbackActivatedAtMs,
  );
  const cainiaoH5FallbackActivatedAtMs =
    Number.isFinite(rawCainiaoH5FallbackActivatedAtMs) &&
      rawCainiaoH5FallbackActivatedAtMs > 0
      ? rawCainiaoH5FallbackActivatedAtMs
      : undefined;
  const rawPendingKdniaoAttemptAtMs = Number(
    shipment.pendingKdniaoAttemptAtMs,
  );
  const pendingKdniaoAttemptAtMs =
    Number.isFinite(rawPendingKdniaoAttemptAtMs) &&
      rawPendingKdniaoAttemptAtMs > 0
      ? rawPendingKdniaoAttemptAtMs
      : undefined;
  const rawCloudOrigin = shipment.cloudExpressOrigin;
  const cloudExpressOrigin = rawCloudOrigin &&
    manuallyAdded &&
    typeof rawCloudOrigin.waybill === "string" &&
    normalizeWaybill(rawCloudOrigin.waybill) &&
    Number.isFinite(rawCloudOrigin.waybillGeneration) &&
    rawCloudOrigin.waybillGeneration === (shipment.waybillReuseAtMs ?? 0)
    ? {
        waybill: normalizeWaybill(rawCloudOrigin.waybill),
        waybillGeneration: rawCloudOrigin.waybillGeneration,
      }
    : undefined;
  const rawPlatformFields = shipment.platformFields;
  const cleanedPlatformFields = rawPlatformFields &&
    manuallyAdded &&
    !rawPlatformFields.cloudProductNameManual &&
    typeof rawPlatformFields.manualTitle === "string" &&
    typeof rawPlatformFields.cloudProductName === "string" &&
    rawPlatformFields.manualTitle === rawPlatformFields.cloudProductName &&
    (rawPlatformFields.manualTitleEditedAtMs === undefined ||
      rawPlatformFields.manualTitleEditedAtMs === rawPlatformFields.cloudProductNameObservedAtMs)
    ? (() => {
        const { manualTitle: _mt, manualTitleEditedAtMs: _mtAt, ...restFields } = rawPlatformFields;
        return restFields;
      })()
    : rawPlatformFields;
  const rawManualRefreshLease = shipment.manualRefreshLease;
  const manualRefreshLeaseAttemptId = String(
    rawManualRefreshLease?.attemptId || "",
  ).trim();
  const manualRefreshLeaseStartedAtMs = Number(
    rawManualRefreshLease?.startedAtMs,
  );
  const manualRefreshLeaseExpiresAtMs = Number(
    rawManualRefreshLease?.expiresAtMs,
  );
  const manualRefreshLease = manualRefreshLeaseAttemptId &&
      Number.isFinite(manualRefreshLeaseStartedAtMs) &&
      manualRefreshLeaseStartedAtMs > 0 &&
      Number.isFinite(manualRefreshLeaseExpiresAtMs) &&
      manualRefreshLeaseExpiresAtMs > manualRefreshLeaseStartedAtMs
    ? {
        attemptId: manualRefreshLeaseAttemptId,
        startedAtMs: manualRefreshLeaseStartedAtMs,
        expiresAtMs: manualRefreshLeaseExpiresAtMs,
      }
    : undefined;
  const { cloudExpressOrigin: _previousCloudExpressOrigin, ...shipmentBase } = shipment;
  return {
    ...shipmentBase,
    statusPresentation: repairsJingDongOrder
      ? shipment.statusPresentation ||
        (shipment.timeline.semantic === "COMPLETED"
          ? { scope: "ORDER", semantic: "COMPLETED", text: "已完成" }
          : undefined)
      : shipment.statusPresentation,
    sourceTimeline: repairsJingDongOrder
      ? {
          ...(shipment.sourceTimeline || shipment.timeline),
          companyName: "京东购物",
        }
      : shipment.sourceTimeline,
    manualTimelines: repairsJingDongOrder
      ? []
      : shipment.manualTimelines,
    forcedCompletedAtMs,
    cainiaoH5FallbackActivatedAtMs,
    ...(pendingKdniaoAttemptAtMs !== undefined ? { pendingKdniaoAttemptAtMs } : {}),
    ...(cloudExpressOrigin ? { cloudExpressOrigin } : {}),
    ...(cleanedPlatformFields !== shipment.platformFields ? { platformFields: cleanedPlatformFields } : {}),
    manualRefreshAttemptAtMs,
    manualRefreshLease,
    identity: {
      ...shipment.identity,
      id: canonicalId,
      bindingSource: migrateManual
        ? SCRIPT_BINDING_SOURCE
        : migrateHistoricalAccount
          ? null
          : bindingSource,
      sourceId: manuallyAdded ? canonicalWaybill : shipment.identity.sourceId,
      sourceOwner: repairsJingDongOrder
        ? `${SCRIPT_BINDING_SOURCE}:order`
        : shipment.identity.sourceOwner,
      projectedWaybill,
      orderProjectionRetry,
      jingDongH5Retry,
      orderId: repairsJingDongOrder
        ? shipment.identity.sourceId
        : shipment.identity.orderId,
      accountOrder: repairsJingDongOrder || shipment.identity.accountOrder,
      courierCode: projectedPresentation
        ? projectedPresentation.courierCode
        : shipment.identity.courierCode,
      companyName: projectedPresentation
        ? projectedPresentation.companyName
        : repairsJingDongOrder
          ? "京东购物"
        : shipment.identity.companyName,
    },
    route: shipment.route && (
        shipment.route.kind === "cainiao" ||
        (manuallyAdded && shipment.route.kind === "web")
      )
      ? { kind: shipment.route.kind, source: SCRIPT_BINDING_SOURCE }
      : null,
  };
}

function discardRetiredMeizuTimelines(shipment: Shipment): Shipment {
  const retired = (provider: string): boolean =>
    ["v6_picker", "meizu_picker"].includes(String(provider || "").trim().toLowerCase());
  const empty = (timeline: TimelinePackage): TimelinePackage => ({
    provider: "none", waybill: timeline.waybill, courierCode: timeline.courierCode,
    rawCourierCode: timeline.rawCourierCode, companyName: timeline.companyName,
    complete: false, structuredStatus: false, semantic: "UNKNOWN", statusEventAtMs: null,
    latestTimeText: "", latestDetail: "", tracks: [], successAtMs: 0,
  });
  const clean: Shipment = {
    ...shipment,
    timeline: retired(shipment.timeline.provider) ? empty(shipment.timeline) : shipment.timeline,
    ...(shipment.sourceTimeline && retired(shipment.sourceTimeline.provider)
      ? { sourceTimeline: empty(shipment.sourceTimeline) } : {}),
    ...(shipment.manualTimelines
      ? { manualTimelines: shipment.manualTimelines.filter(timeline => !retired(timeline.provider)) } : {}),
    ...(shipment.automaticOwnership ? { automaticOwnership: {
      ...shipment.automaticOwnership,
      observations: (shipment.automaticOwnership.observations || []).map(observation =>
        observation?.sourceTimeline && retired(observation.sourceTimeline.provider)
          ? { ...observation, sourceTimeline: empty(observation.sourceTimeline) } : observation),
    } } : {}),
  };
  if (clean.detailSelection && retired(clean.detailSelection.provider)) delete clean.detailSelection;
  return clean;
}

export function migrateShipmentSources(values: readonly Shipment[]): Shipment[] {
  const automatic: Shipment[] = [];
  const manual = new Map<string, Shipment>();
  const migrated = values
    // Discard before duplicate owners merge, so retired history cannot enter a current slot.
    .map(discardRetiredMeizuTimelines)
    .filter((shipment) => {
      if (shipment.identity.manuallyAdded) return true;
      const source = automaticSourceOf(shipment);
      const provider = String(shipment.identity.sourceProvider || "")
        .trim()
        .toLowerCase();
      return !(
        (source === "interface1" || source === "vivo") &&
        provider === "jingdong"
      );
    })
    .map(migrateShipmentSource)
    .filter((shipment): shipment is Shipment => shipment != null)
    .sort((left, right) =>
      left.updatedAtMs - right.updatedAtMs ||
      left.identity.id.localeCompare(right.identity.id)
    );
  for (const shipment of migrated) {
    if (!shipment.identity.manuallyAdded) {
      automatic.push(shipment);
      continue;
    }
    const waybill = displayWaybill(shipment);
    const current = manual.get(waybill);
    const merged = current
      ? applyManualShipment(
          current,
          shipment,
          Math.max(current.updatedAtMs, shipment.updatedAtMs),
        )
      : shipment;
    manual.set(
      waybill,
      current
        ? { ...merged, route: current.route || shipment.route || null }
        : merged,
    );
  }
  const accountByWaybill = new Map<string, number>();
  for (let index = 0; index < automatic.length; index++) {
    const shipment = automatic[index];
    if (shipment.identity.bindingSource !== SCRIPT_BINDING_SOURCE) continue;
    const waybill = displayWaybill(shipment);
    if (waybill) accountByWaybill.set(waybill, index);
  }
  const absorbedHistory = new Set<number>();
  for (let index = 0; index < automatic.length; index++) {
    const historical = automatic[index];
    if (historical.identity.bindingSource != null) continue;
    const targetIndex = accountByWaybill.get(displayWaybill(historical));
    if (targetIndex == null || targetIndex === index) continue;
    const target = automatic[targetIndex];
    if (!isHistoricalAccountDuplicate(historical, target)) continue;
    const merged = absorbHistoricalShipment(
      target,
      historical,
      Math.max(target.updatedAtMs, historical.updatedAtMs),
    );
    automatic[targetIndex] = {
      ...merged,
      route: target.route || historical.route || null,
    };
    absorbedHistory.add(index);
  }
  return [
    ...automatic.filter((_, index) => !absorbedHistory.has(index)),
    ...manual.values(),
  ];
}

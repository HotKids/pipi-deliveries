import { Path } from "scripting";
import type { AppState, WidgetSnapshot } from "../../models";
import { buildWidgetSnapshot, signedRetentionAtMs } from "../status";
import { EXPRESS_POLICY } from "../../contracts/express-policy.generated";
import { writeDiagnostic } from "../logger";
import { SCRIPT_BINDING_SOURCE } from "../script-source";
import { accountOrderProjectionRouteHash } from "../account-sync-policy";
import { pruneOrderProjectionReferences, pruneShipmentRoutes, pruneAccountAppRoutes } from "../routes";
import { type LegacyAppState, isCurrentState } from "./envelope";
import { visibleShipments } from "./retention";

export function pruneOrderProjectionReferencesForState(
  state: AppState,
  now: number,
): boolean {
  try {
    pruneOrderProjectionReferences(
      state.shipments.flatMap((shipment) => {
        const source = shipment.identity.bindingSource;
        return shipment.identity.accountOrder &&
            source === SCRIPT_BINDING_SOURCE
          ? [{ ownerId: shipment.identity.id, source }]
          : [];
      }),
      now,
    );
    return true;
  } catch {
    return false;
  }
}

export function pruneShipmentRoutesForState(state: AppState, now: number): boolean {
  let succeeded = true;
  try {
    pruneAccountAppRoutes(state.shipments.flatMap((shipment) => {
      const record = shipment.accountRecord;
      return shipment.identity.bindingSource === SCRIPT_BINDING_SOURCE &&
          !shipment.identity.manuallyAdded && record &&
          state.bindings.some((binding) => binding.source === SCRIPT_BINDING_SOURCE && binding.phone === record.phone)
        ? [record] : [];
    }));
  } catch (error) {
    succeeded = false;
    writeDiagnostic("detail.external.cache_failed", { stage: "prune" }, "warning");
  }
  try {
    pruneShipmentRoutes([
      ...state.shipments
        .filter((shipment) => Boolean(shipment.route))
        .map((shipment) => shipment.identity.id),
      ...state.pendingQueries
        .filter((pending) => Boolean(pending.route))
        .map((pending) => pending.id),
    ], now);
  } catch {
    succeeded = false;
  }
  return succeeded;
}

/** Run after a durable owner or route-pointer transition. */
export function pruneRoutesForState(state: AppState, now = Date.now()): boolean {
  const references = pruneOrderProjectionReferencesForState(state, now);
  const routes = pruneShipmentRoutesForState(state, now);
  return references && routes;
}

export function sidecarOwnersShrank(
  previous: LegacyAppState | AppState,
  next: AppState,
  reusedNumberRows?: ReadonlySet<string>,
): boolean {
  if (
    next.shipments.length === 0 ||
    Boolean(reusedNumberRows?.size) ||
    Boolean(next.emptyTimelineRetirements?.length)
  ) {
    return true;
  }
  const prevShipments = previous.shipments || [];
  if (prevShipments.length > next.shipments.length) return true;
  const nextIds = new Set(next.shipments.map((s) => s.identity.id));
  const nextRouteOwners = new Set([
    ...next.shipments.filter((s) => Boolean(s.route)).map((s) => s.identity.id),
    ...next.pendingQueries.filter((p) => Boolean(p.route)).map((p) => p.id),
  ]);
  const nextOrderOwners = new Set(
    next.shipments
      .filter((s) => s.identity.accountOrder && s.identity.bindingSource === SCRIPT_BINDING_SOURCE)
      .map((s) => s.identity.id),
  );
  const nextBoundPhones = new Set(
    next.bindings
      .filter((b) => b.source === SCRIPT_BINDING_SOURCE)
      .map((b) => b.phone),
  );
  const nextAppRouteKeys = new Set(
    next.shipments.flatMap((s) => {
      const r = s.accountRecord;
      return s.identity.bindingSource === SCRIPT_BINDING_SOURCE &&
          !s.identity.manuallyAdded && r && nextBoundPhones.has(r.phone)
        ? [`${String(r.provider || "").toLowerCase()}\u0000${r.waybill}\u0000${r.companyCode}\u0000${r.phone}`]
        : [];
    }),
  );
  const nextImageKeys = new Set(
    next.shipments.map(
      ({ identity }) =>
        `${identity.bindingSource ?? ""}\u0000${identity.id}\u0000${identity.sourceId}\u0000${identity.phone || ""}\u0000${identity.orderId || ""}`,
    ),
  );
  if (isCurrentState(previous)) {
    for (const b of previous.bindings) {
      if (b.source === SCRIPT_BINDING_SOURCE && !nextBoundPhones.has(b.phone)) return true;
    }
    for (const p of previous.pendingQueries) {
      if (p.route && !nextRouteOwners.has(p.id)) return true;
    }
  }
  const prevBoundPhones = isCurrentState(previous)
    ? new Set(previous.bindings.filter((b) => b.source === SCRIPT_BINDING_SOURCE).map((b) => b.phone))
    : nextBoundPhones;
  for (const s of prevShipments) {
    if (!nextIds.has(s.identity.id)) return true;
    if (s.route && !nextRouteOwners.has(s.identity.id)) return true;
    if (
      s.identity.accountOrder &&
      s.identity.bindingSource === SCRIPT_BINDING_SOURCE &&
      !nextOrderOwners.has(s.identity.id)
    ) {
      return true;
    }
    const r = s.accountRecord;
    if (
      s.identity.bindingSource === SCRIPT_BINDING_SOURCE &&
      !s.identity.manuallyAdded &&
      r &&
      prevBoundPhones.has(r.phone) &&
      !nextAppRouteKeys.has(
        `${String(r.provider || "").toLowerCase()}\u0000${r.waybill}\u0000${r.companyCode}\u0000${r.phone}`,
      )
    ) {
      return true;
    }
    const imageKey = `${s.identity.bindingSource ?? ""}\u0000${s.identity.id}\u0000${s.identity.sourceId}\u0000${s.identity.phone || ""}\u0000${s.identity.orderId || ""}`;
    if (!nextImageKeys.has(imageKey)) return true;
  }
  return false;
}

const WIDGET_SNAPSHOT_SIDECAR_FILE = "widget-snapshot-v1.json";

// Version 2: WidgetRow carries `sender` (the gray 寄 tag). A version 1 sidecar predates the flag and
// is ignored, so the widget reads the shared state and rewrites the sidecar.
export type WidgetSnapshotSidecar = {
  version: 2;
  stateRevision: number;
  stateChecksum: string;
  createdAtMs: number;
  localDayKey: string;
  nextVisibilityChangeAtMs: number;
  emptyShellProjectionHashes?: Record<string, string>;
  watchScope: string | null;
  snapshot: WidgetSnapshot;
};

export function widgetLocalDayKey(timestampMs: number): string {
  const date = new Date(timestampMs);
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function computeNextWidgetVisibilityChangeAtMs(
  state: AppState,
  now: number,
): number {
  let nextChangeAtMs = Number.MAX_SAFE_INTEGER;
  for (const shipment of state.shipments) {
    if (Number(shipment.emptyTimelineHiddenAtMs) > 0) continue;
    if (shipment.timeline.semantic === "COMPLETED") {
      const eventAt = signedRetentionAtMs(shipment, now);
      if (eventAt > 0) {
        const hideAt = eventAt + EXPRESS_POLICY.retention.signedMs;
        if (hideAt > now && hideAt < nextChangeAtMs) nextChangeAtMs = hideAt;
      }
    } else if (shipment.timeline.semantic === "CANCELLED") {
      const eventAt = signedRetentionAtMs(shipment, now);
      if (eventAt > 0) {
        const hideAt = eventAt + EXPRESS_POLICY.retention.cancelledMs;
        if (hideAt > now && hideAt < nextChangeAtMs) nextChangeAtMs = hideAt;
      }
    }
  }
  return nextChangeAtMs;
}

function collectEmptyShellProjectionHashes(
  state: AppState,
): Record<string, string> | undefined {
  let hashes: Record<string, string> | undefined;
  for (const shipment of state.shipments) {
    if (!shipment.identity.orderProjectionRetry?.emptyShellConfirmedAtMs) continue;
    hashes ??= {};
    try {
      hashes[shipment.identity.id] = accountOrderProjectionRouteHash(
        shipment.identity.id,
      );
    } catch {
      hashes[shipment.identity.id] = "";
    }
  }
  return hashes;
}

export function widgetSnapshotSidecarPath(): string {
  return Path.join(
    FileManager.appGroupDocumentsDirectory,
    "pipi-deliveries",
    WIDGET_SNAPSHOT_SIDECAR_FILE,
  );
}

export function writeWidgetSnapshotSidecar(
  state: AppState,
  stateChecksum: string,
  now: number,
  precomputedSnapshot?: WidgetSnapshot,
): void {
  let tempPath = "";
  try {
    const sidecarPath = widgetSnapshotSidecarPath();
    FileManager.createDirectorySync(
      Path.join(FileManager.appGroupDocumentsDirectory, "pipi-deliveries"),
      true,
    );
    const snapshot =
      precomputedSnapshot ?? buildWidgetSnapshot(visibleShipments(state, now), now);
    const emptyShellProjectionHashes = collectEmptyShellProjectionHashes(state);
    const payload: WidgetSnapshotSidecar = {
      version: 2,
      stateRevision: state.revision,
      stateChecksum,
      createdAtMs: now,
      localDayKey: widgetLocalDayKey(now),
      nextVisibilityChangeAtMs: computeNextWidgetVisibilityChangeAtMs(
        state,
        now,
      ),
      ...(emptyShellProjectionHashes ? { emptyShellProjectionHashes } : {}),
      watchScope: state.watchSource?.scope ?? null,
      snapshot,
    };
    const serialized = JSON.stringify(payload);
    tempPath = `${sidecarPath}.tmp-${now}-${Math.random().toString(36).slice(2, 8)}`;
    FileManager.writeAsStringSync(tempPath, serialized);
    if (typeof FileManager.renameSync === "function") {
      if (FileManager.existsSync(sidecarPath)) {
        FileManager.removeSync(sidecarPath);
      }
      FileManager.renameSync(tempPath, sidecarPath);
      tempPath = "";
    } else {
      FileManager.writeAsStringSync(sidecarPath, serialized);
    }
  } catch {
    /* sidecar is an O(1) cache; loadWidgetSnapshot falls back to loadState */
  } finally {
    if (tempPath) {
      try {
        if (FileManager.existsSync(tempPath)) FileManager.removeSync(tempPath);
      } catch {
        /* ignore */
      }
    }
  }
}

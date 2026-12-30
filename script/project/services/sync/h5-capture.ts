/** Serialized H5 WebView controller and Cainiao / Kuaidi100 / JT H5 timeline capture helpers. */
import type { AbortSignal } from "scripting";
import { normalizeTimelineSlot, TIMELINE_SLOT } from "../timeline-slot";
import { resolveParcelCodeCarrier } from "../carrier-query";
import { parcelPrivacyExtension } from "../parcel-cloud-sync";
import { hasPddParcelSource } from "../platform-parcel-merge";
import { currentPlatformSession, pddQueryPhoneTails, platformSession } from "../platform-accounts";
import type { Shipment, TimelinePackage } from "../../models";
import { pddTimelineFromTraces } from "../platform-parcel-data";
import { refreshParcelDetailFields } from "../parcel-detail-fields";
import { primaryH5Provider } from "../jt-h5";
import { canReplaceQuery, detailTimelineComplete, queryProgress } from "../shipment-policy/quality";
import { loadOrderProjectionReference, loadShipmentRoute } from "../routes";
import { applySameSourceTimeline, displayWaybill, unprojectedAccountOrder, withFirstCainiaoDetailPolicy } from "../shipment-policy";
import { timedTracks, timelineLatestTrackAt } from "../status";
import { acquireRenewingDurableRefreshLease, type DurableRefreshLease } from "../refresh-runtime-state";
import { assertWithinDeadline, deadlineAfter, waitForRefresh } from "../deadline";
import { ACCOUNT_H5_BUDGET_MS } from "../account-sync-policy";
import { scrapeCainiaoH5Timeline, type CainiaoH5Diagnostics } from "../cainiao-h5";
import { scrapeWebTimeline, type WebTimelineDiagnostics } from "../web-timeline";
import {
  assertRefreshSignal,
  createSyncRuntimeState,
  isCainiaoAutomaticShipment,
  isJingDongAutomaticShipment,
  type H5Priority,
  type SyncRuntimeState,
  type ShipmentRefreshOptions,
} from "./shared";

export function storedCainiaoRoute(shipment: Shipment, now = Date.now()): string {
  if (
    !isCainiaoAutomaticShipment(shipment) ||
    shipment.route?.kind !== "cainiao"
  ) return "";
  return loadShipmentRoute(
    shipment.identity.id,
    shipment.route.source,
    now,
  );
}

const defaultH5RuntimeState = createSyncRuntimeState();

function releaseNextH5Waiter(runtimeState: SyncRuntimeState): void {
  const next = runtimeState.h5InteractiveWaiters.shift() ?? runtimeState.h5BackgroundWaiters.shift();
  if (next) next();
  else runtimeState.h5Active = false;
}

export async function withH5Controller<T>(
  runtimeState: SyncRuntimeState,
  capture: () => Promise<T>,
  deadlineAtMs = deadlineAfter(ACCOUNT_H5_BUDGET_MS),
  signal?: AbortSignal,
  priority: H5Priority = "interactive",
): Promise<T> {
  assertRefreshSignal(signal);
  assertWithinDeadline(deadlineAtMs);
  let acquired = false;
  if (!runtimeState.h5Active) {
    runtimeState.h5Active = true;
    acquired = true;
  } else {
    let waiter!: () => void;
    const queue = priority === "interactive"
      ? runtimeState.h5InteractiveWaiters
      : runtimeState.h5BackgroundWaiters;
    const turn = new Promise<void>((resolve) => {
      waiter = () => {
        acquired = true;
        resolve();
      };
      queue.push(waiter);
    });
    try {
      await waitForRefresh(turn, deadlineAtMs, signal);
    } catch (error) {
      const index = queue.indexOf(waiter);
      if (index >= 0) {
        queue.splice(index, 1);
      } else if (acquired) {
        releaseNextH5Waiter(runtimeState);
      }
      throw error;
    }
  }
  let durable: DurableRefreshLease | null = null;
  try {
    while (!durable) {
      assertRefreshSignal(signal);
      assertWithinDeadline(deadlineAtMs);
      durable = acquireRenewingDurableRefreshLease("detail:h5", deadlineAtMs - Date.now() + 1000);
      if (!durable) await waitForRefresh(new Promise<void>(resolve => setTimeout(resolve, 100)), deadlineAtMs, signal);
    }
    return await capture();
  } finally {
    durable?.release();
    releaseNextH5Waiter(runtimeState);
  }
}

function linkedPddSession(shipment: Shipment) {
  const pdd = shipment.identity.manuallyAdded && !shipment.identity.sender && shipment.pddImport;
  if (!pdd || !pdd.orderId || !/^[1-9][0-9]{0,19}$/.test(pdd.shippingId || "")) return;
  const session = platformSession("pinduoduo");
  return session && session.ownerKey === pdd.ownerKey ? session : undefined;
}

export function manualH5Step(shipment: Shipment, tryLinkedPdd: boolean) {
  if (tryLinkedPdd && linkedPddSession(shipment)) {
    return { h5Provider: TIMELINE_SLOT.PDD_H5, h5Stage: "detail_webview" } as const;
  }
  const h5Provider = primaryH5Provider(shipment.identity.courierCode);
  const h5Stage = h5Provider === "jt_h5" ? "jt_h5" : "kuaidi100_query";
  return { h5Provider, h5Stage } as const;
}

async function readLinkedPddTimeline(shipment: Shipment, session: NonNullable<ReturnType<typeof linkedPddSession>>,
  deadline: number, signal: AbortSignal | undefined,
  options: ShipmentRefreshOptions, beforeQuery?: () => void, attempted?: (authorized: boolean) => void) {
  const active = () => !signal?.aborted && Date.now() < deadline &&
    Boolean(currentPlatformSession("pinduoduo", session.generation));
  const waybill = displayWaybill(shipment);
  const fresh: TimelinePackage[] = [];
  await refreshParcelDetailFields(shipment, active, undefined, signal, options.trigger === "detail_pull", {
    start() {
      beforeQuery?.();
      options.onPddDetailRead?.();
      attempted?.(true);
    },
    observe(parcel) {
      const packet = pddTimelineFromTraces(waybill, shipment.identity.courierCode, shipment.identity.companyName,
        parcel.traces, Date.now(), shipment.identity.rawCourierCode);
      if (packet) fresh.push(packet);
    },
  });
  if (active()) return usablePddTimeline(shipment, fresh);
}

function usablePddTimeline(shipment: Shipment, fresh: readonly TimelinePackage[]) {
  // Only the current read may end this H5 round. Older same-source history cannot fill a missing collection.
  const previous = queryProgress(shipment, shipment.timeline);
  return fresh.find(packet => {
    const candidate = queryProgress(shipment, packet);
    return candidate && candidate.latest >= timelineLatestTrackAt(shipment.timeline) &&
      (!previous || canReplaceQuery(previous, candidate)) &&
      detailTimelineComplete(packet, shipment.timeline, packet.semantic, packet.statusEventAtMs || 0);
  });
}

export async function refreshWebTimeline(
  shipment: Shipment,
  deadlineAtMs?: number,
  observe?: (diagnostics: WebTimelineDiagnostics) => void,
  signal?: AbortSignal,
  onQueryAttempted?: (authorized: boolean) => void,
  boundPhoneTails: readonly string[] = [],
  beforeQuery?: () => void,
  runtimeState: SyncRuntimeState = defaultH5RuntimeState,
  options: ShipmentRefreshOptions & { pddTimeline?: TimelinePackage | null } = {},
): Promise<Shipment | null> {
  // Stage eligibility belongs to callers; an order number is never a K100 waybill.
  if (unprojectedAccountOrder(shipment)) return null;
  const now = Date.now();
  assertRefreshSignal(signal);
  assertWithinDeadline(deadlineAtMs);
  // PDD's own web fallback acquires the controller. Import passes its result, including a miss, exactly once.
  const session = linkedPddSession(shipment);
  let first: TimelinePackage | undefined;
  if (session) {
    if (options.pddTimeline === undefined) {
      const deadline = deadlineAtMs ?? deadlineAfter(ACCOUNT_H5_BUDGET_MS);
      first = await waitForRefresh(readLinkedPddTimeline(shipment, session, deadline, signal, options,
        beforeQuery, onQueryAttempted), deadline, signal);
    } else if (options.pddTimeline) first = usablePddTimeline(shipment, [options.pddTimeline]);
    assertRefreshSignal(signal);
    assertWithinDeadline(deadlineAtMs);
  }
  const timeline = first ?? await withH5Controller(runtimeState, () => {
    const pdd = shipment.identity.manuallyAdded && hasPddParcelSource(shipment) &&
      resolveParcelCodeCarrier(shipment.identity.courierCode, displayWaybill(shipment))?.requiresPhoneTail;
    const phones = pdd ? pddQueryPhoneTails(shipment.pddImport?.ownerKey || "", shipment.identity.phoneTail,
      boundPhoneTails, platformSession("pinduoduo"), [], parcelPrivacyExtension(shipment)) : boundPhoneTails;
    return scrapeWebTimeline({
      waybill: displayWaybill(shipment),
      courierCode: shipment.identity.courierCode,
      companyName: shipment.identity.companyName,
      phoneTail: pdd ? undefined : shipment.identity.phoneTail,
      phoneTails: phones,
      deadlineAtMs,
      signal,
      onQueryAttempted,
      beforeQuery,
    }, observe);
  }, deadlineAtMs, signal);
  if (!timeline) return null;
  const enriched = applySameSourceTimeline(shipment, timeline, now);
  const captured = enriched.manualTimelines?.find(candidate =>
    normalizeTimelineSlot(candidate.provider) === normalizeTimelineSlot(timeline.provider));
  // Provider results carry their own accumulated package, not a presentation with borrowed owner status.
  return captured ? { ...enriched, timeline: captured, sourceTimeline: null,
    manualTimelines: [captured] } : null;
}

export function storedJingDongProjectionRoute(
  shipment: Shipment,
  now = Date.now(),
): string {
  const source = shipment.identity.bindingSource;
  if (!isJingDongAutomaticShipment(shipment) || !source) return "";
  return loadOrderProjectionReference(shipment.identity.id, source, now);
}

export async function refreshCainiaoH5(
  shipment: Shipment,
  routeUrl: string,
  deadlineAtMs?: number,
  observe?: (diagnostics: CainiaoH5Diagnostics) => void,
  signal?: AbortSignal,
  onQueryAttempted?: (authorized: boolean) => void,
  beforeQuery?: () => void,
  runtimeState: SyncRuntimeState = defaultH5RuntimeState,
): Promise<Shipment | null> {
  assertRefreshSignal(signal);
  if (!isCainiaoAutomaticShipment(shipment) || !routeUrl) return null;
  const now = Date.now();
  const timeline = await withH5Controller(runtimeState, () => scrapeCainiaoH5Timeline({
    routeUrl,
    waybill: displayWaybill(shipment),
    courierCode: shipment.identity.courierCode,
    companyName: shipment.identity.companyName,
    deadlineAtMs,
    successAtMs: now,
    signal,
    onQueryAttempted,
    beforeQuery,
  }, observe), deadlineAtMs, signal);
  assertRefreshSignal(signal);
  if (!timeline || !timedTracks(timeline.tracks).length) return null;
  const merged = applySameSourceTimeline(shipment, timeline, now);
  return withFirstCainiaoDetailPolicy(shipment, merged, now);
}

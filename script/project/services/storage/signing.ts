import { internationalShipment } from "../international-records";
import type {
  PendingEnhancementUnsubscribe,
  PickupCodeRecord,
  Shipment,
  ShipmentNotificationEvent,
  PickupArtworkChoice,
  RawListStatusReading,
} from "../../models";
import {
  isConfirmedNoItemOrder,
  isHiddenCompletedOrderPlaceholder,
  isHiddenSignedShipment,
  isHiddenCancelledShipment,
  normalizeWaybill,
  parseProviderTime,
  shipmentPresentationStatus,
} from "../status";
import {
  displayWaybill,
  rawListCaptureCompletionAt,
  rawListStatus,
  staleStatusClockFor,
  type RawListStatus,
  unprojectedAccountOrder,
} from "../shipment-policy";
import { attachedShipmentIds, newlyAttachedOwners, shownOccupantOf } from "../waybill-ownership";
import { shipmentNotificationPresentation } from "../notification-events";
import { carrierAwaitingRecognition } from "../carrier-gate";
import { notificationEnabled } from "../notification-preferences";
import { newerWaybillReuseGeneration } from "../waybill-reuse";
import { signingPostedFor } from "../row-ledger";
import { checksum } from "./envelope";

export type RefreshNotificationContext = Readonly<{
  previousById: ReadonlyMap<string, Shipment>;
  batchId: string;
  /**
   * 用户 2026-09-25（两条合起来）：订单行投影后与同一运单的已有行合并的那一轮，通知判断改用被并入的运单行当
   * 「上一次状态」，并且只有展示状态变了才推；之后各轮照旧。Surviving row id → the absorbed automatic waybill
   * row ids of this round's list merges. The first of them in `previousById` is the row's baseline; with
   * none there the row keeps its own. Either way only a change of the presented status notifies.
   */
  orderMerges?: ReadonlyMap<string, readonly string[]>;
  /**
   * 4039 review (2026-12-08): absorbed row id → the row that took it over in this round (the account
   * list absorbing a manual or historical duplicate, a JD order projection absorbing a manual row). A held signing of
   * the absorbed row moves to that row and is released there (withAbsorbedSigningsReleased).
   */
  absorbedRows?: ReadonlyMap<string, string>;
}>;

export type StateSaveOptions = {
  notifyChanges?: boolean;
  context?: RefreshNotificationContext;
  acknowledgedId?: string;
  acknowledgedIds?: ReadonlySet<string>;
  deferredId?: string;
  /** 4039: the released signing that replaces the pending event of the same id, in place. */
  releasedEvent?: ShipmentNotificationEvent;
  enhancementUnsubscribe?: PendingEnhancementUnsubscribe;
  acknowledgedEnhancementUnsubscribeId?: string;
  forceSidecarPrune?: boolean;
  pickupArtworkChoice?: { key: string; value: PickupArtworkChoice };
  pickupCodeRecords?: readonly PickupCodeRecord[];
  pickupSyncBaselines?: ReadonlyMap<string, string>;
  deletedCloudPickups?: ReadonlySet<string>;
};

/**
 * 4039 review (2026-12-08): R1 detects the raw change, from every raw status input. The fingerprint of the stored row
 * the raw (unheld) list status and its clock are read from. That is every field but the ones no status reading uses:
 * the note, the pickup code, the update clock, the marker itself and the stored reading. So every package (status,
 * clock, nodes), the stored list package, the identity, the attached carrier's status (attachedCarrierStatus), the
 * sticky detail selection (detailSelection), the account record and status presentation, the sign-off latch and the
 * fallback and reuse markers all count, and so does any input a later rule adds. A capture clock counts only as the
 * one comparison the reading makes with it. Two rows with the same fingerprint read the same raw status, whatever a
 * presentation hold (the Cainiao aligned baseline, a JD review) shows, unless a clock on the row is later than now
 * (`clock`); a row whose fingerprint changed is read again (staleStatusClockFor), even when its shown status did not
 * change. Keys are sorted: a stored row comes back with sorted keys and a rebuilt one may not, and an unchanged row
 * must not be read again.
 */
function rawStatusFingerprint(shipment: Shipment, clock: ClockCheck): string {
  const { note: _note, pickup: _pickup, updatedAtMs: _updated, staleStatusClock: _marker, rawListStatus: _reading,
    ...inputs } = shipment;
  const completedAt = rawListCaptureCompletionAt(shipment);
  return JSON.stringify(inputs, (key, value: unknown) => {
    if (typeof value === "number") {
      if (value > clock.now && (key === "timeMs" || key.endsWith("AtMs"))) clock.after = true;
      // 4039 review (2026-12-08), saveState cost: a capture clock counts only as whether it is at or after the feed's completion, the
      // one comparison the list reading makes with it (rawListCaptureCompletionAt). A list round that refetches every
      // row moves every capture clock; the rows whose status inputs did not change then keep their stored reading.
      if (key === "successAtMs") return completedAt > 0 && value >= completedAt;
    } else if (typeof value === "string") {
      // Provider times sort as text; only a candidate is parsed, and one that cannot be read counts as later.
      if (value > clock.nowText && (key === "timeText" || key === "latestTimeText") &&
          !((parseProviderTime(value) ?? Number.POSITIVE_INFINITY) <= clock.now)) clock.after = true;
    } else if (value && typeof value === "object" && !Array.isArray(value)) {
      return Object.fromEntries(Object.keys(value).sort().map((name) => [name, (value as Record<string, unknown>)[name]]));
    }
    return value;
  });
}

/**
 * 4039 review (2026-12-08): whether a clock on a row is later than `now`. The selection a list reading
 * comes from compares clocks with the current time (a status, node or completion from the future is set aside until it
 * is due), so the same raw inputs can read differently later. A row with such a clock is read each time: its reading is
 * neither stored nor reused. `after` is set while the row's fingerprint is taken (rawStatusFingerprint).
 */
type ClockCheck = { readonly now: number; readonly nowText: string; after: boolean };

function clockCheck(now: number): ClockCheck {
  // parseProviderTime reads provider times as China time (UTC+8).
  return { now, nowText: new Date(now + 8 * 3_600_000).toISOString().slice(0, 19).replace("T", " "), after: false };
}

/**
 * The row's state as persisted just before this write, the one R1 and a held signing's B and B0 are read from (4039
 * review (2026-12-08): the same previous row for both). In a merge round it is the absorbed waybill row while that row
 * is still stored (B never comes from the older row the merge replaced, e.g. the order row it was absorbed into); once
 * an earlier checkpoint stored the merge, the row's own.
 */
function persistedPreviousRow(
  shipment: Shipment,
  previousById: ReadonlyMap<string, Shipment>,
  orderMerges: ReadonlyMap<string, readonly string[]> | undefined,
): Shipment | undefined {
  const absorbedId = orderMerges?.get(shipment.identity.id)?.find((id) => previousById.has(id));
  return (absorbedId && previousById.get(absorbedId)) || previousById.get(shipment.identity.id);
}

/** A 53-bit hash of a row's raw status inputs (cyrb53), for its stored list reading (4039 review (2026-12-08)). */
function rawInputsHash(fingerprint: string): string {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let index = 0; index < fingerprint.length; index++) {
    const code = fingerprint.charCodeAt(index);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/** The row's stored list reading, when it was taken from exactly these raw inputs and is well formed. */
function storedListReading(shipment: Shipment | undefined, inputs: string): RawListStatus | null | undefined {
  const reading = shipment?.rawListStatus;
  if (!reading || typeof reading !== "object" || reading.inputs !== inputs) return undefined;
  if (reading.semantic === undefined) return null;
  return typeof reading.semantic === "string" && Number.isFinite(reading.statusAtMs)
    ? { semantic: reading.semantic, statusAtMs: reading.statusAtMs as number } : undefined;
}

function listReadingRecord(inputs: string, reading: RawListStatus | null): RawListStatusReading {
  return reading ? { inputs, semantic: reading.semantic, statusAtMs: reading.statusAtMs } : { inputs };
}

/**
 * 4039 R1 (owner 2026-12-08, `四端一起改`): every save sets, keeps or drops each row's unchanged-clock marker against the
 * stored row of the same parcel (persistedPreviousRow; a reused number starts without one), on every write path (all
 * commit here). The check reads the raw list status before and after the write (staleStatusClockFor), not the shown
 * one: only rows whose raw status inputs changed (rawStatusFingerprint), or that carry a marker, are read again.
 * 4039 review (2026-12-08), saveState cost: the reading is stored with the saved row (Shipment.rawListStatus, keyed by a hash of
 * the inputs it was read from). The previous side comes from the stored row's reading while that row still has those
 * inputs, so a changed row is selected once per save, not twice. A row saved before this, or whose stored inputs differ
 * from its reading's, is selected as before. An unchanged row keeps the stored reading without being read.
 */
export function withStaleStatusClocks(
  shipments: readonly Shipment[],
  previousById: ReadonlyMap<string, Shipment>,
  reusedNumberRows: ReadonlySet<string>,
  orderMerges: ReadonlyMap<string, readonly string[]> | undefined,
): Shipment[] {
  // The time the selection reads clocks against (it reads Date.now()).
  const now = Date.now();
  return shipments.map((shipment) => {
    const persisted = reusedNumberRows.has(shipment.identity.id) ? undefined
      : persistedPreviousRow(shipment, previousById, orderMerges);
    const clock = clockCheck(now), persistedClock = clockCheck(now);
    const fingerprint = rawStatusFingerprint(shipment, clock);
    const persistedFingerprint = persisted && rawStatusFingerprint(persisted, persistedClock);
    const inputs = rawInputsHash(fingerprint);
    const unchanged = persistedFingerprint === fingerprint;
    // This row's reading: the one stored with these very inputs (on this row or the stored one), else read when needed.
    // None while a clock on the row is later than now (clockCheck).
    let reading = clock.after ? undefined : storedListReading(shipment, inputs);
    if (reading === undefined && unchanged && !clock.after) reading = storedListReading(persisted, inputs);
    const readNow = (): RawListStatus | null => reading === undefined ? (reading = rawListStatus(shipment)) : reading;
    // A row left unread keeps whatever it carried: a reading is only ever used once its inputs hash is checked.
    const keep = (row: Shipment): Shipment => {
      if (reading === undefined || clock.after) return row;
      const record = listReadingRecord(inputs, reading);
      const stored = row.rawListStatus;
      return stored && stored.inputs === record.inputs && stored.semantic === record.semantic &&
        stored.statusAtMs === record.statusAtMs ? row : { ...row, rawListStatus: record };
    };
    if (!shipment.staleStatusClock && !persisted?.staleStatusClock && (!persisted || unchanged)) return keep(shipment);
    const marker = staleStatusClockFor(persisted, shipment, {
      now: readNow(),
      before: () => {
        const stored = persisted && persistedFingerprint !== undefined && !persistedClock.after
          ? storedListReading(persisted, unchanged ? inputs : rawInputsHash(persistedFingerprint)) : undefined;
        return stored !== undefined ? stored : rawListStatus(persisted!);
      },
    });
    if (marker === shipment.staleStatusClock) return keep(shipment);
    if (marker) return keep({ ...shipment, staleStatusClock: marker });
    const { staleStatusClock: _dropped, ...rest } = shipment;
    return keep(rest);
  });
}

/** A held signing's own fields (4039): its baselines B and B0 and when its hold was created. */
export function signingHoldFields(event: ShipmentNotificationEvent): Partial<ShipmentNotificationEvent> {
  return {
    signingHeadlineAtMs: event.signingHeadlineAtMs,
    ...(event.signingHeadlineText ? { signingHeadlineText: event.signingHeadlineText } : {}),
    ...(typeof event.signingShownAtMs === "number" ? { signingShownAtMs: event.signingShownAtMs } : {}),
    ...(event.signingShownText ? { signingShownText: event.signingShownText } : {}),
    ...(event.signingHeldAtMs ? { signingHeldAtMs: event.signingHeldAtMs } : {}),
  };
}

/**
 * 4039 count-after-hold (4039 review (2026-12-08)): a queued signing that waits for a newer node records when this save
 * created its hold; an obligation that already has the time keeps it.
 */
export function withSigningHoldTime(event: ShipmentNotificationEvent, now: number): ShipmentNotificationEvent {
  return Number(event.signingHeadlineAtMs) > 0 && !(Number(event.signingHeldAtMs) > 0)
    ? { ...event, signingHeldAtMs: now } : event;
}

/** A queued signing that still waits under its 4039 hold (not released, not waiting for its carrier). */
export function heldSigningEvent(event: ShipmentNotificationEvent): boolean {
  return event.semantic === "COMPLETED" && Number(event.signingHeadlineAtMs) > 0 && !event.signingReleased &&
    !event.awaitingCarrier;
}

/**
 * 4039 review (2026-12-08): exactly one held signing per row. When a newer one is queued for the same
 * row (the row signed, went back and signed again before any drain retired the first), the older one is retired here
 * and logged (`retire`), never posted. Two held cards would each be counted alone and reset each other's per-episode
 * counter, so neither would reach its fallback, and both could be posted later. The newer one is the one whose hold
 * was created last (signingHeldAtMs), or the later one in the outbox; its episode starts its own counters. Released
 * cards are not holds and go out as stored.
 */
export function withOneHeldSigningPerRow(
  events: readonly ShipmentNotificationEvent[],
  retire: (event: ShipmentNotificationEvent) => void,
): ShipmentNotificationEvent[] {
  const newest = new Map<string, ShipmentNotificationEvent>();
  for (const event of events) {
    if (!heldSigningEvent(event)) continue;
    const kept = newest.get(event.shipmentId);
    if (!kept || (Number(event.signingHeldAtMs) || 0) >= (Number(kept.signingHeldAtMs) || 0)) {
      newest.set(event.shipmentId, event);
    }
  }
  if (newest.size === events.filter(heldSigningEvent).length) return [...events];
  return events.filter((event) => {
    if (!heldSigningEvent(event) || newest.get(event.shipmentId) === event) return true;
    retire(event);
    return false;
  });
}

/** A signing card a takeover moves (4039): one still held, or a release decided but not posted yet. */
function movableSigning(event: ShipmentNotificationEvent): boolean {
  return event.semantic === "COMPLETED" && (event.signingReleased === true || heldSigningEvent(event));
}

/**
 * 4039 review (2026-12-08), N1: each manual row this write hides behind an automatic row that now shows its number
 * (stored and listed before, when no automatic row showed the number; visibleShipments) → that row, when both stand
 * for the same parcel generation. Manual rows take no part in occupancy (T1–T7): a path that gives an order its number
 * without absorbing the manual row, such as the enhanced detail metadata (applyEnhancementMetadata), hides it so.
 */
function newlyHiddenManualOwners(previousShipments: readonly Shipment[],
  shipments: readonly Shipment[]): Map<string, string> {
  const owners = new Map<string, string>();
  const shownBy = (rows: readonly Shipment[]) => {
    const attached = attachedShipmentIds(rows);
    const shown = new Map<string, Shipment>();
    for (const row of rows) {
      if (row.identity.manuallyAdded || unprojectedAccountOrder(row) || internationalShipment(row) ||
          attached.has(row.identity.id)) continue;
      const bill = normalizeWaybill(displayWaybill(row));
      if (bill && !shown.has(bill)) shown.set(bill, row);
    }
    return shown;
  };
  const shown = shownBy(shipments);
  if (!shown.size) return owners;
  const shownBefore = shownBy(previousShipments);
  const listedBefore = new Set(previousShipments.filter((row) => row.identity.manuallyAdded &&
    !shownBefore.has(normalizeWaybill(displayWaybill(row)))).map((row) => row.identity.id));
  for (const row of shipments) {
    if (!row.identity.manuallyAdded || !listedBefore.has(row.identity.id)) continue;
    const owner = shown.get(normalizeWaybill(displayWaybill(row)));
    if (!owner || newerWaybillReuseGeneration(row, owner) || newerWaybillReuseGeneration(owner, row)) continue;
    owners.set(row.identity.id, owner.identity.id);
  }
  return owners;
}

/**
 * The rows this commit takes over (4039 review (2026-12-08)): the absorbed rows its context names, the rows it attaches
 * behind another row shown for their number (newlyAttachedOwners), and the manual rows it hides behind an automatic row
 * that now shows their number (newlyHiddenManualOwners, 2026-12-08), read only while a signing card can move.
 */
export function signingTakeovers(
  events: readonly ShipmentNotificationEvent[],
  previousShipments: readonly Shipment[],
  shipments: readonly Shipment[],
  absorbedRows: ReadonlyMap<string, string> | undefined,
): ReadonlyMap<string, string> | undefined {
  const movable = events.filter(movableSigning);
  if (!movable.length) return absorbedRows;
  const attached = newlyAttachedOwners(previousShipments, shipments);
  const manualIds = new Set(shipments.filter((row) => row.identity.manuallyAdded).map((row) => row.identity.id));
  const hidden = movable.some((event) => manualIds.has(event.shipmentId))
    ? newlyHiddenManualOwners(previousShipments, shipments) : undefined;
  if (!attached.size && !hidden?.size) return absorbedRows;
  return new Map([...(hidden || []), ...attached, ...(absorbedRows || [])]);
}

/** Why a takeover retires a signing card instead of moving it (4039 review (2026-12-08), N2 and C1). */
export type TakeoverRetireReason = "retired_not_shown" | "retired_not_signed" | "retired_signing_posted";

/**
 * 4039 review (2026-12-08), identity change: when a row's identity or ownership changes, its open hold or its release
 * decided but not posted yet moves to the row that now shows the parcel; it is never silently deleted (owner 2026-12-09,
 * 「按建议」: a held card keeps waiting there under its own rule and fallback, on every carrier). `takenOver` names each row whose parcel another row shows
 * from this commit on (taken-over id → that row, signingTakeovers): a row the commit absorbed
 * (RefreshNotificationContext.absorbedRows: the account list taking over a manual or historical duplicate, a JD order
 * projection taking over a manual row), one it attached behind the row shown for its number (an order projected onto
 * a number another row already shows, newlyAttachedOwners), or a manual row it hid behind an automatic row that now
 * shows its number (newlyHiddenManualOwners).
 * - When that row is shown and signed, an open hold moves there unreleased (same id and batch), so it keeps waiting
 *   under its own rule and fallback, on every carrier (owner 2026-12-09, 「按建议」); a decided release moves there as
 *   decided. When that row's carrier is not matched yet (T23), the
 *   moved card waits for it there (awaitingCarrier), and T23 posts it once the carrier is matched, rebuilt from that
 *   row as it is then (2026-12-08: left on the taken-over row, it was dropped with that row).
 * - 2026-12-08 (N2, the iOS review's rule for a held card whose row is not signed): when that row is not shown (gone,
 *   hidden, attached) or not signed, the card is retired explicitly with one log line, never posted with its queued
 *   text. That row's own signing card goes out under the normal rules when it signs.
 * - 2026-12-08 (C1): when that row already posted its signing card and has stayed signed since (row ledger,
 *   signingPostedFor), the moved card is retired with one log line, not posted again.
 * - 2026-12-08: when the row that took the parcel over is itself attached, the card goes on to the row shown for its
 *   number (shownOccupantOf), and the checks above read that row.
 * - 2026-12-08: when that row is signed and still holds its own signing card, the moved card merges into that hold:
 *   one card, posted under that row's own rule and its fallback.
 * Exactly one card: when the row already has a signing queued that is not held (released, queued without a hold, or
 * waiting for its carrier), that one is the card and the moved one is retired; a held signing of the row gives way to
 * the released one. The move follows the commit that took the row over only, never a waybill: a reused waybill is a
 * different parcel. `retire` logs each card it retires, against the row named when the taken-over row is gone.
 */
export function withAbsorbedSigningsReleased(
  events: readonly ShipmentNotificationEvent[],
  shipments: readonly Shipment[],
  previousShipments: readonly Shipment[],
  takenOver: ReadonlyMap<string, string> | undefined,
  now: number,
  retire: (event: ShipmentNotificationEvent, reason?: TakeoverRetireReason, row?: Shipment) => void,
  carried?: (fromRowId: string, event: ShipmentNotificationEvent) => void,
): ShipmentNotificationEvent[] {
  if (!takenOver?.size || !events.some((event) => movableSigning(event) && takenOver.has(event.shipmentId))) {
    return [...events];
  }
  const byId = new Map(shipments.map((shipment) => [shipment.identity.id, shipment]));
  const previousById = new Map(previousShipments.map((shipment) => [shipment.identity.id, shipment]));
  const attached = attachedShipmentIds(shipments);
  const moved = new Map<ShipmentNotificationEvent, ShipmentNotificationEvent>();
  const retired = new Map<ShipmentNotificationEvent, { reason: TakeoverRetireReason; row?: Shipment }>();
  for (const event of events) {
    const survivorId = movableSigning(event) ? takenOver.get(event.shipmentId) : undefined;
    if (survivorId === undefined) continue;
    const takenBy = byId.get(survivorId);
    const held = byId.get(event.shipmentId) ?? previousById.get(event.shipmentId);
    // 4039 review (2026-12-08): an absorbing row that is itself attached hands the card on to the row shown for its
    // number, so the checks below read that row.
    const survivor = takenBy && attached.has(takenBy.identity.id) ? shownOccupantOf(shipments, takenBy) : takenBy;
    if (!survivor || isHiddenSignedShipment(survivor, now) || isHiddenCancelledShipment(survivor, now) ||
        isConfirmedNoItemOrder(survivor) || isHiddenCompletedOrderPlaceholder(survivor) ||
        attached.has(survivor.identity.id) || survivor.identity.id === event.shipmentId) {
      retired.set(event, { reason: "retired_not_shown", row: survivor ?? takenBy ?? held });
      continue;
    }
    if (shipmentPresentationStatus(survivor).semantic !== "COMPLETED") {
      retired.set(event, { reason: "retired_not_signed", row: survivor });
      continue;
    }
    if (signingPostedFor(survivor.identity.id)) {
      retired.set(event, { reason: "retired_signing_posted", row: survivor });
      continue;
    }
    const awaitingCarrier = carrierAwaitingRecognition(survivor);
    // Owner 2026-12-09 (「按建议」): a held card moves unreleased and keeps waiting on that row under its own rule and
    // fallback, on every carrier (before, only an SF hold did; the others went out at once with the current headline).
    // A decided release moves as decided.
    moved.set(event, withCarrierHold({ ...event, shipmentId: survivor.identity.id }, awaitingCarrier));
  }
  if (!moved.size && !retired.size) return [...events];
  const queuedCard = (survivorId: string, except: ShipmentNotificationEvent) => events.some((other) =>
    other !== except && !moved.has(other) && !retired.has(other) && other.shipmentId === survivorId &&
    other.semantic === "COMPLETED" && !heldSigningEvent(other));
  // 4039 review (2026-12-08): the row that now shows the parcel holds its own signing card. The moved card merges into
  // that hold: one card, posted under that row's own rule and its fallback (SF: the same-state headline; otherwise
  // status-clock alignment), never at once with the headline the taken-over row held.
  const openHold = (survivorId: string, except: ShipmentNotificationEvent) => events.some((other) =>
    other !== except && !moved.has(other) && !retired.has(other) && other.shipmentId === survivorId &&
    heldSigningEvent(other));
  const releasedFor = new Set<string>();
  // Owner 2026-12-09 (「按建议」): an open hold that moves keeps the progress it has used (rows it came from).
  const carriedFrom = new Map<ShipmentNotificationEvent, string>();
  const kept: ShipmentNotificationEvent[] = [];
  for (const event of events) {
    const next = moved.get(event);
    const retiring = retired.get(event);
    if (retiring) {
      retire(event, retiring.reason, retiring.row);
    } else if (!next) {
      kept.push(event);
    } else if (queuedCard(next.shipmentId, event) || releasedFor.has(next.shipmentId) ||
        openHold(next.shipmentId, event)) {
      // Logged against the row that keeps the card: the taken-over row may be gone.
      retire(event, undefined, byId.get(next.shipmentId));
    } else {
      if (next.signingReleased) releasedFor.add(next.shipmentId);
      else if (heldSigningEvent(next)) carriedFrom.set(next, event.shipmentId);
      kept.push(next);
    }
  }
  const result = kept.filter((event) => {
    if (!releasedFor.has(event.shipmentId) || !heldSigningEvent(event)) return true;
    retire(event);
    return false;
  });
  for (const event of result) {
    const from = carriedFrom.get(event);
    if (from !== undefined) carried?.(from, event);
  }
  return result;
}

export function withCarrierHold(
  event: ShipmentNotificationEvent,
  hold: boolean,
): ShipmentNotificationEvent {
  if (Boolean(event.awaitingCarrier) === hold) return event;
  if (hold) return { ...event, awaitingCarrier: true };
  const { awaitingCarrier: _released, ...rest } = event;
  return rest;
}

/**
 * T23（用户 2026-09-26，跨端对齐裁决 #28）：挂起的通知（排队时承运商未对上）每次存盘结算一次。每行只留最早的一条；行没了、
 * 隐藏、挂靠或是空壳订单就丢；承运商仍未对上就继续挂着；对上了——这次存盘已给这行排了新事件就丢掉挂起的，否则按
 * 这一行现在的样子重新生成标题、正文、图标与状态再放行（通知开关看放行时的状态）。
 */
export function settleCarrierHolds(
  events: readonly ShipmentNotificationEvent[],
  shipments: readonly Shipment[],
  revision: number,
  now: number,
  freshEventShipmentIds: ReadonlySet<string>,
): ShipmentNotificationEvent[] {
  if (!events.some((event) => event.awaitingCarrier)) return [...events];
  const byId = new Map(shipments.map((shipment) => [shipment.identity.id, shipment]));
  const attached = attachedShipmentIds(shipments);
  const held = new Set<string>();
  const settled: ShipmentNotificationEvent[] = [];
  for (const event of events) {
    if (!event.awaitingCarrier) {
      settled.push(event);
      continue;
    }
    if (held.has(event.shipmentId)) continue;
    held.add(event.shipmentId);
    const shipment = byId.get(event.shipmentId);
    if (!shipment || isHiddenSignedShipment(shipment, now) || isConfirmedNoItemOrder(shipment) ||
        isHiddenCompletedOrderPlaceholder(shipment) ||
        attached.has(event.shipmentId)) continue;
    if (carrierAwaitingRecognition(shipment)) {
      settled.push(event);
      continue;
    }
    if (freshEventShipmentIds.has(event.shipmentId)) continue;
    const presentation = shipmentNotificationPresentation(shipment);
    const released = {
      ...presentation,
      ...(event.batchId ? { batchId: event.batchId } : {}),
      // 4039: a held signing keeps the headline it waits to pass, its B0 (rule a′) and the time its hold was created.
      ...(event.signingHeadlineAtMs && presentation.semantic === "COMPLETED"
        ? { signingHeadlineAtMs: event.signingHeadlineAtMs,
            ...(event.signingHeadlineText ? { signingHeadlineText: event.signingHeadlineText } : {}),
            ...(typeof event.signingShownAtMs === "number" ? { signingShownAtMs: event.signingShownAtMs } : {}),
            ...(event.signingShownText ? { signingShownText: event.signingShownText } : {}),
            ...(event.signingHeldAtMs ? { signingHeldAtMs: event.signingHeldAtMs } : {}) } : {}),
    };
    if (!notificationEnabled(released.semantic)) continue;
    settled.push({ ...released, id: checksum({ revision, event: released }) });
  }
  return settled;
}

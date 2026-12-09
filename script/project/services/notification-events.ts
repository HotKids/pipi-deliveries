import type { Shipment, ShipmentNotificationEvent, StatusSemantic } from "../models";
import { canonicalCarrierName, courierIconName } from "./carrier-presentation";
import {
  normalizedProjectedWaybill,
  parseProviderTime,
  shipmentPresentationStatus,
  timelineDisplayDetail,
  waybillSuffix,
} from "./status";
import {
  displayWaybill,
  headlineBaselineBefore,
  isFrozenSignedNotification,
  isShunFengSourceShipment,
  newerStoredNode,
  selectShipmentTimeline,
  shownHeadlineBaselineBefore,
  shownHeadlineNewerThan,
  storedSignedNode,
  type HeadlineBaseline,
} from "./shipment-policy";
import { notificationEnabled } from "./notification-preferences";

function notificationTitle(shipment: Shipment): string {
  const suffix = waybillSuffix(displayWaybill(shipment));
  const presentation = shipmentPresentationStatus(shipment);
  const meta = suffix
    ? `${suffix} · ${presentation.text}`
    : presentation.text;
  // 跨端对齐裁决 #35: an empty carrier reads 「快递」 in the title (display only).
  return `${canonicalCarrierName(shipment.identity.companyName)} ${meta}`.trim();
}

/**
 * The status the user sees (audit L2, adopted 2026-09-25; AGENTS §9 通知开关看用户看见的状态): the
 * same presentation as the list and the title, so an unprojected order the list shows as 已下单 uses
 * the 已下单 switch and its Worker order status moving from ORDERED to PICKED is not a change.
 */
function presentedSemantic(shipment: Shipment): string {
  return shipmentPresentationStatus(shipment).semantic;
}

/** Prefer structured status time, then the newest timed track. */
function notificationEventAt(shipment: Shipment): number {
  const statusAt = shipment.timeline.statusEventAtMs;
  if (typeof statusAt === "number" && Number.isFinite(statusAt) && statusAt > 0) {
    return statusAt;
  }
  let latest = 0;
  for (const track of shipment.timeline.tracks) {
    if (typeof track.timeMs === "number" && track.timeMs > latest) latest = track.timeMs;
  }
  return latest;
}

export function shipmentNotificationEvent(
  previous: Shipment | null,
  current: Shipment,
  /**
   * `statusChangeOnly`: the round in which a projected order row merged with an existing row of the
   * same waybill (user 2026-09-25) notifies only a change of the presented status; a newer event
   * with changed text alone does not.
   */
  rule: Readonly<{ statusChangeOnly?: boolean }> = {},
  /**
   * 4039 review (2026-12-08): the row as persisted just before this write. A held signing's B and B0 come from it,
   * not from a round's starting snapshot (`previous`), the same previous row R1 reads. Defaults to `previous`.
   */
  persisted: Shipment | null = previous,
): Omit<ShipmentNotificationEvent, "id"> | null {
  if (!previous || previous.timeline.provider === "pending") return null;
  if (isFrozenSignedNotification(previous, current)) return null;
  // Preferences and comparisons follow the visible status, including JD order completion.
  if (!notificationEnabled(presentedSemantic(current) as StatusSemantic)) return null;
  // Text-only rewrites of the same old event must not notify again.
  const statusChanged = presentedSemantic(previous) !== presentedSemantic(current);
  const visibleChanged =
    notificationTitle(previous) !== notificationTitle(current) ||
    previous.timeline.latestDetail !== current.timeline.latestDetail;
  // An event is newer only when the previous one has a known time: a timed rewrite of an untimed
  // version is the same event (Lite's strict reading, all four clients, user 2026-09-25; Fold7
  // re-notified six signed parcels that way on 2026-09-05).
  const previousEventAt = notificationEventAt(previous);
  const newerEvent = previousEventAt > 0 && notificationEventAt(current) > previousEventAt;
  if (!statusChanged && (rule.statusChangeOnly || !(visibleChanged && newerEvent))) return null;
  const event = shipmentNotificationPresentation(current);
  // 4039 R2 hold (owner 2026-12-08「建议都采纳」, `四端一起改`:
  // `所有来源的签收卡都先挂起，等轨迹里出现比签收前头条更新的节点再发`). The baseline before the change (v2, 4039 review
  // (2026-12-08): the latest of the headline shown, the status time and every stored node then, with the text of its
  // node) is recorded on the obligation; replay releases it on a stored node typed 已签收, on a list headline newer
  // than B0 (rule a′, B0 recorded with it), on a node newer than the baseline (rule N), or by the fallback.
  const before = persisted && persisted.timeline.provider !== "pending" ? persisted : previous;
  const baseline = statusChanged && event.semantic === "COMPLETED" ? headlineBaselineBefore(before) : { atMs: 0 };
  if (!(baseline.atMs > 0)) return event;
  const shown = shownHeadlineBaselineBefore(before);
  return { ...event, signingHeadlineAtMs: baseline.atMs, ...(baseline.text ? { signingHeadlineText: baseline.text } : {}),
    signingShownAtMs: shown.atMs, ...(shown.text ? { signingShownText: shown.text } : {}) };
}

/**
 * B0 of a held signing for release rule a′ (4039 review (2026-12-08)), or null where a′ does not apply: a hold stored
 * without B0, or an SF-source row, whose hold keeps the existing SF same-state and coarse-node rules unchanged (the
 * spec keeps SF rows on their current hold).
 */
export function signingShownBaseline(event: ShipmentNotificationEvent, shipment: Shipment): HeadlineBaseline | null {
  const atMs = event.signingShownAtMs;
  if (typeof atMs !== "number" || !Number.isFinite(atMs) || atMs < 0 || isShunFengSourceShipment(shipment)) return null;
  return { atMs, ...(event.signingShownText ? { text: event.signingShownText } : {}) };
}

/**
 * Rule a′ (4039 review (2026-12-08), after a and before b): the list headline shown now, as the display rules compute
 * it, is newer than B0 by rule N. The JD case: the list showed 08:02 派送中 while a union page already held an untyped
 * 11:12:23 已送达; the list turns 已签收 and the JD display rule shows 11:12:23, so the card goes out at once quoting it.
 * A stored node that is not the shown headline counts only under b, against B.
 */
export function shownHeadlineMovedPast(shipment: Shipment, shownBaseline: HeadlineBaseline | null): boolean {
  return shownBaseline !== null && shownHeadlineNewerThan(shipment, shownBaseline);
}

/**
 * The notification one row shows as it is now. A queued event whose carrier was still unmatched is rebuilt from
 * this once the carrier is known (T23, user 2026-09-26), so its title never carries a blank carrier.
 */
export function shipmentNotificationPresentation(
  current: Shipment,
): Omit<ShipmentNotificationEvent, "id"> {
  const iconName = courierIconName(
    current.identity.courierCode,
    current.identity.companyName,
    Boolean(current.identity.accountOrder && !normalizedProjectedWaybill(current.identity)),
  );
  return {
    shipmentId: current.identity.id,
    semantic: presentedSemantic(current) as StatusSemantic,
    title: notificationTitle(current),
    body: timelineDisplayDetail(selectShipmentTimeline(current)).trim() || "物流状态已更新",
    iconName: !iconName || iconName === "default" ? null : iconName,
  };
}

/**
 * What a released held signing says (4039 review (2026-12-08), baseline v2, for the owner's R2 hold
 * `等轨迹里出现比签收前头条更新的节点再发`): the row's current presentation, checked in the release order a′ → a → b:
 * (a′) the headline shown now when it is newer than B0 (`shownBaseline`, signingShownBaseline), even with a node typed
 * 已签收 elsewhere; otherwise quoting (a) the newest stored node typed 已签收 by the client's per-node reader; otherwise
 * (b) the headline shown now when it is newer than `baseline`, or else the newest stored node newer than it, from a
 * package the list headline may not use (an SF row's coarse nodes never); otherwise (c and d, the fallback) the
 * headline shown now. Only the notification changes; the list and widget headline stay.
 */
export function signingNotificationPresentation(
  current: Shipment,
  baseline: HeadlineBaseline,
  shownBaseline: HeadlineBaseline | null = null,
): Omit<ShipmentNotificationEvent, "id"> {
  const presentation = shipmentNotificationPresentation({ ...current, timeline: selectShipmentTimeline(current) });
  // a′ is checked before a (4039 review (2026-12-08)): the card body is the list headline when it moved past B0, even
  // with a node typed 已签收 elsewhere (2026-09-24 / 2026-10-08: card body = list headline).
  if (shownHeadlineMovedPast(current, shownBaseline)) return presentation;
  const signed = storedSignedNode(current);
  if (!signed && shownHeadlineNewerThan(current, baseline)) return presentation;
  const node = signed ?? newerStoredNode(current, baseline);
  if (!node) return presentation;
  const body = timelineDisplayDetail({ ...node.timeline, headlineDisplay: undefined,
    latestDetail: node.track.detail, latestTimeText: node.track.timeText }).trim();
  return body ? { ...presentation, body } : presentation;
}

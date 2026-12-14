import type { Shipment, StaleStatusClock, TimelinePackage, TrackNode } from "../../models";
import {
  latestTimelineTrackSemantic,
  isAccountUpdateSummary,
  isHeldTrack,
  parseProviderTime,
  timedTracks,
} from "../status";
import { statusAlignmentTimes } from "./refresh";
import { isShunFengSourceShipment } from "./timelines";
import type { ShipmentSelectionEvidence } from "./status";
import {
  selectShipmentTimeline,
  storedNodePackages,
  newsPackages,
  withoutForcedCompletion,
  selectUnalignedShipmentTimeline,
} from "./selection";
import {
  coarseFallbackAttemptFinished,
  coarseAlignmentPackage,
  type HeadlineBaseline,
  nodeAt,
  nodeNewerThanHeadline,
  newestFirstTracks,
  staleStatusClockMatches,
  type RawListStatus,
} from "./alignment";
import { withoutTemporaryReviews } from "./quality";

/** A stored node and the package that holds it. */
export type StoredHeadlineNode = Readonly<{ timeline: TimelinePackage; track: TrackNode }>;

/** A real node: timed, not an update summary, not a held Watch scan; each package in its newest-first order. */
function storedNodes(packages: readonly TimelinePackage[]): StoredHeadlineNode[] {
  return packages.flatMap(timeline => timedTracks([...newestFirstTracks(timeline.tracks)])
    .filter(track => !isAccountUpdateSummary(track.detail) && !isHeldTrack(track)).map(track => ({ timeline, track })));
}

/** The newest node; equal times keep package order, then each package's own newest-first order. */
function newestStoredNode(nodes: readonly StoredHeadlineNode[]): StoredHeadlineNode | null {
  return nodes.reduce<StoredHeadlineNode | null>((latest, node) =>
    !latest || node.track.timeMs! > latest.track.timeMs! ? node : latest, null);
}

/**
 * Baseline v2 (4039 review (2026-12-08), all four clients, reading the owner's R2 hold
 * `等轨迹里出现比签收前头条更新的节点再发`: 出现 is a node that appears after the change, so a node the row already held is
 * not news). For a change from `previous`,
 * B is the latest of the headline shown before it, the status time before it (only a positive clock no later than
 * `now`, the freshness rule: a future clock is left out, never clamped to now) and the newest real node of any stored
 * package before it. Its text is that of the node at B, the
 * shown headline's on a tie; there is none when B is the status time with no node. The held signing and the R1 marker
 * both use it.
 */
export function headlineBaselineBefore(previous: Shipment, now = Date.now()): HeadlineBaseline {
  const { shownAt, shownText, statusAt } = shownHeadlineAndStatusBefore(previous, now);
  const newest = newestStoredNode(storedNodes(storedNodePackages(previous)));
  const atMs = Math.max(shownAt, statusAt, newest?.track.timeMs || 0);
  if (!(atMs > 0)) return { atMs: 0 };
  const text = shownText && shownAt === atMs ? shownText
    : newest && newest.track.timeMs === atMs ? newest.track.detail : "";
  return text ? { atMs, text } : { atMs };
}

/**
 * B0 for release rule a′ (4039 review (2026-12-08), keeping the owner's 2026-09-24 JD rule that the 转为已签收 card's
 * body matches the list headline, and the 10-01 handover): the latest of the headline shown before the change and the status time then (a clock
 * later than `now` is left out, as for B). Unlike B (headlineBaselineBefore) it reads no stored node. Its node is the
 * headline shown before; it has no text when B0 is the status time alone.
 */
export function shownHeadlineBaselineBefore(previous: Shipment, now = Date.now()): HeadlineBaseline {
  const { shownAt, shownText, statusAt } = shownHeadlineAndStatusBefore(previous, now);
  const atMs = Math.max(shownAt, statusAt);
  if (!(atMs > 0)) return { atMs: 0 };
  return shownText && shownAt === atMs ? { atMs, text: shownText } : { atMs };
}

/** The headline shown before a change (its text only when it is a real node) and the list status time then. */
function shownHeadlineAndStatusBefore(previous: Shipment, now: number) {
  const shownAt = parseProviderTime(previous.timeline.latestTimeText || "") || 0;
  const detail = String(previous.timeline.latestDetail || "");
  const shownText = detail && !isAccountUpdateSummary(detail) ? detail : "";
  const list = selectUnalignedShipmentTimeline(withoutTemporaryReviews(withoutForcedCompletion(previous)));
  // 4039 review (2026-12-08): the existing freshness rule, only positive accepted clocks no later than the current
  // time. A status clock in the future is left out, not clamped to now: clamping would raise B to now and hold the
  // card until the fallback.
  const clock = Number(list.statusEventAtMs) || 0;
  const statusAt = clock > 0 && clock <= now ? clock : 0;
  return { shownAt, shownText, statusAt };
}

/**
 * Packages whose nodes may prove a signing (rule b). The SF coarse rules apply where they already exclude nodes: an SF
 * row's coarse packages count only once its coarse-node fallback is open (a finished attempt of its group).
 */
function signingEvidencePackages(shipment: Shipment): TimelinePackage[] {
  const packages = storedNodePackages(shipment);
  if (!isShunFengSourceShipment(shipment)) return packages;
  const times = statusAlignmentTimes(shipment);
  if (times && coarseFallbackAttemptFinished(shipment.identity.id, times)) return packages;
  return packages.filter(timeline => !coarseAlignmentPackage(shipment, timeline));
}

/**
 * Rule a (4039 review (2026-12-08)): the newest stored node whose own structured status is 已签收. It proves the
 * signing, so a held signing goes out at once quoting it, whenever it arrived. A node's own status is the client's
 * existing per-node reader (the 10-08 definition: latestTimelineTrackSemantic, which
 * reads the Worker projection, the raw status codes, JT labels and account states), not the Worker projection alone.
 */
export function storedSignedNode(shipment: Shipment): StoredHeadlineNode | null {
  return newestStoredNode(storedNodes(signingEvidencePackages(shipment))
    .filter(node => latestTimelineTrackSemantic([node.track]) === "COMPLETED"));
}

/**
 * Rule b: the newest node of any stored package that is newer than the baseline by rule N (4039 review (2026-12-08):
 * every stored timeline counts, shown by the list or not; an SF row's coarse nodes do not, newsPackages).
 */
export function newerStoredNode(shipment: Shipment, baseline: HeadlineBaseline): StoredHeadlineNode | null {
  return newestStoredNode(storedNodes(newsPackages(shipment))
    .filter(node => nodeNewerThanHeadline(node.timeline, node.track, baseline)));
}

/**
 * Whether the headline shown now is newer than the baseline (rule N): later by its own time, or at the same time
 * and listed ahead of the baseline's node in a timeline of the row that holds both. An SF row's coarse headline (its
 * coarse-node fallback) is never news.
 */
export function shownHeadlineNewerThan(shipment: Shipment, baseline: HeadlineBaseline): boolean {
  const evidence: ShipmentSelectionEvidence = {
    historyProvider: "none", headlineProvider: "none", statusProvider: "none", selectionReason: "source_policy",
  };
  const shown = selectShipmentTimeline(shipment, evidence);
  if (isShunFengSourceShipment(shipment) && coarseAlignmentPackage(shipment, { provider: evidence.headlineProvider })) {
    return false;
  }
  const shownAt = parseProviderTime(shown.latestTimeText || "") || 0;
  if (shownAt !== baseline.atMs) return shownAt > baseline.atMs;
  return newsPackages(shipment).some(timeline => timedTracks(timeline.tracks).some(track =>
    track.detail === shown.latestDetail && nodeAt(track, shownAt) && nodeNewerThanHeadline(timeline, track, baseline)));
}

/**
 * Whether a held signing may go out on news (4039, baseline v2): a stored node typed 已签收 (rule a), or the headline
 * shown now or a node of any stored package newer than the baseline (rule b, by rule N). Otherwise only the fallback
 * releases it.
 */
export function signingNewerNodeArrived(shipment: Shipment, baseline: HeadlineBaseline): boolean {
  return storedSignedNode(shipment) !== null || shownHeadlineNewerThan(shipment, baseline) ||
    newerStoredNode(shipment, baseline) !== null;
}

/**
 * The list status and clock alignment compares, without the sign-off latch and temporary JD reviews; null when the list
 * has no structured status to compare (unknown or cancelled). Storage keeps this reading on the saved row
 * (Shipment.rawListStatus), so the next save need not select the previous row's list again (4039 review (2026-12-08)).
 */
export function rawListStatus(input: Shipment): RawListStatus | null {
  const shipment = withoutTemporaryReviews(withoutForcedCompletion(input));
  const list = selectUnalignedShipmentTimeline(shipment);
  if (list.structuredStatus !== true || list.semantic === "UNKNOWN" || list.semantic === "CANCELLED") return null;
  return { semantic: list.semantic, statusAtMs: list.statusEventAtMs || 0 };
}

/** The row as it reads without the 4039 marker: what a rule the marker must not change is judged on. */
export function withoutStaleStatusClock(shipment: Shipment): Shipment {
  if (!shipment.staleStatusClock) return shipment;
  const { staleStatusClock: _marker, ...rest } = shipment;
  return rest;
}

/**
 * 4039 R1 (owner 2026-12-08「建议都采纳」, `四端一起改`:
 * `状态变了、状态时间没动时，按状态时间未知处理，算作对不上，触发强刷，每组最多 3 次`). Each save calls this with the
 * stored row and the row being saved (no previous row for a new parcel or a reused number). A change of the list
 * status at the same clock records the baseline before it (B and the text of its node, headlineBaselineBefore). The
 * marker stays while the status and clock stay and no node of a stored package is newer than B by rule N
 * (nodeNewerThanHeadline, owner 2026-12-08 22:40「采纳」); a moved clock or a newer node drops it. It never supplies a
 * status time and does not change display.
 * Parity rule (4039 review (2026-12-08), all four clients): the same clock means equal and > 0 on both sides. A status
 * that never had a time (0 → 0) or lost it (T → 0) is not R1; the missing-clock rules apply, and a signing is still
 * held.
 */
export function staleStatusClockFor(previous: Shipment | undefined, current: Shipment,
  readings: Readonly<{
    /** The current row's rawListStatus, when the caller has read it. */
    now?: RawListStatus | null;
    /** The previous row's rawListStatus; storage passes the reading stored with that row (4039 review (2026-12-08)). */
    before?: () => RawListStatus | null;
  }> = {},
): StaleStatusClock | undefined {
  const now = readings.now !== undefined ? readings.now : rawListStatus(current);
  if (!now) return undefined;
  // The same stored node set the held signing reads as news (newsPackages: an SF row's coarse nodes do not count),
  // read only when a marker's status and clock still match.
  let scanned: readonly TimelinePackage[] | undefined;
  const packages = () => scanned ??= newsPackages(current);
  const carried = previous?.staleStatusClock ?? current.staleStatusClock;
  if (carried && staleStatusClockMatches(carried, now, packages)) return carried;
  if (!previous) return undefined;
  const before = readings.before ? readings.before() : rawListStatus(previous);
  const clock = now.statusAtMs;
  if (!before || before.semantic === now.semantic || !(clock > 0) || before.statusAtMs !== clock) return undefined;
  // An older node the row already had is not news (baseline v2): only a node newer than B by rule N clears it.
  const baseline = headlineBaselineBefore(previous);
  const marker: StaleStatusClock = { semantic: now.semantic, statusAtMs: clock,
    headlineAtMs: baseline.atMs, ...(baseline.text ? { headlineText: baseline.text } : {}) };
  return staleStatusClockMatches(marker, now, packages) ? marker : undefined;
}

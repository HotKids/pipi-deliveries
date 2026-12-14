import { withSharedFileTransaction } from "../shared-file-transaction";
import type { AppState, ShipmentNotificationEvent } from "../../models";
import { type LoadedStateSnapshot, loadStateSnapshot, saveStateAndPrune } from "./transaction";

export function acknowledgeShipmentNotification(
  eventId: string,
  now = Date.now(),
  prior?: LoadedStateSnapshot,
): AppState {
  return acknowledgeShipmentNotificationsSnapshot([eventId], now, prior).state;
}

export function acknowledgeShipmentNotificationsSnapshot(
  eventIds: readonly string[],
  now = Date.now(),
  prior?: LoadedStateSnapshot,
): LoadedStateSnapshot {
  if (!eventIds.length) return loadStateSnapshot(now, prior);
  const targetIds = new Set(eventIds);
  return withSharedFileTransaction(() => {
    const loaded = loadStateSnapshot(now, prior);
    const state = loaded.state;
    if (!state.pendingNotifications?.some((event) => targetIds.has(event.id))) return loaded;
    const saved = saveStateAndPrune(
      state,
      now,
      eventIds.length === 1 ? { acknowledgedId: eventIds[0] } : { acknowledgedIds: targetIds },
      state,
    );
    return { state: saved.state, ...(saved.verified ? { verified: saved.verified } : {}) };
  });
}

export function deferShipmentNotification(
  eventId: string,
  now = Date.now(),
  prior?: LoadedStateSnapshot,
): AppState {
  return deferShipmentNotificationSnapshot(eventId, now, prior).state;
}

export function deferShipmentNotificationSnapshot(
  eventId: string,
  now = Date.now(),
  prior?: LoadedStateSnapshot,
): LoadedStateSnapshot {
  return withSharedFileTransaction(() => {
    const loaded = loadStateSnapshot(now, prior);
    const state = loaded.state;
    if (!state.pendingNotifications?.some((event) => event.id === eventId)) return loaded;
    const saved = saveStateAndPrune(state, now, { deferredId: eventId }, state);
    return { state: saved.state, ...(saved.verified ? { verified: saved.verified } : {}) };
  });
}

/**
 * 4039 review (2026-12-08): stores a released signing's card in place of its pending event before it is posted, so a
 * failed post or an ended process replays the same card. Nothing happens when the event is gone.
 */
export function releaseShipmentNotificationSnapshot(
  released: ShipmentNotificationEvent,
  now = Date.now(),
  prior?: LoadedStateSnapshot,
): LoadedStateSnapshot {
  return withSharedFileTransaction(() => {
    const loaded = loadStateSnapshot(now, prior);
    const state = loaded.state;
    if (!state.pendingNotifications?.some((event) => event.id === released.id &&
        event.shipmentId === released.shipmentId)) return loaded;
    const saved = saveStateAndPrune(state, now, { releasedEvent: released }, state);
    return { state: saved.state, ...(saved.verified ? { verified: saved.verified } : {}) };
  });
}

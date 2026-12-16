package me.pipi.deliveries.data;

import me.pipi.deliveries.model.ExpressItem;
import me.pipi.deliveries.model.ExpressQueryResult;
import me.pipi.deliveries.model.StatusSemantic;

/** Time-based visibility rules shared by the app list and its local detail cache. */
final class ExpressVisibilityPolicy {
    static final long SIGNED_VISIBLE_MS = 14L * 24L * 60L * 60L * 1000L;
    static final long SIGNED_DELETE_MS = SIGNED_VISIBLE_MS + 7L * 24L * 60L * 60L * 1000L;
    static final long CANCELLED_VISIBLE_MS = 4L * 60L * 60L * 1000L;

    private ExpressVisibilityPolicy() {}

    static boolean isExpired(ExpressItem item, long now) {
        return expiredForProcessing(item, now) || hiddenWhileActive(item, now);
    }

    static boolean expiredForProcessing(ExpressItem item, long now) {
        if (item == null) return false;
        if (item.semantic == StatusSemantic.CANCELLED) return cancelledExpired(item, now);
        if (!hasSigning(item)) return false;
        long event = ExpressLifecycleTimes.signedAt(item, null, now);
        return event > 0L && now - event >= SIGNED_VISIBLE_MS;
    }

    // An active parcel outside the display window can still receive a new event.
    static boolean hiddenWhileActive(ExpressItem item, long now) {
        if (item == null || item.semantic == StatusSemantic.CANCELLED || hasSigning(item)) return false;
        long event = ExpressLifecycleTimes.displayedOrStatusAt(item.latestTime, item.statusEventTime, now);
        return event > 0L && now - event >= SIGNED_VISIBLE_MS;
    }

    static boolean isHiddenSigned(ExpressItem item, long now) {
        return item != null && item.semantic != StatusSemantic.CANCELLED
                && hasSigning(item)
                && expiredForProcessing(item, now);
    }

    static boolean shouldDelete(ExpressItem item, long now) {
        if (item == null) return false;
        if (item.semantic == StatusSemantic.CANCELLED) return cancelledExpired(item, now);
        if (!hasSigning(item)) return false;
        long signedAt = ExpressLifecycleTimes.signedAt(item, null, now);
        return signedAt > 0L && now - signedAt >= SIGNED_DELETE_MS;
    }

    private static boolean hasSigning(ExpressItem item) {
        return item.signedRetainedAt > 0L || item.semantic == StatusSemantic.COMPLETED;
    }

    private static boolean cancelledExpired(ExpressItem item, long now) {
        long cancelledAt = ExpressLifecycleTimes.displayedOrStatusAt(item.latestTime, item.statusEventTime, now);
        return cancelledAt > 0L && now - cancelledAt >= CANCELLED_VISIBLE_MS;
    }

    /** New automatic discoveries remain cacheable until the signed deletion deadline. */
    static boolean isExpiredResult(ExpressQueryResult result, long now) {
        if (result == null) return false;
        if (result.semantic == StatusSemantic.COMPLETED) {
            long signedAt = ExpressLifecycleTimes.signedAt(null, result, now);
            return signedAt > 0L && now - signedAt >= SIGNED_DELETE_MS;
        }
        if (result.semantic == StatusSemantic.CANCELLED) {
            long cancelledAt = ExpressLifecycleTimes.displayedOrStatusAt(
                    result.latestTime, result.statusEventTime, now);
            return cancelledAt > 0L && cancelledAt <= now
                    && now - cancelledAt >= CANCELLED_VISIBLE_MS;
        }
        return false;
    }
}

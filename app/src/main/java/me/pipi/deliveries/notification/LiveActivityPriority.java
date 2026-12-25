package me.pipi.deliveries.notification;

/**
 * Cross-type display priority for active live activities (owner 2026-12-25: 5/1/6/3/4/7/8/9/2/10).
 *
 * <p>Live activities are never demoted to ordinary notifications. Lower rank values represent
 * higher priority; {@link #sortKey()} orders cards monotonically within NotificationManager while
 * {@link PromotedNotificationPublisher} re-asserts higher-priority active cards after lower ones.</p>
 */
public enum LiveActivityPriority {
    /** Active food delivery (non-terminal Meituan / Taobao Flash Buy). */
    TAKEOUT_ACTIVE(1, "live_01"),
    /** Active ride-hailing trip (pickup or in trip). */
    TAXI(2, "live_02"),
    /** Movie ticket live activity. */
    MOVIE(3, "live_03"),
    /** Flight or rail trip live activity. */
    TRIP(4, "live_04"),
    /** In-store meal pickup code. */
    PICKUP(5, "live_05"),
    /** Express aggregate waiting for pickup. */
    EXPRESS_PICKUP(6, "live_06"),
    /** Parcel handoff / drop-off code. */
    EXPRESS_HANDOFF(7, "live_07"),
    /** Express aggregate in delivery or waiting for courier pickup. */
    EXPRESS_DELIVERY(8, "live_08"),
    /** Red (highest severity) weather warning. */
    WEATHER_RED(9, "live_09"),
    /** Blue / yellow / orange weather warnings and terminal takeout receipts. */
    LOWEST(10, "live_10");

    private final int rank;
    private final String sortKey;

    LiveActivityPriority(int rank, String sortKey) {
        this.rank = rank;
        this.sortKey = sortKey;
    }

    public int rank() {
        return rank;
    }

    public String sortKey() {
        return sortKey;
    }

    public boolean outranks(LiveActivityPriority other) {
        return other != null && this.rank < other.rank;
    }
}

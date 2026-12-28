package me.pipi.deliveries.notification;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import android.Manifest;
import android.app.Application;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.content.Context;
import android.os.Build;
import android.service.notification.StatusBarNotification;

import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.RunnableScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicLong;

import org.junit.After;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.Shadows;
import org.robolectric.annotation.Config;
import org.robolectric.annotation.Implementation;
import org.robolectric.annotation.Implements;
import org.robolectric.shadows.ShadowNotificationManager;
import org.robolectric.shadows.ShadowSystemClock;
import org.robolectric.util.ReflectionHelpers;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 36, application = Application.class,
        shadows = {LiveActivityPriorityTest.RecordingNotificationManager.class})
public final class LiveActivityPriorityTest {
    private static final String CHANNEL = "priority_live_test";
    private static final List<Integer> NOTIFY_ORDER = new ArrayList<>();
    private static int activeReads;
    private static boolean activeReadUnavailable;
    private static int rejectedId;


    @Implements(NotificationManager.class)
    public static class RecordingNotificationManager extends ShadowNotificationManager {
        @Override
        @Implementation
        public StatusBarNotification[] getActiveNotifications() {
            activeReads++;
            if (activeReadUnavailable) throw new IllegalStateException("Unavailable");
            return super.getActiveNotifications();
        }

        @Override
        @Implementation
        protected void notify(String tag, int id, Notification notification) {
            if (id == rejectedId) throw new IllegalStateException("synthetic rejection");
            NOTIFY_ORDER.add(id);
            super.notify(tag, id, notification);
        }
    }

    private Application context;
    private NotificationManager manager;
    private AtomicLong now;

    @Before
    public void setUp() {
        activeReads = 0;
        activeReadUnavailable = false;
        rejectedId = -1;
        NOTIFY_ORDER.clear();
        context = RuntimeEnvironment.getApplication();
        Shadows.shadowOf(context).grantPermissions(Manifest.permission.POST_NOTIFICATIONS);
        ReflectionHelpers.setStaticField(Build.class, "MANUFACTURER", "Google");
        SamsungNowBarCompat.resetCacheForTest();
        NotificationDismissalStore.clearAll(context);
        now = new AtomicLong(1_000_000L);
        PromotedNotificationPublisher.setClockForTest(now::get);
        manager = context.getSystemService(NotificationManager.class);
        manager.cancelAll();
        manager.createNotificationChannel(
                new NotificationChannel(CHANNEL, "Live", NotificationManager.IMPORTANCE_DEFAULT));
    }

    @After
    public void tearDown() {
        PromotedNotificationPublisher.setClockForTest(null);
        NotificationDismissalStore.clearAll(context);
        if (manager != null) manager.cancelAll();
    }

    @Test
    public void priorityOrderMatchesOwnerDecision51634789210() {
        LiveActivityPriority[] expected = {
                LiveActivityPriority.TAKEOUT_ACTIVE,
                LiveActivityPriority.TAXI,
                LiveActivityPriority.MOVIE,
                LiveActivityPriority.TRIP,
                LiveActivityPriority.PICKUP,
                LiveActivityPriority.EXPRESS_PICKUP,
                LiveActivityPriority.EXPRESS_HANDOFF,
                LiveActivityPriority.EXPRESS_DELIVERY,
                LiveActivityPriority.WEATHER_RED,
                LiveActivityPriority.LOWEST,
        };
        for (int i = 0; i < expected.length; i++) {
            assertEquals(i + 1, expected[i].rank());
            assertEquals(String.format("live_%02d", i + 1), expected[i].sortKey());
            if (i > 0) {
                assertTrue(expected[i - 1].outranks(expected[i]));
                assertFalse(expected[i].outranks(expected[i - 1]));
                assertTrue(expected[i - 1].sortKey().compareTo(expected[i].sortKey()) < 0);
            }
        }
    }

    @Test
    public void lowerPriorityPostNeverDemotesAndReassertsHigherPriorityCardsLast() {
        enableSamsungProbes();
        NotificationKey takeoutKey = NotificationKey.singleton("takeout.live", 101);
        NotificationKey taxiKey = NotificationKey.singleton("taxi.live", 102);
        NotificationKey weatherKey = NotificationKey.singleton("weather.alert", 103);

        Notification takeout = buildLive(takeoutKey, "Takeout", "10m",
                LiveActivityPriority.TAKEOUT_ACTIVE, 600_000L);
        Notification taxi = buildLive(taxiKey, "Taxi", "3m",
                LiveActivityPriority.TAXI, 600_000L);
        Notification weather = buildLive(weatherKey, "Weather", "Blue",
                LiveActivityPriority.LOWEST, 600_000L);
        Notification takeoutNowBar = SamsungNowBarCompat.nowBarCandidate(
                takeout, "10m", "Takeout", "10m");
        Notification taxiNowBar = SamsungNowBarCompat.nowBarCandidate(
                taxi, "3m", "Taxi", "3m");
        Notification weatherNowBar = SamsungNowBarCompat.nowBarCandidate(
                weather, "Blue", "Weather", "Blue");

        PromotedNotificationPublisher.post(context, manager, takeoutKey, takeout, takeout,
                takeoutNowBar, LiveActivityPriority.TAKEOUT_ACTIVE);
        now.addAndGet(100L);
        PromotedNotificationPublisher.post(context, manager, taxiKey, taxi, taxi,
                taxiNowBar, LiveActivityPriority.TAXI);
        now.addAndGet(100L);
        NOTIFY_ORDER.clear();

        PromotedNotificationPublisher.post(context, manager, weatherKey, weather, weather,
                weatherNowBar, LiveActivityPriority.LOWEST);

        // Weather is posted first, then Taxi (rank 2), then Takeout (rank 1) very last.
        assertEquals(List.of(103, 102, 101), NOTIFY_ORDER);

        for (int id : List.of(101, 102, 103)) {
            Notification posted = Shadows.shadowOf(manager).getNotification(id);
            assertNotNull("notification " + id + " must stay posted", posted);
            assertTrue("notification " + id + " must remain promoted",
                    posted.extras.getBoolean("android.requestPromotedOngoing", false));
            assertEquals("samsung Now Bar must remain enabled for " + id,
                    1, posted.extras.getInt("android.ongoingActivityNoti.style", 0));
        }
        assertEquals("live_01", Shadows.shadowOf(manager).getNotification(101).getSortKey());
        assertEquals("live_02", Shadows.shadowOf(manager).getNotification(102).getSortKey());
        assertEquals("live_10", Shadows.shadowOf(manager).getNotification(103).getSortKey());
    }

    @Test
    public void dismissedExpiredAndRemovedHigherCardsArePrunedWithoutResurrection() {
        NotificationKey dismissedKey = NotificationKey.singleton("taxi.live", 201);
        NotificationKey expiredKey = NotificationKey.singleton("movie.live", 202);
        NotificationKey removedKey = NotificationKey.singleton("trip.live", 203);
        NotificationKey livePickupKey = NotificationKey.singleton("pickup.live", 204);
        NotificationKey weatherKey = NotificationKey.singleton("weather.alert", 205);

        Notification dismissed = buildLive(dismissedKey, "Taxi", "3m",
                LiveActivityPriority.TAXI, 600_000L);
        Notification expired = buildLive(expiredKey, "Movie", "10m",
                LiveActivityPriority.MOVIE, 5_000L);
        Notification removed = buildLive(removedKey, "Trip", "30m",
                LiveActivityPriority.TRIP, 600_000L);
        Notification pickup = buildLive(livePickupKey, "Pickup", "A01",
                LiveActivityPriority.PICKUP, 600_000L);
        Notification weather = buildLive(weatherKey, "Weather", "Blue",
                LiveActivityPriority.LOWEST, 600_000L);

        PromotedNotificationPublisher.post(context, manager, dismissedKey, dismissed, dismissed,
                null, LiveActivityPriority.TAXI);
        PromotedNotificationPublisher.post(context, manager, expiredKey, expired, expired,
                null, LiveActivityPriority.MOVIE);
        PromotedNotificationPublisher.post(context, manager, removedKey, removed, removed,
                null, LiveActivityPriority.TRIP);
        PromotedNotificationPublisher.post(context, manager, livePickupKey, pickup, pickup,
                null, LiveActivityPriority.PICKUP);

        // Simulate user swipe on Taxi, external removal of Trip, and expiry of Movie.
        manager.cancel(dismissedKey.id);
        PromotedNotificationPublisher.onUserDismissed(dismissedKey);
        manager.cancel(removedKey.id);
        now.addAndGet(10_000L);

        NOTIFY_ORDER.clear();
        PromotedNotificationPublisher.post(context, manager, weatherKey, weather, weather,
                null, LiveActivityPriority.LOWEST);

        assertEquals(List.of(205, 204), NOTIFY_ORDER);
        assertNull(Shadows.shadowOf(manager).getNotification(201));
        assertNull(Shadows.shadowOf(manager).getNotification(203));
    }

    @Test
    public void cancellingTopPriorityCardReassertsNextHighestRemainingCard() {
        NotificationKey takeoutKey = NotificationKey.singleton("takeout.live", 301);
        NotificationKey pickupKey = NotificationKey.singleton("pickup.live", 302);
        NotificationKey weatherKey = NotificationKey.singleton("weather.alert", 303);

        Notification takeout = buildLive(takeoutKey, "Takeout", "5m",
                LiveActivityPriority.TAKEOUT_ACTIVE, 600_000L);
        Notification pickup = buildLive(pickupKey, "Pickup", "A08",
                LiveActivityPriority.PICKUP, 600_000L);
        Notification weather = buildLive(weatherKey, "Weather", "Blue",
                LiveActivityPriority.LOWEST, 600_000L);

        PromotedNotificationPublisher.post(context, manager, takeoutKey, takeout, takeout,
                null, LiveActivityPriority.TAKEOUT_ACTIVE);
        now.addAndGet(100L);
        PromotedNotificationPublisher.post(context, manager, pickupKey, pickup, pickup,
                null, LiveActivityPriority.PICKUP);
        now.addAndGet(100L);
        PromotedNotificationPublisher.post(context, manager, weatherKey, weather, weather,
                null, LiveActivityPriority.LOWEST);

        NOTIFY_ORDER.clear();
        PromotedNotificationPublisher.cancel(manager, takeoutKey);

        assertEquals(List.of(302), NOTIFY_ORDER);
        assertNull(Shadows.shadowOf(manager).getNotification(301));
        assertNotNull(Shadows.shadowOf(manager).getNotification(302));
        assertNotNull(Shadows.shadowOf(manager).getNotification(303));
    }

    @Test
    public void repeatedLowerPostsKeepTheOriginalDeadlineAndNotificationIntact() {
        NotificationKey taxi = NotificationKey.singleton("taxi.live", 401);
        Notification original = postLive(taxi, LiveActivityPriority.TAXI, 1_000L);
        now.addAndGet(400L);
        postLive(NotificationKey.singleton("movie.live", 402), LiveActivityPriority.MOVIE, 0L);
        assertEquals(600L, Shadows.shadowOf(manager).getNotification(taxi.id).getTimeoutAfter());

        now.addAndGet(599L);
        postLive(NotificationKey.singleton("weather.alert", 403), LiveActivityPriority.LOWEST, 0L);
        Notification latest = Shadows.shadowOf(manager).getNotification(taxi.id);
        assertEquals(1L, latest.getTimeoutAfter());
        assertEquals(1_000L, original.getTimeoutAfter());
        assertEquals(original.getSortKey(), latest.getSortKey());
        assertEquals(original.deleteIntent, latest.deleteIntent);
        assertTrue((latest.flags & Notification.FLAG_ONLY_ALERT_ONCE) != 0);
    }

    @Test
    public void cancellingLowerPriorityDoesNotRepostTheTopCard() {
        NotificationKey weather = NotificationKey.singleton("weather.alert", 411);
        postLive(NotificationKey.singleton("taxi.live", 412), LiveActivityPriority.TAXI, 5_000L);
        postLive(weather, LiveActivityPriority.LOWEST, 0L);
        NOTIFY_ORDER.clear();
        PromotedNotificationPublisher.cancel(manager, weather);
        PromotedNotificationPublisher.cancel(manager, weather);
        assertTrue(NOTIFY_ORDER.isEmpty());
        assertNull(Shadows.shadowOf(manager).getNotification(weather.id));
    }

    @Test
    public void cancellationKeepsTheNewestPeerFirstAndRespectsBothTimeoutModes() {
        NotificationKey first = NotificationKey.singleton("movie.live", 421);
        NotificationKey second = NotificationKey.singleton("movie.live", 422);
        NotificationKey taxi = NotificationKey.singleton("taxi.live", 423);
        postLive(first, LiveActivityPriority.MOVIE, 5_000L);
        now.addAndGet(100L);
        NOTIFY_ORDER.clear();
        postLive(second, LiveActivityPriority.MOVIE, 0L);
        assertEquals(List.of(second.id), NOTIFY_ORDER);
        postLive(taxi, LiveActivityPriority.TAXI, 0L);

        NOTIFY_ORDER.clear();
        PromotedNotificationPublisher.cancel(manager, taxi);
        assertEquals(List.of(second.id), NOTIFY_ORDER);
        assertEquals(0L, Shadows.shadowOf(manager).getNotification(second.id).getTimeoutAfter());
        now.addAndGet(200L);
        NOTIFY_ORDER.clear();
        PromotedNotificationPublisher.cancel(manager, second);
        assertEquals(List.of(first.id), NOTIFY_ORDER);
        assertEquals(4_700L, Shadows.shadowOf(manager).getNotification(first.id).getTimeoutAfter());
    }

    @Test
    public void expiredHigherPriorityDoesNotBlockRestoringTheNextLiveCard() {
        NotificationKey movie = NotificationKey.singleton("movie.live", 431);
        NotificationKey pickup = NotificationKey.singleton("pickup.live", 432);
        postLive(NotificationKey.singleton("taxi.live", 433), LiveActivityPriority.TAXI, 100L);
        postLive(movie, LiveActivityPriority.MOVIE, 0L);
        postLive(pickup, LiveActivityPriority.PICKUP, 0L);
        now.addAndGet(100L);
        NOTIFY_ORDER.clear();
        PromotedNotificationPublisher.cancel(manager, movie);
        assertEquals(List.of(pickup.id), NOTIFY_ORDER);
    }

    @Test
    public void deadlineReachedDuringActiveCardLookupDoesNotBecomeAnUnlimitedPost() {
        NotificationKey taxi = NotificationKey.singleton("taxi.live", 441);
        postLive(NotificationKey.singleton("movie.live", 442), LiveActivityPriority.MOVIE, 100L);
        postLive(taxi, LiveActivityPriority.TAXI, 0L);
        now.addAndGet(99L);
        PromotedNotificationPublisher.setClockForTest(now::getAndIncrement);
        NOTIFY_ORDER.clear();
        PromotedNotificationPublisher.cancel(manager, taxi);
        assertTrue(NOTIFY_ORDER.isEmpty());
    }

    @Test
    public void wallClockRollbackDoesNotExtendTheSamsungFallback() throws Exception {
        assertFallbackAfterClockChange(-120_000L);
    }

    @Test
    public void wallClockAdvanceDoesNotExpireTheSamsungFallback() throws Exception {
        assertFallbackAfterClockChange(120_000L);
    }

    private void assertFallbackAfterClockChange(long adjustment) throws Exception {
        enableSamsungProbes();
        PromotedNotificationPublisher.setClocksForTest(now::get, null);
        NotificationKey pickup = NotificationKey.singleton("pickup.live", 508);
        postPickupCandidate(pickup, 30_000L);
        SamsungNowBarCompat.PendingNowBarProbe pending =
                SamsungNowBarCompat.readPendingNowBarProbe(context, "pickup.live");
        assertNotNull(pending);
        assertEquals(now.get(), pending.postedAt);
        assertEquals(now.get() + 30_000L, pending.timeoutAt);
        NotificationKey trip = NotificationKey.singleton("trip.live", 513);
        postLive(trip, LiveActivityPriority.TRIP, 30_000L);
        manager.cancel(pickup.id);
        manager.cancel(trip.id);

        ShadowSystemClock.advanceBy(Duration.ofMillis(1_200L));
        now.addAndGet(1_200L + adjustment);
        for (NotificationKey key : List.of(pickup, trip)) {
            runProbe(key);
            Notification fallback = Shadows.shadowOf(manager).getNotification(key.id);
            assertNotNull(fallback);
            assertEquals(28_800L, fallback.getTimeoutAfter());
        }
    }

    @Test
    public void clockCorrectionKeepsNewestPeerFirstAndDoesNotChangeReassertedTimeouts() {
        PromotedNotificationPublisher.setClocksForTest(now::get, null);
        NotificationKey first = NotificationKey.singleton("movie.live", 509);
        NotificationKey second = NotificationKey.singleton("movie.live", 510);
        NotificationKey taxi = NotificationKey.singleton("taxi.live", 511);
        postLive(first, LiveActivityPriority.MOVIE, 30_000L);
        ShadowSystemClock.advanceBy(Duration.ofMillis(100L));
        now.addAndGet(-120_000L);
        postLive(second, LiveActivityPriority.MOVIE, 30_000L);
        postLive(taxi, LiveActivityPriority.TAXI, 0L);
        ShadowSystemClock.advanceBy(Duration.ofMillis(400L));
        NOTIFY_ORDER.clear();
        PromotedNotificationPublisher.cancel(manager, taxi);
        assertEquals(List.of(second.id), NOTIFY_ORDER);
        assertEquals(29_600L, Shadows.shadowOf(manager).getNotification(second.id).getTimeoutAfter());

        now.addAndGet(240_000L);
        NOTIFY_ORDER.clear();
        NotificationKey weather = NotificationKey.singleton("weather.alert", 512);
        postLive(weather, LiveActivityPriority.LOWEST, 0L);
        assertEquals(List.of(weather.id, first.id, second.id), NOTIFY_ORDER);
        assertEquals(29_500L, Shadows.shadowOf(manager).getNotification(first.id).getTimeoutAfter());
    }

    @Test
    public void genericFallbackKeepsDeadlineAndPriorityEvenWhenAnotherPostPrunesTheCard()
            throws Exception {
        enableSamsungProbes();
        NotificationKey trip = NotificationKey.singleton("trip.live", 501);
        Notification original = postLive(trip, LiveActivityPriority.TRIP, 30_000L);
        manager.cancel(trip.id);
        now.addAndGet(1_200L);
        postLive(NotificationKey.singleton("weather.alert", 502), LiveActivityPriority.LOWEST, 0L);
        runProbe(trip);
        Notification fallback = Shadows.shadowOf(manager).getNotification(trip.id);
        assertNotNull(fallback);
        assertEquals(28_800L, fallback.getTimeoutAfter());
        assertEquals(30_000L, original.getTimeoutAfter());
        assertFalse(fallback.extras.containsKey("android.showSmallIcon"));

        now.addAndGet(400L);
        postLive(NotificationKey.singleton("weather.alert", 503), LiveActivityPriority.LOWEST, 0L);
        assertEquals(28_400L, Shadows.shadowOf(manager).getNotification(trip.id).getTimeoutAfter());
    }

    @Test
    public void reusedNowBarProbeAndBothFallbacksUseTheUpdatedDeadline() throws Exception {
        enableSamsungProbes();
        NotificationKey pickup = NotificationKey.singleton("pickup.live", 504);
        postPickupCandidate(pickup, 30_000L);
        now.addAndGet(900L);
        postPickupCandidate(pickup, 15_000L);
        manager.cancel(pickup.id);
        now.addAndGet(300L);
        runProbe(pickup);
        Notification restored = Shadows.shadowOf(manager).getNotification(pickup.id);
        assertNotNull(restored);
        assertEquals(14_700L, restored.getTimeoutAfter());
        assertFalse(restored.extras.containsKey("android.ongoingActivityNoti.style"));

        manager.cancel(pickup.id);
        now.addAndGet(1_200L);
        runProbe(pickup);
        assertEquals(13_500L, Shadows.shadowOf(manager).getNotification(pickup.id).getTimeoutAfter());
    }

    @Test
    public void expiredProbesDoNotRestoreOrTeachSamsungToRejectTheTemplate() throws Exception {
        enableSamsungProbes();
        NotificationKey pickup = NotificationKey.singleton("pickup.live", 505);
        NotificationKey trip = NotificationKey.singleton("trip.live", 506);
        postPickupCandidate(pickup, 30_000L);
        postLive(trip, LiveActivityPriority.TRIP, 30_000L);
        manager.cancelAll();
        now.addAndGet(30_000L);
        NOTIFY_ORDER.clear();
        runProbe(pickup);
        now.addAndGet(2_000L);
        runProbe(trip);
        assertTrue(NOTIFY_ORDER.isEmpty());
        assertTrue(SamsungNowBarCompat.shouldTryPickupNowBar(context));
        assertFalse(SamsungNowBarCompat.hasPendingNowBarProbe(context, "pickup.live"));
        assertEquals(1, SamsungNowBarCompat.recordProbe(context, false));
    }

    @Test
    public void cancellationAndReplacementInvalidateTheScheduledFallback() {
        enableSamsungProbes();
        NotificationKey key = NotificationKey.singleton("trip.live", 507);
        postLive(key, LiveActivityPriority.TRIP, 30_000L);
        RunnableScheduledFuture<?> old = pendingProbe(key);
        postLive(key, LiveActivityPriority.TRIP, 60_000L);
        RunnableScheduledFuture<?> current = pendingProbe(key);
        manager.cancel(key.id);
        NOTIFY_ORDER.clear();
        old.run();
        assertTrue(old.isCancelled());
        PromotedNotificationPublisher.cancel(manager, key);
        current.run();
        assertTrue(current.isCancelled());
        assertTrue(NOTIFY_ORDER.isEmpty());
    }

    private void restartPublisher() {
        PromotedNotificationPublisher.setClockForTest(null);
        PromotedNotificationPublisher.setClocksForTest(() -> 123L, now::get);
        NOTIFY_ORDER.clear();
    }

    private static NotificationKey pickupKey(int index) {
        return NotificationKey.persisted("pickup.live:synthetic-" + index, 210 + index);
    }

    public static class ReportingHost extends Application implements PromotedNotificationPublisher.Diagnostics {
        final List<Boolean> reasons = new ArrayList<>();

        @Override public void onLiveReassertionFailed(boolean afterCancel) {
            reasons.add(afterCancel);
        }
    }

    @Test @Config(application = ReportingHost.class)
    public void rejectedReassertionsReportOnlyTheirPhaseAndLeaveTheOtherPostActive() {
        enableSamsungProbes();
        var reports = ((ReportingHost) context).reasons;
        var weather = NotificationKey.singleton("weather.alert", 801);
        var taxi = NotificationKey.singleton("taxi.live", 802);
        postLive(taxi, LiveActivityPriority.TAXI, 20_000L);
        rejectedId = taxi.id;
        postLive(weather, LiveActivityPriority.WEATHER_RED, 0L);
        assertEquals(List.of(false), reports);
        assertNotNull(Shadows.shadowOf(manager).getNotification(weather.id));
        rejectedId = -1;
        postLive(taxi, LiveActivityPriority.TAXI, 20_000L);
        rejectedId = weather.id;
        PromotedNotificationPublisher.cancel(manager, taxi);
        assertEquals(List.of(false, true), reports);
    }

    @Test public void reassertionReadsEachActiveListOnceAndNeverReusesItAcrossOperations() {
        enableSamsungProbes();
        for (int i = 0; i < 8; ++i) {
            postLive(pickupKey(i), LiveActivityPriority.PICKUP, 20_000L);
        }
        var weather = NotificationKey.singleton("weather.alert", 801);
        activeReads = 0;
        NOTIFY_ORDER.clear();
        postLive(weather, LiveActivityPriority.WEATHER_RED, 0L);
        assertEquals(1, activeReads);
        assertEquals(9, NOTIFY_ORDER.size());
        activeReads = 0;
        NOTIFY_ORDER.clear();
        PromotedNotificationPublisher.cancel(manager, weather);
        assertEquals(1, activeReads);
        assertTrue(NOTIFY_ORDER.isEmpty());

        manager.cancel(pickupKey(0).id);
        now.addAndGet(1000L);
        restartPublisher();
        activeReads = 0;
        postLive(weather, LiveActivityPriority.WEATHER_RED, 0L);
        assertEquals(2, activeReads);
        assertEquals(8, NOTIFY_ORDER.size());
        assertFalse(NOTIFY_ORDER.contains(pickupKey(0).id));
        assertEquals(19_000L, Shadows.shadowOf(manager).getNotification(pickupKey(1).id).getTimeoutAfter());
    }

    @Test public void unavailableActiveListIsRetriedOnTheNextOperationOnly() {
        var first = pickupKey(0);
        var second = pickupKey(1);
        postLive(first, LiveActivityPriority.PICKUP, 20_000L);
        postLive(second, LiveActivityPriority.PICKUP, 20_000L);
        var weather = NotificationKey.singleton("weather.alert", 803);
        activeReads = 0;
        NOTIFY_ORDER.clear();
        activeReadUnavailable = true;
        postLive(weather, LiveActivityPriority.WEATHER_RED, 0L);
        assertEquals(1, activeReads);
        assertEquals(List.of(803), NOTIFY_ORDER);
        activeReadUnavailable = false;
        manager.cancel(first.id);
        NOTIFY_ORDER.clear();
        postLive(NotificationKey.singleton("weather.alert", 804), LiveActivityPriority.WEATHER_RED, 0L);
        assertEquals(List.of(804, second.id), NOTIFY_ORDER);
    }

    @Test public void weatherAfterRestartReassertsLiveCardsWithTheirOriginalDeadlines() {
        enableSamsungProbes();
        var taxi = NotificationKey.singleton("taxi.live", 701);
        var movie = NotificationKey.singleton("movie.live", 702);
        var weather = NotificationKey.singleton("weather.alert", 703);
        postLive(movie, LiveActivityPriority.MOVIE, 0L);
        Notification original = buildLive(taxi, "Taxi", "3m", LiveActivityPriority.TAXI, 1_000L);
        var candidate = SamsungNowBarCompat.nowBarCandidate(original, "3m", "Taxi", "3m");
        PromotedNotificationPublisher.post(context, manager, taxi, original, original,
                candidate, LiveActivityPriority.TAXI);
        for (long remaining : new long[]{600L, 200L}) {
            restartPublisher();
            now.addAndGet(400L);
            postLive(weather, LiveActivityPriority.WEATHER_RED, 0L);
            assertEquals(List.of(weather.id, movie.id, taxi.id), NOTIFY_ORDER);
            Notification restored = Shadows.shadowOf(manager).getNotification(taxi.id);
            assertEquals(remaining, restored.getTimeoutAfter());
            assertEquals("live_02", restored.getSortKey());
            assertEquals(original.deleteIntent, restored.deleteIntent);
            assertEquals(0L, Shadows.shadowOf(manager).getNotification(movie.id).getTimeoutAfter());
            assertEquals(3, active().length);
        }
        restartPublisher();
        now.addAndGet(200L);
        postLive(weather, LiveActivityPriority.LOWEST, 0L);
        assertEquals(List.of(weather.id, movie.id), NOTIFY_ORDER);
    }

    @Test public void restartSkipsSwipesReplacedGenerationsAndOrdinaryNotifications() {
        var taxi = NotificationKey.singleton("taxi.live", 711);
        var removed = NotificationKey.singleton("movie.live", 712);
        var replaced = NotificationKey.singleton("trip.live", 713);
        var ordinary = NotificationKey.singleton("trip.change", 714);
        var pickup = NotificationKey.singleton("pickup.live", 715);
        var weather = NotificationKey.singleton("weather.alert", 716);
        postLive(taxi, LiveActivityPriority.TAXI, 30_000L);
        postLive(removed, LiveActivityPriority.MOVIE, 30_000L);
        postLive(replaced, LiveActivityPriority.TRIP, 30_000L);
        postLive(pickup, LiveActivityPriority.PICKUP, 30_000L);
        PromotedNotificationPublisher.postStandard(manager, ordinary,
                buildLive(ordinary, "Non-live", "Change", LiveActivityPriority.TAXI, 30_000L));
        NotificationDismissalStore.record(context, taxi, "Live:" + taxi.id);
        manager.cancel(removed.id);
        buildLive(replaced, "Changed", "Later", LiveActivityPriority.TRIP, 20_000L);
        restartPublisher();
        postLive(weather, LiveActivityPriority.LOWEST, 0L);
        assertEquals(List.of(weather.id, pickup.id), NOTIFY_ORDER);
        assertNull(Shadows.shadowOf(manager).getNotification(removed.id));
        PromotedNotificationPublisher.cancel(manager, pickup);
        restartPublisher();
        postLive(weather, LiveActivityPriority.LOWEST, 0L);
        assertEquals(List.of(weather.id), NOTIFY_ORDER);
    }

    private void enableSamsungProbes() {
        ReflectionHelpers.setStaticField(Build.class, "MANUFACTURER", "samsung");
        SamsungNowBarCompat.resetCacheForTest();
    }

    private void postPickupCandidate(NotificationKey key, long timeoutMs) {
        Notification enhanced = buildLive(key, "Pickup", "A01", LiveActivityPriority.PICKUP, timeoutMs);
        PromotedNotificationPublisher.post(context, manager, key, enhanced, enhanced,
                SamsungNowBarCompat.nowBarCandidate(enhanced, "A01", "Pickup", "A01"),
                LiveActivityPriority.PICKUP);
    }

    private RunnableScheduledFuture<?> pendingProbe(NotificationKey key) {
        Map<NotificationKey, ?> probes = ReflectionHelpers.getStaticField(
                PromotedNotificationPublisher.class, "PROBES");
        Object state = probes.get(key);
        assertNotNull(state);
        return ReflectionHelpers.getField(state, "future");
    }

    private void runProbe(NotificationKey key) throws Exception {
        RunnableScheduledFuture<?> task = pendingProbe(key);
        task.run();
        task.get(1, TimeUnit.SECONDS);
    }

    private Notification postLive(NotificationKey key, LiveActivityPriority priority, long timeoutMs) {
        Notification live = buildLive(key, "Live", Integer.toString(key.id), priority, timeoutMs);
        PromotedNotificationPublisher.post(context, manager, key, live, live, null, priority);
        return live;
    }

    private Notification buildLive(NotificationKey key, String title, String chip,
            LiveActivityPriority priority, long timeoutMs) {
        Notification.Builder builder = new Notification.Builder(context, CHANNEL)
                .setSmallIcon(android.R.drawable.ic_dialog_info)
                .setContentTitle(title)
                .setContentText(chip)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setTimeoutAfter(timeoutMs);
        assertTrue(NotificationDismissalStore.prepare(context, builder, key, title + ":" + chip));
        PromotedNotificationPublisher.configureEnhanced(context, builder, chip);
        PromotedNotificationPublisher.configurePriority(builder, priority);
        SamsungNowBarCompat.applyIfAllowed(
                context, builder, android.R.drawable.ic_dialog_info, chip, title, chip, 0xff0076db);
        return builder.build();
    }

    @SuppressWarnings("unused")
    private StatusBarNotification[] active() {
        return manager.getActiveNotifications();
    }
}

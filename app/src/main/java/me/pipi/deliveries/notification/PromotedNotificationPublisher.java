package me.pipi.deliveries.notification;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.content.Context;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.drawable.Drawable;
import android.graphics.drawable.Icon;
import android.os.Build;
import android.os.Bundle;
import android.os.SystemClock;
import android.service.notification.StatusBarNotification;
import android.util.Log;

import java.util.HashMap;
import java.util.Iterator;
import java.util.Map;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.function.LongSupplier;

import me.pipi.deliveries.util.PipiExecutors;

/**
 * The single promoted-notification publication path for every live surface.
 *
 * <p>Posts, probes, replacements and explicit cancellations are serialized under one lock. A
 * monotonically unique generation is checked both before and after querying SystemUI, so a stale
 * probe can never repost a notification after cancellation or a newer post.</p>
 */
public final class PromotedNotificationPublisher {
    private static final String TAG = "PipiPromoted";
    private static final long PROBE_DELAY_MS = 1_200L;
    private static final long PROBE_CONFIRM_DELAY_MS = 6_000L;
    private static final long PROBE_DELIVERY_MARGIN_MS = 500L;
    private static final long CONFIRMED_SURVIVAL_MIN_AGE_MS = 2_000L;
    private static final String LIVE_TOKEN = "pipi.live.generation";
    private static final String LIVE_POSTED = "pipi.live.postedElapsed";
    private static final String LIVE_TIMEOUT = "pipi.live.timeoutElapsed";
    private static boolean restoredLivePosts;
    private static final String EXTRA_REQUEST_PROMOTED =
            "android.requestPromotedOngoing";
    private static final String EXTRA_PREFER_SMALL_ICON =
            "android.app.preferSmallIcon";
    private static final String EXTRA_SHOW_SMALL_ICON =
            "android.showSmallIcon";
    private static final String SAMSUNG_NOW_BAR_PREFIX =
            "android.ongoingActivityNoti.";
    private static final String SAMSUNG_REMINDER_PREFIX =
            "android.sreminder.";
    private static final float NOTIFICATION_SMALL_ICON_DP = 24f;

    private static final Object LOCK = new Object();
    private static final NotificationGenerationRegistry GENERATIONS =
            new NotificationGenerationRegistry();
    private static final Map<NotificationKey, ProbeState> PROBES = new HashMap<>();
    private static final Map<NotificationKey, LiveNowBarPost> LIVE_NOW_BAR_POSTS = new HashMap<>();
    private static final Map<NotificationKey, ActiveLivePost> ACTIVE_LIVE_POSTS = new HashMap<>();
    private static final ScheduledExecutorService PROBE_EXECUTOR =
            Executors.newSingleThreadScheduledExecutor(
                    PipiExecutors.namedFactory("pipi-systemui-probe"));
    // Only pending probes survive a reboot. In-memory posts follow Android's relative timer,
    // including time asleep, even when the wall clock changes.
    private static volatile LongSupplier wallClock = System::currentTimeMillis;
    private static LongSupplier elapsedClock = SystemClock::elapsedRealtime;

    private PromotedNotificationPublisher() {}

    static void setClockForTest(LongSupplier supplier) {
        setClocksForTest(supplier, supplier);
    }

    static void setClocksForTest(LongSupplier wall, LongSupplier elapsed) {
        synchronized (LOCK) {
            wallClock = wall == null ? System::currentTimeMillis : wall;
            elapsedClock = elapsed == null ? SystemClock::elapsedRealtime : elapsed;
            if (wall == null && elapsed == null) {
                for (ProbeState probe : PROBES.values()) {
                    if (probe != null && probe.future != null) probe.future.cancel(false);
                }
                PROBES.clear();
                LIVE_NOW_BAR_POSTS.clear();
                ACTIVE_LIVE_POSTS.clear();
                restoredLivePosts = false;
            }
        }
    }

    /**
     * Reconciles unconfirmed Now Bar {@code style=1} probes left behind by an earlier process
     * before startup live-surface restoration runs.
     */
    public static void reconcilePendingNowBarProbes(Context context) {
        if (context == null) return;
        Context app = context.getApplicationContext();
        if (app == null) app = context;
        NotificationManager manager = app.getSystemService(NotificationManager.class);
        if (manager == null) return;
        reconcilePendingNowBarProbes(app, manager, wallClock.getAsLong());
    }

    static void reconcilePendingNowBarProbes(
            Context app, NotificationManager manager, long nowMillis) {
        if (app == null || manager == null || !SamsungNowBarCompat.shouldProbe(app)) return;
        synchronized (LOCK) {
            for (SamsungNowBarCompat.PendingNowBarProbe pending
                    : SamsungNowBarCompat.listPendingNowBarProbes(app)) {
                reconcilePendingNowBarProbeLocked(app, manager, pending, nowMillis);
            }
        }
    }

    private static void reconcilePendingNowBarProbeLocked(
            Context app,
            NotificationManager manager,
            SamsungNowBarCompat.PendingNowBarProbe pending,
            long nowMillis) {
        if (pending == null) return;
        if (!pending.osBuild.equals(SamsungNowBarCompat.osBuildFingerprint())) {
            SamsungNowBarCompat.clearPendingNowBarProbe(app, pending.namespace);
            return;
        }
        if (pending.timeoutAt > 0L && nowMillis >= pending.timeoutAt) {
            SamsungNowBarCompat.clearPendingNowBarProbe(app, pending.namespace);
            return;
        }
        long elapsed = nowMillis - pending.postedAt;
        if (elapsed < SamsungNowBarCompat.PENDING_PROBE_STALE_MS) return;
        if (!canObserveChannel(app, manager, pending.channelId)) {
            SamsungNowBarCompat.clearPendingNowBarProbe(app, pending.namespace);
            return;
        }
        NotificationKey persistedKey =
                NotificationKey.persisted(pending.persistenceKey, pending.id);
        Boolean active = isNotificationActive(app, manager, persistedKey);
        if (active == null) return;
        if (active) {
            if (elapsed >= PROBE_DELAY_MS + PROBE_CONFIRM_DELAY_MS) {
                SamsungNowBarCompat.recordNowBarConfirmed(app, pending.namespace);
                Log.i(TAG, "Now Bar template confirmed from prior post namespace="
                        + pending.namespace + " key=" + persistedKey.logLabel());
            } else if (!pending.processSession.isEmpty()
                    && !pending.processSession.equals(SamsungNowBarCompat.processSession())) {
                SamsungNowBarCompat.clearPendingNowBarProbe(app, pending.namespace);
            }
            return;
        }
        // Force-stop, process restart or device reboot clears StatusBarNotifications without
        // SystemUI having rejected style=1; clear pending_probe without disabling Now Bar.
        if (!pending.processSession.isEmpty()
                && !pending.processSession.equals(SamsungNowBarCompat.processSession())) {
            SamsungNowBarCompat.clearPendingNowBarProbe(app, pending.namespace);
            return;
        }
        if (NotificationDismissalStore.wasDismissedForProbe(
                app, persistedKey, pending.dismissalFingerprint, pending.dismissalToken)) {
            SamsungNowBarCompat.clearPendingNowBarProbe(app, pending.namespace);
            return;
        }
        if (!SamsungNowBarCompat.SYSTEM_UI_ERROR_FALLBACK_ENABLED) {
            SamsungNowBarCompat.clearPendingNowBarProbe(app, pending.namespace);
            return;
        }
        SamsungNowBarCompat.recordNowBarRejection(app, pending.namespace);
        Log.w(TAG, "Unconfirmed Now Bar template missing after probe window; disabling namespace="
                + pending.namespace + " key=" + persistedKey.logLabel());
    }

    /** Adds the public promoted contract and the Samsung-only small-icon hint. */
    public static void configureEnhanced(Context context, Notification.Builder builder,
                                         String capsule) {
        configurePromoted(builder, capsule);
        if (SamsungNowBarCompat.shouldTrySamsungEnhancement(context)) {
            Bundle extras = new Bundle();
            extras.putBoolean(EXTRA_SHOW_SMALL_ICON, true);
            builder.addExtras(extras);
        }
    }

    /** Adds only public Android promoted-notification fields. */
    public static void configureGeneric(Notification.Builder builder, String capsule) {
        configurePromoted(builder, capsule);
    }

    /** Applies the cross-surface live-activity sort key without altering promoted status. */
    public static void configurePriority(Notification.Builder builder,
                                         LiveActivityPriority priority) {
        if (builder != null && priority != null) {
            builder.setSortKey(priority.sortKey());
        }
    }

    /** Uses only the public icon preference for non-promoted notifications. */
    public static void configurePreferredSmallIcon(Notification.Builder builder) {
        Bundle extras = new Bundle();
        extras.putBoolean(EXTRA_PREFER_SMALL_ICON, true);
        builder.addExtras(extras);
    }

    private static void configurePromoted(Notification.Builder builder, String capsule) {
        if (Build.VERSION.SDK_INT >= 36) {
            try {
                Notification.Builder.class.getMethod(
                                "setRequestPromotedOngoing", boolean.class)
                        .invoke(builder, true);
            } catch (Throwable error) {
                // Optional API: extras below preserve the public fallback contract.
                Log.w(TAG, "promoted ongoing builder API unavailable; using extras fallback" + " kind=" + error.getClass().getSimpleName());
            }
        }
        Bundle extras = new Bundle();
        extras.putBoolean(EXTRA_REQUEST_PROMOTED, true);
        extras.putBoolean(EXTRA_PREFER_SMALL_ICON, true);
        builder.addExtras(extras);
        if (Build.VERSION.SDK_INT >= 36) builder.setShortCriticalText(capsule);
    }

    /**
     * Posts the enhanced variant, probes supported Samsung SystemUI, and atomically replaces a
     * rejected notification with a private-extra-free generic clone.
     */
    public static void post(Context context, NotificationManager manager, NotificationKey key,
                            Notification enhanced, Notification genericAndroid) {
        post(context, manager, key, enhanced, genericAndroid, null, LiveActivityPriority.LOWEST);
    }

    /** Tries the Samsung Now Bar style=1 template before the established promoted notification. */
    public static void post(Context context, NotificationManager manager, NotificationKey key,
                            Notification enhanced, Notification genericAndroid,
                            Notification nowBarCandidate) {
        post(context, manager, key, enhanced, genericAndroid, nowBarCandidate,
                LiveActivityPriority.LOWEST);
    }

    /**
     * Posts a live activity while keeping every active live card promoted/Now Bar and preserving
     * cross-type priority order via {@code sortKey} and quiet re-assertion of higher tiers.
     */
    @SuppressLint("MissingPermission")
    public static void post(Context context, NotificationManager manager, NotificationKey key,
                            Notification enhanced, Notification genericAndroid,
                            Notification nowBarCandidate, LiveActivityPriority priority) {
        if (context == null || manager == null || key == null || enhanced == null) return;
        LiveActivityPriority effectivePriority =
                priority == null ? LiveActivityPriority.LOWEST : priority;
        Context app = context.getApplicationContext();
        Notification generic = genericClone(genericAndroid == null ? enhanced : genericAndroid);
        String namespace = SamsungNowBarCompat.namespaceOf(key);
        long fallbackGeneration = 0L;
        synchronized (LOCK) {
            restoreLivePostsLocked(app, manager, key);
            ProbeState existingProbe = PROBES.get(key);
            boolean reusableNowBarProbe = existingProbe != null
                    && existingProbe.pickupFallback != null
                    && existingProbe.future != null
                    && !existingProbe.future.isDone()
                    && nowBarCandidate != null
                    && SamsungNowBarCompat.hasPendingNowBarProbe(app, namespace)
                    && SamsungNowBarCompat.shouldTryNowBarTemplate(app, namespace)
                    && !SamsungNowBarCompat.isNowBarConfirmedOnCurrentBuild(app, namespace)
                    && canProbeDelivery(app, manager, nowBarCandidate);
            if (reusableNowBarProbe) {
                long generation = GENERATIONS.advance(key);
                existingProbe.generation = generation;
                existingProbe.generic = generic;
                existingProbe.pickupFallback = enhanced;
                try {
                    existingProbe.post = postNowBarLocked(
                            app, manager, key, effectivePriority, nowBarCandidate);
                    return;
                } catch (IllegalArgumentException rejected) {
                    cancelProbeLocked(key);
                    LIVE_NOW_BAR_POSTS.remove(key);
                    SamsungNowBarCompat.recordNowBarRejection(app, namespace);
                    Log.w(TAG, "Now Bar template rejected during posting namespace="
                            + namespace + " key=" + key.logLabel());
                }
            } else {
                if (SamsungNowBarCompat.shouldProbe(app) && existingProbe == null) {
                    reconcilePendingNowBarProbeLocked(
                            app,
                            manager,
                            SamsungNowBarCompat.readPendingNowBarProbe(app, namespace),
                            wallClock.getAsLong());
                }
                cancelProbeLocked(key);
            }
            long generation = GENERATIONS.advance(key);
            if (nowBarCandidate != null
                    && SamsungNowBarCompat.shouldTryNowBarTemplate(app, namespace)) {
                if (SamsungNowBarCompat.isNowBarConfirmedOnCurrentBuild(app, namespace)) {
                    if (wasConfirmedNowBarDroppedLocked(app, manager, key, nowBarCandidate)) {
                        LIVE_NOW_BAR_POSTS.remove(key);
                        SamsungNowBarCompat.recordNowBarRejection(app, namespace);
                        Log.w(TAG, "Confirmed Now Bar notification missing on update; restoring"
                                + " established notification namespace=" + namespace
                                + " key=" + key.logLabel());
                    } else {
                        try {
                            postNowBarLocked(app, manager, key, effectivePriority, nowBarCandidate);
                            finishProbeLocked(key, generation);
                            return;
                        } catch (IllegalArgumentException rejected) {
                            LIVE_NOW_BAR_POSTS.remove(key);
                            SamsungNowBarCompat.recordNowBarRejection(app, namespace);
                            Log.w(TAG, "Now Bar template rejected during posting namespace="
                                    + namespace + " key=" + key.logLabel());
                        }
                    }
                } else if (canProbeDelivery(app, manager, nowBarCandidate)) {
                    String expectedFp = NotificationDismissalStore.activeFingerprint(app, key);
                    String expectedTok = NotificationDismissalStore.activeToken(app, key);
                    SamsungNowBarCompat.recordPendingNowBarProbe(
                            app,
                            key,
                            wallClock.getAsLong(),
                            nowBarCandidate.getTimeoutAfter(),
                            nowBarCandidate.getChannelId(),
                            expectedFp,
                            expectedTok);
                    try {
                        ActiveLivePost post = postNowBarLocked(
                                app, manager, key, effectivePriority, nowBarCandidate);
                        scheduleProbeLocked(manager, post, generation, generic, enhanced);
                        return;
                    } catch (IllegalArgumentException rejected) {
                        LIVE_NOW_BAR_POSTS.remove(key);
                        SamsungNowBarCompat.recordNowBarRejection(app, namespace);
                        Log.w(TAG, "Now Bar template rejected during posting namespace="
                                + namespace + " key=" + key.logLabel());
                    }
                }
            }
            LIVE_NOW_BAR_POSTS.remove(key);
            if (SamsungNowBarCompat.useGenericFallback(app)) {
                fallbackGeneration = generation;
            } else {
                ActiveLivePost post = prepareLivePostLocked(app, key, effectivePriority, enhanced);
                key.notify(manager, enhanced);
                recordLivePostLocked(manager, post);
                probeEnhancedLocked(manager, post, generation, generic);
                return;
            }
        }
        // Drawable loading, bitmap allocation/drawing and Builder recovery are deliberately
        // outside the publication lock. The generation check below still prevents a cancel or
        // newer post that raced this preparation from being resurrected.
        Notification compacted = compactSamsungFallback(app, generic);
        synchronized (LOCK) {
            if (!GENERATIONS.isCurrent(key, fallbackGeneration)) return;
            try {
                ActiveLivePost post = prepareLivePostLocked(app, key, effectivePriority, compacted);
                key.notify(manager, compacted);
                recordLivePostLocked(manager, post);
                Log.w(TAG, "Using generic Android live update key=" + key.logLabel()
                        + " fingerprint=" + SamsungNowBarCompat.fingerprint(app));
            } finally {
                GENERATIONS.clearIfCurrent(key, fallbackGeneration);
            }
        }
    }

    private static void probeEnhancedLocked(NotificationManager manager, ActiveLivePost post,
                                            long generation, Notification generic) {
        Context app = post.app;
        if (SamsungNowBarCompat.shouldProbeDelivery(app)
                && canProbeDelivery(app, manager, post.notification)) {
            scheduleProbeLocked(manager, post, generation, generic, null);
        } else {
            finishProbeLocked(post.key, generation);
        }
    }

    private static boolean canProbeDelivery(Context app, NotificationManager manager,
                                            Notification notification) {
        return PromotedNotificationPolicy.hasProbeWindow(
                notification.getTimeoutAfter(), PROBE_DELAY_MS + PROBE_CONFIRM_DELAY_MS,
                PROBE_DELIVERY_MARGIN_MS) && canObserveDelivery(app, manager, notification);
    }

    private static void scheduleProbeLocked(NotificationManager manager, ActiveLivePost post,
                                            long generation,
                                            Notification generic, Notification pickupFallback) {
        ProbeState state = new ProbeState(generation, generic, pickupFallback, post);
        PROBES.put(post.key, state);
        state.future = PROBE_EXECUTOR.schedule(
                () -> probeInFlight(manager, state, false),
                PROBE_DELAY_MS, TimeUnit.MILLISECONDS);
    }

    private static void probeInFlight(NotificationManager manager, ProbeState state,
                                      boolean confirmation) {
        final long generation;
        final Notification generic;
        final ActiveLivePost post;
        synchronized (LOCK) {
            post = state.post;
            if (PROBES.get(post.key) != state) return;
            generation = state.generation;
            generic = state.generic;
        }
        probe(post.app, manager, post.key, generation, generic,
                post.dismissalFingerprint, post.dismissalToken, confirmation);
    }

    /** Posts an ordinary replacement while invalidating an older live probe for the same ID. */
    @SuppressLint("MissingPermission")
    public static void postStandard(NotificationManager manager, NotificationKey key,
                                    Notification notification) {
        if (manager == null || key == null || notification == null) return;
        synchronized (LOCK) {
            LIVE_NOW_BAR_POSTS.remove(key);
            ACTIVE_LIVE_POSTS.remove(key);
            cancelProbeLocked(key);
            key.notify(manager, notification);
        }
    }

    /** Explicit cancellation shares the final-notify lock and therefore cannot be resurrected. */
    public static void cancel(NotificationManager manager, NotificationKey key) {
        if (manager == null || key == null) return;
        synchronized (LOCK) {
            LIVE_NOW_BAR_POSTS.remove(key);
            ActiveLivePost removed = ACTIVE_LIVE_POSTS.remove(key);
            cancelProbeLocked(key);
            key.cancel(manager);
            if (removed != null) {
                reassertTopRemainingLocked(manager, removed.priority);
            }
        }
    }

    /** Stops the compatibility probe before it can mistake a user swipe for SystemUI removal. */
    static void onUserDismissed(NotificationKey key) {
        if (key == null) return;
        synchronized (LOCK) {
            LIVE_NOW_BAR_POSTS.remove(key);
            ACTIVE_LIVE_POSTS.remove(key);
            cancelProbeLocked(key);
        }
    }

    private static void probe(Context context, NotificationManager manager, NotificationKey key,
                              long generation, Notification genericAndroid,
                              String expectedFingerprint, String expectedToken,
                              boolean confirmation) {
        // First generation check: do no SystemUI work for a cancelled/replaced post.
        final ProbeState state;
        synchronized (LOCK) {
            if (!GENERATIONS.isCurrent(key, generation)) return;
            state = PROBES.get(key);
            if (state == null) return;
        }
        if (!canObserveDelivery(context, manager, genericAndroid)) {
            finishProbe(key, generation);
            return;
        }
        boolean active = false;
        try {
            StatusBarNotification[] notifications = manager.getActiveNotifications();
            if (notifications != null) {
                for (StatusBarNotification notification : notifications) {
                    if (key.matches(notification, context.getPackageName())) {
                        active = true;
                        break;
                    }
                }
            }
        } catch (Throwable error) {
            Log.w(TAG, "SystemUI survival probe unavailable key=" + key.logLabel() + " kind=" + error.getClass().getSimpleName());
            finishProbe(key, generation);
            return;
        }

        boolean pickupNowBar;
        ActiveLivePost post;
        synchronized (LOCK) {
            if (PROBES.get(key) != state) return;
            // Second generation check: cancellation may have happened during the framework query.
            if (!GENERATIONS.isCurrent(key, generation)) {
                // Allow a surviving notification to keep its in-flight confirmation schedule across
                // rapid < 7.2s updates that advanced state.generation while getActiveNotifications ran.
                if (!active || !GENERATIONS.isCurrent(key, state.generation)) return;
            }
            if (!canObserveDelivery(context, manager, state.generic != null ? state.generic : genericAndroid)) {
                finishProbeLocked(key, state.generation);
                return;
            }
            pickupNowBar = state.pickupFallback != null;
            post = state.post;
            String namespace = SamsungNowBarCompat.namespaceOf(key);
            if (post.timeoutAt > 0L && elapsedClock.getAsLong() >= post.timeoutAt) {
                ACTIVE_LIVE_POSTS.remove(key, post);
                LIVE_NOW_BAR_POSTS.remove(key);
                if (pickupNowBar) SamsungNowBarCompat.clearPendingNowBarProbeIfMatches(key);
                finishProbeLocked(key, state.generation);
                return;
            }
            if (active) {
                if (!confirmation) {
                    state.future = PROBE_EXECUTOR.schedule(
                            () -> probeInFlight(manager, state, true),
                            PROBE_CONFIRM_DELAY_MS,
                            TimeUnit.MILLISECONDS);
                    if (!pickupNowBar) {
                        Log.i(TAG, "Samsung enhancement passed initial delivery key=" + key.logLabel());
                    }
                    return;
                }
                if (pickupNowBar) {
                    SamsungNowBarCompat.recordNowBarConfirmed(context, namespace);
                    Log.i(TAG, "Now Bar template delivery observed namespace="
                            + namespace + " key=" + key.logLabel());
                } else {
                    SamsungNowBarCompat.recordProbe(context, true);
                    Log.i(TAG, "Samsung enhancement survived delayed confirmation key=" + key.logLabel());
                }
                finishProbeLocked(key, state.generation);
                return;
            }
            if (state.generation != generation) return;
            LIVE_NOW_BAR_POSTS.remove(key);
            if (NotificationDismissalStore.wasDismissedForProbe(
                    context, key, expectedFingerprint, expectedToken)) {
                if (pickupNowBar) {
                    SamsungNowBarCompat.clearPendingNowBarProbe(context, namespace);
                }
                Log.i(TAG, "Live update dismissed by user before probe fallback key=" + key.logLabel());
                finishProbeLocked(key, generation);
                return;
            }
            if (!SamsungNowBarCompat.SYSTEM_UI_ERROR_FALLBACK_ENABLED) {
                if (pickupNowBar) {
                    SamsungNowBarCompat.clearPendingNowBarProbe(context, namespace);
                }
                Log.w(TAG, "SystemUI removed enhanced live update key=" + key.logLabel()
                        + "; temporary error fallback disabled");
                finishProbeLocked(key, generation);
                return;
            }
            if (pickupNowBar && !SamsungNowBarCompat.useGenericFallback(context)) {
                try {
                    if (!restoreFallbackLocked(manager, post, state.pickupFallback)) {
                        finishProbeLocked(key, generation);
                        return;
                    }
                    SamsungNowBarCompat.recordNowBarRejection(context, namespace);
                    Log.w(TAG, "Now Bar template removed; restoring established notification namespace="
                            + namespace + " key=" + key.logLabel());
                    probeEnhancedLocked(manager, post, generation, genericAndroid);
                } catch (RuntimeException failure) {
                    finishProbeLocked(key, generation);
                    Log.w(TAG, "Unable to restore established notification"
                            + " kind=" + failure.getClass().getSimpleName());
                    throw failure;
                }
                return;
            }
        }
        Notification compacted = compactSamsungFallback(context, genericAndroid);
        synchronized (LOCK) {
            if (!GENERATIONS.isCurrent(key, generation)) return;
            if (!canObserveDelivery(context, manager, genericAndroid)) {
                finishProbeLocked(key, generation);
                return;
            }
            String namespace = SamsungNowBarCompat.namespaceOf(key);
            if (NotificationDismissalStore.wasDismissedForProbe(
                    context, key, expectedFingerprint, expectedToken)) {
                if (pickupNowBar) {
                    SamsungNowBarCompat.clearPendingNowBarProbe(context, namespace);
                }
                Log.i(TAG, "Live update dismissed by user during fallback preparation key=" + key.logLabel());
                finishProbeLocked(key, generation);
                return;
            }
            try {
                if (!restoreFallbackLocked(manager, post, compacted)) return;
                if (pickupNowBar) {
                    SamsungNowBarCompat.recordNowBarRejection(context, namespace);
                } else {
                    SamsungNowBarCompat.recordProbe(context, false);
                }
            } finally {
                finishProbeLocked(key, generation);
            }
        }
    }

    /**
     * Samsung's generic promoted-notification fallback draws the ordinary small icon inside a
     * tighter lock-screen circle than its enhanced template. Apply the same centered 0.80 scale
     * to every live surface only after that fallback is selected; other Android and Samsung's
     * enhanced path retain their canonical small icons.
     */
    static Notification compactSamsungFallback(Context context, Notification notification) {
        if (context == null || notification == null || notification.getSmallIcon() == null) {
            return notification;
        }
        try {
            Drawable drawable = notification.getSmallIcon().loadDrawable(context);
            if (drawable == null) return notification;
            float density = context.getResources().getDisplayMetrics().density;
            int size = Math.max(1, Math.round(NOTIFICATION_SMALL_ICON_DP * density));
            int contentSize = PromotedNotificationPolicy.fallbackIconContentSize(size);
            int inset = Math.max(0, (size - contentSize) / 2);
            Bitmap bitmap = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888);
            bitmap.setDensity(context.getResources().getDisplayMetrics().densityDpi);
            drawable.setBounds(inset, inset, inset + contentSize, inset + contentSize);
            drawable.draw(new Canvas(bitmap));
            return Notification.Builder.recoverBuilder(context, notification)
                    .setSmallIcon(Icon.createWithBitmap(bitmap))
                    .build();
        } catch (Throwable error) {
            Log.w(TAG, "Unable to compact Samsung fallback small icon" + " kind=" + error.getClass().getSimpleName());
            return notification;
        }
    }

    private static void finishProbe(NotificationKey key, long generation) {
        synchronized (LOCK) {
            finishProbeLocked(key, generation);
        }
    }

    private static void finishProbeLocked(NotificationKey key, long generation) {
        ProbeState state = PROBES.get(key);
        if (state != null && state.generation == generation) PROBES.remove(key);
        GENERATIONS.clearIfCurrent(key, generation);
    }

    private static void cancelProbeLocked(NotificationKey key) {
        GENERATIONS.invalidate(key);
        ProbeState previous = PROBES.remove(key);
        if (previous != null && previous.future != null) previous.future.cancel(false);
        SamsungNowBarCompat.clearPendingNowBarProbeIfMatches(key);
    }

    private static boolean canObserveNotifications(Context context, NotificationManager manager) {
        try {
            if (context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                    != PackageManager.PERMISSION_GRANTED) {
                return false;
            }
            return manager.areNotificationsEnabled();
        } catch (Throwable error) {
            return false;
        }
    }

    private static ActiveLivePost postNowBarLocked(
            Context app, NotificationManager manager, NotificationKey key, LiveActivityPriority priority,
            Notification nowBarCandidate) {
        ActiveLivePost post = prepareLivePostLocked(app, key, priority, nowBarCandidate);
        key.notify(manager, nowBarCandidate);
        LIVE_NOW_BAR_POSTS.put(key, new LiveNowBarPost(
                post.postedAt,
                post.timeoutAt,
                nowBarCandidate.getChannelId(),
                SamsungNowBarCompat.fingerprint(app),
                post.dismissalFingerprint,
                post.dismissalToken));
        recordLivePostLocked(manager, post);
        return post;
    }

    private static boolean wasConfirmedNowBarDroppedLocked(
            Context app,
            NotificationManager manager,
            NotificationKey key,
            Notification nextCandidate) {
        if (!SamsungNowBarCompat.SYSTEM_UI_ERROR_FALLBACK_ENABLED) return false;
        LiveNowBarPost prev = LIVE_NOW_BAR_POSTS.get(key);
        if (prev == null) return false;
        if (!prev.compatFingerprint.equals(SamsungNowBarCompat.fingerprint(app))) return false;
        long now = elapsedClock.getAsLong();
        if (now - prev.postedAt < CONFIRMED_SURVIVAL_MIN_AGE_MS) return false;
        if (prev.timeoutAt > 0L && now >= prev.timeoutAt - PROBE_DELIVERY_MARGIN_MS) return false;
        if (!canObserveChannel(app, manager, prev.channelId)
                || !canObserveDelivery(app, manager, nextCandidate)) {
            return false;
        }
        if (NotificationDismissalStore.wasDismissedForProbe(
                app, key, prev.dismissalFingerprint, prev.dismissalToken)) {
            return false;
        }
        Boolean active = isNotificationActive(app, manager, key);
        return Boolean.FALSE.equals(active);
    }

    private static Boolean isNotificationActive(
            Context context, NotificationManager manager, NotificationKey key) {
        StatusBarNotification[] active = activeNotifications(manager, key);
        if (active == null) return null;
        for (var status : active) {
            if (key.matches(status, context.getPackageName())) return Boolean.TRUE;
        }
        return Boolean.FALSE;
    }

    private static StatusBarNotification[] activeNotifications(
            NotificationManager manager, NotificationKey key) {
        try {
            return manager.getActiveNotifications();
        } catch (Throwable error) {
            Log.w(TAG, "Unable to inspect active notifications key=" + key.logLabel()
                    + " kind=" + error.getClass().getSimpleName());
            return null;
        }
    }

    private static boolean canObserveChannel(
            Context context, NotificationManager manager, String channelId) {
        try {
            if (!canObserveNotifications(context, manager)) return false;
            if (channelId == null || channelId.isEmpty()) return true;
            NotificationChannel channel = manager.getNotificationChannel(channelId);
            return channel != null
                    && channel.getImportance() != NotificationManager.IMPORTANCE_NONE;
        } catch (Throwable error) {
            return false;
        }
    }

    private static boolean canObserveDelivery(Context context, NotificationManager manager,
                                              Notification notification) {
        if (notification == null) return false;
        String channelId = notification.getChannelId();
        if (channelId == null || channelId.isEmpty()) return false;
        return canObserveChannel(context, manager, channelId);
    }

    private static Notification genericClone(Notification source) {
        Notification copy = source.clone();
        Bundle extras = copy.extras;
        if (extras == null || extras.isEmpty()) return copy;
        extras.remove(EXTRA_SHOW_SMALL_ICON);
        Iterator<String> keys = extras.keySet().iterator();
        while (keys.hasNext()) {
            String key = keys.next();
            if (key.startsWith(SAMSUNG_NOW_BAR_PREFIX)
                    || key.startsWith(SAMSUNG_REMINDER_PREFIX)) {
                keys.remove();
            }
        }
        return copy;
    }

    private static void restoreLivePostsLocked(
            Context app, NotificationManager manager, NotificationKey trigger) {
        if (restoredLivePosts || app == null) return;
        StatusBarNotification[] active = activeNotifications(manager, trigger);
        if (active == null) return;
        Map<String, String> labels = null;
        long now = elapsedClock.getAsLong();
        for (var status : active) {
            if (status == null || status.getTag() != null
                    || !app.getPackageName().equals(status.getPackageName())) continue;
            Notification n = status.getNotification();
            if (n == null || n.extras == null || n.deleteIntent == null) continue;
            String token = n.extras.getString(LIVE_TOKEN, "");
            long posted = n.extras.getLong(LIVE_POSTED, -1L);
            long timeout = n.extras.getLong(LIVE_TIMEOUT, -1L);
            if (token.isEmpty() || posted < 0 || posted > now || timeout < 0
                    || (n.getTimeoutAfter() > 0) != (timeout > 0)
                    || timeout > 0 && timeout <= now) continue;
            if (labels == null) labels = NotificationDismissalStore.activeLabelsByToken(app);
            String label = labels.get(token);
            if (label == null) continue;
            NotificationKey key = NotificationKey.persisted(label, status.getId());
            for (LiveActivityPriority priority : LiveActivityPriority.values()) {
                if (!priority.sortKey().equals(n.getSortKey())) continue;
                ACTIVE_LIVE_POSTS.putIfAbsent(key, new ActiveLivePost(app, key, priority,
                        n.clone(), posted, timeout,
                        NotificationDismissalStore.activeFingerprint(app, key), token));
                break;
            }
        }
        restoredLivePosts = true;
    }

    private static ActiveLivePost prepareLivePostLocked(
            Context app, NotificationKey key, LiveActivityPriority priority,
            Notification postedNotification) {
        long now = elapsedClock.getAsLong();
        long timeoutAfter = postedNotification.getTimeoutAfter();
        ActiveLivePost post = new ActiveLivePost(
                app,
                key,
                priority == null ? LiveActivityPriority.LOWEST : priority,
                postedNotification,
                now,
                timeoutAfter > 0L ? now + timeoutAfter : 0L,
                NotificationDismissalStore.activeFingerprint(app, key),
                NotificationDismissalStore.activeToken(app, key));
        post.stamp(postedNotification);
        return post;
    }

    private static void recordLivePostLocked(NotificationManager manager, ActiveLivePost post) {
        ACTIVE_LIVE_POSTS.put(post.key, post);
        reassertHigherPriorityLocked(manager, post.key, post.priority);
    }

    private static void reassertHigherPriorityLocked(
            NotificationManager manager, NotificationKey postedKey,
            LiveActivityPriority postedPriority) {
        if (ACTIVE_LIVE_POSTS.size() <= 1 || postedPriority == null) return;
        long now = elapsedClock.getAsLong();
        java.util.ArrayList<ActiveLivePost> higher = new java.util.ArrayList<>();
        Iterator<Map.Entry<NotificationKey, ActiveLivePost>> iterator =
                ACTIVE_LIVE_POSTS.entrySet().iterator();
        while (iterator.hasNext()) {
            ActiveLivePost entry = iterator.next().getValue();
            if (entry.key.equals(postedKey)) continue;
            if (shouldPruneActiveLocked(manager, entry, now)) {
                iterator.remove();
                continue;
            }
            if (!entry.priority.outranks(postedPriority)) continue;
            Boolean active = isNotificationActive(entry.app, manager, entry.key);
            if (Boolean.FALSE.equals(active)) {
                iterator.remove();
                continue;
            }
            if (active == null) continue;
            higher.add(entry);
        }
        if (higher.isEmpty()) return;
        // Post lowest rank first so the highest priority card ends up most recently notified.
        higher.sort((a, b) -> {
            int rankDiff = Integer.compare(b.priority.rank(), a.priority.rank());
            return rankDiff != 0 ? rankDiff : Long.compare(a.postedAt, b.postedAt);
        });
        for (ActiveLivePost entry : higher) {
            try {
                reassertLocked(manager, entry);
            } catch (RuntimeException error) {
                Log.w(TAG, "Unable to re-assert higher priority live update key="
                        + entry.key.logLabel() + " kind=" + error.getClass().getSimpleName());
                ACTIVE_LIVE_POSTS.remove(entry.key);
            }
        }
    }

    private static void reassertTopRemainingLocked(
            NotificationManager manager, LiveActivityPriority removedPriority) {
        if (ACTIVE_LIVE_POSTS.isEmpty()) return;
        long now = elapsedClock.getAsLong();
        ActiveLivePost top = null;
        Iterator<Map.Entry<NotificationKey, ActiveLivePost>> iterator =
                ACTIVE_LIVE_POSTS.entrySet().iterator();
        while (iterator.hasNext()) {
            ActiveLivePost entry = iterator.next().getValue();
            if (shouldPruneActiveLocked(manager, entry, now)) {
                iterator.remove();
                continue;
            }
            Boolean active = isNotificationActive(entry.app, manager, entry.key);
            if (Boolean.FALSE.equals(active)) {
                iterator.remove();
                continue;
            }
            if (active == null) continue;
            if (top == null
                    || entry.priority.rank() < top.priority.rank()
                    || (entry.priority.rank() == top.priority.rank()
                        && entry.postedAt > top.postedAt)) {
                top = entry;
            }
        }
        if (top == null || top.priority.outranks(removedPriority)) return;
        try {
            reassertLocked(manager, top);
        } catch (RuntimeException error) {
            Log.w(TAG, "Unable to re-assert top remaining live update key="
                    + top.key.logLabel() + " kind=" + error.getClass().getSimpleName());
            ACTIVE_LIVE_POSTS.remove(top.key);
        }
    }

    private static boolean restoreFallbackLocked(
            NotificationManager manager, ActiveLivePost post, Notification fallback) {
        Notification replacement = withRemainingTimeoutLocked(post, fallback);
        if (replacement == null) {
            SamsungNowBarCompat.clearPendingNowBarProbeIfMatches(post.key);
            return false;
        }
        post.stamp(replacement);
        post.key.notify(manager, replacement);
        post.notification = replacement;
        ACTIVE_LIVE_POSTS.put(post.key, post);
        return true;
    }

    private static void reassertLocked(NotificationManager manager, ActiveLivePost entry) {
        Notification notification = withRemainingTimeoutLocked(entry, entry.notification);
        if (notification != null) entry.key.notify(manager, notification);
    }

    private static Notification withRemainingTimeoutLocked(
            ActiveLivePost entry, Notification notification) {
        if (entry.timeoutAt > 0L) {
            // Each notify restarts Android's relative timer. Account for time spent
            // checking active cards and leave the original notification untouched.
            long remaining = entry.timeoutAt - elapsedClock.getAsLong();
            if (remaining <= 0L) {
                ACTIVE_LIVE_POSTS.remove(entry.key, entry);
                return null;
            }
            notification = Notification.Builder.recoverBuilder(entry.app, notification.clone())
                    .setTimeoutAfter(remaining)
                    .build();
        }
        return notification;
    }

    private static boolean shouldPruneActiveLocked(
            NotificationManager manager, ActiveLivePost entry, long now) {
        if (entry == null) return true;
        if (entry.timeoutAt > 0L && now >= entry.timeoutAt) return true;
        if (NotificationDismissalStore.wasDismissedForProbe(
                entry.app, entry.key, entry.dismissalFingerprint, entry.dismissalToken)) {
            return true;
        }
        return !canObserveDelivery(entry.app, manager, entry.notification);
    }

    private static final class ActiveLivePost {
        final Context app;
        final NotificationKey key;
        final LiveActivityPriority priority;
        Notification notification;
        final long postedAt;
        final long timeoutAt;
        final String dismissalFingerprint;
        final String dismissalToken;

        void stamp(Notification value) {
            // Persist only the opaque dismissal generation and monotonic times on the card.
            // A reassertion or a compatibility fallback must retain its first deadline.
            if (!dismissalToken.isEmpty() && value.extras != null) {
                value.extras.putString(LIVE_TOKEN, dismissalToken);
                value.extras.putLong(LIVE_POSTED, postedAt);
                value.extras.putLong(LIVE_TIMEOUT, timeoutAt);
            }
        }

        ActiveLivePost(
                Context app,
                NotificationKey key,
                LiveActivityPriority priority,
                Notification notification,
                long postedAt,
                long timeoutAt,
                String dismissalFingerprint,
                String dismissalToken) {
            this.app = app;
            this.key = key;
            this.priority = priority;
            this.notification = notification;
            this.postedAt = postedAt;
            this.timeoutAt = timeoutAt;
            this.dismissalFingerprint = dismissalFingerprint == null ? "" : dismissalFingerprint;
            this.dismissalToken = dismissalToken == null ? "" : dismissalToken;
        }
    }

    private static final class LiveNowBarPost {
        final long postedAt;
        final long timeoutAt;
        final String channelId;
        final String compatFingerprint;
        final String dismissalFingerprint;
        final String dismissalToken;

        LiveNowBarPost(
                long postedAt,
                long timeoutAt,
                String channelId,
                String compatFingerprint,
                String dismissalFingerprint,
                String dismissalToken) {
            this.postedAt = postedAt;
            this.timeoutAt = timeoutAt;
            this.channelId = channelId == null ? "" : channelId;
            this.compatFingerprint = compatFingerprint == null ? "" : compatFingerprint;
            this.dismissalFingerprint = dismissalFingerprint == null ? "" : dismissalFingerprint;
            this.dismissalToken = dismissalToken == null ? "" : dismissalToken;
        }
    }

    private static final class ProbeState {
        long generation;
        Notification generic;
        Notification pickupFallback;
        // Priority reconciliation can prune a missing card before its fallback probe runs.
        ActiveLivePost post;
        ScheduledFuture<?> future;

        ProbeState(
                long generation,
                Notification generic,
                Notification pickupFallback,
                ActiveLivePost post) {
            this.generation = generation;
            this.generic = generic;
            this.pickupFallback = pickupFallback;
            this.post = post;
        }
    }
}

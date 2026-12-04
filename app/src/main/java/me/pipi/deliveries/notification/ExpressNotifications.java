package me.pipi.deliveries.notification;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationChannelGroup;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.drawable.Icon;
import android.os.Build;
import android.text.SpannableString;
import android.text.Spanned;
import android.text.style.ForegroundColorSpan;

import java.lang.ref.WeakReference;
import java.util.Collections;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import me.pipi.deliveries.R;
import me.pipi.deliveries.data.ExpressStructuredNodeStatus;
import me.pipi.deliveries.feature.express.ExpressDetailActivity;
import me.pipi.deliveries.feature.express.ExpressListActivity;
import me.pipi.deliveries.feature.express.ExpressStatusColors;
import me.pipi.deliveries.model.ExpressItem;
import me.pipi.deliveries.model.ExpressTimeCodec;
import me.pipi.deliveries.model.ExpressTimeline;
import me.pipi.deliveries.model.StatusSemantic;
import me.pipi.deliveries.model.WorkerStatusProjection;
import me.pipi.deliveries.util.CjkSpacing;

/** Status notification renderer using only local vector and courier resources. */
public final class ExpressNotifications {
    static final String LEGACY_CHANNEL = "express_status";
    private static final String LEGACY_SUMMARY_CHANNEL = "express_group_summary";
    static final String STATUS_GROUP_KEY = "me.pipi.deliveries.express.STATUS_GROUP";
    static final int STATUS_SUMMARY_ID = 0x43fffffe;
    static final String ACTION_STATUS_NOTIFICATION_DISMISSED =
            "me.pipi.deliveries.notification.EXPRESS_STATUS_DISMISSED";
    public static final String EXTRA_TAPPED_STATUS_NOTIFICATION_ID =
            "express_tapped_status_notification_id";
    static final String EXTRA_DISMISSED_STATUS_NOTIFICATION_ID =
            "express_dismissed_status_notification_id";
    static final String EXTRA_STATUS_POST_TOKEN = "express_status_post_token";
    static final String GROUP_IMPORTANT = "express_important";
    static final String GROUP_REGULAR = "express_regular";
    static final String CHANNEL_PICKED = "express_picked";
    static final String CHANNEL_DELIVERY = "express_delivery";
    static final String CHANNEL_WAITING_PICKUP = "express_waiting_pickup";
    static final String CHANNEL_DANGER = "express_danger";
    static final String CHANNEL_CANCELLED = "express_cancelled";
    static final String CHANNEL_ORDERED = "express_ordered";
    static final String CHANNEL_SHIPPED = "express_shipped";
    static final String CHANNEL_TRANSIT = "express_transit";
    static final String CHANNEL_COMPLETED = "express_completed";

    private static final ExecutorService DISMISS_EXECUTOR =
            Executors.newSingleThreadExecutor(runnable -> {
                Thread thread = new Thread(runnable, "deliveries-status-notification-dismiss");
                thread.setDaemon(true);
                return thread;
            });
    private static WeakReference<NotificationManager> initializedChannelManager;
    static volatile String manufacturerOverrideForTest;

    private ExpressNotifications() {}

    static void setManufacturerOverrideForTest(String manufacturer) {
        manufacturerOverrideForTest = manufacturer;
    }

    static boolean isSamsungDevice() {
        String override = manufacturerOverrideForTest;
        String manufacturer = override != null ? override : Build.MANUFACTURER;
        return manufacturer != null && "samsung".equalsIgnoreCase(manufacturer.trim());
    }

    static boolean usesExplicitStatusGroup() {
        return Build.VERSION.SDK_INT >= 37 && !isSamsungDevice();
    }

    public static synchronized void ensureChannels(Context context) {
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager == null) return;
        if (initializedChannelManager != null && initializedChannelManager.get() == manager) {
            return;
        }
        manager.createNotificationChannelGroup(new NotificationChannelGroup(
                GROUP_IMPORTANT, context.getString(R.string.notification_group_important)));
        manager.createNotificationChannelGroup(new NotificationChannelGroup(
                GROUP_REGULAR, context.getString(R.string.notification_group_regular)));
        createChannel(manager, context, CHANNEL_PICKED,
                R.string.notification_channel_picked, GROUP_IMPORTANT,
                NotificationManager.IMPORTANCE_HIGH);
        createChannel(manager, context, CHANNEL_DELIVERY,
                R.string.notification_channel_delivery, GROUP_IMPORTANT,
                NotificationManager.IMPORTANCE_HIGH);
        createChannel(manager, context, CHANNEL_WAITING_PICKUP,
                R.string.notification_channel_waiting_pickup, GROUP_IMPORTANT,
                NotificationManager.IMPORTANCE_HIGH);
        createChannel(manager, context, CHANNEL_DANGER,
                R.string.notification_channel_danger, GROUP_IMPORTANT,
                NotificationManager.IMPORTANCE_HIGH);
        createChannel(manager, context, CHANNEL_CANCELLED,
                R.string.notification_channel_cancelled, GROUP_IMPORTANT,
                NotificationManager.IMPORTANCE_HIGH);
        createChannel(manager, context, CHANNEL_ORDERED,
                R.string.notification_channel_ordered, GROUP_REGULAR,
                NotificationManager.IMPORTANCE_DEFAULT);
        createChannel(manager, context, CHANNEL_SHIPPED,
                R.string.notification_channel_shipped, GROUP_REGULAR,
                NotificationManager.IMPORTANCE_DEFAULT);
        createChannel(manager, context, CHANNEL_TRANSIT,
                R.string.notification_channel_transit, GROUP_REGULAR,
                NotificationManager.IMPORTANCE_DEFAULT);
        createChannel(manager, context, CHANNEL_COMPLETED,
                R.string.notification_channel_completed, GROUP_REGULAR,
                NotificationManager.IMPORTANCE_DEFAULT);
        manager.deleteNotificationChannel(LEGACY_SUMMARY_CHANNEL);
        manager.deleteNotificationChannel(LEGACY_CHANNEL);
        initializedChannelManager = new WeakReference<>(manager);
    }

    static void clearReplacedDeliveryNotifications(Context context) {
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager == null) return;
        Set<Integer> cancelledIds = new HashSet<>();
        for (android.service.notification.StatusBarNotification active : manager.getActiveNotifications()) {
            if (CHANNEL_DELIVERY.equals(active.getNotification().getChannelId())) {
                manager.cancel(active.getTag(), active.getId());
                if (active.getTag() == null) cancelledIds.add(active.getId());
            }
        }
        if (!cancelledIds.isEmpty()) {
            reconcileStatusGroupSummary(context, manager, 0, null, 0L, cancelledIds);
        }
    }

    public static boolean post(Context context, ExpressItem item) {
        return post(context, item, item == null ? StatusSemantic.UNKNOWN : item.semantic);
    }

    /** Notification eligibility and channel retain the event status; all visible fields use the list projection. */
    public static boolean post(Context context, ExpressItem item, StatusSemantic eventStatus) {
        if (item == null) return true;
        // Lite has no pickup-code notifications: delivery is represented by the live surface,
        // including when that surface is disabled, matching Pipi's no-pickup-info rule.
        if (eventStatus == StatusSemantic.DELIVERY) {
            cancel(context, item.rowId);
            return true;
        }
        String channelId = channelId(eventStatus);
        if (channelId == null) return true;
        if (Build.VERSION.SDK_INT >= 33
                && context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED) return false;
        ensureChannels(context);
        int notificationId = (int) (item.rowId & 0x7fffffff);
        Intent open = new Intent(context, ExpressDetailActivity.class)
                .putExtra(ExpressDetailActivity.EXTRA_ROW_ID, item.rowId)
                .putExtra(EXTRA_TAPPED_STATUS_NOTIFICATION_ID, notificationId);
        PendingIntent content = PendingIntent.getActivity(
                context, notificationId, open,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        String rawDetail = ExpressTimeline.displayHeadline(item);
        String detail = CjkSpacing.format(
                rawDetail == null || rawDetail.trim().isEmpty() ? "物流状态已更新" : rawDetail);
        int accent = ExpressStatusColors.accent(context, item);
        boolean grouped = usesExplicitStatusGroup();
        String plainTitle = notificationTitle(item);
        CharSequence contentTitle = grouped
                ? semanticTitle(plainTitle, item.displayStatus(), accent)
                : plainTitle;
        Notification.Builder builder = new Notification.Builder(context, channelId)
                .setSmallIcon(R.drawable.ic_local_shipping)
                .setColorized(false)
                .setContentTitle(contentTitle)
                .setContentText(breakableText(detail))
                .setStyle(new Notification.BigTextStyle().bigText(breakableText(detail)))
                .setContentIntent(content)
                .setWhen(item.statusEventTime > 0L ? item.statusEventTime : item.updatedAt)
                .setAutoCancel(true)
                .setOnlyAlertOnce(true)
                .setCategory(Notification.CATEGORY_STATUS);
        if (grouped) {
            String postToken = UUID.randomUUID().toString();
            Intent dismiss = new Intent(context, ExpressNotificationDismissReceiver.class)
                    .setAction(ACTION_STATUS_NOTIFICATION_DISMISSED)
                    .putExtra(EXTRA_DISMISSED_STATUS_NOTIFICATION_ID, notificationId)
                    .putExtra(EXTRA_STATUS_POST_TOKEN, postToken);
            PendingIntent deleteIntent = PendingIntent.getBroadcast(
                    context, notificationId, dismiss,
                    PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
            android.os.Bundle statusExtras = new android.os.Bundle();
            statusExtras.putString(EXTRA_STATUS_POST_TOKEN, postToken);
            builder.setGroup(STATUS_GROUP_KEY)
                    .setGroupAlertBehavior(Notification.GROUP_ALERT_CHILDREN)
                    .setDeleteIntent(deleteIntent)
                    .addExtras(statusExtras);
        } else if (accent != 0) {
            builder.setColor(accent);
        }
        int logo = item.displayIconResource();
        if (logo != R.drawable.ic_card_express_cp_default) {
            builder.setLargeIcon(Icon.createWithResource(context, logo));
        }
        Notification notification = builder.build();
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager == null) throw new IllegalStateException("Notification service unavailable");
        long postTimeMs = System.currentTimeMillis();
        manager.notify(notificationId, notification);
        if (grouped) {
            reconcileStatusGroupSummary(
                    context, manager, notificationId, channelId, postTimeMs, Collections.emptySet());
        } else {
            manager.cancel(STATUS_SUMMARY_ID);
        }
        return true;
    }

    public static void cancel(Context context, long rowId) {
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager == null) return;
        int cancelledId = (int) (rowId & 0x7fffffff);
        manager.cancel(cancelledId);
        reconcileStatusGroupSummary(
                context, manager, 0, null, 0L, Collections.singleton(cancelledId));
    }

    public static void onNotificationActivityOpened(Context context, Intent intent) {
        if (context == null) return;
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager == null) return;
        int tappedId = intent == null ? 0 : intent.getIntExtra(EXTRA_TAPPED_STATUS_NOTIFICATION_ID, 0);
        if (tappedId != 0) {
            intent.removeExtra(EXTRA_TAPPED_STATUS_NOTIFICATION_ID);
            try {
                manager.cancel(tappedId);
            } catch (RuntimeException ignored) {
            }
            reconcileStatusGroupSummary(
                    context, manager, 0, null, 0L, Collections.singleton(tappedId));
        } else if (usesExplicitStatusGroup()) {
            reconcileStatusGroupSummary(context, manager, 0, null, 0L, Collections.emptySet());
        }
    }

    static void dispatchStatusNotificationDismissed(
            BroadcastReceiver receiver, Context context, Intent intent) {
        if (context == null || intent == null
                || !ACTION_STATUS_NOTIFICATION_DISMISSED.equals(intent.getAction())) {
            return;
        }
        Context application = context.getApplicationContext();
        Context app = application != null ? application : context;
        Intent snapshot = new Intent(intent);
        BroadcastReceiver.PendingResult pending = null;
        if (receiver != null) {
            try {
                pending = receiver.goAsync();
            } catch (RuntimeException ignored) {
            }
        }
        BroadcastReceiver.PendingResult asyncResult = pending;
        DISMISS_EXECUTOR.execute(() -> {
            try {
                onStatusNotificationDismissed(app, snapshot);
            } finally {
                if (asyncResult != null) {
                    try {
                        asyncResult.finish();
                    } catch (RuntimeException ignored) {
                    }
                }
            }
        });
    }

    static void awaitDismissReconciliationForTest() throws Exception {
        DISMISS_EXECUTOR.submit(() -> {}).get(5, TimeUnit.SECONDS);
    }

    public static void onStatusNotificationDismissed(Context context, Intent intent) {
        if (context == null || intent == null
                || !ACTION_STATUS_NOTIFICATION_DISMISSED.equals(intent.getAction())) {
            return;
        }
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager == null) return;
        int dismissedId = intent.getIntExtra(EXTRA_DISMISSED_STATUS_NOTIFICATION_ID, 0);
        if (dismissedId == 0) return;
        String dismissedToken = intent.getStringExtra(EXTRA_STATUS_POST_TOKEN);
        boolean replacedByNewerPost = false;
        try {
            android.service.notification.StatusBarNotification[] active = manager.getActiveNotifications();
            if (active != null) {
                String packageName = context.getPackageName();
                for (android.service.notification.StatusBarNotification sbn : active) {
                    if (sbn == null || sbn.getTag() != null || sbn.getId() != dismissedId
                            || !Objects.equals(packageName, sbn.getPackageName())) {
                        continue;
                    }
                    Notification live = sbn.getNotification();
                    String liveToken = live == null || live.extras == null
                            ? null : live.extras.getString(EXTRA_STATUS_POST_TOKEN);
                    if (dismissedToken != null && !dismissedToken.isEmpty()
                            && !Objects.equals(dismissedToken, liveToken)) {
                        replacedByNewerPost = true;
                    } else {
                        manager.cancel(dismissedId);
                    }
                    break;
                }
            }
        } catch (Throwable ignored) {
        }
        reconcileStatusGroupSummary(
                context,
                manager,
                0,
                null,
                0L,
                replacedByNewerPost ? Collections.emptySet() : Collections.singleton(dismissedId));
    }

    private static final class ActiveChildSummaryCandidate {
        final int id;
        final String channelId;
        final long postTimeMs;

        ActiveChildSummaryCandidate(int id, String channelId, long postTimeMs) {
            this.id = id;
            this.channelId = channelId;
            this.postTimeMs = postTimeMs;
        }
    }

    private static void reconcileStatusGroupSummary(
            Context context,
            NotificationManager manager,
            int newlyPostedId,
            String newlyPostedChannelId,
            long newlyPostedPostTimeMs,
            Set<Integer> newlyCancelledIds) {
        if (context == null || manager == null) return;
        if (!usesExplicitStatusGroup()) {
            try {
                manager.cancel(STATUS_SUMMARY_ID);
            } catch (RuntimeException ignored) {
            }
            return;
        }
        android.service.notification.StatusBarNotification[] active;
        try {
            active = manager.getActiveNotifications();
        } catch (Throwable ignored) {
            return;
        }
        String packageName = context.getPackageName();
        Set<Integer> cancelled = newlyCancelledIds == null ? Collections.emptySet() : newlyCancelledIds;
        Map<Integer, ActiveChildSummaryCandidate> activeChildren = new LinkedHashMap<>();
        boolean summaryActive = false;
        String existingSummaryChannelId = "";
        if (active != null) {
            for (android.service.notification.StatusBarNotification sbn : active) {
                if (sbn == null || sbn.getTag() != null
                        || !Objects.equals(packageName, sbn.getPackageName())) {
                    continue;
                }
                if (sbn.getId() == STATUS_SUMMARY_ID) {
                    summaryActive = true;
                    Notification summaryNotif = sbn.getNotification();
                    existingSummaryChannelId = summaryNotif == null
                            || summaryNotif.getChannelId() == null
                            ? "" : summaryNotif.getChannelId();
                    continue;
                }
                if (cancelled.contains(sbn.getId())) {
                    continue;
                }
                Notification notification = sbn.getNotification();
                if (notification != null
                        && STATUS_GROUP_KEY.equals(notification.getGroup())
                        && (notification.flags & Notification.FLAG_GROUP_SUMMARY) == 0) {
                    String childChannel = notification.getChannelId();
                    long postTime = sbn.getPostTime();
                    if (sbn.getId() == newlyPostedId
                            && newlyPostedChannelId != null
                            && !newlyPostedChannelId.isEmpty()) {
                        childChannel = newlyPostedChannelId;
                    }
                    if (childChannel != null
                            && !childChannel.isEmpty()
                            && !channelBlocked(manager, childChannel)) {
                        activeChildren.put(
                                sbn.getId(),
                                new ActiveChildSummaryCandidate(sbn.getId(), childChannel, postTime));
                    }
                }
            }
        }
        if (newlyPostedId != 0
                && !cancelled.contains(newlyPostedId)
                && !activeChildren.containsKey(newlyPostedId)
                && newlyPostedChannelId != null
                && !newlyPostedChannelId.isEmpty()
                && !channelBlocked(manager, newlyPostedChannelId)) {
            long fallbackPostTime = newlyPostedPostTimeMs > 0L
                    ? newlyPostedPostTimeMs : System.currentTimeMillis();
            activeChildren.put(
                    newlyPostedId,
                    new ActiveChildSummaryCandidate(
                            newlyPostedId, newlyPostedChannelId, fallbackPostTime));
        }
        for (Integer cancelledId : cancelled) {
            if (cancelledId != null) activeChildren.remove(cancelledId);
        }
        if (activeChildren.size() >= 2) {
            ActiveChildSummaryCandidate newest = null;
            for (ActiveChildSummaryCandidate candidate : activeChildren.values()) {
                if (newest == null
                        || candidate.postTimeMs > newest.postTimeMs
                        || (candidate.postTimeMs == newest.postTimeMs
                                && candidate.id > newest.id)) {
                    newest = candidate;
                }
            }
            if (newest == null) return;
            String newestChildChannelId = newest.channelId;
            if (summaryActive && Objects.equals(newestChildChannelId, existingSummaryChannelId)) {
                return;
            }
            ensureChannels(context);
            Intent openList = new Intent(context, ExpressListActivity.class)
                    .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
            PendingIntent pending = PendingIntent.getActivity(
                    context, STATUS_SUMMARY_ID, openList,
                    PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
            Notification summary = new Notification.Builder(context, newestChildChannelId)
                    .setSmallIcon(R.drawable.ic_local_shipping)
                    .setColorized(false)
                    .setGroup(STATUS_GROUP_KEY)
                    .setGroupSummary(true)
                    .setGroupAlertBehavior(Notification.GROUP_ALERT_CHILDREN)
                    .setAutoCancel(true)
                    .setOnlyAlertOnce(true)
                    .setContentIntent(pending)
                    .setCategory(Notification.CATEGORY_STATUS)
                    .build();
            try {
                manager.notify(STATUS_SUMMARY_ID, summary);
            } catch (RuntimeException ignored) {
            }
        } else {
            try {
                manager.cancel(STATUS_SUMMARY_ID);
            } catch (RuntimeException ignored) {
            }
        }
    }

    /**
     * 与 Pipi 的 ExpressSourcePolicy.shouldNotifyTrackChange 同口径（三端统一）：只有**状态变了**，
     * 或者**出现了更新的事件**（事件时间更晚且标题/正文确实变了），才是一次新通知。
     *
     * <p>原来只比标题/正文文案：接口 5 按件详情把摘要换成全量轨迹的头条时，八票早已签收的件在
     * 同一分钟被重新通知一遍「已签收」（2026-09-05 Fold7 实测）。文案变了但事件没变，不是新事件。</p>
     */
    public static boolean shouldPostUpdate(ExpressItem previous, ExpressItem current) {
        if (previous == null || current == null) return false;
        if (isFrozenSigned(previous, current)) return false;
        return shouldPostUpdate(
                previous.semantic, rawNotificationTitle(previous),
                ExpressTimeline.displayHeadline(previous),
                eventTime(previous),
                current.semantic, rawNotificationTitle(current),
                ExpressTimeline.displayHeadline(current),
                eventTime(current));
    }

    /**
     * 用户定 2026-09-25（方案 B）：账号订单投影后并进已有运单行的那一轮只看展示状态——状态变了才通知，更新的事件
     * 配上换了的文案不算（Pixel 上已签收的圆通运单行并进同样已签收的京东订单，被当成新事件推了一遍）。已签收冻结
     * 规则照旧。{@code current} 是这一行合并后在列表和通知里显示的样子。
     */
    public static boolean shouldPostStatusChange(ExpressItem previous, ExpressItem current) {
        if (previous == null || current == null) return false;
        if (isFrozenSigned(previous, current)) return false;
        return previous.semantic != current.semantic;
    }

    /**
     * Owner 2026-11-28 (§8 #3 A4 narrowing, four-client parity): suppresses ordinary notifications
     * ONLY when {@code previous} had structured {@link StatusSemantic#COMPLETED} (with a real
     * waybill) AND {@code current} remains structured {@link StatusSemantic#COMPLETED}. Real
     * transitions out of {@code COMPLETED} notify normally, and prose-inferred completions are excluded.
     */
    public static boolean isFrozenSigned(ExpressItem previous, ExpressItem current) {
        return isFrozenSigned(previous) && hasStructuredCompletedStatus(current);
    }

    public static boolean isFrozenSigned(ExpressItem item) {
        return hasStructuredCompletedStatus(item)
                && (!item.isAccountOrder() || !item.projectedWaybill.isEmpty());
    }

    static boolean hasStructuredCompletedStatus(ExpressItem item) {
        if (item == null || item.semantic != StatusSemantic.COMPLETED) return false;
        WorkerStatusProjection projection = WorkerStatusProjection.cached(item.tracksJson);
        if (projection != null) {
            return projection.semantic == StatusSemantic.COMPLETED && projection.structured;
        }
        // L10-1: Lite writes semantic.label ("已签收") into statusDescription even for prose-inferred
        // parcels (ExpressQueryResult:159, ExpressRepository:5755), so statusDescription is NEVER
        // treated as structured completion evidence.
        if (item.statusStructured
                || (item.sourceStatusStructured && item.sourceSemantic == StatusSemantic.COMPLETED)) {
            return true;
        }
        return hasLatestRawStructuredCompletedNode(item);
    }

    /**
     * Delegates to {@link ExpressStructuredNodeStatus} shared zero-divergence with Pipi (P12-6).
     */
    private static boolean hasLatestRawStructuredCompletedNode(ExpressItem item) {
        String tracksJson = item == null ? null : item.tracksJson;
        if (tracksJson == null || tracksJson.trim().isEmpty()) return false;
        String provider = !item.manualTimelineProvider.isEmpty()
                ? item.manualTimelineProvider
                : (item.stateOwner.isEmpty() ? item.source : item.stateOwner);
        return ExpressStructuredNodeStatus.hasLatestStructuredCompletedNode(
                provider, item.sourceProvider, tracksJson);
    }

    public static boolean isFrozenJingDong(ExpressItem item) {
        return item != null && item.isJingDongSource() && isFrozenSigned(item);
    }

    static boolean shouldPostUpdate(
            StatusSemantic previousSemantic, String previousTitle, String previousDetail,
            long previousEventTime,
            StatusSemantic currentSemantic, String currentTitle, String currentDetail,
            long currentEventTime) {
        boolean statusChanged = previousSemantic != currentSemantic;
        boolean visibleChanged = !previousTitle.equals(currentTitle)
                || !breakableText(previousDetail).toString().equals(
                        breakableText(currentDetail).toString());
        // 上一版没有事件时间（列表摘要那一轮把行写回成没有时间的摘要，下一轮按件详情再写回
        // 带时间的全量：Fold7 2026-09-05 15:30 实测六票已签收件 previous=COMPLETED@0 → current@T）
        // 不算「更新的事件」——那不是新事件，是同一件事的两种写法。
        boolean newerEvent = previousEventTime > 0L && currentEventTime > previousEventTime;
        return statusChanged || (visibleChanged && newerEvent);
    }

    public static long eventTime(ExpressItem item) {
        if (item.statusEventTime > 0L) return item.statusEventTime;
        return ExpressTimeCodec.parse(item.latestTime);
    }

    static String channelId(StatusSemantic semantic) {
        switch (semantic == null ? StatusSemantic.UNKNOWN : semantic) {
            case PICKED: return CHANNEL_PICKED;
            case DELIVERY: return CHANNEL_DELIVERY;
            case WAITING_PICKUP: return CHANNEL_WAITING_PICKUP;
            case DANGER: return CHANNEL_DANGER;
            case CANCELLED: return CHANNEL_CANCELLED;
            case ORDERED: return CHANNEL_ORDERED;
            case SHIPPED: return CHANNEL_SHIPPED;
            case TRANSIT: return CHANNEL_TRANSIT;
            case COMPLETED: return CHANNEL_COMPLETED;
            default: return null;
        }
    }

    private static void createChannel(
            NotificationManager manager, Context context, String id, int name,
            String group, int importance) {
        NotificationChannel channel = new NotificationChannel(
                id, context.getString(name), importance);
        channel.setDescription(context.getString(R.string.notification_channel_description));
        channel.setGroup(group);
        manager.createNotificationChannel(channel);
    }

    static String notificationTitle(ExpressItem item) {
        return CjkSpacing.format(rawNotificationTitle(item));
    }

    static CharSequence semanticTitle(String title, String statusLabel, int accent) {
        if (title == null || title.isEmpty()) return "";
        String formattedStatus = CjkSpacing.format(statusLabel == null ? "" : statusLabel.trim());
        if (accent == 0 || formattedStatus.isEmpty() || !title.endsWith(formattedStatus)) {
            return title;
        }
        int start = title.length() - formattedStatus.length();
        SpannableString spannable = new SpannableString(title);
        spannable.setSpan(new ForegroundColorSpan(accent), start, title.length(),
                Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
        return spannable;
    }

    private static String rawNotificationTitle(ExpressItem item) {
        if (item == null) return "";
        String number = item.displayWaybill();
        String suffix = number.length() <= 4
                ? number : number.substring(number.length() - 4);
        String meta = suffix.isEmpty()
                ? item.displayStatus() : suffix + " · " + item.displayStatus();
        String company = item.displayCompany();
        String carrier = company == null || company.trim().isEmpty() ? "快递" : company.trim();
        return carrier + " " + meta;
    }

    static CharSequence breakableText(String value) {
        if (value == null || value.isEmpty()) return "";
        StringBuilder output = new StringBuilder(value.length() * 2);
        for (int index = 0; index < value.length(); index++) {
            char current = value.charAt(index);
            if (index > 0 && asciiWord(value.charAt(index - 1)) && asciiWord(current)) {
                output.append('\u200B');
            }
            output.append(current);
        }
        return output;
    }

    private static boolean channelBlocked(NotificationManager manager, String channelId) {
        try {
            if (!manager.areNotificationsEnabled()) return true;
            if (channelId == null || channelId.isEmpty()) return false;
            NotificationChannel channel = manager.getNotificationChannel(channelId);
            if (channel == null) return false;
            if (channel.getImportance() == NotificationManager.IMPORTANCE_NONE) return true;
            String groupId = channel.getGroup();
            if (groupId != null && !groupId.isEmpty()) {
                try {
                    NotificationChannelGroup group = manager.getNotificationChannelGroup(groupId);
                    if (group != null && group.isBlocked()) return true;
                } catch (RuntimeException ignored) {
                }
            }
            return false;
        } catch (RuntimeException unavailable) {
            return false;
        }
    }

    private static boolean asciiWord(char value) {
        return (value >= '0' && value <= '9')
                || (value >= 'A' && value <= 'Z')
                || (value >= 'a' && value <= 'z');
    }
}

package me.pipi.deliveries.notification;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationChannelGroup;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.drawable.Icon;
import android.os.Build;

import java.util.HashSet;
import java.util.Locale;
import java.util.Objects;
import java.util.Set;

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
    static final String STATUS_GROUP_KEY = "me.pipi.deliveries.express.STATUS_GROUP";
    static final int STATUS_SUMMARY_ID = 0x43fffffe;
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

    private static boolean channelsInitialized;

    private ExpressNotifications() {}

    public static synchronized void ensureChannels(Context context) {
        if (channelsInitialized) return;
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager == null) return;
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
        manager.deleteNotificationChannel(LEGACY_CHANNEL);
        channelsInitialized = true;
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
            reconcileStatusGroupSummary(context, manager, 0, cancelledIds);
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
                .putExtra(ExpressDetailActivity.EXTRA_ROW_ID, item.rowId);
        PendingIntent content = PendingIntent.getActivity(
                context, notificationId, open,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        String rawDetail = ExpressTimeline.displayHeadline(item);
        String detail = CjkSpacing.format(
                rawDetail == null || rawDetail.trim().isEmpty() ? "物流状态已更新" : rawDetail);
        Notification.Builder builder = new Notification.Builder(context, channelId)
                .setSmallIcon(R.drawable.ic_local_shipping)
                .setColorized(false)
                .setContentTitle(notificationTitle(item))
                .setContentText(breakableText(detail))
                .setStyle(new Notification.BigTextStyle().bigText(breakableText(detail)))
                .setContentIntent(content)
                .setWhen(item.statusEventTime > 0L ? item.statusEventTime : item.updatedAt)
                .setAutoCancel(true)
                .setOnlyAlertOnce(true)
                .setGroup(STATUS_GROUP_KEY)
                .setGroupAlertBehavior(Notification.GROUP_ALERT_CHILDREN)
                .setCategory(Notification.CATEGORY_STATUS);
        int accent = ExpressStatusColors.accent(context, item);
        if (Build.VERSION.SDK_INT < 37 && accent != 0) builder.setColor(accent);
        int logo = item.displayIconResource();
        if (logo != R.drawable.ic_card_express_cp_default) {
            builder.setLargeIcon(Icon.createWithResource(context, logo));
        }
        Notification notification = builder.build();
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager == null) throw new IllegalStateException("Notification service unavailable");
        manager.notify(notificationId, notification);
        reconcileStatusGroupSummary(context, manager, notificationId, java.util.Collections.emptySet());
        return true;
    }

    public static void cancel(Context context, long rowId) {
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager == null) return;
        int cancelledId = (int) (rowId & 0x7fffffff);
        manager.cancel(cancelledId);
        reconcileStatusGroupSummary(context, manager, 0, java.util.Collections.singleton(cancelledId));
    }

    private static void reconcileStatusGroupSummary(
            Context context,
            NotificationManager manager,
            int newlyPostedId,
            Set<Integer> newlyCancelledIds) {
        if (context == null || manager == null) return;
        android.service.notification.StatusBarNotification[] active;
        try {
            active = manager.getActiveNotifications();
        } catch (Throwable ignored) {
            return;
        }
        String packageName = context.getPackageName();
        Set<Integer> activeChildIds = new HashSet<>();
        boolean summaryActive = false;
        if (active != null) {
            for (android.service.notification.StatusBarNotification sbn : active) {
                if (sbn == null || sbn.getTag() != null
                        || !Objects.equals(packageName, sbn.getPackageName())) {
                    continue;
                }
                if (sbn.getId() == STATUS_SUMMARY_ID) {
                    summaryActive = true;
                    continue;
                }
                Notification notification = sbn.getNotification();
                if (notification != null
                        && STATUS_GROUP_KEY.equals(notification.getGroup())
                        && (notification.flags & Notification.FLAG_GROUP_SUMMARY) == 0) {
                    activeChildIds.add(sbn.getId());
                }
            }
        }
        if (newlyPostedId != 0) activeChildIds.add(newlyPostedId);
        if (newlyCancelledIds != null && !newlyCancelledIds.isEmpty()) {
            activeChildIds.removeAll(newlyCancelledIds);
        }
        if (activeChildIds.size() >= 2) {
            if (summaryActive) return;
            ensureChannels(context);
            Intent openList = new Intent(context, ExpressListActivity.class)
                    .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
            PendingIntent pending = PendingIntent.getActivity(
                    context, STATUS_SUMMARY_ID, openList,
                    PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
            Notification summary = new Notification.Builder(context, CHANNEL_TRANSIT)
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

    private static boolean asciiWord(char value) {
        return (value >= '0' && value <= '9')
                || (value >= 'A' && value <= 'Z')
                || (value >= 'a' && value <= 'z');
    }
}

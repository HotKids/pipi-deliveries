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

import java.util.Locale;

import me.pipi.deliveries.R;
import me.pipi.deliveries.data.ExpressStatusLabels;
import me.pipi.deliveries.feature.express.ExpressDetailActivity;
import me.pipi.deliveries.feature.express.ExpressStatusColors;
import me.pipi.deliveries.model.ExpressItem;
import me.pipi.deliveries.model.ExpressStatusNormalizer;
import me.pipi.deliveries.model.ExpressTimeCodec;
import me.pipi.deliveries.model.ExpressTimeline;
import me.pipi.deliveries.model.StatusSemantic;
import me.pipi.deliveries.model.WorkerStatusProjection;
import me.pipi.deliveries.util.CjkSpacing;

import org.json.JSONArray;
import org.json.JSONObject;
import org.json.JSONTokener;

/** Status notification renderer using only local vector and courier resources. */
public final class ExpressNotifications {
    static final String LEGACY_CHANNEL = "express_status";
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
        for (android.service.notification.StatusBarNotification active : manager.getActiveNotifications()) {
            if (CHANNEL_DELIVERY.equals(active.getNotification().getChannelId())) {
                manager.cancel(active.getTag(), active.getId());
            }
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
        Intent open = new Intent(context, ExpressDetailActivity.class)
                .putExtra(ExpressDetailActivity.EXTRA_ROW_ID, item.rowId);
        PendingIntent content = PendingIntent.getActivity(
                context, (int) (item.rowId & 0x7fffffff), open,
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
                .setCategory(Notification.CATEGORY_STATUS);
        int accent = ExpressStatusColors.accent(context, item);
        if (accent != 0) builder.setColor(accent);
        int logo = item.displayIconResource();
        if (logo != R.drawable.ic_card_express_cp_default) {
            builder.setLargeIcon(Icon.createWithResource(context, logo));
        }
        Notification notification = builder.build();
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager == null) throw new IllegalStateException("Notification service unavailable");
        manager.notify((int) (item.rowId & 0x7fffffff), notification);
        return true;
    }

    public static void cancel(Context context, long rowId) {
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager != null) manager.cancel((int) (rowId & 0x7fffffff));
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
     * Aligned with Pipi {@code TrackTimelinePolicy.latestStructuredStatusEvidence} (L11-1):
     * inspects only timed, non-error nodes whose own provider schema recognizes a structured status
     * field, selects the newest timed structured node, and fails closed on same-second ties.
     */
    private static boolean hasLatestRawStructuredCompletedNode(ExpressItem item) {
        String tracksJson = item == null ? null : item.tracksJson;
        if (tracksJson == null || tracksJson.trim().isEmpty()) return false;
        String provider = !item.manualTimelineProvider.isEmpty()
                ? item.manualTimelineProvider
                : (item.stateOwner.isEmpty() ? item.source : item.stateOwner);
        String source = item.sourceProvider;
        boolean found = false;
        long newestTime = 0L;
        StatusSemantic newestSemantic = StatusSemantic.UNKNOWN;
        boolean ambiguousNewestTime = false;
        try {
            Object root = new JSONTokener(tracksJson.trim()).nextValue();
            JSONArray rows = root instanceof JSONArray ? (JSONArray) root
                    : root instanceof JSONObject ? ((JSONObject) root).optJSONArray("data") : null;
            if (rows == null) return false;
            for (int i = 0; i < rows.length(); i++) {
                JSONObject row = rows.optJSONObject(i);
                if (row == null || isProviderErrorRow(row)) continue;
                WorkerStatusProjection node = WorkerStatusProjection.nodeEvidence(row);
                long eventTime = node == null ? parseNodeEventTimeMillis(row) : node.eventAtMs;
                if (eventTime <= 0L || !hasProviderStructuredStatus(provider, source, row, node)) {
                    continue;
                }
                StatusSemantic semantic = node != null
                        ? node.semantic : rawStructuredEventSemantic(provider, source, row);
                if (!found || eventTime > newestTime) {
                    found = true;
                    newestTime = eventTime;
                    newestSemantic = semantic;
                    ambiguousNewestTime = false;
                } else if (eventTime == newestTime
                        && (semantic == StatusSemantic.UNKNOWN
                        || newestSemantic == StatusSemantic.UNKNOWN
                        || semantic != newestSemantic)) {
                    ambiguousNewestTime = true;
                }
            }
        } catch (Throwable ignored) {
            return false;
        }
        return found && !ambiguousNewestTime && newestSemantic == StatusSemantic.COMPLETED;
    }

    private static boolean isProviderErrorRow(JSONObject row) {
        for (String key : new String[]{
                "context", "desc", "description", "logisticDetail", "lastLogisticDetail", "message"
        }) {
            String value = usableString(row, key);
            if (!value.isEmpty()) return ExpressStatusNormalizer.isProviderErrorDetail(value);
        }
        return false;
    }

    private static long parseNodeEventTimeMillis(JSONObject row) {
        for (String key : new String[]{"time", "ftime", "logisticsGmtModified"}) {
            String value = usableString(row, key);
            if (!value.isEmpty()) return Math.max(0L, ExpressTimeCodec.parse(value));
        }
        return 0L;
    }

    private static boolean hasProviderStructuredStatus(
            String provider, String source, JSONObject row, WorkerStatusProjection node) {
        if (row == null) return false;
        if (node != null) return node.structured;
        String schema = statusSchema(provider, source, row);
        if ("jt_h5".equals(schema)) return ExpressTimeline.hasJtStatusLabel(row);
        if ("kuaidi100".equals(schema)) return row.has("statusCode");
        if ("kdniao".equals(schema)) return row.has("logisticsStatus");
        if ("v2".equals(schema)) return row.has("logisticsStatus");
        if ("meizu".equals(schema)) return StatusSemantic.meizuNodeSemantic(row) != null;
        switch (schema) {
            case "v3_jd":
            case "cainiao":
            case "v1":
            case "v3":
            case "v4":
            case "v5":
                return row.has("logisticsStatus") || row.has("logisticsStatusDesc");
            default:
                return false;
        }
    }

    private static StatusSemantic rawStructuredEventSemantic(
            String provider, String source, JSONObject row) {
        String schema = statusSchema(provider, source, row);
        if ("jt_h5".equals(schema)) {
            return ExpressTimeline.hasJtStatusLabel(row)
                    ? StatusSemantic.fromJtLabel(row.optString("jtStatusLabel"))
                    : StatusSemantic.UNKNOWN;
        }
        if ("kuaidi100".equals(schema) && row.has("statusCode")) {
            Object code = row.opt("statusCode");
            if (code instanceof String || code instanceof Number) {
                return StatusSemantic.fromKuaidi100EventCode(String.valueOf(code));
            }
            return StatusSemantic.UNKNOWN;
        }
        if ("meizu".equals(schema)) {
            StatusSemantic meizu = StatusSemantic.meizuNodeSemantic(row);
            return meizu == null ? StatusSemantic.UNKNOWN : meizu;
        }
        String raw = usableString(row, "logisticsStatus");
        String description = usableString(row, "logisticsStatusDesc");
        String detail = usableString(row, "_pipiStatusDetail");
        if (detail.isEmpty()) detail = usableString(row, "context");
        ExpressStatusLabels rules = ExpressStatusLabels.rules();
        switch (schema) {
            case "v2":
                if (!row.has("logisticsStatus")) return StatusSemantic.UNKNOWN;
                if (isSamsungJdSource(source)
                        && rules.oppoJdCancelledSign(raw, description, detail)) {
                    return StatusSemantic.CANCELLED;
                }
                StatusSemantic oppo = rules.code("v2", raw);
                if (oppo == null) return StatusSemantic.UNKNOWN;
                if (isSamsungJdSource(source)
                        && (oppo == StatusSemantic.ORDERED || oppo == StatusSemantic.SHIPPED)) {
                    return StatusSemantic.PICKED;
                }
                return oppo;
            case "kdniao":
                if (!row.has("logisticsStatus")) return StatusSemantic.UNKNOWN;
                StatusSemantic kdniao = rules.code("kdniao", raw);
                return kdniao != null ? kdniao : StatusSemantic.UNKNOWN;
            case "v3_jd":
                return fromSamsungJdNode(description, raw);
            case "cainiao":
                StatusSemantic cainiao = rules.code("cainiao", raw);
                if (cainiao != null) return cainiao;
                if (!raw.isEmpty()) return StatusSemantic.UNKNOWN;
                return StatusSemantic.fromStored("", description);
            case "v1":
                if (raw.isEmpty()) return StatusSemantic.fromStored("", description);
                StatusSemantic v1 = rules.code("v1NonCainiao", raw);
                return v1 != null ? v1 : StatusSemantic.UNKNOWN;
            case "v3":
                return fromSamsungNode(description, raw);
            case "v4":
                if (raw.isEmpty()) return StatusSemantic.fromStored("", description);
                StatusSemantic v4 = rules.code("v1NonCainiao", raw);
                return v4 != null ? v4 : StatusSemantic.TRANSIT;
            case "v5":
                if (!raw.isEmpty()) {
                    StatusSemantic v5 = rules.code("v5StateNum", raw);
                    return v5 != null ? v5 : StatusSemantic.UNKNOWN;
                }
                return StatusSemantic.fromStored("", description);
            default:
                return StatusSemantic.UNKNOWN;
        }
    }

    private static StatusSemantic fromSamsungNode(String description, String raw) {
        String rawCode = raw.toUpperCase(Locale.ROOT);
        StatusSemantic legacy = samsungLegacyStatus(rawCode);
        if (legacy != null) {
            StatusSemantic ruled = ExpressStatusLabels.rules().samsungJdStatusAlias(rawCode);
            return ruled != null ? ruled : legacy;
        }
        StatusSemantic coded = ExpressStatusLabels.rules().code("v1NonCainiao", rawCode);
        if (coded != null) return coded;
        if (!rawCode.isEmpty()) return StatusSemantic.UNKNOWN;
        return StatusSemantic.fromStored("", description);
    }

    private static StatusSemantic fromSamsungJdNode(String description, String raw) {
        if ("待揽件".equals(raw)) return StatusSemantic.SHIPPED;
        ExpressStatusLabels rules = ExpressStatusLabels.rules();
        StatusSemantic descriptor = rules.samsungDescriptorOverride(raw, description);
        if (descriptor != null) return descriptor;
        String expected = rules.samsungJdDescriptorStatus();
        if (!expected.isEmpty() && expected.equals(raw.toUpperCase(Locale.ROOT))) {
            StatusSemantic illegalLegacy = samsungJdIllegalDescription(description);
            if (illegalLegacy != null) {
                StatusSemantic alias = rules.samsungJdStatusAlias(description);
                return alias != null ? alias : illegalLegacy;
            }
            if ("取消".equals(description)) return StatusSemantic.CANCELLED;
        }
        StatusSemantic structured = fromSamsungNode(description, raw);
        if (structured == StatusSemantic.UNKNOWN && raw.isEmpty()
                && ("揽收".equals(description) || "已揽收".equals(description))) {
            return StatusSemantic.PICKED;
        }
        return structured;
    }

    private static StatusSemantic samsungLegacyStatus(String rawCode) {
        switch (rawCode) {
            case "揽件": return StatusSemantic.PICKED;
            case "在途": return StatusSemantic.TRANSIT;
            case "派件": return StatusSemantic.DELIVERY;
            case "待取": return StatusSemantic.WAITING_PICKUP;
            case "签收": return StatusSemantic.COMPLETED;
            case "取消": return StatusSemantic.CANCELLED;
            default: return null;
        }
    }

    private static StatusSemantic samsungJdIllegalDescription(String description) {
        switch (description) {
            case "取消": return StatusSemantic.CANCELLED;
            case "订单完成":
            case "评价赢京豆": return StatusSemantic.COMPLETED;
            case "快递柜存放": return StatusSemantic.WAITING_PICKUP;
            case "派件": return StatusSemantic.DELIVERY;
            case "分拣":
            case "中转到(中转场/分拣中心)":
            case "中转发(中转场/分拣中心)":
            case "开始跨境运输": return StatusSemantic.TRANSIT;
            default: return null;
        }
    }

    private static String statusSchema(String provider, String source, JSONObject row) {
        String tagged = usableString(row, "_pipiStatusSource").toLowerCase(Locale.ROOT);
        if (!tagged.isEmpty()) return canonicalNodeStatusSource(tagged);
        String providerKey = provider == null ? "" : provider.trim().toLowerCase(Locale.ROOT);
        if (providerKey.startsWith("detached_")) {
            providerKey = providerKey.substring("detached_".length());
        }
        String mapped = canonicalNodeStatusSource(providerKey);
        if ("jt_h5".equals(mapped) || "kuaidi100".equals(mapped)
                || "meizu".equals(mapped) || "kdniao".equals(mapped)
                || "v2".equals(mapped) || "v5".equals(mapped)) {
            return mapped;
        }
        if ("v3".equals(mapped) && isSamsungJdSource(source)) return "v3_jd";
        if (("v1".equals(mapped) || "v3".equals(mapped) || "v4".equals(mapped)
                || "cainiao".equals(mapped)) && isCainiaoSource(source)) {
            return "cainiao";
        }
        switch (mapped) {
            case "v1":
            case "v3":
            case "v4":
            case "cainiao":
                return mapped;
            default:
                return "";
        }
    }

    private static String canonicalNodeStatusSource(String value) {
        switch (value) {
            case "lenovo_pubquery":
            case "v4_query":
                return "v4";
            case "meizu_picker":
            case "v6_picker":
            case "v6_query":
                return "meizu";
            case "interface5":
            case "i5-jd":
            case "v5_query":
                return "v5";
            default:
                return value;
        }
    }

    private static boolean isSamsungJdSource(String source) {
        String value = source == null ? "" : source.trim().toLowerCase(Locale.ROOT);
        return "jingdong".equals(value) || "jd".equals(value)
                || "jd_express".equals(value) || "京东".equals(source == null ? "" : source.trim())
                || "京东物流".equals(source == null ? "" : source.trim());
    }

    private static boolean isCainiaoSource(String source) {
        String value = source == null ? "" : source.trim().toLowerCase(Locale.ROOT);
        String trimmed = source == null ? "" : source.trim();
        return "cainiao".equals(value) || "20".equals(value) || "50".equals(value)
                || "菜鸟".equals(trimmed) || "菜鸟裹裹".equals(trimmed);
    }

    private static String usableString(JSONObject row, String key) {
        if (row == null || !(row.opt(key) instanceof String)) return "";
        return ((String) row.opt(key)).trim();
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

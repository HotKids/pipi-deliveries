package me.pipi.deliveries.model;

import java.util.Locale;
import java.util.regex.Pattern;

import me.pipi.deliveries.data.ExpressStatusLabels;

/** Provider adapter that projects source-specific status evidence into one shared semantic. */
public final class ExpressStatusNormalizer {
    private static final Pattern WHITESPACE = Pattern.compile("\\s+");
    /** 与 iOS accountOrderSemantic（status.ts）逐字同表的订单级完成词。 */
    private static final Pattern ORDER_COMPLETION =
            Pattern.compile("订单.*已完成|订单完成|配送完成|^已完成$");

    private ExpressStatusNormalizer() {}

    public static StatusSemantic normalize(
            String source, String statusCode, String statusDescription, String latestDetail) {
        StatusSemantic structured = StatusSemantic.fromStored(statusCode, statusDescription);
        String owner = clean(source).toUpperCase(Locale.ROOT);
        if (!"INTERFACE5".equals(owner)) return structured;
        if (structured == StatusSemantic.COMPLETED
                || structured == StatusSemantic.CANCELLED
                || structured == StatusSemantic.DANGER
                || structured == StatusSemantic.WAITING_PICKUP) {
            return structured;
        }
        return isConfirmedPickupEvent(latestDetail)
                ? StatusSemantic.WAITING_PICKUP : structured;
    }

    /**
     * 「快递状态已更新」, with or without 「，点击查看」 (either comma) and the trailing 「>>」: the provider's
     * placeholder for an update it did not show. It is never displayed as a node or a headline; the
     * real nodes are (user instruction 2026-09-12, reaffirmed 2026-09-26; audit X4). Same pattern as
     * the shared vocabulary's updateSummaryPattern (provider-line-vocabulary.v1.json) and Pipi's
     * ExpressProviderErrorPolicy.UPDATE_SUMMARY; it compares with all whitespace removed.
     */
    private static final Pattern UPDATE_SUMMARY =
            Pattern.compile("^快递状态已更新(?:[，,]点击查看(?:>>)?)?$");
    /**
     * 「您有包裹运输时效变化，请留意取件安排」, either comma, with or without the trailing 「>>」: handled exactly
     * like the update placeholder (user 2026-09-28「加进占位清单」; Pipi, iOS and kdbot match the same
     * sentence). Only this sentence family. Same pattern as the shared vocabulary's
     * transitTimeReminderPattern (user 2026-10-01, item 6).
     */
    private static final Pattern TRANSIT_TIME_REMINDER =
            Pattern.compile("^您有包裹运输时效变化[，,]请留意取件安排(?:>>)?$");

    public static boolean isUpdateSummary(String detail) {
        String value = WHITESPACE.matcher(clean(detail)).replaceAll("");
        return UPDATE_SUMMARY.matcher(value).matches() || TRANSIT_TIME_REMINDER.matcher(value).matches();
    }

    /**
     * Provider/service errors are never valid logistics events or user-facing timeline text: the
     * shared vocabulary's lines with {@code kept: false}. The update placeholder is not one of them
     * in any of its four forms, 「，点击查看>>」 included (user 2026-09-26, 跨端对齐文档裁决 #19): it
     * is only kept off the display ({@link #isNonEventDetail}), so it never drops a row, voids a
     * package's status or blocks a borrowed status.
     */
    public static boolean isProviderErrorDetail(String detail) {
        String value = WHITESPACE.matcher(clean(detail)).replaceAll("");
        String lower = value.toLowerCase(Locale.ROOT);
        return lower.startsWith("noresult")
                || lower.startsWith("mismatchingcode")
                || value.startsWith("验证码错误")
                || value.startsWith("查无结果")
                || value.equals("暂无状态")
                || value.equals("暂无物流信息")
                || value.equals("暂无物流动态");
    }

    /**
     * Anything a provider boundary must drop before a row can become an event: only the provider's
     * own error placeholders and the update placeholder in its four forms (user 2026-09-12 / 09-26:
     * never displayed; the Worker keeps it in its data, the shared vocabulary's {@code displayed}). Forecast notes（「预计9月4日(周五)送达」「温馨提示：…预计…送达」）are
     * ordinary nodes — AGENTS §107（用户定 2026-09-04，裁决 A 整条撤销，三端同规则）: 来源返回什么就
     * 显示什么，照常进轨迹、进节点计数，也能当头条。Lite 漏掉了这次撤销，2026-09-06 补齐。
     */
    public static boolean isNonEventDetail(String detail) {
        return isProviderErrorDetail(detail) || isUpdateSummary(detail);
    }

    /** A list headline must be a real logistics event, never a duplicate of the state title. */
    public static boolean isHeadlinePlaceholder(String detail, StatusSemantic semantic) {
        String value = WHITESPACE.matcher(clean(detail)).replaceAll("");
        if (value.isEmpty() || isNonEventDetail(value)) return true;
        if (semantic != null && value.equals(WHITESPACE.matcher(semantic.label).replaceAll(""))) return true;
        return StatusSemantic.fromStored("", value) != StatusSemantic.UNKNOWN;
    }

    public static int stageRank(StatusSemantic semantic) {
        if (semantic == null) return 0;
        switch (semantic) {
            case ORDERED: return 1;
            case SHIPPED: return 2;
            case PICKED: return 3;
            case TRANSIT: return 4;
            case DELIVERY: return 5;
            case WAITING_PICKUP: return 6;
            case DANGER: return 7;
            case COMPLETED: return 8;
            case CANCELLED: return 9;
            case UNKNOWN:
            default: return 0;
        }
    }

    private static final Pattern EXCLUDED_SIGNING_CANCELLED =
            Pattern.compile("已取消|订单关闭");
    private static final Pattern EXCLUDED_SIGNING_PICKUP =
            Pattern.compile("待取件|代取件|等待取件|待领取|取件码");
    private static final Pattern EXCLUDED_SIGNING_STATION =
            Pattern.compile("已(?:派送|送达|放在|将快件送达)[^，,。；;！？!?]*(?:驿站|快递柜|代收点)");
    private static final Pattern ACCEPTED_SIGNING_DIRECT =
            Pattern.compile("已(?:签收|妥投|完成签收|确认收货|完成配送|送货上门)|已由[^，,。；;！？!?]+签收");
    private static final Pattern ACCEPTED_SIGNING_DOOR =
            Pattern.compile("已(?:派送|送达|将快件送达)(?:至)?【?(?:本人|收件人|家门口)|已放在【?(?:家门口|门口)");
    private static final Pattern ACCEPTED_SIGNING_TERMINAL_DELIVERED =
            Pattern.compile("已(?:送达|将快件送达)(?:[，,。；;！？!?]|$)");

    public static boolean headlineStageAtLeastStatus(
            StatusSemantic nodeSemantic, StatusSemantic rowStatus) {
        if (rowStatus == null || rowStatus == StatusSemantic.UNKNOWN) return false;
        if (rowStatus == StatusSemantic.COMPLETED) return nodeSemantic == StatusSemantic.COMPLETED;
        if (nodeSemantic == null || nodeSemantic == StatusSemantic.UNKNOWN) return true;
        if (rowStatus == StatusSemantic.CANCELLED) return nodeSemantic == StatusSemantic.CANCELLED;
        if (nodeSemantic == StatusSemantic.CANCELLED) return false;
        return stageRank(nodeSemantic) >= stageRank(rowStatus);
    }

    public static StatusSemantic resolveFirstHeadlineTrackStage(ExpressTimeline.Track track) {
        if (track != null && track.semantic != null && track.semantic != StatusSemantic.UNKNOWN) {
            return track.semantic;
        }
        String value = WHITESPACE.matcher(clean(track == null ? "" : track.detail)).replaceAll("");
        if (value.isEmpty()) return StatusSemantic.UNKNOWN;
        boolean excludedFromSigning = EXCLUDED_SIGNING_CANCELLED.matcher(value).find()
                || EXCLUDED_SIGNING_PICKUP.matcher(value).find()
                || EXCLUDED_SIGNING_STATION.matcher(value).find();
        if (!excludedFromSigning
                && (ACCEPTED_SIGNING_DIRECT.matcher(value).find()
                || ACCEPTED_SIGNING_DOOR.matcher(value).find()
                || ACCEPTED_SIGNING_TERMINAL_DELIVERED.matcher(value).find())) {
            return StatusSemantic.COMPLETED;
        }
        ExpressStatusLabels rules = ExpressStatusLabels.rules();
        if (!rules.proseContains("timelineStart", "notStartWords", value)
                && rules.proseContains("timelineStart", "pickedWords", value)) {
            return StatusSemantic.PICKED;
        }
        if (rules.proseContains("timelineStart", "orderedWords", value)) {
            return StatusSemantic.ORDERED;
        }
        if (!excludedFromSigning
                && rules.proseContains("timelineStart", "orderCompletionWords", value)) {
            return StatusSemantic.COMPLETED;
        }
        return StatusSemantic.UNKNOWN;
    }

    public static StatusSemantic resolveFirstHeadlineTrackStage(
            ExpressTimeline.Track track, ExpressQueryResult packet) {
        return resolveFirstHeadlineTrackStage(track);
    }

    public static StatusSemantic resolveFirstHeadlineTrackStage(
            ExpressTimeline.Track track, ExpressQueryResult packet,
            long statusAtMs, StatusSemantic rowStatus) {
        return resolveFirstHeadlineTrackStage(track);
    }

    /**
     * Last-resort state recovery for account orders whose list record exposes only an order id.
     * This is deliberately scoped to that source; ordinary carrier prose never owns app state.
     */
    public static StatusSemantic inferAccountOrderStatus(
            String latestDetail, String tracksJson) {
        for (ExpressTimeline.Track track : ExpressTimeline.parse(
                tracksJson, "", latestDetail)) {
            StatusSemantic inferred = inferAccountOrderEvent(track.detail);
            if (inferred != StatusSemantic.UNKNOWN) return inferred;
        }
        return inferAccountOrderEvent(latestDetail);
    }

    private static StatusSemantic inferAccountOrderEvent(String detail) {
        String value = WHITESPACE.matcher(clean(detail)).replaceAll("");
        if (value.isEmpty()) return StatusSemantic.UNKNOWN;
        if (containsAny(value, "订单已取消", "已取消", "订单关闭")) {
            return StatusSemantic.CANCELLED;
        }
        // 订单级终点与承运商签收同样是 COMPLETED（与 iOS accountOrderSemantic 逐字同表）：京东写
        // 「您的订单<单号>已完成」，单号夹在中间，所以这里必须是能跨数字的匹配，不能只 contains。
        if (containsAny(value, "已签收", "已妥投") || ORDER_COMPLETION.matcher(value).find()) {
            return StatusSemantic.COMPLETED;
        }
        if (containsAny(value, "待取件", "等待取件", "取件码")
                || (containsAny(value, "快递柜", "丰巢", "驿站", "自提点")
                && containsAny(value, "已放入", "已存放", "已暂存", "已送达"))) {
            return StatusSemantic.WAITING_PICKUP;
        }
        if (containsAny(value, "正在派送", "派送中", "正在配送", "配送中", "即将送达")) {
            return StatusSemantic.DELIVERY;
        }
        if (containsAny(value, "已揽收", "揽收完成", "快递员已取件", "承运商已收件")) {
            return StatusSemantic.PICKED;
        }
        if (containsAny(value, "运输中", "已到达", "已发往", "转运", "分拨",
                "已出库", "离开仓库", "运输途中")) {
            return StatusSemantic.TRANSIT;
        }
        if (containsAny(value, "已发货", "商家已发货")) return StatusSemantic.SHIPPED;
        if (containsAny(value, "已下单", "订单已提交", "提交了订单",
                "等待出库", "正在出库", "正在打包", "拣货")) {
            return StatusSemantic.ORDERED;
        }
        return StatusSemantic.UNKNOWN;
    }

    /**
     * Interface5 occasionally keeps TRANSPORT after the carrier has deposited a parcel. Only explicit
     * deposit-and-collection wording is accepted; generic arrival or delivery prose fails closed.
     */
    static boolean isConfirmedPickupEvent(String detail) {
        String value = WHITESPACE.matcher(clean(detail)).replaceAll("");
        if (value.isEmpty() || value.contains("已签收")) return false;
        if (value.contains("待取件") || value.contains("等待取件")) return true;
        boolean pickupPlace = containsAny(value,
                "代收点", "丰巢", "快递柜", "智能柜", "驿站", "自提点", "服务站");
        boolean deposited = containsAny(value,
                "已暂存", "已入柜", "已存放", "已放入", "已投递至", "已送至");
        boolean collect = containsAny(value,
                "请及时领取", "请领取", "请取件", "凭取件码", "取件码");
        return pickupPlace && deposited && collect;
    }

    private static boolean containsAny(String value, String... candidates) {
        for (String candidate : candidates) if (value.contains(candidate)) return true;
        return false;
    }

    private static String clean(String value) {
        return value == null ? "" : value.trim();
    }
}

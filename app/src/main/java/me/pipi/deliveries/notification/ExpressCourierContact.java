package me.pipi.deliveries.notification;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Extracts courier name and contact phone from the latest delivery tracking headline. */
final class ExpressCourierContact {
    private static final Pattern MOBILE_PHONE = Pattern.compile(
            "(?<![A-Za-z0-9])(?:\\+86[-－ ]?)?(1[3-9][0-9][-－ ]?[0-9]{4}[-－ ]?[0-9]{4})"
                    + "(?:(?:\\s*[-－]\\s*|\\s*(?:转(?:分机号?)?|分机号?[:：\\s]*))([0-9]{3,6}))?(?![A-Za-z0-9])");
    private static final Pattern LANDLINE_PHONE = Pattern.compile(
            "(?<![A-Za-z0-9])(0[0-9]{2,3}[-－ ]?[0-9]{7,8})"
                    + "(?:(?:\\s*[-－]\\s*|\\s*(?:转(?:分机号?)?|分机号?[:：\\s]*))([0-9]{1,6}))?(?![A-Za-z0-9])");

    private static final Pattern EXPLICIT_ROLE = Pattern.compile(
            "(?:快递员|派件员|派送员|配送员|投递员|快递小哥|派件小哥|顺丰小哥|业务员|派送人|派件人|送货员|小哥)");
    private static final Pattern HANDOFF_ANCHOR = Pattern.compile("交给");
    private static final Pattern DELIVERY_CONTEXT = Pattern.compile("(?:派送|派件|配送|投递)");
    private static final Pattern DELIVERY_ACTION = Pattern.compile(
            "(?:正在派送|正在派件|为您派送|为您派件|正在配送|为您配送|正在投递|为您投递|安排派送|即将派送|派送途中|派送中|派件中|投递中)");
    private static final Pattern BRANCH_COURIER = Pattern.compile(
            "[】\\]]\\s*的\\s*([\\u4e00-\\u9fff*＊]{2,4})\\s*[（(]\\s*");
    private static final Pattern DELIVERY_AFTER_PHONE = Pattern.compile(
            "\\s*[）)]\\s*(?:正在\\s*)?" + DELIVERY_ACTION.pattern());

    private static final Pattern EXCLUDED_LABEL = Pattern.compile(
            "(?:投诉|客服|官方|热线|监督|举报|总部|售后|服务台|快递柜|单号|运单号|订单号|快递单号|取件码|验证码|工号)");
    private static final Pattern STATION_PREFIX = Pattern.compile(
            "(?:网点|站点|驿站|营业部|分部|代收点)(?:联系)?(?:电话|手机)?[:：\\s（(\\[【]*$");
    private static final Pattern BEFORE_ANCHOR_PHONE_PREFIX = Pattern.compile(
            "(?:联系)?(?:电话|手机)[:：\\s（(\\[【]*$");

    private static final Pattern LEADING_NAME_SKIP = Pattern.compile(
            "^[:：\\s（(\\[【《“\"']*(?:姓名[:：\\s]*)?");
    private static final Pattern NAME_RUN = Pattern.compile(
            "^([\\u4e00-\\u9fff][\\u4e00-\\u9fff*＊]{0,11})");
    private static final Pattern FORBIDDEN_NAME_PART = Pattern.compile(
            "(?:快递|速递|速运|物流|驿站|网点|站点|营业|客服|投诉|电话|手机|联系|派送|派件|配送|投递|取件|代收|快件|包裹|订单)");

    private static final String[] NAME_BOUNDARY_TOKENS = {
            "正在", "为您", "即将", "准备", "开始", "已经", "将会",
            "派送", "派件", "配送", "投递", "送货", "小哥",
            "电话", "联系", "手机", "热线", "号码", "工号",
            "上门", "通知", "留言", "代收", "取件", "签收", "致电", "拨打", "负责",
            "当前", "目前", "无法", "未能", "预计", "将于", "今日", "今天", "明天", "本次",
            "请", "如", "若", "可", "第"
    };

    private static final Set<String> NON_NAME_WORDS = new HashSet<>(Arrays.asList(
            "驿站", "菜鸟", "顺丰", "京东", "韵达", "圆通", "申通", "中通", "极兔", "德邦",
            "邮政", "速运", "快递", "速递", "物流", "网点", "营业", "营业部", "分部", "公司",
            "站点", "中心", "客服", "投诉", "官方", "服务", "系统", "信息", "包裹", "快件",
            "订单", "商品", "客户", "收件", "寄件", "本人", "门口", "前台", "物业", "保安",
            "邻居", "家人", "朋友", "同事", "箱柜", "丰巢", "妈妈", "兔喜", "蓝店",
            "小哥", "师傅", "先生", "女士"
    ));

    private static final class PhoneMatch {
        final int start;
        final int end;
        final String formatted;

        PhoneMatch(int start, int end, String formatted) {
            this.start = start;
            this.end = end;
            this.formatted = formatted;
        }
    }

    private static final class AnchorCandidate {
        final String name;
        final String phone;
        final boolean afterAnchor;

        AnchorCandidate(String name, String phone, boolean afterAnchor) {
            this.name = name;
            this.phone = phone;
            this.afterAnchor = afterAnchor;
        }
    }

    private ExpressCourierContact() {}

    static String formatForLive(String latestTrack) {
        if (latestTrack == null) return "";
        String text = latestTrack.trim();
        if (text.isEmpty()) return "";

        List<PhoneMatch> phones = findPhones(text);
        if (phones.isEmpty()) return "";

        AnchorCandidate best = findBestRoleCandidate(text, phones);
        if (best != null) {
            if (!best.name.isEmpty()) {
                return "快递员：" + best.name + "，联系电话：" + best.phone;
            }
            return "联系电话：" + best.phone;
        }

        Matcher action = DELIVERY_ACTION.matcher(text);
        while (action.find()) {
            PhoneMatch after = firstValidAfter(text, phones, action.end());
            if (after != null) {
                return "联系电话：" + after.formatted;
            }
            PhoneMatch before = lastValidBefore(text, phones, action.start());
            if (before != null) {
                return "联系电话：" + before.formatted;
            }
        }
        return "";
    }

    private static AnchorCandidate findBestRoleCandidate(String text, List<PhoneMatch> phones) {
        List<int[]> anchors = new ArrayList<>();
        Matcher explicit = EXPLICIT_ROLE.matcher(text);
        while (explicit.find()) {
            anchors.add(new int[]{explicit.start(), explicit.end()});
        }
        if (DELIVERY_CONTEXT.matcher(text).find()) {
            Matcher handoff = HANDOFF_ANCHOR.matcher(text);
            while (handoff.find()) {
                anchors.add(new int[]{handoff.start(), handoff.end()});
            }
        }

        AnchorCandidate bestNamedAfter = null;
        AnchorCandidate bestNamedBefore = null;
        AnchorCandidate bestUnnamedAfter = null;
        AnchorCandidate bestUnnamedBefore = null;

        for (int[] anchor : anchors) {
            int start = anchor[0];
            int end = anchor[1];
            String name = extractNameAfter(text, end);
            PhoneMatch after = firstValidAfter(text, phones, end);
            if (after != null) {
                if (!name.isEmpty() && bestNamedAfter == null) {
                    bestNamedAfter = new AnchorCandidate(name, after.formatted, true);
                } else if (bestUnnamedAfter == null) {
                    bestUnnamedAfter = new AnchorCandidate(name, after.formatted, true);
                }
                continue;
            }
            PhoneMatch before = lastValidBefore(text, phones, start);
            if (before != null) {
                if (!name.isEmpty() && bestNamedBefore == null) {
                    bestNamedBefore = new AnchorCandidate(name, before.formatted, false);
                } else if (bestUnnamedBefore == null) {
                    bestUnnamedBefore = new AnchorCandidate(name, before.formatted, false);
                }
            }
        }

        if (bestNamedAfter != null) return bestNamedAfter;
        // YTO uses the same branch, name and number format for collection and delivery.
        Matcher branch = BRANCH_COURIER.matcher(text);
        while (branch.find()) {
            PhoneMatch phone = firstValidAfter(text, phones, branch.start(1));
            if (phone == null || phone.start != branch.end()
                    || !DELIVERY_AFTER_PHONE.matcher(text).region(phone.end, text.length()).lookingAt()) continue;
            String name = extractNameAfter(text, branch.start(1));
            if (!name.isEmpty()) return new AnchorCandidate(name, phone.formatted, true);
        }
        if (bestNamedBefore != null) return bestNamedBefore;
        if (bestUnnamedAfter != null) return bestUnnamedAfter;
        return bestUnnamedBefore;
    }

    private static List<PhoneMatch> findPhones(String text) {
        List<PhoneMatch> mobileMatches = new ArrayList<>();
        Matcher mobile = MOBILE_PHONE.matcher(text);
        while (mobile.find()) {
            String base = mobile.group(1).replaceAll("[-－ ]", "");
            String ext = mobile.group(2);
            String formatted = (ext == null || ext.isEmpty()) ? base : base + "-" + ext;
            mobileMatches.add(new PhoneMatch(mobile.start(), mobile.end(), formatted));
        }

        List<PhoneMatch> all = new ArrayList<>(mobileMatches);
        Matcher landline = LANDLINE_PHONE.matcher(text);
        while (landline.find()) {
            int start = landline.start();
            int end = landline.end();
            if (overlapsAny(mobileMatches, start, end)) continue;
            String base = landline.group(1).replace('－', '-').replace(' ', '-');
            String ext = landline.group(2);
            String formatted = (ext == null || ext.isEmpty()) ? base : base + "-" + ext;
            all.add(new PhoneMatch(start, end, formatted));
        }

        all.sort((a, b) -> {
            int cmp = Integer.compare(a.start, b.start);
            return cmp != 0 ? cmp : Integer.compare(a.end, b.end);
        });
        return all;
    }

    private static boolean overlapsAny(List<PhoneMatch> existing, int start, int end) {
        for (PhoneMatch item : existing) {
            if (start < item.end && end > item.start) return true;
        }
        return false;
    }

    private static PhoneMatch firstValidAfter(String text, List<PhoneMatch> phones, int anchorEnd) {
        for (PhoneMatch phone : phones) {
            if (phone.start < anchorEnd) continue;
            if (!isExcludedPhonePrefix(text, phone.start, anchorEnd)) {
                return phone;
            }
        }
        return null;
    }

    private static PhoneMatch lastValidBefore(String text, List<PhoneMatch> phones, int anchorStart) {
        for (int i = phones.size() - 1; i >= 0; i--) {
            PhoneMatch phone = phones.get(i);
            if (phone.end > anchorStart) continue;
            String immediatePrefix = clipAfterSentenceDelimiter(
                    text.substring(Math.max(0, phone.start - 12), phone.start));
            if (!BEFORE_ANCHOR_PHONE_PREFIX.matcher(immediatePrefix).find()) continue;
            if (!isExcludedPhonePrefix(text, phone.start, 0)) {
                return phone;
            }
        }
        return null;
    }

    private static boolean isExcludedPhonePrefix(String text, int phoneStart, int windowStart) {
        int from = Math.max(windowStart, phoneStart - 18);
        if (from >= phoneStart) return false;
        String prefix = clipAfterSentenceDelimiter(text.substring(from, phoneStart));
        if (prefix.isEmpty()) return false;
        return EXCLUDED_LABEL.matcher(prefix).find() || STATION_PREFIX.matcher(prefix).find();
    }

    private static String clipAfterSentenceDelimiter(String prefix) {
        int cut = -1;
        for (int i = prefix.length() - 1; i >= 0; i--) {
            char ch = prefix.charAt(i);
            if (ch == '。' || ch == '；' || ch == ';' || ch == '！' || ch == '!'
                    || ch == '？' || ch == '?' || ch == '\n') {
                cut = i;
                break;
            }
        }
        return cut >= 0 ? prefix.substring(cut + 1) : prefix;
    }

    private static String extractNameAfter(String text, int anchorEnd) {
        if (anchorEnd >= text.length()) return "";
        String tail = text.substring(anchorEnd);
        Matcher skip = LEADING_NAME_SKIP.matcher(tail);
        if (skip.find()) {
            tail = tail.substring(skip.end());
        }
        Matcher runMatcher = NAME_RUN.matcher(tail);
        if (!runMatcher.find()) return "";

        String run = runMatcher.group(1);
        int cutIndex = run.length();
        for (String token : NAME_BOUNDARY_TOKENS) {
            int idx = run.indexOf(token);
            if (idx >= 0 && idx < cutIndex) {
                cutIndex = idx;
            }
        }
        boolean truncated = cutIndex < run.length();
        String name = run.substring(0, cutIndex);
        if (truncated && name.length() > 2) {
            char last = name.charAt(name.length() - 1);
            if (last == '的' || last == '将' || last == '正' || last == '已' || last == '在') {
                name = name.substring(0, name.length() - 1);
            }
        }

        name = name.replace('＊', '*');
        if (name.length() < 2 || name.length() > 4) return "";

        int starCount = 0;
        for (int i = 0; i < name.length(); i++) {
            if (name.charAt(i) == '*') starCount++;
        }
        if (starCount > 2) return "";
        if (NON_NAME_WORDS.contains(name)) return "";
        if (FORBIDDEN_NAME_PART.matcher(name).find()) return "";
        return name;
    }
}

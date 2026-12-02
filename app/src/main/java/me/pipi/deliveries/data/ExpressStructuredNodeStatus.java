package me.pipi.deliveries.data;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.Locale;

import me.pipi.deliveries.model.ExpressTimeCodec;
import me.pipi.deliveries.model.StatusSemantic;

/**
 * Canonical provider-tagged timeline node status reader shared zero-divergence between Pipi and
 * Deliveries Lite (P12-6, P13-1..P13-3).
 *
 * <p>Ownership boundary (P13-3):</p>
 * <ul>
 *   <li>{@code ExpressStructuredNodeStatus}: evaluates whether individual {@code time}-stamped
 *       timeline nodes carry structured provider status evidence (used by Pipi
 *       {@code TrackTimelinePolicy.latestStructuredStatusEvidence} and Lite
 *       {@code ExpressNotifications.hasLatestRawStructuredCompletedNode}).</li>
 *   <li>Pipi {@code StatusSemantic.from*}: maps top-level upstream response status fields when
 *       importing snapshots.</li>
 *   <li>Lite {@code ExpressTimeline.nodeSemantic}: projects per-{@code Track} display/authority
 *       semantics across Lite's {@code TimelineSlot} slots and multi-field node timestamps.</li>
 * </ul>
 */
public final class ExpressStructuredNodeStatus {
    public static final String STATUS_SOURCE = "_pipiStatusSource";
    static final String LENOVO_PUBQUERY_STATUS_SOURCE = "lenovo_pubquery";
    static final String STATUS_DETAIL = "_pipiStatusDetail";
    private static final String PACKET_NORMALIZED_FIELD = "_pipiNormalizedStatus";
    private static final String MEIZU_SCHEMA = "v6_query";
    private static final String[] MEIZU_COARSE_FIELDS = {
            "logsiticsStatus", "logisticsStatus", "status", "state"
    };
    private static final String[] MEIZU_DESCRIPTION_FIELDS = {
            "logisticsStatusDesc", "stateName"
    };

    public static final class Evidence {
        public static final Evidence NONE =
                new Evidence(false, StatusSemantic.UNKNOWN, 0L, null);

        public final boolean found;
        public final StatusSemantic semantic;
        public final long eventTime;
        public final JSONObject normalizedStatusJson;

        public Evidence(
                boolean found,
                StatusSemantic semantic,
                long eventTime,
                JSONObject normalizedStatusJson) {
            this.found = found;
            this.semantic = semantic == null ? StatusSemantic.UNKNOWN : semantic;
            this.eventTime = Math.max(0L, eventTime);
            this.normalizedStatusJson = normalizedStatusJson;
        }
    }

    private static final class NodeProjection {
        final StatusSemantic semantic;
        final String code;
        final int priority;
        final long eventAtMs;
        final boolean structured;
        final JSONObject raw;

        NodeProjection(
                StatusSemantic semantic,
                String code,
                int priority,
                long eventAtMs,
                boolean structured,
                JSONObject raw) {
            this.semantic = semantic == null ? StatusSemantic.UNKNOWN : semantic;
            this.code = code == null ? "" : code;
            this.priority = Math.max(0, priority);
            this.eventAtMs = Math.max(0L, eventAtMs);
            this.structured = structured;
            this.raw = raw;
        }
    }

    private ExpressStructuredNodeStatus() {}

    /**
     * True when the newest timed structured node in {@code tracksJson} resolves to COMPLETED.
     *
     * <p>This is the only public entrypoint that opts into Deliveries Lite's {@code "interface5"}
     * and {@code "meizu"} {@code _pipiStatusSource} node tags (L14-1, N-23); general entrypoints
     * reject those strings because Pipi uses them as non-schema cache provenance labels (P13-1).
     */
    public static boolean hasLatestStructuredCompletedNode(
            String provider, String source, String tracksJson) {
        Evidence evidence = latest(provider, source, tracksJson, true);
        return evidence.found && evidence.semantic == StatusSemantic.COMPLETED;
    }

    /**
     * Returns the newest timed structured status recognized by this snapshot's provider contract.
     *
     * <p>Intentionally excludes Deliveries Lite's {@code "interface5"} and {@code "meizu"}
     * {@code _pipiStatusSource} node tags ({@code acceptLiteNodeTags = false}): Pipi reserves
     * those values for non-schema cache provenance (P13-1), whereas Lite timeline completion
     * checks route exclusively through {@link #hasLatestStructuredCompletedNode} (L14-1, N-23).
     */
    public static Evidence latest(String provider, String source, String tracksJson) {
        return latest(provider, source, tracksJson, false);
    }

    private static Evidence latest(
            String provider, String source, String tracksJson, boolean acceptLiteNodeTags) {
        NodeProjection packet = packetProjectionFromTracks(tracksJson);
        if (packet != null) {
            return packet.structured
                    && packet.semantic != StatusSemantic.UNKNOWN
                    && packet.eventAtMs > 0L
                    ? new Evidence(true, packet.semantic, packet.eventAtMs, packet.raw)
                    : Evidence.NONE;
        }
        Evidence newest = Evidence.NONE;
        boolean ambiguousNewestTime = false;
        try {
            JSONArray rows = new JSONArray(cleanJson(tracksJson));
            for (int index = 0; index < rows.length(); index++) {
                JSONObject row = rows.optJSONObject(index);
                if (row == null) continue;
                String time = row.opt("time") instanceof String
                        ? compactWhitespace((String) row.opt("time")) : "";
                NodeProjection normalized = nodeEvidence(row);
                long eventTime = normalized == null
                        ? Math.max(0L, ExpressTimeCodec.parseTrackTime(time))
                        : normalized.eventAtMs;
                if (eventTime <= 0L
                        || !hasProviderStructuredStatus(provider, source, row, acceptLiteNodeTags)) {
                    continue;
                }
                StatusSemantic semantic =
                        structuredEventSemantic(provider, source, row, acceptLiteNodeTags);
                if (!newest.found || eventTime > newest.eventTime) {
                    newest = new Evidence(
                            true, semantic, eventTime, normalized == null ? null : normalized.raw);
                    ambiguousNewestTime = false;
                } else if (eventTime == newest.eventTime
                        && (semantic == StatusSemantic.UNKNOWN
                        || newest.semantic == StatusSemantic.UNKNOWN
                        || semantic != newest.semantic)) {
                    ambiguousNewestTime = true;
                }
            }
        } catch (Throwable ignored) {
            // Malformed historical timeline data is absence of structured evidence.
        }
        return ambiguousNewestTime || newest.semantic == StatusSemantic.UNKNOWN
                ? Evidence.NONE : newest;
    }

    public static boolean hasJtStatusLabel(JSONObject row) {
        return row != null
                && "jt_h5".equals(row.optString(STATUS_SOURCE))
                && row.opt("jtStatusLabel") instanceof String;
    }

    /**
     * True when {@code row} carries recognized provider-structured status evidence.
     *
     * <p>Scopes {@code "interface5"} and {@code "meizu"} {@code _pipiStatusSource} tags out of
     * general inspection ({@code acceptLiteNodeTags = false}) so Pipi cache provenance labels
     * never impersonate provider schemas (P13-1); Lite completion queries use
     * {@link #hasLatestStructuredCompletedNode} instead (L14-1, N-23).
     */
    public static boolean hasProviderStructuredStatus(
            String provider, String source, JSONObject row) {
        return hasProviderStructuredStatus(provider, source, row, false);
    }

    private static boolean hasProviderStructuredStatus(
            String provider, String source, JSONObject row, boolean acceptLiteNodeTags) {
        if (row == null) return false;
        NodeProjection normalized = nodeEvidence(row);
        if (normalized != null) return normalized.structured;
        String schema = statusSchema(provider, source, row, acceptLiteNodeTags);
        if ("jt_h5".equals(schema)) return hasJtStatusLabel(row);
        if ("kuaidi100".equals(schema)) return row.has("statusCode");
        if ("kdniao".equals(schema)) return row.has("logisticsStatus");
        if ("v2".equals(schema)) return row.has("logisticsStatus");
        if (MEIZU_SCHEMA.equals(schema)) {
            return meizuStructuredSemantic(ExpressStatusLabels.rules(), row)
                    != StatusSemantic.UNKNOWN;
        }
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

    /**
     * Resolves {@code row}'s normalized or raw provider-structured {@link StatusSemantic}.
     *
     * <p>Rejects {@code "interface5"} and {@code "meizu"} {@code _pipiStatusSource} tags
     * ({@code acceptLiteNodeTags = false}) because those tags are scoped strictly to
     * {@link #hasLatestStructuredCompletedNode} to preserve Pipi's P13-1 cache-label boundary
     * (L14-1, N-23).
     */
    public static StatusSemantic structuredEventSemantic(
            String provider, String source, JSONObject row) {
        return structuredEventSemantic(provider, source, row, false);
    }

    private static StatusSemantic structuredEventSemantic(
            String provider, String source, JSONObject row, boolean acceptLiteNodeTags) {
        NodeProjection normalized = nodeEvidence(row);
        if (normalized != null) return normalized.semantic;
        return rawStructuredEventSemantic(provider, source, row, acceptLiteNodeTags);
    }

    /**
     * Resolves {@code row}'s raw provider-structured {@link StatusSemantic} ignoring projections.
     *
     * <p>Rejects {@code "interface5"} and {@code "meizu"} {@code _pipiStatusSource} tags
     * ({@code acceptLiteNodeTags = false}); those Lite node tags are accepted only inside
     * {@link #hasLatestStructuredCompletedNode} so Pipi cache provenance labels stay inert
     * (P13-1, L14-1, N-23).
     */
    public static StatusSemantic rawStructuredEventSemantic(
            String provider, String source, JSONObject row) {
        return rawStructuredEventSemantic(provider, source, row, false);
    }

    private static StatusSemantic rawStructuredEventSemantic(
            String provider, String source, JSONObject row, boolean acceptLiteNodeTags) {
        ExpressStatusLabels rules = ExpressStatusLabels.rules();
        String schema = statusSchema(provider, source, row, acceptLiteNodeTags);
        if ("jt_h5".equals(schema)) {
            return hasJtStatusLabel(row)
                    ? nonNull(rules.code("jtLabels", row.optString("jtStatusLabel")))
                    : StatusSemantic.UNKNOWN;
        }
        if (row != null && "kuaidi100".equals(schema) && row.has("statusCode")) {
            Object code = row.opt("statusCode");
            if (code instanceof String || code instanceof Number) {
                return nonNull(rules.code("k100", String.valueOf(code)));
            }
            return StatusSemantic.UNKNOWN;
        }
        String raw = usableStructuredValue(row, "logisticsStatus");
        String description = usableStructuredValue(row, "logisticsStatusDesc");
        String detail = usableStructuredValue(row, STATUS_DETAIL);
        if (detail.isEmpty()) detail = usableStructuredValue(row, "context");
        switch (schema) {
            case MEIZU_SCHEMA:
                return meizuStructuredSemantic(rules, row);
            case "v2":
                if (row == null || !row.has("logisticsStatus")) {
                    return StatusSemantic.UNKNOWN;
                }
                if ("JD".equals(source == null ? "" : source.trim())) {
                    if (rules.oppoJdCancelledSign(raw, description, detail)) {
                        return StatusSemantic.CANCELLED;
                    }
                    return rules.oppoJdRealWaybillFloor(nonNull(rules.code("v2", raw)));
                }
                return nonNull(rules.code("v2", raw));
            case "kdniao":
                return row != null && row.has("logisticsStatus")
                        ? nonNull(rules.code("kdniao", raw))
                        : StatusSemantic.UNKNOWN;
            case "v3_jd":
                return fromSamsungJd(rules, description, raw);
            case "cainiao":
                StatusSemantic cainiao = rules.code("cainiao", raw);
                if (cainiao != null) return cainiao;
                if (!raw.isEmpty()) return StatusSemantic.UNKNOWN;
                return fromStructuredDescription(rules, description);
            case "v1":
                return raw.isEmpty()
                        ? fromStructuredDescription(rules, description)
                        : nonNull(rules.code("v1NonCainiao", raw));
            case "v3":
                return fromSamsung(rules, description, raw);
            case "v4":
                if (raw.isEmpty()) return fromStructuredDescription(rules, description);
                StatusSemantic v4 = rules.code("v1NonCainiao", raw);
                return v4 == null ? StatusSemantic.TRANSIT : v4;
            case "v5":
                StatusSemantic v5 = rules.code("v5StateNum", raw);
                return v5 != null ? v5 : fromStructuredDescription(rules, description);
            default:
                return StatusSemantic.UNKNOWN;
        }
    }

    /**
     * Returns the canonical structured-status schema key for {@code row}, or {@code ""} if none.
     *
     * <p>Does not map {@code "interface5"} or {@code "meizu"} {@code _pipiStatusSource} tags to
     * {@code "v5"} / {@code "meizu_picker"} ({@code acceptLiteNodeTags = false}); that mapping is
     * intentionally confined to {@link #hasLatestStructuredCompletedNode} (P13-1, L14-1, N-23).
     */
    public static String statusSchema(String provider, String source, JSONObject row) {
        return statusSchema(provider, source, row, false);
    }

    private static String statusSchema(
            String provider, String source, JSONObject row, boolean acceptLiteNodeTags) {
        String tagged = row == null ? "" : row.optString(STATUS_SOURCE, "")
                .trim().toLowerCase(Locale.ROOT);
        if (LENOVO_PUBQUERY_STATUS_SOURCE.equals(tagged)) return "v4";
        if (!tagged.isEmpty()) return canonicalTaggedSource(tagged, acceptLiteNodeTags);
        String providerKey = provider == null ? "" : provider.trim().toLowerCase(Locale.ROOT);
        if (providerKey.startsWith("detached_")) {
            providerKey = providerKey.substring("detached_".length());
        }
        providerKey = normalizeInterfaceId(providerKey);
        if ("v2".equals(providerKey)) return "v2";
        if ("v5".equals(providerKey)) return "v5";
        if ("v3".equals(providerKey) && isSamsungJdSource(source)) {
            return "v3_jd";
        }
        if (isCainiaoSource(source)) return "cainiao";
        switch (providerKey) {
            case "v1":
            case "v3":
            case "v4":
                return providerKey;
            default:
                return "";
        }
    }

    static boolean isSamsungJdSource(String source) {
        String trimmed = source == null ? "" : source.trim();
        String value = trimmed.toLowerCase(Locale.ROOT);
        return "jingdong".equals(value) || "jd".equals(value)
                || "jd_express".equals(value) || "京东".equals(trimmed)
                || "京东物流".equals(trimmed);
    }

    static boolean isCainiaoSource(String source) {
        String trimmed = source == null ? "" : source.trim();
        String value = trimmed.toLowerCase(Locale.ROOT);
        return "cainiao".equals(value) || "20".equals(value) || "50".equals(value)
                || "菜鸟".equals(trimmed) || "菜鸟裹裹".equals(trimmed);
    }

    private static StatusSemantic fromSamsung(
            ExpressStatusLabels rules, String description, String raw) {
        String rawCode = raw == null ? "" : raw.trim().toUpperCase(Locale.ROOT);
        if (!rawCode.isEmpty() && !isAsciiToken(rawCode)) {
            StatusSemantic legacy = rules.code("cainiao", rawCode);
            if (legacy == null && rawCode.equals(rules.samsungJdOrderDoubtCancelDescription())) {
                legacy = rules.code("structuredDescriptions", rawCode);
            }
            if (legacy != null) {
                StatusSemantic alias = rules.samsungJdStatusAlias(rawCode);
                return alias != null ? alias : legacy;
            }
        }
        StatusSemantic v1 = rules.code("v1NonCainiao", rawCode);
        if (v1 != null) return v1;
        if (!rawCode.isEmpty()) return StatusSemantic.UNKNOWN;
        return fromStructuredDescription(rules, description);
    }

    private static StatusSemantic fromSamsungJd(
            ExpressStatusLabels rules, String description, String raw) {
        String cleanRaw = raw == null ? "" : raw.trim();
        String cleanDesc = description == null ? "" : description.trim();
        if ("待揽件".equals(cleanRaw)) {
            return StatusSemantic.SHIPPED;
        }
        StatusSemantic descriptor = rules.samsungDescriptorOverride(cleanRaw, cleanDesc);
        if (descriptor != null) return descriptor;
        StatusSemantic illegalStatus = samsungJdIllegalStatusDescription(rules, cleanDesc, cleanRaw);
        if (illegalStatus != StatusSemantic.UNKNOWN) return illegalStatus;
        if ("ILLEGAL STATUS".equals(cleanRaw.toUpperCase(Locale.ROOT))
                && "取消".equals(cleanDesc)) {
            return StatusSemantic.CANCELLED;
        }
        StatusSemantic structured = fromSamsung(rules, cleanDesc, cleanRaw);
        if (structured == StatusSemantic.UNKNOWN
                && cleanRaw.isEmpty()
                && ("揽收".equals(cleanDesc) || "已揽收".equals(cleanDesc))) {
            return StatusSemantic.PICKED;
        }
        return structured;
    }

    /**
     * P13-2: Original Samsung JD ILLEGAL STATUS allowlist (StatusSemantic.java:328-344).
     * Extra v3JD.statusAliases ("已签收", "签收", "签收/订单完成", "派送", "待揽件", "问题件", etc.)
     * must NEVER apply under ILLEGAL STATUS, so unlisted descriptions stay UNKNOWN.
     */
    private static StatusSemantic samsungJdIllegalStatusDescription(
            ExpressStatusLabels rules, String description, String raw) {
        String expected = rules.samsungJdDescriptorStatus();
        if (expected.isEmpty()
                || !expected.equals(raw.toUpperCase(Locale.ROOT))) {
            return StatusSemantic.UNKNOWN;
        }
        StatusSemantic legacy = samsungJdIllegalDescription(description);
        if (legacy == null) return StatusSemantic.UNKNOWN;
        StatusSemantic alias = rules.samsungJdStatusAlias(description);
        return alias != null ? alias : legacy;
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

    private static StatusSemantic fromStructuredDescription(
            ExpressStatusLabels rules, String description) {
        StatusSemantic ruled = rules.code("structuredDescriptions", description);
        if (ruled != null) return ruled;
        return nonNull(rules.code("jtLabels", description));
    }

    private static StatusSemantic meizuStructuredSemantic(
            ExpressStatusLabels rules, JSONObject row) {
        if (row == null) return StatusSemantic.UNKNOWN;
        StatusSemantic result = StatusSemantic.UNKNOWN;
        String firstDangerCode = "";
        for (String field : MEIZU_COARSE_FIELDS) {
            Object raw = row.opt(field);
            if (!(raw instanceof String)) continue;
            String value = (String) raw;
            StatusSemantic candidate = meizuExactCoarseSemantic(rules, value);
            if (candidate == StatusSemantic.UNKNOWN) continue;
            if (result != StatusSemantic.UNKNOWN && candidate != result) {
                return StatusSemantic.UNKNOWN;
            }
            result = candidate;
            if (candidate == StatusSemantic.DANGER && firstDangerCode.isEmpty()) {
                firstDangerCode = value;
            }
        }
        if (result == StatusSemantic.DANGER
                && readProjection(row.optJSONObject("normalizedStatus")) == null
                && !StatusSemantic.meizuFailedDescriptionCode(
                        firstDangerCode, meizuDescription(row)).isEmpty()) {
            return StatusSemantic.TRANSIT;
        }
        return result;
    }

    private static StatusSemantic meizuExactCoarseSemantic(
            ExpressStatusLabels rules, String value) {
        if (value == null || !value.equals(value.trim())) return StatusSemantic.UNKNOWN;
        StatusSemantic ruled = rules.codeCaseSensitive("storedCodes", value);
        if (ruled == null) return StatusSemantic.UNKNOWN;
        if (rules.subtypePriority(ruled, value) > 0) return StatusSemantic.UNKNOWN;
        return ruled;
    }

    private static String meizuDescription(JSONObject row) {
        for (String field : MEIZU_DESCRIPTION_FIELDS) {
            Object raw = row.opt(field);
            if (!(raw instanceof String || raw instanceof Number)) continue;
            String trimmed = String.valueOf(raw).trim();
            if (!trimmed.isEmpty()) return trimmed;
        }
        return "";
    }

    /**
     * Deliveries Lite tags Interface5 and Meizu Online timeline nodes with {@code "interface5"}
     * ({@code ExpressDiscoveryClient}) and {@code "meizu"} ({@code ExpressSubscriptionClient}),
     * whereas Pipi reserves those strings as non-schema cache labels (P13-1, L14-1).
     */
    private static String canonicalTaggedSource(String tagged, boolean acceptLiteNodeTags) {
        if ("meizu_picker".equals(tagged) || "v6_picker".equals(tagged)) {
            return MEIZU_SCHEMA;
        }
        if (acceptLiteNodeTags) {
            if ("meizu".equals(tagged)) return MEIZU_SCHEMA;
            if ("interface5".equals(tagged)) return "v5";
        }
        return tagged;
    }

    private static String normalizeInterfaceId(String raw) {
        switch (raw) {
            case "v1":
            case "v2":
            case "v3":
            case "v4":
            case "v5":
            case "v6":
                return raw;
            default:
                return "";
        }
    }

    private static NodeProjection packetProjectionFromTracks(String tracksJson) {
        NodeProjection selected = null;
        try {
            JSONArray tracks = new JSONArray(cleanJson(tracksJson));
            for (int index = 0; index < tracks.length(); index++) {
                JSONObject row = tracks.optJSONObject(index);
                if (row == null) continue;
                NodeProjection value = readProjection(row.optJSONObject(PACKET_NORMALIZED_FIELD));
                if (value != null
                        && (selected == null
                        || value.eventAtMs > selected.eventAtMs
                        || (value.semantic == selected.semantic
                        && value.priority > selected.priority))) {
                    selected = value;
                }
            }
        } catch (Exception ignored) {
            // Invalid historical JSON has no packet projection.
        }
        return selected;
    }

    private static NodeProjection nodeEvidence(JSONObject row) {
        NodeProjection value = readProjection(row == null ? null : row.optJSONObject("normalizedStatus"));
        return value == null || (!value.structured && value.code.isEmpty()) ? null : value;
    }

    private static NodeProjection readProjection(JSONObject value) {
        if (value == null || value.optInt("version", 0) != 1) return null;
        StatusSemantic semantic;
        try {
            semantic = StatusSemantic.valueOf(value.optString("semantic", "UNKNOWN"));
        } catch (IllegalArgumentException ignored) {
            semantic = StatusSemantic.UNKNOWN;
        }
        return new NodeProjection(
                semantic,
                value.optString("code", ""),
                value.optInt("priority", 0),
                value.optLong("eventAtMs", 0L),
                value.optBoolean("structured", false),
                value);
    }

    static String usableStructuredValue(JSONObject row, String key) {
        if (row == null || !(row.opt(key) instanceof String)) return "";
        String value = normalizePresentation((String) row.opt(key));
        return hasNonWhitespace(value) ? value : "";
    }

    private static String normalizePresentation(String raw) {
        if (raw == null || raw.isEmpty()) return "";
        StringBuilder out = new StringBuilder(raw.length());
        for (int index = 0; index < raw.length(); index++) {
            char ch = raw.charAt(index);
            if (ch == '\u200B' || ch == '\u200C' || ch == '\u200D' || ch == '\uFEFF') continue;
            if (ch == '\u00A0' || ch == '\u3000') {
                out.append(' ');
            } else {
                out.append(ch);
            }
        }
        return out.toString().trim();
    }

    private static String compactWhitespace(String raw) {
        String normalized = normalizePresentation(raw);
        if (normalized.isEmpty()) return "";
        StringBuilder out = new StringBuilder(normalized.length());
        boolean previousSpace = false;
        for (int index = 0; index < normalized.length(); index++) {
            char ch = normalized.charAt(index);
            if (Character.isWhitespace(ch)) {
                if (!previousSpace) {
                    out.append(' ');
                    previousSpace = true;
                }
            } else {
                out.append(ch);
                previousSpace = false;
            }
        }
        return out.toString().trim();
    }

    private static boolean hasNonWhitespace(String value) {
        for (int index = 0; index < value.length(); index++) {
            if (!Character.isWhitespace(value.charAt(index))) return true;
        }
        return false;
    }

    private static boolean isAsciiToken(String value) {
        for (int index = 0; index < value.length(); index++) {
            if (value.charAt(index) > 0x7F) return false;
        }
        return true;
    }

    private static StatusSemantic nonNull(StatusSemantic value) {
        return value == null ? StatusSemantic.UNKNOWN : value;
    }

    private static String cleanJson(String value) {
        return value == null || value.trim().isEmpty() ? "[]" : value;
    }
}

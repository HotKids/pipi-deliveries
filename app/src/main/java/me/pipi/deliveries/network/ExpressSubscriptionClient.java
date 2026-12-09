package me.pipi.deliveries.network;

import me.pipi.deliveries.data.TimelineSlot;
import android.content.Context;
import android.util.Log;

import me.pipi.deliveries.data.CarrierRegistry;
import me.pipi.deliveries.model.CainiaoRoute;
import me.pipi.deliveries.model.ExpressQueryResult;
import me.pipi.deliveries.model.WorkerStatusProjection;
import me.pipi.deliveries.model.ExpressStatusNormalizer;
import me.pipi.deliveries.model.ExpressTimeCodec;
import me.pipi.deliveries.model.ExpressTimeline;
import me.pipi.deliveries.model.StatusSemantic;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

/** Interface 6 phone subscription and tracking client routed through the shared gateway. */
public final class ExpressSubscriptionClient {
    private static final String TAG = "ExpressSubscription";
    private static final int MAX_MANUAL_RESPONSE_DEPTH = 12;
    private final ExpressGatewayTransport transport;

    public ExpressSubscriptionClient() {
        this(null);
    }

    /** {@code transport}: the gateway seam a test answers; null for the signed gateway. */
    ExpressSubscriptionClient(ExpressGatewayTransport transport) {
        this.transport = transport;
    }

    private ExpressGatewayTransport transport(Context context) {
        return transport == null ? new ExpressGatewayClient(context) : transport;
    }

    public void sendCode(Context context, String phone) throws Exception {
        requestBind(context, phone, "");
    }

    public void bind(Context context, String phone, String code) throws Exception {
        requestBind(context, phone, code);
    }

    public List<ExpressQueryResult> query(Context context) throws Exception {
        return query(context, null);
    }

    public List<ExpressQueryResult> query(Context context, ExpressQueryCancellation cancellation) throws Exception {
        JSONObject payload = new JSONObject()
                .put("interface", "v6")
                .put("identity", identity(context));
        HttpClient.Response response = transport(context).post(
                "/api/express/accounts/sync", payload, cancellation);
        if (!response.successful()) {
            throw GatewayHttpErrors.forResponse(response, "快递同步失败");
        }
        Object root = unwrap(response.utf8(), "快递同步失败");
        JSONArray list = findExpressArray(root);
        ArrayList<ExpressQueryResult> results = new ArrayList<>();
        if (list == null) return results;
        for (int index = 0; index < list.length(); index++) {
            JSONObject value = list.optJSONObject(index);
            if (value == null) continue;
            ExpressQueryResult parsed = parseExpress(value, "", "");
            if (parsed != null) results.add(parsed);
        }
        return results;
    }

    /** Online lookup for existing add, detail and SF list stages; a scalar event stays partial. */
    public ExpressQueryResult queryManual(
            Context context, String waybill, ExpressQueryCancellation cancellation)
            throws Exception {
        String number = waybill == null ? "" : waybill.trim();
        if (number.length() < 6) throw new IllegalArgumentException("请输入正确的快递单号");
        android.content.pm.PackageInfo info = context.getPackageManager()
                .getPackageInfo(context.getPackageName(), 0);
        String versionName = info.versionName == null ? "" : info.versionName;
        long versionCode = info.getLongVersionCode();
        JSONObject payload = new JSONObject()
                .put("interface", "v6")
                .put("mode", "refresh")
                .put("waybill", number)
                .put("clientVersion", versionName)
                .put("clientBuild", versionCode);
        long startedAt = android.os.SystemClock.elapsedRealtime();
        ExpressLog.line("v6", "v6_query", "", "request",
                "mode", "refresh", "tail", ExpressLog.tail(number));
        HttpClient.Response response = transport(context).post(
                "/api/express/timeline/source", payload, cancellation);
        logQueryResponse(response, number,
                android.os.SystemClock.elapsedRealtime() - startedAt);
        if (!response.successful()) {
            throw GatewayHttpErrors.forResponse(response, "查询失败，请稍后重试");
        }
        return parseManualResponse(response.utf8(), number);
    }

    private static void logQueryResponse(
            HttpClient.Response response, String waybill, long durationMs) {
        JSONObject root = null;
        try {
            Object parsed = new org.json.JSONTokener(response.utf8()).nextValue();
            if (parsed instanceof JSONObject) root = (JSONObject) parsed;
        } catch (org.json.JSONException malformed) {
            // Keep the response's HTTP status even when its body cannot be parsed.
        }
        Object code = root == null ? null : root.opt("code");
        Object upstreamCode = "unavailable";
        if (code instanceof Number || code instanceof String) {
            try {
                double numeric = Double.parseDouble(code.toString());
                if (Double.isFinite(numeric) && numeric == Math.rint(numeric)
                        && numeric >= Integer.MIN_VALUE && numeric <= Integer.MAX_VALUE) {
                    upstreamCode = (int) numeric;
                }
            } catch (NumberFormatException invalid) {
                // Never emit unrecognized upstream text.
            }
        }
        Object value = root == null ? null
                : root.has("value") ? root.opt("value") : root.opt("data");
        String kind = value == null ? "missing" : value == JSONObject.NULL ? "null"
                : value instanceof JSONObject ? "object" : value instanceof JSONArray ? "array"
                : value instanceof Number ? "number" : value instanceof Boolean ? "boolean" : "string";
        Object redirect = root == null ? null : root.opt("redirect");
        ExpressLog.line("v6", "v6_query", "", "response",
                "mode", "refresh",
                "httpStatus", response.status, "upstreamCode", upstreamCode,
                "valueKind", kind,
                "redirectPresent", redirect instanceof String && !((String) redirect).trim().isEmpty(),
                "tail", ExpressLog.tail(waybill), "durationMs", Math.max(0L, durationMs));
    }

    static ExpressQueryResult parseManualResponse(String body, String fallbackWaybill)
            throws Exception {
        Object payload = unwrap(body, "查询失败，请稍后重试");
        Object wire = new org.json.JSONTokener(body).nextValue();
        WorkerStatusProjection projected = wire instanceof JSONObject
                ? WorkerStatusProjection.read((JSONObject) wire) : null;
        String expectedWaybill = normalizeWaybillIdentity(fallbackWaybill);
        if (!manualResponseIdentitiesMatch(payload, expectedWaybill, 0)) {
            logManualParse(fallbackWaybill, "identity_mismatch", 0);
            throw new ExpressApi.NoTrackException();
        }
        JSONObject value = findManualObject(payload);
        if (value == null) {
            logManualParse(fallbackWaybill, "object_missing", 0);
            throw new ExpressApi.NoTrackException();
        }
        String responseNumber = first(value, "nu", "mailNo");
        if (!responseNumber.isEmpty()
                && !normalizeWaybillIdentity(responseNumber)
                .equals(normalizeWaybillIdentity(fallbackWaybill))) {
            logManualParse(fallbackWaybill, "identity_mismatch", 0);
            throw new ExpressApi.NoTrackException();
        }
        String code = first(value, "com", "cpCode");
        String name = first(value, "name", "cpName");
        String stateName = first(value, "stateName", "logisticsStatusDesc");
        // Owner 2026-11-21 「Read it for every status」: the four coarse spellings in the Worker's order,
        // the first recognized value deciding and recognized values that disagree giving no status;
        // 「Lite 用完整状态词表（推荐）」: recognized through the Worker's full common vocabulary.
        StatusSemantic.MeizuCoarseStatus coarse = StatusSemantic.meizuCoarseStatus(value);
        String status = coarse.code;
        String time = first(value, "time", "logisticsGmtModified");
        String detail = first(value, "context", "lastLogisticDetail", "message");
        boolean providerError = ExpressStatusNormalizer.isProviderErrorDetail(detail);
        // A root provider error line blanks the root's status (the coarse reading included).
        boolean rootProviderError = providerError;
        if (providerError) {
            time = "";
            detail = "";
            stateName = "";
            status = "";
        }
        JSONArray tracks = value.optJSONArray("data");
        if (tracks == null) tracks = value.optJSONArray("traces");
        if (tracks == null) {
            tracks = new JSONArray();
            if (!time.isEmpty() || !detail.isEmpty()) {
                tracks.put(new JSONObject().put("time", time).put("context", detail));
            }
        }
        JSONArray normalizedTracks = new JSONArray();
        for (int index = 0; index < tracks.length(); index++) {
            JSONObject track = tracks.optJSONObject(index);
            if (track == null) continue;
            String trackDetail = first(track,
                    "context", "desc", "description", "logisticDetail",
                    "lastLogisticDetail", "message");
            if (ExpressStatusNormalizer.isProviderErrorDetail(trackDetail)) {
                providerError = true;
                continue;
            }
            normalizedTracks.put(new JSONObject(track.toString())
                    .put("_pipiStatusSource", "meizu"));
        }
        tracks = normalizedTracks;
        // 「快递状态已更新」四种写法只是不显示（用户 2026-09-26，跨端对齐裁决 #19）：不当头条，由真实节点顶上；
        // 状态照留，它也不是报错行。
        if (ExpressStatusNormalizer.isUpdateSummary(detail)) {
            time = "";
            detail = "";
        }
        List<ExpressTimeline.Track> parsed = ExpressTimeline.parse(
                tracks.toString(), time, detail);
        if (!parsed.isEmpty()) {
            ExpressTimeline.Track latest = parsed.get(0);
            if (time.isEmpty()) time = latest.time;
            if (detail.isEmpty()) detail = latest.detail;
        }
        if (providerError && parsed.isEmpty()) {
            logManualParse(fallbackWaybill, "provider_error_empty", 0);
            throw new ExpressApi.NoTrackException();
        }
        logManualParse(fallbackWaybill, "accepted", parsed.size());
        WorkerStatusProjection workerStatus = projected != null ? projected
                : WorkerStatusProjection.read(value);
        // Customs clearance (owner 2026-11-20): an unprojected FAILED with a listed structured
        // description receives the projection the Worker gives it.
        if (workerStatus == null) {
            workerStatus = WorkerStatusProjection.meizuFailedDescription(value, status,
                    ExpressTimeCodec.parse(first(value, "time", "ftime", "logisticsGmtModified")));
        }
        return new ExpressQueryResult(
                responseNumber.isEmpty() ? fallbackWaybill : responseNumber,
                code,
                CarrierRegistry.companyNameFromCpCode(code, name),
                // Owner 2026-11-21 「文案推出的状态不当结构化证据（推荐）」: with no recognized coarse value the
                // description's status is still shown but is no structured evidence.
                rootProviderError ? StatusSemantic.UNKNOWN : coarse.semantic(stateName),
                time,
                detail,
                tracks.toString(),
                first(value, "detailUrl", "url"),
                first(value, "subPhone", "receiverPhone"),
                TimelineSlot.V6_QUERY)
                .withManualStatusEvidence(stateName, !rootProviderError && coarse.recognized)
                .withWorkerStatus(workerStatus);
    }

    private static void logManualParse(String waybill, String outcome, int nodes) {
        ExpressLog.line("v6", "v6_query", "", "parsed",
                "mode", "refresh",
                "parseOutcome", outcome, "nodes", nodes, "tail", ExpressLog.tail(waybill));
    }

    private static String normalizeWaybillIdentity(String waybill) {
        return waybill == null ? "" : waybill.trim().toUpperCase(Locale.ROOT)
                .replaceAll("[^A-Z0-9]", "");
    }

    private static boolean manualResponseIdentitiesMatch(
            Object node, String expectedWaybill, int depth) {
        if (expectedWaybill.isEmpty() || node == null || node == JSONObject.NULL
                || depth > MAX_MANUAL_RESPONSE_DEPTH) return true;
        if (node instanceof JSONObject) {
            JSONObject object = (JSONObject) node;
            for (String field : new String[]{"nu", "mailNo"}) {
                String declared = first(object, field);
                if (!declared.isEmpty()
                        && !normalizeWaybillIdentity(declared).equals(expectedWaybill)) {
                    return false;
                }
            }
            java.util.Iterator<String> keys = object.keys();
            while (keys.hasNext()) {
                if (!manualResponseIdentitiesMatch(
                        object.opt(keys.next()), expectedWaybill, depth + 1)) return false;
            }
            return true;
        }
        if (node instanceof JSONArray) {
            JSONArray array = (JSONArray) node;
            for (int index = 0; index < array.length(); index++) {
                if (!manualResponseIdentitiesMatch(
                        array.opt(index), expectedWaybill, depth + 1)) return false;
            }
            return true;
        }
        if (node instanceof String) {
            Object decoded = decodeJsonString((String) node);
            return decoded == node || manualResponseIdentitiesMatch(
                    decoded, expectedWaybill, depth + 1);
        }
        return true;
    }

    private JSONObject requestBind(Context context, String phone, String code) throws Exception {
        String value = normalizedPhone(phone);
        boolean sending = code == null || code.trim().isEmpty();
        String operation = sending ? "send" : "bind";
        JSONObject payload = accountPayload(
                value, sending ? "" : code,
                DeviceIdentity.imei(context), DeviceIdentity.clientIp());
        Log.i(TAG, operation + " request routed through express gateway");
        HttpClient.Response response = transport(context).post(
                sending ? "/api/express/accounts/code" : "/api/express/accounts/bind",
                payload);
        if (!response.successful()) {
            throw GatewayHttpErrors.forResponse(response, "验证失败，请稍后重试");
        }
        JSONObject result = GatewayHttpErrors.parseObject(
                response, "验证失败，请稍后重试");
        int responseCode = result.optInt("code", result.optInt("status", -1));
        String safeMessage = GatewayHttpErrors.safeMessage(result.toString());
        Log.i(TAG, operation + " http=" + response.status + " code=" + responseCode
                + (safeMessage.isEmpty() ? "" : " message=" + safeMessage));
        if (responseCode != 0 && responseCode != 200) {
            throw GatewayHttpErrors.forPayload(result, "验证失败，请稍后重试");
        }
        return result;
    }

    static JSONObject accountPayload(
            String phone, String code, String imei, String clientIp) throws Exception {
        JSONObject payload = new JSONObject()
                .put("interface", "v6")
                .put("phone", normalizedPhone(phone))
                .put("identity", new JSONObject()
                        .put("imei", imei == null ? "" : imei.trim())
                        .put("clientIp", clientIp == null ? "" : clientIp.trim()));
        if (code != null && !code.trim().isEmpty()) payload.put("code", code.trim());
        return payload;
    }

    private static JSONObject identity(Context context) throws Exception {
        return new JSONObject()
                .put("imei", DeviceIdentity.imei(context))
                .put("clientIp", DeviceIdentity.clientIp());
    }

    private static String normalizedPhone(String phone) {
        String value = phone == null ? "" : phone.replaceAll("\\D", "");
        if (!value.matches("^1[3-9]\\d{9}$")) {
            throw new IllegalArgumentException("请输入有效的手机号");
        }
        return value;
    }

    private static JSONArray findExpressArray(Object node) {
        if (node instanceof JSONArray) {
            JSONArray array = (JSONArray) node;
            if (array.length() == 0) return array;
            JSONObject first = array.optJSONObject(0);
            if (first != null && first.has("mailNo")) return array;
            for (int index = 0; index < array.length(); index++) {
                JSONArray found = findExpressArray(array.opt(index));
                if (found != null) return found;
            }
        } else if (node instanceof JSONObject) {
            JSONObject object = (JSONObject) node;
            String[] preferred = {"expressList", "serverExpressList", "list", "data"};
            for (String key : preferred) {
                if (!object.has(key)) continue;
                JSONArray found = findExpressArray(object.opt(key));
                if (found != null) return found;
            }
            java.util.Iterator<String> keys = object.keys();
            while (keys.hasNext()) {
                JSONArray found = findExpressArray(object.opt(keys.next()));
                if (found != null) return found;
            }
        } else if (node instanceof String) {
            Object decoded = decodeJsonString((String) node);
            if (decoded != node) return findExpressArray(decoded);
        }
        return null;
    }

    private static JSONObject findExpressObject(Object node) {
        if (node instanceof JSONObject) {
            JSONObject object = (JSONObject) node;
            if (object.has("mailNo")) return object;
            java.util.Iterator<String> keys = object.keys();
            while (keys.hasNext()) {
                JSONObject found = findExpressObject(object.opt(keys.next()));
                if (found != null) return found;
            }
        } else if (node instanceof JSONArray) {
            JSONArray array = (JSONArray) node;
            for (int index = 0; index < array.length(); index++) {
                JSONObject found = findExpressObject(array.opt(index));
                if (found != null) return found;
            }
        } else if (node instanceof String) {
            Object decoded = decodeJsonString((String) node);
            if (decoded != node) return findExpressObject(decoded);
        }
        return null;
    }

    private static JSONObject findManualObject(Object node) {
        if (node instanceof JSONObject) {
            JSONObject object = (JSONObject) node;
            if (object.has("nu") || object.has("mailNo")
                    || object.has("com") || object.has("cpCode")) return object;
            java.util.Iterator<String> keys = object.keys();
            while (keys.hasNext()) {
                JSONObject found = findManualObject(object.opt(keys.next()));
                if (found != null) return found;
            }
        } else if (node instanceof JSONArray) {
            JSONArray array = (JSONArray) node;
            for (int index = 0; index < array.length(); index++) {
                JSONObject found = findManualObject(array.opt(index));
                if (found != null) return found;
            }
        } else if (node instanceof String) {
            Object decoded = decodeJsonString((String) node);
            if (decoded != node) return findManualObject(decoded);
        }
        return null;
    }

    private static Object unwrap(String body, String fallback) throws Exception {
        Object root;
        try {
            root = new org.json.JSONTokener(body).nextValue();
        } catch (Throwable malformed) {
            throw new IllegalStateException(fallback);
        }
        if (!(root instanceof JSONObject)) return root;
        JSONObject envelope = (JSONObject) root;
        GatewayHttpErrors.checkNormalizedError(envelope, fallback);
        if (envelope.has("code")) {
            int code = envelope.optInt("code", -1);
            if (code != 0 && code != 200) {
                throw GatewayHttpErrors.forPayload(envelope, fallback);
            }
        }
        Object value = envelope.has("value") ? envelope.opt("value") : envelope.opt("data");
        if (value == null || value == JSONObject.NULL || value.toString().isEmpty()) return root;
        return value instanceof String ? decodeJsonString((String) value) : value;
    }

    private static Object decodeJsonString(String value) {
        String clean = value == null ? "" : value.trim();
        if (!(clean.startsWith("{") || clean.startsWith("["))) return value;
        try {
            return new org.json.JSONTokener(clean).nextValue();
        } catch (Throwable ignored) {
            return value;
        }
    }

    private static String first(JSONObject object, String... keys) {
        for (String key : keys) {
            String value = object.optString(key, "").trim();
            if (!value.isEmpty() && !"null".equalsIgnoreCase(value)) return value;
        }
        return "";
    }

    static ExpressQueryResult parseExpress(
            JSONObject value, String fallbackWaybill, String fallbackCode) {
        String waybill = value.optString("mailNo", fallbackWaybill).trim();
        if (waybill.isEmpty()) return null;
        String code = value.optString("cpCode", fallbackCode).trim();
        String description = value.optString("logisticsStatusDesc", "");
        String detail = value.optString("lastLogisticDetail", "");
        // Owner 2026-11-21 「Read it for every status」: the Worker's v6 field order and disagreement rule;
        // 「Lite 用完整状态词表（推荐）」: recognized through the Worker's full common vocabulary.
        StatusSemantic.MeizuCoarseStatus coarse = StatusSemantic.meizuCoarseStatus(value);
        String coarseStatus = coarse.code;
        WorkerStatusProjection projected = WorkerStatusProjection.read(value);
        // Customs clearance (owner 2026-11-20): an unprojected FAILED with a listed structured
        // description receives the projection the Worker gives it.
        if (projected == null) {
            projected = WorkerStatusProjection.meizuFailedDescription(value, coarseStatus,
                    ExpressTimeCodec.parse(first(value, "time", "ftime", "logisticsGmtModified")));
        }
        StatusSemantic semantic = projected != null ? projected.semantic
                : coarse.semantic(description);
        // packageDyn is delivery metadata and can contain the route secret. The gateway
        // converts that secret into a complete direct H5; never persist the raw metadata as a
        // local timeline.
        String tracksJson = "[]";
        String latestTime = value.optString("logisticsGmtModified", "");
        boolean providerError = ExpressStatusNormalizer.isProviderErrorDetail(detail);
        if (ExpressStatusNormalizer.isHeadlinePlaceholder(detail, semantic)) {
            // packageDyn is metadata (arrival estimate/secretKey), not a history array.
            detail = "";
            latestTime = "";
        }
        if (providerError && detail.isEmpty()) return null;
        String upstreamDetailUrl = first(value, "detailUrl", "moreInfoUrl", "url");
        String routeUrl = CainiaoRoute.isLegacyCredentialedUrl(upstreamDetailUrl)
                ? upstreamDetailUrl : "";
        String detailUrl = routeUrl.isEmpty() ? "" : CainiaoRoute.token("v6");
        String rawCompanyName = value.optString("cpName", "");
        ExpressQueryResult result = new ExpressQueryResult(
                waybill,
                code,
                CarrierRegistry.companyNameFromCpCode(code, rawCompanyName),
                semantic,
                latestTime,
                detail,
                tracksJson,
                detailUrl,
                first(value, "subPhone", "receiverPhone"),
                TimelineSlot.V6_LIST,
                routeUrl.isEmpty() ? "" : "v6",
                routeUrl,
                first(value, "provider", "providerName"));
        result = result.withRawCarrierNameEvidence(rawCompanyName);
        return AccountCarrierNormalizer.apply(value, result).withWorkerStatus(projected).withAccountListMetadata(
                first(value, "sendPhone", "senderPhone"), 0L);
    }

}

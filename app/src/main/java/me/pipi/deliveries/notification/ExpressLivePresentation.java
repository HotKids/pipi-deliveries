package me.pipi.deliveries.notification;

import java.util.ArrayList;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
import me.pipi.deliveries.R;
import me.pipi.deliveries.data.CarrierRegistry;
import me.pipi.deliveries.feature.express.ExpressStatusColors;
import me.pipi.deliveries.model.ExpressItem;
import me.pipi.deliveries.model.ExpressTimeline;
import me.pipi.deliveries.model.StatusSemantic;
import me.pipi.deliveries.widget.ExpressWidgetPresentation;
import org.json.JSONArray;
import org.json.JSONObject;
import org.json.JSONTokener;

/** Express live-activity presentation aligned with Pipi on body Lines 2 & 3 (owner 2026-11-28 §8 #12). */
final class ExpressLivePresentation {
    private static final String PACKAGE_PREFIX = "\uD83D\uDCE6  ";
    private static final String STOREFRONT_PREFIX = "\uD83C\uDFEA  ";
    private static final String SCOOTER_PREFIX = "\uD83D\uDEF5  ";
    private static final String TRUCK_PREFIX = "\uD83D\uDE9A  ";

    final ExpressItem primary;
    final String title, capsule, summary, detail;
    final int smallIcon, accent, labelLength;

    private ExpressLivePresentation(ExpressItem primary, String label, int count, boolean dark) {
        this.primary = primary;
        labelLength = label.length();
        title = label + " " + count + " 件";
        capsule = label + " " + count;
        boolean waiting = primary.semantic == StatusSemantic.WAITING_PICKUP;
        smallIcon = waiting ? R.drawable.ic_live_package : R.drawable.ic_live_delivery;
        accent = ExpressStatusColors.capsule(primary.semantic, label, dark);

        String company = primary.displayCarrierLabel();
        String rawWaybill = primary.displayWaybill();
        String waybill = rawWaybill == null ? "" : rawWaybill.trim();
        String suffix = waybill.length() <= 4 ? waybill : waybill.substring(waybill.length() - 4);
        String reference = suffix.isEmpty() ? company : company + " " + suffix;

        PickupMetadata pickup = waiting ? PickupMetadata.parse(primary) : PickupMetadata.EMPTY;
        String note = primary.remark == null ? "" : primary.remark.trim();
        if (!pickup.code.isEmpty() && !note.isEmpty()) {
            summary = PACKAGE_PREFIX + reference + " · " + note;
        } else if (!pickup.code.isEmpty()) {
            summary = PACKAGE_PREFIX + reference + " · " + pickup.code;
        } else {
            summary = PACKAGE_PREFIX + reference;
        }

        if (!pickup.location.isEmpty()) {
            detail = (primary.semantic == StatusSemantic.DELIVERY ? SCOOTER_PREFIX : STOREFRONT_PREFIX)
                    + pickup.location;
        } else {
            String headline = ExpressTimeline.displayHeadline(primary);
            detail = headline.isEmpty() ? "" : TRUCK_PREFIX + headline;
        }
    }

    static ExpressLivePresentation from(List<ExpressItem> visible, boolean delivery, boolean pickup,
            boolean dark) {
        List<ExpressItem> candidates = new ArrayList<>();
        if (visible != null) for (ExpressItem item : visible) {
            if (item == null || item.carrierPending()) continue;
            if (item.semantic == StatusSemantic.DELIVERY && !delivery) continue;
            if (item.semantic == StatusSemantic.WAITING_PICKUP && !pickup) continue;
            candidates.add(item);
        }
        List<ExpressItem> sorted = ExpressWidgetPresentation.sorted(candidates);
        if (sorted.isEmpty()) return null;
        ExpressItem primary = sorted.get(0);
        if (primary.semantic != StatusSemantic.WAITING_PICKUP
                && primary.semantic != StatusSemantic.DELIVERY) return null;
        int count = 0;
        String label = primary.displayStatus();
        boolean sameLabel = true;
        for (ExpressItem item : sorted) if (item.semantic == primary.semantic) {
            count++;
            sameLabel &= label.equals(item.displayStatus());
        }
        if (!sameLabel) label = CarrierRegistry.statusLabels().label(primary.semantic);
        return new ExpressLivePresentation(primary, label, count, dark);
    }

    String fingerprint() {
        return NotificationDismissalStore.fingerprint(primary.rowId, primary.semantic.name(), title,
                capsule, summary, detail);
    }

    private static final class PickupMetadata {
        static final PickupMetadata EMPTY = new PickupMetadata("", "");
        final String code;
        final String location;

        PickupMetadata(String code, String location) {
            this.code = code;
            this.location = location;
        }

        static PickupMetadata parse(ExpressItem item) {
            if (item == null || item.tracksJson == null || item.tracksJson.trim().isEmpty()) {
                return EMPTY;
            }
            try {
                Object root = new JSONTokener(item.tracksJson).nextValue();
                JSONArray tracks = findTracksArray(root);
                if (tracks == null) return EMPTY;
                JSONObject merged = new JSONObject();
                JSONObject latestState = null;
                for (int i = 0; i < tracks.length(); i++) {
                    JSONObject node = tracks.optJSONObject(i);
                    if (node == null) continue;
                    JSONObject dyn = node.optJSONObject("packageDyn");
                    if (dyn == null) continue;
                    if (latestState == null) latestState = dyn;
                    fillMissing(merged, dyn);
                }
                if (isExplicitFalse(latestState, "hasItem") || isExplicitTrue(latestState, "returned")) {
                    return EMPTY;
                }
                String pickUpCode = string(merged, "pickUpCode");
                if (pickUpCode.isEmpty() && !isOppoProvider(item.routeInterface, item.source)) {
                    String getma = string(merged, "getma");
                    if (!"false".equalsIgnoreCase(getma)) pickUpCode = getma;
                }
                JSONObject stdStation = merged.optJSONObject("stdStationInfo");
                String location = firstNonEmpty(
                        string(stdStation, "address"),
                        string(stdStation, "name"),
                        string(merged, "stationInfo"),
                        string(merged, "cabinetPosition"),
                        string(merged, "siteInfo"));
                return new PickupMetadata(pickUpCode, location);
            } catch (Throwable ignored) {
                return EMPTY;
            }
        }

        private static JSONArray findTracksArray(Object root) {
            if (root instanceof JSONArray) return (JSONArray) root;
            if (!(root instanceof JSONObject)) return null;
            JSONObject obj = (JSONObject) root;
            for (String key : new String[]{"data", "traces", "details", "packageDyn", "list"}) {
                JSONArray arr = obj.optJSONArray(key);
                if (arr != null) return arr;
            }
            return null;
        }

        private static void fillMissing(JSONObject target, JSONObject source)
                throws org.json.JSONException {
            Iterator<String> keys = source.keys();
            while (keys.hasNext()) {
                String key = keys.next();
                Object value = source.opt(key);
                if (value == null || JSONObject.NULL.equals(value)) continue;
                if (!target.has(key)) {
                    if (value instanceof JSONObject) {
                        JSONObject nested = new JSONObject();
                        fillMissing(nested, (JSONObject) value);
                        target.putOpt(key, nested);
                    } else {
                        target.putOpt(key, value);
                    }
                } else if (target.opt(key) instanceof JSONObject && value instanceof JSONObject) {
                    fillMissing(target.optJSONObject(key), (JSONObject) value);
                }
            }
        }

        private static boolean isOppoProvider(String routeInterface, String source) {
            String r = routeInterface == null ? "" : routeInterface.trim().toLowerCase(Locale.ROOT);
            String s = source == null ? "" : source.trim().toLowerCase(Locale.ROOT);
            return "v2".equals(r) || "interface2".equals(r) || "interface2".equals(s);
        }

        private static String string(JSONObject obj, String key) {
            if (obj == null) return "";
            Object raw = obj.opt(key);
            return raw instanceof String ? ((String) raw).trim() : "";
        }

        private static String firstNonEmpty(String... values) {
            for (String v : values) {
                if (v != null && !v.isEmpty()) return v;
            }
            return "";
        }

        private static boolean isExplicitFalse(JSONObject obj, String key) {
            if (obj == null || !obj.has(key)) return false;
            Object v = obj.opt(key);
            return Boolean.FALSE.equals(v) || (v instanceof String && "false".equalsIgnoreCase(((String) v).trim()));
        }

        private static boolean isExplicitTrue(JSONObject obj, String key) {
            if (obj == null || !obj.has(key)) return false;
            Object v = obj.opt(key);
            return Boolean.TRUE.equals(v) || (v instanceof String && "true".equalsIgnoreCase(((String) v).trim()));
        }
    }
}

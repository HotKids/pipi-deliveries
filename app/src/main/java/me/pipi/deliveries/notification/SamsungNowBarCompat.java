package me.pipi.deliveries.notification;

import android.annotation.SuppressLint;
import android.app.Notification;
import android.content.Context;
import android.content.res.ColorStateList;
import android.content.res.Configuration;
import android.graphics.drawable.Icon;
import android.os.Build;
import android.os.Bundle;
import android.os.Process;
import android.util.Log;
import android.widget.RemoteViews;

import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;

/**
 * Samsung Now Bar visual hints layered on the standard promoted notification.
 *
 * <p>One UI can remove a notification that uses its private template. Each live
 * namespace supplies that template on a separate candidate so rejection can restore
 * the established promoted notification without affecting sibling scenes.</p>
 */
public final class SamsungNowBarCompat {
    private static final String TAG = "PipiNowBar";
    private static final String COMPAT_FINGERPRINT = "fingerprint";
    private static final String COMPAT_FAILURES = "failures";
    private static final String COMPAT_FALLBACK = "fallback";
    private static final String COMPAT_PROBE_PASSED = "probe_passed";
    private static final String COMPAT_PICKUP_NOW_BAR_REJECTED = "pickup_now_bar_rejected";
    private static final String COMPAT_NOW_BAR_REJECTED_PREFIX = "now_bar_rejected:";
    private static final String COMPAT_NOW_BAR_CONFIRMED_BUILD_PREFIX = "confirmed_os_build:";
    private static final String COMPAT_NOW_BAR_PENDING_PROBE_PREFIX = "pending_probe:";
    static final long PENDING_PROBE_STALE_MS = 1_500L;
    public static final int EXPANDED_MONOCHROME_LIGHT_INK = 0xFF1C1B1F;
    public static final int EXPANDED_MONOCHROME_DARK_INK = 0xFFFFFFFF;
    // Measured on Fold8 (SM-F9710, One UI 9.0) and S26U (SM-S9480, One UI 9.0) on 2026-11-28:
    // SystemUI switches status-bar chip foreground from #FCFCFF white to #252525 black strictly at
    // Color.luminance(rgb) > 0.5000 (#BBBBBB lum=0.4969 cw=1.92 -> white; #BCBCBC lum=0.5029 cw=1.90
    // -> black). Keep a safety ceiling at luminance <= 0.4857 (contrastWithWhite >= 1.96) and clamp
    // only over-threshold colors via OKLCH lightness reduction preserving chroma and hue.
    static final double MAX_CAPSULE_LUMINANCE = 0.4857;
    private static final int COMPAT_SCHEMA = 3;
    // Diagnostic kill switch only. Normal builds retain the Samsung SystemUI
    // protection and reset its learned result after every APK installation.
    static final boolean SYSTEM_UI_ERROR_FALLBACK_ENABLED = true;

    private static volatile Context cachedAppContext;
    private static volatile String cachedUpdatePackage;
    private static volatile long cachedUpdateTime = -1L;
    private static volatile String currentProcessSession =
            Process.myPid() + ":" + UUID.randomUUID();

    static final class PendingNowBarProbe {
        final String namespace;
        final String persistenceKey;
        final String tag;
        final int id;
        final long postedAt;
        final long timeoutAt;
        final String osBuild;
        final String processSession;
        final String channelId;
        final String dismissalFingerprint;
        final String dismissalToken;

        PendingNowBarProbe(
                String namespace,
                String persistenceKey,
                String tag,
                int id,
                long postedAt,
                long timeoutAt,
                String osBuild,
                String processSession,
                String channelId,
                String dismissalFingerprint,
                String dismissalToken) {
            this.namespace = namespace == null ? "" : namespace;
            this.persistenceKey = persistenceKey == null ? "" : persistenceKey;
            this.tag = tag == null ? "" : tag;
            this.id = id;
            this.postedAt = postedAt;
            this.timeoutAt = timeoutAt;
            this.osBuild = osBuild == null ? "" : osBuild;
            this.processSession = processSession == null ? "" : processSession;
            this.channelId = channelId == null ? "" : channelId;
            this.dismissalFingerprint = dismissalFingerprint == null ? "" : dismissalFingerprint;
            this.dismissalToken = dismissalToken == null ? "" : dismissalToken;
        }
    }

    static String processSession() {
        return currentProcessSession;
    }

    static void resetProcessSessionForTest() {
        currentProcessSession = Process.myPid() + ":" + UUID.randomUUID();
    }

    /**
     * Strips Unicode emoji/pictograph glyphs, variation selectors and ZWJ sequences for Samsung Now Bar
     * text slots while collapsing any leading/inline double spaces left behind.
     */
    public static String stripNowBarEmoji(CharSequence value) {
        if (value == null || value.length() == 0) return "";
        String raw = value.toString();
        StringBuilder filtered = new StringBuilder(raw.length());
        int index = 0;
        while (index < raw.length()) {
            int cp = raw.codePointAt(index);
            index += Character.charCount(cp);
            if (isNowBarEmojiCodePoint(cp)) continue;
            filtered.appendCodePoint(cp);
        }
        if (filtered.length() == 0) return "";
        String[] lines = filtered.toString().split("\n", -1);
        StringBuilder normalized = new StringBuilder(filtered.length());
        for (String line : lines) {
            String cleanedLine = collapseHorizontalSpaces(line);
            if (cleanedLine.isEmpty()) continue;
            if (normalized.length() > 0) normalized.append('\n');
            normalized.append(cleanedLine);
        }
        return normalized.toString();
    }

    private static String collapseHorizontalSpaces(String line) {
        int start = 0;
        int end = line.length();
        while (start < end && isHorizontalSpace(line.charAt(start))) start++;
        while (end > start && isHorizontalSpace(line.charAt(end - 1))) end--;
        if (start >= end) return "";
        StringBuilder out = new StringBuilder(end - start);
        boolean previousWasSpace = false;
        for (int i = start; i < end; i++) {
            char ch = line.charAt(i);
            if (isHorizontalSpace(ch)) {
                if (!previousWasSpace) {
                    out.append(' ');
                    previousWasSpace = true;
                }
            } else {
                out.append(ch);
                previousWasSpace = false;
            }
        }
        return out.toString();
    }

    private static boolean isHorizontalSpace(char ch) {
        return ch == ' ' || ch == '\t' || ch == '\u00A0';
    }

    private static boolean isNowBarEmojiCodePoint(int cp) {
        if (cp == 0xFE0E || cp == 0xFE0F || cp == 0x200D || cp == 0x20E3) return true;
        if (cp >= 0xE0020 && cp <= 0xE007F) return true;
        if (cp >= 0x1F000 && cp <= 0x1FAFF) return true;
        if (cp >= 0x2600 && cp <= 0x27BF) return true;
        if (cp == 0x231A || cp == 0x231B || cp == 0x2328 || cp == 0x23CF
                || (cp >= 0x23E9 && cp <= 0x23FA)) {
            return true;
        }
        if (cp == 0x2B50 || cp == 0x2B55 || cp == 0x2934 || cp == 0x2935
                || (cp >= 0x2B05 && cp <= 0x2B07) || cp == 0x2B1B || cp == 0x2B1C
                || cp == 0x3030 || cp == 0x303D || cp == 0x3297 || cp == 0x3299) {
            return true;
        }
        return (cp >= 0x25AA && cp <= 0x25AB) || cp == 0x25B6 || cp == 0x25C0
                || (cp >= 0x25FB && cp <= 0x25FE);
    }

    private SamsungNowBarCompat() {}

    /**
     * Binds an icon onto a Now Bar expanded {@link RemoteViews} slot, applying day/night high-contrast
     * tinting to monochrome vector glyphs while keeping full-color courier logos and brand stickers untinted.
     */
    @SuppressLint("NewApi")
    public static void bindExpandedIcon(
            Context context, RemoteViews expanded, int iconViewId, Icon icon, boolean monochrome) {
        if (expanded == null) return;
        expanded.setImageViewIcon(iconViewId, icon);
        applyExpandedIconTint(context, expanded, iconViewId, monochrome);
    }

    @SuppressLint("NewApi")
    public static void bindExpandedIcon(
            Context context, RemoteViews expanded, int iconViewId, int iconRes, boolean monochrome) {
        if (expanded == null) return;
        expanded.setImageViewResource(iconViewId, iconRes);
        applyExpandedIconTint(context, expanded, iconViewId, monochrome);
    }

    @SuppressLint("NewApi")
    private static void applyExpandedIconTint(
            Context context, RemoteViews expanded, int iconViewId, boolean monochrome) {
        if (Build.VERSION.SDK_INT >= 31) {
            if (monochrome) {
                expanded.setColorStateList(
                        iconViewId,
                        "setImageTintList",
                        ColorStateList.valueOf(EXPANDED_MONOCHROME_LIGHT_INK),
                        ColorStateList.valueOf(EXPANDED_MONOCHROME_DARK_INK));
            } else {
                expanded.setColorStateList(iconViewId, "setImageTintList", null, null);
            }
        } else if (monochrome && context != null) {
            boolean night = (context.getResources().getConfiguration().uiMode
                    & Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES;
            expanded.setInt(
                    iconViewId,
                    "setColorFilter",
                    night ? EXPANDED_MONOCHROME_DARK_INK : EXPANDED_MONOCHROME_LIGHT_INK);
        }
    }

    public static boolean applyIfAllowed(Context context, Notification.Builder builder,
                                         int smallIcon, CharSequence chipText,
                                         CharSequence primary, CharSequence secondary,
                                         int color) {
        return applyIfAllowed(context, builder,
                Icon.createWithResource(context, smallIcon),
                chipText, primary, secondary, color);
    }

    public static boolean applyIfAllowed(Context context, Notification.Builder builder,
                                         Icon smallIcon, CharSequence chipText,
                                         CharSequence primary, CharSequence secondary,
                                         int color) {
        if (!applyStandardVisuals(context, builder, smallIcon, color)) return false;
        Bundle extras = new Bundle();
        String cleanPrimary = stripNowBarEmoji(primary);
        String cleanSecondary = stripNowBarEmoji(secondary);
        if (!cleanPrimary.isEmpty()) {
            extras.putCharSequence("android.ongoingActivityNoti.nowbarPrimaryInfo", cleanPrimary);
        }
        if (!cleanSecondary.isEmpty()) {
            extras.putCharSequence("android.ongoingActivityNoti.nowbarSecondaryInfo", cleanSecondary);
        }
        builder.addExtras(extras);
        return true;
    }

    public static boolean applyStandardVisuals(Context context, Notification.Builder builder,
                                               int foregroundIcon, int backgroundColor) {
        return applyStandardVisuals(context, builder,
                Icon.createWithResource(context, foregroundIcon), backgroundColor);
    }

    public static boolean applyStandardVisuals(Context context, Notification.Builder builder,
                                               Icon foregroundIcon, int backgroundColor) {
        if (!shouldTrySamsungEnhancement(context)) return false;
        if (foregroundIcon == null) return false;
        try {
            // Keep Notification.smallIcon untouched so the capsule and normal
            // notification retain their white foreground. The expanded Now Bar
            // gets an independent white icon on a semantic-colored background.
            Bundle extras = new Bundle();
            extras.putParcelable("android.ongoingActivityNoti.nowbarIcon", foregroundIcon);
            extras.putInt(
                    "android.sreminder.leftIconBgColor",
                    clampChipBackgroundForWhiteText(backgroundColor));
            builder.addExtras(extras);
            Log.i(TAG, "Using white nowbarIcon on semantic leftIconBgColor");
            return true;
        } catch (Throwable error) {
            Log.w(TAG, "Unable to apply colored expanded Now Bar background" + " kind=" + error.getClass().getSimpleName());
            return false;
        }
    }

    public static boolean addChipColorIfAllowed(Context context, Notification.Builder builder,
                                                int backgroundColor) {
        if (!shouldTrySamsungEnhancement(context)) return false;
        Bundle extras = new Bundle();
        extras.putInt(
                "android.ongoingActivityNoti.chipBgColor",
                clampChipBackgroundForWhiteText(backgroundColor));
        builder.addExtras(extras);
        return true;
    }

    static int clampChipBackgroundForWhiteText(int backgroundColor) {
        int opaque = 0xff000000 | backgroundColor;
        if (relativeLuminance(opaque) <= MAX_CAPSULE_LUMINANCE) return opaque;
        double lr = linearize(((opaque >> 16) & 0xff) / 255.0);
        double lg = linearize(((opaque >> 8) & 0xff) / 255.0);
        double lb = linearize((opaque & 0xff) / 255.0);
        double l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
        double m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
        double s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
        double okL = 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s;
        double okA = 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s;
        double okB = 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s;
        double lo = 0.0;
        double hi = okL;
        for (int step = 0; step < 32; step++) {
            double mid = (lo + hi) * 0.5;
            if (relativeLuminance(oklabToOpaqueArgb(mid, okA, okB)) <= MAX_CAPSULE_LUMINANCE) {
                lo = mid;
            } else {
                hi = mid;
            }
        }
        return oklabToOpaqueArgb(lo, okA, okB);
    }

    private static int oklabToOpaqueArgb(double okL, double okA, double okB) {
        double lRoot = Math.max(0.0, okL + 0.3963377774 * okA + 0.2158037573 * okB);
        double mRoot = Math.max(0.0, okL - 0.1055613458 * okA - 0.0638541728 * okB);
        double sRoot = Math.max(0.0, okL - 0.0894841775 * okA - 1.2914855480 * okB);
        double l = lRoot * lRoot * lRoot;
        double m = mRoot * mRoot * mRoot;
        double s = sRoot * sRoot * sRoot;
        double lr = +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
        double lg = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
        double lb = -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s;
        return 0xff000000
                | (linearToSrgbByte(lr) << 16)
                | (linearToSrgbByte(lg) << 8)
                | linearToSrgbByte(lb);
    }

    private static int linearToSrgbByte(double linearChannel) {
        double clamped = Math.max(0.0, Math.min(1.0, linearChannel));
        double srgb = clamped <= 0.0031308
                ? 12.92 * clamped
                : 1.055 * Math.pow(clamped, 1.0 / 2.4) - 0.055;
        return (int) Math.min(255L, Math.max(0L, Math.round(srgb * 255.0)));
    }

    static double contrastWithWhite(int color) {
        double luminance = relativeLuminance(color);
        return 1.05 / (luminance + 0.05);
    }

    static double relativeLuminance(int color) {
        double r = linearize(((color >> 16) & 0xff) / 255.0);
        double g = linearize(((color >> 8) & 0xff) / 255.0);
        double b = linearize((color & 0xff) / 255.0);
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    }

    private static double linearize(double channel) {
        return channel <= 0.04045 ? channel / 12.92 : Math.pow((channel + 0.055) / 1.055, 2.4);
    }

    public static boolean shouldTryPickupNowBar(Context context) {
        return shouldTryNowBarTemplate(context, "pickup.live");
    }

    public static boolean shouldTryNowBarTemplate(Context context) {
        return shouldTryNowBarTemplate(context, "");
    }

    public static boolean shouldTryNowBarTemplate(Context context, String namespace) {
        if (!shouldTrySamsungEnhancement(context)) return false;
        android.content.SharedPreferences prefs = compatPrefs(context);
        if (prefs.getBoolean(rejectionKey(namespace), false)) return false;
        return !("pickup.live".equals(namespace) || namespace == null || namespace.isEmpty())
                || !prefs.getBoolean(COMPAT_PICKUP_NOW_BAR_REJECTED, false);
    }

    public static Notification pickupNowBarCandidate(Notification enhanced, String capsule,
                                                     String primary, String secondary,
                                                     RemoteViews expanded) {
        return nowBarCandidate(enhanced, capsule, primary, secondary);
    }

    public static Notification nowBarCandidate(Notification enhanced, CharSequence capsule,
                                               CharSequence primary, CharSequence secondary,
                                               RemoteViews expanded) {
        return nowBarCandidate(enhanced, capsule, primary, secondary);
    }

    public static Notification nowBarCandidate(Notification enhanced, CharSequence capsule,
                                               CharSequence nowbarPrimary,
                                               CharSequence nowbarSecondary) {
        Notification candidate = enhanced.clone();
        Bundle extras = candidate.extras;
        String cleanPrimary = stripNowBarEmoji(nowbarPrimary);
        String cleanSecondary = stripNowBarEmoji(nowbarSecondary);
        extras.putInt("android.ongoingActivityNoti.style", 1);
        extras.putCharSequence("android.ongoingActivityNoti.nowbarPrimaryInfo", cleanPrimary);
        extras.putCharSequence("android.ongoingActivityNoti.nowbarSecondaryInfo", cleanSecondary);
        extras.remove("android.ongoingActivityNoti.expandedRemoteView");
        extras.remove("android.ongoingActivityNoti.primaryInfo");
        CharSequence expandedBody = extras.getCharSequence(Notification.EXTRA_BIG_TEXT);
        if (expandedBody == null || expandedBody.length() == 0) {
            expandedBody = extras.getCharSequence(Notification.EXTRA_TEXT);
        }
        if (expandedBody != null && expandedBody.length() > 0) {
            extras.putCharSequence("android.ongoingActivityNoti.secondaryInfo", expandedBody);
        } else {
            extras.remove("android.ongoingActivityNoti.secondaryInfo");
        }
        if (capsule != null && capsule.length() > 0) {
            extras.putCharSequence("android.ongoingActivityNoti.chipExpandedText", capsule);
        } else {
            extras.remove("android.ongoingActivityNoti.chipExpandedText");
        }
        extras.putParcelable("android.ongoingActivityNoti.chipIcon", candidate.getSmallIcon());
        if (candidate.actions != null && candidate.actions.length > 0) {
            extras.putInt("android.ongoingActivityNoti.actionType", 1);
            extras.putInt("android.ongoingActivityNoti.actionPrimarySet",
                    candidate.actions.length - 1);
        }
        return candidate;
    }

    public static Notification tripNowBarCandidate(
            Notification enhanced,
            CharSequence capsule,
            CharSequence primary,
            CharSequence secondary,
            int progressPercent,
            float[] segmentStarts,
            int[] segmentColors,
            int progressColor,
            Icon trackerIcon) {
        Notification candidate = nowBarCandidate(enhanced, capsule, primary, secondary);
        if (segmentStarts == null || segmentColors == null
                || segmentStarts.length == 0
                || segmentStarts.length != segmentColors.length) {
            return candidate;
        }
        Bundle extras = candidate.extras;
        extras.putInt("android.ongoingActivityNoti.progressMax", 100);
        extras.putInt("android.ongoingActivityNoti.progress",
                Math.max(0, Math.min(100, progressPercent)));
        Bundle[] segments = new Bundle[segmentStarts.length];
        for (int index = 0; index < segmentStarts.length; index++) {
            Bundle segment = new Bundle();
            segment.putFloat("android.ongoingActivityNoti.progressSegments.segmentStart",
                    Math.max(0f, Math.min(0.999f, segmentStarts[index])));
            segment.putInt("android.ongoingActivityNoti.progressSegments.segmentColor",
                    segmentColors[index]);
            segments[index] = segment;
        }
        extras.putParcelableArray("android.ongoingActivityNoti.progressSegments", segments);
        extras.putInt("android.ongoingActivityNoti.progressSegments.progressColor", progressColor);
        if (trackerIcon != null) {
            extras.putParcelable("android.ongoingActivityNoti.progressSegments.icon", trackerIcon);
        }
        return candidate;
    }

    static String namespaceOf(NotificationKey key) {
        if (key == null) return "";
        String persisted = key.persistenceKey();
        if (persisted == null) return "";
        int colon = persisted.indexOf(':');
        return colon < 0 ? persisted : persisted.substring(0, colon);
    }

    private static String normalizedNamespace(String namespace) {
        String clean = namespace == null ? "" : namespace.trim();
        return clean.isEmpty() ? "default" : clean;
    }

    private static String rejectionKey(String namespace) {
        return COMPAT_NOW_BAR_REJECTED_PREFIX + normalizedNamespace(namespace);
    }

    private static String confirmedBuildKey(String namespace) {
        return COMPAT_NOW_BAR_CONFIRMED_BUILD_PREFIX + normalizedNamespace(namespace);
    }

    private static String pendingProbeKey(String namespace) {
        return COMPAT_NOW_BAR_PENDING_PROBE_PREFIX + normalizedNamespace(namespace);
    }

    static String osBuildFingerprint() {
        String value = Build.FINGERPRINT;
        return value == null || value.isEmpty()
                ? Build.BRAND + "/" + Build.MODEL + "/" + Build.ID : value;
    }

    static boolean isNowBarConfirmedOnCurrentBuild(Context context, String namespace) {
        if (!shouldTryNowBarTemplate(context, namespace)) return false;
        String confirmed = compatPrefs(context).getString(confirmedBuildKey(namespace), "");
        return osBuildFingerprint().equals(confirmed);
    }

    @SuppressLint("ApplySharedPref")
    static void recordNowBarConfirmed(Context context, String namespace) {
        synchronized (SamsungNowBarCompat.class) {
            compatPrefs(context).edit()
                    .remove(pendingProbeKey(namespace))
                    .putString(confirmedBuildKey(namespace), osBuildFingerprint())
                    .commit();
        }
    }

    @SuppressLint("ApplySharedPref")
    static void recordPendingNowBarProbe(
            Context context,
            NotificationKey key,
            long postedAt,
            long timeoutAfterMs,
            String channelId,
            String dismissalFingerprint,
            String dismissalToken) {
        if (context == null || key == null) return;
        String namespace = namespaceOf(key);
        long timeoutAt = timeoutAfterMs > 0L ? postedAt + timeoutAfterMs : 0L;
        try {
            JSONObject payload = new JSONObject()
                    .put("namespace", normalizedNamespace(namespace))
                    .put("persistenceKey", key.persistenceKey())
                    .put("tag", "")
                    .put("id", key.id)
                    .put("postedAt", postedAt)
                    .put("timeoutAt", timeoutAt)
                    .put("osBuild", osBuildFingerprint())
                    .put("processSession", currentProcessSession)
                    .put("channelId", channelId == null ? "" : channelId)
                    .put("dismissalFingerprint", dismissalFingerprint == null ? "" : dismissalFingerprint)
                    .put("dismissalToken", dismissalToken == null ? "" : dismissalToken);
            synchronized (SamsungNowBarCompat.class) {
                compatPrefs(context).edit()
                        .putString(pendingProbeKey(namespace), payload.toString())
                        .commit();
            }
        } catch (Throwable error) {
            Log.w(TAG, "Unable to persist Now Bar pending probe kind=" + error.getClass().getSimpleName());
        }
    }

    static boolean hasPendingNowBarProbe(Context context, String namespace) {
        return context != null && compatPrefs(context).contains(pendingProbeKey(namespace));
    }

    static PendingNowBarProbe readPendingNowBarProbe(Context context, String namespace) {
        if (context == null) return null;
        String raw = compatPrefs(context).getString(pendingProbeKey(namespace), null);
        return parsePendingNowBarProbe(raw);
    }

    static List<PendingNowBarProbe> listPendingNowBarProbes(Context context) {
        List<PendingNowBarProbe> out = new ArrayList<>();
        if (context == null) return out;
        Map<String, ?> entries = compatPrefs(context).getAll();
        for (Map.Entry<String, ?> entry : entries.entrySet()) {
            if (entry.getKey() == null
                    || !entry.getKey().startsWith(COMPAT_NOW_BAR_PENDING_PROBE_PREFIX)
                    || !(entry.getValue() instanceof String)) {
                continue;
            }
            PendingNowBarProbe parsed = parsePendingNowBarProbe((String) entry.getValue());
            if (parsed != null) out.add(parsed);
        }
        return out;
    }

    private static PendingNowBarProbe parsePendingNowBarProbe(String raw) {
        if (raw == null || raw.isEmpty()) return null;
        try {
            JSONObject obj = new JSONObject(raw);
            return new PendingNowBarProbe(
                    obj.optString("namespace", ""),
                    obj.optString("persistenceKey", ""),
                    obj.optString("tag", ""),
                    obj.optInt("id", 0),
                    obj.optLong("postedAt", 0L),
                    obj.optLong("timeoutAt", 0L),
                    obj.optString("osBuild", ""),
                    obj.optString("processSession", ""),
                    obj.optString("channelId", ""),
                    obj.optString("dismissalFingerprint", ""),
                    obj.optString("dismissalToken", ""));
        } catch (Throwable invalid) {
            return null;
        }
    }

    @SuppressLint("ApplySharedPref")
    static void clearPendingNowBarProbe(Context context, String namespace) {
        if (context == null) return;
        synchronized (SamsungNowBarCompat.class) {
            compatPrefs(context).edit().remove(pendingProbeKey(namespace)).commit();
        }
    }

    @SuppressLint("ApplySharedPref")
    static void clearPendingNowBarProbeIfMatches(NotificationKey key) {
        Context app = cachedAppContext;
        if (app == null || key == null) return;
        String namespace = namespaceOf(key);
        synchronized (SamsungNowBarCompat.class) {
            PendingNowBarProbe existing = readPendingNowBarProbe(app, namespace);
            if (existing != null && existing.id == key.id) {
                compatPrefs(app).edit().remove(pendingProbeKey(namespace)).commit();
            }
        }
    }

    static void recordPickupNowBarRejection(Context context) {
        recordNowBarRejection(context, "pickup.live");
    }

    @SuppressLint("ApplySharedPref")
    static void recordNowBarRejection(Context context, String namespace) {
        synchronized (SamsungNowBarCompat.class) {
            android.content.SharedPreferences.Editor editor = compatPrefs(context).edit()
                    .putBoolean(rejectionKey(namespace), true)
                    .remove(pendingProbeKey(namespace))
                    .remove(confirmedBuildKey(namespace));
            if ("pickup.live".equals(namespace) || namespace == null || namespace.isEmpty()) {
                editor.putBoolean(COMPAT_PICKUP_NOW_BAR_REJECTED, true);
            }
            editor.commit();
        }
    }

    static boolean shouldTrySamsungEnhancement(Context context) {
        return shouldProbe(context) && !useGenericFallback(context);
    }

    static boolean shouldProbe(Context context) {
        return isSamsung(context) && Build.VERSION.SDK_INT >= 36;
    }

    static boolean shouldProbeDelivery(Context context) {
        if (!shouldProbe(context) || useGenericFallback(context)) return false;
        return !compatPrefs(context).getBoolean(COMPAT_PROBE_PASSED, false);
    }

    static String fingerprint(Context context) {
        return osBuildFingerprint() + "/app@" + packageLastUpdateTime(context)
                + "/compat@" + COMPAT_SCHEMA;
    }

    private static long packageLastUpdateTime(Context context) {
        if (context == null) return 0L;
        String pkg = context.getPackageName();
        long known = cachedUpdateTime;
        if (known >= 0L && pkg != null && pkg.equals(cachedUpdatePackage)) {
            return known;
        }
        try {
            long resolved = context.getPackageManager()
                    .getPackageInfo(pkg, 0)
                    .lastUpdateTime;
            cachedUpdatePackage = pkg;
            cachedUpdateTime = resolved;
            return resolved;
        } catch (Throwable error) {
            Log.w(TAG, "Unable to read APK update time for compatibility probe" + " kind=" + error.getClass().getSimpleName());
            return 0L;
        }
    }

    static void resetCacheForTest() {
        cachedAppContext = null;
        cachedUpdatePackage = null;
        cachedUpdateTime = -1L;
    }

    private static android.content.SharedPreferences compatPrefs(Context context) {
        Context app = context.getApplicationContext();
        if (app == null) app = context;
        cachedAppContext = app;
        // Pipi and Lite keep separate files, named after the running app (see NotificationHost).
        android.content.SharedPreferences prefs = app.getSharedPreferences(
                NotificationHost.isDeliveries(app)
                        ? "deliveries_systemui_compat" : "pipi_systemui_compat",
                Context.MODE_PRIVATE);
        String current = fingerprint(context);
        synchronized (SamsungNowBarCompat.class) {
            String previous = prefs.getString(COMPAT_FINGERPRINT, "");
            if (!current.equals(previous)) {
                prefs.edit().clear().putString(COMPAT_FINGERPRINT, current).apply();
                Log.i(TAG, "APK or firmware changed; Samsung enhancement probe reset: "
                        + current);
            }
        }
        return prefs;
    }

    static boolean useGenericFallback(Context context) {
        return SYSTEM_UI_ERROR_FALLBACK_ENABLED
                && shouldProbe(context)
                && compatPrefs(context).getBoolean(COMPAT_FALLBACK, false);
    }

    static int recordProbe(Context context, boolean survived) {
        if (!SYSTEM_UI_ERROR_FALLBACK_ENABLED) return 0;
        synchronized (SamsungNowBarCompat.class) {
            android.content.SharedPreferences prefs = compatPrefs(context);
            if (survived) {
                if (!prefs.getBoolean(COMPAT_FALLBACK, false)) {
                    prefs.edit()
                            .putInt(COMPAT_FAILURES, 0)
                            .putBoolean(COMPAT_PROBE_PASSED, true)
                            .apply();
                }
                return 0;
            }
            int failures = prefs.getInt(COMPAT_FAILURES, 0) + 1;
            android.content.SharedPreferences.Editor editor =
                    prefs.edit()
                            .putInt(COMPAT_FAILURES, failures)
                            .putBoolean(COMPAT_PROBE_PASSED, false);
            if (failures >= 2) editor.putBoolean(COMPAT_FALLBACK, true);
            editor.apply();
            return failures;
        }
    }

    private static boolean isSamsung(Context context) {
        return context != null && "samsung".equalsIgnoreCase(Build.MANUFACTURER);
    }
}

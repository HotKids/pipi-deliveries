package me.pipi.deliveries.model;

import org.json.JSONObject;

import java.time.Instant;
import java.time.format.DateTimeFormatter;
import java.time.format.ResolverStyle;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;

/** Provider timestamps without an offset belong to China, independently of device timezone. */
public final class ExpressTimeCodec {
    private static final int LIST_TIME_CACHE_LIMIT = 256;
    private static final Object LIST_TIME_CACHE_LOCK = new Object();
    private static final LinkedHashMap<String, String> LIST_TIME_CACHE =
            new LinkedHashMap<String, String>(64, 0.75f, true) {
                @Override
                protected boolean removeEldestEntry(Map.Entry<String, String> eldest) {
                    return size() > LIST_TIME_CACHE_LIMIT;
                }
            };
    private static final DateTimeFormatter LIST_FORMAT = formatter("uuuu-MM-dd HH:mm");

    private ExpressTimeCodec() {}

    public static String formatListTime(String raw) {
        if (raw == null || raw.isEmpty()) {
            return "";
        }
        synchronized (LIST_TIME_CACHE_LOCK) {
            String cached = LIST_TIME_CACHE.get(raw);
            if (cached != null) {
                return cached;
            }
        }
        long epoch = parse(raw);
        String formatted = epoch <= 0L
                ? raw
                : LIST_FORMAT.format(Instant.ofEpochMilli(epoch).atZone(ExpressProviderTime.CHINA));
        synchronized (LIST_TIME_CACHE_LOCK) {
            LIST_TIME_CACHE.put(raw, formatted);
        }
        return formatted;
    }

    private static DateTimeFormatter formatter(String pattern) {
        return DateTimeFormatter.ofPattern(pattern, Locale.ROOT)
                .withResolverStyle(ResolverStyle.STRICT);
    }

    public static long parseEpochOrText(Object raw) {
        if (raw == null || raw == JSONObject.NULL) {
            return 0L;
        }
        if (raw instanceof Number) {
            return normalizeEpoch(((Number) raw).longValue());
        }
        String value = String.valueOf(raw).trim();
        if (value.isEmpty()) {
            return 0L;
        }
        if (!looksLikeLong(value)) {
            return parse(value);
        }
        try {
            return normalizeEpoch(Long.parseLong(value));
        } catch (NumberFormatException ignored) {
            return parse(value);
        }
    }

    static boolean looksLikeLong(String value) {
        int length = value.length();
        int index = 0;
        char first = value.charAt(0);
        if (first == '-' || first == '+') {
            if (length == 1) return false;
            index = 1;
        }
        for (; index < length; index++) {
            if (Character.digit(value.charAt(index), 10) < 0) return false;
        }
        return true;
    }

    static long normalizeEpoch(long value) {
        if (value <= 0L) return 0L;
        return value < 100_000_000_000L ? value * 1000L : value;
    }

    /** Parses serialized provider timeline text without accepting an epoch-looking String. */
    public static long parseTrackTime(String raw) {
        return Math.max(0L, parse(raw));
    }

    public static long parse(String raw) {
        return ExpressProviderTime.parse(raw);
    }
}

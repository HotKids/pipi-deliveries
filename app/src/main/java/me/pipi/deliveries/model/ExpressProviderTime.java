package me.pipi.deliveries.model;

import java.time.DateTimeException;
import java.time.Instant;
import java.time.ZoneId;
import java.time.format.DateTimeFormatter;
import java.time.format.DateTimeFormatterBuilder;
import java.time.format.ResolverStyle;
import java.time.format.SignStyle;
import java.time.temporal.ChronoField;
import java.util.Locale;

/** A provider clock without an offset is Shanghai wall time, never the device's local time. */
final class ExpressProviderTime {
    static final ZoneId CHINA = ZoneId.of("Asia/Shanghai");
    private static final DateTimeFormatter CLOCK = new DateTimeFormatterBuilder()
            .appendValue(ChronoField.YEAR, 4).appendLiteral('-')
            .appendValue(ChronoField.MONTH_OF_YEAR, 1, 2, SignStyle.NOT_NEGATIVE).appendLiteral('-')
            .appendValue(ChronoField.DAY_OF_MONTH, 1, 2, SignStyle.NOT_NEGATIVE).appendLiteral('T')
            .appendValue(ChronoField.HOUR_OF_DAY, 1, 2, SignStyle.NOT_NEGATIVE).appendPattern(":mm")
            .optionalStart().appendPattern(":ss")
            .optionalStart().appendFraction(ChronoField.NANO_OF_SECOND, 1, 6, true).optionalEnd()
            .optionalEnd()
            .parseCaseInsensitive().appendPattern("[XXX]")
            .toFormatter(Locale.ROOT).withResolverStyle(ResolverStyle.STRICT).withZone(CHINA);

    private ExpressProviderTime() {}

    static long parse(String raw) {
        if (raw == null) return 0L;
        String text = raw.trim().replace(' ', 'T');
        if (text.length() < 13) return 0L;
        try {
            return Instant.from(CLOCK.parse(text)).toEpochMilli();
        } catch (DateTimeException invalid) {
            return 0L;
        }
    }
}

package me.pipi.deliveries.model;

import static org.junit.Assert.assertEquals;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

import me.pipi.deliveries.data.ExpressStructuredNodeStatus;

import java.time.Instant;
import java.util.TimeZone;

public final class ExpressTimeCodecTest {
    @Test
    public void providerClockRemainsInChinaAcrossDeviceTimezones() {
        TimeZone previous = TimeZone.getDefault();
        try {
            long expected = Instant.parse("2026-09-10T02:15:30Z").toEpochMilli();
            long expectedMinute = Instant.parse("2026-09-10T02:15:00Z").toEpochMilli();
            for (String zone : new String[]{"UTC", "America/Los_Angeles", "Asia/Tokyo"}) {
                TimeZone.setDefault(TimeZone.getTimeZone(zone));
                assertEquals(expected, ExpressTimeline.parseTime("2026-09-10 10:15:30"));
                assertEquals(expectedMinute, ExpressTimeCodec.parse("2026-09-10 10:15"));
                assertEquals(expected, ExpressTimeCodec.parse("2026-09-10T10:15:30"));
                assertEquals(expectedMinute, ExpressTimeCodec.parse("2026-09-10T10:15"));
                assertEquals(expected, ExpressTimeCodec.parse("2026-09-10T10:15:30+08:00"));
                assertEquals(expected, ExpressTimeCodec.parse("2026-09-10T02:15:30Z"));
                assertEquals(expected + 125L,
                        ExpressTimeCodec.parse("2026-09-10T10:15:30.125+08:00"));
                assertEquals("2026-09-10 10:15",
                        ExpressTimeCodec.formatListTime("2026-09-10 10:15:30"));
            }
        } finally {
            TimeZone.setDefault(previous);
        }
    }

    @Test
    public void parseEpochOrTextNormalizesSecondsMillisecondsAndText() {
        long expected = Instant.parse("2026-09-10T02:15:30Z").toEpochMilli();
        assertEquals(expected, ExpressTimeCodec.parseEpochOrText(expected / 1000L));
        assertEquals(expected, ExpressTimeCodec.parseEpochOrText(Long.toString(expected / 1000L)));
        assertEquals(expected, ExpressTimeCodec.parseEpochOrText(Long.toString(expected)));
        assertEquals(expected, ExpressTimeCodec.parseEpochOrText("2026-09-10 10:15:30"));
        assertEquals(0L, ExpressTimeCodec.parseEpochOrText(0L));
        assertEquals(0L, ExpressTimeCodec.parseEpochOrText("-5"));
        assertEquals(0L, ExpressTimeCodec.parseEpochOrText(null));
    }

    @Test
    public void malformedDatesAndTrailingTextCannotSupplyEventEvidence() {
        assertEquals(0L, ExpressTimeCodec.parse("2026-02-30 10:15:30"));
        assertEquals(0L, ExpressTimeCodec.parse("2026-09-10 10:15:30 ignored"));
        assertEquals(0L, ExpressTimeCodec.parse("2026-09-10T10:15:30+08:00 ignored"));
        assertEquals(0L, ExpressTimeCodec.parse(null));
    }

    @Test
    public void providerFractionsUseDecimalSecondsAndNeverRoundToTheNextSecond() {
        long instant = 1_798_218_300_000L;
        assertEquals(instant + 100L, ExpressTimeCodec.parseTrackTime("2026-12-25T17:05:00.1Z"));
        assertEquals(instant + 120L, ExpressTimeCodec.parseTrackTime("2026-12-26 01:05:00.12"));
        assertEquals(instant + 999L, ExpressTimeCodec.parseTrackTime("2026-12-26T01:05:00.999999"));
        assertEquals(instant, ExpressTimeCodec.parseTrackTime("2026-12-25 17:05+00:00"));
        assertEquals(instant, ExpressTimeCodec.parseTrackTime("2026-12-26 1:05"));
        assertEquals(0L, ExpressTimeCodec.parseTrackTime("2026-001-011T002:11"));
        assertEquals(0L, ExpressTimeCodec.parseTrackTime("2026-02-30 17:05:00.123Z"));
        assertEquals(0L, ExpressTimeCodec.parseTrackTime("2026-12-25 17:05:00.1234567Z"));
        assertEquals(0L, ExpressTimeCodec.parseTrackTime("2026-12-25T17:05:00+24:00"));
        assertEquals(0L, ExpressTimeCodec.parseTrackTime("1798218300000"));
    }

    @Test
    public void onlyTaggedProviderEventsSupplyCrossMidnightCompletion() throws Exception {
        for (String clock : new String[]{"2026-12-25 17:05:00Z", "2026-12-25T17:05:00.1Z",
                "2026-12-26T01:05:00.123", "2026-12-25 18:05:00.123456+01:00"}) {
            JSONObject node = new JSONObject().put("time", clock).put("statusCode", "304");
            JSONArray tracks = new JSONArray().put(node);
            assertEquals(StatusSemantic.UNKNOWN, ExpressStructuredNodeStatus.latest(
                    "k100_h5", "kuaidi100", tracks.toString()).semantic);
            node.put(ExpressStructuredNodeStatus.STATUS_SOURCE, "kuaidi100");
            ExpressStructuredNodeStatus.Evidence event = ExpressStructuredNodeStatus.latest(
                    "k100_h5", "kuaidi100", tracks.toString());
            assertEquals(clock, StatusSemantic.COMPLETED, event.semantic);
            long millis = clock.contains(".123") ? 123L : clock.contains(".1Z") ? 100L : 0L;
            assertEquals(clock, 1_798_218_300_000L + millis, event.eventTime);
            assertEquals("2026-12-26 01:05", ExpressTimeCodec.formatListTime(clock));
        }
    }
}

package me.pipi.deliveries.data;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertTrue;

import me.pipi.deliveries.model.ExpressItem;
import me.pipi.deliveries.model.ExpressQueryResult;
import me.pipi.deliveries.model.StatusSemantic;

import org.junit.Test;

public final class ExpressVisibilityPolicyTest {
    private static final long NOW = 1_800_000_000_000L;

    @Test public void proseOnlySigningWithoutListTimeCannotStartRetention() {
        long old = NOW - 22 * 86_400_000L;
        ExpressItem value = new ExpressItem(1L, "", "TEST123", "ZTO", "Test",
                StatusSemantic.COMPLETED, "已签收", "已签收", "", "[]", "",
                "INTERFACE5", "", old, old, "INTERFACE5", "").withStatusStructured(false);
        assertEquals(0L, ExpressLifecycleTimes.signedAt(value, null, NOW));
        assertFalse(ExpressVisibilityPolicy.isExpired(value, NOW));
        assertFalse(ExpressVisibilityPolicy.shouldDelete(value, NOW));
    }

    @Test
    public void displayedTimeOwnsBothBoundariesDespiteNewerStoredOrStatusTime() {
        long displayedAt = NOW - ExpressVisibilityPolicy.SIGNED_VISIBLE_MS + 37_000L;
        long hiddenAt = displayedAt + ExpressVisibilityPolicy.SIGNED_VISIBLE_MS;
        ExpressItem value = displayedItem(displayedAt, NOW).withSignedRetainedAt(NOW);
        assertEquals(displayedAt, ExpressLifecycleTimes.signedAt(value, null, NOW));
        assertFalse(ExpressVisibilityPolicy.isExpired(value, hiddenAt - 1L));
        assertTrue(ExpressVisibilityPolicy.isExpired(value, hiddenAt));
        assertFalse(ExpressVisibilityPolicy.shouldDelete(value,
                displayedAt + ExpressVisibilityPolicy.SIGNED_DELETE_MS - 1L));
        assertTrue(ExpressVisibilityPolicy.shouldDelete(value,
                displayedAt + ExpressVisibilityPolicy.SIGNED_DELETE_MS));
        assertEquals(NOW, ExpressLifecycleTimes.signedEvidenceAt(value, null, NOW));
    }

    @Test
    public void displayedTimeAlsoTakesPrecedenceOverAnOlderStoredAnchor() {
        ExpressItem value = displayedItem(NOW, NOW)
                .withSignedRetainedAt(NOW - ExpressVisibilityPolicy.SIGNED_DELETE_MS);
        assertEquals(NOW, ExpressLifecycleTimes.signedAt(value, null, NOW));
        assertFalse(ExpressVisibilityPolicy.isExpired(value, NOW));
        assertFalse(ExpressVisibilityPolicy.shouldDelete(value, NOW));
    }

    @Test
    public void newDiscoveryUsesDisplayedTimeInsteadOfNewerStructuredCompletion() {
        long displayedAt = NOW - ExpressVisibilityPolicy.SIGNED_DELETE_MS;
        ExpressQueryResult value = new ExpressQueryResult("TEST123", "ZTO", "Test",
                StatusSemantic.COMPLETED, NOW, time(displayedAt), "Signed", "[]", "", "",
                "interface5", "", "", "CaiNiao");
        assertFalse(ExpressVisibilityPolicy.isExpiredResult(value, NOW - 1L));
        assertTrue(ExpressVisibilityPolicy.isExpiredResult(value, NOW));
    }

    @Test
    public void invalidDisplayedTimePreservesTheExistingFallback() {
        long first = NOW - ExpressVisibilityPolicy.SIGNED_VISIBLE_MS;
        for (String displayed : new String[]{"", "not-a-date", time(NOW + 86400000L)}) {
            ExpressItem value = new ExpressItem(1L, "", "TEST123", "ZTO", "Test",
                    StatusSemantic.COMPLETED, "Signed", "Signed", displayed, "[]", "",
                    "INTERFACE5", "", NOW, NOW, "INTERFACE5", "")
                    .withSignedRetainedAt(first);
            assertEquals(first, ExpressLifecycleTimes.signedAt(value, null, NOW));
            assertTrue(ExpressVisibilityPolicy.isExpired(value, NOW));
        }
    }

    @Test
    public void signedShipmentExpiresAtFourteenDayBoundary() {
        assertEquals(14L * 24L * 60L * 60L * 1000L, ExpressVisibilityPolicy.SIGNED_VISIBLE_MS);
        assertFalse(ExpressVisibilityPolicy.isExpired(
                item(StatusSemantic.COMPLETED,
                        NOW - ExpressVisibilityPolicy.SIGNED_VISIBLE_MS + 1L), NOW));
        assertTrue(ExpressVisibilityPolicy.isExpired(
                item(StatusSemantic.COMPLETED,
                        NOW - ExpressVisibilityPolicy.SIGNED_VISIBLE_MS), NOW));
    }

    @Test
    public void firstDiscoveryUsesDeletionDeadlineWithoutRestartingSignedAge() {
        long signedAt = NOW - ExpressVisibilityPolicy.SIGNED_VISIBLE_MS;
        ExpressQueryResult result = new ExpressQueryResult("TEST123", "ZTO", "Test",
                StatusSemantic.COMPLETED, signedAt, "", "Signed", "[]", "", "",
                "interface5", "", "", "CaiNiao")
                .withManualStatusEvidence("Signed", true);
        assertFalse(ExpressVisibilityPolicy.isExpiredResult(result, NOW));
        assertFalse(ExpressVisibilityPolicy.isExpiredResult(result,
                signedAt + ExpressVisibilityPolicy.SIGNED_DELETE_MS - 1L));
        assertTrue(ExpressVisibilityPolicy.isExpiredResult(result,
                signedAt + ExpressVisibilityPolicy.SIGNED_DELETE_MS));
    }

    @Test
    public void missingDisplayedTimeKeepsBothBoundariesOnStoredAnchor() {
        long first = NOW - ExpressVisibilityPolicy.SIGNED_VISIBLE_MS;
        ExpressItem changed = item(StatusSemantic.TRANSIT, NOW).withSignedRetainedAt(first);
        assertTrue(ExpressVisibilityPolicy.isExpired(changed, NOW));
        assertFalse(ExpressVisibilityPolicy.shouldDelete(changed,
                first + ExpressVisibilityPolicy.SIGNED_DELETE_MS - 1));
        assertTrue(ExpressVisibilityPolicy.shouldDelete(changed,
                first + ExpressVisibilityPolicy.SIGNED_DELETE_MS));
        assertEquals(first, ExpressLifecycleTimes.signedAt(changed, null, NOW));
    }

    @Test
    public void activeRowsFollowTheShownEventWithoutStartingDeletionOrSigning() {
        long boundary = NOW - ExpressVisibilityPolicy.SIGNED_VISIBLE_MS;
        for (StatusSemantic stage : StatusSemantic.values()) {
            if (stage == StatusSemantic.COMPLETED || stage == StatusSemantic.CANCELLED) continue;
            ExpressItem stale = item(stage, NOW).withHeadline("Event", time(boundary));
            assertFalse(ExpressVisibilityPolicy.isExpired(stale, NOW - 1L));
            assertTrue(stage.name(), ExpressVisibilityPolicy.isExpired(stale, NOW));
            assertFalse(ExpressVisibilityPolicy.isHiddenSigned(stale, NOW));
            assertFalse(ExpressVisibilityPolicy.shouldDelete(stale, NOW + 30 * 86_400_000L));
            assertFalse(ExpressVisibilityPolicy.isExpired(stale.withHeadline("New event", time(NOW)), NOW));
            assertFalse(ExpressVisibilityPolicy.isExpired(item(stage, boundary).withHeadline("New", time(NOW)), NOW));
            assertTrue(ExpressVisibilityPolicy.isExpired(item(stage, boundary), NOW));
            assertTrue(ExpressVisibilityPolicy.isExpired(item(stage, boundary).withHeadline("Bad", "invalid"), NOW));
            assertFalse(ExpressVisibilityPolicy.isExpired(item(stage, 0L), NOW));
            assertFalse(ExpressVisibilityPolicy.isExpired(item(stage, NOW + 1L), NOW));
        }
    }

    @Test
    public void uncertainSignedTimeCannotStartRetention() {
        assertFalse(ExpressVisibilityPolicy.isExpired(
                item(StatusSemantic.COMPLETED, 0L), NOW));
        assertFalse(ExpressVisibilityPolicy.isExpired(
                item(StatusSemantic.COMPLETED, NOW + 1L), NOW));
    }

    @Test
    public void structuredSignatureOwnsRetentionDespiteNewerTracks() {
        long oldStatusTime = NOW - ExpressVisibilityPolicy.SIGNED_VISIBLE_MS;
        String tracks = "[{\"time\":\"2027-01-14 00:00:00\","
                + "\"context\":\"包裹已签收\"}]";
        ExpressItem item = new ExpressItem(1L, "", "TEST123", "ZTO", "中通快递",
                StatusSemantic.COMPLETED, "已签收", "", "", tracks, "", "INTERFACE5", "",
                oldStatusTime, oldStatusTime, "INTERFACE5", "")
                .withStatusStructured(true);

        assertTrue(ExpressVisibilityPolicy.isExpired(item, NOW));
    }

    @Test
    public void validDisplayedTimeControlsRetentionWithoutChangingStatusEvidence() {
        long old = NOW - ExpressVisibilityPolicy.SIGNED_VISIBLE_MS;
        ExpressItem value = new ExpressItem(1L, "", "TEST123", "ZTO", "Test",
                StatusSemantic.COMPLETED, "已签收", "售后提醒", "2027-01-14 00:00:00",
                "[]", "", "INTERFACE5", "", old, old, "INTERFACE5", "")
                .withStatusStructured(true);
        assertEquals(ExpressSourcePolicy.parseEventTime(value.latestTime),
                ExpressLifecycleTimes.signedAt(value, null, NOW));
        assertEquals(old, ExpressLifecycleTimes.signedEvidenceAt(value, null, NOW));
        assertFalse(ExpressVisibilityPolicy.isExpired(value, NOW));
    }

    @Test
    public void missingProviderTimeRequiresPersistedLocalConfirmation() {
        long storedAt = NOW - ExpressVisibilityPolicy.SIGNED_VISIBLE_MS;
        ExpressItem item = new ExpressItem(1L, "", "TEST123", "ZTO", "中通快递",
                StatusSemantic.COMPLETED, "已签收", "", "", "[]", "", "INTERFACE5", "",
                0L, storedAt, "INTERFACE5", "");
        assertFalse(ExpressVisibilityPolicy.isExpired(item, NOW));
        assertTrue(ExpressVisibilityPolicy.isExpired(item.withSignedRetainedAt(storedAt), NOW));
    }

    @Test
    public void cancelledShipmentExpiresAtFourHourBoundary() {
        assertFalse(ExpressVisibilityPolicy.isExpired(
                item(StatusSemantic.CANCELLED,
                        NOW - ExpressVisibilityPolicy.CANCELLED_VISIBLE_MS + 1L), NOW));
        assertTrue(ExpressVisibilityPolicy.isExpired(
                item(StatusSemantic.CANCELLED,
                        NOW - ExpressVisibilityPolicy.CANCELLED_VISIBLE_MS), NOW));
    }

    /**
     * 审计 L14（用户 2026-09-25 默认 #4）：取消件的 4 小时从列表显示的时间起算，与签收留存同口径；没有可用的显示时间
     * 才用结构化状态时间；每次观测都会变的 updatedAt 不再起算。
     */
    @Test
    public void cancelledWindowStartsAtTheShownTime() {
        long shownAt = NOW - ExpressVisibilityPolicy.CANCELLED_VISIBLE_MS;
        ExpressItem shownEarlier = new ExpressItem(1L, "", "TEST123", "ZTO", "中通快递",
                StatusSemantic.CANCELLED, "已取消", "已取消", time(shownAt), "[]", "",
                "INTERFACE5", "", NOW - 60_000L, NOW, "INTERFACE5", "");
        assertTrue("the shown time owns the window", ExpressVisibilityPolicy.isExpired(shownEarlier, NOW));
        assertFalse(ExpressVisibilityPolicy.isExpired(shownEarlier, NOW - 1L));

        ExpressItem noTimes = new ExpressItem(1L, "", "TEST123", "ZTO", "中通快递",
                StatusSemantic.CANCELLED, "已取消", "", "", "[]", "", "INTERFACE5", "",
                0L, NOW - ExpressVisibilityPolicy.CANCELLED_VISIBLE_MS, "INTERFACE5", "");
        assertFalse("the observation time never starts it", ExpressVisibilityPolicy.isExpired(noTimes, NOW));

        ExpressQueryResult discovered = new ExpressQueryResult("TEST123", "ZTO", "中通快递",
                StatusSemantic.CANCELLED, NOW - 60_000L, time(shownAt), "已取消", "[]", "", "",
                "interface5", "", "", "CaiNiao");
        assertTrue(ExpressVisibilityPolicy.isExpiredResult(discovered, NOW));
    }

    @Test
    public void accountOrderDoesNotStartCarrierRetentionFromItsOrderState() {
        ExpressItem old = accountOrder(StatusSemantic.COMPLETED, NOW - ExpressVisibilityPolicy.SIGNED_VISIBLE_MS);
        assertTrue(ExpressVisibilityPolicy.isExpired(old, NOW));
        assertFalse(ExpressVisibilityPolicy.isHiddenSigned(old, NOW));
        assertFalse(ExpressVisibilityPolicy.shouldDelete(old, NOW + ExpressVisibilityPolicy.SIGNED_DELETE_MS));
        assertFalse(ExpressVisibilityPolicy.isExpired(
                accountOrder(StatusSemantic.CANCELLED,
                        NOW - ExpressVisibilityPolicy.CANCELLED_VISIBLE_MS), NOW));
    }

    @Test
    public void associationIdentityHashUsesSha256AndNormalizesCase() {
        String lowerCase = ExpressRepository.waybillHash("abc");
        String upperCase = ExpressRepository.waybillHash("ABC");
        String differentWaybill = ExpressRepository.waybillHash("ABD");

        assertEquals(
                "b5d4045c3f466fa91fe2cc6abe79232a1a57cdf104f7a26e716e0a1e2789df78",
                lowerCase);
        assertEquals(lowerCase, upperCase);
        assertEquals(lowerCase, ExpressRepository.waybillHash(" abc "));
        assertNotEquals(lowerCase, differentWaybill);
        assertTrue(lowerCase.matches("[0-9a-f]{64}"));
    }

    @Test
    public void retentionPruneRunsHourlyAndRetriesAfterClockRollback() {
        long interval = ExpressRepository.RETENTION_PRUNE_INTERVAL_MS;
        assertTrue(ExpressRepository.isRetentionPruneDue(0L, NOW));
        assertFalse(ExpressRepository.isRetentionPruneDue(NOW - interval + 1L, NOW));
        assertTrue(ExpressRepository.isRetentionPruneDue(NOW - interval, NOW));
        assertTrue(ExpressRepository.isRetentionPruneDue(NOW + 1L, NOW));
    }

    @Test
    public void pendingQueriesRetryEveryThirtyMinutesAndHandleClockRollback() {
        long interval = ExpressRepository.PENDING_QUERY_RETRY_INTERVAL_MS;
        assertTrue(ExpressRepository.isPendingQueryDue(0L, NOW));
        assertFalse(ExpressRepository.isPendingQueryDue(NOW - interval + 1L, NOW));
        assertTrue(ExpressRepository.isPendingQueryDue(NOW - interval, NOW));
        assertTrue(ExpressRepository.isPendingQueryDue(NOW + 1L, NOW));
    }

    @Test
    public void pendingQueriesExpireAtTwentyFourHourBoundary() {
        long ttl = ExpressRepository.PENDING_QUERY_TTL_MS;
        assertEquals(24L * 60L * 60L * 1000L, ttl);
        assertFalse(ExpressRepository.isPendingQueryExpired(NOW - ttl + 1L, NOW));
        assertTrue(ExpressRepository.isPendingQueryExpired(NOW - ttl, NOW));
        assertTrue(ExpressRepository.isPendingQueryExpired(0L, NOW));
    }

    @Test
    public void pendingQueryClockRollbackRestartsTtlAndRetryClock() {
        assertFalse(ExpressRepository.isPendingQueryExpired(NOW + 1L, NOW));
        assertEquals(NOW,
                ExpressRepository.pendingCreatedAtAfterClockRollback(NOW + 1L, NOW));
        assertFalse(ExpressRepository.isPendingQueryExpired(NOW, NOW));
        assertTrue(ExpressRepository.isPendingQueryDue(0L, NOW));
    }

    private static ExpressItem item(StatusSemantic semantic, long eventTime) {
        return item(semantic, eventTime, "INTERFACE5");
    }

    private static ExpressItem displayedItem(long displayedAt, long statusAt) {
        return new ExpressItem(1L, "", "TEST123", "ZTO", "Test",
                StatusSemantic.COMPLETED, "Signed", "Signed", time(displayedAt), "[]", "",
                "INTERFACE5", "", statusAt, statusAt, "INTERFACE5", "")
                .withStatusStructured(true);
    }

    private static String time(long at) {
        return java.time.format.DateTimeFormatter.ofPattern("uuuu-MM-dd HH:mm:ss")
                .format(java.time.Instant.ofEpochMilli(at).atZone(java.time.ZoneId.of("Asia/Shanghai")));
    }

    private static ExpressItem item(
            StatusSemantic semantic, long eventTime, String source) {
        return new ExpressItem(1L, "", "TEST123", "ZTO", "中通快递",
                semantic, semantic.label, "", "", "[]", "", source, "",
                eventTime, eventTime, source, "")
                .withStatusStructured(semantic != StatusSemantic.UNKNOWN);
    }

    private static ExpressItem accountOrder(
            StatusSemantic sourceSemantic, long eventTime) {
        return new ExpressItem(
                1L, "", "JDORDER000001", "JD", "京东购物",
                StatusSemantic.ORDERED, StatusSemantic.ORDERED.label, "订单已创建", "",
                "[]", "", "I5-JD", "", eventTime, eventTime, "I5-JD", "", "", "",
                true, "", "", "", "JingDong", false, "", 0L, sourceSemantic);
    }
}

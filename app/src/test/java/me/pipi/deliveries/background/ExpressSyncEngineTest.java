package me.pipi.deliveries.background;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Arrays;

import me.pipi.deliveries.model.ExpressItem;
import me.pipi.deliveries.model.ExpressQueryResult;
import me.pipi.deliveries.model.StatusSemantic;

import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;
import org.robolectric.annotation.SQLiteMode;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 31, manifest = Config.NONE, application = android.app.Application.class)
@SQLiteMode(SQLiteMode.Mode.NATIVE)
public final class ExpressSyncEngineTest {
    /** PF5: the pull's account-phase answer is given at most once and cannot fail the round. */
    @Test public void accountPhaseAnswerRunsOnceAndSwallowsItsFailure() throws Exception {
        java.util.concurrent.atomic.AtomicInteger calls = new java.util.concurrent.atomic.AtomicInteger();
        Runnable answer = ExpressSyncEngine.answerOnce(() -> {
            calls.incrementAndGet();
            throw new IllegalStateException("synthetic");
        });
        answer.run();
        answer.run();
        assertEquals(1, calls.get());
        ExpressSyncEngine.answerOnce(null).run();
        // The answer is deferred to the first per-parcel trajectory request, never given right after publication.
        Path path = Path.of("app/src/main/java/me/pipi/deliveries/background/ExpressSyncEngine.java");
        if (!Files.isRegularFile(path)) path = Path.of("src/main/java/me/pipi/deliveries/background/ExpressSyncEngine.java");
        String source = Files.readString(path, StandardCharsets.UTF_8);
        int published = source.indexOf("repository.publishAccountPhase();");
        assertTrue(published > 0);
        assertFalse(source.substring(published, source.indexOf("ExpressRefreshQueue requests", published))
                .contains("answerAccountPhase.run()"));
        assertEquals(3, source.split("answerAccountPhase\\.run\\(\\)", -1).length - 1);
    }

    @Test public void explicitHomePullKeepsTrustedCompletionFrozenButQueriesUndatedCompletion() {
        me.pipi.deliveries.data.ExpressRepository repository =
                me.pipi.deliveries.data.ExpressRepository.get(RuntimeEnvironment.getApplication());
        long now = System.currentTimeMillis();
        for (long signedAt : new long[]{now - 60_000L, 0L}) {
            String waybill = "HOMESIGNED" + signedAt;
            ExpressQueryResult result = new ExpressQueryResult(waybill, "SF", "SF",
                    StatusSemantic.COMPLETED, signedAt, "2026-09-01 10:00:00", "Carrier update",
                    "[{\"time\":\"2026-09-01 10:00:00\",\"context\":\"Carrier update\"}]",
                    "", "", "k100_h5", "", "", "").withManualStatusEvidence("Delivered", true);
            ExpressItem owner = repository.saveManualQueryBatch(null, null,
                    java.util.List.of(new me.pipi.deliveries.model.ManualQuerySuccess(
                            "k100_h5", result, now, true)), "", "interface5");
            assertNotNull(owner);
            me.pipi.deliveries.data.ExpressRepository.ManualTimelinePollClaim claim =
                    ExpressSyncEngine.claimListManualTimelinePoll(repository, owner, now, true);
            if (signedAt > 0L) assertNull(claim);
            else assertNotNull(claim);
            repository.releaseManualTimelinePoll(claim);
        }
    }
    /** Owner 2026-11-10 (item 1): a Home pull obeys the 10-minute Picker cooldown; incomplete rows keep 30 s only. */
    @Test public void homePullObeysPickerCooldownUnlessHistoryIsIncomplete() {
        me.pipi.deliveries.data.ExpressRepository repository =
                me.pipi.deliveries.data.ExpressRepository.get(RuntimeEnvironment.getApplication());
        long now = System.currentTimeMillis();
        String completeTracks = "[{\"time\":\"2026-09-01 12:00:00\",\"context\":\"【杭州市】快件运输中\"},"
                + "{\"time\":\"2026-09-01 08:00:00\",\"context\":\"【杭州市】快件已揽收\"}]";
        String partialTracks = "[{\"time\":\"2026-09-01 12:00:00\",\"context\":\"【杭州市】快件运输中\"}]";
        ExpressItem complete = savedPickerRow(repository, "PULLCOOL0001", completeTracks, now - 60_000L);
        assertNull("a complete row inside the cooldown is not pulled",
                ExpressSyncEngine.claimListManualTimelinePoll(repository, complete, now, true));
        me.pipi.deliveries.data.ExpressRepository.ManualTimelinePollClaim due =
                ExpressSyncEngine.claimListManualTimelinePoll(repository, complete,
                        now - 60_000L + 10L * 60_000L, true);
        assertNotNull("the cooldown ends ten minutes after the last success", due);
        repository.releaseManualTimelinePoll(due);

        ExpressItem partial = savedPickerRow(repository, "PULLCOOL0002", partialTracks, now - 60_000L);
        me.pipi.deliveries.data.ExpressRepository.ManualTimelinePollClaim exempt =
                ExpressSyncEngine.claimListManualTimelinePoll(repository, partial, now, true);
        assertNotNull("an incomplete row is exempt from the cooldown", exempt);
        repository.releaseManualTimelinePoll(exempt);
        assertNull("the exempt row still keeps the 30-second minimum",
                ExpressSyncEngine.claimListManualTimelinePoll(repository, partial, now + 10_000L, true));
        me.pipi.deliveries.data.ExpressRepository.ManualTimelinePollClaim later =
                ExpressSyncEngine.claimListManualTimelinePoll(repository, partial, now + 30_000L, true);
        assertNotNull(later);
        repository.releaseManualTimelinePoll(later);
    }

    private static ExpressItem savedPickerRow(me.pipi.deliveries.data.ExpressRepository repository,
            String waybill, String tracks, long successAt) {
        ExpressQueryResult result = new ExpressQueryResult(waybill, "ZTO", "ZTO",
                StatusSemantic.TRANSIT, successAt, "2026-09-01 12:00:00", "【杭州市】快件运输中",
                tracks, "", "", "v6_query", "", "", "")
                // A listed status is structured evidence; an unstructured one lists as UNKNOWN (incomplete).
                .withManualStatusEvidence("运输中", true);
        ExpressItem owner = repository.saveManualQueryBatch(null, null,
                java.util.List.of(new me.pipi.deliveries.model.ManualQuerySuccess(
                        "v6_query", result, successAt, true)), "", "interface5");
        assertNotNull(owner);
        return owner;
    }

    @Test public void omittedV5SfDoesNotIssueAccountQuery() {
        ExpressItem sf = new ExpressItem(1L, "", "SFTEST123456", "SF", "顺丰速运",
                StatusSemantic.TRANSIT, "运输中", "运输中", "2026-09-01 10:00:00", "[]",
                "", "INTERFACE5", "", 1L, 2L, "INTERFACE5", "", "", "", true,
                "", "", "[]", "ShunFeng");
        assertFalse(ExpressSyncEngine.shouldRefreshMissingAccountRow(sf, true, 100L, false));
        assertFalse(ExpressSyncEngine.shouldRefreshMissingAccountRow(sf, true, 100L, true));
        assertTrue(ExpressSyncEngine.usesSharedManualTimeline(sf, false));
    }

    @Test public void omittedV6RowsDoNotAddASecondAccountQuery() {
        for (String provider : new String[]{"ShunFeng", "CaiNiao", ""}) {
            ExpressItem owner = sourceItem("INTERFACE6", provider, "SF", "顺丰速运");
            assertFalse(ExpressSyncEngine.shouldRefreshMissingAccountRow(owner, false, 1L, false));
            assertFalse(ExpressSyncEngine.shouldRefreshMissingAccountRow(owner, true, 1L, true));
        }
        assertTrue(ExpressSyncEngine.usesSharedManualTimeline(
                sourceItem("INTERFACE6", "ShunFeng", "SF", "顺丰速运"), true));
    }

    @Test
    public void missingAccountRowUsesSignatureEvidenceInsteadOfCachePresence() {
        long now = java.time.Instant.parse("2026-09-08T12:00:00Z").toEpochMilli();
        long signedAt = java.time.Instant.parse("2026-09-08T02:00:00Z").toEpochMilli();
        ExpressItem signed = new ExpressItem(
                9L, "13800138000", "JD0000000000009", "JD", "京东快递",
                StatusSemantic.COMPLETED, "已签收", "已签收",
                "2026-09-08 10:00:00", "[]", "", "interface5", "", signedAt, signedAt,
                "interface5", "").withStatusStructured(true);
        ExpressItem proseOnlySigned = signed.withStatusStructured(false);
        ExpressItem missingTime = new ExpressItem(
                9L, "13800138000", "JD0000000000009", "JD", "京东快递",
                StatusSemantic.COMPLETED, "已签收", "已签收", "", "[]", "", "interface5", "");
        // A 签收 headline with a time but no status time is no signed evidence (audit D10).
        ExpressItem textOnly = new ExpressItem(
                9L, "13800138000", "JD0000000000009", "JD", "京东快递",
                StatusSemantic.COMPLETED, "已签收", "已签收",
                "2026-09-08 10:00:00", "[]", "", "interface5", "");
        for (boolean missingCache : new boolean[]{false, true}) {
            assertFalse(ExpressSyncEngine.shouldRefreshMissingAccountRow(signed, missingCache, now, false));
            assertTrue(ExpressSyncEngine.shouldRefreshMissingAccountRow(proseOnlySigned, missingCache, now, false));
            assertTrue(ExpressSyncEngine.shouldRefreshMissingAccountRow(missingTime, missingCache, now, false));
            assertTrue(ExpressSyncEngine.shouldRefreshMissingAccountRow(textOnly, missingCache, now, false));
        }
        ExpressItem cancelled = new ExpressItem(
                9L, "13800138000", "JD0000000000009", "JD", "京东快递",
                StatusSemantic.CANCELLED, "已取消", "已取消", "", "[]", "", "interface5", "");
        assertFalse(ExpressSyncEngine.shouldRefreshMissingAccountRow(cancelled, false, now, false));
        assertTrue(ExpressSyncEngine.shouldRefreshMissingAccountRow(cancelled, true, now, false));
    }

    @Test
    public void placeholderOnlyInterface5ResultAllowsFallback() {
        ExpressQueryResult result = new ExpressQueryResult(
                "YT001", "YTO", "圆通速递", StatusSemantic.UNKNOWN,
                "", "暂无物流信息", "[]");

        assertFalse(ExpressSyncEngine.hasUsableInformation(result));
    }

    @Test
    public void structuredOrMeaningfulInterface5ResultWins() {
        ExpressQueryResult structured = new ExpressQueryResult(
                "YT001", "YTO", "圆通速递", StatusSemantic.TRANSIT,
                "", "", "[]");
        ExpressQueryResult detail = new ExpressQueryResult(
                "YT001", "YTO", "圆通速递", StatusSemantic.UNKNOWN,
                "", "快件已到达杭州转运中心", "[]");

        assertTrue(ExpressSyncEngine.hasUsableInformation(structured));
        assertTrue(ExpressSyncEngine.hasUsableInformation(detail));
    }

    @Test
    public void structuredProviderErrorsNeverBecomeTimelineText() {
        ExpressQueryResult noResult = new ExpressQueryResult(
                "YT001", "YTO", "圆通速递", StatusSemantic.TRANSIT,
                "", "no result", "[]");
        ExpressQueryResult verification = new ExpressQueryResult(
                "SF001", "SF", "顺丰速运", StatusSemantic.TRANSIT,
                "", "验证码错误", "[]");

        assertFalse(ExpressSyncEngine.hasUsableInformation(noResult));
        assertFalse(ExpressSyncEngine.hasUsableInformation(verification));
    }

    @Test
    public void removedPhoneCannotMatchFutureMaskedServerRows() {
        assertEquals("13800138000", ExpressSyncEngine.matchedBoundPhone(
                "****8000", Arrays.asList("13900001111", "13800138000")));
        assertEquals("", ExpressSyncEngine.matchedBoundPhone(
                "****8098", Arrays.asList("13900001111", "13800138000")));
        assertEquals("", ExpressSyncEngine.matchedBoundPhone(
                "****8000", Arrays.asList("13900008000", "13800138000")));
    }

    @Test
    public void listOnlineUsesSfOrMissingV5AutomaticInformation() {
        assertTrue(ExpressSyncEngine.usesSharedManualTimeline(
                sourceItem("INTERFACE5", "ShunFeng", "ZTO", "中通快递"), false));
        assertFalse(ExpressSyncEngine.usesSharedManualTimeline(
                sourceItem("INTERFACE5", "CaiNiao", "SF", "顺丰速运"), false));
        assertTrue(ExpressSyncEngine.usesSharedManualTimeline(
                sourceItem("INTERFACE5", "", "SF", "顺丰速运"), false));
        assertTrue(ExpressSyncEngine.usesSharedManualTimeline(
                sourceItem("INTERFACE6", "ShunFeng", "SF", "顺丰速运"), false));
        assertFalse(ExpressSyncEngine.usesSharedManualTimeline(
                sourceItem("INTERFACE6", "JingDong", "JD", "京东快递"), false));
    }

    @Test public void explicitPullNeverQueriesMissingCainiaoOrEntersItsManualChain() {
        ExpressItem cainiao = sourceItem("INTERFACE5", "CaiNiao", "ZTO", "中通快递");
        assertFalse(ExpressSyncEngine.shouldRefreshMissingAccountRow(cainiao, true, 1L, true));
        assertFalse(ExpressSyncEngine.usesSharedManualTimeline(cainiao, true));
        assertFalse(ExpressSyncEngine.shouldRefreshMissingAccountRow(cainiao, true, 1L, false));
        assertFalse(ExpressSyncEngine.usesSharedManualTimeline(cainiao, false));
        assertTrue(ExpressSyncEngine.usesSharedManualTimeline(
                sourceItem("INTERFACE5", "ShunFeng", "SF", "顺丰速运"), true));
        assertFalse(ExpressSyncEngine.shouldRefreshMissingAccountRow(
                sourceItem("INTERFACE6", "CaiNiao", "ZTO", "中通快递"), true, 1L, true));
    }

    @Test public void explicitPullNeverQueriesMissingJingdongOrEntersItsManualChain() {
        ExpressItem waybill = sourceItem("INTERFACE5", "JingDong", "ZTO", "中通快递");
        ExpressItem projected = accountOrder("JD_SYNTHETIC_001");
        for (ExpressItem item : new ExpressItem[]{waybill, projected, accountOrder("")}) {
            assertFalse(ExpressSyncEngine.shouldRefreshMissingAccountRow(item, true, 1L, true));
            assertFalse(ExpressSyncEngine.usesSharedManualTimeline(item, true));
            assertFalse(ExpressSyncEngine.shouldRefreshMissingAccountRow(item, true, 1L, false));
        }
        assertFalse(ExpressSyncEngine.usesSharedManualTimeline(waybill, false));
        assertFalse(ExpressSyncEngine.usesSharedManualTimeline(projected, false));
        assertFalse(ExpressSyncEngine.shouldRefreshMissingAccountRow(
                sourceItem("INTERFACE6", "JingDong", "JD", "京东快递"), true, 1L, true));
    }

    @Test
    public void backgroundDoesNotFetchProjectedOrderTimeline() throws Exception {
        Path path = Path.of(
                "app/src/main/java/me/pipi/deliveries/background/ExpressSyncEngine.java");
        if (!Files.isRegularFile(path)) {
            path = Path.of(
                    "src/main/java/me/pipi/deliveries/background/ExpressSyncEngine.java");
        }
        String source = Files.readString(path, StandardCharsets.UTF_8);

        assertFalse(source.contains("shouldRefreshProjectedOrder("));
        assertFalse(source.contains("saveProjectedOrderTimeline("));
    }

    @Test
    public void onlyAnUnresolvedProjectedCarrierUsesSharedWorkerRecognition() {
        ExpressItem missingCarrier = projectedOrder("");
        ExpressItem genericCarrier = projectedOrder("快递");
        ExpressItem resolvedCarrier = projectedOrder("顺丰速运");
        ExpressItem unprojected = accountOrder("");

        assertTrue(AccountCarrierRecognition.needsRecognition(missingCarrier));
        assertTrue(AccountCarrierRecognition.needsRecognition(genericCarrier));
        assertFalse(AccountCarrierRecognition.needsRecognition(resolvedCarrier));
        assertFalse(AccountCarrierRecognition.needsRecognition(unprojected));
    }

    private static ExpressItem sourceItem(
            String owner, String provider, String courierCode, String companyName) {
        return new ExpressItem(
                1L, "", "TEST123456", courierCode, companyName,
                StatusSemantic.TRANSIT, "运输中", "快件运输中",
                "2026-08-24 10:00:00", "[]", "", owner, "",
                1L, 2L, owner, "", "", "", true,
                "", "", "", provider);
    }

    private static ExpressItem projectedOrder(String projectedCompany) {
        return new ExpressItem(
                2L, "", "JDORDER123456", "JD", "京东购物",
                StatusSemantic.TRANSIT, "运输中", "订单运输中",
                "2026-08-24 10:00:00", "[]", "", "I5-JD", "",
                1L, 2L, "I5-JD", "I5-JD", "v5",
                "https://example.jd.com/detail", true,
                "SFPROJECTED123", projectedCompany, "[]", "JingDong");
    }

    private static ExpressItem accountOrder(String projectedWaybill) {
        return new ExpressItem(
                3L, "", "JDORDER654321", "JD", "京东购物",
                StatusSemantic.TRANSIT, "运输中", "订单运输中",
                "2026-08-24 10:00:00", "[]", "", "I5-JD", "",
                1L, 2L, "I5-JD", "I5-JD", "v5",
                "https://example.jd.com/detail", true,
                projectedWaybill, "", "[]", "JingDong");
    }

}

package me.pipi.deliveries.background;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import android.app.Application;
import android.app.Notification;
import android.app.NotificationManager;
import android.content.Context;

import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.List;
import java.util.Locale;
import java.util.TimeZone;

import me.pipi.deliveries.data.ExpressDatabase;
import me.pipi.deliveries.data.ExpressRepository;
import me.pipi.deliveries.data.TimelineSlot;
import me.pipi.deliveries.model.ExpressItem;
import me.pipi.deliveries.model.ExpressQueryResult;
import me.pipi.deliveries.model.ManualQuerySuccess;
import me.pipi.deliveries.model.StatusSemantic;
import me.pipi.deliveries.model.WorkerStatusProjection;
import me.pipi.deliveries.network.StubGateway;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.Shadows;
import org.robolectric.annotation.Config;
import org.robolectric.annotation.SQLiteMode;
import org.robolectric.shadows.ShadowLog;
import org.robolectric.util.ReflectionHelpers;

/**
 * 用户 2026-10-02「加一个限制 头条跟状态有一个更新时 另外（包含本地详情页）就要强制刷新跟上（以时间为准）」，弹窗「五分钟」
 * 「同取件码强刷（推荐）」. Synthetic parcels, with the requests replaced: more than five minutes either way is out
 * of step, the same three times force a row once, and a signed SF row's Picker runs past the signed freeze.
 */
@RunWith(RobolectricTestRunner.class)
@Config(sdk = 31, manifest = Config.NONE, application = Application.class)
@SQLiteMode(SQLiteMode.Mode.NATIVE)
public final class ExpressStatusAlignmentTest {
    private static final String PHONE = "13800000088";
    private static final String SF = "SF1000000000088";
    private static final String ZTO = "ZT1000000000088";
    private static final String ZTO2 = "ZT1000000000089";
    private static final String CAINIAO = "YT1000000000088";
    private static final long MINUTE = 60_000L;
    private static final long FIVE = ExpressRepository.STATUS_ALIGNMENT_MILLIS;

    private Context context;
    private ExpressRepository repository;
    private long base;
    private FakeSources sources;

    @Before public void setUp() {
        context = RuntimeEnvironment.getApplication();
        ReflectionHelpers.setStaticField(ExpressRepository.class, "instance", null);
        context.deleteDatabase(ExpressDatabase.DATABASE);
        for (String prefs : new String[]{"deliveries_repository_migrations", ExpressStatusAlignment.PREFS}) {
            context.getSharedPreferences(prefs, 0).edit().clear().commit();
        }
        // Signing cards of an interface the check does not walk are released at once: most rows here are interface 5.
        context.getSharedPreferences("express_account_source", 0).edit()
                .putString("active_interface", "v5").commit();
        repository = ExpressRepository.get(context);
        repository.bindPhoneLocally(PHONE, "interface5");
        repository.bindPhoneLocally(PHONE, "interface6");
        base = (System.currentTimeMillis() - 120L * MINUTE) / 1000L * 1000L;
        sources = new FakeSources();
        ShadowLog.clear();
    }

    @After public void tearDown() {
        ((ExpressDatabase) ReflectionHelpers.getField(repository, "helper")).close();
        ReflectionHelpers.setStaticField(ExpressRepository.class, "instance", null);
        context.deleteDatabase(ExpressDatabase.DATABASE);
    }

    @Test public void moreThanFiveMinutesEitherWayIsOutOfStep() {
        long s = base;
        assertFalse(ExpressStatusAlignment.outOfStep(s, s - FIVE, 0L));
        assertTrue(ExpressStatusAlignment.outOfStep(s, s - FIVE - 1L, 0L));
        assertFalse(ExpressStatusAlignment.outOfStep(s, s + FIVE, 0L));
        assertTrue(ExpressStatusAlignment.outOfStep(s, s + FIVE + 1L, 0L));
        // The detail page counts against either of the other two; an absent time never counts.
        assertTrue(ExpressStatusAlignment.outOfStep(s, s, s - FIVE - 1L));
        assertTrue(ExpressStatusAlignment.outOfStep(s, 0L, s + FIVE + 1L));
        assertFalse(ExpressStatusAlignment.outOfStep(s, 0L, 0L));
        assertTrue(ExpressStatusAlignment.outOfStep(s, 0L, 0L, true));
        assertFalse(ExpressStatusAlignment.outOfStep(0L, 0L, 0L, true));
        assertFalse(ExpressStatusAlignment.outOfStep(s, 0L, s - FIVE));

        assertEquals("status_ahead", ExpressStatusAlignment.reason(s, 0L, 0L));
        assertEquals("status_ahead", ExpressStatusAlignment.reason(s, s - FIVE - 1L, 0L));
        assertEquals("headline_ahead", ExpressStatusAlignment.reason(s, s + FIVE + 1L, 0L));
        assertEquals("detail_behind", ExpressStatusAlignment.reason(s, s, s - FIVE - 1L));
    }

    /**
     * 优化 1、3（用户 2026-10-03）：the set now lives in the row's own ledger, so a claim needs the row; the rule is unchanged —
     * the same set once per row, any time moving makes a new set. A row that is gone claims nothing.
     */
    @Test public void theSameThreeTimesAreClaimedOnce() throws Exception {
        long first = signedShunFengWithOlderPicker().rowId;
        repository.saveInterface5(new ExpressQueryResult(ZTO, "ZTO", "中通快递", StatusSemantic.TRANSIT,
                base + 20L * MINUTE, at(20), "快件到达营业点",
                tracks(new String[][]{{at(20), "快件到达营业点"}, {at(0), "快件已揽收"}}),
                "", PHONE, "interface5", "", "", "ZhongTong")
                .withWorkerStatus(structured(StatusSemantic.TRANSIT, base + 20L * MINUTE)), PHONE);
        long second = repository.findByWaybill(ZTO, "interface5").rowId;
        assertTrue(repository.claimLedger(first, ExpressRepository.LEDGER_STATUS_ALIGNMENT, "1|2|3"));
        assertFalse(repository.claimLedger(first, ExpressRepository.LEDGER_STATUS_ALIGNMENT, "1|2|3"));
        assertTrue("another row has its own set", repository.claimLedger(second, ExpressRepository.LEDGER_STATUS_ALIGNMENT, "1|2|3"));
        assertTrue("any time moving makes a new set", repository.claimLedger(first, ExpressRepository.LEDGER_STATUS_ALIGNMENT, "1|2|4"));
        assertFalse("a row that is gone claims nothing",
                repository.claimLedger(second + 1_000L, ExpressRepository.LEDGER_STATUS_ALIGNMENT, "1|2|3"));
    }

    /**
     * SF's coarse signed feed cannot stop either the ordinary poll or the alignment refresh.
     * The detailed response advances the headline and completes the alignment set.
     */
    @Test public void aSignedShunFengRowRunsItsPickerPastTheFreezeOnce() throws Exception {
        ExpressItem owner = signedShunFengWithOlderPicker();
        ExpressRepository.ManualTimelinePollClaim ordinary = ExpressSyncEngine.claimListManualTimelinePoll(
                repository, owner, System.currentTimeMillis(), false);
        assertNotNull(ordinary);
        repository.releaseManualTimelinePoll(ordinary);
        sources.picker = picker(StatusSemantic.COMPLETED, 110L, new String[][]{
                {at(110), "快件已签收"}, {at(20), "快件到达营业点"}, {at(0), "顺丰速运 已收取快件"}});

        assertEquals(1, check());
        assertEquals(0, sources.accountDetails);
        assertEquals(1, sources.pickers);
        ExpressItem refreshed = repository.find(owner.rowId);
        assertEquals("快件已签收", refreshed.latestDetail);
        assertEquals(at(110), refreshed.latestTime);
        assertTrue(logs().contains("alignmentReason=status_ahead"));

        assertEquals("aligned now: nothing more to force", 0, check());
        assertEquals(1, sources.pickers);
    }

    /** A Picker that brings nothing new leaves the same three times, so the next check does not force again. */
    @Test public void anUnchangedRowIsForcedOnceUntilATimeMoves() throws Exception {
        ExpressItem owner = signedShunFengWithOlderPicker();
        sources.picker = picker(StatusSemantic.TRANSIT, 20L, new String[][]{
                {at(20), "快件到达营业点"}, {at(0), "顺丰速运 已收取快件"}});

        assertEquals(1, check());
        assertEquals(0, check());
        assertEquals(1, sources.pickers);

        // Another refresh moves the Picker headline (still behind the signature): a new set, forced once more.
        repository.saveOwnerManualQueryBatch(owner, repository.captureManualQueryOwner(owner),
                List.of(new ManualQuerySuccess(TimelineSlot.V6_QUERY,
                        picker(StatusSemantic.DELIVERY, 30L, new String[][]{
                                {at(30), "快件派送中"}, {at(20), "快件到达营业点"}, {at(0), "顺丰速运 已收取快件"}}),
                        base + 31L * MINUTE, false)), PHONE, "interface5");
        assertEquals(at(30), repository.find(owner.rowId).latestTime);
        assertEquals(1, check());
        assertEquals(2, sources.pickers);
        assertEquals(0, check());
    }

    @Test public void aHeldPickerLeaseDoesNotSpendAnAlignmentAttempt() throws Exception {
        ExpressItem owner = signedShunFengWithOlderPicker();
        ExpressRepository.ManualTimelinePollClaim held =
                repository.claimStatusAlignmentManualTimelinePoll(owner, System.currentTimeMillis());
        assertNotNull(held);
        try {
            assertEquals(0, check());
            assertEquals(0, sources.pickers);
            assertEquals("", repository.ledgerValue(owner.rowId, ExpressRepository.LEDGER_STATUS_ALIGNMENT));
        } finally {
            repository.releaseManualTimelinePoll(held);
        }
        assertEquals(1, check());
        assertEquals(1, sources.pickers);
    }

    @Test public void anAlignmentLedgerCommitFailureMakesNoQueryAndRemainsRetryable() throws Exception {
        ExpressItem owner = signedShunFengWithOlderPicker();
        android.database.sqlite.SQLiteDatabase db = ((ExpressDatabase) ReflectionHelpers.getField(repository, "helper"))
                .getWritableDatabase();
        db.execSQL("CREATE TRIGGER fail_alignment BEFORE INSERT ON " + ExpressDatabase.ROW_LEDGER_TABLE
                + " WHEN NEW.entry='" + ExpressRepository.LEDGER_STATUS_ALIGNMENT
                + "' BEGIN SELECT RAISE(ABORT, 'injected_alignment_failure'); END");
        try {
            assertEquals(0, check());
            assertEquals(0, sources.pickers);
            assertEquals("", repository.ledgerValue(owner.rowId, ExpressRepository.LEDGER_STATUS_ALIGNMENT));
        } finally {
            db.execSQL("DROP TRIGGER fail_alignment");
        }
        assertEquals(1, check());
        assertEquals(1, sources.pickers);
    }

    @Test public void noUpdateRetriesAfterTheNormalIntervalAtMostThreeTimes() throws Exception {
        ExpressItem owner = signedShunFengWithOlderPicker();
        ExpressRepository.StatusAlignmentProbe probe = probe(owner);
        String times = ExpressRepository.alignmentTimes(probe);
        long now = System.currentTimeMillis();
        java.util.Map<String, Long> before = repository.statusAlignmentEvidence(owner);
        assertTrue(repository.beginStatusAlignment(owner, times, now));
        repository.finishStatusAlignment(owner, times, before);
        assertFalse(repository.beginStatusAlignment(owner, times, now + 14L * MINUTE));
        assertTrue(repository.beginStatusAlignment(owner, times, now + 15L * MINUTE));
        repository.finishStatusAlignment(owner, times, before);
        assertTrue(repository.beginStatusAlignment(owner, times, now + 30L * MINUTE));
        repository.finishStatusAlignment(owner, times, before);
        assertFalse(repository.beginStatusAlignment(owner, times, now + 45L * MINUTE));
        assertFalse(new JSONObject(repository.ledgerValue(owner.rowId, ExpressRepository.LEDGER_STATUS_ALIGNMENT))
                .getBoolean("done"));
    }

    @Test public void anAlignedThenRepeatedTupleKeepsItsUnspentBudgetAndInterval() throws Exception {
        ExpressItem owner = alignedThenRepeatedTuple(1);
        String times = ExpressRepository.alignmentTimes(probe(owner));
        JSONObject record = new JSONObject(repository.ledgerValue(owner.rowId,
                ExpressRepository.LEDGER_STATUS_ALIGNMENT));
        assertEquals(1, record.getInt("attempts"));
        assertFalse(repository.beginStatusAlignment(owner, times, record.getLong("lastAt") + 14L * MINUTE));
        assertTrue(repository.beginStatusAlignment(owner, times, record.getLong("lastAt") + 15L * MINUTE));
        assertEquals(2, new JSONObject(repository.ledgerValue(owner.rowId,
                ExpressRepository.LEDGER_STATUS_ALIGNMENT)).getInt("attempts"));
    }

    @Test public void anAlignedThenRepeatedTupleCannotRefillItsSpentThreeAttempts() throws Exception {
        ExpressItem owner = alignedThenRepeatedTuple(3);
        JSONObject record = new JSONObject(repository.ledgerValue(owner.rowId,
                ExpressRepository.LEDGER_STATUS_ALIGNMENT));
        assertEquals(3, record.getInt("attempts"));
        assertFalse(repository.beginStatusAlignment(owner, ExpressRepository.alignmentTimes(probe(owner)),
                record.getLong("lastAt") + 15L * MINUTE));
    }

    private ExpressItem alignedThenRepeatedTuple(int attempts) throws Exception {
        ExpressItem owner = signedShunFengWithOlderPicker();
        String originalTimes = ExpressRepository.alignmentTimes(probe(owner));
        long now = System.currentTimeMillis();
        for (int attempt = 0; attempt < attempts; attempt++) {
            java.util.Map<String, Long> before = repository.statusAlignmentEvidence(owner);
            assertTrue(repository.beginStatusAlignment(owner, originalTimes, now + attempt * 15L * MINUTE));
            repository.finishStatusAlignment(owner, originalTimes, before);
        }
        String consumed = repository.ledgerValue(owner.rowId, ExpressRepository.LEDGER_STATUS_ALIGNMENT);
        repository.saveOwnerManualQueryBatch(owner, repository.captureManualQueryOwner(owner),
                List.of(new ManualQuerySuccess(TimelineSlot.V6_QUERY,
                        picker(StatusSemantic.COMPLETED, 110L, new String[][]{
                                {at(110), "快件已签收"}, {at(0), "顺丰速运 已收取快件"}}), now, false)),
                PHONE, "interface5");
        ExpressRepository.StatusAlignmentProbe aligned = probe(owner);
        assertEquals(aligned.statusAt, aligned.headlineAt);
        assertEquals(aligned.statusAt, aligned.detailAt);
        assertEquals(consumed, repository.ledgerValue(owner.rowId, ExpressRepository.LEDGER_STATUS_ALIGNMENT));
        // A synthetic cache expiry restores the former source packet without rewriting the retry ledger.
        ((ExpressDatabase) ReflectionHelpers.getField(repository, "helper")).getWritableDatabase()
                .delete(ExpressDatabase.OWNER_MANUAL_TIMELINE_TABLE, null, null);
        repository.saveOwnerManualQueryBatch(owner, repository.captureManualQueryOwner(owner),
                List.of(new ManualQuerySuccess(TimelineSlot.V6_QUERY,
                        picker(StatusSemantic.TRANSIT, 20L, new String[][]{
                                {at(20), "快件到达营业点"}, {at(0), "顺丰速运 已收取快件"}}), now, false)),
                PHONE, "interface5");
        assertEquals(originalTimes, ExpressRepository.alignmentTimes(probe(owner)));
        assertEquals(consumed, repository.ledgerValue(owner.rowId, ExpressRepository.LEDGER_STATUS_ALIGNMENT));
        return owner;
    }

    @Test public void aCorrectedKnownHeadlineResumesAnUnspentCompletedSet() throws Exception {
        ExpressItem owner = correctedKnownHeadlineWithCompletedSet(1);
        long now = System.currentTimeMillis();
        String times = ExpressRepository.alignmentTimes(probe(owner));
        assertTrue(repository.beginStatusAlignment(owner, times, now));
        JSONObject record = new JSONObject(repository.ledgerValue(owner.rowId,
                ExpressRepository.LEDGER_STATUS_ALIGNMENT));
        assertEquals(2, record.getInt("attempts"));
        assertFalse(record.getBoolean("done"));
        repository.finishStatusAlignment(owner, times, repository.statusAlignmentEvidence(owner));
        assertFalse("an enum correction at the same clock is not newer evidence",
                new JSONObject(repository.ledgerValue(owner.rowId,
                        ExpressRepository.LEDGER_STATUS_ALIGNMENT)).getBoolean("done"));
        assertFalse("the correction retains the ordinary interval",
                repository.beginStatusAlignment(owner, times, now + 14L * MINUTE));
    }

    @Test public void aCorrectedKnownHeadlineDoesNotExtendTheThreeAttemptBudget() throws Exception {
        ExpressItem owner = correctedKnownHeadlineWithCompletedSet(3);
        assertFalse(repository.beginStatusAlignment(owner, ExpressRepository.alignmentTimes(probe(owner)),
                System.currentTimeMillis()));
    }

    @Test public void aCompletedRecordWithoutStateSnapshotsKeepsOnlyItsConsumedAttempts() throws Exception {
        ExpressItem owner = correctedKnownHeadlineWithCompletedSet(1);
        JSONObject record = new JSONObject(repository.ledgerValue(owner.rowId,
                ExpressRepository.LEDGER_STATUS_ALIGNMENT));
        record.remove("status");
        record.remove("headlineStatus");
        repository.claimLedger(owner.rowId, ExpressRepository.LEDGER_STATUS_ALIGNMENT, record.toString());
        long last = record.getLong("lastAt");
        String times = ExpressRepository.alignmentTimes(probe(owner));
        assertFalse(repository.beginStatusAlignment(owner, times, last + 14L * MINUTE));
        assertTrue(repository.beginStatusAlignment(owner, times, last + 15L * MINUTE));
        assertEquals(2, new JSONObject(repository.ledgerValue(owner.rowId,
                ExpressRepository.LEDGER_STATUS_ALIGNMENT)).getInt("attempts"));
    }

    @Test public void aDuplicateFinishDoesNotPublishAnotherInvalidation() throws Exception {
        ExpressItem owner = signedShunFengWithOlderPicker();
        String times = ExpressRepository.alignmentTimes(probe(owner));
        java.util.Map<String, Long> before = repository.statusAlignmentEvidence(owner);
        assertTrue(repository.beginStatusAlignment(owner, times, System.currentTimeMillis()));
        long version = repository.invalidationVersion();
        repository.finishStatusAlignment(owner, times, before);
        assertEquals(version + 1L, repository.invalidationVersion());
        repository.finishStatusAlignment(owner, times, before);
        assertEquals(version + 1L, repository.invalidationVersion());
    }

    @Test public void aFailedCompletionCommitDoesNotConsumeTheDetailOnceGate() throws Exception {
        ExpressItem owner = signedShunFengWithOlderPicker();
        String times = ExpressRepository.alignmentTimes(probe(owner));
        java.util.Map<String, Long> before = repository.statusAlignmentEvidence(owner);
        long now = System.currentTimeMillis();
        assertTrue(repository.beginStatusAlignment(owner, times, now));
        repository.saveOwnerManualQueryBatch(owner, repository.captureManualQueryOwner(owner),
                List.of(new ManualQuerySuccess(TimelineSlot.V6_QUERY,
                        picker(StatusSemantic.DELIVERY, 30L, new String[][]{
                                {at(30), "更新的派送节点"}, {at(0), "顺丰速运 已收取快件"}}), now, false)),
                PHONE, "interface5");
        android.database.sqlite.SQLiteDatabase db = ((ExpressDatabase) ReflectionHelpers.getField(repository, "helper"))
                .getWritableDatabase();
        db.execSQL("CREATE TRIGGER fail_alignment_finish BEFORE INSERT ON " + ExpressDatabase.ROW_LEDGER_TABLE
                + " WHEN NEW.entry='" + ExpressRepository.LEDGER_STATUS_ALIGNMENT
                + "' BEGIN SELECT RAISE(ABORT, 'injected_alignment_failure'); END");
        long version = repository.invalidationVersion();
        boolean failed = false;
        try {
            repository.finishStatusAlignment(owner, times, before);
        } catch (RuntimeException failure) {
            failed = true;
        } finally {
            db.execSQL("DROP TRIGGER fail_alignment_finish");
        }
        assertTrue(failed);
        JSONObject record = new JSONObject(repository.ledgerValue(owner.rowId,
                ExpressRepository.LEDGER_STATUS_ALIGNMENT));
        assertFalse(record.getBoolean("finished"));
        assertFalse(record.getBoolean("done"));
        assertEquals("", repository.ledgerValue(owner.rowId, ExpressRepository.LEDGER_DETAIL_WEB_LAG_QUERY));
        assertEquals(version, repository.invalidationVersion());
        repository.finishStatusAlignment(owner, times, before);
        assertTrue(new JSONObject(repository.ledgerValue(owner.rowId,
                ExpressRepository.LEDGER_STATUS_ALIGNMENT)).getBoolean("done"));
        assertEquals(times, repository.ledgerValue(owner.rowId, ExpressRepository.LEDGER_DETAIL_WEB_LAG_QUERY));
    }

    private ExpressItem correctedKnownHeadlineWithCompletedSet(int attempts) throws Exception {
        String json = new JSONArray().put(new JSONObject().put("time", at(110))
                .put("context", "配送节点").put("statusCode", "105")).toString();
        repository.saveInterface5(new ExpressQueryResult(ZTO, "ZTO", "中通快递", StatusSemantic.COMPLETED,
                base + 110L * MINUTE, at(110), "配送节点", json, "", PHONE, "interface5", "", "", "ZhongTong")
                .withWorkerStatus(structured(StatusSemantic.COMPLETED, base + 110L * MINUTE)), PHONE);
        ExpressItem owner = repository.findByWaybill(ZTO, "interface5");
        assertEquals(StatusSemantic.DELIVERY, probe(owner).headlineSemantic);
        JSONObject record = new JSONObject().put("times", ExpressRepository.alignmentTimes(probe(owner)))
                .put("attempts", attempts).put("lastAt", System.currentTimeMillis() - 15L * MINUTE)
                .put("finished", true).put("done", true)
                .put("status", StatusSemantic.COMPLETED.name()).put("headlineStatus", StatusSemantic.COMPLETED.name());
        repository.claimLedger(owner.rowId, ExpressRepository.LEDGER_STATUS_ALIGNMENT, record.toString());
        return owner;
    }

    @Test public void advancingALaggingSlotCompletesTheSetBelowTheNewestGlobalTime() throws Exception {
        ExpressItem owner = signedShunFengWithOlderPicker();
        String times = ExpressRepository.alignmentTimes(probe(owner));
        java.util.Map<String, Long> before = repository.statusAlignmentEvidence(owner);
        long now = System.currentTimeMillis();
        assertTrue(repository.beginStatusAlignment(owner, times, now));
        repository.saveOwnerManualQueryBatch(owner, repository.captureManualQueryOwner(owner),
                List.of(new ManualQuerySuccess(TimelineSlot.V6_QUERY,
                        picker(StatusSemantic.DELIVERY, 30L, new String[][]{
                                {at(30), "更新的派送节点"}, {at(0), "顺丰速运 已收取快件"}}), now, false)),
                PHONE, "interface5");
        repository.finishStatusAlignment(owner, times, before);
        assertTrue(new JSONObject(repository.ledgerValue(owner.rowId, ExpressRepository.LEDGER_STATUS_ALIGNMENT))
                .getBoolean("done"));
        assertFalse(repository.beginStatusAlignment(owner, times, now + 15L * MINUTE));
    }

    /** An interface 5 row (not SF) asks its per-parcel account detail and its list round's Picker. */
    @Test public void anInterface5RowAsksItsAccountDetailAndPicker() throws Exception {
        ExpressQueryResult feed = new ExpressQueryResult(ZTO, "ZTO", "中通快递", StatusSemantic.COMPLETED,
                base + 110L * MINUTE, at(20), "快件到达营业点",
                tracks(new String[][]{{at(20), "快件到达营业点"}, {at(0), "快件已揽收"}}),
                "", PHONE, "interface5", "", "", "ZhongTong")
                .withWorkerStatus(structured(StatusSemantic.COMPLETED, base + 110L * MINUTE));
        repository.saveInterface5(feed, PHONE);

        assertEquals(1, check());
        assertEquals(1, sources.accountDetails);
        assertEquals(1, sources.pickers);
        assertEquals(0, check());
        assertEquals(1, sources.accountDetails);
    }

    /**
     * An interface 6 Cainiao row has no request a host without an Activity may make (its page capture is the
     * detail page's): the set is still recorded and logged once, and nothing is asked.
     */
    @Test public void aRowWithNothingRunnableIsNotRecorded() throws Exception {
        ExpressQueryResult feed = new ExpressQueryResult(CAINIAO, "YTO", "圆通速递", StatusSemantic.TRANSIT,
                base + 30L * MINUTE, at(60), "快件运输中", "[]", "", PHONE, TimelineSlot.V6_LIST, "", "",
                "CaiNiao").withWorkerStatus(structured(StatusSemantic.TRANSIT, base + 30L * MINUTE));
        repository.saveInterface6(feed, PHONE);
        assertNotNull(repository.findByWaybill(CAINIAO, "interface6"));

        assertEquals(0, check("interface6"));
        assertEquals(0, check("interface6"));
        assertEquals(0, sources.accountDetails + sources.pickers);
        String logs = logs();
        assertEquals(logs, 0, count(logs, "detail.refresh.alignment"));
    }

    /**
     * 用户 2026-10-02「头条 状态 详情页 都推进到了签收状态…就冻结快递 后续不再进行任何刷新」，弹窗「按时间对齐」「只停本机发起的
     * 请求」: a node ten minutes after the signing puts the headline out of step, but status, headline and detail all
     * reached the signing, so nothing is forced and the set stays unclaimed. 优化 3（用户 2026-10-03「已冻结的行不进对齐检查」）:
     * the frozen row is not checked at all, so no skip line is logged for it any more (it used to log one per set).
     */
    @Test public void aSignedFrozenRowOutOfStepIsNotForced() throws Exception {
        ExpressQueryResult feed = new ExpressQueryResult(ZTO, "ZTO", "中通快递", StatusSemantic.COMPLETED,
                base + 100L * MINUTE, at(110), "快件已由驿站代收",
                tracks(new String[][]{{at(110), "快件已由驿站代收"}, {at(100), "快件已签收"}, {at(0), "快件已揽收"}}),
                "", PHONE, "interface5", "", "", "ZhongTong")
                .withWorkerStatus(structured(StatusSemantic.COMPLETED, base + 100L * MINUTE));
        repository.saveInterface5(feed, PHONE);
        ExpressItem owner = repository.findByWaybill(ZTO, "interface5");
        assertNotNull(owner);
        assertTrue(repository.signedFrozen(owner));

        assertEquals(0, check());
        assertEquals(0, sources.accountDetails + sources.pickers);
        String logs = logs();
        assertEquals(logs, 0, count(logs, "skipReason=signed_frozen"));
        assertEquals(logs, 0, count(logs, "trigger=status_alignment"));
        assertEquals(logs, 0, count(logs, "detail.refresh.alignment"));

        assertEquals(0, check());
        assertEquals("", repository.ledgerValue(owner.rowId, ExpressRepository.LEDGER_STATUS_ALIGNMENT));
        assertTrue("a frozen set is not claimed", repository.beginStatusAlignment(owner,
                ExpressStatusAlignment.times(base + 100L * MINUTE, base + 110L * MINUTE, base + 110L * MINUTE),
                System.currentTimeMillis()));
    }

    /**
     * 优化 3（用户 2026-10-03「四端都持久化、不因暂时消失删除」）：a check of another interface's list (the row is not in it)
     * used to drop the row's set, so the next check forced it again. The set stays until the row is really deleted.
     */
    @Test public void aRowOutOfViewKeepsItsSetUntilItIsDeleted() throws Exception {
        ExpressItem owner = signedShunFengWithOlderPicker();
        sources.picker = picker(StatusSemantic.TRANSIT, 20L, new String[][]{
                {at(20), "快件到达营业点"}, {at(0), "顺丰速运 已收取快件"}});
        assertEquals(1, check());
        String claimed = repository.ledgerValue(owner.rowId, ExpressRepository.LEDGER_STATUS_ALIGNMENT);
        assertFalse(claimed.isEmpty());

        assertEquals("the row is not in the interface 6 list", 0, check("interface6"));
        assertEquals(claimed, repository.ledgerValue(owner.rowId, ExpressRepository.LEDGER_STATUS_ALIGNMENT));
        assertEquals("the same set is not forced again", 0, check());
        assertEquals(1, sources.pickers);

        repository.delete(owner.rowId);
        assertEquals("the set goes with the row", "",
                repository.ledgerValue(owner.rowId, ExpressRepository.LEDGER_STATUS_ALIGNMENT));
    }

    /** 优化 1、3：the set is persisted, so a new process (a new repository on the same database) does not force it again. */
    @Test public void theSetSurvivesANewProcess() throws Exception {
        signedShunFengWithOlderPicker();
        sources.picker = picker(StatusSemantic.TRANSIT, 20L, new String[][]{
                {at(20), "快件到达营业点"}, {at(0), "顺丰速运 已收取快件"}});
        assertEquals(1, check());

        ((ExpressDatabase) ReflectionHelpers.getField(repository, "helper")).close();
        ReflectionHelpers.setStaticField(ExpressRepository.class, "instance", null);
        repository = ExpressRepository.get(context);
        assertEquals(0, check());
        assertEquals(1, sources.pickers);
    }

    /**
     * 优化 3：the sets kept in the old preferences file are moved into the ledger once (rows that still exist; the frozen
     * skip marks are not needed any more) and the file is cleared, so an upgrade does not force the same set again.
     */
    @Test public void legacyPreferenceSetsMoveIntoTheLedger() throws Exception {
        ExpressItem owner = signedShunFengWithOlderPicker();
        ExpressRepository.StatusAlignmentProbe probe = probe(owner);
        String times = ExpressStatusAlignment.times(probe.statusAt, probe.headlineAt, probe.comparedDetailAt());
        context.getSharedPreferences(ExpressStatusAlignment.PREFS, 0).edit()
                .putString("row:" + owner.rowId, times)
                .putString("frozen:row:" + owner.rowId, times)
                .putString("row:987654", "1|2|3")
                .commit();

        ReflectionHelpers.setField(repository, "legacyStatusAlignmentMigrated", false);
        assertEquals("a legacy attempt has no evidence of completion and may retry", 1, check());
        assertEquals(1, sources.pickers);
        JSONObject record = new JSONObject(repository.ledgerValue(owner.rowId, ExpressRepository.LEDGER_STATUS_ALIGNMENT));
        assertEquals(times, record.getString("times"));
        assertEquals(2, record.getInt("attempts"));
        assertFalse(record.getBoolean("done"));
        assertEquals("", repository.ledgerValue(987654L, ExpressRepository.LEDGER_STATUS_ALIGNMENT));
        assertTrue(context.getSharedPreferences(ExpressStatusAlignment.PREFS, 0).getAll().isEmpty());
    }

    /**
     * 优化 2（用户 2026-10-03「v5 对不上并进对齐」）：a JD row whose list headline is three minutes off its status and detail is
     * not forced (the detail page's own one-minute query is gone, and five minutes is the only threshold); more than five
     * minutes is forced once with the same persisted set.
     */
    @Test public void aJingDongRowIsForcedOnlyBeyondFiveMinutes() throws Exception {
        String waybill = "JD9990000000188";
        repository.saveInterface5(new ExpressQueryResult(waybill, "JD", "京东快递", StatusSemantic.DELIVERY,
                base + 60L * MINUTE, at(57), "您的订单已到达【测试站】",
                tracks(new String[][]{{at(60), "您的订单正在派送中，请您准备签收"}, {at(57), "您的订单已到达【测试站】"},
                        {at(0), "您的快件已由京东快递揽收完成"}}),
                "", PHONE, "interface5", "", "", "JingDong")
                .withWorkerStatus(structured(StatusSemantic.DELIVERY, base + 60L * MINUTE)), PHONE);
        ExpressItem owner = repository.findByWaybill(waybill, "interface5");
        assertNotNull(owner);
        ExpressRepository.StatusAlignmentProbe probe = probe(owner);
        assertEquals(base + 57L * MINUTE, probe.headlineAt);
        assertEquals(base + 60L * MINUTE, probe.detailAt);
        assertEquals(0, check());
        assertEquals(0, sources.accountDetails);

        repository.saveInterface5(new ExpressQueryResult(waybill, "JD", "京东快递", StatusSemantic.DELIVERY,
                base + 70L * MINUTE, at(57), "您的订单已到达【测试站】",
                tracks(new String[][]{{at(70), "您的订单正在派送中，请您准备签收"}, {at(57), "您的订单已到达【测试站】"},
                        {at(0), "您的快件已由京东快递揽收完成"}}),
                "", PHONE, "interface5", "", "", "JingDong")
                .withWorkerStatus(structured(StatusSemantic.DELIVERY, base + 70L * MINUTE)), PHONE);
        assertEquals(1, check());
        assertEquals(1, sources.accountDetails);
        assertEquals(0, check());
        assertEquals(1, sources.accountDetails);
    }

    private ExpressRepository.StatusAlignmentProbe probe(ExpressItem owner) {
        for (ExpressRepository.StatusAlignmentProbe probe : repository.statusAlignmentProbes("interface5")) {
            if (probe.row.rowId == owner.rowId) return probe;
        }
        throw new AssertionError("no probe for the row");
    }

    /**
     * 「只强刷、不换头条」: a JD business-source row whose structured status is forty minutes ahead of its headline keeps
     * that headline on the list (the JD rules decide it), while the check still forces its refresh once.
     */
    @Test public void aJingDongRowIsForcedButKeepsItsHeadline() throws Exception {
        String waybill = "JD9990000000088";
        repository.saveInterface5(new ExpressQueryResult(waybill, "JD", "京东快递", StatusSemantic.DELIVERY,
                base + 60L * MINUTE, at(20), "您的订单已到达【测试站】",
                tracks(new String[][]{{at(60), "您的订单正在派送中，请您准备签收"}, {at(20), "您的订单已到达【测试站】"},
                        {at(0), "您的快件已由京东快递揽收完成"}}),
                "", PHONE, "interface5", "", "", "JingDong")
                .withWorkerStatus(structured(StatusSemantic.DELIVERY, base + 60L * MINUTE)), PHONE);
        ExpressItem owner = repository.findByWaybill(waybill, "interface5");
        assertNotNull(owner);
        ExpressItem listed = null;
        for (ExpressItem row : repository.listVisible("interface5")) if (row.rowId == owner.rowId) listed = row;
        assertNotNull(listed);
        assertEquals("您的订单已到达【测试站】", listed.latestDetail);
        assertEquals(at(20), listed.latestTime);

        assertEquals(1, check());
        assertEquals(1, sources.accountDetails);
        assertEquals(0, sources.pickers);
        assertTrue(logs().contains("alignmentReason=status_ahead"));
    }

    /**
     * Owner 2026-12-08 (4039, R1, `状态变了、状态时间没动时，按状态时间未知处理，算作对不上，触发强刷，每组最多 3 次`): a non-SF signing that keeps the
     * delivering status time, with the untyped delivering node still the headline, was aligned and three-state frozen.
     * It is now out of step and forced under its own set, at the ordinary interval, until a node newer than the
     * headline before the signing arrives.
     */
    @Test public void aStatusChangeThatKeepsItsClockIsForcedUntilANewerNodeArrives() throws Exception {
        repository.saveInterface5(new ExpressQueryResult(ZTO, "ZTO", "中通快递", StatusSemantic.DELIVERY,
                base + 100L * MINUTE, at(100), "快件派送中",
                tracks(new String[][]{{at(100), "快件派送中"}, {at(0), "快件已揽收"}}),
                "", PHONE, "interface5", "", "", "ZhongTong")
                .withWorkerStatus(structured(StatusSemantic.DELIVERY, base + 100L * MINUTE)), PHONE);
        ExpressItem owner = repository.findByWaybill(ZTO, "interface5");
        assertNotNull(owner);
        assertEquals("delivering and aligned: nothing to force", 0, check());
        repository.saveInterface5(new ExpressQueryResult(ZTO, "ZTO", "中通快递", StatusSemantic.COMPLETED,
                base + 100L * MINUTE, at(100), "快件派送中",
                tracks(new String[][]{{at(100), "快件派送中"}, {at(0), "快件已揽收"}}),
                "", PHONE, "interface5", "", "", "ZhongTong")
                .withWorkerStatus(structured(StatusSemantic.COMPLETED, base + 100L * MINUTE)), PHONE);
        assertTrue("the unknown clock does not lift the freeze for ordinary refreshes", repository.signedFrozen(owner));

        assertEquals(1, check());
        assertEquals(1, sources.accountDetails);
        assertEquals(1, sources.pickers);
        assertTrue(logs().contains("alignmentReason=status_clock_unchanged"));
        JSONObject record = new JSONObject(repository.ledgerValue(owner.rowId,
                ExpressRepository.LEDGER_STATUS_ALIGNMENT));
        assertEquals("0:COMPLETED|" + (base + 100L * MINUTE) + "|" + (base + 100L * MINUTE), record.getString("times"));
        assertEquals("the ordinary interval applies", 0, check());

        assertTrue(repository.saveInterface5Query(new ExpressQueryResult(ZTO, "ZTO", "中通快递",
                StatusSemantic.COMPLETED, base + 100L * MINUTE, at(104), "快件已签收",
                tracks(new String[][]{{at(104), "快件已签收"}, {at(100), "快件派送中"}, {at(0), "快件已揽收"}}),
                "", PHONE, TimelineSlot.V5_QUERY, "", "", "ZhongTong")
                .withWorkerStatus(structured(StatusSemantic.COMPLETED, base + 100L * MINUTE)),
                repository.find(owner.rowId), repository.bindingGeneration(PHONE, "interface5")));
        assertFalse(probe(owner).statusClockUnknown);
        assertEquals("a newer node: aligned again", 0, check());
        assertEquals(1, sources.accountDetails);
    }

    /**
     * 4039 review (2026-12-08), amendment to the owner's R2 hold (owner 2026-12-08, 4039,
     * `所有来源的签收卡都先挂起，等轨迹里出现比签收前头条更新的节点再发`): signed two minutes after an untyped 派送中 headline, the row is aligned and
     * signed-frozen, yet its waiting card makes it due under the ordinary ledger and interval. Ordinary per-row work
     * stays frozen.
     */
    @Test public void aWaitingSigningCardForcesAnAlignedFrozenRow() throws Exception {
        repository.saveInterface5(new ExpressQueryResult(ZTO, "ZTO", "中通快递", StatusSemantic.DELIVERY,
                base + 100L * MINUTE, at(100), "快件派送中",
                tracks(new String[][]{{at(100), "快件派送中"}, {at(0), "快件已揽收"}}),
                "", PHONE, "interface5", "", "", "ZhongTong")
                .withWorkerStatus(structured(StatusSemantic.DELIVERY, base + 100L * MINUTE)), PHONE);
        ExpressItem owner = repository.findByWaybill(ZTO, "interface5");
        assertNotNull(owner);
        repository.saveInterface5(new ExpressQueryResult(ZTO, "ZTO", "中通快递", StatusSemantic.COMPLETED,
                base + 102L * MINUTE, at(100), "快件派送中",
                tracks(new String[][]{{at(100), "快件派送中"}, {at(0), "快件已揽收"}}),
                "", PHONE, "interface5", "", "", "ZhongTong")
                .withWorkerStatus(structured(StatusSemantic.COMPLETED, base + 102L * MINUTE)), PHONE);
        repository.awaitPendingPublications(5_000L);
        ExpressRepository.StatusAlignmentProbe probe = probe(owner);
        assertFalse(ExpressStatusAlignment.misaligned(probe));
        assertTrue(repository.signedFrozen(owner));
        assertTrue(repository.signingAwaitsNode(owner));

        assertEquals(1, check());
        assertEquals(1, sources.accountDetails);
        assertTrue(logs().contains("alignmentReason=signing_awaits_node"));
        assertEquals("the ordinary interval applies", 0, check());
        assertTrue("the forced refresh does not thaw ordinary work", repository.signedFrozen(owner));
    }

    /**
     * 4039 review (2026-12-08) fix (blocking): a forced answer that moves the evidence (the v5 detail slot appears with
     * the signing's status) without a node newer than the headline before the signing completes the set, which used to
     * release the card after one refresh. A waiting card ignores that completion: it stays held after refreshes 1 and 2
     * and goes out with the current headline after the third.
     */
    @Test public void evidenceWithoutTheNodeKeepsTheCardUntilItsThirdRefresh() throws Exception {
        repository.saveInterface5(zto(StatusSemantic.DELIVERY, 100L, new String[][]{
                {at(100), "快件派送中"}, {at(0), "快件已揽收"}}), PHONE);
        ExpressItem owner = repository.findByWaybill(ZTO, "interface5");
        assertNotNull(owner);
        settleNotifications();
        repository.saveInterface5(zto(StatusSemantic.COMPLETED, 102L, new String[][]{
                {at(100), "快件派送中"}, {at(0), "快件已揽收"}}), PHONE);
        for (int answer = 0; answer < 3; answer++) {
            sources.details.add(ztoQuery(102L, new String[][]{{at(100), "快件派送中"}, {at(0), "快件已揽收"}}));
        }
        repository.awaitPendingPublications(5_000L);
        assertEquals(0, posted().size());

        assertEquals(1, check());
        repository.awaitPendingPublications(5_000L);
        assertTrue("the answer completed the set without the node", new JSONObject(repository.ledgerValue(
                owner.rowId, ExpressRepository.LEDGER_STATUS_ALIGNMENT)).getBoolean("done"));
        assertEquals("held after the first refresh", 0, posted().size());
        assertTrue(repository.signingAwaitsNode(owner));
        elapseInterval(owner);
        assertEquals("the completed set is still due for the waiting card", 1, check());
        repository.awaitPendingPublications(5_000L);
        assertEquals("held after the second refresh", 0, posted().size());
        elapseInterval(owner);
        assertEquals(1, check());
        repository.awaitPendingPublications(5_000L);
        List<Notification> posted = posted();
        assertEquals("the third finished refresh releases it", 1, posted.size());
        assertEquals("快件派送中", text(posted.get(0)));
        assertEquals(3, sources.accountDetails);
    }

    /**
     * 4039 review (2026-12-08) fix: the headline moves with each refresh but stays at or below the baseline (the
     * previous 派送中 status time, later than its headline), so every refresh lands in a new set and no set reaches three
     * attempts. The card's own refresh count releases it after the third.
     */
    @Test public void aHeadlineMovingBelowTheBaselineReleasesOnTheCardsOwnThirdRefresh() throws Exception {
        repository.saveInterface5(zto(StatusSemantic.DELIVERY, 110L, new String[][]{
                {at(100), "快件派送中"}, {at(0), "快件已揽收"}}), PHONE);
        ExpressItem owner = repository.findByWaybill(ZTO, "interface5");
        assertNotNull(owner);
        settleNotifications();
        repository.saveInterface5(zto(StatusSemantic.COMPLETED, 112L, new String[][]{
                {at(100), "快件派送中"}, {at(0), "快件已揽收"}}), PHONE);
        sources.details.add(ztoQuery(112L, new String[][]{
                {at(104), "快件已到达【合成网点】"}, {at(100), "快件派送中"}, {at(0), "快件已揽收"}}));
        sources.details.add(ztoQuery(112L, new String[][]{{at(106), "快件派送途中"},
                {at(104), "快件已到达【合成网点】"}, {at(100), "快件派送中"}, {at(0), "快件已揽收"}}));
        sources.details.add(ztoQuery(112L, new String[][]{{at(108), "派件员正在派送"}, {at(106), "快件派送途中"},
                {at(104), "快件已到达【合成网点】"}, {at(100), "快件派送中"}, {at(0), "快件已揽收"}}));
        repository.awaitPendingPublications(5_000L);
        assertEquals(0, posted().size());

        java.util.Set<String> sets = new java.util.HashSet<>();
        for (int refresh = 0; refresh < 3; refresh++) {
            assertEquals(0, posted().size());
            sets.add(ExpressRepository.alignmentTimes(probe(owner)));
            assertEquals(1, check());
            repository.awaitPendingPublications(5_000L);
            assertEquals("each refresh is the first of its set", 1, new JSONObject(repository.ledgerValue(
                    owner.rowId, ExpressRepository.LEDGER_STATUS_ALIGNMENT)).getInt("attempts"));
        }
        assertEquals("three sets", 3, sets.size());
        List<Notification> posted = posted();
        assertEquals(1, posted.size());
        assertEquals("派件员正在派送", text(posted.get(0)));
    }

    /**
     * 4039 review (2026-12-08) fix: due rounds that dispatch nothing (the Picker lease is held, so the source is never
     * asked) count toward a waiting signing card in {@code check()}; a round stopped or interrupted after its refresh
     * does not.
     */
    @Test public void dueRoundsThatAskNothingCountTowardTheCardButStoppedOrInterruptedOnesDoNot() throws Exception {
        repository.saveInterface5(new ExpressQueryResult(SF, "SF", "顺丰速运", StatusSemantic.TRANSIT,
                base + 20L * MINUTE, at(20), "快件到达营业点",
                tracks(new String[][]{{at(20), "快件到达营业点"}, {at(0), "顺丰速运 已收取快件"}}),
                "", PHONE, "interface5", "", "", "ShunFeng")
                .withWorkerStatus(structured(StatusSemantic.TRANSIT, base + 20L * MINUTE)), PHONE);
        ExpressItem owner = repository.findByWaybill(SF, "interface5");
        assertNotNull(owner);
        repository.saveOwnerManualQueryBatch(owner, repository.captureManualQueryOwner(owner),
                List.of(new ManualQuerySuccess(TimelineSlot.V6_QUERY,
                        picker(StatusSemantic.TRANSIT, 20L, new String[][]{
                                {at(20), "快件到达营业点"}, {at(0), "顺丰速运 已收取快件"}}),
                        base + 21L * MINUTE, false)), PHONE, "interface5");
        settleNotifications();
        repository.saveInterface5(shunFengFeed(110L), PHONE);
        repository.awaitPendingPublications(5_000L);
        owner = repository.find(owner.rowId);
        assertTrue(repository.signingAwaitsNode(owner));
        assertEquals(0, posted().size());
        ExpressRepository.ManualTimelinePollClaim lease =
                repository.claimStatusAlignmentManualTimelinePoll(owner, System.currentTimeMillis());
        assertNotNull(lease);
        try {
            assertEquals(0, check());
            rewindUnsent(owner);
            assertEquals(0, check());
            assertEquals(2, unsent(owner));
            rewindUnsent(owner);
            int[] reads = {0};
            assertEquals(0, ExpressStatusAlignment.check(context, repository, "interface5",
                    () -> reads[0]++ > 0, sources));
            assertEquals("a round stopped after its refresh is not counted", 2, unsent(owner));
            rewindUnsent(owner);
            int[] calls = {0};
            assertEquals(0, ExpressStatusAlignment.check(context, repository, "interface5", () -> {
                if (calls[0]++ > 0) Thread.currentThread().interrupt();
                return false;
            }, sources));
            assertTrue(Thread.interrupted());
            assertEquals("an interrupted round is not counted", 2, unsent(owner));
            repository.awaitPendingPublications(5_000L);
            assertEquals(0, posted().size());
            rewindUnsent(owner);
            assertEquals(0, check());
            repository.awaitPendingPublications(5_000L);
            List<Notification> posted = posted();
            assertEquals("the third round without a request releases it", 1, posted.size());
            assertEquals("express_completed", posted.get(0).getChannelId());
            assertEquals("the source was never asked", 0, sources.pickers);
        } finally {
            repository.releaseManualTimelinePoll(lease);
        }
    }

    /**
     * 4039 review (2026-12-08), second round, every client: an unsent round is counted at most once per row per
     * ordinary alignment interval. Three list commits within one interval, each followed by a due check that asks
     * nothing (the Picker lease is held), count one round.
     */
    @Test public void unsentRoundsWithinOneIntervalCountOnce() throws Exception {
        repository.saveInterface5(new ExpressQueryResult(SF, "SF", "顺丰速运", StatusSemantic.TRANSIT,
                base + 20L * MINUTE, at(20), "快件到达营业点",
                tracks(new String[][]{{at(20), "快件到达营业点"}, {at(0), "顺丰速运 已收取快件"}}),
                "", PHONE, "interface5", "", "", "ShunFeng")
                .withWorkerStatus(structured(StatusSemantic.TRANSIT, base + 20L * MINUTE)), PHONE);
        ExpressItem owner = repository.findByWaybill(SF, "interface5");
        assertNotNull(owner);
        settleNotifications();
        repository.saveInterface5(shunFengFeed(110L), PHONE);
        repository.awaitPendingPublications(5_000L);
        owner = repository.find(owner.rowId);
        assertTrue(repository.signingAwaitsNode(owner));
        ExpressRepository.ManualTimelinePollClaim lease =
                repository.claimStatusAlignmentManualTimelinePoll(owner, System.currentTimeMillis());
        assertNotNull(lease);
        try {
            for (int commit = 0; commit < 3; commit++) {
                repository.saveInterface5(shunFengFeed(110L), PHONE);
                repository.awaitPendingPublications(5_000L);
                assertEquals(0, check());
            }
            repository.awaitPendingPublications(5_000L);
            assertEquals("one interval, one round", 1, unsent(owner));
            assertEquals(0, posted().size());
            assertTrue(repository.signingAwaitsNode(repository.find(owner.rowId)));
            assertEquals(0, sources.pickers);
        } finally {
            repository.releaseManualTimelinePoll(lease);
        }
    }

    /**
     * 4039 review (2026-12-08), count-after-hold, at the check, for the owner's 3-refresh fallback (owner 2026-12-08,
     * 4039, `3 次真正发出去的强刷`): the 派送中 row is out of step and forced, and the list sync that signs it lands while that
     * request is in flight. The hold did not exist when that refresh started, so it does not count: the card still
     * waits after two refreshes of its own and goes out with the current headline after the third.
     */
    @Test public void theRefreshInFlightWhenTheSigningLandsDoesNotCountTowardItsHold() throws Exception {
        String[][] nodes = {{at(100), "快件派送中"}, {at(0), "快件已揽收"}};
        repository.saveInterface5(zto(StatusSemantic.DELIVERY, 110L, nodes), PHONE);
        ExpressItem owner = repository.findByWaybill(ZTO, "interface5");
        assertNotNull(owner);
        settleNotifications();
        sources.duringAccountDetail = () -> {
            repository.saveInterface5(zto(StatusSemantic.COMPLETED, 110L, nodes), PHONE);
            return null;
        };
        assertEquals("the 派送中 row is forced", 1, check());
        sources.duringAccountDetail = null;
        repository.awaitPendingPublications(5_000L);
        owner = repository.find(owner.rowId);
        assertEquals(StatusSemantic.COMPLETED, owner.semantic);
        assertEquals("the run that delivered the signing does not count", 0, new JSONObject(repository.ledgerValue(
                owner.rowId, ExpressRepository.LEDGER_SIGNING_NOTIFICATION)).getInt("refreshes"));
        assertEquals(0, posted().size());
        assertTrue(repository.signingAwaitsNode(owner));

        for (int refresh = 0; refresh < 3; refresh++) {
            assertEquals("held before its own refresh " + (refresh + 1), 0, posted().size());
            elapseInterval(owner);
            assertEquals(1, check());
            repository.awaitPendingPublications(5_000L);
        }
        List<Notification> posted = posted();
        assertEquals(1, posted.size());
        assertEquals("express_completed", posted.get(0).getChannelId());
        assertEquals("快件派送中", text(posted.get(0)));
        assertEquals(4, sources.accountDetails);
    }

    /**
     * 4039 review (2026-12-08), round 3 (R1 compares the raw change): the 4039 shape on a CaiNiao-source interface 5
     * row. Its aligned baseline keeps the presented status at 派送中 while the structured status turns 已签收 at the same
     * time; the check compares the unheld status, sees the unknown clock and forces the row.
     */
    @Test public void aCainiaoSameClockSigningUnderItsAlignedBaselineIsForced() throws Exception {
        String[][] nodes = {{at(100), "快件派送中"}, {at(0), "快件已揽收"}};
        repository.saveInterface5(cainiao(StatusSemantic.DELIVERY, nodes), PHONE);
        ExpressItem owner = repository.findByWaybill(CAINIAO, "interface5");
        assertNotNull(owner);
        assertEquals("delivering and aligned: nothing to force", 0, check());
        repository.saveInterface5(cainiao(StatusSemantic.COMPLETED, nodes), PHONE);
        repository.awaitPendingPublications(5_000L);
        assertEquals("the presented status is held", StatusSemantic.DELIVERY, repository.find(owner.rowId).semantic);

        assertEquals(1, check());
        assertEquals(1, sources.accountDetails);
        assertTrue(logs().contains("alignmentReason=status_clock_unchanged"));
    }

    private ExpressQueryResult cainiao(StatusSemantic semantic, String[][] nodes) throws Exception {
        return new ExpressQueryResult(CAINIAO, "YTO", "圆通速递", semantic, base + 100L * MINUTE, nodes[0][0],
                nodes[0][1], tracks(nodes), "", PHONE, "interface5", "", "", "CaiNiao")
                .withWorkerStatus(structured(semantic, base + 100L * MINUTE));
    }

    /**
     * 4039 review (2026-12-08), round 3: "dispatched" means a request actually left. A claimed attempt whose sources
     * return before sending is not a forced refresh of the waiting card; it is a round that dispatched nothing.
     */
    @Test public void aClaimedAttemptThatSendsNothingIsNotAForcedRefreshOfTheCard() throws Exception {
        String[][] nodes = {{at(100), "快件派送中"}, {at(0), "快件已揽收"}};
        repository.saveInterface5(zto(StatusSemantic.DELIVERY, 100L, nodes), PHONE);
        ExpressItem owner = repository.findByWaybill(ZTO, "interface5");
        assertNotNull(owner);
        settleNotifications();
        repository.saveInterface5(zto(StatusSemantic.COMPLETED, 102L, nodes), PHONE);
        repository.awaitPendingPublications(5_000L);
        owner = repository.find(owner.rowId);
        assertTrue(repository.signingAwaitsNode(owner));
        sources.sends = false;

        assertEquals("the attempt is claimed", 1, check());
        repository.awaitPendingPublications(5_000L);
        JSONObject hold = new JSONObject(repository.ledgerValue(owner.rowId,
                ExpressRepository.LEDGER_SIGNING_NOTIFICATION));
        assertEquals("nothing left, so it is not a forced refresh", 0, hold.getInt("refreshes"));
        assertEquals("it is a round that dispatched nothing", 1, hold.getInt("unsent"));
        assertEquals(0, posted().size());
    }

    /**
     * 4039 review (2026-12-08), round 3, sweep robustness: one row whose attempt fails (here the database refuses to
     * settle its record) is logged and skipped; the sweep still forces the other rows. Since round 5 an unreadable
     * record no longer fails a row: it reads as absent
     * ({@link #anUnreadableMarkerNeitherBreaksTheListNorReleasesTheHeldCard}).
     */
    @Test public void oneUnreadableRecordDoesNotAbortTheSweep() throws Exception {
        String[][] nodes = {{at(100), "快件派送中"}, {at(0), "快件已揽收"}};
        repository.saveInterface5(zto(StatusSemantic.DELIVERY, 100L, nodes), PHONE);
        ExpressItem bad = repository.findByWaybill(ZTO, "interface5");
        assertNotNull(bad);
        repository.saveInterface5(zto(StatusSemantic.COMPLETED, 100L, nodes), PHONE);
        repository.saveInterface5(new ExpressQueryResult(ZTO2, "ZTO", "中通快递", StatusSemantic.DELIVERY,
                base + 100L * MINUTE, at(100), "快件派送中", tracks(nodes), "", PHONE, "interface5", "", "",
                "ZhongTong").withWorkerStatus(structured(StatusSemantic.DELIVERY, base + 100L * MINUTE)), PHONE);
        ExpressItem good = repository.findByWaybill(ZTO2, "interface5");
        assertNotNull(good);
        repository.saveInterface5(new ExpressQueryResult(ZTO2, "ZTO", "中通快递", StatusSemantic.COMPLETED,
                base + 100L * MINUTE, at(100), "快件派送中", tracks(nodes), "", PHONE, "interface5", "", "",
                "ZhongTong").withWorkerStatus(structured(StatusSemantic.COMPLETED, base + 100L * MINUTE)), PHONE);
        repository.awaitPendingPublications(5_000L);
        assertTrue(probe(bad).statusClockUnknown);
        assertTrue(probe(good).statusClockUnknown);
        // The database refuses to settle the bad row's attempt: its claim is stored, its finished record is not.
        android.database.sqlite.SQLiteDatabase db = ((me.pipi.deliveries.data.ExpressDatabase)
                org.robolectric.util.ReflectionHelpers.getField(repository, "helper")).getWritableDatabase();
        db.execSQL("CREATE TRIGGER synthetic_refuse_settle BEFORE INSERT ON "
                + me.pipi.deliveries.data.ExpressDatabase.ROW_LEDGER_TABLE + " WHEN NEW.owner_row_id = " + bad.rowId
                + " AND NEW.entry = '" + ExpressRepository.LEDGER_STATUS_ALIGNMENT
                + "' AND NEW.value LIKE '%\"finished\":true%' BEGIN SELECT RAISE(ABORT, 'synthetic'); END");

        assertEquals("the other row is still forced", 1, check());
        boolean logged = false;
        for (ShadowLog.LogItem item : ShadowLog.getLogsForTag("ExpressStatusAlignment")) {
            logged |= item.msg.startsWith("Status alignment row skipped");
        }
        assertTrue("the bad row is logged", logged);
    }

    /**
     * 4039 review (2026-12-08), coordinator rule, every client: the unknown clock does not lift the signed freeze. A
     * signed row whose clock stayed is frozen for sync like any other, and only {@code check()} forces it, at most
     * three times for its status-keyed set.
     */
    @Test public void aSignedRowWithAnUnknownClockStaysFrozenAndIsForcedAtMostThreeTimes() throws Exception {
        repository.saveInterface5(zto(StatusSemantic.DELIVERY, 100L, new String[][]{
                {at(100), "快件派送中"}, {at(0), "快件已揽收"}}), PHONE);
        ExpressItem owner = repository.findByWaybill(ZTO, "interface5");
        assertNotNull(owner);
        settleNotifications();
        repository.saveInterface5(zto(StatusSemantic.COMPLETED, 100L, new String[][]{
                {at(100), "快件派送中"}, {at(0), "快件已揽收"}}), PHONE);
        repository.awaitPendingPublications(5_000L);
        owner = repository.find(owner.rowId);
        // Its signing card has already gone out (three rounds without a request), so only the clock rule forces it.
        for (int round = 0; round < 3; round++) {
            repository.recordSigningRefreshUnsent(owner);
            rewindUnsent(owner);
        }
        repository.awaitPendingPublications(5_000L);
        assertEquals(1, posted().size());
        assertFalse(repository.signingAwaitsNode(owner));
        assertTrue(probe(owner).statusClockUnknown);
        assertTrue(repository.signedFrozen(owner));
        assertTrue("sync skips it", repository.signedFrozenRows("interface5").contains(owner.rowId));

        for (int round = 0; round < 3; round++) {
            assertEquals(1, check());
            assertTrue(logs().contains("alignmentReason=status_clock_unchanged"));
            elapseInterval(owner);
        }
        assertEquals("the set is spent: frozen again for the check too", 0, check());
        assertEquals(3, sources.accountDetails);
        assertTrue(repository.signedFrozenRows("interface5").contains(owner.rowId));
        assertTrue(probe(owner).statusClockUnknown);
    }

    /** A stopped round forces nothing and records nothing. */
    @Test public void aStoppedRoundForcesNothing() throws Exception {
        signedShunFengWithOlderPicker();
        assertEquals(0, ExpressStatusAlignment.check(context, repository, "interface5", () -> true, sources));
        assertEquals(0, sources.pickers);
        assertEquals(1, check());
    }

    /**
     * 4039 review (2026-12-08), round 4 (HIGH): a same-clock SF signing under the R1 marker. The row shows its Picker
     * 快件到达营业点@20; the feed goes 派送中@110 → 已签收@110 with the clock kept, so the real check claims and finishes the
     * status-keyed set. The list then takes the coarse 快件已签收, as it does without the marker after the first attempt,
     * and the card quotes it.
     */
    @Test public void theUnchangedClockMarkerDoesNotChangeTheListHeadline() throws Exception {
        ExpressItem owner = sfDeliveringWithOlderPicker();
        settleNotifications();
        repository.saveInterface5(sfFeed(StatusSemantic.COMPLETED, 110L, 110L, "快件已签收"), PHONE);
        repository.awaitPendingPublications(5_000L);
        assertTrue("the marker is set", probe(owner).statusClockUnknown);
        assertEquals("快件到达营业点", listed(owner).latestDetail);
        sources.picker = olderPicker();
        assertEquals(1, check());
        repository.awaitPendingPublications(5_000L);
        assertEquals("the finished attempt shows the coarse signed node", "快件已签收", listed(owner).latestDetail);
        for (int round = 0; round < 2 && posted().isEmpty(); round++) {
            elapseInterval(owner);
            assertEquals(1, check());
            repository.awaitPendingPublications(5_000L);
        }
        List<Notification> posted = posted();
        assertEquals(1, posted.size());
        assertEquals("the card quotes the list headline", "快件已签收", text(posted.get(0)));
        assertEquals("快件已签收", listed(owner).latestDetail);
    }

    /**
     * 4039 review (2026-12-08), round 4: the single-record ledger. The delivering row's plain set (110|20|20) finished,
     * so the list shows the coarse node; the same-clock signing keeps showing it. The check's status-keyed claim
     * replaces that record; while its Picker is in flight the list still shows 快件已签收, never the transit headline again.
     */
    @Test public void aStatusKeyedClaimKeepsTheHeadlineItsFinishedPlainSetShows() throws Exception {
        ExpressItem owner = sfDeliveringWithOlderPicker();
        sources.picker = olderPicker();
        assertEquals("the delivering row's plain set is forced", 1, check());
        repository.awaitPendingPublications(5_000L);
        assertEquals("快件派送中", listed(owner).latestDetail);
        settleNotifications();
        repository.saveInterface5(sfFeed(StatusSemantic.COMPLETED, 110L, 110L, "快件已签收"), PHONE);
        repository.awaitPendingPublications(5_000L);
        assertTrue(probe(owner).statusClockUnknown);
        assertEquals("the finished plain set shows the coarse signed node", "快件已签收", listed(owner).latestDetail);
        List<String> inFlight = new ArrayList<>();
        sources.duringPicker = () -> {
            inFlight.add(listed(owner).latestDetail);
            return null;
        };
        assertEquals("the status-keyed set is claimed", 1, check());
        assertEquals("the claim does not take the headline back", List.of("快件已签收"), inFlight);
        repository.awaitPendingPublications(5_000L);
        assertEquals("快件已签收", listed(owner).latestDetail);
    }

    /**
     * 4039 review (2026-12-08), round 4: the SF signing gate reads the list's finished test. A same-clock signing whose
     * coarse node (已签收@112) is later than B (the 派送中@110 the list showed) is quoted once an attempt of its set has
     * finished; here the plain set's, finished before the signing, exactly as the list shows it.
     */
    @Test public void aFinishedPlainSetReleasesASameClockSfSigningAsTheListShowsIt() throws Exception {
        ExpressItem owner = sfDeliveringWithOlderPicker();
        sources.picker = olderPicker();
        assertEquals(1, check());
        repository.awaitPendingPublications(5_000L);
        settleNotifications();
        repository.saveInterface5(sfFeed(StatusSemantic.COMPLETED, 110L, 112L, "快件已签收"), PHONE);
        repository.awaitPendingPublications(5_000L);
        assertTrue(probe(owner).statusClockUnknown);
        assertEquals("快件已签收", listed(owner).latestDetail);
        repository.replayPendingNotifications();
        List<Notification> posted = posted();
        assertEquals(1, posted.size());
        assertEquals("快件已签收", text(posted.get(0)));
    }

    /**
     * 4039 review (2026-12-08), round 4: HEAD's SF gate for a card without a hold reads the list's finished test too.
     * The signing's card waits on its hold; with the hold gone (a card from before the hold) it goes out with the
     * coarse node the list shows.
     */
    @Test public void anSfCardWithoutAHoldIsReadyWhenTheListShowsTheCoarseNode() throws Exception {
        ExpressItem owner = sfDeliveringWithOlderPicker();
        sources.picker = olderPicker();
        assertEquals(1, check());
        repository.awaitPendingPublications(5_000L);
        settleNotifications();
        repository.saveInterface5(sfFeed(StatusSemantic.COMPLETED, 110L, 110L, "快件已签收"), PHONE);
        repository.awaitPendingPublications(5_000L);
        assertTrue(probe(owner).statusClockUnknown);
        assertEquals(0, posted().size());
        ((ExpressDatabase) ReflectionHelpers.getField(repository, "helper")).getWritableDatabase().delete(
                ExpressDatabase.ROW_LEDGER_TABLE, "owner_row_id=? AND entry=?",
                new String[]{Long.toString(owner.rowId), ExpressRepository.LEDGER_SIGNING_NOTIFICATION});
        repository.replayPendingNotifications();
        List<Notification> posted = posted();
        assertEquals(1, posted.size());
        assertEquals(listed(owner).latestDetail, text(posted.get(0)));
        assertEquals("快件已签收", text(posted.get(0)));
    }

    /**
     * 4039 review (2026-12-08), round 4: the network sources wire each request's budget to the attempt. A source tells
     * the attempt right before its request leaves, and never when its client returns before sending. The clients run on
     * a stub gateway.
     */
    @Test public void theNetworkSourcesTellTheAttemptRightBeforeTheirRequestLeaves() throws Exception {
        java.util.concurrent.atomic.AtomicBoolean dispatched = new java.util.concurrent.atomic.AtomicBoolean();
        List<Boolean> dispatchedAtPost = new ArrayList<>();
        StubGateway.Answer answer = (path, payload) -> {
            dispatchedAtPost.add(dispatched.get());
            return "{\"code\":0}";
        };
        ExpressStatusAlignment.Sources network = ExpressStatusAlignment.network(
                () -> StubGateway.discovery(answer), () -> StubGateway.subscription(answer));
        repository.saveInterface5(zto(StatusSemantic.TRANSIT, 100L, new String[][]{
                {at(100), "快件运输中"}, {at(0), "快件已揽收"}}), PHONE);
        ExpressItem owner = repository.findByWaybill(ZTO, "interface5");
        assertNotNull(owner);
        assertNull(network.accountDetail(context, owner, () -> dispatched.set(true)));
        assertEquals("the account detail told the attempt before its post", List.of(true), dispatchedAtPost);

        dispatched.set(false);
        dispatchedAtPost.clear();
        try {
            network.picker(context, SF, () -> dispatched.set(true));
        } catch (Exception noTrack) {
            // The stub's answer holds no track; only the order of the hook and the post is under test.
        }
        assertEquals("the Picker told the attempt before its post", List.of(true), dispatchedAtPost);

        dispatched.set(false);
        dispatchedAtPost.clear();
        ExpressItem notInterface5 = new ExpressItem(owner.rowId, PHONE, ZTO2, "ZTO", "中通快递",
                StatusSemantic.TRANSIT, "运输中", "快件运输中", at(100), "[]", "", "INTERFACE6", "", 1L, 1L,
                "INTERFACE6", "");
        assertNull(network.accountDetail(context, notInterface5, () -> dispatched.set(true)));
        try {
            network.picker(context, "SF1", () -> dispatched.set(true));
            org.junit.Assert.fail("a number too short is refused before any request");
        } catch (IllegalArgumentException refused) {
            // Expected: the client returns before sending.
        }
        assertTrue("nothing was sent", dispatchedAtPost.isEmpty());
        assertFalse("so the attempt was never told", dispatched.get());
    }

    /**
     * 4039 review (2026-12-08), round 5: consecutive same-clock changes share one plain set. The SF row (Picker
     * 快件到达营业点@20) goes 运输中@110 → 派送中@110 → 已签收@110 with its clock kept. The delivering change's status-keyed attempt
     * (0:DELIVERY|20|20) finished before the signing; after the signing the list shows the coarse 快件已签收 at once, as
     * HEAD's one plain set (110|20|20) does, and keeps it while the signing's own status-keyed claim is in flight.
     */
    @Test public void consecutiveSameClockChangesShareTheirFinishedPlainSet() throws Exception {
        repository.saveInterface5(sfFeed(StatusSemantic.TRANSIT, 110L, 110L, "快件运输中"), PHONE);
        ExpressItem owner = repository.findByWaybill(SF, "interface5");
        assertNotNull(owner);
        repository.saveOwnerManualQueryBatch(owner, repository.captureManualQueryOwner(owner),
                List.of(new ManualQuerySuccess(TimelineSlot.V6_QUERY, olderPicker(), base + 21L * MINUTE, false)),
                PHONE, "interface5");
        settleNotifications();
        repository.saveInterface5(sfFeed(StatusSemantic.DELIVERY, 110L, 110L, "快件派送中"), PHONE);
        settleNotifications();
        assertTrue("the delivering change kept its clock", probe(owner).statusClockUnknown);
        sources.picker = olderPicker();
        assertEquals(1, check());
        repository.awaitPendingPublications(5_000L);
        assertEquals("快件派送中", listed(owner).latestDetail);
        settleNotifications();
        repository.saveInterface5(sfFeed(StatusSemantic.COMPLETED, 110L, 110L, "快件已签收"), PHONE);
        repository.awaitPendingPublications(5_000L);
        assertTrue("the signing kept the clock too", probe(owner).statusClockUnknown);
        assertEquals("the finished plain set shows the coarse signed node", "快件已签收", listed(owner).latestDetail);
        List<String> inFlight = new ArrayList<>();
        sources.duringPicker = () -> {
            inFlight.add(listed(owner).latestDetail);
            return null;
        };
        assertEquals("the signing's status-keyed set is claimed", 1, check());
        assertEquals("the claim keeps the finished plain set", List.of("快件已签收"), inFlight);
    }

    /**
     * 4039 review (2026-12-08), round 5: an R1 marker that cannot be read as text (a BLOB) reads as absent. The list
     * still lists the row and the held SF signing card is not released by it, never quoting the transit node. An
     * unreadable alignment record on the list's path reads as absent too, and the check's next claim replaces it.
     */
    @Test public void anUnreadableMarkerNeitherBreaksTheListNorReleasesTheHeldCard() throws Exception {
        ExpressItem owner = sfDeliveringWithOlderPicker();
        settleNotifications();
        repository.saveInterface5(sfFeed(StatusSemantic.COMPLETED, 110L, 110L, "快件已签收"), PHONE);
        repository.awaitPendingPublications(5_000L);
        assertTrue(probe(owner).statusClockUnknown);
        assertEquals(0, posted().size());
        ledgerBlob(owner, ExpressRepository.LEDGER_STATUS_CLOCK_UNCHANGED);
        assertEquals("the list still shows the row", "快件到达营业点", listed(owner).latestDetail);
        assertFalse("the marker reads as absent", probe(owner).statusClockUnknown);
        repository.replayPendingNotifications();
        assertEquals("the held card is not released", 0, posted().size());

        ledgerBlob(owner, ExpressRepository.LEDGER_STATUS_ALIGNMENT);
        assertEquals("快件到达营业点", listed(owner).latestDetail);
        sources.picker = olderPicker();
        assertEquals("the claim replaces the unreadable record", 1, check());
        repository.awaitPendingPublications(5_000L);
        assertEquals("the finished attempt shows the coarse signed node", "快件已签收", listed(owner).latestDetail);
        assertEquals("the hold still waits", 0, posted().size());
    }

    /** Stores a value that cannot be read as text (a BLOB) as the row's {@code entry}. */
    private void ledgerBlob(ExpressItem owner, String entry) {
        ((ExpressDatabase) ReflectionHelpers.getField(repository, "helper")).getWritableDatabase().execSQL(
                "INSERT OR REPLACE INTO " + ExpressDatabase.ROW_LEDGER_TABLE
                        + "(owner_row_id,entry,value,updated_at) VALUES (?,?,X'00FF7B',0)",
                new Object[]{owner.rowId, entry});
    }

    /** An SF row delivering at 110 (feed 派送中@110, coarse) whose Picker holds the older 快件到达营业点@20. */
    private ExpressItem sfDeliveringWithOlderPicker() throws Exception {
        repository.saveInterface5(sfFeed(StatusSemantic.DELIVERY, 110L, 110L, "快件派送中"), PHONE);
        ExpressItem owner = repository.findByWaybill(SF, "interface5");
        assertNotNull(owner);
        repository.saveOwnerManualQueryBatch(owner, repository.captureManualQueryOwner(owner),
                List.of(new ManualQuerySuccess(TimelineSlot.V6_QUERY, olderPicker(), base + 21L * MINUTE, false)),
                PHONE, "interface5");
        repository.awaitPendingPublications(5_000L);
        return repository.find(owner.rowId);
    }

    private ExpressQueryResult olderPicker() throws Exception {
        return picker(StatusSemantic.TRANSIT, 20L, new String[][]{
                {at(20), "快件到达营业点"}, {at(0), "顺丰速运 已收取快件"}});
    }

    /** The SF account feed: {@code semantic} at {@code statusAtMinutes}, its coarse node {@code detail} at {@code nodeAt}. */
    private ExpressQueryResult sfFeed(StatusSemantic semantic, long statusAtMinutes, long nodeAtMinutes, String detail)
            throws Exception {
        return new ExpressQueryResult(SF, "SF", "顺丰速运", semantic, base + statusAtMinutes * MINUTE,
                at(nodeAtMinutes), detail,
                tracks(new String[][]{{at(nodeAtMinutes), detail}, {at(0), "顺丰速运 已收取快件"}}),
                "", PHONE, "interface5", "", "", "ShunFeng")
                .withWorkerStatus(structured(semantic, base + statusAtMinutes * MINUTE));
    }

    private ExpressItem listed(ExpressItem owner) {
        for (ExpressItem row : repository.listVisible("interface5")) {
            if (row.rowId == owner.rowId) return row;
        }
        throw new AssertionError("the row is not listed");
    }

    private int check() {
        return check("interface5");
    }

    private ExpressQueryResult zto(StatusSemantic semantic, long statusAtMinutes, String[][] nodes) throws Exception {
        return new ExpressQueryResult(ZTO, "ZTO", "中通快递", semantic, base + statusAtMinutes * MINUTE,
                nodes[0][0], nodes[0][1], tracks(nodes), "", PHONE, "interface5", "", "", "ZhongTong")
                .withWorkerStatus(structured(semantic, base + statusAtMinutes * MINUTE));
    }

    /** The forced account detail's answer for the signed ZTO row: signed at the given time, with the given nodes. */
    private ExpressQueryResult ztoQuery(long statusAtMinutes, String[][] nodes) throws Exception {
        return new ExpressQueryResult(ZTO, "ZTO", "中通快递", StatusSemantic.COMPLETED,
                base + statusAtMinutes * MINUTE, nodes[0][0], nodes[0][1], tracks(nodes), "", PHONE,
                TimelineSlot.V5_QUERY, "", "", "ZhongTong")
                .withWorkerStatus(structured(StatusSemantic.COMPLETED, base + statusAtMinutes * MINUTE));
    }

    /** Moves the row's alignment record past the ordinary interval. */
    private void elapseInterval(ExpressItem owner) throws Exception {
        JSONObject record = new JSONObject(repository.ledgerValue(owner.rowId,
                ExpressRepository.LEDGER_STATUS_ALIGNMENT));
        record.put("lastAt", System.currentTimeMillis() - 16L * MINUTE);
        assertTrue(repository.claimLedger(owner.rowId, ExpressRepository.LEDGER_STATUS_ALIGNMENT, record.toString()));
    }

    /** Moves the signing card's last unsent round past the ordinary interval. */
    private void rewindUnsent(ExpressItem owner) throws Exception {
        String value = repository.ledgerValue(owner.rowId, ExpressRepository.LEDGER_SIGNING_NOTIFICATION);
        if (value.isEmpty()) return;
        JSONObject hold = new JSONObject(value);
        hold.put("unsentAt", System.currentTimeMillis() - 16L * MINUTE);
        assertTrue(repository.claimLedger(owner.rowId, ExpressRepository.LEDGER_SIGNING_NOTIFICATION, hold.toString()));
    }

    private int unsent(ExpressItem owner) throws Exception {
        return new JSONObject(repository.ledgerValue(owner.rowId,
                ExpressRepository.LEDGER_SIGNING_NOTIFICATION)).getInt("unsent");
    }

    private void settleNotifications() {
        repository.awaitPendingPublications(5_000L);
        context.getSystemService(NotificationManager.class).cancelAll();
    }

    private List<Notification> posted() {
        return Shadows.shadowOf(context.getSystemService(NotificationManager.class)).getAllNotifications();
    }

    private static String text(Notification notification) {
        return notification.extras.getCharSequence(Notification.EXTRA_TEXT).toString().replace("​", "");
    }

    private int check(String binding) {
        return ExpressStatusAlignment.check(context, repository, binding, () -> false, sources);
    }

    private ExpressQueryResult shunFengFeed(long signedAtMinutes) throws Exception {
        return new ExpressQueryResult(SF, "SF", "顺丰速运", StatusSemantic.COMPLETED,
                base + signedAtMinutes * MINUTE, at(signedAtMinutes), "快件已签收",
                tracks(new String[][]{{at(signedAtMinutes), "快件已签收"}, {at(0), "顺丰速运 已收取快件"}}),
                "", PHONE, "interface5", "", "", "ShunFeng")
                .withWorkerStatus(structured(StatusSemantic.COMPLETED, base + signedAtMinutes * MINUTE));
    }

    private ExpressItem signedShunFengWithOlderPicker() throws Exception {
        repository.saveInterface5(shunFengFeed(110L), PHONE);
        ExpressItem owner = repository.findByWaybill(SF, "interface5");
        assertNotNull(owner);
        repository.saveOwnerManualQueryBatch(owner, repository.captureManualQueryOwner(owner),
                List.of(new ManualQuerySuccess(TimelineSlot.V6_QUERY,
                        picker(StatusSemantic.TRANSIT, 20L, new String[][]{
                                {at(20), "快件到达营业点"}, {at(0), "顺丰速运 已收取快件"}}),
                        base + 21L * MINUTE, false)), PHONE, "interface5");
        return repository.find(owner.rowId);
    }

    private ExpressQueryResult picker(StatusSemantic semantic, long statusAtMinutes, String[][] nodes)
            throws Exception {
        return new ExpressQueryResult(SF, "SF", "顺丰速运", semantic, base + statusAtMinutes * MINUTE,
                nodes[0][0], nodes[0][1], tracks(nodes), "", PHONE, TimelineSlot.V6_QUERY, "", "", "")
                .withManualStatusEvidence(semantic.label, true);
    }

    private String at(long minutes) {
        SimpleDateFormat format = new SimpleDateFormat("yyyy-MM-dd HH:mm:ss", Locale.ROOT);
        format.setTimeZone(TimeZone.getTimeZone("Asia/Shanghai"));
        return format.format(new Date(base + minutes * MINUTE));
    }

    private static WorkerStatusProjection structured(StatusSemantic semantic, long eventAtMs) throws Exception {
        return WorkerStatusProjection.read(new JSONObject()
                .put("normalizedStatus", new JSONObject().put("version", 1)
                        .put("scope", "SHIPMENT").put("semantic", semantic.name())
                        .put("code", "SERVER_ENUM").put("text", semantic.label).put("priority", 0)
                        .put("eventAtMs", eventAtMs).put("structured", true)));
    }

    private static String tracks(String[][] nodes) throws Exception {
        JSONArray value = new JSONArray();
        for (String[] node : nodes) value.put(new JSONObject().put("time", node[0]).put("context", node[1]));
        return value.toString();
    }

    private static String logs() {
        List<String> lines = new ArrayList<>();
        for (ShadowLog.LogItem item : ShadowLog.getLogsForTag("PipiExpress")) lines.add(item.msg);
        return String.join("\n", lines);
    }

    private static int count(String text, String needle) {
        int count = 0;
        for (int index = text.indexOf(needle); index >= 0; index = text.indexOf(needle, index + 1)) count++;
        return count;
    }

    private static final class FakeSources implements ExpressStatusAlignment.Sources {
        int accountDetails;
        int pickers;
        ExpressQueryResult picker;
        /** The account detail's answers, one per request; null once they run out. */
        final java.util.ArrayDeque<ExpressQueryResult> details = new java.util.ArrayDeque<>();
        /** Runs while the account detail request is in flight (a list sync that lands meanwhile); null for none. */
        java.util.concurrent.Callable<Void> duringAccountDetail;
        /** Runs while the Picker request is in flight; null for none. */
        java.util.concurrent.Callable<Void> duringPicker;
        /** False: each source returns before its request leaves (an early return inside the client). */
        boolean sends = true;

        @Override public ExpressQueryResult accountDetail(Context context, ExpressItem row, Runnable dispatched)
                throws Exception {
            if (sends) dispatched.run();
            return accountDetail(context, row);
        }

        @Override public ExpressQueryResult picker(Context context, String waybill, Runnable dispatched)
                throws Exception {
            if (sends) dispatched.run();
            return picker(context, waybill);
        }

        @Override public ExpressQueryResult accountDetail(Context context, ExpressItem row) throws Exception {
            accountDetails++;
            if (duringAccountDetail != null) duringAccountDetail.call();
            return details.poll();
        }

        @Override public ExpressQueryResult picker(Context context, String waybill) throws Exception {
            pickers++;
            if (duringPicker != null) duringPicker.call();
            return picker;
        }
    }
}

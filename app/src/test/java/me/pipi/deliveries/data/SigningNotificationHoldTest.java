package me.pipi.deliveries.data;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;

import android.app.Application;
import android.app.Notification;
import android.app.NotificationManager;
import android.content.Context;

import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.TimeZone;

import me.pipi.deliveries.model.ExpressItem;
import me.pipi.deliveries.model.ExpressQueryResult;
import me.pipi.deliveries.model.ManualQuerySuccess;
import me.pipi.deliveries.model.StatusSemantic;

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

/**
 * Owner 2026-12-08 (4039, 「建议都采纳」 at 20:52, option `四端一起改`): a status change that keeps its status time counts as an
 * unknown status time for alignment, and a signing notification of any source waits for a node newer than the headline
 * before the signing, falling back to the current headline after three finished forced refreshes. Synthetic parcels
 * only.
 */
@RunWith(RobolectricTestRunner.class)
@Config(sdk = 31, manifest = Config.NONE, application = Application.class)
@SQLiteMode(SQLiteMode.Mode.NATIVE)
public final class SigningNotificationHoldTest {
    private static final String PHONE = "13800000006";
    private static final String ZTO = "ZT1000000000066";
    private static final String CAINIAO = "YT1000000000066";
    private static final String SF = "SF1000000000066";
    private static final String ZTO_UNTIMED = "ZT1000000000067";
    private static final long MINUTE = 60_000L;

    private Context context;
    private ExpressDatabase database;
    private ExpressRepository repository;
    private long base;

    @Before public void setUp() {
        context = RuntimeEnvironment.getApplication();
        context.deleteDatabase(ExpressDatabase.DATABASE);
        context.getSharedPreferences("deliveries_repository_migrations", 0).edit().clear().commit();
        // The alignment check walks only the selected interface's list: these rows are interface 5 (备用接口).
        context.getSharedPreferences("express_account_source", 0).edit()
                .putString("active_interface", "v5").commit();
        database = new ExpressDatabase(context);
        repository = new ExpressRepository(context, database);
        repository.bindPhoneLocally(PHONE, "interface5");
        repository.bindPhoneLocally(PHONE, "interface6");
        base = (System.currentTimeMillis() - 180L * MINUTE) / 1000L * 1000L;
        manager().cancelAll();
    }

    @After public void tearDown() {
        database.close();
        context.deleteDatabase(ExpressDatabase.DATABASE);
    }

    /**
     * The 4039 shape: a non-SF row goes from delivering to signed with the same status time, and its headline is the
     * untyped delivering node at that time. Without the rule the row was three-state frozen and the card quoted the
     * delivering node at once.
     */
    @Test public void aSigningThatKeepsItsClockIsOutOfStepAndWaitsForThreeFinishedRefreshes() throws Exception {
        ExpressItem owner = signedWithUnchangedClock();
        ExpressRepository.StatusAlignmentProbe probe = probe(owner.rowId, "interface5");
        assertTrue(probe.statusClockUnknown);
        assertEquals("the shown status time is kept", base + 100L * MINUTE, probe.statusAt);
        assertEquals(base + 100L * MINUTE, repository.find(owner.rowId).statusEventTime);
        String times = ExpressRepository.alignmentTimes(probe);
        assertTrue("an unknown clock is keyed by its status", times.startsWith("0:COMPLETED|"));
        assertTrue("the unknown clock does not lift the freeze for ordinary refreshes", repository.signedFrozen(owner));
        assertEquals("the signing card waits", 0, manager().getActiveNotifications().length);

        database.close();
        database = new ExpressDatabase(context);
        repository = new ExpressRepository(context, database);
        repository.replayPendingNotifications();
        assertEquals("a new process keeps the hold", 0, manager().getActiveNotifications().length);

        long now = System.currentTimeMillis();
        Map<String, Long> before = repository.statusAlignmentEvidence(owner);
        for (int attempt = 0; attempt < 3; attempt++) {
            assertEquals(0, manager().getActiveNotifications().length);
            assertTrue(repository.beginStatusAlignment(owner, times, now + attempt * 15L * MINUTE));
            repository.finishStatusAlignment(owner, times, before);
        }
        List<Notification> posted = Shadows.shadowOf(manager()).getAllNotifications();
        assertEquals("the third finished refresh releases the current headline", 1, posted.size());
        assertEquals("express_completed", posted.get(0).getChannelId());
        assertEquals("快件派送中", text(posted.get(0)));
        assertFalse("the set is spent", repository.beginStatusAlignment(owner, times, now + 60L * MINUTE));
        assertEquals("", repository.ledgerValue(owner.rowId, ExpressRepository.LEDGER_SIGNING_NOTIFICATION));
        repository.replayPendingNotifications();
        assertEquals(1, Shadows.shadowOf(manager()).getAllNotifications().size());
    }

    /** The forced account detail brings the signing node: the card goes out quoting it. */
    @Test public void aNodeNewerThanTheHeadlineBeforeTheSigningReleasesTheCard() throws Exception {
        ExpressItem owner = signedWithUnchangedClock();
        assertEquals(0, manager().getActiveNotifications().length);
        assertTrue(repository.saveInterface5Query(query(new String[][]{
                {at(104), "快件已签收"}, {at(100), "快件派送中"}, {at(0), "快件已揽收"}}), owner,
                repository.bindingGeneration(PHONE, "interface5")));
        List<Notification> posted = Shadows.shadowOf(manager()).getAllNotifications();
        assertEquals(1, posted.size());
        assertEquals("快件已签收", text(posted.get(0)));
        assertFalse("the newer node ends the unknown clock",
                probe(owner.rowId, "interface5").statusClockUnknown);
    }

    /**
     * 4039 review (2026-12-08), amendment to the owner's R2 hold: a signing two minutes after an untyped 派送中 headline
     * is aligned (within five minutes, no unchanged clock) and signed-frozen, yet its card waits for a newer node; the
     * waiting card makes the row due, and the newer node releases it quoting that node.
     */
    @Test public void aSigningCloseToAnUntypedHeadlineWaitsForItsNewerNode() throws Exception {
        ExpressItem owner = signedTwoMinutesAfterTheHeadline();
        ExpressRepository.StatusAlignmentProbe probe = probe(owner.rowId, "interface5");
        assertFalse("the status time moved: no unchanged-clock marker", probe.statusClockUnknown);
        assertTrue("ordinary per-row work stays frozen", repository.signedFrozen(owner));
        assertTrue(repository.signingAwaitsNode(owner));
        assertEquals("the card waits although the times agree", 0, manager().getActiveNotifications().length);

        assertTrue(repository.saveInterface5Query(query(102L, new String[][]{
                {at(103), "快件已签收"}, {at(100), "快件派送中"}, {at(0), "快件已揽收"}}), owner,
                repository.bindingGeneration(PHONE, "interface5")));
        List<Notification> posted = Shadows.shadowOf(manager()).getAllNotifications();
        assertEquals(1, posted.size());
        assertEquals("快件已签收", text(posted.get(0)));
        assertFalse(repository.signingAwaitsNode(repository.find(owner.rowId)));
    }

    /** The same row without a newer node: the third finished forced refresh sends the card with the current headline. */
    @Test public void aSigningCloseToAnUntypedHeadlineFallsBackAfterThreeFinishedRefreshes() throws Exception {
        ExpressItem owner = signedTwoMinutesAfterTheHeadline();
        String times = ExpressRepository.alignmentTimes(probe(owner.rowId, "interface5"));
        assertTrue(times, times.startsWith((base + 102L * MINUTE) + "|"));
        long now = System.currentTimeMillis();
        Map<String, Long> before = repository.statusAlignmentEvidence(owner);
        for (int attempt = 0; attempt < 3; attempt++) {
            assertEquals(0, manager().getActiveNotifications().length);
            assertTrue(repository.beginStatusAlignment(owner, times, now + attempt * 15L * MINUTE));
            repository.finishStatusAlignment(owner, times, before);
        }
        List<Notification> posted = Shadows.shadowOf(manager()).getAllNotifications();
        assertEquals(1, posted.size());
        assertEquals("express_completed", posted.get(0).getChannelId());
        assertEquals("快件派送中", text(posted.get(0)));
        assertFalse(repository.signingAwaitsNode(repository.find(owner.rowId)));
    }

    /**
     * 4039 review (2026-12-08), amendment, SF gap: the October 15 SF gate used to keep a signing pending while no
     * request was ever dispatched. It now follows the shared fallback, so three due rounds without a request send it
     * with the current headline, as for any other source.
     */
    @Test public void anSfSigningWithoutADispatchedRefreshFollowsTheSharedFallback() throws Exception {
        repository.saveInterface5(sfFeed(StatusSemantic.TRANSIT, 20L, "快件到达营业点"), PHONE);
        ExpressItem owner = repository.findByWaybill(SF, "interface5");
        assertNotNull(owner);
        ExpressQueryResult picker = new ExpressQueryResult(SF, "SF", "顺丰速运", StatusSemantic.TRANSIT,
                base + 20L * MINUTE, at(20), "快件到达营业点",
                StatusAlignmentPresentationTest.tracks(new String[][]{
                        {at(20), "快件到达营业点"}, {at(0), "顺丰速运 已收取快件"}}),
                "", PHONE, TimelineSlot.V6_QUERY, "", "", "").withManualStatusEvidence("运输中", true);
        repository.saveOwnerManualQueryBatch(owner, repository.captureManualQueryOwner(owner),
                List.of(new ManualQuerySuccess(TimelineSlot.V6_QUERY, picker, base + 21L * MINUTE, false)),
                PHONE, "interface5");
        manager().cancelAll();
        repository.saveInterface5(sfFeed(StatusSemantic.COMPLETED, 110L, "快件已签收"), PHONE);
        owner = repository.find(owner.rowId);
        assertTrue(repository.signingAwaitsNode(owner));
        repository.recordSigningRefreshUnsent(owner);
        rewindUnsent(owner);
        repository.recordSigningRefreshUnsent(owner);
        assertEquals("two rounds without a request keep it pending", 0, manager().getActiveNotifications().length);
        rewindUnsent(owner);
        repository.recordSigningRefreshUnsent(owner);
        List<Notification> posted = Shadows.shadowOf(manager()).getAllNotifications();
        assertEquals(1, posted.size());
        assertEquals("express_completed", posted.get(0).getChannelId());
    }

    /**
     * 4039 review (2026-12-08), coordinator rule A: an unknown status clock (the owner's R1) is keyed by its status, so
     * a same-clock signing after a same-clock 运输中 → 派送中 change whose set is spent gets its own three refreshes; the
     * attempts spent before the signing never count toward its card.
     */
    @Test public void aSameClockSigningAfterASpentSameClockChangeGetsItsOwnThreeRefreshes() throws Exception {
        String[][] nodes = {{at(100), "快件派送中"}, {at(0), "快件已揽收"}};
        repository.saveInterface5(feed(StatusSemantic.TRANSIT, 100L, nodes), PHONE);
        ExpressItem owner = repository.findByWaybill(ZTO, "interface5");
        assertNotNull(owner);
        repository.saveInterface5(feed(StatusSemantic.DELIVERY, 100L, nodes), PHONE);
        owner = repository.find(owner.rowId);
        String delivering = ExpressRepository.alignmentTimes(probe(owner.rowId, "interface5"));
        assertTrue(delivering, delivering.startsWith("0:DELIVERY|"));
        long now = System.currentTimeMillis();
        Map<String, Long> before = repository.statusAlignmentEvidence(owner);
        for (int attempt = 0; attempt < 3; attempt++) {
            assertTrue(repository.beginStatusAlignment(owner, delivering, now + attempt * 15L * MINUTE));
            repository.finishStatusAlignment(owner, delivering, before);
        }
        assertFalse("the 派送中 set is spent", repository.statusAlignmentDue(owner, delivering, now + 60L * MINUTE));
        manager().cancelAll();

        repository.saveInterface5(feed(StatusSemantic.COMPLETED, 100L, nodes), PHONE);
        owner = repository.find(owner.rowId);
        String signed = ExpressRepository.alignmentTimes(probe(owner.rowId, "interface5"));
        assertTrue(signed, signed.startsWith("0:COMPLETED|"));
        assertTrue("the signing has a set of its own", repository.statusAlignmentDue(owner, signed, now));
        assertTrue(repository.signingAwaitsNode(owner));
        assertEquals("the spent 派送中 set does not release the card", 0, manager().getActiveNotifications().length);
        before = repository.statusAlignmentEvidence(owner);
        for (int attempt = 0; attempt < 3; attempt++) {
            assertEquals(0, manager().getActiveNotifications().length);
            assertTrue(repository.beginStatusAlignment(owner, signed, now + (4 + attempt) * 15L * MINUTE));
            repository.finishStatusAlignment(owner, signed, before);
        }
        List<Notification> posted = Shadows.shadowOf(manager()).getAllNotifications();
        assertEquals("its own third refresh releases it", 1, posted.size());
        assertEquals("express_completed", posted.get(0).getChannelId());
        assertEquals("快件派送中", text(posted.get(0)));
    }

    /**
     * 4039 review (2026-12-08), R1 per-status budget (third-round amendment, Pipi re-review: a status that comes back at
     * the same clock never regains its attempts). Pipi's shape, 派送中 → 待取件 → 派送中 at one clock, does not arise on a
     * Lite row: one owner's status only rises at a clock, and 派送中 ↔ 待取件 needs a later clock
     * ({@code ExpressSourcePolicy.shouldApplyState}). So the spent 派送中 set stays the row's set and stays spent; a
     * later clock is new plain times and starts over.
     */
    @Test public void aSameClockPickupAfterASpentDeliveryIsNotTakenAndTheSetStaysSpent() throws Exception {
        String[][] nodes = {{at(100), "快件派送中"}, {at(0), "快件已揽收"}};
        repository.saveInterface5(feed(StatusSemantic.TRANSIT, 100L, nodes), PHONE);
        ExpressItem owner = repository.findByWaybill(ZTO, "interface5");
        assertNotNull(owner);
        repository.saveInterface5(feed(StatusSemantic.DELIVERY, 100L, nodes), PHONE);
        owner = repository.find(owner.rowId);
        String delivering = ExpressRepository.alignmentTimes(probe(owner.rowId, "interface5"));
        assertTrue(delivering, delivering.startsWith("0:DELIVERY|"));
        long now = System.currentTimeMillis();
        Map<String, Long> before = repository.statusAlignmentEvidence(owner);
        for (int attempt = 0; attempt < 3; attempt++) {
            assertTrue(repository.beginStatusAlignment(owner, delivering, now + attempt * 15L * MINUTE));
            repository.finishStatusAlignment(owner, delivering, before, false);
        }

        repository.saveInterface5(feed(StatusSemantic.WAITING_PICKUP, 100L, nodes), PHONE);
        owner = repository.find(owner.rowId);
        assertEquals("a same-clock 待取件 is not taken", StatusSemantic.DELIVERY, owner.semantic);
        assertEquals(delivering, ExpressRepository.alignmentTimes(probe(owner.rowId, "interface5")));
        assertFalse(repository.statusAlignmentDue(owner, delivering, now + 60L * MINUTE));
        assertTrue(repository.statusAlignmentSpent(owner, delivering));

        repository.saveInterface5(feed(StatusSemantic.WAITING_PICKUP, 110L, new String[][]{
                {at(110), "快件已存放至驿站，请凭取件码领取"}, {at(100), "快件派送中"}, {at(0), "快件已揽收"}}), PHONE);
        owner = repository.find(owner.rowId);
        assertEquals(StatusSemantic.WAITING_PICKUP, owner.semantic);
        String later = ExpressRepository.alignmentTimes(probe(owner.rowId, "interface5"));
        assertFalse(later, later.equals(delivering));
        assertTrue("a later clock starts over", repository.beginStatusAlignment(owner, later, now + 60L * MINUTE));
    }

    /**
     * 4039 review (2026-12-08), R1 per-status budget (Pipi re-review: the plain set behaves the same way after a marked
     * set). 运输中 spends the plain set of clock T; 派送中 at the same clock claims its status-keyed set once; the plain
     * set again (the same S, H and D, a set the claim takes for the probe) stays spent. Before the fix the single
     * record forgot the plain set's attempts once the marked set was claimed.
     */
    @Test public void thePlainSetAfterAMarkedSetOfTheSameClockNeverRegainsItsAttempts() throws Exception {
        String[][] nodes = {{at(100), "快件派送中"}, {at(0), "快件已揽收"}};
        repository.saveInterface5(feed(StatusSemantic.TRANSIT, 100L, nodes), PHONE);
        ExpressItem owner = repository.findByWaybill(ZTO, "interface5");
        assertNotNull(owner);
        ExpressRepository.StatusAlignmentProbe probe = probe(owner.rowId, "interface5");
        assertFalse(probe.statusClockUnknown);
        String plain = ExpressRepository.alignmentTimes(probe);
        assertEquals(plain, ExpressRepository.plainAlignmentTimes(probe));
        long now = System.currentTimeMillis();
        Map<String, Long> before = repository.statusAlignmentEvidence(owner);
        for (int attempt = 0; attempt < 3; attempt++) {
            assertTrue(repository.beginStatusAlignment(owner, plain, now + attempt * 15L * MINUTE));
            repository.finishStatusAlignment(owner, plain, before, false);
        }

        repository.saveInterface5(feed(StatusSemantic.DELIVERY, 100L, nodes), PHONE);
        owner = repository.find(owner.rowId);
        probe = probe(owner.rowId, "interface5");
        String delivering = ExpressRepository.alignmentTimes(probe);
        assertTrue(delivering, delivering.startsWith("0:DELIVERY|"));
        assertEquals("the same plain times", plain, ExpressRepository.plainAlignmentTimes(probe));
        assertTrue("派送中 has a budget of its own",
                repository.beginStatusAlignment(owner, delivering, now + 60L * MINUTE));
        repository.finishStatusAlignment(owner, delivering, repository.statusAlignmentEvidence(owner), false);

        assertFalse("the plain set stays spent",
                repository.statusAlignmentDue(owner, plain, now + 120L * MINUTE));
        assertFalse(repository.beginStatusAlignment(owner, plain, now + 120L * MINUTE));
        assertTrue(repository.statusAlignmentSpent(owner, plain));

        for (int attempt = 0; attempt < 2; attempt++) {
            assertTrue("派送中 keeps its one attempt",
                    repository.beginStatusAlignment(owner, delivering, now + (9 + attempt) * 15L * MINUTE));
            repository.finishStatusAlignment(owner, delivering, repository.statusAlignmentEvidence(owner), false);
        }
        assertFalse("and has two more, not three",
                repository.beginStatusAlignment(owner, delivering, now + 12L * 15L * MINUTE));
        assertFalse("the plain set is still spent", repository.statusAlignmentDue(owner, plain, now + 13L * 15L * MINUTE));

        String[][] later = {{at(110), "快件派送中"}, {at(100), "快件派送中"}, {at(0), "快件已揽收"}};
        repository.saveInterface5(feed(StatusSemantic.DELIVERY, 110L, later), PHONE);
        owner = repository.find(owner.rowId);
        String moved = ExpressRepository.alignmentTimes(probe(owner.rowId, "interface5"));
        assertFalse(moved, moved.equals(plain) || moved.equals(delivering));
        assertTrue("new plain times reset the progress",
                repository.beginStatusAlignment(owner, moved, now + 13L * 15L * MINUTE));
    }

    /**
     * 4039 review (2026-12-08), round 11 (L1, the round-10 review's probe D1): a claim of times that are none of the
     * row's current sets (read before the row changed) is refused, and never resets the progress of the current sets:
     * the spent 派送中 set of clock T gets no further attempts.
     */
    @Test public void aStaleSetIsNotClaimedAndKeepsTheCurrentSetsSpent() throws Exception {
        String[][] nodes = {{at(100), "快件派送中"}, {at(0), "快件已揽收"}};
        repository.saveInterface5(feed(StatusSemantic.TRANSIT, 100L, nodes), PHONE);
        repository.saveInterface5(feed(StatusSemantic.DELIVERY, 100L, nodes), PHONE);
        ExpressItem owner = repository.findByWaybill(ZTO, "interface5");
        ExpressRepository.StatusAlignmentProbe probe = probe(owner.rowId, "interface5");
        String delivering = ExpressRepository.alignmentTimes(probe);
        assertTrue(delivering, delivering.startsWith("0:DELIVERY|"));
        String plain = ExpressRepository.plainAlignmentTimes(probe);
        long now = System.currentTimeMillis();
        for (int attempt = 0; attempt < 3; attempt++) {
            assertTrue(repository.beginStatusAlignment(owner, delivering, now + attempt * 16L * MINUTE));
        }
        assertTrue(repository.beginStatusAlignment(owner, plain, now + 4L * 16L * MINUTE));

        assertFalse("a stale set is refused", repository.statusAlignmentDue(owner, "1|2|3", now + 5L * 16L * MINUTE));
        assertFalse(repository.beginStatusAlignment(owner, "1|2|3", now + 5L * 16L * MINUTE));
        for (int attempt = 0; attempt < 3; attempt++) {
            assertFalse("the 派送中 set stays spent",
                    repository.beginStatusAlignment(owner, delivering, now + (6 + attempt) * 16L * MINUTE));
        }
        assertTrue(repository.statusAlignmentSpent(owner, delivering));
    }

    /**
     * 4039 review (2026-12-08), coordinator rule B, reading the owner's R2 hold (`等轨迹里出现比签收前头条更新的节点再发`): a Picker
     * package behind a timed v5 feed never moves the list headline, yet its newer node releases the card, which quotes
     * it — the node typed as signed before a newer untyped one. The list keeps its headline.
     */
    @Test public void aNewerNodeInAnyStoredTimelineReleasesTheCardQuotingIt() throws Exception {
        ExpressItem owner = signedWithUnchangedClock();
        assertEquals(0, manager().getActiveNotifications().length);
        JSONArray nodes = new JSONArray()
                .put(new JSONObject().put("time", at(106)).put("context", "快递员已回访"))
                .put(new JSONObject().put("time", at(104)).put("context", "您的快件已签收，感谢使用")
                        .put("status", "SIGNED"))
                .put(new JSONObject().put("time", at(100)).put("context", "快件派送中"))
                .put(new JSONObject().put("time", at(0)).put("context", "快件已揽收"));
        ExpressQueryResult picker = new ExpressQueryResult(ZTO, "ZTO", "中通快递", StatusSemantic.COMPLETED,
                base + 104L * MINUTE, at(106), "快递员已回访", nodes.toString(), "", PHONE, TimelineSlot.V6_QUERY,
                "", "", "").withManualStatusEvidence("已签收", true);
        repository.saveOwnerManualQueryBatch(owner, repository.captureManualQueryOwner(owner),
                List.of(new ManualQuerySuccess(TimelineSlot.V6_QUERY, picker, base + 107L * MINUTE, false)),
                PHONE, "interface5");
        repository.replayPendingNotifications();
        assertEquals("the list keeps its headline", "快件派送中", repository.find(owner.rowId).latestDetail);
        List<Notification> posted = Shadows.shadowOf(manager()).getAllNotifications();
        assertEquals(1, posted.size());
        assertEquals("express_completed", posted.get(0).getChannelId());
        assertEquals("您的快件已签收，感谢使用", text(posted.get(0)));
        assertFalse(repository.signingAwaitsNode(repository.find(owner.rowId)));
    }

    /**
     * Owner 2026-12-08 (4039, rule N; 「采纳」 at 22:40, option `同一时间、排在旧头条前面的也算`), what counts as newer, rule (b): a 签收
     * node at the same minute as the 派送中 headline before the signing, placed ahead of it in the same timeline, releases
     * the card at once and is quoted. It also ends the unchanged-clock marker, by the same test.
     */
    @Test public void aSameMinuteNodeAheadOfTheOldHeadlineReleasesTheCardAtOnce() throws Exception {
        repository.saveInterface5(feed(StatusSemantic.DELIVERY, 100L, new String[][]{
                {at(100), "快件派送中"}, {at(0), "快件已揽收"}}), PHONE);
        ExpressItem owner = repository.findByWaybill(ZTO, "interface5");
        assertNotNull(owner);
        manager().cancelAll();
        repository.saveInterface5(feed(StatusSemantic.COMPLETED, 100L, new String[][]{
                {at(100), "快件已签收"}, {at(100), "快件派送中"}, {at(0), "快件已揽收"}}), PHONE);
        List<Notification> posted = Shadows.shadowOf(manager()).getAllNotifications();
        assertEquals(1, posted.size());
        assertEquals("express_completed", posted.get(0).getChannelId());
        assertEquals("快件已签收", text(posted.get(0)));
        assertFalse(probe(owner.rowId, "interface5").statusClockUnknown);
    }

    /** Rule (b) the other way: the same-minute node behind the old headline in its timeline is not newer. */
    @Test public void aSameMinuteNodeBehindTheOldHeadlineDoesNotRelease() throws Exception {
        repository.saveInterface5(feed(StatusSemantic.DELIVERY, 100L, new String[][]{
                {at(100), "快件派送中"}, {at(0), "快件已揽收"}}), PHONE);
        ExpressItem owner = repository.findByWaybill(ZTO, "interface5");
        assertNotNull(owner);
        manager().cancelAll();
        repository.saveInterface5(feed(StatusSemantic.COMPLETED, 100L, new String[][]{
                {at(100), "快件派送中"}, {at(100), "快件已签收"}, {at(0), "快件已揽收"}}), PHONE);
        owner = repository.find(owner.rowId);
        assertEquals("快件派送中", owner.latestDetail);
        assertEquals(0, manager().getActiveNotifications().length);
        assertTrue(repository.signingAwaitsNode(owner));
        assertTrue(probe(owner.rowId, "interface5").statusClockUnknown);
    }

    /**
     * Rule (b) needs the old headline node in the same timeline: a reworded node at the same time that only another
     * timeline holds (here the v5 detail) is not newer.
     */
    @Test public void aRewordedSameTimeNodeOnlyInAnotherTimelineDoesNotRelease() throws Exception {
        ExpressItem owner = signedWithUnchangedClock();
        assertTrue(repository.saveInterface5Query(query(new String[][]{
                {at(100), "派件中，请保持电话畅通"}, {at(0), "快件已揽收"}}), owner,
                repository.bindingGeneration(PHONE, "interface5")));
        repository.replayPendingNotifications();
        assertEquals(0, manager().getActiveNotifications().length);
        assertTrue(repository.signingAwaitsNode(repository.find(owner.rowId)));
        assertTrue(probe(owner.rowId, "interface5").statusClockUnknown);
    }

    /**
     * 4039 review (2026-12-08), second round: the alignment check walks only the selected interface's list. A held card
     * whose row that list does not show can no longer be force-refreshed, so it goes out with its current headline —
     * the October 15 SF gate included. (Lite's lists show an automatically owned row under either interface, and the
     * check walks it there; the rows here have no ownership record, so only their own interface's list shows them.)
     */
    @Test public void aCardOfARowTheSelectedListDoesNotShowIsReleased() throws Exception {
        ExpressItem owner = signedWithUnchangedClock();
        repository.saveInterface5(sfFeed(StatusSemantic.TRANSIT, 20L, "快件到达营业点"), PHONE);
        ExpressItem sf = repository.findByWaybill(SF, "interface5");
        assertNotNull(sf);
        manager().cancelAll();
        repository.saveInterface5(sfFeed(StatusSemantic.COMPLETED, 110L, "快件已签收"), PHONE);
        assertTrue(repository.signingAwaitsNode(repository.find(sf.rowId)));
        database.getWritableDatabase().delete(ExpressDatabase.AUTOMATIC_OWNERSHIP_TABLE, null, null);
        for (ExpressRepository.StatusAlignmentProbe shown : repository.statusAlignmentProbes("interface6")) {
            assertTrue("the 主接口 list does not show them", shown.row.rowId != owner.rowId && shown.row.rowId != sf.rowId);
        }
        repository.replayPendingNotifications();
        assertEquals("both wait while 备用接口 is selected", 0, manager().getActiveNotifications().length);

        context.getSharedPreferences("express_account_source", 0).edit()
                .putString("active_interface", "v6").commit();
        repository.replayPendingNotifications();
        List<Notification> posted = Shadows.shadowOf(manager()).getAllNotifications();
        assertEquals(2, posted.size());
        java.util.Set<String> texts = new java.util.HashSet<>();
        for (Notification notification : posted) {
            assertEquals("express_completed", notification.getChannelId());
            texts.add(text(notification));
        }
        assertTrue(texts.toString(), texts.contains("快件派送中"));
        assertEquals("", repository.ledgerValue(owner.rowId, ExpressRepository.LEDGER_SIGNING_NOTIFICATION));
        assertEquals("", repository.ledgerValue(sf.rowId, ExpressRepository.LEDGER_SIGNING_NOTIFICATION));
    }

    /**
     * 4039 review (2026-12-08), second round, every client: R1 needs a clock that really stayed (the same positive
     * time). A status that loses its time (100 → 0) or never had one (0 → 0) is not R1; its signing card is still held
     * by R2.
     */
    @Test public void aLostOrMissingStatusTimeIsNotAnUnchangedClock() throws Exception {
        String[][] nodes = {{at(100), "快件派送中"}, {at(0), "快件已揽收"}};
        repository.saveInterface5(feed(StatusSemantic.DELIVERY, 100L, nodes), PHONE);
        ExpressItem delivering = repository.findByWaybill(ZTO, "interface5");
        assertNotNull(delivering);
        assertEquals(base + 100L * MINUTE, delivering.statusEventTime);
        android.database.sqlite.SQLiteDatabase db = database.getWritableDatabase();
        assertEquals("the same positive time is R1", "COMPLETED", new JSONObject(stageClockChange(
                db, delivering, delivering.withDisplayStatus(StatusSemantic.COMPLETED, delivering.statusEventTime)))
                .getString("status"));
        assertEquals("100 → 0 is not", "", stageClockChange(
                db, delivering, delivering.withDisplayStatus(StatusSemantic.COMPLETED, 0L)));
        stageClockChange(db, delivering,
                delivering.withDisplayStatus(StatusSemantic.COMPLETED, delivering.statusEventTime));
        assertEquals("0 → 0 is not either", "", stageClockChange(db,
                delivering.withDisplayStatus(StatusSemantic.DELIVERY, 0L),
                delivering.withDisplayStatus(StatusSemantic.COMPLETED, 0L)));

        // Through the write path: a parcel whose status never had a time is signed, still without one.
        repository.saveInterface5(untimed(ZTO_UNTIMED, StatusSemantic.DELIVERY, nodes), PHONE);
        ExpressItem owner = repository.findByWaybill(ZTO_UNTIMED, "interface5");
        assertNotNull(owner);
        assertEquals(StatusSemantic.DELIVERY, owner.semantic);
        manager().cancelAll();
        repository.saveInterface5(untimed(ZTO_UNTIMED, StatusSemantic.COMPLETED, nodes), PHONE);
        owner = repository.find(owner.rowId);
        assertEquals(StatusSemantic.COMPLETED, owner.semantic);
        assertEquals(0L, owner.statusEventTime);
        assertEquals("no unchanged-clock marker", "",
                repository.ledgerValue(owner.rowId, ExpressRepository.LEDGER_STATUS_CLOCK_UNCHANGED));
        assertTrue("R2 still holds the card", repository.signingAwaitsNode(owner));
        for (Notification notification : Shadows.shadowOf(manager()).getAllNotifications()) {
            assertTrue("no signing card (the other parcel's live delivery surface may show)",
                    !"express_completed".equals(notification.getChannelId()));
        }
    }

    /** Runs the commit-side R1 staging for {@code previous → shown} and returns the row's marker afterwards. */
    private String stageClockChange(android.database.sqlite.SQLiteDatabase db, ExpressItem previous, ExpressItem shown) {
        org.robolectric.util.ReflectionHelpers.callStaticMethod(ExpressRepository.class, "stageStatusClockChange",
                org.robolectric.util.ReflectionHelpers.ClassParameter.from(
                        android.database.sqlite.SQLiteDatabase.class, db),
                org.robolectric.util.ReflectionHelpers.ClassParameter.from(ExpressItem.class, previous),
                org.robolectric.util.ReflectionHelpers.ClassParameter.from(ExpressItem.class, shown));
        return repository.ledgerValue(shown.rowId, ExpressRepository.LEDGER_STATUS_CLOCK_UNCHANGED);
    }

    /**
     * 4039 review (2026-12-08), second round: the any-timeline test reads the v5 detail only as this row and binding
     * generation own it. A newer signing node in a v5 detail of another generation neither releases nor is quoted by
     * the card, nor ends the R1 marker; the same detail owned by the row does.
     */
    @Test public void aV5DetailOfAnotherGenerationDoesNotReleaseTheCard() throws Exception {
        ExpressItem owner = signedWithUnchangedClock();
        assertTrue(repository.saveInterface5Query(query(new String[][]{
                {at(100), "快件派送中"}, {at(0), "快件已揽收"}}), owner,
                repository.bindingGeneration(PHONE, "interface5")));
        assertEquals(0, manager().getActiveNotifications().length);
        android.database.sqlite.SQLiteDatabase db = database.getWritableDatabase();
        String attribution;
        try (android.database.Cursor cursor = db.query(ExpressDatabase.ACCOUNT_V5_TIMELINE_TABLE,
                new String[]{"owner_attribution"}, null, null, null, null, null)) {
            assertTrue(cursor.moveToFirst());
            attribution = cursor.getString(0);
        }
        JSONArray foreign = new JSONArray(attribution).put(5, "synthetic-older-generation");
        android.content.ContentValues stored = new android.content.ContentValues();
        stored.put("tracks_json", StatusAlignmentPresentationTest.tracks(new String[][]{
                {at(104), "快件已签收"}, {at(100), "快件派送中"}, {at(0), "快件已揽收"}}));
        stored.put("owner_attribution", foreign.toString());
        assertEquals(1, db.update(ExpressDatabase.ACCOUNT_V5_TIMELINE_TABLE, stored, null, null));
        repository.replayPendingNotifications();
        assertEquals("another generation's detail does not release it", 0, manager().getActiveNotifications().length);
        assertTrue(repository.signingAwaitsNode(repository.find(owner.rowId)));
        assertTrue("nor end the unchanged clock", probe(owner.rowId, "interface5").statusClockUnknown);

        android.content.ContentValues owned = new android.content.ContentValues();
        owned.put("owner_attribution", attribution);
        assertEquals(1, db.update(ExpressDatabase.ACCOUNT_V5_TIMELINE_TABLE, owned, null, null));
        repository.replayPendingNotifications();
        List<Notification> posted = Shadows.shadowOf(manager()).getAllNotifications();
        assertEquals("owned by the row, it does", 1, posted.size());
        assertEquals("快件已签收", text(posted.get(0)));
    }

    @Test public void aSigningWithItsOwnNewerNodeIsNotHeld() throws Exception {
        repository.saveInterface5(feed(StatusSemantic.DELIVERY, 100L, new String[][]{
                {at(100), "快件派送中"}, {at(0), "快件已揽收"}}), PHONE);
        ExpressItem owner = repository.findByWaybill(ZTO, "interface5");
        manager().cancelAll();
        repository.saveInterface5(feed(StatusSemantic.COMPLETED, 110L, new String[][]{
                {at(110), "快件已签收"}, {at(100), "快件派送中"}, {at(0), "快件已揽收"}}), PHONE);
        List<Notification> posted = Shadows.shadowOf(manager()).getAllNotifications();
        assertEquals(1, posted.size());
        assertEquals("快件已签收", text(posted.get(0)));
        assertFalse(probe(owner.rowId, "interface5").statusClockUnknown);
    }

    /**
     * BASE (4039 review (2026-12-08)): the baseline includes the newest valid node of the row's stored,
     * owner-attributed timelines before the change. A Picker package that already held an untyped 派送中 node newer than
     * the list headline is not news when the row signs with its clock kept: the card stays held, quoting nothing yet,
     * and the R1 marker stays.
     */
    @Test public void aPreExistingNewerUntypedPickerNodeKeepsTheCardHeld() throws Exception {
        ExpressItem owner = deliveringWithStoredPicker(new JSONArray()
                .put(node(103, "快件派送途中，派件员正在派送", ""))
                .put(node(100, "快件派送中", ""))
                .put(node(0, "快件已揽收", "")));
        repository.saveInterface5(feed(StatusSemantic.COMPLETED, 100L, new String[][]{
                {at(100), "快件派送中"}, {at(0), "快件已揽收"}}), PHONE);
        repository.replayPendingNotifications();
        owner = repository.find(owner.rowId);
        assertEquals(StatusSemantic.COMPLETED, owner.semantic);
        assertEquals("the list keeps its headline", "快件派送中", owner.latestDetail);
        assertEquals("the Picker node the row already held is not news", 0, manager().getActiveNotifications().length);
        JSONObject hold = new JSONObject(repository.ledgerValue(owner.rowId,
                ExpressRepository.LEDGER_SIGNING_NOTIFICATION));
        assertEquals("B is that stored node", base + 103L * MINUTE, hold.getLong("headlineAt"));
        assertEquals("快件派送途中，派件员正在派送", hold.getString("headlineDetail"));
        assertEquals(TimelineSlot.V6_QUERY, hold.getString("headlineTimeline"));
        assertTrue(repository.signingAwaitsNode(owner));
        assertTrue("nor does it end the unchanged clock", probe(owner.rowId, "interface5").statusClockUnknown);
    }

    /**
     * BASE with R2 a) (4039 review (2026-12-08)): the same pre-existing Picker package with its newer node typed as
     * signed by its own structured status. That node is no newer than the baseline it sets, yet a stored signed-typed
     * node releases the card at once, quoting it; the list keeps its headline.
     */
    @Test public void aPreExistingSignedTypedNodeReleasesTheCardAtOnceAndIsQuoted() throws Exception {
        ExpressItem owner = deliveringWithStoredPicker(new JSONArray()
                .put(node(103, "您的快件已由前台代签收", "SIGNED"))
                .put(node(100, "快件派送中", ""))
                .put(node(0, "快件已揽收", "")));
        repository.saveInterface5(feed(StatusSemantic.COMPLETED, 100L, new String[][]{
                {at(100), "快件派送中"}, {at(0), "快件已揽收"}}), PHONE);
        repository.replayPendingNotifications();
        assertEquals("快件派送中", repository.find(owner.rowId).latestDetail);
        List<Notification> posted = Shadows.shadowOf(manager()).getAllNotifications();
        assertEquals(1, posted.size());
        assertEquals("express_completed", posted.get(0).getChannelId());
        assertEquals("您的快件已由前台代签收", text(posted.get(0)));
        assertEquals("", repository.ledgerValue(owner.rowId, ExpressRepository.LEDGER_SIGNING_NOTIFICATION));
    }

    /**
     * R2 a′ (4039 review (2026-12-08), amendment; owner 2026-09-24: the 转为已签收 card's body matches the list headline): a
     * JD order is delivering with its 派送中 list headline, and its union page, captured before the signing, already holds
     * the 已送达 node. The list turns signed with a review headline, and the JD completed-row rule now shows that 已送达
     * node. B includes the stored node, so b) finds nothing newer; the displayed headline is newer than B0 (the 派送中
     * headline), so the card goes out at once quoting it. A hold stored without B0 (before a′) keeps waiting; with B0
     * the same event is released.
     */
    @Test public void aJdSigningWhoseListHeadlineMovedToAStoredNodeIsPostedAtOnceQuotingIt() throws Exception {
        String order = "3999999100000066";
        String waybill = "JD9990000000066";
        String delivering = "您的订单正在派送中，请您准备签收（快递员：测试员，电话：19900000000）";
        String signed = "您的订单已送达至【测试门口】。如有疑问您可以联系配送员【测试员，19900000000】确认。";
        String review = "您的订单" + order + "已完成，感谢您对京东的支持，欢迎再次光临。期待您对本次购物进行评价。";
        String picked = "您的订单已由京东快递揽收";
        String[][] unionPage = {
                {jdAt("2026-09-23 11:12:23"), signed},
                {jdAt("2026-09-23 08:02:00"), delivering},
                {jdAt("2026-09-23 07:23:00"), "您的订单已到达【测试城东站】"},
                {jdAt("2026-09-22 21:48:11"), picked}};
        jdList(order, StatusSemantic.DELIVERY, jdAt("2026-09-23 08:02:00"), new String[][]{
                {jdAt("2026-09-23 08:02:00"), delivering}, {jdAt("2026-09-22 21:48:11"), picked}});
        ExpressItem owner = repository.findByWaybill(order, "interface5");
        assertNotNull(owner);
        assertTrue(repository.saveOrderProjection(owner, "interface5", waybill, "京东快递"));
        owner = repository.find(owner.rowId);
        ExpressRepository.ManualQueryOwnerClaim claim = repository.captureManualQueryOwner(owner);
        assertTrue(repository.saveAutomaticDetailTimeline(owner, claim, new ExpressQueryResult(
                waybill, "JD", "京东快递", StatusSemantic.UNKNOWN, 0L, unionPage[0][0], unionPage[0][1],
                StatusAlignmentPresentationTest.tracks(unionPage), "", "", TimelineSlot.JD_H5, "", "", ""), true));
        assertEquals("the delivering list keeps its headline", delivering, listed(owner.rowId).latestDetail);
        manager().cancelAll();

        jdList(order, StatusSemantic.COMPLETED, jdAt("2026-09-23 11:12:27"), new String[][]{
                {jdAt("2026-09-23 11:12:27"), review},
                {jdAt("2026-09-23 08:02:00"), delivering},
                {jdAt("2026-09-22 21:48:11"), picked}});
        assertEquals("the list shows the stored 已送达 node", signed, listed(owner.rowId).latestDetail);
        List<String> posted = completedTexts();
        assertEquals("posted at once", 1, posted.size());
        assertEquals(signed, posted.get(0));
        assertEquals("", repository.ledgerValue(owner.rowId, ExpressRepository.LEDGER_SIGNING_NOTIFICATION));

        // The same event replayed from a hold without B0: B is the stored 已送达 node, so it waits.
        manager().cancelAll();
        long signedAt = me.pipi.deliveries.model.ExpressTimeline.parseTime(unionPage[0][0]);
        JSONObject hold = new JSONObject().put("id", "synthetic-hold").put("token", "synthetic-token")
                .put("createdAt", System.currentTimeMillis()).put("headlineAt", signedAt)
                .put("headlineDetail", signed).put("headlineTimeline", TimelineSlot.JD_H5)
                .put("refreshes", 0).put("unsent", 0);
        android.database.sqlite.SQLiteDatabase db = database.getWritableDatabase();
        android.content.ContentValues outbox = new android.content.ContentValues();
        outbox.put("owner_row_id", owner.rowId);
        outbox.put("event_token", "synthetic-token");
        db.insertWithOnConflict(ExpressDatabase.NOTIFICATION_OUTBOX_TABLE, null, outbox,
                android.database.sqlite.SQLiteDatabase.CONFLICT_REPLACE);
        putHold(owner.rowId, hold);
        repository.replayPendingNotifications();
        assertEquals("a hold without B0 skips a′", 0, completedTexts().size());
        assertTrue(repository.signingAwaitsNode(repository.find(owner.rowId)));

        putHold(owner.rowId, hold.put("headlineAt0", me.pipi.deliveries.model.ExpressTimeline.parseTime(
                jdAt("2026-09-23 08:02:00"))).put("headlineDetail0", delivering));
        assertFalse(repository.signingAwaitsNode(repository.find(owner.rowId)));
        repository.replayPendingNotifications();
        posted = completedTexts();
        assertEquals(1, posted.size());
        assertEquals(signed, posted.get(0));
    }

    private void putHold(long rowId, JSONObject hold) {
        android.content.ContentValues values = new android.content.ContentValues();
        values.put("owner_row_id", rowId);
        values.put("entry", ExpressRepository.LEDGER_SIGNING_NOTIFICATION);
        values.put("value", hold.toString());
        values.put("updated_at", System.currentTimeMillis());
        database.getWritableDatabase().insertWithOnConflict(ExpressDatabase.ROW_LEDGER_TABLE, null, values,
                android.database.sqlite.SQLiteDatabase.CONFLICT_REPLACE);
    }

    private static String jdAt(String fixture) {
        return me.pipi.deliveries.FixtureDay.at(fixture);
    }

    /** A JD interface-5 order summary with a structured order status. */
    private void jdList(String order, StatusSemantic semantic, String eventAt, String[][] nodes) throws Exception {
        long eventAtMs = ExpressSourcePolicy.parseEventTime(eventAt);
        me.pipi.deliveries.model.WorkerStatusProjection status = me.pipi.deliveries.model.WorkerStatusProjection.read(
                new JSONObject().put("normalizedStatus", new JSONObject().put("version", 1)
                        .put("scope", "ORDER").put("semantic", semantic.name())
                        .put("code", "SERVER_ENUM").put("text", semantic.label).put("priority", 0)
                        .put("eventAtMs", eventAtMs).put("structured", true)));
        repository.saveInterface5OrderSummary(new ExpressQueryResult(order, "JD", "京东快递",
                semantic, eventAtMs, nodes[0][0], nodes[0][1], StatusAlignmentPresentationTest.tracks(nodes),
                "", PHONE, "interface5", "", "", "JingDong").withWorkerStatus(status), PHONE);
    }

    private ExpressItem listed(long rowId) {
        for (ExpressItem item : repository.listVisible("interface5")) {
            if (item.rowId == rowId) return item;
        }
        throw new AssertionError("the order is not visible");
    }

    /** The posted signing cards' texts (the live delivery card is not one). */
    private List<String> completedTexts() {
        List<String> texts = new java.util.ArrayList<>();
        for (Notification notification : Shadows.shadowOf(manager()).getAllNotifications()) {
            if ("express_completed".equals(notification.getChannelId())) texts.add(text(notification));
        }
        return texts;
    }

    /**
     * 4039 review (2026-12-08): the release decision is stored with its event until the card is actually posted, and a
     * replay posts that same card. The row's card is released while 主接口 is selected (that list does not show the row,
     * so the check does not walk it), but the post fails (no notification permission). With 备用接口 selected again the
     * card would be held anew; a new process still posts the decided card once the permission is granted.
     */
    @Config(sdk = 36)
    @Test public void aDecidedReleaseIsPostedAsDecided() throws Exception {
        ExpressItem owner = signedWithUnchangedClock();
        assertEquals(0, manager().getActiveNotifications().length);
        // Without its ownership record only its own interface's list shows the row.
        database.getWritableDatabase().delete(ExpressDatabase.AUTOMATIC_OWNERSHIP_TABLE, null, null);
        assertTrue(repository.signingAwaitsNode(owner));
        context.getSharedPreferences("express_account_source", 0).edit()
                .putString("active_interface", "v6").commit();
        repository.replayPendingNotifications();
        assertEquals("the post failed", 0, Shadows.shadowOf(manager()).getAllNotifications().size());
        JSONObject release = new JSONObject(repository.ledgerValue(owner.rowId,
                ExpressRepository.LEDGER_SIGNING_NOTIFICATION)).getJSONObject("release");
        assertEquals("快件派送中", release.getString("detail"));

        context.getSharedPreferences("express_account_source", 0).edit()
                .putString("active_interface", "v5").commit();
        assertFalse("a decided card no longer waits", repository.signingAwaitsNode(repository.find(owner.rowId)));
        database.close();
        database = new ExpressDatabase(context);
        repository = new ExpressRepository(context, database);
        Shadows.shadowOf(RuntimeEnvironment.getApplication())
                .grantPermissions(android.Manifest.permission.POST_NOTIFICATIONS);
        repository.replayPendingNotifications();
        List<Notification> posted = Shadows.shadowOf(manager()).getAllNotifications();
        assertEquals(1, posted.size());
        assertEquals("express_completed", posted.get(0).getChannelId());
        assertEquals("快件派送中", text(posted.get(0)));
        assertEquals("", repository.ledgerValue(owner.rowId, ExpressRepository.LEDGER_SIGNING_NOTIFICATION));
    }

    /**
     * Count-after-hold (4039 review (2026-12-08)): a forced refresh counts toward a hold only when it started after the
     * hold was created. A refresh claimed while the row was still 派送中, during which the signing lands, does not count;
     * the card still needs three refreshes of its own.
     */
    @Test public void aRefreshStartedBeforeTheHoldDoesNotCountTowardIt() throws Exception {
        repository.saveInterface5(feed(StatusSemantic.DELIVERY, 100L, new String[][]{
                {at(100), "快件派送中"}, {at(0), "快件已揽收"}}), PHONE);
        ExpressItem owner = repository.findByWaybill(ZTO, "interface5");
        assertNotNull(owner);
        String delivering = ExpressRepository.alignmentTimes(probe(owner.rowId, "interface5"));
        long now = System.currentTimeMillis();
        Map<String, Long> before = repository.statusAlignmentEvidence(owner);
        assertTrue(repository.beginStatusAlignment(owner, delivering, now));
        manager().cancelAll();
        repository.saveInterface5(feed(StatusSemantic.COMPLETED, 100L, new String[][]{
                {at(100), "快件派送中"}, {at(0), "快件已揽收"}}), PHONE);
        repository.finishStatusAlignment(owner, delivering, before);
        owner = repository.find(owner.rowId);
        assertEquals("the run that delivered the signing does not count", 0, new JSONObject(repository.ledgerValue(
                owner.rowId, ExpressRepository.LEDGER_SIGNING_NOTIFICATION)).getInt("refreshes"));

        // 4039 review (2026-12-08), round 3: only refreshes started after the hold count toward it. Round 11 (L1): a
        // claim is of one of the row's current sets (another is refused as stale), so the three refreshes are the
        // signing set's own attempts.
        String signed = ExpressRepository.alignmentTimes(probe(owner.rowId, "interface5"));
        assertFalse(signed.equals(delivering));
        before = repository.statusAlignmentEvidence(owner);
        for (int attempt = 0; attempt < 3; attempt++) {
            assertEquals("held before its own refresh " + (attempt + 1), 0, manager().getActiveNotifications().length);
            assertTrue(repository.beginStatusAlignment(owner, signed, now + (1 + attempt) * 15L * MINUTE));
            repository.finishStatusAlignment(owner, signed, before);
        }
        List<Notification> posted = Shadows.shadowOf(manager()).getAllNotifications();
        assertEquals(1, posted.size());
        assertEquals("快件派送中", text(posted.get(0)));
    }

    /** The ZTO row delivering at 100 with its 派送中 headline, with a Picker package already stored for it. */
    private ExpressItem deliveringWithStoredPicker(JSONArray pickerNodes) throws Exception {
        repository.saveInterface5(feed(StatusSemantic.DELIVERY, 100L, new String[][]{
                {at(100), "快件派送中"}, {at(0), "快件已揽收"}}), PHONE);
        ExpressItem owner = repository.findByWaybill(ZTO, "interface5");
        assertNotNull(owner);
        JSONObject top = pickerNodes.getJSONObject(0);
        ExpressQueryResult picker = new ExpressQueryResult(ZTO, "ZTO", "中通快递", StatusSemantic.UNKNOWN, 0L,
                top.getString("time"), top.getString("context"), pickerNodes.toString(), "", PHONE,
                TimelineSlot.V6_QUERY, "", "", "").withManualStatusEvidence("", false);
        repository.saveOwnerManualQueryBatch(owner, repository.captureManualQueryOwner(owner),
                List.of(new ManualQuerySuccess(TimelineSlot.V6_QUERY, picker, base + 104L * MINUTE, false)),
                PHONE, "interface5");
        owner = repository.find(owner.rowId);
        assertEquals(StatusSemantic.DELIVERY, owner.semantic);
        assertEquals("the Picker package stays behind the timed feed", "快件派送中", owner.latestDetail);
        manager().cancelAll();
        return owner;
    }

    private JSONObject node(long minutes, String context, String status) throws Exception {
        JSONObject node = new JSONObject().put("time", at(minutes)).put("context", context);
        return status.isEmpty() ? node : node.put("status", status);
    }

    /** Bot `A2` parity: three due rounds that asked nothing release the card with the current headline. */
    @Test public void threeRoundsWithoutARequestReleaseTheCard() throws Exception {
        ExpressItem owner = signedWithUnchangedClock();
        repository.recordSigningRefreshUnsent(owner);
        rewindUnsent(owner);
        repository.recordSigningRefreshUnsent(owner);
        assertEquals(0, manager().getActiveNotifications().length);
        rewindUnsent(owner);
        repository.recordSigningRefreshUnsent(owner);
        List<Notification> posted = Shadows.shadowOf(manager()).getAllNotifications();
        assertEquals(1, posted.size());
        assertEquals("快件派送中", text(posted.get(0)));
    }

    /**
     * Rule 2c: a row this host has nothing to ask for cannot be force-refreshed, so its card goes out at once with the
     * current headline.
     */
    @Test public void aRowWithNothingToAskReleasesTheCardAtOnce() throws Exception {
        repository.saveInterface6(cainiao(StatusSemantic.TRANSIT), PHONE);
        ExpressItem owner = repository.findByWaybill(CAINIAO, "interface6");
        assertNotNull(owner);
        manager().cancelAll();
        repository.saveInterface6(cainiao(StatusSemantic.COMPLETED), PHONE);
        assertTrue(probe(owner.rowId, "interface6").statusClockUnknown);
        List<Notification> posted = Shadows.shadowOf(manager()).getAllNotifications();
        assertEquals(1, posted.size());
        assertEquals("express_completed", posted.get(0).getChannelId());
        assertEquals("快件运输中", text(posted.get(0)));
    }

    /** The clock rule forces a non-signing change too, but only a signing card waits. */
    @Test public void aNonSigningChangeThatKeepsItsClockIsOutOfStepButPostsAsBefore() throws Exception {
        repository.saveInterface5(feed(StatusSemantic.PICKED, 100L, new String[][]{
                {at(100), "快件运输中"}, {at(0), "快件已揽收"}}), PHONE);
        ExpressItem owner = repository.findByWaybill(ZTO, "interface5");
        manager().cancelAll();
        repository.saveInterface5(feed(StatusSemantic.TRANSIT, 100L, new String[][]{
                {at(100), "快件运输中"}, {at(0), "快件已揽收"}}), PHONE);
        assertTrue(probe(owner.rowId, "interface5").statusClockUnknown);
        List<Notification> posted = Shadows.shadowOf(manager()).getAllNotifications();
        assertEquals(1, posted.size());
        assertEquals("express_transit", posted.get(0).getChannelId());
        assertEquals("", repository.ledgerValue(owner.rowId, ExpressRepository.LEDGER_SIGNING_NOTIFICATION));
    }

    // ---- 4039 review (2026-12-08), round 3: Lite review and iOS review amendments ----

    /**
     * R1 detects the raw change: a CaiNiao-source interface 5 row goes 派送中@T → 已签收@T while its aligned baseline
     * keeps the presented status at 派送中. The marker is written from the unheld status, so the probe sees the unknown
     * clock.
     */
    @Test public void aCainiaoSigningHeldByItsAlignedBaselineStillGetsTheUnchangedClockMarker() throws Exception {
        String[][] nodes = {{at(100), "快件派送中"}, {at(0), "快件已揽收"}};
        repository.saveInterface5(cainiaoV5(StatusSemantic.DELIVERY, 100L, nodes), PHONE);
        ExpressItem owner = repository.findByWaybill(CAINIAO, "interface5");
        assertNotNull(owner);
        manager().cancelAll();
        repository.saveInterface5(cainiaoV5(StatusSemantic.COMPLETED, 100L, nodes), PHONE);
        assertEquals("the aligned baseline holds the presented status", StatusSemantic.DELIVERY,
                repository.find(owner.rowId).semantic);
        JSONObject marker = new JSONObject(repository.ledgerValue(owner.rowId,
                ExpressRepository.LEDGER_STATUS_CLOCK_UNCHANGED));
        assertEquals("COMPLETED", marker.getString("status"));
        assertEquals(base + 100L * MINUTE, marker.getLong("headlineAt"));
        assertTrue(probe(owner.rowId, "interface5").statusClockUnknown);
    }

    /**
     * SF coarse nodes (4039 review (2026-12-08), round 3): the SF row is in transit, and its Picker package already
     * holds the detailed 108 headline. The feed signs at 110 with its coarse 快件已签收. That coarse node is not newer than
     * B (the 108 node), so the card waits; its fallback posts the displayed headline.
     */
    @Test public void anSfCoarseFeedNodeIsNeverNewerThanTheBaseline() throws Exception {
        repository.saveInterface5(sfFeed(StatusSemantic.TRANSIT, 20L, "快件到达营业点"), PHONE);
        ExpressItem owner = repository.findByWaybill(SF, "interface5");
        assertNotNull(owner);
        JSONArray pickerNodes = new JSONArray().put(node(108, "已签收，感谢使用顺丰，期待再次为您服务", ""))
                .put(node(20, "快件到达营业点", "")).put(node(0, "顺丰速运 已收取快件", ""));
        repository.saveOwnerManualQueryBatch(owner, repository.captureManualQueryOwner(owner),
                List.of(new ManualQuerySuccess(TimelineSlot.V6_QUERY, new ExpressQueryResult(SF, "SF", "顺丰速运",
                        StatusSemantic.UNKNOWN, 0L, at(108), "已签收，感谢使用顺丰，期待再次为您服务",
                        pickerNodes.toString(), "", PHONE, TimelineSlot.V6_QUERY, "", "", "")
                        .withManualStatusEvidence("", false), base + 109L * MINUTE, false)), PHONE, "interface5");
        manager().cancelAll();
        repository.saveInterface5(sfFeed(StatusSemantic.COMPLETED, 110L, "快件已签收"), PHONE);
        repository.replayPendingNotifications();
        assertEquals("the coarse node does not release the card", 0, completedTexts().size());
        owner = repository.find(owner.rowId);
        for (int round = 0; round < 3; round++) {
            rewindUnsent(owner);
            repository.recordSigningRefreshUnsent(owner);
        }
        List<String> posted = completedTexts();
        assertEquals(1, posted.size());
        assertEquals("the fallback quotes the displayed headline", listedIn(owner.rowId, "interface5").latestDetail,
                posted.get(0));
        assertEquals("已签收，感谢使用顺丰，期待再次为您服务", posted.get(0));
    }

    /**
     * No hold, no new behaviour (4039 review (2026-12-08), round 3): an SF signing card pending from before this change
     * (no hold) keeps HEAD's SF gate. On a row the check does not walk it is not posted at once; it waits for an
     * alignment attempt of its set to finish, then goes out with the coarse headline, as before.
     */
    @Test public void anSfCardWithoutAHoldKeepsHeadsGate() throws Exception {
        repository.saveInterface5(sfFeed(StatusSemantic.TRANSIT, 20L, "快件到达营业点"), PHONE);
        ExpressItem owner = repository.findByWaybill(SF, "interface5");
        assertNotNull(owner);
        manager().cancelAll();
        repository.saveInterface5(sfFeed(StatusSemantic.COMPLETED, 110L, "快件已签收"), PHONE);
        assertEquals(0, completedTexts().size());
        database.getWritableDatabase().delete(ExpressDatabase.ROW_LEDGER_TABLE, "owner_row_id=? AND entry=?",
                new String[]{Long.toString(owner.rowId), ExpressRepository.LEDGER_SIGNING_NOTIFICATION});
        assertFalse("a card without a hold forces nothing new", repository.signingAwaitsNode(repository.find(owner.rowId)));
        String times = ExpressRepository.alignmentTimes(probe(owner.rowId, "interface5"));
        context.getSharedPreferences("express_account_source", 0).edit()
                .putString("active_interface", "v6").commit();
        database.getWritableDatabase().delete(ExpressDatabase.AUTOMATIC_OWNERSHIP_TABLE, null, null);
        repository.replayPendingNotifications();
        assertEquals("HEAD's gate holds it until an attempt finishes", 0, completedTexts().size());

        Map<String, Long> before = repository.statusAlignmentEvidence(owner);
        assertTrue(repository.beginStatusAlignment(owner, times, System.currentTimeMillis()));
        repository.finishStatusAlignment(owner, times, before);
        repository.replayPendingNotifications();
        List<String> posted = completedTexts();
        assertEquals(1, posted.size());
        assertEquals("快件已签收", posted.get(0));
    }

    /**
     * Order (4039 review (2026-12-08), round 3): a′ before a. The list headline moved past B0 to the signing's own
     * node, while an older stored node elsewhere is typed as signed. The card quotes the list headline (card body =
     * list headline), not that node.
     */
    @Test public void aMovedListHeadlineIsQuotedBeforeAStoredSignedTypedNode() throws Exception {
        ExpressItem owner = deliveringWithStoredPicker(new JSONArray()
                .put(node(95, "您的快件已由前台代签收", "SIGNED"))
                .put(node(90, "快件派送中", ""))
                .put(node(0, "快件已揽收", "")));
        repository.saveInterface5(feed(StatusSemantic.COMPLETED, 110L, new String[][]{
                {at(110), "快件已签收，签收人：本人"}, {at(100), "快件派送中"}, {at(0), "快件已揽收"}}), PHONE);
        repository.replayPendingNotifications();
        assertEquals("快件已签收，签收人：本人", listedIn(owner.rowId, "interface5").latestDetail);
        List<String> posted = completedTexts();
        assertEquals(1, posted.size());
        assertEquals("快件已签收，签收人：本人", posted.get(0));
    }

    // The R1 marker's display test runs the real alignment check: ExpressStatusAlignmentTest
    // #theUnchangedClockMarkerDoesNotChangeTheListHeadline (4039 review (2026-12-08), round 4).

    /**
     * Replay semantic (4039 review (2026-12-08), round 3): a decided release is posted under the semantic stored with
     * the decision, never one re-derived from the row as it is now.
     */
    @Test public void aDecidedReleaseIsPostedUnderItsOwnSemantic() throws Exception {
        repository.saveInterface5(feed(StatusSemantic.TRANSIT, 100L, new String[][]{
                {at(100), "快件运输中"}, {at(0), "快件已揽收"}}), PHONE);
        ExpressItem owner = repository.findByWaybill(ZTO, "interface5");
        assertNotNull(owner);
        manager().cancelAll();
        syntheticEvent(owner.rowId, "synthetic-token");
        putHold(owner.rowId, new JSONObject().put("id", "synthetic-hold").put("token", "synthetic-token")
                .put("createdAt", System.currentTimeMillis()).put("headlineAt", base + 90L * MINUTE)
                .put("headlineDetail", "").put("refreshes", 0).put("unsent", 0)
                .put("release", new JSONObject().put("token", "synthetic-token").put("detail", "快件已签收")
                        .put("time", at(100)).put("semantic", "COMPLETED")));
        repository.replayPendingNotifications();
        List<Notification> posted = Shadows.shadowOf(manager()).getAllNotifications();
        assertEquals(1, posted.size());
        assertEquals("express_completed", posted.get(0).getChannelId());
        assertEquals("快件已签收", text(posted.get(0)));
    }

    /**
     * Rule N order (4039 review (2026-12-08), round 3): a timeline stored oldest first is read in its source's true
     * newest-first order. The Picker package lists 快件派送中@100 and then 已签收@100, so 已签收 is ahead of the B node and newer
     * than B.
     */
    @Test public void aSameTimeNodeOfATimelineStoredOldestFirstIsReadInItsSourceOrder() throws Exception {
        ExpressItem owner = signedWithUnchangedClock();
        assertEquals(0, completedTexts().size());
        JSONArray oldestFirst = new JSONArray().put(node(0, "快件已揽收", "")).put(node(100, "快件派送中", ""))
                .put(node(100, "已签收，本人签收", ""));
        repository.saveOwnerManualQueryBatch(owner, repository.captureManualQueryOwner(owner),
                List.of(new ManualQuerySuccess(TimelineSlot.V6_QUERY, new ExpressQueryResult(ZTO, "ZTO", "中通快递",
                        StatusSemantic.UNKNOWN, 0L, at(100), "已签收，本人签收", oldestFirst.toString(), "", PHONE,
                        TimelineSlot.V6_QUERY, "", "", "").withManualStatusEvidence("", false),
                        System.currentTimeMillis(), false)), PHONE, "interface5");
        repository.replayPendingNotifications();
        List<String> posted = completedTexts();
        assertEquals(1, posted.size());
        assertEquals("已签收，本人签收", posted.get(0));
    }

    /**
     * b) alone (4039 review (2026-12-08), round 3): after the signing, a Picker package stored newest first puts
     * 已签收@100 ahead of the B node 快件派送中@100. The list headline does not move (so a′ does not apply) and the node is
     * untyped (so a) does not): b) releases the card quoting it.
     */
    @Test public void aSameMinuteNodeAheadOfTheBNodeReleasesThroughBAlone() throws Exception {
        ExpressItem owner = signedWithUnchangedClock();
        JSONArray newestFirst = new JSONArray().put(node(100, "已签收，本人签收", "")).put(node(100, "快件派送中", ""))
                .put(node(0, "快件已揽收", ""));
        repository.saveOwnerManualQueryBatch(owner, repository.captureManualQueryOwner(owner),
                List.of(new ManualQuerySuccess(TimelineSlot.V6_QUERY, new ExpressQueryResult(ZTO, "ZTO", "中通快递",
                        StatusSemantic.UNKNOWN, 0L, at(100), "已签收，本人签收", newestFirst.toString(), "", PHONE,
                        TimelineSlot.V6_QUERY, "", "", "").withManualStatusEvidence("", false),
                        System.currentTimeMillis(), false)), PHONE, "interface5");
        repository.replayPendingNotifications();
        assertEquals("the list headline does not move", "快件派送中", listedIn(owner.rowId, "interface5").latestDetail);
        List<String> posted = completedTexts();
        assertEquals(1, posted.size());
        assertEquals("已签收，本人签收", posted.get(0));
    }

    /**
     * 4039 review (2026-12-08), iOS review A: B and B0 come from the row as persisted just before the write. The
     * Cainiao row's aligned baseline still presents 快件运输中@60 while the row as persisted is already DELIVERY@100 (its
     * feed headline lags behind the status). The signing write lifts the hold with 快件已签收@100. Measured from the
     * persisted row, B and B0 are both 100 (the status time, no node there), so the same-time signing headline is not
     * news and the card waits. Measured from the presentation (60), it would go out at once.
     */
    @Test public void aCainiaoSigningMeasuresBAndB0FromTheRowAsPersisted() throws Exception {
        String[][] transit = {{at(60), "快件运输中"}, {at(0), "快件已揽收"}};
        repository.saveInterface5(cainiaoV5(StatusSemantic.TRANSIT, 60L, transit), PHONE);
        ExpressItem owner = repository.findByWaybill(CAINIAO, "interface5");
        assertNotNull(owner);
        repository.saveInterface5(cainiaoV5(StatusSemantic.DELIVERY, 100L, transit), PHONE);
        assertEquals("the aligned baseline still presents the transit status", StatusSemantic.TRANSIT,
                repository.find(owner.rowId).semantic);
        manager().cancelAll();
        repository.saveInterface5(cainiaoV5(StatusSemantic.COMPLETED, 100L, new String[][]{
                {at(100), "快件已签收"}, {at(60), "快件运输中"}, {at(0), "快件已揽收"}}), PHONE);
        assertEquals("the signing lifts the aligned baseline", StatusSemantic.COMPLETED,
                repository.find(owner.rowId).semantic);
        repository.replayPendingNotifications();
        assertEquals("the same-time signing headline is not news", 0, completedTexts().size());
        JSONObject hold = new JSONObject(repository.ledgerValue(owner.rowId,
                ExpressRepository.LEDGER_SIGNING_NOTIFICATION));
        assertEquals("B is the persisted status time", base + 100L * MINUTE, hold.getLong("headlineAt"));
        assertEquals("B0 is the persisted status time", base + 100L * MINUTE, hold.getLong("headlineAt0"));
    }

    /**
     * 4039 review (2026-12-08), iOS review C: a row that is still kept and shown but whose binding is gone cannot be
     * force-refreshed; its held card goes out at once. A deleted row's card follows its outbox rule: it is cancelled,
     * never posted.
     */
    @Test public void anUnboundRowPostsAtOnceAndADeletedRowNever() throws Exception {
        ExpressItem owner = signedWithUnchangedClock();
        assertEquals(0, completedTexts().size());
        repository.unbindPhone(PHONE, "interface5");
        repository.replayPendingNotifications();
        List<String> posted = completedTexts();
        assertEquals("the unbound row is still shown and posts at once", 1, posted.size());
        assertEquals("快件派送中", posted.get(0));
    }

    @Test public void aDeletedRowsHeldCardIsNeverPosted() throws Exception {
        ExpressItem owner = signedWithUnchangedClock();
        assertEquals(0, completedTexts().size());
        repository.delete(owner.rowId);
        repository.replayPendingNotifications();
        assertEquals(0, completedTexts().size());
        assertEquals(0L, android.database.DatabaseUtils.queryNumEntries(database.getReadableDatabase(),
                ExpressDatabase.NOTIFICATION_OUTBOX_TABLE, "owner_row_id=?", new String[]{Long.toString(owner.rowId)}));
    }

    /**
     * 4039 review (2026-12-08), iOS review D: a held signing card whose row is no longer signed is retired: never
     * posted with its queued text, its event and hold go.
     */
    @Test public void aHeldCardWhoseRowIsNoLongerSignedIsRetired() throws Exception {
        repository.saveInterface5(feed(StatusSemantic.TRANSIT, 100L, new String[][]{
                {at(100), "快件运输中"}, {at(0), "快件已揽收"}}), PHONE);
        ExpressItem owner = repository.findByWaybill(ZTO, "interface5");
        assertNotNull(owner);
        manager().cancelAll();
        syntheticEvent(owner.rowId, "synthetic-token");
        putHold(owner.rowId, new JSONObject().put("id", "synthetic-hold").put("token", "synthetic-token")
                .put("createdAt", System.currentTimeMillis()).put("headlineAt", base + 90L * MINUTE)
                .put("headlineDetail", "").put("refreshes", 0).put("unsent", 0));
        repository.replayPendingNotifications();
        assertEquals("never posted", 0, Shadows.shadowOf(manager()).getAllNotifications().size());
        assertEquals(0L, android.database.DatabaseUtils.queryNumEntries(database.getReadableDatabase(),
                ExpressDatabase.NOTIFICATION_OUTBOX_TABLE, "owner_row_id=?", new String[]{Long.toString(owner.rowId)}));
        assertEquals("", repository.ledgerValue(owner.rowId, ExpressRepository.LEDGER_SIGNING_NOTIFICATION));
    }

    /**
     * 4039 review (2026-12-08), iOS review E: hold counters belong to one signing episode and are cleared with the
     * release. A card released by its spent counts whose post fails keeps its decided card, with no used counts.
     */
    @Config(sdk = 36)
    @Test public void aReleaseClearsTheEpisodesCounts() throws Exception {
        ExpressItem owner = signedWithUnchangedClock();
        JSONObject hold = new JSONObject(repository.ledgerValue(owner.rowId,
                ExpressRepository.LEDGER_SIGNING_NOTIFICATION));
        assertEquals("the hold is keyed by its episode", "COMPLETED", hold.getString("status"));
        assertEquals(base + 100L * MINUTE, hold.getLong("statusAt"));
        putHold(owner.rowId, hold.put("refreshes", 3));
        repository.replayPendingNotifications();
        assertEquals("the post failed", 0, Shadows.shadowOf(manager()).getAllNotifications().size());
        JSONObject decided = new JSONObject(repository.ledgerValue(owner.rowId,
                ExpressRepository.LEDGER_SIGNING_NOTIFICATION));
        assertEquals("快件派送中", decided.getJSONObject("release").getString("detail"));
        assertEquals("the release clears the counts", 0, decided.getInt("refreshes"));
        assertEquals(0, decided.getInt("unsent"));
    }

    /**
     * 4039 review (2026-12-08), iOS review F: when the release commit finds its event gone (re-keyed or acknowledged
     * elsewhere), the card is not posted.
     */
    @Test public void aReleaseWhoseEventIsGoneAtItsCommitIsNotPosted() throws Exception {
        ExpressItem owner = signedWithUnchangedClock();
        database.getWritableDatabase().execSQL("CREATE TRIGGER synthetic_event_gone AFTER UPDATE ON "
                + ExpressDatabase.ROW_LEDGER_TABLE + " WHEN NEW.entry='" + ExpressRepository.LEDGER_SIGNING_NOTIFICATION
                + "' AND NEW.value LIKE '%\"release\"%' BEGIN DELETE FROM " + ExpressDatabase.NOTIFICATION_OUTBOX_TABLE
                + " WHERE owner_row_id=NEW.owner_row_id; END");
        database.getWritableDatabase().execSQL("CREATE TRIGGER synthetic_event_gone_insert AFTER INSERT ON "
                + ExpressDatabase.ROW_LEDGER_TABLE + " WHEN NEW.entry='" + ExpressRepository.LEDGER_SIGNING_NOTIFICATION
                + "' AND NEW.value LIKE '%\"release\"%' BEGIN DELETE FROM " + ExpressDatabase.NOTIFICATION_OUTBOX_TABLE
                + " WHERE owner_row_id=NEW.owner_row_id; END");
        for (int round = 0; round < 3; round++) {
            rewindUnsent(owner);
            repository.recordSigningRefreshUnsent(owner);
        }
        assertEquals("the release found its event gone", 0, Shadows.shadowOf(manager()).getAllNotifications().size());
    }

    /**
     * 4039 review (2026-12-08), Bot review 1: a previous status clock in the future is left out of B and B0 (not
     * clamped to now), as the freshness reference reads only positive clocks no later than now.
     */
    @Test public void aFutureStatusClockIsNotPartOfTheBaseline() throws Exception {
        long future = System.currentTimeMillis() + 60L * MINUTE;
        repository.saveInterface5(new ExpressQueryResult(ZTO, "ZTO", "中通快递", StatusSemantic.DELIVERY, future,
                at(100), "快件派送中", StatusAlignmentPresentationTest.tracks(new String[][]{
                        {at(100), "快件派送中"}, {at(0), "快件已揽收"}}), "", PHONE, "interface5", "", "", "ZhongTong")
                .withWorkerStatus(StatusAlignmentPresentationTest.structured(StatusSemantic.DELIVERY, future)), PHONE);
        ExpressItem owner = repository.findByWaybill(ZTO, "interface5");
        assertNotNull(owner);
        manager().cancelAll();
        long signedAt = future + MINUTE;
        repository.saveInterface5(new ExpressQueryResult(ZTO, "ZTO", "中通快递", StatusSemantic.COMPLETED, signedAt,
                at(100), "快件派送中", StatusAlignmentPresentationTest.tracks(new String[][]{
                        {at(100), "快件派送中"}, {at(0), "快件已揽收"}}), "", PHONE, "interface5", "", "", "ZhongTong")
                .withWorkerStatus(StatusAlignmentPresentationTest.structured(StatusSemantic.COMPLETED, signedAt)), PHONE);
        assertEquals(StatusSemantic.COMPLETED, repository.find(owner.rowId).semantic);
        String value = repository.ledgerValue(owner.rowId, ExpressRepository.LEDGER_SIGNING_NOTIFICATION);
        assertFalse("the signing is held", value.isEmpty());
        JSONObject hold = new JSONObject(value);
        assertEquals("B is the headline, not the future clock or now", base + 100L * MINUTE, hold.getLong("headlineAt"));
        assertEquals("快件派送中", hold.getString("headlineDetail"));
        assertEquals("so is B0", base + 100L * MINUTE, hold.getLong("headlineAt0"));
    }

    /**
     * 4039 review (2026-12-08), Bot review 2: a hold never delays a card past the signed-retention gate into an
     * acknowledgement without a post. A held card is measured from when its hold was created: the row signed just
     * inside its 14 days is still posted when the hold releases after the row has crossed them.
     */
    @Test public void aHoldThatOutlastsTheRetentionGateStillPostsItsCard() throws Exception {
        long signedAt = (System.currentTimeMillis() - ExpressVisibilityPolicy.SIGNED_VISIBLE_MS + 4_000L)
                / 1000L * 1000L;
        String time = timeOf(signedAt);
        String picked = timeOf(signedAt - 24L * 60L * MINUTE);
        repository.saveInterface5(new ExpressQueryResult(ZTO, "ZTO", "中通快递", StatusSemantic.DELIVERY, signedAt,
                time, "快件派送中", StatusAlignmentPresentationTest.tracks(new String[][]{
                        {time, "快件派送中"}, {picked, "快件已揽收"}}), "", PHONE, "interface5", "", "", "ZhongTong")
                .withWorkerStatus(StatusAlignmentPresentationTest.structured(StatusSemantic.DELIVERY, signedAt)), PHONE);
        ExpressItem owner = repository.findByWaybill(ZTO, "interface5");
        assertNotNull(owner);
        manager().cancelAll();
        repository.saveInterface5(new ExpressQueryResult(ZTO, "ZTO", "中通快递", StatusSemantic.COMPLETED, signedAt,
                time, "快件派送中", StatusAlignmentPresentationTest.tracks(new String[][]{
                        {time, "快件派送中"}, {picked, "快件已揽收"}}), "", PHONE, "interface5", "", "", "ZhongTong")
                .withWorkerStatus(StatusAlignmentPresentationTest.structured(StatusSemantic.COMPLETED, signedAt)), PHONE);
        assertFalse("the card is held", repository.ledgerValue(owner.rowId,
                ExpressRepository.LEDGER_SIGNING_NOTIFICATION).isEmpty());
        assertEquals(0, completedTexts().size());
        while (System.currentTimeMillis() <= signedAt + ExpressVisibilityPolicy.SIGNED_VISIBLE_MS + 200L) {
            Thread.sleep(100L);
        }
        assertTrue("the row has crossed the gate", ExpressVisibilityPolicy.isHiddenSigned(
                repository.find(owner.rowId), System.currentTimeMillis()));
        // Out of the list now, the row cannot be force-refreshed: the hold releases at the next replay.
        repository.replayPendingNotifications();
        List<String> posted = completedTexts();
        assertEquals("posted, not acknowledged unsent", 1, posted.size());
        assertEquals("快件派送中", posted.get(0));
    }

    /**
     * 4039 review (2026-12-08), round 4: a hold stored as a value that cannot be read as text (a BLOB) reads as absent:
     * the card goes out with the current headline instead of staying pending, and the unreadable hold goes with the
     * card's acknowledgement.
     */
    @Test public void aHoldThatCannotBeReadAsTextReleasesTheCardWithTheCurrentHeadline() throws Exception {
        ExpressItem owner = signedWithUnchangedClock();
        assertEquals(0, completedTexts().size());
        database.getWritableDatabase().execSQL("UPDATE " + ExpressDatabase.ROW_LEDGER_TABLE
                + " SET value=X'00FF7B' WHERE owner_row_id=? AND entry=?",
                new Object[]{owner.rowId, ExpressRepository.LEDGER_SIGNING_NOTIFICATION});
        repository.replayPendingNotifications();
        List<String> posted = completedTexts();
        assertEquals("the card is not left pending", 1, posted.size());
        assertEquals(listedIn(owner.rowId, "interface5").latestDetail, posted.get(0));
        assertEquals(0L, android.database.DatabaseUtils.queryNumEntries(database.getReadableDatabase(),
                ExpressDatabase.NOTIFICATION_OUTBOX_TABLE, "owner_row_id=?", new String[]{Long.toString(owner.rowId)}));
        assertEquals("the unreadable hold goes with it", 0L, android.database.DatabaseUtils.queryNumEntries(
                database.getReadableDatabase(), ExpressDatabase.ROW_LEDGER_TABLE, "owner_row_id=? AND entry=?",
                new String[]{Long.toString(owner.rowId), ExpressRepository.LEDGER_SIGNING_NOTIFICATION}));
    }

    /**
     * 4039 review (2026-12-08), round 4 (item 4): acknowledging a cancellation takes the row's signing hold with it; a
     * hold whose event no longer exists does not stay behind.
     */
    @Test public void anAcknowledgedCancellationTakesTheRowsHoldWithIt() throws Exception {
        ExpressItem owner = signedWithUnchangedClock();
        assertFalse(repository.ledgerValue(owner.rowId, ExpressRepository.LEDGER_SIGNING_NOTIFICATION).isEmpty());
        // The repository's cancellation token prefix: the held event is replaced by a cancellation.
        syntheticEvent(owner.rowId, "cancel:synthetic");
        repository.replayPendingNotifications();
        assertEquals(0, completedTexts().size());
        assertEquals(0L, android.database.DatabaseUtils.queryNumEntries(database.getReadableDatabase(),
                ExpressDatabase.NOTIFICATION_OUTBOX_TABLE, "owner_row_id=?", new String[]{Long.toString(owner.rowId)}));
        assertEquals("", repository.ledgerValue(owner.rowId, ExpressRepository.LEDGER_SIGNING_NOTIFICATION));
    }

    private void syntheticEvent(long rowId, String token) {
        android.content.ContentValues outbox = new android.content.ContentValues();
        outbox.put("owner_row_id", rowId);
        outbox.put("event_token", token);
        database.getWritableDatabase().insertWithOnConflict(ExpressDatabase.NOTIFICATION_OUTBOX_TABLE, null, outbox,
                android.database.sqlite.SQLiteDatabase.CONFLICT_REPLACE);
    }

    private ExpressItem listedIn(long rowId, String binding) {
        for (ExpressItem item : repository.listVisible(binding)) {
            if (item.rowId == rowId) return item;
        }
        throw new AssertionError("the row is not visible");
    }

    private ExpressQueryResult cainiaoV5(StatusSemantic semantic, long minutes, String[][] nodes) throws Exception {
        return new ExpressQueryResult(CAINIAO, "YTO", "圆通速递", semantic, base + minutes * MINUTE,
                nodes[0][0], nodes[0][1], StatusAlignmentPresentationTest.tracks(nodes), "", PHONE, "interface5",
                "", "", "CaiNiao")
                .withWorkerStatus(StatusAlignmentPresentationTest.structured(semantic, base + minutes * MINUTE));
    }

    private static String timeOf(long epochMillis) {
        SimpleDateFormat format = new SimpleDateFormat("yyyy-MM-dd HH:mm:ss", Locale.ROOT);
        format.setTimeZone(TimeZone.getTimeZone("Asia/Shanghai"));
        return format.format(new Date(epochMillis));
    }

    private ExpressItem signedWithUnchangedClock() throws Exception {
        repository.saveInterface5(feed(StatusSemantic.DELIVERY, 100L, new String[][]{
                {at(100), "快件派送中"}, {at(0), "快件已揽收"}}), PHONE);
        ExpressItem owner = repository.findByWaybill(ZTO, "interface5");
        assertNotNull(owner);
        manager().cancelAll();
        repository.saveInterface5(feed(StatusSemantic.COMPLETED, 100L, new String[][]{
                {at(100), "快件派送中"}, {at(0), "快件已揽收"}}), PHONE);
        ExpressItem signed = repository.find(owner.rowId);
        assertEquals(StatusSemantic.COMPLETED, signed.semantic);
        assertEquals("快件派送中", signed.latestDetail);
        return signed;
    }

    /** Delivering at 100 with the untyped 派送中 node, then signed at 102 with that node still the newest. */
    private ExpressItem signedTwoMinutesAfterTheHeadline() throws Exception {
        repository.saveInterface5(feed(StatusSemantic.DELIVERY, 100L, new String[][]{
                {at(100), "快件派送中"}, {at(0), "快件已揽收"}}), PHONE);
        ExpressItem owner = repository.findByWaybill(ZTO, "interface5");
        assertNotNull(owner);
        manager().cancelAll();
        repository.saveInterface5(feed(StatusSemantic.COMPLETED, 102L, new String[][]{
                {at(100), "快件派送中"}, {at(0), "快件已揽收"}}), PHONE);
        ExpressItem signed = repository.find(owner.rowId);
        assertEquals(StatusSemantic.COMPLETED, signed.semantic);
        assertEquals(base + 102L * MINUTE, signed.statusEventTime);
        assertEquals("快件派送中", signed.latestDetail);
        return signed;
    }

    /** A feed whose structured status has no time. */
    private ExpressQueryResult untimed(String waybill, StatusSemantic semantic, String[][] nodes) throws Exception {
        return new ExpressQueryResult(waybill, "ZTO", "中通快递", semantic, 0L, nodes[0][0], nodes[0][1],
                StatusAlignmentPresentationTest.tracks(nodes), "", PHONE, "interface5", "", "", "ZhongTong")
                .withWorkerStatus(StatusAlignmentPresentationTest.structured(semantic, 0L));
    }

    /** Moves the hold's last unsent round past the row's ordinary alignment interval. */
    private void rewindUnsent(ExpressItem owner) throws Exception {
        JSONObject hold = new JSONObject(repository.ledgerValue(owner.rowId,
                ExpressRepository.LEDGER_SIGNING_NOTIFICATION));
        hold.put("unsentAt", System.currentTimeMillis() - 16L * MINUTE);
        assertTrue(repository.claimLedger(owner.rowId, ExpressRepository.LEDGER_SIGNING_NOTIFICATION, hold.toString()));
    }

    private ExpressQueryResult sfFeed(StatusSemantic semantic, long minutes, String detail) throws Exception {
        return new ExpressQueryResult(SF, "SF", "顺丰速运", semantic, base + minutes * MINUTE, at(minutes), detail,
                StatusAlignmentPresentationTest.tracks(new String[][]{
                        {at(minutes), detail}, {at(0), "顺丰速运 已收取快件"}}),
                "", PHONE, "interface5", "", "", "ShunFeng")
                .withWorkerStatus(StatusAlignmentPresentationTest.structured(semantic, base + minutes * MINUTE));
    }

    private ExpressQueryResult feed(StatusSemantic semantic, long statusAtMinutes, String[][] nodes)
            throws Exception {
        return new ExpressQueryResult(ZTO, "ZTO", "中通快递", semantic, base + statusAtMinutes * MINUTE,
                nodes[0][0], nodes[0][1], StatusAlignmentPresentationTest.tracks(nodes),
                "", PHONE, "interface5", "", "", "ZhongTong")
                .withWorkerStatus(StatusAlignmentPresentationTest.structured(semantic, base + statusAtMinutes * MINUTE));
    }

    /** The forced account detail's answer for the signed row: the same status and time, with the given nodes. */
    private ExpressQueryResult query(String[][] nodes) throws Exception {
        return query(100L, nodes);
    }

    private ExpressQueryResult query(long statusAtMinutes, String[][] nodes) throws Exception {
        return new ExpressQueryResult(ZTO, "ZTO", "中通快递", StatusSemantic.COMPLETED,
                base + statusAtMinutes * MINUTE, nodes[0][0], nodes[0][1],
                StatusAlignmentPresentationTest.tracks(nodes), "", PHONE, TimelineSlot.V5_QUERY, "", "", "ZhongTong")
                .withWorkerStatus(StatusAlignmentPresentationTest.structured(StatusSemantic.COMPLETED,
                        base + statusAtMinutes * MINUTE));
    }

    private ExpressQueryResult cainiao(StatusSemantic semantic) throws Exception {
        return new ExpressQueryResult(CAINIAO, "YTO", "圆通速递", semantic, base + 60L * MINUTE, at(60), "快件运输中",
                "[]", "", PHONE, TimelineSlot.V6_LIST, "", "", "CaiNiao")
                .withWorkerStatus(StatusAlignmentPresentationTest.structured(semantic, base + 60L * MINUTE));
    }

    private ExpressRepository.StatusAlignmentProbe probe(long rowId, String binding) {
        for (ExpressRepository.StatusAlignmentProbe probe : repository.statusAlignmentProbes(binding)) {
            if (probe.row.rowId == rowId) return probe;
        }
        throw new AssertionError("the row has no probe");
    }

    private NotificationManager manager() {
        return context.getSystemService(NotificationManager.class);
    }

    private static String text(Notification notification) {
        return notification.extras.getCharSequence(Notification.EXTRA_TEXT).toString().replace("​", "");
    }

    private String at(long minutes) {
        SimpleDateFormat format = new SimpleDateFormat("yyyy-MM-dd HH:mm:ss", Locale.ROOT);
        format.setTimeZone(TimeZone.getTimeZone("Asia/Shanghai"));
        return format.format(new Date(base + minutes * MINUTE));
    }
}

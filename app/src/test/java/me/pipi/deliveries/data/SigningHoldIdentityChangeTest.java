package me.pipi.deliveries.data;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;

import android.app.Application;
import android.app.Notification;
import android.app.NotificationManager;
import android.content.Context;
import android.database.Cursor;

import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.List;
import java.util.Locale;
import java.util.TimeZone;

import me.pipi.deliveries.model.ExpressItem;
import me.pipi.deliveries.model.ExpressQueryResult;
import me.pipi.deliveries.model.StatusSemantic;
import me.pipi.deliveries.model.WorkerStatusProjection;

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

/**
 * 4039 review (2026-12-08), identity change (Bot-review amendment, every client): a signing card whose non-SF hold is
 * open when the row's identity or binding changes (a takeover, a rebind, a new generation) while the row is still
 * signed and shown is released with the current headline: not deleted, not left waiting. A signing that arrives with
 * the takeover itself still gets its own hold, and no path posts twice. Synthetic phones, waybills and orders only.
 */
@RunWith(RobolectricTestRunner.class)
@Config(sdk = 31, manifest = Config.NONE, application = Application.class)
@SQLiteMode(SQLiteMode.Mode.NATIVE)
public final class SigningHoldIdentityChangeTest {
    private static final String PHONE = "13800000001";
    private static final String OTHER = "13900000002";
    private static final String ZTO = "ZT1000000000081";
    private static final String SF = "SF1000000000081";
    private static final String ORDER = "3630448013820081";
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
        repository.bindPhoneLocally(OTHER, "interface5");
        base = (System.currentTimeMillis() - 180L * MINUTE) / 1000L * 1000L;
        manager().cancelAll();
    }

    @After public void tearDown() {
        database.close();
        context.deleteDatabase(ExpressDatabase.DATABASE);
    }

    /**
     * S2: the parcel row owns the waybill and holds its signing card; the other binding's signed order is projected
     * onto it (attached, hidden). Unbinding the parcel's phone hands ownership to the order's own row: the held card
     * is posted there once, with that row's current headline. Before the fix the parcel row became attached and its
     * event and hold were acknowledged without a card.
     */
    @Test public void aHeldCardWhoseOwnershipMovesToAnotherSignedRowIsPostedThereOnce() throws Exception {
        repository.saveInterface5(feed(PHONE, StatusSemantic.DELIVERY, 100L, delivering()), PHONE);
        ExpressItem parcel = repository.findByWaybill(ZTO, "interface5");
        assertNotNull(parcel);
        listOrder(OTHER, StatusSemantic.TRANSIT, new String[][]{{at(20), "您的订单已出库"}, {at(5), "您提交了订单"}});
        ExpressItem order = repository.findByWaybill(ORDER, "interface5");
        assertNotNull(order);
        assertTrue(repository.saveOrderProjection(order, "interface5", ZTO, "中通快递"));
        assertEquals("the parcel row owns the waybill", parcel.rowId, ownerRowId(ZTO));
        listOrder(OTHER, StatusSemantic.COMPLETED, signedOrder());
        manager().cancelAll();
        repository.saveInterface5(feed(PHONE, StatusSemantic.COMPLETED, 100L, delivering()), PHONE);
        assertHeld(parcel.rowId);

        repository.unbindPhone(PHONE, "interface5");
        repository.replayPendingNotifications();

        assertEquals("ownership moved to the order's own row", order.rowId, ownerRowId(ZTO));
        assertEquals(List.of("您的订单已签收"), completedTexts());
        assertEquals(1, notificationsOf(order.rowId));
        assertEquals(0, notificationsOf(parcel.rowId));
        assertNothingPending(parcel.rowId);
        assertNothingPending(order.rowId);
        repository.replayPendingNotifications();
        assertEquals("posted once", 1, completedTexts().size());
    }

    /**
     * S2, the reverse direction: the order owns the waybill and holds its own signing card; the other binding's
     * carrier record is attached and its waybill row hidden. Unbinding the order's phone hands ownership to that
     * row: the held card moves there with what it has used (owner 2026-12-09, popup, option `也接着等`). That row has
     * no node newer than the card's pre-signing headline (the order's 已出库 at 100 minutes), so the card keeps waiting
     * there: two refreshes used on the order row and one on that row are the three of the fallback, and it is posted
     * once, with that row's headline. Before the fix the order row became attached and its card was dropped (the
     * waybill row's event is no newer than the order's, so the handoff staged none).
     */
    @Test public void aHeldOrderCardWhoseOwnershipMovesToTheWaybillRowKeepsWaitingThere() throws Exception {
        repository.saveInterface5(feed(PHONE, StatusSemantic.DELIVERY, 100L, delivering()), PHONE);
        ExpressItem parcel = repository.findByWaybill(ZTO, "interface5");
        assertNotNull(parcel);
        listOrder(OTHER, StatusSemantic.TRANSIT, shipped());
        ExpressItem order = repository.findByWaybill(ORDER, "interface5");
        assertNotNull(order);
        assertTrue(repository.saveOrderProjection(order, "interface5", ZTO, "中通快递"));
        // The parcel's phone goes and comes back: the order takes the waybill, and the parcel's record, listed again
        // under the new binding, keeps writing its own row behind the order.
        repository.unbindPhone(PHONE, "interface5");
        repository.bindPhoneLocally(PHONE, "interface5");
        repository.saveInterface5(feed(PHONE, StatusSemantic.DELIVERY, 100L, delivering()), PHONE);
        assertEquals(order.rowId, ownerRowId(ZTO));
        assertFalse("the waybill row is attached", shown(parcel.rowId));
        manager().cancelAll();
        listOrder(OTHER, StatusSemantic.COMPLETED, shipped());
        repository.saveInterface5(feed(PHONE, StatusSemantic.COMPLETED, 100L, delivering()), PHONE);
        assertHeld(order.rowId);

        finishedRefreshes(order.rowId, 2, 0);
        assertHeld(order.rowId);
        String held = holdId(order.rowId);
        repository.unbindPhone(OTHER, "interface5");
        repository.replayPendingNotifications();

        assertEquals(parcel.rowId, ownerRowId(ZTO));
        assertNothingPending(order.rowId);
        assertHeld(parcel.rowId);
        assertEquals("the same hold", held, holdId(parcel.rowId));
        assertEquals("with the refreshes it has used", 2, holdRefreshes(parcel.rowId));
        finishedRefreshes(parcel.rowId, 1, 45);
        repository.replayPendingNotifications();
        assertEquals("the third refresh in all posts it", List.of("快件派送中"), completedTexts());
        assertEquals(1, notificationsOf(parcel.rowId));
        assertNothingPending(parcel.rowId);
        repository.replayPendingNotifications();
        assertEquals("posted once", 1, completedTexts().size());
    }

    /**
     * S2 reverse, as Lite usually meets it: the order was listed before the carrier record, so the attached record
     * has no row of its own until the handoff creates it. The held card moves to that row and keeps waiting there, as
     * above (owner 2026-12-09, popup, option `也接着等`), with the refreshes it used: one more on that row posts it.
     */
    @Test public void aHeldOrderCardWhoseOwnershipMovesToANewWaybillRowKeepsWaitingThere() throws Exception {
        listOrder(OTHER, StatusSemantic.TRANSIT, shipped());
        ExpressItem order = repository.findByWaybill(ORDER, "interface5");
        assertNotNull(order);
        assertTrue(repository.saveOrderProjection(order, "interface5", ZTO, "中通快递"));
        repository.saveInterface5(feed(PHONE, StatusSemantic.DELIVERY, 100L, delivering()), PHONE);
        assertEquals(order.rowId, ownerRowId(ZTO));
        manager().cancelAll();
        listOrder(OTHER, StatusSemantic.COMPLETED, shipped());
        repository.saveInterface5(feed(PHONE, StatusSemantic.COMPLETED, 100L, delivering()), PHONE);
        assertHeld(order.rowId);

        finishedRefreshes(order.rowId, 2, 0);
        assertHeld(order.rowId);
        String held = holdId(order.rowId);
        repository.unbindPhone(OTHER, "interface5");
        repository.replayPendingNotifications();

        long parcel = ownerRowId(ZTO);
        assertTrue("the carrier record's own row took over", parcel > 0L && parcel != order.rowId);
        assertNothingPending(order.rowId);
        assertHeld(parcel);
        assertEquals("the same hold", held, holdId(parcel));
        assertEquals("with the refreshes it has used", 2, holdRefreshes(parcel));
        finishedRefreshes(parcel, 1, 45);
        repository.replayPendingNotifications();
        assertEquals("the third refresh in all posts it", List.of("快件派送中"), completedTexts());
        assertEquals(1, notificationsOf(parcel));
        assertNothingPending(parcel);
        repository.replayPendingNotifications();
        assertEquals("posted once", 1, completedTexts().size());
    }

    /**
     * The projection's vacant handoff (T2): the phone goes while a forced refresh of the held row is in flight (so the
     * card keeps waiting on the vacated row); the other binding's signed order is then projected onto the waybill and
     * takes it with its own row. The held card is posted on the order's row, once, with its current headline.
     */
    @Test public void aHeldCardOfAVacatedRowThatAProjectedOrderTakesIsPostedOnTheOrdersRow() throws Exception {
        ExpressItem parcel = signedWithUnchangedClock(PHONE);
        ExpressItem order;
        me.pipi.deliveries.background.ExpressStatusAlignment.markInFlight(parcel.rowId);
        try {
            repository.unbindPhone(PHONE, "interface5");
            repository.replayPendingNotifications();
            assertHeld(parcel.rowId);
            listOrder(OTHER, StatusSemantic.COMPLETED, signedOrder());
            order = repository.findByWaybill(ORDER, "interface5");
            assertNotNull(order);
            assertHeld(parcel.rowId);

            assertTrue(repository.saveOrderProjection(order, "interface5", ZTO, "中通快递"));
            repository.replayPendingNotifications();
        } finally {
            me.pipi.deliveries.background.ExpressStatusAlignment.unmarkInFlight(parcel.rowId);
        }

        assertEquals("the order's row took the vacated waybill", order.rowId, ownerRowId(ZTO));
        assertEquals(List.of("您的订单已签收"), completedTexts());
        assertEquals(1, notificationsOf(order.rowId));
        assertNothingPending(parcel.rowId);
        assertNothingPending(order.rowId);
        repository.replayPendingNotifications();
        assertEquals("posted once", 1, completedTexts().size());
    }

    /**
     * The rule needs the row after the change to be signed: when a projected order that is still in transit takes the
     * vacated waybill, the held signing card is not carried onto it (no card of any kind is posted for it), and the
     * vacated row, now attached, drops it.
     */
    @Test public void aHeldCardIsNotCarriedOntoARowThatIsNotSigned() throws Exception {
        ExpressItem parcel = signedWithUnchangedClock(PHONE);
        ExpressItem order;
        me.pipi.deliveries.background.ExpressStatusAlignment.markInFlight(parcel.rowId);
        try {
            repository.unbindPhone(PHONE, "interface5");
            repository.replayPendingNotifications();
            assertHeld(parcel.rowId);
            listOrder(OTHER, StatusSemantic.TRANSIT, new String[][]{{at(20), "您的订单已出库"}, {at(5), "您提交了订单"}});
            order = repository.findByWaybill(ORDER, "interface5");
            assertNotNull(order);
            manager().cancelAll();

            assertTrue(repository.saveOrderProjection(order, "interface5", ZTO, "中通快递"));
            repository.replayPendingNotifications();
        } finally {
            me.pipi.deliveries.background.ExpressStatusAlignment.unmarkInFlight(parcel.rowId);
        }

        assertEquals(order.rowId, ownerRowId(ZTO));
        assertEquals("nothing is posted", 0, Shadows.shadowOf(manager()).getAllNotifications().size());
        assertNothingPending(parcel.rowId);
        assertNothingPending(order.rowId);
    }

    /**
     * The observation path's vacant handoff: the phone's own signed order is projected onto its parcel and attached
     * behind it. The phone goes while a forced refresh of the held parcel row is in flight (so the card keeps waiting
     * on the vacated row), comes back, and its order is listed before the parcel: the order's own row takes the
     * vacated waybill. The held card is posted there, once, with that row's current headline.
     */
    @Test public void aHeldCardOfAVacatedRowThatAListedOrderTakesIsPostedOnTheOrdersRow() throws Exception {
        repository.saveInterface5(feed(PHONE, StatusSemantic.DELIVERY, 100L, delivering()), PHONE);
        ExpressItem parcel = repository.findByWaybill(ZTO, "interface5");
        assertNotNull(parcel);
        listOrder(PHONE, StatusSemantic.TRANSIT, new String[][]{{at(20), "您的订单已出库"}, {at(5), "您提交了订单"}});
        ExpressItem order = repository.findByWaybill(ORDER, "interface5");
        assertNotNull(order);
        assertTrue(repository.saveOrderProjection(order, "interface5", ZTO, "中通快递"));
        listOrder(PHONE, StatusSemantic.COMPLETED, signedOrder());
        assertEquals(parcel.rowId, ownerRowId(ZTO));
        manager().cancelAll();
        repository.saveInterface5(feed(PHONE, StatusSemantic.COMPLETED, 100L, delivering()), PHONE);
        assertHeld(parcel.rowId);
        me.pipi.deliveries.background.ExpressStatusAlignment.markInFlight(parcel.rowId);
        try {
            repository.unbindPhone(PHONE, "interface5");
            repository.replayPendingNotifications();
            assertHeld(parcel.rowId);
            repository.bindPhoneLocally(PHONE, "interface5");

            listOrder(PHONE, StatusSemantic.COMPLETED, signedOrder());
            repository.replayPendingNotifications();
        } finally {
            me.pipi.deliveries.background.ExpressStatusAlignment.unmarkInFlight(parcel.rowId);
        }

        assertEquals("the order's own row took the vacated waybill", order.rowId, ownerRowId(ZTO));
        assertEquals(List.of("您的订单已签收"), completedTexts());
        assertEquals(1, notificationsOf(order.rowId));
        assertNothingPending(parcel.rowId);
        assertNothingPending(order.rowId);
        repository.replayPendingNotifications();
        assertEquals("posted once", 1, completedTexts().size());
    }

    /**
     * A projection onto a waybill another row already owns: the parcel row was first seen already signed (no card), and
     * the same phone's order row, shown on its own, holds its signing card. Projecting the order onto the parcel's
     * waybill attaches the order row to the parcel row (the rekey drops the order's own claim): the held card is posted
     * on the parcel row, once, with that row's current headline. Before the fix it was acknowledged unposted.
     */
    @Test public void aHeldOrderCardIsPostedOnTheRowItsProjectionAttachesItTo() throws Exception {
        repository.saveInterface5(feed(PHONE, StatusSemantic.COMPLETED, 100L,
                new String[][]{{at(110), "快件已签收"}, {at(0), "快件已揽收"}}), PHONE);
        ExpressItem parcel = repository.findByWaybill(ZTO, "interface5");
        assertNotNull(parcel);
        assertEquals("first seen signed: no card", 0, completedTexts().size());
        String[][] delivering = {{at(100), "您的订单正在配送途中"}, {at(5), "您提交了订单"}};
        listOrder(PHONE, StatusSemantic.TRANSIT, delivering);
        ExpressItem order = repository.findByWaybill(ORDER, "interface5");
        assertNotNull(order);
        assertTrue(shown(order.rowId));
        manager().cancelAll();
        listOrder(PHONE, StatusSemantic.COMPLETED, delivering);
        assertHeld(order.rowId);

        assertTrue(repository.saveOrderProjection(order, "interface5", ZTO, "中通快递"));
        repository.replayPendingNotifications();

        assertEquals("the parcel row keeps the waybill", parcel.rowId, ownerRowId(ZTO));
        assertFalse(shown(order.rowId));
        assertEquals(List.of("快件已签收"), completedTexts());
        assertEquals(1, notificationsOf(parcel.rowId));
        assertNothingPending(order.rowId);
        assertNothingPending(parcel.rowId);
        repository.replayPendingNotifications();
        assertEquals("posted once", 1, completedTexts().size());
    }

    /**
     * S9: the held card's release is decided after three finished refreshes, but its post fails (notifications not
     * allowed). Unbinding the phone then hands ownership to the order's own row: the decided card moves with the event
     * and, once notifications are allowed, is posted there once, with that row's current headline.
     */
    @Config(sdk = 36)
    @Test public void aDecidedButUnpostedCardMovesToTheRowThatTookOver() throws Exception {
        repository.saveInterface5(feed(PHONE, StatusSemantic.DELIVERY, 100L, delivering()), PHONE);
        ExpressItem parcel = repository.findByWaybill(ZTO, "interface5");
        assertNotNull(parcel);
        listOrder(OTHER, StatusSemantic.TRANSIT, new String[][]{{at(20), "您的订单已出库"}, {at(5), "您提交了订单"}});
        ExpressItem order = repository.findByWaybill(ORDER, "interface5");
        assertNotNull(order);
        assertTrue(repository.saveOrderProjection(order, "interface5", ZTO, "中通快递"));
        listOrder(OTHER, StatusSemantic.COMPLETED, signedOrder());
        manager().cancelAll();
        repository.saveInterface5(feed(PHONE, StatusSemantic.COMPLETED, 100L, delivering()), PHONE);
        assertHeld(parcel.rowId);
        ExpressItem held = repository.find(parcel.rowId);
        ExpressRepository.StatusAlignmentProbe probe = null;
        for (ExpressRepository.StatusAlignmentProbe candidate : repository.statusAlignmentProbes("interface5")) {
            if (candidate.row.rowId == parcel.rowId) probe = candidate;
        }
        assertNotNull(probe);
        String times = ExpressRepository.alignmentTimes(probe);
        long now = System.currentTimeMillis();
        java.util.Map<String, Long> before = repository.statusAlignmentEvidence(held);
        for (int attempt = 0; attempt < 3; attempt++) {
            assertTrue(repository.beginStatusAlignment(held, times, now + attempt * 15L * MINUTE));
            repository.finishStatusAlignment(held, times, before);
        }
        assertEquals("the post failed", 0, Shadows.shadowOf(manager()).getAllNotifications().size());
        assertTrue("the release is decided", new JSONObject(repository.ledgerValue(parcel.rowId,
                ExpressRepository.LEDGER_SIGNING_NOTIFICATION)).has("release"));

        repository.unbindPhone(PHONE, "interface5");
        Shadows.shadowOf(RuntimeEnvironment.getApplication())
                .grantPermissions(android.Manifest.permission.POST_NOTIFICATIONS);
        repository.replayPendingNotifications();

        assertEquals(order.rowId, ownerRowId(ZTO));
        assertEquals(List.of("您的订单已签收"), completedTexts());
        assertEquals(1, notificationsOf(order.rowId));
        assertNothingPending(parcel.rowId);
        assertNothingPending(order.rowId);
        repository.replayPendingNotifications();
        assertEquals("posted once", 1, completedTexts().size());
    }

    /**
     * The misfire handoff, for consistency with the other same-row takeovers: a signed owner row whose card is held, with
     * a miss recorded against its own list, is taken by the other binding's list of the same record. In practice the branch cannot carry an open hold (the owner's
     * own list resets the miss count, and a refresh records no miss against a signed owner), so the miss is written
     * directly.
     * Owner 2026-12-09 (「按建议」): the held card moves with the row and keeps waiting under its own rules and fallback.
     */
    @Test public void aHeldCardOfAMisfiredOwnerRowKeepsWaitingWhenAnotherBindingTakesIt() throws Exception {
        ExpressItem owner = signedWithUnchangedClock(PHONE);
        assertHeld(owner.rowId);
        android.content.ContentValues miss = new android.content.ContentValues();
        miss.put("miss_count", 1);
        assertEquals(1, database.getWritableDatabase().update(ExpressDatabase.AUTOMATIC_OWNERSHIP_TABLE, miss,
                "normalized_waybill=?", new String[]{ZTO}));

        repository.saveInterface5(feed(OTHER, StatusSemantic.COMPLETED, 100L, delivering()), OTHER);
        repository.replayPendingNotifications();

        assertEquals(owner.rowId, ownerRowId(ZTO));
        assertEquals(OTHER, repository.find(owner.rowId).phone);
        assertEquals("the miss is settled", 0L, ownershipNumber(ZTO, "miss_count"));
        assertEquals("the card keeps waiting", 0, completedTexts().size());
        assertHeld(owner.rowId);
    }

    /**
     * S1: another binding lists the same waybill record, so unbinding the owner's phone hands the same row to it (a new
     * owner phone and generation).
     * Owner 2026-12-09 (「按建议」): the held card moves with the row and keeps waiting under its own rules and fallback.
     */
    @Test public void aHeldCardWhoseRowPassesToAnotherBindingKeepsWaiting() throws Exception {
        ExpressItem owner = signedWithUnchangedClock(PHONE);
        assertHeld(owner.rowId);
        repository.saveInterface5(feed(OTHER, StatusSemantic.COMPLETED, 100L, delivering()), OTHER);
        assertHeld(owner.rowId);

        repository.unbindPhone(PHONE, "interface5");
        repository.replayPendingNotifications();

        assertEquals(owner.rowId, ownerRowId(ZTO));
        assertEquals(OTHER, repository.find(owner.rowId).phone);
        assertEquals("the card keeps waiting", 0, completedTexts().size());
        assertHeld(owner.rowId);
    }

    /**
     * A release already decided for the held event is posted as decided across the S1 handoff, never re-decided with
     * the current headline.
     */
    @Test public void aDecidedReleaseIsPostedAsDecidedAcrossTheHandoff() throws Exception {
        ExpressItem owner = signedWithUnchangedClock(PHONE);
        repository.saveInterface5(feed(OTHER, StatusSemantic.COMPLETED, 100L, delivering()), OTHER);
        JSONObject hold = new JSONObject(repository.ledgerValue(owner.rowId,
                ExpressRepository.LEDGER_SIGNING_NOTIFICATION));
        hold.put("release", new JSONObject().put("token", hold.getString("token"))
                .put("detail", "快件已签收，签收人：本人").put("time", at(100))
                .put("semantic", StatusSemantic.COMPLETED.name()));
        assertTrue(repository.claimLedger(owner.rowId, ExpressRepository.LEDGER_SIGNING_NOTIFICATION, hold.toString()));
        assertEquals(0, completedTexts().size());

        repository.unbindPhone(PHONE, "interface5");
        repository.replayPendingNotifications();

        assertEquals(OTHER, repository.find(owner.rowId).phone);
        assertEquals(List.of("快件已签收，签收人：本人"), completedTexts());
        assertNothingPending(owner.rowId);
    }

    /**
     * §5.2: an account record writes into the same-number manual row (the row's owner changes from manual to the
     * account binding on the same row id).
     * Owner 2026-12-09 (「按建议」): the held card moves with the row and keeps waiting under its own rules and fallback.
     */
    @Test public void aHeldManualCardWhoseRowAnAccountRecordTakesKeepsWaiting() throws Exception {
        manual(StatusSemantic.DELIVERY);
        ExpressItem row = repository.findByWaybill(ZTO, "interface5");
        assertNotNull(row);
        assertTrue(row.manuallyAdded);
        manager().cancelAll();
        manual(StatusSemantic.COMPLETED);
        assertHeld(row.rowId);

        repository.saveInterface5(feed(PHONE, StatusSemantic.COMPLETED, 100L, delivering()), PHONE);
        repository.replayPendingNotifications();

        ExpressItem taken = repository.find(row.rowId);
        assertFalse("the account record took the manual row", taken.manuallyAdded);
        assertEquals(row.rowId, ownerRowId(ZTO));
        assertEquals("the card keeps waiting", 0, completedTexts().size());
        assertHeld(row.rowId);
    }

    /**
     * A rebind: the phone goes while a forced refresh of the row is in flight (so the card keeps waiting), comes back
     * under a new generation and lists the parcel again into the same row.
     * Owner 2026-12-09 (「按建议」): the held card moves with the row and keeps waiting under its own rules and fallback.
     */
    @Test public void aHeldCardWhoseVacatedRowIsRelistedUnderANewGenerationKeepsWaiting() throws Exception {
        ExpressItem owner = signedWithUnchangedClock(PHONE);
        String generation = repository.bindingGeneration(PHONE, "interface5");
        me.pipi.deliveries.background.ExpressStatusAlignment.markInFlight(owner.rowId);
        try {
            repository.unbindPhone(PHONE, "interface5");
            repository.replayPendingNotifications();
            assertHeld(owner.rowId);
            repository.bindPhoneLocally(PHONE, "interface5");
            assertFalse(generation.equals(repository.bindingGeneration(PHONE, "interface5")));

            repository.saveInterface5(feed(PHONE, StatusSemantic.COMPLETED, 100L, delivering()), PHONE);
            repository.replayPendingNotifications();
        } finally {
            me.pipi.deliveries.background.ExpressStatusAlignment.unmarkInFlight(owner.rowId);
        }

        assertEquals(owner.rowId, ownerRowId(ZTO));
        assertEquals("the card keeps waiting", 0, completedTexts().size());
        assertHeld(owner.rowId);
    }

    /**
     * The same row passes to another phone: a provisional order row one binding listed, signed and held, is taken by
     * the other binding's qualified record of the same order.
     * Owner 2026-12-09 (「按建议」): the held card moves with the row and keeps waiting under its own rules and fallback.
     */
    @Test public void aHeldCardWhoseProvisionalRowAnotherPhoneTakesKeepsWaiting() throws Exception {
        repository.saveInterface5OrderSummary(orderPacket("", "", StatusSemantic.TRANSIT, shipped(), PHONE), PHONE);
        ExpressItem order = repository.findByWaybill(ORDER, "interface5");
        assertNotNull(order);
        assertEquals("a provisional row: nothing owns it yet", -1L, ownerRowId(ORDER));
        manager().cancelAll();
        repository.saveInterface5OrderSummary(orderPacket("", "", StatusSemantic.COMPLETED, shipped(), PHONE), PHONE);
        assertHeld(order.rowId);

        listOrder(OTHER, StatusSemantic.COMPLETED, shipped());
        repository.replayPendingNotifications();

        assertEquals(order.rowId, ownerRowId(ORDER));
        assertEquals(OTHER, repository.find(order.rowId).phone);
        assertEquals("the card keeps waiting", 0, completedTexts().size());
        assertHeld(order.rowId);
    }

    /** SF keeps its existing rule: the S1 handoff of an SF row leaves its open hold waiting. */
    @Test public void anSfHoldKeepsWaitingAcrossTheSameHandoff() throws Exception {
        repository.saveInterface5(sfFeed(PHONE, StatusSemantic.DELIVERY), PHONE);
        ExpressItem owner = repository.findByWaybill(SF, "interface5");
        assertNotNull(owner);
        manager().cancelAll();
        repository.saveInterface5(sfFeed(PHONE, StatusSemantic.COMPLETED), PHONE);
        assertHeld(owner.rowId);
        String hold = holdId(owner.rowId);
        repository.saveInterface5(sfFeed(OTHER, StatusSemantic.COMPLETED), OTHER);

        repository.unbindPhone(PHONE, "interface5");
        repository.replayPendingNotifications();

        assertEquals(owner.rowId, ownerRowId(SF));
        assertEquals(OTHER, repository.find(owner.rowId).phone);
        assertEquals("the SF card still waits", 0, completedTexts().size());
        assertEquals("under the same hold", hold, holdId(owner.rowId));
    }

    /**
     * S3 as the reviewer saw it: the manual row's card goes out when the projected order hides it; the order row's
     * own signing, which arrives with the takeover, gets its own hold as usual; nothing is posted twice.
     */
    @Test public void aSigningThatArrivesWithTheTakeoverStillGetsItsOwnHold() throws Exception {
        manual(StatusSemantic.DELIVERY);
        ExpressItem row = repository.findByWaybill(ZTO, "interface5");
        assertNotNull(row);
        manager().cancelAll();
        manual(StatusSemantic.COMPLETED);
        assertHeld(row.rowId);
        repository.saveInterface5OrderSummary(orderPacket("", "", StatusSemantic.TRANSIT,
                new String[][]{{at(20), "您的订单已出库"}, {at(5), "您提交了订单"}}, PHONE), PHONE);
        ExpressItem order = repository.findByWaybill(ORDER, "interface5");
        assertNotNull(order);
        assertTrue(repository.saveOrderProjection(order, "interface5", ZTO, ""));
        assertEquals("the manual row's card went out when the order hid it", List.of("快件派送中"), completedTexts());
        assertNothingPending(row.rowId);
        manager().cancelAll();

        listOrder(PHONE, StatusSemantic.COMPLETED, new String[][]{{at(100), "您的订单已签收"},
                {at(20), "您的订单已出库"}, {at(5), "您提交了订单"}});
        assertEquals("the order took the waybill", order.rowId, ownerRowId(ZTO));
        assertHeld(order.rowId);
        repository.replayPendingNotifications();
        assertEquals(0, completedTexts().size());
        assertNothingPending(row.rowId);
    }

    /**
     * S3b as the reviewer saw it: the provisional order was already signed, so the manual row's card goes out at its
     * signing, and the takeover stages nothing on either row: one card in all.
     */
    @Test public void aTakeoverByAnAlreadySignedOrderPostsNothingMore() throws Exception {
        manual(StatusSemantic.DELIVERY);
        ExpressItem row = repository.findByWaybill(ZTO, "interface5");
        assertNotNull(row);
        String[][] signedOrder = {{at(100), "您的订单已签收"}, {at(20), "您的订单已出库"}, {at(5), "您提交了订单"}};
        repository.saveInterface5OrderSummary(orderPacket("", "", StatusSemantic.COMPLETED, signedOrder, PHONE), PHONE);
        ExpressItem order = repository.findByWaybill(ORDER, "interface5");
        assertNotNull(order);
        assertTrue(repository.saveOrderProjection(order, "interface5", ZTO, ""));
        manager().cancelAll();
        manual(StatusSemantic.COMPLETED);
        assertEquals(List.of("快件派送中"), completedTexts());

        listOrder(PHONE, StatusSemantic.COMPLETED, signedOrder);
        repository.replayPendingNotifications();

        assertEquals(order.rowId, ownerRowId(ZTO));
        assertNothingPending(row.rowId);
        assertNothingPending(order.rowId);
        assertEquals("one card in all", List.of("快件派送中"), completedTexts());
    }

    /**
     * S2u: as S2, but the other binding's order row is still in transit when the unbind hands it the waybill. The held
     * card is retired on purpose (as iOS review D and Pipi retire a card whose row is no longer signed): its event and
     * hold go, one diagnostic line is logged, and no signing card is posted (the order row, shown now, gets its own
     * 运输中 card as before). When the order row signs it gets its own card through its own hold path.
     */
    @Test public void aHeldCardIsRetiredAndLoggedWhenItsWaybillPassesToARowThatIsNotSigned() throws Exception {
        repository.saveInterface5(feed(PHONE, StatusSemantic.DELIVERY, 100L, delivering()), PHONE);
        ExpressItem parcel = repository.findByWaybill(ZTO, "interface5");
        assertNotNull(parcel);
        listOrder(OTHER, StatusSemantic.TRANSIT, new String[][]{{at(20), "您的订单已出库"}, {at(5), "您提交了订单"}});
        ExpressItem order = repository.findByWaybill(ORDER, "interface5");
        assertNotNull(order);
        assertTrue(repository.saveOrderProjection(order, "interface5", ZTO, "中通快递"));
        assertEquals(parcel.rowId, ownerRowId(ZTO));
        manager().cancelAll();
        repository.saveInterface5(feed(PHONE, StatusSemantic.COMPLETED, 100L, delivering()), PHONE);
        assertHeld(parcel.rowId);
        ShadowLog.clear();

        repository.unbindPhone(PHONE, "interface5");
        repository.replayPendingNotifications();

        assertEquals(order.rowId, ownerRowId(ZTO));
        assertEquals(StatusSemantic.TRANSIT, repository.find(order.rowId).semantic);
        assertEquals("no signing card", List.of(), completedTexts());
        assertNothingPending(parcel.rowId);
        assertNothingPending(order.rowId);
        assertEquals("one retire is logged", 1, skipped("signing_retired_takeover_not_signed"));

        listOrder(OTHER, StatusSemantic.COMPLETED, signedOrder());
        repository.replayPendingNotifications();
        assertEquals("the order row's own card", List.of("您的订单已签收"), completedTexts());
        assertEquals(1, notificationsOf(order.rowId));
        assertNothingPending(order.rowId);
    }

    /**
     * C1: the parcel row posts its own signing card first (快件已签收, newer than the headline before it). Then the same
     * phone's order signs and holds, and its projection attaches it to the parcel row. The parcel row already posted
     * for its current status, so the moved card is retired and logged instead of posting the same alert again (the
     * same notification id and text): one card in all.
     */
    @Test public void aCardMovedOntoARowThatAlreadyPostedItsSigningIsRetired() throws Exception {
        repository.saveInterface5(feed(PHONE, StatusSemantic.DELIVERY, 100L, delivering()), PHONE);
        ExpressItem parcel = repository.findByWaybill(ZTO, "interface5");
        assertNotNull(parcel);
        String[][] delivering = {{at(100), "您的订单正在配送途中"}, {at(20), "您的订单已出库"}, {at(5), "您提交了订单"}};
        listOrder(PHONE, StatusSemantic.DELIVERY, delivering);
        ExpressItem order = repository.findByWaybill(ORDER, "interface5");
        assertNotNull(order);
        assertTrue(shown(order.rowId));
        manager().cancelAll();
        repository.saveInterface5(feed(PHONE, StatusSemantic.COMPLETED, 105L,
                new String[][]{{at(105), "快件已签收"}, {at(100), "快件派送中"}, {at(0), "快件已揽收"}}), PHONE);
        assertEquals("the parcel row's own card", List.of("快件已签收"), completedTexts());
        manager().cancelAll();
        listOrder(PHONE, StatusSemantic.COMPLETED, delivering);
        assertHeld(order.rowId);
        ShadowLog.clear();

        assertTrue(repository.saveOrderProjection(order, "interface5", ZTO, "中通快递"));
        repository.replayPendingNotifications();

        assertEquals(parcel.rowId, ownerRowId(ZTO));
        assertFalse(shown(order.rowId));
        assertEquals("the alert is not repeated", 0, Shadows.shadowOf(manager()).getAllNotifications().size());
        assertNothingPending(order.rowId);
        assertNothingPending(parcel.rowId);
        assertEquals("one retire is logged", 1, skipped("signing_retired_already_posted"));
    }

    /**
     * 4039 review (2026-12-08), round 11 (cross-client check c): as C1, but a later signed node moves the parcel row's
     * status time after its own card was posted. The moved card is still retired as already posted: one card in all.
     */
    @Test public void aCardMovedAfterALaterSignedNodeOfThePostedRowIsRetired() throws Exception {
        repository.saveInterface5(feed(PHONE, StatusSemantic.DELIVERY, 100L, delivering()), PHONE);
        ExpressItem parcel = repository.findByWaybill(ZTO, "interface5");
        String[][] delivering = {{at(100), "您的订单正在配送途中"}, {at(20), "您的订单已出库"}, {at(5), "您提交了订单"}};
        listOrder(PHONE, StatusSemantic.DELIVERY, delivering);
        ExpressItem order = repository.findByWaybill(ORDER, "interface5");
        assertTrue(shown(order.rowId));
        manager().cancelAll();
        repository.saveInterface5(feed(PHONE, StatusSemantic.COMPLETED, 105L,
                new String[][]{{at(105), "快件已签收"}, {at(100), "快件派送中"}, {at(0), "快件已揽收"}}), PHONE);
        assertEquals("the parcel row's own card", List.of("快件已签收"), completedTexts());
        repository.saveInterface5(feed(PHONE, StatusSemantic.COMPLETED, 110L,
                new String[][]{{at(110), "快件已签收，签收人：本人"}, {at(105), "快件已签收"}, {at(100), "快件派送中"},
                        {at(0), "快件已揽收"}}), PHONE);
        repository.replayPendingNotifications();
        manager().cancelAll();
        listOrder(PHONE, StatusSemantic.COMPLETED, delivering);
        assertHeld(order.rowId);

        assertTrue(repository.saveOrderProjection(order, "interface5", ZTO, "中通快递"));
        repository.replayPendingNotifications();

        assertEquals(parcel.rowId, ownerRowId(ZTO));
        assertEquals("the alert is not repeated", 0, Shadows.shadowOf(manager()).getAllNotifications().size());
        assertNothingPending(order.rowId);
        assertNothingPending(parcel.rowId);
    }

    /**
     * N1, T2: a manual row holds its signing card; the same phone's signed provisional order is projected onto the
     * number with a carrier, and the order row becomes the owner (it never held the number, the manual row never did
     * either). The manual row is attached from now on: its card goes to the order row, posted once with that row's
     * current headline. Before the fix it was acknowledged unposted.
     */
    @Test public void aHeldManualCardIsPostedOnTheOrderRowAProjectionMakesTheOwner() throws Exception {
        ExpressItem row = heldManual();
        ExpressItem order = provisionalSignedOrder();

        assertTrue(repository.saveOrderProjection(order, "interface5", ZTO, "中通快递"));
        repository.replayPendingNotifications();

        assertEquals(order.rowId, ownerRowId(ZTO));
        assertFalse(shown(row.rowId));
        assertEquals(List.of("您的订单已签收"), completedTexts());
        assertEquals(1, notificationsOf(order.rowId));
        assertNothingPending(row.rowId);
        assertNothingPending(order.rowId);
        repository.replayPendingNotifications();
        assertEquals("posted once", 1, completedTexts().size());
    }

    /**
     * N1, rekey: as T2, but the order is qualified and owns its order number; the projection without a carrier moves
     * that ownership onto the waybill. The manual row's held card goes to the order row, where it waits for the
     * carrier like any card of that row (T23), and is posted once the carrier is matched: one card.
     */
    @Test public void aHeldManualCardIsPostedOnTheOrderRowWhoseOwnershipIsRekeyedOntoTheNumber() throws Exception {
        ExpressItem row = heldManual();
        listOrder(PHONE, StatusSemantic.COMPLETED, signedOrder());
        ExpressItem order = repository.findByWaybill(ORDER, "interface5");
        assertNotNull(order);
        assertEquals(order.rowId, ownerRowId(ORDER));
        assertEquals(-1L, ownerRowId(ZTO));
        assertHeld(row.rowId);

        assertTrue(repository.saveOrderProjection(order, "interface5", ZTO, ""));
        repository.replayPendingNotifications();

        assertEquals(order.rowId, ownerRowId(ZTO));
        assertEquals(-1L, ownerRowId(ORDER));
        assertFalse(shown(row.rowId));
        assertNothingPending(row.rowId);
        assertFalse("the card waits on the order row for its carrier", outbox(order.rowId).isEmpty());
        assertEquals(0, completedTexts().size());
        assertTrue(repository.saveOrderProjection(order, "interface5", ZTO, "中通快递"));
        repository.replayPendingNotifications();
        assertEquals(List.of("您的订单已签收"), completedTexts());
        assertEquals(1, notificationsOf(order.rowId));
        assertNothingPending(row.rowId);
        assertNothingPending(order.rowId);
    }

    /**
     * N1, claim: the manual row's card is held while a forced refresh of it is in flight; the provisional order's
     * projection without a carrier lists it under the number, and the order's qualified record then claims the number.
     * The card goes to the order row, waits there for the carrier (T23), and is posted once it is matched: one card.
     */
    @Test public void aHeldManualCardIsPostedOnTheOrderRowWhoseRecordClaimsTheNumber() throws Exception {
        ExpressItem row = heldManual();
        ExpressItem order = provisionalSignedOrder();
        me.pipi.deliveries.background.ExpressStatusAlignment.markInFlight(row.rowId);
        try {
            assertTrue(repository.saveOrderProjection(order, "interface5", ZTO, ""));
            assertEquals(-1L, ownerRowId(ZTO));
            assertHeld(row.rowId);
            listOrder(PHONE, StatusSemantic.COMPLETED, signedOrder());
            assertEquals(order.rowId, ownerRowId(ZTO));
            assertNothingPending(row.rowId);
            assertFalse("the card is on the order row", outbox(order.rowId).isEmpty());
        } finally {
            me.pipi.deliveries.background.ExpressStatusAlignment.unmarkInFlight(row.rowId);
        }
        repository.replayPendingNotifications();
        assertEquals(0, completedTexts().size());
        order = repository.findByWaybill(ORDER, "interface5");
        assertTrue(repository.saveOrderProjection(order, "interface5", ZTO, "中通快递"));
        repository.replayPendingNotifications();

        assertEquals(List.of("您的订单已签收"), completedTexts());
        assertEquals(1, notificationsOf(order.rowId));
        assertNothingPending(row.rowId);
        assertNothingPending(order.rowId);
    }

    /**
     * N1 with a decided release: the manual row's release is decided after three finished refreshes but its post fails
     * (notifications not allowed); then the projection makes the order row the owner. The decided card goes to the
     * order row and, once notifications are allowed, is posted there once.
     */
    @Config(sdk = 36)
    @Test public void aDecidedManualReleaseMovesToTheOrderRowAProjectionMakesTheOwner() throws Exception {
        ExpressItem row = heldManual();
        ExpressItem order = provisionalSignedOrder();
        ExpressItem held = repository.find(row.rowId);
        ExpressRepository.StatusAlignmentProbe probe = null;
        for (ExpressRepository.StatusAlignmentProbe candidate : repository.statusAlignmentProbes("interface5")) {
            if (candidate.row.rowId == row.rowId) probe = candidate;
        }
        assertNotNull(probe);
        String times = ExpressRepository.alignmentTimes(probe);
        long now = System.currentTimeMillis();
        java.util.Map<String, Long> before = repository.statusAlignmentEvidence(held);
        for (int attempt = 0; attempt < 3; attempt++) {
            assertTrue(repository.beginStatusAlignment(held, times, now + attempt * 15L * MINUTE));
            repository.finishStatusAlignment(held, times, before);
        }
        assertEquals("the post failed", 0, Shadows.shadowOf(manager()).getAllNotifications().size());
        assertTrue("the release is decided", new JSONObject(repository.ledgerValue(row.rowId,
                ExpressRepository.LEDGER_SIGNING_NOTIFICATION)).has("release"));

        assertTrue(repository.saveOrderProjection(order, "interface5", ZTO, "中通快递"));
        Shadows.shadowOf(RuntimeEnvironment.getApplication())
                .grantPermissions(android.Manifest.permission.POST_NOTIFICATIONS);
        repository.replayPendingNotifications();

        assertEquals(order.rowId, ownerRowId(ZTO));
        assertEquals(List.of("您的订单已签收"), completedTexts());
        assertEquals(1, notificationsOf(order.rowId));
        assertNothingPending(row.rowId);
        assertNothingPending(order.rowId);
    }

    /**
     * B1g, kept: the parcel row owns its waybill and holds its card; the same phone's signed order projected onto it is
     * attached to it. The parcel row keeps its own hold, and its three finished refreshes post one card.
     */
    @Test public void aHeldCardOfTheRowThatOwnsItsWaybillStaysItsOwnWhenAnOrderIsProjectedOntoIt() throws Exception {
        ExpressItem parcel = signedWithUnchangedClock(PHONE);
        listOrder(PHONE, StatusSemantic.COMPLETED, signedOrder());
        ExpressItem order = repository.findByWaybill(ORDER, "interface5");
        assertNotNull(order);
        assertTrue(repository.saveOrderProjection(order, "interface5", ZTO, "中通快递"));
        repository.replayPendingNotifications();
        assertEquals(parcel.rowId, ownerRowId(ZTO));
        assertHeld(parcel.rowId);

        ExpressRepository.StatusAlignmentProbe probe = null;
        for (ExpressRepository.StatusAlignmentProbe candidate : repository.statusAlignmentProbes("interface5")) {
            if (candidate.row.rowId == parcel.rowId) probe = candidate;
        }
        assertNotNull(probe);
        String times = ExpressRepository.alignmentTimes(probe);
        ExpressItem held = repository.find(parcel.rowId);
        long now = System.currentTimeMillis();
        java.util.Map<String, Long> before = repository.statusAlignmentEvidence(held);
        for (int attempt = 0; attempt < 3; attempt++) {
            assertTrue(repository.beginStatusAlignment(held, times, now + attempt * 15L * MINUTE));
            repository.finishStatusAlignment(held, times, before);
        }
        repository.replayPendingNotifications();

        assertEquals(List.of("快件派送中"), completedTexts());
        assertEquals(1, notificationsOf(parcel.rowId));
        assertNothingPending(parcel.rowId);
        assertNothingPending(order.rowId);
    }

    /** A manual row of the number whose signing card is held (its headline is the 派送中 node at the same minute). */
    private ExpressItem heldManual() throws Exception {
        manual(StatusSemantic.DELIVERY);
        ExpressItem row = repository.findByWaybill(ZTO, "interface5");
        assertNotNull(row);
        assertTrue(row.manuallyAdded);
        manager().cancelAll();
        manual(StatusSemantic.COMPLETED);
        assertHeld(row.rowId);
        assertTrue(shown(row.rowId));
        return row;
    }

    /** The phone's signed order without a carrier code (provisional: it owns no number), shown on its own. */
    private ExpressItem provisionalSignedOrder() {
        repository.saveInterface5OrderSummary(orderPacket("", "", StatusSemantic.COMPLETED, signedOrder(), PHONE),
                PHONE);
        ExpressItem order = repository.findByWaybill(ORDER, "interface5");
        assertNotNull(order);
        assertEquals(-1L, ownerRowId(ORDER));
        assertTrue(shown(order.rowId));
        return order;
    }

    /** The diagnostic lines that skipped a notification for {@code reason}. */
    private int skipped(String reason) {
        int count = 0;
        for (ShadowLog.LogItem item : ShadowLog.getLogsForTag(me.pipi.deliveries.network.ExpressLog.TAG)) {
            if (item.msg.contains(" notification.skipped ") && item.msg.contains("skipReason=" + reason)) count++;
        }
        return count;
    }

    private void assertHeld(long rowId) {
        assertEquals("no card while the signing is held", 0, completedTexts().size());
        assertFalse("an event is pending", outbox(rowId).isEmpty());
        assertFalse("a hold is open", repository.ledgerValue(rowId, ExpressRepository.LEDGER_SIGNING_NOTIFICATION)
                .isEmpty());
    }

    private void assertNothingPending(long rowId) {
        assertEquals("no pending event", "", outbox(rowId));
        assertEquals("no hold", "", repository.ledgerValue(rowId, ExpressRepository.LEDGER_SIGNING_NOTIFICATION));
    }

    private String holdId(long rowId) throws Exception {
        String value = repository.ledgerValue(rowId, ExpressRepository.LEDGER_SIGNING_NOTIFICATION);
        return value.isEmpty() ? "" : new JSONObject(value).optString("id");
    }

    private ExpressItem signedWithUnchangedClock(String phone) throws Exception {
        repository.saveInterface5(feed(phone, StatusSemantic.DELIVERY, 100L, delivering()), phone);
        ExpressItem owner = repository.findByWaybill(ZTO, "interface5");
        assertNotNull(owner);
        manager().cancelAll();
        repository.saveInterface5(feed(phone, StatusSemantic.COMPLETED, 100L, delivering()), phone);
        ExpressItem signed = repository.find(owner.rowId);
        assertEquals(StatusSemantic.COMPLETED, signed.semantic);
        assertEquals("快件派送中", signed.latestDetail);
        return signed;
    }

    private void manual(StatusSemantic semantic) throws Exception {
        String[][] nodes = delivering();
        repository.saveManualQueryResult(new ExpressQueryResult(ZTO, "ZTO", "中通快递", semantic,
                base + 100L * MINUTE, nodes[0][0], nodes[0][1], StatusAlignmentPresentationTest.tracks(nodes),
                "", PHONE, "meizu", "", "", "")
                .withManualStatusEvidence(semantic.label, true), PHONE, "interface5");
    }

    private void listOrder(String phone, StatusSemantic semantic, String[][] nodes) {
        repository.saveInterface5OrderSummary(orderPacket("JDKD", "京东商品快递", semantic, nodes, phone), phone);
    }

    private ExpressQueryResult orderPacket(String code, String name, StatusSemantic semantic, String[][] nodes,
            String phone) {
        long eventAt = ExpressSourcePolicy.parseEventTime(nodes[0][0]);
        try {
            return new ExpressQueryResult(ORDER, code, name, semantic, eventAt, nodes[0][0], nodes[0][1],
                    StatusAlignmentPresentationTest.tracks(nodes), "", phone, "interface5", "", "", "JingDong")
                    .withWorkerStatus(WorkerStatusProjection.read(new JSONObject()
                            .put("normalizedStatus", new JSONObject().put("version", 1)
                                    .put("scope", "ORDER").put("semantic", semantic.name())
                                    .put("code", "SERVER_ENUM").put("text", semantic.label).put("priority", 0)
                                    .put("eventAtMs", eventAt).put("structured", true))));
        } catch (Exception impossible) {
            throw new IllegalStateException(impossible);
        }
    }

    private ExpressQueryResult feed(String phone, StatusSemantic semantic, long minutes, String[][] nodes)
            throws Exception {
        return new ExpressQueryResult(ZTO, "ZTO", "中通快递", semantic, base + minutes * MINUTE,
                nodes[0][0], nodes[0][1], StatusAlignmentPresentationTest.tracks(nodes),
                "", phone, "interface5", "", "", "ZhongTong")
                .withWorkerStatus(StatusAlignmentPresentationTest.structured(semantic, base + minutes * MINUTE));
    }

    private ExpressQueryResult sfFeed(String phone, StatusSemantic semantic) throws Exception {
        String[][] nodes = {{at(100), "快件派送中"}, {at(0), "顺丰速运 已收取快件"}};
        return new ExpressQueryResult(SF, "SF", "顺丰速运", semantic, base + 100L * MINUTE, nodes[0][0], nodes[0][1],
                StatusAlignmentPresentationTest.tracks(nodes), "", phone, "interface5", "", "", "ShunFeng")
                .withWorkerStatus(StatusAlignmentPresentationTest.structured(semantic, base + 100L * MINUTE));
    }

    /** The order's nodes: shipped at 100 minutes, the carrier's 派送中 minute, so neither row's event is newer. */
    private String[][] shipped() {
        return new String[][]{{at(100), "您的订单已出库"}, {at(5), "您提交了订单"}};
    }

    /**
     * The order's signing node at 110 minutes is newer than the parcel's pre-signing headline (派送中 at 100): a held
     * card moved onto the order row is posted there at once (owner 2026-12-09, popup, option `也接着等`).
     */
    private String[][] signedOrder() {
        return new String[][]{{at(110), "您的订单已签收"}, {at(20), "您的订单已出库"}, {at(5), "您提交了订单"}};
    }

    /** {@code count} forced refreshes of row {@code rowId} that dispatched and finished, from {@code minutes} on. */
    private void finishedRefreshes(long rowId, int count, long minutes) {
        ExpressItem held = repository.find(rowId);
        ExpressRepository.StatusAlignmentProbe probe = null;
        for (ExpressRepository.StatusAlignmentProbe candidate : repository.statusAlignmentProbes("interface5")) {
            if (candidate.row.rowId == rowId) probe = candidate;
        }
        assertNotNull(probe);
        String times = ExpressRepository.alignmentTimes(probe);
        long now = System.currentTimeMillis() + minutes * MINUTE;
        java.util.Map<String, Long> before = repository.statusAlignmentEvidence(held);
        for (int attempt = 0; attempt < count; attempt++) {
            assertTrue(repository.beginStatusAlignment(held, times, now + attempt * 15L * MINUTE));
            repository.finishStatusAlignment(held, times, before);
        }
    }

    private int holdRefreshes(long rowId) throws Exception {
        String value = repository.ledgerValue(rowId, ExpressRepository.LEDGER_SIGNING_NOTIFICATION);
        return value.isEmpty() ? -1 : new JSONObject(value).optInt("refreshes");
    }

    /** The untyped 派送中 node at 100 minutes is the newest; the feeds keep their status time at 100. */
    private String[][] delivering() {
        return new String[][]{{at(100), "快件派送中"}, {at(0), "快件已揽收"}};
    }

    private boolean shown(long rowId) {
        for (ExpressItem item : repository.listVisible("interface5")) if (item.rowId == rowId) return true;
        return false;
    }

    private String outbox(long rowId) {
        try (Cursor cursor = database.getReadableDatabase().query(ExpressDatabase.NOTIFICATION_OUTBOX_TABLE,
                new String[]{"event_token"}, "owner_row_id=?", new String[]{Long.toString(rowId)},
                null, null, null)) {
            return cursor.moveToFirst() ? cursor.getString(0) : "";
        }
    }

    private long ownerRowId(String waybill) {
        try (Cursor cursor = database.getReadableDatabase().query(ExpressDatabase.AUTOMATIC_OWNERSHIP_TABLE,
                new String[]{"owner_row_id"}, "normalized_waybill=?", new String[]{waybill}, null, null, null)) {
            return cursor.moveToFirst() ? cursor.getLong(0) : -1L;
        }
    }

    private long ownershipNumber(String waybill, String column) {
        try (Cursor cursor = database.getReadableDatabase().query(ExpressDatabase.AUTOMATIC_OWNERSHIP_TABLE,
                new String[]{column}, "normalized_waybill=?", new String[]{waybill}, null, null, null)) {
            return cursor.moveToFirst() ? cursor.getLong(0) : -1L;
        }
    }

    private int notificationsOf(long rowId) {
        int count = 0;
        for (android.service.notification.StatusBarNotification posted : manager().getActiveNotifications()) {
            if (posted.getId() == (int) rowId
                    && "express_completed".equals(posted.getNotification().getChannelId())) count++;
        }
        return count;
    }

    private List<String> completedTexts() {
        List<String> texts = new ArrayList<>();
        for (Notification notification : Shadows.shadowOf(manager()).getAllNotifications()) {
            if ("express_completed".equals(notification.getChannelId())) texts.add(text(notification));
        }
        return texts;
    }

    private NotificationManager manager() {
        return context.getSystemService(NotificationManager.class);
    }

    private static String text(Notification notification) {
        CharSequence text = notification.extras.getCharSequence(Notification.EXTRA_TEXT);
        return text == null ? "" : text.toString().replace("​", "");
    }

    private String at(long minutes) {
        SimpleDateFormat format = new SimpleDateFormat("yyyy-MM-dd HH:mm:ss", Locale.ROOT);
        format.setTimeZone(TimeZone.getTimeZone("Asia/Shanghai"));
        return format.format(new Date(base + minutes * MINUTE));
    }
}

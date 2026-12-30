package me.pipi.deliveries.notification;

import static org.junit.Assert.*;
import android.app.Application;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.content.Context;
import android.content.Intent;
import java.util.List;
import me.pipi.deliveries.feature.express.ExpressDetailActivity;
import me.pipi.deliveries.model.ExpressItem;
import me.pipi.deliveries.model.StatusSemantic;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.Shadows;
import org.robolectric.annotation.Config;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 31, manifest = Config.NONE, application = Application.class)
public class ExpressLiveNotificationsTest {
    Context context;
    NotificationManager manager;
    @Before public void setup() {
        ExpressNotifications.setManufacturerOverrideForTest(null);
        context = RuntimeEnvironment.getApplication();
        Shadows.shadowOf((Application) context).grantPermissions(android.Manifest.permission.POST_NOTIFICATIONS);
        context.getSharedPreferences("express_live_settings", 0).edit().clear().commit();
        ExpressLiveNotifications.restoreOnForeground(context);
        manager = context.getSystemService(NotificationManager.class);
        manager.cancelAll();
    }

    @Test public void liveUsesExistingStatusOrderAndOmitsCodeActions() {
        ExpressItem delivery = item(1, StatusSemantic.DELIVERY);
        ExpressItem pickup = item(2, StatusSemantic.WAITING_PICKUP);
        ExpressLiveNotifications.sync(context, List.of(delivery, pickup, item(3, StatusSemantic.WAITING_PICKUP)));
        Notification live = live();
        assertEquals("待取件 2 件", live.extras.getCharSequence(Notification.EXTRA_TITLE).toString());
        assertTrue((live.flags & Notification.FLAG_ONGOING_EVENT) != 0);
        assertNull(live.actions);
        assertTrue(live.extras.getBoolean("android.requestPromotedOngoing"));
        assertFalse(live.extras.getBoolean(Notification.EXTRA_COLORIZED));
        Intent open = Shadows.shadowOf(live.contentIntent).getSavedIntent();
        assertEquals(2, open.getLongExtra(ExpressDetailActivity.EXTRA_ROW_ID, -1));
        assertTrue(open.getBooleanExtra(ExpressDetailActivity.EXTRA_MISSING_OPENS_LIST, false));
        assertEquals(ExpressDetailActivity.class.getName(), open.getComponent().getClassName());
    }

    @Test public void legacyOptOutDoesNotSuppressEitherKindOfLiveActivityAfterUpgrade() {
        context.getSharedPreferences("express_live_settings", 0).edit()
                .putBoolean("delivery", false).putBoolean("pickup", false).commit();
        ExpressLiveNotifications.sync(context, List.of(item(1, StatusSemantic.DELIVERY)));
        assertNotNull(live());
        assertEquals("派送中 1 件", title());
        ExpressLiveNotifications.sync(context, List.of(item(2, StatusSemantic.WAITING_PICKUP)));
        assertEquals("待取件 1 件", title());
    }

    @Test public void carrierPendingDoesNotEnterCountsOrReplaceAnEligibleDelivery() {
        ExpressItem pending = new ExpressItem(3, "", "TEST3", "", "", StatusSemantic.WAITING_PICKUP,
                "", "", "", "[]", "", "INTERFACE5", "");
        assertTrue(pending.carrierPending());
        List<ExpressItem> items = List.of(item(1, StatusSemantic.DELIVERY), item(2, StatusSemantic.WAITING_PICKUP), pending);
        ExpressLiveNotifications.sync(context, items);
        assertEquals("待取件 1 件", title());
        ExpressLiveNotifications.sync(context, List.of(items.get(0), pending));
        assertEquals("派送中 1 件", title());
        ExpressLiveNotifications.sync(context, List.of(pending));
        assertNull(live());
    }

    @Test public void dismissalSurvivesUnchangedReplayAndInvalidationButNotNewPrimary() {
        List<ExpressItem> items = List.of(item(1, StatusSemantic.DELIVERY));
        ExpressLiveNotifications.sync(context, items);
        Intent deleted = deletion();
        dismiss(deleted);
        assertNull(live());
        ExpressLiveNotifications.sync(context, items);
        assertNull(live());
        ExpressLiveNotifications.cancelPublication(context);
        ExpressLiveNotifications.sync(context, items);
        assertNull(live());
        ExpressLiveNotifications.sync(context, List.of(item(2, StatusSemantic.DELIVERY)));
        assertNotNull(live());
        dismiss(deleted);
        assertNotNull("A late callback belongs to the old primary", live());
    }

    @Test public void delayedSwipeCancelsAnUnchangedRepost() {
        List<ExpressItem> items = List.of(item(1, StatusSemantic.DELIVERY));
        ExpressLiveNotifications.sync(context, items);
        Intent deleted = deletion();
        manager.cancel(ExpressLiveNotifications.LIVE_ID);
        ExpressLiveNotifications.sync(context, items);
        assertNotNull(live());
        dismiss(deleted);
        assertNull(live());
        ExpressLiveNotifications.sync(context, items);
        assertNull(live());
    }

    @Test public void foregroundAndEndedLifecycleRestoreWithoutAcceptingOldCallbacks() {
        List<ExpressItem> items = List.of(item(1, StatusSemantic.DELIVERY));
        ExpressLiveNotifications.sync(context, items);
        Intent old = deletion();
        dismiss(old);
        ExpressLiveNotifications.restoreOnForeground(context);
        ExpressLiveNotifications.sync(context, items);
        dismiss(old);
        assertNotNull(live());
        dismiss(deletion());
        ExpressLiveNotifications.sync(context, List.of());
        ExpressLiveNotifications.sync(context, items);
        assertNotNull("Ending the activity ends its old dismissal lifecycle", live());
    }

    @Test public void foregroundFingerprintExcludesUpdateClockButIncludesPrimaryIdentity() {
        ExpressItem first = item(1, StatusSemantic.DELIVERY);
        ExpressItem clockOnly = new ExpressItem(1, "", "TEST0001", "SF", "顺丰速运", StatusSemantic.DELIVERY,
                "派送中", "Synthetic parcel", "", "[]", "", "INTERFACE5", "", 0, 100, "INTERFACE5", "");
        assertEquals(ExpressLivePresentation.from(List.of(first), false).fingerprint(),
                ExpressLivePresentation.from(List.of(clockOnly), false).fingerprint());
        ExpressItem sameTextOtherRow = new ExpressItem(2, "", "TEST0001", "SF", "顺丰速运", StatusSemantic.DELIVERY,
                "派送中", "Synthetic parcel", "", "[]", "", "INTERFACE5", "");
        assertNotEquals(ExpressLivePresentation.from(List.of(first), false).fingerprint(),
                ExpressLivePresentation.from(List.of(sameTextOtherRow), false).fingerprint());
    }

    @Test public void upgradeRemovesOnlyTheReplacedDeliveryChannelEvenWithNoEligibleRows() {
        manager.createNotificationChannel(new NotificationChannel(ExpressNotifications.CHANNEL_DELIVERY, "old delivery", 3));
        manager.createNotificationChannel(new NotificationChannel(ExpressNotifications.CHANNEL_WAITING_PICKUP, "pickup", 3));
        manager.notify(10, new Notification.Builder(context, ExpressNotifications.CHANNEL_DELIVERY).setSmallIcon(android.R.drawable.ic_dialog_info).build());
        manager.notify(11, new Notification.Builder(context, ExpressNotifications.CHANNEL_WAITING_PICKUP).setSmallIcon(android.R.drawable.ic_dialog_info).build());
        ExpressLiveNotifications.sync(context, List.of());
        assertEquals(1, manager.getActiveNotifications().length);
        assertEquals(11, manager.getActiveNotifications()[0].getId());
    }

    @Test public void ordinaryDeliveryIsConsumedWhilePickupStillPostsAfterUpgrade() {
        context.getSharedPreferences("express_live_settings", 0).edit()
                .putBoolean("delivery", false).putBoolean("pickup", false).commit();
        assertTrue(ExpressNotifications.post(context, item(1, StatusSemantic.DELIVERY)));
        assertEquals(0, manager.getActiveNotifications().length);
        assertTrue(ExpressNotifications.post(context, item(2, StatusSemantic.WAITING_PICKUP)));
        assertEquals(1, manager.getActiveNotifications().length);
        assertEquals(ExpressNotifications.CHANNEL_WAITING_PICKUP,
                manager.getActiveNotifications()[0].getNotification().getChannelId());
    }

    @Test public void deliveryReplacesOnlyItsRowsEarlierOrdinaryNotification() {
        for (StatusSemantic previous : new StatusSemantic[]{StatusSemantic.TRANSIT, StatusSemantic.PICKED}) {
            for (boolean enabled : new boolean[]{true, false}) {
                manager.cancelAll();
                context.getSharedPreferences("express_live_settings", 0).edit().putBoolean("delivery", enabled).commit();
                assertTrue(ExpressNotifications.post(context, item(1, previous)));
                assertTrue(ExpressNotifications.post(context, item(2, StatusSemantic.WAITING_PICKUP)));
                assertTrue(ExpressLiveNotifications.sync(context, List.of(item(2, StatusSemantic.WAITING_PICKUP))));
                assertNotNull(Shadows.shadowOf(manager).getNotification(1));
                assertNull("SDK < 37 restores 0ba69e6b ungrouped behavior (no group summary)",
                        Shadows.shadowOf(manager).getNotification(ExpressNotifications.STATUS_SUMMARY_ID));
                assertEquals(3, manager.getActiveNotifications().length);

                assertTrue(ExpressNotifications.post(context, item(1, StatusSemantic.DELIVERY)));
                assertNull(Shadows.shadowOf(manager).getNotification(1));
                assertNotNull(Shadows.shadowOf(manager).getNotification(2));
                assertNotNull(live());
                assertTrue(ExpressNotifications.post(context, item(1, StatusSemantic.DELIVERY)));
                assertEquals(2, manager.getActiveNotifications().length);
            }
        }

        int savedSdk = android.os.Build.VERSION.SDK_INT;
        try {
            manager.cancelAll();
            context.getSharedPreferences("express_live_settings", 0).edit().clear().commit();
            assertTrue(ExpressLiveNotifications.sync(context, List.of(item(2, StatusSemantic.WAITING_PICKUP))));
            org.robolectric.util.ReflectionHelpers.setStaticField(
                    android.os.Build.VERSION.class, "SDK_INT", 37);
            ExpressNotifications.setManufacturerOverrideForTest("Google");
            assertTrue(ExpressNotifications.post(context, item(1, StatusSemantic.TRANSIT)));
            assertTrue(ExpressNotifications.post(context, item(2, StatusSemantic.WAITING_PICKUP)));
            assertNotNull(Shadows.shadowOf(manager).getNotification(ExpressNotifications.STATUS_SUMMARY_ID));
            assertEquals(4, manager.getActiveNotifications().length);

            assertTrue(ExpressNotifications.post(context, item(1, StatusSemantic.DELIVERY)));
            assertNull(Shadows.shadowOf(manager).getNotification(1));
            assertNull(Shadows.shadowOf(manager).getNotification(ExpressNotifications.STATUS_SUMMARY_ID));
            assertEquals(2, manager.getActiveNotifications().length);
        } finally {
            ExpressNotifications.setManufacturerOverrideForTest(null);
            org.robolectric.util.ReflectionHelpers.setStaticField(
                    android.os.Build.VERSION.class, "SDK_INT", savedSdk);
        }
    }

    @Test public void deliveryEventCancelsTheRowWithoutCancellingAnotherRowsDeliveryChannel() {
        assertTrue(ExpressNotifications.post(context, item(1, StatusSemantic.TRANSIT)));
        manager.createNotificationChannel(new NotificationChannel(ExpressNotifications.CHANNEL_DELIVERY, "legacy", 3));
        manager.notify(2, new Notification.Builder(context, ExpressNotifications.CHANNEL_DELIVERY)
                .setSmallIcon(android.R.drawable.ic_dialog_info).build());

        assertTrue(ExpressNotifications.post(context, item(1, StatusSemantic.TRANSIT), StatusSemantic.DELIVERY));
        assertNull(Shadows.shadowOf(manager).getNotification(1));
        assertNotNull(Shadows.shadowOf(manager).getNotification(2));
    }

    @Test public void pickupEventStillPostsWhenTheVisibleRowIsDelivery() {
        assertTrue(ExpressNotifications.post(context, item(1, StatusSemantic.DELIVERY), StatusSemantic.WAITING_PICKUP));
        Notification notification = Shadows.shadowOf(manager).getNotification(1);
        assertNotNull(notification);
        assertEquals(ExpressNotifications.CHANNEL_WAITING_PICKUP, notification.getChannelId());
    }

    @Test public void existingChannelPreferencesArePreserved() {
        NotificationChannel channel = new NotificationChannel(ExpressLiveNotifications.CHANNEL, "user", 1);
        channel.setSound(android.net.Uri.parse("content://synthetic/tone"), null);
        manager.createNotificationChannel(channel);
        ExpressLiveNotifications.ensureChannel(context);
        NotificationChannel after = manager.getNotificationChannel(ExpressLiveNotifications.CHANNEL);
        assertEquals(1, after.getImportance());
        assertEquals(channel.getSound(), after.getSound());
    }

    @Test public void failedDismissalIdentityCommitDoesNotPublishAndCanRetry() {
        boolean[] fail = {true};
        Context failing = new android.content.ContextWrapper(context) {
            @Override public android.content.SharedPreferences getSharedPreferences(String name, int mode) {
                android.content.SharedPreferences delegate = super.getSharedPreferences(name, mode);
                if (!name.equals("deliveries_notification_dismissals")) return delegate;
                return (android.content.SharedPreferences) java.lang.reflect.Proxy.newProxyInstance(
                        getClassLoader(), new Class[]{android.content.SharedPreferences.class}, (proxy, method, args) -> {
                    Object value = method.invoke(delegate, args);
                    if (!method.getName().equals("edit")) return value;
                    android.content.SharedPreferences.Editor editor = (android.content.SharedPreferences.Editor) value;
                    return java.lang.reflect.Proxy.newProxyInstance(getClassLoader(),
                            new Class[]{android.content.SharedPreferences.Editor.class}, (editorProxy, editMethod, editArgs) -> {
                        if (editMethod.getName().equals("commit") && fail[0]) return false;
                        Object result = editMethod.invoke(editor, editArgs);
                        return result instanceof android.content.SharedPreferences.Editor ? editorProxy : result;
                    });
                });
            }
        };
        assertFalse(ExpressLiveNotifications.sync(failing, List.of(item(1, StatusSemantic.DELIVERY))));
        assertNull(live());
        fail[0] = false;
        assertTrue(ExpressLiveNotifications.sync(failing, List.of(item(1, StatusSemantic.DELIVERY))));
        assertNotNull(live());
    }

    @Test public void liveUsesPlan2CapsuleColorAndMatchesSharedOklchClamp() {
        ExpressLiveNotifications.sync(context, List.of(item(1, StatusSemantic.WAITING_PICKUP)));
        assertEquals(0xFFC9440B, live().color);
        ExpressLiveNotifications.sync(context, List.of(item(2, StatusSemantic.DELIVERY)));
        assertEquals(0xFFE65100, live().color);
        assertEquals(0xFFF49335,
                ExpressLivePresentation.from(
                        List.of(item(3, StatusSemantic.DELIVERY)),
                        true).accent);
        assertEquals(0xFFDBA000,
                me.pipi.deliveries.feature.express.ExpressStatusColors.capsule(
                        StatusSemantic.DELIVERY, "待上门", true));
        assertEquals(0xFFF0AD00, SamsungNowBarCompat.clampChipBackgroundForWhiteText(0xFFFFBC0D));
        assertEquals(0xFFA2C700, SamsungNowBarCompat.clampChipBackgroundForWhiteText(0xFFC1E801));
        assertEquals(0xFFDDB430, SamsungNowBarCompat.clampChipBackgroundForWhiteText(0xFFE3BA38));
        assertEquals(0xFFE1B300, SamsungNowBarCompat.clampChipBackgroundForWhiteText(0xFFFFD100));
    }

    @Test public void liveLines2And3MatchPipiFormatAcrossCodedNoteUncodedDeliveryAndJdOrder() {
        // 1. Uncoded 派送中: Line 2 = "📦  <快递公司> <尾号>", Line 3 = "🚚  <最新轨迹>"
        ExpressItem uncodedDelivery = new ExpressItem(
                10L, "", "SF0000000123", "SF", "顺丰速运", StatusSemantic.DELIVERY,
                "派送中", "快递员正在为您派送", "2026-11-28 10:00:00", "[]", "", "INTERFACE5", "");
        ExpressLivePresentation delSpec = ExpressLivePresentation.from(
                List.of(uncodedDelivery), false);
        assertEquals("📦  顺丰速运 0123", delSpec.summary);
        assertEquals("🚚  快递员正在为您派送", delSpec.detail);
        assertEquals("派送中 1", delSpec.capsule);
        assertEquals("顺丰速运 0123", ExpressLiveNotifications.nowBarSecondary(uncodedDelivery));

        // 2. Waiting without remark (even if packageDyn contains pickUpCode / stationInfo, Lite
        // skips data it does not own per §9.6 #8 / L9-1..3):
        String codedTracks = "[{\"time\":\"2026-11-28 11:00:00\",\"context\":\"包裹已送达驿站\","
                + "\"packageDyn\":{\"pickUpCode\":\"3-2-6148\",\"stationInfo\":\"菜鸟驿站科技园店\"}}]";
        ExpressItem codedWaiting = new ExpressItem(
                11L, "", "YT0000008899", "YTO", "圆通速递", StatusSemantic.WAITING_PICKUP,
                "待取件", "包裹已送达驿站", "2026-11-28 11:00:00", codedTracks, "", "INTERFACE5", "");
        ExpressLivePresentation codedSpec = ExpressLivePresentation.from(
                List.of(codedWaiting), false);
        assertEquals("📦  圆通速递 8899", codedSpec.summary);
        assertEquals("🚚  包裹已送达驿站", codedSpec.detail);

        // 3. Waiting with remark: Line 2 appends " · <备注>", Line 3 shows "🚚  <最新轨迹>"!
        ExpressItem codedWithNote = new ExpressItem(
                12L, "", "YT0000008899", "YTO", "圆通速递", StatusSemantic.WAITING_PICKUP,
                "待取件", "包裹已送达A2驿站", "2026-11-28 11:00:00", codedTracks, "猫粮5kg", "INTERFACE5", "");
        ExpressLivePresentation noteSpec = ExpressLivePresentation.from(
                List.of(codedWithNote), false);
        assertEquals("📦  圆通速递 8899 · 猫粮 5kg", noteSpec.summary);
        assertEquals("🚚  包裹已送达 A2 驿站", noteSpec.detail);

        // 4. Unprojected JD order without real waybill: uses order tail 4 in live Line 2 while
        // keeping collapsed Lock Screen Now Bar secondary ("京东购物") unchanged!
        ExpressItem jdOrderNoWaybill = new ExpressItem(
                13L, "13800000000", "30999888", "", "",
                StatusSemantic.DELIVERY, "派送中", "您的订单正在配送", "2026-11-28 12:00:00",
                "[]", "", "I5-JD", "");
        ExpressLivePresentation jdSpec = ExpressLivePresentation.from(
                List.of(jdOrderNoWaybill), false);
        assertEquals("📦  京东购物 9888", jdSpec.summary);
        assertEquals("🚚  您的订单正在配送", jdSpec.detail);
        assertEquals("京东购物", ExpressLiveNotifications.nowBarSecondary(jdOrderNoWaybill));
    }

    @Test public void ytoDeliveryNamesCourierBeforeUnlabelledParenthesizedPhone() {
        ExpressItem parcel = new ExpressItem(
                22L, "", "YT0000008899", "YTO", "圆通速递", StatusSemantic.DELIVERY,
                "派送中", "【示例网点】的张三（13800000001）正在为您派件（快递员专属号码）",
                "2026-12-30 09:00:00", "[]", "", "INTERFACE2", "");
        assertEquals("👷‍♂️  快递员：张三，联系电话：13800000001",
                ExpressLivePresentation.from(List.of(parcel), false).detail);
    }

    @Test public void liveLine3ExtractsCourierContactBeforeLatestTrackWithoutChangingNowBar() {
        ExpressItem courierTrack = new ExpressItem(
                20L, "", "SF0000000456", "SF", "顺丰速运", StatusSemantic.DELIVERY,
                "派送中",
                "网点电话：0755-88881234，快递员：张三，联系电话：13800000001，投诉电话：13800000009",
                "2026-12-25 10:00:00", "[]", "", "INTERFACE5", "");
        ExpressLivePresentation spec = ExpressLivePresentation.from(List.of(courierTrack), false);
        assertEquals("📦  顺丰速运 0456", spec.summary);
        assertEquals("👷‍♂️  快递员：张三，联系电话：13800000001", spec.detail);
        assertEquals("顺丰速运 0456", ExpressLiveNotifications.nowBarSecondary(courierTrack));

        ExpressItem hotlineOnly = new ExpressItem(
                21L, "", "SF0000000457", "SF", "顺丰速运", StatusSemantic.DELIVERY,
                "派送中",
                "派送员正在派送，客服电话：95338",
                "2026-12-25 10:00:00", "[]", "", "INTERFACE5", "");
        assertEquals("🚚  派送员正在派送，客服电话：95338",
                ExpressLivePresentation.from(List.of(hotlineOnly), false).detail);
    }

    static ExpressItem item(long id, StatusSemantic status) {
        return new ExpressItem(id, "", "TEST000" + id, "SF", "顺丰速运", status,
                status.label, "Synthetic parcel", "", "[]", "", "INTERFACE5", "");
    }
    Notification live() { return Shadows.shadowOf(manager).getNotification(ExpressLiveNotifications.LIVE_ID); }
    String title() { return live().extras.getCharSequence(Notification.EXTRA_TITLE).toString(); }
    Intent deletion() { return Shadows.shadowOf(live().deleteIntent).getSavedIntent(); }
    void dismiss(Intent intent) {
        ExpressLiveNotifications.onDismissed(context, intent.getStringExtra(NotificationDismissalStore.EXTRA_FINGERPRINT),
                intent.getStringExtra(NotificationDismissalStore.EXTRA_TOKEN));
    }
}

package me.pipi.deliveries.notification;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.assertNull;

import android.app.Application;
import android.app.Notification;
import android.app.NotificationManager;
import android.content.Context;

import me.pipi.deliveries.model.ExpressItem;
import me.pipi.deliveries.model.StatusSemantic;

import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.Shadows;
import org.robolectric.annotation.Config;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 31, manifest = Config.NONE, application = Application.class)
public final class ExpressNotificationsTest {
    /** 与 Pipi 同口径：文案变了但事件没变，不是新通知——已签收的件不得被重新通知（2026-09-05）。 */
    @Test
    public void rewrittenHeadlineWithoutANewerEventDoesNotRepostASignedParcel() {
        long signedAt = 1_788_500_000_000L;
        org.junit.Assert.assertFalse(ExpressNotifications.shouldPostUpdate(
                StatusSemantic.COMPLETED, "极兔速递 6736 · 已签收", "已签收", signedAt,
                StatusSemantic.COMPLETED, "极兔速递 6736 · 已签收",
                "您的快件已由本人签收，感谢使用极兔速递", signedAt));
        org.junit.Assert.assertFalse(ExpressNotifications.shouldPostUpdate(
                StatusSemantic.TRANSIT, "顺丰速运 5900 · 运输中", "快件已到达深圳", signedAt,
                StatusSemantic.TRANSIT, "顺丰速运 5900 · 运输中", "快件已到达深圳", signedAt));
    }

    @Test
    public void statusTransitionOrNewerEventStillNotifies() {
        long t = 1_788_500_000_000L;
        org.junit.Assert.assertTrue(ExpressNotifications.shouldPostUpdate(
                StatusSemantic.TRANSIT, "顺丰速运 5900 · 运输中", "运输中", t,
                StatusSemantic.COMPLETED, "顺丰速运 5900 · 已签收", "已签收", t));
        org.junit.Assert.assertTrue(ExpressNotifications.shouldPostUpdate(
                StatusSemantic.TRANSIT, "顺丰速运 5900 · 运输中", "快件已到达深圳", t,
                StatusSemantic.TRANSIT, "顺丰速运 5900 · 运输中", "快件已到达广州", t + 60_000L));
        org.junit.Assert.assertFalse(ExpressNotifications.shouldPostUpdate(
                StatusSemantic.TRANSIT, "顺丰速运 5900 · 运输中", "快件已到达深圳", t,
                StatusSemantic.TRANSIT, "顺丰速运 5900 · 运输中", "快件已到达广州", t - 60_000L));
    }

    @Test
    public void everyVisibleShipmentStateOwnsItsSystemChannel() {
        assertEquals(ExpressNotifications.CHANNEL_PICKED,
                ExpressNotifications.channelId(StatusSemantic.PICKED));
        assertEquals(ExpressNotifications.CHANNEL_DELIVERY,
                ExpressNotifications.channelId(StatusSemantic.DELIVERY));
        assertEquals(ExpressNotifications.CHANNEL_WAITING_PICKUP,
                ExpressNotifications.channelId(StatusSemantic.WAITING_PICKUP));
        assertEquals(ExpressNotifications.CHANNEL_DANGER,
                ExpressNotifications.channelId(StatusSemantic.DANGER));
        assertEquals(ExpressNotifications.CHANNEL_CANCELLED,
                ExpressNotifications.channelId(StatusSemantic.CANCELLED));
        assertEquals(ExpressNotifications.CHANNEL_ORDERED,
                ExpressNotifications.channelId(StatusSemantic.ORDERED));
        assertEquals(ExpressNotifications.CHANNEL_SHIPPED,
                ExpressNotifications.channelId(StatusSemantic.SHIPPED));
        assertEquals(ExpressNotifications.CHANNEL_TRANSIT,
                ExpressNotifications.channelId(StatusSemantic.TRANSIT));
        assertEquals(ExpressNotifications.CHANNEL_COMPLETED,
                ExpressNotifications.channelId(StatusSemantic.COMPLETED));
    }

    @Test
    public void unknownStateDoesNotLeakIntoAnUnrelatedChannel() {
        assertNull(ExpressNotifications.channelId(StatusSemantic.UNKNOWN));
        assertNull(ExpressNotifications.channelId(null));
    }

    /**
     * 用户定 2026-09-25（方案 B）：订单投影后并进已有运单行的那一轮只看展示状态。Pixel 上已签收的圆通运单行并进
     * 同样已签收的京东订单，事件更新、文案变了，照原规则会通知，这一轮不通知；状态真的变了照常通知；冻结京东件照旧。
     */
    @Test
    public void theMergeRoundNotifiesOnlyAShownStatusChangeAndSignedParcelsStayFrozenAcrossCarriers() {
        ExpressItem deliveringParcel = parcel(StatusSemantic.DELIVERY, "INTERFACE5", "CaiNiao", "",
                "快递员正在派送", 1_789_560_318_000L);
        ExpressItem deliveringOrder = parcel(StatusSemantic.DELIVERY, "I5-JD", "JingDong", "YT1234567897051",
                "快递员正在为您派送，请保持电话畅通", 1_789_819_522_000L);
        assertTrue("the ordinary rule takes the newer active event", ExpressNotifications.shouldPostUpdate(
                deliveringParcel, deliveringOrder));
        assertFalse(ExpressNotifications.shouldPostStatusChange(deliveringParcel, deliveringOrder));

        ExpressItem signedParcel = structuredParcel(StatusSemantic.COMPLETED, "INTERFACE5", "CaiNiao", "",
                "您的快件已签收，签收人：家门口", 1_789_560_318_000L);
        ExpressItem signedOrder = structuredParcel(StatusSemantic.COMPLETED, "I5-JD", "JingDong", "YT1234567897051",
                "您的包裹已送货上门，放至家门口", 1_789_819_522_000L);
        assertTrue(ExpressNotifications.isFrozenSigned(signedParcel));
        assertTrue(ExpressNotifications.isFrozenSigned(signedParcel, signedOrder));
        assertFalse("Owner 2026-11-28 (§8 #3 A4): COMPLETED -> COMPLETED stays silent across carriers",
                ExpressNotifications.shouldPostUpdate(signedParcel, signedOrder));
        assertFalse(ExpressNotifications.shouldPostStatusChange(signedParcel, signedOrder));
        assertTrue(ExpressNotifications.shouldPostStatusChange(parcel(StatusSemantic.DELIVERY,
                "INTERFACE5", "CaiNiao", "", "快递员正在派送", 1_789_500_000_000L), signedOrder));

        // COMPLETED -> DANGER / WAITING_PICKUP / DELIVERY must notify normally!
        for (StatusSemantic next : new StatusSemantic[]{
                StatusSemantic.DANGER, StatusSemantic.WAITING_PICKUP, StatusSemantic.DELIVERY}) {
            ExpressItem transitioned = structuredParcel(next, "I5-JD", "JingDong", "YT1234567897051",
                    "包裹状态更新：" + next.label, 1_789_819_522_000L);
            assertFalse(ExpressNotifications.isFrozenSigned(signedParcel, transitioned));
            assertTrue("Expected COMPLETED -> " + next + " to notify via shouldPostUpdate",
                    ExpressNotifications.shouldPostUpdate(signedParcel, transitioned));
            assertTrue("Expected COMPLETED -> " + next + " to notify via shouldPostStatusChange",
                    ExpressNotifications.shouldPostStatusChange(signedParcel, transitioned));
        }

        // L10-1 + L11-1: parcel() does NOT default to structured; prose-inferred account-order
        // completion stored in Lite writes "已签收" into statusDescription (ExpressQueryResult:159,
        // ExpressRepository:5755) while structured status is absent — it must NOT freeze!
        ExpressItem proseAccountCompleted = parcel(StatusSemantic.COMPLETED, "I5-JD", "JingDong",
                "YT1234567897051", "您的订单已签收", 1_789_560_318_000L);
        assertFalse(proseAccountCompleted.sourceStatusStructured);
        assertFalse(proseAccountCompleted.statusStructured);
        assertEquals("已签收", proseAccountCompleted.statusDescription);
        assertFalse(ExpressNotifications.hasStructuredCompletedStatus(proseAccountCompleted));
        assertFalse(ExpressNotifications.isFrozenSigned(proseAccountCompleted));
        assertTrue(ExpressNotifications.shouldPostUpdate(proseAccountCompleted, signedOrder));

        // L10-1 + P9-3 + P9-4: Prose-inferred ordinary parcel completion stored in Lite ALSO has
        // statusDescription = "已签收" without WorkerStatusProjection, sourceStatusStructured,
        // statusStructured, or raw status enum — it must NOT freeze, while structured signed DOES freeze!
        ExpressItem proseParcelCompleted = new ExpressItem(
                10L, "", "SF1234567890", "SF", "顺丰速运", StatusSemantic.COMPLETED,
                StatusSemantic.COMPLETED.label, "已签收，感谢使用顺丰", "2026-09-19 19:00:00",
                "[{\"time\":\"2026-09-19 19:00:00\",\"context\":\"已签收，感谢使用顺丰\"}]",
                "", "MANUAL", "", 1_789_560_318_000L, 1_789_560_318_000L,
                "MANUAL", "", "", "", false, "", "", "", "");
        assertEquals("已签收", proseParcelCompleted.statusDescription);
        assertFalse(ExpressNotifications.hasStructuredCompletedStatus(proseParcelCompleted));
        assertFalse(ExpressNotifications.isFrozenSigned(proseParcelCompleted));
        ExpressItem sfStructuredSignedLater = new ExpressItem(
                10L, "", "SF1234567890", "SF", "顺丰速运", StatusSemantic.COMPLETED,
                StatusSemantic.COMPLETED.label, "本人签收", "2026-09-19 20:05:22",
                "[]", "", "MANUAL", "", 1_789_819_522_000L, 1_789_819_522_000L,
                "MANUAL", "", "", "", false, "", "", "", "")
                .withSourceStatusStructured(true);
        assertTrue(ExpressNotifications.hasStructuredCompletedStatus(sfStructuredSignedLater));
        assertTrue(ExpressNotifications.isFrozenSigned(sfStructuredSignedLater));
        assertTrue(ExpressNotifications.shouldPostUpdate(proseParcelCompleted, sfStructuredSignedLater));
        ExpressItem sfStructuredSignedRewrite = new ExpressItem(
                10L, "", "SF1234567890", "SF", "顺丰速运", StatusSemantic.COMPLETED,
                StatusSemantic.COMPLETED.label, "门卫代签收", "2026-09-19 20:10:00",
                "[]", "", "MANUAL", "", 1_789_819_800_000L, 1_789_819_800_000L,
                "MANUAL", "", "", "", false, "", "", "", "")
                .withSourceStatusStructured(true);
        assertFalse(ExpressNotifications.shouldPostUpdate(sfStructuredSignedLater, sfStructuredSignedRewrite));

        assertFalse(ExpressNotifications.shouldPostStatusChange(null, signedOrder));
        assertFalse(ExpressNotifications.shouldPostStatusChange(signedParcel, null));
    }

    private static ExpressItem parcel(StatusSemantic semantic, String owner, String sourceProvider,
            String projectedWaybill, String detail, long eventAt) {
        String waybill = owner.equals("I5-JD") ? "3630448013820579" : "YT1234567897051";
        return new ExpressItem(1L, "", waybill, "YTO", "圆通速递", semantic, semantic.label, detail,
                "2026-09-19 20:05:22", "[]", "", owner, "", eventAt, eventAt, owner, "", "v5", "",
                false, projectedWaybill, projectedWaybill.isEmpty() ? "" : "圆通速递", "[]",
                sourceProvider);
    }

    private static ExpressItem structuredParcel(StatusSemantic semantic, String owner,
            String sourceProvider, String projectedWaybill, String detail, long eventAt) {
        return parcel(semantic, owner, sourceProvider, projectedWaybill, detail, eventAt)
                .withSourceStatusStructured(true);
    }

    @Test
    public void rawTimelineNodeStructuredCompletionMatchesPipiRules() throws Exception {
        long t1 = 1_789_819_000_000L;
        // 1. JT H5: timed jtStatusLabel in jt_h5 counts; untimed, missing label, or newer non-signed does not.
        assertTrue(ExpressNotifications.hasStructuredCompletedStatus(rawNodeItem("MANUAL", "jt_h5", "",
                "[{\"time\":\"2026-09-19 20:00:00\",\"context\":\"快件已签收\",\"_pipiStatusSource\":\"jt_h5\",\"jtStatusLabel\":\"已签收\"}]", t1)));
        assertFalse("untimed JT node cannot freeze", ExpressNotifications.hasStructuredCompletedStatus(rawNodeItem("MANUAL", "jt_h5", "",
                "[{\"time\":\"\",\"context\":\"快件已签收\",\"_pipiStatusSource\":\"jt_h5\",\"jtStatusLabel\":\"已签收\"}]", t1)));
        assertFalse("jt_h5 node without jtStatusLabel must not fall through to statusCode/desc",
                ExpressNotifications.hasStructuredCompletedStatus(rawNodeItem("MANUAL", "jt_h5", "",
                        "[{\"time\":\"2026-09-19 20:00:00\",\"context\":\"快件已签收\",\"_pipiStatusSource\":\"jt_h5\",\"logisticsStatusDesc\":\"已签收\",\"statusCode\":\"3\"}]", t1)));

        // 2. Meizu Online (meizu / v6_query / meizu_picker): coarse enum counts; description-only, statusCode-only, conflict, or customs FAILED->TRANSIT does not.
        for (String tag : new String[]{"meizu", "v6_query", "meizu_picker", "v6_picker"}) {
            assertTrue("tag=" + tag, ExpressNotifications.hasStructuredCompletedStatus(rawNodeItem("MANUAL", "v6_query", "",
                    "[{\"time\":\"2026-09-19 20:00:00\",\"context\":\"已签收\",\"_pipiStatusSource\":\"" + tag + "\",\"logsiticsStatus\":\"SIGN\"}]", t1)));
        }
        assertFalse("Meizu description-only is not structured evidence",
                ExpressNotifications.hasStructuredCompletedStatus(rawNodeItem("MANUAL", "v6_query", "",
                        "[{\"time\":\"2026-09-19 20:00:00\",\"context\":\"已签收\",\"_pipiStatusSource\":\"meizu\",\"logisticsStatusDesc\":\"已签收\",\"statusCode\":\"3\"}]", t1)));
        assertFalse("Meizu conflicting coarse fields resolve to UNKNOWN",
                ExpressNotifications.hasStructuredCompletedStatus(rawNodeItem("MANUAL", "v6_query", "",
                        "[{\"time\":\"2026-09-19 20:00:00\",\"context\":\"已签收\",\"_pipiStatusSource\":\"meizu\",\"logsiticsStatus\":\"SIGN\",\"status\":\"DELIVERING\"}]", t1)));

        // 3. stateNum on a node is NOT a Pipi node field; v5 reads logisticsStatus (101..111) and falls back to structured description on both Lite's "interface5" tag and canonical "v5" (P12-6, P13-2, L14-1).
        assertFalse("unscoped stateNum node field removed for Pipi parity",
                ExpressNotifications.hasStructuredCompletedStatus(rawNodeItem("INTERFACE5", "", "CaiNiao",
                        "[{\"time\":\"2026-09-19 20:00:00\",\"context\":\"已签收\",\"_pipiStatusSource\":\"interface5\",\"stateNum\":\"107\"}]", t1)));
        assertTrue(ExpressNotifications.hasStructuredCompletedStatus(rawNodeItem("INTERFACE5", "", "CaiNiao",
                "[{\"time\":\"2026-09-19 20:00:00\",\"context\":\"已签收\",\"_pipiStatusSource\":\"interface5\",\"logisticsStatus\":\"107\"}]", t1)));
        assertTrue(ExpressNotifications.hasStructuredCompletedStatus(rawNodeItem("INTERFACE5", "", "CaiNiao",
                "[{\"time\":\"2026-09-19 20:00:00\",\"context\":\"已签收\",\"_pipiStatusSource\":\"v5\",\"logisticsStatus\":\"107\"}]", t1)));
        assertTrue("unrecognized v5 logisticsStatus falls back to exact structured description like Pipi",
                ExpressNotifications.hasStructuredCompletedStatus(rawNodeItem("INTERFACE5", "", "CaiNiao",
                        "[{\"time\":\"2026-09-19 20:00:00\",\"context\":\"已签收\",\"_pipiStatusSource\":\"interface5\",\"logisticsStatus\":\"999\",\"logisticsStatusDesc\":\"已签收\"}]", t1)));
        assertFalse("ftime/logisticsGmtModified without time are NOT node event times in shared Pipi reader",
                ExpressNotifications.hasStructuredCompletedStatus(rawNodeItem("INTERFACE5", "", "CaiNiao",
                        "[{\"ftime\":\"2026-09-19 20:00:00\",\"context\":\"已签收\",\"_pipiStatusSource\":\"interface5\",\"logisticsStatus\":\"107\"}]", t1)));
        assertTrue("Samsung JD ILLEGAL STATUS + 评价赢京豆 resolves from allowlist",
                ExpressNotifications.hasStructuredCompletedStatus(rawNodeItem("v3", "", "JD",
                        "[{\"time\":\"2026-09-19 20:00:00\",\"context\":\"评价赢京豆\",\"logisticsStatus\":\"ILLEGAL STATUS\",\"logisticsStatusDesc\":\"评价赢京豆\"}]", t1)));
        for (String disallowedJdDesc : new String[]{"已签收", "签收", "签收/订单完成"}) {
            assertFalse("P13-2: Samsung JD ILLEGAL STATUS + " + disallowedJdDesc + " must not map to COMPLETED",
                    ExpressNotifications.hasStructuredCompletedStatus(rawNodeItem("v3", "", "JD",
                            "[{\"time\":\"2026-09-19 20:00:00\",\"context\":\"已签收\",\"logisticsStatus\":\"ILLEGAL STATUS\",\"logisticsStatusDesc\":\"" + disallowedJdDesc + "\"}]", t1)));
        }

        // 4. Kuaidi100 event statusCode (3, 301..304): ONLY on _pipiStatusSource=kuaidi100, never on H5 or untagged manual rows.
        for (String code : new String[]{"3", "301", "302", "303", "304"}) {
            assertTrue("k100 code=" + code, ExpressNotifications.hasStructuredCompletedStatus(rawNodeItem("MANUAL", "kuaidi100", "",
                    "[{\"time\":\"2026-09-19 20:00:00\",\"context\":\"签收\",\"_pipiStatusSource\":\"kuaidi100\",\"statusCode\":\"" + code + "\"}]", t1)));
        }
        for (String nonK100Api : new String[]{"", "k100_h5", "web", "jingdong_h5"}) {
            String srcField = nonK100Api.isEmpty() ? "" : ",\"_pipiStatusSource\":\"" + nonK100Api + "\"";
            assertFalse("non-API source=" + nonK100Api,
                    ExpressNotifications.hasStructuredCompletedStatus(rawNodeItem("MANUAL", nonK100Api, "",
                            "[{\"time\":\"2026-09-19 20:00:00\",\"context\":\"签收\",\"statusCode\":\"3\"" + srcField + "}]", t1)));
        }

        // 5. OPPO JD cancelled-SIGN tuple is CANCELLED, never COMPLETED.
        assertFalse(ExpressNotifications.hasStructuredCompletedStatus(rawNodeItem("v2", "", "JD",
                "[{\"time\":\"2026-09-19 20:00:00\",\"context\":\"订单取消完成\",\"_pipiStatusSource\":\"v2\",\"logisticsStatus\":\"SIGN\",\"logisticsStatusDesc\":\"已签收\"}]", t1)));

        // 6. Ordering & ties: chronological array finds newest COMPLETED; newer prose-only node does not hide earlier structured COMPLETED;
        //    newer structured DELIVERY overrides earlier COMPLETED; same-second conflicting tie fails closed.
        assertTrue("chronological array selects newest timed structured node",
                ExpressNotifications.hasStructuredCompletedStatus(rawNodeItem("INTERFACE5", "", "CaiNiao",
                        "[{\"time\":\"2026-09-19 09:00:00\",\"context\":\"已下单\",\"_pipiStatusSource\":\"v5\",\"logisticsStatus\":\"101\"},"
                                + "{\"time\":\"2026-09-19 20:00:00\",\"context\":\"已签收\",\"_pipiStatusSource\":\"v5\",\"logisticsStatus\":\"107\"}]", t1)));
        assertTrue("newer prose-only node does not mask structured COMPLETED",
                ExpressNotifications.hasStructuredCompletedStatus(rawNodeItem("INTERFACE5", "", "CaiNiao",
                        "[{\"time\":\"2026-09-19 20:05:00\",\"context\":\"感谢使用圆通速递\",\"_pipiStatusSource\":\"v5\"},"
                                + "{\"time\":\"2026-09-19 20:00:00\",\"context\":\"已签收\",\"_pipiStatusSource\":\"v5\",\"logisticsStatus\":\"107\"}]", t1)));
        assertFalse("newer structured DELIVERY supersedes earlier COMPLETED",
                ExpressNotifications.hasStructuredCompletedStatus(rawNodeItem("INTERFACE5", "", "CaiNiao",
                        "[{\"time\":\"2026-09-19 20:00:00\",\"context\":\"已签收\",\"_pipiStatusSource\":\"v5\",\"logisticsStatus\":\"107\"},"
                                + "{\"time\":\"2026-09-19 21:00:00\",\"context\":\"再次派送\",\"_pipiStatusSource\":\"v5\",\"logisticsStatus\":\"105\"}]", t1)));
        assertFalse("same-second conflicting tie fails closed",
                ExpressNotifications.hasStructuredCompletedStatus(rawNodeItem("INTERFACE5", "", "CaiNiao",
                        "[{\"time\":\"2026-09-19 20:00:00\",\"context\":\"已签收\",\"_pipiStatusSource\":\"v5\",\"logisticsStatus\":\"107\"},"
                                + "{\"time\":\"2026-09-19 20:00:00\",\"context\":\"派送中\",\"_pipiStatusSource\":\"v5\",\"logisticsStatus\":\"105\"}]", t1)));
    }

    private static ExpressItem rawNodeItem(String owner, String manualProvider, String sourceProvider,
            String tracksJson, long eventAt) {
        return new ExpressItem(77L, "", "YT1234567897051", "YTO", "圆通速递",
                StatusSemantic.COMPLETED, StatusSemantic.COMPLETED.label, "快件已签收",
                "2026-09-19 20:00:00", tracksJson, "", owner, "", eventAt, eventAt,
                owner, "", "", "", false, "", "", "[]", sourceProvider,
                "MANUAL".equals(owner), manualProvider, manualProvider.isEmpty() ? 0L : eventAt,
                StatusSemantic.COMPLETED, me.pipi.deliveries.model.CarrierNormalization.NONE, 0L);
    }

    /** 上一版没有事件时间时，同状态的全量重写不是新事件（Fold7 2026-09-05 15:30 六票已签收件）。 */
    @Test
    public void unknownPreviousEventTimeIsNotANewerEvent() {
        assertFalse(ExpressNotifications.shouldPostUpdate(
                StatusSemantic.COMPLETED, "中通快递 0238 · 已签收", "已签收", 0L,
                StatusSemantic.COMPLETED, "中通快递 0238 · 已签收",
                "您的快件已送达，签收人：家门口", 1788234629000L));
        assertTrue(ExpressNotifications.shouldPostUpdate(
                StatusSemantic.TRANSIT, "中通快递 0238 · 运输中", "运输中", 0L,
                StatusSemantic.COMPLETED, "中通快递 0238 · 已签收",
                "您的快件已送达，签收人：家门口", 1788234629000L));
    }

    @Test
    @Config(qualifiers = "notnight")
    public void postedNotificationsUseTheSharedCompletedAndUnknownAccents() {
        Application context = RuntimeEnvironment.getApplication();
        Shadows.shadowOf(context).grantPermissions(android.Manifest.permission.POST_NOTIFICATIONS);
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        ExpressItem signed = parcel(StatusSemantic.COMPLETED, "manual", "", "", "已签收", 1L);
        ExpressItem unknown = parcel(StatusSemantic.UNKNOWN, "manual", "", "", "暂无状态", 1L);
        for (ExpressItem item : new ExpressItem[]{signed, unknown}) {
            assertTrue(ExpressNotifications.post(context, item, StatusSemantic.COMPLETED));
            Notification posted = Shadows.shadowOf(manager).getNotification((int) item.rowId);
            // Owner 2026-11-28 (修改 31, five-family): the light text pair, unadjusted.
            assertEquals(item == signed ? 0xFF546E7A : 0xFF757575, posted.color);
        }
    }

    /** G17: an empty headline still posts, with iOS's 「物流状态已更新」 body. */
    @Test
    public void anEmptyHeadlineFallsBackToTheSharedStatusUpdatedCopy() {
        Context context = RuntimeEnvironment.getApplication();
        Shadows.shadowOf((Application) context)
                .grantPermissions(android.Manifest.permission.POST_NOTIFICATIONS);
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        manager.cancelAll();
        ExpressItem item = new ExpressItem(42L, "", "SF1234567890", "SF", "顺丰速运",
                StatusSemantic.TRANSIT, StatusSemantic.TRANSIT.label, "",
                "", "[]", "", "INTERFACE5", "");
        assertTrue(ExpressNotifications.post(context, item));
        Notification posted = Shadows.shadowOf(manager).getNotification((int) (42L & 0x7fffffff));
        org.junit.Assert.assertNotNull(posted);
        assertEquals("物流状态已更新",
                posted.extras.getCharSequence(Notification.EXTRA_TEXT).toString());
    }

    @Test
    public void postedNotificationAppliesCjkSpacingAtDisplayExit() {
        Context context = RuntimeEnvironment.getApplication();
        Shadows.shadowOf((Application) context)
                .grantPermissions(android.Manifest.permission.POST_NOTIFICATIONS);
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        manager.cancelAll();
        ExpressItem item = new ExpressItem(43L, "", "3630448013820579", "", "",
                StatusSemantic.TRANSIT, StatusSemantic.TRANSIT.label,
                "预计11月30日09:00-21:00送达至A2柜", "2026-11-29 10:00:00", "[]", "", "I5-JD", "",
                1_795_000_000_000L, 1_795_000_000_000L, "I5-JD", "", "v5", "",
                false, "EM123456789CN", "邮政EMSExpress", "[]", "JingDong");
        assertTrue(ExpressNotifications.post(context, item));
        Notification posted = Shadows.shadowOf(manager).getNotification((int) (43L & 0x7fffffff));
        org.junit.Assert.assertNotNull(posted);
        assertEquals("邮政 EMSExpress 89CN · 运输中",
                posted.extras.getCharSequence(Notification.EXTRA_TITLE).toString());
        assertEquals("预计 11 月 30 日 09:00-21:00 送达至 A2 柜",
                posted.extras.getCharSequence(Notification.EXTRA_TEXT).toString()
                        .replace("\u200B", ""));
    }

    @Test
    @Config(qualifiers = "notnight")
    public void nonSamsungSdk37GroupsWithColoredStatusWordDedicatedSummaryAndTapReconciliation() throws Exception {
        Context context = RuntimeEnvironment.getApplication();
        Shadows.shadowOf((Application) context)
                .grantPermissions(android.Manifest.permission.POST_NOTIFICATIONS);
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        manager.cancelAll();

        ExpressItem first = new ExpressItem(101L, "", "SYNTHYTO0000101", "YTO", "圆通速递",
                StatusSemantic.PICKED, StatusSemantic.PICKED.label,
                "【义乌市】圆通营业点已揽收", "2026-12-02 14:00:00", "[]", "", "INTERFACE5", "");
        ExpressItem second = new ExpressItem(102L, "", "SYNTHSTO0000102", "STO", "申通快递",
                StatusSemantic.TRANSIT, StatusSemantic.TRANSIT.label,
                "【杭州市】快件已发往上海转运中心", "2026-12-02 15:00:00", "[]", "", "INTERFACE5", "");
        ExpressItem third = new ExpressItem(103L, "", "SYNTHZTO0000103", "ZTO", "中通快递",
                StatusSemantic.WAITING_PICKUP, StatusSemantic.WAITING_PICKUP.label,
                "包裹已放入丰巢智能柜，请及时领取", "2026-12-02 16:00:00", "[]", "", "INTERFACE5", "");

        int savedSdk = android.os.Build.VERSION.SDK_INT;
        try {
            // (b1) SDK 36 (non-Samsung): NO group, NO summary, plain String title, per-status builder.setColor(accent)!
            org.robolectric.util.ReflectionHelpers.setStaticField(
                    android.os.Build.VERSION.class, "SDK_INT", 36);
            ExpressNotifications.setManufacturerOverrideForTest("Google");
            assertTrue(ExpressNotifications.post(context, first));
            assertTrue(ExpressNotifications.post(context, second));
            Notification n1Sdk36 = Shadows.shadowOf(manager).getNotification(101);
            org.junit.Assert.assertNotNull(n1Sdk36);
            assertNull("SDK <= 36 must omit explicit status group", n1Sdk36.getGroup());
            assertEquals(me.pipi.deliveries.feature.express.ExpressStatusColors.accent(context, first),
                    n1Sdk36.color);
            CharSequence sdk36Title = n1Sdk36.extras.getCharSequence(Notification.EXTRA_TITLE);
            assertFalse("SDK <= 36 keeps plain title without ForegroundColorSpan",
                    sdk36Title instanceof android.text.Spanned);
            assertNull("SDK <= 36 must not post STATUS_SUMMARY_ID",
                    Shadows.shadowOf(manager).getNotification(ExpressNotifications.STATUS_SUMMARY_ID));
            assertNull("SDK <= 36 must not register legacy express_group_summary channel",
                    manager.getNotificationChannel("express_group_summary"));

            // (b2) Samsung SDK 37 (e.g. Fold 8 / S26U): ALSO omits group & summary and keeps per-status color!
            manager.cancelAll();
            org.robolectric.util.ReflectionHelpers.setStaticField(
                    android.os.Build.VERSION.class, "SDK_INT", 37);
            ExpressNotifications.setManufacturerOverrideForTest("samsung");
            assertTrue(ExpressNotifications.post(context, first));
            assertTrue(ExpressNotifications.post(context, second));
            Notification n1Samsung37 = Shadows.shadowOf(manager).getNotification(101);
            org.junit.Assert.assertNotNull(n1Samsung37);
            assertNull("Samsung SDK 37 must omit explicit status group", n1Samsung37.getGroup());
            assertEquals(me.pipi.deliveries.feature.express.ExpressStatusColors.accent(context, first),
                    n1Samsung37.color);
            assertNull("Samsung SDK 37 must not post STATUS_SUMMARY_ID",
                    Shadows.shadowOf(manager).getNotification(ExpressNotifications.STATUS_SUMMARY_ID));
            assertNull("Samsung SDK 37 must not register legacy express_group_summary channel",
                    manager.getNotificationChannel("express_group_summary"));

            // Pre-seed a lingering legacy "express_group_summary" channel and reset initializedChannelManager
            // to verify ensureChannels deletes it once on initialization:
            manager.createNotificationChannel(new android.app.NotificationChannel(
                    "express_group_summary", "Legacy Summary", NotificationManager.IMPORTANCE_LOW));
            org.junit.Assert.assertNotNull(manager.getNotificationChannel("express_group_summary"));
            org.robolectric.util.ReflectionHelpers.setStaticField(
                    ExpressNotifications.class, "initializedChannelManager", null);

            // (a) Non-Samsung SDK 37: explicit group, summary posted on newest active child's channel (§5.3),
            //     lingering express_group_summary deleted, color == 0 on summary & children, and ForegroundColorSpan(accent)!
            manager.cancelAll();
            ExpressNotifications.setManufacturerOverrideForTest("Google");
            assertTrue(ExpressNotifications.post(context, first));
            assertNull("ensureChannels must delete lingering express_group_summary channel",
                    manager.getNotificationChannel("express_group_summary"));
            Notification n1Sdk37 = Shadows.shadowOf(manager).getNotification(101);
            org.junit.Assert.assertNotNull(n1Sdk37);
            org.junit.Assert.assertNotNull("Grouped child must set deleteIntent for swipe reconciliation",
                    n1Sdk37.deleteIntent);
            assertEquals(ExpressNotifications.STATUS_GROUP_KEY, n1Sdk37.getGroup());
            assertEquals(Notification.GROUP_ALERT_CHILDREN, n1Sdk37.getGroupAlertBehavior());
            assertEquals(0, n1Sdk37.color);
            assertNull("Single active notification must not post group summary",
                    Shadows.shadowOf(manager).getNotification(ExpressNotifications.STATUS_SUMMARY_ID));

            CharSequence title1 = n1Sdk37.extras.getCharSequence(Notification.EXTRA_TITLE);
            assertTrue("Non-Samsung SDK 37 title must be Spanned", title1 instanceof android.text.Spanned);
            android.text.Spanned spanned1 = (android.text.Spanned) title1;
            android.text.style.ForegroundColorSpan[] spans = spanned1.getSpans(
                    0, spanned1.length(), android.text.style.ForegroundColorSpan.class);
            assertEquals(1, spans.length);
            assertEquals(me.pipi.deliveries.feature.express.ExpressStatusColors.accent(context, first),
                    spans[0].getForegroundColor());
            assertEquals("已揽件",
                    spanned1.subSequence(spanned1.getSpanStart(spans[0]), spanned1.getSpanEnd(spans[0])).toString());

            advancePostClock();
            assertTrue(ExpressNotifications.post(context, second));
            Notification n2Sdk37 = Shadows.shadowOf(manager).getNotification(102);
            Notification summary = Shadows.shadowOf(manager).getNotification(ExpressNotifications.STATUS_SUMMARY_ID);
            org.junit.Assert.assertNotNull("2+ active notifications must post STATUS_SUMMARY_ID", summary);
            assertEquals("§5.3: summary uses newest active child's channel (CHANNEL_TRANSIT)",
                    ExpressNotifications.CHANNEL_TRANSIT, summary.getChannelId());
            assertEquals(ExpressNotifications.STATUS_GROUP_KEY, summary.getGroup());
            assertTrue((summary.flags & Notification.FLAG_GROUP_SUMMARY) != 0);
            assertEquals(Notification.GROUP_ALERT_CHILDREN, summary.getGroupAlertBehavior());
            assertEquals(0, summary.color);
            assertEquals(0, n2Sdk37.color);
            assertEquals(me.pipi.deliveries.R.drawable.ic_local_shipping, summary.getSmallIcon().getResId());
            assertEquals(summary.getSmallIcon().getResId(), n1Sdk37.getSmallIcon().getResId());
            assertEquals(summary.getSmallIcon().getResId(), n2Sdk37.getSmallIcon().getResId());

            // Posting third (WAITING_PICKUP) moves summary channel to newest active child (CHANNEL_WAITING_PICKUP)!
            advancePostClock();
            assertTrue(ExpressNotifications.post(context, third));
            Notification summaryAfterThird = Shadows.shadowOf(manager).getNotification(ExpressNotifications.STATUS_SUMMARY_ID);
            org.junit.Assert.assertNotNull(summaryAfterThird);
            assertEquals("§5.3: summary moves to newest active child's channel (CHANNEL_WAITING_PICKUP)",
                    ExpressNotifications.CHANNEL_WAITING_PICKUP, summaryAfterThird.getChannelId());

            // §5.3: Posting a newer child to a user-disabled channel (IMPORTANCE_NONE) must NOT move summary onto the disabled channel!
            android.app.NotificationChannel completedCh =
                    manager.getNotificationChannel(ExpressNotifications.CHANNEL_COMPLETED);
            completedCh.setImportance(NotificationManager.IMPORTANCE_NONE);
            manager.createNotificationChannel(completedCh);
            try {
                ExpressItem disabledFourth = new ExpressItem(104L, "", "SYNTHJD00000104", "JD", "京东快递",
                        StatusSemantic.COMPLETED, StatusSemantic.COMPLETED.label,
                        "已签收", "2026-12-02 16:30:00", "[]", "", "INTERFACE5", "");
                assertTrue(ExpressNotifications.post(context, disabledFourth));
                Notification summaryAfterDisabled =
                        Shadows.shadowOf(manager).getNotification(ExpressNotifications.STATUS_SUMMARY_ID);
                org.junit.Assert.assertNotNull(summaryAfterDisabled);
                assertEquals("Summary must remain on newest enabled child channel (CHANNEL_WAITING_PICKUP)",
                        ExpressNotifications.CHANNEL_WAITING_PICKUP, summaryAfterDisabled.getChannelId());
                manager.cancel(104);
            } finally {
                completedCh.setImportance(NotificationManager.IMPORTANCE_DEFAULT);
                manager.createNotificationChannel(completedCh);
            }

            // (c) Tapping 1 of 3 keeps summary on remaining newest child; tapping 1 of remaining 2 cancels tapped child & summary while keeping untapped child active (§6.2 #11)!
            android.content.Intent tapThird = Shadows.shadowOf(
                    Shadows.shadowOf(manager).getNotification(103).contentIntent).getSavedIntent();
            assertEquals(103, tapThird.getIntExtra(
                    ExpressNotifications.EXTRA_TAPPED_STATUS_NOTIFICATION_ID, 0));
            ExpressNotifications.onNotificationActivityOpened(context, tapThird);
            assertNull("Tapped child #103 must be cancelled", Shadows.shadowOf(manager).getNotification(103));
            org.junit.Assert.assertNotNull("Untapped child #101 remains active",
                    Shadows.shadowOf(manager).getNotification(101));
            org.junit.Assert.assertNotNull("Untapped child #102 remains active",
                    Shadows.shadowOf(manager).getNotification(102));
            Notification summaryAfterTapThird =
                    Shadows.shadowOf(manager).getNotification(ExpressNotifications.STATUS_SUMMARY_ID);
            org.junit.Assert.assertNotNull("2 children still remain so summary stays active",
                    summaryAfterTapThird);
            assertEquals("Summary moves back to remaining newest child's channel (CHANNEL_TRANSIT)",
                    ExpressNotifications.CHANNEL_TRANSIT, summaryAfterTapThird.getChannelId());

            android.content.Intent tapFirst = Shadows.shadowOf(
                    Shadows.shadowOf(manager).getNotification(101).contentIntent).getSavedIntent();
            assertEquals(101, tapFirst.getIntExtra(
                    ExpressNotifications.EXTRA_TAPPED_STATUS_NOTIFICATION_ID, 0));
            ExpressNotifications.onNotificationActivityOpened(context, tapFirst);
            assertNull("Tapped child #101 must be cancelled", Shadows.shadowOf(manager).getNotification(101));
            assertNull("Summary must be cancelled once fewer than 2 children remain after tap",
                    Shadows.shadowOf(manager).getNotification(ExpressNotifications.STATUS_SUMMARY_ID));
            org.junit.Assert.assertNotNull("Untapped child #102 remains active",
                    Shadows.shadowOf(manager).getNotification(102));

            // (d1) Repost all 3, then swipe away #103 via ExpressNotificationDismissReceiver -> keeps summary on #102 (CHANNEL_TRANSIT):
            manager.cancelAll();
            assertTrue(ExpressNotifications.post(context, first));
            advancePostClock();
            assertTrue(ExpressNotifications.post(context, second));
            advancePostClock();
            assertTrue(ExpressNotifications.post(context, third));
            Notification n1SwipeSeed = Shadows.shadowOf(manager).getNotification(101);
            Notification n2SwipeSeed = Shadows.shadowOf(manager).getNotification(102);

            ExpressNotificationDismissReceiver dismissReceiver = new ExpressNotificationDismissReceiver();
            android.content.Intent swipeThird = Shadows.shadowOf(
                    Shadows.shadowOf(manager).getNotification(103).deleteIntent).getSavedIntent();
            dismissReceiver.onReceive(context, swipeThird);
            ExpressNotifications.awaitDismissReconciliationForTest();
            assertNull("Swiped child #103 must be cancelled", Shadows.shadowOf(manager).getNotification(103));
            org.junit.Assert.assertNotNull("Untouched child #101 remains active after swipe",
                    Shadows.shadowOf(manager).getNotification(101));
            org.junit.Assert.assertNotNull("Untouched child #102 remains active after swipe",
                    Shadows.shadowOf(manager).getNotification(102));
            Notification summaryAfterSwipeThird =
                    Shadows.shadowOf(manager).getNotification(ExpressNotifications.STATUS_SUMMARY_ID);
            org.junit.Assert.assertNotNull("2 children remain after swipe so summary stays active",
                    summaryAfterSwipeThird);
            assertEquals("Summary moves back to remaining newest child's channel (CHANNEL_TRANSIT)",
                    ExpressNotifications.CHANNEL_TRANSIT, summaryAfterSwipeThird.getChannelId());

            // (d2) Swiping away #102 leaves only 1 child (#101), cancelling orphan summary!
            android.content.Intent swipeSecond = Shadows.shadowOf(n2SwipeSeed.deleteIntent).getSavedIntent();
            dismissReceiver.onReceive(context, swipeSecond);
            ExpressNotifications.awaitDismissReconciliationForTest();
            assertNull("Swiped child #102 must be cancelled", Shadows.shadowOf(manager).getNotification(102));
            assertNull("Orphan summary must be cancelled when < 2 children remain after swipe",
                    Shadows.shadowOf(manager).getNotification(ExpressNotifications.STATUS_SUMMARY_ID));
            org.junit.Assert.assertNotNull("Remaining child #101 stays active",
                    Shadows.shadowOf(manager).getNotification(101));

            // (d3) Stale swipe intent after #101 is reposted must NOT cancel the newer #101 notification:
            android.content.Intent staleSwipeFirst =
                    new android.content.Intent(Shadows.shadowOf(n1SwipeSeed.deleteIntent).getSavedIntent());
            ExpressItem firstUpdated = new ExpressItem(101L, "", "SYNTHYTO0000101", "YTO", "圆通速递",
                    StatusSemantic.COMPLETED, StatusSemantic.COMPLETED.label,
                    "已签收", "2026-12-02 17:00:00", "[]", "", "INTERFACE5", "");
            advancePostClock();
            assertTrue(ExpressNotifications.post(context, firstUpdated));
            advancePostClock();
            assertTrue(ExpressNotifications.post(context, second));
            dismissReceiver.onReceive(context, staleSwipeFirst);
            ExpressNotifications.awaitDismissReconciliationForTest();
            org.junit.Assert.assertNotNull("Stale swipe token must not cancel newly reposted #101",
                    Shadows.shadowOf(manager).getNotification(101));
            org.junit.Assert.assertNotNull("Summary stays active when stale swipe ignored",
                    Shadows.shadowOf(manager).getNotification(ExpressNotifications.STATUS_SUMMARY_ID));
        } finally {
            ExpressNotifications.setManufacturerOverrideForTest(null);
            org.robolectric.util.ReflectionHelpers.setStaticField(
                    android.os.Build.VERSION.class, "SDK_INT", savedSdk);
        }
    }

    @Test
    @Config(qualifiers = "notnight")
    public void summaryChannelSurvivesProcessRestartUsingPostTimeWithoutInProcessSequence() throws Exception {
        Context context = RuntimeEnvironment.getApplication();
        Shadows.shadowOf((Application) context)
                .grantPermissions(android.Manifest.permission.POST_NOTIFICATIONS);
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        manager.cancelAll();

        int savedSdk = android.os.Build.VERSION.SDK_INT;
        try {
            org.robolectric.util.ReflectionHelpers.setStaticField(
                    android.os.Build.VERSION.class, "SDK_INT", 37);
            ExpressNotifications.setManufacturerOverrideForTest("Google");

            long baseEventTimeMs = 1_796_200_000_000L;
            // Active notifications posted BEFORE a process restart (higher ID #205, older postTime,
            // newer carrier when, and even carrying a high legacy express_status_post_seq extra):
            ExpressItem preRestartOlder = new ExpressItem(205L, "", "SYNTHZTO0000205", "ZTO", "中通快递",
                    StatusSemantic.WAITING_PICKUP, StatusSemantic.WAITING_PICKUP.label,
                    "包裹已放入快递柜", "2026-12-02 15:00:00", "[]", "", "INTERFACE5", "",
                    baseEventTimeMs + 30_000L, baseEventTimeMs + 30_000L, "INTERFACE5", "");
            assertTrue(ExpressNotifications.post(context, preRestartOlder));
            Notification n205 = Shadows.shadowOf(manager).getNotification(205);
            org.junit.Assert.assertNotNull(n205);
            assertFalse("Popup 6 A4: new posts must not attach legacy express_status_post_seq",
                    n205.extras.containsKey("express_status_post_seq"));
            // Simulate pre-restart notification from an earlier postTime that even had a huge legacy sequence number:
            n205.extras.putLong("express_status_post_seq", 999_999L);
            advancePostClock();

            // After process restart, a newly posted notification (#99 < #205) arrives on CHANNEL_ORDERED with newer postTime
            // (and older carrier event when, proving postTime descending governs):
            ExpressItem postRestartNewer = new ExpressItem(99L, "", "SYNTHSF00000099", "SF", "顺丰速运",
                    StatusSemantic.ORDERED, StatusSemantic.ORDERED.label,
                    "商品已经下单", "2026-12-02 14:00:00", "[]", "", "INTERFACE5", "",
                    baseEventTimeMs, baseEventTimeMs, "INTERFACE5", "");
            assertTrue(ExpressNotifications.post(context, postRestartNewer));
            Notification n99 = Shadows.shadowOf(manager).getNotification(99);
            org.junit.Assert.assertNotNull(n99);
            assertTrue("Test precondition: #99 has older carrier when than #205", n99.when < n205.when);
            Notification summary = Shadows.shadowOf(manager).getNotification(ExpressNotifications.STATUS_SUMMARY_ID);
            org.junit.Assert.assertNotNull(summary);
            assertEquals("Popup 6 A4 & §6.2 #10: newly posted notification after restart wins by postTime",
                    ExpressNotifications.CHANNEL_ORDERED, summary.getChannelId());
        } finally {
            ExpressNotifications.setManufacturerOverrideForTest(null);
            org.robolectric.util.ReflectionHelpers.setStaticField(
                    android.os.Build.VERSION.class, "SDK_INT", savedSdk);
        }
    }

    private static void advancePostClock() throws InterruptedException {
        org.robolectric.shadows.ShadowSystemClock.advanceBy(java.time.Duration.ofMillis(5));
        Thread.sleep(2L);
    }
}

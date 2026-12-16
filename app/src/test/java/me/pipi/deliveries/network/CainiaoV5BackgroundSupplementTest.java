package me.pipi.deliveries.network;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;

import android.app.Application;
import android.app.NotificationManager;
import android.content.Context;

import java.net.SocketTimeoutException;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.time.ZoneId;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.Supplier;

import me.pipi.deliveries.data.ExpressDatabase;
import me.pipi.deliveries.data.ExpressRepository;
import me.pipi.deliveries.data.TimelineSlot;
import me.pipi.deliveries.model.ExpressItem;
import me.pipi.deliveries.model.ExpressQueryResult;
import me.pipi.deliveries.model.ExpressTimeline;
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
import org.robolectric.util.ReflectionHelpers;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 31, manifest = Config.NONE, application = Application.class)
@SQLiteMode(SQLiteMode.Mode.NATIVE)
public final class CainiaoV5BackgroundSupplementTest {
    private static final String PHONE = "13800000008";
    private static final String WAYBILL = "SYNTHYT00000188";
    private static final String GENERIC = "快递状态已更新，点击查看>>";
    private static final long MINUTE = 60_000L;
    private static final DateTimeFormatter TIME = DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss")
            .withZone(ZoneId.of("Asia/Shanghai"));

    private Context context;
    private ExpressRepository repository;
    private final AtomicLong nowMs = new AtomicLong();
    private FakeGateway gateway;
    private ExpressDiscoveryClient client;
    private long dayBaseMs;

    @Before
    public void setUp() throws Exception {
        context = RuntimeEnvironment.getApplication();
        ReflectionHelpers.setStaticField(ExpressRepository.class, "instance", null);
        context.deleteDatabase(ExpressDatabase.DATABASE);
        for (String prefs : new String[]{
                "deliveries_repository_migrations",
                "express_interface5_sync_v2",
                "express_account_source",
                "express_network_success",
                "express_notifications"
        }) {
            context.getSharedPreferences(prefs, 0).edit().clear().commit();
        }
        context.getSharedPreferences("express_account_source", 0)
                .edit().putString("active_interface", "v5").commit();
        repository = ExpressRepository.get(context);
        repository.bindPhoneLocally(PHONE, "interface5");
        dayBaseMs = (System.currentTimeMillis() - 6L * 60L * MINUTE) / 1000L * 1000L;
        nowMs.set(dayBaseMs);
        gateway = new FakeGateway();
        JSONObject identity = new JSONObject().put("synthetic", true);
        client = new ExpressDiscoveryClient(gateway, identity);
        client.setClockForTest(nowMs::get);
        Supplier<ExpressDiscoveryClient> factory = () -> {
            ExpressDiscoveryClient instance = new ExpressDiscoveryClient(gateway, identity);
            instance.setClockForTest(nowMs::get);
            return instance;
        };
        ReflectionHelpers.setStaticField(
                Class.forName("me.pipi.deliveries.background.ExpressSyncEngine"),
                "discoveryFactory", factory);
        Shadows.shadowOf((Application) context)
                .grantPermissions(android.Manifest.permission.POST_NOTIFICATIONS);
        context.getSystemService(NotificationManager.class).cancelAll();
    }

    @After
    public void tearDown() throws Exception {
        Supplier<ExpressDiscoveryClient> defaultFactory = ExpressDiscoveryClient::new;
        ReflectionHelpers.setStaticField(
                Class.forName("me.pipi.deliveries.background.ExpressSyncEngine"),
                "discoveryFactory", defaultFactory);
        ((ExpressDatabase) ReflectionHelpers.getField(repository, "helper")).close();
        ReflectionHelpers.setStaticField(ExpressRepository.class, "instance", null);
        context.deleteDatabase(ExpressDatabase.DATABASE);
    }

    @Test
    public void accountPhasePublishesBeforeCainiaoDetailSupplementRuns() throws Exception {
        String pickedTime = formatOffset(0);
        gateway.list = new JSONArray().put(listItem(WAYBILL, 103, pickedTime, GENERIC));
        gateway.detailHandler = waybill -> detailResponse(waybill, 103,
                new String[][]{{pickedTime, "广东东莞公司 已揽收"}});
        AtomicBoolean accountPhaseSawPublishedListBeforeQuery = new AtomicBoolean();
        AtomicBoolean detailQueryRanAfterAccountPhase = new AtomicBoolean();
        AtomicBoolean accountPhaseCallbackFired = new AtomicBoolean();

        gateway.onDetailRequest = () -> {
            List<ExpressItem> visibleDuringQuery = repository.listVisible("interface5");
            if (visibleDuringQuery.size() == 1 && accountPhaseCallbackFired.get()) {
                detailQueryRanAfterAccountPhase.set(true);
            }
        };

        int[] network = new int[]{0, 0, 0};
        runSyncEngine(network, true, "list_pull", () -> {
            accountPhaseCallbackFired.set(true);
            if (gateway.detailRequests.isEmpty()
                    && repository.listVisible("interface5").size() == 1
                    && repository.accountTimeline(WAYBILL, "interface5") == null) {
                accountPhaseSawPublishedListBeforeQuery.set(true);
            }
        });

        assertTrue("E1 account phase must publish before v5_query starts",
                accountPhaseSawPublishedListBeforeQuery.get());
        assertTrue("v5_query must run in the post-account supplement phase",
                detailQueryRanAfterAccountPhase.get());
        assertEquals(Collections.singletonList(WAYBILL), gateway.detailRequests);
        ExpressItem after = repository.findByWaybill(WAYBILL, "interface5");
        assertNotNull(after);
        assertEquals(StatusSemantic.PICKED, after.semantic);
        assertEquals("广东东莞公司 已揽收", after.latestDetail);
    }

    @Test
    public void interruptedFirstRoundHoldsAlignedBaselineAndSecondRoundCompletesWithoutListChange()
            throws Exception {
        String pickedTime = formatOffset(0);       // e.g. 14:46
        String transitTime = formatOffset(261);    // e.g. 19:07 (+4h21m)

        // Round 0: initial aligned PICKED baseline at 14:46.
        nowMs.set(dayBaseMs + 2L * MINUTE);
        gateway.list = new JSONArray().put(listItem(WAYBILL, 103, pickedTime, GENERIC));
        gateway.detailHandler = waybill -> detailResponse(waybill, 103,
                new String[][]{{pickedTime, "广东东莞公司 已揽收"}});
        runSyncEngine(new int[]{0, 0, 0}, false, "background", null);
        repository.replayPendingNotifications();

        ExpressItem baseline = repository.findByWaybill(WAYBILL, "interface5");
        assertNotNull(baseline);
        assertEquals(StatusSemantic.PICKED, baseline.semantic);
        assertEquals("广东东莞公司 已揽收", baseline.latestDetail);
        assertFalse(repository.cainiaoHasTrajectoryGap(baseline));
        NotificationManager nm = context.getSystemService(NotificationManager.class);
        nm.cancelAll();

        // Round 1 (19:07): v5_list advances to TRANSIT, but v5_query times out.
        gateway.detailRequests.clear();
        nowMs.set(dayBaseMs + 261L * MINUTE);
        gateway.list = new JSONArray().put(listItem(WAYBILL, 104, transitTime, GENERIC));
        gateway.detailHandler = waybill -> {
            throw new SocketTimeoutException("Read timed out");
        };
        runSyncEngine(new int[]{0, 0, 0}, false, "background", null);
        repository.replayPendingNotifications();

        assertEquals(Collections.singletonList(WAYBILL), gateway.detailRequests);
        ExpressItem afterFailedRound1 = repository.listVisible("interface5").get(0);
        ExpressQueryResult rawSource = repository.automaticSourceTimeline(afterFailedRound1);
        assertEquals(StatusSemantic.TRANSIT, rawSource.semantic);
        assertEquals(ExpressTimeline.parseTime(transitTime), rawSource.statusEventTime);
        assertTrue(repository.cainiaoHasTrajectoryGap(afterFailedRound1));
        assertEquals(StatusSemantic.PICKED, afterFailedRound1.semantic);
        assertEquals("广东东莞公司 已揽收", afterFailedRound1.latestDetail);
        assertEquals(pickedTime, afterFailedRound1.latestTime);
        assertEquals("No torn notification while headline is still at 14:46 PICKED",
                0, Shadows.shadowOf(nm).size());

        // Inside 1-minute initial timeout backoff (+30s): unchanged list does not hammer upstream.
        gateway.detailRequests.clear();
        nowMs.set(dayBaseMs + 261L * MINUTE + 30_000L);
        runSyncEngine(new int[]{0, 0, 0}, false, "background", null);
        assertTrue(gateway.detailRequests.isEmpty());

        // Round 2 (19:20, +13m): v5_list is UNCHANGED, persistent gap check triggers v5_query and succeeds!
        gateway.detailRequests.clear();
        nowMs.set(dayBaseMs + 274L * MINUTE);
        gateway.detailHandler = waybill -> detailResponse(waybill, 104, new String[][]{
                {transitTime, "快件离开东莞中心，正发往深圳"},
                {pickedTime, "广东东莞公司 已揽收"}
        });
        runSyncEngine(new int[]{0, 0, 0}, false, "background", null);
        repository.replayPendingNotifications();

        assertEquals(Collections.singletonList(WAYBILL), gateway.detailRequests);
        ExpressItem afterRound2 = repository.listVisible("interface5").get(0);
        assertFalse(repository.cainiaoHasTrajectoryGap(afterRound2));
        assertEquals(StatusSemantic.TRANSIT, afterRound2.semantic);
        assertEquals("快件离开东莞中心，正发往深圳", afterRound2.latestDetail);
        assertEquals(transitTime, afterRound2.latestTime);
        assertTrue("Aligned v5_query advancing displayed status must emit status notification",
                Shadows.shadowOf(nm).size() >= 1);
    }

    @Test
    public void staleQueryHoldsBaselineAndEnforcesNoResultTimeoutAndRiskControlCooldowns() throws Exception {
        String pickedTime = formatOffset(0);
        String transitTime = formatOffset(60);
        String transit2Time = formatOffset(70);
        String deliveryTime = formatOffset(95);

        // Initial aligned PICKED baseline.
        nowMs.set(dayBaseMs + MINUTE);
        gateway.list = new JSONArray().put(listItem(WAYBILL, 103, pickedTime, GENERIC));
        gateway.detailHandler = waybill -> detailResponse(waybill, 103,
                new String[][]{{pickedTime, "广东东莞公司 已揽收"}});
        client.sync(context, Collections.singletonList(PHONE), false);

        // List advances to TRANSIT (+60m), but v5_query returns stale PICKED tracks from +0m (> 5m older).
        gateway.detailRequests.clear();
        nowMs.set(dayBaseMs + 60L * MINUTE);
        gateway.list = new JSONArray().put(listItem(WAYBILL, 104, transitTime, GENERIC));
        gateway.detailHandler = waybill -> detailResponse(waybill, 103,
                new String[][]{{pickedTime, "广东东莞公司 已揽收"}});
        client.sync(context, Collections.singletonList(PHONE), false);

        assertEquals(Collections.singletonList(WAYBILL), gateway.detailRequests);
        ExpressItem held = repository.listVisible("interface5").get(0);
        assertEquals(StatusSemantic.PICKED, held.semantic);
        assertEquals("广东东莞公司 已揽收", held.latestDetail);
        assertTrue(repository.cainiaoHasTrajectoryGap(held));

        // 5m no_result cooldown: blocked at +2m, allowed at +5m (+65m).
        gateway.detailRequests.clear();
        nowMs.set(dayBaseMs + 62L * MINUTE);
        client.sync(context, Collections.singletonList(PHONE), false);
        assertTrue("5m no_result cooldown must hold at +2m", gateway.detailRequests.isEmpty());

        nowMs.set(dayBaseMs + 65L * MINUTE);
        gateway.detailHandler = waybill -> detailResponse(waybill, 104, new String[][]{
                {transitTime, "快件离开东莞中心"},
                {pickedTime, "广东东莞公司 已揽收"}
        });
        client.sync(context, Collections.singletonList(PHONE), false);
        assertEquals("5m no_result cooldown expires at +5m", 1, gateway.detailRequests.size());
        assertEquals(StatusSemantic.TRANSIT, repository.listVisible("interface5").get(0).semantic);

        // New list clock (+70m): timeout #1 -> 1m initial backoff, timeout #2 at +71m -> 2m backoff.
        gateway.detailRequests.clear();
        nowMs.set(dayBaseMs + 70L * MINUTE);
        gateway.list = new JSONArray().put(listItem(WAYBILL, 104, transit2Time, GENERIC));
        gateway.detailHandler = waybill -> {
            throw new SocketTimeoutException("timeout #1");
        };
        client.sync(context, Collections.singletonList(PHONE), false);
        assertEquals(1, gateway.detailRequests.size());

        gateway.detailRequests.clear();
        nowMs.set(dayBaseMs + 70L * MINUTE + 30_000L);
        client.sync(context, Collections.singletonList(PHONE), false);
        assertTrue("1m initial timeout backoff blocks at +30s", gateway.detailRequests.isEmpty());

        gateway.detailRequests.clear();
        nowMs.set(dayBaseMs + 71L * MINUTE);
        client.sync(context, Collections.singletonList(PHONE), false);
        assertEquals("2nd consecutive failure starts after 1m initial timeout backoff",
                1, gateway.detailRequests.size());

        gateway.detailRequests.clear();
        nowMs.set(dayBaseMs + 72L * MINUTE);
        client.sync(context, Collections.singletonList(PHONE), false);
        assertTrue("Exponential 2m backoff after 2nd timeout blocks at +1m",
                gateway.detailRequests.isEmpty());

        // At +73m (2m elapsed), upstream returns HTTP 429 risk-control -> 60m backoff blocking even new tuple!
        nowMs.set(dayBaseMs + 73L * MINUTE);
        gateway.detailHandler = waybill -> new HttpClient.Response(
                429, "{\"code\":429,\"error\":\"rate_limited\",\"message\":\"操作过于频繁\"}"
                        .getBytes(StandardCharsets.UTF_8));
        client.sync(context, Collections.singletonList(PHONE), false);
        assertEquals(1, gateway.detailRequests.size());

        gateway.detailRequests.clear();
        nowMs.set(dayBaseMs + 95L * MINUTE); // +22m (< 60m), even with a brand new DELIVERY list update!
        gateway.list = new JSONArray().put(listItem(WAYBILL, 105, deliveryTime, GENERIC));
        client.sync(context, Collections.singletonList(PHONE), false);
        assertTrue("60m risk-control backoff must block even a new list tuple",
                gateway.detailRequests.isEmpty());

        // At +134m (> 60m after +73m), risk-control backoff expires and query succeeds.
        nowMs.set(dayBaseMs + 134L * MINUTE);
        gateway.detailHandler = waybill -> detailResponse(waybill, 105, new String[][]{
                {deliveryTime, "深圳南山营业部 派件员正在为您派件"},
                {transit2Time, "快件到达深圳转运中心"},
                {transitTime, "快件离开东莞中心"},
                {pickedTime, "广东东莞公司 已揽收"}
        });
        client.sync(context, Collections.singletonList(PHONE), false);
        assertEquals(1, gateway.detailRequests.size());
        ExpressItem aligned = repository.listVisible("interface5").get(0);
        assertEquals(StatusSemantic.DELIVERY, aligned.semantic);
        assertEquals("深圳南山营业部 派件员正在为您派件", aligned.latestDetail);
    }

    @Test
    public void lateQueryDoesNotRegressCnH5AlignedStateAndCnH5WithinFiveMinutesSatisfiesGap()
            throws Exception {
        String pickedTime = formatOffset(0);
        String transitTime = formatOffset(60);
        String cnH5Time = formatOffset(66);      // 19:13 (within 5m of 19:14!)
        String deliveryTime = formatOffset(67);  // 19:14

        nowMs.set(dayBaseMs + MINUTE);
        gateway.list = new JSONArray().put(listItem(WAYBILL, 103, pickedTime, GENERIC));
        gateway.detailHandler = waybill -> detailResponse(waybill, 103,
                new String[][]{{pickedTime, "广东东莞公司 已揽收"}});
        client.sync(context, Collections.singletonList(PHONE), false);

        // List updates to 19:14 DELIVERY while cn_h5 already captured 19:13 DELIVERY track (within 5m).
        ExpressItem owner = repository.findByWaybill(WAYBILL, "interface5");
        String cnH5Tracks = new JSONArray()
                .put(new JSONObject().put("time", cnH5Time).put("context", "派送中，快递员张三正在派件"))
                .put(new JSONObject().put("time", pickedTime).put("context", "广东东莞公司 已揽收"))
                .toString();
        ExpressQueryResult cnH5 = new ExpressQueryResult(WAYBILL, "YTO", "圆通速递",
                StatusSemantic.DELIVERY, ExpressTimeline.parseTime(cnH5Time),
                cnH5Time, "派送中，快递员张三正在派件", cnH5Tracks, "", PHONE,
                TimelineSlot.CN_H5, "", "", "CaiNiao");
        assertTrue(repository.saveAutomaticDetailTimeline(
                owner, repository.captureManualQueryOwner(owner), cnH5, true));

        ExpressQueryResult deliveryFeed = ExpressDiscoveryClient.parseExpress(
                listItem(WAYBILL, 105, deliveryTime, GENERIC), "", PHONE);
        repository.saveInterface5(deliveryFeed, PHONE);

        ExpressItem alignedViaCnH5 = repository.findByWaybill(WAYBILL, "interface5");
        assertFalse("Same-ownership cn_h5 track within 5m satisfies gap",
                repository.cainiaoHasTrajectoryGap(alignedViaCnH5));
        assertEquals(StatusSemantic.DELIVERY, alignedViaCnH5.semantic);
        assertEquals("派送中，快递员张三正在派件", alignedViaCnH5.latestDetail);

        // Unchanged subsequent sync does not need v5_query because cn_h5 already satisfied the gap.
        gateway.detailRequests.clear();
        gateway.list = new JSONArray().put(listItem(WAYBILL, 105, deliveryTime, GENERIC));
        nowMs.set(dayBaseMs + 80L * MINUTE);
        client.sync(context, Collections.singletonList(PHONE), false);
        assertTrue("No v5_query needed when cn_h5 already aligned within 5m",
                gateway.detailRequests.isEmpty());

        // Late 19:07 TRANSIT v5_query arriving out-of-order is rejected at write time without regression!
        String lateTracks = new JSONArray()
                .put(new JSONObject().put("time", transitTime).put("context", "快件到达深圳转运中心"))
                .toString();
        ExpressQueryResult lateQuery = new ExpressQueryResult(WAYBILL, "YTO", "圆通速递",
                StatusSemantic.TRANSIT, ExpressTimeline.parseTime(transitTime),
                transitTime, "快件到达深圳转运中心", lateTracks, "", PHONE,
                TimelineSlot.V5_QUERY, "", "", "CaiNiao")
                .withManualStatusEvidence("运输中", true);
        assertFalse("Late stale v5_query must not overwrite aligned newer state",
                repository.saveInterface5Query(lateQuery, alignedViaCnH5,
                        repository.bindingGeneration(PHONE, "interface5")));

        ExpressItem afterLate = repository.findByWaybill(WAYBILL, "interface5");
        assertEquals(StatusSemantic.DELIVERY, afterLate.semantic);
        assertEquals("派送中，快递员张三正在派件", afterLate.latestDetail);
    }

    @Test
    public void firstRealHeadlineAcceptsOnlySameOrLaterStageAndNeverPullsBackSignedRetention() throws Exception {
        String waybillRejectedOrdered = "SYNTHSTO0009604";
        String waybillAcceptedPicked = "SYNTHZTO0008811";
        String waybillDetailOpen = "SYNTHYTO0007976";
        String waybillCompletedRejected = "SYNTHSF00009922";
        String waybillCompletedAccepted = "SYNTHYD00009933";
        String statusTime = formatOffset(30);
        String olderTrackTime = formatOffset(5); // 25 minutes older than PICKED statusEventTime!
        long realNowMs = System.currentTimeMillis();
        String completedStatusTime = TIME.format(Instant.ofEpochMilli(realNowMs - 5L * 24L * 60L * MINUTE));
        String olderSignedTrackTime = TIME.format(Instant.ofEpochMilli(realNowMs - 16L * 24L * 60L * MINUTE));

        // 1) List sync supplement:
        //    - PICKED @ +30m + lagging ORDERED (101) node -> REJECTED, headline stays empty so UI shows status time!
        //    - PICKED @ +30m + same-stage PICKED (103) older node -> ACCEPTED as first headline!
        //    - COMPLETED (-5d) + earlier DELIVERY (105) node -> REJECTED!
        //    - COMPLETED (-5d) + same-stage COMPLETED (107) older node (-16d > 14d!) -> ACCEPTED WITHOUT pulling back retention!
        gateway.list = new JSONArray()
                .put(listItem(waybillRejectedOrdered, 103, statusTime, GENERIC))
                .put(listItem(waybillAcceptedPicked, 103, statusTime, GENERIC))
                .put(listItem(waybillDetailOpen, 103, statusTime, "已揽收"))
                .put(listItem(waybillCompletedRejected, 107, completedStatusTime, GENERIC))
                .put(listItem(waybillCompletedAccepted, 107, completedStatusTime, GENERIC));
        gateway.detailHandler = waybill -> {
            if (waybillRejectedOrdered.equals(waybill)) {
                return detailResponse(waybill, 101, new String[][]{{olderTrackTime, "商品已经下单，等待揽收"}});
            }
            if (waybillAcceptedPicked.equals(waybill)) {
                return detailResponse(waybill, 103, new String[][]{{olderTrackTime, "【杭州市】中通营业部已完成揽收"}});
            }
            if (waybillCompletedRejected.equals(waybill)) {
                return detailResponse(waybill, 105, new String[][]{{olderTrackTime, "快递员正在为您派送"}});
            }
            if (waybillCompletedAccepted.equals(waybill)) {
                return detailResponse(waybill, 107, new String[][]{{olderSignedTrackTime, "您的快件已签收，感谢使用韵达快递"}});
            }
            // Simulate temporary empty response for waybillDetailOpen during list sync so we test manual detail open below:
            return detailResponse(waybill, 103, new String[][]{});
        };

        runSyncEngine(new int[]{0, 0, 0}, false, "background", null);

        ExpressItem rejectedOrdered = repository.findByWaybill(waybillRejectedOrdered, "interface5");
        assertNotNull(rejectedOrdered);
        assertEquals(StatusSemantic.PICKED, rejectedOrdered.semantic);
        assertEquals("Earlier ORDERED node must be rejected so headless row displays status time",
                "", ExpressTimeline.displayHeadline(rejectedOrdered));
        assertNotNull("§3.4: stage-rejected v5_query packet must still be persisted in detail timeline",
                repository.manualDetailTimelineAuthority(rejectedOrdered));
        assertTrue(repository.manualDetailTimelineAuthority(rejectedOrdered).result.tracksJson
                .contains("商品已经下单，等待揽收"));
        ExpressItem rejectedOrderedListRow = repository.listVisible("interface5").stream()
                .filter(row -> waybillRejectedOrdered.equals(row.waybill))
                .findFirst()
                .orElse(null);
        assertNotNull("Headless rejected row remains visible on list", rejectedOrderedListRow);
        assertEquals("", ExpressTimeline.displayHeadline(rejectedOrderedListRow));
        assertEquals("§3.4 line 199: Lite list row displays status time when first headline is rejected",
                me.pipi.deliveries.model.ExpressTimeCodec.formatListTime(statusTime),
                me.pipi.deliveries.model.ExpressTimeCodec.formatListTime(rejectedOrderedListRow.latestTime));

        ExpressItem acceptedPicked = repository.findByWaybill(waybillAcceptedPicked, "interface5");
        assertNotNull(acceptedPicked);
        assertEquals(StatusSemantic.PICKED, acceptedPicked.semantic);
        assertEquals("【杭州市】中通营业部已完成揽收", acceptedPicked.latestDetail);
        assertEquals(olderTrackTime, acceptedPicked.latestTime);

        ExpressItem rejectedDeliveryOnSigned = repository.findByWaybill(waybillCompletedRejected, "interface5");
        assertNotNull(rejectedDeliveryOnSigned);
        assertEquals("COMPLETED row must reject earlier DELIVERY node",
                "", ExpressTimeline.displayHeadline(rejectedDeliveryOnSigned));
        assertNotNull("§3.4: stage-rejected packet on COMPLETED row preserved in detail timeline",
                repository.manualDetailTimelineAuthority(rejectedDeliveryOnSigned));
        assertTrue(repository.manualDetailTimelineAuthority(rejectedDeliveryOnSigned).result.tracksJson
                .contains("快递员正在为您派送"));
        ExpressItem rejectedSignedListRow = repository.listVisible("interface5").stream()
                .filter(row -> waybillCompletedRejected.equals(row.waybill))
                .findFirst()
                .orElse(null);
        assertNotNull(rejectedSignedListRow);
        assertEquals("COMPLETED headless row displays status completion time on list",
                me.pipi.deliveries.model.ExpressTimeCodec.formatListTime(completedStatusTime),
                me.pipi.deliveries.model.ExpressTimeCodec.formatListTime(rejectedSignedListRow.latestTime));

        ExpressItem acceptedSigned = repository.findByWaybill(waybillCompletedAccepted, "interface5");
        assertNotNull(acceptedSigned);
        assertEquals("您的快件已签收，感谢使用韵达快递", acceptedSigned.latestDetail);
        assertEquals(olderSignedTrackTime, acceptedSigned.latestTime);
        assertTrue("First-time older-timestamp headline (-16d) must NEVER pull back signed retention from status clock (-5d)",
                repository.listVisible("interface5").stream()
                        .anyMatch(row -> waybillCompletedAccepted.equals(row.waybill)));

        // §3.4: even AFTER source feed later delivers real earlier transit nodes, persisted ledger flag keeps retention anchored to status clock (-5d)!
        String earlierFeedTransitTime = TIME.format(Instant.ofEpochMilli(realNowMs - 17L * 24L * 60L * MINUTE));
        JSONObject feedWithRealTransit = new JSONObject()
                .put("mailNo", waybillCompletedAccepted)
                .put("cpCode", "YD")
                .put("name", "韵达快递")
                .put("provider", "CaiNiao")
                .put("phone", PHONE)
                .put("stateNum", 107)
                .put("details", new JSONArray()
                        .put(new JSONObject().put("time", completedStatusTime).put("desc", GENERIC))
                        .put(new JSONObject().put("time", earlierFeedTransitTime).put("desc", "【上海市】快件到达分拨中心")));
        repository.saveInterface5(
                ExpressDiscoveryClient.parseExpress(feedWithRealTransit, "", PHONE, true), PHONE);
        assertTrue("§3.4: retention clock isolation survives after source feed acquires real nodes",
                repository.listVisible("interface5").stream()
                        .anyMatch(row -> waybillCompletedAccepted.equals(row.waybill)));

        // 2) Manual detail open (`saveInterface5Query`): waybillDetailOpen has bare state-title placeholder "已揽收"
        //    and accepts same-stage older PICKED track @ +5m while keeping PICKED status!
        ExpressItem beforeDetail = repository.findByWaybill(waybillDetailOpen, "interface5");
        assertNotNull(beforeDetail);
        assertEquals(StatusSemantic.PICKED, beforeDetail.semantic);
        assertTrue("Bare status word 已揽收 is treated as a headline placeholder",
                me.pipi.deliveries.model.ExpressStatusNormalizer.isHeadlinePlaceholder(
                        ExpressTimeline.displayHeadline(beforeDetail), beforeDetail.semantic));
        gateway.detailHandler = waybill -> detailResponse(waybill, 103,
                new String[][]{{olderTrackTime, "【金华市】快件已在义乌营业点完成揽收"}});
        ExpressQueryResult detailOpenQuery = client.refreshKnown(context, beforeDetail, true);
        assertNotNull(detailOpenQuery);
        assertTrue("Same-stage first real headline on detail open must be accepted even when older than statusEventTime",
                repository.saveInterface5Query(detailOpenQuery, repository.find(beforeDetail.rowId),
                        repository.bindingGeneration(PHONE, "interface5")));

        ExpressItem afterDetail = repository.findByWaybill(waybillDetailOpen, "interface5");
        assertNotNull(afterDetail);
        assertEquals(StatusSemantic.PICKED, afterDetail.semantic);
        assertEquals("【金华市】快件已在义乌营业点完成揽收", afterDetail.latestDetail);
        assertEquals(olderTrackTime, afterDetail.latestTime);

        // 3) Once row ALREADY has a real headline, existing alignment rejection still rejects lagging tracks after a newer status:
        nowMs.set(dayBaseMs + 40 * MINUTE);
        String transitTime = formatOffset(40);
        gateway.list = new JSONArray().put(listItem(waybillDetailOpen, 104, transitTime, GENERIC));
        gateway.detailHandler = waybill -> detailResponse(waybill, 103,
                new String[][]{{formatOffset(10), "【金华市】快件准备发车"}});
        runSyncEngine(new int[]{0, 0, 0}, false, "background", null);
        ExpressItem stillGuarded = repository.findByWaybill(waybillDetailOpen, "interface5");
        assertNotNull(stillGuarded);
        assertEquals("【金华市】快件已在义乌营业点完成揽收", stillGuarded.latestDetail);
    }

    @Test
    public void omittedCainiaoSupplementAndListUnavailableRespectBothFreezesAndUserPull() throws Exception {
        String waybillOmittedActive = "SYNTHZTO0005333";
        String waybillOmittedCompletedTimed = "SYNTHSTO0006622";
        String waybillOmittedCompletedUntimed = "SYNTHSTO0006644";
        String waybillOmittedTripleFrozen = "SYNTHSF00006633";
        String waybillOmittedCancelled = "SYNTHYD00006666";
        String waybillObserved = "SYNTHYD0005519";
        String pickedTime = formatOffset(25);
        String olderTrackTime = formatOffset(5);

        // Seed active, timed COMPLETED, untimed COMPLETED, triple-frozen COMPLETED, and CANCELLED rows:
        JSONObject untimedCompletedJson = new JSONObject()
                .put("mailNo", waybillOmittedCompletedUntimed)
                .put("cpCode", "STO")
                .put("name", "申通快递")
                .put("provider", "CaiNiao")
                .put("phone", PHONE)
                .put("stateNum", 107)
                .put("details", new JSONArray());
        gateway.list = new JSONArray()
                .put(listItem(waybillOmittedActive, 103, pickedTime, GENERIC))
                .put(listItem(waybillOmittedCompletedTimed, 107, pickedTime, GENERIC))
                .put(untimedCompletedJson)
                .put(listItem(waybillOmittedTripleFrozen, 107, pickedTime, "您的快件已签收"))
                .put(listItem(waybillOmittedCancelled, 111, pickedTime, GENERIC));
        gateway.detailHandler = waybill -> {
            if (waybillOmittedTripleFrozen.equals(waybill)) {
                return detailResponse(waybill, 107, new String[][]{{pickedTime, "您的快件已签收"}});
            }
            return detailResponse(waybill, 103, new String[][]{});
        };
        runSyncEngine(new int[]{0, 0, 0}, false, "background", null);
        assertTrue("Triple-aligned signed row must be in signedFrozenRows",
                repository.signedFrozenRows("interface5").contains(
                        repository.findByWaybill(waybillOmittedTripleFrozen, "interface5").rowId));

        // Advance past initial 5m cooldown; now Xiaomi list OMITS all 5 seeded rows and returns only waybillObserved!
        nowMs.set(dayBaseMs + 31 * MINUTE);
        gateway.detailRequests.clear();
        gateway.list = new JSONArray().put(listItem(waybillObserved, 104, pickedTime, "【杭州市】快件已发往下一站"));
        gateway.detailHandler = waybill -> {
            if (waybillOmittedActive.equals(waybill)) {
                return detailResponse(waybill, 103, new String[][]{{olderTrackTime, "【上海市】中通营业部已收件"}});
            }
            if (waybillOmittedCompletedUntimed.equals(waybill)) {
                return detailResponse(waybill, 107, new String[][]{{pickedTime, "您的快件已签收，感谢使用申通快递"}});
            }
            return detailResponse(waybill, 104, new String[][]{{pickedTime, "【杭州市】快件已发往下一站"}});
        };

        // 1) Non-manual sync (`userPull = false`) MUST NOT query omitted rows!
        runSyncEngine(new int[]{0, 0, 0}, false, "background", null);
        assertEquals(0L, gateway.detailRequests.stream().filter(waybillOmittedActive::equals).count());
        assertEquals(0L, gateway.detailRequests.stream().filter(waybillOmittedCompletedUntimed::equals).count());
        assertEquals(0L, gateway.detailRequests.stream().filter(waybillOmittedCompletedTimed::equals).count());

        // 2) Explicit Home manual pull (`userPull = true`): supplements active AND untimed COMPLETED omitted rows,
        //    while skipping timed COMPLETED (Sept 4 signed freeze), triple-frozen (Oct 2), and CANCELLED rows!
        nowMs.addAndGet(10_000L);
        gateway.detailRequests.clear();
        runSyncEngine(new int[]{0, 0, 0}, true, "list_pull", null);
        assertEquals("Active omitted parcel supplemented once",
                1L, gateway.detailRequests.stream().filter(waybillOmittedActive::equals).count());
        assertEquals("Untimed COMPLETED omitted parcel supplemented once",
                1L, gateway.detailRequests.stream().filter(waybillOmittedCompletedUntimed::equals).count());
        assertEquals("Timed COMPLETED omitted parcel frozen by Sept 4 signed freeze",
                0L, gateway.detailRequests.stream().filter(waybillOmittedCompletedTimed::equals).count());
        assertEquals("Triple-frozen omitted parcel skipped",
                0L, gateway.detailRequests.stream().filter(waybillOmittedTripleFrozen::equals).count());
        assertEquals("CANCELLED omitted parcel skipped",
                0L, gateway.detailRequests.stream().filter(waybillOmittedCancelled::equals).count());

        ExpressItem afterPull = repository.findByWaybill(waybillOmittedActive, "interface5");
        assertNotNull(afterPull);
        assertEquals("【上海市】中通营业部已收件", afterPull.latestDetail);

        ExpressItem afterUntimedPull = repository.findByWaybill(waybillOmittedCompletedUntimed, "interface5");
        assertNotNull(afterUntimedPull);
        assertEquals("您的快件已签收，感谢使用申通快递", afterUntimedPull.latestDetail);

        // 3) Immediate second Home pull (+30s): neither row is re-queried!
        nowMs.addAndGet(30_000L);
        gateway.detailRequests.clear();
        runSyncEngine(new int[]{0, 0, 0}, true, "list_pull", null);
        assertEquals(0L, gateway.detailRequests.stream().filter(waybillOmittedActive::equals).count());
        assertEquals(0L, gateway.detailRequests.stream().filter(waybillOmittedCompletedUntimed::equals).count());

        // 4) §3.1 (b) & (c): listUnavailable when userPull == false vs userPull == true!
        String waybillUnavailableActive = "SYNTHUNAVAIL001";
        String waybillUnavailableCompletedUntimed = "SYNTHUNAVAIL002";
        String waybillUnavailableCompletedTimed = "SYNTHUNAVAIL003";
        JSONObject untimedUnavailableJson = new JSONObject()
                .put("mailNo", waybillUnavailableCompletedUntimed)
                .put("cpCode", "YTO")
                .put("name", "圆通速递")
                .put("provider", "CaiNiao")
                .put("phone", PHONE)
                .put("stateNum", 107)
                .put("details", new JSONArray());
        repository.saveInterface5(
                ExpressDiscoveryClient.parseExpress(
                        listItem(waybillUnavailableActive, 103, pickedTime, GENERIC), "", PHONE, true),
                PHONE);
        repository.saveInterface5(
                ExpressDiscoveryClient.parseExpress(untimedUnavailableJson, "", PHONE, true),
                PHONE);
        repository.saveInterface5(
                ExpressDiscoveryClient.parseExpress(
                        listItem(waybillUnavailableCompletedTimed, 107, pickedTime, GENERIC), "", PHONE, true),
                PHONE);

        nowMs.addAndGet(10 * MINUTE);
        gateway.failList = true;
        gateway.detailRequests.clear();
        gateway.detailHandler = waybill -> detailResponse(waybill, 107,
                new String[][]{{pickedTime, "【杭州市】派送完成，已签收"}});

        // (c) listUnavailable + userPull == false -> MUST NOT supplement!
        try {
            runSyncEngine(new int[]{0, 0, 0}, false, "background", null);
        } catch (RuntimeException expectedAllSourcesFailed) {
            // ExpressSyncEngine reports AllSourcesFailed when list fails and background skips supplement.
        }
        assertTrue("listUnavailable with userPull == false must NOT supplement",
                gateway.detailRequests.isEmpty());

        // (b) listUnavailable + userPull == true -> supplements non-frozen headless rows (active + untimed COMPLETED),
        //     skipping timed COMPLETED!
        nowMs.addAndGet(10_000L);
        gateway.detailRequests.clear();
        runSyncEngine(new int[]{0, 0, 0}, true, "list_pull", null);
        assertEquals("listUnavailable + userPull supplements active headless row",
                1L, gateway.detailRequests.stream().filter(waybillUnavailableActive::equals).count());
        assertEquals("listUnavailable + userPull supplements untimed COMPLETED headless row",
                1L, gateway.detailRequests.stream().filter(waybillUnavailableCompletedUntimed::equals).count());
        assertEquals("listUnavailable + userPull skips timed COMPLETED row (Sept 4 freeze)",
                0L, gateway.detailRequests.stream().filter(waybillUnavailableCompletedTimed::equals).count());
    }

    @Test
    public void unifiedStageRuleExcludesUnknownRowRejectsNonSignedOnCompletedAndPreservesCnH5Detail() throws Exception {
        String statusTime = formatOffset(50);
        String lagTime = formatOffset(10);

        // 1) Extra prose heuristics deleted: non-start/non-signed prose resolves strictly to UNKNOWN
        for (String prose : new String[]{
                "快递员正在派件，请保持电话畅通",
                "快件离开深圳转运中心，正发往杭州集散中心",
                "包裹遇到问题件异常，正在处理",
                "包裹正在等待揽收",
                "快件已送达菜鸟驿站，请凭取件码领取"
        }) {
            ExpressTimeline.Track parsed = ExpressTimeline.parse(
                    new JSONArray().put(new JSONObject().put("time", lagTime).put("context", prose)).toString(),
                    "", "").get(0);
            assertEquals("Prose \"" + prose + "\" must resolve to UNKNOWN",
                    StatusSemantic.UNKNOWN,
                    me.pipi.deliveries.model.ExpressStatusNormalizer.resolveFirstHeadlineTrackStage(parsed));
        }
        assertEquals(StatusSemantic.ORDERED,
                me.pipi.deliveries.model.ExpressStatusNormalizer.resolveFirstHeadlineTrackStage(
                        ExpressTimeline.parse(new JSONArray().put(new JSONObject()
                                .put("time", lagTime).put("context", "商品已经下单，等待揽收")).toString(), "", "").get(0)));
        assertEquals(StatusSemantic.PICKED,
                me.pipi.deliveries.model.ExpressStatusNormalizer.resolveFirstHeadlineTrackStage(
                        ExpressTimeline.parse(new JSONArray().put(new JSONObject()
                                .put("time", lagTime).put("context", "【金华市】营业部已揽收")).toString(), "", "").get(0)));
        // 2026-12-04 §3.3 & §6.2 #1/#2: order-only completion, nonterminal+配送完成, and fullwidth space do NOT confirm signing!
        assertEquals(StatusSemantic.UNKNOWN,
                me.pipi.deliveries.model.ExpressStatusNormalizer.resolveFirstHeadlineTrackStage(
                        ExpressTimeline.parse(new JSONArray().put(new JSONObject()
                                .put("time", lagTime).put("context", "您的订单已完成")).toString(), "", "").get(0)));
        assertEquals(StatusSemantic.UNKNOWN,
                me.pipi.deliveries.model.ExpressStatusNormalizer.resolveFirstHeadlineTrackStage(
                        ExpressTimeline.parse(new JSONArray().put(new JSONObject()
                                .put("time", lagTime).put("context", "派送中，配送完成")).toString(), "", "").get(0)));
        assertEquals(StatusSemantic.COMPLETED,
                me.pipi.deliveries.model.ExpressStatusNormalizer.resolveFirstHeadlineTrackStage(
                        ExpressTimeline.parse(new JSONArray().put(new JSONObject()
                                .put("time", lagTime).put("context", "配送完成")).toString(), "", "").get(0)));
        assertEquals(StatusSemantic.COMPLETED,
                me.pipi.deliveries.model.ExpressStatusNormalizer.resolveFirstHeadlineTrackStage(
                        ExpressTimeline.parse(new JSONArray().put(new JSONObject()
                                .put("time", lagTime).put("context", "订单已完成配送，感谢使用")).toString(), "", "").get(0)));
        assertEquals(StatusSemantic.UNKNOWN,
                me.pipi.deliveries.model.ExpressStatusNormalizer.resolveFirstHeadlineTrackStage(
                        ExpressTimeline.parse(new JSONArray().put(new JSONObject()
                                .put("time", lagTime).put("context", "已\u3000签收")).toString(), "", "").get(0)));
        assertEquals(StatusSemantic.COMPLETED,
                me.pipi.deliveries.model.ExpressStatusNormalizer.resolveFirstHeadlineTrackStage(
                        ExpressTimeline.parse(new JSONArray().put(new JSONObject()
                                .put("time", lagTime).put("context", "已签收，本人签收")).toString(), "", "").get(0)));

        // 2) headlineStageAtLeastStatus contract: UNKNOWN row -> false; COMPLETED row -> ONLY COMPLETED; others accept UNKNOWN
        assertFalse(me.pipi.deliveries.model.ExpressStatusNormalizer.headlineStageAtLeastStatus(
                StatusSemantic.PICKED, StatusSemantic.UNKNOWN));
        assertFalse(me.pipi.deliveries.model.ExpressStatusNormalizer.headlineStageAtLeastStatus(
                StatusSemantic.UNKNOWN, StatusSemantic.UNKNOWN));
        assertFalse(me.pipi.deliveries.model.ExpressStatusNormalizer.headlineStageAtLeastStatus(
                StatusSemantic.UNKNOWN, StatusSemantic.COMPLETED));
        assertFalse(me.pipi.deliveries.model.ExpressStatusNormalizer.headlineStageAtLeastStatus(
                StatusSemantic.DELIVERY, StatusSemantic.COMPLETED));
        assertTrue(me.pipi.deliveries.model.ExpressStatusNormalizer.headlineStageAtLeastStatus(
                StatusSemantic.COMPLETED, StatusSemantic.COMPLETED));
        assertTrue(me.pipi.deliveries.model.ExpressStatusNormalizer.headlineStageAtLeastStatus(
                StatusSemantic.UNKNOWN, StatusSemantic.DELIVERY));

        // 3) UNKNOWN row does NOT enter first-time lagging path (0ba69e6b behavior),
        //    and COMPLETED row with packet stateNum=107 + non-signed lagging track preserves detail while suppressing headline!
        String waybillUnknownRow = "SYNTHUNK0009001";
        String waybillCompletedPacket107Lag = "SYNTHCMP0009002";
        android.content.ContentValues unknownValues = new android.content.ContentValues();
        unknownValues.put("subPhone", PHONE);
        unknownValues.put("mailNo", waybillUnknownRow);
        unknownValues.put("normalizedMailNo", waybillUnknownRow);
        unknownValues.put("cpCode", "YTO");
        unknownValues.put("cpName", "圆通速递");
        unknownValues.put("logsiticsStatus", StatusSemantic.UNKNOWN.storageCode);
        unknownValues.put("logisticsStatusDesc", StatusSemantic.UNKNOWN.label);
        unknownValues.put("lastLogisticDetail", "");
        unknownValues.put("logisticsGmtModified", "");
        unknownValues.put("packageDyn", "[]");
        unknownValues.put("fromCp", "INTERFACE5");
        unknownValues.put("stateOwner", "INTERFACE5");
        unknownValues.put("data1", "CaiNiao");
        unknownValues.put("statusEventTime", ExpressTimeline.parseTime(statusTime));
        unknownValues.put("updatedAt", nowMs.get());
        unknownValues.put("canShow", 1);
        unknownValues.put("isDeleted", 0);
        ((ExpressDatabase) ReflectionHelpers.getField(repository, "helper"))
                .getWritableDatabase()
                .insertOrThrow(ExpressDatabase.EXPRESS_TABLE, null, unknownValues);
        ExpressItem unknownOwner = repository.findByWaybill(waybillUnknownRow, "interface5");
        assertNotNull(unknownOwner);
        assertEquals(StatusSemantic.UNKNOWN, unknownOwner.semantic);
        String unknownLagTracks = new JSONArray()
                .put(new JSONObject().put("time", lagTime).put("context", "【杭州市】已揽收"))
                .toString();
        ExpressQueryResult unknownLagQuery = new ExpressQueryResult(
                waybillUnknownRow, "YTO", "圆通速递", StatusSemantic.PICKED,
                ExpressTimeline.parseTime(statusTime), lagTime, "【杭州市】已揽收",
                unknownLagTracks, "", PHONE, TimelineSlot.V5_QUERY, "", "", "CaiNiao")
                .withManualStatusEvidence("已揽件", true);
        assertFalse("§3.4: UNKNOWN status row must NOT enter first-time lagging headline path (0ba69e6b)",
                repository.saveInterface5Query(
                        unknownLagQuery, unknownOwner, repository.bindingGeneration(PHONE, "interface5")));
        ExpressItem afterUnknown = repository.findByWaybill(waybillUnknownRow, "interface5");
        assertNotNull(afterUnknown);
        assertEquals(StatusSemantic.UNKNOWN, afterUnknown.semantic);
        assertEquals("", ExpressTimeline.displayHeadline(afterUnknown));

        gateway.list = new JSONArray()
                .put(listItem(waybillCompletedPacket107Lag, 107, statusTime, GENERIC));
        gateway.detailHandler = waybill -> {
            if (waybillCompletedPacket107Lag.equals(waybill)) {
                return detailResponse(waybill, 107, new String[][]{{lagTime, "快递员正在派件"}});
            }
            return detailResponse(waybill, 0, new String[][]{});
        };
        runSyncEngine(new int[]{0, 0, 0}, false, "background", null);

        ExpressItem afterCompletedLag = repository.findByWaybill(waybillCompletedPacket107Lag, "interface5");
        assertNotNull(afterCompletedLag);
        assertEquals("COMPLETED row must suppress lagging non-signed node even when packet stateNum is 107",
                "", ExpressTimeline.displayHeadline(afterCompletedLag));
        assertNotNull("Detail packet preserved on COMPLETED row",
                repository.manualDetailTimelineAuthority(afterCompletedLag));
        assertTrue(repository.manualDetailTimelineAuthority(afterCompletedLag).result.tracksJson
                .contains("快递员正在派件"));

        // §3.3 & §6.2 #1 (second bullet):
        // - COMPLETED row rejects "您的订单已完成" and "派送中，配送完成"
        // - PICKED row whose v5_query packet itself advances structured status to TRANSIT while carrying only a lagging PICKED node
        //   compares against merged TRANSIT status and suppresses headline!
        String waybillOrderDoneRejected = "SYNTHCMP0009011";
        String waybillNonterminalDoneRejected = "SYNTHCMP0009012";
        String waybillQueryAdvancesStatus = "SYNTHQRY0009013";
        gateway.list = new JSONArray()
                .put(listItem(waybillOrderDoneRejected, 107, statusTime, GENERIC))
                .put(listItem(waybillNonterminalDoneRejected, 107, statusTime, GENERIC))
                .put(listItem(waybillQueryAdvancesStatus, 103, lagTime, GENERIC));
        gateway.detailHandler = waybill -> {
            if (waybillOrderDoneRejected.equals(waybill)) {
                return detailResponse(waybill, 107, new String[][]{{lagTime, "您的订单已完成"}});
            }
            if (waybillNonterminalDoneRejected.equals(waybill)) {
                return detailResponse(waybill, 107, new String[][]{{lagTime, "派送中，配送完成"}});
            }
            if (waybillQueryAdvancesStatus.equals(waybill)) {
                return detailResponse(waybill, 104, new String[][]{
                        {statusTime, GENERIC},
                        {lagTime, "【义乌市】营业部已揽收"}
                });
            }
            return detailResponse(waybill, 0, new String[][]{});
        };
        runSyncEngine(new int[]{0, 0, 0}, false, "background", null);

        ExpressItem afterOrderDone = repository.findByWaybill(waybillOrderDoneRejected, "interface5");
        assertNotNull(afterOrderDone);
        assertEquals("§3.3: COMPLETED row must reject 您的订单已完成",
                "", ExpressTimeline.displayHeadline(afterOrderDone));
        ExpressItem afterNonterminalDone = repository.findByWaybill(waybillNonterminalDoneRejected, "interface5");
        assertNotNull(afterNonterminalDone);
        assertEquals("§3.3: COMPLETED row must reject 派送中，配送完成",
                "", ExpressTimeline.displayHeadline(afterNonterminalDone));
        ExpressItem afterQueryAdvances = repository.findByWaybill(waybillQueryAdvancesStatus, "interface5");
        assertNotNull(afterQueryAdvances);
        assertEquals(StatusSemantic.TRANSIT, afterQueryAdvances.semantic);
        assertEquals("§6.2 #1: PICKED node compared against merged TRANSIT status and suppressed",
                "", ExpressTimeline.displayHeadline(afterQueryAdvances));
        assertNotNull(repository.manualDetailTimelineAuthority(afterQueryAdvances));
        assertTrue(repository.manualDetailTimelineAuthority(afterQueryAdvances).result.tracksJson
                .contains("【义乌市】营业部已揽收"));

        // 4) cn_h5 capture on a TRANSIT headless Cainiao row with lagging PICKED track saves cn_h5 for detail while suppressing list headline!
        String waybillCnH5 = "SYNTHCNH5009003";
        repository.saveInterface5(
                ExpressDiscoveryClient.parseExpress(
                        listItem(waybillCnH5, 104, statusTime, GENERIC), "", PHONE, true),
                PHONE);
        ExpressItem transitOwner = repository.findByWaybill(waybillCnH5, "interface5");
        assertNotNull(transitOwner);
        String cnH5Tracks = new JSONArray()
                .put(new JSONObject().put("time", lagTime).put("context", "【广州市】中通营业部已揽收"))
                .toString();
        ExpressQueryResult cnH5 = new ExpressQueryResult(waybillCnH5, "YTO", "圆通速递",
                StatusSemantic.UNKNOWN, 0L, lagTime, "【广州市】中通营业部已揽收",
                cnH5Tracks, "", PHONE, TimelineSlot.CN_H5, "", "", "CaiNiao");
        assertTrue("§3.4: saveAutomaticDetailTimeline must save cn_h5 even when stage-rejected for headline",
                repository.saveAutomaticDetailTimeline(
                        transitOwner, repository.captureManualQueryOwner(transitOwner), cnH5, false));
        assertNotNull("cn_h5 preserved in detail timeline",
                repository.manualDetailTimelineAuthority(transitOwner));
        assertTrue(repository.manualDetailTimelineAuthority(transitOwner).result.tracksJson
                .contains("【广州市】中通营业部已揽收"));

        ExpressItem cnH5ListRow = repository.listVisible("interface5").stream()
                .filter(row -> waybillCnH5.equals(row.waybill))
                .findFirst()
                .orElse(null);
        assertNotNull(cnH5ListRow);
        assertEquals("", ExpressTimeline.displayHeadline(cnH5ListRow));
        assertEquals("TRANSIT row displays status time on list when cn_h5 headline is stage-rejected",
                me.pipi.deliveries.model.ExpressTimeCodec.formatListTime(statusTime),
                me.pipi.deliveries.model.ExpressTimeCodec.formatListTime(cnH5ListRow.latestTime));
    }

    private void runSyncEngine(int[] network, boolean userPull, String trigger, Runnable onAccountPhase)
            throws Exception {
        ReflectionHelpers.callStaticMethod(
                Class.forName("me.pipi.deliveries.background.ExpressSyncEngine"),
                "syncAll",
                ReflectionHelpers.ClassParameter.from(Context.class, context),
                ReflectionHelpers.ClassParameter.from(int[].class, network),
                ReflectionHelpers.ClassParameter.from(boolean.class, userPull),
                ReflectionHelpers.ClassParameter.from(String.class, trigger),
                ReflectionHelpers.ClassParameter.from(Runnable.class, onAccountPhase));
    }

    @Test
    public void signedCainiaoRowsRecoverExactTimeHeadlinesOnReadWithoutChangingStatus() throws Exception {
        String sf = "SYNTHSF0007001", zto = "SYNTHZTO0007002";
        String time = formatOffset(0);
        nowMs.set(dayBaseMs + MINUTE);
        gateway.list = new JSONArray()
                .put(listItem(sf, 107, time, GENERIC).put("cpCode", "SF").put("name", "顺丰速运"))
                .put(listItem(zto, 107, time, GENERIC).put("cpCode", "ZTO").put("name", "中通快递"));
        String sfText = "经客户同意，快件放在指定位置";
        String ztoText = "包裹已由前台收取";
        gateway.detailHandler = waybill -> detailResponse(waybill, 107, new String[][]{
                {time, sf.equals(waybill) ? sfText : ztoText}, {formatOffset(-5), "快递员正在派件"}},
                sf.equals(waybill) ? "SF" : "ZTO", sf.equals(waybill) ? "顺丰速运" : "中通快递");
        runSyncEngine(new int[]{0, 0, 0}, false, "background", null);
        assertEquals(2, gateway.detailRequests.size());
        context.getSystemService(NotificationManager.class).cancelAll();
        ReflectionHelpers.setStaticField(ExpressRepository.class, "instance", null);
        repository = ExpressRepository.get(context);
        List<ExpressItem> visible = repository.homeRows("interface5").visible;
        assertEquals(2, visible.size());
        for (ExpressItem item : visible) {
            assertEquals(StatusSemantic.COMPLETED, item.semantic);
            assertEquals(dayBaseMs, item.statusEventTime);
            assertEquals(sf.equals(item.waybill) ? sfText : ztoText, ExpressTimeline.displayHeadline(item));
        }
        assertEquals(2, gateway.detailRequests.size());
        assertEquals(0, context.getSystemService(NotificationManager.class).getActiveNotifications().length);

        repository.unbindPhone(PHONE, "interface5");
        repository.bindPhoneLocally(PHONE, "interface5");
        gateway.detailHandler = waybill -> { throw new SocketTimeoutException(); };
        runSyncEngine(new int[]{0, 0, 0}, false, "background", null);
        List<ExpressItem> rebound = repository.homeRows("interface5").visible;
        assertEquals(2, rebound.size());
        for (ExpressItem row : rebound) {
            assertEquals("A new binding must not inherit the previous query", "", ExpressTimeline.displayHeadline(row));
        }
    }

    @Test
    public void signedCainiaoRowsStillRejectConflictingOrStaleDetail() throws Exception {
        String time = formatOffset(0);
        nowMs.set(dayBaseMs + MINUTE);
        String[] details = {"快递员正在派件", "包裹待取件，请及时领取", "您的订单已完成",
                "派送中，配送完成", "广告：领取优惠券", "包裹已由前台收取", "经客户同意，快件放在指定位置"};
        gateway.detailHandler = waybill -> {
            int index = Integer.parseInt(waybill.substring(waybill.length() - 1));
            String when = index == 5 ? formatOffset(-1) : time;
            return detailResponse(waybill, index == 6 ? 104 : 107, new String[][]{{when, details[index]}});
        };
        for (int i = 0; i < details.length; i++) {
            String waybill = "SYNTHNEG00070" + i;
            gateway.list = new JSONArray().put(listItem(waybill, 107, time, GENERIC));
            runSyncEngine(new int[]{0, 0, 0}, false, "background", null);
            ExpressItem item = repository.listVisible("interface5").stream()
                    .filter(row -> waybill.equals(row.waybill)).findFirst().orElseThrow();
            assertTrue(gateway.detailRequests.contains(waybill));
            assertEquals(details[i], "", ExpressTimeline.displayHeadline(item));
        }
    }

    private String formatOffset(long minutes) {
        return TIME.format(Instant.ofEpochMilli(dayBaseMs + minutes * MINUTE));
    }

    private static JSONObject listItem(String waybill, int stateNum, String time, String desc) {
        try {
            return new JSONObject()
                    .put("mailNo", waybill)
                    .put("cpCode", "YTO")
                    .put("name", "圆通速递")
                    .put("provider", "CaiNiao")
                    .put("phone", PHONE)
                    .put("stateNum", stateNum)
                    .put("details", new JSONArray().put(
                            new JSONObject().put("time", time).put("desc", desc)));
        } catch (Exception impossible) {
            throw new AssertionError(impossible);
        }
    }

    private static HttpClient.Response detailResponse(String waybill, int stateNum, String[][] nodes)
            throws Exception {
        return detailResponse(waybill, stateNum, nodes, "YTO", "圆通速递");
    }

    private static HttpClient.Response detailResponse(String waybill, int stateNum, String[][] nodes,
            String code, String company) throws Exception {
        JSONArray details = new JSONArray();
        for (String[] node : nodes) {
            details.put(new JSONObject().put("time", node[0]).put("desc", node[1]));
        }
        JSONObject data = new JSONObject()
                .put("mailNo", waybill)
                .put("cpCode", code)
                .put("name", company)
                .put("provider", "CaiNiao")
                .put("phone", PHONE)
                .put("stateNum", stateNum)
                .put("details", details);
        return new HttpClient.Response(200,
                new JSONObject().put("code", 0).put("data", data).toString()
                        .getBytes(StandardCharsets.UTF_8));
    }

    interface DetailHandler {
        HttpClient.Response handle(String waybill) throws Exception;
    }

    private static final class FakeGateway implements ExpressGatewayTransport {
        JSONArray list = new JSONArray();
        boolean failList;
        final List<String> detailRequests = new ArrayList<>();
        DetailHandler detailHandler;
        Runnable onDetailRequest;

        @Override
        public boolean configured() {
            return true;
        }

        @Override
        public HttpClient.Response post(String path, JSONObject payload) throws Exception {
            return post(path, payload, null);
        }

        @Override
        public HttpClient.Response post(String path, JSONObject payload,
                ExpressQueryCancellation cancellation) throws Exception {
            if ("/api/express/accounts/sync".equals(path)) {
                if (failList) {
                    return new HttpClient.Response(503,
                            new JSONObject().put("code", 503).put("msg", "unavailable").toString()
                                    .getBytes(StandardCharsets.UTF_8));
                }
                JSONObject data = new JSONObject().put("expressList", list);
                return new HttpClient.Response(200,
                        new JSONObject().put("code", 0).put("data", data).toString()
                                .getBytes(StandardCharsets.UTF_8));
            }
            if ("/api/express/timeline/source".equals(path)) {
                String waybill = payload.getJSONObject("record").getString("waybill");
                detailRequests.add(waybill);
                if (onDetailRequest != null) onDetailRequest.run();
                if (detailHandler != null) return detailHandler.handle(waybill);
                return new HttpClient.Response(200,
                        new JSONObject().put("code", 0).toString().getBytes(StandardCharsets.UTF_8));
            }
            return new HttpClient.Response(200,
                    new JSONObject().put("code", 0).toString().getBytes(StandardCharsets.UTF_8));
        }
    }
}

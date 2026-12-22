package me.pipi.deliveries.data;

import static me.pipi.deliveries.data.StatusDonorPolicyTest.candidate;
import static org.junit.Assert.*;

import android.app.Application;
import android.content.Context;
import java.util.Arrays;
import java.util.List;
import me.pipi.deliveries.data.ManualTimelineAuthorityPolicy.Candidate;
import me.pipi.deliveries.model.ExpressItem;
import me.pipi.deliveries.model.ExpressQueryResult;
import me.pipi.deliveries.model.ManualQuerySuccess;
import me.pipi.deliveries.model.StatusSemantic;
import me.pipi.deliveries.model.WorkerStatusProjection;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;
import org.robolectric.annotation.SQLiteMode;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 31, manifest = Config.NONE, application = Application.class)
@SQLiteMode(SQLiteMode.Mode.NATIVE)
public final class StationDeliveryConflictTest {
    private static final String WAYBILL = "EMSSTATION0001";
    private static final String PHONE = "13800000001";
    private final long event = (System.currentTimeMillis() / 1000L - 180L) * 1000L;
    private Context context;
    private ExpressDatabase database;
    private ExpressRepository repository;
    private Candidate station;

    @Before public void setUp() throws Exception {
        context = RuntimeEnvironment.getApplication();
        context.deleteDatabase(ExpressDatabase.DATABASE);
        reopen();
        station = candidate(WAYBILL, "v4_query", StatusSemantic.DELIVERY, 1, event, 2, false, false);
    }

    private void reopen() {
        if (database != null) database.close();
        database = new ExpressDatabase(context);
        repository = new ExpressRepository(context, database);
    }

    @After public void tearDown() {
        database.close();
        context.deleteDatabase(ExpressDatabase.DATABASE);
    }

    private Candidate online(StatusSemantic semantic, long at) throws Exception {
        return candidate(WAYBILL, "v6_query", semantic, 0, at, 8, true, true);
    }

    private ManualQuerySuccess write(Candidate value) {
        return new ManualQuerySuccess(value.provider, value.result, System.currentTimeMillis(), value.complete);
    }

    @Test public void retainedSigningDoesNotFreezeAStationDispatchAtTheSameClock() throws Exception {
        Candidate sign = online(StatusSemantic.COMPLETED, event);
        ExpressItem owner = repository.saveManualQueryBatch(null, List.of(write(sign)), "", "interface5");
        assertEquals(StatusSemantic.COMPLETED, owner.semantic);
        repository.rememberDetailSelection(owner, sign.provider);
        repository.saveManualQueryBatch(owner, List.of(write(station)), "", "interface5");
        reopen();
        ExpressItem shown = repository.find(owner.rowId);
        assertEquals("待上门", shown.displayStatus());
        assertEquals("待上门", repository.listVisible("interface5").get(0).displayStatus());
        assertEquals(sign.provider, repository.manualDetailTimelineAuthority(shown).provider);
        assertEquals(StatusSemantic.COMPLETED, repository.manualTimelineCandidate(shown, sign.provider).result.semantic);
        assertTrue(ExpressRepository.backgroundTimelineRefreshAllowed(shown, repository.manualTimelineAuthority(shown),
                System.currentTimeMillis()));
        assertEquals(0L, shown.signedRetainedAt);
        Candidate delivered = online(StatusSemantic.COMPLETED, event + 60_000L);
        repository.saveManualQueryBatch(shown, List.of(write(delivered)), "", "interface5");
        ExpressItem finalItem = repository.find(owner.rowId);
        assertEquals(StatusSemantic.COMPLETED, finalItem.semantic);
        assertEquals(event + 60_000L, finalItem.statusEventTime);
    }

    @Test public void automaticOwnerKeepsFeedAndUsesOnlyEligibleStationEvidence() throws Exception {
        repository.bindPhoneLocally(PHONE, "interface5");
        ExpressQueryResult raw = online(StatusSemantic.TRANSIT, event).result;
        ExpressQueryResult feed = new ExpressQueryResult(WAYBILL, "EMS", "EMS", raw.semantic, event,
                raw.latestTime, "Account summary", "[{\"time\":\"" + raw.latestTime
                        + "\",\"context\":\"Account summary\"}]", "", PHONE, "interface5", "", "", "CaiNiao")
                .withWorkerStatus(raw.workerStatus);
        repository.saveInterface5(feed, PHONE);
        ExpressItem owner = repository.findByWaybill(WAYBILL, "interface5");
        repository.saveOwnerManualTimeline(owner, station.result, PHONE, "interface5", System.currentTimeMillis(), false);
        assertNotNull(repository.manualTimelineCandidate(owner, station.provider));
        assertEquals(event, owner.statusEventTime);
        assertEquals(StatusSemantic.TRANSIT, repository.find(owner.rowId).semantic);
        assertTrue(repository.activateCainiaoManualFallback(owner, repository.captureManualQueryOwner(owner)));
        ExpressItem shown = repository.find(owner.rowId);
        assertEquals("待上门", shown.displayStatus());
        assertEquals(StatusSemantic.TRANSIT, shown.sourceSemantic);
        assertEquals("待上门", repository.listVisible("interface5").get(0).displayStatus());
    }

    @Test public void borrowedStatusDoesNotReplaceRicherHistoryOrItsProvider() throws Exception {
        Candidate transit = online(StatusSemantic.TRANSIT, event);
        List<Candidate> both = Arrays.asList(transit, station);
        ExpressQueryResult shown = ManualTimelineAuthorityPolicy.presentationResult(transit.result, both);
        assertEquals("STA_DELIVERING", shown.workerStatus.code);
        assertEquals(transit.provider, shown.timelineProvider);
        assertEquals(8, Kuaidi100TimelinePolicy.timedTrackCount(shown));
        assertSame(station, ManualTimelineAuthorityPolicy.selectStructuredStatus(both));
        assertEquals(StatusSemantic.TRANSIT, transit.result.semantic);
    }

    @Test public void sameClockExceptionIsRestrictedToExplicitSameShipmentDispatch() throws Exception {
        Candidate transit = online(StatusSemantic.TRANSIT, event);
        for (Candidate other : List.of(
                candidate("OTHER", "v4_query", StatusSemantic.DELIVERY, 1, event, 2, false, false),
                candidate(WAYBILL, "v6_query", StatusSemantic.DELIVERY, 1, event, 2, false, false),
                candidate(WAYBILL, "v4_query", StatusSemantic.DELIVERY, 1, event - 1, 2, false, false),
                candidate(WAYBILL, "v4_query", StatusSemantic.DELIVERY, 0, event, 2, false, false))) {
            assertSame(transit.result, ManualTimelineAuthorityPolicy.presentationResult(transit.result, List.of(other)));
        }
        for (StatusSemantic state : List.of(StatusSemantic.CANCELLED, StatusSemantic.WAITING_PICKUP, StatusSemantic.DANGER)) {
            Candidate other = online(state, event);
            assertSame(other.result, ManualTimelineAuthorityPolicy.presentationResult(other.result, List.of(station)));
        }
        for (long at : new long[]{0, event + 86_400_000L}) {
            Candidate other = online(StatusSemantic.COMPLETED, at);
            Candidate invalid = candidate(WAYBILL, "v4_query", StatusSemantic.DELIVERY, 1, at, 2, false, false);
            assertSame(other.result, ManualTimelineAuthorityPolicy.presentationResult(other.result, List.of(invalid)));
        }
        WorkerStatusProjection customs = WorkerStatusProjection.read(new org.json.JSONObject().put(
                "normalizedStatus", transit.result.workerStatus.toJson().put("code", "CUSTOMS_CLEARANCE").put("priority", 1)));
        ExpressQueryResult clearance = transit.result.withWorkerStatus(customs);
        assertSame(clearance, ManualTimelineAuthorityPolicy.presentationResult(clearance, List.of(station)));
    }
}

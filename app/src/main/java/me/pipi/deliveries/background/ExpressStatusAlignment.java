package me.pipi.deliveries.background;

import android.content.Context;
import android.util.Log;

import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.BooleanSupplier;
import java.util.function.Supplier;

import me.pipi.deliveries.data.ExpressRepository;
import me.pipi.deliveries.data.ManualTimelineAuthorityPolicy;
import me.pipi.deliveries.data.TimelineSlot;
import me.pipi.deliveries.model.ExpressItem;
import me.pipi.deliveries.model.ExpressQueryResult;
import me.pipi.deliveries.model.ExpressStatusNormalizer;
import me.pipi.deliveries.model.StatusSemantic;
import me.pipi.deliveries.network.ExpressAccountSource;
import me.pipi.deliveries.network.ExpressDiscoveryClient;
import me.pipi.deliveries.network.ExpressLog;
import me.pipi.deliveries.network.ExpressQueryCancellation;
import me.pipi.deliveries.network.ExpressSubscriptionClient;
import me.pipi.deliveries.network.ManualQueryCoordinator;

/**
 * Refreshes rows whose structured status, headline state or compared times disagree. Each persisted
 * set allows at most three real attempts, at the row's normal interval; only an advancing package or
 * node completes it. Web captures unavailable to this host never consume an attempt. SF's account
 * feed is a final headline fallback after the first attempt, and cannot freeze the row by itself.
 * JD presentation remains owned by its separate rules. See the October 8 alignment/freeze contracts.
 */
public final class ExpressStatusAlignment {
    static final String TRIGGER = "status_alignment";
    static final String EVENT = "detail.refresh.alignment";
    /** Where the sets were kept before the ledger; {@link ExpressRepository} migrates them once. */
    static final String PREFS = ExpressRepository.LEGACY_STATUS_ALIGNMENT_PREFS;
    /** The commits of one operation settle before the check reads the list. */
    static final long SETTLE_MILLIS = 3_000L;
    /** 三端预算（用户定 2026-09-05）：手动链每级 15 s. */
    static final long PICKER_BUDGET_MS = 15_000L;

    private static final String TAG = "ExpressStatusAlignment";
    /** Guards the in-process schedule only; never held while the repository is called. */
    private static final Object SCHEDULE_LOCK = new Object();
    private static final AtomicInteger ROUNDS = new AtomicInteger();
    private static volatile boolean liveChecks;
    private static ScheduledExecutorService executor;
    private static boolean scheduled;
    /** Rows with an alignment attempt in flight. */
    private static final Set<Long> ALIGNING = ConcurrentHashMap.newKeySet();
    /** How many claim paths hold each row of {@link #ALIGNING}. */
    private static final ConcurrentHashMap<Long, Integer> IN_FLIGHT_MARKS = new ConcurrentHashMap<>();

    private ExpressStatusAlignment() {}

    public static boolean notificationAlignmentInProgress(long rowId) {
        return ALIGNING.contains(rowId);
    }

    /**
     * 4039 review (2026-12-08), in-flight (no release while a forced alignment request for the row is in flight): every
     * path that claims an alignment attempt — this check and the detail entry's web-lag query — marks its row before
     * the claim and {@link #unmarkInFlight unmarks} it in a finally (at once when the claim fails). A held signing card
     * is never released while its row is marked. Marks nest, so two paths on one row never clear each other's.
     */
    public static void markInFlight(long rowId) {
        if (rowId <= 0L) return;
        IN_FLIGHT_MARKS.compute(rowId, (key, count) -> {
            ALIGNING.add(key);
            return count == null ? 1 : count + 1;
        });
    }

    public static void unmarkInFlight(long rowId) {
        if (rowId <= 0L) return;
        IN_FLIGHT_MARKS.compute(rowId, (key, count) -> {
            if (count != null && count > 1) return count - 1;
            ALIGNING.remove(key);
            return null;
        });
    }

    /**
     * The requests a forced refresh may make in a host without an Activity. The three-argument forms run
     * {@code dispatched} right before a request actually leaves (4039 review (2026-12-08), dispatched; only such a
     * refresh counts toward a signing hold, as the owner's 3-refresh fallback counts only refreshes actually sent:
     * owner 2026-12-08, 4039); a source without its own hook counts its call as sent.
     */
    interface Sources {
        ExpressQueryResult accountDetail(Context context, ExpressItem row) throws Exception;

        ExpressQueryResult picker(Context context, String waybill) throws Exception;

        default ExpressQueryResult accountDetail(Context context, ExpressItem row, Runnable dispatched)
                throws Exception {
            dispatched.run();
            return accountDetail(context, row);
        }

        default ExpressQueryResult picker(Context context, String waybill, Runnable dispatched) throws Exception {
            dispatched.run();
            return picker(context, waybill);
        }
    }

    static final Sources NETWORK = network(ExpressDiscoveryClient::new, ExpressSubscriptionClient::new);

    /**
     * The network sources through clients made by {@code discovery} and {@code subscription} (the gateway's own, or, in a
     * test, clients on a stub transport). Each request's budget tells the attempt when the request actually leaves.
     */
    static Sources network(Supplier<ExpressDiscoveryClient> discovery,
            Supplier<ExpressSubscriptionClient> subscription) {
        return new Sources() {
            @Override public ExpressQueryResult accountDetail(Context context, ExpressItem row)
                    throws Exception {
                return accountDetail(context, row, () -> { });
            }

            @Override public ExpressQueryResult accountDetail(Context context, ExpressItem row, Runnable dispatched)
                    throws Exception {
                // The detail entry's forced per-parcel query: past the signature cache and this round's sync.
                try (ExpressQueryCancellation budget = new ExpressQueryCancellation(
                        ExpressDiscoveryClient.ACCOUNT_DETAIL_BUDGET_MS)) {
                    return discovery.get().refreshKnown(context, row, true, budget.onDispatch(dispatched));
                }
            }

            @Override public ExpressQueryResult picker(Context context, String waybill) throws Exception {
                return picker(context, waybill, () -> { });
            }

            @Override public ExpressQueryResult picker(Context context, String waybill, Runnable dispatched)
                    throws Exception {
                try (ExpressQueryCancellation budget = new ExpressQueryCancellation(PICKER_BUDGET_MS)) {
                    return subscription.get().queryManual(context, waybill, budget.onDispatch(dispatched));
                }
            }
        };
    }

    /** Any two of the three times, each present, more than five minutes apart (用户 2026-10-02「五分钟」). */
    static boolean outOfStep(long statusAt, long headlineAt, long detailAt) {
        return outOfStep(statusAt, headlineAt, detailAt, false);
    }

    static boolean outOfStep(long statusAt, long headlineAt, long detailAt, boolean cainiaoWithoutTimeline) {
        if (cainiaoWithoutTimeline && statusAt > 0L && headlineAt <= 0L && detailAt <= 0L) return true;
        long[] times = {statusAt, headlineAt, detailAt};
        for (int i = 0; i < times.length; i++) {
            for (int j = i + 1; j < times.length; j++) {
                if (times[i] > 0L && times[j] > 0L && Math.abs(times[i] - times[j])
                        > ExpressRepository.STATUS_ALIGNMENT_MILLIS) return true;
            }
        }
        return false;
    }

    /**
     * Which side is out of step, for the log. 4039 review (2026-12-08): an unknown status clock (R1) is named first,
     * and a row forced only because its signing notification awaits a newer node (the R2 hold) is
     * {@code signing_awaits_node}.
     */
    static String reason(ExpressRepository.StatusAlignmentProbe probe, boolean signingAwaitsNode) {
        if (probe.statusClockUnknown) return "status_clock_unchanged";
        if (signingAwaitsNode && !misaligned(probe)) return "signing_awaits_node";
        return reason(probe.statusAt, probe.headlineAt, probe.comparedDetailAt());
    }

    /** Which side is out of step, for the log; the same order of checks as Pipi's ExpressStatusAlignment. */
    static String reason(long statusAt, long headlineAt, long detailAt) {
        long limit = ExpressRepository.STATUS_ALIGNMENT_MILLIS;
        if (headlineAt > 0L && statusAt - headlineAt > limit) return "status_ahead";
        if (headlineAt > 0L && headlineAt - statusAt > limit) return "headline_ahead";
        if (statusAt > 0L && headlineAt <= 0L && detailAt <= 0L) return "status_ahead";
        return "detail_behind";
    }

    static String times(long statusAt, long headlineAt, long detailAt) {
        return statusAt + "|" + headlineAt + "|" + detailAt;
    }

    /** Called once by the app process entrypoint; tests and other hosts never schedule in-process checks. */
    public static void enableLiveChecks() {
        liveChecks = true;
    }

    /**
     * A repository commit invalidated the list. In the app process a check follows once the store settles,
     * unless a WorkManager round is running (that round checks when it ends).
     */
    public static void listChanged(Context context) {
        if (!liveChecks || context == null) return;
        Context app = context.getApplicationContext() == null ? context : context.getApplicationContext();
        synchronized (SCHEDULE_LOCK) {
            if (scheduled) return;
            scheduled = true;
            if (executor == null) {
                executor = Executors.newSingleThreadScheduledExecutor(runnable -> {
                    Thread thread = new Thread(runnable, "express-status-alignment");
                    thread.setDaemon(true);
                    return thread;
                });
            }
            executor.schedule(() -> runScheduled(app), SETTLE_MILLIS, TimeUnit.MILLISECONDS);
        }
    }

    private static void runScheduled(Context context) {
        synchronized (SCHEDULE_LOCK) {
            scheduled = false;
        }
        if (ROUNDS.get() > 0) return;
        try {
            check(context, ExpressRepository.get(context),
                    ExpressAccountSource.bindingSource(context), () -> false, NETWORK);
        } catch (RuntimeException failure) {
            Log.w(TAG, "Status alignment check failed: " + failure.getClass().getSimpleName());
        }
    }

    static void roundStarted() {
        ROUNDS.incrementAndGet();
    }

    static void roundFinished() {
        ROUNDS.updateAndGet(count -> Math.max(0, count - 1));
    }

    /** The end of a committed WorkManager round: its list data has settled. Never fails the round. */
    static void afterRound(Context context, BooleanSupplier stopped) {
        try {
            check(context, ExpressRepository.get(context),
                    ExpressAccountSource.bindingSource(context), stopped, NETWORK);
        } catch (RuntimeException failure) {
            Log.w(TAG, "Status alignment check failed: " + failure.getClass().getSimpleName());
        }
    }

    /**
     * Whether the row of {@code probe} is out of step (对不上): any two times more than five minutes apart, a known
     * headline state other than the status, SF's coarse feed in the headline or detail, or (owner 2026-12-08, 4039) a
     * status that changed while its status time stayed where it was.
     */
    static boolean misaligned(ExpressRepository.StatusAlignmentProbe probe) {
        if (probe == null || probe.row == null) return false;
        boolean semanticMismatch = probe.headlineSemantic != StatusSemantic.UNKNOWN
                && probe.headlineSemantic != probe.row.semantic;
        boolean coarseSf = probe.headlineCoarse || probe.detailCoarse;
        boolean cainiaoWithoutTimeline = probe.row.isCainiaoSource() && runsAccountDetail(probe.row);
        return probe.statusClockUnknown || semanticMismatch || coarseSf
                || outOfStep(probe.statusAt, probe.headlineAt, probe.comparedDetailAt(), cainiaoWithoutTimeline);
    }

    /** Whether this host has a request a forced refresh of {@code row} can make (its account detail or Picker). */
    public static boolean hasForcedSource(ExpressItem row) {
        return runsAccountDetail(row) || runsPicker(row);
    }

    /** Checks visible rows and starts the next eligible attempt for an unfinished alignment set. */
    static int check(Context context, ExpressRepository repository, String bindingSource,
            BooleanSupplier stopped, Sources sources) {
        int forced = 0;
        for (ExpressRepository.StatusAlignmentProbe probe : repository.statusAlignmentProbes(bindingSource)) {
            if (stopped.getAsBoolean() || Thread.currentThread().isInterrupted()) break;
            // 4039 review (2026-12-08), sweep robustness: one row's bad record is logged and skipped; the sweep goes
            // on.
            try {
                if (checkRow(context, repository, probe, bindingSource, stopped, sources)) forced++;
            } catch (RuntimeException failure) {
                Log.w(TAG, "Status alignment row skipped: " + failure.getClass().getSimpleName());
            }
        }
        return forced;
    }

    /** One row of {@link #check}; true when it started a forced attempt. */
    private static boolean checkRow(Context context, ExpressRepository repository,
            ExpressRepository.StatusAlignmentProbe probe, String bindingSource, BooleanSupplier stopped,
            Sources sources) {
        // Owner 2026-12-08 (4039, R2 hold): a signing notification waits for a node newer than the headline before the
        // signing. 4039 review (2026-12-08), amendment: such a waiting notification makes its row due by itself,
        // aligned or signed-frozen; ordinary per-row work stays frozen.
        boolean awaiting = signingAwaitsNode(repository, probe);
        if (!awaiting && !misaligned(probe)) return false;
        String set = ExpressRepository.alignmentTimes(probe);
        // 优化 3: a signed-frozen row is not checked: nothing is recorded or logged for it. Only this check passes the
        // freeze (4039 review (2026-12-08)): for a waiting signing card, and for a row whose status changed with its
        // clock kept while that status-keyed set has attempts left. Every other per-row refresh stays frozen.
        boolean pastFreeze = awaiting || probe.statusClockUnknown && !statusAlignmentSpent(repository, probe, set);
        if (!pastFreeze && signedFrozen(repository, probe)) return false;
        if (!hasForcedSource(probe.row)) return false;
        if (!repository.statusAlignmentDue(probe.row, set, System.currentTimeMillis())) return false;
        Attempt attempt = new Attempt(repository, probe.row, set);
        try { refresh(context, repository, probe, bindingSource, sources, attempt, awaiting); }
        finally { attempt.finish(); }
        // A due round that dispatched nothing (4039 review (2026-12-08), dispatched: no attempt, or a claimed attempt
        // whose request never left) counts toward a waiting signing notification, at most one per the row's ordinary
        // interval; a stopped or interrupted round is not such a round. A failure here never ends the sweep.
        if (!attempt.dispatched && !stopped.getAsBoolean() && !Thread.currentThread().isInterrupted()) {
            try {
                repository.recordSigningRefreshUnsent(probe.row);
            } catch (RuntimeException failure) {
                Log.w(TAG, "Signing hold round not counted: " + failure.getClass().getSimpleName());
            }
        }
        return attempt.started;
    }

    /**
     * The interface 5 per-parcel account detail, for the rows whose detail entry queries it (interface 5
     * automatic rows other than SF, whose Picker leads).
     */
    static boolean runsAccountDetail(ExpressItem row) {
        return row != null && !row.manuallyAdded
                && "interface5".equals(ExpressAccountSource.bindingSourceForOwner(
                        row.stateOwner.isEmpty() ? row.source : row.stateOwner))
                && !"ShunFeng".equalsIgnoreCase(row.sourceProvider);
    }

    /**
     * The list round's Picker partition ({@link ExpressSyncEngine}) without its owner-history gate: SF rows and
     * interface 5 automatic rows with a real waybill (except the Cainiao and JD sources, which the list round
     * never sends to the Picker), and manual rows from the local timeline sources.
     */
    static boolean runsPicker(ExpressItem row) {
        return sharedPicker(row) || localPicker(row);
    }

    private static boolean sharedPicker(ExpressItem row) {
        return row != null && !(ExpressSyncEngine.isInterface5Owned(row)
                && (row.isCainiaoSource() || row.isJingDongSource()))
                && ExpressRepository.automaticListQueryPartition(row);
    }

    private static boolean localPicker(ExpressItem row) {
        return row != null && !ExpressSyncEngine.isAccountOwned(row)
                && ExpressSyncEngine.isLocalTimelineSource(row.source);
    }

    /**
     * Persistence precedes the first actual query; a blocked lease does not consume an attempt. The row is marked in
     * flight before the claim (and unmarked at once when the claim fails), so no held signing card is released between
     * the claim and the request. {@link #dispatched} is set only right before a request actually leaves (4039 review
     * (2026-12-08), dispatched): an attempt that returns before sending does not count toward a signing hold (the
     * owner's 3-refresh fallback counts only refreshes actually sent: owner 2026-12-08, 4039).
     */
    private static final class Attempt {
        final ExpressRepository repository;
        final ExpressItem row;
        final String times;
        Map<String, Long> before;
        boolean started;
        volatile boolean dispatched;

        Attempt(ExpressRepository repository, ExpressItem row, String times) {
            this.repository = repository;
            this.row = row;
            this.times = times;
        }

        boolean start() {
            if (started) return true;
            Map<String, Long> evidence = repository.statusAlignmentEvidence(row);
            markInFlight(row.rowId);
            boolean claimed = false;
            try {
                claimed = repository.beginStatusAlignment(row, times, System.currentTimeMillis());
            } finally {
                if (!claimed) unmarkInFlight(row.rowId);
            }
            if (!claimed) return false;
            before = evidence;
            started = true;
            return true;
        }

        void dispatched() {
            dispatched = true;
        }

        void finish() {
            if (!started) return;
            try { repository.finishStatusAlignment(row, times, before, dispatched); }
            finally { unmarkInFlight(row.rowId); }
            repository.replayStatusAlignmentNotification(row);
        }
    }

    private static void refresh(Context context, ExpressRepository repository,
            ExpressRepository.StatusAlignmentProbe probe, String bindingSource, Sources sources, Attempt attempt,
            boolean signingAwaitsNode) {
        ExpressItem row = probe.row;
        boolean accountDetail = runsAccountDetail(row);
        boolean picker = runsPicker(row);
        try (ExpressLog.Scope ignored = ExpressLog.detailScope(ExpressLog.newFlowId("detail"), TRIGGER,
                interfaceOf(row))) {
            ExpressLog.write(EVENT, "waybillTail", ExpressLog.tail(row.displayWaybill()),
                    "sourceProvider", ExpressLog.source(row.sourceProvider, row.manuallyAdded),
                    "automatic", !row.manuallyAdded,
                    "alignmentReason", reason(probe, signingAwaitsNode),
                    "signingAwaitsNode", signingAwaitsNode,
                    "statusEventAtMs", probe.statusAt, "headlineAtMs", probe.headlineAt,
                    "detailLatestTrackAtMs", probe.detailAt,
                    "detailCompared", !probe.detailFromWebCapture,
                    "headlineSemantic", probe.headlineSemantic.name(),
                    "accountDetail", accountDetail, "picker", picker);
            if (accountDetail) refreshAccountDetail(context, repository, row, sources, attempt);
            if (picker && !Thread.currentThread().isInterrupted()) {
                refreshPicker(context, repository, row, bindingSource, sources, attempt);
            }
        }
    }

    /** A failed read holds nothing: the row is checked by its times as before. */
    private static boolean signingAwaitsNode(ExpressRepository repository,
            ExpressRepository.StatusAlignmentProbe probe) {
        try {
            return repository.signingAwaitsNode(probe.row);
        } catch (RuntimeException failure) {
            Log.w(TAG, "Signing hold read failed: " + failure.getClass().getSimpleName());
            return false;
        }
    }

    /** A failed read counts the set as spent: the freeze then applies as before. */
    private static boolean statusAlignmentSpent(ExpressRepository repository,
            ExpressRepository.StatusAlignmentProbe probe, String set) {
        try {
            return repository.statusAlignmentSpent(probe.row, set);
        } catch (RuntimeException failure) {
            Log.w(TAG, "Status alignment ledger read failed: " + failure.getClass().getSimpleName());
            return true;
        }
    }

    /** A failed read freezes nothing: the row is checked as before. */
    private static boolean signedFrozen(ExpressRepository repository, ExpressRepository.StatusAlignmentProbe probe) {
        try {
            return repository.signedFrozen(probe);
        } catch (RuntimeException failure) {
            Log.w(TAG, "Signed freeze read failed: " + failure.getClass().getSimpleName());
            return false;
        }
    }

    private static String interfaceOf(ExpressItem row) {
        return row.manuallyAdded ? "" : "interface5".equals(ExpressAccountSource.bindingSourceForOwner(
                row.stateOwner.isEmpty() ? row.source : row.stateOwner)) ? "v5" : "v6";
    }

    private static ExpressItem sameRow(ExpressRepository repository, ExpressItem row) {
        ExpressItem current = repository.find(row.rowId);
        return current != null && current.waybill.equals(row.waybill)
                && current.stateOwner.equals(row.stateOwner)
                && current.sourceProvider.equals(row.sourceProvider) ? current : null;
    }

    private static void refreshAccountDetail(Context context, ExpressRepository repository,
            ExpressItem row, Sources sources, Attempt attempt) {
        try {
            ExpressItem current = sameRow(repository, row);
            if (current == null) return;
            String generation = repository.bindingGeneration(current.phone, "interface5");
            if (!attempt.start()) return;
            ExpressQueryResult refreshed = sources.accountDetail(context, current, attempt::dispatched);
            if (refreshed == null || ExpressStatusNormalizer.isProviderErrorDetail(refreshed.latestDetail)) return;
            // A waybill the reply's order text names is held for the next round's recognition (T23): null
            // saves the reply without projecting it.
            repository.saveInterface5Query(refreshed, current, generation, null);
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
        } catch (Exception failure) {
            ExpressLog.write("refresh.stage.failed", ExpressLog.errorDetails(failure, "stage", TRIGGER,
                    "requestProvider", TimelineSlot.V5_QUERY, "waybillTail", ExpressLog.tail(row.displayWaybill())));
        }
    }

    private static void refreshPicker(Context context, ExpressRepository repository,
            ExpressItem row, String bindingSource, Sources sources, Attempt attempt) {
        ExpressItem owner = sameRow(repository, row);
        if (owner == null) return;
        ExpressRepository.ManualTimelinePollClaim claim =
                repository.claimStatusAlignmentManualTimelinePoll(owner, System.currentTimeMillis());
        if (claim == null) {
            ExpressLog.line("", TimelineSlot.V6_QUERY, "", "skipped",
                    "tail", ExpressLog.tail(owner.displayWaybill()), "reason", "refresh_claim_unavailable");
            return;
        }
        try {
            ExpressRepository.ManualQueryOwnerClaim ownerClaim = repository.captureManualQueryOwner(owner);
            if (ownerClaim == null) return;
            ManualTimelineAuthorityPolicy.Candidate cached =
                    repository.manualTimelineCandidate(owner, TimelineSlot.V6_QUERY);
            ManualQueryCoordinator.Batch batch = ManualQueryCoordinator.queryOnlineFirst(
                    () -> attempt.start() ? sources.picker(context, owner.displayWaybill(), attempt::dispatched) : null,
                    cached, null, false, null, null, owner.semantic == StatusSemantic.UNKNOWN);
            repository.saveClaimedManualQueryBatch(owner, ownerClaim, batch.successes,
                    owner.phone, bindingSource, sharedPicker(owner), claim, null);
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
        } catch (Exception failure) {
            ExpressLog.write("refresh.stage.failed", ExpressLog.errorDetails(failure, "stage", TRIGGER,
                    "requestProvider", TimelineSlot.V6_QUERY, "waybillTail", ExpressLog.tail(owner.displayWaybill())));
        } finally {
            repository.releaseManualTimelinePoll(claim);
        }
    }
}

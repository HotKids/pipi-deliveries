package me.pipi.deliveries.data;

import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;

import org.json.JSONObject;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.WeakHashMap;
import java.util.concurrent.Executor;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.function.Function;
import java.util.function.Supplier;
import java.util.regex.Pattern;

import me.pipi.deliveries.BuildConfig;
import me.pipi.deliveries.model.CainiaoRoute;
import me.pipi.deliveries.model.CarrierNormalization;
import me.pipi.deliveries.model.ExpressItem;
import me.pipi.deliveries.model.ExpressQueryResult;
import me.pipi.deliveries.model.ExpressStatusNormalizer;
import me.pipi.deliveries.model.ExpressTimeline;
import me.pipi.deliveries.model.ManualQuerySuccess;
import me.pipi.deliveries.model.PendingExpressQuery;
import me.pipi.deliveries.model.StatusSemantic;
import me.pipi.deliveries.model.WorkerStatusProjection;
import me.pipi.deliveries.network.ExpressLog;
import me.pipi.deliveries.network.ExpressQueryCancellation;
import me.pipi.deliveries.util.Hex;
import me.pipi.deliveries.widget.ExpressWidgetProvider;

/**
 * Pipi Deliveries Android（Lite）快递领域唯一持久化与广播发布边界（AGENTS §9 / §11）。
 *
 * <ul>
 *   <li><b>职责边界</b>：承载接口 5 / 接口 6 自动账号源与手动链（Online / K100 H5）的独立槽位落库、
 *       归属占号、京东订单投影合并、签收三态冻结、留存窗口裁剪以及通知/小组件失效广播。</li>
 *   <li><b>并发与事务纪律</b>：所有写事务经仓储监视器串行化并在提交后广播 {@link #ACTION_CHANGED}；
 *       {@link #listVisible} 与 {@link #homeRows} 通过 {@link ExpressReadSidePool} 独立 WAL 只读侧连接
 *       与 {@code PRAGMA data_version} 快照缓存无锁并发读取，锁序严格遵循
 *       {@code NOTIFICATION_PUBLICATION_LOCK -> ExpressRepository.this -> sideConnectionLock}，
 *       且持 {@code ExpressRepository.this} 时严禁重入 {@code listProjectionLock}。</li>
 *   <li><b>跨端对等文件</b>：Pipi {@code flutter_app/.../express/ExpressRepository.java}、
 *       iOS {@code deliveries/script/project/services/{storage,shipment-policy,sync}.ts}、
 *       Bot {@code pipi-bot/{bot,express}.py}。</li>
 * </ul>
 */
public final class ExpressRepository {
    private final ExpressRepositoryAttribution attributionOperations = new ExpressRepositoryAttribution(this);
    private final ExpressRepositoryDetailRefresh detailRefreshOperations = new ExpressRepositoryDetailRefresh(this);
    private final ExpressRepositoryDetailStore detailStoreOperations = new ExpressRepositoryDetailStore(this);
    private final ExpressRepositoryDetails detailsOperations = new ExpressRepositoryDetails(this);
    private final ExpressRepositoryHistory historyOperations = new ExpressRepositoryHistory(this);
    private final ExpressRepositoryList listOperations = new ExpressRepositoryList(this);
    private final ExpressRepositoryMerge mergeOperations = new ExpressRepositoryMerge(this);
    private final ExpressRepositoryNotifications notificationsOperations = new ExpressRepositoryNotifications(this);
    private final ExpressRepositoryOwnership ownershipOperations = new ExpressRepositoryOwnership(this);
    private final ExpressRepositoryProviders providersOperations = new ExpressRepositoryProviders(this);
    private final ExpressRepositoryRetention retentionOperations = new ExpressRepositoryRetention(this);
    private final ExpressRepositoryRoutes routesOperations = new ExpressRepositoryRoutes(this);
    private final ExpressRepositoryTimeline timelineOperations = new ExpressRepositoryTimeline(this);

    public static final String ACTION_CHANGED = "me.pipi.deliveries.EXPRESS_DATA_CHANGED";
    /** ACTION_SYNC_FINISHED 附带这轮的计数，列表页据此弹统一的下拉结果 toast。 */
    public static final String EXTRA_SYNC_ATTEMPTED = "attempted";
    public static final String EXTRA_SYNC_SUCCEEDED = "succeeded";
    public static final String EXTRA_SYNC_FAILED = "failed";
    public static final String EXTRA_SYNC_WORK_ID = "workId";
    public static final String EXTRA_SYNC_RETRYING = "retrying";
    public static final String EXTRA_SYNC_ACCOUNT_LIST_UPDATED = "accountListUpdated";
    /**
     * E1 (owner 2026-11-10): a pull's sync stored its account phase; the extras are that phase's counts
     * (EXTRA_SYNC_*), and the round's per-parcel work continues until ACTION_SYNC_FINISHED.
     */
    public static final String ACTION_SYNC_ACCOUNT_PHASE =
            "me.pipi.deliveries.EXPRESS_SYNC_ACCOUNT_PHASE";
    public static final String ACTION_SYNC_FINISHED =
            "me.pipi.deliveries.EXPRESS_SYNC_FINISHED";
    private static volatile ExpressRepository instance;
    private static final Map<Context, ExpressRepository> BY_CONTEXT = new WeakHashMap<>();
    private static final ExecutorService PUBLICATION_WORKER = Executors.newSingleThreadExecutor(runnable -> {
        Thread thread = new Thread(runnable, "deliveries-publication");
        thread.setDaemon(true);
        return thread;
    });

    static final Object NOTIFICATION_PUBLICATION_LOCK = new Object();
    static final String NOTIFICATION_CANCEL_PREFIX = "cancel:";

    final Context context;
    final ExpressDatabase helper;
    final Executor publicationWorker;
    final ExpressReadSidePool readSidePool;
    final Object maintenanceLock = new Object();
    volatile long invalidationVersion;
    static final class ChangeBatch {
        int depth;
        boolean invalidationPending;
        final HashSet<Long> firstSeenRows = new HashSet<>();
    }
    final ThreadLocal<ChangeBatch> changeBatch =
            ThreadLocal.withInitial(ChangeBatch::new);
    static final String MIGRATION_PREFS = "deliveries_repository_migrations";
    private static final String CANONICAL_MIGRATION = "canonical_v2";
    private static final String ICON_MIGRATION = "local_icons_v3";
    private static final String HIDDEN_ROW_CLEANUP = "hashed_deletions_v1";
    private static final String ROUTE_CREDENTIAL_MIGRATION = "route_credentials_v1";
    /**
     * 2026-09-05 晚一次性清空 v5_query / v6_list 两张 sidecar：老版本把行上的 feed 节点当「初始包」
     * 存进去，再跟按件详情增量合并，包里就混着 feed 那条（feed 增量与 query 从此独立）。
     */
    private static final String ACCOUNT_SIDECAR_PURGE = "account_sidecar_feed_split_v1";
    /** 详情页上一轮显示的包（粘性选包，用户定 2026-09-05 晚）：rowId + 运单号 → 槽名 / "feed"。 */
    static final String DETAIL_SELECTION_PREFS = "express_detail_selection";
    /**
     * 用户 2026-09-27：留作第一条签收的评价只是临时轨迹。门槛类的读（列表与详情对不上）在这个范围里把每个包都当作
     * 没有它来读，与之前评价被删时一样；显示和落库从不走这里。
     */
    static final ThreadLocal<Boolean> TEMPORARY_REVIEWS_ABSENT =
            ThreadLocal.withInitial(() -> Boolean.FALSE);
    static volatile Map<String, String> detailSelections;
    static final String LAST_RETENTION_PRUNE = "last_signed_prune_at";
    static final long RETENTION_PRUNE_INTERVAL_MS = 60L * 60L * 1000L;
    static final long PENDING_QUERY_RETRY_INTERVAL_MS = 30L * 60L * 1000L;
    static final long PENDING_QUERY_TTL_MS = 24L * 60L * 60L * 1000L;
    // 后台手动链每票 10 分钟一次，与 iOS/Pipi 各级 10 分钟冷却同值（用户定 2026-09-05）；
    // 前台进详情 / 详情下拉仍按 30 秒守门，不受这条冷却约束。首页列表下拉（owner 2026-11-10）保留 30 秒，
    // 并按所选 authority 的 successAt 遵守这 10 分钟；所选历史不完整的行只豁免 10 分钟（claimListPullManualTimelinePoll）。
    static final long MANUAL_TIMELINE_POLL_INTERVAL_MS = 10L * 60L * 1000L;
    // 6 hours is the automatic-row background failure rest, not the 10-minute success interval.
    static final long MANUAL_TIMELINE_FAILURE_COOLDOWN_MS = 6L * 60L * 60L * 1000L;
    static final long MANUAL_TIMELINE_FOREGROUND_INTERVAL_MS = 30L * 1000L;
    static final long MANUAL_TIMELINE_ACTIVE_LEASE_MS = 2L * 60L * 1000L;
    /**
     * 用户 2026-09-28「修：进程换了就不算」: this process's instance, made once per process start. Every manual-timeline
     * poll lease it takes starts its attempt token with it ({@code <instance>:<attempt>}), so a lease another process
     * took is recognised as released.
     */
    static final String MANUAL_TIMELINE_LEASE_PROCESS = UUID.randomUUID() + ":";
    static final int PENDING_QUERY_BATCH_SIZE = 20;

    ExpressRepository(Context context) {
        this(context, ExpressDatabase.shared(context.getApplicationContext()), PUBLICATION_WORKER);
    }

    /** Database fixtures can reconcile side effects inline; application instances use the process queue. */
    ExpressRepository(Context context, ExpressDatabase helper) {
        this(context, helper, Runnable::run);
    }

    ExpressRepository(Context context, ExpressDatabase helper, Executor publicationWorker) {
        loadDetailSelections(context);
        this.context = context.getApplicationContext();
        this.helper = helper;
        this.publicationWorker = publicationWorker;
        this.readSidePool = new ExpressReadSidePool(this.context, helper);
    }

    private boolean retentionAnchorsInitialized;
    volatile boolean sideReadReady;

    synchronized SQLiteDatabase database() {
        SQLiteDatabase db = helper.getWritableDatabase();
        if (!retentionAnchorsInitialized) {
            // Reentrant projections during anchoring use the same transaction. A failed scan
            // remains retryable, and no later mutation may advance an unanchored legacy row.
            retentionAnchorsInitialized = true;
            try {
                initializeOrderWaybillHistory(db);
                initializeSignedRetentionAnchors();
                migrateLegacyStatusAlignment(db);
                sideReadReady = true;
            } catch (RuntimeException failure) {
                retentionAnchorsInitialized = false;
                sideReadReady = false;
                throw failure;
            }
        } else if (!sideReadReady) {
            migrateLegacyStatusAlignment(db);
            sideReadReady = true;
        }
        return db;
    }

    public static ExpressRepository get(Context context) {
        Context app = context == null ? null : context.getApplicationContext();
        Context key = app == null ? context : app;
        ExpressRepository local = instance;
        if (local != null && (local.context == null
                || (local.context == key && (local.helper == null || !local.helper.isClosed())))) {
            return local;
        }
        synchronized (ExpressRepository.class) {
            local = instance;
            if (local != null && (local.context == null
                    || (local.context == key && (local.helper == null || !local.helper.isClosed())))) {
                return local;
            }
            if (local == null || (local.helper != null && local.helper.isClosed())) {
                ExpressRepository created = new ExpressRepository(key);
                if (key != null) {
                    BY_CONTEXT.put(key, created);
                }
                instance = created;
                return created;
            }
            if (key != null && BY_CONTEXT.containsKey(key)) {
                ExpressRepository stale = BY_CONTEXT.get(key);
                if (stale != null && (stale.helper == null || !stale.helper.isClosed())) {
                    return stale;
                }
                ExpressRepository recreated = new ExpressRepository(key);
                BY_CONTEXT.put(key, recreated);
                return recreated;
            }
            ExpressRepository created = new ExpressRepository(key);
            if (key != null) {
                BY_CONTEXT.put(key, created);
            }
            instance = created;
            return created;
        }
    }

    /** Coalesces a multi-provider sync into one widget refresh and one app broadcast. */
    public void runInChangeBatch(Runnable operation) {
        synchronized (this) {
            changeBatch.get().depth++;
        }
        try {
            operation.run();
        } finally {
            finishChangeBatch();
        }
    }

    public List<ExpressItem> listVisible(String bindingSource) {
        return this.listOperations.listVisible(bindingSource);
    }

    public List<ExpressItem> listVisibleForHome(String bindingSource) {
        return this.listOperations.listVisibleForHome(bindingSource);
    }

    public static final class CommitScope implements AutoCloseable {
        private final EncryptedExpressFields.CommitScope delegate;

        private CommitScope(EncryptedExpressFields.CommitScope delegate) {
            this.delegate = delegate;
        }

        @Override
        public void close() {
            delegate.close();
        }
    }

    /** Opens a thread-local Keystore decode/encode cache scope across a sync or detail snapshot. */
    public CommitScope openCommitScope() {
        return new CommitScope(EncryptedExpressFields.openCommitScope());
    }

    public HomeRows homeRows(String bindingSource) {
        return this.listOperations.homeRows(bindingSource);
    }

    boolean canUseSideRead() {
        return sideReadReady
                && !Thread.holdsLock(this)
                && !Boolean.TRUE.equals(TEMPORARY_REVIEWS_ABSENT.get());
    }

    static Map<String, String> detailSelectionsSnapshot() {
        Map<String, String> selections = detailSelections;
        return selections == null ? Collections.emptyMap() : new HashMap<>(selections);
    }

    int listVisibleComputationsForTest() {
        return readSidePool.listVisibleComputationsForTest();
    }

    int listProjectionsWithoutMonitorForTest() {
        return readSidePool.listProjectionsWithoutMonitorForTest();
    }

    int listProjectionFallbacksForTest() {
        return readSidePool.listProjectionFallbacksForTest();
    }

    public static final class HomeRows {
        public final List<ExpressItem> visible;
        public final List<ExpressItem> processing;

        HomeRows(List<ExpressItem> visible, List<ExpressItem> processing) {
            this.visible = visible;
            this.processing = processing;
        }
    }

    public synchronized List<ExpressItem> listVisibleAsStored(String bindingSource) {
        return this.listOperations.listVisibleAsStored(bindingSource);
    }

    /** One visible row as stored, as projected, and as the list shows it (after the headline alignment). */
    static final class VisibleRow {
        final ExpressItem raw;
        final ExpressItem projected;
        final ExpressItem shown;
        final VisibleProjectionSidecars sidecars;
        final AlignmentNode headline;
        final long displayedAtMillis;

        VisibleRow(ExpressItem raw, TimelineProjection projection, ExpressItem shown, VisibleProjectionSidecars sidecars) {
            this.raw = raw;
            this.projected = projection.item;
            this.shown = shown;
            this.sidecars = sidecars;
            this.headline = projection.headline;
            this.displayedAtMillis = ExpressRepositoryList.displayedAt(shown);
        }
    }

    List<VisibleRow> visibleRowViews(
            SQLiteDatabase db, String bindingSource, boolean align, boolean forHome) {
        return this.listOperations.visibleRowViews(db, bindingSource, align, forHome);
    }

    ExpressItem retentionView(SQLiteDatabase db, ExpressItem projected) {
        return this.listOperations.retentionView(db, projected);
    }

    static final java.time.format.DateTimeFormatter STATUS_TIME_FORMATTER =
            java.time.format.DateTimeFormatter.ofPattern("uuuu-MM-dd HH:mm:ss", Locale.ROOT)
                    .withZone(java.time.ZoneId.of("Asia/Shanghai"));

    /**
     * Status, headline and detail times more than this apart are out of step (用户 2026-10-02 弹窗判据填
     * 「五分钟」: more than five minutes, whichever side is newer).
     */
    public static final long STATUS_ALIGNMENT_MILLIS = 5L * 60_000L;

    /** The skip reason every per-row request stopped by {@link #signedFrozen(StatusAlignmentProbe)} is logged with. */
    public static final String SIGNED_FROZEN = "signed_frozen";

    ExpressItem alignHeadlineToStatus(SQLiteDatabase db, ExpressItem raw, ExpressItem presented,
            VisibleProjectionSidecars sidecars, AlignmentNode headline) {
        return this.listOperations.alignHeadlineToStatus(db, raw, presented, sidecars, headline);
    }

    private ExpressItem alignHeadlineToStatus(SQLiteDatabase db, ExpressItem raw, ExpressItem presented,
            VisibleProjectionSidecars sidecars, AlignmentNode headline, boolean canonicalVisibleRow, long now) {
        return this.listOperations.alignHeadlineToStatus(db, raw, presented, sidecars, headline, canonicalVisibleRow, now);
    }

    Map<String, ExpressQueryResult> alignmentPackages(SQLiteDatabase db, ExpressItem raw,
            VisibleProjectionSidecars sidecars) {
        return this.listOperations.alignmentPackages(db, raw, sidecars);
    }

    static final class AlignmentNode {
        final StatusSemantic semantic;
        final boolean coarse;
        final String time;
        final String detail;
        final String displayDetail;
        AlignmentNode(StatusSemantic semantic, boolean coarse) {
            this(semantic, coarse, null, null, null);
        }
        AlignmentNode(ExpressTimeline.Track node, boolean coarse, String displayDetail) {
            this(node.semantic, coarse, node.time, node.detail, displayDetail);
        }
        AlignmentNode(StatusSemantic semantic, boolean coarse, String time, String detail, String displayDetail) {
            this.semantic = semantic; this.coarse = coarse; this.time = time; this.detail = detail;
            this.displayDetail = displayDetail;
        }
    }

    /** Request-local provenance follows the branch that actually supplies the displayed headline. */
    static final class TimelineProjection {
        final ExpressItem item;
        final AlignmentNode headline;

        TimelineProjection(ExpressItem item, AlignmentNode headline) {
            this.item = item != null && item.latestDetail.equals(headline.detail)
                    && item.latestTime.equals(headline.time) ? item.withHeadlineDisplay(headline.displayDetail) : item;
            this.headline = headline;
        }

        TimelineProjection withItem(ExpressItem item) {
            return new TimelineProjection(item, headline);
        }

        TimelineProjection withHeadline(ExpressTimeline.Track node) {
            return node == null ? this : new TimelineProjection(item.withHeadline(node.detail, node.time),
                    new AlignmentNode(node, false, node.displayDetail));
        }
    }

    List<ExpressQueryResult> statusDonors(SQLiteDatabase db, ExpressItem raw,
            ExpressItem presented, VisibleProjectionSidecars sidecars) {
        return this.listOperations.statusDonors(db, raw, presented, sidecars);
    }

    /** One visible row's three times (用户 2026-10-02「加一个限制 头条跟状态有一个更新时 另外（包含本地详情页）…」). */
    public static final class StatusAlignmentProbe {
        /** The row as the list projects it before {@link #alignHeadlineToStatus}. */
        public final ExpressItem row;
        /** S: the presented structured status time. */
        public final long statusAt;
        /** H: the list headline time, before the headline alignment; 0 when absent. */
        public final long headlineAt;
        /** D: the newest valid timed node of the package the native detail page selects; 0 for none. */
        public final long detailAt;
        /**
         * Whether D comes from a web page capture ({@link TimelineSlot#isWebCapture}: the Kuaidi100 / J&T page, the
         * Cainiao page, the JD union page), which Lite's forced refresh — run without an Activity — can never bring
         * forward.
         */
        public final boolean detailFromWebCapture;
        public final StatusSemantic headlineSemantic;
        public final StatusSemantic detailSemantic;
        public final boolean headlineCoarse;
        public final boolean detailCoarse;
        public final boolean statusTimeFallback;
        /**
         * Owner 2026-12-08 (4039, R1, option `四端一起改`): the structured status changed while its status time stayed where
         * it was ({@link #LEDGER_STATUS_CLOCK_UNCHANGED}), and no node newer than that change's baseline B has arrived.
         * The status time then counts as unknown for alignment: the row is out of step. 4039 review (2026-12-08): its
         * alignment set reads S as 0 keyed by the status, and it does not lift the signed freeze: only the alignment
         * check passes it, while that set has attempts left. {@link #statusAt} keeps the time the row shows; nothing is
         * fabricated.
         */
        public final boolean statusClockUnknown;

        StatusAlignmentProbe(ExpressItem row, long statusAt, long headlineAt, long detailAt,
                boolean detailFromWebCapture, StatusSemantic headlineSemantic, StatusSemantic detailSemantic,
                boolean headlineCoarse, boolean detailCoarse, boolean statusTimeFallback) {
            this(row, statusAt, headlineAt, detailAt, detailFromWebCapture, headlineSemantic, detailSemantic,
                    headlineCoarse, detailCoarse, statusTimeFallback, false);
        }

        StatusAlignmentProbe(ExpressItem row, long statusAt, long headlineAt, long detailAt,
                boolean detailFromWebCapture, StatusSemantic headlineSemantic, StatusSemantic detailSemantic,
                boolean headlineCoarse, boolean detailCoarse, boolean statusTimeFallback,
                boolean statusClockUnknown) {
            this.row = row;
            this.statusAt = statusAt;
            this.headlineAt = headlineAt;
            this.detailAt = detailAt;
            this.detailFromWebCapture = detailFromWebCapture;
            this.headlineSemantic = headlineSemantic;
            this.detailSemantic = detailSemantic;
            this.headlineCoarse = headlineCoarse;
            this.detailCoarse = detailCoarse;
            this.statusTimeFallback = statusTimeFallback;
            this.statusClockUnknown = statusClockUnknown;
        }

        /**
         * 优化 7（用户 2026-10-03「这类行不算详情落后」）：D as the status alignment compares it — 0 (not compared, so only S
         * and H are) when it comes from a web page capture the forced refresh cannot refresh. The signed triple freeze
         * still reads {@link #detailAt} itself: D must have reached the signing whatever package it comes from.
         */
        public long comparedDetailAt() {
            return detailFromWebCapture ? 0L : detailAt;
        }
    }

    public synchronized List<StatusAlignmentProbe> statusAlignmentProbes(String bindingSource) {
        return this.historyOperations.statusAlignmentProbes(bindingSource);
    }

    StatusAlignmentProbe buildSingleRowAlignmentProbe(
            SQLiteDatabase db,
            ExpressItem row,
            AlignmentNode headline,
            List<ExpressQueryResult> donors) {
        return this.historyOperations.buildSingleRowAlignmentProbe(db, row, headline, donors);
    }

    /** A node of one of a row's stored timelines, with the text a notification shows for it and its timeline. */
    static final class StoredNode {
        final ExpressTimeline.Track node;
        final String display;
        final String timeline;

        StoredNode(ExpressTimeline.Track node, String display, String timeline) {
            this.node = node;
            this.display = display;
            this.timeline = timeline;
        }
    }

    Map<String, ExpressQueryResult> ownedStoredTimelines(SQLiteDatabase db, ExpressItem raw) {
        return this.historyOperations.ownedStoredTimelines(db, raw);
    }

    Map<String, ExpressQueryResult> storedTimelinesBefore(SQLiteDatabase db, ExpressItem raw, boolean rowWritten) {
        return this.historyOperations.storedTimelinesBefore(db, raw, rowWritten);
    }

    StoredNode signedStoredNode(SQLiteDatabase db, ExpressItem raw) {
        return this.historyOperations.signedStoredNode(db, raw);
    }

    StoredNode newerThanHeadline(SQLiteDatabase db, ExpressItem raw, long baselineAt, String baselineDetail) {
        return this.historyOperations.newerThanHeadline(db, raw, baselineAt, baselineDetail);
    }

    /**
     * 4039 review (2026-12-08), BASE: a change's baseline B, the text of the node that defines it and that node's
     * timeline.
     */
    static final class ChangeBaseline {
        final long at;
        final String detail;
        final String timeline;

        ChangeBaseline(long at, String detail, String timeline) {
            this.at = at;
            this.detail = detail;
            this.timeline = timeline;
        }
    }

    ExpressItem persistedBeforeHold(SQLiteDatabase db, ExpressItem raw) {
        return this.notificationsOperations.persistedBeforeHold(db, raw);
    }

    void stageStatusClockOnly(SQLiteDatabase db, ExpressItem persistedBefore, long rowId,
            Map<String, ExpressQueryResult> storedBefore) {
        this.notificationsOperations.stageStatusClockOnly(db, persistedBefore, rowId, storedBefore);
    }

    private static void stageStatusClockChange(SQLiteDatabase db, ExpressItem previous, ExpressItem shown,
            Supplier<ChangeBaseline> baseline) {
        ExpressRepositoryNotifications.stageStatusClockChange(db, previous, shown, baseline);
    }

    private static void stageStatusClockChange(SQLiteDatabase db, ExpressItem previous, ExpressItem shown) {
        ExpressRepositoryNotifications.stageStatusClockChange(db, previous, shown);
    }

    public static boolean signedTripleReached(StatusSemantic semantic, long statusAt, long headlineAt,
            long detailAt, long now) {
        return ExpressRepositoryHistory.signedTripleReached(semantic, statusAt, headlineAt, detailAt, now);
    }

    public synchronized boolean signedFrozen(StatusAlignmentProbe probe) {
        return this.historyOperations.signedFrozen(probe);
    }

    synchronized boolean signedFrozen(StatusAlignmentProbe probe, long now) {
        return this.historyOperations.signedFrozen(probe, now);
    }

    public synchronized Set<Long> signedFrozenRows(String bindingSource) {
        return this.historyOperations.signedFrozenRows(bindingSource);
    }

    public synchronized boolean signedFrozen(ExpressItem owner) {
        return this.historyOperations.signedFrozen(owner);
    }

    public synchronized StatusAlignmentProbe statusAlignmentProbe(ExpressItem owner) {
        return this.historyOperations.statusAlignmentProbe(owner);
    }

    StatusAlignmentProbe statusAlignmentProbeReadOnly(SQLiteDatabase db, ExpressItem owner) {
        return this.historyOperations.statusAlignmentProbeReadOnly(db, owner);
    }

    StatusAlignmentProbe statusAlignmentProbeReadOnly(SQLiteDatabase db, ExpressItem owner,
            String bindingSource) {
        return this.historyOperations.statusAlignmentProbeReadOnly(db, owner, bindingSource);
    }

    /**
     * 用户 2026-10-03「打开详情时仍自动查一次 v5」：the row's ledger key for the detail entry's one v5 query of a JD interface 5 row
     * whose native detail comes from a web capture lagging its structured status; the value is that set of times.
     */
    public static final String LEDGER_DETAIL_WEB_LAG_QUERY = "detail_web_lag_query";

    /**
     * 优化 1（用户 2026-10-03「这轮就统一」）：签收后台账里「签收后京粉页那一次」的键。值是用掉它时这一行的完成时间 T，按 T
     * 分代：T 变了（重新签收）就是新的一代，这一次又可以用。
     */
    public static final String LEDGER_SIGNED_UNION_PAGE = "signed_union_page";
    /**
     * 优化 1、3（用户 2026-10-03「这轮就统一」「四端都持久化、不因暂时消失删除」）：同一份台账里头条与状态对齐「同组时间只刷
     * 一次」的键，值是那一组时间。
     */
    public static final String LEDGER_STATUS_ALIGNMENT = "status_alignment";
    /**
     * Owner 2026-12-08 (4039, R1): the row's last status change kept its status time. JSON: the new status, its time,
     * and the change's baseline B (BASE, 4039 review (2026-12-08)) with the text and timeline of the node that defines
     * it ({@link #changeBaseline}, {@link #statusClockUnchanged}).
     */
    public static final String LEDGER_STATUS_CLOCK_UNCHANGED = "status_clock_unchanged";
    /**
     * Owner 2026-12-08 (4039, R2 hold, `所有来源的签收卡都先挂起，等轨迹里出现比签收前头条更新的节点再发`): the pending signing notification of the
     * row. JSON, as the 4039 review (2026-12-08) specified it: the hold's own id, its outbox token, the baseline B of
     * the signing with the text and timeline of the node that defines it, the baseline B0 of R2 a′
     * ({@code headlineAt0}, {@code headlineDetail0}: the displayed headline and status time before the signing, without
     * stored nodes; absent on a hold stored before a′), the forced alignment refreshes started after the hold that
     * actually dispatched and finished ({@code refreshes}), the spaced due rounds that dispatched nothing
     * ({@code unsent}, {@code unsentAt}), and, once decided, the released card's headline ({@code release}) until it is
     * posted.
     */
    public static final String LEDGER_SIGNING_NOTIFICATION = "signing_notification";
    /**
     * 4039 review (2026-12-08), identity change: the status time of the signing the row's own signing card was posted
     * for (written once the post succeeded). A card moved to this row by an identity change is retired when the row
     * already posted for its current status ({@link #releaseSigningHoldOnIdentityChange}).
     */
    public static final String LEDGER_SIGNING_POSTED = "signing_posted";
    /** Retained last aligned (status + headline) snapshot for Cainiao interface 5 rows across list/detail gaps. */
    public static final String LEDGER_CAINIAO_ALIGNED_BASELINE = "cainiao_aligned_baseline";
    /** Persisted first-time lagging headline decision ("lagging_accepted" or "suppressed") for Cainiao interface 5 rows. */
    public static final String LEDGER_CAINIAO_FIRST_HEADLINE_FLAG = "cainiao_first_headline_flag";
    /** Per-waybill account_detail cooldown and forced-tuple schedule for Cainiao interface 5 supplement. */
    public static final String LEDGER_CAINIAO_SUPPLEMENT = "cainiao_supplement";
    /** Persisted feed structured-status provenance ("1" or "0") for server_express rows without WorkerStatusProjection. */
    public static final String LEDGER_FEED_STATUS_STRUCTURED = "feed_status_structured";
    /** The preferences file the status alignment kept its sets in before the ledger; migrated once, then cleared. */
    public static final String LEGACY_STATUS_ALIGNMENT_PREFS = "express_status_alignment";
    private boolean legacyStatusAlignmentMigrated;

    /** The row's ledger value under {@code entry}; "" when there is none. */
    public synchronized String ledgerValue(long rowId, String entry) {
        SQLiteDatabase db = database();
        migrateLegacyStatusAlignment(db);
        return ledgerValueReadOnly(db, rowId, entry);
    }

    static String ledgerValueReadOnly(SQLiteDatabase db, long rowId, String entry) {
        try (Cursor cursor = db.query(ExpressDatabase.ROW_LEDGER_TABLE, new String[]{"value"},
                "owner_row_id=? AND entry=?", new String[]{Long.toString(rowId), clean(entry)},
                null, null, null)) {
            return cursor.moveToFirst() ? clean(cursor.getString(0)) : "";
        }
    }

    /** The value at the cursor as text; null when it cannot be read as text (a BLOB), so a claim replaces it. */
    private static String ledgerText(Cursor cursor) {
        try {
            return clean(cursor.getString(0));
        } catch (RuntimeException unreadable) {
            return null;
        }
    }

    /**
     * Records {@code value} under {@code entry} for the row; false when exactly this value is already recorded (it was
     * claimed before) or the row no longer exists. The entry is replaced when the value differs, and goes only with
     * the row's own real deletion ({@link #deleteWaybillRows}), never because the row is out of view for a while.
     */
    public synchronized boolean claimLedger(long rowId, String entry, String value) {
        String key = clean(entry);
        String recorded = clean(value);
        if (rowId <= 0L || key.isEmpty() || recorded.isEmpty()) return false;
        SQLiteDatabase db = database();
        migrateLegacyStatusAlignment(db);
        db.beginTransaction();
        try {
            if (!rowExists(db, rowId)) return false;
            try (Cursor cursor = db.query(ExpressDatabase.ROW_LEDGER_TABLE, new String[]{"value"},
                    "owner_row_id=? AND entry=?", new String[]{Long.toString(rowId), key},
                    null, null, null)) {
                if (cursor.moveToFirst() && recorded.equals(ledgerText(cursor))) return false;
            }
            putLedger(db, rowId, key, recorded);
            db.setTransactionSuccessful();
            return true;
        } finally {
            db.endTransaction();
        }
    }

    public static String alignmentTimes(StatusAlignmentProbe probe) {
        return ExpressRepositoryHistory.alignmentTimes(probe);
    }

    public static String plainAlignmentTimes(StatusAlignmentProbe probe) {
        return ExpressRepositoryHistory.plainAlignmentTimes(probe);
    }

    public synchronized boolean beginStatusAlignment(ExpressItem row, String times, long now) {
        return this.historyOperations.beginStatusAlignment(row, times, now);
    }

    public synchronized boolean statusAlignmentDue(ExpressItem row, String times, long now) {
        return this.historyOperations.statusAlignmentDue(row, times, now);
    }

    public synchronized boolean statusAlignmentSpent(ExpressItem row, String times) {
        return this.historyOperations.statusAlignmentSpent(row, times);
    }

    public synchronized boolean alignmentAttemptFinished(long rowId, String times) {
        return this.historyOperations.alignmentAttemptFinished(rowId, times);
    }

    public synchronized Map<String, Long> statusAlignmentEvidence(ExpressItem row) {
        return this.historyOperations.statusAlignmentEvidence(row);
    }

    public synchronized void finishStatusAlignment(ExpressItem row, String times, Map<String, Long> before) {
        this.historyOperations.finishStatusAlignment(row, times, before);
    }

    public synchronized void finishStatusAlignment(ExpressItem row, String times, Map<String, Long> before,
            boolean dispatched) {
        this.historyOperations.finishStatusAlignment(row, times, before, dispatched);
    }

    public synchronized void recordWebLagEntryQuery(ExpressItem owner, String times) {
        this.historyOperations.recordWebLagEntryQuery(owner, times);
    }

    public synchronized boolean signedUnionPageUsed(ExpressItem owner) {
        return this.historyOperations.signedUnionPageUsed(owner);
    }

    public synchronized void recordSignedUnionPage(ExpressItem owner) {
        this.historyOperations.recordSignedUnionPage(owner);
    }

    /**
     * 优化 5 续（用户 2026-10-03「第一次识别时记下锚点，之后不变」）：the row's ledger key for the reuse anchor its paid classify
     * requests carry ({@code parcelAnchorAtMs}).
     */
    public static final String LEDGER_PARCEL_ANCHOR = "parcel_anchor";

    /**
     * 优化 5 续（用户 2026-10-03「第一次识别时记下锚点，之后不变」）：the anchor this row's carrier recognition sends — the one
     * recorded at its first recognition, unchanged afterwards however its nodes move; the first time it is the row's own
     * reuse anchor ({@link WaybillReusePolicy#parcelAnchorAt}), recorded now. It goes with the row's real deletion, so a
     * reused number's new parcel (a new row) starts afresh. 0 (nothing sent) when the row has no valid time yet; a row not
     * stored yet gets its anchor without a record.
     */
    public synchronized long parcelAnchor(ExpressItem row) {
        long now = System.currentTimeMillis();
        if (row == null || row.rowId <= 0L) return WaybillReusePolicy.parcelAnchorAt(row, now);
        long recorded = parseLedgerTime(ledgerValue(row.rowId, LEDGER_PARCEL_ANCHOR));
        if (recorded > 0L) return recorded;
        long anchor = WaybillReusePolicy.parcelAnchorAt(row, now);
        rememberParcelAnchor(row.rowId, anchor);
        return anchor;
    }

    /** Records {@code anchorAtMs} as the row's anchor unless it has one already (a new row's first recognition). */
    public synchronized void rememberParcelAnchor(long rowId, long anchorAtMs) {
        if (rowId <= 0L || anchorAtMs <= 0L
                || parseLedgerTime(ledgerValue(rowId, LEDGER_PARCEL_ANCHOR)) > 0L) return;
        claimLedger(rowId, LEDGER_PARCEL_ANCHOR, Long.toString(anchorAtMs));
    }

    private static long parseLedgerTime(String value) {
        try {
            return value == null || value.isEmpty() ? 0L : Math.max(0L, Long.parseLong(value));
        } catch (NumberFormatException malformed) {
            return 0L;
        }
    }

    static long signedLedgerGeneration(ExpressItem owner) {
        return owner == null || owner.rowId <= 0L || owner.semantic != StatusSemantic.COMPLETED
                ? 0L : Math.max(0L, owner.statusEventTime);
    }

    static void putLedger(SQLiteDatabase db, long rowId, String entry, String value) {
        ContentValues values = new ContentValues();
        values.put("owner_row_id", rowId);
        values.put("entry", entry);
        values.put("value", value);
        values.put("updated_at", System.currentTimeMillis());
        if (db.insertWithOnConflict(ExpressDatabase.ROW_LEDGER_TABLE, null, values,
                SQLiteDatabase.CONFLICT_REPLACE) < 0L) {
            throw new IllegalStateException("Ledger persistence failed");
        }
    }

    static boolean rowExists(SQLiteDatabase db, long rowId) {
        try (Cursor cursor = db.query(ExpressDatabase.EXPRESS_TABLE, new String[]{"_id"}, "_id=?",
                new String[]{Long.toString(rowId)}, null, null, null, "1")) {
            return cursor.moveToFirst();
        }
    }

    /** The ledger of the rows of {@code normalized} (and of {@code rowId}) goes with their real deletion. */
    static void deleteRowLedger(SQLiteDatabase db, String normalized, long rowId) {
        if (normalized == null || normalized.isEmpty()) {
            db.delete(ExpressDatabase.ROW_LEDGER_TABLE, "owner_row_id=?", new String[]{Long.toString(rowId)});
            return;
        }
        db.delete(ExpressDatabase.ROW_LEDGER_TABLE, "owner_row_id=? OR owner_row_id IN (SELECT _id FROM "
                        + ExpressDatabase.EXPRESS_TABLE + " WHERE normalizedMailNo=?)",
                new String[]{Long.toString(rowId), normalized});
    }

    /**
     * 优化 3：对齐记录原先存在 {@link #LEGACY_STATUS_ALIGNMENT_PREFS} 里（{@code row:<id>} 一组时间、{@code frozen:row:<id>}
     * 签收冻结跳过的日志记号）。一次性把仍存在的行的那一组时间搬进台账（台账里已有的不覆盖），冻结跳过的记号不再需要（已冻结的行
     * 不进对齐检查）；搬完清空旧文件。
     */
    void migrateLegacyStatusAlignment(SQLiteDatabase db) {
        if (legacyStatusAlignmentMigrated) return;
        SharedPreferences legacy = context.getSharedPreferences(LEGACY_STATUS_ALIGNMENT_PREFS, 0);
        Map<String, ?> records = legacy.getAll();
        if (!records.isEmpty()) {
            db.beginTransaction();
            try {
                for (Map.Entry<String, ?> record : records.entrySet()) {
                    String key = record.getKey();
                    if (key == null || !key.startsWith("row:") || !(record.getValue() instanceof String)) continue;
                    long rowId;
                    try {
                        rowId = Long.parseLong(key.substring("row:".length()));
                    } catch (NumberFormatException malformed) {
                        continue;
                    }
                    String times = clean((String) record.getValue());
                    if (rowId <= 0L || times.isEmpty() || !rowExists(db, rowId)) continue;
                    try (Cursor cursor = db.query(ExpressDatabase.ROW_LEDGER_TABLE, new String[]{"value"},
                            "owner_row_id=? AND entry=?",
                            new String[]{Long.toString(rowId), LEDGER_STATUS_ALIGNMENT}, null, null, null)) {
                        if (cursor.moveToFirst()) continue;
                    }
                    putLedger(db, rowId, LEDGER_STATUS_ALIGNMENT, times);
                }
                db.setTransactionSuccessful();
            } finally {
                db.endTransaction();
            }
            legacy.edit().clear().apply();
        }
        legacyStatusAlignmentMigrated = true;
    }

    /** Runs one-time data normalization away from activity and widget main threads. */
    public void runPendingMigrations() {
        boolean changed = false;
        synchronized (maintenanceLock) {
            SharedPreferences preferences =
                    context.getSharedPreferences(MIGRATION_PREFS, 0);
            if (!preferences.getBoolean(CANONICAL_MIGRATION, false)) {
                migrateCanonicalRows();
                preferences.edit().putBoolean(CANONICAL_MIGRATION, true).apply();
                changed = true;
            }
            if (!preferences.getBoolean(HIDDEN_ROW_CLEANUP, false)) {
                cleanLegacyHiddenRows();
                preferences.edit().putBoolean(HIDDEN_ROW_CLEANUP, true).apply();
                changed = true;
            }
            if (!preferences.getBoolean(ROUTE_CREDENTIAL_MIGRATION, false)) {
                if (migrateRouteCredentials()) {
                    preferences.edit().putBoolean(
                            ROUTE_CREDENTIAL_MIGRATION, true).apply();
                }
                changed = true;
            }
            if (!preferences.getBoolean(ICON_MIGRATION, false)) {
                normalizeLocalIcons();
                changed = true;
            }
            if (!preferences.getBoolean(ACCOUNT_SIDECAR_PURGE, false)) {
                purgeAccountSidecars();
                preferences.edit().putBoolean(ACCOUNT_SIDECAR_PURGE, true).apply();
                changed = true;
            }
            if (APPLY_PROJECTED_ORDER_OWNERSHIP_REPAIR) {
                if (!preferences.getBoolean(PROJECTED_ORDER_OWNERSHIP_REPAIR, false)) {
                    // Rows still waiting for their record's own package are retried next time.
                    OwnershipRepairResult repair = repairProjectedOrderOwnership(true);
                    if (repair.pending == 0) {
                        preferences.edit().putBoolean(
                                PROJECTED_ORDER_OWNERSHIP_REPAIR, true).apply();
                    }
                    changed |= repair.applied > 0;
                }
            } else if (BuildConfig.VERSION_NAME.contains("-beta")
                    && !ownershipRepairDryRunLogged) {
                // Decision 8 is a dry run in this build: beta logs what it would repair, once per
                // process; nothing is written. Formal builds do nothing.
                ownershipRepairDryRunLogged = true;
                try {
                    repairProjectedOrderOwnership(false);
                } catch (RuntimeException failure) {
                    ExpressLog.write("ownership.repair.dry_run.failed", ExpressLog.errorDetails(failure));
                }
            }
        }
        if (changed) emitInvalidation();
    }

    /**
     * Ownership decision 8 (user, 2026-09-25): the one-time repair of rows older builds rewrote
     * with a projected order. OFF: this build only runs the beta dry run, which logs one line per
     * row it would repair (row id, hashed numbers, shape, action) and changes nothing. Turning the
     * repair on after the user has reviewed that log is this one line.
     */
    static final boolean APPLY_PROJECTED_ORDER_OWNERSHIP_REPAIR = false;
    private static final String PROJECTED_ORDER_OWNERSHIP_REPAIR =
            "projected_order_ownership_repair_v1";
    private volatile boolean ownershipRepairDryRunLogged;

    static final class OwnershipRepairResult {
        final int found;
        final int applied;
        /** Rows waiting for their record's next package; ambiguous rows are reported only. */
        final int pending;

        OwnershipRepairResult(int found, int applied, int pending) {
            this.found = found;
            this.applied = applied;
            this.pending = pending;
        }
    }

    /** One damaged owner row and what the repair does with it. */
    static final class OwnershipRepairPlan {
        static final String SHAPE_WAYBILL_ROW = "waybill_row_overwritten";
        static final String SHAPE_EARLIER_ROW = "manual_or_order_row_overwritten";
        static final String SHAPE_TWO_ORDERS = "first_order_row_overwritten";
        static final String RESTORE_WAYBILL = "restore_waybill_from_package";
        static final String WAIT_WAYBILL = "wait_for_waybill_package";
        static final String MOVE_OWNER = "move_owner_to_order_row";
        static final String RESTORE_ORDER = "restore_order_from_package";
        static final String WAIT_ORDER = "wait_for_order_package";
        static final String REPORT_ONLY = "report_only_ambiguous";

        final AutomaticOwnershipState ownership;
        final ExpressItem row;
        final String shape;
        final String action;
        final long projectedAt;
        /** The package that rebuilds the row, for the two restore actions. */
        final AutomaticObservation restore;
        /** The order's own row that takes ownership, for the move action. */
        final ExpressItem orderRow;

        OwnershipRepairPlan(AutomaticOwnershipState ownership, ExpressItem row, String shape,
                String action, long projectedAt, AutomaticObservation restore,
                ExpressItem orderRow) {
            this.ownership = ownership;
            this.row = row;
            this.shape = shape;
            this.action = action;
            this.projectedAt = projectedAt;
            this.restore = restore;
            this.orderRow = orderRow;
        }

        boolean repairs() {
            return RESTORE_WAYBILL.equals(action) || MOVE_OWNER.equals(action)
                    || RESTORE_ORDER.equals(action);
        }

        boolean waits() {
            return WAIT_WAYBILL.equals(action) || WAIT_ORDER.equals(action);
        }
    }

    OwnershipRepairResult repairProjectedOrderOwnership(boolean apply) {
        return this.ownershipOperations.repairProjectedOrderOwnership(apply);
    }

    static synchronized void loadDetailSelections(Context context) {
        ExpressRepositoryDetails.loadDetailSelections(context);
    }

    static String preferredDetailProvider(ExpressItem item) {
        return ExpressRepositoryDetails.preferredDetailProvider(item);
    }

    public void rememberDetailSelection(ExpressItem item, String provider) {
        this.detailsOperations.rememberDetailSelection(item, provider);
    }

    private void purgeAccountSidecars() {
        this.retentionOperations.purgeAccountSidecars();
    }

    public void pruneExpiredShipmentsIfDue() {
        this.retentionOperations.pruneExpiredShipmentsIfDue();
    }

    static boolean isRetentionPruneDue(long previous, long now) {
        return ExpressRepositoryRetention.isRetentionPruneDue(previous, now);
    }

    private ArrayList<ExpressItem> pruneExpiredShipments(long now) {
        return this.retentionOperations.pruneExpiredShipments(now);
    }

    public synchronized ExpressItem find(long rowId) {
        return this.listOperations.find(rowId);
    }

    ExpressItem findRaw(long rowId) {
        return this.listOperations.findRaw(rowId);
    }

    ExpressItem findRaw(SQLiteDatabase db, long rowId) {
        return this.listOperations.findRaw(db, rowId);
    }

    ExpressItem findRaw(SQLiteDatabase db, long rowId, boolean omitAuditRoutes) {
        return this.listOperations.findRaw(db, rowId, omitAuditRoutes);
    }

    ExpressItem findManualOwner(long rowId) {
        return this.ownershipOperations.findManualOwner(rowId);
    }

    ExpressItem findManualOwner(SQLiteDatabase db, long rowId) {
        return this.ownershipOperations.findManualOwner(db, rowId);
    }

    public synchronized ExpressItem findByWaybill(String waybill, String bindingSource) {
        return this.ownershipOperations.findByWaybill(waybill, bindingSource);
    }

    public synchronized ExpressItem findVisibleByWaybill(String waybill, String bindingSource) {
        return this.ownershipOperations.findVisibleByWaybill(waybill, bindingSource);
    }

    static final Pattern JD_SHORT_ORDER_ID = Pattern.compile("3[0-9]{11}");

    boolean hiddenCompletedOrderPlaceholder(SQLiteDatabase db, ExpressItem item) {
        return this.ownershipOperations.hiddenCompletedOrderPlaceholder(db, item);
    }

    boolean hiddenCompletedOrderPlaceholder(SQLiteDatabase db, ExpressItem item, ExpressItem preloadedRaw) {
        return this.ownershipOperations.hiddenCompletedOrderPlaceholder(db, item, preloadedRaw);
    }

    static final String LEDGER_ORDER_HAD_WAYBILL = "order_had_waybill";

    void rememberOrderWaybill(SQLiteDatabase db, ExpressItem row) {
        this.ownershipOperations.rememberOrderWaybill(db, row);
    }

    private void initializeOrderWaybillHistory(SQLiteDatabase db) {
        this.ownershipOperations.initializeOrderWaybillHistory(db);
    }

    boolean hiddenNoItemOrder(SQLiteDatabase db, ExpressItem item) {
        return this.ownershipOperations.hiddenNoItemOrder(db, item);
    }

    boolean hiddenNoItemOrder(
            SQLiteDatabase db,
            ExpressItem item,
            ExpressItem preloadedRaw,
            VisibleProjectionSidecars sidecars,
            JingDongEmptyOrderPages emptyPages) {
        return this.ownershipOperations.hiddenNoItemOrder(db, item, preloadedRaw, sidecars, emptyPages);
    }

    ExpressItem findRawByWaybill(String waybill, String bindingSource) {
        return this.ownershipOperations.findRawByWaybill(waybill, bindingSource);
    }

    ExpressItem findRawByWaybill(
            SQLiteDatabase db, String waybill, String bindingSource) {
        return this.ownershipOperations.findRawByWaybill(db, waybill, bindingSource);
    }

    /** Keeps an unbound account association scoped to its source until that phone is rebound. */
    public synchronized boolean hasUnboundPhoneAssociation(
            String waybill, String bindingSource) {
        String normalized = ExpressSourcePolicy.normalizeWaybill(waybill);
        if (normalized.isEmpty()) return false;
        return hasUnboundPhoneAssociation(
                database(), normalized, bindingSource);
    }

    public static boolean shouldSuppressAutomaticImport(
            boolean hasUnboundAssociation, String matchedBoundPhone) {
        return hasUnboundAssociation && clean(matchedBoundPhone).isEmpty();
    }

    /** Reuses an existing source-scoped association before account sync considers a fallback. */
    public synchronized String associatedPhone(String waybill, String bindingSource) {
        String normalized = ExpressSourcePolicy.normalizeWaybill(waybill);
        if (normalized.isEmpty()) return "";
        String selectedSource = clean(bindingSource).toLowerCase(Locale.ROOT);
        try (Cursor cursor = database().query(
                ExpressDatabase.EXPRESS_TABLE,
                new String[]{"subPhone", "fromCp", "stateOwner"},
                "normalizedMailNo=? OR mailNo=?",
                new String[]{normalized, clean(waybill)}, null, null,
                "isDeleted ASC, updatedAt DESC, _id DESC")) {
            while (cursor.moveToNext()) {
                String owner = clean(cursor.getString(2));
                if (owner.isEmpty()) owner = clean(cursor.getString(1));
                if (!selectedSource.isEmpty()
                        && !ExpressSourcePolicy.belongsToBindingSource(
                        owner, selectedSource)) continue;
                return clean(cursor.getString(0));
            }
        }
        return "";
    }

    public synchronized ExpressQueryResult kuaidi100Timeline(String waybill) {
        return this.timelineOperations.kuaidi100Timeline(waybill);
    }

    public synchronized ExpressQueryResult v4Timeline(String waybill) {
        return this.timelineOperations.v4Timeline(waybill);
    }

    static ExpressQueryResult preferredLocalTimeline(
            ExpressQueryResult publicTimeline, ExpressQueryResult kuaidi100Timeline) {
        return ExpressRepositoryTimeline.preferredLocalTimeline(publicTimeline, kuaidi100Timeline);
    }

    public synchronized ExpressQueryResult accountTimeline(
            String waybill, String bindingSource) {
        return this.timelineOperations.accountTimeline(waybill, bindingSource);
    }

    public synchronized ExpressQueryResult accountTimeline(
            ExpressItem owner, String waybill, String bindingSource) {
        return this.timelineOperations.accountTimeline(owner, waybill, bindingSource);
    }

    public synchronized boolean accountDetailComplete(ExpressItem item) {
        return this.timelineOperations.accountDetailComplete(item);
    }

    public synchronized boolean hasAccountTimeline(ExpressItem owner, String waybill, String bindingSource) {
        return this.timelineOperations.hasAccountTimeline(owner, waybill, bindingSource);
    }

    ExpressQueryResult timeline(String table, String waybill, String provider) {
        return this.timelineOperations.timeline(table, waybill, provider);
    }

    static ExpressQueryResult timeline(
            SQLiteDatabase db, String table, String waybill, String provider) {
        return ExpressRepositoryTimeline.timeline(db, table, waybill, provider);
    }

    static ExpressQueryResult timeline(Cursor cursor, String provider) {
        return ExpressRepositoryTimeline.timeline(cursor, provider);
    }

    public ExpressQueryResult saveKuaidi100Timeline(ExpressQueryResult result) {
        return this.timelineOperations.saveKuaidi100Timeline(result);
    }

    public synchronized ExpressQueryResult saveV4Timeline(ExpressQueryResult result) {
        return this.timelineOperations.saveV4Timeline(result);
    }

    public ExpressQueryResult saveAccountTimeline(
            ExpressQueryResult result, String bindingSource) {
        return this.timelineOperations.saveAccountTimeline(result, bindingSource);
    }

    public ExpressQueryResult saveProjectedOrderTimeline(
            ExpressQueryResult result, String bindingSource) {
        return this.timelineOperations.saveProjectedOrderTimeline(result, bindingSource);
    }

    ExpressQueryResult saveTimeline(String table, ExpressQueryResult result, OwnerAttribution owner) {
        return this.timelineOperations.saveTimeline(table, result, owner);
    }

    ArrayList<ExpressItem> projectedOrderOwnersForTimeline(String waybill) {
        return this.timelineOperations.projectedOrderOwnersForTimeline(waybill);
    }

    public synchronized List<String> attachedOrderFeeds(ExpressItem owner) {
        return this.timelineOperations.attachedOrderFeeds(owner);
    }

    public synchronized ManualTimelineAuthorityPolicy.Candidate manualTimelineAuthority(
            ExpressItem owner) {
        return this.timelineOperations.manualTimelineAuthority(owner);
    }

    public synchronized ManualTimelinePollClaim claimManualTimelinePoll(
            ExpressItem owner, long now) {
        return this.detailRefreshOperations.claimManualTimelinePoll(owner, now);
    }

    public synchronized ManualTimelinePollClaim claimForegroundManualTimelinePoll(
            ExpressItem owner, long now, boolean force) {
        return this.detailRefreshOperations.claimForegroundManualTimelinePoll(owner, now, force);
    }

    public synchronized ManualTimelinePollClaim claimListPullManualTimelinePoll(
            ExpressItem owner, long now) {
        return this.detailRefreshOperations.claimListPullManualTimelinePoll(owner, now);
    }

    static boolean manualTimelineListPullIncomplete(ExpressItem listed) {
        return ExpressRepositoryDetailRefresh.manualTimelineListPullIncomplete(listed);
    }

    static boolean manualTimelineListPullCoolingDown(
            ManualTimelineAuthorityPolicy.Candidate authority, long now) {
        return ExpressRepositoryDetailRefresh.manualTimelineListPullCoolingDown(authority, now);
    }

    public synchronized ManualTimelinePollClaim claimStatusAlignmentManualTimelinePoll(
            ExpressItem owner, long now) {
        return this.detailRefreshOperations.claimStatusAlignmentManualTimelinePoll(owner, now);
    }

    boolean manualTimelinePollClaimMatches(SQLiteDatabase db, ManualTimelinePollClaim claim) {
        return this.detailRefreshOperations.manualTimelinePollClaimMatches(db, claim);
    }

    public synchronized void releaseManualTimelinePoll(ManualTimelinePollClaim claim) {
        this.detailRefreshOperations.releaseManualTimelinePoll(claim);
    }

    static boolean manualTimelineForegroundIntervalDue(long lastAttempt, long now) {
        return ExpressRepositoryDetailRefresh.manualTimelineForegroundIntervalDue(lastAttempt, now);
    }

    static boolean manualTimelineActiveLeaseAvailable(
            ManualTimelineRetryState retry, long now) {
        return ExpressRepositoryDetailRefresh.manualTimelineActiveLeaseAvailable(retry, now);
    }

    static boolean manualTimelinePollDue(
            ExpressItem owner, ManualTimelineAuthorityPolicy.Candidate authority, long now) {
        return ExpressRepositoryDetailRefresh.manualTimelinePollDue(owner, authority, now);
    }

    static boolean manualTimelinePollDue(
            ExpressItem owner, ManualTimelineAuthorityPolicy.Candidate authority,
            long lastAttempt, long now) {
        return ExpressRepositoryDetailRefresh.manualTimelinePollDue(owner, authority, lastAttempt, now);
    }

    public static boolean automaticListQueryRequired(ExpressItem item) {
        return ExpressRepositoryDetailRefresh.automaticListQueryRequired(item);
    }

    public static boolean automaticListQueryPartition(ExpressItem item) {
        return ExpressRepositoryDetailRefresh.automaticListQueryPartition(item);
    }

    public static boolean backgroundTimelineRefreshAllowed(ExpressItem owner,
            ManualTimelineAuthorityPolicy.Candidate authority, long now) {
        return ExpressRepositoryDetailRefresh.backgroundTimelineRefreshAllowed(owner, authority, now);
    }

    public synchronized ManualQueryOwnerClaim captureManualQueryOwner(
            ExpressItem expectedOwner) {
        return this.ownershipOperations.captureManualQueryOwner(expectedOwner);
    }

    public synchronized boolean ownsManualQuery(
            ExpressItem expectedOwner, ManualQueryOwnerClaim claim) {
        return this.ownershipOperations.ownsManualQuery(expectedOwner, claim);
    }

    public boolean saveRecoveredOwnerRoute(ExpressItem expectedOwner,
            ManualQueryOwnerClaim claim, ExpressQueryResult result) {
        return this.routesOperations.saveRecoveredOwnerRoute(expectedOwner, claim, result);
    }

    ExpressItem saveOwnerManualQueryBatch(
            ExpressItem expectedOwner, List<? extends ManualQuerySuccess> successes,
            String phone, String bindingSource) {
        return this.detailStoreOperations.saveOwnerManualQueryBatch(expectedOwner, successes, phone, bindingSource);
    }

    public ExpressItem saveOwnerManualQueryBatch(
            ExpressItem expectedOwner, ManualQueryOwnerClaim expectedOwnerClaim,
            List<? extends ManualQuerySuccess> successes,
            String phone, String bindingSource) {
        return this.detailStoreOperations.saveOwnerManualQueryBatch(expectedOwner, expectedOwnerClaim, successes, phone, bindingSource);
    }

    ExpressItem saveManualQueryBatch(
            ExpressItem expectedOwner, List<? extends ManualQuerySuccess> successes,
            String phone, String bindingSource) {
        return this.detailStoreOperations.saveManualQueryBatch(expectedOwner, successes, phone, bindingSource);
    }

    public ExpressItem saveManualQueryBatch(
            ExpressItem expectedOwner, ManualQueryOwnerClaim expectedOwnerClaim,
            List<? extends ManualQuerySuccess> successes,
            String phone, String bindingSource) {
        return this.detailStoreOperations.saveManualQueryBatch(expectedOwner, expectedOwnerClaim, successes, phone, bindingSource);
    }

    public ExpressItem savePendingManualQueryBatch(
            PendingExpressQuery expectedPending,
            List<? extends ManualQuerySuccess> successes) {
        return this.detailStoreOperations.savePendingManualQueryBatch(expectedPending, successes);
    }

    public ExpressItem saveClaimedManualQueryBatch(
            ExpressItem owner, ManualQueryOwnerClaim ownerClaim,
            List<? extends ManualQuerySuccess> successes, String phone, String bindingSource,
            boolean ownerOnly, ManualTimelinePollClaim pollClaim,
            ExpressQueryCancellation cancellation) {
        return this.detailStoreOperations.saveClaimedManualQueryBatch(owner, ownerClaim, successes, phone, bindingSource, ownerOnly, pollClaim, cancellation);
    }

    void saveSharedManualTimeline(SQLiteDatabase db, ManualQueryWrite write) {
        this.timelineOperations.saveSharedManualTimeline(db, write);
    }


    static final class ManualQueryWrite {
        final String provider;
        final ExpressQueryResult result;
        final String phone;
        final long successAt;
        final boolean complete;
        final boolean hasTimeline;
        final String routeUrl;

        ManualQueryWrite(
                String provider, ExpressQueryResult result, String phone,
                long successAt, boolean complete,
                boolean hasTimeline, String routeUrl) {
            this.provider = TimelineSlot.normalize(provider);
            this.result = result;
            this.phone = phone;
            this.successAt = successAt;
            this.complete = complete;
            this.hasTimeline = hasTimeline;
            this.routeUrl = clean(routeUrl);
        }
    }

    public static final class ManualQueryOwnerClaim {
        final ExpressItem owner;
        final OwnerAttribution attribution;

        ManualQueryOwnerClaim(
                ExpressItem owner, OwnerAttribution attribution) {
            this.owner = owner;
            this.attribution = attribution;
        }
    }

    static final class OwnerAttribution {
        final long ownerRowId;
        final String normalizedWaybill;
        final String ownerSource;
        final String ownerSourceProvider;
        final String bindingSource;
        final String bindingGeneration;

        OwnerAttribution(
                long ownerRowId, String normalizedWaybill,
                String ownerSource, String ownerSourceProvider,
                String bindingSource, String bindingGeneration) {
            this.ownerRowId = ownerRowId;
            this.normalizedWaybill = clean(normalizedWaybill);
            this.ownerSource = ExpressSourcePolicy.source(ownerSource);
            this.ownerSourceProvider = clean(ownerSourceProvider);
            this.bindingSource = normalizeBindingSource(bindingSource);
            this.bindingGeneration = clean(bindingGeneration);
        }

        String queryKey() {
            return new org.json.JSONArray(java.util.Arrays.asList(ownerRowId, normalizedWaybill,
                    ownerSource, ownerSourceProvider, bindingSource, bindingGeneration)).toString();
        }

        static OwnerAttribution fromQueryKey(String value) {
            if (value == null || value.isEmpty()) return null;
            try {
                org.json.JSONArray fields = new org.json.JSONArray(value);
                if (fields.length() != 6) return null;
                return new OwnerAttribution(fields.getLong(0), fields.getString(1), fields.getString(2),
                        fields.getString(3), fields.getString(4), fields.getString(5));
            } catch (org.json.JSONException invalid) {
                return null;
            }
        }

        @Override
        public boolean equals(Object other) {
            if (this == other) return true;
            if (!(other instanceof OwnerAttribution)) return false;
            OwnerAttribution that = (OwnerAttribution) other;
            return ownerRowId == that.ownerRowId
                    && normalizedWaybill.equals(that.normalizedWaybill)
                    && ownerSource.equals(that.ownerSource)
                    && ownerSourceProvider.equals(that.ownerSourceProvider)
                    && bindingSource.equals(that.bindingSource)
                    && bindingGeneration.equals(that.bindingGeneration);
        }

        @Override
        public int hashCode() {
            int result = Long.hashCode(ownerRowId);
            result = 31 * result + normalizedWaybill.hashCode();
            result = 31 * result + ownerSource.hashCode();
            result = 31 * result + ownerSourceProvider.hashCode();
            result = 31 * result + bindingSource.hashCode();
            return 31 * result + bindingGeneration.hashCode();
        }
    }

    public ExpressItem saveOwnerManualTimeline(
            ExpressItem expectedOwner, ExpressQueryResult result,
            String phone, String bindingSource) {
        return this.timelineOperations.saveOwnerManualTimeline(expectedOwner, result, phone, bindingSource);
    }

    public ExpressItem saveOwnerManualTimeline(
            ExpressItem expectedOwner, ExpressQueryResult result,
            String phone, String bindingSource, long successfulAt) {
        return this.timelineOperations.saveOwnerManualTimeline(expectedOwner, result, phone, bindingSource, successfulAt);
    }

    public ExpressItem saveOwnerManualTimeline(
            ExpressItem expectedOwner, ExpressQueryResult result,
            String phone, String bindingSource, long successfulAt, boolean complete) {
        return this.timelineOperations.saveOwnerManualTimeline(expectedOwner, result, phone, bindingSource, successfulAt, complete);
    }

    ManualTimelineAuthorityPolicy.Candidate manualTimelineAuthority(
            SQLiteDatabase db, ExpressItem owner) {
        return this.timelineOperations.manualTimelineAuthority(db, owner);
    }

    public synchronized String meizuManualDetailUrl(ExpressItem expectedOwner) {
        return this.timelineOperations.meizuManualDetailUrl(expectedOwner);
    }

    public static final class ManualQueryOwnerChangedException extends java.util.concurrent.CancellationException {
        public ManualQueryOwnerChangedException() { super("Manual query owner changed"); }
    }

    public synchronized boolean shunFengOnlineHistoryAligned(ExpressItem expected,
            ManualQueryOwnerClaim claim, ExpressQueryResult online) {
        return this.detailsOperations.shunFengOnlineHistoryAligned(expected, claim, online);
    }

    public synchronized ExpressQueryResult manualQueryPreview(ExpressItem expected,
            ManualQueryOwnerClaim claim, ExpressQueryResult incoming) {
        return this.detailsOperations.manualQueryPreview(expected, claim, incoming);
    }

    public synchronized ManualTimelineAuthorityPolicy.Candidate manualTimelineCandidate(
            ExpressItem expectedOwner, String provider) {
        return this.detailsOperations.manualTimelineCandidate(expectedOwner, provider);
    }

    public synchronized ManualTimelineAuthorityPolicy.Candidate manualDetailTimelineAuthority(
            ExpressItem expectedOwner) {
        return this.detailsOperations.manualDetailTimelineAuthority(expectedOwner);
    }

    public synchronized boolean detailRanksPackageComplete(ExpressItem expectedOwner, String provider) {
        return this.detailsOperations.detailRanksPackageComplete(expectedOwner, provider);
    }

    /** What a row's detail page presents, read without logging a selection. */
    public static final class DetailPresentation {
        /** The displayed package's slot (the feed's own slot when no stored package is selected). */
        public final String provider;
        public final int effectiveTrackCount;
        /** The displayed package's newest event (status clock included) and newest timed node. */
        public final long latestEventAtMs;
        public final long latestTrackAtMs;
        /** Row status and headline plus the displayed package; compared, never logged. */
        final String fingerprint;

        DetailPresentation(String provider, int effectiveTrackCount, long latestEventAtMs, long latestTrackAtMs,
                String fingerprint) {
            this.provider = provider;
            this.effectiveTrackCount = effectiveTrackCount;
            this.latestEventAtMs = latestEventAtMs;
            this.latestTrackAtMs = latestTrackAtMs;
            this.fingerprint = fingerprint;
        }

        /** Whether the page would show something different from {@code before}. */
        public boolean differsFrom(DetailPresentation before) {
            return before == null || !fingerprint.equals(before.fingerprint);
        }
    }

    public synchronized DetailPresentation detailPresentation(ExpressItem expectedOwner) {
        return this.detailsOperations.detailPresentation(expectedOwner);
    }

    ManualTimelineAuthorityPolicy.DetailDecision storedDetailDecision(
            ExpressItem current, boolean logSelection) {
        return this.detailsOperations.storedDetailDecision(current, logSelection);
    }

    ManualTimelineAuthorityPolicy.DetailDecision storedDetailDecision(
            SQLiteDatabase db, ExpressItem current, boolean logSelection) {
        return this.detailsOperations.storedDetailDecision(db, current, logSelection);
    }

    ManualTimelineAuthorityPolicy.Candidate selectDetailTimeline(
            ExpressItem current, List<ManualTimelineAuthorityPolicy.Candidate> stored,
            ExpressQueryResult query, long querySuccessAt) {
        return this.detailsOperations.selectDetailTimeline(current, stored, query, querySuccessAt);
    }

    ArrayList<ManualTimelineAuthorityPolicy.Candidate> eligibleManualCandidates(
            ExpressItem owner, List<ManualTimelineAuthorityPolicy.Candidate> candidates) {
        return this.detailsOperations.eligibleManualCandidates(owner, candidates);
    }

    static String manualCandidateRejectionReason(ExpressItem owner,
            ManualTimelineAuthorityPolicy.Candidate candidate, boolean cainiaoFallbackActive) {
        return ExpressRepositoryDetails.manualCandidateRejectionReason(owner, candidate, cainiaoFallbackActive);
    }

    public synchronized ExpressQueryResult automaticSourceTimeline(ExpressItem expectedOwner) {
        return this.detailsOperations.automaticSourceTimeline(expectedOwner);
    }

    static boolean cainiaoAutomaticNeedsH5Supplement(ExpressItem owner) {
        return ExpressRepositoryDetails.cainiaoAutomaticNeedsH5Supplement(owner);
    }

    public synchronized boolean activateCainiaoManualFallback(
            ExpressItem expectedOwner, ManualQueryOwnerClaim claim) {
        return this.detailsOperations.activateCainiaoManualFallback(expectedOwner, claim);
    }

    public synchronized boolean cainiaoManualFallbackActivated(ExpressItem owner) {
        return this.detailsOperations.cainiaoManualFallbackActivated(owner);
    }

    public boolean saveAutomaticDetailTimeline(ExpressItem expectedOwner,
            ManualQueryOwnerClaim claim, ExpressQueryResult result, boolean complete) {
        return this.detailStoreOperations.saveAutomaticDetailTimeline(expectedOwner, claim, result, complete);
    }

    public boolean saveAutomaticDetailTimeline(ExpressItem expectedOwner,
            ManualQueryOwnerClaim claim, ExpressQueryResult result, boolean complete,
            ExpressQueryCancellation cancellation) {
        return this.detailStoreOperations.saveAutomaticDetailTimeline(expectedOwner, claim, result, complete, cancellation);
    }

    public boolean saveAutomaticDetailTimeline(ExpressItem expectedOwner,
            ManualQueryOwnerClaim claim, ExpressQueryResult result, boolean complete,
            ExpressQueryCancellation cancellation, String projectionCarrier) {
        return this.detailStoreOperations.saveAutomaticDetailTimeline(expectedOwner, claim, result, complete, cancellation, projectionCarrier);
    }

    /** Where an unprojected order's already-known waybill came from (T23). */
    public enum PendingProjectionSource {
        /** The account feed's own order text (「…运单号为…」). */
        FEED_TEXT,
        /** The stored v5_query reply's order text. */
        QUERY_TEXT,
        /** A union page package held because its carrier did not match. */
        HELD_PAGE
    }

    /**
     * 承运商先对上再推送（T23，用户 2026-09-26，跨端对齐裁决 #28）：一张还没投影的订单已经知道了真实运单号，只差承运商。
     * 这样的订单不再开京粉页，之后各轮只补识别，识别出来那一轮才投影。
     */
    public static final class PendingProjection {
        public final PendingProjectionSource source;
        public final String waybill;
        /** The carrier name the page gave next to the waybill; "" for order text (跨端对齐裁决 #7). */
        public final String offeredName;

        PendingProjection(PendingProjectionSource source, String waybill, String offeredName) {
            this.source = source;
            this.waybill = clean(waybill);
            this.offeredName = clean(offeredName);
        }
    }

    public synchronized PendingProjection pendingProjection(ExpressItem expected) {
        return this.routesOperations.pendingProjection(expected);
    }

    PendingProjection pendingProjection(SQLiteDatabase db, ExpressItem expected) {
        return this.routesOperations.pendingProjection(db, expected);
    }

    public boolean holdOrderProjection(ExpressItem expectedOwner, ManualQueryOwnerClaim claim,
            ExpressQueryResult result, boolean complete) {
        return this.routesOperations.holdOrderProjection(expectedOwner, claim, result, complete);
    }

    public boolean releaseHeldOrderProjection(ExpressItem expectedOwner, String carrier,
            ExpressQueryCancellation cancellation) {
        return this.routesOperations.releaseHeldOrderProjection(expectedOwner, carrier, cancellation);
    }

    public boolean saveQueryTextProjection(ExpressItem expectedOwner, String displayWaybill,
            String carrier, ExpressQueryCancellation cancellation) {
        return this.routesOperations.saveQueryTextProjection(expectedOwner, displayWaybill, carrier, cancellation);
    }

    /** Opaque ownership token for one durable manual-timeline network attempt. */
    public static final class ManualTimelinePollClaim {
        final long ownerRowId;
        final String token;

        ManualTimelinePollClaim(long ownerRowId, String token) {
            this.ownerRowId = ownerRowId;
            this.token = clean(token);
        }
    }

    static final class ManualTimelineRetryState {
        static final ManualTimelineRetryState EMPTY =
                new ManualTimelineRetryState(0L, "", 0L);
        final long lastAttempt;
        final String token;
        final long activeUntil;

        ManualTimelineRetryState(long lastAttempt, String token, long activeUntil) {
            this.lastAttempt = lastAttempt;
            this.token = clean(token);
            this.activeUntil = activeUntil;
        }
    }

    ManualTimelineAuthorityPolicy.Candidate manualTimelineCandidate(
            SQLiteDatabase db, ExpressItem owner, String provider) {
        return this.detailsOperations.manualTimelineCandidate(db, owner, provider);
    }

    static ManualTimelineAuthorityPolicy.Candidate sanitizeManualTimelineCandidate(
            ManualTimelineAuthorityPolicy.Candidate candidate) {
        return ExpressRepositoryDetails.sanitizeManualTimelineCandidate(candidate);
    }

    static boolean isForeignManualPackage(ExpressItem owner, ExpressQueryResult result) {
        return ExpressRepositoryDetails.isForeignManualPackage(owner, result);
    }

    ExpressItem repairForeignManualState(
            SQLiteDatabase db, ExpressItem owner, VisibleProjectionSidecars sidecars) {
        return this.historyOperations.repairForeignManualState(db, owner, sidecars);
    }

    public void saveManualQueryResult(
            ExpressQueryResult result, String phone, String bindingSource) {
        this.mergeOperations.saveManualQueryResult(result, phone, bindingSource);
    }

    public void saveManualQueryResult(
            ExpressQueryResult result, String phone, String bindingSource,
            long successfulAt) {
        this.mergeOperations.saveManualQueryResult(result, phone, bindingSource, successfulAt);
    }

    public void saveManualQueryResult(
            ExpressQueryResult result, String phone, String bindingSource,
            long successfulAt, boolean complete) {
        this.mergeOperations.saveManualQueryResult(result, phone, bindingSource, successfulAt, complete);
    }

    ContentValues newManualOwnerValues(
            ExpressQueryResult result, String phone,
            String normalized, String incomingOwner) {
        return this.mergeOperations.newManualOwnerValues(result, phone, normalized, incomingOwner);
    }

    static boolean manualResultWritesOwnerRow(ExpressItem owner) {
        return ExpressRepositoryMerge.manualResultWritesOwnerRow(owner);
    }

    static boolean manualResultMarksOwnerManual(ExpressItem owner) {
        return ExpressRepositoryMerge.manualResultMarksOwnerManual(owner);
    }

    public void saveInterface5(ExpressQueryResult result, String phone) {
        this.providersOperations.saveInterface5(result, phone);
    }

    public void saveInterface5(
            ExpressQueryResult result, String phone, String bindingGeneration) {
        this.providersOperations.saveInterface5(result, phone, bindingGeneration);
    }

    public void saveInterface6(ExpressQueryResult result, String phone) {
        this.providersOperations.saveInterface6(result, phone);
    }

    public void saveInterface6(
            ExpressQueryResult result, String phone, String bindingGeneration) {
        this.providersOperations.saveInterface6(result, phone, bindingGeneration);
    }

    public void saveInterface5OrderSummary(ExpressQueryResult result, String phone) {
        this.providersOperations.saveInterface5OrderSummary(result, phone);
    }

    public void saveInterface5OrderSummary(
            ExpressQueryResult result, String phone, String bindingGeneration) {
        this.providersOperations.saveInterface5OrderSummary(result, phone, bindingGeneration);
    }

    public synchronized boolean saveInterface5Query(
            ExpressQueryResult result, ExpressItem expectedOwner, String bindingGeneration) {
        return this.providersOperations.saveInterface5Query(result, expectedOwner, bindingGeneration);
    }

    public synchronized boolean saveInterface5Query(
            ExpressQueryResult result, ExpressItem expectedOwner, String bindingGeneration,
            String textProjectionCarrier) {
        return this.providersOperations.saveInterface5Query(result, expectedOwner, bindingGeneration, textProjectionCarrier);
    }

    public synchronized boolean createsAutomaticRow(ExpressQueryResult result, String bindingSource) {
        return this.providersOperations.createsAutomaticRow(result, bindingSource);
    }

    public synchronized boolean needsAutomaticCarrierRecognition(
            ExpressQueryResult result, String bindingSource) {
        return this.providersOperations.needsAutomaticCarrierRecognition(result, bindingSource);
    }

    void saveAutomaticObservation(
            ExpressQueryResult result, String phone, String packageOwner,
            String bindingGeneration, long observedAt) {
        this.mergeOperations.saveAutomaticObservation(result, phone, packageOwner, bindingGeneration, observedAt);
    }

    int waybillReuse(SQLiteDatabase db, String normalized, ExpressQueryResult result,
            String packageOwner, long now) {
        return this.ownershipOperations.waybillReuse(db, normalized, result, packageOwner, now);
    }

    void forgetReusedWaybill(String normalized, List<Long> removedRows) {
        this.ownershipOperations.forgetReusedWaybill(normalized, removedRows);
    }

    void upsertAutomaticObservation(
            SQLiteDatabase db, String normalized, String provider, String packageOwner,
            ExpressQueryResult result, String phone, String bindingGeneration,
            long observedAt) {
        this.mergeOperations.upsertAutomaticObservation(db, normalized, provider, packageOwner, result, phone, bindingGeneration, observedAt);
    }

    long materializeAutomaticPackage(
            SQLiteDatabase db, ExpressItem target, ExpressQueryResult result,
            String phone, String packageOwner, long observedAt,
            boolean preserveSameOwnerRoute) {
        return this.mergeOperations.materializeAutomaticPackage(db, target, result, phone, packageOwner, observedAt, preserveSameOwnerRoute);
    }

    long writeAutomaticPackage(
            SQLiteDatabase db, ExpressItem target, ExpressQueryResult result,
            String phone, String packageOwner, long observedAt,
            boolean preserveSameOwnerRoute) {
        return this.mergeOperations.writeAutomaticPackage(db, target, result, phone, packageOwner, observedAt, preserveSameOwnerRoute);
    }

    static ExpressQueryResult mergeSameOwnerFeed(ExpressItem target, ExpressQueryResult result) {
        return ExpressRepositoryMerge.mergeSameOwnerFeed(target, result);
    }

    ExpressItem findRecordRow(
            SQLiteDatabase db, String recordKey, String packageOwner) {
        return this.ownershipOperations.findRecordRow(db, recordKey, packageOwner);
    }

    ExpressItem findAnyRawByIdentity(SQLiteDatabase db, String normalized) {
        return this.ownershipOperations.findAnyRawByIdentity(db, normalized);
    }

    public void recordAutomaticRefreshExecuted(
            String ownerProvider, Map<String, Set<String>> seenByGeneration,
            long completedAt) {
        this.providersOperations.recordAutomaticRefreshExecuted(ownerProvider, seenByGeneration, completedAt);
    }

    public void recordAutomaticRefreshExecuted(
            String ownerProvider, Set<String> seenWaybills, long completedAt) {
        this.providersOperations.recordAutomaticRefreshExecuted(ownerProvider, seenWaybills, completedAt);
    }

    static final class AutomaticObservation {
        final String provider;
        final String bindingGeneration;
        final String packageOwner;
        final String phone;
        final long observedAt;
        final ExpressQueryResult result;
        final String recordKey;

        AutomaticObservation(
                String provider, String bindingGeneration,
                String packageOwner, String phone,
                long observedAt, ExpressQueryResult result, String recordKey) {
            this.provider = ExpressSourcePolicy.source(provider);
            this.bindingGeneration = clean(bindingGeneration);
            this.packageOwner = ExpressSourcePolicy.source(packageOwner);
            this.phone = clean(phone);
            this.observedAt = observedAt;
            this.result = result;
            this.recordKey = ExpressSourcePolicy.normalizeWaybill(recordKey);
        }
    }

    private ExpressItem handoffTarget(
            SQLiteDatabase db, ExpressItem ownerRow, AutomaticObservation next) {
        return this.providersOperations.handoffTarget(db, ownerRow, next);
    }

    void saveQuery(
            ExpressQueryResult result, String phone, String source,
            boolean forceFallback, boolean manuallyAdded,
            boolean persistSourceProvider) {
        if (result == null) return;
        if (ExpressStatusNormalizer.isProviderErrorDetail(result.latestDetail)) return;
        String normalized = ExpressSourcePolicy.normalizeWaybill(result.waybill);
        if (normalized.isEmpty()) return;
        String incomingRouteCredential = preferNonEmpty(
                result.routeCredential,
                CainiaoRoute.isLegacyCredentialedUrl(result.detailUrl)
                        ? result.detailUrl : "");
        String incomingOwner = ExpressSourcePolicy.source(source);
        String incomingBindingSource = ExpressSourcePolicy.bindingSourceForOwner(incomingOwner);
        ExpressItem precheckedPrevious = !incomingRouteCredential.isEmpty() && canUseSideRead()
                ? readSidePool.readOnlySide(helper.openedDatabaseOrNull(),
                        db -> findRawByWaybill(db, result.waybill, incomingBindingSource))
                : null;
        boolean skipPreEncode = precheckedPrevious != null
                && precheckedPrevious.routeCredentialAvailable
                && clean(precheckedPrevious.routeCredential).equals(clean(incomingRouteCredential));
        EncryptedExpressFields.Result encryptedIncomingRoute = skipPreEncode
                ? null
                : EncryptedExpressFields.tryEncode(incomingRouteCredential);
        ExpressQueryResult packageResult = result;
        StatusSemantic incomingSemantic = result.workerStatus != null ? result.semantic : ExpressStatusNormalizer.normalize(
                incomingOwner, result.semantic.storageCode,
                result.semantic.label, result.latestDetail);
        boolean hasIncomingHeadline = !ExpressStatusNormalizer.isHeadlinePlaceholder(
                result.latestDetail, incomingSemantic);
        long incomingEventTime = result.workerStatus != null || result.statusEventTime > 0L
                ? result.statusEventTime
                : ExpressSourcePolicy.parseEventTime(result.latestTime);
        ExpressItem previous;
        ExpressItem previousPresented;
        ExpressItem saved;
        synchronized (this) {
            SQLiteDatabase db = database();
            db.beginTransaction();
            try {
                // Association matching happens before this transaction. Recheck the binding here
                // so an unbind that won that race cannot be followed by a late account write.
                if (isAutomaticAccountOwner(incomingOwner)
                        && rejectsUnboundAutomaticWrite(
                                db, normalized, incomingBindingSource, phone)) return;
                previous = findRawByWaybill(result.waybill, incomingBindingSource);
                previousPresented = projectTimelineAuthorities(previous);
                ContentValues values = new ContentValues();
                String currentOwner = previous == null ? ""
                        : previous.stateOwner.isEmpty() ? previous.source : previous.stateOwner;
                StatusSemantic previousSourceSemantic = previous == null
                        ? StatusSemantic.UNKNOWN : previous.sourceSemantic;
                long currentEventTime = previous == null ? 0L : previous.statusEventTime;
                ExpressQueryResult storedPackage = ExpressRepositoryMerge.sourcePackage(previous);
                if (previous != null
                        && !ExpressSourcePolicy.isAccountOrderOwner(currentOwner)
                        && ExpressSourcePolicy.source(currentOwner).equals(incomingOwner)
                        && ExpressRepositoryMerge.sourceProviderCompatible(
                                incomingOwner,
                                previous.sourceProvider, result.sourceProvider)
                        && Kuaidi100TimelinePolicy.isCompletedTimedPackage(storedPackage)) {
                    packageResult = Kuaidi100TimelinePolicy.merge(storedPackage, result);
                    incomingSemantic = packageResult.workerStatus != null ? packageResult.semantic : ExpressStatusNormalizer.normalize(
                            incomingOwner, packageResult.semantic.storageCode,
                            packageResult.semantic.label, packageResult.latestDetail);
                    hasIncomingHeadline = !ExpressStatusNormalizer.isHeadlinePlaceholder(
                            packageResult.latestDetail, incomingSemantic);
                    incomingEventTime = packageResult.workerStatus != null || packageResult.statusEventTime > 0L
                            ? packageResult.statusEventTime
                            : ExpressSourcePolicy.parseEventTime(packageResult.latestTime);
                } else if (ExpressRepositoryMerge.shouldMergeRouteLessInterface5History(
                        previous, currentOwner, incomingOwner, result)) {
                    packageResult = ExpressRepositoryMerge.withMergedSourceHistory(storedPackage, result);
                    incomingSemantic = packageResult.workerStatus != null ? packageResult.semantic : ExpressStatusNormalizer.normalize(
                            incomingOwner, packageResult.semantic.storageCode,
                            packageResult.semantic.label, packageResult.latestDetail);
                    hasIncomingHeadline = !ExpressStatusNormalizer.isHeadlinePlaceholder(
                            packageResult.latestDetail, incomingSemantic);
                    incomingEventTime = packageResult.workerStatus != null || packageResult.statusEventTime > 0L
                            ? packageResult.statusEventTime
                            : ExpressSourcePolicy.parseEventTime(packageResult.latestTime);
                }
                boolean terminalTransition = previous != null
                        && previousSourceSemantic.terminal()
                        && previousSourceSemantic != incomingSemantic;
                boolean fallbackFillsUnknown = forceFallback && previous != null
                        && previousSourceSemantic == StatusSemantic.UNKNOWN
                        && incomingSemantic != StatusSemantic.UNKNOWN;
                boolean applyState = previous == null
                        || (fallbackFillsUnknown && !terminalTransition)
                        || ExpressSourcePolicy.shouldApplyState(
                                currentOwner, previousSourceSemantic, currentEventTime,
                                incomingOwner, incomingSemantic, incomingEventTime)
                        || ExpressSourcePolicy.correctsMeizuCustomsMisreading(
                                currentOwner, previousSourceSemantic, currentEventTime,
                                WorkerStatusProjection.cached(previous.tracksJson),
                                incomingOwner, incomingSemantic, incomingEventTime, packageResult.workerStatus);
                if (previous != null && currentOwner.equals(incomingOwner)
                        && previousSourceSemantic == incomingSemantic) {
                    WorkerStatusProjection oldStatus = WorkerStatusProjection.cached(previous.tracksJson);
                    int oldPriority = oldStatus != null && oldStatus.matches(previousSourceSemantic, currentEventTime)
                            ? oldStatus.priority : 0;
                    int newPriority = WorkerStatusProjection.priority(packageResult);
                    if (oldPriority != newPriority) applyState = newPriority > oldPriority;
                }
                boolean rejectedTerminalTransition = terminalTransition && !applyState;
                boolean fallbackFillsHeadline = forceFallback && previous != null
                        && ExpressStatusNormalizer.isHeadlinePlaceholder(
                                previous.latestDetail, previousSourceSemantic)
                        && (incomingEventTime <= 0L || currentEventTime <= 0L
                                || incomingEventTime >= currentEventTime);
                boolean applyHeadline = hasIncomingHeadline && !rejectedTerminalTransition
                        && (previous == null
                        || fallbackFillsHeadline
                        || ExpressSourcePolicy.shouldApplyHeadline(
                                currentOwner, currentEventTime,
                                incomingOwner, incomingEventTime));

                values.put("subPhone", clean(phone).isEmpty() && previous != null
                        ? previous.phone : clean(phone));
                values.put("mailNo", clean(result.waybill));
                values.put("normalizedMailNo", normalized);
                if (shouldPersistSourceProvider(
                        incomingOwner, persistSourceProvider, result.sourceProvider)) {
                    values.put("data1", clean(result.sourceProvider));
                }
                values.put("data3", manuallyAdded ? "manual" : "");
                if (previous == null || ExpressSourcePolicy.SOURCE_INTERFACE5.equals(incomingOwner)
                        || ExpressSourcePolicy.SOURCE_INTERFACE6.equals(incomingOwner)
                        || ExpressSourcePolicy.SOURCE_INTERFACE5_JD.equals(incomingOwner)) {
                    values.put("cpCode", clean(packageResult.courierCode));
                    values.put("cpName", CarrierRegistry.companyName(
                            packageResult.courierCode, packageResult.companyName));
                    CarrierNormalization normalization = result.carrierNormalization.present()
                            ? result.carrierNormalization : packageResult.carrierNormalization;
                    if (normalization.present()) {
                        values.put("carrierStandardCode", normalization.standardCode);
                        values.put("carrierDisplayName", normalization.displayName);
                        values.put("carrierKuaidi100Code", normalization.kuaidi100Code);
                        values.put("carrierIsBuiltIn", normalization.builtIn == null
                                ? -1 : normalization.builtIn ? 1 : 0);
                        values.put("carrierTableVersion", normalization.tableVersion);
                    } else if (previous != null
                            && !clean(previous.courierCode).equalsIgnoreCase(
                            clean(packageResult.courierCode))) {
                        values.put("carrierStandardCode", "");
                        values.put("carrierDisplayName", "");
                        values.put("carrierKuaidi100Code", "");
                        values.put("carrierIsBuiltIn", -1);
                        values.put("carrierTableVersion", "");
                    }
                    values.put("data2", CarrierRegistry.localIconUri(
                            context,
                            normalization.recognized()
                                    ? normalization.standardCode : packageResult.courierCode,
                            normalization.recognized()
                                    ? normalization.displayName : packageResult.companyName));
                }
                if (applyState) {
                    values.put("logsiticsStatus", incomingSemantic.storageCode);
                    values.put("logisticsStatusDesc", packageResult.workerStatus == null
                            ? incomingSemantic.label : packageResult.workerStatus.text);
                    values.put("statusEventTime", incomingEventTime);
                    values.put("stateOwner", incomingOwner);
                    values.put("fromCp", incomingOwner);
                }
                if (applyHeadline) {
                    values.put("lastLogisticDetail", clean(packageResult.latestDetail));
                    values.put("logisticsGmtModified", clean(packageResult.latestTime));
                    values.put("packageDyn", WorkerStatusProjection.attach(clean(packageResult.tracksJson),
                            applyState ? packageResult.workerStatus
                                    : previous == null ? null : WorkerStatusProjection.cached(previous.tracksJson)));
                }
                if (applyState && !applyHeadline && packageResult.workerStatus != null) {
                    values.put("packageDyn", WorkerStatusProjection.attach(
                            previous == null ? "[]" : previous.tracksJson, packageResult.workerStatus));
                }
                String selectedRoute = ExpressSourcePolicy.selectDetailUrl(
                        previous == null ? "" : previous.detailUrl, result.detailUrl);
                boolean incomingRouteSelected = selectedRoute.equals(result.detailUrl)
                        && !selectedRoute.isEmpty();
                boolean useIncomingRouteFields = incomingRouteSelected
                        && (previous == null
                        || !clean(result.routeInterface).isEmpty()
                        || !incomingRouteCredential.isEmpty());
                boolean sameStoredCredential = previous != null
                        && previous.routeCredentialAvailable
                        && clean(previous.routeCredential).equals(clean(incomingRouteCredential));
                if (useIncomingRouteFields && !sameStoredCredential && encryptedIncomingRoute == null) {
                    encryptedIncomingRoute = EncryptedExpressFields.tryEncode(incomingRouteCredential);
                }
                if (useIncomingRouteFields && !sameStoredCredential && !encryptedIncomingRoute.available
                        && previous != null) {
                    // Keep the existing route and ciphertext paired if encryption is temporarily
                    // unavailable. A later discovery response can safely retry the enrichment.
                    selectedRoute = previous.detailUrl;
                    useIncomingRouteFields = false;
                }
                String routeInterface = useIncomingRouteFields
                        ? clean(result.routeInterface)
                        : previous == null ? "" : previous.routeInterface;
                if (routeInterface.isEmpty()) {
                    routeInterface = CainiaoRoute.interfaceFromToken(selectedRoute);
                }
                if (routeInterface.isEmpty()) {
                    routeInterface = CainiaoRoute.interfaceFromLegacyUrl(selectedRoute);
                }
                values.put("moreInfoUrl", selectedRoute);
                values.put("routeOwner", selectedRoute.isEmpty()
                        ? "" : previous != null && selectedRoute.equals(previous.detailUrl)
                        ? previous.routeOwner : incomingOwner);
                values.put("routeInterface", routeInterface);
                if (useIncomingRouteFields && !sameStoredCredential && encryptedIncomingRoute.available) {
                    values.put("routeCredential", encryptedIncomingRoute.value);
                }
                values.put("canShow", 1);
                values.put("isDeleted", 0);
                values.put("updatedAt", System.currentTimeMillis());
                int changed = previous == null ? 0 : db.update(
                        ExpressDatabase.EXPRESS_TABLE, values, "_id=?",
                        new String[]{Long.toString(previous.rowId)});
                if (changed == 0) {
                    if (!applyState) {
                        values.put("logsiticsStatus", StatusSemantic.UNKNOWN.storageCode);
                        values.put("logisticsStatusDesc", StatusSemantic.UNKNOWN.label);
                        values.put("stateOwner", incomingOwner);
                        values.put("fromCp", incomingOwner);
                    }
                    long inserted = db.insertOrThrow(ExpressDatabase.EXPRESS_TABLE, null, values);
                    putLedger(db, inserted, LEDGER_FEED_STATUS_STRUCTURED,
                            applyState && packageResult.structuredStatusEvidence ? "1" : "0");
                } else if (applyState) {
                    putLedger(db, previous.rowId, LEDGER_FEED_STATUS_STRUCTURED,
                            packageResult.structuredStatusEvidence ? "1" : "0");
                }
                if (Kuaidi100TimelinePolicy.hasRealTracking(result)) {
                    db.delete(ExpressDatabase.KUAIDI100_PENDING_TABLE,
                            "normalized_waybill=? AND LOWER(binding_source)=?",
                            new String[]{normalized, incomingBindingSource});
                }
                saved = projectTimelineAuthorities(
                        findRawByWaybill(result.waybill, incomingBindingSource));
                saved = stageNotification(db, previousPresented, saved);
                db.setTransactionSuccessful();
            } finally {
                db.endTransaction();
            }
        }
        publishChange();
    }

    ExpressItem observationRow(SQLiteDatabase db, ExpressQueryResult result, String packageOwner) {
        return this.providersOperations.observationRow(db, result, packageOwner);
    }

    ExpressQueryResult cleanJdAutomaticPacket(
            ExpressQueryResult result, String ownerSource, ExpressItem target) {
        return this.providersOperations.cleanJdAutomaticPacket(result, ownerSource, target);
    }

    ExpressQueryResult cleanJdQuery(ExpressQueryResult result) {
        return this.providersOperations.cleanJdQuery(result);
    }

    ExpressQueryResult cleanStoredQuery(ExpressQueryResult query, ExpressItem owner) {
        return this.providersOperations.cleanStoredQuery(query, owner);
    }

    public <T> T withoutTemporaryReviews(Supplier<T> read) {
        return this.providersOperations.withoutTemporaryReviews(read);
    }

    public static ExpressQueryResult withoutShoppingReviews(ExpressItem owner, ExpressQueryResult packet) {
        return ExpressRepositoryProviders.withoutShoppingReviews(owner, packet);
    }

    public void delete(long rowId) {
        this.retentionOperations.delete(rowId);
    }

    public synchronized List<String> phones() {
        return phones("");
    }

    /** Returns only bindings owned by one account source; blank retains the global tail pool. */
    public synchronized List<String> phones(String syncSource) {
        ArrayList<String> values = new ArrayList<>();
        String source = clean(syncSource).toLowerCase(Locale.ROOT);
        String selection = source.isEmpty() ? null : "LOWER(sync_status)=?";
        String[] selectionArgs = source.isEmpty() ? null : new String[]{source};
        try (Cursor cursor = database().query(
                ExpressDatabase.PHONE_TABLE, new String[]{"phone"},
                selection, selectionArgs, null, null, "bind_time DESC")) {
            while (cursor.moveToNext()) {
                String value = clean(cursor.getString(0));
                if (!value.isEmpty() && !values.contains(value)) values.add(value);
            }
        }
        return values;
    }

    /** Limits K100 tail candidates to the interface that initiated the lookup. */
    public synchronized List<String> phoneCandidates(String preferred, String bindingSource) {
        ArrayList<String> candidates = new ArrayList<>();
        Set<String> tails = new HashSet<>();
        addPhoneCandidate(candidates, tails, preferred);
        for (String phone : phones(bindingSource)) addPhoneCandidate(candidates, tails, phone);
        return candidates;
    }

    public boolean enqueuePendingManual(
            String waybill, String phone, String bindingSource) {
        return this.detailRefreshOperations.enqueuePendingManual(waybill, phone, bindingSource);
    }

    public boolean enqueuePendingManual(
            ExpressQueryResult result, String phone, String bindingSource) {
        return this.detailRefreshOperations.enqueuePendingManual(result, phone, bindingSource);
    }

    public synchronized List<PendingExpressQuery> claimPendingManualQueries(
            long now, String bindingSource) {
        return this.detailRefreshOperations.claimPendingManualQueries(now, bindingSource);
    }

    public synchronized void removePendingManual(String waybill, String bindingSource) {
        this.detailRefreshOperations.removePendingManual(waybill, bindingSource);
    }

    static boolean isPendingQueryDue(long lastAttempt, long now) {
        return ExpressRepositoryDetailRefresh.isPendingQueryDue(lastAttempt, now);
    }

    static boolean isPendingQueryExpired(long createdAt, long now) {
        return ExpressRepositoryDetailRefresh.isPendingQueryExpired(createdAt, now);
    }

    static long pendingCreatedAtAfterClockRollback(long createdAt, long now) {
        return ExpressRepositoryDetailRefresh.pendingCreatedAtAfterClockRollback(createdAt, now);
    }

    public void bindPhoneLocally(String phone, String syncSource) {
        String value = clean(phone);
        if (value.isEmpty()) return;
        String source = clean(syncSource).toLowerCase(Locale.ROOT);
        if (source.isEmpty()) source = "native";
        synchronized (this) {
            SQLiteDatabase db = database();
            db.beginTransaction();
            try {
                int existing;
                try (Cursor cursor = db.rawQuery(
                        "SELECT COUNT(*) FROM express_phone"
                                + " WHERE phone=? AND LOWER(sync_status)=?",
                        new String[]{value, source})) {
                    existing = cursor.moveToFirst() ? cursor.getInt(0) : 0;
                }
                ContentValues values = new ContentValues();
                values.put("bind_time", System.currentTimeMillis());
                if (existing == 0) {
                    values.put("phone", value);
                    values.put("sync_status", source);
                    values.put("uuid", UUID.randomUUID().toString());
                    db.insertOrThrow(ExpressDatabase.PHONE_TABLE, null, values);
                } else {
                    if (db.update(ExpressDatabase.PHONE_TABLE, values,
                            "phone=? AND LOWER(sync_status)=?",
                            new String[]{value, source}) == 0) {
                        throw new IllegalStateException("Phone binding disappeared");
                    }
                }
                clearUnboundPhoneAssociations(
                        db, normalizeBindingSource(source), value);
                db.setTransactionSuccessful();
            } finally {
                db.endTransaction();
            }
        }
        publishChange();
    }

    /** Captures the exact account generations that one network request is authorized to write. */
    public synchronized Map<String, String> bindingGenerations(String syncSource) {
        String source = normalizeBindingSource(syncSource);
        LinkedHashMap<String, String> result = new LinkedHashMap<>();
        SQLiteDatabase db = database();
        try (Cursor cursor = db.query(
                ExpressDatabase.PHONE_TABLE, new String[]{"phone", "uuid"},
                "LOWER(sync_status)=?", new String[]{source},
                null, null, "bind_time ASC, _id ASC")) {
            while (cursor.moveToNext()) {
                String phone = clean(cursor.getString(0));
                String generation = clean(cursor.getString(1));
                if (!phone.isEmpty() && !generation.isEmpty()) {
                    result.put(normalizePhoneDigits(phone), generation);
                }
            }
        }
        return result;
    }

    public synchronized String bindingGeneration(String phone, String syncSource) {
        return bindingGeneration(
                database(), phone, normalizeBindingSource(syncSource));
    }

    static String bindingGeneration(
            SQLiteDatabase db, String phone, String bindingSource) {
        String target = normalizePhoneDigits(phone);
        if (target.isEmpty()) return "";
        String suffix = "";
        int suffixCount = 0;
        try (Cursor cursor = db.query(
                ExpressDatabase.PHONE_TABLE, new String[]{"phone", "uuid"},
                "LOWER(sync_status)=?", new String[]{normalizeBindingSource(bindingSource)},
                null, null, null)) {
            while (cursor.moveToNext()) {
                String bound = normalizePhoneDigits(cursor.getString(0));
                if (target.equals(bound)) {
                    return clean(cursor.getString(1));
                }
                if (target.length() >= 4 && bound.endsWith(target)) {
                    suffix = clean(cursor.getString(1));
                    suffixCount++;
                }
            }
        }
        return suffixCount == 1 ? suffix : "";
    }

    static boolean isCurrentBindingGeneration(
            SQLiteDatabase db, String phone, String bindingSource, String generation) {
        String expected = clean(generation);
        return !expected.isEmpty()
                && expected.equals(bindingGeneration(db, phone, bindingSource));
    }

    /** Removes one source's binding without touching the same phone bound to another source. */
    public void unbindPhone(String phone, String syncSource) {
        String target = clean(phone);
        String targetDigits = normalizePhoneDigits(target);
        if (targetDigits.isEmpty()) return;
        String bindingSource = clean(syncSource).toLowerCase(Locale.ROOT);
        ArrayList<ExpressItem[]> changes = new ArrayList<>();
        synchronized (this) {
            SQLiteDatabase db = database();
            db.beginTransaction();
            try {
                ArrayList<BindingRecord> removedBindings = new ArrayList<>();
                try (Cursor cursor = db.query(ExpressDatabase.PHONE_TABLE,
                        new String[]{"phone", "sync_status", "uuid"},
                        bindingSource.isEmpty() ? null : "LOWER(sync_status)=?",
                        bindingSource.isEmpty() ? null : new String[]{bindingSource},
                        null, null, null)) {
                    while (cursor.moveToNext()) {
                        String boundPhone = clean(cursor.getString(0));
                        if (!targetDigits.equals(normalizePhoneDigits(boundPhone))) continue;
                        removedBindings.add(new BindingRecord(
                                boundPhone, normalizeBindingSource(cursor.getString(1)),
                                clean(cursor.getString(2))));
                    }
                }
                long now = Math.max(1L, System.currentTimeMillis());
                for (BindingRecord removed : removedBindings) {
                    ArrayList<String> identities = new ArrayList<>();
                    try (Cursor cursor = db.query(
                            ExpressDatabase.AUTOMATIC_OBSERVATION_TABLE,
                            new String[]{"normalized_waybill"},
                            "binding_source=? AND binding_generation=?",
                            new String[]{removed.source, removed.generation},
                            null, null, null)) {
                        while (cursor.moveToNext()) {
                            String normalized = clean(cursor.getString(0));
                            if (!normalized.isEmpty() && !identities.contains(normalized)) {
                                identities.add(normalized);
                            }
                        }
                    }
                    db.delete(ExpressDatabase.AUTOMATIC_OBSERVATION_TABLE,
                            "binding_source=? AND binding_generation=?",
                            new String[]{removed.source, removed.generation});
                    for (String normalized : identities) {
                        insertUnboundPhoneAssociation(
                                db, normalized, removed.source, targetDigits);
                    }
                    db.delete(ExpressDatabase.KUAIDI100_PENDING_TABLE,
                            "LOWER(binding_source)=? AND phone=?",
                            new String[]{removed.source, removed.phone});

                    ArrayList<AutomaticOwnershipState> invalidated = new ArrayList<>();
                    try (Cursor cursor = db.query(
                            ExpressDatabase.AUTOMATIC_OWNERSHIP_TABLE, null,
                            "owner_binding_generation=?",
                            new String[]{removed.generation}, null, null, null)) {
                        while (cursor.moveToNext()) {
                            invalidated.add(ExpressRepositoryOwnership.automaticOwnershipState(cursor));
                        }
                    }
                    for (AutomaticOwnershipState state : invalidated) {
                        ExpressItem owner = findRaw(db, state.ownerRowId);
                        if (owner == null) continue;
                        ExpressItem previous = projectTimelineAuthorities(owner);
                        AutomaticObservation next = ExpressRepositoryProviders.latestQualifiedObservation(
                                db, state.normalizedWaybill,
                                state.ownerProvider, state.ownerBindingGeneration);
                        long presentedRowId = state.ownerRowId;
                        if (next == null) {
                            ExpressRepositoryOwnership.putAutomaticOwnership(
                                    db, state.normalizedWaybill, "", "", "",
                                    state.ownerRowId, state.claimedAt,
                                    state.lastObservedAt, 0, "binding_invalidated",
                                    state.cooldownUntil, state.displayFrozen,
                                    ExpressRepositoryOwnership.ownerRecordKey(db, state));
                        } else {
                            long rowId = materializeAutomaticPackage(
                                    db, handoffTarget(db, owner, next), next.result, next.phone,
                                    next.packageOwner, now, false);
                            boolean frozen = AutomaticOwnershipPolicy.isJingDongSource(
                                    next.result.sourceProvider)
                                    && next.result.semantic == StatusSemantic.COMPLETED;
                            ExpressRepositoryOwnership.putAutomaticOwnership(
                                    db, state.normalizedWaybill, next.provider,
                                    next.phone, next.bindingGeneration, rowId,
                                    now, next.observedAt, 0, "", state.cooldownUntil,
                                    frozen, next.recordKey);
                            // 4039 review (2026-12-08), identity change: the same row under another binding, or
                            // another record's row.
                            releaseSigningHoldOnIdentityChange(db, owner, rowId);
                            presentedRowId = rowId;
                        }
                        changes.add(new ExpressItem[]{previous,
                                projectTimelineAuthorities(findRaw(db, presentedRowId))});
                    }
                    db.delete(ExpressDatabase.PHONE_TABLE,
                            "phone=? AND LOWER(sync_status)=?",
                            new String[]{removed.phone, removed.source});
                }
                for (ExpressItem[] change : changes) change[1] = stageNotification(db, change[0], change[1]);
                db.setTransactionSuccessful();
            } finally {
                db.endTransaction();
            }
        }
        publishChange();
    }

    private static final class BindingRecord {
        final String phone;
        final String source;
        final String generation;

        BindingRecord(String phone, String source, String generation) {
            this.phone = clean(phone);
            this.source = normalizeBindingSource(source);
            this.generation = clean(generation);
        }
    }

    static boolean isAutomaticAccountOwner(String owner) {
        String source = ExpressSourcePolicy.source(owner);
        return ExpressSourcePolicy.SOURCE_INTERFACE5.equals(source)
                || ExpressSourcePolicy.SOURCE_INTERFACE6.equals(source)
                || ExpressSourcePolicy.SOURCE_INTERFACE5_JD.equals(source)
                || ExpressSourcePolicy.SOURCE_LEGACY_ACCOUNT_ORDER.equals(source)
                || ExpressSourcePolicy.SOURCE_DISCOVERY.equals(source);
    }

    static boolean rejectsUnboundAutomaticWrite(
            SQLiteDatabase db, String normalizedWaybill,
            String bindingSource, String phone) {
        if (!hasUnboundPhoneAssociation(
                db, normalizedWaybill, bindingSource)) return false;
        String candidate = normalizePhoneDigits(phone);
        if (candidate.isEmpty()) return true;
        try (Cursor cursor = db.query(
                ExpressDatabase.PHONE_TABLE, new String[]{"phone"},
                "LOWER(sync_status)=?",
                new String[]{normalizeBindingSource(bindingSource)},
                null, null, null)) {
            while (cursor.moveToNext()) {
                if (candidate.equals(normalizePhoneDigits(cursor.getString(0)))) return false;
            }
        }
        return true;
    }

    private static boolean hasUnboundPhoneAssociation(
            SQLiteDatabase db, String normalizedWaybill, String bindingSource) {
        if (normalizedWaybill == null || normalizedWaybill.isEmpty()) return false;
        try (Cursor cursor = db.query(
                ExpressDatabase.UNBOUND_ASSOCIATION_TABLE,
                new String[]{"waybill_hash"},
                "waybill_hash=? AND binding_source=?",
                new String[]{waybillHash(normalizedWaybill),
                        normalizeBindingSource(bindingSource)},
                null, null, null, "1")) {
            return cursor.moveToFirst();
        }
    }

    private void normalizeLocalIcons() {
        if (context.getSharedPreferences(MIGRATION_PREFS, 0)
                .getBoolean(ICON_MIGRATION, false)) return;
        SQLiteDatabase db = database();
        db.beginTransaction();
        try {
            try (Cursor cursor = db.query(ExpressDatabase.EXPRESS_TABLE,
                    new String[]{"_id", "cpCode", "cpName", "data2"},
                    null, null, null, null, null)) {
                while (cursor.moveToNext()) {
                    String expected = CarrierRegistry.localIconUri(
                            context, cursor.getString(1), cursor.getString(2));
                    if (expected.equals(clean(cursor.getString(3)))) continue;
                    ContentValues values = new ContentValues();
                    values.put("data2", expected);
                    db.update(ExpressDatabase.EXPRESS_TABLE, values,
                            "_id=?", new String[]{Long.toString(cursor.getLong(0))});
                }
            }
            db.setTransactionSuccessful();
        } finally {
            db.endTransaction();
        }
        context.getSharedPreferences(MIGRATION_PREFS, 0).edit()
                .putBoolean(ICON_MIGRATION, true).apply();
    }

    /** Backfills the canonical projection without deleting or merging existing source rows. */
    private void migrateCanonicalRows() {
        SQLiteDatabase db = database();
        db.beginTransaction();
        try (Cursor cursor = db.query(
                ExpressDatabase.EXPRESS_TABLE, null, null, null, null, null, null)) {
            while (cursor.moveToNext()) {
                long rowId = number(cursor, "_id");
                String waybill = text(cursor, "mailNo");
                String source = ExpressSourcePolicy.source(text(cursor, "fromCp"));
                String owner = text(cursor, "stateOwner");
                if (owner.isEmpty() && !ExpressSourcePolicy.SOURCE_DISCOVERY.equals(source)) {
                    owner = source;
                } else if (!owner.isEmpty()) {
                    owner = ExpressSourcePolicy.source(owner);
                }
                boolean discoveryOnly = ExpressSourcePolicy.SOURCE_DISCOVERY.equals(source)
                        && (owner.isEmpty()
                        || ExpressSourcePolicy.SOURCE_DISCOVERY.equals(owner));
                if (discoveryOnly) owner = "";
                String detail = text(cursor, "lastLogisticDetail");
                StatusSemantic semantic = discoveryOnly ? StatusSemantic.UNKNOWN
                        : ExpressStatusNormalizer.normalize(
                                owner.isEmpty() ? source : owner,
                                text(cursor, "logsiticsStatus"),
                                text(cursor, "logisticsStatusDesc"),
                                detail);
                boolean placeholderDetail = ExpressStatusNormalizer
                        .isHeadlinePlaceholder(detail, semantic);
                ExpressTimeline.Track recovered = placeholderDetail
                        ? ExpressTimeline.latestMeaningful(
                                text(cursor, "packageDyn"), semantic) : null;
                if (recovered != null) detail = recovered.detail;
                long eventTime = number(cursor, "statusEventTime");
                if (discoveryOnly) {
                    eventTime = 0L;
                } else if (eventTime <= 0L) {
                    eventTime = ExpressSourcePolicy.parseEventTime(
                            text(cursor, "logisticsGmtModified"));
                }
                String detailUrl = ExpressSourcePolicy.selectDetailUrl(
                        "", text(cursor, "moreInfoUrl"));
                String routeOwner = detailUrl.isEmpty() ? "" : text(cursor, "routeOwner");
                if (!detailUrl.isEmpty() && routeOwner.isEmpty()) {
                    routeOwner = ExpressSourcePolicy.SOURCE_DISCOVERY.equals(source)
                            ? ExpressSourcePolicy.SOURCE_DISCOVERY : source;
                }

                ContentValues values = new ContentValues();
                values.put("normalizedMailNo", ExpressSourcePolicy.normalizeWaybill(waybill));
                values.put("fromCp", source);
                values.put("stateOwner", owner);
                values.put("logsiticsStatus", semantic.storageCode);
                values.put("logisticsStatusDesc", discoveryOnly ? ""
                        : semantic == StatusSemantic.UNKNOWN
                        ? text(cursor, "logisticsStatusDesc") : semantic.label);
                values.put("statusEventTime", eventTime);
                values.put("cpName", CarrierRegistry.companyName(
                        text(cursor, "cpCode"), text(cursor, "cpName")));
                if (discoveryOnly || placeholderDetail) {
                    values.put("lastLogisticDetail", recovered == null ? "" : detail);
                    values.put("logisticsGmtModified", recovered == null ? "" : recovered.time);
                }
                if (discoveryOnly) {
                    values.put("packageDyn", "");
                }
                values.put("moreInfoUrl", detailUrl);
                values.put("routeOwner", routeOwner);
                long updatedAt = number(cursor, "updatedAt");
                values.put("updatedAt", updatedAt > 0L ? updatedAt : eventTime);
                db.update(ExpressDatabase.EXPRESS_TABLE, values, "_id=?",
                        new String[]{Long.toString(rowId)});
            }
            db.setTransactionSuccessful();
        } finally {
            db.endTransaction();
        }
    }

    /** Replaces legacy credential-bearing Cainiao URLs with an opaque route plus encrypted key. */
    private boolean migrateRouteCredentials() {
        boolean completed = true;
        SQLiteDatabase db = database();
        db.beginTransaction();
        try (Cursor cursor = db.query(
                ExpressDatabase.EXPRESS_TABLE, null, null, null, null, null, null)) {
            while (cursor.moveToNext()) {
                long rowId = number(cursor, "_id");
                String route = text(cursor, "moreInfoUrl");
                String routeInterface = text(cursor, "routeInterface");
                String storedRouteCredential = text(cursor, "routeCredential");
                EncryptedExpressFields.Result decodedRouteCredential =
                        EncryptedExpressFields.tryDecode("row:" + rowId, storedRouteCredential);
                if (!decodedRouteCredential.available) {
                    completed = false;
                    continue;
                }
                String routeCredential = decodedRouteCredential.value;
                if (CainiaoRoute.isLegacyCredentialedUrl(route)) {
                    if (routeInterface.isEmpty()) {
                        routeInterface = CainiaoRoute.interfaceFromLegacyUrl(route);
                    }
                    // Legacy builds stored the full provider URL in this plaintext column.
                    // Move the exact route into the encrypted field even if an older build had
                    // separately cached only its secretKey there.
                    routeCredential = route;
                    route = CainiaoRoute.token(routeInterface);
                } else if (CainiaoRoute.isToken(route) && routeInterface.isEmpty()) {
                    routeInterface = CainiaoRoute.interfaceFromToken(route);
                }
                ContentValues values = new ContentValues();
                values.put("moreInfoUrl", route);
                values.put("routeInterface", routeInterface);
                EncryptedExpressFields.Result encryptedRouteCredential =
                        EncryptedExpressFields.tryEncode(routeCredential);
                if (!encryptedRouteCredential.available) {
                    completed = false;
                    continue;
                }
                values.put("routeCredential", encryptedRouteCredential.value);
                db.update(ExpressDatabase.EXPRESS_TABLE, values, "_id=?",
                        new String[]{Long.toString(rowId)});
            }
            db.setTransactionSuccessful();
        } finally {
            db.endTransaction();
        }
        return completed;
    }

    /** Resolve legacy source/manual presentation before any refresh can advance updatedAt. */
    private void initializeSignedRetentionAnchors() {
        SQLiteDatabase db = database();
        db.beginTransaction();
        try (Cursor cursor = db.query(ExpressDatabase.EXPRESS_TABLE, null,
                "COALESCE(signedRetainedAt,0)=0 AND canShow=1 AND isDeleted=0",
                null, null, null, null)) {
            long now = System.currentTimeMillis();
            while (cursor.moveToNext()) anchorSignedRetention(db, read(cursor), now);
            db.setTransactionSuccessful();
        } finally {
            db.endTransaction();
        }
    }

    ExpressItem anchorSignedRetention(
            SQLiteDatabase db, ExpressItem item, long now) {
        if (item == null || item.signedRetainedAt > 0L
                || item.semantic != StatusSemantic.COMPLETED) return item;
        ExpressItem anchorSubject = item;
        if (item.rowId > 0L && isCainiaoV5Automatic(item)) {
            ExpressItem raw = findManualOwner(db, item.rowId);
            CainiaoFirstHeadlineFlag flag = raw == null
                    ? null : ExpressRepositoryProviders.cainiaoFirstHeadlineFlag(db, raw, null);
            if (flag != null && "lagging_accepted".equals(flag.mode)
                    && flag.matches(item.latestTime, item.latestDetail)
                    && !ExpressRepositoryProviders.sourceOwnsHeadline(raw, flag)) {
                anchorSubject = item.withHeadline(item.latestDetail, "");
            }
        }
        long anchor = ExpressLifecycleTimes.signedAt(anchorSubject, null, now);
        if (anchor <= 0L) anchor = Math.max(1L, now);
        ContentValues values = new ContentValues();
        values.put("signedRetainedAt", anchor);
        int changed = db.update(ExpressDatabase.EXPRESS_TABLE, values,
                "_id=? AND COALESCE(signedRetainedAt,0)=0",
                new String[]{Long.toString(item.rowId)});
        if (changed == 0) {
            try (Cursor cursor = db.query(ExpressDatabase.EXPRESS_TABLE,
                    new String[]{"signedRetainedAt"}, "_id=?",
                    new String[]{Long.toString(item.rowId)}, null, null, null)) {
                if (!cursor.moveToFirst()) return item;
                anchor = cursor.getLong(0);
            }
        }
        return item.withSignedRetainedAt(anchor);
    }

    ExpressItem stageNotification(SQLiteDatabase db, ExpressItem previous, ExpressItem current) {
        return this.notificationsOperations.stageNotification(db, previous, current);
    }

    ExpressItem stageNotification(SQLiteDatabase db, ExpressItem previous, ExpressItem current,
            ExpressItem merged, Map<String, ExpressQueryResult> storedBefore) {
        return this.notificationsOperations.stageNotification(db, previous, current, merged, storedBefore);
    }

    ExpressItem stageNotification(SQLiteDatabase db, ExpressItem previous, ExpressItem current,
            ExpressItem merged, Map<String, ExpressQueryResult> storedBefore, ExpressItem persistedBefore) {
        return this.notificationsOperations.stageNotification(db, previous, current, merged, storedBefore, persistedBefore);
    }

    void releaseSigningHoldOnIdentityChange(SQLiteDatabase db, ExpressItem from, long toRowId) {
        this.notificationsOperations.releaseSigningHoldOnIdentityChange(db, from, toRowId);
    }

    void releaseListedSigningHolds(SQLiteDatabase db, String normalizedWaybill, long ownerRowId) {
        this.notificationsOperations.releaseListedSigningHolds(db, normalizedWaybill, ownerRowId);
    }

    private static JSONObject signingHold(SQLiteDatabase db, long rowId, String token) {
        return ExpressRepositoryNotifications.signingHold(db, rowId, token);
    }

    boolean countSigningRefresh(long rowId, String startedUnder) {
        return this.notificationsOperations.countSigningRefresh(rowId, startedUnder);
    }

    public void recordSigningRefreshUnsent(ExpressItem row) {
        this.notificationsOperations.recordSigningRefreshUnsent(row);
    }

    void publishChange() {
        this.notificationsOperations.publishChange();
    }

    public void publishAccountPhase() {
        this.notificationsOperations.publishAccountPhase();
    }

    private void finishChangeBatch() {
        this.notificationsOperations.finishChangeBatch();
    }

    public void replayPendingNotifications() {
        this.notificationsOperations.replayPendingNotifications();
    }

    public void requestPendingNotificationReplay() {
        this.notificationsOperations.requestPendingNotificationReplay();
    }

    public void reconcileLiveNotifications() {
        this.notificationsOperations.reconcileLiveNotifications();
    }

    public void replayStatusAlignmentNotification(ExpressItem row) {
        this.notificationsOperations.replayStatusAlignmentNotification(row);
    }

    /** What a replay does with a signing event: post a card with its semantic, wait, or retire it unposted. */
    static final class SigningDecision {
        static final SigningDecision WAIT = new SigningDecision(null, StatusSemantic.UNKNOWN, false);
        static final SigningDecision RETIRE = new SigningDecision(null, StatusSemantic.UNKNOWN, true);
        final ExpressItem card;
        final StatusSemantic semantic;
        final boolean retire;

        private SigningDecision(ExpressItem card, StatusSemantic semantic, boolean retire) {
            this.card = card;
            this.semantic = semantic;
            this.retire = retire;
        }

        static SigningDecision post(ExpressItem card, StatusSemantic semantic) {
            return new SigningDecision(card, semantic, false);
        }
    }

    public synchronized boolean signingAwaitsNode(ExpressItem row) {
        return this.notificationsOperations.signingAwaitsNode(row);
    }

    public long invalidationVersion() {
        return invalidationVersion;
    }

    void emitInvalidation() {
        emitInvalidation(false);
    }

    void emitInvalidation(boolean replayNotifications) {
        synchronized (this) { invalidationVersion++; }
        context.sendBroadcast(new Intent(ACTION_CHANGED).setPackage(context.getPackageName()));
        // Every committed list checks whether status, headline and detail need alignment.
        me.pipi.deliveries.background.ExpressStatusAlignment.listChanged(context);
        reconcilePublication(replayNotifications, true);
    }

    void reconcilePublication(boolean replayNotifications, boolean refreshWidgets) {
        // The durable outbox and startup replay retain notification recovery if this process exits.
        // Rendering or delivering notifications must not hold the committing caller's local queue.
        publicationWorker.execute(() -> {
            try { reconcileLiveNotifications(); }
            catch (RuntimeException failure) {
                android.util.Log.w("ExpressRepository", "Live notification reconciliation remains pending: "
                        + failure.getClass().getSimpleName());
            }
            if (replayNotifications) {
                try { replayPendingNotifications(); }
                catch (RuntimeException failure) {
                    android.util.Log.w("ExpressRepository", "Notification replay remains pending: "
                            + failure.getClass().getSimpleName());
                }
            }
            if (refreshWidgets) {
                try { ExpressWidgetProvider.refreshAll(context); }
                catch (RuntimeException failure) {
                    android.util.Log.w("ExpressRepository", "Widget refresh could not complete: "
                            + failure.getClass().getSimpleName());
                }
            }
        });
    }

    public void awaitPendingPublications(long timeoutMillis) {
        if (timeoutMillis <= 0L) return;
        java.util.concurrent.CountDownLatch barrier = new java.util.concurrent.CountDownLatch(1);
        try {
            publicationWorker.execute(barrier::countDown);
            barrier.await(timeoutMillis, java.util.concurrent.TimeUnit.MILLISECONDS);
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
        } catch (RuntimeException unavailable) {
            android.util.Log.w("ExpressRepository", "Publication barrier unavailable: "
                    + unavailable.getClass().getSimpleName());
        }
    }

    static int visibleStatusRank(StatusSemantic semantic) {
        return ExpressRepositoryList.visibleStatusRank(semantic);
    }

    ExpressItem read(Cursor cursor) {
        return this.listOperations.read(cursor);
    }

    ExpressItem readRaw(Cursor cursor) {
        return this.listOperations.readRaw(cursor);
    }

    ExpressItem readRaw(Cursor cursor, OrderProjection projection) {
        return this.listOperations.readRaw(cursor, projection);
    }

    ExpressItem readRaw(Cursor cursor, OrderProjection projection, boolean forHome,
            boolean omitAuditRoutes) {
        return this.listOperations.readRaw(cursor, projection, forHome, omitAuditRoutes);
    }

    ExpressItem readRaw(
            SQLiteDatabase db,
            Cursor cursor,
            OrderProjection projection,
            boolean forHome,
            boolean omitAuditRoutes) {
        return this.listOperations.readRaw(db, cursor, projection, forHome, omitAuditRoutes);
    }

    ExpressItem projectManualTimeline(ExpressItem owner) {
        return this.attributionOperations.projectManualTimeline(owner);
    }

    private TimelineProjection projectManualTimelineProjection(ExpressItem owner) {
        return this.attributionOperations.projectManualTimelineProjection(owner);
    }

    ExpressItem projectTimelineAuthorities(ExpressItem owner) {
        return this.attributionOperations.projectTimelineAuthorities(owner);
    }

    TimelineProjection projectTimelineProjection(ExpressItem owner) {
        return this.attributionOperations.projectTimelineProjection(owner);
    }

    TimelineProjection projectTimelineProjection(
            SQLiteDatabase db, ExpressItem owner, VisibleProjectionSidecars sidecars) {
        return this.attributionOperations.projectTimelineProjection(db, owner, sidecars);
    }

    ExpressQueryResult detailQuery(
            SQLiteDatabase db,
            ExpressItem owner,
            Function<String, ExpressQueryResult> byNormalizedWaybill,
            VisibleProjectionSidecars sidecars) {
        return this.attributionOperations.detailQuery(db, owner, byNormalizedWaybill, sidecars);
    }

    ManualTimelineAuthorityPolicy.Candidate selectStatusAuthority(
            ExpressItem owner,
            List<ManualTimelineAuthorityPolicy.Candidate> manual,
            ExpressQueryResult query,
            ManualTimelineAuthorityPolicy.Candidate statusPresentation) {
        return this.attributionOperations.selectStatusAuthority(owner, manual, query, statusPresentation);
    }

    ExpressItem lendingOrderRow(SQLiteDatabase db, String normalized,
            String packageOwner, String recordWaybill) {
        return this.attributionOperations.lendingOrderRow(db, normalized, packageOwner, recordWaybill);
    }

    TimelineProjection projectFrozenTimelineAuthorities(
            SQLiteDatabase db, ExpressItem owner, VisibleProjectionSidecars sidecars) {
        return this.attributionOperations.projectFrozenTimelineAuthorities(db, owner, sidecars);
    }

    static VisibleProjectionSidecars rowProjectionSidecars(SQLiteDatabase db, ExpressItem raw) {
        return ExpressRepositoryList.rowProjectionSidecars(db, raw);
    }

    static final class BoundPhoneEntry {
        final String digits;
        final String generation;

        BoundPhoneEntry(String digits, String generation) {
            this.digits = digits;
            this.generation = generation;
        }
    }

    static final class VisibleProjectionSidecars {
        final Map<String, OrderProjection> orderProjections;
        final Map<String, List<ManualTimelineAuthorityPolicy.Candidate>> manualTimelines;
        final Map<String, ExpressQueryResult> interface5Timelines;
        final Map<String, OwnerAttribution> interface5Owners;
        final Map<String, ExpressQueryResult> interface5Presentations;
        final Map<String, ExpressQueryResult> interface5Packets;
        final Map<Long, CainiaoAlignedBaseline> cainiaoBaselines;
        final Map<Long, CainiaoFirstHeadlineFlag> cainiaoFirstHeadlineFlags;
        final Set<Long> feedStructuredRowIds;
        final Map<String, List<BoundPhoneEntry>> phoneBindingsBySource;
        final Map<String, AutomaticOwnershipState> ownershipByWaybill;
        final Set<Long> frozenOwnerRowIds;
        final boolean fullTablePreloaded;
        final Map<Long, ExpressItem> rawsByRowId = new HashMap<>();
        private Map<String, ExpressQueryResult> qualifiedCarrierStatuses;

        VisibleProjectionSidecars(
                Map<String, OrderProjection> orderProjections,
                Map<String, List<ManualTimelineAuthorityPolicy.Candidate>> manualTimelines,
                Map<String, ExpressQueryResult> interface5Timelines,
                Map<String, OwnerAttribution> interface5Owners,
                Map<String, ExpressQueryResult> interface5Presentations,
                Map<String, ExpressQueryResult> interface5Packets,
                Map<Long, CainiaoAlignedBaseline> cainiaoBaselines,
                Map<Long, CainiaoFirstHeadlineFlag> cainiaoFirstHeadlineFlags,
                Set<Long> feedStructuredRowIds,
                Map<String, List<BoundPhoneEntry>> phoneBindingsBySource,
                Map<String, AutomaticOwnershipState> ownershipByWaybill,
                Set<Long> frozenOwnerRowIds,
                boolean fullTablePreloaded) {
            this.orderProjections = orderProjections;
            this.manualTimelines = manualTimelines;
            this.interface5Timelines = interface5Timelines;
            this.interface5Owners = interface5Owners;
            this.interface5Presentations = interface5Presentations;
            this.interface5Packets = interface5Packets;
            this.cainiaoBaselines = cainiaoBaselines;
            this.cainiaoFirstHeadlineFlags = cainiaoFirstHeadlineFlags;
            this.feedStructuredRowIds = feedStructuredRowIds;
            this.phoneBindingsBySource = phoneBindingsBySource;
            this.ownershipByWaybill = ownershipByWaybill;
            this.frozenOwnerRowIds = frozenOwnerRowIds;
            this.fullTablePreloaded = fullTablePreloaded;
        }

        String bindingGeneration(SQLiteDatabase db, String phone, String bindingSource) {
            if (!fullTablePreloaded) return ExpressRepository.bindingGeneration(db, phone, bindingSource);
            String target = normalizePhoneDigits(phone);
            if (target.isEmpty()) return "";
            List<BoundPhoneEntry> entries = phoneBindingsBySource.get(normalizeBindingSource(bindingSource));
            if (entries == null || entries.isEmpty()) return "";
            String suffix = "";
            int suffixCount = 0;
            for (BoundPhoneEntry entry : entries) {
                if (target.equals(entry.digits)) return entry.generation;
                if (target.length() >= 4 && entry.digits.endsWith(target)) {
                    suffix = entry.generation;
                    suffixCount++;
                }
            }
            return suffixCount == 1 ? suffix : "";
        }

        String automaticIdentity(String waybill, String packageOwner) {
            String sourceIdentity = ExpressSourcePolicy.normalizeWaybill(waybill);
            if (sourceIdentity.isEmpty()) return "";
            if (!ExpressSourcePolicy.isAccountOrderOwner(packageOwner)) return sourceIdentity;
            OrderProjection projection = orderProjections.getOrDefault(
                    ExpressRepositoryAttribution.orderProjectionKey(waybill, ExpressSourcePolicy.bindingSourceForOwner(packageOwner)),
                    OrderProjection.EMPTY);
            String projected = ExpressSourcePolicy.normalizeWaybill(projection.waybill);
            return projected.isEmpty() ? sourceIdentity : projected;
        }

        boolean isDisplayFrozen(SQLiteDatabase db, long ownerRowId) {
            if (ownerRowId <= 0L) return false;
            if (fullTablePreloaded) return frozenOwnerRowIds.contains(ownerRowId);
            return ExpressRepositoryOwnership.isAutomaticDisplayFrozen(db, ownerRowId);
        }

        ExpressQueryResult qualifiedCarrierStatus(
                SQLiteDatabase db, String waybill, String ownerProvider, String bindingGeneration) {
            if (qualifiedCarrierStatuses == null) {
                qualifiedCarrierStatuses = new HashMap<>();
                Set<String> seenKeys = new HashSet<>();
                try (Cursor cursor = db.query(
                        ExpressDatabase.AUTOMATIC_OBSERVATION_TABLE, null,
                        "qualified=1 AND normalized_waybill=record_key",
                        null, null, null, "observed_at DESC")) {
                    while (cursor.moveToNext()) {
                        String key = text(cursor, "normalized_waybill") + '\u0000'
                                + text(cursor, "owner_provider") + '\u0000'
                                + text(cursor, "binding_generation");
                        if (!seenKeys.add(key)) continue;
                        if (ExpressSourcePolicy.isAccountOrderOwner(text(cursor, "package_owner"))) {
                            continue;
                        }
                        AutomaticObservation observation = ExpressRepositoryProviders.automaticObservation(cursor, false);
                        if (ManualTimelineAuthorityPolicy.hasStructuredStatus(observation.result)) {
                            qualifiedCarrierStatuses.put(key, observation.result);
                        }
                    }
                }
            }
            return qualifiedCarrierStatuses.get(
                    waybill + '\u0000' + ownerProvider + '\u0000' + bindingGeneration);
        }
    }

    public static boolean isCainiaoV5Automatic(ExpressItem row) {
        return ExpressRepositoryProviders.isCainiaoV5Automatic(row);
    }

    static final class CainiaoAlignedBaseline {
        final String normalizedWaybill;
        final String bindingGeneration;
        final StatusSemantic semantic;
        final String statusDescription;
        final long statusEventTime;
        final String latestDetail;
        final String latestTime;
        final String tracksJson;
        final WorkerStatusProjection workerStatus;

        CainiaoAlignedBaseline(String normalizedWaybill, String bindingGeneration,
                StatusSemantic semantic, String statusDescription, long statusEventTime,
                String latestDetail, String latestTime, String tracksJson,
                WorkerStatusProjection workerStatus) {
            this.normalizedWaybill = normalizedWaybill;
            this.bindingGeneration = bindingGeneration;
            this.semantic = semantic;
            this.statusDescription = statusDescription;
            this.statusEventTime = statusEventTime;
            this.latestDetail = latestDetail;
            this.latestTime = latestTime;
            this.tracksJson = tracksJson;
            this.workerStatus = workerStatus;
        }

        String encode() {
            try {
                return new JSONObject()
                        .put("waybill", normalizedWaybill)
                        .put("generation", bindingGeneration)
                        .put("semantic", semantic.name())
                        .put("statusDescription", statusDescription)
                        .put("statusEventTime", statusEventTime)
                        .put("latestDetail", latestDetail)
                        .put("latestTime", latestTime)
                        .put("tracksJson", WorkerStatusProjection.attach(tracksJson, workerStatus))
                        .toString();
            } catch (org.json.JSONException impossible) {
                throw new IllegalStateException(impossible);
            }
        }

        static CainiaoAlignedBaseline decode(String rawValue) {
            if (rawValue == null || rawValue.isEmpty()) return null;
            try {
                JSONObject json = new JSONObject(rawValue);
                StatusSemantic semantic = StatusSemantic.valueOf(json.optString("semantic", "UNKNOWN"));
                if (semantic == StatusSemantic.UNKNOWN || semantic == StatusSemantic.CANCELLED) return null;
                String tracksJson = clean(json.optString("tracksJson", "[]"));
                if (tracksJson.isEmpty()) tracksJson = "[]";
                return new CainiaoAlignedBaseline(
                        clean(json.optString("waybill")),
                        clean(json.optString("generation")),
                        semantic,
                        clean(json.optString("statusDescription")),
                        Math.max(0L, json.optLong("statusEventTime", 0L)),
                        clean(json.optString("latestDetail")),
                        clean(json.optString("latestTime")),
                        tracksJson,
                        WorkerStatusProjection.cached(tracksJson));
            } catch (Exception invalid) {
                return null;
            }
        }
    }

    static final class CainiaoFirstHeadlineFlag {
        final String normalizedWaybill;
        final String mode;
        final String time;
        final String detail;
        final long epochMillis;

        CainiaoFirstHeadlineFlag(String normalizedWaybill, String mode, String time, String detail) {
            this.normalizedWaybill = clean(normalizedWaybill);
            this.mode = clean(mode);
            this.time = clean(time);
            this.detail = clean(detail);
            this.epochMillis = ExpressSourcePolicy.parseEventTime(this.time);
        }

        boolean matches(String candidateTime, String candidateDetail) {
            if (!detail.equals(clean(candidateDetail))) return false;
            String cleanTime = clean(candidateTime);
            if (time.equals(cleanTime)) return true;
            long candidateEpoch = ExpressSourcePolicy.parseEventTime(cleanTime);
            return epochMillis > 0L && candidateEpoch == epochMillis;
        }

        String encode() {
            try {
                return new JSONObject()
                        .put("waybill", normalizedWaybill)
                        .put("mode", mode)
                        .put("time", time)
                        .put("detail", detail)
                        .toString();
            } catch (org.json.JSONException impossible) {
                throw new IllegalStateException(impossible);
            }
        }

        static CainiaoFirstHeadlineFlag decode(String rawValue) {
            if (rawValue == null || rawValue.isEmpty()) return null;
            try {
                JSONObject json = new JSONObject(rawValue);
                String mode = clean(json.optString("mode"));
                if (!"lagging_accepted".equals(mode) && !"suppressed".equals(mode)) return null;
                String detail = clean(json.optString("detail"));
                String time = clean(json.optString("time"));
                if (detail.isEmpty() || time.isEmpty()) return null;
                return new CainiaoFirstHeadlineFlag(
                        clean(json.optString("waybill")), mode, time, detail);
            } catch (Exception invalid) {
                return null;
            }
        }
    }

    void reconcileCainiaoFirstHeadlineAfterDetailWrite(
            SQLiteDatabase db, ExpressItem owner) {
        this.providersOperations.reconcileCainiaoFirstHeadlineAfterDetailWrite(db, owner);
    }

    ExpressItem suppressRejectedCainiaoFirstHeadline(
            SQLiteDatabase db, ExpressItem raw, ExpressItem presented, VisibleProjectionSidecars sidecars) {
        return this.providersOperations.suppressRejectedCainiaoFirstHeadline(db, raw, presented, sidecars);
    }

    ExpressItem displayedItemReadOnly(SQLiteDatabase db, ExpressItem raw) {
        return this.providersOperations.displayedItemReadOnly(db, raw);
    }

    ExpressItem projectDisplayItem(SQLiteDatabase db, ExpressItem raw) {
        return this.providersOperations.projectDisplayItem(db, raw);
    }

    ExpressItem previousAutomaticPresentation(SQLiteDatabase db, ExpressItem raw) {
        return this.providersOperations.previousAutomaticPresentation(db, raw);
    }

    ExpressItem currentAutomaticPresentation(SQLiteDatabase db, ExpressItem raw) {
        return this.providersOperations.currentAutomaticPresentation(db, raw);
    }

    ExpressItem holdCainiaoAlignedBaseline(
            SQLiteDatabase db, ExpressItem raw, ExpressItem aligned, VisibleProjectionSidecars sidecars) {
        return this.providersOperations.holdCainiaoAlignedBaseline(db, raw, aligned, sidecars);
    }

    public synchronized boolean cainiaoHasTrajectoryGap(ExpressItem row) {
        return this.providersOperations.cainiaoHasTrajectoryGap(row);
    }

    void snapshotCainiaoBaselineIfAligned(SQLiteDatabase db, ExpressItem raw) {
        this.providersOperations.snapshotCainiaoBaselineIfAligned(db, raw);
    }

    void refreshCainiaoBaselineIfAligned(SQLiteDatabase db, ExpressItem raw) {
        this.providersOperations.refreshCainiaoBaselineIfAligned(db, raw);
    }

    public static final class CainiaoSupplementClaim {
        public final ExpressItem owner;
        public final String bindingGeneration;
        public final String fingerprint;
        public final String tupleKey;
        public final boolean forced;

        CainiaoSupplementClaim(ExpressItem owner, String bindingGeneration,
                String fingerprint, String tupleKey, boolean forced) {
            this.owner = owner;
            this.bindingGeneration = bindingGeneration;
            this.fingerprint = fingerprint;
            this.tupleKey = tupleKey;
            this.forced = forced;
        }
    }

    public synchronized CainiaoSupplementClaim claimCainiaoSupplement(
            ExpressItem row, boolean cainiaoListUpdated, long now) {
        return this.providersOperations.claimCainiaoSupplement(row, cainiaoListUpdated, now);
    }

    public synchronized void recordCainiaoSupplementResult(
            CainiaoSupplementClaim claim, String result, long now) {
        this.providersOperations.recordCainiaoSupplementResult(claim, result, now);
    }

    static long cainiaoSupplementIntervalMs(String result, int consecutiveFailures) {
        return ExpressRepositoryProviders.cainiaoSupplementIntervalMs(result, consecutiveFailures);
    }

    static ExpressItem projectManualTimeline(
            ExpressItem owner, ManualTimelineAuthorityPolicy.Candidate authority) {
        return ExpressRepositoryAttribution.projectManualTimeline(owner, authority);
    }

    static ExpressItem projectManualTimeline(
            ExpressItem owner, ManualTimelineAuthorityPolicy.Candidate authority,
            ManualTimelineAuthorityPolicy.Candidate structuredTerminalAuthority) {
        return ExpressRepositoryAttribution.projectManualTimeline(owner, authority, structuredTerminalAuthority);
    }

    private static TimelineProjection projectManualTimelineProjection(
            ExpressItem owner, ManualTimelineAuthorityPolicy.Candidate authority,
            ManualTimelineAuthorityPolicy.Candidate structuredTerminalAuthority,
            ManualTimelineAuthorityPolicy.Candidate statusPresentation) {
        return ExpressRepositoryAttribution.projectManualTimelineProjection(owner, authority, structuredTerminalAuthority, statusPresentation);
    }

    static boolean sameOwnerIdentity(ExpressItem current, ExpressItem expected) {
        return ExpressRepositoryAttribution.sameOwnerIdentity(current, expected);
    }

    static boolean shouldPersistSourceProvider(
            String incomingOwner, boolean authorizedAccountWrite, String sourceProvider) {
        return ExpressRepositoryAttribution.shouldPersistSourceProvider(incomingOwner, authorizedAccountWrite, sourceProvider);
    }

    public synchronized OrderProjectionRetryState orderProjectionRetryState(
            ExpressItem expectedOwner) {
        return this.routesOperations.orderProjectionRetryState(expectedOwner);
    }

    public synchronized void recordOrderProjectionFailure(
            ExpressItem expectedOwner, long failedAt, String routeFingerprint) {
        this.routesOperations.recordOrderProjectionFailure(expectedOwner, failedAt, routeFingerprint);
    }

    public static final class OrderProjectionRetryState {
        static final OrderProjectionRetryState EMPTY =
                new OrderProjectionRetryState(0L, "");
        public final long failedAt;
        public final String routeFingerprint;

        OrderProjectionRetryState(long failedAt, String routeFingerprint) {
            this.failedAt = failedAt;
            this.routeFingerprint = clean(routeFingerprint);
        }
    }

    public boolean saveOrderProjection(
            ExpressItem expectedOwner, String bindingSource, String displayWaybill,
            String companyName) {
        return this.routesOperations.saveOrderProjection(expectedOwner, bindingSource, displayWaybill, companyName);
    }

    public boolean saveOrderProjection(
            ExpressItem expectedOwner, String bindingSource, String displayWaybill,
            String companyName, ExpressQueryCancellation cancellation) {
        return this.routesOperations.saveOrderProjection(expectedOwner, bindingSource, displayWaybill, companyName, cancellation);
    }

    boolean saveOrderProjection(
            ExpressItem expectedOwner, String bindingSource, String displayWaybill,
            String companyName, boolean publish) {
        return this.routesOperations.saveOrderProjection(expectedOwner, bindingSource, displayWaybill, companyName, publish);
    }

    public static String offTableCarrierName(String companyName) {
        return ExpressRepositoryRoutes.offTableCarrierName(companyName);
    }

    public boolean saveOrderProjectionCarrier(
            ExpressItem expectedOwner, String bindingSource, String projectedWaybill,
            String companyName) {
        return this.routesOperations.saveOrderProjectionCarrier(expectedOwner, bindingSource, projectedWaybill, companyName);
    }

    public boolean saveOrderProjectionExhausted(
            ExpressItem expectedOwner, String bindingSource, String projectedWaybill) {
        return this.routesOperations.saveOrderProjectionExhausted(expectedOwner, bindingSource, projectedWaybill);
    }

    public boolean saveOrderProjectionOffTableCarrier(
            ExpressItem expectedOwner, String bindingSource, String projectedWaybill,
            String offTableName) {
        return this.routesOperations.saveOrderProjectionOffTableCarrier(expectedOwner, bindingSource, projectedWaybill, offTableName);
    }

    public boolean saveRecognizedCarrier(
            ExpressItem expected, CarrierNormalization normalization) {
        return this.routesOperations.saveRecognizedCarrier(expected, normalization);
    }

    OrderProjection orderProjection(String sourceId, String bindingSource) {
        return this.routesOperations.orderProjection(sourceId, bindingSource);
    }

    boolean isAutomaticDisplayFrozen(long ownerRowId) {
        return this.ownershipOperations.isAutomaticDisplayFrozen(ownerRowId);
    }

    static final class AutomaticOwnershipState {
        final String normalizedWaybill;
        final String ownerProvider;
        final String ownerPhone;
        final String ownerBindingGeneration;
        final long ownerRowId;
        final long claimedAt;
        final long lastObservedAt;
        final int missCount;
        final String releaseReason;
        final long cooldownUntil;
        final boolean displayFrozen;
        /** The owning upstream record's own number (an order keeps its order number). */
        final String ownerRecordKey;

        AutomaticOwnershipState(
                String normalizedWaybill, String ownerProvider,
                String ownerPhone, String ownerBindingGeneration, long ownerRowId,
                long claimedAt, long lastObservedAt, int missCount,
                String releaseReason, long cooldownUntil, boolean displayFrozen,
                String ownerRecordKey) {
            this.normalizedWaybill = clean(normalizedWaybill);
            this.ownerProvider = clean(ownerProvider).isEmpty()
                    ? "" : ExpressSourcePolicy.source(ownerProvider);
            this.ownerPhone = clean(ownerPhone);
            this.ownerBindingGeneration = clean(ownerBindingGeneration);
            this.ownerRowId = ownerRowId;
            this.claimedAt = claimedAt;
            this.lastObservedAt = lastObservedAt;
            this.missCount = Math.max(0, missCount);
            this.releaseReason = clean(releaseReason);
            this.cooldownUntil = cooldownUntil;
            this.displayFrozen = displayFrozen;
            this.ownerRecordKey = ExpressSourcePolicy.normalizeWaybill(ownerRecordKey);
        }
    }

    static final class OrderProjection {
        static final OrderProjection EMPTY = new OrderProjection("", "", "");
        final String waybill;
        final String companyName;
        final String tracksJson;

        OrderProjection(String waybill, String companyName, String tracksJson) {
            this.waybill = clean(waybill);
            this.companyName = clean(companyName);
            this.tracksJson = clean(tracksJson);
        }
    }

    static CarrierNormalization carrierNormalization(Cursor cursor) {
        return ExpressRepositoryOwnership.carrierNormalization(cursor);
    }

    static String text(Cursor cursor, String column) {
        int index = cursor.getColumnIndex(column);
        return index < 0 || cursor.isNull(index) ? "" : cursor.getString(index);
    }

    static long number(Cursor cursor, String column) {
        int index = cursor.getColumnIndex(column);
        return index < 0 || cursor.isNull(index) ? 0L : cursor.getLong(index);
    }

    static String clean(String value) {
        return value == null ? "" : value.trim();
    }

    static String normalizeBindingSource(String value) {
        return TimelineSlot.V5_QUERY.equals(TimelineSlot.normalize(value))
                ? "interface5" : "interface6";
    }

    static String preferNonEmpty(String primary, String fallback) {
        String value = clean(primary);
        return value.isEmpty() ? clean(fallback) : value;
    }

    private static void addPhoneCandidate(
            List<String> candidates, Set<String> tails, String phone) {
        String value = clean(phone);
        String digits = value.replaceAll("\\D", "");
        if (digits.length() < 4) return;
        String tail = digits.substring(digits.length() - 4);
        if (tails.add(tail)) candidates.add(value);
    }

    static boolean matchesPhoneAssociation(
            String associatedPhone, String removedPhone, boolean tailIsUnique) {
        String associated = normalizePhoneDigits(associatedPhone);
        String removed = normalizePhoneDigits(removedPhone);
        if (associated.isEmpty() || removed.isEmpty()) return false;
        if (associated.equals(removed)) return true;
        if (!tailIsUnique || associated.length() >= 11 || associated.length() < 4) return false;
        return removed.endsWith(associated.substring(associated.length() - 4));
    }

    private void cleanLegacyHiddenRows() {
        this.retentionOperations.cleanLegacyHiddenRows();
    }

    private static void insertUnboundPhoneAssociation(
            SQLiteDatabase db, String normalizedWaybill,
            String bindingSource, String phone) {
        String normalized = ExpressSourcePolicy.normalizeWaybill(normalizedWaybill);
        String phoneDigits = normalizePhoneDigits(phone);
        if (normalized.isEmpty() || phoneDigits.isEmpty()) return;
        db.execSQL("INSERT OR IGNORE INTO " + ExpressDatabase.UNBOUND_ASSOCIATION_TABLE
                        + "(waybill_hash,binding_source,phone_hash) VALUES(?,?,?)",
                new Object[]{waybillHash(normalized), normalizeBindingSource(bindingSource),
                        phoneAssociationHash(phoneDigits)});
    }

    private static void clearUnboundPhoneAssociations(
            SQLiteDatabase db, String bindingSource, String phone) {
        String digits = normalizePhoneDigits(phone);
        if (digits.isEmpty()) return;
        db.delete(ExpressDatabase.UNBOUND_ASSOCIATION_TABLE,
                "binding_source=? AND phone_hash=?",
                new String[]{normalizeBindingSource(bindingSource),
                        phoneAssociationHash(digits)});
    }

    static String waybillHash(String normalized) {
        try {
            byte[] digest = MessageDigest.getInstance("SHA-256")
                    .digest(clean(normalized).toUpperCase(Locale.ROOT)
                            .getBytes(StandardCharsets.UTF_8));
            return Hex.encodeLower(digest);
        } catch (Exception impossible) {
            throw new IllegalStateException("SHA-256 unavailable", impossible);
        }
    }

    static String phoneAssociationHash(String phone) {
        String digits = normalizePhoneDigits(phone);
        try {
            byte[] digest = MessageDigest.getInstance("SHA-256")
                    .digest(("unbound-phone\u0000" + digits)
                            .getBytes(StandardCharsets.UTF_8));
            return Hex.encodeLower(digest);
        } catch (Exception impossible) {
            throw new IllegalStateException("SHA-256 unavailable", impossible);
        }
    }

    static String normalizePhoneDigits(String phone) {
        String digits = clean(phone).replaceAll("\\D", "");
        if (digits.length() == 13 && digits.startsWith("86")) digits = digits.substring(2);
        return digits;
    }
}

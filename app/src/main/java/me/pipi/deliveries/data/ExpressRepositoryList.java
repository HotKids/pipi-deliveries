package me.pipi.deliveries.data;

import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import me.pipi.deliveries.data.ExpressRepository.AlignmentNode;
import me.pipi.deliveries.data.ExpressRepository.AutomaticOwnershipState;
import me.pipi.deliveries.data.ExpressRepository.BoundPhoneEntry;
import me.pipi.deliveries.data.ExpressRepository.CainiaoAlignedBaseline;
import me.pipi.deliveries.data.ExpressRepository.CainiaoFirstHeadlineFlag;
import me.pipi.deliveries.data.ExpressRepository.HomeRows;
import me.pipi.deliveries.data.ExpressRepository.OrderProjection;
import me.pipi.deliveries.data.ExpressRepository.OwnerAttribution;
import me.pipi.deliveries.data.ExpressRepository.StatusAlignmentProbe;
import me.pipi.deliveries.data.ExpressRepository.TimelineProjection;
import me.pipi.deliveries.data.ExpressRepository.VisibleProjectionSidecars;
import me.pipi.deliveries.data.ExpressRepository.VisibleRow;
import me.pipi.deliveries.model.ExpressItem;
import me.pipi.deliveries.model.ExpressQueryResult;
import me.pipi.deliveries.model.ExpressStatusNormalizer;
import me.pipi.deliveries.model.ExpressTimeline;
import me.pipi.deliveries.model.StatusSemantic;
import me.pipi.deliveries.model.WorkerStatusProjection;
import static me.pipi.deliveries.data.ExpressRepository.LEDGER_CAINIAO_ALIGNED_BASELINE;
import static me.pipi.deliveries.data.ExpressRepository.LEDGER_CAINIAO_FIRST_HEADLINE_FLAG;
import static me.pipi.deliveries.data.ExpressRepository.LEDGER_FEED_STATUS_STRUCTURED;
import static me.pipi.deliveries.data.ExpressRepository.STATUS_ALIGNMENT_MILLIS;
import static me.pipi.deliveries.data.ExpressRepository.STATUS_TIME_FORMATTER;
import static me.pipi.deliveries.data.ExpressRepository.TEMPORARY_REVIEWS_ABSENT;

final class ExpressRepositoryList {
    private final ExpressRepository repo;

    ExpressRepositoryList(ExpressRepository repo) {
        this.repo = repo;
    }

    /** Visible rows projected for one selected account interface. */
    List<ExpressItem> listVisible(String bindingSource) {
        String normalized = ExpressRepository.clean(bindingSource).toLowerCase(Locale.ROOT);
        if (!repo.sideReadReady) {
            synchronized (repo) {
                repo.database();
            }
        }
        if (repo.canUseSideRead()) {
            SQLiteDatabase writer = repo.helper.openedDatabaseOrNull();
            Map<String, String> selections = ExpressRepository.detailSelectionsSnapshot();
            List<ExpressItem> shared = repo.readSidePool.sharedListVisible(
                    writer, normalized, repo.invalidationVersion, selections);
            if (shared != null) return new ArrayList<>(shared);
            List<ExpressItem> unlocked = repo.readSidePool.computeListVisibleReadOnly(
                    writer, normalized, repo.invalidationVersion, selections,
                    db -> visibleRows(db, normalized, true));
            if (unlocked != null) return new ArrayList<>(unlocked);
        }
        synchronized (repo) {
            SQLiteDatabase db = repo.database();
            if (!Boolean.TRUE.equals(TEMPORARY_REVIEWS_ABSENT.get())) {
                Map<String, String> selections = ExpressRepository.detailSelectionsSnapshot();
                List<ExpressItem> shared = repo.readSidePool.sharedListVisible(
                        db, normalized, repo.invalidationVersion, selections);
                if (shared != null) return new ArrayList<>(shared);
                ExpressReadSidePool.Stamp preStamp = repo.readSidePool.captureStamp(
                        db, normalized, repo.invalidationVersion, selections);
                long startedAtNanos = System.nanoTime();
                List<ExpressItem> computed = visibleRows(db, normalized, true);
                repo.readSidePool.recordLockedComputation(preStamp, startedAtNanos, computed);
                return computed;
            }
            return visibleRows(db, normalized, true);
        }
    }

    /**
     * Home display and its unresolved order projection work. Other consumers must use
     * {@link #listVisible}: non-pending rows in this view may defer their detail route and
     * must not be used to persist route state or start shared background work.
     */
    List<ExpressItem> listVisibleForHome(String bindingSource) {
        return homeRows(bindingSource).visible;
    }

    /** Display-only hidden placeholders keep participating in the same Home projection pass. */
    HomeRows homeRows(String bindingSource) {
        String normalized = ExpressRepository.clean(bindingSource).toLowerCase(Locale.ROOT);
        if (!repo.sideReadReady) {
            synchronized (repo) {
                repo.database();
            }
        }
        if (repo.canUseSideRead()) {
            SQLiteDatabase writer = repo.helper.openedDatabaseOrNull();
            Map<String, String> selections = ExpressRepository.detailSelectionsSnapshot();
            HomeRows shared = repo.readSidePool.sharedHomeRows(
                    writer, normalized, repo.invalidationVersion, selections);
            if (shared != null) {
                return new HomeRows(new ArrayList<>(shared.visible), new ArrayList<>(shared.processing));
            }
            HomeRows unlocked = repo.readSidePool.computeHomeRowsReadOnly(
                    writer, normalized, repo.invalidationVersion, selections,
                    db -> computeHomeRows(db, normalized));
            if (unlocked != null) {
                return new HomeRows(new ArrayList<>(unlocked.visible), new ArrayList<>(unlocked.processing));
            }
        }
        synchronized (repo) {
            SQLiteDatabase db = repo.database();
            if (!Boolean.TRUE.equals(TEMPORARY_REVIEWS_ABSENT.get())) {
                Map<String, String> selections = ExpressRepository.detailSelectionsSnapshot();
                HomeRows shared = repo.readSidePool.sharedHomeRows(
                        db, normalized, repo.invalidationVersion, selections);
                if (shared != null) {
                    return new HomeRows(new ArrayList<>(shared.visible), new ArrayList<>(shared.processing));
                }
                ExpressReadSidePool.Stamp preStamp = repo.readSidePool.captureStamp(
                        db, normalized, repo.invalidationVersion, selections);
                long startedAtNanos = System.nanoTime();
                HomeRows computed = computeHomeRows(db, normalized);
                repo.readSidePool.recordLockedHomeComputation(preStamp, startedAtNanos, computed);
                return computed;
            }
            return computeHomeRows(db, normalized);
        }
    }

    private HomeRows computeHomeRows(SQLiteDatabase db, String normalizedSource) {
        ArrayList<ExpressItem> visible = new ArrayList<>();
        ArrayList<ExpressItem> processing = new ArrayList<>();
        long now = System.currentTimeMillis();
        for (VisibleRow view : visibleRowViews(db, normalizedSource, true, true)) {
            processing.add(view.shown);
            if (!ExpressVisibilityPolicy.hiddenWhileActive(view.shown, now)
                    && !repo.hiddenCompletedOrderPlaceholder(db, view.shown, view.raw)) visible.add(view.shown);
        }
        return new HomeRows(visible, processing);
    }

    private List<ExpressItem> listVisibleInternal(String bindingSource) {
        return visibleRows(bindingSource, true);
    }

    /**
     * Rows for per-row work before display-only headline alignment ({@link #alignHeadlineToStatus}).
     * Unlike {@link #listVisible}, this includes completed short-order placeholders so their existing
     * identity-resolution work can discover a real waybill. Existing deletion, retention and confirmed
     * empty-order filters still apply. Requests, order projection and status alignment read this view;
     * display surfaces read the aligned headline and omit those placeholders.
     */
    List<ExpressItem> listVisibleAsStored(String bindingSource) {
        return visibleRows(ExpressRepository.clean(bindingSource).toLowerCase(Locale.ROOT), false);
    }

    /**
     * {@code alignHeadlines} selects display rows and applies {@link #alignHeadlineToStatus}; false keeps
     * short-order placeholders in the processing view described by {@link #listVisibleAsStored}.
     */
    private List<ExpressItem> visibleRows(String bindingSource, boolean alignHeadlines) {
        return visibleRows(repo.database(), bindingSource, alignHeadlines);
    }

    private List<ExpressItem> visibleRows(
            SQLiteDatabase db, String bindingSource, boolean alignHeadlines) {
        ArrayList<ExpressItem> rows = new ArrayList<>();
        long now = System.currentTimeMillis();
        for (VisibleRow view : visibleRowViews(db, bindingSource, true, false)) {
            if (alignHeadlines && (ExpressVisibilityPolicy.hiddenWhileActive(view.shown, now)
                    || repo.hiddenCompletedOrderPlaceholder(db, view.shown))) continue;
            rows.add(alignHeadlines ? view.shown : view.projected);
        }
        return rows;
    }

    private List<VisibleRow> visibleRowViews(String bindingSource) {
        return visibleRowViews(bindingSource, true);
    }

    private List<VisibleRow> visibleRowViews(String bindingSource, boolean align) {
        return visibleRowViews(bindingSource, align, false);
    }

    private List<VisibleRow> visibleRowViews(String bindingSource, boolean align, boolean forHome) {
        return visibleRowViews(repo.database(), bindingSource, align, forHome);
    }

    List<VisibleRow> visibleRowViews(
            SQLiteDatabase db, String bindingSource, boolean align, boolean forHome) {
        return EncryptedExpressFields.withDecodeCache(() -> ExpressTimeline.withParsedTracks(
                () -> readVisibleRowViews(db, bindingSource, align, forHome)));
    }

    private List<VisibleRow> readVisibleRowViews(
            SQLiteDatabase db, String bindingSource, boolean align, boolean forHome) {
        LinkedHashMap<String, TimelineProjection> canonical = new LinkedHashMap<>();
        Map<Long, ExpressItem> raws = new HashMap<>();
        VisibleProjectionSidecars sidecars = visibleProjectionSidecars(db);
        Map<String, AutomaticOwnershipState> ownership = sidecars.ownershipByWaybill;
        ArrayList<ExpressItem> cursorRows = new ArrayList<>();
        try (Cursor cursor = db.query(
                ExpressDatabase.EXPRESS_TABLE, null,
                "canShow=1 AND isDeleted=0", null, null, null,
                "logisticsGmtModified DESC, _id DESC")) {
            while (cursor.moveToNext()) {
                ExpressItem raw = readRaw(db, cursor, sidecars, forHome);
                raws.put(raw.rowId, raw);
                sidecars.rawsByRowId.put(raw.rowId, raw);
                cursorRows.add(raw);
            }
        }
        for (ExpressItem raw : cursorRows) {
            String normalized = ExpressSourcePolicy.normalizeWaybill(raw.displayWaybill());
            AutomaticOwnershipState owner = ownership.get(normalized);
            TimelineProjection projection = owner != null && owner.displayFrozen
                    && raw.rowId == owner.ownerRowId
                    ? repo.projectFrozenTimelineAuthorities(db, raw, sidecars)
                    : repo.projectTimelineProjection(db, raw, sidecars);
            ExpressItem candidate = projection.item;
            if (owner != null && owner.ownerRowId > 0L
                    && candidate.rowId != owner.ownerRowId
                    && (raws.containsKey(owner.ownerRowId)
                            || findRaw(db, owner.ownerRowId) != null)) continue;
            if (owner == null && !bindingSource.isEmpty()
                    && !ExpressSourcePolicy.belongsToBindingSource(
                    candidate, bindingSource)) continue;
            String key = normalized.isEmpty()
                    ? "row:" + candidate.rowId : normalized;
            TimelineProjection previous = canonical.get(key);
            if (previous == null || winsCanonical(candidate, previous.item)) {
                canonical.put(key, projection);
            }
        }
        ArrayList<VisibleRow> visible = new ArrayList<>();
        long now = System.currentTimeMillis();
        JingDongEmptyOrderPages emptyOrderPages = null;
        for (TimelineProjection projection : canonical.values()) {
            ExpressItem item = projection.item;
            ExpressItem raw = raws.get(item.rowId);
            if (JingDongEmptyOrderPages.applies(item)) {
                if (emptyOrderPages == null) emptyOrderPages = new JingDongEmptyOrderPages(repo.context);
                if (repo.hiddenNoItemOrder(db, item, raw, sidecars, emptyOrderPages)) continue;
            }
            // 用户 2026-10-02 刷回前列表头条临时取状态所在包的最新节点: display only. Retention reads the time the list shows
            // (用户 2026-09-16, the JD signed-headline exception included), so it reads the aligned headline too;
            // a first-time headline accepted from an older lagging v5_query never pulls back signed retention start (3.3).
            ExpressItem shown = align ? repo.holdCainiaoAlignedBaseline(
                    db, raw, alignHeadlineToStatus(db, raw, item, sidecars, projection.headline, true, now), sidecars) : item;
            if (ExpressVisibilityPolicy.expiredForProcessing(retentionItemForShown(db, raw, shown, sidecars), now)) continue;
            if (shown.headlineDisplay() == null) {
                shown = shown.withHeadlineDisplay(ExpressTimeline.displayHeadline(shown));
            }
            if (ExpressTimeline.displayHeadline(shown).isEmpty() && shown.statusEventTime > 0L) {
                shown = shown.withHeadline(shown.latestDetail, formatStatusEventTime(shown.statusEventTime))
                        .withHeadlineDisplay("");
            }
            visible.add(new VisibleRow(raw, projection, shown, sidecars));
        }
        // Status groups first, then the newest time the row shows within the group (audit L13, user
        // 2026-09-25: iOS and Pipi sort by the displayed headline time, not the status event time).
        visible.sort((leftRow, rightRow) -> {
            ExpressItem left = leftRow.shown;
            ExpressItem right = rightRow.shown;
            int status = Integer.compare(
                    visibleStatusRank(left.semantic), visibleStatusRank(right.semantic));
            if (status != 0) return status;
            int shown = Long.compare(rightRow.displayedAtMillis, leftRow.displayedAtMillis);
            if (shown != 0) return shown;
            int updated = Long.compare(right.updatedAt, left.updatedAt);
            if (updated != 0) return updated;
            return Long.compare(right.rowId, left.rowId);
        });
        return visible;
    }

    /**
     * The row as signed retention reads it (用户 2026-09-16: the time the list row shows): the single-row projection
     * with the list's headline alignment applied, for the retention decisions outside the list (the visible lookup,
     * the deletion at day 21, the hidden-row notification gate). Reads the row's own sidecars only, and only when an
     * alignment could move the headline of a signed row.
     */
    ExpressItem retentionView(SQLiteDatabase db, ExpressItem projected) {
        if (projected == null || projected.semantic != StatusSemantic.COMPLETED
                && projected.signedRetainedAt <= 0L) return projected;
        ExpressItem raw = repo.findManualOwner(db, projected.rowId);
        if (!ExpressRepository.sameOwnerIdentity(raw, projected)) return projected;
        TimelineProjection projection = repo.projectTimelineProjection(raw);
        VisibleProjectionSidecars sidecars = rowProjectionSidecars(db, raw);
        ExpressItem shown = repo.holdCainiaoAlignedBaseline(db, raw, alignHeadlineToStatus(
                db, raw, projection.item, sidecars, projection.headline), sidecars);
        return retentionItemForShown(db, raw, shown, sidecars);
    }

    private static ExpressItem retentionItemForShown(
            SQLiteDatabase db, ExpressItem raw, ExpressItem shown, VisibleProjectionSidecars sidecars) {
        if (raw == null || shown == null || !ExpressRepository.isCainiaoV5Automatic(raw)) return shown;
        if (ExpressStatusNormalizer.isHeadlinePlaceholder(shown.latestDetail, shown.semantic)) return shown;
        CainiaoFirstHeadlineFlag flag = ExpressRepositoryProviders.cainiaoFirstHeadlineFlag(db, raw, sidecars);
        if (flag != null && "lagging_accepted".equals(flag.mode)
                && flag.matches(shown.latestTime, shown.latestDetail)
                && !ExpressRepositoryProviders.sourceOwnsHeadline(raw, flag)) {
            long terminalStatusAt = shown.statusEventTime > 0L ? shown.statusEventTime : raw.statusEventTime;
            if (terminalStatusAt > 0L) {
                return shown.withHeadline(shown.latestDetail, "").withSignedRetainedAt(terminalStatusAt);
            }
        }
        return shown;
    }

    private static String formatStatusEventTime(long epochMillis) {
        return epochMillis <= 0L
                ? ""
                : STATUS_TIME_FORMATTER.format(java.time.Instant.ofEpochMilli(epochMillis));
    }

    static long displayedAt(ExpressItem item) {
        return Math.max(0L, ExpressSourcePolicy.parseEventTime(item.latestTime));
    }

    /** One display projection shared by the list, widgets and notification body. */
    ExpressItem alignHeadlineToStatus(SQLiteDatabase db, ExpressItem raw, ExpressItem presented,
            VisibleProjectionSidecars sidecars, AlignmentNode headline) {
        return alignHeadlineToStatus(db, raw, presented, sidecars, headline, false, System.currentTimeMillis());
    }

    ExpressItem alignHeadlineToStatus(SQLiteDatabase db, ExpressItem raw, ExpressItem presented,
            VisibleProjectionSidecars sidecars, AlignmentNode headline, boolean canonicalVisibleRow, long now) {
        if (raw == null || presented == null || presented.semantic == StatusSemantic.UNKNOWN
                || presented.semantic == StatusSemantic.CANCELLED) return presented;
        if (!presented.manuallyAdded && (presented.isAccountOrder()
                || AutomaticOwnershipPolicy.isJingDongSource(presented.sourceProvider))) return presented;
        List<ExpressQueryResult> donors = statusDonors(db, raw, presented, sidecars);
        if (donors.isEmpty()) return presented;
        long statusAt = alignmentStatusAt(presented, donors);
        long headlineAt = ExpressSourcePolicy.parseEventTime(presented.latestTime);
        boolean mismatch = headline.semantic != StatusSemantic.UNKNOWN && headline.semantic != presented.semantic;
        boolean headlineAhead = headlineAt > statusAt && (headline.semantic != StatusSemantic.UNKNOWN
                || headlineAt - statusAt > STATUS_ALIGNMENT_MILLIS);
        boolean statusAhead = statusAt > headlineAt || mismatch && statusAt >= headlineAt - STATUS_ALIGNMENT_MILLIS;
        boolean sf = isShunFeng(presented);
        boolean missing = ExpressStatusNormalizer.isHeadlinePlaceholder(
                ExpressTimeline.displayHeadline(presented), presented.semantic);
        // A status timestamp alone is not a headline. SF can also have a detail at the same time as its summary.
        if (!statusAhead && !headlineAhead && !missing && !(sf && headline.coarse)) return presented;
        // SF's coarse headline cannot promote status; only the finished-attempt path may use its same-state donor.
        if (headlineAhead && headline.semantic != StatusSemantic.UNKNOWN && !headline.coarse
                && !(presented.semantic == StatusSemantic.COMPLETED && headline.semantic != StatusSemantic.COMPLETED)) {
            return presented.withDisplayStatus(headline.semantic, headlineAt);
        }
        Map<String, ExpressQueryResult> packages = alignmentPackages(db, raw, sidecars);
        ExpressTimeline.Track newest = null;
        ExpressTimeline.Track coarse = null;
        String newestDisplay = null;
        for (Map.Entry<String, ExpressQueryResult> packet : packages.entrySet()) {
            ExpressQueryResult donor = packet.getValue();
            // Other sources may supply SF's detailed same-state node; account authority still owns status.
            boolean cainiaoDonor = ExpressRepository.isCainiaoV5Automatic(raw) && !"carrier".equals(packet.getKey());
            if (!sf && !cainiaoDonor && !donors.contains(donor) && !givesStatus(raw, presented, donor)) continue;
            ExpressTimeline.Track node = matchingStatusNode(donor, presented.semantic, statusAt);
            if (node == null) continue;
            if (!statusAhead && !headlineAhead && (node.epochMillis < headlineAt || node.epochMillis > now
                    || ExpressStatusNormalizer.isHeadlinePlaceholder(node.detail, presented.semantic))) continue;
            if (sf && packet.getKey().equals("feed")) {
                if (coarse == null || node.epochMillis > coarse.epochMillis) coarse = node;
            } else if (newest == null || node.epochMillis > newest.epochMillis) {
                newest = node;
                newestDisplay = TimelineSlot.JT_H5.equals(TimelineSlot.normalize(donor.timelineProvider))
                        ? node.displayDetail : node.detail;
            }
        }
        if (newest == null && sf && coarse != null) {
            StatusAlignmentProbe probe = canonicalVisibleRow
                    ? (!ExpressVisibilityPolicy.expiredForProcessing(presented, now)
                            ? repo.buildSingleRowAlignmentProbe(db, presented, headline, donors)
                            : null)
                    : repo.statusAlignmentProbeReadOnly(db, presented);
            // 4039 review (2026-12-08), round 4: an attempt of the set has finished under its plain or its R1
            // status-keyed times; the SF signing gates read the same test ({@link #alignmentAttemptFinished}).
            if (probe != null && ExpressRepositoryHistory.alignmentAttemptFinished(db, presented.rowId, probe)) {
                newest = coarse;
                newestDisplay = coarse.detail;
            }
        }
        ExpressItem alignedResult = newest == null ? presented : presented.withHeadline(newest.detail, newest.time)
                .withHeadlineDisplay(newestDisplay);
        return repo.suppressRejectedCainiaoFirstHeadline(db, raw, alignedResult, sidecars);
    }

    static boolean isShunFeng(ExpressItem row) {
        return row != null && row.isShunFengSource();
    }

    private static ExpressTimeline.Track matchingStatusNode(ExpressQueryResult packet, StatusSemantic semantic,
            long statusAt) {
        if (packet == null) return null;
        for (ExpressTimeline.Track node : ExpressTimeline.parse(packet.tracksJson, "", "", packet.timelineProvider)) {
            if (node.epochMillis <= 0L) continue;
            if (node.semantic == semantic || node.semantic == StatusSemantic.UNKNOWN && statusAt > 0L
                    && Math.abs(node.epochMillis - statusAt) <= STATUS_ALIGNMENT_MILLIS) return node;
        }
        return null;
    }

    // Missing status time is borrowed only for this comparison. It never becomes a structured
    // completion anchor; retention still reads the actual valid node displayed by the list.
    static long alignmentStatusAt(ExpressItem row, List<ExpressQueryResult> donors) {
        if (row.statusEventTime > 0L) return row.statusEventTime;
        long latest = 0L;
        for (ExpressQueryResult packet : donors) {
            latest = Math.max(latest, Kuaidi100TimelinePolicy.latestTimedEventMillis(packet));
        }
        return latest;
    }

    Map<String, ExpressQueryResult> alignmentPackages(SQLiteDatabase db, ExpressItem raw,
            VisibleProjectionSidecars sidecars) {
        Map<String, ExpressQueryResult> packets = new LinkedHashMap<>();
        for (ManualTimelineAuthorityPolicy.Candidate candidate : repo.eligibleManualCandidates(raw,
                sidecars.manualTimelines.get(ExpressRepositoryAttribution.manualTimelineKey(raw)))) {
            packets.put(candidate.provider, ExpressRepository.sanitizeManualTimelineCandidate(candidate).result);
        }
        String key = ExpressSourcePolicy.normalizeWaybill(raw.waybill);
        ExpressQueryResult query = sidecars.interface5Timelines.get(key);
        OwnerAttribution owner = sidecars.interface5Owners.get(key);
        if (query != null && owner != null && owner.equals(ExpressRepositoryAttribution.queryOwnerAttribution(db, raw, sidecars))) {
            packets.put("query", ExpressRepositoryProviders.cleanJdTimeline(query, raw));
        }
        ExpressQueryResult carrier = ExpressRepositoryAttribution.attachedCarrierStatus(db, raw, sidecars);
        if (carrier != null) packets.put("carrier", ExpressRepositoryProviders.cleanJdTimeline(carrier, raw, 0L));
        packets.put("feed", ExpressRepositoryMerge.sourcePackage(raw));
        return packets;
    }

    static TimelineProjection feedProjection(ExpressItem owner) {
        boolean coarse = isShunFeng(owner);
        return new TimelineProjection(owner,
                headlineNode(owner, owner == null ? null : ExpressRepositoryMerge.sourcePackage(owner), coarse));
    }

    static AlignmentNode headlineNode(ExpressItem shown, ExpressQueryResult packet, boolean coarse) {
        if (shown != null && packet != null) {
            for (ExpressTimeline.Track node : ExpressTimeline.parse(packet.tracksJson, "", "", packet.timelineProvider)) {
                if (node.detail.equals(shown.latestDetail) && node.epochMillis == ExpressTimeline.parseTime(shown.latestTime)) {
                    return new AlignmentNode(node, coarse,
                            TimelineSlot.JT_H5.equals(TimelineSlot.normalize(packet.timelineProvider))
                                    ? node.displayDetail : node.detail);
                }
            }
        }
        return shown == null ? new AlignmentNode(StatusSemantic.UNKNOWN, coarse)
                : new AlignmentNode(StatusSemantic.UNKNOWN, coarse, shown.latestTime, shown.latestDetail, shown.latestDetail);
    }

    /**
     * The structured packages of {@code raw} that carry exactly the status and status time {@code presented}
     * shows; none when the list status is not structured (「结构化状态」「列表展示的结构化状态时间」: the evidence the
     * signed freeze of 2026-09-04 reads, a structured Worker status or a structured provider status).
     */
    List<ExpressQueryResult> statusDonors(SQLiteDatabase db, ExpressItem raw,
            ExpressItem presented, VisibleProjectionSidecars sidecars) {
        ArrayList<ExpressQueryResult> donors = new ArrayList<>();
        // The row's own feed, when the list still shows the feed's own status and that status is structured.
        ExpressQueryResult feed = ExpressRepositoryMerge.sourcePackage(raw);
        if (raw.semantic == presented.semantic && raw.statusEventTime == presented.statusEventTime
                && ManualTimelineAuthorityPolicy.hasStructuredStatus(feed)) {
            donors.add(feed);
        }
        for (ManualTimelineAuthorityPolicy.Candidate candidate : repo.eligibleManualCandidates(raw,
                sidecars.manualTimelines.get(ExpressRepositoryAttribution.manualTimelineKey(raw)))) {
            ManualTimelineAuthorityPolicy.Candidate clean = ExpressRepository.sanitizeManualTimelineCandidate(candidate);
            if (ExpressRepositoryAttribution.hasStructuredStatus(clean) && givesStatus(raw, presented, clean.result)) {
                donors.add(clean.result);
            }
        }
        if (ExpressRepositoryDetailRefresh.isInterface5Automatic(raw)) {
            String key = ExpressSourcePolicy.normalizeWaybill(raw.waybill);
            ExpressQueryResult query = ExpressRepositoryAttribution.ownedAccountQuery(db, raw, raw.waybill, sidecars);
            ExpressQueryResult presentation = query == null ? null : sidecars.interface5Presentations.get(key);
            if (query != null && (ManualTimelineAuthorityPolicy.hasStructuredStatus(query)
                    && givesStatus(raw, presented, query)
                    || ManualTimelineAuthorityPolicy.hasStructuredStatus(presentation)
                    && givesStatus(raw, presented, presentation))) {
                donors.add(ExpressRepositoryProviders.cleanJdTimeline(query, raw));
            }
            ExpressQueryResult detail = repo.detailQuery(db, raw, sidecars.interface5Timelines::get, sidecars);
            if (detail != null && detail != query && ManualTimelineAuthorityPolicy.hasStructuredStatus(detail)
                    && givesStatus(raw, presented, detail)) {
                donors.add(ExpressRepositoryProviders.cleanJdTimeline(detail, raw));
            }
        }
        ExpressQueryResult carrier = ExpressRepositoryAttribution.attachedCarrierStatus(db, raw, sidecars);
        if (carrier != null && givesStatus(raw, presented, carrier)) {
            donors.add(ExpressRepositoryProviders.cleanJdTimeline(carrier, raw, 0L));
        }
        return donors;
    }

    /** Whether {@code result}'s structured status is the one {@code presented} shows (order phase included). */
    private static boolean givesStatus(ExpressItem raw, ExpressItem presented, ExpressQueryResult result) {
        if (result == null || result.statusEventTime != presented.statusEventTime) return false;
        if (result.semantic == presented.semantic) return true;
        return ExpressSourcePolicy.accountOrderPresentationSemantic(
                raw.stateOwner.isEmpty() ? raw.source : raw.stateOwner, raw.projectedWaybill,
                result.semantic, result.workerStatus != null) == presented.semantic;
    }

    ExpressItem find(long rowId) {
        try (Cursor cursor = repo.database().query(
                ExpressDatabase.EXPRESS_TABLE, null, "_id=?",
                new String[]{Long.toString(rowId)}, null, null, null, "1")) {
            return cursor.moveToFirst() ? read(cursor) : null;
        }
    }

    ExpressItem findRaw(long rowId) {
        return findRaw(repo.database(), rowId);
    }

    ExpressItem findRaw(SQLiteDatabase db, long rowId) {
        return findRaw(db, rowId, false);
    }

    ExpressItem findRaw(SQLiteDatabase db, long rowId, boolean omitAuditRoutes) {
        try (Cursor cursor = db.query(
                ExpressDatabase.EXPRESS_TABLE, null, "_id=?",
                new String[]{Long.toString(rowId)}, null, null, null, "1")) {
            return cursor.moveToFirst()
                    ? readRaw(db, cursor, OrderProjection.EMPTY, false, omitAuditRoutes) : null;
        }
    }

    static boolean winsCanonical(ExpressItem candidate, ExpressItem current) {
        String candidateOwner = candidate.stateOwner.isEmpty()
                ? candidate.source : candidate.stateOwner;
        String currentOwner = current.stateOwner.isEmpty()
                ? current.source : current.stateOwner;
        int source = Integer.compare(
                ExpressSourcePolicy.stateRank(candidateOwner),
                ExpressSourcePolicy.stateRank(currentOwner));
        if (source != 0) return source > 0;
        int event = Long.compare(candidate.statusEventTime, current.statusEventTime);
        if (event != 0) return event > 0;
        int updated = Long.compare(candidate.updatedAt, current.updatedAt);
        if (updated != 0) return updated > 0;
        return candidate.rowId > current.rowId;
    }

    static int visibleStatusRank(StatusSemantic semantic) {
        if (semantic == null) return 7;
        switch (semantic) {
            case WAITING_PICKUP: return 0;
            case DELIVERY: return 1;
            case TRANSIT: return 2;
            case PICKED: return 3;
            case SHIPPED: return 4;
            case ORDERED: return 5;
            case DANGER: return 6;
            case UNKNOWN: return 7;
            case CANCELLED: return 8;
            case COMPLETED: return 9;
            default: return 7;
        }
    }

    ExpressItem read(Cursor cursor) {
        return repo.projectDisplayItem(repo.database(), readRaw(cursor));
    }

    ExpressItem readRaw(Cursor cursor) {
        return readRaw(cursor, (Map<String, OrderProjection>) null);
    }

    private ExpressItem readRaw(
            Cursor cursor, Map<String, OrderProjection> projections) {
        return readRaw(cursor, projections, false);
    }

    private ExpressItem readRaw(
            Cursor cursor, Map<String, OrderProjection> projections, boolean forHome) {
        return readRaw(repo.database(), cursor, projections, forHome);
    }

    private ExpressItem readRaw(
            SQLiteDatabase db,
            Cursor cursor,
            VisibleProjectionSidecars sidecars,
            boolean forHome) {
        String stateOwner = ExpressRepository.text(cursor, "stateOwner");
        String normalizedOwner = ExpressSourcePolicy.source(stateOwner.isEmpty()
                ? ExpressRepository.text(cursor, "fromCp") : stateOwner);
        OrderProjection projection = OrderProjection.EMPTY;
        if (ExpressSourcePolicy.isAccountOrderOwner(normalizedOwner)) {
            String projectionKey = ExpressRepositoryAttribution.orderProjectionKey(
                    ExpressRepository.text(cursor, "mailNo"),
                    ExpressSourcePolicy.bindingSourceForOwner(normalizedOwner));
            projection = sidecars == null || sidecars.orderProjections == null
                    ? ExpressRepositoryRoutes.orderProjection(db, ExpressRepository.text(cursor, "mailNo"),
                    ExpressSourcePolicy.bindingSourceForOwner(normalizedOwner))
                    : sidecars.orderProjections.getOrDefault(projectionKey, OrderProjection.EMPTY);
        }
        return readRaw(db, cursor, projection, forHome, false, sidecars);
    }

    private ExpressItem readRaw(
            SQLiteDatabase db,
            Cursor cursor,
            Map<String, OrderProjection> projections,
            boolean forHome) {
        String stateOwner = ExpressRepository.text(cursor, "stateOwner");
        String normalizedOwner = ExpressSourcePolicy.source(stateOwner.isEmpty()
                ? ExpressRepository.text(cursor, "fromCp") : stateOwner);
        // The projection is created by an isolated account-order row. Applying it to another
        // source row with the same normalized identity would leak display state across sources.
        OrderProjection projection = OrderProjection.EMPTY;
        if (ExpressSourcePolicy.isAccountOrderOwner(normalizedOwner)) {
            String projectionKey = ExpressRepositoryAttribution.orderProjectionKey(
                    ExpressRepository.text(cursor, "mailNo"),
                    ExpressSourcePolicy.bindingSourceForOwner(normalizedOwner));
            projection = projections == null
                    ? ExpressRepositoryRoutes.orderProjection(db, ExpressRepository.text(cursor, "mailNo"),
                    ExpressSourcePolicy.bindingSourceForOwner(normalizedOwner))
                    : projections.getOrDefault(projectionKey, OrderProjection.EMPTY);
        }
        return readRaw(db, cursor, projection, forHome, false, null);
    }

    private static boolean isBoundSender(
            SQLiteDatabase db, String senderPhone, String bindingSource,
            VisibleProjectionSidecars sidecars) {
        String sender = ExpressRepository.normalizePhoneDigits(senderPhone);
        if (sender.length() != 11) return false;
        String generation = sidecars != null && sidecars.fullTablePreloaded
                ? sidecars.bindingGeneration(db, sender, bindingSource)
                : ExpressRepository.bindingGeneration(db, sender, bindingSource);
        return !generation.isEmpty();
    }

    ExpressItem readRaw(Cursor cursor, OrderProjection projection) {
        return readRaw(cursor, projection, false);
    }

    private ExpressItem readRaw(Cursor cursor, OrderProjection projection, boolean forHome) {
        return readRaw(cursor, projection, forHome, false);
    }

    ExpressItem readRaw(Cursor cursor, OrderProjection projection, boolean forHome,
            boolean omitAuditRoutes) {
        return readRaw(repo.database(), cursor, projection, forHome, omitAuditRoutes);
    }

    ExpressItem readRaw(
            SQLiteDatabase db,
            Cursor cursor,
            OrderProjection projection,
            boolean forHome,
            boolean omitAuditRoutes) {
        return readRaw(db, cursor, projection, forHome, omitAuditRoutes, null);
    }

    private ExpressItem readRaw(
            SQLiteDatabase db,
            Cursor cursor,
            OrderProjection projection,
            boolean forHome,
            boolean omitAuditRoutes,
            VisibleProjectionSidecars sidecars) {
        String storedStatus = ExpressRepository.text(cursor, "logsiticsStatus");
        String statusDescription = ExpressRepository.text(cursor, "logisticsStatusDesc");
        String source = ExpressRepository.text(cursor, "fromCp");
        String latestDetail = ExpressRepository.text(cursor, "lastLogisticDetail");
        String sourceTracksJson = ExpressRepository.text(cursor, "packageDyn");
        String stateOwner = ExpressRepository.text(cursor, "stateOwner");
        WorkerStatusProjection projectedStatus = WorkerStatusProjection.cached(sourceTracksJson);
        StatusSemantic sourceSemantic = projectedStatus != null
                && projectedStatus.matches(StatusSemantic.fromStored(storedStatus, ""), ExpressRepository.number(cursor, "statusEventTime"))
                ? projectedStatus.semantic : ExpressStatusNormalizer.normalize(
                stateOwner.isEmpty() ? source : stateOwner,
                storedStatus, statusDescription, latestDetail);
        String effectiveOwner = stateOwner.isEmpty() ? source : stateOwner;
        String normalizedOwner = ExpressSourcePolicy.source(effectiveOwner);
        if (sourceSemantic == StatusSemantic.UNKNOWN && projectedStatus == null
                && (ExpressSourcePolicy.SOURCE_INTERFACE5_JD.equals(normalizedOwner)
                || ExpressSourcePolicy.SOURCE_LEGACY_ACCOUNT_ORDER.equals(normalizedOwner))) {
            sourceSemantic = ExpressStatusNormalizer.inferAccountOrderStatus(
                    latestDetail, ExpressRepository.text(cursor, "packageDyn"));
        }
        // Pending orders still feed Home's projection gate and retry identity; other Home rows
        // need only display fields, and opening their detail re-reads the complete row by ID.
        boolean readRoute = !omitAuditRoutes && (!forHome || !"manual".equals(ExpressRepository.text(cursor, "data3"))
                && (ExpressSourcePolicy.isAccountOrderOwner(effectiveOwner)
                || ExpressSourcePolicy.isAccountOrderOwner(source))
                && (projection == null || projection.waybill.isEmpty()));
        EncryptedExpressFields.Result routeCredential = readRoute
                ? EncryptedExpressFields.tryDecode("row:" + ExpressRepository.number(cursor, "_id"), ExpressRepository.text(cursor, "routeCredential"))
                : EncryptedExpressFields.Result.unavailable();
        OrderProjection safeProjection = projection == null
                ? OrderProjection.EMPTY : projection;
        StatusSemantic semantic = ExpressSourcePolicy.accountOrderPresentationSemantic(
                normalizedOwner, safeProjection.waybill, sourceSemantic, projectedStatus != null
                        && projectedStatus.matches(sourceSemantic, ExpressRepository.number(cursor, "statusEventTime")));
        long rowId = ExpressRepository.number(cursor, "_id");
        boolean workerSourceStructured = projectedStatus != null && projectedStatus.structured
                && projectedStatus.matches(sourceSemantic, ExpressRepository.number(cursor, "statusEventTime"));
        boolean feedStatusStructured = projectedStatus != null
                ? workerSourceStructured
                : semantic != StatusSemantic.UNKNOWN
                && semantic == sourceSemantic
                && feedStatusStructuredFromLedger(db, rowId, sidecars);
        return repo.repairForeignManualState(db, ExpressRepositoryProviders.cleanJdOwner(new ExpressItem(
                rowId,
                ExpressRepository.text(cursor, "subPhone"),
                ExpressRepository.text(cursor, "mailNo"),
                ExpressRepository.text(cursor, "cpCode"),
                CarrierRegistry.companyName(
                        ExpressRepository.text(cursor, "cpCode"), ExpressRepository.text(cursor, "cpName")),
                semantic,
                statusDescription,
                latestDetail,
                ExpressRepository.text(cursor, "logisticsGmtModified"),
                sourceTracksJson,
                ExpressRepository.text(cursor, "remark"),
                source,
                ExpressRepository.text(cursor, "moreInfoUrl"),
                ExpressRepository.number(cursor, "statusEventTime"),
                ExpressRepository.number(cursor, "updatedAt"),
                stateOwner,
                ExpressRepository.text(cursor, "routeOwner"),
                ExpressRepository.text(cursor, "routeInterface"),
                routeCredential.value,
                routeCredential.available,
                safeProjection.waybill,
                safeProjection.companyName,
                safeProjection.tracksJson,
                ExpressRepository.text(cursor, "data1"),
                "manual".equals(ExpressRepository.text(cursor, "data3")),
                "", 0L, sourceSemantic, ExpressRepository.carrierNormalization(cursor), ExpressRepository.number(cursor, "signedRetainedAt")))
                .withSourceStatusStructured(workerSourceStructured)
                .withStatusStructured(feedStatusStructured)
                .withAccountListMetadata(ExpressRepository.text(cursor, "senderPhone"), ExpressRepositoryMerge.positiveMinimum(
                        ExpressRepository.number(cursor, "listOriginAtMs"), ExpressTimeline.accountListOriginAtMillis(sourceTracksJson)),
                        !"manual".equals(ExpressRepository.text(cursor, "data3")) && isBoundSender(
                                db, ExpressRepository.text(cursor, "senderPhone"),
                                ExpressSourcePolicy.bindingSourceForOwner(effectiveOwner), sidecars)), sidecars);
    }

    private static VisibleProjectionSidecars visibleProjectionSidecars(SQLiteDatabase db) {
        Map<String, OrderProjection> projections = new HashMap<>();
        try (Cursor cursor = db.query(
                ExpressDatabase.ORDER_PROJECTION_TABLE,
                new String[]{"normalized_source_id", "binding_source", "display_waybill",
                        "carrier_name", "tracks_json"},
                null, null, null, null, null)) {
            while (cursor.moveToNext()) {
                projections.put(ExpressRepositoryAttribution.orderProjectionKey(
                                ExpressRepository.text(cursor, "normalized_source_id"),
                                ExpressRepository.text(cursor, "binding_source")),
                        new OrderProjection(ExpressRepository.text(cursor, "display_waybill"),
                                ExpressRepository.text(cursor, "carrier_name"), ExpressRepository.text(cursor, "tracks_json")));
            }
        }
        Map<String, List<ManualTimelineAuthorityPolicy.Candidate>> manual = new HashMap<>();
        try (Cursor cursor = db.query(
                ExpressDatabase.OWNER_MANUAL_TIMELINE_TABLE, null,
                null, null, null, null, null)) {
            while (cursor.moveToNext()) {
                manual.computeIfAbsent(ExpressRepositoryAttribution.manualTimelineKey(cursor), ignored -> new ArrayList<>())
                        .add(ExpressRepositoryDetails.manualTimelineCandidate(cursor));
            }
        }
        Map<String, ExpressQueryResult> interface5 = new HashMap<>();
        Map<String, OwnerAttribution> interface5Owners = new HashMap<>();
        Map<String, ExpressQueryResult> interface5Presentations = new HashMap<>();
        Map<String, ExpressQueryResult> interface5Packets = new HashMap<>();
        try (Cursor cursor = db.query(
                ExpressDatabase.ACCOUNT_V5_TIMELINE_TABLE, null,
                null, null, null, null, null)) {
            while (cursor.moveToNext()) {
                String normalized = ExpressSourcePolicy.normalizeWaybill(
                        ExpressRepository.text(cursor, "normalized_waybill"));
                if (!normalized.isEmpty()) {
                    ExpressQueryResult retained = ExpressRepository.timeline(cursor, TimelineSlot.V5_QUERY);
                    String rawPresentation = ExpressRepository.text(cursor, "owner_presentation");
                    interface5.put(normalized, retained);
                    interface5Owners.put(normalized, OwnerAttribution.fromQueryKey(ExpressRepository.text(cursor, "owner_attribution")));
                    interface5Presentations.put(normalized, ExpressRepositoryAttribution.queryPresentation(retained, rawPresentation));
                    interface5Packets.put(normalized, ExpressRepositoryAttribution.accountQueryPacket(retained, rawPresentation));
                }
            }
        }
        Map<Long, CainiaoAlignedBaseline> cainiaoBaselines = new HashMap<>();
        try (Cursor cursor = db.query(
                ExpressDatabase.ROW_LEDGER_TABLE, new String[]{"owner_row_id", "value"},
                "entry=?", new String[]{LEDGER_CAINIAO_ALIGNED_BASELINE}, null, null, null)) {
            while (cursor.moveToNext()) {
                CainiaoAlignedBaseline baseline = CainiaoAlignedBaseline.decode(ExpressRepository.text(cursor, "value"));
                if (baseline != null) cainiaoBaselines.put(ExpressRepository.number(cursor, "owner_row_id"), baseline);
            }
        }
        Map<Long, CainiaoFirstHeadlineFlag> cainiaoFirstHeadlineFlags = new HashMap<>();
        try (Cursor cursor = db.query(
                ExpressDatabase.ROW_LEDGER_TABLE, new String[]{"owner_row_id", "value"},
                "entry=?", new String[]{LEDGER_CAINIAO_FIRST_HEADLINE_FLAG}, null, null, null)) {
            while (cursor.moveToNext()) {
                CainiaoFirstHeadlineFlag flag = CainiaoFirstHeadlineFlag.decode(ExpressRepository.text(cursor, "value"));
                if (flag != null) cainiaoFirstHeadlineFlags.put(ExpressRepository.number(cursor, "owner_row_id"), flag);
            }
        }
        Set<Long> feedStructuredRowIds = new HashSet<>();
        try (Cursor cursor = db.query(
                ExpressDatabase.ROW_LEDGER_TABLE, new String[]{"owner_row_id", "value"},
                "entry=?", new String[]{LEDGER_FEED_STATUS_STRUCTURED}, null, null, null)) {
            while (cursor.moveToNext()) {
                if ("1".equals(ExpressRepository.text(cursor, "value"))) {
                    feedStructuredRowIds.add(ExpressRepository.number(cursor, "owner_row_id"));
                }
            }
        }
        Map<String, List<BoundPhoneEntry>> phoneBindingsBySource = new HashMap<>();
        try (Cursor cursor = db.query(
                ExpressDatabase.PHONE_TABLE, new String[]{"phone", "uuid", "sync_status"},
                null, null, null, null, null)) {
            while (cursor.moveToNext()) {
                String digits = ExpressRepository.normalizePhoneDigits(cursor.getString(0));
                String source = ExpressRepository.normalizeBindingSource(cursor.getString(2));
                if (!digits.isEmpty() && !source.isEmpty()) {
                    phoneBindingsBySource.computeIfAbsent(source, ignored -> new ArrayList<>())
                            .add(new BoundPhoneEntry(digits, ExpressRepository.clean(cursor.getString(1))));
                }
            }
        }
        Map<String, AutomaticOwnershipState> ownershipByWaybill = new HashMap<>();
        Set<Long> frozenOwnerRowIds = new HashSet<>();
        try (Cursor cursor = db.query(
                ExpressDatabase.AUTOMATIC_OWNERSHIP_TABLE, null,
                null, null, null, null, null)) {
            while (cursor.moveToNext()) {
                AutomaticOwnershipState state = ExpressRepositoryOwnership.automaticOwnershipState(cursor);
                ownershipByWaybill.put(state.normalizedWaybill, state);
                if (state.displayFrozen && state.ownerRowId > 0L) {
                    frozenOwnerRowIds.add(state.ownerRowId);
                }
            }
        }
        return new VisibleProjectionSidecars(
                projections, manual, interface5, interface5Owners, interface5Presentations,
                interface5Packets, cainiaoBaselines, cainiaoFirstHeadlineFlags, feedStructuredRowIds,
                phoneBindingsBySource, ownershipByWaybill, frozenOwnerRowIds, true);
    }

    /** The sidecars {@link #alignHeadlineToStatus} reads, for one row only (its own packages and v5_query rows). */
    static VisibleProjectionSidecars rowProjectionSidecars(SQLiteDatabase db, ExpressItem raw) {
        Map<String, List<ManualTimelineAuthorityPolicy.Candidate>> manual = new HashMap<>();
        try (Cursor cursor = db.query(
                ExpressDatabase.OWNER_MANUAL_TIMELINE_TABLE, null, "owner_row_id=?",
                new String[]{Long.toString(raw.rowId)}, null, null, null)) {
            while (cursor.moveToNext()) {
                manual.computeIfAbsent(ExpressRepositoryAttribution.manualTimelineKey(cursor), ignored -> new ArrayList<>())
                        .add(ExpressRepositoryDetails.manualTimelineCandidate(cursor));
            }
        }
        Map<String, ExpressQueryResult> interface5 = new HashMap<>();
        Map<String, OwnerAttribution> interface5Owners = new HashMap<>();
        Map<String, ExpressQueryResult> interface5Presentations = new HashMap<>();
        Map<String, ExpressQueryResult> interface5Packets = new HashMap<>();
        for (String identity : new String[]{raw.waybill, raw.displayWaybill()}) {
            String normalized = ExpressSourcePolicy.normalizeWaybill(identity);
            if (normalized.isEmpty() || interface5.containsKey(normalized)) continue;
            try (Cursor cursor = db.query(
                    ExpressDatabase.ACCOUNT_V5_TIMELINE_TABLE, null, "normalized_waybill=?",
                    new String[]{normalized}, null, null, null, "1")) {
                if (!cursor.moveToFirst()) continue;
                ExpressQueryResult retained = ExpressRepository.timeline(cursor, TimelineSlot.V5_QUERY);
                String rawPresentation = ExpressRepository.text(cursor, "owner_presentation");
                interface5.put(normalized, retained);
                interface5Owners.put(normalized, OwnerAttribution.fromQueryKey(ExpressRepository.text(cursor, "owner_attribution")));
                interface5Presentations.put(normalized, ExpressRepositoryAttribution.queryPresentation(retained, rawPresentation));
                interface5Packets.put(normalized, ExpressRepositoryAttribution.accountQueryPacket(retained, rawPresentation));
            }
        }
        Map<Long, CainiaoAlignedBaseline> cainiaoBaselines = new HashMap<>();
        Map<Long, CainiaoFirstHeadlineFlag> cainiaoFirstHeadlineFlags = new HashMap<>();
        Set<Long> feedStructuredRowIds = new HashSet<>();
        if (raw.rowId > 0L) {
            CainiaoAlignedBaseline baseline = CainiaoAlignedBaseline.decode(
                    ExpressRepository.ledgerValueReadOnly(db, raw.rowId, LEDGER_CAINIAO_ALIGNED_BASELINE));
            if (baseline != null) cainiaoBaselines.put(raw.rowId, baseline);
            CainiaoFirstHeadlineFlag flag = CainiaoFirstHeadlineFlag.decode(
                    ExpressRepository.ledgerValueReadOnly(db, raw.rowId, LEDGER_CAINIAO_FIRST_HEADLINE_FLAG));
            if (flag != null) cainiaoFirstHeadlineFlags.put(raw.rowId, flag);
            if ("1".equals(ExpressRepository.ledgerValueReadOnly(db, raw.rowId, LEDGER_FEED_STATUS_STRUCTURED))) {
                feedStructuredRowIds.add(raw.rowId);
            }
        }
        VisibleProjectionSidecars sidecars = new VisibleProjectionSidecars(
                new HashMap<>(), manual, interface5, interface5Owners, interface5Presentations,
                interface5Packets, cainiaoBaselines, cainiaoFirstHeadlineFlags, feedStructuredRowIds,
                Collections.emptyMap(), Collections.emptyMap(), Collections.emptySet(), false);
        if (raw.rowId > 0L) sidecars.rawsByRowId.put(raw.rowId, raw);
        return sidecars;
    }

    private static boolean feedStatusStructuredFromLedger(
            SQLiteDatabase db, long rowId, VisibleProjectionSidecars sidecars) {
        if (rowId <= 0L) return false;
        if (sidecars != null && sidecars.fullTablePreloaded) {
            return sidecars.feedStructuredRowIds.contains(rowId);
        }
        return "1".equals(ExpressRepository.ledgerValueReadOnly(db, rowId, LEDGER_FEED_STATUS_STRUCTURED));
    }
}

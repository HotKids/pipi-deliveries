package me.pipi.deliveries.data;

import android.content.ContentValues;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import me.pipi.deliveries.data.ExpressRepository.AlignmentNode;
import me.pipi.deliveries.data.ExpressRepository.OwnerAttribution;
import me.pipi.deliveries.data.ExpressRepository.StatusAlignmentProbe;
import me.pipi.deliveries.data.ExpressRepository.StoredNode;
import me.pipi.deliveries.data.ExpressRepository.VisibleProjectionSidecars;
import me.pipi.deliveries.data.ExpressRepository.VisibleRow;
import me.pipi.deliveries.model.ExpressItem;
import me.pipi.deliveries.model.ExpressQueryResult;
import me.pipi.deliveries.model.ExpressStatusNormalizer;
import me.pipi.deliveries.model.ExpressTimeline;
import me.pipi.deliveries.model.StatusSemantic;
import org.json.JSONObject;
import static me.pipi.deliveries.data.ExpressRepository.DETAIL_SELECTION_PREFS;
import static me.pipi.deliveries.data.ExpressRepository.LEDGER_DETAIL_WEB_LAG_QUERY;
import static me.pipi.deliveries.data.ExpressRepository.LEDGER_SIGNED_UNION_PAGE;
import static me.pipi.deliveries.data.ExpressRepository.LEDGER_STATUS_ALIGNMENT;
import static me.pipi.deliveries.data.ExpressRepository.LEDGER_STATUS_CLOCK_UNCHANGED;
import static me.pipi.deliveries.data.ExpressRepository.MANUAL_TIMELINE_POLL_INTERVAL_MS;
import static me.pipi.deliveries.data.ExpressRepository.STATUS_ALIGNMENT_MILLIS;
import static me.pipi.deliveries.data.ExpressRepository.TEMPORARY_REVIEWS_ABSENT;
import static me.pipi.deliveries.data.ExpressRepository.detailSelections;

final class ExpressRepositoryHistory {
    private final ExpressRepository repo;

    ExpressRepositoryHistory(ExpressRepository repo) {
        this.repo = repo;
    }

    /**
     * The times the status alignment check compares, for every visible row of {@code bindingSource} with
     * a structured status time that is not cancelled. The headline is the list's own before the headline
     * alignment; the detail time is read from the same quiet detail selection the detail refresh compares
     * before and after itself ({@link #detailPresentation}: no log, no remembered selection) — the
     * selected package, else the row's own feed. A row whose detail has no timed node (an interface 6 row
     * with only its node-less feed) has no D. Lite has no manual sign-off latch and no beta test items.
     */
    List<StatusAlignmentProbe> statusAlignmentProbes(String bindingSource) {
        // AGENTS §9（用户 2026-09-27）：every refresh gate evaluates as if a JD review kept as the first signing were
        // absent, as the list/detail mismatch gate reads both sides.
        return repo.withoutTemporaryReviews(() -> statusAlignmentProbesInternal(bindingSource, 0L));
    }

    /** {@code onlyRowId}: the probe of that one visible row (0 for every row); the detail is read for it only. */
    private List<StatusAlignmentProbe> statusAlignmentProbesInternal(String bindingSource, long onlyRowId) {
        return statusAlignmentProbesInternal(repo.database(), bindingSource, onlyRowId);
    }

    private List<StatusAlignmentProbe> statusAlignmentProbesInternal(
            SQLiteDatabase db, String bindingSource, long onlyRowId) {
        ArrayList<StatusAlignmentProbe> probes = new ArrayList<>();
        for (VisibleRow view : repo.visibleRowViews(
                db, ExpressRepository.clean(bindingSource).toLowerCase(Locale.ROOT), false, false)) {
            ExpressItem row = view.projected;
            if (row == null || onlyRowId > 0L && row.rowId != onlyRowId) continue;
            if (row.semantic == StatusSemantic.UNKNOWN
                    || row.semantic == StatusSemantic.CANCELLED) continue;
            // 「列表展示的结构化状态时间」: only a list status some structured package gives takes part.
            if (view.raw == null) continue;
            // 4039 review (2026-12-08), sweep robustness: one row whose records cannot be read is logged and skipped.
            try {
                List<ExpressQueryResult> donors = repo.statusDonors(db, view.raw, row, view.sidecars);
                if (donors.isEmpty()) continue;
                StatusAlignmentProbe probe = buildSingleRowAlignmentProbe(db, row, view.headline, donors);
                if (probe != null) probes.add(probe);
            } catch (RuntimeException failure) {
                android.util.Log.w("ExpressRepository", "Status alignment probe skipped: "
                        + failure.getClass().getSimpleName());
            }
        }
        return probes;
    }

    StatusAlignmentProbe buildSingleRowAlignmentProbe(
            SQLiteDatabase db,
            ExpressItem row,
            AlignmentNode headline,
            List<ExpressQueryResult> donors) {
        return repo.withoutTemporaryReviews(() -> {
            ExpressItem current = repo.findManualOwner(db, row.rowId);
            if (!ExpressRepository.sameOwnerIdentity(current, row)) return null;
            ManualTimelineAuthorityPolicy.DetailDecision decision =
                    repo.storedDetailDecision(db, current, false);
            ExpressQueryResult shown = decision.candidate == null
                    ? ExpressRepositoryMerge.sourcePackage(current) : decision.candidate.result;
            ExpressTimeline.Track detailNode = null;
            for (ExpressTimeline.Track node : ExpressTimeline.parse(shown.tracksJson, "", "", shown.timelineProvider)) {
                if (node.epochMillis > 0L) { detailNode = node; break; }
            }
            long headlineAt = Math.max(0L, ExpressSourcePolicy.parseEventTime(row.latestTime));
            long detailAt = detailNode == null ? 0L : detailNode.epochMillis;
            return new StatusAlignmentProbe(row, ExpressRepositoryList.alignmentStatusAt(row, donors), headlineAt, detailAt,
                    decision.candidate != null && TimelineSlot.isWebCapture(decision.candidate.provider),
                    headline.semantic, detailNode == null ? StatusSemantic.UNKNOWN : detailNode.semantic,
                    headline.coarse, ExpressRepositoryList.isShunFeng(row) && decision.candidate == null, row.statusEventTime <= 0L,
                    statusClockUnchanged(db, row, current, Math.max(headlineAt, detailAt)));
        });
    }

    /**
     * Owner 2026-12-08 (4039, R1, `状态变了、状态时间没动时，按状态时间未知处理，算作对不上，触发强刷，每组最多 3 次`): the row's last status change kept its
     * status time ({@link #LEDGER_STATUS_CLOCK_UNCHANGED}) and nothing newer than the baseline B of that change has
     * arrived. The record goes stale by itself once the status or its time moves, the headline or detail shows a later
     * node, or any stored, owner-attributed timeline of {@code raw} holds a node newer than B by the signing hold's own
     * test ({@link #newerThanHeadline}). An unreadable record reads as absent (logged), also one that cannot be read as
     * text at all (4039 review (2026-12-08), round 5: a BLOB never breaks the list).
     */
    private boolean statusClockUnchanged(SQLiteDatabase db, ExpressItem row, ExpressItem raw, long newestShownAt) {
        if (row == null || row.rowId <= 0L) return false;
        try {
            String value = ExpressRepository.ledgerValueReadOnly(db, row.rowId, LEDGER_STATUS_CLOCK_UNCHANGED);
            if (value.isEmpty()) return false;
            JSONObject record = new JSONObject(value);
            return row.semantic.name().equals(record.optString("status"))
                    && row.statusEventTime == record.optLong("statusAt", Long.MIN_VALUE)
                    && newestShownAt <= record.optLong("headlineAt")
                    && newerThanHeadline(db, raw, record.optLong("headlineAt"),
                            record.optString("headlineDetail")) == null;
        } catch (org.json.JSONException | RuntimeException malformed) {
            android.util.Log.w("ExpressRepository", "Status clock marker unreadable");
            return false;
        }
    }

    /**
     * 4039 review (2026-12-08), the timelines the owner's R2 hold waits on: the stored, owner-attributed timelines of
     * {@code raw}, in the order the signing hold reads them — its manual packages (Picker and the others, past the
     * foreign-package and source gates), the v5 detail only when this row and binding generation own it (as
     * {@link #detailQuery}, {@link #ownedAccountQuery} and {@link #ownedCainiaoRealPackages} read it), an attached
     * carrier record of the same account and generation ({@link #attachedCarrierStatus}), and the feed itself. Keyed as
     * {@link #alignmentPackages} keys them.
     */
    Map<String, ExpressQueryResult> ownedStoredTimelines(SQLiteDatabase db, ExpressItem raw) {
        Map<String, ExpressQueryResult> packets = new LinkedHashMap<>();
        if (raw == null) return packets;
        VisibleProjectionSidecars sidecars = ExpressRepository.rowProjectionSidecars(db, raw);
        String key = ExpressSourcePolicy.normalizeWaybill(raw.waybill);
        OwnerAttribution queryOwner = sidecars.interface5Owners.get(key);
        boolean queryOwned = queryOwner != null && queryOwner.equals(ExpressRepositoryAttribution.queryOwnerAttribution(db, raw, sidecars));
        for (Map.Entry<String, ExpressQueryResult> entry : repo.alignmentPackages(db, raw, sidecars).entrySet()) {
            if (entry.getValue() == null || "query".equals(entry.getKey()) && !queryOwned) continue;
            packets.put(entry.getKey(), entry.getValue());
        }
        return packets;
    }

    /**
     * The stored timelines a write is about to change, read before it writes any of them: the baseline of a status change
     * it commits is read from these ({@link #stageNotification}). {@code rowWritten}: the row itself was already written,
     * so its feed is left out (the presentation before the change stands for it).
     */
    Map<String, ExpressQueryResult> storedTimelinesBefore(SQLiteDatabase db, ExpressItem raw, boolean rowWritten) {
        Map<String, ExpressQueryResult> packets = ownedStoredTimelines(db, raw);
        if (rowWritten) packets.remove("feed");
        return packets;
    }

    /** Whether {@code node} counts as a node: timed, not in the future, with text, no provider error, no JD review. */
    private static boolean storedNodeValid(ExpressItem raw, ExpressTimeline.Track node, long now) {
        return node.epochMillis > 0L && node.epochMillis <= now && !ExpressRepository.clean(node.detail).isEmpty()
                && !ExpressStatusNormalizer.isProviderErrorDetail(node.detail)
                && !(raw != null && raw.isJingDongSource() && JingDongOrderCompletionPolicy.matches(
                        node.detail, raw.isAccountOrder() ? raw.waybill : ""));
    }

    private static StoredNode storedNode(ExpressQueryResult packet, ExpressTimeline.Track node, String timeline) {
        return new StoredNode(node, TimelineSlot.JT_H5.equals(TimelineSlot.normalize(packet.timelineProvider))
                ? node.displayDetail : node.detail, timeline);
    }

    /** BASE: the newest valid node of {@code packets}; a tie keeps the first found. Null when there is none. */
    static StoredNode newestStoredNode(ExpressItem raw, Map<String, ExpressQueryResult> packets) {
        long now = System.currentTimeMillis();
        StoredNode chosen = null;
        for (Map.Entry<String, ExpressQueryResult> entry : packets.entrySet()) {
            ExpressQueryResult packet = entry.getValue();
            if (packet == null) continue;
            for (ExpressTimeline.Track node : ExpressTimeline.parse(packet.tracksJson, "", "", packet.timelineProvider)) {
                if (!storedNodeValid(raw, node, now)) continue;
                if (chosen == null || node.epochMillis > chosen.node.epochMillis) {
                    chosen = storedNode(packet, node, entry.getKey());
                }
            }
        }
        return chosen;
    }

    /**
     * 4039 review (2026-12-08), R2 a): the newest valid node any stored, owner-attributed timeline of {@code raw} types
     * as signed by its own structured status, whatever its time. SF's account feed is skipped: its coarse nodes are
     * what the SF same-state rule already sets apart ({@link #sfSigningAwaitsNode}). Null when no timeline has one.
     */
    StoredNode signedStoredNode(SQLiteDatabase db, ExpressItem raw) {
        if (raw == null) return null;
        long now = System.currentTimeMillis();
        boolean sf = ExpressRepositoryList.isShunFeng(raw);
        StoredNode chosen = null;
        for (Map.Entry<String, ExpressQueryResult> entry : ownedStoredTimelines(db, raw).entrySet()) {
            if (sf && "feed".equals(entry.getKey())) continue;
            ExpressQueryResult packet = entry.getValue();
            for (ExpressTimeline.Track node : ExpressTimeline.parse(packet.tracksJson, "", "", packet.timelineProvider)) {
                if (node.semantic != StatusSemantic.COMPLETED || !storedNodeValid(raw, node, now)) continue;
                if (chosen == null || node.epochMillis > chosen.node.epochMillis) {
                    chosen = storedNode(packet, node, entry.getKey());
                }
            }
        }
        return chosen;
    }

    /**
     * Owner 2026-12-08 (4039, rule N; 「采纳」 at 22:40, option `同一时间、排在旧头条前面的也算`; the unchanged-clock marker ends by the
     * same test): the node of {@code raw}'s stored, owner-attributed timelines ({@link #ownedStoredTimelines}) that is
     * newer than the baseline B of a change: later than {@code baselineAt}, or at that time and ahead of the B node
     * ({@code baselineDetail} at {@code baselineAt}) in a timeline that holds that node, read newest first with
     * same-time nodes in the source's own order. Without the B node in a timeline, or without its text, only a later
     * time counts there. 4039 review (2026-12-08): a node typed as signed comes first, then the newest; a tie keeps the
     * first found (in the order above, each timeline from its top); null when there is none. Provider errors, JD
     * reviews and future nodes are not nodes. Shared by the signing hold and the unchanged-clock marker.
     *
     * <p>4039 review (2026-12-08), round 3: SF's coarse feed nodes are never newer than B (they are what the SF
     * same-state rule sets apart, as in a)), and a timeline stored oldest first is read in its source's true
     * newest-first order ({@link ExpressTimeline#parseSourceNewestFirst}).
     */
    StoredNode newerThanHeadline(SQLiteDatabase db, ExpressItem raw, long baselineAt, String baselineDetail) {
        if (raw == null || baselineAt <= 0L) return null;
        String oldDetail = ExpressRepository.clean(baselineDetail);
        long now = System.currentTimeMillis();
        boolean sf = ExpressRepositoryList.isShunFeng(raw);
        StoredNode chosen = null;
        for (Map.Entry<String, ExpressQueryResult> entry : ownedStoredTimelines(db, raw).entrySet()) {
            if (sf && "feed".equals(entry.getKey())) continue;
            ExpressQueryResult packet = entry.getValue();
            List<ExpressTimeline.Track> nodes = ExpressTimeline.parseSourceNewestFirst(packet.tracksJson,
                    packet.timelineProvider);
            int old = -1;
            for (int index = 0; !oldDetail.isEmpty() && index < nodes.size(); index++) {
                if (nodes.get(index).epochMillis == baselineAt && oldDetail.equals(ExpressRepository.clean(nodes.get(index).detail))) {
                    old = index;
                    break;
                }
            }
            for (int index = 0; index < nodes.size(); index++) {
                ExpressTimeline.Track node = nodes.get(index);
                boolean newer = node.epochMillis > baselineAt || node.epochMillis == baselineAt && index < old;
                if (!newer || !storedNodeValid(raw, node, now)) continue;
                boolean signed = node.semantic == StatusSemantic.COMPLETED;
                boolean chosenSigned = chosen != null && chosen.node.semantic == StatusSemantic.COMPLETED;
                if (chosen == null || signed && !chosenSigned
                        || signed == chosenSigned && node.epochMillis > chosen.node.epochMillis) {
                    chosen = storedNode(packet, node, entry.getKey());
                }
            }
        }
        return chosen;
    }

    /**
     * 用户 2026-10-02「头条 状态 详情页 都推进到了签收状态（之前京东定的那种临时签收例外）就冻结快递 后续不再进行任何刷新」，
     * 按 5 分钟时间窗口对齐判定: the status (S) is signed and its completion time is valid (positive, not in the future), the
     * list headline (H) is present and not earlier than five minutes before that time, and so is the native detail
     * page's newest node (D) when the row has one. The three times and the five minutes are the status alignment's
     * own ({@link StatusAlignmentProbe}, {@link #STATUS_ALIGNMENT_MILLIS}); an absent D (0) is not compared, as there.
     * Lite's detail pages are all native, so a row whose detail has no timed node is the only row without D. S is
     * structured by construction: only a row whose list status some structured package gives has a probe
     * (「结构化状态是已签收」, the evidence the signed freeze of 2026-09-04 reads).
     */
    static boolean signedTripleReached(StatusSemantic semantic, long statusAt, long headlineAt,
            long detailAt, long now) {
        if (semantic != StatusSemantic.COMPLETED || statusAt <= 0L || statusAt > now) return false;
        long earliest = statusAt - STATUS_ALIGNMENT_MILLIS;
        return headlineAt > 0L && headlineAt >= earliest && (detailAt <= 0L || detailAt >= earliest);
    }

    /**
     * Whether the row of {@code probe} is frozen (四端统一仅停止本机发起的逐票请求): this device makes no more
     * per-row request for it — no background per-parcel query or Picker, no detail entry or pull refresh, no
     * list/detail mismatch query, no status alignment refresh. The account list and what its feed brings go on, and
     * the row thaws by itself once its times no longer meet {@link #signedTripleReached}. Besides those times, none
     * of these may still hold:
     * <ul>
     * <li>an account order without its carrier waybill: its per-row requests are where its identity comes from,
     * which this rule leaves as it is;</li>
     * <li>a JD row whose list headline, or whose detail page's newest node, is a review kept as its first signing
     * (AGENTS §9「临时头条」: the template {@link JingDongOrderCompletionPolicy#matches} the list's signed-headline
     * exception reads);</li>
     * <li>its one union page after signing still due (签收后一次性补查放行执行完毕后再冻结): the detail refresh's own
     * {@code ExpressDetailActivity.signedJingDongHistoryGap} on the inputs that refresh gives it, so a union page
     * captured at or after the completion has spent it, and so has any answer the row's signed ledger recorded for
     * this completion time (优化 1, {@link #signedUnionPageUsed}).</li>
     * </ul>
     */
    boolean signedFrozen(StatusAlignmentProbe probe) {
        return repo.signedFrozen(probe, System.currentTimeMillis());
    }

    boolean signedFrozen(StatusAlignmentProbe probe, long now) {
        if (probe == null || probe.row == null || probe.statusTimeFallback
                || !signedTripleReached(probe.row.semantic, probe.statusAt, probe.headlineAt, probe.detailAt, now)
                || probe.headlineSemantic != StatusSemantic.UNKNOWN && probe.headlineSemantic != StatusSemantic.COMPLETED
                || probe.detailSemantic != StatusSemantic.UNKNOWN && probe.detailSemantic != StatusSemantic.COMPLETED
                || ExpressRepositoryList.isShunFeng(probe.row) && (probe.headlineCoarse || probe.detailCoarse)) return false;
        ExpressItem row = probe.row;
        if (row.isAccountOrder() && row.projectedWaybill.isEmpty()) return false;
        if (!row.isJingDongSource()) return true;
        // The probe reads every kept review as absent (its times are the alignment's); the review rule reads the list
        // headline and the detail page as they show, kept reviews included, as the detail refresh reads them.
        boolean previous = TEMPORARY_REVIEWS_ABSENT.get();
        TEMPORARY_REVIEWS_ABSENT.set(Boolean.FALSE);
        try {
            ExpressItem current = repo.findManualOwner(row.rowId);
            ExpressItem shown = repo.find(row.rowId);
            if (!ExpressRepository.sameOwnerIdentity(current, row) || !ExpressRepository.sameOwnerIdentity(shown, row)) return false;
            String orderId = row.isAccountOrder() ? row.waybill : "";
            if (JingDongOrderCompletionPolicy.matches(shown.latestDetail, orderId)) return false;
            ManualTimelineAuthorityPolicy.Candidate selected = repo.storedDetailDecision(current, false).candidate;
            ExpressQueryResult source = ExpressRepositoryMerge.sourcePackage(current);
            ExpressTimeline.Track newest = ExpressRepositoryAttribution.latestTimedTrack(selected == null ? source : selected.result);
            if (newest != null && JingDongOrderCompletionPolicy.matches(newest.detail, orderId)) return false;
            return !me.pipi.deliveries.feature.express.ExpressDetailActivity.signedJingDongHistoryGap(shown, source,
                    repo.manualTimelineCandidate(repo.database(), current, TimelineSlot.JD_H5),
                    me.pipi.deliveries.feature.express.ExpressDetailActivity.currentDetailComplete(
                            shown, source, selected), repo.signedUnionPageUsed(shown));
        } finally {
            TEMPORARY_REVIEWS_ABSENT.set(previous);
        }
    }

    /** The visible rows of {@code bindingSource} that are {@link #signedFrozen(StatusAlignmentProbe) frozen}. */
    Set<Long> signedFrozenRows(String bindingSource) {
        long now = System.currentTimeMillis();
        HashSet<Long> frozen = new HashSet<>();
        for (StatusAlignmentProbe probe : repo.statusAlignmentProbes(bindingSource)) {
            if (repo.signedFrozen(probe, now)) frozen.add(probe.row.rowId);
        }
        return frozen;
    }

    /**
     * Whether {@code owner}, as the list of its own interface shows it (the detail page's {@code listedItem}), is
     * {@link #signedFrozen(StatusAlignmentProbe) frozen}; false when that list does not show it.
     */
    boolean signedFrozen(ExpressItem owner) {
        if (owner == null || owner.rowId <= 0L) return false;
        String bindingSource = ExpressSourcePolicy.bindingSourceForOwner(
                owner.stateOwner.isEmpty() ? owner.source : owner.stateOwner);
        List<StatusAlignmentProbe> probes = repo.withoutTemporaryReviews(
                () -> statusAlignmentProbesInternal(bindingSource, owner.rowId));
        long now = System.currentTimeMillis();
        for (StatusAlignmentProbe probe : probes) {
            if (ExpressRepository.sameOwnerIdentity(probe.row, owner)) return repo.signedFrozen(probe, now);
        }
        return false;
    }

    /**
     * The status alignment's probe of {@code owner} as the list of its own interface shows it (the same three times the
     * check compares); null when that list does not show it or its status is not structured.
     */
    StatusAlignmentProbe statusAlignmentProbe(ExpressItem owner) {
        return statusAlignmentProbeReadOnly(repo.database(), owner);
    }

    StatusAlignmentProbe statusAlignmentProbeReadOnly(SQLiteDatabase db, ExpressItem owner) {
        if (owner == null || owner.rowId <= 0L) return null;
        return statusAlignmentProbeReadOnly(db, owner, ExpressSourcePolicy.bindingSourceForOwner(
                owner.stateOwner.isEmpty() ? owner.source : owner.stateOwner));
    }

    /** The probe of {@code owner} as the list of {@code bindingSource} shows it; null when that list does not. */
    StatusAlignmentProbe statusAlignmentProbeReadOnly(SQLiteDatabase db, ExpressItem owner,
            String bindingSource) {
        if (owner == null || owner.rowId <= 0L) return null;
        for (StatusAlignmentProbe probe : repo.withoutTemporaryReviews(
                () -> statusAlignmentProbesInternal(db, bindingSource, owner.rowId))) {
            if (ExpressRepository.sameOwnerIdentity(probe.row, owner)) return probe;
        }
        return null;
    }

    /**
     * The (S, H, D) set of the ledger. An unknown status clock (owner 2026-12-08, 4039, R1) is S = 0 keyed by the
     * status (4039 review (2026-12-08); {@code 0:COMPLETED|H|D}), so a signing never inherits the attempts of an
     * earlier same-clock change.
     */
    static String alignmentTimes(StatusAlignmentProbe probe) {
        return (probe.statusClockUnknown ? "0:" + probe.row.semantic.name() : Long.toString(probe.statusAt)) + "|"
                + probe.headlineAt + "|" + probe.comparedDetailAt();
    }

    /**
     * The set of {@code probe} without the R1 marker. An attempt finished under it, or under {@link #alignmentTimes},
     * is finished for the list, widget and card headline (4039 review (2026-12-08), rounds 3 and 4: the marker never
     * changes what is shown; {@link #alignmentAttemptFinished}).
     */
    static String plainAlignmentTimes(StatusAlignmentProbe probe) {
        return probe.statusAt + "|" + probe.headlineAt + "|" + probe.comparedDetailAt();
    }

    private JSONObject alignmentRecord(long rowId) {
        SQLiteDatabase db = repo.database();
        repo.migrateLegacyStatusAlignment(db);
        return parseAlignmentRecord(alignmentRecordValue(db, rowId));
    }

    /**
     * The row's alignment record as stored; "" (no record) when it cannot be read as text (logged). 4039 review
     * (2026-12-08), round 5: an unreadable record never breaks the list or the sweep; the next claim replaces it.
     */
    private static String alignmentRecordValue(SQLiteDatabase db, long rowId) {
        try {
            return ExpressRepository.ledgerValueReadOnly(db, rowId, LEDGER_STATUS_ALIGNMENT);
        } catch (RuntimeException unreadable) {
            android.util.Log.w("ExpressRepository", "Status alignment record unreadable");
            return "";
        }
    }

    private static JSONObject parseAlignmentRecord(String value) {
        try {
            return new JSONObject(value);
        } catch (org.json.JSONException legacy) {
            JSONObject migrated = new JSONObject();
            try {
                migrated.put("times", value).put("attempts", value.isEmpty() ? 0 : 1);
            } catch (org.json.JSONException impossible) {
                throw new IllegalStateException(impossible);
            }
            return migrated;
        }
    }

    /** Claims a real request, without treating an unsuccessful attempt as completion. */
    boolean beginStatusAlignment(ExpressItem row, String times, long now) {
        return statusAlignmentClaim(row, times, now, true);
    }

    boolean statusAlignmentDue(ExpressItem row, String times, long now) {
        return statusAlignmentClaim(row, times, now, false);
    }

    private boolean statusAlignmentClaim(ExpressItem row, String times, long now, boolean commit) {
        if (row == null || repo.findRaw(row.rowId) == null) return false;
        JSONObject record = alignmentRecord(row.rowId);
        boolean same = times.equals(record.optString("times"));
        // 4039 review (2026-12-08), round 11 (L1): a claim of a set that is none of the row's current sets is stale
        // (its times were read before the row changed). It is refused, so it never resets the progress the record
        // keeps for the current sets; the next check claims with fresh times.
        StatusAlignmentProbe current = claimedProbe(repo.database(), row, times);
        if (current == null) return false;
        StatusSemantic status = current.row.semantic;
        StatusSemantic headline = current.headlineSemantic;
        // Completion needs its state snapshot; missing or corrected enums retain only the consumed budget.
        boolean completedStateApplies = record.has("status") && record.has("headlineStatus")
                && (status == StatusSemantic.UNKNOWN || status.name().equals(record.optString("status")))
                && (headline == StatusSemantic.UNKNOWN || headline.name().equals(record.optString("headlineStatus")));
        // 4039 review (2026-12-08), R1 per-status budget (third-round amendment): a set claimed earlier under the same
        // plain times keeps its attempts and its last attempt when it comes back after another set of those times.
        String plain = plainAlignmentTimes(current);
        JSONObject progress = same ? record : earlierAlignmentProgress(record, times, plain);
        int attempts = progress == null ? 0 : progress.optInt("attempts");
        long last = progress == null ? 0L : progress.optLong("lastAt");
        long interval = alignmentInterval(row);
        // 4039 review (2026-12-08), done groups: new evidence without the node a waiting signing card needs does not
        // complete the set for that card; only three attempts, or the card's own counts, end its forcing.
        if (same && record.optBoolean("done") && completedStateApplies && !repo.signingAwaitsNode(row)
                || attempts >= 3 || last > 0L && now - last < interval) return false;
        if (!commit) return true;
        try {
            // The signing hold this attempt starts under (4039 review (2026-12-08), count-after-hold): only a refresh
            // started after a hold was created counts toward it.
            JSONObject next = new JSONObject().put("times", times).put("attempts", attempts + 1)
                    .put("lastAt", now).put("finished", same && record.optBoolean("finished")).put("done", false)
                    .put("status", status.name()).put("headlineStatus", headline.name())
                    .put("signingHold", ExpressRepositoryNotifications.signingHoldId(repo.database(), row.rowId));
            // 4039 review (2026-12-08), rounds 4 and 5: a claim of the probe's set stores its plain set, and never
            // erases what a finished attempt of that plain set shows ({@link #alignmentAttemptFinished}). Round 11
            // (L1): the detail entry's web-lag set groups its progress with the probe's sets ({@code group}) without
            // standing for the plain set's finished attempt.
            next.put("group", plain);
            if (times.equals(alignmentTimes(current)) || times.equals(plainAlignmentTimes(current))) {
                next.put("plain", plain);
            }
            JSONObject earlier = alignmentProgressOfPlain(record, plain, times);
            if (earlier.length() > 0) next.put("sets", earlier);
            String plainFinished = carriedPlainFinished(record, current, times);
            if (!plainFinished.isEmpty()) next.put("plainFinished", plainFinished);
            return repo.claimLedger(row.rowId, LEDGER_STATUS_ALIGNMENT, next.toString());
        } catch (org.json.JSONException impossible) { throw new IllegalStateException(impossible); }
    }

    /** The ordinary interval between two alignment attempts of {@code row}. */
    static long alignmentInterval(ExpressItem row) {
        return row.manuallyAdded ? MANUAL_TIMELINE_POLL_INTERVAL_MS : 15L * 60_000L;
    }

    /**
     * Whether the set {@code times} of {@code row} has spent its three attempts (a row no longer stored has too), also
     * when another set of the same plain times was claimed since (4039 review (2026-12-08), R1 per-status budget).
     * Neither the ordinary interval nor completion by newer evidence is spent: a waiting signing card ignores
     * completion (4039 review (2026-12-08), done groups), and an R1 row
     * ({@link StatusAlignmentProbe#statusClockUnknown}) passes the signed freeze in the alignment check only while its
     * set is not spent.
     */
    boolean statusAlignmentSpent(ExpressItem row, String times) {
        if (row == null || repo.findRaw(row.rowId) == null) return true;
        JSONObject record = alignmentRecord(row.rowId);
        if (times.equals(record.optString("times"))) return record.optInt("attempts") >= 3;
        JSONObject sets = record.optJSONObject("sets");
        if (sets == null || !sets.has(times)) return false;
        StatusAlignmentProbe current = claimedProbe(repo.database(), row, times);
        JSONObject progress = current == null ? null
                : earlierAlignmentProgress(record, times, plainAlignmentTimes(current));
        return progress != null && progress.optInt("attempts") >= 3;
    }

    /**
     * 4039 review (2026-12-08), round 11 (L1): the probe of {@code row} of which {@code times} is a set, as the list of
     * its own interface shows it, else as the other interface's list does (a manual row is listed under both, and the
     * check claims as the selected list shows it); null when {@code times} is a set of neither (a stale claim). A set is
     * the probe's {@link #alignmentTimes}, its {@link #plainAlignmentTimes}, or the detail entry's web-lag set (the
     * status, headline and web-capture detail times).
     */
    private StatusAlignmentProbe claimedProbe(SQLiteDatabase db, ExpressItem row, String times) {
        if (row == null || row.rowId <= 0L) return null;
        String own = ExpressSourcePolicy.bindingSourceForOwner(row.stateOwner.isEmpty() ? row.source : row.stateOwner);
        for (String binding : new String[]{own, "interface5".equals(own) ? "interface6" : "interface5"}) {
            StatusAlignmentProbe probe = statusAlignmentProbeReadOnly(db, row, binding);
            if (probe != null && (times.equals(alignmentTimes(probe)) || times.equals(plainAlignmentTimes(probe))
                    || times.equals(probe.statusAt + "|" + probe.headlineAt + "|" + probe.detailAt))) return probe;
        }
        return null;
    }

    /**
     * 4039 review (2026-12-08), R1 per-status budget (third-round amendment: a status that comes back at the same clock
     * never regains its attempts): the attempts and last attempt {@code times} spent earlier under {@code plain}, kept
     * while the record's sets share those plain times; null when there are none, or the plain times changed (a reset).
     */
    private static JSONObject earlierAlignmentProgress(JSONObject record, String times, String plain) {
        if (plain.isEmpty() || !plain.equals(alignmentGroup(record))) return null;
        JSONObject sets = record.optJSONObject("sets");
        return sets == null ? null : sets.optJSONObject(times);
    }

    /**
     * The progress of every set of {@code plain} but {@code claimed}, for the record a claim of {@code claimed} writes:
     * the sets the record already kept, and the set the record held until now, when the record was of the same plain
     * times. Empty when the plain times changed.
     */
    private static JSONObject alignmentProgressOfPlain(JSONObject record, String plain, String claimed) {
        JSONObject kept = new JSONObject();
        if (!plain.equals(alignmentGroup(record))) return kept;
        try {
            JSONObject sets = record.optJSONObject("sets");
            if (sets != null) {
                for (java.util.Iterator<String> keys = sets.keys(); keys.hasNext(); ) {
                    String key = keys.next();
                    JSONObject progress = sets.optJSONObject(key);
                    if (progress != null && !key.equals(claimed)) kept.put(key, progress);
                }
            }
            String held = record.optString("times");
            if (!held.isEmpty() && !held.equals(claimed)) {
                kept.put(held, new JSONObject().put("attempts", record.optInt("attempts"))
                        .put("lastAt", record.optLong("lastAt")));
            }
        } catch (org.json.JSONException impossible) { throw new IllegalStateException(impossible); }
        return kept;
    }

    /** The plain times the record's sets share ({@code group}; {@code plain} on a record written before it). */
    private static String alignmentGroup(JSONObject record) {
        return record.has("group") ? record.optString("group") : record.optString("plain");
    }

    boolean alignmentAttemptFinished(long rowId, String times) {
        JSONObject record = alignmentRecord(rowId);
        return times.equals(record.optString("times")) && record.optBoolean("finished");
    }

    /**
     * 4039 review (2026-12-08), rounds 4 and 5: whether an alignment attempt of {@code probe}'s plain set
     * ({@link #plainAlignmentTimes}) has finished, read alike by the list's SF coarse headline
     * ({@link #alignHeadlineToStatus}), the SF signing gates and the claim. A finished record counts when its times are
     * that plain set (HEAD's records) or the plain set its claim stored ({@code plain}, whatever R1 status-keyed times
     * it claimed under: consecutive same-clock changes share one plain set), or when a later claim kept it as
     * {@code plainFinished} in the single-record ledger ({@link #statusAlignmentClaim}). So the marker never changes
     * what a finished attempt shows.
     */
    static boolean alignmentAttemptFinished(SQLiteDatabase db, long rowId, StatusAlignmentProbe probe) {
        return probe != null && alignmentAttemptFinished(
                parseAlignmentRecord(alignmentRecordValue(db, rowId)), probe);
    }

    private static boolean alignmentAttemptFinished(JSONObject record, StatusAlignmentProbe probe) {
        String plain = plainAlignmentTimes(probe);
        if (record.optBoolean("finished")
                && (plain.equals(record.optString("times")) || plain.equals(record.optString("plain")))) return true;
        return plain.equals(record.optString("plainFinished"));
    }

    /**
     * The finished plain set a claim of {@code current}'s set keeps from the record it replaces; empty when the claim is
     * of another set or no attempt of that plain set has finished.
     */
    private static String carriedPlainFinished(JSONObject record, StatusAlignmentProbe current, String times) {
        if (current == null || !times.equals(alignmentTimes(current))) return "";
        return alignmentAttemptFinished(record, current) ? plainAlignmentTimes(current) : "";
    }

    /** Each relevant slot is compared independently; a lagging slot can advance below the global newest time. */
    Map<String, Long> statusAlignmentEvidence(ExpressItem row) {
        Map<String, Long> evidence = new LinkedHashMap<>();
        ExpressItem raw = row == null ? null : repo.findManualOwner(row.rowId);
        if (raw == null) return evidence;
        for (Map.Entry<String, ExpressQueryResult> packet : repo.alignmentPackages(repo.database(), raw,
                ExpressRepository.rowProjectionSidecars(repo.database(), raw)).entrySet()) {
            evidence.put(packet.getKey() + ":track", Kuaidi100TimelinePolicy.latestTimedEventMillis(packet.getValue()));
            evidence.put(packet.getKey() + ":status", packet.getValue().structuredStatusEvidence
                    ? packet.getValue().statusEventTime : 0L);
        }
        return evidence;
    }

    /**
     * An attempt whose request was dispatched: the alignment check claims its attempt only right before it sends the
     * request, and finishes only attempts it claimed.
     */
    void finishStatusAlignment(ExpressItem row, String times, Map<String, Long> before) {
        repo.finishStatusAlignment(row, times, before, true);
    }

    /**
     * Settles an attempt. Owner 2026-12-08 (4039, 3-refresh fallback, `3 次真正发出去的强刷`): it counts toward the row's
     * signing hold only when its request was actually {@code dispatched} (4039 review (2026-12-08), dispatched), and
     * (4039 review (2026-12-08), count-after-hold) it started while that hold already existed (the hold id its claim
     * recorded, {@link #statusAlignmentClaim}); the refresh that delivered the signing never counts. A counted refresh
     * replays the row even when the set's record itself does not change.
     */
    void finishStatusAlignment(ExpressItem row, String times, Map<String, Long> before,
            boolean dispatched) {
        if (row == null || repo.findRaw(row.rowId) == null) return;
        JSONObject started = alignmentRecord(row.rowId);
        String startedUnder = times.equals(started.optString("times")) ? started.optString("signingHold") : "";
        boolean signing = dispatched && repo.countSigningRefresh(row.rowId, startedUnder);
        boolean replayed = finishStatusAlignmentRecord(row, times, before);
        if (signing && !replayed
                && !me.pipi.deliveries.background.ExpressStatusAlignment.notificationAlignmentInProgress(row.rowId)) {
            repo.publicationWorker.execute(() -> repo.replayStatusAlignmentNotification(row));
        }
    }

    /** Settles the set's record; true when that already scheduled the row's notification replay. */
    private boolean finishStatusAlignmentRecord(ExpressItem row, String times, Map<String, Long> before) {
        JSONObject record = alignmentRecord(row.rowId);
        if (!times.equals(record.optString("times"))) return false;
        boolean advanced = false;
        for (Map.Entry<String, Long> current : repo.statusAlignmentEvidence(row).entrySet()) {
            if (current.getValue() > before.getOrDefault(current.getKey(), 0L)) advanced = true;
        }
        try {
            record.put("finished", true).put("done", advanced);
            StatusAlignmentProbe current = repo.statusAlignmentProbe(row);
            if (current != null) record.put("status", current.row.semantic.name())
                    .put("headlineStatus", current.headlineSemantic.name());
            String encoded = record.toString();
            boolean committed = repo.claimLedger(row.rowId, LEDGER_STATUS_ALIGNMENT, encoded);
            // An exact durable duplicate can reconcile a previously failed secondary gate, but publishes no new event.
            if (!committed && !encoded.equals(repo.ledgerValue(row.rowId, LEDGER_STATUS_ALIGNMENT))) return false;
            if (advanced) repo.recordWebLagEntryQuery(row, times);
            if (committed) {
                boolean replay = !me.pipi.deliveries.background.ExpressStatusAlignment
                        .notificationAlignmentInProgress(row.rowId);
                if (replay) repo.publicationWorker.execute(() -> repo.replayStatusAlignmentNotification(row));
                repo.emitInvalidation();
                return replay;
            }
            return false;
        } catch (org.json.JSONException impossible) { throw new IllegalStateException(impossible); }
    }

    /** Only a completed response records the detail entry's one query; failures remain retryable. */
    void recordWebLagEntryQuery(ExpressItem owner, String times) {
        if (owner != null) repo.claimLedger(owner.rowId, LEDGER_DETAIL_WEB_LAG_QUERY, times);
    }

    /**
     * 优化 1：这一行签收后的那一次京粉页（已签收缺口）在它当前的完成时间 T 已经用掉。T 取这一行展示的结构化完成时间（与已签收缺口
     * 同一判据）；不是已签收或没有完成时间的行没有这一代，返回 false。
     */
    boolean signedUnionPageUsed(ExpressItem owner) {
        long completedAt = ExpressRepository.signedLedgerGeneration(owner);
        return completedAt > 0L
                && Long.toString(completedAt).equals(repo.ledgerValue(owner.rowId, LEDGER_SIGNED_UNION_PAGE));
    }

    /**
     * 优化 1：已签收的这一行开过的京粉页有了回答（带节点的包、只抓到部分包，或没有节点的空壳也算），这一代（完成时间 T）的那一次
     * 就用掉了。调用方只在页面有回答时调：网络失败、超时、风控与冷却跳过都不调。
     */
    void recordSignedUnionPage(ExpressItem owner) {
        long completedAt = ExpressRepository.signedLedgerGeneration(owner);
        if (completedAt <= 0L) return;
        repo.claimLedger(owner.rowId, LEDGER_SIGNED_UNION_PAGE, Long.toString(completedAt));
    }

    /** Legacy foreign packets lose their dependent route, sticky choice and terminal latch together. */
    ExpressItem repairForeignManualState(
            SQLiteDatabase db, ExpressItem owner, VisibleProjectionSidecars sidecars) {
        if (owner == null || owner.manuallyAdded
                || !"JingDong".equalsIgnoreCase(owner.sourceProvider)) return owner;
        if (sidecars != null && sidecars.fullTablePreloaded) {
            List<ManualTimelineAuthorityPolicy.Candidate> preloaded =
                    sidecars.manualTimelines.get(ExpressRepositoryAttribution.manualTimelineKey(owner));
            if (preloaded == null || preloaded.isEmpty()) return owner;
            boolean hasForeign = false;
            for (ManualTimelineAuthorityPolicy.Candidate candidate : preloaded) {
                if (candidate != null && ExpressRepository.isForeignManualPackage(owner, candidate.result)) {
                    hasForeign = true;
                    break;
                }
            }
            if (!hasForeign) return owner;
        }
        return repairForeignManualState(db, owner);
    }

    private ExpressItem repairForeignManualState(SQLiteDatabase db, ExpressItem owner) {
        if (owner == null || owner.manuallyAdded
                || !"JingDong".equalsIgnoreCase(owner.sourceProvider)) return owner;
        ArrayList<String> rejected = new ArrayList<>();
        boolean rejectedCompletion = false;
        boolean retainedCompletion = ExpressRepositoryDetailRefresh.trustedCompletion(ExpressRepositoryMerge.sourcePackage(owner), System.currentTimeMillis());
        try (Cursor cursor = db.query(ExpressDatabase.OWNER_MANUAL_TIMELINE_TABLE, null,
                "owner_row_id=? AND normalized_waybill=? AND LOWER(binding_source)=?",
                new String[]{Long.toString(owner.rowId),
                        ExpressSourcePolicy.normalizeWaybill(owner.displayWaybill()),
                        ExpressSourcePolicy.bindingSourceForOwner(owner.stateOwner.isEmpty()
                                ? owner.source : owner.stateOwner)}, null, null, null)) {
            while (cursor.moveToNext()) {
                ManualTimelineAuthorityPolicy.Candidate candidate = ExpressRepositoryDetails.manualTimelineCandidate(cursor);
                if (ExpressRepository.isForeignManualPackage(owner, candidate.result)) {
                    rejected.add(ExpressRepository.text(cursor, "provider"));
                    rejectedCompletion |= candidate.result.semantic == StatusSemantic.COMPLETED;
                } else retainedCompletion |= ExpressRepositoryDetailRefresh.trustedCompletion(candidate.result, System.currentTimeMillis());
            }
        }
        if (rejected.isEmpty()) return owner;
        if (db.isReadOnly()) throw new ExpressReadSidePool.WriteRequiredException();
        try (Cursor cursor = db.query(ExpressDatabase.ACCOUNT_V5_TIMELINE_TABLE, null,
                "normalized_waybill=?", new String[]{ExpressSourcePolicy.normalizeWaybill(owner.waybill)},
                null, null, null)) {
            if (cursor.moveToFirst()) {
                OwnerAttribution stored = OwnerAttribution.fromQueryKey(ExpressRepository.text(cursor, "owner_attribution"));
                if (stored != null && stored.equals(ExpressRepositoryAttribution.queryOwnerAttribution(db, owner))) {
                    retainedCompletion |= ExpressRepositoryDetailRefresh.trustedCompletion(ExpressRepositoryProviders.cleanJdTimeline(
                            ExpressRepositoryAttribution.accountQueryPacket(cursor), owner), System.currentTimeMillis());
                }
            }
        }
        db.beginTransaction();
        try {
            for (String provider : rejected) {
                String[] args = {Long.toString(owner.rowId), provider};
                db.delete(ExpressDatabase.OWNER_MANUAL_TIMELINE_TABLE, "owner_row_id=? AND provider=?", args);
                db.delete(ExpressDatabase.OWNER_MANUAL_ROUTE_TABLE, "owner_row_id=? AND provider=?", args);
                if (TimelineSlot.normalize(provider).equals(ExpressRepository.preferredDetailProvider(owner))) {
                    String key = ExpressRepositoryDetails.detailSelectionKey(owner);
                    detailSelections.remove(key);
                    repo.context.getSharedPreferences(DETAIL_SELECTION_PREFS, 0).edit().remove(key).apply();
                }
            }
            if (rejectedCompletion && !retainedCompletion) {
                ContentValues retained = new ContentValues();
                retained.put("signedRetainedAt", 0L);
                db.update(ExpressDatabase.EXPRESS_TABLE, retained, "_id=?",
                        new String[]{Long.toString(owner.rowId)});
                ContentValues frozen = new ContentValues();
                frozen.put("display_frozen", 0);
                db.update(ExpressDatabase.AUTOMATIC_OWNERSHIP_TABLE, frozen, "owner_row_id=?",
                        new String[]{Long.toString(owner.rowId)});
                owner = owner.withSignedRetainedAt(0L);
            }
            db.setTransactionSuccessful();
        } finally { db.endTransaction(); }
        return owner;
    }
}

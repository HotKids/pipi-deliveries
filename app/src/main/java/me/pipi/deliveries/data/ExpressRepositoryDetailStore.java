package me.pipi.deliveries.data;

import android.content.ContentValues;
import android.database.sqlite.SQLiteDatabase;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import me.pipi.deliveries.data.ExpressRepository.ManualQueryOwnerClaim;
import me.pipi.deliveries.data.ExpressRepository.ManualQueryWrite;
import me.pipi.deliveries.data.ExpressRepository.ManualTimelinePollClaim;
import me.pipi.deliveries.data.ExpressRepository.OwnerAttribution;
import me.pipi.deliveries.model.ExpressItem;
import me.pipi.deliveries.model.ExpressQueryResult;
import me.pipi.deliveries.model.ExpressStatusNormalizer;
import me.pipi.deliveries.model.ExpressTimeline;
import me.pipi.deliveries.model.ManualQuerySuccess;
import me.pipi.deliveries.model.PendingExpressQuery;
import me.pipi.deliveries.model.StatusSemantic;
import me.pipi.deliveries.network.ExpressLog;
import me.pipi.deliveries.network.ExpressQueryCancellation;

final class ExpressRepositoryDetailStore {
    private final ExpressRepository repo;

    ExpressRepositoryDetailStore(ExpressRepository repo) {
        this.repo = repo;
    }

    ExpressItem saveOwnerManualQueryBatch(
            ExpressItem expectedOwner, List<? extends ManualQuerySuccess> successes,
            String phone, String bindingSource) {
        return commitManualQueryBatch(
                expectedOwner, null, null, successes, phone, bindingSource, true, false);
    }

    ExpressItem saveOwnerManualQueryBatch(
            ExpressItem expectedOwner, ManualQueryOwnerClaim expectedOwnerClaim,
            List<? extends ManualQuerySuccess> successes,
            String phone, String bindingSource) {
        if (expectedOwner == null || expectedOwnerClaim == null) return expectedOwner;
        return commitManualQueryBatch(
                expectedOwner, expectedOwnerClaim, null, successes,
                phone, bindingSource, true, false);
    }

    /**
     * Commits a foreground/manual query round. A non-null owner remains an update-only identity
     * boundary; only a query that started without an owner may create the first manual row.
     */
    ExpressItem saveManualQueryBatch(
            ExpressItem expectedOwner, List<? extends ManualQuerySuccess> successes,
            String phone, String bindingSource) {
        return commitManualQueryBatch(
                expectedOwner, null, null, successes, phone, bindingSource, false, true);
    }

    ExpressItem saveManualQueryBatch(
            ExpressItem expectedOwner, ManualQueryOwnerClaim expectedOwnerClaim,
            List<? extends ManualQuerySuccess> successes,
            String phone, String bindingSource) {
        if (expectedOwner != null && expectedOwnerClaim == null) return expectedOwner;
        return commitManualQueryBatch(
                expectedOwner, expectedOwnerClaim, null, successes,
                phone, bindingSource, false, true);
    }

    /** Promotes only the exact hidden-query claim that produced this provider batch. */
    ExpressItem savePendingManualQueryBatch(
            PendingExpressQuery expectedPending,
            List<? extends ManualQuerySuccess> successes) {
        if (expectedPending == null) return null;
        return commitManualQueryBatch(
                null, null, expectedPending, successes, expectedPending.phone,
                expectedPending.bindingSource, false, true);
    }

    ExpressItem saveClaimedManualQueryBatch(
            ExpressItem owner, ManualQueryOwnerClaim ownerClaim,
            List<? extends ManualQuerySuccess> successes, String phone, String bindingSource,
            boolean ownerOnly, ManualTimelinePollClaim pollClaim,
            ExpressQueryCancellation cancellation) {
        if (owner != null && ownerClaim == null) {
            if (pollClaim != null) ExpressLog.write("manual.query.commit", "outcome", "stale");
            return null;
        }
        return commitManualQueryBatch(owner, ownerClaim, null, successes,
                phone, bindingSource, ownerOnly, !ownerOnly, pollClaim, cancellation);
    }

    private ExpressItem commitManualQueryBatch(
            ExpressItem expectedOwner, ManualQueryOwnerClaim expectedOwnerClaim,
            PendingExpressQuery expectedPending,
            List<? extends ManualQuerySuccess> successes,
            String fallbackPhone, String bindingSource,
            boolean ownerOnly, boolean saveSharedTimelines) {
        return commitManualQueryBatch(expectedOwner, expectedOwnerClaim, expectedPending,
                successes, fallbackPhone, bindingSource, ownerOnly, saveSharedTimelines, null, null);
    }

    private ExpressItem commitManualQueryBatch(
            ExpressItem expectedOwner, ManualQueryOwnerClaim expectedOwnerClaim,
            PendingExpressQuery expectedPending,
            List<? extends ManualQuerySuccess> successes,
            String fallbackPhone, String bindingSource,
            boolean ownerOnly, boolean saveSharedTimelines,
            ManualTimelinePollClaim pollClaim, ExpressQueryCancellation cancellation) {
        ArrayList<ManualQueryWrite> writes = manualQueryWrites(
                successes, fallbackPhone, expectedPending);
        // 手动查完没进列表（Fold7 2026-09-05 实测）却弹了成功、开了预览：这里每一条不落库的分支都打一行，
        // 下次一眼看出是哪道门。
        if (writes.isEmpty()) {
            ExpressLog.manualCommitSkipped("no_timed_result", "", successes == null
                    ? 0 : successes.size());
            return expectedOwner;
        }
        String normalized = ExpressSourcePolicy.normalizeWaybill(writes.get(0).result.waybill);
        if (normalized.isEmpty()) {
            ExpressLog.manualCommitSkipped("empty_waybill", "", writes.size());
            return expectedOwner;
        }
        if (expectedPending != null && !normalized.equals(
                ExpressSourcePolicy.normalizeWaybill(expectedPending.waybill))) return null;
        String selectedBindingSource = ExpressRepository.normalizeBindingSource(bindingSource);
        for (ManualQueryWrite write : writes) {
            if (!normalized.equals(
                    ExpressSourcePolicy.normalizeWaybill(write.result.waybill))) {
                throw new IllegalArgumentException(
                        "manual query batch must contain one waybill");
            }
        }

        ExpressItem previous;
        ExpressItem current;
        synchronized (repo) {
            SQLiteDatabase db = repo.database();
            long ownerRowId;
            db.beginTransaction();
            try {
                if (cancellation != null && cancellation.isCancelled()) return null;
                if (pollClaim != null && !repo.manualTimelinePollClaimMatches(db, pollClaim)) {
                    ExpressLog.write("manual.query.commit", "outcome", "stale");
                    return null;
                }
                if (expectedPending != null
                        && !ExpressRepositoryOwnership.pendingManualClaimMatches(db, expectedPending)) {
                    return repo.findRawByWaybill(db, writes.get(0).result.waybill,
                            selectedBindingSource);
                }
                ExpressItem raw = expectedOwner == null
                        ? repo.findRawByWaybill(
                                db, writes.get(0).result.waybill, selectedBindingSource)
                        : repo.findManualOwner(db, expectedOwner.rowId);
                if ((expectedOwner != null && !ExpressRepository.sameOwnerIdentity(raw, expectedOwner))
                        || (expectedOwnerClaim != null
                                && !ExpressRepositoryOwnership.manualQueryOwnerClaimMatches(db, raw, expectedOwnerClaim))) {
                    if (pollClaim != null) ExpressLog.write("manual.query.commit", "outcome", "stale");
                    return raw;
                }
                // A request that started without an owner may only create that first owner. If an
                // owner appeared while the request was in flight, it has no captured attribution.
                if (expectedOwner == null && raw != null) {
                    ExpressLog.manualCommitSkipped("owner_appeared", normalized, writes.size());
                    return raw;
                }
                if (raw != null && !normalized.equals(
                        ExpressSourcePolicy.normalizeWaybill(raw.displayWaybill()))) {
                    ExpressLog.manualCommitSkipped("owner_waybill_mismatch", normalized, writes.size());
                    return raw;
                }
                String rawOwner = raw == null ? ""
                        : raw.stateOwner.isEmpty() ? raw.source : raw.stateOwner;
                if (ownerOnly && (raw == null
                        || !(raw.manuallyAdded || ExpressRepository.isAutomaticAccountOwner(rawOwner)))) {
                    return raw;
                }
                String incomingOwner = manualOwnerSource(
                        writes.get(0).provider, selectedBindingSource);
                if (raw == null && expectedOwner != null) {
                    ExpressLog.manualCommitSkipped("expected_owner_gone", normalized, writes.size());
                    return null;
                }
                if (raw == null && !selectedBindingSource.equals(
                        ExpressSourcePolicy.bindingSourceForOwner(incomingOwner))) {
                    ExpressLog.manualCommitSkipped("binding_source_mismatch", normalized, writes.size());
                    return null;
                }
                if (raw != null) {
                    String ownerBindingSource = ExpressSourcePolicy.bindingSourceForOwner(rawOwner);
                    if (!selectedBindingSource.equals(ownerBindingSource)
                            && !raw.manuallyAdded) {
                        ExpressLog.manualCommitSkipped("automatic_owner_other_binding", normalized, writes.size());
                        return raw;
                    }
                }

                if (ExpressRepository.isCainiaoV5Automatic(raw)) {
                    repo.snapshotCainiaoBaselineIfAligned(db, raw);
                    previous = repo.displayedItemReadOnly(db, raw);
                } else {
                    previous = repo.projectManualTimeline(raw);
                }
                // 4039 review (2026-12-08), BASE: the stored timelines before this write changes any of them.
                Map<String, ExpressQueryResult> storedBefore = raw == null ? null
                        : repo.storedTimelinesBefore(db, raw, false);
                // R1 and the baselines read the row as persisted before this write (4039 review (2026-12-08), round 3,
                // iOS review A).
                ExpressItem persistedBefore = repo.persistedBeforeHold(db, raw);
                if (raw == null) {
                    ManualQueryWrite first = null;
                    for (ManualQueryWrite write : writes) {
                        if (write.hasTimeline || !write.routeUrl.isEmpty()) { first = write; break; }
                    }
                    if (first == null) return null;
                    incomingOwner = manualOwnerSource(first.provider, selectedBindingSource);
                    ownerRowId = db.insertOrThrow(
                            ExpressDatabase.EXPRESS_TABLE, null,
                            repo.newManualOwnerValues(
                                    first.result, first.phone, normalized, incomingOwner));
                    raw = repo.findManualOwner(db, ownerRowId);
                } else {
                    ownerRowId = raw.rowId;
                    if (!raw.manuallyAdded && ExpressRepository.manualResultMarksOwnerManual(raw)) {
                        ContentValues promotion = new ContentValues();
                        promotion.put("data3", "manual");
                        if (raw.phone.isEmpty() && !ExpressRepository.clean(fallbackPhone).isEmpty()) {
                            promotion.put("subPhone", ExpressRepository.clean(fallbackPhone));
                        }
                        if (db.update(ExpressDatabase.EXPRESS_TABLE, promotion, "_id=?",
                                new String[]{Long.toString(ownerRowId)}) != 1) {
                            throw new IllegalStateException("Manual owner disappeared");
                        }
                        raw = repo.findManualOwner(db, ownerRowId);
                    }
                }
                if (raw == null) {
                    throw new IllegalStateException("Manual owner persistence failed");
                }
                String ownerBindingSource = ExpressSourcePolicy.bindingSourceForOwner(
                        raw.stateOwner.isEmpty() ? raw.source : raw.stateOwner);
                boolean displayFrozen = ExpressRepositoryOwnership.isAutomaticDisplayFrozen(db, ownerRowId);
                for (ManualQueryWrite write : writes) {
                    if (ExpressRepositoryDetails.droppedAsForeign(raw, write.result)) continue;
                    if (!write.routeUrl.isEmpty()) {
                        OwnerAttribution attribution = ExpressRepositoryOwnership.currentOwnerAttribution(db, raw);
                        if (attribution != null) {
                            ExpressRepositoryRoutes.saveManualRoute(db, attribution, write);
                        }
                    }
                    if (!write.hasTimeline
                            && !ManualTimelineAuthorityPolicy.hasStructuredStatus(write.result)) continue;
                    if (write.result.carrierNormalization.present()
                            && !ExpressRepositoryRoutes.keepsLocalCarrier(repo.findManualOwner(db, ownerRowId),
                                    write.result.carrierNormalization)) {
                        ContentValues normalization = new ContentValues();
                        ExpressRepositoryMerge.putCarrierNormalization(normalization, write.result.carrierNormalization);
                        if (db.update(ExpressDatabase.EXPRESS_TABLE, normalization, "_id=?",
                                new String[]{Long.toString(ownerRowId)}) != 1) {
                            throw new IllegalStateException("Manual owner disappeared");
                        }
                    }
                    // 用户 2026-09-28（方案 A「存成候选」）：a signed, frozen JD row keeps its primary H5 page package
                    // (the K100 page, or the J&T page for a J&T / HTKY carrier) in its own slot as a detail
                    // candidate, as iOS keeps manual packages for frozen JD shipments; the row itself and every
                    // other slot stay frozen.
                    if (displayFrozen && !TimelineSlot.K100_H5.equals(TimelineSlot.normalize(write.provider))
                            && !TimelineSlot.JT_H5.equals(TimelineSlot.normalize(write.provider))) continue;
                    ManualTimelineAuthorityPolicy.Candidate cached = repo.manualTimelineCandidate(
                            db, raw, write.provider);
                    ManualTimelineAuthorityPolicy.Candidate refreshed =
                            new ManualTimelineAuthorityPolicy.Candidate(
                                    write.provider, write.result,
                                    write.successAt, write.complete);
                    ManualTimelineAuthorityPolicy.Candidate merged =
                            ManualTimelineAuthorityPolicy.mergeSameProvider(cached, refreshed, previous);
                    if (merged == null) {
                        throw new IllegalStateException(
                                "Manual timeline is not authoritative");
                    }
                    long inserted = db.insertWithOnConflict(
                            ExpressDatabase.OWNER_MANUAL_TIMELINE_TABLE, null,
                            ExpressRepositoryTimeline.manualTimelineValues(
                                    raw, merged, write.phone, ownerBindingSource),
                            SQLiteDatabase.CONFLICT_REPLACE);
                    if (inserted < 0L) {
                        throw new IllegalStateException("Manual timeline persistence failed");
                    }
                    if (!displayFrozen && saveSharedTimelines
                            && (raw.manuallyAdded || !raw.usesSourceManualTakeover())) {
                        repo.saveSharedManualTimeline(db, write);
                    }
                }
                if (expectedPending != null) {
                    int removed = db.delete(ExpressDatabase.KUAIDI100_PENDING_TABLE,
                            "normalized_waybill=? AND LOWER(binding_source)=?"
                                    + " AND created_at=? AND last_attempt_at=?",
                            new String[]{normalized, selectedBindingSource,
                                    Long.toString(expectedPending.createdAt),
                                    Long.toString(expectedPending.lastAttemptAt)});
                    if (removed != 1) {
                        throw new IllegalStateException("Pending manual claim changed");
                    }
                }
                repo.refreshCainiaoBaselineIfAligned(db, repo.findManualOwner(db, ownerRowId));
                current = repo.find(ownerRowId);
                current = repo.stageNotification(db, previous, current, null, storedBefore, persistedBefore);
                if (pollClaim != null && !repo.manualTimelinePollClaimMatches(db, pollClaim)) {
                    ExpressLog.write("manual.query.commit", "outcome", "stale");
                    return null;
                }
                if (cancellation == null) db.setTransactionSuccessful();
                else if (!cancellation.commitIfActive(db::setTransactionSuccessful)) return null;
            } finally {
                db.endTransaction();
            }
        }
        if (pollClaim != null) {
            if (previous == null || current == null) {
                ExpressLog.write("manual.query.commit", "outcome", "stale");
            } else {
                boolean history = !previous.manualTimelineProvider.equals(current.manualTimelineProvider)
                        || !previous.tracksJson.equals(current.tracksJson);
                boolean status = !ExpressRepositoryAttribution.samePresentedStatus(previous, current);
                boolean headline = !ExpressRepositoryAttribution.samePresentedHeadline(previous, current);
                ExpressLog.write("manual.query.commit", "outcome",
                        history || status || headline ? "applied" : "unchanged",
                        "historyChanged", history, "statusChanged", status, "headlineChanged", headline);
            }
        }
        repo.publishChange();
        return current;
    }

    private static ArrayList<ManualQueryWrite> manualQueryWrites(
            List<? extends ManualQuerySuccess> successes,
            String fallbackPhone, PendingExpressQuery pending) {
        ArrayList<ManualQueryWrite> writes = new ArrayList<>();
        if (successes == null) return writes;
        for (ManualQuerySuccess success : successes) {
            if (success == null || success.result == null) continue;
            String provider = TimelineSlot.normalize(success.provider);
            if (provider.isEmpty()) {
                provider = TimelineSlot.normalize(success.result.timelineProvider);
            }
            if (provider.isEmpty()) continue;
            boolean hasTimeline = Kuaidi100TimelinePolicy.hasTimedTracking(success.result);
            String routeUrl = ManualRoutePolicy.meizuKuaidi100Url(
                    provider, success.result);
            if (!hasTimeline && routeUrl.isEmpty()
                    && !ManualTimelineAuthorityPolicy.hasStructuredStatus(success.result)) continue;
            ExpressQueryResult result = manualResultForProvider(
                    success.result, provider, pending);
            String phone = result.phone.isEmpty() ? ExpressRepository.clean(fallbackPhone) : result.phone;
            writes.add(new ManualQueryWrite(
                    provider, result, phone,
                    Math.max(1L, success.successAt), success.complete,
                    hasTimeline, routeUrl));
        }
        return writes;
    }

    private static ExpressQueryResult manualResultForProvider(
            ExpressQueryResult result, String provider, PendingExpressQuery pending) {
        String waybill = result.waybill;
        String courierCode = result.courierCode;
        String companyName = result.companyName;
        String detailUrl = result.detailUrl;
        String routeInterface = result.routeInterface;
        String routeCredential = result.routeCredential;
        String phone = result.phone;
        if (pending != null) {
            waybill = ExpressRepository.preferNonEmpty(waybill, pending.waybill);
            courierCode = ExpressRepository.preferNonEmpty(courierCode, pending.courierCode);
            companyName = ExpressRepository.preferNonEmpty(companyName, pending.companyName);
            detailUrl = ExpressRepository.preferNonEmpty(pending.detailUrl, detailUrl);
            routeInterface = ExpressRepository.preferNonEmpty(pending.routeInterface, routeInterface);
            routeCredential = ExpressRepository.preferNonEmpty(pending.routeCredential, routeCredential);
            phone = ExpressRepository.preferNonEmpty(phone, pending.phone);
        }
        return new ExpressQueryResult(
                waybill, courierCode, companyName,
                result.semantic, result.statusEventTime,
                result.latestTime, result.latestDetail, result.tracksJson,
                detailUrl, phone, provider, routeInterface, routeCredential,
                result.sourceProvider, result.carrierNormalization)
                .withCarrierIdentityEvidence(result.carrierIdentityEvidence)
                .withManualStatusEvidence(
                        result.statusDescription, result.structuredStatusEvidence);
    }

    static String manualOwnerSource(String provider, String bindingSource) {
        String slot = TimelineSlot.normalize(provider);
        if (TimelineSlot.V5_QUERY.equals(slot)) return ExpressSourcePolicy.SOURCE_INTERFACE5;
        if (TimelineSlot.V6_LIST.equals(slot)) return ExpressSourcePolicy.SOURCE_INTERFACE6;
        // 接口 5 账号下，v4_query 只是手动链的一级，不是这行的归属来源：Meizu 失败、只有 v4_query
        // 成功时，行仍归 I5-K100（跟 EMS 那票一样），否则 bindingSourceForOwner(V4)=interface6 会被
        // 当成绑定来源不符而整批丢弃——查完没进列表的第二个真因（Fold7 2026-09-05 17:27 实测）。
        if (TimelineSlot.V4_QUERY.equals(slot)) {
            return "interface5".equalsIgnoreCase(bindingSource == null ? "" : bindingSource.trim())
                    ? ExpressSourcePolicy.kuaidi100FallbackSource(bindingSource)
                    : ExpressSourcePolicy.SOURCE_V4;
        }
        return ExpressSourcePolicy.kuaidi100FallbackSource(bindingSource);
    }

    /** Automatic H5 enriches detail only; projection and its single package commit together. */
    boolean saveAutomaticDetailTimeline(ExpressItem expectedOwner,
            ManualQueryOwnerClaim claim, ExpressQueryResult result, boolean complete) {
        return saveAutomaticDetailTimeline(expectedOwner, claim, result, complete, null);
    }

    boolean saveAutomaticDetailTimeline(ExpressItem expectedOwner,
            ManualQueryOwnerClaim claim, ExpressQueryResult result, boolean complete,
            ExpressQueryCancellation cancellation) {
        return saveAutomaticDetailTimeline(expectedOwner, claim, result, complete, cancellation,
                result == null ? "" : result.companyName);
    }

    /**
     * T23: {@code projectionCarrier} is the carrier the caller matched before an unprojected order takes
     * the page's waybill (the page's own name, a recognized standard code or an off-table name); it
     * replaces only the name the projection stores, never the package. The page package is unchanged.
     */
    boolean saveAutomaticDetailTimeline(ExpressItem expectedOwner,
            ManualQueryOwnerClaim claim, ExpressQueryResult result, boolean complete,
            ExpressQueryCancellation cancellation, String projectionCarrier) {
        if (expectedOwner == null || result == null
                || !TimelineSlot.isAutomaticH5(result.timelineProvider)) return false;
        boolean changed = false;
        synchronized (repo) {
            SQLiteDatabase db = repo.database();
            db.beginTransaction();
            try {
                if (cancellation != null && cancellation.isCancelled()) return false;
                ExpressItem current = repo.findManualOwner(db, expectedOwner.rowId);
                if (!ExpressRepository.sameOwnerIdentity(current, expectedOwner)
                        || !ExpressRepositoryOwnership.manualQueryOwnerClaimMatches(db, current, claim)
                        || current.manuallyAdded) return false;
                String bindingSource = ExpressSourcePolicy.bindingSourceForOwner(
                        current.stateOwner.isEmpty() ? current.source : current.stateOwner);
                if (!"interface5".equals(bindingSource) && !current.isCainiaoSource()) return false;
                String expectedProvider = current.isCainiaoSource() ? TimelineSlot.CN_H5
                        : "JingDong".equalsIgnoreCase(current.sourceProvider) ? TimelineSlot.JD_H5 : "";
                if (!expectedProvider.equals(result.timelineProvider)) return false;
                String normalized = ExpressSourcePolicy.normalizeWaybill(result.waybill);
                ExpressItem previousPresented = null;
                ExpressItem cainiaoBefore = null;
                // 4039 review (2026-12-08), BASE: the stored timelines before this write changes any of them.
                Map<String, ExpressQueryResult> storedBefore = null;
                ExpressItem persistedBefore = null;
                if (ExpressRepository.isCainiaoV5Automatic(current)) {
                    repo.snapshotCainiaoBaselineIfAligned(db, current);
                    cainiaoBefore = repo.displayedItemReadOnly(db, current);
                    storedBefore = repo.storedTimelinesBefore(db, current, false);
                    persistedBefore = repo.persistedBeforeHold(db, current);
                }
                // AGENTS §9「谁需要自己取运单号」（用户 2026-09-26）：只有京东订单用京粉页取号。其它来源的订单行
                // （接口 5 菜鸟来源等）不投影，走下面的普通保存，页面轨迹存进这一行自己的槽（用户 2026-09-27：
                // 「菜鸟不是会直接返回运单号吗 当然要补轨迹啊」）。
                if (current.isAccountOrder() && current.isJingDongSource()
                        && current.projectedWaybill.isEmpty()) {
                    previousPresented = repo.projectTimelineAuthorities(repo.findRaw(db, current.rowId));
                    if (storedBefore == null) storedBefore = repo.storedTimelinesBefore(db, current, false);
                    if (normalized.equals(ExpressSourcePolicy.normalizeWaybill(current.waybill))
                            || !repo.saveOrderProjection(current, "interface5", result.waybill,
                                    ExpressRepository.clean(projectionCarrier), false)) return false;
                    current = repo.findManualOwner(db, current.rowId);
                    changed = true;
                }
                if (!normalized.equals(ExpressSourcePolicy.normalizeWaybill(current.displayWaybill()))) return false;
                // An incoming capture: only the row's stored completion is prior evidence.
                result = ExpressRepositoryProviders.cleanJdTimeline(result, current, 0L);
                if (ExpressRepositoryDetails.droppedAsForeign(current, result)) return false;
                boolean cainiaoReachedPickup = false;
                // Partial JD captures may resolve identity, but only a proven complete response
                // enters its durable incremental slot. CN keeps any valid timed response.
                if (Kuaidi100TimelinePolicy.hasTimedTracking(result)
                        && (!TimelineSlot.JD_H5.equals(result.timelineProvider) || complete)) {
                    ManualTimelineAuthorityPolicy.Candidate merged = ManualTimelineAuthorityPolicy.mergeSameProvider(
                            repo.manualTimelineCandidate(db, current, result.timelineProvider),
                            new ManualTimelineAuthorityPolicy.Candidate(result.timelineProvider,
                                    result, System.currentTimeMillis(), complete));
                    if (merged == null) return false;
                    cainiaoReachedPickup = TimelineSlot.CN_H5.equals(result.timelineProvider)
                            && Kuaidi100TimelinePolicy.hasPickupEvidence(merged.result);
                    long inserted = db.insertWithOnConflict(ExpressDatabase.OWNER_MANUAL_TIMELINE_TABLE,
                            null, ExpressRepositoryTimeline.manualTimelineValues(current, merged, current.phone, bindingSource),
                            SQLiteDatabase.CONFLICT_REPLACE);
                    if (inserted < 0L) throw new IllegalStateException("Automatic detail persistence failed");
                    changed = true;
                    if (cainiaoBefore != null && TimelineSlot.CN_H5.equals(result.timelineProvider)
                            && ExpressStatusNormalizer.isHeadlinePlaceholder(
                                    ExpressTimeline.displayHeadline(cainiaoBefore), cainiaoBefore.semantic)
                            && cainiaoBefore.semantic != StatusSemantic.UNKNOWN
                            && cainiaoBefore.semantic != StatusSemantic.CANCELLED) {
                        repo.reconcileCainiaoFirstHeadlineAfterDetailWrite(db, current);
                    }
                }
                if (cainiaoReachedPickup) {
                    ContentValues values = new ContentValues();
                    values.put("cainiaoH5FallbackActivatedAtMs", 0L);
                    values.put("cainiaoH5FallbackOwner", "");
                    db.update(ExpressDatabase.EXPRESS_TABLE, values, "_id=?",
                            new String[]{Long.toString(current.rowId)});
                }
                if (cainiaoBefore != null) {
                    ExpressItem refreshedRaw = repo.findManualOwner(db, current.rowId);
                    repo.refreshCainiaoBaselineIfAligned(db, refreshedRaw);
                    ExpressItem cainiaoAfter = repo.displayedItemReadOnly(db, refreshedRaw);
                    if (cainiaoAfter != null && cainiaoBefore.semantic != cainiaoAfter.semantic) {
                        repo.stageNotification(db, cainiaoBefore, cainiaoAfter, null, storedBefore, persistedBefore);
                    } else {
                        // The presentation is held, the raw status may not be (4039 review (2026-12-08), round 3, R1).
                        repo.stageStatusClockOnly(db, persistedBefore, current.rowId, storedBefore);
                    }
                }
                // 跨端对齐裁决 #32（用户 2026-09-26）：京粉页投影落地那一轮与其它投影一样按通知规则推送；只改详情的页面包照旧不推。
                if (previousPresented != null) {
                    repo.stageNotification(db, previousPresented, repo.find(current.rowId), null, storedBefore);
                }
                if (cancellation == null) db.setTransactionSuccessful();
                else if (!cancellation.commitIfActive(db::setTransactionSuccessful)) return false;
            } finally { db.endTransaction(); }
        }
        if (changed) repo.publishChange();
        return true;
    }
}

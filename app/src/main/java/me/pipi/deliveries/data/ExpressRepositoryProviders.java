package me.pipi.deliveries.data;

import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.function.Supplier;
import me.pipi.deliveries.data.ExpressRepository.AutomaticObservation;
import me.pipi.deliveries.data.ExpressRepository.AutomaticOwnershipState;
import me.pipi.deliveries.data.ExpressRepository.CainiaoAlignedBaseline;
import me.pipi.deliveries.data.ExpressRepository.CainiaoFirstHeadlineFlag;
import me.pipi.deliveries.data.ExpressRepository.CainiaoSupplementClaim;
import me.pipi.deliveries.data.ExpressRepository.OrderProjection;
import me.pipi.deliveries.data.ExpressRepository.OwnerAttribution;
import me.pipi.deliveries.data.ExpressRepository.TimelineProjection;
import me.pipi.deliveries.data.ExpressRepository.VisibleProjectionSidecars;
import me.pipi.deliveries.model.CarrierNormalization;
import me.pipi.deliveries.model.ExpressItem;
import me.pipi.deliveries.model.ExpressQueryResult;
import me.pipi.deliveries.model.ExpressStatusNormalizer;
import me.pipi.deliveries.model.ExpressTimeline;
import me.pipi.deliveries.model.StatusSemantic;
import me.pipi.deliveries.model.WorkerStatusProjection;
import me.pipi.deliveries.network.ExpressLog;
import org.json.JSONObject;
import static me.pipi.deliveries.data.ExpressRepository.LEDGER_CAINIAO_ALIGNED_BASELINE;
import static me.pipi.deliveries.data.ExpressRepository.LEDGER_CAINIAO_FIRST_HEADLINE_FLAG;
import static me.pipi.deliveries.data.ExpressRepository.LEDGER_CAINIAO_SUPPLEMENT;
import static me.pipi.deliveries.data.ExpressRepository.STATUS_ALIGNMENT_MILLIS;
import static me.pipi.deliveries.data.ExpressRepository.TEMPORARY_REVIEWS_ABSENT;

final class ExpressRepositoryProviders {
    private final ExpressRepository repo;

    ExpressRepositoryProviders(ExpressRepository repo) {
        this.repo = repo;
    }

    /** Interface 5 owns automatic account state, routing and its same-source timeline. */
    void saveInterface5(ExpressQueryResult result, String phone) {
        saveInterface5(result, phone, repo.bindingGeneration(phone, "interface5"));
    }

    void saveInterface5(
            ExpressQueryResult result, String phone, String bindingGeneration) {
        repo.saveAutomaticObservation(
                result, phone, ExpressSourcePolicy.SOURCE_INTERFACE5,
                bindingGeneration, System.currentTimeMillis());

    }

    /** Interface 6 owns automatic account state and its direct detail route when selected. */
    void saveInterface6(ExpressQueryResult result, String phone) {
        saveInterface6(result, phone, repo.bindingGeneration(phone, "interface6"));
    }

    void saveInterface6(
            ExpressQueryResult result, String phone, String bindingGeneration) {
        repo.saveAutomaticObservation(
                result, phone, ExpressSourcePolicy.SOURCE_INTERFACE6,
                bindingGeneration, System.currentTimeMillis());
    }

    /** Persists discovery state immediately without pretending a placeholder is a full timeline. */
    void saveInterface5OrderSummary(ExpressQueryResult result, String phone) {
        saveInterface5OrderSummary(
                result, phone, repo.bindingGeneration(phone, "interface5"));
    }

    void saveInterface5OrderSummary(
            ExpressQueryResult result, String phone, String bindingGeneration) {
        repo.saveAutomaticObservation(
                projectedOrderCarrierEvidence(result), phone,
                ExpressSourcePolicy.SOURCE_INTERFACE5_JD,
                bindingGeneration, System.currentTimeMillis());
    }

    private ExpressQueryResult projectedOrderCarrierEvidence(ExpressQueryResult result) {
        if (result == null || result.carrierIdentityEvidence) return result;
        OrderProjection projection = repo.orderProjection(
                result.waybill, "interface5");
        return projection.companyName.isEmpty()
                ? result : result.withProjectedCarrierEvidence(ExpressRepositoryRoutes.carrierEvidenceName(projection.companyName));
    }

    /** Query history is update-only and belongs to the owner that initiated the request. */
    boolean saveInterface5Query(
            ExpressQueryResult result, ExpressItem expectedOwner, String bindingGeneration) {
        return repo.saveInterface5Query(result, expectedOwner, bindingGeneration, "");
    }

    /**
     * T23 (user 2026-09-26, 跨端对齐裁决 #28): {@code textProjectionCarrier} is the carrier the caller already
     * matched for the waybill this reply's order text names (a standard code, or an off-table name).
     * Null keeps the order unprojected: the reply is still saved, and later rounds retry recognition
     * from the stored text. The three-argument form keeps its former blank-carrier projection.
     */
    boolean saveInterface5Query(
            ExpressQueryResult result, ExpressItem expectedOwner, String bindingGeneration,
            String textProjectionCarrier) {
        if ((!Kuaidi100TimelinePolicy.hasRealTracking(result)
                && !ManualTimelineAuthorityPolicy.hasStructuredStatus(result))
                || expectedOwner == null) return false;
        SQLiteDatabase db = repo.database();

        db.beginTransaction();
        try {
            ExpressItem current = repo.findManualOwner(db, expectedOwner.rowId);
            ExpressItem previousPresented = null;
            Map<String, ExpressQueryResult> storedBefore = null;
            if (!ExpressRepository.sameOwnerIdentity(current, expectedOwner)
                    || !ExpressSourcePolicy.normalizeWaybill(current.projectedWaybill).equals(
                    ExpressSourcePolicy.normalizeWaybill(expectedOwner.projectedWaybill))
                    || !ExpressSourcePolicy.normalizeWaybill(result.waybill).equals(
                    ExpressSourcePolicy.normalizeWaybill(current.waybill))) return false;
            OwnerAttribution attribution = ExpressRepositoryAttribution.queryOwnerAttribution(db, current);
            if (attribution == null || !"interface5".equals(attribution.bindingSource)
                    || !ExpressRepository.clean(bindingGeneration).equals(attribution.bindingGeneration)
                    || !ExpressRepository.isCurrentBindingGeneration(db, current.phone, "interface5", bindingGeneration)
                    || !current.sourceProvider.equalsIgnoreCase(result.sourceProvider)) return false;
            // AGENTS §9「谁需要自己取运单号」：文案取号只给接口 5 的京东件。
            if (current.isAccountOrder() && current.isJingDongSource()
                    && current.projectedWaybill.isEmpty()) {
                me.pipi.deliveries.feature.express.ExpressOrderTextIdentity.Identity identity =
                        me.pipi.deliveries.feature.express.ExpressOrderTextIdentity.fromTracksJson(
                                result.tracksJson, current.waybill);
                if (identity != null && textProjectionCarrier != null) {
                    previousPresented = repo.projectTimelineAuthorities(repo.findRaw(db, current.rowId));
                    // 4039 review (2026-12-08), BASE: the stored timelines before this write changes any of them.
                    storedBefore = repo.storedTimelinesBefore(db, current, false);
                    if (!repo.saveOrderProjection(current, "interface5", identity.waybill,
                            textProjectionCarrier, false)) return false;
                }
            }
            attribution = ExpressRepositoryAttribution.queryOwnerAttribution(db, repo.findManualOwner(db, current.rowId));
            if (attribution == null) return false;
            ExpressQueryResult cleanedQuery = cleanJdQuery(result);
            boolean cainiaoV5 = isCainiaoV5Automatic(current);
            ExpressItem cainiaoBefore = null;
            ExpressItem cainiaoPersistedBefore = null;
            boolean cainiaoAlreadyAligned = false;
            boolean cainiaoHadRealHeadline = false;
            StatusSemantic cainiaoTargetStatus = StatusSemantic.UNKNOWN;
            long cainiaoLatestStatusAt = 0L;
            if (cainiaoV5) {
                snapshotCainiaoBaselineIfAligned(db, current);
                VisibleProjectionSidecars beforeSidecars = ExpressRepository.rowProjectionSidecars(db, current);
                cainiaoBefore = displayedItemReadOnly(db, current, beforeSidecars);
                if (storedBefore == null) storedBefore = repo.storedTimelinesBefore(db, current, false);
                cainiaoPersistedBefore = repo.persistedBeforeHold(db, current);
                cainiaoHadRealHeadline = cainiaoBefore != null
                        && !ExpressStatusNormalizer.isHeadlinePlaceholder(
                                ExpressTimeline.displayHeadline(cainiaoBefore),
                                cainiaoBefore.semantic);
                cainiaoAlreadyAligned = !cainiaoHasTrajectoryGap(db, current, beforeSidecars);
                ExpressItem unheldBefore = unheldAlignedItem(db, current, beforeSidecars);
                cainiaoLatestStatusAt = unheldBefore == null ? 0L : unheldBefore.statusEventTime;
                cainiaoTargetStatus = unheldBefore != null && unheldBefore.semantic != StatusSemantic.UNKNOWN
                        ? unheldBefore.semantic
                        : (cainiaoBefore == null ? current.semantic : cainiaoBefore.semantic);
                if (Kuaidi100TimelinePolicy.hasRealTracking(cleanedQuery)) {
                    long incomingNewestAt = Kuaidi100TimelinePolicy.latestTimedEventMillis(cleanedQuery);
                    boolean effectiveStatusLag = cainiaoLatestStatusAt > 0L && incomingNewestAt > 0L
                            && incomingNewestAt < cainiaoLatestStatusAt - STATUS_ALIGNMENT_MILLIS;
                    boolean queryOwnStatusLag = cleanedQuery.semantic != StatusSemantic.UNKNOWN
                            && cleanedQuery.statusEventTime > 0L && incomingNewestAt > 0L
                            && incomingNewestAt < cleanedQuery.statusEventTime - STATUS_ALIGNMENT_MILLIS;
                    if (cainiaoTargetStatus == StatusSemantic.UNKNOWN
                            || cainiaoTargetStatus == StatusSemantic.CANCELLED) {
                        if (effectiveStatusLag || queryOwnStatusLag) {
                            return false;
                        }
                    } else if (cainiaoHadRealHeadline && effectiveStatusLag) {
                        return false;
                    }
                    if (cainiaoHadRealHeadline && cainiaoAlreadyAligned && unheldBefore != null
                            && cleanedQuery.semantic != StatusSemantic.UNKNOWN
                            && cleanedQuery.semantic != unheldBefore.semantic
                            && incomingNewestAt < newestOwnedRealTrackAt(db, current, beforeSidecars)
                            && !ManualTimelineAuthorityPolicy.hasStructuredStatus(cleanedQuery)) {
                        return false;
                    }
                }
            }
            ExpressLog.write("account.query.prepared", "waybillTail", ExpressLog.tail(current.displayWaybill()),
                    "sourceProvider", ExpressLog.source(current.sourceProvider, false),
                    "timelineProvider", TimelineSlot.V5_QUERY,
                    "statusSemantic", cleanedQuery.semantic, "statusEventAtMs", cleanedQuery.statusEventTime,
                    "structuredStatus", cleanedQuery.structuredStatusEvidence,
                    "shoppingCompletionRemoved", cleanedQuery != result,
                    "effectiveTrackCount", Kuaidi100TimelinePolicy.timedTrackCount(cleanedQuery));
            repo.saveTimeline(ExpressDatabase.ACCOUNT_V5_TIMELINE_TABLE, cleanedQuery, attribution);
            String projectedWaybill = repo.orderProjection(result.waybill, "interface5").waybill;
            if (!projectedWaybill.isEmpty()
                    && !ExpressSourcePolicy.normalizeWaybill(projectedWaybill).equals(
                    ExpressSourcePolicy.normalizeWaybill(result.waybill))) {
                repo.saveTimeline(ExpressDatabase.ACCOUNT_V5_TIMELINE_TABLE,
                        cleanJdQuery(result.withWaybill(projectedWaybill)), attribution);
            }
            if (current.isAccountOrder()) {
                // Older builds treated an order id as a K100 waybill.
                db.delete(ExpressDatabase.KUAIDI100_TIMELINE_TABLE, "normalized_waybill=?",
                        new String[]{ExpressSourcePolicy.normalizeWaybill(result.waybill)});
            }
            if (cainiaoV5) {
                if (!cainiaoHadRealHeadline
                        && cainiaoTargetStatus != StatusSemantic.UNKNOWN
                        && cainiaoTargetStatus != StatusSemantic.CANCELLED
                        && Kuaidi100TimelinePolicy.hasRealTracking(cleanedQuery)) {
                    reconcileCainiaoFirstHeadlineAfterDetailWrite(db, current);
                }
                ExpressItem afterRaw = repo.findManualOwner(db, current.rowId);
                VisibleProjectionSidecars afterSidecars = ExpressRepository.rowProjectionSidecars(db, afterRaw);
                if (cainiaoHadRealHeadline && cainiaoAlreadyAligned
                        && cainiaoHasTrajectoryGap(db, afterRaw, afterSidecars)) {
                    return false;
                }
                refreshCainiaoBaselineIfAligned(db, afterRaw);
                ExpressItem cainiaoAfter = displayedItemReadOnly(db, afterRaw);
                if (!cainiaoHadRealHeadline && cainiaoAfter != null
                        && cainiaoHasTrajectoryGap(db, afterRaw, afterSidecars)
                        && !ExpressStatusNormalizer.isHeadlinePlaceholder(
                                cainiaoAfter.latestDetail, cainiaoAfter.semantic)) {
                    CainiaoAlignedBaseline existingBaseline = cainiaoAlignedBaseline(db, afterRaw, afterSidecars);
                    if (existingBaseline != null
                            && ExpressStatusNormalizer.isHeadlinePlaceholder(
                                    existingBaseline.latestDetail, existingBaseline.semantic)) {
                        CainiaoAlignedBaseline upgraded = new CainiaoAlignedBaseline(
                                existingBaseline.normalizedWaybill, existingBaseline.bindingGeneration,
                                existingBaseline.semantic, existingBaseline.statusDescription,
                                existingBaseline.statusEventTime, cainiaoAfter.latestDetail,
                                cainiaoAfter.latestTime, cainiaoAfter.tracksJson,
                                existingBaseline.workerStatus);
                        ExpressRepository.putLedger(db, afterRaw.rowId, LEDGER_CAINIAO_ALIGNED_BASELINE, upgraded.encode());
                    }
                }
                if (cainiaoHadRealHeadline && cainiaoAlreadyAligned && cainiaoBefore != null && cainiaoAfter != null) {
                    long beforeHeadlineAt = ExpressSourcePolicy.parseEventTime(cainiaoBefore.latestTime);
                    long afterHeadlineAt = ExpressSourcePolicy.parseEventTime(cainiaoAfter.latestTime);
                    if (cainiaoAfter.statusEventTime < cainiaoBefore.statusEventTime
                            || beforeHeadlineAt > 0L && afterHeadlineAt < beforeHeadlineAt
                            || cainiaoBefore.semantic != cainiaoAfter.semantic
                            && !ExpressSourcePolicy.shouldApplyState("interface5",
                                    cainiaoBefore.semantic, cainiaoBefore.statusEventTime,
                                    "interface5", cainiaoAfter.semantic, cainiaoAfter.statusEventTime)) {
                        return false;
                    }
                }
                if (cainiaoBefore != null && cainiaoAfter != null
                        && cainiaoBefore.semantic != cainiaoAfter.semantic) {
                    repo.stageNotification(db, cainiaoBefore, cainiaoAfter, null, storedBefore, cainiaoPersistedBefore);
                } else {
                    // The presentation is held, the raw status may not be (4039 review (2026-12-08), round 3, R1).
                    repo.stageStatusClockOnly(db, cainiaoPersistedBefore, current.rowId, storedBefore);
                }
            }
            repo.anchorSignedRetention(db, repo.projectTimelineAuthorities(repo.findRaw(db, current.rowId)),
                    System.currentTimeMillis());
            repo.rememberOrderWaybill(db, repo.findRaw(db, current.rowId));
            // 跨端对齐裁决 #32（用户 2026-09-26）：v5_query 文案取号投影落地那一轮与其它投影一样按通知规则推送（已下单 → 已揽收等）；
            // 查询本身落库照旧不推。承运商门与挂靠规则照旧在 stageNotification / 重放里。
            if (previousPresented != null) {
                repo.stageNotification(db, previousPresented, repo.find(current.rowId), null, storedBefore);
            }
            db.setTransactionSuccessful();
        } finally {
            db.endTransaction();
        }
        repo.publishChange();
        return true;
    }

    /**
     * 同源账号记录归属判定（用户 2026-10-03「照 Pipi / iOS 的做法改」）：whether saving this account record of {@code bindingSource} would
     * add a new row — it qualifies for ownership, it is inside the retention window (an expired first sighting is not
     * stored, so it is never recognised), and no row of its waybill exists yet, whatever its source (a manual add, an
     * order projected onto it, a reused number's old row). Reads only; an existing row keeps its recognition after the
     * save, as before.
     */
    boolean createsAutomaticRow(ExpressQueryResult result, String bindingSource) {
        if (result == null || ExpressStatusNormalizer.isProviderErrorDetail(result.latestDetail)) return false;
        String owner = "interface6".equals(ExpressRepository.normalizeBindingSource(bindingSource))
                ? ExpressSourcePolicy.SOURCE_INTERFACE6 : ExpressSourcePolicy.SOURCE_INTERFACE5;
        if (!AutomaticOwnershipPolicy.isQualified(owner, result)
                || ExpressVisibilityPolicy.isExpiredResult(result, System.currentTimeMillis())) return false;
        SQLiteDatabase db = repo.database();
        String normalized = ExpressRepositoryOwnership.automaticIdentity(db, result.waybill, owner);
        if (ExpressAutomaticDeletionFence.blocks(db, ExpressRepositoryRetention.automaticDeletionKey(result.waybill, owner),
                result, true, System.currentTimeMillis())) return false;
        return !normalized.isEmpty() && repo.findAnyRawByIdentity(db, normalized) == null;
    }

    /** Recognition can cache a missing raw carrier; its result never supplies ownership evidence. */
    boolean needsAutomaticCarrierRecognition(
            ExpressQueryResult result, String bindingSource) {
        if (result == null) return false;
        if (result.carrierIdentityEvidence) return repo.createsAutomaticRow(result, bindingSource);
        String provider = AutomaticOwnershipPolicy.providerForPackageOwner(bindingSource);
        if (provider.isEmpty() || ExpressStatusNormalizer.isProviderErrorDetail(result.latestDetail)
                || result.semantic == null || result.semantic == StatusSemantic.UNKNOWN
                || !ExpressSourcePolicy.bindingSourceForOwner(provider).equals(
                        TimelineSlot.bindingSourceOf(result.timelineProvider))
                || ExpressVisibilityPolicy.isExpiredResult(result, System.currentTimeMillis())) return false;
        SQLiteDatabase db = repo.database();
        String normalized = ExpressRepositoryOwnership.automaticIdentity(db, result.waybill, provider);
        if (ExpressAutomaticDeletionFence.blocks(db, ExpressRepositoryRetention.automaticDeletionKey(result.waybill, provider),
                result, true, System.currentTimeMillis())) return false;
        return !normalized.isEmpty() && repo.findAnyRawByIdentity(db, normalized) == null;
    }

    /** Records a schema-valid account refresh; request failures must never call this method. */
    void recordAutomaticRefreshExecuted(
            String ownerProvider, Map<String, Set<String>> seenByGeneration,
            long completedAt) {
        String provider = AutomaticOwnershipPolicy.providerForPackageOwner(ownerProvider);
        if (provider.isEmpty()) return;
        long now = Math.max(1L, completedAt);
        ArrayList<ExpressItem[]> changes = new ArrayList<>();
        synchronized (repo) {
            SQLiteDatabase db = repo.database();
            db.beginTransaction();
            try {
                Map<String, Set<String>> canonicalSeen = new HashMap<>();
                if (seenByGeneration != null) {
                    for (Map.Entry<String, Set<String>> entry
                            : seenByGeneration.entrySet()) {
                        String generation = ExpressRepository.clean(entry.getKey());
                        if (!generation.isEmpty()) {
                            canonicalSeen.put(generation,
                                    canonicalSeenIdentities(db, entry.getValue()));
                        }
                    }
                }
                ArrayList<AutomaticOwnershipState> owned = new ArrayList<>();
                try (Cursor cursor = db.query(
                        ExpressDatabase.AUTOMATIC_OWNERSHIP_TABLE, null,
                        "owner_provider=?", new String[]{provider},
                        null, null, null)) {
                    while (cursor.moveToNext()) {
                        owned.add(ExpressRepositoryOwnership.automaticOwnershipState(cursor));
                    }
                }
                for (AutomaticOwnershipState state : owned) {
                        Set<String> seen = canonicalSeen.get(
                                state.ownerBindingGeneration);
                        if (seen == null) continue;
                        ExpressItem owner = repo.findRaw(db, state.ownerRowId);
                        if (owner == null) continue;
                        String ownerRecord = ExpressRepositoryOwnership.ownerRecordKey(db, state);
                        if (seen.contains(state.normalizedWaybill)) {
                            ExpressRepositoryOwnership.putAutomaticOwnership(
                                    db, state.normalizedWaybill, provider,
                                    state.ownerPhone, state.ownerBindingGeneration,
                                    state.ownerRowId,
                                    state.claimedAt, state.lastObservedAt,
                                    0, "", state.cooldownUntil, state.displayFrozen,
                                    ownerRecord);
                            continue;
                        }
                        ExpressItem displayed = repo.projectTimelineAuthorities(owner);
                        if (displayed != null
                                && displayed.semantic == StatusSemantic.COMPLETED) {
                            ExpressRepositoryOwnership.putAutomaticOwnership(
                                    db, state.normalizedWaybill, provider,
                                    state.ownerPhone, state.ownerBindingGeneration,
                                    state.ownerRowId,
                                    state.claimedAt, state.lastObservedAt,
                                    0, "", state.cooldownUntil, state.displayFrozen,
                                    ownerRecord);
                            continue;
                        }
                        AutomaticObservation next = latestQualifiedObservation(
                                db, state.normalizedWaybill, provider,
                                state.ownerBindingGeneration);
                        if (next == null || now < state.cooldownUntil) {
                            ExpressRepositoryOwnership.putAutomaticOwnership(
                                    db, state.normalizedWaybill, provider,
                                    state.ownerPhone, state.ownerBindingGeneration,
                                    state.ownerRowId,
                                    state.claimedAt, state.lastObservedAt,
                                    1, "misfire_waiting", state.cooldownUntil,
                                    state.displayFrozen, ownerRecord);
                            continue;
                        }
                        ExpressItem previous = repo.projectTimelineAuthorities(owner);
                        long rowId = repo.materializeAutomaticPackage(
                                db, handoffTarget(db, owner, next), next.result, next.phone,
                                next.packageOwner, now, false);
                        boolean frozen = AutomaticOwnershipPolicy.isJingDongSource(
                                next.result.sourceProvider)
                                && next.result.semantic == StatusSemantic.COMPLETED;
                        ExpressRepositoryOwnership.putAutomaticOwnership(
                                db, state.normalizedWaybill, next.provider,
                                next.phone, next.bindingGeneration, rowId,
                                now, next.observedAt, 0, "",
                                now + AutomaticOwnershipPolicy.TAKEOVER_COOLDOWN_MS,
                                frozen, next.recordKey);
                        changes.add(new ExpressItem[]{
                                previous,
                                repo.projectTimelineAuthorities(repo.findRaw(db, rowId))});
                }
                for (ExpressItem[] change : changes) change[1] = repo.stageNotification(db, change[0], change[1]);
                db.setTransactionSuccessful();
            } finally {
                db.endTransaction();
            }
        }
        if (!changes.isEmpty()) repo.publishChange();
    }

    /** Compatibility helper for tests and callers that refresh every current binding together. */
    void recordAutomaticRefreshExecuted(
            String ownerProvider, Set<String> seenWaybills, long completedAt) {
        String provider = AutomaticOwnershipPolicy.providerForPackageOwner(ownerProvider);
        String source = ExpressSourcePolicy.bindingSourceForOwner(provider);
        Map<String, Set<String>> byGeneration = new HashMap<>();
        for (String generation : repo.bindingGenerations(source).values()) {
            byGeneration.put(generation, seenWaybills == null
                    ? new HashSet<>() : new HashSet<>(seenWaybills));
        }
        recordAutomaticRefreshExecuted(ownerProvider, byGeneration, completedAt);
    }

    private static Set<String> canonicalSeenIdentities(
            SQLiteDatabase db, Set<String> seenWaybills) {
        HashSet<String> seen = new HashSet<>();
        if (seenWaybills == null) return seen;
        for (String waybill : seenWaybills) {
            String normalized = ExpressSourcePolicy.normalizeWaybill(waybill);
            if (normalized.isEmpty()) continue;
            seen.add(normalized);
            try (Cursor cursor = db.query(
                    ExpressDatabase.ORDER_PROJECTION_TABLE,
                    new String[]{"normalized_display_waybill"},
                    "normalized_source_id=?", new String[]{normalized},
                    null, null, null)) {
                while (cursor.moveToNext()) {
                    String projected = ExpressRepository.text(cursor, "normalized_display_waybill");
                    if (!projected.isEmpty()) seen.add(projected);
                }
            }
        }
        return seen;
    }

    static AutomaticObservation latestQualifiedObservation(
            SQLiteDatabase db, String normalized, String excludedProvider,
            String excludedGeneration) {
        try (Cursor cursor = db.query(
                ExpressDatabase.AUTOMATIC_OBSERVATION_TABLE, null,
                "normalized_waybill=? AND qualified=1"
                        + " AND NOT (owner_provider=? AND binding_generation=?)",
                new String[]{normalized, excludedProvider, excludedGeneration}, null, null,
                "observed_at DESC, owner_provider ASC, binding_generation ASC", "1")) {
            return cursor.moveToFirst() ? automaticObservation(cursor) : null;
        }
    }

    static AutomaticObservation automaticObservation(Cursor cursor) {
        return automaticObservation(cursor, true);
    }

    static AutomaticObservation automaticObservation(Cursor cursor, boolean decodeRoute) {
        Boolean builtIn = null;
        int storedBuiltIn = (int) ExpressRepository.number(cursor, "carrier_is_built_in");
        if (storedBuiltIn >= 0) builtIn = storedBuiltIn != 0;
        CarrierNormalization normalization = new CarrierNormalization(
                ExpressRepository.text(cursor, "carrier_standard_code"),
                ExpressRepository.text(cursor, "carrier_display_name"),
                ExpressRepository.text(cursor, "carrier_kuaidi100_code"), builtIn,
                ExpressRepository.text(cursor, "carrier_table_version"));
        String provider = ExpressRepository.text(cursor, "owner_provider");
        String obsCacheKey = "obs:" + ExpressRepository.text(cursor, "normalized_waybill") + ":"
                + ExpressRepository.text(cursor, "record_key") + ":" + provider + ":" + ExpressRepository.text(cursor, "binding_generation");
        EncryptedExpressFields.Result routeCredential = decodeRoute
                ? EncryptedExpressFields.tryDecode(obsCacheKey, ExpressRepository.text(cursor, "route_credential"))
                : EncryptedExpressFields.Result.unavailable();
        ExpressQueryResult result = new ExpressQueryResult(
                ExpressRepository.text(cursor, "waybill"), ExpressRepository.text(cursor, "courier_code"),
                ExpressRepository.text(cursor, "company_name"),
                StatusSemantic.fromStored(ExpressRepository.text(cursor, "status_code"), ""),
                ExpressRepository.number(cursor, "status_event_time"),
                ExpressRepository.text(cursor, "latest_time"), ExpressRepository.text(cursor, "latest_detail"),
                ExpressRepository.text(cursor, "tracks_json"),
                routeCredential.available ? ExpressRepository.text(cursor, "detail_url") : "",
                ExpressRepository.text(cursor, "phone"), ExpressRepository.text(cursor, "binding_source"),
                routeCredential.available ? ExpressRepository.text(cursor, "route_interface") : "",
                routeCredential.available ? routeCredential.value : "",
                ExpressRepository.text(cursor, "source_provider"), normalization)
                .withAccountListMetadata(ExpressRepository.text(cursor, "sender_phone"), ExpressRepository.number(cursor, "list_origin_at_ms"));
        String recordKey = ExpressRepository.text(cursor, "record_key");
        return new AutomaticObservation(
                provider, ExpressRepository.text(cursor, "binding_generation"),
                ExpressRepository.text(cursor, "package_owner"), ExpressRepository.text(cursor, "phone"),
                ExpressRepository.number(cursor, "observed_at"), result,
                recordKey.isEmpty() ? ExpressRepository.text(cursor, "waybill") : recordKey);
    }

    /**
     * §5.3/§5.4 handoffs keep T1: a record with the owner row's own number takes over that row as
     * before; any other record (an order on a waybill, another order) takes over with its own row.
     */
    ExpressItem handoffTarget(
            SQLiteDatabase db, ExpressItem ownerRow, AutomaticObservation next) {
        if (next == null) return null;
        if (ExpressRepositoryOwnership.rowOfRecord(ownerRow, next.recordKey, next.packageOwner)) return ownerRow;
        return repo.findRecordRow(db, next.recordKey, next.packageOwner);
    }

    /**
     * The record's own row, whose stored completion is prior evidence for its observation slot; read only
     * when the packet may hold a review.
     */
    ExpressItem observationRow(SQLiteDatabase db, ExpressQueryResult result, String packageOwner) {
        return JingDongOrderCompletionPolicy.mayHaveCandidate(result)
                ? repo.findRecordRow(db, result.waybill, packageOwner) : null;
    }

    /** {@code target}: the stored row this packet is written to, whose completion is prior evidence. */
    ExpressQueryResult cleanJdAutomaticPacket(
            ExpressQueryResult result, String ownerSource, ExpressItem target) {
        if (result == null || !AutomaticOwnershipPolicy.isJingDongSource(result.sourceProvider)
                || !"interface5".equals(ExpressSourcePolicy.bindingSourceForOwner(ownerSource))) {
            return result;
        }
        boolean order = ExpressSourcePolicy.isAccountOrderOwner(ownerSource);
        if (order && repo.orderProjection(result.waybill, "interface5").waybill.isEmpty()) return result;
        if (!JingDongOrderCompletionPolicy.mayHaveCandidate(result)) return result;
        // The stored row shows what its completion was (用户 2026-09-28「修，按规则保留」).
        return JingDongOrderCompletionPolicy.clean(result, order ? result.waybill : "", storedSignedAt(target),
                ExpressRepositoryMerge.sourcePackage(target));
    }

    ExpressQueryResult cleanJdQuery(ExpressQueryResult result) {
        if (result == null) return null;
        ExpressItem owner = repo.findRawByWaybill(result.waybill, "interface5");
        if (owner == null) {
            List<ExpressItem> projected = repo.projectedOrderOwnersForTimeline(result.waybill);
            for (ExpressItem candidate : projected) {
                if (isProjectedJdParcel(candidate)) {
                    owner = candidate;
                    break;
                }
            }
        }
        if (!isProjectedJdParcel(owner)) return result;
        ExpressQueryResult stored = storedQuery(owner, result);
        return cleanJdTimeline(result, owner, storedSignedAt(stored), stored);
    }

    /**
     * The v5_query slot as stored before this packet (a read finds the packet itself); read only when
     * the packet holds a review.
     */
    private ExpressQueryResult storedQuery(ExpressItem owner, ExpressQueryResult packet) {
        if (packet == null || !isProjectedJdParcel(owner) || !JingDongOrderCompletionPolicy.hasCandidate(
                packet, owner.isAccountOrder() ? owner.waybill : "")) return null;
        return repo.timeline(ExpressDatabase.ACCOUNT_V5_TIMELINE_TABLE, packet.waybill, TimelineSlot.V5_QUERY);
    }

    static boolean isProjectedJdParcel(ExpressItem owner) {
        if (owner == null || owner.manuallyAdded
                || !AutomaticOwnershipPolicy.isJingDongSource(owner.sourceProvider)) return false;
        String source = owner.stateOwner.isEmpty() ? owner.source : owner.stateOwner;
        return "interface5".equals(ExpressSourcePolicy.bindingSourceForOwner(source))
                && !owner.displayWaybill().isEmpty()
                && (!owner.isAccountOrder() || !owner.projectedWaybill.isEmpty());
    }

    /** A stored packet: its own stored completion is prior evidence, with the row's. */
    static ExpressQueryResult cleanJdTimeline(ExpressQueryResult result, ExpressItem owner) {
        return JingDongOrderCompletionPolicy.mayHaveCandidate(result)
                ? cleanJdTimeline(result, owner, storedSignedAt(result)) : result;
    }

    ExpressQueryResult cleanStoredQuery(ExpressQueryResult query, ExpressItem owner) {
        ExpressQueryResult stored = storedQuery(owner, query);
        return cleanJdTimeline(query, owner, storedSignedAt(stored), stored);
    }

    /**
     * 用户定 2026-09-27：评价节点只在这一票更早就结构化签收时才删。{@code slotSignedAt} 是同一个槽在这个包之前
     * 存下的结构化签收时间，和这一行自己存下的一起算更早的签收。这一行自己的包和 {@code storedSlot}（那个槽存下的包）
     * 说明存下的签收是哪个节点（用户 2026-09-28「修，按规则保留」）。
     */
    static ExpressQueryResult cleanJdTimeline(
            ExpressQueryResult result, ExpressItem owner, long slotSignedAt, ExpressQueryResult... storedSlot) {
        if (!isProjectedJdParcel(owner) || !JingDongOrderCompletionPolicy.mayHaveCandidate(result)) {
            return result;
        }
        String orderId = owner.isAccountOrder() ? owner.waybill : "";
        ExpressQueryResult[] prior = java.util.Arrays.copyOf(storedSlot, storedSlot.length + 1);
        prior[storedSlot.length] = ExpressRepositoryMerge.sourcePackage(owner);
        ExpressQueryResult cleaned = JingDongOrderCompletionPolicy.clean(result, orderId,
                earliestSignedAt(storedSignedAt(owner), slotSignedAt), prior);
        return TEMPORARY_REVIEWS_ABSENT.get()
                ? JingDongOrderCompletionPolicy.withoutCandidates(cleaned, orderId) : cleaned;
    }

    /** Runs a gate read with every kept review absent (see {@link #TEMPORARY_REVIEWS_ABSENT}). */
    <T> T withoutTemporaryReviews(Supplier<T> read) {
        boolean previous = TEMPORARY_REVIEWS_ABSENT.get();
        TEMPORARY_REVIEWS_ABSENT.set(Boolean.TRUE);
        try {
            return read.get();
        } finally {
            TEMPORARY_REVIEWS_ABSENT.set(previous);
        }
    }

    /** The row's stored structured completion (its feed's Worker status), or 0. */
    static long storedSignedAt(ExpressItem row) {
        if (row == null || row.sourceSemantic != StatusSemantic.COMPLETED
                || row.statusEventTime <= 0L) return 0L;
        WorkerStatusProjection status = WorkerStatusProjection.cached(row.tracksJson);
        return status != null && status.structured
                && status.matches(StatusSemantic.COMPLETED, row.statusEventTime) ? row.statusEventTime : 0L;
    }

    /** A stored packet's structured completion, or 0. */
    private static long storedSignedAt(ExpressQueryResult stored) {
        return stored != null && stored.semantic == StatusSemantic.COMPLETED
                && stored.structuredStatusEvidence && stored.statusEventTime > 0L
                ? stored.statusEventTime : 0L;
    }

    private static long earliestSignedAt(long left, long right) {
        return left > 0L && right > 0L ? Math.min(left, right) : Math.max(left, right);
    }

    /**
     * 用户 2026-09-27：留作第一条签收的评价只是临时轨迹。显示用的判断（签收缺口）拿掉它再看；从不落库。
     */
    static ExpressQueryResult withoutShoppingReviews(ExpressItem owner, ExpressQueryResult packet) {
        if (packet == null || !isProjectedJdParcel(owner)) return packet;
        return JingDongOrderCompletionPolicy.withoutCandidates(
                packet, owner.isAccountOrder() ? owner.waybill : "");
    }

    static ManualTimelineAuthorityPolicy.Candidate withoutShoppingReviews(
            ExpressItem owner, ManualTimelineAuthorityPolicy.Candidate candidate) {
        if (candidate == null) return null;
        ExpressQueryResult bare = withoutShoppingReviews(owner, candidate.result);
        return bare == candidate.result ? candidate : new ManualTimelineAuthorityPolicy.Candidate(
                candidate.provider, bare, candidate.successAt, candidate.complete,
                candidate.providerErrorMetadataInvalidated);
    }

    /** The displayed package of the provider that won the ranking, with its own review nodes. */
    static ManualTimelineAuthorityPolicy.Candidate displayedPackage(
            ManualTimelineAuthorityPolicy.Candidate winner,
            List<ManualTimelineAuthorityPolicy.Candidate> candidates) {
        if (winner == null) return null;
        ManualTimelineAuthorityPolicy.Candidate merged = null;
        for (ManualTimelineAuthorityPolicy.Candidate candidate : candidates) {
            if (candidate == null || !winner.provider.equals(candidate.provider)
                    || !ManualTimelineAuthorityPolicy.isAuthoritative(candidate)) continue;
            merged = merged == null ? candidate
                    : ManualTimelineAuthorityPolicy.mergeSameProvider(merged, candidate);
        }
        return merged == null ? winner : merged;
    }

    /** The newest timed node of a packet that is not a review template, or 0. */
    static long newestNonReviewAt(ExpressItem owner, ExpressQueryResult packet) {
        if (packet == null) return 0L;
        String orderId = owner.isAccountOrder() ? owner.waybill : "";
        for (ExpressTimeline.Track track : ExpressTimeline.parse(packet.tracksJson, "", "")) {
            long at = ExpressSourcePolicy.parseEventTime(track.time);
            if (at > 0L && !JingDongOrderCompletionPolicy.matches(track.detail, orderId)) return at;
        }
        return 0L;
    }

    static ManualTimelineAuthorityPolicy.Candidate cleanJdCandidate(
            ManualTimelineAuthorityPolicy.Candidate candidate, ExpressItem owner) {
        if (candidate == null) return null;
        if (ExpressRepository.isForeignManualPackage(owner, candidate.result)) return null;
        ExpressQueryResult cleaned = cleanJdTimeline(candidate.result, owner);
        return cleaned == candidate.result ? candidate : new ManualTimelineAuthorityPolicy.Candidate(
                candidate.provider, cleaned, candidate.successAt,
                candidate.complete && Kuaidi100TimelinePolicy.hasTimedTracking(cleaned),
                candidate.providerErrorMetadataInvalidated);
    }

    static ExpressItem cleanJdOwner(ExpressItem owner) {
        if (!isProjectedJdParcel(owner)) return owner;
        ExpressQueryResult original = ExpressRepositoryMerge.sourcePackage(owner);
        ExpressQueryResult clean = cleanJdTimeline(original, owner, 0L);
        if (clean == original) return owner;
        long retainedAt = owner.signedRetainedAt;
        // Only an anchor on a review that is itself removed is repaired; a review kept as the
        // first signing keeps the anchor it set.
        if (JingDongOrderCompletionPolicy.removesAt(original, owner.isAccountOrder() ? owner.waybill : "",
                storedSignedAt(owner), retainedAt)) {
            retainedAt = clean.semantic == StatusSemantic.COMPLETED ? clean.statusEventTime : 0L;
        }
        return new ExpressItem(owner.rowId, owner.phone, owner.waybill, owner.courierCode,
                owner.companyName, clean.semantic, clean.statusDescription, clean.latestDetail,
                clean.latestTime, clean.tracksJson, owner.remark, owner.source, owner.detailUrl,
                clean.statusEventTime, owner.updatedAt, owner.stateOwner, owner.routeOwner,
                owner.routeInterface, owner.routeCredential, owner.routeCredentialAvailable,
                owner.projectedWaybill, owner.projectedCompanyName, owner.projectedTracksJson,
                owner.sourceProvider, owner.manuallyAdded, owner.manualTimelineProvider,
                owner.manualTimelineSuccessAt, clean.semantic, owner.carrierNormalization,
                retainedAt);
    }

    static boolean isCainiaoV5Automatic(ExpressItem row) {
        if (row == null || row.manuallyAdded || !row.isCainiaoSource() || row.isAccountOrder()) return false;
        String owner = row.stateOwner.isEmpty() ? row.source : row.stateOwner;
        return "interface5".equals(ExpressSourcePolicy.bindingSourceForOwner(owner));
    }

    static CainiaoFirstHeadlineFlag cainiaoFirstHeadlineFlag(
            SQLiteDatabase db, ExpressItem raw, VisibleProjectionSidecars sidecars) {
        if (!isCainiaoV5Automatic(raw) || raw.rowId <= 0L) return null;
        CainiaoFirstHeadlineFlag flag = sidecars != null && sidecars.cainiaoFirstHeadlineFlags != null
                ? sidecars.cainiaoFirstHeadlineFlags.get(raw.rowId)
                : CainiaoFirstHeadlineFlag.decode(
                        ExpressRepository.ledgerValueReadOnly(db, raw.rowId, LEDGER_CAINIAO_FIRST_HEADLINE_FLAG));
        if (flag == null) return null;
        String waybill = ExpressSourcePolicy.normalizeWaybill(raw.displayWaybill());
        if (waybill.isEmpty() || !waybill.equals(flag.normalizedWaybill)) return null;
        return flag;
    }

    static boolean sourceOwnsHeadline(ExpressItem raw, CainiaoFirstHeadlineFlag flag) {
        if (raw == null || flag == null) return false;
        if (!ExpressStatusNormalizer.isHeadlinePlaceholder(raw.latestDetail, raw.semantic)
                && flag.matches(raw.latestTime, raw.latestDetail)) {
            return true;
        }
        for (ExpressTimeline.Track track : ExpressTimeline.parse(raw.tracksJson, "", "")) {
            if (!ExpressStatusNormalizer.isHeadlinePlaceholder(track.detail, raw.semantic)
                    && flag.matches(track.time, track.detail)) {
                return true;
            }
        }
        return false;
    }

    void reconcileCainiaoFirstHeadlineAfterDetailWrite(
            SQLiteDatabase db, ExpressItem owner) {
        if (owner == null || owner.rowId <= 0L || !isCainiaoV5Automatic(owner)) return;
        CainiaoFirstHeadlineFlag existing = CainiaoFirstHeadlineFlag.decode(
                ExpressRepository.ledgerValueReadOnly(db, owner.rowId, LEDGER_CAINIAO_FIRST_HEADLINE_FLAG));
        ExpressItem afterRaw = repo.findManualOwner(db, owner.rowId);
        if (afterRaw == null) return;
        VisibleProjectionSidecars candidateSidecars = ExpressRepository.rowProjectionSidecars(db, afterRaw);
        candidateSidecars.cainiaoFirstHeadlineFlags.clear();
        ExpressItem candidate = unheldAlignedItem(db, afterRaw, candidateSidecars);
        if (candidate == null
                || candidate.semantic == StatusSemantic.UNKNOWN
                || candidate.semantic == StatusSemantic.CANCELLED) {
            return;
        }
        String detailText = ExpressRepository.clean(candidate.latestDetail);
        if (detailText.isEmpty()
                || ExpressStatusNormalizer.isHeadlinePlaceholder(detailText, candidate.semantic)) {
            return;
        }
        ExpressTimeline.Track selectedTrack = findSelectedCainiaoHeadlineTrack(
                db, afterRaw, candidate, candidateSidecars);
        if (selectedTrack == null) return;
        boolean lagging = cainiaoHasTrajectoryGap(db, afterRaw, candidateSidecars);
        String waybill = ExpressSourcePolicy.normalizeWaybill(afterRaw.displayWaybill());
        if (waybill.isEmpty()) return;
        boolean stageQualified = ExpressStatusNormalizer.headlineStageAtLeastStatus(
                ExpressStatusNormalizer.resolveFirstHeadlineTrackStage(selectedTrack),
                candidate.semantic);
        if (!stageQualified) {
            CainiaoFirstHeadlineFlag suppressed = new CainiaoFirstHeadlineFlag(
                    waybill, "suppressed", selectedTrack.time, selectedTrack.detail);
            ExpressRepository.putLedger(db, afterRaw.rowId, LEDGER_CAINIAO_FIRST_HEADLINE_FLAG, suppressed.encode());
            return;
        }
        if (lagging) {
            CainiaoFirstHeadlineFlag accepted = new CainiaoFirstHeadlineFlag(
                    waybill, "lagging_accepted", selectedTrack.time, selectedTrack.detail);
            ExpressRepository.putLedger(db, afterRaw.rowId, LEDGER_CAINIAO_FIRST_HEADLINE_FLAG, accepted.encode());
            return;
        }
        if (existing != null
                && ("suppressed".equals(existing.mode)
                        || existing.matches(selectedTrack.time, selectedTrack.detail))) {
            db.delete(ExpressDatabase.ROW_LEDGER_TABLE,
                    "owner_row_id=? AND entry=?",
                    new String[]{Long.toString(afterRaw.rowId), LEDGER_CAINIAO_FIRST_HEADLINE_FLAG});
        }
    }

    private ExpressTimeline.Track findSelectedCainiaoHeadlineTrack(
            SQLiteDatabase db,
            ExpressItem raw,
            ExpressItem candidate,
            VisibleProjectionSidecars sidecars) {
        String detailText = ExpressRepository.clean(candidate.latestDetail);
        String timeText = ExpressRepository.clean(candidate.latestTime);
        long headlineAt = ExpressSourcePolicy.parseEventTime(timeText);
        for (ExpressQueryResult packet : ownedCainiaoRealPackages(db, raw, sidecars)) {
            for (ExpressTimeline.Track track : ExpressTimeline.parse(
                    packet.tracksJson, "", "", packet.timelineProvider)) {
                if (track.epochMillis <= 0L || !detailText.equals(ExpressRepository.clean(track.detail))) continue;
                if (timeText.equals(ExpressRepository.clean(track.time))
                        || (headlineAt > 0L && track.epochMillis == headlineAt)) {
                    return track;
                }
            }
        }
        for (ExpressTimeline.Track track : ExpressTimeline.parse(
                candidate.tracksJson, "", "", candidate.manualTimelineProvider)) {
            if (track.epochMillis <= 0L || !detailText.equals(ExpressRepository.clean(track.detail))) continue;
            if (timeText.equals(ExpressRepository.clean(track.time))
                    || (headlineAt > 0L && track.epochMillis == headlineAt)) {
                return track;
            }
        }
        return null;
    }

    ExpressItem suppressRejectedCainiaoFirstHeadline(
            SQLiteDatabase db, ExpressItem raw, ExpressItem presented, VisibleProjectionSidecars sidecars) {
        if (raw == null || presented == null || !isCainiaoV5Automatic(raw)) return presented;
        if (!ExpressStatusNormalizer.isHeadlinePlaceholder(
                ExpressTimeline.displayHeadline(raw), raw.semantic)) {
            return presented;
        }
        if (cainiaoAlignedBaseline(db, raw, sidecars) != null) return presented;
        CainiaoFirstHeadlineFlag flag = cainiaoFirstHeadlineFlag(db, raw, sidecars);
        if (flag != null && "suppressed".equals(flag.mode)
                && flag.matches(presented.latestTime, presented.latestDetail)
                && !matchesSignedAccountDetail(db, raw, presented, sidecars)) {
            return presented.withHeadline("", "").withHeadlineDisplay("");
        }
        return presented;
    }

    // Keep the suppression marker and the signing clock intact, including on pre-upgrade rows.
    private static boolean matchesSignedAccountDetail(
            SQLiteDatabase db, ExpressItem raw, ExpressItem presented, VisibleProjectionSidecars sidecars) {
        if (raw.sourceSemantic != StatusSemantic.COMPLETED || presented.semantic != StatusSemantic.COMPLETED
                || raw.statusEventTime <= 0L || raw.statusEventTime != presented.statusEventTime
                || ExpressTimeline.parseTime(presented.latestTime) != raw.statusEventTime) return false;
        ExpressQueryResult packet = ExpressRepositoryAttribution.ownedAccountQuery(db, raw, raw.waybill, sidecars);
        if (!ManualTimelineAuthorityPolicy.hasStructuredStatus(packet) || packet.semantic != StatusSemantic.COMPLETED
                || !ExpressSourcePolicy.normalizeWaybill(raw.displayWaybill()).equals(
                        ExpressSourcePolicy.normalizeWaybill(packet.waybill))) return false;
        for (ExpressTimeline.Track node : ExpressTimeline.parse(packet.tracksJson, "", "", packet.timelineProvider)) {
            if (node.epochMillis <= 0L || ExpressStatusNormalizer.isHeadlinePlaceholder(node.detail, packet.semantic)) continue;
            return node.epochMillis == raw.statusEventTime && node.detail.equals(presented.latestDetail)
                    && ExpressStatusNormalizer.resolveFirstHeadlineTrackStage(node) == StatusSemantic.UNKNOWN
                    && !ExpressStatusLabels.rules().conflictsWithSignedHeadline(node.detail);
        }
        return false;
    }

    private CainiaoAlignedBaseline cainiaoAlignedBaseline(
            SQLiteDatabase db, ExpressItem raw, VisibleProjectionSidecars sidecars) {
        if (!isCainiaoV5Automatic(raw) || raw.rowId <= 0L
                || raw.sourceSemantic == StatusSemantic.UNKNOWN) return null;
        CainiaoAlignedBaseline baseline = sidecars != null && sidecars.cainiaoBaselines != null
                ? sidecars.cainiaoBaselines.get(raw.rowId)
                : CainiaoAlignedBaseline.decode(ExpressRepository.ledgerValueReadOnly(db, raw.rowId, LEDGER_CAINIAO_ALIGNED_BASELINE));
        if (baseline == null) return null;
        String waybill = ExpressSourcePolicy.normalizeWaybill(raw.displayWaybill());
        if (waybill.isEmpty() || !waybill.equals(baseline.normalizedWaybill)) return null;
        String generation = sidecars != null
                ? sidecars.bindingGeneration(db, raw.phone, "interface5")
                : ExpressRepository.bindingGeneration(db, raw.phone, "interface5");
        if (!baseline.bindingGeneration.isEmpty() && !generation.isEmpty()
                && !generation.equals(baseline.bindingGeneration)) return null;
        return baseline;
    }

    private ExpressItem unheldAlignedItem(
            SQLiteDatabase db, ExpressItem raw, VisibleProjectionSidecars sidecars) {
        if (raw == null) return null;
        VisibleProjectionSidecars effective = sidecars == null ? ExpressRepository.rowProjectionSidecars(db, raw) : sidecars;
        TimelineProjection projection = effective.isDisplayFrozen(db, raw.rowId)
                ? repo.projectFrozenTimelineAuthorities(db, raw, effective)
                : repo.projectTimelineProjection(db, raw, effective);
        return repo.alignHeadlineToStatus(db, raw, projection.item, effective, projection.headline);
    }

    ExpressItem displayedItemReadOnly(SQLiteDatabase db, ExpressItem raw) {
        if (raw == null) return null;
        return displayedItemReadOnly(db, raw, ExpressRepository.rowProjectionSidecars(db, raw));
    }

    private ExpressItem displayedItemReadOnly(
            SQLiteDatabase db, ExpressItem raw, VisibleProjectionSidecars sidecars) {
        if (raw == null) return null;
        ExpressItem unheld = unheldAlignedItem(db, raw, sidecars);
        return holdCainiaoAlignedBaseline(db, raw, unheld, sidecars);
    }

    ExpressItem projectDisplayItem(SQLiteDatabase db, ExpressItem raw) {
        if (raw == null) return null;
        ExpressItem projected = repo.projectTimelineAuthorities(raw);
        if (isCainiaoV5Automatic(raw)) {
            return holdCainiaoAlignedBaseline(db, raw, projected, ExpressRepository.rowProjectionSidecars(db, raw));
        }
        return projected;
    }

    ExpressItem previousAutomaticPresentation(SQLiteDatabase db, ExpressItem raw) {
        if (raw == null) return null;
        if (isCainiaoV5Automatic(raw)) {
            snapshotCainiaoBaselineIfAligned(db, raw);
            return displayedItemReadOnly(db, raw);
        }
        return repo.projectTimelineAuthorities(raw);
    }

    ExpressItem currentAutomaticPresentation(SQLiteDatabase db, ExpressItem raw) {
        if (raw == null) return null;
        if (isCainiaoV5Automatic(raw)) {
            refreshCainiaoBaselineIfAligned(db, raw);
            return displayedItemReadOnly(db, raw);
        }
        return repo.projectTimelineAuthorities(raw);
    }

    ExpressItem holdCainiaoAlignedBaseline(
            SQLiteDatabase db, ExpressItem raw, ExpressItem aligned, VisibleProjectionSidecars sidecars) {
        if (!isCainiaoV5Automatic(raw) || aligned == null
                || aligned.semantic == StatusSemantic.UNKNOWN
                || aligned.semantic == StatusSemantic.CANCELLED) return aligned;
        CainiaoAlignedBaseline baseline = cainiaoAlignedBaseline(db, raw, sidecars);
        if (baseline == null) return aligned;
        if (aligned.statusEventTime == baseline.statusEventTime && aligned.statusEventTime > 0L
                && aligned.statusEventTime <= System.currentTimeMillis()
                && aligned.semantic == StatusSemantic.DELIVERY
                && ManualTimelineAuthorityPolicy.isStation(WorkerStatusProjection.cached(aligned.tracksJson))
                && ManualTimelineAuthorityPolicy.stationCanCorrect(baseline.semantic, baseline.workerStatus)) {
            return aligned;
        }
        if (baseline.semantic == aligned.semantic && aligned.statusEventTime <= baseline.statusEventTime) {
            return aligned;
        }
        if (cainiaoMatchesStatus(db, raw, aligned, sidecars, baseline)) return aligned;
        return applyCainiaoAlignedBaseline(aligned, baseline);
    }

    private static ExpressItem applyCainiaoAlignedBaseline(
            ExpressItem unheld, CainiaoAlignedBaseline baseline) {
        String tracks = Kuaidi100TimelinePolicy.hasTimedTracking(new ExpressQueryResult(
                unheld.waybill, unheld.courierCode, unheld.companyName, unheld.semantic,
                unheld.latestTime, unheld.latestDetail, unheld.tracksJson))
                ? unheld.tracksJson : baseline.tracksJson;
        String attachedTracks = WorkerStatusProjection.attach(tracks, baseline.workerStatus);
        return new ExpressItem(
                unheld.rowId, unheld.phone, unheld.waybill, unheld.courierCode, unheld.companyName,
                baseline.semantic,
                baseline.statusDescription.isEmpty() ? baseline.semantic.label : baseline.statusDescription,
                baseline.latestDetail, baseline.latestTime, attachedTracks,
                unheld.remark, unheld.source, unheld.detailUrl,
                baseline.statusEventTime, unheld.updatedAt,
                unheld.stateOwner, unheld.routeOwner, unheld.routeInterface,
                unheld.routeCredential, unheld.routeCredentialAvailable,
                unheld.projectedWaybill, unheld.projectedCompanyName, unheld.projectedTracksJson,
                unheld.sourceProvider, unheld.manuallyAdded,
                unheld.manualTimelineProvider, unheld.manualTimelineSuccessAt,
                unheld.sourceSemantic, unheld.carrierNormalization, unheld.signedRetainedAt)
                .withAccountListMetadata(unheld.senderPhone, unheld.listOriginAtMs, unheld.sender)
                .withSourceStatusStructured(unheld.sourceStatusStructured)
                .withStatusStructured(baseline.workerStatus != null && baseline.workerStatus.structured);
    }

    private List<ExpressQueryResult> ownedCainiaoRealPackages(
            SQLiteDatabase db, ExpressItem raw, VisibleProjectionSidecars sidecars) {
        ArrayList<ExpressQueryResult> packets = new ArrayList<>();
        if (raw == null) return packets;
        VisibleProjectionSidecars effective = sidecars == null ? ExpressRepository.rowProjectionSidecars(db, raw) : sidecars;
        String key = ExpressSourcePolicy.normalizeWaybill(raw.waybill);
        ExpressQueryResult query = effective.interface5Timelines.get(key);
        OwnerAttribution queryOwner = effective.interface5Owners.get(key);
        if (query != null && queryOwner != null
                && queryOwner.equals(ExpressRepositoryAttribution.queryOwnerAttribution(db, raw, effective))) {
            packets.add(cleanJdTimeline(query, raw));
        }
        for (ManualTimelineAuthorityPolicy.Candidate candidate : repo.eligibleManualCandidates(raw,
                effective.manualTimelines.get(ExpressRepositoryAttribution.manualTimelineKey(raw)))) {
            ManualTimelineAuthorityPolicy.Candidate cleanCandidate = ExpressRepository.sanitizeManualTimelineCandidate(candidate);
            if (cleanCandidate != null && cleanCandidate.result != null) {
                packets.add(cleanCandidate.result);
            }
        }
        packets.add(ExpressRepositoryMerge.sourcePackage(raw));
        return packets;
    }

    private long newestOwnedRealTrackAt(
            SQLiteDatabase db, ExpressItem raw, VisibleProjectionSidecars sidecars) {
        long newest = 0L;
        for (ExpressQueryResult packet : ownedCainiaoRealPackages(db, raw, sidecars)) {
            for (ExpressTimeline.Track track : ExpressTimeline.parse(
                    packet.tracksJson, "", "", packet.timelineProvider)) {
                if (track.epochMillis <= 0L || ExpressRepository.clean(track.detail).isEmpty()
                        || ExpressStatusNormalizer.isNonEventDetail(track.detail)
                        || ExpressStatusNormalizer.isUpdateSummary(track.detail)) continue;
                newest = Math.max(newest, track.epochMillis);
            }
        }
        return newest;
    }

    private boolean cainiaoMatchesStatus(
            SQLiteDatabase db, ExpressItem raw, ExpressItem presented,
            VisibleProjectionSidecars sidecars, CainiaoAlignedBaseline retained) {
        if (!isCainiaoV5Automatic(raw) || presented == null
                || presented.semantic == StatusSemantic.UNKNOWN
                || presented.semantic == StatusSemantic.CANCELLED) return true;
        VisibleProjectionSidecars effective = sidecars == null ? ExpressRepository.rowProjectionSidecars(db, raw) : sidecars;
        boolean structured = raw.sourceStatusStructured
                || raw.statusEventTime > 0L && raw.semantic != StatusSemantic.UNKNOWN
                || !repo.statusDonors(db, raw, presented, effective).isEmpty();
        if (!structured) return true;
        String detailText = ExpressRepository.clean(presented.latestDetail);
        if (detailText.isEmpty() || ExpressStatusNormalizer.isNonEventDetail(detailText)
                || ExpressStatusNormalizer.isUpdateSummary(detailText)) return false;
        long headlineAt = ExpressSourcePolicy.parseEventTime(presented.latestTime);
        if (headlineAt <= 0L) return false;
        long statusAt = presented.statusEventTime;
        if (statusAt > 0L && headlineAt < statusAt - STATUS_ALIGNMENT_MILLIS) return false;
        StatusSemantic headlineSemantic = StatusSemantic.UNKNOWN;
        boolean hasMatchingTrack = false;
        for (ExpressQueryResult packet : ownedCainiaoRealPackages(db, raw, effective)) {
            for (ExpressTimeline.Track track : ExpressTimeline.parse(
                    packet.tracksJson, "", "", packet.timelineProvider)) {
                if (track.epochMillis <= 0L || ExpressRepository.clean(track.detail).isEmpty()
                        || ExpressStatusNormalizer.isNonEventDetail(track.detail)
                        || ExpressStatusNormalizer.isUpdateSummary(track.detail)) continue;
                if (headlineSemantic == StatusSemantic.UNKNOWN
                        && track.epochMillis == headlineAt && detailText.equals(track.detail)
                        && track.semantic != StatusSemantic.UNKNOWN) {
                    headlineSemantic = track.semantic;
                }
                if ((track.semantic == StatusSemantic.UNKNOWN || track.semantic == presented.semantic)
                        && (statusAt <= 0L || track.epochMillis >= statusAt - STATUS_ALIGNMENT_MILLIS)) {
                    hasMatchingTrack = true;
                }
            }
        }
        if (headlineSemantic != StatusSemantic.UNKNOWN && headlineSemantic != presented.semantic) return false;
        if (retained != null && retained.semantic != presented.semantic) {
            long retainedHeadlineAt = ExpressSourcePolicy.parseEventTime(retained.latestTime);
            if (headlineSemantic != presented.semantic && headlineAt <= retainedHeadlineAt
                    && detailText.equals(ExpressRepository.clean(retained.latestDetail))) {
                return false;
            }
        }
        return hasMatchingTrack;
    }

    boolean cainiaoHasTrajectoryGap(ExpressItem row) {
        if (row == null || row.rowId <= 0L) return false;
        SQLiteDatabase db = repo.database();
        ExpressItem raw = repo.findManualOwner(db, row.rowId);
        if (!ExpressRepository.sameOwnerIdentity(raw, row)) return false;
        return cainiaoHasTrajectoryGap(db, raw, ExpressRepository.rowProjectionSidecars(db, raw));
    }

    private boolean cainiaoHasTrajectoryGap(
            SQLiteDatabase db, ExpressItem raw, VisibleProjectionSidecars sidecars) {
        if (!isCainiaoV5Automatic(raw) || raw.sourceSemantic == StatusSemantic.CANCELLED) return false;
        VisibleProjectionSidecars effective = sidecars == null ? ExpressRepository.rowProjectionSidecars(db, raw) : sidecars;
        ExpressItem unheld = unheldAlignedItem(db, raw, effective);
        if (unheld == null || unheld.semantic == StatusSemantic.CANCELLED) return false;
        boolean structured = raw.sourceStatusStructured
                || raw.statusEventTime > 0L && raw.semantic != StatusSemantic.UNKNOWN
                || !repo.statusDonors(db, raw, unheld, effective).isEmpty();
        if (structured && unheld.semantic != StatusSemantic.UNKNOWN) {
            return !cainiaoMatchesStatus(
                    db, raw, unheld, effective, cainiaoAlignedBaseline(db, raw, effective));
        }
        return newestOwnedRealTrackAt(db, raw, effective) <= 0L;
    }

    void snapshotCainiaoBaselineIfAligned(SQLiteDatabase db, ExpressItem raw) {
        if (!isCainiaoV5Automatic(raw) || raw.rowId <= 0L) return;
        VisibleProjectionSidecars sidecars = ExpressRepository.rowProjectionSidecars(db, raw);
        if (cainiaoAlignedBaseline(db, raw, sidecars) != null) return;
        refreshCainiaoBaselineIfAligned(db, raw, sidecars);
    }

    void refreshCainiaoBaselineIfAligned(SQLiteDatabase db, ExpressItem raw) {
        if (!isCainiaoV5Automatic(raw) || raw.rowId <= 0L) return;
        refreshCainiaoBaselineIfAligned(db, raw, ExpressRepository.rowProjectionSidecars(db, raw));
    }

    private void refreshCainiaoBaselineIfAligned(
            SQLiteDatabase db, ExpressItem raw, VisibleProjectionSidecars sidecars) {
        if (!isCainiaoV5Automatic(raw) || raw.rowId <= 0L) return;
        ExpressItem unheld = unheldAlignedItem(db, raw, sidecars);
        if (unheld == null || unheld.semantic == StatusSemantic.UNKNOWN
                || unheld.semantic == StatusSemantic.CANCELLED) return;
        if (!cainiaoMatchesStatus(db, raw, unheld, sidecars, cainiaoAlignedBaseline(db, raw, sidecars))) return;
        String waybill = ExpressSourcePolicy.normalizeWaybill(raw.displayWaybill());
        if (waybill.isEmpty()) return;
        String generation = ExpressRepository.bindingGeneration(db, raw.phone, "interface5");
        String baselineTracks = unheld.tracksJson;
        if (!Kuaidi100TimelinePolicy.hasTimedTracking(new ExpressQueryResult(
                unheld.waybill, unheld.courierCode, unheld.companyName, unheld.semantic,
                unheld.latestTime, unheld.latestDetail, baselineTracks))) {
            for (ExpressQueryResult packet : ownedCainiaoRealPackages(db, raw, sidecars)) {
                if (Kuaidi100TimelinePolicy.hasTimedTracking(packet)) {
                    baselineTracks = packet.tracksJson;
                    break;
                }
            }
        }
        CainiaoAlignedBaseline next = new CainiaoAlignedBaseline(
                waybill, generation, unheld.semantic, unheld.statusDescription,
                unheld.statusEventTime, unheld.latestDetail, unheld.latestTime,
                baselineTracks, WorkerStatusProjection.cached(unheld.tracksJson));
        ExpressRepository.putLedger(db, raw.rowId, LEDGER_CAINIAO_ALIGNED_BASELINE, next.encode());
    }

    private static String cainiaoSupplementFingerprint(ExpressItem raw, String generation) {
        String digits = raw.phone == null ? "" : raw.phone.replaceAll("\\D", "");
        String tail = digits.length() >= 4 ? digits.substring(digits.length() - 4) : digits;
        return ExpressSourcePolicy.normalizeWaybill(raw.displayWaybill()) + ":"
                + ExpressRepository.clean(raw.courierCode).toUpperCase(Locale.ROOT) + ":"
                + tail + ":" + ExpressRepository.clean(generation);
    }

    /**
     * Evaluates whether a Cainiao v5 row needs background detail supplement now, enforcing per-waybill
     * account_detail cooldowns (5m base/no_result, 1m initial exponential timeout backoff, 60m risk-control)
     * and the one-shot forced attempt per new (timesKey, statusSemantic) tuple.
     */
    CainiaoSupplementClaim claimCainiaoSupplement(
            ExpressItem row, boolean cainiaoListUpdated, long now) {
        if (row == null || row.rowId <= 0L) return null;
        SQLiteDatabase db = repo.database();
        ExpressItem raw = repo.findManualOwner(db, row.rowId);
        if (!ExpressRepository.sameOwnerIdentity(raw, row) || !isCainiaoV5Automatic(raw)
                || raw.sourceSemantic == StatusSemantic.CANCELLED) return null;
        String generation = ExpressRepository.bindingGeneration(db, raw.phone, "interface5");
        if (generation.isEmpty()) return null;
        VisibleProjectionSidecars sidecars = ExpressRepository.rowProjectionSidecars(db, raw);
        ExpressItem unheld = unheldAlignedItem(db, raw, sidecars);
        if (unheld == null || unheld.semantic == StatusSemantic.CANCELLED) return null;
        ExpressItem displayed = holdCainiaoAlignedBaseline(db, raw, unheld, sidecars);
        boolean missingRealHeadline = displayed == null
                || ExpressStatusNormalizer.isHeadlinePlaceholder(
                        ExpressTimeline.displayHeadline(displayed), displayed.semantic);
        boolean gap = cainiaoHasTrajectoryGap(db, raw, sidecars);
        if (!cainiaoListUpdated && !gap && !missingRealHeadline) return null;
        long statusAt = Math.max(0L, unheld.statusEventTime);
        long headlineAt = displayed == null ? 0L
                : Math.max(0L, ExpressSourcePolicy.parseEventTime(displayed.latestTime));
        long detailAt = newestOwnedRealTrackAt(db, raw, sidecars);
        String timesKey = statusAt + "|" + headlineAt + "|" + detailAt;
        String tupleKey = timesKey + "|" + unheld.semantic.name();
        boolean hasPriorComparison = statusAt > 0L && (headlineAt > 0L || detailAt > 0L);

        String fingerprint = cainiaoSupplementFingerprint(raw, generation);
        JSONObject schedule = parseSupplementSchedule(
                ExpressRepository.ledgerValueReadOnly(db, raw.rowId, LEDGER_CAINIAO_SUPPLEMENT), fingerprint);
        long nextDueAtMs = schedule.optLong("nextDueAtMs", 0L);
        String lastResult = schedule.optString("lastResult", "");
        String attemptedTuple = schedule.optString("attemptedTuple", "");
        boolean due = nextDueAtMs <= now;
        boolean riskControlled = !due && ("upstream_rejected".equals(lastResult)
                || "invalid_query".equals(lastResult));
        boolean forced = (cainiaoListUpdated || hasPriorComparison) && !tupleKey.equals(attemptedTuple);
        if (forced) {
            if (riskControlled) {
                ExpressLog.line("v5", "v5_query", "cainiao", "skipped",
                        "tail", ExpressLog.tail(raw.displayWaybill()), "reason", "cooldown");
                return null;
            }
        } else {
            if (!Kuaidi100TimelinePolicy.shouldRefresh(raw, null, now)) return null;
            if (!due) {
                ExpressLog.line("v5", "v5_query", "cainiao", "skipped",
                        "tail", ExpressLog.tail(raw.displayWaybill()), "reason", "cooldown");
                return null;
            }
        }
        db.beginTransaction();
        try {
            if (!ExpressRepository.rowExists(db, raw.rowId)) return null;
            schedule.put("fingerprint", fingerprint)
                    .put("attemptedTuple", tupleKey)
                    .put("lastAttemptAtMs", now);
            ExpressRepository.putLedger(db, raw.rowId, LEDGER_CAINIAO_SUPPLEMENT, schedule.toString());
            db.setTransactionSuccessful();
        } catch (org.json.JSONException impossible) {
            throw new IllegalStateException(impossible);
        } finally {
            db.endTransaction();
        }
        return new CainiaoSupplementClaim(raw, generation, fingerprint, tupleKey, forced);
    }

    void recordCainiaoSupplementResult(
            CainiaoSupplementClaim claim, String result, long now) {
        if (claim == null || claim.owner == null || claim.owner.rowId <= 0L) return;
        SQLiteDatabase db = repo.database();
        db.beginTransaction();
        try {
            if (!ExpressRepository.rowExists(db, claim.owner.rowId)) return;
            String effectiveTuple = claim.tupleKey;
            ExpressItem rawAfter = repo.findManualOwner(db, claim.owner.rowId);
            if (rawAfter != null && isCainiaoV5Automatic(rawAfter)) {
                VisibleProjectionSidecars afterSidecars = ExpressRepository.rowProjectionSidecars(db, rawAfter);
                if (cainiaoHasTrajectoryGap(db, rawAfter, afterSidecars)) {
                    ExpressItem unheldAfter = unheldAlignedItem(db, rawAfter, afterSidecars);
                    if (unheldAfter != null && unheldAfter.semantic != StatusSemantic.CANCELLED) {
                        ExpressItem displayedAfter = holdCainiaoAlignedBaseline(db, rawAfter, unheldAfter, afterSidecars);
                        long statusAt = Math.max(0L, unheldAfter.statusEventTime);
                        long headlineAt = displayedAfter == null ? 0L
                                : Math.max(0L, ExpressSourcePolicy.parseEventTime(displayedAfter.latestTime));
                        long detailAt = newestOwnedRealTrackAt(db, rawAfter, afterSidecars);
                        effectiveTuple = statusAt + "|" + headlineAt + "|" + detailAt
                                + "|" + unheldAfter.semantic.name();
                    }
                }
            }
            JSONObject schedule = parseSupplementSchedule(
                    ExpressRepository.ledgerValueReadOnly(db, claim.owner.rowId, LEDGER_CAINIAO_SUPPLEMENT),
                    claim.fingerprint);
            int failures = "success".equals(result)
                    ? 0 : Math.max(0, schedule.optInt("consecutiveFailures", 0)) + 1;
            long intervalMs = cainiaoSupplementIntervalMs(result, failures);
            schedule.put("fingerprint", claim.fingerprint)
                    .put("attemptedTuple", effectiveTuple)
                    .put("lastAttemptAtMs", now)
                    .put("lastSuccessAtMs", "success".equals(result)
                            ? now : schedule.optLong("lastSuccessAtMs", 0L))
                    .put("consecutiveFailures", failures)
                    .put("nextDueAtMs", now + intervalMs)
                    .put("lastResult", ExpressRepository.clean(result));
            ExpressRepository.putLedger(db, claim.owner.rowId, LEDGER_CAINIAO_SUPPLEMENT, schedule.toString());
            db.setTransactionSuccessful();
        } catch (org.json.JSONException impossible) {
            throw new IllegalStateException(impossible);
        } finally {
            db.endTransaction();
        }
    }

    static long cainiaoSupplementIntervalMs(String result, int consecutiveFailures) {
        int failures = Math.max(1, consecutiveFailures);
        switch (ExpressRepository.clean(result)) {
            case "success":
            case "no_result":
                return 5L * 60_000L;
            case "invalid_query":
                return 24L * 60L * 60_000L;
            case "upstream_rejected":
                return 60L * 60_000L;
            case "timeout":
            case "network":
                return Math.min(60L * 60_000L,
                        60_000L * (1L << Math.min(6, Math.max(0, failures - 1))));
            default:
                return Math.min(30L * 60_000L,
                        2L * 60_000L * (1L << Math.min(4, Math.max(0, failures - 1))));
        }
    }

    private static JSONObject parseSupplementSchedule(String rawValue, String expectedFingerprint) {
        if (rawValue != null && !rawValue.isEmpty()) {
            try {
                JSONObject parsed = new JSONObject(rawValue);
                if (expectedFingerprint.equals(parsed.optString("fingerprint"))) return parsed;
            } catch (org.json.JSONException ignored) {}
        }
        return new JSONObject();
    }
}

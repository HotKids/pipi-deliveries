package me.pipi.deliveries.data;

import android.content.ContentValues;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.UUID;
import me.pipi.deliveries.data.ExpressRepository.ManualTimelinePollClaim;
import me.pipi.deliveries.data.ExpressRepository.ManualTimelineRetryState;
import me.pipi.deliveries.model.ExpressItem;
import me.pipi.deliveries.model.ExpressQueryResult;
import me.pipi.deliveries.model.ExpressTimeline;
import me.pipi.deliveries.model.PendingExpressQuery;
import me.pipi.deliveries.model.StatusSemantic;
import static me.pipi.deliveries.data.ExpressRepository.MANUAL_TIMELINE_ACTIVE_LEASE_MS;
import static me.pipi.deliveries.data.ExpressRepository.MANUAL_TIMELINE_FAILURE_COOLDOWN_MS;
import static me.pipi.deliveries.data.ExpressRepository.MANUAL_TIMELINE_FOREGROUND_INTERVAL_MS;
import static me.pipi.deliveries.data.ExpressRepository.MANUAL_TIMELINE_LEASE_PROCESS;
import static me.pipi.deliveries.data.ExpressRepository.MANUAL_TIMELINE_POLL_INTERVAL_MS;
import static me.pipi.deliveries.data.ExpressRepository.PENDING_QUERY_BATCH_SIZE;
import static me.pipi.deliveries.data.ExpressRepository.PENDING_QUERY_RETRY_INTERVAL_MS;
import static me.pipi.deliveries.data.ExpressRepository.PENDING_QUERY_TTL_MS;

final class ExpressRepositoryDetailRefresh {
    private final ExpressRepository repo;

    ExpressRepositoryDetailRefresh(ExpressRepository repo) {
        this.repo = repo;
    }

    /** Atomically reserves one background refresh across concurrent worker executions. */
    ManualTimelinePollClaim claimManualTimelinePoll(
            ExpressItem owner, long now) {
        return claimManualTimelinePoll(owner, now, false, false, false);
    }

    /**
     * Atomically reserves one foreground refresh. A user-forced refresh may bypass elapsed-time
     * cooldowns, but never an attempt whose durable lease is still active.
     */
    ManualTimelinePollClaim claimForegroundManualTimelinePoll(
            ExpressItem owner, long now, boolean force) {
        return claimManualTimelinePoll(owner, now, true, force, false);
    }

    /**
     * Owner 2026-11-10 (item 1): a Home list pull's Picker claim. It keeps the 30-second foreground minimum and obeys
     * the per-waybill 10-minute cooldown measured from the selected authority's {@code successAt}; a row whose
     * selected history is incomplete ({@link #manualTimelineListPullIncomplete}) is exempt from that cooldown only.
     * Detail entry and detail pull keep {@link #claimForegroundManualTimelinePoll}.
     */
    ManualTimelinePollClaim claimListPullManualTimelinePoll(
            ExpressItem owner, long now) {
        return claimManualTimelinePoll(owner, now, true, false, true);
    }

    /**
     * The row's listed history (its projected list presentation) has unknown status, no timed node, or no
     * order/pickup start node. PF15: the same reading as iOS {@code manualPullHistoryIncomplete}, which
     * judges the row's selected (listed) timeline rather than only the manual authority.
     */
    static boolean manualTimelineListPullIncomplete(ExpressItem listed) {
        if (listed == null || listed.semantic == null || listed.semantic == StatusSemantic.UNKNOWN) return true;
        // The listed history of a manual-timeline row comes from its selected manual package: read its nodes
        // with that package's own provider contract, not the row's account binding.
        if (listed.manualTimelineProvider == null || listed.manualTimelineProvider.isEmpty()) {
            return !Kuaidi100TimelinePolicy.hasTimelineStart(listed);
        }
        return !Kuaidi100TimelinePolicy.hasTimelineStart(new ExpressQueryResult(
                listed.displayWaybill(), listed.courierCode, listed.companyName,
                listed.semantic, listed.statusEventTime, listed.latestTime,
                listed.latestDetail, listed.tracksJson, "", listed.phone,
                listed.manualTimelineProvider, "", "", listed.sourceProvider));
    }

    /** Whether the selected authority's last success is still inside the 10-minute per-waybill cooldown. */
    static boolean manualTimelineListPullCoolingDown(
            ManualTimelineAuthorityPolicy.Candidate authority, long now) {
        return authority != null && authority.successAt > 0L && now >= authority.successAt
                && now - authority.successAt < MANUAL_TIMELINE_POLL_INTERVAL_MS;
    }

    /**
     * 用户 2026-10-02 状态对齐强刷越过冷却与完整闸门口径同取件码强刷: the status alignment refresh's Picker claim. The signed
     * freeze, complete history and the background cadence / failure cooldown do not stop it (each is passed
     * once, for this one claim); the row's identity, a cancelled row and an attempt still holding its active
     * lease do. The attempt is recorded like any other claim.
     */
    ManualTimelinePollClaim claimStatusAlignmentManualTimelinePoll(
            ExpressItem owner, long now) {
        if (owner == null) return null;
        ExpressItem current = repo.findManualOwner(owner.rowId);
        if (!ExpressRepository.sameOwnerIdentity(current, owner)) return null;
        SQLiteDatabase db = repo.database();
        db.beginTransaction();
        try {
            ExpressItem locked = repo.findManualOwner(db, owner.rowId);
            if (!ExpressRepository.sameOwnerIdentity(locked, current)
                    || locked.semantic == StatusSemantic.CANCELLED
                    || !manualTimelineActiveLeaseAvailable(ExpressRepositoryDetails.manualTimelineRetryState(db, locked), now)) {
                return null;
            }
            String token = MANUAL_TIMELINE_LEASE_PROCESS + UUID.randomUUID();
            persistManualTimelineClaim(db, locked, now, token);
            db.setTransactionSuccessful();
            return new ManualTimelinePollClaim(locked.rowId, token);
        } finally {
            db.endTransaction();
        }
    }

    private ManualTimelinePollClaim claimManualTimelinePoll(
            ExpressItem owner, long now, boolean foreground, boolean force, boolean listPull) {
        if (owner == null) return null;
        ExpressItem current = repo.findManualOwner(owner.rowId);
        if (!ExpressRepository.sameOwnerIdentity(current, owner)) return null;
        SQLiteDatabase db = repo.database();
        db.beginTransaction();
        try {
            ExpressItem locked = repo.findManualOwner(db, owner.rowId);
            if (!ExpressRepository.sameOwnerIdentity(locked, current)) return null;
            ManualTimelineAuthorityPolicy.Candidate authority =
                    repo.manualTimelineAuthority(db, locked);
            ManualTimelineRetryState retry = ExpressRepositoryDetails.manualTimelineRetryState(db, locked);
            if (!manualTimelineActiveLeaseAvailable(retry, now)) return null;
            if (foreground && !force && !manualTimelineForegroundIntervalDue(
                    retry.lastAttempt, now)) {
                return null;
            }
            if (listPull && manualTimelineListPullCoolingDown(authority, now)
                    && !manualTimelineListPullIncomplete(repo.projectManualTimeline(locked))) {
                return null;
            }
            // Foreground cadence is owned by the short interval gate above. Background success
            // cadence and failure cooldown must not delay an explicit detail refresh.
            boolean due = foreground
                    ? manualTimelineForegroundPollDue(locked, authority)
                    : locked.manuallyAdded || !ExpressRepository.isAutomaticAccountOwner(
                            locked.stateOwner.isEmpty() ? locked.source : locked.stateOwner)
                            ? backgroundTimelineRefreshAllowed(locked, authority, now)
                                    && !manualTimelineListPullCoolingDown(authority, now)
                            : manualTimelinePollDue(repo.projectManualTimeline(locked), authority,
                                    retry.lastAttempt, now);
            if (!due) return null;
            String token = MANUAL_TIMELINE_LEASE_PROCESS + UUID.randomUUID();
            persistManualTimelineClaim(db, locked, now, token);
            db.setTransactionSuccessful();
            return new ManualTimelinePollClaim(locked.rowId, token);
        } finally {
            db.endTransaction();
        }
    }

    private static void persistManualTimelineClaim(
            SQLiteDatabase db, ExpressItem owner, long now, String token) {
        ContentValues values = new ContentValues();
        values.put("owner_row_id", owner.rowId);
        values.put("normalized_waybill",
                ExpressSourcePolicy.normalizeWaybill(owner.displayWaybill()));
        values.put("binding_source", ExpressSourcePolicy.bindingSourceForOwner(
                owner.stateOwner.isEmpty() ? owner.source : owner.stateOwner));
        values.put("owner_fingerprint", ExpressRepositoryDetails.manualTimelineOwnerFingerprint(owner));
        values.put("last_attempt_at", now);
        values.put("attempt_token", ExpressRepository.clean(token));
        values.put("active_until", ExpressRepositoryDetails.saturatedAdd(now, MANUAL_TIMELINE_ACTIVE_LEASE_MS));
        long inserted = db.insertWithOnConflict(
                ExpressDatabase.OWNER_MANUAL_RETRY_TABLE,
                null, values, SQLiteDatabase.CONFLICT_REPLACE);
        if (inserted < 0L) {
            throw new IllegalStateException("Manual timeline retry persistence failed");
        }
    }

    boolean manualTimelinePollClaimMatches(SQLiteDatabase db, ManualTimelinePollClaim claim) {
        try (Cursor cursor = db.query(ExpressDatabase.OWNER_MANUAL_RETRY_TABLE,
                new String[]{"attempt_token", "active_until"}, "owner_row_id=?",
                new String[]{Long.toString(claim.ownerRowId)}, null, null, null)) {
            return cursor.moveToFirst() && claim.token.equals(cursor.getString(0))
                    && cursor.getLong(1) > System.currentTimeMillis();
        }
    }

    /** Releases only the lease acquired by this caller; stale completions cannot clear a newer one. */
    void releaseManualTimelinePoll(ManualTimelinePollClaim claim) {
        if (claim == null || claim.ownerRowId <= 0L || claim.token.isEmpty()) return;
        ContentValues values = new ContentValues();
        values.put("attempt_token", "");
        values.put("active_until", 0L);
        repo.database().update(
                ExpressDatabase.OWNER_MANUAL_RETRY_TABLE, values,
                "owner_row_id=? AND attempt_token=?",
                new String[]{Long.toString(claim.ownerRowId), claim.token});
    }

    static boolean manualTimelineForegroundIntervalDue(long lastAttempt, long now) {
        return lastAttempt <= 0L || now < lastAttempt
                || now - lastAttempt >= MANUAL_TIMELINE_FOREGROUND_INTERVAL_MS;
    }

    /**
     * Lite runs in one process, so a lease whose token names another process instance lost its holder with that
     * process and is released (用户 2026-09-28「修：进程换了就不算」). A lease this process took, or one that names no
     * process, holds until its two minutes end, as before.
     */
    static boolean manualTimelineActiveLeaseAvailable(
            ManualTimelineRetryState retry, long now) {
        return retry == null || retry.token.isEmpty() || now < retry.lastAttempt
                || retry.activeUntil <= now
                || manualTimelineLeaseOfAnotherProcess(retry.token);
    }

    private static boolean manualTimelineLeaseOfAnotherProcess(String token) {
        return token.indexOf(':') > 0 && !token.startsWith(MANUAL_TIMELINE_LEASE_PROCESS);
    }

    static boolean manualTimelinePollDue(
            ExpressItem owner, ManualTimelineAuthorityPolicy.Candidate authority, long now) {
        return manualTimelinePollDue(owner, authority, 0L, now);
    }

    private static boolean manualTimelineForegroundPollDue(
            ExpressItem owner, ManualTimelineAuthorityPolicy.Candidate authority) {
        if (owner == null || owner.semantic == StatusSemantic.CANCELLED) return false;
        // The account-owned header does not adjudicate the selected manual package. A source may
        // report completion before the complete manual timeline is available, so only cancellation
        // blocks the first attempt. Once authority exists, its projected package owns termination.
        if (authority == null) return owner.semantic != StatusSemantic.CANCELLED;
        if (!ManualTimelineAuthorityPolicy.isAuthoritative(authority)) return false;
        if (owner.semantic == StatusSemantic.COMPLETED) {
            // Pickup alone cannot freeze history that ends before the owner's signature.
            ExpressQueryResult presented = ManualTimelineAuthorityPolicy.automaticPresentationResult(
                    ExpressRepository.withoutShoppingReviews(owner, authority.result), ExpressRepositoryMerge.sourcePackage(owner),
                    java.util.Collections.singletonList(authority));
            return !ManualTimelineAuthorityPolicy.detailTimelineComplete(presented,
                    Math.max(owner.statusEventTime, ExpressTimeline.parseTime(owner.latestTime)));
        }
        if (!ManualTimelineAuthorityPolicy.isEffectivelyComplete(authority)) return true;
        return !manualAuthorityTerminal(authority);
    }

    static boolean manualTimelinePollDue(
            ExpressItem owner, ManualTimelineAuthorityPolicy.Candidate authority,
            long lastAttempt, long now) {
        if (!automaticListQueryRequired(owner)
                || !backgroundTimelineRefreshAllowed(owner, authority, now)) return false;
        if (authority == null) {
            return owner.semantic != StatusSemantic.CANCELLED
                    && manualTimelineRetryDue(lastAttempt, 0L, now);
        }
        if (!ManualTimelineAuthorityPolicy.isAuthoritative(authority)
                || now < authority.successAt
                || now - authority.successAt < MANUAL_TIMELINE_POLL_INTERVAL_MS) return false;
        return manualTimelineRetryDue(lastAttempt, authority.successAt, now);
    }

    /** List queries supplement missing fields after the same-ticket cache is projected. */
    static boolean automaticListQueryRequired(ExpressItem item) {
        if (!automaticListQueryPartition(item)) return false;
        if (item.isShunFengSource()) return true;
        return item.semantic == StatusSemantic.UNKNOWN
                || !Kuaidi100TimelinePolicy.hasTimedTracking(ExpressRepository.withoutShoppingReviews(item, ExpressRepositoryMerge.sourcePackage(item)));
    }

    /**
     * The automatic rows the list round's Picker query belongs to, before its owner-history gate (the
     * feed's own status and timed history): SF rows, and interface 5 automatic rows with a real waybill.
     * The status alignment refresh (用户 2026-10-02 状态对齐强刷越过冷却与完整闸门口径同取件码强刷) passes that owner gate once.
     */
    static boolean automaticListQueryPartition(ExpressItem item) {
        if (item == null || item.manuallyAdded || ExpressRepository.clean(item.displayWaybill()).isEmpty()
                || item.isAccountOrder() && item.projectedWaybill.isEmpty()) return false;
        if (item.isShunFengSource()) return true;
        return isInterface5Automatic(item)
                && ExpressSourcePolicy.normalizeWaybill(item.displayWaybill()).length() >= 6;
    }

    static boolean isInterface5Automatic(ExpressItem item) {
        if (item == null || item.manuallyAdded) return false;
        String owner = item.stateOwner.isEmpty() ? item.source : item.stateOwner;
        return "INTERFACE5".equalsIgnoreCase(owner) || "I5-JD".equalsIgnoreCase(owner);
    }

    private static boolean manualAuthorityTerminal(
            ManualTimelineAuthorityPolicy.Candidate authority) {
        return ManualTimelineAuthorityPolicy.isEffectivelyComplete(authority)
                && authority.result != null
                && authority.result.structuredStatusEvidence
                && (authority.result.semantic == StatusSemantic.CANCELLED
                    || trustedCompletion(authority.result, System.currentTimeMillis()));
    }

    /** A coarse SF account signing cannot stop polling before a detailed package reaches signing. */
    static boolean backgroundTimelineRefreshAllowed(ExpressItem owner,
            ManualTimelineAuthorityPolicy.Candidate authority, long now) {
        return owner != null && owner.semantic != StatusSemantic.CANCELLED
                && (!owner.manuallyAdded && owner.isShunFengSource()
                    || !trustedCompletion(ExpressRepositoryMerge.sourcePackage(owner), now))
                && !trustedCompletion(authority == null ? null : authority.result, now);
    }

    static boolean trustedCompletion(ExpressQueryResult result, long now) {
        return ManualTimelineAuthorityPolicy.hasStructuredStatus(result)
                && result.semantic == StatusSemantic.COMPLETED
                && result.statusEventTime > 0L && result.statusEventTime <= now;
    }

    private static boolean manualTimelineRetryDue(
            long lastAttempt, long latestSuccess, long now) {
        if (lastAttempt <= 0L || lastAttempt <= latestSuccess || now < lastAttempt) return true;
        return now - lastAttempt >= MANUAL_TIMELINE_FAILURE_COOLDOWN_MS;
    }

    /** Queues a new manual waybill without turning display recognition into raw carrier data. */
    boolean enqueuePendingManual(
            String waybill, String phone, String bindingSource) {
        return enqueuePendingManual(new ExpressQueryResult(
                        waybill, "", "", StatusSemantic.UNKNOWN,
                        "", "", "[]", "", phone, ""),
                phone, bindingSource);
    }

    /** Retains the first durable namespace while keeping one hidden query across account toggles. */
    boolean enqueuePendingManual(
            ExpressQueryResult result, String phone, String bindingSource) {
        if (result == null || Kuaidi100TimelinePolicy.hasTimedTracking(result)) return false;
        String normalized = ExpressSourcePolicy.normalizeWaybill(result.waybill);
        if (normalized.isEmpty()) return false;
        String selectedBindingSource = ExpressRepository.normalizeBindingSource(bindingSource);
        String incomingRouteCredential = ExpressRepository.clean(result.routeCredential);
        EncryptedExpressFields.Result encryptedIncomingRoute =
                EncryptedExpressFields.tryEncode(incomingRouteCredential);
        long now = System.currentTimeMillis();
        synchronized (repo) {
            SQLiteDatabase db = repo.database();
            db.beginTransaction();
            try {
                if (repo.findByWaybill(result.waybill, selectedBindingSource) != null) {
                    return false;
                }
                long createdAt = now;
                String queuedCourier = "";
                String queuedCompany = "";
                String queuedPhone = "";
                String queuedDetailUrl = "";
                String queuedRouteInterface = "";
                String queuedStoredRouteCredential = "";
                try (Cursor cursor = db.query(
                        ExpressDatabase.KUAIDI100_PENDING_TABLE,
                        new String[]{"binding_source", "created_at", "courier_code", "company_name",
                                "phone", "detail_url", "route_interface", "route_credential"},
                        "normalized_waybill=?", new String[]{normalized},
                        null, null, "created_at ASC")) {
                    while (cursor.moveToNext()) {
                        long storedCreatedAt = cursor.getLong(1);
                        if (isPendingQueryExpired(storedCreatedAt, now)) continue;
                        selectedBindingSource = ExpressRepository.normalizeBindingSource(cursor.getString(0));
                        createdAt = storedCreatedAt;
                        queuedCourier = ExpressRepository.clean(cursor.getString(2));
                        queuedCompany = ExpressRepository.clean(cursor.getString(3));
                        queuedPhone = ExpressRepository.clean(cursor.getString(4));
                        queuedDetailUrl = ExpressRepository.clean(cursor.getString(5));
                        queuedRouteInterface = ExpressRepository.clean(cursor.getString(6));
                        queuedStoredRouteCredential = ExpressRepository.clean(cursor.getString(7));
                        break;
                    }
                }
                ContentValues values = new ContentValues();
                values.put("normalized_waybill", normalized);
                values.put("waybill", ExpressRepository.clean(result.waybill));
                values.put("courier_code", ExpressRepository.preferNonEmpty(
                        result.courierCode, queuedCourier));
                values.put("company_name", CarrierRegistry.companyName(
                        ExpressRepository.preferNonEmpty(result.courierCode, queuedCourier),
                        ExpressRepository.preferNonEmpty(result.companyName, queuedCompany)));
                values.put("phone", ExpressRepository.preferNonEmpty(
                        ExpressRepository.preferNonEmpty(result.phone, phone), queuedPhone));
                values.put("binding_source", selectedBindingSource);
                values.put("detail_url", ExpressRepository.preferNonEmpty(
                        result.detailUrl, queuedDetailUrl));
                values.put("route_interface", ExpressRepository.preferNonEmpty(
                        result.routeInterface, queuedRouteInterface));
                if (!incomingRouteCredential.isEmpty() && encryptedIncomingRoute.available) {
                    values.put("route_credential", encryptedIncomingRoute.value);
                } else {
                    // REPLACE deletes the old row first, so explicitly carry its exact envelope
                    // forward whenever no safely encrypted replacement is available.
                    values.put("route_credential", queuedStoredRouteCredential);
                }
                values.put("created_at", createdAt);
                values.put("updated_at", now);
                // The foreground lookup just consumed one request. Wait before polling again.
                values.put("last_attempt_at", now);
                long inserted = db.insertWithOnConflict(
                        ExpressDatabase.KUAIDI100_PENDING_TABLE, null, values,
                        SQLiteDatabase.CONFLICT_REPLACE);
                if (inserted < 0L) {
                    throw new IllegalStateException("Pending query persistence failed");
                }
                db.delete(ExpressDatabase.KUAIDI100_PENDING_TABLE,
                        "normalized_waybill=? AND LOWER(binding_source)<>?",
                        new String[]{normalized, selectedBindingSource});
                db.setTransactionSuccessful();
                return true;
            } finally {
                db.endTransaction();
            }
        }
    }

    /** Claims hidden manual items independently from the currently selected automatic interface. */
    List<PendingExpressQuery> claimPendingManualQueries(
            long now, String bindingSource) {
        ArrayList<PendingExpressQuery> due = new ArrayList<>();
        SQLiteDatabase db = repo.database();
        db.beginTransaction();
        try {
            maintainPendingQueryClocks(db, now);
            try (Cursor cursor = db.query(
                ExpressDatabase.KUAIDI100_PENDING_TABLE, null,
                null, null,
                null, null, "created_at ASC")) {
                while (cursor.moveToNext() && due.size() < PENDING_QUERY_BATCH_SIZE) {
                    long lastAttempt = ExpressRepository.number(cursor, "last_attempt_at");
                    if (!isPendingQueryDue(lastAttempt, now)) continue;
                    String normalized = ExpressRepository.text(cursor, "normalized_waybill");
                    String storedBindingSource = ExpressRepository.normalizeBindingSource(
                            ExpressRepository.text(cursor, "binding_source"));
                    EncryptedExpressFields.Result routeCredential =
                            EncryptedExpressFields.tryDecode(
                                    "pending:" + normalized + ":" + storedBindingSource,
                                    ExpressRepository.text(cursor, "route_credential"));
                    if (!routeCredential.available) continue;
                    PendingExpressQuery query = new PendingExpressQuery(
                            ExpressRepository.text(cursor, "waybill"), ExpressRepository.text(cursor, "courier_code"),
                            ExpressRepository.text(cursor, "company_name"), ExpressRepository.text(cursor, "phone"),
                            ExpressRepository.text(cursor, "binding_source"),
                            ExpressRepository.text(cursor, "detail_url"), ExpressRepository.text(cursor, "route_interface"),
                            routeCredential.value,
                            ExpressRepository.number(cursor, "created_at"), now);
                    ContentValues values = new ContentValues();
                    values.put("last_attempt_at", now);
                    values.put("updated_at", now);
                    if (db.update(ExpressDatabase.KUAIDI100_PENDING_TABLE, values,
                            "normalized_waybill=? AND LOWER(binding_source)=?",
                            new String[]{normalized, storedBindingSource}) > 0) {
                        due.add(query);
                    }
                }
            }
            db.setTransactionSuccessful();
        } finally {
            db.endTransaction();
        }
        return due;
    }

    void removePendingManual(String waybill, String bindingSource) {
        String normalized = ExpressSourcePolicy.normalizeWaybill(waybill);
        if (normalized.isEmpty()) return;
        repo.database().delete(
                ExpressDatabase.KUAIDI100_PENDING_TABLE,
                "normalized_waybill=?", new String[]{normalized});
    }

    static boolean isPendingQueryDue(long lastAttempt, long now) {
        return lastAttempt <= 0L || now < lastAttempt
                || now - lastAttempt >= PENDING_QUERY_RETRY_INTERVAL_MS;
    }

    static boolean isPendingQueryExpired(long createdAt, long now) {
        return createdAt <= 0L || now >= createdAt
                && now - createdAt >= PENDING_QUERY_TTL_MS;
    }

    /** A wall-clock rollback restarts retention instead of pinning or deleting the query. */
    static long pendingCreatedAtAfterClockRollback(long createdAt, long now) {
        return createdAt > now ? now : createdAt;
    }

    private static void maintainPendingQueryClocks(SQLiteDatabase db, long now) {
        ArrayList<String[]> expired = new ArrayList<>();
        ArrayList<String[]> reset = new ArrayList<>();
        try (Cursor cursor = db.query(
                ExpressDatabase.KUAIDI100_PENDING_TABLE,
                new String[]{"normalized_waybill", "binding_source", "created_at"},
                null, null,
                null, null, null)) {
            while (cursor.moveToNext()) {
                long createdAt = cursor.getLong(2);
                if (isPendingQueryExpired(createdAt, now)) {
                    expired.add(new String[]{ExpressRepository.clean(cursor.getString(0)),
                            ExpressRepository.normalizeBindingSource(cursor.getString(1))});
                } else if (pendingCreatedAtAfterClockRollback(createdAt, now) != createdAt) {
                    reset.add(new String[]{ExpressRepository.clean(cursor.getString(0)),
                            ExpressRepository.normalizeBindingSource(cursor.getString(1))});
                }
            }
        }
        for (String[] key : expired) {
            db.delete(ExpressDatabase.KUAIDI100_PENDING_TABLE,
                    "normalized_waybill=? AND LOWER(binding_source)=?",
                    key);
        }
        ContentValues resetValues = new ContentValues();
        resetValues.put("created_at", now);
        resetValues.put("updated_at", now);
        resetValues.put("last_attempt_at", 0L);
        for (String[] key : reset) {
            db.update(ExpressDatabase.KUAIDI100_PENDING_TABLE, resetValues,
                    "normalized_waybill=? AND LOWER(binding_source)=?", key);
        }
    }
}

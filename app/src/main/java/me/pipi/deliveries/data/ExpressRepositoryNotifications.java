package me.pipi.deliveries.data;

import android.content.ContentValues;
import android.content.Intent;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.function.Supplier;
import me.pipi.deliveries.data.ExpressRepository.ChangeBaseline;
import me.pipi.deliveries.data.ExpressRepository.SigningDecision;
import me.pipi.deliveries.data.ExpressRepository.StatusAlignmentProbe;
import me.pipi.deliveries.data.ExpressRepository.StoredNode;
import me.pipi.deliveries.data.ExpressRepository.TimelineProjection;
import me.pipi.deliveries.data.ExpressRepository.VisibleProjectionSidecars;
import me.pipi.deliveries.model.ExpressItem;
import me.pipi.deliveries.model.ExpressQueryResult;
import me.pipi.deliveries.model.ExpressTimeline;
import me.pipi.deliveries.model.StatusSemantic;
import me.pipi.deliveries.network.ExpressAccountSource;
import me.pipi.deliveries.network.ExpressLog;
import me.pipi.deliveries.notification.ExpressNotifications;
import org.json.JSONObject;
import static me.pipi.deliveries.data.ExpressRepository.ACTION_CHANGED;
import static me.pipi.deliveries.data.ExpressRepository.LEDGER_SIGNING_NOTIFICATION;
import static me.pipi.deliveries.data.ExpressRepository.LEDGER_SIGNING_POSTED;
import static me.pipi.deliveries.data.ExpressRepository.LEDGER_STATUS_CLOCK_UNCHANGED;
import static me.pipi.deliveries.data.ExpressRepository.NOTIFICATION_CANCEL_PREFIX;
import static me.pipi.deliveries.data.ExpressRepository.NOTIFICATION_PUBLICATION_LOCK;
import static me.pipi.deliveries.data.ExpressRepository.STATUS_ALIGNMENT_MILLIS;

final class ExpressRepositoryNotifications {
    private final ExpressRepository repo;

    ExpressRepositoryNotifications(ExpressRepository repo) {
        this.repo = repo;
    }

    /**
     * BASE (4039 review (2026-12-08)): B is the latest of the displayed headline before the change, the status time
     * before it (one not after now), and the newest valid node of the row's stored, owner-attributed timelines before
     * it ({@code storedBefore}: a node the row already held is not news). The text and timeline stored are those of the
     * node that defines B, the displayed headline first on a tie; a B set by the status time with no node at that time
     * has no text, so only a later node is newer then (rule N).
     */
    private static ChangeBaseline changeBaseline(ExpressItem previous, StoredNode storedBefore, long now) {
        if (previous == null) return new ChangeBaseline(0L, "", "");
        long headlineAt = Math.max(0L, ExpressSourcePolicy.parseEventTime(previous.latestTime));
        long statusAt = previous.statusEventTime > 0L && previous.statusEventTime <= now
                ? previous.statusEventTime : 0L;
        long storedAt = storedBefore == null ? 0L : storedBefore.node.epochMillis;
        long at = Math.max(headlineAt, Math.max(statusAt, storedAt));
        if (at <= 0L) return new ChangeBaseline(0L, "", "");
        if (headlineAt == at && !ExpressRepository.clean(previous.latestDetail).isEmpty()) {
            return new ChangeBaseline(at, ExpressRepository.clean(previous.latestDetail), "headline");
        }
        if (storedAt == at) return new ChangeBaseline(at, ExpressRepository.clean(storedBefore.node.detail), storedBefore.timeline);
        return new ChangeBaseline(at, "", "");
    }

    /**
     * The baseline of {@code previous → shown}. {@code storedBefore} is the write's own read of the row's stored
     * timelines from before it wrote any ({@link #storedTimelinesBefore}); null when the write touched none, and they are
     * read now. Either way the presentation before the change ({@code previous}) stands for the feed as it was, never
     * the row as just written.
     */
    private ChangeBaseline changeBaseline(SQLiteDatabase db, ExpressItem previous, ExpressItem shown,
            Map<String, ExpressQueryResult> storedBefore) {
        ExpressItem raw = repo.findManualOwner(db, shown.rowId);
        Map<String, ExpressQueryResult> packets = new LinkedHashMap<>();
        if (storedBefore != null) {
            packets.putAll(storedBefore);
        } else {
            packets.putAll(repo.ownedStoredTimelines(db, raw));
            packets.remove("feed");
        }
        packets.put("previous", ExpressRepositoryMerge.sourcePackage(previous));
        return changeBaseline(previous, ExpressRepositoryHistory.newestStoredNode(raw == null ? shown : raw, packets),
                System.currentTimeMillis());
    }

    /**
     * 4039 review (2026-12-08), round 3 (R1 compares the raw change) and iOS review A (B and B0 come from the row as
     * persisted just before the write): the row as persisted — its projection before any presentation hold (the Cainiao
     * aligned baseline). This is what the alignment probe compares, so R1 and the baselines read it on both sides of a
     * write. Null when the row is gone.
     */
    private ExpressItem persistedRow(SQLiteDatabase db, long rowId) {
        ExpressItem raw = rowId <= 0L ? null : repo.findManualOwner(db, rowId);
        return raw == null ? null : repo.projectTimelineAuthorities(raw);
    }

    /**
     * The row as persisted, read before a write, for a row whose presentation a hold can keep apart from it (a Cainiao
     * interface 5 row); null for every other row, whose presentation before the write already is the row as persisted.
     */
    ExpressItem persistedBeforeHold(SQLiteDatabase db, ExpressItem raw) {
        return raw != null && ExpressRepository.isCainiaoV5Automatic(raw) ? persistedRow(db, raw.rowId) : null;
    }

    /**
     * R1 for a write that stages no notification (its presentation did not change, e.g. a Cainiao row whose aligned
     * baseline still holds the old status): the raw status and clock before ({@code persistedBefore}) and after it.
     */
    void stageStatusClockOnly(SQLiteDatabase db, ExpressItem persistedBefore, long rowId,
            Map<String, ExpressQueryResult> storedBefore) {
        if (persistedBefore == null || persistedBefore.rowId != rowId) return;
        ExpressItem after = persistedRow(db, rowId);
        if (after == null) return;
        stageStatusClockChange(db, persistedBefore, after,
                () -> changeBaseline(db, persistedBefore, after, storedBefore));
    }

    /**
     * Records or clears the 12-08 unchanged-clock marker for a committed change, inside its transaction. Only a change
     * between two known statuses counts, and only when the status time really stayed: the same positive time on both
     * sides (0 → 0 and T → 0 keep the missing-clock rules). The marker is not written when the change itself already
     * shows a node later than its baseline. {@code baseline} is read only when the marker applies.
     */
    static void stageStatusClockChange(SQLiteDatabase db, ExpressItem previous, ExpressItem shown,
            Supplier<ChangeBaseline> baseline) {
        if (previous == null || shown == null || shown.rowId <= 0L
                || previous.semantic == shown.semantic) return;
        String[] key = {Long.toString(shown.rowId), LEDGER_STATUS_CLOCK_UNCHANGED};
        boolean known = previous.semantic != StatusSemantic.UNKNOWN && shown.semantic != StatusSemantic.UNKNOWN
                && shown.semantic != StatusSemantic.CANCELLED;
        boolean clockKept = shown.statusEventTime > 0L && shown.statusEventTime == previous.statusEventTime;
        ChangeBaseline base = known && clockKept ? baseline.get() : null;
        if (base == null || base.at <= 0L
                || Math.max(0L, ExpressSourcePolicy.parseEventTime(shown.latestTime)) > base.at) {
            db.delete(ExpressDatabase.ROW_LEDGER_TABLE, "owner_row_id=? AND entry=?", key);
            return;
        }
        try {
            ExpressRepository.putLedger(db, shown.rowId, LEDGER_STATUS_CLOCK_UNCHANGED, new JSONObject()
                    .put("status", shown.semantic.name()).put("statusAt", shown.statusEventTime)
                    .put("headlineAt", base.at).put("headlineDetail", base.detail)
                    .put("headlineTimeline", base.timeline).toString());
        } catch (org.json.JSONException impossible) { throw new IllegalStateException(impossible); }
    }

    /** The marker for {@code previous → shown} with a baseline from the two presentations alone (tests). */
    static void stageStatusClockChange(SQLiteDatabase db, ExpressItem previous, ExpressItem shown) {
        stageStatusClockChange(db, previous, shown,
                () -> changeBaseline(previous, null, System.currentTimeMillis()));
    }

    /** Store the obligation in the same transaction as its visible business change. */
    ExpressItem stageNotification(SQLiteDatabase db, ExpressItem previous, ExpressItem current) {
        return stageNotification(db, previous, current, null);
    }

    /**
     * {@code merged} is given only for the round in which a projected account order lands on an
     * existing waybill row (user decision 2026-09-25, option B): the row as it is shown after that
     * write. That round notifies only when the shown status changed; every other rule is unchanged.
     */
    private ExpressItem stageNotification(SQLiteDatabase db, ExpressItem previous, ExpressItem current,
            ExpressItem merged) {
        return stageNotification(db, previous, current, merged, null);
    }

    /**
     * {@code storedBefore}: the row's stored timelines as this write read them before it wrote any of them
     * ({@link #storedTimelinesBefore}); null when it wrote none, so that they still read as before the change. A status
     * change reads its baseline B from them (4039 review (2026-12-08), BASE: a node the row already held is not news).
     */
    ExpressItem stageNotification(SQLiteDatabase db, ExpressItem previous, ExpressItem current,
            ExpressItem merged, Map<String, ExpressQueryResult> storedBefore) {
        return stageNotification(db, previous, current, merged, storedBefore, null);
    }

    /**
     * {@code persistedBefore}: the row as persisted just before this write ({@link #persistedBeforeHold}), given where
     * the presentation {@code previous} may be held apart from it; null when {@code previous} is the row as persisted.
     * R1 and the signing hold's baselines B and B0 read the persisted row on both sides (4039 review (2026-12-08),
     * round 3 and the iOS review); whether and what to notify still follows the presentations.
     */
    ExpressItem stageNotification(SQLiteDatabase db, ExpressItem previous, ExpressItem current,
            ExpressItem merged, Map<String, ExpressQueryResult> storedBefore, ExpressItem persistedBefore) {
        if (!db.inTransaction()) throw new IllegalStateException("Notification requires transaction");
        repo.rememberOrderWaybill(db, current);
        if (previous != null && current != null && previous.rowId == current.rowId
                && previous.semantic == StatusSemantic.COMPLETED && previous.signedRetainedAt > 0L
                && current.semantic == StatusSemantic.DELIVERY && previous.statusEventTime == current.statusEventTime
                && current.signedRetainedAt == 0L && ManualTimelineAuthorityPolicy.isStation(
                        me.pipi.deliveries.model.WorkerStatusProjection.cached(current.tracksJson))) {
            // Retention for a subsequent real signature must start at that later event.
            ContentValues reset = new ContentValues();
            reset.put("signedRetainedAt", 0L);
            db.update(ExpressDatabase.EXPRESS_TABLE, reset, "_id=? AND signedRetainedAt=?",
                    new String[]{Long.toString(current.rowId), Long.toString(previous.signedRetainedAt)});
        }
        current = repo.anchorSignedRetention(db, current, System.currentTimeMillis());
        ExpressItem shownAfter = merged == null ? current : merged;
        ExpressItem rawBefore = previous;
        ExpressItem rawAfter = shownAfter;
        if (persistedBefore != null && shownAfter != null && persistedBefore.rowId == shownAfter.rowId) {
            ExpressItem persistedAfter = persistedRow(db, shownAfter.rowId);
            if (persistedAfter != null) {
                rawBefore = persistedBefore;
                rawAfter = persistedAfter;
            }
        }
        ExpressItem baselineBefore = rawBefore;
        ExpressItem baselineAfter = rawAfter;
        ChangeBaseline[] baseline = new ChangeBaseline[1];
        Supplier<ChangeBaseline> changeBaseline = () -> {
            if (baseline[0] == null) baseline[0] = changeBaseline(db, baselineBefore, baselineAfter, storedBefore);
            return baseline[0];
        };
        stageStatusClockChange(db, rawBefore, rawAfter, changeBaseline);
        if (repo.changeBatch.get().depth > 0 && previous == null && current != null) {
            repo.changeBatch.get().firstSeenRows.add(current.rowId);
        }
        boolean update = merged == null
                ? ExpressNotifications.shouldPostUpdate(previous, current)
                : ExpressNotifications.shouldPostStatusChange(previous, merged);
        if (ExpressVisibilityPolicy.isHiddenSigned(repo.retentionView(db, current), System.currentTimeMillis())
                || repo.hiddenNoItemOrder(db, current) || repo.hiddenCompletedOrderPlaceholder(db, current) || !update) return current;
        if (ExpressRepositoryOwnership.attachedToAnotherOwner(db, current)) {
            ExpressLog.notificationSkipped(current, "attached");
            return current;
        }
        if (repo.changeBatch.get().depth > 0 && repo.changeBatch.get().firstSeenRows.contains(current.rowId)) {
            ExpressLog.notificationSkipped(current, "first_seen_in_batch");
            return current;
        }
        ExpressLog.notificationDecided(previous, merged == null ? current : merged,
                repo.changeBatch.get().depth > 0);
        if ((merged == null ? current : merged).carrierPending()) {
            ExpressLog.notificationDeferred(current, "carrier_pending");
        }
        ContentValues values = new ContentValues();
        String token = UUID.randomUUID().toString();
        values.put("owner_row_id", current.rowId);
        values.put("event_token", token);
        if (db.insertWithOnConflict(ExpressDatabase.NOTIFICATION_OUTBOX_TABLE, null,
                values, SQLiteDatabase.CONFLICT_REPLACE) < 0L) {
            throw new IllegalStateException("Notification persistence failed");
        }
        stageSigningNotification(db, previous, shownAfter, token, changeBaseline, rawBefore);
        return current;
    }

    /**
     * Owner 2026-12-08 (4039, R2 hold): a status change into signing holds its notification
     * ({@link #LEDGER_SIGNING_NOTIFICATION}) until a node newer than the change's baseline B shows
     * ({@link #changeBaseline}). 4039 review (2026-12-08): the hold has its own id, which a forced refresh records when
     * it starts ({@link #statusAlignmentClaim}): only a refresh started while this hold existed counts toward it, never
     * the one that delivered the signing. A newer event of the same signing carries the hold, its id and its counts to
     * its new token (a release decided for the older event is not carried); any other status drops it. Without a
     * baseline there is no hold.
     *
     * <p>4039 review (2026-12-08), iOS review: the counts belong to one signing episode, keyed by the status and status
     * time the hold was created for. A newer event of the same episode carries them; a signing at another status time
     * while an older hold is pending starts a new episode with a new hold id and no counts, never inheriting used ones.
     * B and B0 come from the row as persisted just before this write ({@code persistedBefore}).
     */
    private static void stageSigningNotification(SQLiteDatabase db, ExpressItem previous, ExpressItem shown,
            String token, Supplier<ChangeBaseline> baseline, ExpressItem persistedBefore) {
        String[] key = {Long.toString(shown.rowId), LEDGER_SIGNING_NOTIFICATION};
        try {
            if (shown.semantic != StatusSemantic.COMPLETED) {
                db.delete(ExpressDatabase.ROW_LEDGER_TABLE, "owner_row_id=? AND entry=?", key);
                return;
            }
            if (previous.semantic == StatusSemantic.COMPLETED) {
                String value = signingHoldValue(db, shown.rowId);
                if (value == null) {
                    db.delete(ExpressDatabase.ROW_LEDGER_TABLE, "owner_row_id=? AND entry=?", key);
                    return;
                }
                if (value.isEmpty()) return;
                JSONObject hold = new JSONObject(value);
                if (!hold.has("statusAt") || hold.optLong("statusAt") == shown.statusEventTime) {
                    hold.put("token", token);
                    hold.remove("release");
                    ExpressRepository.putLedger(db, shown.rowId, LEDGER_SIGNING_NOTIFICATION, hold.toString());
                    return;
                }
                // Another signing episode: a new hold below.
            }
            ChangeBaseline base = baseline.get();
            if (base.at <= 0L) {
                db.delete(ExpressDatabase.ROW_LEDGER_TABLE, "owner_row_id=? AND entry=?", key);
                return;
            }
            JSONObject hold = new JSONObject()
                    .put("id", UUID.randomUUID().toString()).put("token", token)
                    .put("createdAt", System.currentTimeMillis())
                    .put("status", shown.semantic.name()).put("statusAt", shown.statusEventTime)
                    .put("headlineAt", base.at).put("headlineDetail", base.detail)
                    .put("headlineTimeline", base.timeline).put("refreshes", 0).put("unsent", 0);
            // R2 a′: B0, the displayed headline and status time before the signing, without stored nodes.
            ChangeBaseline displayedBase = changeBaseline(persistedBefore == null ? previous : persistedBefore,
                    null, System.currentTimeMillis());
            if (displayedBase.at > 0L) {
                hold.put("headlineAt0", displayedBase.at).put("headlineDetail0", displayedBase.detail);
            }
            ExpressRepository.putLedger(db, shown.rowId, LEDGER_SIGNING_NOTIFICATION, hold.toString());
        } catch (org.json.JSONException malformed) {
            android.util.Log.w("ExpressRepository", "Signing hold unreadable; dropped");
            db.delete(ExpressDatabase.ROW_LEDGER_TABLE, "owner_row_id=? AND entry=?", key);
        }
    }

    /**
     * 4039 review (2026-12-08), identity change (Bot-review amendment, every client): a signing card whose hold was
     * open before the row's identity or binding changed (a takeover, a rebind, a new generation) is never deleted
     * unsent while the row that shows the parcel is signed and shown. {@code from} is the row that holds the card, read
     * before the write; {@code toRowId} is the row that shows the parcel after the write and its ownership change.
     * Called before the write stages its own notification, so a signing that arrives with the change itself still gets
     * its own hold.
     *
     * <p>The same row (owner 2026-12-09, 「按建议」: keep waiting, as on Bot): its hold stays with its progress and
     * keeps waiting under its own rule and fallback. Another row (owner 2026-12-09, `也接着等`): the held row is
     * attached from now on and would never post, so its event goes, and its hold moves to the row that took over with
     * its id, counts and baselines, under a new event of that row: it keeps waiting there under that row's rules and
     * fallback (a decided release that was not posted yet moves as decided and is posted there at once, with that
     * row's headline). When that row already has an event
     * pending, that one is the card: one card in all.
     *
     * <p>4039 review (2026-12-08), identity change: the card is retired instead, on purpose, when that row is not signed
     * or not shown (as iOS review D retires a held card whose row is no longer signed, and as Pipi does; that row gets a
     * signing card and a hold of its own when it signs), and when it already posted its own signing card for its
     * current status ({@link #LEDGER_SIGNING_POSTED}: the same notification id would show the alert again). A retire
     * removes the event and the hold and logs one diagnostic line. An SF row's hold keeps SF's rule.
     */
    void releaseSigningHoldOnIdentityChange(SQLiteDatabase db, ExpressItem from, long toRowId) {
        if (from == null || from.rowId <= 0L || toRowId <= 0L || ExpressRepositoryList.isShunFeng(from)) return;
        String token = notificationToken(db, from.rowId);
        if (token.isEmpty() || token.startsWith(NOTIFICATION_CANCEL_PREFIX)) return;
        JSONObject hold = signingHold(db, from.rowId, token);
        if (hold == null || toRowId == from.rowId) return;
        ExpressItem raw = repo.findManualOwner(db, toRowId);
        ExpressItem to = raw == null ? null : repo.projectTimelineAuthorities(raw);
        boolean signedAndShown = to != null && to.semantic == StatusSemantic.COMPLETED
                && !ExpressVisibilityPolicy.isHiddenSigned(repo.retentionView(db, to), System.currentTimeMillis())
                && !repo.hiddenNoItemOrder(db, to) && !repo.hiddenCompletedOrderPlaceholder(db, to)
                && !ExpressRepositoryOwnership.attachedToAnotherOwner(db, to);
        db.delete(ExpressDatabase.ROW_LEDGER_TABLE, "owner_row_id=? AND entry=?",
                new String[]{Long.toString(from.rowId), LEDGER_SIGNING_NOTIFICATION});
        db.delete(ExpressDatabase.NOTIFICATION_OUTBOX_TABLE, "owner_row_id=? AND event_token=?",
                new String[]{Long.toString(from.rowId), token});
        if (!signedAndShown) {
            ExpressLog.notificationSkipped(from, "signing_retired_takeover_not_signed");
            return;
        }
        if (!notificationToken(db, toRowId).isEmpty()) return;
        if (signingCardPosted(db, to)) {
            ExpressLog.notificationSkipped(from, "signing_retired_already_posted");
            return;
        }
        String movedToken = UUID.randomUUID().toString();
        try {
            // The episode is now that row's signing, so a later event of it carries the hold and its counts.
            hold.put("token", movedToken).put("status", to.semantic.name()).put("statusAt", to.statusEventTime);
            // A decided release (a post that failed) moves as decided: its fallback is spent, so that row posts it at
            // once, with that row's headline (the stored card quoted the old row's).
            if (hold.remove("release") != null) hold.put("refreshes", 3);
        } catch (org.json.JSONException malformed) {
            throw new IllegalStateException("Signing hold could not be moved", malformed);
        }
        ExpressRepository.putLedger(db, toRowId, LEDGER_SIGNING_NOTIFICATION, hold.toString());
        ContentValues values = new ContentValues();
        values.put("owner_row_id", toRowId);
        values.put("event_token", movedToken);
        if (db.insertWithOnConflict(ExpressDatabase.NOTIFICATION_OUTBOX_TABLE, null,
                values, SQLiteDatabase.CONFLICT_REPLACE) < 0L) {
            throw new IllegalStateException("Notification persistence failed");
        }
    }

    /**
     * 4039 review (2026-12-08), identity change (the reverse of the projection onto an owned waybill): ownership of
     * {@code normalizedWaybill} was just written for, or moved to, row {@code ownerRowId}. Every other row listed under
     * that waybill (a manual row, an order projected onto it) never held that ownership and is attached from now on, so
     * a non-SF signing card held there, open or decided and not posted, goes to the owner exactly as
     * {@link #releaseSigningHoldOnIdentityChange} moves the card of the row it is called for. The owner's own hold
     * stays its own.
     */
    void releaseListedSigningHolds(SQLiteDatabase db, String normalizedWaybill, long ownerRowId) {
        if (ExpressRepository.clean(normalizedWaybill).isEmpty() || ownerRowId <= 0L) return;
        ArrayList<Long> held = new ArrayList<>();
        try (Cursor cursor = db.query(ExpressDatabase.ROW_LEDGER_TABLE, new String[]{"owner_row_id"},
                "entry=? AND owner_row_id<>?", new String[]{LEDGER_SIGNING_NOTIFICATION, Long.toString(ownerRowId)},
                null, null, "owner_row_id")) {
            while (cursor.moveToNext()) held.add(cursor.getLong(0));
        }
        for (long rowId : held) {
            ExpressItem row = repo.findRaw(db, rowId);
            if (row == null || !normalizedWaybill.equals(ExpressRepositoryOwnership.automaticIdentity(db, row.waybill,
                    row.stateOwner.isEmpty() ? row.source : row.stateOwner))) continue;
            releaseSigningHoldOnIdentityChange(db, row, ownerRowId);
        }
    }

    /**
     * 4039 review (2026-12-08), identity change: whether {@code shown} (the row as the list shows it) already posted its
     * own signing card for its current status ({@link #LEDGER_SIGNING_POSTED} holds that status's time).
     */
    private static boolean signingCardPosted(SQLiteDatabase db, ExpressItem shown) {
        return shown != null && shown.semantic == StatusSemantic.COMPLETED
                && Long.toString(shown.statusEventTime).equals(
                        ExpressRepository.ledgerValueReadOnly(db, shown.rowId, LEDGER_SIGNING_POSTED));
    }

    /**
     * The waiting signing hold of {@code rowId} for the outbox event {@code token}; null when there is none. An
     * unreadable hold reads as absent (logged): its card goes out with the current headline. 4039 review (2026-12-08),
     * round 4: so does a value that cannot be read as text at all (a BLOB or another non-text value), whatever the read
     * throws.
     */
    static JSONObject signingHold(SQLiteDatabase db, long rowId, String token) {
        try {
            String value = ExpressRepository.ledgerValueReadOnly(db, rowId, LEDGER_SIGNING_NOTIFICATION);
            if (value.isEmpty()) return null;
            JSONObject hold = new JSONObject(value);
            return token != null && token.equals(hold.optString("token")) ? hold : null;
        } catch (org.json.JSONException | RuntimeException malformed) {
            android.util.Log.w("ExpressRepository", "Signing hold unreadable");
            return null;
        }
    }

    /**
     * The row's signing hold as stored; "" when there is none, null when it cannot be read or parsed (4039 review
     * (2026-12-08), round 4: such a hold reads as absent everywhere and goes with its row's next acknowledgement).
     */
    private static String signingHoldValue(SQLiteDatabase db, long rowId) {
        try {
            String value = ExpressRepository.ledgerValueReadOnly(db, rowId, LEDGER_SIGNING_NOTIFICATION);
            if (!value.isEmpty()) new JSONObject(value);
            return value;
        } catch (org.json.JSONException | RuntimeException malformed) {
            android.util.Log.w("ExpressRepository", "Signing hold unreadable");
            return null;
        }
    }

    /** The id of {@code rowId}'s signing hold, whatever its event; empty when there is none or it is unreadable. */
    static String signingHoldId(SQLiteDatabase db, long rowId) {
        try {
            String value = ExpressRepository.ledgerValueReadOnly(db, rowId, LEDGER_SIGNING_NOTIFICATION);
            if (value.isEmpty()) return "";
            return ExpressRepository.clean(new JSONObject(value).optString("id"));
        } catch (org.json.JSONException | RuntimeException malformed) {
            return "";
        }
    }

    /**
     * Counts one finished forced refresh that dispatched a request toward the row's signing hold, only when it started
     * while that same hold existed ({@code startedUnder}, the hold id its claim recorded): 4039 review (2026-12-08),
     * count-after-hold: the refresh that delivered the signing does not count. False when nothing was counted.
     */
    boolean countSigningRefresh(long rowId, String startedUnder) {
        if (startedUnder == null || startedUnder.isEmpty()) return false;
        return countSigningRefresh(rowId, "refreshes", 0L, 0L, startedUnder);
    }

    /**
     * {@code spacing} > 0: at most one count per that interval, measured from the last one ({@code <field>At}); false
     * when this one falls inside it. {@code holdId}: only that hold is counted (null for whichever the row has).
     */
    private boolean countSigningRefresh(long rowId, String field, long now, long spacing, String holdId) {
        SQLiteDatabase db = repo.database();
        String value = signingHoldValue(db, rowId);
        if (value == null || value.isEmpty()) return false;
        try {
            JSONObject hold = new JSONObject(value);
            if (holdId != null && !holdId.equals(hold.optString("id"))) return false;
            long last = hold.optLong(field + "At");
            if (spacing > 0L && last > 0L && now - last < spacing) return false;
            hold.put(field, hold.optInt(field) + 1);
            if (spacing > 0L) hold.put(field + "At", now);
            db.beginTransaction();
            try {
                if (!ExpressRepository.rowExists(db, rowId)
                        || !value.equals(ExpressRepository.ledgerValueReadOnly(db, rowId, LEDGER_SIGNING_NOTIFICATION))) return false;
                ExpressRepository.putLedger(db, rowId, LEDGER_SIGNING_NOTIFICATION, hold.toString());
                db.setTransactionSuccessful();
                return true;
            } finally {
                db.endTransaction();
            }
        } catch (org.json.JSONException | RuntimeException malformed) {
            android.util.Log.w("ExpressRepository", "Signing hold unreadable");
            return false;
        }
    }

    /**
     * A due alignment round for {@code row} made no request (a held lease, a skipped stage): like the Bot's signing card
     * (2026-12-04 `A2`), three such rounds release a waiting signing notification. They are spaced like attempts: at
     * most one per the row's ordinary alignment interval ({@code unsentAt}), however many commits trigger a check. The
     * row is replayed so the release goes out now.
     */
    void recordSigningRefreshUnsent(ExpressItem row) {
        if (row == null || row.rowId <= 0L) return;
        synchronized (repo) {
            countSigningRefresh(row.rowId, "unsent", System.currentTimeMillis(), ExpressRepositoryHistory.alignmentInterval(row), null);
        }
        replayStatusAlignmentNotification(row);
    }

    void publishChange() {
        synchronized (repo) {
            if (repo.changeBatch.get().depth > 0) {
                repo.changeBatch.get().invalidationPending = true;
                return;
            }
        }
        repo.emitInvalidation(true);
    }

    /**
     * E1 (owner 2026-11-10): the account phase of the change batch running on this thread has been
     * stored; the list, its live notification and the widgets are refreshed now, so a pull can end
     * while the batch's per-parcel work continues. Status notifications are not replayed here — they
     * still go out once, when the batch finishes — and the batch's first-seen rows stay silent for
     * the whole batch. Outside a batch, or with nothing pending, this does nothing.
     */
    void publishAccountPhase() {
        synchronized (repo) {
            if (repo.changeBatch.get().depth <= 0 || !repo.changeBatch.get().invalidationPending) return;
            repo.invalidationVersion++;
            // invalidationPending stays set: the batch's end publishes again with the notification replay.
        }
        repo.context.sendBroadcast(new Intent(ACTION_CHANGED).setPackage(repo.context.getPackageName()));
        repo.reconcilePublication(false, true);
    }

    void finishChangeBatch() {
        boolean invalidate;
        synchronized (repo) {
            if (repo.changeBatch.get().depth <= 0) return;
            repo.changeBatch.get().depth--;
            if (repo.changeBatch.get().depth > 0) return;
            invalidate = repo.changeBatch.get().invalidationPending;
            repo.changeBatch.get().invalidationPending = false;
            repo.changeBatch.get().firstSeenRows.clear();
        }
        if (invalidate) repo.emitInvalidation(true);
        else repo.reconcilePublication(true, false);
    }

    /** Replays the latest committed presentation per row, using its stable Android notification ID. */
    void replayPendingNotifications() {
        replayPendingNotifications(0L);
    }

    void requestPendingNotificationReplay() {
        repo.reconcilePublication(true, false);
    }

    /** Rebuilds the live surface even when a first import produced no ordinary outbox event. */
    void reconcileLiveNotifications() {
        synchronized (NOTIFICATION_PUBLICATION_LOCK) {
            for (int attempt = 0; attempt < 2; attempt++) {
                String source = ExpressAccountSource.bindingSource(repo.context);
                long version;
                List<ExpressItem> visible;
                synchronized (repo) {
                    version = repo.invalidationVersion;
                    visible = repo.listVisible(source);
                }
                me.pipi.deliveries.notification.ExpressLiveNotifications.sync(repo.context, visible);
                if (version == repo.invalidationVersion()
                        && source.equals(ExpressAccountSource.bindingSource(repo.context))) return;
                // A commit or interface change during Binder publication invalidates the
                // whole aggregate. The already queued publication will also read the latest state.
                me.pipi.deliveries.notification.ExpressLiveNotifications.cancelPublication(repo.context);
            }
        }
    }

    void replayStatusAlignmentNotification(ExpressItem row) {
        boolean ready;
        synchronized (repo) {
            ExpressItem current = row == null ? null : repo.find(row.rowId);
            String hold = current == null ? "" : signingHoldValue(repo.database(), current.rowId);
            ready = current != null && (ExpressRepositoryList.isShunFeng(current) && current.semantic == StatusSemantic.COMPLETED
                    || hold == null || !hold.isEmpty());
        }
        if (ready) replayPendingNotifications(row.rowId);
    }

    private void replayPendingNotifications(long onlyRowId) {
        if (repo.changeBatch.get().depth > 0) return;
        // Posts and cancellation share this boundary, never the repository monitor across Binder.
        synchronized (NOTIFICATION_PUBLICATION_LOCK) {
            LinkedHashMap<Long, String> pending = new LinkedHashMap<>();
            synchronized (repo) {
                try (Cursor cursor = repo.database().query(ExpressDatabase.NOTIFICATION_OUTBOX_TABLE,
                        new String[]{"owner_row_id", "event_token"}, onlyRowId > 0L ? "owner_row_id=?" : null,
                        onlyRowId > 0L ? new String[]{Long.toString(onlyRowId)} : null, null, null, "owner_row_id")) {
                    while (cursor.moveToNext()) pending.put(cursor.getLong(0), cursor.getString(1));
                }
            }
            for (Map.Entry<Long, String> event : pending.entrySet()) {
                try {
                    ExpressItem displayed = null;
                    StatusSemantic semantic = StatusSemantic.UNKNOWN;
                    // 4039 review (2026-12-08), identity change: the status time of the signing a card is posted for.
                    long signingAt = Long.MIN_VALUE;
                    boolean cancel;
                    synchronized (repo) {
                        SQLiteDatabase db = repo.database();
                        if (!event.getValue().equals(notificationToken(db, event.getKey()))) continue;
                        ExpressItem raw = repo.findManualOwner(db, event.getKey());
                        cancel = event.getValue().startsWith(NOTIFICATION_CANCEL_PREFIX) || raw == null;
                        if (!cancel) {
                            TimelineProjection projection = repo.projectTimelineProjection(raw);
                            ExpressItem current = projection.item;
                            if (current != null && !ExpressVisibilityPolicy.isHiddenSigned(repo.retentionView(db, current),
                                    notificationGateAt(db, event.getKey(), event.getValue()))
                                    && !repo.hiddenNoItemOrder(db, current) && !repo.hiddenCompletedOrderPlaceholder(db, current)
                                    && !ExpressRepositoryOwnership.attachedToAnotherOwner(db, current)) {
                                if (current.carrierPending()) continue;
                                displayed = notificationPresentation(db, raw, projection);
                                if (!notificationHeadlineReady(db, raw, current, displayed, event.getValue())) {
                                    ExpressLog.notificationDeferred(current, "status_alignment");
                                    continue;
                                }
                                semantic = ExpressRepository.isCainiaoV5Automatic(raw) ? displayed.semantic : current.semantic;
                                SigningDecision decision = signingNotification(db, raw, current, displayed, semantic,
                                        event.getValue());
                                if (decision.retire) {
                                    // 4039 review (2026-12-08), iOS review D: a held signing card whose row is no
                                    // longer signed is retired, never posted with its queued text.
                                    ExpressLog.notificationSkipped(current, "signing_retired");
                                    displayed = null;
                                } else if (decision.card == null) {
                                    ExpressLog.notificationDeferred(current, "signing_newer_node");
                                    continue;
                                } else {
                                    displayed = decision.card;
                                    semantic = decision.semantic;
                                }
                                if (displayed != null && semantic == StatusSemantic.COMPLETED) {
                                    signingAt = current.statusEventTime;
                                }
                            }
                        }
                    }
                    if (!cancel && displayed != null) {
                        // 4039 review (2026-12-08), iOS review F: an event re-keyed or acknowledged since its release
                        // was committed is not posted; its successor is replayed on its own.
                        synchronized (repo) {
                            if (!event.getValue().equals(notificationToken(repo.database(), event.getKey()))) continue;
                        }
                    }
                    if (cancel) ExpressNotifications.cancel(repo.context, event.getKey());
                    else if (displayed != null && !ExpressNotifications.post(repo.context, displayed, semantic)) continue;
                    synchronized (repo) {
                        if (!cancel && displayed != null && signingAt != Long.MIN_VALUE) {
                            recordSigningCardPosted(event.getKey(), signingAt);
                        }
                        acknowledgeNotification(event.getKey(), event.getValue());
                    }
                    // A deletion can commit during notify(). Cancel its durable successor before
                    // unrelated widget work; an old post must never acknowledge that successor.
                    String successor;
                    synchronized (repo) { successor = notificationToken(repo.database(), event.getKey()); }
                    if (successor.startsWith(NOTIFICATION_CANCEL_PREFIX)) {
                        ExpressNotifications.cancel(repo.context, event.getKey());
                        synchronized (repo) { acknowledgeNotification(event.getKey(), successor); }
                    }
                } catch (RuntimeException failure) {
                    android.util.Log.w("ExpressRepository", "Notification remains pending");
                }
            }
        }
    }

    /**
     * 4039 review (2026-12-08), identity change: the row posted its own signing card for the signing at
     * {@code statusAt} ({@link #LEDGER_SIGNING_POSTED}). Never blocks the acknowledgement of the posted card: a failure
     * is logged and the marker is simply missing.
     */
    private void recordSigningCardPosted(long rowId, long statusAt) {
        try {
            SQLiteDatabase db = repo.database();
            if (ExpressRepository.rowExists(db, rowId)) ExpressRepository.putLedger(db, rowId, LEDGER_SIGNING_POSTED, Long.toString(statusAt));
        } catch (RuntimeException failure) {
            android.util.Log.w("ExpressRepository", "Signing post marker not recorded");
        }
    }

    private static String notificationToken(SQLiteDatabase db, long rowId) {
        try (Cursor cursor = db.query(ExpressDatabase.NOTIFICATION_OUTBOX_TABLE,
                new String[]{"event_token"}, "owner_row_id=?", new String[]{Long.toString(rowId)}, null, null, null, "1")) {
            return cursor.moveToFirst() ? cursor.getString(0) : "";
        }
    }

    /**
     * Acknowledges event {@code token} of the row. Its signing hold goes with it. 4039 review (2026-12-08), round 4: so
     * does a hold left by no pending event (one whose event a cancellation replaced, acknowledged here), and an
     * unreadable one, so stale holds do not accumulate.
     */
    private void acknowledgeNotification(long rowId, String token) {
        SQLiteDatabase db = repo.database();
        db.beginTransaction();
        try {
            db.delete(ExpressDatabase.NOTIFICATION_OUTBOX_TABLE, "owner_row_id=? AND event_token=?",
                    new String[]{Long.toString(rowId), token});
            String hold = signingHoldValue(db, rowId);
            boolean stale = hold == null
                    || !hold.isEmpty() && signingHold(db, rowId, notificationToken(db, rowId)) == null;
            if (signingHold(db, rowId, token) != null || stale) {
                db.delete(ExpressDatabase.ROW_LEDGER_TABLE, "owner_row_id=? AND entry=?",
                        new String[]{Long.toString(rowId), LEDGER_SIGNING_NOTIFICATION});
            }
            db.setTransactionSuccessful();
        } finally {
            db.endTransaction();
        }
    }

    /**
     * Owner 2026-12-08 (4039, R2 hold and 3-refresh fallback, the `四端一起改` rules `所有来源的签收卡都先挂起，等轨迹里出现比签收前头条更新的节点再发` and
     * `3 次真正发出去的强刷都没拉回新节点，就按当前头条发卡`): a signing notification of any source is held
     * ({@link #LEDGER_SIGNING_NOTIFICATION}) and released, in this order: a) at once, quoting the newest such node,
     * when any stored, owner-attributed timeline of the row holds a node its own structured status types as signed
     * ({@link #signedStoredNode}); a′) at once, quoting it, when the displayed list headline is newer than B0, the
     * headline and status time before the signing without stored nodes ({@link #signingHeadlineMoved}; owner
     * 2026-09-24: the 转为已签收 card's body matches the list headline); b) when a node newer than the change's baseline B
     * shows ({@link #signingNodeShown}); c) and d) with the current headline once three forced refreshes that
     * dispatched a request, started after the hold and finished, once three spaced due rounds made no request, once the
     * current set's attempts are spent, or as soon as the row cannot be force-refreshed again
     * ({@link #signingFallbackReady}). Nothing is released while a forced alignment request of the row is in flight.
     * The decision, with the card's headline, is stored with the event until the card is actually posted, and a replay
     * posts that same card ({@link #recordSigningRelease}). Other notifications are not affected. Returns what to post,
     * or null while the card waits. The owner's part is the hold itself, b), and c) after three forced refreshes that
     * dispatched a request; the order, a), a′, the other c) and d) cases, the in-flight guard and the stored decision
     * are 4039 review (2026-12-08).
     */
    private SigningDecision signingNotification(SQLiteDatabase db, ExpressItem raw, ExpressItem current,
            ExpressItem displayed, StatusSemantic semantic, String token) {
        JSONObject hold = signingHold(db, current.rowId, token);
        if (hold == null) return SigningDecision.post(displayed, semantic);
        SigningDecision decided = storedSigningRelease(hold, token, displayed, semantic);
        if (decided != null) return decided;
        // 4039 review (2026-12-08), iOS review D: the held card of a row that is no longer signed is retired.
        if (semantic != StatusSemantic.COMPLETED) return SigningDecision.RETIRE;
        if (me.pipi.deliveries.background.ExpressStatusAlignment.notificationAlignmentInProgress(current.rowId)) {
            return SigningDecision.WAIT;
        }
        // 4039 review (2026-12-08), round 3, order: a′ before a — a moved list headline is quoted as the list shows it.
        ExpressItem release = null;
        if (signingHeadlineMoved(db, raw, current, displayed, hold)) {
            release = displayed;
        } else {
            StoredNode signed = repo.signedStoredNode(db, raw);
            release = signed != null
                    ? displayed.withHeadline(signed.node.detail, signed.node.time).withHeadlineDisplay(signed.display)
                    : signingNodeShown(db, raw, current, displayed, hold);
        }
        if (release == null && signingFallbackReady(db, current, token)) release = displayed;
        if (release == null) return SigningDecision.WAIT;
        // 4039 review (2026-12-08), iOS review F: a release whose event is gone at its commit is not posted.
        if (!recordSigningRelease(db, current.rowId, token, release, semantic)) return SigningDecision.WAIT;
        return SigningDecision.post(release, semantic);
    }

    /**
     * 4039 review (2026-12-08), Bot review: the time the replay's existing signed-retention gate measures a card at. A
     * held card is measured from when its hold was created, so a hold never delays a card past the gate into an
     * acknowledgement without a post; every other card is measured now.
     */
    private static long notificationGateAt(SQLiteDatabase db, long rowId, String token) {
        long now = System.currentTimeMillis();
        // An unreadable hold reads as absent ({@link #signingHold}): the card's age is measured from now.
        JSONObject hold = signingHold(db, rowId, token);
        long createdAt = hold == null ? 0L : hold.optLong("createdAt");
        return createdAt > 0L && createdAt < now ? createdAt : now;
    }

    /**
     * The card a release decided for event {@code token} stored ({@link #recordSigningRelease}), with the semantic that
     * decision posted it under (4039 review (2026-12-08), round 3, replay semantic: never one re-derived from the
     * current row; a release stored before the semantic was kept uses {@code semantic}); null when none.
     */
    private static SigningDecision storedSigningRelease(JSONObject hold, String token, ExpressItem displayed,
            StatusSemantic semantic) {
        JSONObject release = hold.optJSONObject("release");
        if (release == null || !token.equals(release.optString("token"))) return null;
        ExpressItem card = displayed.withHeadline(release.optString("detail"), release.optString("time"));
        if (release.has("display")) card = card.withHeadlineDisplay(release.optString("display"));
        StatusSemantic decided = semantic;
        try {
            if (release.has("semantic")) decided = StatusSemantic.valueOf(release.optString("semantic"));
        } catch (IllegalArgumentException unknown) {
            android.util.Log.w("ExpressRepository", "Signing release semantic unreadable");
        }
        return SigningDecision.post(card, decided);
    }

    /**
     * Stores the released card's headline with its event, so that a post that fails, or a process that ends before
     * posting, replays the same card, under the same semantic. The hold goes with the event's acknowledgement. The
     * episode's counts are cleared with the release (4039 review (2026-12-08), iOS review E). A write that fails leaves
     * the decision to be taken again. False when the event is gone at the commit (re-keyed by a concurrent save, or
     * acknowledged elsewhere): that card is not posted (iOS review F).
     */
    private static boolean recordSigningRelease(SQLiteDatabase db, long rowId, String token, ExpressItem card,
            StatusSemantic semantic) {
        db.beginTransaction();
        try {
            JSONObject hold = signingHold(db, rowId, token);
            if (hold == null || hold.optJSONObject("release") != null) return false;
            JSONObject release = new JSONObject().put("token", token).put("detail", card.latestDetail)
                    .put("time", card.latestTime).put("semantic", semantic.name());
            if (card.headlineDisplay() != null) release.put("display", card.headlineDisplay());
            hold.put("release", release).put("refreshes", 0).put("unsent", 0);
            hold.remove("unsentAt");
            ExpressRepository.putLedger(db, rowId, LEDGER_SIGNING_NOTIFICATION, hold.toString());
            if (!token.equals(notificationToken(db, rowId))) {
                android.util.Log.w("ExpressRepository", "Signing release found its event gone; not posted");
                return false;
            }
            db.setTransactionSuccessful();
            return true;
        } catch (org.json.JSONException | RuntimeException failure) {
            android.util.Log.w("ExpressRepository", "Signing release not stored: " + failure.getClass().getSimpleName());
            return false;
        } finally {
            db.endTransaction();
        }
    }

    /**
     * R2 a′ (4039 review (2026-12-08), amendment): whether the list headline the row now displays ({@code displayed},
     * by the existing display rules) is newer than the hold's B0 by rule N. B0 is the later of the displayed headline
     * and the status time before the signing, without the stored nodes B adds; its node is that headline, with no text
     * when B0 is the status time. Newer: a later time, or B0's time with the B0 node (same time and text) behind the
     * displayed one in a stored, owner-attributed timeline that holds both, newest first in the source's own order.
     * Covers the JD completed-row headline that turns to a union-page node the row already held: the card quotes the
     * list headline, as the list does. A hold without B0 (stored before a′) skips it; SF rows keep their own same-state
     * hold ({@link #sfSigningAwaitsNode}) and skip it too. A stored node the list does not display still waits for b).
     */
    private boolean signingHeadlineMoved(SQLiteDatabase db, ExpressItem raw, ExpressItem current, ExpressItem displayed,
            JSONObject hold) {
        if (!hold.has("headlineAt0") || ExpressRepositoryList.isShunFeng(current)) return false;
        long baseline = hold.optLong("headlineAt0");
        long shownAt = Math.max(0L, ExpressTimeline.parseTime(displayed.latestTime));
        if (baseline <= 0L || shownAt <= 0L || shownAt < baseline) return false;
        if (shownAt > baseline) return true;
        String oldDetail = ExpressRepository.clean(hold.optString("headlineDetail0"));
        String shownDetail = ExpressRepository.clean(displayed.latestDetail);
        if (oldDetail.isEmpty() || shownDetail.isEmpty() || oldDetail.equals(shownDetail)) return false;
        for (ExpressQueryResult packet : repo.ownedStoredTimelines(db, raw).values()) {
            int shownIndex = -1;
            int oldIndex = -1;
            List<ExpressTimeline.Track> nodes = ExpressTimeline.parseSourceNewestFirst(packet.tracksJson,
                    packet.timelineProvider);
            for (int index = 0; index < nodes.size(); index++) {
                ExpressTimeline.Track node = nodes.get(index);
                if (node.epochMillis != baseline) continue;
                String detail = ExpressRepository.clean(node.detail);
                if (shownIndex < 0 && shownDetail.equals(detail)) shownIndex = index;
                if (oldIndex < 0 && oldDetail.equals(detail)) oldIndex = index;
            }
            if (shownIndex >= 0 && oldIndex >= 0 && shownIndex < oldIndex) return true;
        }
        return false;
    }

    /**
     * b) The card once a node newer than the baseline B shows; null while the hold still waits for it. A list headline
     * later than B is quoted as it is. Otherwise (owner 2026-12-08, 4039, R2 hold: `等轨迹里出现比签收前头条更新的节点再发`) the card
     * quotes the newer node any stored timeline the row owns holds ({@link #newerThanHeadline}): a forced refresh can
     * store it where the list headline does not take it — a Picker package behind a timed v5 feed, or a same-minute
     * node ahead of the B node. Another owner row's or binding generation's v5 detail never counts. The card only: the
     * list keeps its own headline.
     */
    private ExpressItem signingNodeShown(SQLiteDatabase db, ExpressItem raw, ExpressItem current, ExpressItem displayed,
            JSONObject hold) {
        long baseline = hold.optLong("headlineAt");
        long shownAt = Math.max(0L, ExpressTimeline.parseTime(displayed.latestTime));
        // 4039 review (2026-12-08), round 3, SF coarse nodes: an SF headline that is only the coarse feed node is not a
        // newer node; it is quoted only by SF's existing final fallback (October 15: the coarse node once an attempt
        // has finished).
        if (shownAt > baseline && (!ExpressRepositoryList.isShunFeng(raw) || heldByDetailedTimeline(db, raw, displayed)
                || !sfSigningAwaitsNode(db, raw, current, displayed))) return displayed;
        StoredNode newer = repo.newerThanHeadline(db, raw, baseline, hold.optString("headlineDetail"));
        return newer == null ? null : displayed.withHeadline(newer.node.detail, newer.node.time)
                .withHeadlineDisplay(newer.display);
    }

    /** Whether a stored timeline of {@code raw} other than SF's coarse feed holds {@code displayed}'s headline node. */
    private boolean heldByDetailedTimeline(SQLiteDatabase db, ExpressItem raw, ExpressItem displayed) {
        long shownAt = ExpressTimeline.parseTime(displayed.latestTime);
        String detail = ExpressRepository.clean(displayed.latestDetail);
        for (Map.Entry<String, ExpressQueryResult> entry : repo.ownedStoredTimelines(db, raw).entrySet()) {
            if ("feed".equals(entry.getKey())) continue;
            for (ExpressTimeline.Track node : ExpressTimeline.parse(entry.getValue().tracksJson, "", "",
                    entry.getValue().timelineProvider)) {
                if (node.epochMillis == shownAt && detail.equals(ExpressRepository.clean(node.detail))) return true;
            }
        }
        return false;
    }

    private static boolean signingHoldSpent(JSONObject hold) {
        return hold.optInt("refreshes") >= 3 || hold.optInt("unsent") >= 3;
    }

    /**
     * R2 c) and d) (4039 review (2026-12-08); its three forced refreshes with the current headline are the owner's
     * 3-refresh fallback, owner 2026-12-08, 4039): the fallback of a held signing card still without its node, shared
     * by every source and by SF's October 15 gate, so SF never waits longer than any other source. The card goes out
     * with the current headline after three forced refreshes that dispatched a request, started after the hold was
     * created and finished; after three due rounds that dispatched nothing, at most one per the row's ordinary
     * alignment interval; once the three attempts of the row's current alignment set are spent; or at once when the
     * alignment check cannot force the row again. The check walks only the list of the selected interface
     * ({@link ExpressAccountSource#bindingSource}, as {@code ExpressStatusAlignment} passes it), so a row that list
     * does not show has no probe there and is released: a row of the other interface without an automatic ownership
     * record, an unbound, rebound or revoked binding, a row out of view, cancelled or without a structured status. So
     * is a row with nothing this host can ask ({@code ExpressStatusAlignment.hasForcedSource}). An automatically owned
     * row is listed, and walked, whichever interface is selected. Being aligned, signed-frozen or having its set
     * completed by newer evidence without the node is not a reason: the waiting card itself makes the row due
     * ({@link #signingAwaitsNode}). Lite has no manual sign-off.
     */
    private boolean signingFallbackReady(SQLiteDatabase db, ExpressItem current, String token) {
        JSONObject hold = signingHold(db, current.rowId, token);
        if (hold != null && signingHoldSpent(hold)) return true;
        // 4039 review (2026-12-08), iOS review C: a kept, shown row whose binding is gone (unbound, rebound or revoked)
        // cannot be force-refreshed.
        if (bindingGone(db, current)) return true;
        // The check walks only the selected interface's list ({@code ExpressStatusAlignment.check}).
        StatusAlignmentProbe probe = repo.statusAlignmentProbeReadOnly(db, current,
                ExpressAccountSource.bindingSource(repo.context));
        if (probe == null || !me.pipi.deliveries.background.ExpressStatusAlignment.hasForcedSource(probe.row)) {
            return true;
        }
        return repo.statusAlignmentSpent(probe.row, ExpressRepository.alignmentTimes(probe));
    }

    /**
     * 4039 review (2026-12-08), iOS review C: an automatic row whose account binding is no longer there — unbound, or
     * rebound under another generation that dropped it. Lite keeps and shows such rows (their ownership is marked
     * {@code binding_invalidated}); deleted rows are cancelled by their own outbox rule and never reach a release.
     */
    private boolean bindingGone(SQLiteDatabase db, ExpressItem row) {
        if (row == null || row.manuallyAdded || ExpressRepository.clean(row.phone).isEmpty()) return false;
        String bindingSource = ExpressSourcePolicy.bindingSourceForOwner(
                row.stateOwner.isEmpty() ? row.source : row.stateOwner);
        if (!"interface5".equals(bindingSource) && !"interface6".equals(bindingSource)) return false;
        return ExpressRepository.bindingGeneration(db, row.phone, bindingSource).isEmpty();
    }

    /**
     * Owner 2026-12-08 (4039, R2 hold and 3-refresh fallback): whether {@code row}'s pending signing notification still
     * waits for its node — the hold's newer node, or SF's same-state node — with its refresh counts not yet spent. 4039
     * review (2026-12-08), amendment: such a row is due for the forced alignment refresh even when its times agree or
     * it is signed-frozen; nothing else about the freeze changes.
     */
    boolean signingAwaitsNode(ExpressItem row) {
        if (row == null || row.rowId <= 0L) return false;
        SQLiteDatabase db = repo.database();
        String token = notificationToken(db, row.rowId);
        if (token.isEmpty() || token.startsWith(NOTIFICATION_CANCEL_PREFIX)) return false;
        JSONObject hold = signingHold(db, row.rowId, token);
        // A card whose release is decided, or whose counts are spent, no longer waits.
        if (hold != null && (signingHoldSpent(hold) || hold.optJSONObject("release") != null)) return false;
        ExpressItem raw = repo.findManualOwner(db, row.rowId);
        if (raw == null) return false;
        TimelineProjection projection = repo.projectTimelineProjection(raw);
        ExpressItem current = projection.item;
        // 4039 review (2026-12-08), round 3, no hold: a card without a hold (no baseline, or pending from before this
        // change) keeps HEAD's behaviour, which never forced a row for it.
        if (current == null || hold == null) return false;
        ExpressItem displayed = notificationPresentation(db, raw, projection);
        StatusSemantic semantic = ExpressRepository.isCainiaoV5Automatic(raw) ? displayed.semantic : current.semantic;
        if (semantic != StatusSemantic.COMPLETED) return false;
        return !signingHeadlineMoved(db, raw, current, displayed, hold) && repo.signedStoredNode(db, raw) == null
                && signingNodeShown(db, raw, current, displayed, hold) == null
                || sfSigningAwaitsNode(db, raw, current, displayed);
    }

    /** The list projection with its aligned headline: what a notification of {@code raw} shows. */
    private ExpressItem notificationPresentation(SQLiteDatabase db, ExpressItem raw, TimelineProjection projection) {
        VisibleProjectionSidecars sidecars = ExpressRepository.rowProjectionSidecars(db, raw);
        return repo.holdCainiaoAlignedBaseline(db, raw, repo.alignHeadlineToStatus(
                db, raw, projection.item, sidecars, projection.headline), sidecars);
    }

    static void stageNotificationCancellation(SQLiteDatabase db, long rowId) {
        // This outbox obligation is not a waybill deletion fence. AUTOINCREMENT gives
        // a re-added parcel a different notification ID while cancellation retries.
        if (rowId <= 0L) return;
        if (!db.inTransaction()) throw new IllegalStateException("Notification cancellation requires transaction");
        ContentValues values = new ContentValues();
        values.put("owner_row_id", rowId);
        values.put("event_token", NOTIFICATION_CANCEL_PREFIX + UUID.randomUUID());
        if (db.insertWithOnConflict(ExpressDatabase.NOTIFICATION_OUTBOX_TABLE, null,
                values, SQLiteDatabase.CONFLICT_REPLACE) < 0L) {
            throw new IllegalStateException("Notification cancellation persistence failed");
        }
    }

    /**
     * SF notifications stay durable until their shared list headline has the same structured state. 4039 review
     * (2026-12-08), SF gap: without that node they follow the shared signing fallback ({@link #signingFallbackReady}),
     * so SF never waits longer than other sources.
     */
    private boolean notificationHeadlineReady(SQLiteDatabase db, ExpressItem raw,
            ExpressItem current, ExpressItem displayed, String token) {
        if (!ExpressRepositoryList.isShunFeng(current) || current.semantic != StatusSemantic.COMPLETED
                || displayed.latestDetail.isEmpty()) return true;
        JSONObject hold = signingHold(db, current.rowId, token);
        // 4039 review (2026-12-08), round 3 (no hold, no new behaviour): a card without a hold keeps HEAD's SF gate.
        if (hold == null) return headSfHeadlineReady(db, raw, current, displayed);
        // A release already decided for this event is posted as decided ({@link #signingNotification}).
        if (storedSigningRelease(hold, token, displayed, current.semantic) != null) return true;
        if (me.pipi.deliveries.background.ExpressStatusAlignment.notificationAlignmentInProgress(current.rowId)) {
            return false;
        }
        return !sfSigningAwaitsNode(db, raw, current, displayed) || signingFallbackReady(db, current, token);
    }

    /**
     * HEAD's SF gate for a card without a signing hold: ready once the headline has a detailed same-state node, or the
     * coarse feed one after an alignment attempt of the current set has finished (October 15). Finished is the list's
     * own test ({@link #alignmentAttemptFinished}), which without the R1 marker is HEAD's.
     */
    private boolean headSfHeadlineReady(SQLiteDatabase db, ExpressItem raw, ExpressItem current, ExpressItem displayed) {
        if (me.pipi.deliveries.background.ExpressStatusAlignment.notificationAlignmentInProgress(current.rowId)) {
            return false;
        }
        VisibleProjectionSidecars sidecars = ExpressRepository.rowProjectionSidecars(db, raw);
        long statusAt = ExpressRepositoryList.alignmentStatusAt(displayed, repo.statusDonors(db, raw, displayed, sidecars));
        long headlineAt = ExpressTimeline.parseTime(displayed.latestTime);
        boolean coarseMatch = false;
        for (Map.Entry<String, ExpressQueryResult> packet : repo.alignmentPackages(db, raw, sidecars).entrySet()) {
            for (ExpressTimeline.Track node : ExpressTimeline.parse(packet.getValue().tracksJson,
                    "", "", packet.getValue().timelineProvider)) {
                if (node.epochMillis != headlineAt || !node.detail.equals(displayed.latestDetail)) continue;
                boolean matches = node.semantic == displayed.semantic
                        || node.semantic == StatusSemantic.UNKNOWN && statusAt > 0L
                        && Math.abs(node.epochMillis - statusAt) <= STATUS_ALIGNMENT_MILLIS;
                if (!matches) continue;
                if (!packet.getKey().equals("feed")) return true;
                coarseMatch = true;
            }
        }
        if (!coarseMatch) return false;
        StatusAlignmentProbe probe = repo.statusAlignmentProbe(current);
        // 4039 review (2026-12-08), round 4: the same finished test as the list's coarse headline.
        return probe != null && ExpressRepositoryHistory.alignmentAttemptFinished(db, current.rowId, probe);
    }

    /**
     * Whether an SF signing's headline still lacks its same-state node: a detailed one, or the coarse feed one after an
     * alignment attempt of the current set has finished (October 15).
     */
    private boolean sfSigningAwaitsNode(SQLiteDatabase db, ExpressItem raw,
            ExpressItem current, ExpressItem displayed) {
        if (!ExpressRepositoryList.isShunFeng(current) || current.semantic != StatusSemantic.COMPLETED
                || displayed.latestDetail.isEmpty()) return false;
        VisibleProjectionSidecars sidecars = ExpressRepository.rowProjectionSidecars(db, raw);
        long statusAt = ExpressRepositoryList.alignmentStatusAt(displayed, repo.statusDonors(db, raw, displayed, sidecars));
        long headlineAt = ExpressTimeline.parseTime(displayed.latestTime);
        boolean coarseMatch = false;
        for (Map.Entry<String, ExpressQueryResult> packet : repo.alignmentPackages(db, raw, sidecars).entrySet()) {
            for (ExpressTimeline.Track node : ExpressTimeline.parse(packet.getValue().tracksJson,
                    "", "", packet.getValue().timelineProvider)) {
                if (node.epochMillis != headlineAt || !node.detail.equals(displayed.latestDetail)) continue;
                boolean matches = node.semantic == displayed.semantic
                        || node.semantic == StatusSemantic.UNKNOWN && statusAt > 0L
                        && Math.abs(node.epochMillis - statusAt) <= STATUS_ALIGNMENT_MILLIS;
                if (!matches) continue;
                if (!packet.getKey().equals("feed")) return false;
                coarseMatch = true;
            }
        }
        if (!coarseMatch) return true;
        StatusAlignmentProbe probe = repo.statusAlignmentProbe(current);
        // 4039 review (2026-12-08), round 4: the same finished test as the list's coarse headline.
        return probe == null || !ExpressRepositoryHistory.alignmentAttemptFinished(db, current.rowId, probe);
    }
}

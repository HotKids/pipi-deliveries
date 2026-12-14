package me.pipi.deliveries.data;

import android.content.SharedPreferences;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import me.pipi.deliveries.data.ExpressRepository.OrderProjection;
import me.pipi.deliveries.model.ExpressItem;
import me.pipi.deliveries.model.ExpressQueryResult;
import me.pipi.deliveries.model.StatusSemantic;
import static me.pipi.deliveries.data.ExpressRepository.LAST_RETENTION_PRUNE;
import static me.pipi.deliveries.data.ExpressRepository.MIGRATION_PREFS;
import static me.pipi.deliveries.data.ExpressRepository.RETENTION_PRUNE_INTERVAL_MS;

final class ExpressRepositoryRetention {
    private final ExpressRepository repo;

    ExpressRepositoryRetention(ExpressRepository repo) {
        this.repo = repo;
    }

    /** Drops every account query sidecar so the next detail fetch rebuilds it from the query alone. */
    void purgeAccountSidecars() {
        synchronized (repo) {
            SQLiteDatabase db = repo.database();
            db.delete(ExpressDatabase.ACCOUNT_V5_TIMELINE_TABLE, null, null);
            db.delete(ExpressDatabase.ACCOUNT_V6_TIMELINE_TABLE, null, null);
        }
    }

    /** Runs the terminal-state retention scan at most once per hour per installation. */
    void pruneExpiredShipmentsIfDue() {
        long now = System.currentTimeMillis();
        ArrayList<ExpressItem> expired;
        synchronized (repo.maintenanceLock) {
            SharedPreferences preferences = repo.context.getSharedPreferences(MIGRATION_PREFS, 0);
            long previous = preferences.getLong(LAST_RETENTION_PRUNE, 0L);
            if (!isRetentionPruneDue(previous, now)) return;
            preferences.edit().putLong(LAST_RETENTION_PRUNE, now).apply();
            try {
                synchronized (repo) { expired = pruneExpiredShipments(now); }
            } catch (RuntimeException | Error failure) {
                preferences.edit().remove(LAST_RETENTION_PRUNE).apply();
                throw failure;
            }
        }
        if (!expired.isEmpty()) repo.publishChange();
    }

    static boolean isRetentionPruneDue(long previous, long now) {
        return previous <= 0L || now < previous
                || now - previous >= RETENTION_PRUNE_INTERVAL_MS;
    }

    /** Permanently removes rows already hidden by the terminal-state retention policy. */
    ArrayList<ExpressItem> pruneExpiredShipments(long now) {
        LinkedHashMap<String, ExpressItem> candidates = new LinkedHashMap<>();
        // Timeline parsing is deliberately outside the write transaction. Every candidate is
        // re-read below so an
        // update between this scan and the transaction cannot be deleted from a stale snapshot.
        try (Cursor cursor = repo.database().query(
                ExpressDatabase.EXPRESS_TABLE, null,
                "canShow=1 AND isDeleted=0", null, null, null, null)) {
            while (cursor.moveToNext()) {
                ExpressItem item = repo.read(cursor);
                if (!ExpressVisibilityPolicy.shouldDelete(repo.retentionView(repo.database(), item), now)) continue;
                String normalized = ExpressSourcePolicy.normalizeWaybill(item.waybill);
                String key = normalized.isEmpty() ? "row:" + item.rowId : normalized;
                candidates.putIfAbsent(key, item);
            }
        }
        if (candidates.isEmpty()) return new ArrayList<>();
        ArrayList<ExpressItem> expired = new ArrayList<>();
        SQLiteDatabase db = repo.database();
        db.beginTransaction();
        try {
            for (ExpressItem candidate : candidates.values()) {
                String normalized = ExpressSourcePolicy.normalizeWaybill(candidate.waybill);
                String selection = normalized.isEmpty()
                        ? "_id=? AND canShow=1 AND isDeleted=0"
                        : "normalizedMailNo=? AND canShow=1 AND isDeleted=0";
                String[] selectionArgs = {normalized.isEmpty()
                        ? Long.toString(candidate.rowId) : normalized};
                ArrayList<ExpressItem> group = new ArrayList<>();
                boolean allExpired = true;
                try (Cursor cursor = db.query(
                        ExpressDatabase.EXPRESS_TABLE, null,
                        selection, selectionArgs, null, null, null)) {
                    while (cursor.moveToNext()) {
                        ExpressItem current = repo.read(cursor);
                        group.add(current);
                        if (!ExpressVisibilityPolicy.shouldDelete(repo.retentionView(db, current), now)) {
                            allExpired = false;
                        }
                    }
                }
                if (allExpired && !group.isEmpty()) expired.addAll(group);
            }
            expireShipments(db, expired);
            db.setTransactionSuccessful();
        } finally {
            db.endTransaction();
        }
        return expired;
    }

    void delete(long rowId) {
        String deletedWaybill = "";
        String deletedProjected = "";
        synchronized (repo) {
            SQLiteDatabase db = repo.database();
            db.beginTransaction();
            try {
                ExpressItem target = repo.find(rowId);
                if (target != null) {
                    String normalized = ExpressSourcePolicy.normalizeWaybill(target.waybill);
                    deletedWaybill = normalized;
                    deletedProjected = ExpressSourcePolicy.normalizeWaybill(target.projectedWaybill);
                    if (!target.manuallyAdded) rememberAutomaticDeletion(db, target, normalized);
                    deleteWaybillRows(db, normalized, rowId);
                } else {
                    ExpressRepositoryNotifications.stageNotificationCancellation(db, rowId);
                }
                db.setTransactionSuccessful();
            } finally {
                db.endTransaction();
            }
        }
        if (!deletedWaybill.isEmpty()) {
            me.pipi.deliveries.feature.express.ExpressCainiaoTimelineParser.forgetBrandCode(repo.context, deletedWaybill);
        }
        if (!deletedProjected.isEmpty()) {
            me.pipi.deliveries.feature.express.ExpressCainiaoTimelineParser.forgetBrandCode(repo.context, deletedProjected);
        }
        repo.publishChange();
    }

    static String automaticDeletionKey(String waybill, String owner) {
        String normalized = ExpressSourcePolicy.normalizeWaybill(waybill);
        // T1 keeps an order's own record after projection; deleting it leaves real-waybill siblings intact.
        return ExpressSourcePolicy.isAccountOrderOwner(owner)
                ? "order:" + ExpressSourcePolicy.bindingSourceForOwner(owner) + ":" + normalized
                : "waybill:" + normalized;
    }

    private void rememberAutomaticDeletion(SQLiteDatabase db, ExpressItem target, String normalized) {
        String owner = target.stateOwner.isEmpty() ? target.source : target.stateOwner;
        if (!AutomaticOwnershipPolicy.isAutomaticPackageOwner(owner)) return;
        ArrayList<ExpressQueryResult> evidence = new ArrayList<>();
        try (Cursor rows = db.query(ExpressDatabase.EXPRESS_TABLE, null, "normalizedMailNo=? OR _id=?",
                new String[]{normalized, Long.toString(target.rowId)}, null, null, null)) {
            while (rows.moveToNext()) {
                ExpressItem raw = repo.readRaw(rows, OrderProjection.EMPTY);
                evidence.add(deletionEvidence(raw));
                evidence.add(deletionEvidence(repo.projectTimelineAuthorities(repo.findManualOwner(db, raw.rowId))));
            }
        }
        try (Cursor rows = db.query(ExpressDatabase.AUTOMATIC_OBSERVATION_TABLE,
                new String[]{"waybill", "status_code", "latest_time", "latest_detail", "tracks_json"},
                "record_key=? OR normalized_waybill=?", new String[]{normalized, normalized}, null, null, null)) {
            while (rows.moveToNext()) evidence.add(new ExpressQueryResult(rows.getString(0), "", "",
                    StatusSemantic.fromStored(rows.getString(1), ""), rows.getString(2), rows.getString(3), rows.getString(4)));
        }
        ExpressAutomaticDeletionFence.remember(db, automaticDeletionKey(target.waybill, owner),
                evidence, System.currentTimeMillis());
    }

    private static ExpressQueryResult deletionEvidence(ExpressItem row) {
        return row == null ? null : new ExpressQueryResult(row.waybill, "", "", row.semantic,
                row.latestTime, row.latestDetail, row.tracksJson);
    }

    /** Deletes a timeline only after no non-deleted source row for that waybill remains. */
    private static void pruneHiddenTimelines(SQLiteDatabase db) {
        pruneHiddenOwnerManualTimelines(db);
        pruneHeldOrderProjections(db);
        pruneHiddenOwnerManualRoutes(db);
        pruneHiddenOwnerManualRetries(db);
        pruneHiddenKuaidi100Timelines(db);
        pruneHiddenTimeline(db, ExpressDatabase.V4_TIMELINE_TABLE);
        pruneHiddenAccountTimeline(db, ExpressDatabase.ACCOUNT_V5_TIMELINE_TABLE,
                "'INTERFACE5','I5-JD'");
        pruneHiddenAccountTimeline(db, ExpressDatabase.ACCOUNT_V6_TIMELINE_TABLE,
                "'INTERFACE6','I6-JD'");
    }

    private static void pruneHiddenOwnerManualTimelines(SQLiteDatabase db) {
        db.execSQL("DELETE FROM " + ExpressDatabase.OWNER_MANUAL_TIMELINE_TABLE
                + " WHERE NOT EXISTS (SELECT 1 FROM " + ExpressDatabase.EXPRESS_TABLE
                + " WHERE " + ExpressDatabase.EXPRESS_TABLE + "._id="
                + ExpressDatabase.OWNER_MANUAL_TIMELINE_TABLE + ".owner_row_id"
                + " AND " + ExpressDatabase.EXPRESS_TABLE + ".canShow=1"
                + " AND " + ExpressDatabase.EXPRESS_TABLE + ".isDeleted=0)");
    }

    /** A held page projection (T23) lives only as long as its visible order row. */
    private static void pruneHeldOrderProjections(SQLiteDatabase db) {
        db.execSQL("DELETE FROM " + ExpressDatabase.HELD_ORDER_PROJECTION_TABLE
                + " WHERE NOT EXISTS (SELECT 1 FROM " + ExpressDatabase.EXPRESS_TABLE
                + " WHERE " + ExpressDatabase.EXPRESS_TABLE + "._id="
                + ExpressDatabase.HELD_ORDER_PROJECTION_TABLE + ".owner_row_id"
                + " AND " + ExpressDatabase.EXPRESS_TABLE + ".canShow=1"
                + " AND " + ExpressDatabase.EXPRESS_TABLE + ".isDeleted=0)");
    }

    private static void pruneHiddenOwnerManualRoutes(SQLiteDatabase db) {
        db.execSQL("DELETE FROM " + ExpressDatabase.OWNER_MANUAL_ROUTE_TABLE
                + " WHERE NOT EXISTS (SELECT 1 FROM " + ExpressDatabase.EXPRESS_TABLE
                + " WHERE " + ExpressDatabase.EXPRESS_TABLE + "._id="
                + ExpressDatabase.OWNER_MANUAL_ROUTE_TABLE + ".owner_row_id"
                + " AND " + ExpressDatabase.EXPRESS_TABLE + ".canShow=1"
                + " AND " + ExpressDatabase.EXPRESS_TABLE + ".isDeleted=0)");
    }

    private static void pruneHiddenOwnerManualRetries(SQLiteDatabase db) {
        db.execSQL("DELETE FROM " + ExpressDatabase.OWNER_MANUAL_RETRY_TABLE
                + " WHERE NOT EXISTS (SELECT 1 FROM " + ExpressDatabase.EXPRESS_TABLE
                + " WHERE " + ExpressDatabase.EXPRESS_TABLE + "._id="
                + ExpressDatabase.OWNER_MANUAL_RETRY_TABLE + ".owner_row_id"
                + " AND " + ExpressDatabase.EXPRESS_TABLE + ".canShow=1"
                + " AND " + ExpressDatabase.EXPRESS_TABLE + ".isDeleted=0)");
    }

    private static void pruneHiddenTimeline(SQLiteDatabase db, String table) {
        db.execSQL("DELETE FROM " + table
                + " WHERE NOT EXISTS (SELECT 1 FROM " + ExpressDatabase.EXPRESS_TABLE
                + " WHERE (" + ExpressDatabase.EXPRESS_TABLE + ".normalizedMailNo="
                + table + ".normalized_waybill OR UPPER("
                + ExpressDatabase.EXPRESS_TABLE + ".mailNo)=UPPER(" + table + ".waybill))"
                + " AND " + ExpressDatabase.EXPRESS_TABLE + ".canShow=1"
                + " AND " + ExpressDatabase.EXPRESS_TABLE + ".isDeleted=0)");
    }

    private static void pruneHiddenKuaidi100Timelines(SQLiteDatabase db) {
        ArrayList<String> cachedWaybills = new ArrayList<>();
        try (Cursor cursor = db.query(
                ExpressDatabase.KUAIDI100_TIMELINE_TABLE,
                new String[]{"normalized_waybill"}, null, null,
                null, null, null)) {
            while (cursor.moveToNext()) {
                String normalized = ExpressRepository.clean(cursor.getString(0));
                if (!normalized.isEmpty()) cachedWaybills.add(normalized);
            }
        }
        ArrayList<String> orphaned = new ArrayList<>();
        for (String normalized : cachedWaybills) {
            if (!hasVisibleKuaidi100Reference(db, normalized)) {
                orphaned.add(normalized);
            }
        }
        for (String normalized : orphaned) {
            db.delete(ExpressDatabase.KUAIDI100_TIMELINE_TABLE,
                    "normalized_waybill=?", new String[]{normalized});
        }
    }

    private static boolean hasVisibleKuaidi100Reference(
            SQLiteDatabase db, String normalizedWaybill) {
        try (Cursor cursor = db.query(
                ExpressDatabase.EXPRESS_TABLE, new String[]{"_id"},
                "(normalizedMailNo=? OR UPPER(REPLACE(REPLACE(TRIM(mailNo),'-',''),'_',''))=?)"
                        + " AND canShow=1 AND isDeleted=0",
                new String[]{normalizedWaybill, normalizedWaybill},
                null, null, null, "1")) {
            if (cursor.moveToFirst()) return true;
        }
        String projectionOwner = "((LOWER(p.binding_source)='interface5'"
                + " AND (UPPER(e.stateOwner)='I5-JD'"
                + " OR (COALESCE(e.stateOwner,'')='' AND UPPER(e.fromCp)='I5-JD')))"
                + " OR (LOWER(p.binding_source)='interface6'"
                + " AND (UPPER(e.stateOwner)='I6-JD'"
                + " OR (COALESCE(e.stateOwner,'')='' AND UPPER(e.fromCp)='I6-JD'))))";
        try (Cursor cursor = db.rawQuery(
                "SELECT 1 FROM " + ExpressDatabase.ORDER_PROJECTION_TABLE + " p JOIN "
                        + ExpressDatabase.EXPRESS_TABLE
                        + " e ON (e.normalizedMailNo=p.normalized_source_id"
                        + " OR UPPER(e.mailNo)=UPPER(p.source_id))"
                        + " WHERE (p.normalized_display_waybill=?"
                        + " OR UPPER(REPLACE(REPLACE(TRIM(p.display_waybill),'-',''),'_',''))=?)"
                        + " AND e.canShow=1 AND e.isDeleted=0 AND " + projectionOwner
                        + " LIMIT 1",
                new String[]{normalizedWaybill, normalizedWaybill})) {
            return cursor.moveToFirst();
        }
    }

    static void deleteKuaidi100TimelineIfUnreferenced(
            SQLiteDatabase db, String normalizedWaybill) {
        if (normalizedWaybill == null || normalizedWaybill.isEmpty()
                || hasVisibleKuaidi100Reference(db, normalizedWaybill)) return;
        db.delete(ExpressDatabase.KUAIDI100_TIMELINE_TABLE,
                "normalized_waybill=?", new String[]{normalizedWaybill});
    }

    private static void pruneHiddenAccountTimeline(
            SQLiteDatabase db, String table, String owners) {
        db.execSQL("DELETE FROM " + table
                + " WHERE NOT EXISTS (SELECT 1 FROM " + ExpressDatabase.EXPRESS_TABLE
                + " WHERE (" + ExpressDatabase.EXPRESS_TABLE + ".normalizedMailNo="
                + table + ".normalized_waybill OR UPPER("
                + ExpressDatabase.EXPRESS_TABLE + ".mailNo)=UPPER(" + table + ".waybill))"
                + " AND " + ExpressDatabase.EXPRESS_TABLE + ".canShow=1"
                + " AND " + ExpressDatabase.EXPRESS_TABLE + ".isDeleted=0"
                + " AND (UPPER(stateOwner) IN (" + owners + ")"
                + " OR (COALESCE(stateOwner,'')=''"
                + " AND UPPER(fromCp) IN (" + owners + "))))");
    }

    /** Removes all shipment data after its retention window. */
    private static void expireShipments(
            SQLiteDatabase db, List<ExpressItem> expired) {
        HashSet<String> removedWaybills = new HashSet<>();
        for (ExpressItem item : expired) {
            String normalized = ExpressSourcePolicy.normalizeWaybill(item.waybill);
            if (normalized.isEmpty()) {
                ExpressRepositoryNotifications.stageNotificationCancellation(db, item.rowId);
                ExpressRepository.deleteRowLedger(db, "", item.rowId);
                db.delete(ExpressDatabase.AUTOMATIC_OWNERSHIP_TABLE, "owner_row_id=?",
                        new String[]{Long.toString(item.rowId)});
                db.delete(ExpressDatabase.OWNER_MANUAL_TIMELINE_TABLE, "owner_row_id=?",
                        new String[]{Long.toString(item.rowId)});
                db.delete(ExpressDatabase.OWNER_MANUAL_ROUTE_TABLE, "owner_row_id=?",
                        new String[]{Long.toString(item.rowId)});
                db.delete(ExpressDatabase.OWNER_MANUAL_RETRY_TABLE, "owner_row_id=?",
                        new String[]{Long.toString(item.rowId)});
                db.delete(ExpressDatabase.EXPRESS_TABLE, "_id=?",
                        new String[]{Long.toString(item.rowId)});
                continue;
            }
            if (!removedWaybills.add(normalized)) continue;
            deleteWaybillRows(db, normalized, item.rowId);
        }
    }

    /** Removes rows hidden by legacy builds without creating a persistent deletion registry. */
    void cleanLegacyHiddenRows() {
        SQLiteDatabase db = repo.database();
        ArrayList<String> normalizedWaybills = new ArrayList<>();
        db.beginTransaction();
        try (Cursor cursor = db.query(ExpressDatabase.EXPRESS_TABLE,
                new String[]{"mailNo", "normalizedMailNo"},
                "isDeleted=1 OR canShow=0", null, null, null, null)) {
            while (cursor.moveToNext()) {
                String normalized = ExpressRepository.clean(cursor.getString(1));
                if (normalized.isEmpty()) {
                    normalized = ExpressSourcePolicy.normalizeWaybill(cursor.getString(0));
                }
                if (!normalized.isEmpty() && !normalizedWaybills.contains(normalized)) {
                    normalizedWaybills.add(normalized);
                }
            }
            db.delete(ExpressDatabase.EXPRESS_TABLE, "isDeleted=1 OR canShow=0", null);
            db.delete(ExpressDatabase.ROW_LEDGER_TABLE, "owner_row_id NOT IN (SELECT _id FROM "
                    + ExpressDatabase.EXPRESS_TABLE + ")", null);
            for (String normalized : normalizedWaybills) deleteTimelines(db, normalized);
            pruneHiddenTimelines(db);
            db.setTransactionSuccessful();
        } finally {
            db.endTransaction();
        }
    }

    static void collectRowIds(
            SQLiteDatabase db, String normalized, List<Long> output) {
        if (normalized == null || normalized.isEmpty()) return;
        try (Cursor cursor = db.query(ExpressDatabase.EXPRESS_TABLE, new String[]{"_id"},
                "normalizedMailNo=?", new String[]{normalized}, null, null, null)) {
            while (cursor.moveToNext()) output.add(cursor.getLong(0));
        }
    }

    static void deleteWaybillRows(SQLiteDatabase db, String normalized, long fallbackRowId) {
        ArrayList<Long> removedRows = new ArrayList<>();
        if (normalized != null && !normalized.isEmpty()) collectRowIds(db, normalized, removedRows);
        if (!removedRows.contains(fallbackRowId)) removedRows.add(fallbackRowId);
        for (long removedRow : removedRows) {
            ExpressRepositoryNotifications.stageNotificationCancellation(db, removedRow);
            db.delete(ExpressDatabase.AUTOMATIC_OWNERSHIP_TABLE, "owner_row_id=?",
                    new String[]{Long.toString(removedRow)});
        }
        // 优化 1、3: the rows' ledger goes with them (user deletion, retention deletion, a reused waybill).
        ExpressRepository.deleteRowLedger(db, normalized, fallbackRowId);
        if (normalized == null || normalized.isEmpty()) {
            db.delete(ExpressDatabase.OWNER_MANUAL_TIMELINE_TABLE, "owner_row_id=?",
                    new String[]{Long.toString(fallbackRowId)});
            db.delete(ExpressDatabase.OWNER_MANUAL_ROUTE_TABLE, "owner_row_id=?",
                    new String[]{Long.toString(fallbackRowId)});
            db.delete(ExpressDatabase.OWNER_MANUAL_RETRY_TABLE, "owner_row_id=?",
                    new String[]{Long.toString(fallbackRowId)});
            db.delete(ExpressDatabase.EXPRESS_TABLE, "_id=?",
                    new String[]{Long.toString(fallbackRowId)});
            return;
        }
        db.delete(ExpressDatabase.EXPRESS_TABLE, "normalizedMailNo=?",
                new String[]{normalized});
        db.delete(ExpressDatabase.EXPRESS_TABLE, "_id=?",
                new String[]{Long.toString(fallbackRowId)});
        db.delete(ExpressDatabase.AUTOMATIC_OWNERSHIP_TABLE,
                "owner_record_key=?", new String[]{normalized});
        // The removed record's own slots under the waybill it was projected onto (T1: one slot per
        // record) go with it; the waybill's other records keep theirs.
        db.delete(ExpressDatabase.AUTOMATIC_OBSERVATION_TABLE,
                "record_key=?", new String[]{normalized});
        db.delete(ExpressDatabase.OWNER_MANUAL_TIMELINE_TABLE,
                "normalized_waybill=? OR owner_row_id=?",
                new String[]{normalized, Long.toString(fallbackRowId)});
        db.delete(ExpressDatabase.OWNER_MANUAL_ROUTE_TABLE,
                "normalized_waybill=? OR owner_row_id=?",
                new String[]{normalized, Long.toString(fallbackRowId)});
        db.delete(ExpressDatabase.OWNER_MANUAL_RETRY_TABLE,
                "normalized_waybill=? OR owner_row_id=?",
                new String[]{normalized, Long.toString(fallbackRowId)});
        deleteTimelines(db, normalized);
        db.delete(ExpressDatabase.KUAIDI100_PENDING_TABLE,
                "normalized_waybill=?", new String[]{normalized});
    }

    private static void deleteTimelines(SQLiteDatabase db, String normalized) {
        ArrayList<String> projectedWaybills = new ArrayList<>();
        try (Cursor cursor = db.query(
                ExpressDatabase.ORDER_PROJECTION_TABLE,
                new String[]{"normalized_display_waybill"},
                "normalized_source_id=? OR normalized_display_waybill=?",
                new String[]{normalized, normalized},
                null, null, null)) {
            while (cursor.moveToNext()) {
                String projected = ExpressRepository.clean(cursor.getString(0));
                if (!projected.isEmpty() && !projectedWaybills.contains(projected)) {
                    projectedWaybills.add(projected);
                }
            }
        }
        db.delete(ExpressDatabase.V4_TIMELINE_TABLE,
                "normalized_waybill=?", new String[]{normalized});
        db.delete(ExpressDatabase.ACCOUNT_V5_TIMELINE_TABLE,
                "normalized_waybill=?", new String[]{normalized});
        db.delete(ExpressDatabase.ACCOUNT_V6_TIMELINE_TABLE,
                "normalized_waybill=?", new String[]{normalized});
        db.delete(ExpressDatabase.OWNER_MANUAL_TIMELINE_TABLE,
                "normalized_waybill=?", new String[]{normalized});
        db.delete(ExpressDatabase.OWNER_MANUAL_ROUTE_TABLE,
                "normalized_waybill=?", new String[]{normalized});
        db.delete(ExpressDatabase.OWNER_MANUAL_RETRY_TABLE,
                "normalized_waybill=?", new String[]{normalized});
        db.delete(ExpressDatabase.ORDER_PROJECTION_TABLE,
                "normalized_source_id=? OR normalized_display_waybill=?",
                new String[]{normalized, normalized});
        deleteKuaidi100TimelineIfUnreferenced(db, normalized);
        for (String projected : projectedWaybills) {
            if (hasVisibleKuaidi100Reference(db, projected)) continue;
            for (String table : new String[]{ExpressDatabase.KUAIDI100_TIMELINE_TABLE,
                    ExpressDatabase.V4_TIMELINE_TABLE, ExpressDatabase.ACCOUNT_V5_TIMELINE_TABLE,
                    ExpressDatabase.ACCOUNT_V6_TIMELINE_TABLE, ExpressDatabase.AUTOMATIC_OWNERSHIP_TABLE,
                    ExpressDatabase.AUTOMATIC_OBSERVATION_TABLE}) {
                db.delete(table, "normalized_waybill=?", new String[]{projected});
            }
        }
        if (!hasVisibleKuaidi100Reference(db, normalized)) {
            db.delete(ExpressDatabase.AUTOMATIC_OWNERSHIP_TABLE,
                    "normalized_waybill=?", new String[]{normalized});
            db.delete(ExpressDatabase.AUTOMATIC_OBSERVATION_TABLE,
                    "normalized_waybill=?", new String[]{normalized});
        }
    }
}

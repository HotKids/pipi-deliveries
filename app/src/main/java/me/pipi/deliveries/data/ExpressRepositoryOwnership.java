package me.pipi.deliveries.data;

import android.content.ContentValues;
import android.content.SharedPreferences;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import me.pipi.deliveries.BuildConfig;
import me.pipi.deliveries.data.ExpressRepository.AutomaticObservation;
import me.pipi.deliveries.data.ExpressRepository.AutomaticOwnershipState;
import me.pipi.deliveries.data.ExpressRepository.ManualQueryOwnerClaim;
import me.pipi.deliveries.data.ExpressRepository.OrderProjection;
import me.pipi.deliveries.data.ExpressRepository.OwnerAttribution;
import me.pipi.deliveries.data.ExpressRepository.OwnershipRepairPlan;
import me.pipi.deliveries.data.ExpressRepository.OwnershipRepairResult;
import me.pipi.deliveries.data.ExpressRepository.VisibleProjectionSidecars;
import me.pipi.deliveries.model.CarrierNormalization;
import me.pipi.deliveries.model.ExpressItem;
import me.pipi.deliveries.model.ExpressQueryResult;
import me.pipi.deliveries.model.ExpressTimeline;
import me.pipi.deliveries.model.PendingExpressQuery;
import me.pipi.deliveries.model.StatusSemantic;
import me.pipi.deliveries.model.WorkerStatusProjection;
import me.pipi.deliveries.network.ExpressLog;
import static me.pipi.deliveries.data.ExpressRepository.DETAIL_SELECTION_PREFS;
import static me.pipi.deliveries.data.ExpressRepository.JD_SHORT_ORDER_ID;
import static me.pipi.deliveries.data.ExpressRepository.LEDGER_ORDER_HAD_WAYBILL;
import static me.pipi.deliveries.data.ExpressRepository.detailSelections;

final class ExpressRepositoryOwnership {
    private final ExpressRepository repo;

    ExpressRepositoryOwnership(ExpressRepository repo) {
        this.repo = repo;
    }

    /**
     * Finds every owner row an older build rewrote with a projected order: the row owning waybill K
     * carries the number of an order projected onto K while another row still has that order
     * number (ownership plan, migration section). {@code apply=false} is the dry run: it only logs.
     * {@code apply=true} repairs without notifying, without deleting rows and without touching any
     * cache; a row whose record left no package is reported, never invented.
     */
    OwnershipRepairResult repairProjectedOrderOwnership(boolean apply) {
        int found = 0;
        int applied = 0;
        int waiting = 0;
        synchronized (repo) {
            SQLiteDatabase db = repo.database();
            ArrayList<AutomaticOwnershipState> states = new ArrayList<>();
            try (Cursor cursor = db.query(ExpressDatabase.AUTOMATIC_OWNERSHIP_TABLE, null,
                    null, null, null, null, "normalized_waybill ASC")) {
                while (cursor.moveToNext()) states.add(automaticOwnershipState(cursor));
            }
            if (apply) db.beginTransaction();
            try {
                for (AutomaticOwnershipState state : states) {
                    OwnershipRepairPlan plan = planOwnershipRepair(db, state,
                            !apply && BuildConfig.VERSION_NAME.contains("-beta"));
                    if (plan == null) continue;
                    found++;
                    boolean repaired = apply && plan.repairs() && applyOwnershipRepair(db, plan);
                    if (repaired) applied++;
                    if (plan.waits()) waiting++;
                    ExpressLog.write(apply ? "ownership.repair.applied" : "ownership.repair.dry_run",
                            "rowId", plan.row.rowId,
                            "waybillHash", repairHash(state.normalizedWaybill),
                            "orderHash", repairHash(plan.row.waybill),
                            "shape", plan.shape, "action", plan.action,
                            "targetRowId", plan.orderRow == null ? null : plan.orderRow.rowId,
                            "restoreHash", plan.restore == null ? null
                                    : repairHash(plan.restore.recordKey),
                            "ownerClaimedAtMs", state.claimedAt,
                            "projectedAtMs", plan.projectedAt,
                            "repaired", apply ? repaired : null);
                }
                if (apply) db.setTransactionSuccessful();
            } finally {
                if (apply) db.endTransaction();
            }
        }
        ExpressLog.write(apply ? "ownership.repair.applied.summary"
                        : "ownership.repair.dry_run.summary",
                "found", found, "repaired", applied, "waiting", waiting);
        return new OwnershipRepairResult(found, applied, waiting);
    }

    private static String repairHash(String number) {
        String normalized = ExpressSourcePolicy.normalizeWaybill(number);
        return normalized.isEmpty() ? "" : ExpressRepository.waybillHash(normalized).substring(0, 12);
    }

    private OwnershipRepairPlan planOwnershipRepair(
            SQLiteDatabase db, AutomaticOwnershipState state, boolean omitAuditRoutes) {
        if (state == null || state.ownerRowId <= 0L) return null;
        // Audit decisions never consume detail routes; keep the canonical status/identity decoder
        // and its foreign-package cleanup without opening the unused credential client.
        ExpressItem row = repo.findRaw(db, state.ownerRowId, omitAuditRoutes);
        if (row == null || !isOrderRow(row)) return null;
        String waybill = state.normalizedWaybill;
        String order = ExpressSourcePolicy.normalizeWaybill(row.waybill);
        if (waybill.isEmpty() || order.isEmpty() || order.equals(waybill)) return null;
        String bindingSource = ExpressSourcePolicy.bindingSourceForOwner(
                row.stateOwner.isEmpty() ? row.source : row.stateOwner);
        long projectedAt = -1L;
        try (Cursor cursor = db.query(ExpressDatabase.ORDER_PROJECTION_TABLE,
                new String[]{"updated_at"},
                "normalized_source_id=? AND LOWER(binding_source)=?"
                        + " AND normalized_display_waybill=?",
                new String[]{order, bindingSource, waybill}, null, null, null, "1")) {
            if (cursor.moveToFirst()) projectedAt = cursor.getLong(0);
        }
        // The owner row carries the number of an order projected onto this waybill...
        if (projectedAt < 0L) return null;
        ArrayList<ExpressItem> orderRows = new ArrayList<>();
        try (Cursor cursor = db.query(ExpressDatabase.EXPRESS_TABLE, null,
                "normalizedMailNo=? AND canShow=1 AND isDeleted=0 AND _id<>?",
                new String[]{order, Long.toString(row.rowId)}, null, null, "_id ASC")) {
            while (cursor.moveToNext()) {
                ExpressItem candidate = repo.readRaw(cursor, OrderProjection.EMPTY, false, omitAuditRoutes);
                if (rowOfRecord(candidate, order, row.stateOwner.isEmpty()
                        ? row.source : row.stateOwner)) orderRows.add(candidate);
            }
        }
        // ...while another row still has that order number: this row was someone else's.
        if (orderRows.isEmpty()) return null;
        ArrayList<String> rowlessOrders = new ArrayList<>();
        try (Cursor cursor = db.query(ExpressDatabase.ORDER_PROJECTION_TABLE,
                new String[]{"normalized_source_id"},
                "normalized_display_waybill=? AND LOWER(binding_source)=?",
                new String[]{waybill, bindingSource}, null, null, "normalized_source_id ASC")) {
            while (cursor.moveToNext()) {
                String source = ExpressRepository.clean(cursor.getString(0));
                if (source.isEmpty() || source.equals(order)) continue;
                try (Cursor rows = db.query(ExpressDatabase.EXPRESS_TABLE, new String[]{"_id"},
                        "normalizedMailNo=?", new String[]{source}, null, null, null, "1")) {
                    if (!rows.moveToFirst()) rowlessOrders.add(source);
                }
            }
        }
        String orderOwner = row.stateOwner.isEmpty() ? row.source : row.stateOwner;
        if (!rowlessOrders.isEmpty()) {
            // Two orders on one waybill: an order projected here that has no row at all lost its
            // row to this one, so the row is that order's.
            if (rowlessOrders.size() > 1) {
                return new OwnershipRepairPlan(state, row, OwnershipRepairPlan.SHAPE_TWO_ORDERS,
                        OwnershipRepairPlan.REPORT_ONLY, projectedAt, null, null);
            }
            AutomaticObservation restore = recordPackage(
                    db, waybill, rowlessOrders.get(0), orderOwner, state);
            return new OwnershipRepairPlan(state, row, OwnershipRepairPlan.SHAPE_TWO_ORDERS,
                    restore == null ? OwnershipRepairPlan.WAIT_ORDER
                            : OwnershipRepairPlan.RESTORE_ORDER, projectedAt, restore, null);
        }
        if (state.claimedAt > 0L && state.claimedAt < projectedAt) {
            // Ownership came before the projection: the row was the waybill's own row.
            AutomaticObservation restore = recordPackage(
                    db, waybill, waybill, ExpressSourcePolicy.SOURCE_INTERFACE5, state);
            return new OwnershipRepairPlan(state, row, OwnershipRepairPlan.SHAPE_WAYBILL_ROW,
                    restore == null ? OwnershipRepairPlan.WAIT_WAYBILL
                            : OwnershipRepairPlan.RESTORE_WAYBILL, projectedAt, restore, null);
        }
        // Ownership came after the projection: a manual row (its manual mark is gone) or another
        // order's row. Ownership moves to the order's own row; this row is left as it is.
        return new OwnershipRepairPlan(state, row, OwnershipRepairPlan.SHAPE_EARLIER_ROW,
                orderRows.size() == 1 ? OwnershipRepairPlan.MOVE_OWNER
                        : OwnershipRepairPlan.REPORT_ONLY,
                projectedAt, null, orderRows.size() == 1 ? orderRows.get(0) : null);
    }

    /** The record's own qualified package under this waybill, the owner's account first. */
    private static AutomaticObservation recordPackage(SQLiteDatabase db, String waybill,
            String recordKey, String packageKind, AutomaticOwnershipState state) {
        AutomaticObservation best = null;
        try (Cursor cursor = db.query(ExpressDatabase.AUTOMATIC_OBSERVATION_TABLE, null,
                "normalized_waybill=? AND record_key=? AND qualified=1",
                new String[]{waybill, recordKey}, null, null,
                "observed_at DESC, owner_provider ASC, binding_generation ASC")) {
            while (cursor.moveToNext()) {
                AutomaticObservation candidate = ExpressRepositoryProviders.automaticObservation(cursor);
                if (ExpressSourcePolicy.isAccountOrderOwner(candidate.packageOwner)
                        != ExpressSourcePolicy.isAccountOrderOwner(packageKind)) continue;
                if (candidate.provider.equals(state.ownerProvider)
                        && candidate.bindingGeneration.equals(state.ownerBindingGeneration)) {
                    return candidate;
                }
                if (best == null) best = candidate;
            }
        }
        return best;
    }

    private boolean applyOwnershipRepair(SQLiteDatabase db, OwnershipRepairPlan plan) {
        AutomaticOwnershipState state = plan.ownership;
        if (OwnershipRepairPlan.MOVE_OWNER.equals(plan.action)) {
            putAutomaticOwnership(db, state.normalizedWaybill, state.ownerProvider,
                    state.ownerPhone, state.ownerBindingGeneration, plan.orderRow.rowId,
                    state.claimedAt, state.lastObservedAt, state.missCount,
                    state.releaseReason, state.cooldownUntil, state.displayFrozen,
                    plan.orderRow.waybill);
            return true;
        }
        AutomaticObservation restore = plan.restore;
        if (restore == null) return false;
        repo.writeAutomaticPackage(db, plan.row, restore.result, restore.phone,
                restore.packageOwner, Math.max(1L, restore.observedAt), false);
        putAutomaticOwnership(db, state.normalizedWaybill, restore.provider,
                restore.phone, restore.bindingGeneration, plan.row.rowId,
                state.claimedAt, Math.max(state.lastObservedAt, restore.observedAt),
                state.missCount, state.releaseReason, state.cooldownUntil,
                AutomaticOwnershipPolicy.isJingDongSource(restore.result.sourceProvider)
                        && restore.result.semantic == StatusSemantic.COMPLETED,
                restore.recordKey);
        return true;
    }

    /** Reads the stable owner row together with its current account-order display identity. */
    ExpressItem findManualOwner(long rowId) {
        return findManualOwner(repo.database(), rowId);
    }

    ExpressItem findManualOwner(SQLiteDatabase db, long rowId) {
        try (Cursor cursor = db.query(
                ExpressDatabase.EXPRESS_TABLE, null, "_id=?",
                new String[]{Long.toString(rowId)}, null, null, null, "1")) {
            if (!cursor.moveToFirst()) return null;
            String stateOwner = ExpressRepository.text(cursor, "stateOwner");
            String ownerSource = ExpressSourcePolicy.source(stateOwner.isEmpty()
                    ? ExpressRepository.text(cursor, "fromCp") : stateOwner);
            OrderProjection projection = ExpressSourcePolicy.isAccountOrderOwner(ownerSource)
                    ? ExpressRepositoryRoutes.orderProjection(
                    db, ExpressRepository.text(cursor, "mailNo"),
                    ExpressSourcePolicy.bindingSourceForOwner(ownerSource))
                    : OrderProjection.EMPTY;
            return repo.readRaw(db, cursor, projection, false, false);
        }
    }

    /** Finds automatic rows in the selected partition and user-created rows globally. */
    ExpressItem findByWaybill(String waybill, String bindingSource) {
        ExpressItem raw = findRawByWaybill(waybill, bindingSource);
        return repo.projectDisplayItem(repo.database(), raw);
    }

    /** User-entered duplicates follow the same visibility window as the list. */
    ExpressItem findVisibleByWaybill(String waybill, String bindingSource) {
        SQLiteDatabase db = repo.database();
        ExpressItem raw = findRawByWaybill(db, waybill, bindingSource);
        ExpressItem item = repo.projectDisplayItem(db, raw);
        if (item == null || hiddenNoItemOrder(db, item) || hiddenCompletedOrderPlaceholder(db, item)) return null;

        // Home can show a newer status event while the selected detail route still has an old headline.
        ExpressItem visible = ExpressVisibilityPolicy.hasSigning(item) || item.semantic == StatusSemantic.CANCELLED
                ? repo.retentionView(db, item) : repo.displayedItemReadOnly(db, raw);
        return ExpressVisibilityPolicy.isExpired(visible, System.currentTimeMillis()) ? null : item;
    }

    /** Only presentation is hidden; this is not evidence that the order contains no physical item. */
    boolean hiddenCompletedOrderPlaceholder(SQLiteDatabase db, ExpressItem item) {
        return hiddenCompletedOrderPlaceholder(db, item, null);
    }

    boolean hiddenCompletedOrderPlaceholder(SQLiteDatabase db, ExpressItem item, ExpressItem preloadedRaw) {
        if (item == null || item.manuallyAdded || !item.isAccountOrder() || !item.isJingDongSource()
                || !JD_SHORT_ORDER_ID.matcher(item.waybill).matches() || !item.projectedWaybill.isEmpty()
                || item.semantic != StatusSemantic.COMPLETED) return false;
        WorkerStatusProjection status = WorkerStatusProjection.cached(item.tracksJson);
        if (status == null || !status.structured || !status.matches(item.semantic, item.statusEventTime)) return false;
        ExpressItem raw = preloadedRaw != null && preloadedRaw.rowId == item.rowId ? preloadedRaw : repo.findRaw(db, item.rowId);
        if (raw == null) return false;
        return !hasSavedOrderWaybill(db, raw);
    }

    private boolean hasSavedOrderWaybill(SQLiteDatabase db, ExpressItem raw) {
        if (raw == null || raw.manuallyAdded || !raw.isAccountOrder() || !raw.isJingDongSource()) return false;
        try (Cursor recorded = db.query(ExpressDatabase.ROW_LEDGER_TABLE, new String[]{"value"},
                "owner_row_id=? AND entry=?", new String[]{Long.toString(raw.rowId), LEDGER_ORDER_HAD_WAYBILL},
                null, null, null)) {
            if (recorded.moveToFirst() && "1".equals(recorded.getString(0))) return true;
        }
        String binding = ExpressSourcePolicy.bindingSourceForOwner(
                raw.stateOwner.isEmpty() ? raw.source : raw.stateOwner);
        String order = ExpressSourcePolicy.normalizeWaybill(raw.waybill);
        if (!ExpressRepositoryRoutes.orderProjection(db, raw.waybill, binding).waybill.isEmpty()
                || repo.pendingProjection(db, raw) != null) return true;
        // Ineligible observations and unselected owner caches still prove a saved association.
        // A carrier's prefix or number length never makes its real waybill an order placeholder.
        try (Cursor history = db.query(ExpressDatabase.AUTOMATIC_OBSERVATION_TABLE,
                new String[]{"normalized_waybill", "tracks_json"},
                "record_key=? AND LOWER(binding_source)=?",
                new String[]{order, binding}, null, null, null)) {
            while (history.moveToNext()) {
                if (savedOrderWaybill(history.getString(0), history.getString(1), order)) return true;
            }
        }
        try (Cursor history = db.query(ExpressDatabase.OWNER_MANUAL_TIMELINE_TABLE,
                new String[]{"waybill", "tracks_json"}, "owner_row_id=?",
                new String[]{Long.toString(raw.rowId)}, null, null, null)) {
            while (history.moveToNext()) {
                if (savedOrderWaybill(history.getString(0), history.getString(1), order)) return true;
            }
        }
        return false;
    }

    void rememberOrderWaybill(SQLiteDatabase db, ExpressItem row) {
        if (!hasSavedOrderWaybill(db, row)) return;
        // This marker belongs to the order row, not the replaceable packet that established it.
        db.execSQL("INSERT OR IGNORE INTO " + ExpressDatabase.ROW_LEDGER_TABLE
                + "(owner_row_id,entry,value,updated_at) VALUES(?,?,?,?)",
                new Object[]{row.rowId, LEDGER_ORDER_HAD_WAYBILL, "1", System.currentTimeMillis()});
    }

    void initializeOrderWaybillHistory(SQLiteDatabase db) {
        db.beginTransaction();
        try (Cursor cursor = db.query(ExpressDatabase.EXPRESS_TABLE, null,
                "isDeleted=0", null, null, null, null)) {
            while (cursor.moveToNext()) rememberOrderWaybill(db,
                    repo.readRaw(cursor, OrderProjection.EMPTY, false, true));
            db.setTransactionSuccessful();
        } finally { db.endTransaction(); }
    }

    private static boolean savedOrderWaybill(String waybill, String tracks, String order) {
        String normalized = ExpressSourcePolicy.normalizeWaybill(waybill);
        return !normalized.isEmpty() && !normalized.equals(order)
                || me.pipi.deliveries.feature.express.ExpressOrderTextIdentity.fromTracksJson(tracks, order) != null;
    }

    /**
     * 用户 2026-09-25 同意（方案 B，Lite 与 iOS；Pipi、kdbot 不做：三星数据里没有商品的赠品单和真订单长得一样）：
     * 确认没有商品的京东订单行像留存到期的行一样隐藏——不进列表、小组件和同步的逐行刷新，隐藏期间不通知；行、
     * 缓存和留存删除照旧。三条同时成立才算，任一条不再成立（后来抓到包、有了运单号、feed 出现物流节点、清了记号）
     * 就自动回来：
     * <ol>
     *   <li>已完成、从来没有过真实运单号的接口 5 京东账号订单：没有订单投影，feed 文案里也读不出运单号；</li>
     *   <li>它自己的 feed 历史只有订单级的完成 / 评价节点（{@link JingDongOrderCompletionPolicy#matches} 认的那两种
     *   写法），至少一条，没有任何物流节点；</li>
     *   <li>方案 A 已确认它的京粉页是空壳（{@link JingDongEmptyOrderPages} 的两次记号）。</li>
     * </ol>
     */
    boolean hiddenNoItemOrder(SQLiteDatabase db, ExpressItem item) {
        if (!JingDongEmptyOrderPages.applies(item)) return false;
        return hiddenNoItemOrder(db, item, null, null, new JingDongEmptyOrderPages(repo.context));
    }

    boolean hiddenNoItemOrder(
            SQLiteDatabase db,
            ExpressItem item,
            ExpressItem preloadedRaw,
            VisibleProjectionSidecars sidecars,
            JingDongEmptyOrderPages emptyPages) {
        if (!JingDongEmptyOrderPages.applies(item) || !emptyPages.confirmed(item)) return false;
        // 行上读到的可能是不带投影的原始行，投影与 feed 历史都按库里这一行自己的再核一遍。
        ExpressItem raw = preloadedRaw != null && preloadedRaw.rowId == item.rowId ? preloadedRaw : repo.findRaw(db, item.rowId);
        if (raw == null) return false;
        OrderProjection projected = sidecars != null && sidecars.orderProjections != null
                ? sidecars.orderProjections.getOrDefault(ExpressRepositoryAttribution.orderProjectionKey(raw.waybill, "interface5"), OrderProjection.EMPTY)
                : ExpressRepositoryRoutes.orderProjection(db, raw.waybill, "interface5");
        if (!projected.waybill.isEmpty()
                || me.pipi.deliveries.feature.express.ExpressOrderTextIdentity.fromTracksJson(
                        raw.tracksJson, raw.waybill) != null) return false;
        List<ExpressTimeline.Track> nodes = ExpressTimeline.parse(
                raw.tracksJson, raw.latestTime, raw.latestDetail);
        if (nodes.isEmpty()) return false;
        for (ExpressTimeline.Track node : nodes) {
            if (!JingDongOrderCompletionPolicy.matches(node.detail, raw.waybill)) return false;
        }
        return true;
    }

    /**
     * Ownership plan T3 (user decision 2026-09-25): a row whose waybill another row owns (an order
     * projected onto an owned waybill, the second of two orders, a manual row an order took over) is
     * hidden exactly as the list hides it, so it never notifies. Independent of gift-order hiding.
     */
    static boolean attachedToAnotherOwner(SQLiteDatabase db, ExpressItem row) {
        if (db == null || row == null || row.rowId <= 0L) return false;
        // Raw reads carry no order projection; resolve the waybill the row is listed under.
        String identity = automaticIdentity(db, row.waybill,
                row.stateOwner.isEmpty() ? row.source : row.stateOwner);
        AutomaticOwnershipState ownership = automaticOwnershipState(db, identity);
        return ownership != null && ownership.ownerRowId > 0L
                && ownership.ownerRowId != row.rowId;
    }

    ExpressItem findRawByWaybill(String waybill, String bindingSource) {
        return findRawByWaybill(repo.database(), waybill, bindingSource);
    }

    ExpressItem findRawByWaybill(
            SQLiteDatabase db, String waybill, String bindingSource) {
        String normalized = ExpressSourcePolicy.normalizeWaybill(waybill);
        if (normalized.isEmpty()) return null;
        AutomaticOwnershipState ownership = automaticOwnershipState(db, normalized);
        if (ownership != null && ownership.ownerRowId > 0L) {
            // 按投影运单号（如京东订单投影出的极兔单）查到归属行时，也要带上订单投影：
            // 输入框的承运商后缀、已在列表的判定都靠它，否则京东订单行会退成「京东购物」，
            // 跟列表行显示的承运商对不上（2026-09-05 Fold7 实测）。
            ExpressItem owner = findManualOwner(db, ownership.ownerRowId);
            if (owner != null) return owner;
        }
        String selectedSource = ExpressRepository.clean(bindingSource).toLowerCase(Locale.ROOT);
        try (Cursor cursor = db.query(
                ExpressDatabase.EXPRESS_TABLE, null,
                "(normalizedMailNo=? OR mailNo=?) AND isDeleted=0 AND canShow=1",
                new String[]{normalized, ExpressRepository.clean(waybill)},
                null, null, "_id ASC")) {
            ExpressItem best = null;
            while (cursor.moveToNext()) {
                ExpressItem candidate = repo.readRaw(cursor);
                if (!selectedSource.isEmpty()
                        && !ExpressSourcePolicy.belongsToBindingSource(
                        candidate, selectedSource)) continue;
                if (best == null || ExpressRepositoryList.winsCanonical(candidate, best)) best = candidate;
            }
            return best;
        }
    }

    /**
     * Commits every provider package from one owner refresh through one durable boundary. A stale
     * owner snapshot is update-only: if the row was deleted or replaced while the network request
     * was in flight, no package from that request is written.
     */
    ManualQueryOwnerClaim captureManualQueryOwner(
            ExpressItem expectedOwner) {
        if (expectedOwner == null) return null;
        SQLiteDatabase db = repo.database();
        ExpressItem current = findManualOwner(db, expectedOwner.rowId);
        if (!ExpressRepository.sameOwnerIdentity(current, expectedOwner)) return null;
        OwnerAttribution attribution = currentOwnerAttribution(db, current);
        return attribution == null ? null : new ManualQueryOwnerClaim(current, attribution);
    }

    boolean ownsManualQuery(
            ExpressItem expectedOwner, ManualQueryOwnerClaim claim) {
        if (expectedOwner == null) return false;
        SQLiteDatabase db = repo.database();
        ExpressItem current = findManualOwner(db, expectedOwner.rowId);
        return ExpressRepository.sameOwnerIdentity(current, expectedOwner)
                && manualQueryOwnerClaimMatches(db, current, claim);
    }

    static boolean pendingManualClaimMatches(
            SQLiteDatabase db, PendingExpressQuery expected) {
        String normalized = ExpressSourcePolicy.normalizeWaybill(expected.waybill);
        if (normalized.isEmpty()) return false;
        try (Cursor cursor = db.query(
                ExpressDatabase.KUAIDI100_PENDING_TABLE,
                new String[]{"created_at", "last_attempt_at"},
                "normalized_waybill=? AND LOWER(binding_source)=?",
                new String[]{normalized, ExpressRepository.normalizeBindingSource(expected.bindingSource)},
                null, null, null, "1")) {
            return cursor.moveToFirst()
                    && cursor.getLong(0) == expected.createdAt
                    && cursor.getLong(1) == expected.lastAttemptAt;
        }
    }

    static boolean manualQueryOwnerClaimMatches(
            SQLiteDatabase db, ExpressItem current, ManualQueryOwnerClaim claim) {
        if (claim == null || !ExpressRepository.sameOwnerIdentity(current, claim.owner)) return false;
        OwnerAttribution attribution = currentOwnerAttribution(db, current);
        return claim.attribution.equals(attribution);
    }

    static OwnerAttribution currentOwnerAttribution(
            SQLiteDatabase db, ExpressItem owner) {
        return currentOwnerAttribution(db, owner, null);
    }

    static OwnerAttribution currentOwnerAttribution(
            SQLiteDatabase db, ExpressItem owner, VisibleProjectionSidecars sidecars) {
        if (db == null || owner == null || owner.rowId <= 0L) return null;
        String normalized = ExpressSourcePolicy.normalizeWaybill(owner.displayWaybill());
        String rawOwner = owner.stateOwner.isEmpty() ? owner.source : owner.stateOwner;
        String ownerSource = ExpressSourcePolicy.source(rawOwner);
        String bindingSource = ExpressSourcePolicy.bindingSourceForOwner(ownerSource);
        if (normalized.isEmpty() || ownerSource.isEmpty() || bindingSource.isEmpty()) return null;
        String generation = "";
        if (!owner.manuallyAdded && ExpressRepository.isAutomaticAccountOwner(ownerSource)) {
            String automaticIdentity = sidecars != null && sidecars.fullTablePreloaded
                    ? sidecars.automaticIdentity(owner.waybill, ownerSource)
                    : automaticIdentity(db, owner.waybill, ownerSource);
            AutomaticOwnershipState state = sidecars != null && sidecars.fullTablePreloaded
                    ? sidecars.ownershipByWaybill.get(automaticIdentity)
                    : automaticOwnershipState(db, automaticIdentity);
            String ownershipProvider =
                    AutomaticOwnershipPolicy.providerForPackageOwner(ownerSource);
            String currentGeneration = state == null ? ""
                    : (sidecars != null && sidecars.fullTablePreloaded
                            ? sidecars.bindingGeneration(db, state.ownerPhone, bindingSource)
                            : ExpressRepository.bindingGeneration(db, state.ownerPhone, bindingSource));
            if (state == null || state.ownerRowId != owner.rowId
                    || !ownershipProvider.equals(state.ownerProvider)
                    || state.ownerBindingGeneration.isEmpty()
                    || !state.ownerBindingGeneration.equals(currentGeneration)) return null;
            generation = state.ownerBindingGeneration;
        }
        return new OwnerAttribution(
                owner.rowId, normalized, ownerSource, owner.sourceProvider,
                bindingSource, generation);
    }

    /**
     * 用户 2026-10-01/02（四端）：这个运单号是不是被承运商复用了。{@code 1}：这条记录是号码上的新件，旧记录（这一行
     * 显示的那条）已签收或已取消，且新件的锚点（最早一条有时间的节点；没有节点用自己的状态时间、再用最新时间）不早于
     * 旧记录终态时间 24 小时，新件这一轮可以建立归属；{@code -1}：这条记录是旧件，号码已被至少晚 24 小时的新件拿走；
     * {@code 0}：都不是。京东业务来源两边都排除：京东订单记录、京东来源的行、有京东订单投影到这个号上的。
     */
    int waybillReuse(SQLiteDatabase db, String normalized, ExpressQueryResult result,
            String packageOwner, long now) {
        if (ExpressSourcePolicy.isAccountOrderOwner(packageOwner)
                || AutomaticOwnershipPolicy.isJingDongSource(result.sourceProvider)) return 0;
        try (Cursor projected = db.query(ExpressDatabase.ORDER_PROJECTION_TABLE, new String[]{"normalized_source_id"},
                "normalized_display_waybill=?", new String[]{normalized}, null, null, null, "1")) {
            if (projected.moveToFirst()) return 0;
        }
        ExpressItem stored = findAnyRawByIdentity(db, normalized);
        if (stored == null || isOrderRow(stored)
                || AutomaticOwnershipPolicy.isJingDongSource(stored.sourceProvider)) return 0;
        ExpressItem presented = repo.projectTimelineAuthorities(findManualOwner(db, stored.rowId));
        if (presented == null) return 0;
        if (AutomaticOwnershipPolicy.isQualified(packageOwner, result)
                && WaybillReusePolicy.reuses(WaybillReusePolicy.terminalAt(presented, now),
                        WaybillReusePolicy.anchorAt(result, now))) return 1;
        return WaybillReusePolicy.reuses(WaybillReusePolicy.terminalAt(result, now),
                WaybillReusePolicy.anchorAt(presented, now)) ? -1 : 0;
    }

    /** The account interface (v5 / v6) or {@code manual} of the row a reused number's new parcel replaced. */
    static String reuseLogProvider(ExpressItem row) {
        if (row == null) return "";
        if (row.manuallyAdded) return "manual";
        String owner = row.stateOwner.isEmpty() ? row.source : row.stateOwner;
        String source = ExpressSourcePolicy.bindingSourceForOwner(owner);
        return "interface6".equals(source) ? "v6" : "interface5".equals(source) ? "v5" : "";
    }

    /** Retention of a reused number removes its former rows and caches, without a user-deletion fence. */
    static ArrayList<Long> retireReusedWaybill(SQLiteDatabase db, String normalized) {
        ArrayList<Long> removed = new ArrayList<>();
        ExpressRepositoryRetention.collectRowIds(db, normalized, removed);
        ExpressRepositoryRetention.deleteWaybillRows(db, normalized, removed.isEmpty() ? 0L : removed.get(0));
        return removed;
    }

    /** A replacement must not inherit the old rows' detail selections or the number's recognition. */
    void forgetReusedWaybill(String normalized, List<Long> removedRows) {
        synchronized (ExpressRepository.class) {
            ExpressRepository.loadDetailSelections(repo.context);
            Map<String, String> selections = detailSelections;
            SharedPreferences.Editor editor = repo.context.getSharedPreferences(DETAIL_SELECTION_PREFS, 0).edit();
            for (long removedRow : removedRows) {
                String prefix = removedRow + "\u0000";
                for (String key : new ArrayList<>(selections == null
                        ? java.util.Collections.<String>emptySet() : selections.keySet())) {
                    if (!key.startsWith(prefix)) continue;
                    selections.remove(key);
                    editor.remove(key);
                }
            }
            editor.apply();
        }
        me.pipi.deliveries.network.ExpressApi.forgetCarrierRecognition(repo.context, normalized);
        me.pipi.deliveries.feature.express.ExpressCainiaoTimelineParser.forgetBrandCode(repo.context, normalized);
    }

    /**
     * 用户定 2026-09-25（方案 B）：订单投影后并进已有运单行的那一轮——账号订单的观测按投影出的承运商运单号
     * （{@link #automaticIdentity}）找到的归属行，本身就是那个运单号的行，不是订单自己的行。这一笔会把订单的数据
     * 写进那一行（之后这一行的号成了订单号，就不再是这一轮）；通知只看展示状态变没变。
     *
     * <p>同日晚用户采纳投影订单的归属方案：订单只写它自己的行，这一轮在正常流程里不再出现；按归属-3 保留作兜底。</p>
     */
    static boolean orderLandsOnWaybillRow(String packageOwner, ExpressQueryResult result,
            String normalized, ExpressItem target) {
        return target != null && ExpressSourcePolicy.isAccountOrderOwner(packageOwner)
                && !ExpressSourcePolicy.normalizeWaybill(result.waybill).equals(normalized)
                && ExpressSourcePolicy.normalizeWaybill(target.waybill).equals(normalized);
    }

    static void putAutomaticOwnership(
            SQLiteDatabase db, String normalized, String provider,
            String phone, String bindingGeneration, long rowId,
            long claimedAt, long lastObservedAt, int missCount,
            String releaseReason, long cooldownUntil, boolean displayFrozen,
            String ownerRecordKey) {
        ContentValues values = new ContentValues();
        values.put("normalized_waybill", normalized);
        values.put("owner_provider", ExpressRepository.clean(provider).isEmpty()
                ? "" : ExpressSourcePolicy.source(provider));
        values.put("owner_phone", ExpressRepository.clean(phone));
        values.put("owner_binding_generation", ExpressRepository.clean(bindingGeneration));
        values.put("owner_row_id", rowId);
        values.put("claimed_at", claimedAt);
        values.put("last_observed_at", lastObservedAt);
        values.put("miss_count", Math.max(0, missCount));
        values.put("release_reason", ExpressRepository.clean(releaseReason));
        values.put("cooldown_until", cooldownUntil);
        values.put("display_frozen", displayFrozen ? 1 : 0);
        values.put("owner_record_key", ExpressSourcePolicy.normalizeWaybill(ownerRecordKey));
        if (db.insertWithOnConflict(
                ExpressDatabase.AUTOMATIC_OWNERSHIP_TABLE, null, values,
                SQLiteDatabase.CONFLICT_REPLACE) < 0L) {
            throw new IllegalStateException("Automatic ownership persistence failed");
        }
    }

    /**
     * The owning record's number. Legacy rows without one fall back to the owner row's own number;
     * empty means unknown (no owner row), which keeps the pre-v26 behaviour for that waybill.
     */
    static String ownerRecordKey(
            SQLiteDatabase db, AutomaticOwnershipState ownership, VisibleProjectionSidecars sidecars) {
        if (ownership == null) return "";
        if (!ownership.ownerRecordKey.isEmpty()) return ownership.ownerRecordKey;
        if (ownership.ownerRowId <= 0L) return "";
        ExpressItem preloaded = sidecars != null ? sidecars.rawsByRowId.get(ownership.ownerRowId) : null;
        if (preloaded != null) {
            return ExpressSourcePolicy.normalizeWaybill(preloaded.waybill);
        }
        return ownerRecordKey(db, ownership);
    }

    static String ownerRecordKey(SQLiteDatabase db, AutomaticOwnershipState ownership) {
        if (ownership == null) return "";
        if (!ownership.ownerRecordKey.isEmpty()) return ownership.ownerRecordKey;
        if (ownership.ownerRowId <= 0L) return "";
        try (Cursor cursor = db.query(ExpressDatabase.EXPRESS_TABLE, new String[]{"mailNo"},
                "_id=?", new String[]{Long.toString(ownership.ownerRowId)}, null, null, null, "1")) {
            return cursor.moveToFirst()
                    ? ExpressSourcePolicy.normalizeWaybill(cursor.getString(0)) : "";
        }
    }

    /**
     * Ownership plan T1 (user decision 2026-09-25): the one row an upstream record writes. An account
     * order's row carries its order number; a waybill record's row carries that waybill, with a
     * same-number manual row first (§5.2 takeover, unchanged). Never a row of another record.
     */
    ExpressItem findRecordRow(
            SQLiteDatabase db, String recordKey, String packageOwner) {
        String key = ExpressSourcePolicy.normalizeWaybill(recordKey);
        if (key.isEmpty()) return null;
        boolean order = ExpressSourcePolicy.isAccountOrderOwner(packageOwner);
        String bindingSource = ExpressSourcePolicy.bindingSourceForOwner(packageOwner);
        ExpressItem best = null;
        try (Cursor cursor = db.query(
                ExpressDatabase.EXPRESS_TABLE, null,
                "normalizedMailNo=? AND canShow=1 AND isDeleted=0",
                new String[]{key}, null, null, "_id ASC")) {
            while (cursor.moveToNext()) {
                ExpressItem candidate = repo.readRaw(cursor, OrderProjection.EMPTY);
                if (order != isOrderRow(candidate)) continue;
                if (order) {
                    String owner = candidate.stateOwner.isEmpty()
                            ? candidate.source : candidate.stateOwner;
                    if (!bindingSource.equals(
                            ExpressSourcePolicy.bindingSourceForOwner(owner))) continue;
                } else if (candidate.manuallyAdded) {
                    return candidate;
                }
                if (best == null || ExpressRepositoryList.winsCanonical(candidate, best)) best = candidate;
            }
        }
        return best;
    }

    /** An automatic account-order row; manual rows are waybill rows whatever owner they show. */
    static boolean isOrderRow(ExpressItem row) {
        if (row == null || row.manuallyAdded) return false;
        return ExpressSourcePolicy.isAccountOrderOwner(
                row.stateOwner.isEmpty() ? row.source : row.stateOwner);
    }

    /** Whether this row belongs to the record with this number and kind. */
    static boolean rowOfRecord(ExpressItem row, String recordKey, String packageOwner) {
        return row != null && !ExpressSourcePolicy.normalizeWaybill(recordKey).isEmpty()
                && ExpressSourcePolicy.normalizeWaybill(row.waybill).equals(
                        ExpressSourcePolicy.normalizeWaybill(recordKey))
                && isOrderRow(row) == ExpressSourcePolicy.isAccountOrderOwner(packageOwner);
    }

    /** Identity-level existence, used only by the first-import retention gate. */
    ExpressItem findAnyRawByIdentity(SQLiteDatabase db, String normalized) {
        AutomaticOwnershipState ownership = automaticOwnershipState(db, normalized);
        if (ownership != null && ownership.ownerRowId > 0L) {
            ExpressItem owner = repo.findRaw(db, ownership.ownerRowId);
            if (owner != null) return owner;
        }
        ExpressItem best = null;
        try (Cursor cursor = db.query(
                ExpressDatabase.EXPRESS_TABLE, null,
                "normalizedMailNo=? AND canShow=1 AND isDeleted=0",
                new String[]{normalized}, null, null, "_id ASC")) {
            while (cursor.moveToNext()) {
                ExpressItem candidate = repo.readRaw(cursor, OrderProjection.EMPTY);
                if (candidate.manuallyAdded) return candidate;
                if (best == null || ExpressRepositoryList.winsCanonical(candidate, best)) best = candidate;
            }
        }
        if (best != null) return best;
        try (Cursor cursor = db.query(
                ExpressDatabase.ORDER_PROJECTION_TABLE,
                new String[]{"normalized_source_id", "binding_source"},
                "normalized_display_waybill=?", new String[]{normalized},
                null, null, "updated_at DESC", "1")) {
            if (!cursor.moveToFirst()) return null;
            String source = ExpressRepository.text(cursor, "normalized_source_id");
            try (Cursor owner = db.query(
                    ExpressDatabase.EXPRESS_TABLE, null,
                    "normalizedMailNo=? AND canShow=1 AND isDeleted=0",
                    new String[]{source}, null, null, "_id DESC", "1")) {
                return owner.moveToFirst()
                        ? repo.readRaw(owner, OrderProjection.EMPTY) : null;
            }
        }
    }

    static String automaticIdentity(
            SQLiteDatabase db, String waybill, String packageOwner) {
        String sourceIdentity = ExpressSourcePolicy.normalizeWaybill(waybill);
        if (sourceIdentity.isEmpty()) return "";
        if (!ExpressSourcePolicy.isAccountOrderOwner(packageOwner)) return sourceIdentity;
        OrderProjection projection = ExpressRepositoryRoutes.orderProjection(
                db, waybill, ExpressSourcePolicy.bindingSourceForOwner(packageOwner));
        String projected = ExpressSourcePolicy.normalizeWaybill(projection.waybill);
        return projected.isEmpty() ? sourceIdentity : projected;
    }

    static AutomaticOwnershipState automaticOwnershipState(
            SQLiteDatabase db, String normalizedWaybill) {
        if (db == null || ExpressRepository.clean(normalizedWaybill).isEmpty()) return null;
        try (Cursor cursor = db.query(
                ExpressDatabase.AUTOMATIC_OWNERSHIP_TABLE, null,
                "normalized_waybill=?", new String[]{normalizedWaybill},
                null, null, null, "1")) {
            return cursor.moveToFirst() ? automaticOwnershipState(cursor) : null;
        }
    }

    boolean isAutomaticDisplayFrozen(long ownerRowId) {
        return isAutomaticDisplayFrozen(repo.database(), ownerRowId);
    }

    static boolean isAutomaticDisplayFrozen(
            SQLiteDatabase db, long ownerRowId) {
        if (db == null || ownerRowId <= 0L) return false;
        try (Cursor cursor = db.query(
                ExpressDatabase.AUTOMATIC_OWNERSHIP_TABLE,
                new String[]{"display_frozen"}, "owner_row_id=?",
                new String[]{Long.toString(ownerRowId)},
                null, null, null, "1")) {
            return cursor.moveToFirst() && cursor.getInt(0) != 0;
        }
    }

    private static Map<String, AutomaticOwnershipState> automaticOwnershipStates(
            SQLiteDatabase db) {
        Map<String, AutomaticOwnershipState> states = new HashMap<>();
        try (Cursor cursor = db.query(
                ExpressDatabase.AUTOMATIC_OWNERSHIP_TABLE, null,
                null, null, null, null, null)) {
            while (cursor.moveToNext()) {
                AutomaticOwnershipState state = automaticOwnershipState(cursor);
                states.put(state.normalizedWaybill, state);
            }
        }
        return states;
    }

    static AutomaticOwnershipState automaticOwnershipState(Cursor cursor) {
        return new AutomaticOwnershipState(
                ExpressRepository.text(cursor, "normalized_waybill"), ExpressRepository.text(cursor, "owner_provider"),
                ExpressRepository.text(cursor, "owner_phone"),
                ExpressRepository.text(cursor, "owner_binding_generation"),
                ExpressRepository.number(cursor, "owner_row_id"), ExpressRepository.number(cursor, "claimed_at"),
                ExpressRepository.number(cursor, "last_observed_at"), (int) ExpressRepository.number(cursor, "miss_count"),
                ExpressRepository.text(cursor, "release_reason"), ExpressRepository.number(cursor, "cooldown_until"),
                ExpressRepository.number(cursor, "display_frozen") != 0L, ExpressRepository.text(cursor, "owner_record_key"));
    }

    static CarrierNormalization carrierNormalization(Cursor cursor) {
        int builtInIndex = cursor.getColumnIndex("carrierIsBuiltIn");
        Boolean builtIn = null;
        if (builtInIndex >= 0 && !cursor.isNull(builtInIndex)) {
            int value = cursor.getInt(builtInIndex);
            if (value >= 0) builtIn = value != 0;
        }
        return new CarrierNormalization(
                ExpressRepository.text(cursor, "carrierStandardCode"),
                ExpressRepository.text(cursor, "carrierDisplayName"),
                ExpressRepository.text(cursor, "carrierKuaidi100Code"),
                builtIn,
                ExpressRepository.text(cursor, "carrierTableVersion"));
    }
}

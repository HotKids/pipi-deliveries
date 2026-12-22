package me.pipi.deliveries.data;

import android.content.ContentValues;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import me.pipi.deliveries.data.ExpressRepository.AutomaticOwnershipState;
import me.pipi.deliveries.data.ExpressRepository.ManualQueryWrite;
import me.pipi.deliveries.data.ExpressRepository.OrderProjection;
import me.pipi.deliveries.data.ExpressRepository.OwnerAttribution;
import me.pipi.deliveries.model.ExpressItem;
import me.pipi.deliveries.model.ExpressQueryResult;
import me.pipi.deliveries.model.StatusSemantic;

final class ExpressRepositoryTimeline {
    private final ExpressRepository repo;

    ExpressRepositoryTimeline(ExpressRepository repo) {
        this.repo = repo;
    }

    /** K100 sidecar; kept separate so provider timelines are never mixed. */
    ExpressQueryResult kuaidi100Timeline(String waybill) {
        return timeline(ExpressDatabase.KUAIDI100_TIMELINE_TABLE, waybill, TimelineSlot.K100_H5);
    }

    /** v4 public sidecar; one complete provider timeline is retained independently. */
    ExpressQueryResult v4Timeline(String waybill) {
        return timeline(ExpressDatabase.V4_TIMELINE_TABLE, waybill, TimelineSlot.V4_QUERY);
    }

    static ExpressQueryResult preferredLocalTimeline(
            ExpressQueryResult publicTimeline, ExpressQueryResult kuaidi100Timeline) {
        return Kuaidi100TimelinePolicy.hasRealTracking(publicTimeline)
                ? publicTimeline : kuaidi100Timeline;
    }

    /** Each account interface keeps a complete, independent timeline for the same waybill. */
    ExpressQueryResult accountTimeline(
            String waybill, String bindingSource) {
        String source = ExpressRepository.normalizeBindingSource(bindingSource);
        String table = "interface5".equals(source)
                ? ExpressDatabase.ACCOUNT_V5_TIMELINE_TABLE
                : ExpressDatabase.ACCOUNT_V6_TIMELINE_TABLE;
        ExpressQueryResult result = timeline(table, waybill, TimelineSlot.forBindingSource(source));
        return "interface5".equals(source) ? repo.cleanJdQuery(result) : result;
    }

    ExpressQueryResult accountTimeline(
            ExpressItem owner, String waybill, String bindingSource) {
        return "interface5".equals(ExpressRepository.normalizeBindingSource(bindingSource))
                ? ExpressRepositoryAttribution.ownedAccountQuery(repo.database(), owner, waybill) : repo.accountTimeline(waybill, bindingSource);
    }

    /**
     * 接口 5 账号件缓存里的详情是否已完整：终态、有时间节点、有揽收。完整就不再按时间重拉
     * （用户定 2026-09-05，三端同一道门）——原来每 6 小时把全部已签收件再拉一遍按件详情，
     * 首页一刷新就重写这些行（Fold7 实测 13:57 一次 26 票）。
     */
    boolean accountDetailComplete(ExpressItem item) {
        if (item == null || item.semantic == null || !item.semantic.terminal()) return false;
        // 菜鸟/顺丰这类行的按件详情直接写在行上（packageDyn），没有账号时间线 sidecar；
        // Fold7 15:30 实测六票已签收的菜鸟件仍被重拉，就是只看了 sidecar。
        ExpressQueryResult own = new ExpressQueryResult(
                item.waybill, item.courierCode, item.companyName, item.semantic,
                item.latestTime, item.latestDetail, item.tracksJson);
        if (Kuaidi100TimelinePolicy.hasTimedTracking(own)
                && Kuaidi100TimelinePolicy.hasPickupEvidence(own)) return true;
        ExpressQueryResult chosen = ExpressRepositoryAttribution.ownedAccountQuery(repo.database(), item, item.displayWaybill());
        if (!Kuaidi100TimelinePolicy.hasTimedTracking(chosen)) {
            chosen = ExpressRepositoryAttribution.ownedAccountQuery(repo.database(), item, item.waybill);
        }
        return Kuaidi100TimelinePolicy.hasTimedTracking(chosen)
                && Kuaidi100TimelinePolicy.hasPickupEvidence(chosen);
    }

    boolean hasAccountTimeline(ExpressItem owner, String waybill, String bindingSource) {
        return Kuaidi100TimelinePolicy.hasRealTracking(repo.accountTimeline(owner, waybill, bindingSource));
    }

    ExpressQueryResult timeline(String table, String waybill, String provider) {
        return timeline(repo.database(), table, waybill, provider);
    }

    static ExpressQueryResult timeline(
            SQLiteDatabase db, String table, String waybill, String provider) {
        String normalized = ExpressSourcePolicy.normalizeWaybill(waybill);
        if (normalized.isEmpty()) return null;
        try (Cursor cursor = db.query(
                table, null,
                "normalized_waybill=?", new String[]{normalized},
                null, null, null, "1")) {
            if (!cursor.moveToFirst()) return null;
            return timeline(cursor, provider);
        }
    }

    static ExpressQueryResult timeline(Cursor cursor, String provider) {
        StatusSemantic semantic = StatusSemantic.fromStored(
                ExpressRepository.text(cursor, "status_code"), "");
        return new ExpressQueryResult(
                ExpressRepository.text(cursor, "waybill"),
                ExpressRepository.text(cursor, "courier_code"),
                ExpressRepository.text(cursor, "company_name"),
                semantic,
                ExpressRepository.number(cursor, "status_event_time"),
                ExpressRepository.text(cursor, "latest_time"),
                ExpressRepository.text(cursor, "latest_detail"),
                ExpressRepository.text(cursor, "tracks_json"), "", "", provider, "", "", "")
                .withManualStatusEvidence(ExpressRepository.text(cursor, "status_description"),
                        ExpressRepository.number(cursor, "structured_status") != 0L);
    }

    ExpressQueryResult saveKuaidi100Timeline(ExpressQueryResult result) {
        if (result == null) return null;
        // query 包只进 sidecar；已投影订单的列表行（feed）不因此变化，也没有通知可发
        //（用户定 2026-09-05 晚：feed 增量与 query 独立）。
        synchronized (repo) {
            return saveTimeline(ExpressDatabase.KUAIDI100_TIMELINE_TABLE, result);
        }
    }

    ExpressQueryResult saveV4Timeline(ExpressQueryResult result) {
        return saveTimeline(ExpressDatabase.V4_TIMELINE_TABLE, result);
    }

    ExpressQueryResult saveAccountTimeline(
            ExpressQueryResult result, String bindingSource) {
        if (result == null) return null;
        String source = ExpressRepository.normalizeBindingSource(bindingSource);
        String table = "interface5".equals(source)
                ? ExpressDatabase.ACCOUNT_V5_TIMELINE_TABLE
                : ExpressDatabase.ACCOUNT_V6_TIMELINE_TABLE;
        // Unscoped query writes preserve source history only. Home takeover requires the
        // owner and binding checks in saveInterface5Query.
        synchronized (repo) {
            if ("interface5".equals(source)) result = repo.cleanJdQuery(result);
            return saveTimeline(table, result);
        }
    }

    /** Persists a projected order lookup only in the sidecar owned by its actual query source. */
    ExpressQueryResult saveProjectedOrderTimeline(
            ExpressQueryResult result, String bindingSource) {
        if (!Kuaidi100TimelinePolicy.hasTimedTracking(result)) return null;
        String selectedSource = ExpressRepository.normalizeBindingSource(bindingSource);
        String provider = TimelineSlot.normalize(result.timelineProvider);
        if (TimelineSlot.forBindingSource(selectedSource).equals(provider)) {
            return saveAccountTimeline(result, selectedSource);
        }
        if (TimelineSlot.K100_H5.equals(provider)) {
            return saveKuaidi100Timeline(result);
        }
        if (TimelineSlot.V4_QUERY.equals(provider)) {
            return repo.saveV4Timeline(result);
        }
        return null;
    }

    /** 表就是槽：每张时间线表只装一个接口的包（用户定 2026-09-05）。 */
    private static String slotForTable(String table) {
        if (ExpressDatabase.V4_TIMELINE_TABLE.equals(table)) return TimelineSlot.V4_QUERY;
        if (ExpressDatabase.KUAIDI100_TIMELINE_TABLE.equals(table)) return TimelineSlot.K100_H5;
        if (ExpressDatabase.ACCOUNT_V6_TIMELINE_TABLE.equals(table)) return TimelineSlot.V6_LIST;
        return TimelineSlot.V5_QUERY;
    }

    private ExpressQueryResult saveTimeline(String table, ExpressQueryResult result) {
        return saveTimeline(table, result, null);
    }

    ExpressQueryResult saveTimeline(String table, ExpressQueryResult result, OwnerAttribution owner) {
        if (result == null) return null;
        String normalized = ExpressSourcePolicy.normalizeWaybill(result.waybill);
        if (normalized.isEmpty()) return result;
        SQLiteDatabase db = repo.database();
        db.beginTransaction();
        try {
            ExpressQueryResult cached = timeline(table, result.waybill, slotForTable(table));
            boolean accountQuery = ExpressDatabase.ACCOUNT_V5_TIMELINE_TABLE.equals(table);
            ExpressQueryResult merged = accountQuery
                    ? Kuaidi100TimelinePolicy.mergeManualProvider(cached, result)
                    : Kuaidi100TimelinePolicy.merge(cached, result);
            if (ExpressDatabase.ACCOUNT_V5_TIMELINE_TABLE.equals(table)) {
                merged = repo.cleanJdQuery(merged);
            }
            ContentValues values = new ContentValues();
            values.put("normalized_waybill", normalized);
            values.put("waybill", merged.waybill);
            values.put("courier_code", merged.courierCode);
            values.put("company_name", merged.companyName);
            values.put("status_code", merged.semantic.storageCode);
            if (accountQuery) {
                values.put("status_event_time", merged.statusEventTime);
                values.put("structured_status", merged.structuredStatusEvidence ? 1 : 0);
                values.put("status_description", merged.statusDescription);
                values.put("owner_attribution", owner == null ? "" : owner.queryKey());
                // Retain the global history, but merge current-owner evidence only within its attribution.
                boolean sameOwner = owner != null && owner.equals(ExpressRepositoryAttribution.accountQueryOwner(db, result.waybill));
                ExpressQueryResult previousPresentation = sameOwner
                        ? ExpressRepositoryAttribution.accountQueryPresentation(db, result.waybill) : null;
                ExpressQueryResult currentPacket = Kuaidi100TimelinePolicy.mergeManualProvider(
                        sameOwner ? ExpressRepositoryAttribution.accountQueryPacket(db, result.waybill) : null, result);
                values.put("owner_presentation", owner == null ? ""
                        : ExpressRepositoryAttribution.queryPresentationKey(previousPresentation, repo.cleanJdQuery(currentPacket)));
            }
            values.put("latest_time", merged.latestTime);
            values.put("latest_detail", merged.latestDetail);
            values.put("tracks_json", merged.tracksJson);
            values.put("updated_at", System.currentTimeMillis());
            long inserted = db.insertWithOnConflict(
                    table, null, values, SQLiteDatabase.CONFLICT_REPLACE);
            if (inserted < 0L) {
                throw new IllegalStateException("Timeline persistence failed");
            }
            // 冻结只由 feed 自己的已签收触发（saveAutomaticObservation 的 nowFrozen）；query 包
            // 落库不碰行的显示状态（用户定 2026-09-05 晚：feed 增量与 query 独立）。
            db.setTransactionSuccessful();
            return merged;
        } finally {
            db.endTransaction();
        }
    }

    ArrayList<ExpressItem> projectedOrderOwnersForTimeline(String waybill) {
        String normalized = ExpressSourcePolicy.normalizeWaybill(waybill);
        ArrayList<ExpressItem> owners = new ArrayList<>();
        if (normalized.isEmpty()) return owners;
        Set<Long> seen = new HashSet<>();
        String select = "SELECT e.*,p.display_waybill AS projection_display_waybill,"
                + "p.carrier_name AS projection_carrier_name,"
                + "p.tracks_json AS projection_tracks_json,"
                + "p.binding_source AS projection_binding_source FROM "
                + ExpressDatabase.ORDER_PROJECTION_TABLE + " p JOIN "
                + ExpressDatabase.EXPRESS_TABLE + " e ON ";
        String where = " WHERE p.normalized_display_waybill=? "
                + "AND e.canShow=1 AND e.isDeleted=0";
        try (Cursor cursor = repo.database().rawQuery(
                select + "e.normalizedMailNo=p.normalized_source_id" + where,
                new String[]{normalized})) {
            collectProjectedOrderOwners(cursor, owners, seen);
        }
        // Canonical normalization is backfilled asynchronously after an upgrade. Preserve the
        // indexed normalized join above, then cover only not-yet-backfilled rows through the raw
        // identity index so a timeline save still publishes its projected owner immediately.
        try (Cursor cursor = repo.database().rawQuery(
                select + "e.mailNo=p.source_id" + where
                        + " AND COALESCE(e.normalizedMailNo,'')=''",
                new String[]{normalized})) {
            collectProjectedOrderOwners(cursor, owners, seen);
        }
        return owners;
    }

    /**
     * Ownership decision 2 (user, 2026-09-25; parity whitelist): the own feeds of the hidden
     * projected orders attached to the waybill this row owns. The detail page appends only their
     * order stage older than what it shows; nothing is persisted and no other surface reads it.
     */
    List<String> attachedOrderFeeds(ExpressItem owner) {
        ArrayList<String> feeds = new ArrayList<>();
        if (owner == null || owner.rowId <= 0L) return feeds;
        String key = ExpressSourcePolicy.normalizeWaybill(owner.displayWaybill());
        AutomaticOwnershipState ownership = ExpressRepositoryOwnership.automaticOwnershipState(repo.database(), key);
        if (ownership == null || ownership.ownerRowId != owner.rowId) return feeds;
        for (ExpressItem order : projectedOrderOwnersForTimeline(key)) {
            if (order.rowId != owner.rowId) feeds.add(order.tracksJson);
        }
        return feeds;
    }

    private void collectProjectedOrderOwners(
            Cursor cursor, ArrayList<ExpressItem> owners, Set<Long> seen) {
        while (cursor.moveToNext()) {
            OrderProjection projection = new OrderProjection(
                    ExpressRepository.text(cursor, "projection_display_waybill"),
                    ExpressRepository.text(cursor, "projection_carrier_name"),
                    ExpressRepository.text(cursor, "projection_tracks_json"));
            ExpressItem owner = repo.readRaw(cursor, projection);
            String ownerSource = owner.stateOwner.isEmpty()
                    ? owner.source : owner.stateOwner;
            if (owner.isAccountOrder() && ExpressRepository.normalizeBindingSource(
                    ExpressRepository.text(cursor, "projection_binding_source")).equals(
                    ExpressSourcePolicy.bindingSourceForOwner(ownerSource))
                    && seen.add(owner.rowId)) {
                owners.add(owner);
            }
        }
    }

    /** Returns the one durable manual-query timeline selected for this exact owner row. */
    ManualTimelineAuthorityPolicy.Candidate manualTimelineAuthority(
            ExpressItem owner) {
        if (owner == null) return null;
        ExpressItem current = repo.findManualOwner(owner.rowId);
        if (!ExpressRepository.sameOwnerIdentity(current, owner)) return null;
        return manualTimelineAuthority(repo.database(), current);
    }

    void saveSharedManualTimeline(SQLiteDatabase db, ManualQueryWrite write) {
        String table;
        if (TimelineSlot.V5_QUERY.equals(write.provider)) {
            table = ExpressDatabase.ACCOUNT_V5_TIMELINE_TABLE;
        } else if (TimelineSlot.V6_LIST.equals(write.provider)) {
            table = ExpressDatabase.ACCOUNT_V6_TIMELINE_TABLE;
        } else if (TimelineSlot.V4_QUERY.equals(write.provider)) {
            table = ExpressDatabase.V4_TIMELINE_TABLE;
        } else if (TimelineSlot.K100_H5.equals(write.provider)) {
            table = ExpressDatabase.KUAIDI100_TIMELINE_TABLE;
        } else {
            // Other adapters remain isolated in the owner/provider sidecar above. Sharing the
            // legacy K100 table would merge packages from different providers.
            return;
        }
        String normalized = ExpressSourcePolicy.normalizeWaybill(write.result.waybill);
        ExpressQueryResult merged = Kuaidi100TimelinePolicy.merge(
                timeline(db, table, write.result.waybill, write.provider), write.result);
        ContentValues values = new ContentValues();
        values.put("normalized_waybill", normalized);
        values.put("waybill", merged.waybill);
        values.put("courier_code", merged.courierCode);
        values.put("company_name", merged.companyName);
        values.put("status_code", merged.semantic.storageCode);
        values.put("latest_time", merged.latestTime);
        values.put("latest_detail", merged.latestDetail);
        values.put("tracks_json", merged.tracksJson);
        values.put("updated_at", System.currentTimeMillis());
        if (db.insertWithOnConflict(
                table, null, values, SQLiteDatabase.CONFLICT_REPLACE) < 0L) {
            throw new IllegalStateException("Timeline persistence failed");
        }
    }

    /**
     * Persists one successful result from the shared manual-query chain without mutating the
     * account-owned row. The row id is the local owner boundary and intentionally ignores phone
     * changes made by a later account refresh.
     */
    ExpressItem saveOwnerManualTimeline(
            ExpressItem expectedOwner, ExpressQueryResult result,
            String phone, String bindingSource) {
        return saveOwnerManualTimeline(
                expectedOwner, result, phone, bindingSource, System.currentTimeMillis());
    }

    ExpressItem saveOwnerManualTimeline(
            ExpressItem expectedOwner, ExpressQueryResult result,
            String phone, String bindingSource, long successfulAt) {
        return saveOwnerManualTimeline(
                expectedOwner, result, phone, bindingSource, successfulAt,
                result != null && ManualTimelineAuthorityPolicy.completeByContract(
                        result.timelineProvider));
    }

    ExpressItem saveOwnerManualTimeline(
            ExpressItem expectedOwner, ExpressQueryResult result,
            String phone, String bindingSource, long successfulAt, boolean complete) {
        if (expectedOwner == null || !Kuaidi100TimelinePolicy.hasTimedTracking(result)) {
            return expectedOwner;
        }
        String provider = TimelineSlot.normalize(result.timelineProvider);
        if (provider.isEmpty()) return expectedOwner;
        String normalized = ExpressSourcePolicy.normalizeWaybill(result.waybill);
        if (normalized.isEmpty()) return expectedOwner;
        ExpressItem previous;
        ExpressItem current;
        synchronized (repo) {
            ExpressItem raw = repo.findManualOwner(expectedOwner.rowId);
            String rawOwner = raw == null ? ""
                    : raw.stateOwner.isEmpty() ? raw.source : raw.stateOwner;
            if (!ExpressRepository.sameOwnerIdentity(raw, expectedOwner)
                    || !(raw.manuallyAdded || ExpressRepository.isAutomaticAccountOwner(rawOwner))
                    || !normalized.equals(
                    ExpressSourcePolicy.normalizeWaybill(raw.displayWaybill()))) {
                return expectedOwner;
            }
            String selectedBindingSource = ExpressRepository.normalizeBindingSource(bindingSource);
            String ownerBindingSource = ExpressSourcePolicy.bindingSourceForOwner(
                    raw.stateOwner.isEmpty() ? raw.source : raw.stateOwner);
            if (!selectedBindingSource.equals(ownerBindingSource) && !raw.manuallyAdded) {
                return expectedOwner;
            }
            previous = repo.projectManualTimeline(raw);
            SQLiteDatabase db = repo.database();
            // 4039 review (2026-12-08), BASE: the stored timelines before this write changes any of them.
            Map<String, ExpressQueryResult> storedBefore = repo.storedTimelinesBefore(db, raw, false);
            db.beginTransaction();
            try {
                ExpressItem locked = repo.findManualOwner(db, raw.rowId);
                if (!ExpressRepository.sameOwnerIdentity(locked, raw)) return expectedOwner;
                if (ExpressRepositoryDetails.droppedAsForeign(locked, result)) return expectedOwner;
                boolean displayFrozen = ExpressRepositoryOwnership.isAutomaticDisplayFrozen(db, locked.rowId);
                String routeUrl = ManualRoutePolicy.meizuKuaidi100Url(provider, result);
                OwnerAttribution routeAttribution = ExpressRepositoryOwnership.currentOwnerAttribution(db, locked);
                if (!routeUrl.isEmpty() && routeAttribution != null) {
                    ExpressRepositoryRoutes.saveManualRoute(db, routeAttribution, new ManualQueryWrite(
                            provider, result, ExpressRepository.preferNonEmpty(phone, locked.phone),
                            Math.max(1L, successfulAt), complete, true, routeUrl));
                }
                if (result.carrierNormalization.present()
                        && !ExpressRepositoryRoutes.keepsLocalCarrier(locked, result.carrierNormalization)) {
                    ContentValues normalization = new ContentValues();
                    ExpressRepositoryMerge.putCarrierNormalization(normalization, result.carrierNormalization);
                    if (db.update(ExpressDatabase.EXPRESS_TABLE, normalization, "_id=?",
                            new String[]{Long.toString(locked.rowId)}) != 1) {
                        return expectedOwner;
                    }
                    locked = repo.findManualOwner(db, locked.rowId);
                }
                if (!displayFrozen) {
                    ManualTimelineAuthorityPolicy.Candidate cached = repo.manualTimelineCandidate(
                            db, locked, provider);
                    long successAt = Math.max(1L, successfulAt);
                    ManualTimelineAuthorityPolicy.Candidate refreshed =
                            new ManualTimelineAuthorityPolicy.Candidate(
                                    provider, result, successAt, complete);
                    ManualTimelineAuthorityPolicy.Candidate merged =
                            ManualTimelineAuthorityPolicy.mergeSameProvider(cached, refreshed, previous);
                    if (merged == null) return expectedOwner;
                    ContentValues values = manualTimelineValues(
                            locked, merged, ExpressRepository.preferNonEmpty(phone, locked.phone),
                            ownerBindingSource);
                    long inserted = db.insertWithOnConflict(
                            ExpressDatabase.OWNER_MANUAL_TIMELINE_TABLE,
                            null, values, SQLiteDatabase.CONFLICT_REPLACE);
                    if (inserted < 0L) {
                        throw new IllegalStateException("Manual timeline persistence failed");
                    }
                }
                current = repo.projectManualTimeline(repo.findManualOwner(expectedOwner.rowId));
                current = repo.stageNotification(db, previous, current, null, storedBefore);
                db.setTransactionSuccessful();
            } finally {
                db.endTransaction();
            }
        }
        repo.publishChange();
        return current;
    }

    static ContentValues manualTimelineValues(
            ExpressItem owner, ManualTimelineAuthorityPolicy.Candidate candidate,
            String phone, String bindingSource) {
        ExpressQueryResult result = candidate.result;
        ContentValues values = new ContentValues();
        values.put("owner_row_id", owner.rowId);
        values.put("normalized_waybill",
                ExpressSourcePolicy.normalizeWaybill(owner.displayWaybill()));
        values.put("binding_source", bindingSource);
        values.put("provider", candidate.provider);
        values.put("waybill", result.waybill);
        values.put("courier_code", result.courierCode);
        values.put("company_name", result.companyName);
        values.put("status_code", result.semantic.storageCode);
        values.put("status_event_time", ExpressRepositoryAttribution.manualStatusEventTime(result));
        values.put("status_description", result.statusDescription);
        values.put("structured_status", result.structuredStatusEvidence ? 1 : 0);
        values.put("latest_time", result.latestTime);
        values.put("latest_detail", result.latestDetail);
        values.put("tracks_json", result.tracksJson);
        values.put("detail_url", result.detailUrl);
        values.put("phone", ExpressRepository.clean(phone));
        values.put("success_at", candidate.successAt);
        values.put("complete", candidate.complete ? 1 : 0);
        return values;
    }

    ManualTimelineAuthorityPolicy.Candidate manualTimelineAuthority(
            SQLiteDatabase db, ExpressItem owner) {
        List<ManualTimelineAuthorityPolicy.Candidate> candidates =
                repo.eligibleManualCandidates(owner, ExpressRepositoryDetails.manualTimelineCandidates(db, owner));
        ManualTimelineAuthorityPolicy.Candidate selected =
                ManualTimelineAuthorityPolicy.selectForOwner(candidates, owner != null && owner.manuallyAdded);
        ManualTimelineAuthorityPolicy.Candidate dispatch =
                ExpressRepositoryAttribution.stationOverride(owner, selected, candidates);
        return dispatch == null ? selected : dispatch;
    }

    /** Returns Meizu's presentation route without projecting it into the shipment owner. */
    String meizuManualDetailUrl(ExpressItem expectedOwner) {
        if (expectedOwner == null) return "";
        ExpressItem current = repo.findManualOwner(expectedOwner.rowId);
        if (!ExpressRepository.sameOwnerIdentity(current, expectedOwner)) return "";
        SQLiteDatabase db = repo.database();
        OwnerAttribution currentAttribution = ExpressRepositoryOwnership.currentOwnerAttribution(db, current);
        if (currentAttribution == null) return "";
        try (Cursor cursor = db.query(
                ExpressDatabase.OWNER_MANUAL_ROUTE_TABLE,
                new String[]{"owner_row_id", "normalized_waybill", "owner_source",
                        "owner_source_provider", "binding_source", "binding_generation",
                        "provider", "detail_url"},
                "owner_row_id=?",
                new String[]{Long.toString(current.rowId)},
                null, null, "success_at DESC")) {
            while (cursor.moveToNext()) {
                if (!TimelineSlot.V6_QUERY.equals(TimelineSlot.normalize(ExpressRepository.text(cursor, "provider")))) continue;
                OwnerAttribution stored = new OwnerAttribution(
                        ExpressRepository.number(cursor, "owner_row_id"), ExpressRepository.text(cursor, "normalized_waybill"),
                        ExpressRepository.text(cursor, "owner_source"), ExpressRepository.text(cursor, "owner_source_provider"),
                        ExpressRepository.text(cursor, "binding_source"), ExpressRepository.text(cursor, "binding_generation"));
                if (!currentAttribution.equals(stored)) continue;
                return ManualRoutePolicy.safeKuaidi100Url(ExpressRepository.text(cursor, "detail_url"));
            }
        }
        return "";
    }
}

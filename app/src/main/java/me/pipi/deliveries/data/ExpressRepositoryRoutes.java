package me.pipi.deliveries.data;

import android.content.ContentValues;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import java.util.Locale;
import java.util.Map;
import me.pipi.deliveries.data.ExpressRepository.AutomaticOwnershipState;
import me.pipi.deliveries.data.ExpressRepository.ManualQueryOwnerClaim;
import me.pipi.deliveries.data.ExpressRepository.ManualQueryWrite;
import me.pipi.deliveries.data.ExpressRepository.OrderProjection;
import me.pipi.deliveries.data.ExpressRepository.OrderProjectionRetryState;
import me.pipi.deliveries.data.ExpressRepository.OwnerAttribution;
import me.pipi.deliveries.data.ExpressRepository.PendingProjection;
import me.pipi.deliveries.data.ExpressRepository.PendingProjectionSource;
import me.pipi.deliveries.model.CainiaoRoute;
import me.pipi.deliveries.model.CarrierNormalization;
import me.pipi.deliveries.model.ExpressItem;
import me.pipi.deliveries.model.ExpressQueryResult;
import me.pipi.deliveries.model.StatusSemantic;
import me.pipi.deliveries.network.ExpressLog;
import me.pipi.deliveries.network.ExpressQueryCancellation;

final class ExpressRepositoryRoutes {
    private final ExpressRepository repo;

    ExpressRepositoryRoutes(ExpressRepository repo) {
        this.repo = repo;
    }

    /** Route recovery cannot apply a delayed account response to feed or shipment state. */
    boolean saveRecoveredOwnerRoute(ExpressItem expectedOwner,
            ManualQueryOwnerClaim claim, ExpressQueryResult result) {
        if (expectedOwner == null || result == null) return false;
        synchronized (repo) {
            SQLiteDatabase db = repo.database();
            db.beginTransaction();
            try {
                ExpressItem current = repo.findManualOwner(db, expectedOwner.rowId);
                if (!ExpressRepository.sameOwnerIdentity(current, expectedOwner)
                        || !ExpressRepositoryOwnership.manualQueryOwnerClaimMatches(db, current, claim)
                        || current.manuallyAdded
                        || !current.sourceProvider.equals(result.sourceProvider)
                        || !ExpressSourcePolicy.normalizeWaybill(current.waybill).equals(
                                ExpressSourcePolicy.normalizeWaybill(result.waybill))) return false;
                String owner = current.stateOwner.isEmpty() ? current.source : current.stateOwner;
                String binding = ExpressSourcePolicy.bindingSourceForOwner(owner);
                String sourceInterface = "interface5".equals(binding) ? "v5" : "v6";
                if (!TimelineSlot.forBindingSource(binding).equals(
                            TimelineSlot.normalize(result.timelineProvider))
                        || !sourceInterface.equals(result.routeInterface)) return false;
                String route = ExpressRepository.preferNonEmpty(result.routeCredential, result.detailUrl);
                if (current.isCainiaoSource()) {
                    if (!CainiaoRoute.isLegacyCredentialedUrl(route)) return false;
                } else if (AutomaticOwnershipPolicy.isJingDongSource(current.sourceProvider)) {
                    if (!"interface5".equals(binding)) return false;
                    try {
                        java.net.URI uri = java.net.URI.create(route);
                        String host = ExpressRepository.clean(uri.getHost()).toLowerCase(Locale.ROOT);
                        if (!"https".equalsIgnoreCase(uri.getScheme())
                                || !("jd.com".equals(host) || host.endsWith(".jd.com"))) return false;
                    } catch (IllegalArgumentException malformed) { return false; }
                } else return false;
                if (CainiaoRoute.isToken(result.detailUrl)
                        && !sourceInterface.equals(CainiaoRoute.interfaceFromToken(result.detailUrl))) return false;
                EncryptedExpressFields.Result encrypted = EncryptedExpressFields.tryEncode(route);
                if (!encrypted.available) return false;
                ContentValues values = new ContentValues();
                values.put("moreInfoUrl", CainiaoRoute.token(sourceInterface));
                values.put("routeOwner", ExpressSourcePolicy.source(owner));
                values.put("routeInterface", sourceInterface);
                values.put("routeCredential", encrypted.value);
                if (db.update(ExpressDatabase.EXPRESS_TABLE, values, "_id=?",
                        new String[]{Long.toString(current.rowId)}) != 1) return false;
                db.setTransactionSuccessful();
            } finally { db.endTransaction(); }
        }
        repo.publishChange();
        return true;
    }

    static void saveManualRoute(
            SQLiteDatabase db, OwnerAttribution attribution, ManualQueryWrite write) {
        String routeUrl = ManualRoutePolicy.safeKuaidi100Url(write.routeUrl);
        if (routeUrl.isEmpty() || !routeUrl.equals(write.routeUrl)
                || !TimelineSlot.V6_QUERY.equals(write.provider)) {
            throw new IllegalStateException("Manual route validation changed");
        }
        ContentValues values = new ContentValues();
        values.put("owner_row_id", attribution.ownerRowId);
        values.put("normalized_waybill", attribution.normalizedWaybill);
        values.put("owner_source", attribution.ownerSource);
        values.put("owner_source_provider", attribution.ownerSourceProvider);
        values.put("binding_source", attribution.bindingSource);
        values.put("binding_generation", attribution.bindingGeneration);
        values.put("provider", TimelineSlot.V6_QUERY);
        values.put("detail_url", routeUrl);
        values.put("success_at", write.successAt);
        if (db.insertWithOnConflict(
                ExpressDatabase.OWNER_MANUAL_ROUTE_TABLE, null,
                values, SQLiteDatabase.CONFLICT_REPLACE) < 0L) {
            throw new IllegalStateException("Manual route persistence failed");
        }
    }

    /** The waybill this unprojected Interface-5 order already knows, or null (T23). */
    PendingProjection pendingProjection(ExpressItem expected) {
        return pendingProjection(repo.database(), expected);
    }

    PendingProjection pendingProjection(SQLiteDatabase db, ExpressItem expected) {
        // AGENTS §9「谁需要自己取运单号」（用户 2026-09-26）：只有接口 5 的京东件自己取运单号。
        if (expected == null || expected.manuallyAdded || !expected.isAccountOrder()
                || !expected.isJingDongSource()
                || !expected.projectedWaybill.isEmpty()) return null;
        String owner = expected.stateOwner.isEmpty() ? expected.source : expected.stateOwner;
        if (!"interface5".equals(ExpressSourcePolicy.bindingSourceForOwner(owner))) return null;
        me.pipi.deliveries.feature.express.ExpressOrderTextIdentity.Identity text =
                me.pipi.deliveries.feature.express.ExpressOrderTextIdentity.fromTracksJson(
                        expected.tracksJson, expected.waybill);
        if (text != null) {
            return new PendingProjection(PendingProjectionSource.FEED_TEXT, text.waybill, "");
        }
        ExpressQueryResult query = ExpressRepositoryAttribution.ownedAccountQuery(db, expected, expected.waybill);
        text = query == null ? null
                : me.pipi.deliveries.feature.express.ExpressOrderTextIdentity.fromTracksJson(
                        query.tracksJson, expected.waybill);
        if (text != null) {
            return new PendingProjection(PendingProjectionSource.QUERY_TEXT, text.waybill, "");
        }
        ManualTimelineAuthorityPolicy.Candidate held = heldPagePackage(db, expected);
        return held == null ? null : new PendingProjection(PendingProjectionSource.HELD_PAGE,
                held.result.waybill, held.result.companyName);
    }

    private static ManualTimelineAuthorityPolicy.Candidate heldPagePackage(
            SQLiteDatabase db, ExpressItem owner) {
        if (db == null || owner == null) return null;
        try (Cursor cursor = db.query(ExpressDatabase.HELD_ORDER_PROJECTION_TABLE, null,
                "owner_row_id=? AND normalized_source_id=? AND LOWER(binding_source)=?",
                new String[]{Long.toString(owner.rowId),
                        ExpressSourcePolicy.normalizeWaybill(owner.waybill), "interface5"},
                null, null, null, "1")) {
            return cursor.moveToFirst() ? ExpressRepositoryDetails.manualTimelineCandidate(cursor) : null;
        }
    }

    /**
     * T23: the union page named this order's waybill but its carrier did not match this round. The order
     * row stays as it was; the waybill and the page package are kept here, never shown and never mixed
     * into a slot, until {@link #releaseHeldOrderProjection} commits them through the ordinary page save.
     */
    boolean holdOrderProjection(ExpressItem expectedOwner, ManualQueryOwnerClaim claim,
            ExpressQueryResult result, boolean complete) {
        if (expectedOwner == null || result == null
                || !TimelineSlot.JD_H5.equals(result.timelineProvider)) return false;
        synchronized (repo) {
            SQLiteDatabase db = repo.database();
            db.beginTransaction();
            try {
                ExpressItem current = repo.findManualOwner(db, expectedOwner.rowId);
                if (!ExpressRepository.sameOwnerIdentity(current, expectedOwner)
                        || !ExpressRepositoryOwnership.manualQueryOwnerClaimMatches(db, current, claim)
                        || current.manuallyAdded || !current.isAccountOrder()
                        || !current.projectedWaybill.isEmpty()
                        || !"JingDong".equalsIgnoreCase(current.sourceProvider)) return false;
                String bindingSource = ExpressSourcePolicy.bindingSourceForOwner(
                        current.stateOwner.isEmpty() ? current.source : current.stateOwner);
                if (!"interface5".equals(bindingSource)) return false;
                String normalized = ExpressSourcePolicy.normalizeWaybill(result.waybill);
                if (normalized.isEmpty() || normalized.equals(
                        ExpressSourcePolicy.normalizeWaybill(current.waybill))) return false;
                ContentValues values = ExpressRepositoryTimeline.manualTimelineValues(current,
                        new ManualTimelineAuthorityPolicy.Candidate(TimelineSlot.JD_H5, result,
                                System.currentTimeMillis(), complete),
                        current.phone, bindingSource);
                values.put("normalized_waybill", normalized);
                values.put("normalized_source_id",
                        ExpressSourcePolicy.normalizeWaybill(current.waybill));
                if (db.insertWithOnConflict(ExpressDatabase.HELD_ORDER_PROJECTION_TABLE, null,
                        values, SQLiteDatabase.CONFLICT_REPLACE) < 0L) {
                    throw new IllegalStateException("Held order projection persistence failed");
                }
                repo.rememberOrderWaybill(db, current);
                db.setTransactionSuccessful();
            } finally {
                db.endTransaction();
            }
        }
        ExpressLog.write("order.projection.skipped", "waybillTail", ExpressLog.tail(expectedOwner.waybill),
                "skipReason", "carrier_pending", "projectionSource", "held_page");
        return true;
    }

    /** Commits a held page projection with the carrier now matched, through the ordinary page save. */
    boolean releaseHeldOrderProjection(ExpressItem expectedOwner, String carrier,
            ExpressQueryCancellation cancellation) {
        if (expectedOwner == null || ExpressRepository.clean(carrier).isEmpty()) return false;
        ManualTimelineAuthorityPolicy.Candidate held;
        synchronized (repo) {
            held = heldPagePackage(repo.database(), expectedOwner);
        }
        if (held == null) return false;
        ManualQueryOwnerClaim claim = repo.captureManualQueryOwner(expectedOwner);
        if (claim == null) return false;
        return repo.saveAutomaticDetailTimeline(expectedOwner, claim, held.result, held.complete,
                cancellation, carrier);
    }

    /**
     * Projects an order onto the waybill its stored v5_query reply names, as that reply's own save
     * would have (both query keys together), once its carrier matched (T23); the landing round
     * notifies like the reply's own projection does (跨端对齐裁决 #32).
     */
    boolean saveQueryTextProjection(ExpressItem expectedOwner, String displayWaybill,
            String carrier, ExpressQueryCancellation cancellation) {
        if (expectedOwner == null || ExpressRepository.clean(carrier).isEmpty()) return false;
        boolean saved = false;
        synchronized (repo) {
            SQLiteDatabase db = repo.database();
            db.beginTransaction();
            try {
                ExpressQueryResult query = ExpressRepositoryAttribution.ownedAccountQuery(db, expectedOwner, expectedOwner.waybill);
                ExpressItem previousPresented = repo.projectTimelineAuthorities(repo.findRaw(db, expectedOwner.rowId));
                // 4039 review (2026-12-08), BASE: the stored timelines before this write changes any of them.
                Map<String, ExpressQueryResult> storedBefore =
                        repo.storedTimelinesBefore(db, repo.findManualOwner(db, expectedOwner.rowId), false);
                if (query == null || !saveOrderProjection(expectedOwner, "interface5",
                        displayWaybill, carrier, false, null)) return false;
                OwnerAttribution attribution = ExpressRepositoryOwnership.currentOwnerAttribution(
                        db, repo.findManualOwner(db, expectedOwner.rowId));
                if (attribution == null) return false;
                repo.saveTimeline(ExpressDatabase.ACCOUNT_V5_TIMELINE_TABLE,
                        repo.cleanJdQuery(query.withWaybill(displayWaybill)), attribution);
                // 跨端对齐裁决 #32: the landing round notifies as the query save now does.
                repo.stageNotification(db, previousPresented, repo.find(expectedOwner.rowId), null, storedBefore);
                if (cancellation == null) db.setTransactionSuccessful();
                else if (!cancellation.commitIfActive(db::setTransactionSuccessful)) return false;
                saved = true;
            } finally {
                db.endTransaction();
            }
        }
        if (saved) repo.publishChange();
        return saved;
    }

    /** Reads retry state only when the caller still names the same account-order owner. */
    OrderProjectionRetryState orderProjectionRetryState(
            ExpressItem expectedOwner) {
        ExpressItem current = expectedOwner == null ? null : repo.findRaw(expectedOwner.rowId);
        if (!ExpressOrderProjectionIdentity.matches(
                ExpressOrderProjectionIdentity.snapshot(expectedOwner), current)
                || !current.isAccountOrder()) {
            return OrderProjectionRetryState.EMPTY;
        }
        try (Cursor cursor = repo.database().query(
                ExpressDatabase.EXPRESS_TABLE,
                new String[]{"projectionRetryAt", "projectionRetryRoute"},
                "_id=?", new String[]{Long.toString(current.rowId)},
                null, null, null, "1")) {
            if (!cursor.moveToFirst()) return OrderProjectionRetryState.EMPTY;
            return new OrderProjectionRetryState(
                    cursor.getLong(0), ExpressRepository.clean(cursor.getString(1)));
        }
    }

    void recordOrderProjectionFailure(
            ExpressItem expectedOwner, long failedAt, String routeFingerprint) {
        updateOrderProjectionRetry(
                expectedOwner, Math.max(0L, failedAt), ExpressRepository.clean(routeFingerprint));
    }

    private void updateOrderProjectionRetry(
            ExpressItem expectedOwner, long failedAt, String routeFingerprint) {
        ExpressItem current = expectedOwner == null ? null : repo.findRaw(expectedOwner.rowId);
        if (!ExpressOrderProjectionIdentity.matches(
                ExpressOrderProjectionIdentity.snapshot(expectedOwner), current)
                || !current.isAccountOrder()) return;
        ContentValues values = new ContentValues();
        values.put("projectionRetryAt", failedAt);
        values.put("projectionRetryRoute", routeFingerprint);
        repo.database().update(
                ExpressDatabase.EXPRESS_TABLE, values, "_id=?",
                new String[]{Long.toString(current.rowId)});
    }

    /** Saves a late-arriving display identity without replacing the stable account record id. */
    boolean saveOrderProjection(
            ExpressItem expectedOwner, String bindingSource, String displayWaybill,
            String companyName) {
        return saveOrderProjection(expectedOwner, bindingSource, displayWaybill, companyName, true, null);
    }

    boolean saveOrderProjection(
            ExpressItem expectedOwner, String bindingSource, String displayWaybill,
            String companyName, ExpressQueryCancellation cancellation) {
        return saveOrderProjection(expectedOwner, bindingSource, displayWaybill, companyName, true, cancellation);
    }

    boolean saveOrderProjection(
            ExpressItem expectedOwner, String bindingSource, String displayWaybill,
            String companyName, boolean publish) {
        return saveOrderProjection(expectedOwner, bindingSource, displayWaybill, companyName, publish, null);
    }

    private boolean saveOrderProjection(
            ExpressItem expectedOwner, String bindingSource, String displayWaybill,
            String companyName, boolean publish, ExpressQueryCancellation cancellation) {
        if (expectedOwner == null) return false;
        ExpressOrderProjectionIdentity.Snapshot expectedIdentity =
                ExpressOrderProjectionIdentity.snapshot(expectedOwner);
        String normalizedSource = ExpressSourcePolicy.normalizeWaybill(expectedOwner.waybill);
        String normalizedDisplay = ExpressSourcePolicy.normalizeWaybill(displayWaybill);
        String selectedBindingSource = ExpressRepository.normalizeBindingSource(bindingSource);
        if (normalizedSource.isEmpty() || normalizedDisplay.isEmpty()
                || normalizedSource.equals(normalizedDisplay)) return false;
        ExpressItem previous;
        ExpressItem current;
        boolean saved = false;
        synchronized (repo) {
            ExpressItem before = repo.findRaw(expectedOwner.rowId);
            if (!ExpressOrderProjectionIdentity.matches(expectedIdentity, before)
                    || !before.isAccountOrder()) {
                return false;
            }
            previous = repo.projectTimelineAuthorities(before);
            SQLiteDatabase db = repo.database();
            db.beginTransaction();
            try {
                if (cancellation != null && cancellation.isCancelled()) return false;
                ExpressItem locked = repo.findRaw(db, expectedOwner.rowId);
                if (!ExpressOrderProjectionIdentity.matches(expectedIdentity, locked)
                        || !locked.isAccountOrder()) return false;
                String lockedOwner = locked.stateOwner.isEmpty()
                        ? locked.source : locked.stateOwner;
                if (!selectedBindingSource.equals(
                        ExpressSourcePolicy.bindingSourceForOwner(lockedOwner))) return false;
                OrderProjection existing = orderProjection(
                        db, locked.waybill, selectedBindingSource);
                // 4039 review (2026-12-08), identity change: who owned the projected waybill before this write.
                AutomaticOwnershipState displayOwnerBefore = ExpressRepositoryOwnership.automaticOwnershipState(db, normalizedDisplay);
                boolean sameWaybill = normalizedDisplay.equals(
                        ExpressSourcePolicy.normalizeWaybill(existing.waybill));
                CarrierRegistry.Carrier existingCarrier = sameWaybill
                        ? projectedCarrier(normalizedDisplay, existing.companyName) : null;
                CarrierRegistry.Carrier incomingCarrier = projectedCarrier(normalizedDisplay, companyName);
                // A recognized standard code stays a code (audit C6); a captured name normalizes. T23 passes
                // the recognized standard code straight into the projection, so it stays a code as well.
                String projectedCarrier = existingCarrier != null
                        ? (CarrierRegistry.resolve(existing.companyName) == existingCarrier
                        ? existing.companyName : existingCarrier.companyName)
                        : incomingCarrier != null
                        ? (CarrierRegistry.resolve(companyName) == incomingCarrier
                        ? incomingCarrier.standardCode : incomingCarrier.companyName)
                        : ExpressRepository.clean(companyName).isEmpty() && sameWaybill ? existing.companyName
                        : ExpressRepository.clean(companyName);
                ContentValues values = new ContentValues();
                values.put("normalized_source_id", normalizedSource);
                values.put("binding_source", selectedBindingSource);
                values.put("source_id", locked.waybill);
                values.put("display_waybill", ExpressRepository.clean(displayWaybill));
                values.put("normalized_display_waybill", normalizedDisplay);
                values.put("carrier_name", projectedCarrier);
                // The isolated order page contributes display identity only. Its page timeline is
                // deliberately not mixed into the one selected local provider timeline.
                values.put("tracks_json", "[]");
                values.put("updated_at", System.currentTimeMillis());
                long changed = db.insertWithOnConflict(
                        ExpressDatabase.ORDER_PROJECTION_TABLE, null, values,
                        SQLiteDatabase.CONFLICT_REPLACE);
                if (changed < 0L) {
                    throw new IllegalStateException("Order projection persistence failed");
                }
                repo.rememberOrderWaybill(db, locked);
                // A projection landing by any path ends a held page projection (T23).
                db.delete(ExpressDatabase.HELD_ORDER_PROJECTION_TABLE, "owner_row_id=?",
                        new String[]{Long.toString(locked.rowId)});
                String previousDisplay = ExpressSourcePolicy.normalizeWaybill(existing.waybill);
                if (!previousDisplay.isEmpty()
                        && !previousDisplay.equals(normalizedDisplay)) {
                    rekeyAutomaticIdentity(db, previousDisplay, normalizedDisplay, normalizedSource);
                }
                rekeyAutomaticIdentity(db, normalizedSource, normalizedDisplay, normalizedSource);
                if (!previousDisplay.isEmpty() && !previousDisplay.equals(normalizedDisplay)) {
                    ExpressRepositoryRetention.deleteKuaidi100TimelineIfUnreferenced(db, previousDisplay);
                }
                ContentValues retry = new ContentValues();
                retry.put("projectionRetryAt", 0L);
                retry.put("projectionRetryRoute", "");
                int retryRows = db.update(
                        ExpressDatabase.EXPRESS_TABLE, retry, "_id=?",
                        new String[]{Long.toString(locked.rowId)});
                if (retryRows != 1) {
                    throw new IllegalStateException("Order projection owner changed");
                }
                String generation = ExpressRepository.bindingGeneration(
                        db, locked.phone, selectedBindingSource);
                if (!projectedCarrier.isEmpty() && !generation.isEmpty()) {
                    long observedAt = System.currentTimeMillis();
                    ExpressQueryResult projectedPackage = new ExpressQueryResult(
                            locked.waybill, locked.courierCode, locked.companyName,
                            locked.sourceSemantic, locked.statusEventTime,
                            locked.latestTime, locked.latestDetail, locked.tracksJson,
                            locked.detailUrl, locked.phone, selectedBindingSource,
                            locked.routeInterface, locked.routeCredential,
                            locked.sourceProvider, locked.carrierNormalization)
                            .withProjectedCarrierEvidence(carrierEvidenceName(projectedCarrier));
                    if (AutomaticOwnershipPolicy.isQualified(
                            ExpressSourcePolicy.SOURCE_INTERFACE5_JD, projectedPackage)) {
                        repo.upsertAutomaticObservation(
                                db, normalizedDisplay, ExpressSourcePolicy.SOURCE_INTERFACE5,
                                ExpressSourcePolicy.SOURCE_INTERFACE5_JD,
                                projectedPackage, locked.phone, generation, observedAt);
                        AutomaticOwnershipState ownership = ExpressRepositoryOwnership.automaticOwnershipState(
                                db, normalizedDisplay);
                        // T2: the order becomes the owner only when the waybill has none (or its
                        // owner row is gone); an owned waybill is never handed over by a projection.
                        if (ownership == null || ownership.ownerProvider.isEmpty()
                                || ownership.ownerRowId <= 0L
                                || repo.findRaw(db, ownership.ownerRowId) == null) {
                            // 4039 review (2026-12-08), identity change: the vacated owner row, if it is still there.
                            ExpressItem vacated = ownership == null || ownership.ownerRowId <= 0L
                                    ? null : repo.findRaw(db, ownership.ownerRowId);
                            ExpressRepositoryOwnership.putAutomaticOwnership(
                                    db, normalizedDisplay, ExpressSourcePolicy.SOURCE_INTERFACE5,
                                    locked.phone, generation, locked.rowId,
                                    observedAt, observedAt, 0, "",
                                    ownership == null ? 0L : ownership.cooldownUntil,
                                    AutomaticOwnershipPolicy.isJingDongSource(
                                            projectedPackage.sourceProvider)
                                            && projectedPackage.semantic
                                            == StatusSemantic.COMPLETED,
                                    normalizedSource);
                            // 4039 review (2026-12-08), identity change (round 11, M7): kept. For another vacated row
                            // the listed-holds sweep below makes the same call; when the order row itself is the
                            // vacated owner (its ownership was vacated and it now takes the waybill back: a rebind),
                            // the sweep does not run (the owner before was this row) and skips the owner, so only this
                            // call releases the row's own open hold.
                            repo.releaseSigningHoldOnIdentityChange(db, vacated, locked.rowId);
                        }
                    }
                }
                // 4039 review (2026-12-08), identity change: the projected waybill already has another owner row, so
                // the order row is attached to it from now on (the rekey above dropped the order's own claim).
                AutomaticOwnershipState projectedOwner = ExpressRepositoryOwnership.automaticOwnershipState(db, normalizedDisplay);
                if (projectedOwner != null && projectedOwner.ownerRowId > 0L
                        && projectedOwner.ownerRowId != locked.rowId) {
                    repo.releaseSigningHoldOnIdentityChange(db, locked, projectedOwner.ownerRowId);
                }
                // 4039 review (2026-12-08), identity change: the rekey or T2 above made the order row the owner of the
                // projected waybill, so the other rows listed under it are attached to the order row from now on.
                if (projectedOwner != null && projectedOwner.ownerRowId == locked.rowId
                        && (displayOwnerBefore == null || displayOwnerBefore.ownerRowId != locked.rowId)) {
                    repo.releaseListedSigningHolds(db, normalizedDisplay, locked.rowId);
                }
                current = repo.find(expectedOwner.rowId);
                if (publish) current = repo.stageNotification(db, previous, current);
                // R1 on every write path (4039 review (2026-12-08), round 3): the raw status and clock, whether or not
                // it notifies.
                else repo.stageStatusClockOnly(db, previous, expectedOwner.rowId, null);
                if (cancellation == null) db.setTransactionSuccessful();
                else if (!cancellation.commitIfActive(db::setTransactionSuccessful)) return false;
                saved = true;
            } finally {
                db.endTransaction();
            }
        }
        if (saved && publish) repo.publishChange();
        return saved;
    }

    /** A display-only carrier name (跨端对齐裁决 #29): Chinese, not the generic 快递, not in the table. */
    static String offTableCarrierName(String companyName) {
        String name = ExpressRepository.clean(companyName);
        if (name.isEmpty() || "快递".equals(name) || CarrierRegistry.resolveProjected(name) != null) return "";
        for (int index = 0; index < name.length(); ) {
            int codePoint = name.codePointAt(index);
            if (Character.UnicodeScript.of(codePoint) == Character.UnicodeScript.HAN) return name;
            index += Character.charCount(codePoint);
        }
        return "";
    }

    /** The stored projection name shows nothing: empty, the generic 快递, or a rejected platform label. */
    private static boolean projectionShowsNoCarrier(String stored) {
        String name = ExpressRepository.clean(stored);
        return name.isEmpty() || "快递".equals(name) || CarrierRegistry.resolveProjected(name) != null
                || CarrierNormalization.PROJECTION_EXHAUSTED.equals(name);
    }

    private static CarrierRegistry.Carrier projectedCarrier(String waybill, String companyName) {
        CarrierRegistry.Carrier carrier = CarrierRegistry.resolveProjected(companyName);
        return carrier != null && "JD".equals(carrier.standardCode)
                && !ExpressSourcePolicy.normalizeWaybill(waybill).startsWith("JD") ? null : carrier;
    }

    /** A stored standard code carries its table name as projection evidence (audit C6). */
    static String carrierEvidenceName(String stored) {
        CarrierRegistry.Carrier byCode = CarrierRegistry.resolve(stored);
        return byCode != null ? byCode.companyName : stored;
    }

    /** Carrier recognition is independent of a same-order route or raw-carrier refresh. */
    private static boolean sameProjectedCarrierOwner(ExpressItem expected, ExpressItem current) {
        if (current == null || !current.isAccountOrder() || current.rowId != expected.rowId
                || !current.phone.equals(expected.phone)) return false;
        String expectedOwner = expected.stateOwner.isEmpty() ? expected.source : expected.stateOwner;
        String currentOwner = current.stateOwner.isEmpty() ? current.source : current.stateOwner;
        return ExpressSourcePolicy.normalizeWaybill(current.waybill).equals(
                ExpressSourcePolicy.normalizeWaybill(expected.waybill))
                && ExpressSourcePolicy.bindingSourceForOwner(currentOwner).equals(
                        ExpressSourcePolicy.bindingSourceForOwner(expectedOwner));
    }

    /** Repairs an unresolved projection without replacing a known carrier on the same waybill. */
    boolean saveOrderProjectionCarrier(
            ExpressItem expectedOwner, String bindingSource, String projectedWaybill,
            String companyName) {
        return saveOrderProjectionCarrier(
                expectedOwner, bindingSource, projectedWaybill, companyName, false);
    }

    /**
     * 跨端对齐裁决 #32（用户 2026-09-26）：投影出的运单号识别进入终态、快递100 也没给名字。只填一个还没显示承运商的投影，
     * 记下终态，这一行放行并显示订单的原始承运商码；之后识别出内置表结果或表外名时照常替换。
     */
    boolean saveOrderProjectionExhausted(
            ExpressItem expectedOwner, String bindingSource, String projectedWaybill) {
        return saveOrderProjectionCarrier(expectedOwner, bindingSource, projectedWaybill,
                CarrierNormalization.PROJECTION_EXHAUSTED, true);
    }

    /**
     * 跨端对齐裁决 #29（用户 2026-09-26）：快递100 认得出、内置表没有的承运商，按它给的名字只作显示。只填一个还没显示承运商的
     * 投影；页面给过的名字与内置表结果都不被它替换。
     */
    boolean saveOrderProjectionOffTableCarrier(
            ExpressItem expectedOwner, String bindingSource, String projectedWaybill,
            String offTableName) {
        return saveOrderProjectionCarrier(
                expectedOwner, bindingSource, projectedWaybill, offTableName, true);
    }

    private boolean saveOrderProjectionCarrier(
            ExpressItem expectedOwner, String bindingSource, String projectedWaybill,
            String companyName, boolean offTableName) {
        if (expectedOwner == null || !expectedOwner.isAccountOrder()) return false;
        CarrierRegistry.Carrier carrier = offTableName ? null
                : projectedCarrier(projectedWaybill, companyName);
        boolean exhausted = offTableName
                && CarrierNormalization.PROJECTION_EXHAUSTED.equals(companyName);
        String offTable = exhausted ? CarrierNormalization.PROJECTION_EXHAUSTED
                : offTableName ? offTableCarrierName(companyName) : "";
        if (carrier == null && offTable.isEmpty()) return false;
        String normalizedDisplay = ExpressSourcePolicy.normalizeWaybill(projectedWaybill);
        String expectedDisplay = ExpressSourcePolicy.normalizeWaybill(
                expectedOwner.projectedWaybill);
        String selectedBindingSource = ExpressRepository.normalizeBindingSource(bindingSource);
        if (normalizedDisplay.isEmpty() || !normalizedDisplay.equals(expectedDisplay)) {
            return false;
        }
        ExpressItem previous;
        ExpressItem current;
        boolean saved = false;
        synchronized (repo) {
            ExpressItem before = repo.findRaw(expectedOwner.rowId);
            if (!sameProjectedCarrierOwner(expectedOwner, before)) return false;
            previous = repo.projectTimelineAuthorities(before);
            SQLiteDatabase db = repo.database();
            db.beginTransaction();
            try {
                ExpressItem locked = repo.findRaw(db, expectedOwner.rowId);
                if (!sameProjectedCarrierOwner(expectedOwner, locked)) return false;
                String lockedOwner = locked.stateOwner.isEmpty()
                        ? locked.source : locked.stateOwner;
                if (!selectedBindingSource.equals(
                        ExpressSourcePolicy.bindingSourceForOwner(lockedOwner))) return false;
                OrderProjection projection = orderProjection(
                        db, locked.waybill, selectedBindingSource);
                if (!normalizedDisplay.equals(
                        ExpressSourcePolicy.normalizeWaybill(projection.waybill))) return false;
                if (projectedCarrier(normalizedDisplay, projection.companyName) != null) return false;
                // An off-table name only fills a projection that shows no carrier; a name the page gave stays.
                if (carrier == null && !projectionShowsNoCarrier(projection.companyName)) return false;
                if (exhausted && offTable.equals(projection.companyName)) return false;
                ContentValues values = new ContentValues();
                // Audit C6 (user 2026-09-25): recognition is stored by its exact standard code, never by
                // the display name, which two carriers can share (HTKY and JTSD both read 极兔速递).
                values.put("carrier_name", carrier != null ? carrier.standardCode : offTable);
                values.put("updated_at", System.currentTimeMillis());
                int changed = db.update(
                        ExpressDatabase.ORDER_PROJECTION_TABLE, values,
                        "normalized_source_id=? AND LOWER(binding_source)=?"
                                + " AND normalized_display_waybill=?",
                        new String[]{
                                ExpressSourcePolicy.normalizeWaybill(locked.waybill),
                                selectedBindingSource, normalizedDisplay});
                if (changed != 1) return false;
                current = repo.find(expectedOwner.rowId);
                current = repo.stageNotification(db, previous, current);
                db.setTransactionSuccessful();
                saved = true;
            } finally {
                db.endTransaction();
            }
        }
        if (saved) repo.publishChange();
        return saved;
    }

    /**
     * Fills the display-only carrier normalization of one account row the Worker's built-in-table
     * sidecar left unresolved (EXPRESS_OWNERSHIP_PLAN §3.1 裁决 A, 2026-09-03). Raw carrier
     * fields, status and routes never change; the row must still carry the same real waybill.
     * Account feeds can replace an empty carrier code with a platform label during recognition.
     */
    boolean saveRecognizedCarrier(
            ExpressItem expected, CarrierNormalization normalization) {
        // T23（用户 2026-09-26）：快递100 表外名（跨端对齐裁决 #29）也是识别结果，只作显示；手动件同样补识别（入口 G）。
        // 识别终态（跨端对齐裁决 #32）记成一个本机结论，放行这一行、显示原始承运商码。
        if (expected == null || normalization == null || !normalization.localOutcome()) {
            return false;
        }
        ExpressItem previous;
        ExpressItem current;
        boolean saved = false;
        synchronized (repo) {
            ExpressItem before = repo.findRaw(expected.rowId);
            if (before == null || before.isAccountOrder()
                    || !ExpressSourcePolicy.normalizeWaybill(before.waybill).equals(
                            ExpressSourcePolicy.normalizeWaybill(expected.waybill))) return false;
            // A built-in result already on the row is never replaced by an off-table name; an unchanged
            // result writes nothing.
            if (!normalization.recognized() && before.carrierNormalization.recognized()) return false;
            if (normalization.recognitionExhausted()
                    && !before.carrierNormalization.offTableName().isEmpty()) return false;
            if (sameNormalization(before.carrierNormalization, normalization)) return false;
            previous = repo.projectTimelineAuthorities(before);
            SQLiteDatabase db = repo.database();
            db.beginTransaction();
            try {
                ContentValues values = new ContentValues();
                ExpressRepositoryMerge.putCarrierNormalization(values, normalization);
                saved = db.update(ExpressDatabase.EXPRESS_TABLE, values, "_id=?",
                        new String[]{String.valueOf(before.rowId)}) == 1;
                current = repo.find(expected.rowId);
                if (saved) current = repo.stageNotification(db, previous, current);
                db.setTransactionSuccessful();
            } finally {
                db.endTransaction();
            }
        }
        if (saved) repo.publishChange();
        return saved;
    }

    /**
     * A carrier this client already recognised for the row's waybill (built-in, or the off-table name
     * of 跨端对齐裁决 #29) is kept when a later same-waybill write brings no built-in answer — the same rule
     * the account write path follows ("recognized carrier identity belongs to the waybill"). Manual
     * rows now recognise their carrier too (T23 entry G), and a Meizu refresh would otherwise clear it
     * again each round.
     */
    static boolean keepsLocalCarrier(ExpressItem row, CarrierNormalization incoming) {
        return row != null && incoming != null && !incoming.recognized()
                && row.carrierNormalization.localOutcome();
    }

    private static boolean sameNormalization(CarrierNormalization left, CarrierNormalization right) {
        return left.standardCode.equals(right.standardCode)
                && left.displayName.equals(right.displayName)
                && left.kuaidi100Code.equals(right.kuaidi100Code)
                && java.util.Objects.equals(left.builtIn, right.builtIn)
                && left.tableVersion.equals(right.tableVersion);
    }

    /**
     * Converges a provisional order identity on the real carrier waybill in one transaction. Only
     * this order's own slots and claim move (ownership plan T1/T2, 2026-09-25): a waybill that
     * already has an owner keeps it, and another record's observations stay where they are.
     */
    private static void rekeyAutomaticIdentity(
            SQLiteDatabase db, String fromIdentity, String toIdentity, String recordIdentity) {
        String from = ExpressSourcePolicy.normalizeWaybill(fromIdentity);
        String to = ExpressSourcePolicy.normalizeWaybill(toIdentity);
        String recordKey = ExpressSourcePolicy.normalizeWaybill(recordIdentity);
        if (from.isEmpty() || to.isEmpty() || from.equals(to) || recordKey.isEmpty()) return;

        try (Cursor cursor = db.query(
                ExpressDatabase.AUTOMATIC_OBSERVATION_TABLE, null,
                "normalized_waybill=? AND record_key=?", new String[]{from, recordKey},
                null, null, null)) {
            while (cursor.moveToNext()) {
                String provider = ExpressRepository.text(cursor, "owner_provider");
                String generation = ExpressRepository.text(cursor, "binding_generation");
                long observedAt = ExpressRepository.number(cursor, "observed_at");
                long existingObservedAt = -1L;
                try (Cursor existing = db.query(
                        ExpressDatabase.AUTOMATIC_OBSERVATION_TABLE,
                        new String[]{"observed_at"},
                        "normalized_waybill=? AND owner_provider=?"
                                + " AND binding_generation=? AND record_key=?",
                        new String[]{to, provider, generation, recordKey},
                        null, null, null, "1")) {
                    if (existing.moveToFirst()) existingObservedAt = existing.getLong(0);
                }
                if (existingObservedAt > observedAt) continue;
                ContentValues values = copyCursorRow(cursor);
                values.put("normalized_waybill", to);
                if (db.insertWithOnConflict(
                        ExpressDatabase.AUTOMATIC_OBSERVATION_TABLE, null, values,
                        SQLiteDatabase.CONFLICT_REPLACE) < 0L) {
                    throw new IllegalStateException("Automatic observation rekey failed");
                }
            }
        }
        AutomaticOwnershipState fromOwner = ExpressRepositoryOwnership.automaticOwnershipState(db, from);
        String fromRecord = ExpressRepositoryOwnership.ownerRecordKey(db, fromOwner);
        boolean ownClaim = fromOwner != null
                && (fromRecord.isEmpty() || fromRecord.equals(recordKey));
        AutomaticOwnershipState toOwner = ExpressRepositoryOwnership.automaticOwnershipState(db, to);
        if (ownClaim && toOwner == null) {
            ContentValues values = new ContentValues();
            values.put("normalized_waybill", to);
            values.put("owner_record_key", recordKey);
            if (db.update(ExpressDatabase.AUTOMATIC_OWNERSHIP_TABLE, values,
                    "normalized_waybill=?", new String[]{from}) != 1) {
                throw new IllegalStateException("Automatic ownership rekey failed");
            }
        } else if (ownClaim) {
            db.delete(ExpressDatabase.AUTOMATIC_OWNERSHIP_TABLE,
                    "normalized_waybill=?", new String[]{from});
        }
        db.delete(ExpressDatabase.AUTOMATIC_OBSERVATION_TABLE,
                "normalized_waybill=? AND record_key=?", new String[]{from, recordKey});
    }

    private static ContentValues copyCursorRow(Cursor cursor) {
        ContentValues values = new ContentValues();
        for (String column : cursor.getColumnNames()) {
            int index = cursor.getColumnIndexOrThrow(column);
            if (cursor.isNull(index)) {
                values.putNull(column);
            } else if (cursor.getType(index) == Cursor.FIELD_TYPE_INTEGER) {
                values.put(column, cursor.getLong(index));
            } else if (cursor.getType(index) == Cursor.FIELD_TYPE_FLOAT) {
                values.put(column, cursor.getDouble(index));
            } else if (cursor.getType(index) == Cursor.FIELD_TYPE_BLOB) {
                values.put(column, cursor.getBlob(index));
            } else {
                values.put(column, cursor.getString(index));
            }
        }
        return values;
    }

    OrderProjection orderProjection(String sourceId, String bindingSource) {
        return orderProjection(repo.database(), sourceId, bindingSource);
    }

    static OrderProjection orderProjection(
            SQLiteDatabase db, String sourceId, String bindingSource) {
        String normalized = ExpressSourcePolicy.normalizeWaybill(sourceId);
        if (normalized.isEmpty()) return OrderProjection.EMPTY;
        try (Cursor cursor = db.query(
                ExpressDatabase.ORDER_PROJECTION_TABLE,
                new String[]{"display_waybill", "carrier_name", "tracks_json"},
                "normalized_source_id=? AND LOWER(binding_source)=?",
                new String[]{normalized, ExpressRepository.normalizeBindingSource(bindingSource)},
                null, null, null, "1")) {
            if (!cursor.moveToFirst()) return OrderProjection.EMPTY;
            return new OrderProjection(ExpressRepository.text(cursor, "display_waybill"),
                    ExpressRepository.text(cursor, "carrier_name"), ExpressRepository.text(cursor, "tracks_json"));
        }
    }
}
